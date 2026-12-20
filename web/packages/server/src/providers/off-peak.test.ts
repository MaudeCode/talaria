import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { OffPeakStatusSchema, type SidecarResult } from '@maudecode/talaria-web-contracts'
import { AgentConfig } from '../config/agent-config.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { SidecarError } from '../sidecar/client.js'
import { tempDir } from '../test/temp-dir.js'
import { ProviderCatalog } from './catalog.js'

type Answer = SidecarResult<'plugins.off_peak_status'>

/** 2026-12-21 is a Monday: 12:00 UTC opens the peak window that 18:00 UTC closes. */
const PEAK_START = Date.parse('2026-12-21T12:00:00Z') / 1000
const PEAK_END = Date.parse('2026-12-21T18:00:00Z') / 1000
const ok = (status: Partial<NonNullable<Answer['status']>> = {}): Answer => ({ state: 'ok', status: {
  window: 'peak', next_window: 'off-peak', next_change_at: '2026-12-21T18:00:00+00:00', pending: 3, approved: 1, queue_error: false, ...status,
} })

describe('provider off-peak hours from an enabled plugin (TAL-1357)', () => {
  let home: string
  let sidecar: FakeSidecar
  let catalog: ProviderCatalog
  let clock: number
  let answers: Map<string, Answer | Error>
  const reads = () => sidecar.calls.filter((c) => c.method === 'plugins.off_peak_status')
  const read = async (provider = 'ollama-cloud', profileHome = home) => {
    const view = await catalog.offPeak(profileHome, provider)
    if (view) OffPeakStatusSchema.parse(view)
    return view
  }

  beforeEach(() => {
    home = tempDir('talaria-off-peak-')
    writeFileSync(join(home, 'config.yaml'), '# synthetic config\n')
    clock = PEAK_START + 3600
    answers = new Map()
    sidecar = new FakeSidecar()
    sidecar.respond('plugins.off_peak_status', (params) => {
      const answer = answers.get(params.profile_home) ?? { state: 'absent', status: null }
      if (answer instanceof Error) throw answer
      return answer
    })
    catalog = new ProviderCatalog({ sidecar: () => sidecar, config: new AgentConfig({ sidecar: () => sidecar, env: {} }), env: {}, now: () => clock, log: () => undefined, costBudget: () => null, isRootProfileHome: () => true })
  })

  it('shows the peak window with its change time, countdown and queue counts', async () => {
    answers.set(home, ok())
    expect(await read()).toEqual({
      source: 'offpeak-bekci', name: 'Off-Peak Watch', status: 'available', window: 'peak', next_window: 'off_peak',
      next_change_at: '2026-12-21T18:00:00Z', seconds_to_change: 5 * 3600, pending: 3, approved: 1, read_at: '2026-12-21T13:00:00Z',
    })
    expect(reads().map((c) => c.params)).toEqual([{ profile_home: home, plugin: 'offpeak-bekci' }])
  })

  it('shows the off-peak window running until the next peak', async () => {
    clock = PEAK_END + 60
    answers.set(home, ok({ window: 'off-peak', next_window: 'peak', next_change_at: '2026-12-22T12:00:00+00:00', pending: 0, approved: 0 }))
    expect(await read()).toMatchObject({ status: 'available', window: 'off_peak', next_window: 'peak', next_change_at: '2026-12-22T12:00:00Z', seconds_to_change: 17 * 3600 + 59 * 60, pending: 0, approved: 0 })
  })

  it('reads the plugin again at the exact instant its window changes, never reusing the old window', async () => {
    clock = PEAK_END - 30
    answers.set(home, ok())
    await read()
    answers.set(home, ok({ window: 'off-peak', next_window: 'peak', next_change_at: '2026-12-22T12:00:00Z' }))
    clock = PEAK_END - 1
    expect(await read()).toMatchObject({ window: 'peak', seconds_to_change: 1 })
    // A fraction of a second before the change still counts down a whole second: a zero would end the client's countdown early.
    clock = PEAK_END - 0.4
    expect(await read()).toMatchObject({ window: 'peak', seconds_to_change: 1 })
    clock = PEAK_END
    expect(await read()).toMatchObject({ status: 'available', window: 'off_peak', next_change_at: '2026-12-22T12:00:00Z' })
    expect(reads()).toHaveLength(2)
  })

  it('refuses a malformed window, or a window change that is not ahead', async () => {
    const unknown = { source: 'offpeak-bekci', name: 'Off-Peak Watch', status: 'unavailable', window: null, next_window: null, next_change_at: null, seconds_to_change: null, pending: null, approved: null, read_at: null }
    for (const status of [{ window: 'busy' }, { next_window: 'peak' }, { next_change_at: 'soon' }, { next_change_at: '2026-12-21T18:00:00' }, { next_change_at: '2026-12-21T13:00:00Z' }, { next_change_at: '2027-01-21T18:00:00Z' }]) {
      const profile = tempDir('talaria-off-peak-malformed-')
      answers.set(profile, ok(status))
      expect(await read('ollama-cloud', profile), JSON.stringify(status)).toEqual(unknown)
    }
  })

  it('shows nothing when no enabled plugin reports the provider, and reads nothing for other providers', async () => {
    expect(await read()).toBeNull()
    expect(await read('anthropic')).toBeNull()
    expect(reads()).toHaveLength(1)
  })

  it('keeps the last reading as stale while the plugin fails, until 15 minutes or the window change', async () => {
    answers.set(home, ok())
    await read()
    answers.set(home, { state: 'failed', status: null })
    clock += 60
    expect(await read()).toMatchObject({ status: 'stale', window: 'peak', pending: 3, read_at: '2026-12-21T13:00:00Z', seconds_to_change: 5 * 3600 - 60 })
    clock += 14 * 60
    expect(await read()).toMatchObject({ status: 'unavailable', window: null, pending: null, read_at: '2026-12-21T13:00:00Z' })
  })

  it('shows an unknown status for a plugin that never answered, and keeps a known plugin explicit when the sidecar fails', async () => {
    answers.set(home, { state: 'failed', status: null })
    expect(await read()).toMatchObject({ status: 'unavailable', window: null, read_at: null })
    answers.set(home, new SidecarError('sidecar restarting', { condition: 'sidecar_unavailable' }))
    clock += 60
    expect(await read()).toMatchObject({ status: 'unavailable', window: null })
    const other = tempDir('talaria-off-peak-other-')
    answers.set(other, new SidecarError('sidecar restarting', { condition: 'sidecar_unavailable' }))
    expect(await read('ollama-cloud', other)).toBeNull()
  })

  it('drops malformed or negative counts but keeps a valid window', async () => {
    for (const [pending, approved] of [[-1, 2], [1.5, 2], ['3', 2], [2, null], [2, 10_000_001]] as const) {
      answers.set(home, ok({ pending, approved }))
      clock += 60
      expect(await read()).toMatchObject({ status: 'available', window: 'peak', pending: null, approved: null })
    }
    answers.set(home, ok({ queue_error: true }))
    clock += 60
    expect(await read()).toMatchObject({ status: 'available', pending: null, approved: null })
  })

  it('reads each profile from its own home and keeps their readings apart', async () => {
    const other = tempDir('talaria-off-peak-other-')
    answers.set(home, ok({ pending: 3 }))
    answers.set(other, ok({ pending: 7 }))
    expect(await read('ollama-cloud', home)).toMatchObject({ pending: 3 })
    expect(await read('ollama-cloud', other)).toMatchObject({ pending: 7 })
    expect(reads().map((c) => (c.params as { profile_home: string }).profile_home)).toEqual([home, other])
  })

  it('reuses a reading for a minute, then reads the plugin again', async () => {
    answers.set(home, ok({ pending: 3 }))
    await read()
    answers.set(home, ok({ pending: 4 }))
    clock += 59
    expect(await read()).toMatchObject({ pending: 3, seconds_to_change: 5 * 3600 - 59, read_at: '2026-12-21T13:00:00Z' })
    clock += 1
    expect(await read()).toMatchObject({ pending: 4, read_at: '2026-12-21T13:01:00Z' })
    expect(reads()).toHaveLength(2)
  })

  it('pins the shared fixture of each status a client renders', async () => {
    answers.set(home, ok())
    const available = await read()
    answers.set(home, { state: 'failed', status: null })
    clock += 60
    const stale = await read()
    clock += 15 * 60
    const unavailable = await read()
    const fixture = { available, stale, unavailable }
    const path = join(import.meta.dirname, '../../../../../contracts/fixtures/provider-off-peak.json')
    if (process.env.RECORD_TAL1357) writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`)
    expect(fixture).toEqual(JSON.parse(readFileSync(path, 'utf8')))
  })

  it('keeps the newer reading when an older read answers last', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    sidecar.respond('plugins.off_peak_status', async () => { await held; return ok({ pending: 1 }) })
    const slow = catalog.offPeak(home, 'ollama-cloud')
    clock += 60
    sidecar.respond('plugins.off_peak_status', () => ok({ pending: 2 }))
    expect(await read()).toMatchObject({ pending: 2 })
    release()
    await slow
    clock += 1
    expect(await read()).toMatchObject({ pending: 2, read_at: '2026-12-21T13:01:00Z' })
  })
})
