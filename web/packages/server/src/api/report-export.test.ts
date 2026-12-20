import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ReportExportCapability, ReportExportResult } from '@maudecode/talaria-web-contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { bootTestServer, type TestServer } from '../test/harness.js'
import { FakeSidecar } from '../sidecar/fake.js'

let server: TestServer | undefined
/** The shapes App adoption decodes; this suite is their producer. */
const contract = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/workspace-report-export.json', import.meta.url), 'utf8')) as {
  capability: ReportExportCapability; unsupported: ReportExportCapability; result: ReportExportResult
}
afterEach(async () => {
  await server?.close()
  server = undefined
})

/** A booted server with a workspace report and a fake helper that writes what `--plan` names into `out_dir`. */
async function fixture(plan: { writes?: string[]; reads?: string[]; supported?: boolean } = {}) {
  const sidecar = new FakeSidecar()
  sidecar.respond('report_export.preflight', () => plan.supported === false ? { supported: false, unavailable_codes: {} } : ({ supported: true, unavailable_codes: { docx: 'documents_env_missing', pdf: 'documents_env_missing' } }))
  sidecar.respond('report_export.plan', () => ({ ok: true, writes: plan.writes ?? ['report.md', 'report.export.json'], reads: plan.reads ?? [], unavailable_codes: {} }))
  sidecar.respond('report_export.export', (params) => {
    mkdirSync(params.out_dir)
    writeFileSync(join(params.out_dir, 'report.md'), readFileSync(params.report))
    return { ok: true, out_dir: params.out_dir, outputs: { md: { path: join(params.out_dir, 'report.md') } } }
  })
  server = await bootTestServer({ sidecar })
  const ws = realpathSync(server.workspace)
  mkdirSync(join(ws, 'notes'))
  writeFileSync(join(ws, 'notes', 'report.md'), '# Findings\n')
  const created = await server.get('/api/session/new', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspace: ws }) })
  const { session } = await created.json() as { session: { session_id: string } }
  const exportReport = (path: string) => server!.get('/api/file/export-report', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: session.session_id, path, formats: ['md'] }),
  })
  const helperCalls = () => sidecar.calls.filter((call) => call.method === 'report_export.plan' || call.method === 'report_export.export').map((call) => call.method)
  return { sidecar, ws, session, exportReport, helperCalls }
}

describe('Markdown report export (TAL-3242)', () => {
  it('ships each format and the helper\'s reason on a Markdown preview', async () => {
    const { session, ws } = await fixture()
    writeFileSync(join(ws, 'plain.txt'), 'text')
    const read = async (path: string) => await (await server!.get(`/api/file?session_id=${session.session_id}&path=${path}`)).json() as { export?: ReportExportCapability }
    expect((await read('notes/report.md')).export).toEqual(contract.capability)
    expect((await read('plain.txt')).export).toBeUndefined()
  })

  it('writes into a fresh <stem>-export folder beside the report', async () => {
    const { exportReport, ws } = await fixture()
    const response = await exportReport('notes/report.md')
    expect(response.status).toBe(200)
    expect(await response.json() as ReportExportResult).toEqual(contract.result)
    expect(readFileSync(join(ws, 'notes', 'report-export', 'report.md'), 'utf8')).toBe('# Findings\n')
  })

  it('never writes into an existing export folder', async () => {
    const { exportReport, ws } = await fixture()
    mkdirSync(join(ws, 'notes', 'report-export'))
    writeFileSync(join(ws, 'notes', 'report-export', 'report.md'), 'earlier export')
    const result = await (await exportReport('notes/report.md')).json() as ReportExportResult
    expect(result.folder).toMatch(/^notes\/report-export-[0-9a-f]{10}$/)
    expect(readdirSync(join(ws, 'notes', 'report-export'))).toEqual(['report.md'])
    expect(readFileSync(join(ws, 'notes', 'report-export', 'report.md'), 'utf8')).toBe('earlier export')
  })

  it('refuses a report outside the session workspace before the helper runs', async () => {
    const { exportReport, ws, helperCalls } = await fixture()
    writeFileSync(join(ws, '..', 'outside.md'), '# Not yours\n')
    const response = await exportReport('../outside.md')
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response.status).toBeLessThan(500)
    expect(helperCalls()).toEqual([])
  })

  it.each([
    ['a planned file outside the export folder', { writes: ['report.md', '../report.md'] }],
    ['a planned image read outside the workspace', { reads: ['../../outside.png'] }],
  ])('refuses %s before anything is written', async (_case, plan) => {
    const { exportReport, ws, helperCalls } = await fixture(plan)
    writeFileSync(join(ws, '..', 'outside.png'), 'png')
    const response = await exportReport('notes/report.md')
    expect(response.status).toBe(403)
    expect(helperCalls()).toEqual(['report_export.plan'])
    expect(readdirSync(join(ws, 'notes'))).toEqual(['report.md'])
  })

  it('hands the helper the image it checked, not one swapped in after the check', async () => {
    const { sidecar, exportReport, ws } = await fixture({ writes: ['report.md', 'chart.png'], reads: ['chart.png'] })
    const chart = join(ws, 'notes', 'chart.png')
    writeFileSync(chart, 'checked')
    writeFileSync(join(ws, '..', 'secret.png'), 'secret')
    sidecar.respond('report_export.export', (params) => {
      rmSync(chart)
      symlinkSync(join(ws, '..', 'secret.png'), chart)
      mkdirSync(params.out_dir)
      writeFileSync(join(params.out_dir, 'chart.png'), readFileSync(join(params.base_dir, 'chart.png')))
      return { ok: true, out_dir: params.out_dir, outputs: {} }
    })
    expect((await exportReport('notes/report.md')).status).toBe(200)
    expect(readFileSync(join(ws, 'notes', 'report-export', 'chart.png'), 'utf8')).toBe('checked')
  })

  it('writes nothing outside the workspace when the report\'s folder becomes a link during conversion', async () => {
    const { sidecar, exportReport, ws } = await fixture()
    const outside = join(ws, '..', 'outside-dir')
    mkdirSync(outside)
    sidecar.respond('report_export.export', (params) => {
      renameSync(join(ws, 'notes'), join(ws, 'notes-moved'))
      symlinkSync(outside, join(ws, 'notes'))
      mkdirSync(params.out_dir)
      writeFileSync(join(params.out_dir, 'report.md'), readFileSync(params.report))
      return { ok: true, out_dir: params.out_dir, outputs: { md: { path: join(params.out_dir, 'report.md') } } }
    })
    const response = await exportReport('notes/report.md')
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response.status).toBeLessThan(500)
    expect(readdirSync(outside)).toEqual([])
  })

  it('refuses a second export while one runs, and takes one again once it ends', async () => {
    const { sidecar, exportReport, helperCalls } = await fixture()
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    sidecar.respond('report_export.plan', async () => {
      await held
      return { ok: true, writes: ['report.md'], reads: [], unavailable_codes: {} }
    })
    const first = exportReport('notes/report.md')
    await expect.poll(helperCalls).toEqual(['report_export.plan'])
    expect((await exportReport('notes/report.md')).status).toBe(429)
    expect(helperCalls()).toEqual(['report_export.plan'])
    release()
    expect((await first).status).toBe(200)
    expect((await exportReport('notes/report.md')).status).toBe(200)
  })

  it('offers no export and runs no helper on an Agent without one', async () => {
    const { session, exportReport, helperCalls } = await fixture({ supported: false })
    const read = await (await server!.get(`/api/file?session_id=${session.session_id}&path=notes/report.md`)).json() as { export?: ReportExportCapability }
    expect(read.export).toEqual(contract.unsupported)
    const response = await exportReport('notes/report.md')
    expect(response.status).toBe(409)
    expect(helperCalls()).toEqual([])
  })
})
