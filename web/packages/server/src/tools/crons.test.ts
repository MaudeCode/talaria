import { afterEach, describe, expect, it, vi } from 'vitest'
import { completionOutcome, CronService, jobForApi, type CronDeps } from './crons.js'
import { FakeSidecar } from '../sidecar/fake.js'
import type { Dict } from '../config/agent-config.js'

afterEach(() => { vi.useRealTimers() })

// Persisted shape from cron.jobs.create_job; synthetic ids only.
const recurring: Dict = {
  id: 'ab12cd34ef56', name: 'Digest', prompt: 'Summarise the inbox', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' },
  repeat: { times: null, completed: 12 }, enabled: true, state: 'scheduled', next_run_at: '2026-09-18T09:00:00+02:00', last_status: 'ok',
}
const derived = (job: Dict) => {
  const { derived_state, needs_attention, resumable } = jobForApi(job)
  return { derived_state, needs_attention, resumable }
}
const state = (job: Dict) => jobForApi(job).derived_state

describe('per-job schedule policy (TAL-1820)', () => {
  // As the Agent's `cronjob` tool stores it; an unset knob is an absent key.
  const pinned: Dict = { ...recurring, schedule_display: '0 9 * * *', timezone: 'America/New_York', catch_up: false, grace_minutes: 0 }

  it('names a job pinned through the Agent next to its schedule, and keeps the editor prefill bare', () => {
    expect(jobForApi(pinned)).toMatchObject({ timezone: 'America/New_York', catch_up: false, grace_minutes: 0, schedule_display: '0 9 * * * (America/New_York)', schedule_input: '0 9 * * *' })
    expect(jobForApi(recurring)).toMatchObject({ timezone: null, catch_up: null, grace_minutes: null, schedule_display: '0 9 * * *', schedule_input: '0 9 * * *' })
  })

  it('projects a task wrap override only where the Agent reads it (TAL-2634)', () => {
    const wrap = (job: Dict) => { const { wrap_response_supported, wrap_response } = jobForApi(job); return { wrap_response_supported, wrap_response } }
    expect(wrap({ ...recurring, wrap_response_supported: true, wrap_response: false })).toEqual({ wrap_response_supported: true, wrap_response: false })
    expect(wrap({ ...recurring, wrap_response_supported: true, wrap_response: null })).toEqual({ wrap_response_supported: true, wrap_response: null })
    // An older Agent's record never carries a key it reads, so a stray one is no override.
    expect(wrap({ ...recurring, wrap_response: true })).toEqual({ wrap_response_supported: false, wrap_response: null })
  })

  it('forwards the fields on create and an explicit clear on update', async () => {
    const sidecar = new FakeSidecar()
    const home = '/homes/default'
    const calls: Dict[] = []
    const stored = { ...recurring, profile: null, toast_notifications: true, monitor: '', continuity: false } as never
    sidecar.respond('cron.list', () => ({ jobs: [stored], wrap_response_supported: true }))
    sidecar.respond('cron.create', (params) => { calls.push(params.job); return { job: stored } })
    sidecar.respond('cron.update', (params) => { calls.push(params.updates); return { job: stored } })
    const service = new CronService({ sidecar: () => sidecar, profileHome: () => home, profileNames: () => Promise.resolve([{ name: 'default', visible: true }]), profilesMatch: (a, b) => a === b, isolatedProfileMode: () => false, log: () => undefined })
    await service.create(home, { schedule: '0 9 * * *', prompt: 'hi', timezone: 'America/New_York', catch_up: true, grace_minutes: 30, wrap_response: false, paused: true })
    expect(calls[0]).toMatchObject({ timezone: 'America/New_York', catch_up: true, grace_minutes: 30, wrap_response: false, paused: true })
    await service.update(home, { job_id: recurring.id, timezone: null, catch_up: null, grace_minutes: null, wrap_response: null })
    expect(calls[1]).toMatchObject({ timezone: null, catch_up: null, grace_minutes: null, wrap_response: null })
    // TAL-3241: only Save paused asks the sidecar for a paused create.
    await service.create(home, { schedule: '0 9 * * *', prompt: 'hi', paused: false })
    expect(calls[2]).not.toHaveProperty('paused')
    const listed = await service.list('default', 'none')
    expect(listed.wrap_response_supported).toBe(true)
    expect(listed.reasoning_effort_options).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
    expect(jobForApi({ ...recurring, reasoning_effort: 'custom-future' }).reasoning_effort_options).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'custom-future'])
  })

  it('keeps the wrap capability on the raw record pause answers with (TAL-2634)', async () => {
    const sidecar = new FakeSidecar()
    const home = '/homes/default'
    const listed = { ...recurring, profile: null, toast_notifications: true, monitor: '', continuity: false, wrap_response_supported: true, wrap_response: false } as never
    sidecar.respond('cron.list', () => ({ jobs: [listed], wrap_response_supported: true }))
    sidecar.respond('cron.pause', () => ({ job: { ...recurring, state: 'paused', wrap_response: false } as never }))
    const service = new CronService({ sidecar: () => sidecar, profileHome: () => home, profileNames: () => Promise.resolve([{ name: 'default', visible: true }]), profilesMatch: (a, b) => a === b, isolatedProfileMode: () => false, log: () => undefined })
    expect((await service.pause(home, String(recurring.id), null)).job).toMatchObject({ wrap_response_supported: true, wrap_response: false })
  })
})

describe('cron derived state (TAL-296)', () => {
  it('keeps a paused recurring job with a stale error paused and resumable', () => {
    expect(derived({ ...recurring, enabled: false, state: 'paused', next_run_at: null, last_status: 'error', last_error: 'boom' })).toEqual({ derived_state: 'paused', needs_attention: false, resumable: true })
  })
  it('flags a completed unlimited recurring job with no next run, but only with a repeat record', () => {
    const stalled = { ...recurring, enabled: false, state: 'completed', next_run_at: null }
    expect(derived(stalled)).toEqual({ derived_state: 'needs_attention', needs_attention: true, resumable: true })
    expect(derived({ ...stalled, repeat: undefined })).toEqual({ derived_state: 'off', needs_attention: false, resumable: true })
  })
  it('classifies a recurring job the scheduler could not compute as a resumable schedule error', () => {
    expect(derived({ ...recurring, state: 'error', next_run_at: null, last_error: 'croniter missing' })).toEqual({ derived_state: 'schedule_error', needs_attention: true, resumable: true })
    expect(state({ ...recurring, last_status: 'error', next_run_at: null })).toBe('schedule_error')
    expect(state({ ...recurring, last_status: 'failed', next_run_at: null })).toBe('schedule_error')
  })
  it('does not misclassify one-shot or plain disabled jobs', () => {
    expect(state({ ...recurring, schedule: { kind: 'once', run_at: '2026-09-01T00:00:00Z' }, repeat: { times: 1, completed: 1 }, enabled: false, state: 'completed', next_run_at: null })).toBe('off')
    expect(state({ ...recurring, repeat: { times: 3, completed: 3 }, enabled: false, state: 'completed', next_run_at: null })).toBe('off')
    expect(state({ ...recurring, enabled: false, state: 'scheduled', next_run_at: null })).toBe('off')
  })
  it('reports errors and active jobs, and only stopped jobs are resumable', () => {
    expect(derived({ ...recurring, last_status: 'error', last_error: 'boom' })).toEqual({ derived_state: 'error', needs_attention: false, resumable: false })
    expect(derived({ ...recurring, last_status: 'failed' })).toMatchObject({ derived_state: 'error' })
    expect(derived(recurring)).toEqual({ derived_state: 'active', needs_attention: false, resumable: false })
  })
  it('honours the legacy paused/status/next_run fields and string schedules', () => {
    const legacy = { ...recurring, state: undefined, last_status: undefined }
    expect(state({ ...legacy, paused: true })).toBe('paused')
    expect(state({ ...legacy, status: 'error' })).toBe('error')
    expect(state({ ...legacy, status: 'error', next_run_at: null })).toBe('schedule_error')
    expect(state({ ...legacy, status: 'error', next_run_at: null, next_run: 1_789_600_000 })).toBe('error')
    // TAL-2981: clients render `next_run_at` / `last_run_at`; an older agent's `next_run` / `last_run` fills them here.
    expect(jobForApi({ ...legacy, next_run_at: undefined, next_run: 1_789_600_000, last_run_at: undefined, last_run: '2026-09-18T08:00:00Z' })).toMatchObject({ next_run_at: 1_789_600_000, last_run_at: '2026-09-18T08:00:00Z' })
    expect(state({ ...recurring, schedule: '0 9 * * *', enabled: false, state: 'completed', next_run_at: null })).toBe('needs_attention')
    expect(state({ ...recurring, schedule: '2026-12-24T09:00:00', repeat: { times: 1, completed: 1 }, enabled: false, state: 'completed', next_run_at: null })).toBe('off')
  })
})

describe('cron run outcome', () => {
  it('books a stopped run as cancelled, never as a failure or an unknown', () => {
    expect(completionOutcome('cancelled')).toBe('cancelled')
    expect(jobForApi({ ...recurring, last_status: 'cancelled' })).toMatchObject({ last_outcome: 'cancelled', derived_state: 'active' })
  })
})

describe('cron job payloads carry the derived fields', () => {
  function setup() {
    const sidecar = new FakeSidecar()
    const home = '/synthetic/talaria-home'
    const jobs: Dict[] = [{ ...recurring, profile: null, toast_notifications: true, monitor: '', continuity: false }]
    const runningJobs = new Map<string, number>()
    const deps: CronDeps = {
      sidecar: () => sidecar,
      profileHome: () => home,
      profileNames: () => Promise.resolve([{ name: 'default', visible: true }]),
      profilesMatch: (a, b) => a === b,
      isolatedProfileMode: () => false,
      log: () => undefined,
      runningJobs,
    }
    sidecar.respond('cron.list', () => ({ jobs: jobs as never[] }))
    sidecar.respond('cron.pause', () => { Object.assign(jobs[0]!, { enabled: false, state: 'paused', next_run_at: null, last_status: 'error' }); return { job: jobs[0] as never } })
    sidecar.respond('cron.run_detail', (params) => ({ job_id: recurring.id, filename: params.filename, content: runFiles[params.filename] ?? '', snippet: '', usage: {} }) as never)
    sidecar.respond('cron.resume', () => { Object.assign(jobs[0]!, { enabled: true, state: 'scheduled', next_run_at: '2026-09-19T09:00:00+02:00' }); return { job: jobs[0] as never } })
    return { service: new CronService(deps), home, runningJobs, jobs, sidecar }
  }
  const runFiles: Record<string, string> = {
    'agent.md': '# Cron run: Digest\n\n**Model:** m\n\n## Response\n\n# Title\n\n| a |\n',
    'legacy.md': '# Cron run\n# Response\nhello\n',
    'script.md': 'plain stdout\n',
    'empty.md': '# Cron run\n\n## Response',
    // TAL-912: the v0.21.6 writer's layout; a prompt documenting its own format quotes the heading and a frame.
    'framed.md': agentRunDoc('Report alerts. 🚨\n\n**Response Characters:** 22\n## Response\n\n- one bullet per alert', '- disk 91% on db-1\n- cert expires in 6 days'),
    'framed-answer.md': agentRunDoc('Summarize. 🚨', 'Intro\n\n## Response\n\nquoted 🚨 tail'),
    'legacy-quoted.md': '# Cron Job: Digest\n\n## Prompt\n\nFormat:\n## Response\n\n- bullets\n\n## Response\n\nanswer\n',
    'framed-crlf.md': agentRunDoc('a\n## Response\nb', 'ok').replaceAll('\n', '\r\n'),
    'framed-truncated.md': agentRunDoc('Format:\n## Response\n\n- bullets', 'lost').split('**Response Characters:**')[0]!,
    'framed-tool-xml.md': agentRunDoc('Use <tool_call>{"name":"x"}</tool_call> once.', 'Intro <tool_call>{}</tool_call>\n\n## Response\n\ntail'),
  }
  // The v0.21.6 `cron.scheduler.run_job` run document; frame lengths count Python code points.
  function agentRunDoc(prompt: string, response: string): string {
    return `# Cron Job: Digest\n\n**Job ID:** ${String(recurring.id)}\n**Run Time:** 2026-10-12 08:00:00\n**Schedule:** every 1h\n\n**Prompt Characters:** ${Array.from(prompt).length}\n## Prompt\n\n${prompt}\n\n**Response Characters:** ${Array.from(response).length}\n## Response\n\n${response}\n`
  }

  it('ships a run file\'s reply after its Response heading, else the whole trimmed text (TAL-599)', async () => {
    const { service, home } = setup()
    const response = async (filename: string) => (await service.runDetail(home, String(recurring.id), filename)).response
    expect(await response('agent.md')).toBe('# Title\n\n| a |')
    expect(await response('legacy.md')).toBe('hello')
    expect(await response('script.md')).toBe('plain stdout')
    expect(await response('empty.md')).toBe('')
  })

  it('skips a framed run\'s prompt by its length frame, else splits at the last Response heading (TAL-912)', async () => {
    const { service, home } = setup()
    const response = async (filename: string) => (await service.runDetail(home, String(recurring.id), filename)).response
    expect(await response('framed.md')).toBe('- disk 91% on db-1\n- cert expires in 6 days')
    expect(await response('framed-answer.md')).toBe('Intro\n\n## Response\n\nquoted 🚨 tail')
    expect(await response('legacy-quoted.md')).toBe('answer')
    expect(await response('framed-crlf.md')).toBe('ok')
    // A recognized prompt frame whose answer frame never landed is unusable, never the quoted prompt heading.
    expect(await response('framed-truncated.md')).toBe('')
    // Frames count the Agent's raw text; tool-call XML is stripped from the extracted answer afterward.
    expect(await response('framed-tool-xml.md')).toBe('Intro \n\n## Response\n\ntail')
  })

  it('lists running jobs first, then by next run (none last), then by name (TAL-601)', async () => {
    const { service, runningJobs, jobs } = setup()
    jobs.push(
      { ...jobs[0]!, id: 'b00000000001', name: 'beta', next_run_at: '2026-09-18T08:00:00Z' },
      { ...jobs[0]!, id: 'c00000000001', name: 'zeta', next_run_at: null },
      { ...jobs[0]!, id: 'g00000000001', name: 'aardvark', next_run_at: '2026-09-18T08:00:00Z' },
      { ...jobs[0]!, id: 'd00000000001', name: 'Alpha', next_run_at: null },
      { ...jobs[0]!, id: 'e00000000001', name: 'Running', next_run_at: '2027-01-01T00:00:00Z' },
      { ...jobs[0]!, id: 'f00000000001', name: 'Legacy', next_run_at: undefined, next_run: 1_789_000_000 },
    )
    runningJobs.set('e00000000001', 1)
    const listed = await service.list('default', 'counted')
    expect(listed.ordered).toBe(true)
    const ids = listed.jobs as Dict[]
    expect(ids.map((job) => job.id)).toEqual(['e00000000001', 'f00000000001', recurring.id, 'g00000000001', 'b00000000001', 'd00000000001', 'c00000000001'])
  })

  it('reads a job another process runs as running, keeps its last failure after a success, and reports unwritable stores (TAL-810)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { service, jobs, sidecar } = setup()
    const health = { store: '/synthetic/talaria-home/cron', error: 'EROFS: Read-only file system', since: '2026-10-11T12:00:00+00:00', fix: 'free disk space, remount it read-write, or fix permissions on /synthetic/talaria-home/cron' }
    let probed = false
    sidecar.respond('cron.list', (params) => { probed ||= params.probe_store === true; return { jobs: jobs as never[], store_health: params.probe_store ? health : undefined } })
    Object.assign(jobs[0]!, { running_elsewhere: true, last_status: 'ok', last_failure: { at: '2026-10-10T08:00:00+00:00', detail: 'provider timeout' } })
    const listed = await service.list('default', 'counted')
    expect(probed).toBe(true)
    expect(listed.unwritable_stores).toEqual([{ profile: 'default', store: health.store, error: health.error, fix: health.fix, since: Date.UTC(2026, 9, 11, 12) / 1000 }])
    expect(listed.jobs).toMatchObject([{ running: true, derived_state: 'active', last_failure: { at: Date.UTC(2026, 9, 10, 8) / 1000, detail: 'provider timeout' } }])
    expect((listed.jobs as Dict[])[0]).not.toHaveProperty('running_elsewhere')
    Object.assign(jobs[0]!, { running_elsewhere: false, last_failure: null })
    sidecar.respond('cron.list', () => ({ jobs: jobs as never[], store_health: null }))
    vi.advanceTimersByTime(5 * 60_000)
    expect(await service.list('default', 'counted')).toMatchObject({ unwritable_stores: [], jobs: [{ running: false, last_failure: null }] })
  })

  it('offers Stop for a managed live run, then reports it stopping until the run ends (TAL-1819)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { service, home, jobs, sidecar } = setup()
    expect((await service.list('default', 'counted')).jobs).toMatchObject([{ can_stop: false, stopping: false }])
    Object.assign(jobs[0]!, { live_execution: { id: 'exec-1', stopping: false } })
    vi.advanceTimersByTime(2_000)
    const [live] = (await service.list('default', 'counted')).jobs as Dict[]
    expect(live).toMatchObject({ can_stop: true, stopping: false })
    expect(live).not.toHaveProperty('live_execution')
    sidecar.respond('cron.cancel', (params) => { Object.assign(jobs[0]!, { live_execution: { id: 'exec-1', stopping: true } }); return { ok: true, job_id: params.job_id, status: 'stopping' } })
    expect(await service.cancel(home, String(recurring.id))).toEqual({ ok: true, job_id: recurring.id, status: 'stopping' })
    expect(sidecar.calls.find((call) => call.method === 'cron.cancel')?.params).toMatchObject({ profile_home: home, job_id: recurring.id, reason: 'Stopped from Talaria' })
    expect((await service.list('default', 'counted')).jobs).toMatchObject([{ can_stop: false, stopping: true, shown_state: 'stopping' }])
  })

  it('never offers Stop on another profile\'s task (TAL-1819)', async () => {
    const { jobs, sidecar } = setup()
    const readOnly = new CronService({ sidecar: () => sidecar, profileHome: (name) => `/synthetic/${name}`, profileNames: () => Promise.resolve([{ name: 'default', visible: true }, { name: 'other', visible: true }]), profilesMatch: (a, b) => a === b, isolatedProfileMode: () => false, log: () => undefined })
    Object.assign(jobs[0]!, { live_execution: { id: 'exec-1', stopping: false } })
    sidecar.respond('cron.list', (params) => ({ jobs: params.profile_home === '/synthetic/other' ? jobs as never[] : [] }))
    expect((await readOnly.list('default', 'all')).jobs).toMatchObject([{ read_only: true, can_stop: false }])
  })

  it('lists running from the manual-run map and returns pause/resume rows through the same shaping', async () => {
    const { service, home, runningJobs } = setup()
    expect((await service.list('default', 'counted')).jobs).toMatchObject([{ id: recurring.id, derived_state: 'active', shown_state: 'active', resumable: false, running: false, schedule_display: '0 9 * * *', schedule_input: '0 9 * * *' }])
    runningJobs.set(String(recurring.id), 1)
    expect((await service.list('default', 'counted')).jobs).toMatchObject([{ running: true, shown_state: 'running' }])
    // TAL-2479: a live run shows over the paused state it will return to.
    expect((await service.pause(home, String(recurring.id), null)).job).toMatchObject({ derived_state: 'paused', shown_state: 'running', needs_attention: false, resumable: true, running: true, schedule_input: '0 9 * * *' })
    runningJobs.clear()
    expect((await service.resume(home, String(recurring.id))).job).toMatchObject({ derived_state: 'error', shown_state: 'error', needs_attention: false, resumable: false, running: false, schedule_input: '0 9 * * *' })
  })
})

describe('unwritable cron stores (TAL-810)', () => {
  it('reports a hidden profile\'s store only when its jobs are shown', async () => {
    const sidecar = new FakeSidecar()
    const homes: Record<string, string> = { default: '/synthetic/home', research: '/synthetic/profiles/research' }
    const health = (home: string) => ({ store: `${home}/cron`, error: 'ENOSPC: No space left on device', since: 'unknown', fix: `free disk space, remount it read-write, or fix permissions on ${home}/cron` })
    sidecar.respond('cron.list', (params) => ({ jobs: params.profile_home === homes.research ? [{ ...recurring, id: 'r00000000001', profile: null, toast_notifications: true, monitor: '', continuity: false }] as never[] : [], store_health: params.profile_home === homes.research ? health(homes.research) : null }))
    const service = new CronService({
      sidecar: () => sidecar,
      profileHome: (name) => homes[name]!,
      profileNames: () => Promise.resolve([{ name: 'default', visible: true }, { name: 'research', visible: true }]),
      profilesMatch: (a, b) => a === b,
      isolatedProfileMode: () => false,
      log: () => undefined,
    })
    expect(await service.list('default', 'counted')).toMatchObject({ jobs: [], other_profile_count: 1, unwritable_stores: [] })
    expect(await service.list('default', 'all')).toMatchObject({ unwritable_stores: [{ profile: 'research', store: `${homes.research}/cron`, since: null }] })
  })
})

describe('cron diagnostics (TAL-2479)', () => {
  it('copies schedule, status and error fields, never the prompt, origin or delivery chat ids', () => {
    const job = { ...recurring, enabled: false, state: 'completed', next_run_at: null, last_error: 'croniter missing', last_delivery_error: 'telegram 401', origin: { chat_id: 'never-copied' }, last_delivery_unverified: ['telegram:chat-hidden'] }
    const text = jobForApi(job).diagnostics
    expect(text).toEqual(expect.any(String))
    expect(JSON.parse(text as string)).toEqual({
      id: 'ab12cd34ef56', name: 'Digest', schedule: recurring.schedule, schedule_display: '0 9 * * *', enabled: false, state: 'completed', next_run_at: null, last_run_at: null,
      last_status: 'ok', last_error: 'croniter missing', last_delivery_error: 'telegram 401', repeat: { times: null, completed: 12 }, deliver: null,
    })
    expect(text).not.toMatch(/never-copied|chat-hidden|Summarise the inbox/)
  })
})

describe('script-only jobs refuse a monitor (TAL-2479)', () => {
  const owner = () => {
    const sidecar = new FakeSidecar()
    const home = '/synthetic/talaria-home'
    const stored: Dict = { ...recurring, profile: null, toast_notifications: true, script: 'probe.sh', no_agent: true, monitor: '', continuity: false, monitor_url: '', monitor_script: '' }
    sidecar.respond('cron.list', () => ({ jobs: [stored] as never[] }))
    sidecar.respond('cron.create', (params) => ({ job: { ...stored, ...params.job } as never }))
    sidecar.respond('cron.update', (params) => ({ job: { ...stored, ...params.updates } as never }))
    const service = new CronService({ sidecar: () => sidecar, profileHome: () => home, profileNames: () => Promise.resolve([{ name: 'default', visible: true }]), profilesMatch: (a, b) => a === b, isolatedProfileMode: () => false, log: () => undefined, callerIsOwner: () => Promise.resolve(true) })
    return { service, home, sidecar }
  }
  const refusal = { status: 400, extra: { code: 'cron_monitor_no_agent' } }

  it('refuses a create or an edit that leaves a script-only job with a monitor, and writes nothing', async () => {
    const { service, home, sidecar } = owner()
    await expect(service.create(home, { schedule: '0 9 * * *', script: 'probe.sh', no_agent: true, monitor: 'https://example.invalid/status' })).rejects.toMatchObject(refusal)
    await expect(service.update(home, { job_id: recurring.id, monitor: 'check-feed.sh' })).rejects.toMatchObject(refusal)
    expect(sidecar.calls.filter((call) => call.method === 'cron.create' || call.method === 'cron.update')).toEqual([])
  })

  it('saves the same edit once the monitor is cleared or the job runs the agent', async () => {
    const { service, home } = owner()
    await expect(service.update(home, { job_id: recurring.id, no_agent: true, monitor: '' })).resolves.toMatchObject({ ok: true })
    await expect(service.update(home, { job_id: recurring.id, no_agent: false, monitor: 'check-feed.sh' })).resolves.toMatchObject({ ok: true })
  })
})

describe('cron attention hint (TAL-599)', () => {
  it('names the missing croniter package only for a job that needs attention', () => {
    const stuck = { ...recurring, enabled: false, state: 'completed', next_run_at: null, last_error: "No module named 'croniter'" }
    expect(jobForApi(stuck).attention_hint).toBe('croniter_missing')
    expect(jobForApi({ ...recurring, state: 'error', next_run_at: null, last_error: 'Croniter missing' }).attention_hint).toBe('croniter_missing')
    expect(jobForApi({ ...stuck, last_error: 'telegram 401' }).attention_hint).toBeNull()
    expect(jobForApi({ ...recurring, last_error: "No module named 'croniter'" }).attention_hint).toBeNull()
  })
})

describe('cron delivery confirmation (TAL-1850)', () => {
  it('names only the distinct platforms of unverified targets, never their chat or thread ids', () => {
    const row = jobForApi({ ...recurring, last_delivery_unverified: ['telegram:chat-a:thread-a', 'telegram:chat-b', 'slack:chat-c'] })
    expect(row.delivery_unconfirmed_platforms).toEqual(['telegram', 'slack'])
    expect(JSON.stringify(row)).not.toMatch(/chat-|thread-/)
  })

  it.each([['absent', {}], ['null', { last_delivery_unverified: null }]])('projects an empty list when the field is %s', (_, field) => {
    expect(jobForApi({ ...recurring, ...field }).delivery_unconfirmed_platforms).toEqual([])
  })
})

describe('cron schedule display and edit text (TAL-298)', () => {
  const text = (schedule: unknown, extra: Dict = {}) => {
    const { schedule_display, schedule_input } = jobForApi({ ...recurring, schedule, ...extra })
    return { schedule_display, schedule_input }
  }
  it('builds both strings in scheduler vocabulary when no display is stored', () => {
    expect(text({ kind: 'interval', minutes: 30 })).toEqual({ schedule_display: 'every 30m', schedule_input: 'every 30m' })
    expect(text({ kind: 'interval', minutes: 120 })).toEqual({ schedule_display: 'every 2h', schedule_input: 'every 120m' })
    expect(text({ kind: 'once', run_at: '2026-10-05T09:00:00+02:00' })).toEqual({ schedule_display: 'once at 2026-10-05T09:00:00+02:00', schedule_input: '2026-10-05T09:00:00+02:00' })
    expect(text({ kind: 'cron', expr: '0 9 * * *' })).toEqual({ schedule_display: '0 9 * * *', schedule_input: '0 9 * * *' })
  })
  it('returns a stored display unchanged and keeps the editable value separate', () => {
    expect(text({ kind: 'once', run_at: '2026-10-05T09:00:00Z', display: 'once at 2026-10-05 09:00' })).toEqual({ schedule_display: 'once at 2026-10-05 09:00', schedule_input: '2026-10-05T09:00:00Z' })
    expect(text({ kind: 'interval', minutes: 30 }, { schedule_display: 'Every half hour' })).toEqual({ schedule_display: 'Every half hour', schedule_input: 'every 30m' })
    expect(text({ kind: 'cron', expr: '0 9 * * *' }, { schedule_display: '' })).toEqual({ schedule_display: '0 9 * * *', schedule_input: '0 9 * * *' })
  })
  it('passes a legacy string schedule through as both strings', () => {
    expect(text('0 3 * * *')).toEqual({ schedule_display: '0 3 * * *', schedule_input: '0 3 * * *' })
    expect(text('0 3 * * *', { schedule_display: 'Every day at 03:00' })).toEqual({ schedule_display: 'Every day at 03:00', schedule_input: '0 3 * * *' })
  })
  it('falls back to the display for an unknown kind and emits empty strings without a schedule', () => {
    expect(text({ kind: 'lunar', display: 'every full moon' })).toEqual({ schedule_display: 'every full moon', schedule_input: 'every full moon' })
    expect(text(undefined)).toEqual({ schedule_display: '', schedule_input: '' })
  })
})
