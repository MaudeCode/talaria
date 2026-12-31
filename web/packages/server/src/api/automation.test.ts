import { useJsonStorage, useSelectedStorage } from '../test/storage.js'
import { JsonDocuments } from '../sessions/storage/json-documents.js'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { request } from 'node:http'
import { deflateRawSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { SidecarMethodName, SidecarResultInput } from '@maudecode/talaria-web-contracts'
import { FakeSidecar } from '../sidecar/fake.js'
import { SidecarError } from '../sidecar/client.js'
import { bootTestServer, type SseFrame, type TestServer, openStateDb, freshCronListingsPerTest, post, json } from '../test/harness.js'
import { completedAtSeconds, jobFieldUpdates } from '../tools/crons.js'
import { readZip } from '../workspace/unzip.js'
import { ExtensionService, normalizeLoopbackOrigin, normalizeProxyPath, isSafeRelativePath } from '../tools/extensions.js'
import type { PtyModuleLike, PtyProcessLike } from '../tools/terminal.js'
import { TerminalRegistry, type TerminalItem, type TerminalSession } from '../tools/terminal.js'
import { crc32 } from '../workspace/zip.js'
import { deferred } from '../test/deferred.js'
import { tempDir } from '../test/temp-dir.js'

useJsonStorage()

type Json = Record<string, unknown>
const TERMINAL_BACKLOG_BYTES = 2 * 1024 * 1024
const utf8Bytes = (texts: unknown[]): number => texts.reduce<number>((sum, text) => sum + Buffer.byteLength(String(text)), 0)
const terminalReplay = (term: TerminalSession): TerminalItem[] => { const items: TerminalItem[] = []; term.subscribe(null, (item) => items.push(item))(); return items }

class FakePtyProcess implements PtyProcessLike {
  pid = 4242
  written: string[] = []
  size = { cols: 0, rows: 0 }
  resizes: { cols: number; rows: number }[] = []
  private dataCb: ((data: string) => void) | null = null
  private exitCb: ((e: { exitCode: number; signal?: number }) => void) | null = null
  killed: string[] = []
  write(data: string): void { this.written.push(data); this.dataCb?.(`echo:${data}`) }
  resize(cols: number, rows: number): void { this.size = { cols, rows }; this.resizes.push({ cols, rows }) }
  kill(signal?: string): void { this.killed.push(signal ?? 'SIGTERM') }
  onData(cb: (data: string) => void): void { this.dataCb = cb }
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void { this.exitCb = cb }
  emit(text: string): void { this.dataCb?.(text) }
  exit(code: number, signal?: number): void { this.exitCb?.(signal === undefined ? { exitCode: code } : { exitCode: code, signal }) }
}

function fakePty(): PtyModuleLike & { spawned: FakePtyProcess[]; opts: Json[] } {
  const spawned: FakePtyProcess[] = []
  const opts: Json[] = []
  return { spawned, opts, spawn: (_file, _args, o) => { const p = new FakePtyProcess(); spawned.push(p); opts.push(o); return p } }
}

/** A minimal stored/deflate zip with a central directory, for install tests. */
function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    const compressed = deflateRawSync(data)
    const nameBuf = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(8, 8); local.writeUInt32LE(crc32(data), 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10); central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, nameBuf, compressed)
    centrals.push(central, nameBuf)
    offset += local.length + nameBuf.length + compressed.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

describe('crons, kanban, extensions, terminal', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  let pty: ReturnType<typeof fakePty>
  let zip: Buffer
  let sha: string
  const cronClock = freshCronListingsPerTest()
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    pty = fakePty()
    zip = makeZip({ 'ext-one/manifest.json': JSON.stringify({ version: '1.2.3', name: 'Ext One', scripts: ['main.js'], sidecar: { type: 'loopback', origin: 'http://127.0.0.1:4567' } }), 'ext-one/main.js': 'console.log(1)', ...Object.fromEntries(['x.svg', 'x.html', 'x.xml', 'x.txt', 'x.css', 'x.json', 'x.woff2', 'x.png'].map((name) => [`ext-one/${name}`, '<svg xmlns="http://www.w3.org/2000/svg"><script href="main.js"/></svg>'])) })
    sha = (await import('node:crypto')).createHash('sha256').update(zip).digest('hex')
    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/registry.json')) return Promise.resolve(new Response(JSON.stringify({ extensions: [{ id: 'ext-one' }] }), { status: 200 }))
      if (url.endsWith('/ext-one.zip')) return Promise.resolve(new Response(zip, { status: 200 }))
      if (url.endsWith('/big.zip')) return Promise.resolve(new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024 * 1024)) } }), { status: 200 }))
      if (url === 'http://127.0.0.1:4567/redirect') return Promise.resolve(new Response(null, { status: 302, headers: { location: '/ping?via=redirect' } }))
      if (url === 'http://127.0.0.1:4567/redirect-out') return Promise.resolve(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9999/ping' } }))
      if (url === 'http://127.0.0.1:4567/loop') return Promise.resolve(new Response(null, { status: 302, headers: { location: '/loop' } }))
      if (url === 'http://127.0.0.1:4567/page') return Promise.resolve(new Response('<script>alert(document.cookie)</script>', { status: 200, headers: { 'content-type': 'text/html', 'content-security-policy': "script-src 'unsafe-inline'", 'content-security-policy-report-only': 'default-src *', 'x-frame-options': 'ALLOWALL', 'x-content-type-options': 'sniff', 'referrer-policy': 'unsafe-url', 'permissions-policy': 'camera=*', 'report-to': '{}', 'content-disposition': 'inline' } }))
      if (url === 'http://127.0.0.1:4567/data') return Promise.resolve(new Response('{"ok":true}', { status: 201, headers: { 'content-type': 'application/json' } }))
      if (url === 'http://127.0.0.1:4567/big') return Promise.resolve(new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(64 * 1024)) } }), { status: 200, headers: { 'content-type': 'application/octet-stream' } }))
      if (url.startsWith('http://127.0.0.1:4567/')) {
        const sent = new Headers(init?.headers ?? {})
        return Promise.resolve(new Response(`proxied ${init?.method ?? 'GET'} ${url.slice('http://127.0.0.1:4567'.length)}${sent.has('x-client-hop') ? ` hop=${sent.get('x-client-hop') ?? ''}` : ''}`, { status: 200, headers: { 'content-type': 'text/plain', 'set-cookie': 'leak=1', 'x-hermes-secret': 'x' } }))
      }
      return Promise.resolve(new Response('nope', { status: 404 }))
    }
    s = await bootTestServer({ sidecar, now: cronClock.now, deps: (deps) => { (deps as { fetch: typeof fetch }).fetch = fakeFetch } })
    ;(s.deps as { terminals: TerminalRegistry }).terminals = new TerminalRegistry({ env: { PATH: '/usr/bin:/bin', SHELL: '/bin/sh', HOME: s.state, SECRET: 'no' }, now: () => Date.now(), log: () => undefined, pty })
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
    sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: {} }))
    sidecar.respond('config.set', (params) => ({ ok: true as const, path: join(params.profile_home, 'config.yaml') }))
  })
  afterAll(() => s.close())

  it('lists the shared cron-jobs fixture as its view, the job list the App decodes (TAL-3025)', async () => {
    const fixture = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/cron-jobs.json', import.meta.url), 'utf8')) as { agent: SidecarResultInput<'cron.list'>; view: Json }
    sidecar.respond('cron.list', () => fixture.agent)
    expect(await json(await s.get('/api/crons'))).toEqual(fixture.view)
  })

  it('cron create/update split a picked `@provider:model` id exactly as a chat request does (TAL-301)', async () => {
    const jobs = new Map<string, Json>()
    sidecar.respond('cron.list', () => ({ jobs: [...jobs.values()] as never[] }))
    sidecar.respond('cron.create', (params) => { const job = { id: `m${String(jobs.size + 1)}`, name: null, profile: null, toast_notifications: true, monitor: '', continuity: false, ...(params.job as Json), context_from: [] }; jobs.set(job.id, job); return { job: job } })
    sidecar.respond('cron.get', (params) => ({ job: (jobs.get(params.job_id) ?? null) as never }))
    sidecar.respond('cron.update', (params) => { const job = jobs.get(params.job_id); if (!job) throw new SidecarError('Job not found', { condition: 'not_found' }); Object.assign(job, params.updates); return { job: job as never } })
    const chat = (id: string): [string | null, string | null] => s.deps.sessions.deps.modelStateFromRequest(id, undefined, null)
    for (const id of ['@ollama:llama3:8b', '@custom:localhost:8080:m', '@gemini:gemini-2.5-flash']) {
      const created = (await json(await post(s, '/api/crons/create', { schedule: 'every 1h', prompt: 'hi', model: id, provider: 'stale' }))).job as Json
      const [model, provider] = chat(id)
      expect(jobs.get(String(created.id))).toMatchObject({ model, provider })
      expect(created).toMatchObject({ model, provider })
    }
    expect(jobs.get('m1')).toMatchObject({ model: 'llama3:8b', provider: 'ollama' })
    expect(jobs.get('m2')).toMatchObject({ model: 'm', provider: 'custom:localhost:8080' })
    // A bare id keeps its explicit provider.
    await post(s, '/api/crons/update', { job_id: 'm1', model: 'gemini-2.5-flash', provider: 'google' })
    expect(jobs.get('m1')).toMatchObject({ model: 'gemini-2.5-flash', provider: 'google' })
    await post(s, '/api/crons/update', { job_id: 'm1', model: '@ollama:llama3:8b' })
    expect(jobs.get('m1')).toMatchObject({ model: 'llama3:8b', provider: 'ollama' })
    // A job an older client stored with a qualified id reads back as a bare model and its provider.
    jobs.set('legacy', { id: 'legacy', name: 'legacy', profile: null, schedule: 'every 1h', prompt: 'x', toast_notifications: true, monitor: '', continuity: false, context_from: [], model: '@custom:localhost:8080:m', provider: 'custom' })
    const listed = ((await json(await s.get('/api/crons'))).jobs as Json[]).find((j) => j.id === 'legacy')
    expect(listed).toMatchObject({ model: 'm', provider: 'custom:localhost:8080' })
  })

  it('cron create/update refuse scheduler bookkeeping fields before any cron write, and forward the editable ones (TAL-2297)', async () => {
    const jobs = new Map<string, Json>([['b1', { id: 'b1', name: 'Synthetic', profile: null, schedule: 'every 1h', prompt: 'say hi', toast_notifications: true, monitor: '', continuity: false, context_from: [] }]])
    sidecar.respond('cron.list', () => ({ jobs: [...jobs.values()] as never[] }))
    sidecar.respond('cron.update', (params) => { const job = jobs.get(params.job_id)!; Object.assign(job, params.updates); return { job: job as never } })
    const writes = () => sidecar.calls.filter((call) => call.method === 'cron.create' || call.method === 'cron.update').length
    const before = writes()
    for (const [path, body, field] of [
      ['/api/crons/update', { job_id: 'b1', manual_run_prompt: 'unscanned extra input' }, 'manual_run_prompt'],
      ['/api/crons/update', { job_id: 'b1', fire_claim: { by: 'synthetic-claim' } }, 'fire_claim'],
      ['/api/crons/update', { job_id: 'b1', owner_profile: 'other' }, 'owner_profile'],
      ['/api/crons/create', { schedule: 'every 1h', prompt: 'say hi', last_run_at: null }, 'last_run_at'],
    ] as const) {
      const res = await post(s, path, body)
      expect(res.status, field).toBe(400)
      expect(String((await json(res)).error), field).toContain(field)
    }
    expect(writes()).toBe(before)
    expect((await post(s, '/api/crons/update', { job_id: 'b1', enabled_toolsets: [], wrap_response: false, toast_notifications: false })).status).toBe(200)
    expect(jobs.get('b1')).toMatchObject({ enabled_toolsets: [], wrap_response: false, toast_notifications: false })
  })

  it('refuses manual cron admission during an update before reading or dispatching cron state', async () => {
    const job = { id: 'update-guard-job', name: 'Synthetic task', profile: null, toast_notifications: true, monitor: '', continuity: false }
    sidecar.respond('cron.list', (params) => ({ jobs: params.profile_home === s.deps.config.hermesHome ? [job] : [] }))
    sidecar.respond('cron.get', () => ({ job }))
    sidecar.respond('cron.status', (params) => params.job_id ? { job_id: params.job_id, running: false, elapsed: 0 } : { running: {} })
    sidecar.respond('cron.run', (params) => ({ job_id: params.job_id, status: 'completed', success: true, error: null, delivery_error: null }))
    const guard = vi.spyOn(s.deps.updates, 'blocksNewWork').mockReturnValue(true)
    const before = sidecar.calls.length
    try {
      const response = await post(s, '/api/crons/run', { job_id: job.id })
      expect(response.status).toBe(503)
      expect(sidecar.calls.slice(before).filter((call) => call.method.startsWith('cron.'))).toEqual([])
      expect(s.deps.sessions.deps.runtime.runningCronJobs.has(job.id)).toBe(false)
    } finally { guard.mockRestore() }
  })

  it('ships whether Run now may start each task and answers a refused run with its reason (TAL-2642)', async () => {
    const base = { profile: null, toast_notifications: true, monitor: '', continuity: false, schedule: { kind: 'cron', expr: '0 9 * * *' } }
    const listed = [
      { ...base, id: 'runnable-job', name: 'Runnable', enabled: true, state: 'scheduled', run_now_refusal: null },
      { ...base, id: 'paused-job', name: 'Paused', enabled: false, state: 'paused', paused_at: '2026-11-01T00:00:00+00:00', run_now_refusal: 'paused' as const },
      { ...base, id: 'disabled-job', name: 'Disabled', enabled: false, state: 'scheduled', run_now_refusal: 'disabled' as const },
      { ...base, id: 'terminal-job', name: 'Terminal', enabled: false, state: 'completed', run_now_refusal: 'terminal' as const },
    ]
    sidecar.respond('cron.list', (params) => ({ jobs: params.profile_home === s.deps.config.hermesHome ? listed : [] }))
    sidecar.respond('cron.get', (params) => ({ job: listed.find((job) => job.id === params.job_id) ?? null }))
    sidecar.respond('cron.status', (params) => params.job_id ? { job_id: params.job_id, running: false, elapsed: 0 } : { running: {} })
    sidecar.respond('cron.run', () => { throw new SidecarError('This task is paused. Resume it to run it now.', { condition: 'cron_not_runnable', data: { reason: 'paused' } }) })
    const jobs = (await json(await s.get('/api/crons'))).jobs as Json[]
    expect(Object.fromEntries(jobs.map((job) => [job.id, [job.can_run_now, job.run_now_refusal]]))).toEqual({
      'runnable-job': [true, null], 'paused-job': [false, 'paused'], 'disabled-job': [false, 'disabled'], 'terminal-job': [false, 'terminal'],
    })
    const response = await post(s, '/api/crons/run', { job_id: 'paused-job' })
    expect(response.status).toBe(409)
    expect(await json(response)).toMatchObject({ error: 'This task is paused. Resume it to run it now.', code: 'cron_not_runnable', reason: 'paused' })
    expect(s.deps.sessions.deps.runtime.runningCronJobs.has('paused-job')).toBe(false)
  })

  it('routes retained deleted-job recovery through HTTP lookups and permits another unverified retry', async () => {
    const snapshot = { id: 'retained-job', name: 'Retained task', profile: null, toast_notifications: true, monitor: '', continuity: false,
      state: 'paused', enabled: false, running_elsewhere: false, last_run_at: null, last_status: 'error', last_error: 'Manual task outcome is unverified' }
    sidecar.respond('cron.list', (params) => ({ jobs: params.profile_home === s.deps.config.hermesHome ? [snapshot] : [] }))
    sidecar.respond('cron.get', () => ({ job: snapshot }))
    sidecar.respond('cron.status', (params) => params.job_id ? { job_id: params.job_id, running: false, elapsed: 0 } : { running: {} })
    let recoveries = 0
    let rejectRecovery: ((error: Error) => void) | undefined
    sidecar.respond('cron.run', (params, emit) => {
      recoveries++
      emit({ event: 'started', data: { job_id: params.job_id } })
      return new Promise((_resolve, reject) => { rejectRecovery = reject })
    })
    const feed = s.deps.events.subscribe()
    onTestFinished(() => { rejectRecovery?.(new Error('test cleanup')); feed.close() })
    expect(await json(await s.get('/api/crons'))).toMatchObject({ jobs: [{ id: snapshot.id, owner_profile: 'default', read_only: false }] })
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await post(s, '/api/crons/run', { job_id: snapshot.id })
      expect(response.status).toBe(200)
      expect(await json(response)).toMatchObject({ ok: true, status: 'running' })
      expect(s.deps.sessions.deps.runtime.runningCronJobs.has(snapshot.id)).toBe(true)
      rejectRecovery!(new SidecarError('Manual task execution is unverified', { condition: 'cron_execution_unverified' }))
      expect((await feed.next())?.reason).toBe('cron_complete')
      expect(s.deps.sessions.deps.runtime.runningCronJobs.has(snapshot.id)).toBe(false)
    }
    expect(recoveries).toBe(2)
  })

  it('crons list merges profiles, create/update translate the form fields, and run-now answers on started', async () => {
    const jobs = new Map<string, Json>()
    sidecar.respond('cron.list', () => ({ jobs: [...jobs.values()] as never[] }))
    sidecar.respond('cron.create', (params) => { const job = { id: 'job1', name: null, profile: null, toast_notifications: true, monitor: '', continuity: false, ...(params.job as Json), context_from: (params.job as Json).context_from ?? [] }; jobs.set('job1', job); return { job: job } })
    sidecar.respond('cron.get', (params) => ({ job: (jobs.get(params.job_id) ?? null) as never }))
    sidecar.respond('cron.update', (params) => { const job = jobs.get(params.job_id); if (!job) throw new SidecarError('Job not found', { condition: 'not_found' }); Object.assign(job, params.updates); return { job: job as never } })
    let res = await post(s, '/api/crons/create', { schedule: 'every 1h', prompt: 'hi', monitor: 'https://x.example/m', continuity: true, toast_notifications: false })
    expect(res.status).toBe(200)
    let body = await json(res)
    expect(body.job).toMatchObject({ id: 'job1', monitor: 'https://x.example/m', continuity: true, toast_notifications: false })
    expect(jobs.get('job1')).toMatchObject({ monitor_url: 'https://x.example/m', monitor_script: '', context_from: ['self'] })
    res = await post(s, '/api/crons/create', { prompt: 'x' })
    expect(res.status).toBe(400)
    res = await post(s, '/api/crons/update', { job_id: 'job1', name: 'renamed', continuity: false, model: '' })
    body = await json(res)
    expect(body.job).toMatchObject({ name: 'renamed', continuity: false })
    expect(jobs.get('job1')).toMatchObject({ context_from: [], model: null })
    res = await post(s, '/api/crons/update', { job_id: 'ghost' })
    expect(res.status).toBe(404)
    res = await s.get('/api/crons')
    body = await json(res)
    expect(body.active_profile).toBe('default')
    expect((body.jobs as Json[])[0]).toMatchObject({ id: 'job1', owner_profile: 'default', read_only: false })
    sidecar.respond('cron.status', (params) => (params.job_id ? { job_id: params.job_id, running: false, elapsed: 0 } : { running: {} }))
    const complete = deferred()
    const feed = s.deps.events.subscribe()
    onTestFinished(() => { complete.resolve(); feed.close() })
    sidecar.respond('cron.run', async (params, emit) => {
      emit({ event: 'started', data: { job_id: params.job_id } })
      await complete.promise
      return { job_id: params.job_id, status: 'completed', success: true, error: null, delivery_error: null }
    })
    res = await post(s, '/api/crons/run', { job_id: 'job1' })
    expect(await json(res)).toEqual({ ok: true, job_id: 'job1', status: 'running' })
    // While the run is live the session list stamps `cron_running`; completion publishes `cron_complete`.
    expect(s.deps.sessions.deps.runtime.runningCronJobs.has('job1')).toBe(true)
    expect(s.deps.updates.blockedResponse('webui')).toMatchObject({ restart_blocked: true, active_cron_jobs: 1 })
    complete.resolve()
    const event = await feed.next()
    expect(event?.reason).toBe('cron_complete')
    expect(s.deps.sessions.deps.runtime.runningCronJobs.has('job1')).toBe(false)
    expect(s.deps.updates.blockedResponse('webui')).toBeNull()
    res = await post(s, '/api/crons/run', { job_id: 'nope' })
    expect(res.status).toBe(404)
    // A run that never starts is an error response, not `{ok:false,status:"error"}` behind a 200.
    sidecar.respond('cron.run', () => { throw new SidecarError('sidecar busy', { condition: 'sidecar_busy' }) })
    res = await post(s, '/api/crons/run', { job_id: 'job1' })
    expect(res.status).toBe(500)
    expect((await json(res)).error).toBe('sidecar busy')
    expect(s.deps.updates.blockedResponse('webui')).toBeNull()
    let dispatched!: () => void
    const dispatch = new Promise<void>((resolve) => { dispatched = resolve })
    let rejectRun!: (error: Error) => void
    sidecar.respond('cron.run', () => { dispatched(); return new Promise((_resolve, reject) => { rejectRun = reject }) })
    const pending = post(s, '/api/crons/run', { job_id: 'job1' })
    await dispatch
    // The RPC owns work before its started event, too; a failed start releases it.
    try {
      expect(s.deps.updates.blockedResponse('webui')).toMatchObject({ restart_blocked: true, active_cron_jobs: 1 })
      expect(await json(await post(s, '/api/crons/run', { job_id: 'job1' }))).toMatchObject({ status: 'already_running' })
    } finally {
      rejectRun(new Error('synthetic start failure'))
      expect((await pending).status).toBe(500)
    }
    expect(s.deps.updates.blockedResponse('webui')).toBeNull()
    let validating!: () => void
    const validation = new Promise<void>((resolve) => { validating = resolve })
    let rejectValidation!: (error: Error) => void
    sidecar.respond('cron.get', () => { validating(); return new Promise((_resolve, reject) => { rejectValidation = reject }) })
    const pendingValidation = post(s, '/api/crons/run', { job_id: 'job1' })
    await validation
    try {
      expect(s.deps.updates.blockedResponse('webui')).toMatchObject({ restart_blocked: true, active_cron_jobs: 1 })
    } finally {
      rejectValidation(new Error('synthetic validation failure'))
      expect((await pendingValidation).status).toBe(404)
    }
    expect(s.deps.updates.blockedResponse('webui')).toBeNull()
    res = await s.get('/api/crons/history?job_id=../x')
    expect(res.status).toBe(400)
    res = await s.get('/api/crons/delivery-options')
    expect(((await json(res)).platforms as Json[]).map((p) => p.value)).toContain('local')
    expect(jobFieldUpdates({ monitor: '', continuity: true }, ['x'])).toEqual({ monitor_script: '', monitor_url: '', context_from: ['x', 'self'] })
  })

  it('crons/recent answers each active-profile job\'s latest completion, newest first, with the server outcome and newest cron session', async () => {
    const home = s.deps.profileHome('default')
    const db = openStateDb(join(home, 'state.db'))
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, message_count INTEGER)')
    const insert = db.prepare('INSERT INTO sessions (id, source, started_at, message_count) VALUES (?, ?, ?, ?)')
    insert.run('cron_a_1', 'cron', 10, 2)
    insert.run('cron_a_2', 'cron', 20, 4)
    // `a_b` owns its own sessions even though they also start with `cron_a_`.
    insert.run('cron_a_b_1', 'cron', 30, 9)
    insert.run('cron_b_1', 'CLI', 40, 1)
    db.close()
    const job = (fields: Json): Json => ({ profile: null, toast_notifications: true, monitor: '', continuity: false, ...fields })
    sidecar.respond('cron.list', () => ({ jobs: ([
      { id: 'a', name: 'A', last_status: 'ok', last_run_at: '2026-01-02T00:00:00Z' },
      { id: 'b', name: 'B', last_status: 'error', last_run_at: 1767312000, last_run: 1767398400 },
      { id: 'c', name: 'C', last_status: 'mystery', last_run_at: 100 },
      { id: 'f', toast_notifications: false, last_run_at: 1767398400 },
      { id: 'g', name: null, last_status: 'Completed', last_run_at: '2026-01-01T00:00:00+00:00' },
      { id: 'legacy-number', last_status: 'ok', last_run: 1767300000 },
      { id: 'legacy-iso', last_status: 'error', last_run_at: null, last_run: '2026-01-02T12:00:00Z' },
      { id: 'legacy-invalid', last_run: '2026-02-30T12:00:00Z' },
      { id: 'a_b', name: 'never ran', last_run_at: null },
      { id: 'd', name: 'bad date', last_run_at: 'not a date', last_run: 1767398400 },
      { id: '', name: 'no id', last_run_at: 1767398400 },
    ] as Json[]).map(job) as never[] }))
    try {
      const calls = sidecar.calls.length
      let res = await s.get('/api/crons/recent')
      let body = await json(res)
      expect(sidecar.calls.slice(calls).filter((c) => c.method === 'cron.list').map((c) => c.params)).toEqual([{ profile_home: home }])
      expect(body.since).toBe(0)
      expect(body.completions).toEqual([
        { job_id: 'f', name: 'Unknown', status: 'unknown', outcome: 'unknown', completed_at: 1767398400, toast_notifications: false, session_id: '' },
        { job_id: 'legacy-iso', name: 'Unknown', status: 'error', outcome: 'failed', completed_at: 1767355200, toast_notifications: true, session_id: '' },
        { job_id: 'a', name: 'A', status: 'ok', outcome: 'succeeded', completed_at: 1767312000, toast_notifications: true, session_id: 'cron_a_2', message_count: 4 },
        { job_id: 'b', name: 'B', status: 'error', outcome: 'failed', completed_at: 1767312000, toast_notifications: true, session_id: '' },
        { job_id: 'legacy-number', name: 'Unknown', status: 'ok', outcome: 'succeeded', completed_at: 1767300000, toast_notifications: true, session_id: '' },
        { job_id: 'g', name: null, status: 'Completed', outcome: 'succeeded', completed_at: 1767225600, toast_notifications: true, session_id: '' },
        { job_id: 'c', name: 'C', status: 'mystery', outcome: 'unknown', completed_at: 100, toast_notifications: true, session_id: '' },
      ])
      body = await json(await s.get('/api/crons/recent?since=1767300000'))
      expect((body.completions as Json[]).map((c) => c.job_id)).toEqual(['f', 'legacy-iso', 'a', 'b'])
      res = await s.get('/api/crons/recent?since=abc')
      expect(res.status).toBe(200)
      body = await json(res)
      expect(body.since).toBe(0)
      expect(body.completions).toHaveLength(7)
      sidecar.respond('cron.list', () => { throw new SidecarError('cron unavailable', { condition: 'cron_unavailable' }) })
      cronClock.skip()
      expect(await json(await s.get('/api/crons/recent?since=5'))).toEqual({ completions: [], since: 5 })
    } finally {
      rmSync(join(home, 'state.db'), { force: true })
    }
  })

  it('crons/recent reads only ISO or numeric completion times, server-local when no offset is given', () => {
    expect(completedAtSeconds('2026-01-02T00:00:00Z')).toBe(1767312000)
    expect(completedAtSeconds('2026-01-02T01:30:00+01:30')).toBe(1767312000)
    expect(completedAtSeconds('2026-01-02T01:30:00.250+0130')).toBe(1767312000.25)
    expect(completedAtSeconds('2026-01-02 00:00:00')).toBe(new Date(2026, 0, 2).getTime() / 1000)
    expect(completedAtSeconds('2026-01-02')).toBe(new Date(2026, 0, 2).getTime() / 1000)
    expect(completedAtSeconds(1767312000.5)).toBe(1767312000.5)
    for (const bad of ['Jan 2 2026', '2026', '2026-02-30', '2026-13-01', '2026-01-02T24:00', 'garbage', '', 0, null, true]) expect(completedAtSeconds(bad), String(bad)).toBeNull()
  })

  it('context-source HTTP responses are computed for the selected execution store', async () => {
    const fixture = new FakeSidecar()
    fixture.respond('profiles.list', ({ base_home }) => ({ profiles: [
      { name: 'default', path: base_home, is_default: true, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 },
      { name: 'research', path: join(base_home, 'profiles', 'research'), is_default: false, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 },
    ] }))
    const server = await bootTestServer({ sidecar: fixture })
    fixture.respond('cron.list', ({ profile_home }) => ({ jobs: (profile_home === server.state ? [
      { id: 'local', name: 'Local' },
    ] : [
      { id: 'editor', name: 'Editor', owner_profile: 'default' }, { id: 'source', name: 'Source', owner_profile: 'default' },
    ]).map((job) => ({ ...job, profile: null, toast_notifications: true, monitor: '', continuity: false })) }))
    try {
      const response = await post(server, '/api/crons/context-sources', { editing_job_id: 'editor', exclude_job_id: 'editor', selected_refs: ['local'] })
      expect(response.status).toBe(200)
      expect(await json(response)).toEqual({ profile: 'research', sources: [{ job_id: 'source', label: 'Source', selectable: true }, { job_id: 'local', label: 'Local', selectable: false }] })
    } finally { await server.close() }
  })

  it('crons/recent reads the request profile\'s cron store and state.db', async () => {
    const defaultHome = s.deps.profileHome('default')
    const workHome = join(defaultHome, 'profiles', 'work')
    const profile = (name: string, path: string, isDefault: boolean): Json => ({ name, path, is_default: isDefault, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 })
    sidecar.respond('profiles.list', () => ({ profiles: [profile('default', defaultHome, true), profile('work', workHome, false)] as never[] }))
    s.deps.profiles.invalidate()
    expect(s.deps.profileHome('work')).toBe(workHome)
    mkdirSync(workHome, { recursive: true })
    const db = openStateDb(join(workHome, 'state.db'))
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, message_count REAL); INSERT INTO sessions VALUES ('cron_w_1', 'cron', 1, 3.7)")
    db.close()
    sidecar.respond('cron.list', (params) => ({ jobs: (params.profile_home === workHome ? [{ id: 'w', name: 'Work', last_status: 'ok', last_run_at: 10 }] : [{ id: 'd', name: 'Default', last_status: 'ok', last_run_at: 10 }]).map((job) => ({ profile: null, toast_notifications: true, monitor: '', continuity: false, ...job })) }))
    try {
      const switched = await post(s, '/api/profile/switch', { name: 'work' })
      expect(switched.status).toBe(200)
      const cookie = (switched.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      const calls = sidecar.calls.length
      const body = await json(await s.get('/api/crons/recent', { headers: { cookie } }))
      expect(sidecar.calls.slice(calls).filter((c) => c.method === 'cron.list').map((c) => c.params)).toEqual([{ profile_home: workHome }, { profile_home: defaultHome }])
      expect(body.completions).toEqual([{ job_id: 'w', name: 'Work', status: 'ok', outcome: 'succeeded', completed_at: 10, toast_notifications: true, session_id: 'cron_w_1', message_count: 3 }])
      expect(((await json(await s.get('/api/crons/recent'))).completions as Json[]).map((c) => c.job_id)).toEqual(['d'])
    } finally {
      rmSync(workHome, { recursive: true, force: true })
      sidecar.respond('profiles.list', () => ({ profiles: [profile('default', defaultHome, true)] as never[] }))
      s.deps.profiles.invalidate()
    }
  })

  it('routes inspection through the active profile and returns shared timing, lineage and card capabilities', async () => {
    sidecar.respond('kanban.inspection', () => ({ nodes: [{ key: 'ops/a', board: 'ops', board_name: 'Operations', task: { id: 'a', title: 'Inspect', status: 'running', priority: 0, claim_live: false, has_completion_evidence: false, agent_move_targets: null, current_run_started_at: 100 } }], edges: [], generated_at: 160, truncated: false, read_only: false }))
    const res = await s.get('/api/kanban/inspection?board=ops&running_only=1&search=%20Insp%20&assignee=ops-bot')
    expect(res.status).toBe(200)
    const params = sidecar.calls.filter(c => c.method === 'kanban.inspection').at(-1)?.params as Json
    // The sidecar filters before the snapshot crosses the RPC; Only mine filters by the active profile.
    expect(params).toMatchObject({ board: 'ops', search: 'Insp', assignee: 'ops-bot' })
    expect(typeof params.profile_home).toBe('string')
    expect(((await json(res)).nodes as Json[])[0]).toMatchObject({ key: 'ops/a', running_lineage: true, timing: { start: 100, end: null, duration_seconds: 60 }, task: { available_actions: { archive: true } } })
    await s.get('/api/kanban/inspection?only_mine=1&assignee=ops-bot')
    expect(sidecar.calls.filter(c => c.method === 'kanban.inspection').at(-1)?.params).toMatchObject({ search: null, assignee: 'default' })
  })

  it('blocks Web updates while an embedded terminal is alive and releases the blocker on exit', () => {
    const term = s.deps.terminals.start('update-blocker', s.state)
    const process = pty.spawned.at(-1)!
    expect(s.deps.updates.blockedResponse('webui')).toMatchObject({ restart_blocked: true, active_terminals: 1 })
    expect(process.killed).toEqual([])
    process.exit(0)
    expect(term.isAlive).toBe(false)
    expect(s.deps.updates.blockedResponse('webui')).toBeNull()
    s.deps.terminals.close('update-blocker')
  })

  it('kanban event stream resumes from a valid Last-Event-ID instead of the original since cursor', async () => {
    const reads: number[] = []
    sidecar.respond('kanban.events', (params) => {
      const since = params.since ?? 0
      reads.push(since)
      const events = since < 901 ? [{ id: 901, task_id: 't_1', run_id: null, kind: 'created', payload: null, created_at: 1 }] : []
      return { events, cursor: events.length ? 901 : since, latest_event_id: 901, read_only: false }
    })
    // Every read below 901 answers one event, so each stream stops at its first `events` frame.
    const open = async (url: string, lastEventId?: string): Promise<{ hello: number; firstRead: number }> => {
      const before = reads.length
      const frames = await s.sse(url, (f: SseFrame) => f.event === 'events', lastEventId === undefined ? {} : { headers: { 'last-event-id': lastEventId } })
      expect(frames.find((f) => f.event === 'events')?.id).toBe('901')
      return { hello: (frames[0]?.data as Json).cursor as number, firstRead: reads[before]! }
    }
    expect(await open('/api/kanban/events/stream?since=10', '900')).toEqual({ hello: 900, firstRead: 900 })
    expect(await open('/api/kanban/events/stream?since=10')).toEqual({ hello: 10, firstRead: 10 })
    for (const bad of ['', 'abc', '-5', '9007199254740993', '1.5']) {
      expect(await open('/api/kanban/events/stream?since=10', bad)).toEqual({ hello: 10, firstRead: 10 })
    }
    expect(await open('/api/kanban/events/stream?since=nope', 'x')).toEqual({ hello: 0, firstRead: 0 })
  })

  it('kanban routes map to the sidecar, including path-parameter actions and the event stream', async () => {
    let res = await s.get('/api/kanban/boards')
    expect(res.status).toBe(200)
    expect(((await json(res)).boards as Json[])[0]).toMatchObject({ slug: 'default', is_current: true })
    res = await s.get('/api/kanban/board?only_mine=1&since=0')
    const body = await json(res)
    expect(body.changed).toBe(true)
    expect(sidecar.calls.find((c) => c.method === 'kanban.board')?.params).toMatchObject({ only_mine: true, since: 0, profile: 'default' })
    sidecar.respond('kanban.task', (params) => { if (params.task_id !== 't_1') throw new SidecarError('task not found', { condition: 'not_found' }); return { task: { id: 't_1', title: 'T', status: 'ready', priority: 1, claim_live: false, has_completion_evidence: false, agent_move_targets: null, current_run_started_at: null }, comments: [], events: [], links: { parents: [], children: [] }, link_tasks: [], runs: [], read_only: false } })
    res = await s.get('/api/kanban/tasks/t_1')
    expect((await json(res)).task).toMatchObject({ id: 't_1' })
    res = await s.get('/api/kanban/tasks/missing')
    expect(res.status).toBe(404)
    res = await post(s, '/api/kanban/tasks', { title: 'new', priority: 2 })
    expect(res.status).toBe(200)
    expect(sidecar.calls.some((c) => c.method === 'kanban.create_task' && (c.params as Json).task && ((c.params as Json).task as Json).title === 'new')).toBe(true)
    sidecar.respond('kanban.patch_task', (params) => { const status = (params.patch as Json).status; return { task: { id: params.task_id, title: 'patched', status: typeof status === 'string' ? status : 'ready', priority: 1, claim_live: false, has_completion_evidence: false, agent_move_targets: null }, read_only: false } })
    res = await post(s, '/api/kanban/tasks/t_1/patch', { status: 'todo' })
    expect((await json(res)).task).toMatchObject({ id: 't_1', status: 'todo' })
    res = await post(s, '/api/kanban/tasks/t_1', { title: 'x' }, {}, 'PATCH')
    expect(res.status).toBe(200)
    sidecar.respond('kanban.task_action', (params) => ({ task: { id: params.task_id, title: 'T', status: params.action === 'block' ? 'blocked' : 'ready', priority: 1, claim_live: false, has_completion_evidence: false, agent_move_targets: null }, read_only: false }))
    res = await post(s, '/api/kanban/tasks/t_1/block', { reason: 'waiting' })
    expect((await json(res)).task).toMatchObject({ status: 'blocked' })
    res = await post(s, '/api/kanban/tasks/t_1/comments', { body: '' })
    expect(res.status).toBe(400)
    res = await post(s, '/api/kanban/links', { parent_id: 'a' })
    expect(res.status).toBe(400)
    res = await post(s, '/api/kanban/boards', { slug: 'experiments', name: 'Experiments' })
    expect((await json(res)).board).toMatchObject({ slug: 'experiments' })
    res = await post(s, '/api/kanban/boards/experiments/switch', {})
    expect(await json(res)).toEqual({ current: 'experiments', read_only: false })
    res = await post(s, '/api/kanban/config', { lane_by_profile: 'yes' }, {}, 'PATCH')
    expect(res.status).toBe(400)
    res = await post(s, '/api/kanban/config', { lane_by_profile: false }, {}, 'PATCH')
    expect((await json(res)).lane_by_profile).toBe(false)
    expect(sidecar.calls.some((c) => c.method === 'config.set' && JSON.stringify(c.params).includes('"lane_by_profile":false'))).toBe(true)
    let seq = 0
    sidecar.respond('kanban.events', (params) => {
      seq += 1
      const since = params.since ?? 0
      const events = seq === 2 && since < 7 ? [{ id: 7, task_id: 't_1', run_id: null, kind: 'created', payload: null, created_at: 1 }] : []
      return { events, cursor: events.length ? 7 : since, latest_event_id: 7, read_only: false }
    })
    const frames = await s.sse('/api/kanban/events/stream?since=3', (f: SseFrame) => f.event === 'events')
    expect(frames[0]).toMatchObject({ event: 'hello', data: { cursor: 3, board: null } })
    // `hello` reports the normalised slug (Python `_resolve_board`), not the raw query text.
    const normalised = await s.sse('/api/kanban/events/stream?board=Default', (f: SseFrame) => f.event === 'hello')
    expect(normalised[0]).toMatchObject({ event: 'hello', data: { board: 'default' } })
    // Path parameters win over same-named body keys; `reason` falls back to `block_reason` when empty.
    sidecar.respond('kanban.task_action', (params) => ({ task: { id: params.task_id, title: 'T', status: 'blocked', priority: 1, block_reason: params.reason, claim_live: false, has_completion_evidence: false, agent_move_targets: null }, read_only: false }))
    const blocked = await json(await post(s, '/api/kanban/tasks/t_1/block', { task_id: 't_other', reason: '', block_reason: 'x' }))
    expect(blocked.task).toMatchObject({ id: 't_1', block_reason: 'x' })
    expect((await json(await s.get('/api/kanban/nope'))).error).toContain('unknown Kanban endpoint: GET /api/kanban/nope')
    sidecar.respond('kanban.board', () => { throw new SidecarError('OperationalError: database is locked', { condition: 'sidecar_error' }) })
    const locked = await s.get('/api/kanban/board')
    expect(locked.status).toBe(500)
    expect(await json(locked)).toEqual({ error: 'Internal server error' })
    const eventsFrame = frames.find((f) => f.event === 'events')
    expect(eventsFrame?.id).toBe('7')
    expect((eventsFrame?.data as Json).cursor).toBe(7)
  })

  it('kanban tasks carry the server-owned card actions and running-exit policy for their status (TAL-557)', async () => {
    const methods = ['kanban.board', 'kanban.task', 'kanban.task_action', 'kanban.patch_task', 'kanban.create_task'] as const
    const saved = methods.map((m) => [m, sidecar.responderFor(m)] as const)
    onTestFinished(() => { for (const [m, r] of saved) sidecar.respond(m, r) })
    const statuses = ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done', 'archived', 'future']
    const task = (id: string, status: string, facts: { claim_live?: boolean; has_completion_evidence?: boolean; agent_move_targets?: string[] | null } = {}) => ({ id, title: id, status, priority: 0, claim_live: false, has_completion_evidence: true, agent_move_targets: null, ...facts })
    // Each column holds the plain case; extra columns cover a running card whose worker still holds the claim, a card with no stored result,
    // a review card with none (approving a review needs no evidence), and an Agent move table narrower than Talaria's policy (TAL-796).
    const columns = [...statuses.map((st) => ({ name: st, label: st, tasks: [task(st, st)] })), { name: 'running-live', label: 'Running', tasks: [task('running-live', 'running', { claim_live: true })] }, { name: 'ready-no-result', label: 'Ready', tasks: [task('ready-no-result', 'ready', { has_completion_evidence: false, agent_move_targets: null })] },
      { name: 'review-no-result', label: 'Review', tasks: [task('review-no-result', 'review', { has_completion_evidence: false, agent_move_targets: null })] }, { name: 'todo-narrow', label: 'Todo', tasks: [task('todo-narrow', 'todo', { agent_move_targets: ['ready', 'scheduled'] })] }]
    sidecar.respond('kanban.board', () => ({ changed: true, columns, tenants: [], assignees: [], latest_event_id: 1, read_only: false, filters: { tenant: null, assignee: null, include_archived: true, only_mine: false, profile: null } }))
    const board = await json(await s.get('/api/kanban/board?include_archived=1'))
    const policy = Object.fromEntries((board.columns as Json[]).map((c) => { const t = (c.tasks as Json[])[0]!; return [String(c.name), { actions: t.available_actions, confirm: t.requires_running_exit_confirmation }] }))
    const a = (block: boolean, unblock: boolean, complete: boolean, archive: boolean, move_to: string[]) => ({ block, unblock, complete, archive, move_to })
    expect(policy).toEqual({
      triage: { actions: a(false, false, false, true, ['todo', 'ready']), confirm: false },
      todo: { actions: a(false, false, false, true, ['triage', 'ready']), confirm: false },
      // Ready from scheduled is the Agent's unblock; review reopens only to ready, so Talaria offers just that.
      scheduled: { actions: a(false, false, false, true, ['triage', 'todo', 'ready']), confirm: false },
      ready: { actions: a(true, false, true, true, ['triage', 'todo']), confirm: false },
      running: { actions: a(true, false, true, true, ['triage', 'todo', 'ready']), confirm: true },
      blocked: { actions: a(false, true, true, true, ['triage', 'todo']), confirm: false },
      review: { actions: a(false, false, true, true, ['ready']), confirm: false },
      done: { actions: a(false, false, false, true, ['triage', 'todo', 'ready']), confirm: false },
      archived: { actions: a(false, false, false, false, ['triage', 'todo', 'ready']), confirm: false },
      future: { actions: a(false, false, false, false, []), confirm: false },
      'running-live': { actions: a(false, false, false, true, []), confirm: true },
      'ready-no-result': { actions: a(true, false, false, true, ['triage', 'todo']), confirm: false },
      'review-no-result': { actions: a(false, false, true, true, ['ready']), confirm: false },
      'todo-narrow': { actions: a(false, false, false, true, ['ready']), confirm: false },
    })
    // The Agent's move table stays behind the server's policy.
    expect((board.columns as Json[]).flatMap((c) => c.tasks as Json[]).some((t) => 'agent_move_targets' in t)).toBe(false)
    expect(board.bulk_move_targets).toEqual(['triage', 'todo', 'ready', 'blocked', 'done'])
    // A new task starts only where a plain write can put it (TAL-796).
    expect(board.create_statuses).toEqual(['triage', 'todo', 'ready', 'blocked'])
    sidecar.respond('kanban.board', () => ({ changed: false, latest_event_id: 1, read_only: false }))
    expect((await json(await s.get('/api/kanban/board?since=1'))).bulk_move_targets).toEqual(['triage', 'todo', 'ready', 'blocked', 'done'])
    // Detail and every mutation envelope carry the policy of the status the server returned.
    // The detail names the newest Block or Unblock event, so a client whose write outcome was lost can confirm it landed.
    const events = [{ id: 3, task_id: 't_1', run_id: null, kind: 'blocked', payload: null, created_at: 1 }, { id: 7, task_id: 't_1', run_id: null, kind: 'unblocked', payload: null, created_at: 2 }, { id: 9, task_id: 't_1', run_id: null, kind: 'commented', payload: null, created_at: 3 }]
    sidecar.respond('kanban.task', () => ({ task: { ...task('t_1', 'running'), current_run_started_at: 1 }, comments: [], events, links: { parents: [], children: [] }, link_tasks: [], runs: [], read_only: false }))
    expect((await json(await s.get('/api/kanban/tasks/t_1'))).last_card_action).toEqual({ action: 'unblock', event_id: 7 })
    expect((await json(await s.get('/api/kanban/tasks/t_1'))).task).toMatchObject({ requires_running_exit_confirmation: true, available_actions: { block: true, move_to: ['triage', 'todo', 'ready'] } })
    // Unblock lands where the Agent re-gates it (here `todo`), and the actions follow that status.
    sidecar.respond('kanban.task_action', (params) => ({ task: { id: params.task_id, title: 'T', status: params.action === 'block' ? 'blocked' : 'todo', priority: 0, claim_live: false, has_completion_evidence: false, agent_move_targets: null }, read_only: false }))
    expect((await json(await post(s, '/api/kanban/tasks/t_1/unblock', {}))).task).toMatchObject({ status: 'todo', available_actions: a(false, false, false, true, ['triage', 'ready']) })
    expect((await json(await post(s, '/api/kanban/tasks/t_1/block', {}))).task).toMatchObject({ available_actions: { unblock: true } })
    // Leaving Running needs the client's confirmation; the sidecar judges it on the row the write sees.
    const blockCalls = () => sidecar.calls.filter((c) => c.method === 'kanban.task_action' && (c.params as Json).action === 'block').map((c) => (c.params as Json).confirm_running_exit)
    await post(s, '/api/kanban/tasks/t_1/block', { confirm_running_exit: true })
    expect(blockCalls().slice(-2)).toEqual([false, true])
    sidecar.respond('kanban.patch_task', (params) => ({ task: { id: params.task_id, title: 'T', status: String((params.patch as Json).status), priority: 0, claim_live: false, has_completion_evidence: false, agent_move_targets: null }, read_only: false }))
    expect((await json(await post(s, '/api/kanban/tasks/t_1/patch', { status: 'done' }))).task).toMatchObject({ available_actions: { complete: false, archive: true } })
    expect((await json(await post(s, '/api/kanban/tasks/t_1', { status: 'archived' }, {}, 'PATCH'))).task).toMatchObject({ available_actions: { archive: false } })
    sidecar.respond('kanban.create_task', () => ({ task: { id: 't_new', title: 'N', status: 'triage', priority: 0, claim_live: false, has_completion_evidence: false, agent_move_targets: null }, read_only: false }))
    expect((await json(await post(s, '/api/kanban/tasks', { title: 'N' }))).task).toMatchObject({ available_actions: { move_to: ['todo', 'ready'] } })
  })

  it('serves the shared kanban-card fixture: a running card on the board, its detail and a comment write (TAL-3025)', async () => {
    interface Fixture<M extends SidecarMethodName> { agent: SidecarResultInput<M>; view: Json }
    const fixture = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/kanban-card.json', import.meta.url), 'utf8')) as { board: Fixture<'kanban.board'>; detail: Fixture<'kanban.task'>; comment: Fixture<'kanban.comment'> }
    const methods = ['kanban.board', 'kanban.task', 'kanban.comment'] as const
    const saved = methods.map((m) => [m, sidecar.responderFor(m)] as const)
    onTestFinished(() => { for (const [m, r] of saved) sidecar.respond(m, r) })
    sidecar.respond('kanban.board', () => fixture.board.agent)
    sidecar.respond('kanban.task', () => fixture.detail.agent)
    sidecar.respond('kanban.comment', () => fixture.comment.agent)
    const views = {
      board: await json(await s.get('/api/kanban/board')),
      detail: await json(await s.get('/api/kanban/tasks/t_run')),
      comment: await json(await post(s, '/api/kanban/tasks/t_run/comments', { body: 'Use the changelog fragments.' })),
    }
    expect(views).toEqual({ board: fixture.board.view, detail: fixture.detail.view, comment: fixture.comment.view })
  })

  it('kanban search, profile lanes, stats totals, removable boards and board slugs are server-owned (TAL-567)', async () => {
    const methods = ['kanban.board', 'kanban.stats', 'kanban.boards', 'kanban.create_board', 'config.get', 'config.set'] as const
    const saved = methods.map((m) => [m, sidecar.responderFor(m)] as const)
    onTestFinished(() => { for (const [m, r] of saved) sidecar.respond(m, r) })
    // The saved view lives in config.yaml; this config keeps what the PATCH writes.
    let stored: Json = {}
    sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: stored }))
    sidecar.respond('config.set', (params) => { stored = params.config; return { ok: true as const, path: join(params.profile_home, 'config.yaml') } })
    const task = (id: string, status: string, extra: Json = {}) => ({ id, title: `Task ${id}`, status, priority: 0, claim_live: false, has_completion_evidence: false, agent_move_targets: null, ...extra })
    const columns = [
      { name: 'todo', label: 'Todo', tasks: [task('t_1', 'todo', { assignee: 'builder', body: 'Fix the Login flow' }), task('t_2', 'todo', { tenant: 'acme' })] },
      { name: 'ready', label: 'Ready', tasks: [task('t_3', 'ready', { assignee: 'reviewer' }), task('t_4', 'ready', { assignee: 'builder' })] },
    ]
    sidecar.respond('kanban.board', () => ({ changed: true, columns, tenants: ['acme'], assignees: ['builder', 'reviewer'], latest_event_id: 4, read_only: false, filters: { tenant: null, assignee: null, include_archived: false, only_mine: false, profile: null } }))
    const ids = (cols: Json[]) => cols.map((c) => [c.name, (c.tasks as Json[]).map((t) => t.id)])

    // Search matches id, title, body, assignee and tenant, case-insensitively, and keeps every column.
    await post(s, '/api/kanban/config', { lane_by_profile: false }, {}, 'PATCH')
    let board = await json(await s.get('/api/kanban/board?search=LOGIN'))
    expect(ids(board.columns as Json[])).toEqual([['todo', ['t_1']], ['ready', []]])
    expect(ids((await json(await s.get('/api/kanban/board?search=acme'))).columns as Json[])).toEqual([['todo', ['t_2']], ['ready', []]])
    expect(ids((await json(await s.get('/api/kanban/board?search=%20t_3%20'))).columns as Json[])).toEqual([['todo', []], ['ready', ['t_3']]])
    expect(board).toMatchObject({ lane_by_profile: false, tenants: ['acme'] })
    expect(board.lanes).toBeUndefined()

    // Lanes by profile: one lane per assignee in name order, unassigned last, each with every column and its own count.
    await post(s, '/api/kanban/config', { lane_by_profile: true }, {}, 'PATCH')
    board = await json(await s.get('/api/kanban/board'))
    expect(board.lane_by_profile).toBe(true)
    expect((board.lanes as Json[]).map((l) => [l.assignee, l.count, ids(l.columns as Json[])])).toEqual([
      ['builder', 2, [['todo', ['t_1']], ['ready', ['t_4']]]],
      ['reviewer', 1, [['todo', []], ['ready', ['t_3']]]],
      [null, 1, [['todo', ['t_2']], ['ready', []]]],
    ])
    expect(((board.lanes as Json[])[0]!.columns as Json[])[0]).toMatchObject({ tasks: [{ id: 't_1', available_actions: { archive: true } }] })
    // A board with no matching tasks still ships one empty lane, so its columns and empty states render.
    expect((await json(await s.get('/api/kanban/board?search=nothing-matches'))).lanes).toEqual([{ assignee: null, count: 0, columns: [{ name: 'todo', label: 'Todo', tasks: [] }, { name: 'ready', label: 'Ready', tasks: [] }] }])
    // Lanes follow the search too.
    expect((await json(await s.get('/api/kanban/board?search=reviewer'))).lanes).toMatchObject([{ assignee: 'reviewer', count: 1 }])
    sidecar.respond('kanban.board', () => ({ changed: false, latest_event_id: 4, read_only: false }))
    expect(await json(await s.get('/api/kanban/board?since=4'))).toMatchObject({ changed: false, lane_by_profile: true })

    // Stats carry the total and the counts in board-column order, unknown statuses after.
    sidecar.respond('kanban.stats', () => ({ by_status: { done: 2, review: 4, blocked: 1, triage: 3, zeta: 1, scheduled: 5 }, by_assignee: {}, column_order: ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done'] }))
    const stats = await json(await s.get('/api/kanban/stats'))
    expect(stats).toMatchObject({ total: 16, status_counts: [{ status: 'triage', count: 3 }, { status: 'scheduled', count: 5 }, { status: 'blocked', count: 1 }, { status: 'review', count: 4 }, { status: 'done', count: 2 }, { status: 'zeta', count: 1 }] })
    expect(stats.column_order).toBeUndefined()

    // Every board says whether it can be removed; the default board and an archived one (TAL-795) cannot.
    // The shared fixture pins both views the App renders: its boards and a laned board (TAL-2996).
    const views = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/kanban-board-view.json', import.meta.url), 'utf8')) as { boards: { agent: SidecarResultInput<'kanban.boards'>; view: Json }; laned_board: { agent: SidecarResultInput<'kanban.board'>; view: Json } }
    sidecar.respond('kanban.boards', () => views.boards.agent)
    const boards = await json(await s.get('/api/kanban/boards?include_archived=1'))
    expect((boards.boards as Json[]).map((b) => [b.slug, b.removable])).toEqual([['default', false], ['ops', true], ['old', false]])
    expect(boards).toEqual(views.boards.view)
    sidecar.respond('kanban.board', () => views.laned_board.agent)
    expect(await json(await s.get('/api/kanban/board'))).toEqual(views.laned_board.view)

    // A board created with only a name gets its slug from the server.
    sidecar.respond('kanban.create_board', (params) => ({ board: { slug: String((params.board_spec as Json).slug) }, current: 'x', read_only: false }))
    expect((await json(await post(s, '/api/kanban/boards', { name: '  Q3 Launch: Ops!  ' }))).board).toEqual({ slug: 'q3-launch-ops' })
    expect((await json(await post(s, '/api/kanban/boards', { name: 'Ignored', slug: 'kept' }))).board).toEqual({ slug: 'kept' })
    // A name with no ASCII letters or digits still gets a valid, stable slug.
    const tokyo = String(((await json(await post(s, '/api/kanban/boards', { name: '東京' }))).board as Json).slug)
    expect(tokyo).toMatch(/^board-[0-9a-f]{8}$/)
    expect(((await json(await post(s, '/api/kanban/boards', { name: '東京' }))).board as Json).slug).toBe(tokyo)

    // Only mine wins over a chosen assignee: the sidecar filters by the active profile.
    sidecar.respond('kanban.board', () => ({ changed: false, latest_event_id: 4, read_only: false }))
    await s.get('/api/kanban/board?only_mine=1&assignee=reviewer')
    expect(sidecar.calls.filter((c) => c.method === 'kanban.board').at(-1)?.params).toMatchObject({ only_mine: true, assignee: null })
    await s.get('/api/kanban/board?assignee=reviewer')
    expect(sidecar.calls.filter((c) => c.method === 'kanban.board').at(-1)?.params).toMatchObject({ only_mine: false, assignee: 'reviewer' })
  })

  it('TAL-1851: round-trips ordered board pins per profile and filters archived or missing boards', async () => {
    const fixture = new FakeSidecar()
    const server = await bootTestServer({ sidecar: fixture })
    const work = join(server.state, 'profiles', 'work')
    mkdirSync(work, { recursive: true })
    fixture.respond('profiles.list', () => ({ profiles: [
      { name: 'default', path: server.state, is_default: true }, { name: 'work', path: work, is_default: false },
    ].map(p => ({ ...p, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 })) }))
    let archived = false
    fixture.respond('kanban.boards', () => ({ current: 'default', read_only: false, boards: [
      { slug: 'default', name: 'Default' }, { slug: 'ops', name: 'Operations', archived }, { slug: 'old', name: 'Old', archived: true },
    ].map(b => ({ ...b, is_current: b.slug === 'default', counts: {}, total: 0 })) }))
    try {
      expect((await post(server, '/api/settings', { kanban_pinned_boards: ['ops', 'missing', 'old', 'default', 'ops'] })).status).toBe(200)
      expect((await json(await server.get('/api/kanban/boards?include_archived=1'))).pinned).toEqual(['ops', 'default'])
      const switched = await post(server, '/api/profile/switch', { name: 'work' })
      expect(switched.status).toBe(200)
      const headers = { cookie: (switched.headers.get('set-cookie') ?? '').split(';')[0] ?? '' }
      expect((await json(await server.get('/api/kanban/boards', { headers }))).pinned).toEqual([])
      expect((await post(server, '/api/settings', { kanban_pinned_boards: ['default', 'ops'] }, headers)).status).toBe(200)
      expect((await json(await server.get('/api/kanban/boards', { headers }))).pinned).toEqual(['default', 'ops'])
      expect((await json(await server.get('/api/kanban/boards'))).pinned).toEqual(['ops', 'default'])
      archived = true
      expect((await json(await server.get('/api/kanban/boards?include_archived=1'))).pinned).toEqual(['default'])
      expect(await json(await server.get('/api/settings', { headers }))).not.toHaveProperty('kanban_pinned_boards_by_profile')
    } finally { await server.close() }
  })

  it('extension status, registry, install, static serving, consent, proxy, and uninstall', async () => {
    let res = await s.get('/api/extensions/status')
    let body = await json(res)
    expect(body).toMatchObject({ enabled: false, extension_dir_configured: true, extension_dir_valid: false })
    res = await s.get('/api/extensions/registry')
    expect(await json(res)).toEqual({ total: 1, entries: [{ id: 'ext-one', name: 'ext-one', description: '', version: '', installed: false, capabilities: [], permissions: [], homepage: null, download_url: '', sha256: '' }] })
    res = await post(s, '/api/extensions/install', { id: 'ext-one', download_url: 'https://evil.example/ext-one.zip', sha256: sha })
    expect(res.status).toBe(400)
    res = await post(s, '/api/extensions/install', { id: 'ext-one', download_url: 'https://hermes-webui.github.io/x/big.zip', sha256: sha })
    expect((await json(res)).error).toBe('Download too large')
    res = await post(s, '/api/extensions/install', { id: 'ext-one', download_url: 'https://hermes-webui.github.io/x/ext-one.zip', sha256: 'f'.repeat(64) })
    expect((await json(res)).error).toBe('SHA-256 mismatch')
    res = await post(s, '/api/extensions/install', { id: 'ext-one', download_url: 'https://hermes-webui.github.io/x/ext-one.zip', sha256: sha })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ installed: true, id: 'ext-one', version: '1.2.3' })
    expect(readFileSync(join(s.state, 'extensions', 'ext-one', 'main.js'), 'utf8')).toBe('console.log(1)')
    res = await s.get('/api/extensions/status')
    body = await json(res)
    expect(body.enabled).toBe(true)
    expect((body.manifest as Json).status).toBe('gallery_installed')
    expect(body.script_urls).toEqual(['/extensions/ext-one/main.js'])
    expect((body.extensions as Json[])[0]).toMatchObject({ id: 'ext-one', name: 'Ext One', effective_enabled: true })
    expect((body.sidecars as Json[])[0]).toMatchObject({ origin: 'http://127.0.0.1:4567', proxy: { available: true, consented: false, consent_required: true } })
    res = await s.get('/extensions/ext-one/main.js')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/javascript; charset=utf-8')
    // TAL-2208: only inert types load on the app origin; anything a browser can run as a document gets the sandbox CSP,
    // on its 304 revalidation too.
    const sandboxCsp = "sandbox allow-scripts allow-forms allow-popups allow-downloads allow-modals; frame-ancestors 'self'"
    for (const [name, sandboxed] of [['x.svg', true], ['x.html', true], ['x.xml', true], ['x.txt', true], ['main.js', false], ['x.css', false], ['x.json', false], ['x.woff2', false], ['x.png', false]] as const) {
      res = await s.get(`/extensions/ext-one/${name}`)
      expect(res.status, name).toBe(200)
      expect(res.headers.get('content-security-policy')?.includes(sandboxCsp), name).toBe(sandboxed)
      const revalidated = await s.get(`/extensions/ext-one/${name}`, { headers: { 'if-none-match': res.headers.get('etag') ?? '' } })
      expect(revalidated.status, name).toBe(304)
      expect(revalidated.headers.get('content-security-policy'), name).toBe(res.headers.get('content-security-policy'))
    }
    res = await s.get('/extensions/ext-one/../manifest.json')
    expect(res.status).toBe(404)
    // A symlink inside the extension directory never exposes its target (Python `serve_extension_static`).
    writeFileSync(join(s.state, 'secret.env'), 'TOKEN=leak\n')
    symlinkSync(join(s.state, 'secret.env'), join(s.state, 'extensions', 'ext-one', 'secret'))
    res = await s.get('/extensions/ext-one/secret')
    expect(res.status).toBe(404)
    unlinkSync(join(s.state, 'extensions', 'ext-one', 'secret'))
    res = await s.get('/api/extensions/manifests')
    body = await json(res)
    expect((body.manifests as Json[])[0]).toMatchObject({ id: 'ext-one', source: 'gallery', version: '1.2.3', enabled: false, legacy_injection: true, can_toggle: false, capabilities: [] })
    const browserHeaders = { origin: s.base, referer: `${s.base}/`, 'sec-fetch-site': 'same-origin' }
    res = await post(s, '/api/extensions/ext-one/sidecar/ping', {}, browserHeaders)
    expect(res.status).toBe(403)
    res = await post(s, '/api/extensions/sidecar-proxy-consent', { id: 'ext-one', approved: true })
    expect(res.status).toBe(200)
    expect(((await json(res)).sidecars as Json[])[0]).toMatchObject({ proxy: { consented: true } })
    res = await s.get('/api/extensions/ext-one/sidecar/ping?x=1', { headers: browserHeaders })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('proxied GET /ping?x=1')
    // An unsafe browser request to the proxy goes through the CSRF check like every other /api write.
    await s.deps.settings.save({ _set_password: 'hunter22' })
    s.deps.auth.invalidatePasswordHashCache()
    try {
      const sessionCookie = `${s.deps.auth.cookieName()}=${s.deps.auth.createSession({ authType: 'password' })}`
      const noToken = await post(s, '/api/extensions/ext-one/sidecar/ping', { a: 1 }, { ...browserHeaders, cookie: sessionCookie })
      expect(noToken.status).toBe(403)
      expect(String((await json(noToken)).error)).toBe('Session expired - reload the page')
    } finally {
      await s.deps.settings.save({ _clear_password: true })
      s.deps.auth.invalidatePasswordHashCache()
    }
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(res.headers.get('x-hermes-secret')).toBeNull()
    // TAL-2220: the proxy is a data channel, never an app-origin document; the upstream's security headers never stand.
    const app = (await s.get('/api/extensions/manifests')).headers
    const page = await s.get('/api/extensions/ext-one/sidecar/page', { headers: browserHeaders })
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toBe('text/html')
    expect(page.headers.get('content-security-policy')).toBe(`${app.get('content-security-policy') ?? ''}, sandbox`)
    expect(page.headers.get('content-security-policy-report-only')).toBe(app.get('content-security-policy-report-only'))
    expect(page.headers.get('x-content-type-options')).toBe('nosniff')
    expect(page.headers.get('x-frame-options')).toBe('DENY')
    expect(page.headers.get('referrer-policy')).toBe('same-origin')
    expect(page.headers.get('permissions-policy')).toBe(app.get('permissions-policy'))
    expect(page.headers.get('content-disposition')).toBe('attachment')
    const data = await s.get('/api/extensions/ext-one/sidecar/data', { headers: browserHeaders })
    expect(data.status).toBe(201)
    expect(data.headers.get('content-type')).toBe('application/json')
    expect(await data.json()).toEqual({ ok: true })
    // Same-origin redirects are followed server-side; cross-origin hops, loops, and oversized bodies answer 502.
    res = await post(s, '/api/extensions/ext-one/sidecar/redirect', { a: 1 }, browserHeaders)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('proxied GET /ping?via=redirect')
    // Python's opener raised on a cross-origin hop or the hop limit; both surfaced as the generic reach failure.
    res = await s.get('/api/extensions/ext-one/sidecar/redirect-out', { headers: browserHeaders })
    expect(res.status).toBe(502)
    expect(await json(res)).toEqual({ error: 'Failed to reach extension sidecar' })
    res = await s.get('/api/extensions/ext-one/sidecar/loop', { headers: browserHeaders })
    expect(res.status).toBe(502)
    expect(await json(res)).toEqual({ error: 'Failed to reach extension sidecar' })
    // A percent-malformed id is invalid input; an encoded spelling of a valid id is not accepted either (raw match).
    expect((await s.get('/api/extensions/%zz/sidecar/ping', { headers: browserHeaders })).status).toBe(400)
    expect((await s.get('/api/extensions/ext%2Done/sidecar/ping', { headers: browserHeaders })).status).toBe(400)
    // Request headers named in `Connection:` never reach the sidecar (fetch forbids that header, so raw HTTP).
    const hop = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: s.running.port, path: '/api/extensions/ext-one/sidecar/ping', method: 'GET', headers: { ...browserHeaders, connection: 'close, x-client-hop', 'x-client-hop': 'secret' } }, (r) => {
        let text = ''
        r.on('data', (c: Buffer) => { text += c.toString('utf8') })
        r.on('end', () => { resolve({ status: r.statusCode ?? 0, text }) })
      })
      req.on('error', reject)
      req.end()
    })
    expect(hop.status).toBe(200)
    expect(hop.text).toBe('proxied GET /ping')
    res = await s.get('/api/extensions/ext-one/sidecar/ping', { headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } })
    expect(res.status).toBe(403)
    expect((await json(res)).error).toBe('Cross-origin mismatch - check reverse proxy headers')
    res = await s.get('/api/extensions/ext-one/sidecar/big', { headers: browserHeaders })
    expect(res.status).toBe(502)
    expect(await json(res)).toEqual({ error: 'Extension sidecar response too large' })
    res = await s.get('/api/extensions/ext-one/sidecar/ping')
    expect(res.status).toBe(403)
    res = await post(s, '/api/extensions/toggle', { id: 'ext-one', enabled: false })
    expect(((await json(res)).extensions as Json[])[0]).toMatchObject({ user_disabled: true, status: 'user_disabled' })
    expect(JSON.parse(readFileSync(join(s.state, 'extension-overrides.json'), 'utf8'))).toMatchObject({ disabled_extensions: ['ext-one'] })
    res = await post(s, '/api/extensions/toggle', { id: 'ghost', enabled: true })
    expect(res.status).toBe(404)
    res = await post(s, '/api/extensions/uninstall', { id: 'ext-one' })
    expect(await json(res)).toEqual({ uninstalled: true, id: 'ext-one' })
    expect(existsSync(join(s.state, 'extensions', 'ext-one'))).toBe(false)
  })

  it('parses each gallery manifest once until it changes, and keeps reporting its warnings (TAL-1733)', async () => {
    expect((await post(s, '/api/extensions/install', { id: 'ext-one', download_url: 'https://hermes-webui.github.io/x/ext-one.zip', sha256: sha })).status).toBe(200)
    onTestFinished(async () => { await post(s, '/api/extensions/uninstall', { id: 'ext-one' }) })
    const parses = vi.spyOn(JSON, 'parse')
    onTestFinished(() => { parses.mockRestore() })
    const parsed = (needle: string): number => parses.mock.calls.filter(([raw]) => typeof raw === 'string' && raw.includes(needle)).length
    const status = async (): Promise<Json> => json(await s.get('/api/extensions/status'))
    const file = join(s.state, 'extensions', 'ext-one', 'manifest.json')
    await status()
    await status()
    expect(parsed('{"version":"1.2.3","name":"Ext One"')).toBe(1)
    writeFileSync(file, JSON.stringify({ name: 'Ext Renamed', scripts: ['main.js'] }))
    expect(((await status()).extensions as Json[])[0]).toMatchObject({ id: 'ext-one', name: 'Ext Renamed' })
    expect(parsed('{"name":"Ext Renamed"')).toBe(1)
    writeFileSync(file, '{')
    for (let i = 0; i < 2; i += 1) expect((await status()).warnings).toContainEqual({ code: 'gallery_manifest_malformed', source: 'gallery' })
  })

  it('a shell that exits before the viewer attaches still replays its output and exit code, and the entry is retired later', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    mkdirSync(s.workspace, { recursive: true })
    expect((await post(s, '/api/terminal/start', { session_id: sid })).status).toBe(200)
    const proc = pty.spawned.at(-1)!
    proc.emit('login shell says bye\n')
    proc.exit(3)
    // Late attach: the closed terminal is still there with its backlog and exit code.
    const frames = await s.sse(`/api/terminal/output?session_id=${sid}`, (f: SseFrame) => f.event === 'terminal_closed')
    expect(frames.map((f) => f.event)).toEqual(['output', 'terminal_closed'])
    expect(frames[1]?.data).toEqual({ exit_code: 3 })
    expect((await post(s, '/api/terminal/input', { session_id: sid, data: 'x' })).status).toBe(404)
    const registry = s.deps.terminals
    expect(registry.get(sid)?.closed).toBe(true)
    // The reaper retires it once the retention window passes; a new start replaces it meanwhile.
    expect(registry.reapIdle(Date.now() + 60_000 + 1)).toBeGreaterThanOrEqual(1)
    expect(registry.get(sid)).toBeNull()
    expect((await s.get(`/api/terminal/output?session_id=${sid}`)).status).toBe(404)
  })

  /** Wait for this viewer to attach before driving the pty, including on a reconnect. */
  async function liveOutput(sid: string, attached: () => void, onOutput?: () => void, headers?: Record<string, string>) {
    const term = s.deps.terminals.get(sid)!
    await vi.waitFor(() => { expect(term.unwatchedSince).not.toBeNull() })
    const frames = s.sse(`/api/terminal/output?session_id=${sid}`, (frame) => {
      if (frame.event === 'output') onOutput?.()
      return frame.event === 'terminal_closed'
    }, headers ? { headers } : {})
    await vi.waitFor(() => { expect(term.unwatchedSince).toBeNull() })
    attached()
    return frames
  }

  it('the output stream does not accumulate abort listeners across wakes', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    mkdirSync(s.workspace, { recursive: true })
    expect((await post(s, '/api/terminal/start', { session_id: sid })).status).toBe(200)
    const proc = pty.spawned.at(-1)!
    const warnings: string[] = []
    const onWarning = (w: Error): void => { warnings.push(w.name) }
    process.on('warning', onWarning)
    try {
      // Hundreds of output chunks each wake the loop once; the abort listener must be removed on every wake.
      const chunks = 300
      let sent = 0
      // Each received frame releases one write, so a single queued burst cannot satisfy the test.
      const next = () => {
        if (sent === chunks) proc.exit(0)
        else proc.emit(`line ${String(sent++)}\n`)
      }
      const frames = await liveOutput(sid, next, next)
      expect(frames.at(-1)?.event).toBe('terminal_closed')
      expect(frames.filter((f) => f.event === 'output').length).toBe(chunks)
      // Node emits the listener warning on a later macrotask.
      await new Promise((r) => setImmediate(r))
      expect(warnings).not.toContain('MaxListenersExceededWarning')
    } finally {
      process.off('warning', onWarning)
      await post(s, '/api/terminal/close', { session_id: sid })
    }
  })

  it('an output viewer that falls behind holds at most the byte-capped tail and receives the newest output in order', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    mkdirSync(s.workspace, { recursive: true })
    expect((await post(s, '/api/terminal/start', { session_id: sid })).status).toBe(200)
    const proc = pty.spawned.at(-1)!
    const frames = await liveOutput(sid, () => {
      // The burst lands in one tick, before this viewer's stream writes a frame.
      for (let i = 1; i <= 50; i += 1) proc.emit('x'.repeat(100_000))
      proc.exit(0)
    })
    const outputs = frames.filter((f) => f.event === 'output')
    expect(frames.at(-1)?.event).toBe('terminal_closed')
    expect(utf8Bytes(outputs.map((f) => (f.data as Json).text))).toBeLessThanOrEqual(TERMINAL_BACKLOG_BYTES)
    expect(outputs.map((f) => Number(f.id))).toEqual(Array.from({ length: 20 }, (_, i) => 31 + i))
    await post(s, '/api/terminal/close', { session_id: sid })
  })

  it('closeAll({ immediate: true }) hangs up and kills every shell synchronously for process exit', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    mkdirSync(s.workspace, { recursive: true })
    expect((await post(s, '/api/terminal/start', { session_id: sid })).status).toBe(200)
    const proc = pty.spawned.at(-1)!
    const killed: [number, string][] = []
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => { killed.push([pid, String(signal)]); return true })
    try {
      s.deps.terminals.closeAll({ immediate: true })
    } finally {
      spy.mockRestore()
    }
    // Python's atexit path: SIGHUP, up to 1.5 s of grace, then SIGKILL for a shell that is still running.
    expect(proc.killed).toEqual(['SIGHUP', 'SIGKILL'])
    expect(killed).toEqual([])
    expect(s.deps.terminals.get(sid)).toBeNull()
    expect((await s.get(`/api/terminal/output?session_id=${sid}`)).status).toBe(404)
  })

  it('terminal start/input/resize/output/close with the pty stub, gated to local origins', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    mkdirSync(s.workspace, { recursive: true })
    const spawnedBefore = pty.spawned.length
    let res = await post(s, '/api/terminal/start', { session_id: sid, rows: 500, cols: 10 })
    expect(res.status).toBe(200)
    let body = await json(res)
    expect(body).toMatchObject({ ok: true, session_id: sid, running: true })
    const proc = pty.spawned.at(-1)!
    // Winsize is clamped; the shell's environment carries the requested size, as in Python.
    expect(pty.opts.at(-1)).toMatchObject({ rows: 80, cols: 20, env: { TERM: 'xterm-256color', TALARIA_WEB_TERMINAL: '1', LINES: '500', COLUMNS: '10' } })
    expect((pty.opts.at(-1)?.env as Json).SECRET).toBeUndefined()
    res = await post(s, '/api/terminal/input', { session_id: sid, data: 'ls\n' })
    expect(await json(res)).toEqual({ ok: true })
    expect(proc.written).toEqual(['ls\n'])
    res = await post(s, '/api/terminal/resize', { session_id: sid, rows: 30, cols: 100 })
    expect(proc.size).toEqual({ cols: 100, rows: 30 })
    const frames = await s.sse(`/api/terminal/output?session_id=${sid}`, (f: SseFrame) => f.event === 'output' && String((f.data as Json).text).includes('ls'))
    expect(frames[0]).toMatchObject({ event: 'output', id: '1', data: { text: 'echo:ls\n' } })
    const tail = await liveOutput(sid, () => { proc.emit('more'); proc.exit(0) }, undefined, { 'last-event-id': '1' })
    expect(tail.map((f) => f.event)).toEqual(['output', 'terminal_closed'])
    expect(tail[1]?.data).toEqual({ exit_code: 0 })
    res = await post(s, '/api/terminal/input', { session_id: sid, data: 'x' })
    expect(res.status).toBe(404)
    expect((await json(res)).error).toBe("'terminal not running'")
    res = await post(s, '/api/terminal/close', { session_id: sid })
    expect((await json(res)).ok).toBe(true)
    res = await post(s, '/api/terminal/start', { session_id: 'ghost' })
    expect(res.status).toBe(404)
    expect((await json(res)).error).toBe("'Session not found'")
    // Python `int()` on the size fields, `require()` on the body, `str(KeyError)` quoting for a closed terminal.
    res = await post(s, '/api/terminal/start', { session_id: sid, rows: 'abc' })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe("invalid literal for int() with base 10: 'abc'")
    res = await post(s, '/api/terminal/resize', { session_id: '', rows: 1 })
    expect((await json(res)).error).toBe('Missing required field(s): session_id')
    res = await post(s, '/api/terminal/start', { session_id: sid }, { 'x-forwarded-for': '203.0.113.9' })
    expect(res.status).toBe(200)
    body = await json(res)
    expect(body.running).toBe(true)
    expect(pty.spawned).toHaveLength(spawnedBefore + 2)
  })
  it('reads a terminal of the session for a read-only view by cursor and cap, restating an open line, and refuses another session\'s, a replaced one and remote callers (TAL-1997)', async () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/terminal-view.json'), 'utf8')) as { reads: { after_event_id: number; result: Json }[] }
    const newSession = async (): Promise<string> => String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const sid = await newSession()
    const other = await newSession()
    mkdirSync(s.workspace, { recursive: true })
    let id = String((await json(await post(s, '/api/terminal/start', { session_id: sid }))).terminal_id)
    const read = async (query: string, session = sid, headers: Record<string, string> = {}): Promise<Response> => s.get(`/api/terminal/read?session_id=${session}&terminal_id=${id}${query}`, { headers })
    const recorded = async (n: number): Promise<void> => {
      const { after_event_id, result } = fixture.reads[n]!
      expect(await json(await read(`&after_event_id=${String(after_event_id)}`))).toEqual({ ...result, terminal_id: id })
    }
    const proc = pty.spawned.at(-1)!
    proc.emit('\x1b[1mnpm test\x1b[0m\r\n> vitest run\r\n')
    proc.emit(' 40%')
    await recorded(0)
    // The cursor stopped inside ` 40%`: the next read starts with that line as it now reads, in its place.
    proc.emit('\r100% done\r\nPASS\r\n')
    await recorded(1)
    expect(await json(await read('&max_lines=2'))).toMatchObject({ output: 'npm test\n> vitest run', lines: 2, next_event_id: 1, truncated: true })
    proc.exit(0)
    await recorded(2)
    expect(await json(await read('&after_event_id=4'))).toMatchObject({ output: '', lines: 0, next_event_id: 4, replaces_last_line: false })
    const gone = { error: 'terminal_not_found', message: 'This terminal is no longer available.' }
    let res = await read('', other)
    expect(res.status).toBe(404)
    expect(await json(res)).toEqual(gone)
    const env = s.deps.config.env
    env.TALARIA_WEB_TRUST_FORWARDED_FOR = '1'
    env.TALARIA_WEB_TRUSTED_PROXY_CIDRS = '127.0.0.0/8,::1/128'
    try {
      res = await read('', sid, { 'x-forwarded-for': '203.0.113.9' })
      expect(res.status).toBe(403)
      expect((await json(res)).error).toBe('Embedded terminal is only available from local networks when authentication is not configured. Configure a password/passkey, or set TALARIA_WEB_ONBOARDING_OPEN=1 to allow it on a deliberately-exposed server.')
    } finally {
      delete env.TALARIA_WEB_TRUST_FORWARDED_FOR
      delete env.TALARIA_WEB_TRUSTED_PROXY_CIDRS
    }
    const replaced = id
    id = String((await json(await post(s, '/api/terminal/start', { session_id: sid }))).terminal_id)
    pty.spawned.at(-1)!.emit(Array.from({ length: 500 }, (_, n) => `line ${String(n)}\n`).join(''))
    expect(await json(await read('&max_lines=1000'))).toMatchObject({ lines: 400, next_event_id: 1, truncated: true })
    res = await s.get(`/api/terminal/read?session_id=${sid}&terminal_id=${replaced}`)
    expect(res.status).toBe(404)
    expect(await json(res)).toEqual(gone)
    await post(s, '/api/terminal/close', { session_id: sid })
  })

  it('a remote terminal backend answers the code and the message, and a signal death reports a negative exit code', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    mkdirSync(s.workspace, { recursive: true })
    expect((await post(s, '/api/terminal/start', { session_id: sid })).status).toBe(200)
    const proc = pty.spawned.at(-1)!
    const frames = await liveOutput(sid, () => { proc.exit(0, 1) })
    expect(frames.at(-1)?.data).toEqual({ exit_code: -1 })
    await post(s, '/api/terminal/close', { session_id: sid })
    const original = sidecar.responderFor('config.get')
    const previousYaml = existsSync(join(s.state, 'config.yaml')) ? readFileSync(join(s.state, 'config.yaml'), 'utf8') : null
    sidecar.respond('config.get', (params) => ({ path: params.config_path, exists: true, config: { terminal: { backend: 'ssh' } } }))
    writeFileSync(join(s.state, 'config.yaml'), 'terminal:\n  backend: ssh\n')
    s.deps.agentConfig.invalidate()
    await s.deps.agentConfig.read(s.state)
    try {
      const res = await post(s, '/api/terminal/start', { session_id: sid })
      expect(res.status).toBe(400)
      expect(await json(res)).toEqual({ error: 'remote_terminal_backend_unsupported', message: 'Embedded terminal is only supported for local terminal backends.' })
    } finally {
      if (previousYaml === null) rmSync(join(s.state, 'config.yaml'), { force: true }); else writeFileSync(join(s.state, 'config.yaml'), previousYaml)
      if (original) sidecar.respond('config.get', original); else sidecar.respond('config.get', (params) => ({ path: params.config_path, exists: existsSync(params.config_path), config: {} }))
      s.deps.agentConfig.invalidate()
    }
  })

  it('a live terminal locks its worktree, and deleting the session closes the terminal', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const worktree = join(s.workspace, 'wt-locked')
    mkdirSync(worktree, { recursive: true })
    const session = (await s.deps.sessionStore.get(sid))
    session.worktree_path = worktree
    await s.deps.sessionStore.save(session)
    let res = await post(s, '/api/terminal/start', { session_id: sid })
    expect(res.status).toBe(200)
    expect((await json(res)).workspace).toBe(session.workspace)
    // The terminal runs in the session workspace, not the worktree: unlocked.
    let status = (await json(await s.get(`/api/session/worktree/status?session_id=${sid}`))).status as Json
    expect(status.locked_by_terminal).toBe(false)
    res = await post(s, '/api/session/update', { session_id: sid, workspace: worktree })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(s.deps.terminals.get(sid)).toBeNull()
    res = await post(s, '/api/terminal/start', { session_id: sid })
    expect(res.status).toBe(200)
    status = (await json(await s.get(`/api/session/worktree/status?session_id=${sid}`))).status as Json
    expect(status.locked_by_terminal).toBe(true)
    res = await post(s, '/api/session/worktree/remove', { session_id: sid })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Worktree is locked by an active terminal session')
    expect(existsSync(worktree)).toBe(true)
    res = await post(s, '/api/session/delete', { session_id: sid })
    expect(res.status).toBe(200)
    expect(s.deps.terminals.get(sid)).toBeNull()
  })
})

describe('automation helpers', () => {
  it('zip reader, loopback origin, proxy path, and relative path validators', async () => {
    const zip = makeZip({ 'a.txt': 'hello', 'dir/b.txt': 'world' })
    const entries = readZip(zip)
    expect(await Promise.all(entries.map(async (e) => [e.name, (await e.read()).toString()]))).toEqual([['a.txt', 'hello'], ['dir/b.txt', 'world']])
    expect(() => readZip(Buffer.from('nope'))).toThrow()
    // A member whose central-directory size is understated is rejected instead of inflating past the declared budget.
    const lying = makeZip({ 'big.bin': '0'.repeat(1024 * 1024) })
    const cdOffset = lying.readUInt32LE(lying.length - 22 + 16)
    lying.writeUInt32LE(10, cdOffset + 24)
    await expect(readZip(lying)[0]!.read()).rejects.toThrow(/big\.bin/)
    // `urlsplit` semantics for loopback origins: no path (not even `/`), verbatim port, literal hosts only.
    for (const [origin, want] of [
      ['http://localhost:8080', 'http://localhost:8080'],
      ['http://localhost:80', 'http://localhost:80'],
      ['http://[::1]:9', 'http://[::1]:9'],
      ['http://localhost:8080/path', null],
      ['http://127.0.0.1:8080/', null],
      ['http://127.1:8080', null],
      ['https://example.com', null],
    ] as const) expect(normalizeLoopbackOrigin(origin), origin).toBe(want)
    expect(normalizeProxyPath('')).toBe('/')
    expect(normalizeProxyPath('api/x')).toBe('/api/x')
    expect(normalizeProxyPath('/abs')).toBeNull()
    expect(normalizeProxyPath('..%2Fetc')).toBeNull()
    expect(isSafeRelativePath('a/.hidden')).toBe(false)
    expect(isSafeRelativePath('a/b.js')).toBe(true)
  })

  it('terminal registry reaps idle terminals and enforces the cap', () => {
    const pty = fakePty()
    let now = 0
    const reg = new TerminalRegistry({ env: { PATH: '/bin' }, now: () => now, log: () => undefined, pty })
    const term = reg.start('s1', '/tmp')
    expect(term.rows).toBe(24)
    now = 1_000_000
    expect(reg.reapIdle()).toBe(1)
    expect(reg.get('s1')).toBeNull()
    const off = reg.start('s2', '/tmp').subscribe(null, () => undefined)
    now = 2_000_000
    expect(reg.reapIdle()).toBe(0)
    off()
    // At the 32-terminal cap, a 33rd start evicts the least recently active terminal and kills its shell.
    for (let i = 3; i <= 34; i += 1) { now += 1; reg.start(`s${String(i)}`, '/tmp') }
    expect(reg.get('s2')).toBeNull()
    expect(pty.spawned[1]?.killed).toEqual(['SIGHUP'])
    expect(reg.get('s34')).not.toBeNull()
    reg.closeAll()
    expect(pty.spawned.at(-1)?.killed).toEqual(['SIGHUP'])
  })

  it('terminal reattach forces a redraw only once the backlog was trimmed (TAL-1818)', () => {
    const pty = fakePty()
    const reg = new TerminalRegistry({ env: { PATH: '/bin' }, now: () => 0, log: () => undefined, pty })
    const size = { rows: 30, cols: 100 }
    reg.start('s1', '/tmp', size)
    const proc = pty.spawned[0]!
    for (let i = 0; i < 2000; i += 1) proc.emit('x')
    reg.start('s1', '/tmp', size)
    expect(proc.resizes).toEqual([size])
    proc.resizes.length = 0
    proc.emit('x')
    reg.start('s1', '/tmp', size)
    expect(proc.resizes).toEqual([{ rows: 29, cols: 100 }, size])
    reg.closeAll()
  })

  it('terminal backlog replays at most 2 MiB of UTF-8 payload, with the newest chunk whole (TAL-1736)', () => {
    const pty = fakePty()
    const reg = new TerminalRegistry({ env: { PATH: '/bin' }, now: () => 0, log: () => undefined, pty })
    const term = reg.start('s1', '/tmp')
    const proc = pty.spawned[0]!
    // Two bytes per character: a cap that counted characters would keep twice this payload.
    const chunk = (i: number): string => `${String(i).padStart(2, '0')}${'é'.repeat(50_000)}`
    for (let i = 1; i <= 50; i += 1) proc.emit(chunk(i))
    const replay = terminalReplay(term)
    expect(utf8Bytes(replay.map((item) => item.data.text))).toBeLessThanOrEqual(TERMINAL_BACKLOG_BYTES)
    expect(replay.map((item) => item.seq)).toEqual(Array.from({ length: 20 }, (_, i) => 31 + i))
    expect(replay.at(-1)?.data.text).toBe(chunk(50))
    reg.closeAll()
  })

  it('terminal backlog keeps the newest 2000 chunks when they fit the byte cap', () => {
    const pty = fakePty()
    const reg = new TerminalRegistry({ env: { PATH: '/bin' }, now: () => 0, log: () => undefined, pty })
    const term = reg.start('s1', '/tmp')
    for (let i = 0; i < 2005; i += 1) pty.spawned[0]!.emit('x')
    const replay = terminalReplay(term)
    expect(replay).toHaveLength(2000)
    expect(replay[0]?.seq).toBe(6)
    reg.closeAll()
  })
})

describe('query parameters on non-GET routes (parity)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
  })
  afterAll(async () => { await s.close() })

  it('the iOS kanban client passes board/dry_run/max only as query items on POST, PATCH and DELETE', async () => {
    sidecar.respond('kanban.dispatch', (params) => ({ dispatched: [], board: params.board, dry_run: params.dry_run, max: params.max }))
    // Body-less POST with no content-type, exactly as the iOS client sends dispatch.
    let res = await s.get('/api/kanban/dispatch?board=exp&dry_run=true&max=8', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(sidecar.calls.filter((c) => c.method === 'kanban.dispatch').at(-1)?.params).toMatchObject({ board: 'exp', dry_run: true, max: 8 })
    // No max of its own: the profile's kanban.* caps decide (TAL-3233).
    res = await s.get('/api/kanban/dispatch?board=exp', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(sidecar.calls.filter((c) => c.method === 'kanban.dispatch').at(-1)?.params).not.toHaveProperty('max')
    sidecar.respond('kanban.create_task', (params) => ({ task: { id: 't_9', title: String((params.task as Json).title), status: 'ready', priority: 1, claim_live: false, has_completion_evidence: false, agent_move_targets: null }, board: params.board, read_only: false }))
    res = await post(s, '/api/kanban/tasks?board=exp', { title: 'scoped' })
    expect(res.status).toBe(200)
    expect(sidecar.calls.filter((c) => c.method === 'kanban.create_task').at(-1)?.params).toMatchObject({ board: 'exp', task: { title: 'scoped' } })
    // The JSON body still wins for a key present in both.
    res = await post(s, '/api/kanban/tasks?board=exp', { title: 'body-wins', board: 'other' })
    expect(sidecar.calls.filter((c) => c.method === 'kanban.create_task').at(-1)?.params).toMatchObject({ board: 'other' })
    sidecar.respond('kanban.delete_board', (params) => ({ result: { deleted: params.delete }, current: 'default', read_only: false }))
    res = await s.get('/api/kanban/boards/exp?delete=1', { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(sidecar.calls.filter((c) => c.method === 'kanban.delete_board').at(-1)?.params).toMatchObject({ slug: 'exp', delete: true })
  })

  it('a declared body over 20 MiB is refused before it is read, with the Python message', async () => {
    const declared = 21 * 1024 * 1024
    const body = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: s.running.port, path: '/api/session/rename', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(declared) } }, (res) => {
        let text = ''
        res.on('data', (c: Buffer) => { text += c.toString('utf8') })
        res.on('end', () => { resolve({ status: res.statusCode ?? 0, text }); req.destroy() })
      })
      req.on('error', reject)
      req.flushHeaders()
    })
    expect(body.status).toBe(413)
    expect(JSON.parse(body.text)).toEqual({ error: `Request body too large (${String(declared)} bytes, max 20971520)` })
  })

  it('JSON responses over 1 KiB are gzipped for clients that accept gzip', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'x'.repeat(4096) }]
    await s.deps.sessionStore.save(session)
    const res = await s.get(`/api/session?session_id=${sid}`, { headers: { 'accept-encoding': 'gzip' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBe('gzip')
    const plain = await s.get(`/api/session?session_id=${sid}`, { headers: { 'accept-encoding': 'identity' } })
    expect(plain.headers.get('content-encoding')).toBeNull()
    const plainBody = await plain.json()
    expect(await res.json()).toEqual(plainBody)
    // Small bodies stay uncompressed, like Python's 1 KiB threshold.
    expect((await s.get('/api/kanban/boards', { headers: { 'accept-encoding': 'gzip' } })).headers.get('content-encoding')).toBeNull()
    // RFC 9110 qualities: an explicit `gzip;q=0` (or `*;q=0` with gzip unlisted) declares gzip unacceptable.
    for (const header of ['gzip;q=0', 'br, gzip;q=0.0', 'identity, *;q=0']) {
      const refused = await s.get(`/api/session?session_id=${sid}`, { headers: { 'accept-encoding': header } })
      expect(refused.headers.get('content-encoding'), header).toBeNull()
      expect(await refused.json()).toEqual(plainBody)
    }
    for (const header of ['br, gzip;q=0.5', '*', 'GZIP']) {
      expect((await s.get(`/api/session?session_id=${sid}`, { headers: { 'accept-encoding': header } })).headers.get('content-encoding'), header).toBe('gzip')
    }
  })

  it('missing required fields are named the way Python require() named them', async () => {
    const res = await post(s, '/api/session/rename', {})
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Missing required field(s): session_id, title')
  })
})

describe('extension gallery installs', () => {
  useSelectedStorage()
  let s: TestServer
  const zips: Record<string, Buffer> = {
    'slip.zip': makeZip({ '../../evil.txt': 'evil' }),
    'nested.zip': makeZip({ 'deep-ext/manifest.json': '{"version":"1.0.0","scripts":["sub/a/b.js"]}', 'deep-ext/sub/a/b.js': 'x' }),
    'settings.zip': makeZip({ 'set-ext/manifest.json': JSON.stringify({ version: '2.0.0', name: 'Set Ext', permissions: { storage: { owned: true } }, settings_schema: [{ key: 'greeting', type: 'string', label: 'Greeting', description: 'd', default: 'hi' }, { key: 'bad' }] }) }),
    'roll.zip': makeZip({ 'roll-ext/a.txt': 'a', 'roll-ext/sub/b.txt': 'b' }),
    'link.zip': makeZip({ 'linked-ext/manifest.json': '{"version":"1.0.0"}' }),
    'inside.zip': makeZip({ 'inside-ext/manifest.json': '{"version":"1.0.0"}' }),
    'assets.zip': makeZip({ 'assets-ext/manifest.json': '{"version":"1.0.0"}', 'assets-ext/assets/config': 'pwned' }),
  }
  beforeAll(async () => {
    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/registry.json')) return Promise.resolve(new Response(JSON.stringify([{ id: 'zeta' }, { id: 'alpha' }]), { status: 200 }))
      if (url.endsWith('/redirect.zip')) return Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://evil.example/ext.zip' } }))
      const name = url.split('/').pop() ?? ''
      const zip = zips[name]
      if (zip) return Promise.resolve(new Response(zip, { status: 200 }))
      return Promise.resolve(new Response('nope', { status: 404 }))
    }
    s = await bootTestServer({ sidecar: new FakeSidecar(), deps: (deps) => { (deps as { fetch: typeof fetch }).fetch = fakeFetch } })
  })
  afterAll(() => s.close())
  const root = (): string => join(s.state, 'extensions')
  const sha = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')
  const install = (id: string, file: string): Promise<Response> => post(s, '/api/extensions/install', { id, download_url: `https://hermes-webui.github.io/x/${file}`, sha256: sha(zips[file] ?? Buffer.alloc(0)) })

  it('a top-level JSON array registry keeps its order', async () => {
    const body = await json(await s.get('/api/extensions/registry'))
    expect((body.entries as Json[]).map((e) => e.id)).toEqual(['zeta', 'alpha'])
  })

  it('a zip-slip member is refused and nothing escapes the root', async () => {
    const res = await install('slip-ext', 'slip.zip')
    expect(res.status).toBe(400)
    expect(existsSync(join(s.state, 'evil.txt'))).toBe(false)
    expect(existsSync(join(s.state, '..', 'evil.txt'))).toBe(false)
    expect(existsSync(join(root(), 'slip-ext'))).toBe(false)
  })

  it('uninstall removes nested empty directories too', async () => {
    expect((await install('deep-ext', 'nested.zip')).status).toBe(200)
    expect(existsSync(join(root(), 'deep-ext', 'sub', 'a', 'b.js'))).toBe(true)
    const res = await post(s, '/api/extensions/uninstall', { id: 'deep-ext' })
    expect(await json(res)).toEqual({ uninstalled: true, id: 'deep-ext' })
    expect(existsSync(join(root(), 'deep-ext'))).toBe(false)
  })

  it('a settings-only manifest becomes a storage-owned runtime entry with a normalized schema', async () => {
    expect((await install('set-ext', 'settings.zip')).status).toBe(200)
    // Python `get_extension_config()` entry: storage ownership and the normalized schema live on the status payload.
    const status = await json(await s.get('/api/extensions/status'))
    const entry = (status.extensions as Json[]).find((m) => m.id === 'set-ext')
    expect(entry, JSON.stringify(status)).toMatchObject({ storage_owned: true, effective_enabled: true })
    expect(entry?.settings_schema).toEqual([{ key: 'greeting', type: 'string', label: 'Greeting', description: 'd', default: 'hi' }])
    const manifests = (await json(await s.get('/api/extensions/manifests'))).manifests as Json[]
    const manifest = manifests.find((m) => m.id === 'set-ext')
    expect(manifest?.settings_schema).toEqual([{ key: 'greeting', type: 'string', label: 'Greeting', description: 'd', default: 'hi' }])
  })

  it('a write failure mid-extraction leaves no partial extension behind', async () => {
    const dir = join(root(), 'roll-ext')
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o500)
    try {
      const res = await install('roll-ext', 'roll.zip')
      expect(res.status).toBe(500)
      expect(String((await json(res)).error)).toContain('Extraction failed')
    } finally {
      if (existsSync(dir)) chmodSync(dir, 0o700)
    }
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([])
  })

  it('a pre-existing symlink out of the root is refused and nothing is written at its target', async () => {
    const outside = join(s.state, 'outside-target')
    mkdirSync(outside, { recursive: true })
    mkdirSync(root(), { recursive: true })
    symlinkSync(outside, join(root(), 'linked-ext'))
    const res = await install('linked-ext', 'link.zip')
    expect(res.status).toBe(400)
    expect(String((await json(res)).error).toLowerCase()).toContain('symlink')
    expect(readdirSync(outside)).toEqual([])
  })

  it('a symlinked subdirectory already inside the extension is never followed: nothing lands outside, and a clean reinstall succeeds', async () => {
    const outside = join(s.state, 'ssh-target')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'config'), 'original')
    const dir = join(root(), 'assets-ext')
    mkdirSync(dir, { recursive: true })
    symlinkSync(outside, join(dir, 'assets'))
    const res = await install('assets-ext', 'assets.zip')
    expect(res.status).toBe(500)
    expect(readFileSync(join(outside, 'config'), 'utf8')).toBe('original')
    expect(existsSync(join(dir, 'manifest.json'))).toBe(false)
    unlinkSync(join(dir, 'assets'))
    expect((await install('assets-ext', 'assets.zip')).status).toBe(200)
    expect(readFileSync(join(dir, 'assets', 'config'), 'utf8')).toBe('pwned')
    // Reinstall overwrites in place through the anchored write path.
    expect((await install('assets-ext', 'assets.zip')).status).toBe(200)
    expect((await post(s, '/api/extensions/uninstall', { id: 'assets-ext' })).status).toBe(200)
    expect(existsSync(dir)).toBe(false)
  })

  it('uninstall never follows an extension directory that was replaced by a symlink: outside empty directories survive', async () => {
    expect((await install('assets-ext', 'assets.zip')).status).toBe(200)
    const dir = join(root(), 'assets-ext')
    const outside = join(s.state, 'victim-tree')
    mkdirSync(join(outside, 'assets'), { recursive: true })
    mkdirSync(join(outside, 'empty'), { recursive: true })
    // The installed files are moved aside and the extension directory itself becomes a link into the victim tree.
    renameSync(dir, join(root(), 'assets-ext-real'))
    symlinkSync(outside, dir)
    expect((await post(s, '/api/extensions/uninstall', { id: 'assets-ext' })).status).toBe(200)
    expect(existsSync(join(outside, 'assets'))).toBe(true)
    expect(existsSync(join(outside, 'empty'))).toBe(true)
    expect(existsSync(outside)).toBe(true)
    expect(readFileSync(join(root(), 'assets-ext-real', 'assets', 'config'), 'utf8')).toBe('pwned')
    unlinkSync(dir)
    rmSync(join(root(), 'assets-ext-real'), { recursive: true })
  })

  it('a symlink that stays inside the root is refused too', async () => {
    mkdirSync(join(root(), 'real-inside'), { recursive: true })
    symlinkSync(join(root(), 'real-inside'), join(root(), 'inside-ext'))
    const res = await install('inside-ext', 'inside.zip')
    expect(res.status).toBe(400)
    expect(String((await json(res)).error).toLowerCase()).toContain('symlink')
  })

  it('a download that redirects off the gallery host is refused', async () => {
    const res = await post(s, '/api/extensions/install', { id: 'redir-ext', download_url: 'https://hermes-webui.github.io/x/redirect.zip', sha256: 'a'.repeat(64) })
    expect(res.status).toBe(400)
    expect(String((await json(res)).error).toLowerCase()).toContain('disallowed host')
  })
})

describe('extension state file limits (parity)', () => {
  it('reads at most 512 disabled ids and consents, warning `extension_state_truncated`, and a bare root counts as enabled', async () => {
    const stateDir = tempDir('talaria-ext-')
    const root = join(stateDir, 'ext-root')
    mkdirSync(root)
    const ids = Array.from({ length: 520 }, (_, i) => `ext-${String(i)}`)
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ extensions: ids.map((id) => ({ id, name: id, scripts: [`${id}.js`] })) }))
    writeFileSync(join(stateDir, 'extension-overrides.json'), JSON.stringify({ version: 1, disabled_extensions: ids, sidecar_proxy_consents: Object.fromEntries(ids.map((id) => [id, 'http://127.0.0.1:4567'])) }))
    const service = new ExtensionService({ documents: new JsonDocuments(stateDir), env: { TALARIA_WEB_EXTENSION_DIR: root, TALARIA_WEB_EXTENSION_MANIFEST: 'manifest.json' }, stateDir, isAuthEnabled: () => Promise.resolve(false), fetch, log: () => undefined })
    const status = await service.status()
    expect((status.counts as Json).user_disabled).toBe(512)
    expect((status.extensions as Json[]).find((e) => e.id === 'ext-512')).toMatchObject({ user_disabled: false })
    expect(status.warnings).toEqual(expect.arrayContaining([{ code: 'extension_state_truncated', source: 'extension_state' }]))
    expect(service.enabledSync()).toBe(true)
    const bare = new ExtensionService({ documents: new JsonDocuments(stateDir), env: { TALARIA_WEB_EXTENSION_DIR: root }, stateDir, isAuthEnabled: () => Promise.resolve(false), fetch, log: () => undefined })
    expect(bare.enabledSync()).toBe(true)
  })
})

describe('extension manifest toggle decision (TAL-685)', () => {
  it('ships can_toggle false for a manifest-disabled extension and true otherwise', async () => {
    const stateDir = tempDir('talaria-ext-')
    const root = join(stateDir, 'ext-root')
    mkdirSync(root)
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ extensions: [
      { id: 'live', name: 'Live' }, { id: 'off', name: 'Off', enabled: false },
    ] }))
    const service = new ExtensionService({ documents: new JsonDocuments(stateDir), env: { TALARIA_WEB_EXTENSION_DIR: root, TALARIA_WEB_EXTENSION_MANIFEST: 'manifest.json' }, stateDir, isAuthEnabled: () => Promise.resolve(false), fetch, log: () => undefined })
    expect((await service.manifests()).manifests.map((m) => [m.id, m.can_toggle])).toEqual([['live', true], ['off', false]])
  })
})

describe('Settings › Extensions gallery and filters (TAL-2142)', () => {
  const PINS = {
    id: 'pins', name: 'Message Pins', description: 'Pin individual messages in a conversation.', version: '0.1.0', capabilities: ['manifest-bundle'], homepage: 'https://example.com/pins',
    download: 'https://hermes-webui.github.io/x/pins.zip', sha256: 'a'.repeat(64),
    permissions: { webui_api: { read: ['session'], write: [] }, dom: { owned: false, mutates_core_views: false }, storage: { owned: [], note: 'words only' }, network_external: false, native_host: true },
  }
  const FAV = { id: 'fav', name: 'Model Favorites', description: 'Star your most-used models', version: '0.1.0', homepage: 'javascript:alert(1)' }

  it('ships each registry entry typed, drops entries without an id, and filters by name or description with the gallery total', async () => {
    const stateDir = tempDir('talaria-ext-')
    const root = join(stateDir, 'ext-root')
    mkdirSync(root)
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ extensions: [{ id: 'fav', name: 'Model Favorites' }] }))
    const registryFetch: typeof fetch = () => Promise.resolve(new Response(JSON.stringify({ extensions: [PINS, FAV, { name: 'No id' }, { id: '  ' }] }), { status: 200 }))
    const service = new ExtensionService({ documents: new JsonDocuments(stateDir), env: { TALARIA_WEB_EXTENSION_DIR: root, TALARIA_WEB_EXTENSION_MANIFEST: 'manifest.json' }, stateDir, isAuthEnabled: () => Promise.resolve(false), fetch: registryFetch, log: () => undefined })
    const all = await service.registry()
    expect(all.total).toBe(2)
    expect(all.entries).toEqual([
      // Only declarations that grant something name a permission; the registry's `download` is the install URL.
      { id: 'pins', name: 'Message Pins', description: PINS.description, version: '0.1.0', installed: false, capabilities: ['manifest-bundle'], permissions: ['webui_api', 'native_host'], homepage: 'https://example.com/pins', download_url: PINS.download, sha256: PINS.sha256 },
      // No declared permissions or capabilities read as empty lists; a non-http homepage is no link; a listed id is installed.
      { id: 'fav', name: 'Model Favorites', description: FAV.description, version: '0.1.0', installed: true, capabilities: [], permissions: [], homepage: null, download_url: '', sha256: '' },
    ])
    expect(await service.registry('PIN')).toMatchObject({ total: 2, entries: [{ id: 'pins' }] })
    expect(await service.registry('most-used')).toMatchObject({ total: 2, entries: [{ id: 'fav' }] })
    expect(await service.registry('nothing like it')).toEqual({ total: 2, entries: [] })
  })

  it('filters /api/extensions/manifests by name, id or description and counts every row and every enabled row', async () => {
    const root = tempDir('talaria-ext-')
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ extensions: [
      { id: 'flightdeck', name: 'Flightdeck', description: 'Live agent instruments', panel: 'f/index.html' },
      { id: 'off', name: 'Quiet', description: 'Turned off', panel: 'o/index.html', enabled: false },
      { id: 'notes', name: 'Notes', description: 'Scratch pad', panel: 'n/index.html' },
    ] }))
    const s = await bootTestServer({ env: { TALARIA_WEB_EXTENSION_DIR: root, TALARIA_WEB_EXTENSION_MANIFEST: 'manifest.json' } })
    try {
      const ids = (body: Json): string[] => (body.manifests as Json[]).map((m) => String(m.id))
      const all = await json(await s.get('/api/extensions/manifests'))
      expect(ids(all)).toEqual(['flightdeck', 'off', 'notes'])
      expect(all).toMatchObject({ total: 3, enabled_count: 2 })
      for (const [q, want] of [['FLIGHT', ['flightdeck']], ['off', ['off']], ['scratch', ['notes']], ['zzz', []]] as const) {
        const body = await json(await s.get(`/api/extensions/manifests?q=${q}`))
        expect(ids(body)).toEqual(want)
        expect(body).toMatchObject({ total: 3, enabled_count: 2 })
      }
    } finally {
      await s.close()
    }
  })
})

describe('extension directory rows in /api/extensions/manifests (TAL-704)', () => {
  it('ships panel (relative to the manifest folder), nav, capabilities, and permissions from the manifest entry, and marks a scripts-only entry legacy', async () => {
    const root = tempDir('talaria-ext-')
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ extensions: [
      { id: 'live', name: 'Live', version: '2.0.0', description: 'A panel', panel: 'live/index.html', nav: { label: 'Live Panel', icon: 'star' }, capabilities: ['theme', 'toast', 'root'], permissions: { storage: { owned: true }, network: false, ['x'.repeat(65)]: true } },
      { id: 'legacy', name: 'Legacy', scripts: ['legacy.js'], stylesheets: ['legacy.css'] },
      { id: 'shared', name: 'Shared', panel: './shared/index.html' },
    ] }))
    const s = await bootTestServer({ env: { TALARIA_WEB_EXTENSION_DIR: root, TALARIA_WEB_EXTENSION_MANIFEST: 'manifest.json' } })
    // A stale gallery install record for the same id never makes a configured entry a gallery row (no Uninstall).
    writeFileSync(join(s.state, 'extension-install-manifest.json'), JSON.stringify({ version: 1, installed: { shared: { version: '1', files: ['index.html'], installed_at: '' } } }))
    try {
      const rows = (await json(await s.get('/api/extensions/manifests'))).manifests as Json[]
      expect(rows.find((m) => m.id === 'live')).toMatchObject({
        source: 'manifest', version: '2.0.0', description: 'A panel', enabled: true, can_toggle: true, legacy_injection: false,
        panel: 'extensions/live/index.html', nav: { label: 'Live Panel', icon: 'star' }, capabilities: ['theme', 'toast'], permissions: { storage: true, network: false },
      })
      // Keys the frontend contract rejects (over 64 chars) are dropped rather than failing the whole list.
      expect(rows.find((m) => m.id === 'live')?.permissions).toEqual({ storage: true, network: false })
      expect(rows.find((m) => m.id === 'shared')).toMatchObject({ source: 'manifest', panel: 'extensions/shared/index.html' })
      expect(rows.find((m) => m.id === 'legacy')).toMatchObject({ source: 'manifest', panel: null, nav: null, legacy_injection: true, enabled: false, can_toggle: false })
    } finally {
      await s.close()
    }
  })

  it('reads a gallery folder\'s extension.json when it has no manifest.json, and manifest.json wins when both exist', async () => {
    const s = await bootTestServer()
    try {
      const ext = (id: string): string => { const dir = join(s.state, 'extensions', id); mkdirSync(dir, { recursive: true }); return dir }
      writeFileSync(join(ext('only-ext'), 'extension.json'), JSON.stringify({ extensions: [{ id: 'only-ext', panel: 'index.html' }] }))
      writeFileSync(join(ext('both'), 'manifest.json'), JSON.stringify({ extensions: [{ id: 'both', panel: 'from-manifest.html' }] }))
      writeFileSync(join(ext('both'), 'extension.json'), JSON.stringify({ extensions: [{ id: 'both', panel: 'from-extension.html' }] }))
      // The shipped example roots its panel at the extension id (`hello-panel/index.html`); install strips that folder.
      writeFileSync(join(ext('hello-panel'), 'extension.json'), readFileSync(new URL('../../../../docs/examples/extensions/hello-panel/extension.json', import.meta.url)))
      const record = { version: '1.0.0', files: ['index.html'], installed_at: '2026-01-01T00:00:00Z' }
      writeFileSync(join(s.state, 'extension-install-manifest.json'), JSON.stringify({ version: 1, installed: { 'only-ext': record, both: record, 'hello-panel': record } }))
      const rows = (await json(await s.get('/api/extensions/manifests'))).manifests as Json[]
      expect(rows.find((m) => m.id === 'only-ext')).toMatchObject({ source: 'gallery', panel: 'extensions/only-ext/index.html' })
      expect(rows.find((m) => m.id === 'both')).toMatchObject({ source: 'gallery', panel: 'extensions/both/from-manifest.html' })
      expect(rows.find((m) => m.id === 'hello-panel')).toMatchObject({ source: 'gallery', panel: 'extensions/hello-panel/index.html', nav: { label: 'Hello' } })
      expect((await json(await s.get('/api/extensions/status'))).warnings).not.toEqual(expect.arrayContaining([{ code: 'gallery_manifest_missing', source: 'gallery' }]))
    } finally {
      await s.close()
    }
  })

  it('still warns `gallery_manifest_missing` for a gallery folder with neither manifest.json nor extension.json', async () => {
    const s = await bootTestServer()
    try {
      mkdirSync(join(s.state, 'extensions', 'bare'), { recursive: true })
      writeFileSync(join(s.state, 'extension-install-manifest.json'), JSON.stringify({ version: 1, installed: { bare: { version: '1.0.0', files: ['index.html'], installed_at: '2026-01-01T00:00:00Z' } } }))
      expect((await json(await s.get('/api/extensions/status'))).warnings).toEqual(expect.arrayContaining([{ code: 'gallery_manifest_missing', source: 'gallery' }]))
      expect(((await json(await s.get('/api/extensions/manifests'))).manifests as Json[]).find((m) => m.id === 'bare')).toBeUndefined()
    } finally {
      await s.close()
    }
  })
})

describe('sanitized theme, tts, and sidecar in /api/extensions/manifests rows (TAL-711)', () => {
  it('ships the allowlisted theme tokens, the tts engine, and the loopback sidecar with its saved consent; rejects what has nothing left', async () => {
    const root = tempDir('talaria-ext-')
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ extensions: [
      {
        id: 'deck', name: 'Deck', panel: 'deck/index.html', capabilities: ['theme', 'tts', 'sidecar'],
        theme: { key: 'deck', name: 'Deck', scheme: 'dark', colors: ['#111', 'nope;', '#222', '#333', '#444'], tokens: { '--bg': '#101010', '--surface2': 'rgb(1, 2, 3)', '--evil': 'red', '--accent': 'url(x)' } },
        tts: { id: 'voicebox', label: 'Voice Box' },
        sidecar: { type: 'loopback', origin: 'http://127.0.0.1:4567', health_path: '/healthz' },
      },
      { id: 'bare', name: 'Bare', panel: 'bare/index.html', theme: { key: 'bare', name: 'Bare', tokens: { '--evil': 'red', '--bg': 'expression(alert(1))' } }, tts: { id: 'Bad Id', label: '' }, sidecar: { type: 'loopback', origin: 'http://example.com' } },
      { id: 'nameless', name: 'Nameless', panel: 'n/index.html', theme: { key: 'Nope Key', name: 'X', tokens: { '--bg': '#000' } } },
      // A headless skin keeps an entry with leftover legacy assets runnable; its key never collides with a built-in skin.
      { id: 'headless', name: 'Headless', scripts: ['old.js'], theme: { key: 'default', name: 'Default Too', tokens: { '--bg': '#000' } } },
      { id: 'token', name: 'Token', panel: 't/index.html', sidecar: { type: 'loopback', origin: 'http://127.0.0.1:4568', proxy_auth: 'token-v1' } },
    ] }))
    const s = await bootTestServer({ env: { TALARIA_WEB_EXTENSION_DIR: root, TALARIA_WEB_EXTENSION_MANIFEST: 'manifest.json' } })
    try {
      const row = async (id: string): Promise<Json | undefined> => ((await json(await s.get('/api/extensions/manifests'))).manifests as Json[]).find((m) => m.id === id)
      expect(await row('deck')).toMatchObject({
        theme: { key: 'deck:deck', name: 'Deck', scheme: 'dark', colors: ['#111', '#222', '#333'], tokens: { '--bg': '#101010', '--surface2': 'rgb(1, 2, 3)' } },
        tts: { id: 'voicebox', label: 'Voice Box' },
        sidecar: { origin: 'http://127.0.0.1:4567', health_path: '/healthz', consented: false },
        warnings: [],
      })
      expect(Object.keys(((await row('deck'))?.theme as Json).tokens as Json)).toEqual(['--bg', '--surface2'])
      expect(await row('bare')).toMatchObject({ theme: null, tts: null, sidecar: null, warnings: ['theme_rejected', 'tts_rejected'] })
      expect(await row('nameless')).toMatchObject({ theme: null, warnings: ['theme_rejected'] })
      expect(await row('headless')).toMatchObject({ enabled: true, can_toggle: true, legacy_injection: false, panel: null, theme: { key: 'headless:default' } })
      // The proxy refuses token-v1 sidecars in this release, so the row ships none.
      expect((await row('token'))?.sidecar).toBeNull()
      // Consent comes from the same saved state the proxy enforces.
      expect((await post(s, '/api/extensions/sidecar-proxy-consent', { id: 'deck', approved: true })).status).toBe(200)
      expect((await row('deck'))?.sidecar).toEqual({ origin: 'http://127.0.0.1:4567', health_path: '/healthz', consented: true })
      // A disabled extension's sidecar is unavailable to the proxy, so the row ships none.
      expect((await post(s, '/api/extensions/toggle', { id: 'deck', enabled: false })).status).toBe(200)
      expect((await row('deck'))?.sidecar).toBeNull()
    } finally {
      await s.close()
    }
  })

  it('ships source "gallery", version, panel, nav, capabilities, theme and tts from a gallery-installed top-level manifest', async () => {
    const s = await bootTestServer()
    try {
      mkdirSync(join(s.state, 'extensions', 'gal'), { recursive: true })
      writeFileSync(join(s.state, 'extensions', 'gal', 'manifest.json'), JSON.stringify({ name: 'Gal', version: '1.0.0', panel: 'index.html', capabilities: ['theme', 'tts'], theme: { key: 'gal', name: 'Gal', tokens: { '--accent': '#ff8800' } }, tts: { id: 'gal-voice', label: 'Gal Voice' } }))
      writeFileSync(join(s.state, 'extension-install-manifest.json'), JSON.stringify({ version: 1, installed: { gal: { version: '1.0.0', files: ['manifest.json', 'index.html'], installed_at: '2026-01-01T00:00:00Z' } } }))
      const rows = (await json(await s.get('/api/extensions/manifests'))).manifests as Json[]
      expect(rows.find((m) => m.id === 'gal')).toMatchObject({ source: 'gallery', version: '1.0.0', enabled: true, panel: 'extensions/gal/index.html', nav: { label: 'Gal' }, capabilities: ['theme', 'tts'], theme: { key: 'gal:gal', name: 'Gal', tokens: { '--accent': '#ff8800' } }, tts: { id: 'gal-voice', label: 'Gal Voice' }, sidecar: null })
      // A headless skin-only gallery manifest is still an extension row.
      mkdirSync(join(s.state, 'extensions', 'skin'), { recursive: true })
      writeFileSync(join(s.state, 'extensions', 'skin', 'manifest.json'), JSON.stringify({ name: 'Skin', capabilities: ['theme'], theme: { key: 'skin', name: 'Skin', tokens: { '--bg': '#000' } } }))
      writeFileSync(join(s.state, 'extension-install-manifest.json'), JSON.stringify({ version: 1, installed: { gal: { version: '1.0.0', files: ['manifest.json', 'index.html'], installed_at: '2026-01-01T00:00:00Z' }, skin: { version: '1.0.0', files: ['manifest.json'], installed_at: '2026-01-01T00:00:00Z' } } }))
      const skin = ((await json(await s.get('/api/extensions/manifests'))).manifests as Json[]).find((m) => m.id === 'skin')
      expect(skin).toMatchObject({ source: 'gallery', enabled: true, panel: null, theme: { key: 'skin:skin', tokens: { '--bg': '#000' } } })
    } finally {
      await s.close()
    }
  })
})

describe('extension state transactions (review round 41)', () => {
  it('a toggle that lands while a consent change awaits the auth probe is not overwritten by the consent write', async () => {
    const stateDir = tempDir('talaria-ext-')
    const root = join(stateDir, 'ext-root')
    mkdirSync(root)
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ extensions: [{ id: 'ext-one', name: 'Ext One', sidecar: { type: 'loopback', origin: 'http://127.0.0.1:4567' } }] }))
    let releaseAuth: (v: boolean) => void = () => undefined
    const gate = new Promise<boolean>((r) => { releaseAuth = r })
    let probed!: () => void
    const probing = new Promise<void>((r) => { probed = r })
    const service = new ExtensionService({ documents: new JsonDocuments(stateDir), env: { TALARIA_WEB_EXTENSION_DIR: root, TALARIA_WEB_EXTENSION_MANIFEST: 'manifest.json' }, stateDir, isAuthEnabled: () => { probed(); return gate }, fetch, log: () => undefined })
    const consent = service.setConsent('ext-one', true)
    // The consent change has read the state and holds at the auth probe when the toggle lands.
    await probing
    const toggle = service.setEnabled('ext-one', false)
    releaseAuth(false)
    await Promise.all([consent, toggle])
    expect(JSON.parse(readFileSync(join(stateDir, 'extension-overrides.json'), 'utf8'))).toMatchObject({ disabled_extensions: ['ext-one'], sidecar_proxy_consents: { 'ext-one': 'http://127.0.0.1:4567' } })
  })
})

describe('automation blueprints', () => {
  it('lists profile blueprints and fills an editable draft without creating a job', async () => {
    const sidecar = new FakeSidecar()
    const blueprint = { key: 'team:brief', title: 'Team brief', description: 'A team digest', category: 'daily', source: 'plugin' as const, plugin: 'team', schedule_label: 'daily at 09:00', slots: [] }
    sidecar.respond('cron.blueprints', () => ({ blueprints: [blueprint] }))
    sidecar.respond('cron.blueprint_fill', ({ key, values }) => {
      if (values.time === 'bad') throw new SidecarError('invalid time', { code: -32602, condition: 'invalid_params' })
      expect(key).toBe('team:brief')
      return { draft: { name: 'Team brief', prompt: `Brief ${values.topic}`, schedule: '30 8 * * *', deliver: 'local', skills: ['summary'] } }
    })
    const s = await bootTestServer({ sidecar })
    onTestFinished(() => s.close())
    const listed = await s.get('/api/cron/blueprints')
    expect(listed.status).toBe(200)
    expect(await json(listed)).toEqual({ blueprints: [blueprint] })
    const filled = await post(s, '/api/cron/blueprints/fill', { key: 'team:brief', values: { topic: 'releases' } })
    expect(filled.status).toBe(200)
    expect(await json(filled)).toMatchObject({ draft: { prompt: 'Brief releases', schedule: '30 8 * * *', skills: ['summary'] } })
    expect((await post(s, '/api/cron/blueprints/fill', { key: 'team:brief', values: { time: 'bad' } })).status).toBe(400)
    expect(sidecar.calls.filter((c) => c.method === 'cron.create')).toEqual([])
    expect(sidecar.calls.filter((c) => c.method === 'cron.blueprints' || c.method === 'cron.blueprint_fill').every((c) => (c.params as Json).profile_home === s.deps.config.hermesHome)).toBe(true)
  })
})
