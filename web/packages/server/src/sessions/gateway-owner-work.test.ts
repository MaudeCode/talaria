/**
 * TAL-1336: a native-owner chat's processes and subagents in Background Work, read and controlled only through the owner
 * that runs them. A synthetic owner answers the sidecar's work actions; no live provider or process is involved.
 */
import { activityTool } from '../redact.js'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatEventSchema, type BackgroundTask, type GatewaySessionParams, type GatewaySessionResult, type OwnerWork } from '@maudecode/talaria-web-contracts'
import type { TestServer } from '../test/harness.js'
import { openStateDb } from '../test/harness.js'
import type { FakeSidecar } from '../sidecar/fake.js'
import { attached, bootOwnerAttachment, fixture, ownerHelpers, sid, snapshot } from '../test/gateway-owner.js'

const native = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/web-native-work.json', import.meta.url), 'utf8')) as {
  work: OwnerWork; owner: { 'subagent.tail': Record<string, NonNullable<GatewaySessionResult['work_tail']>> }
  background_tasks: Record<'available' | 'settled_after_unconfirmed_stop' | 'unsupported' | 'unavailable', { tasks: BackgroundTask[] }> & { stop_unconfirmed: { status: number; body: unknown } }
}
const otherSid = fixture.sessions.tui!
const bare = { reason: null, snapshot: null, receipt: null }
type Roster = OwnerWork | 'unsupported' | 'lost'

describe('native owner background work (TAL-1336)', () => {
  let s: TestServer
  let db: DatabaseSync
  let sidecar: FakeSidecar
  let roster: Roster
  let control: (params: GatewaySessionParams) => GatewaySessionResult
  beforeEach(async () => {
    ({ s, db, sidecar } = await bootOwnerAttachment())
    roster = native.work
    control = (params) => ({ state: 'attached', ...bare, work_outcome: params.action === 'work_steer' ? 'queued' : 'stopped' })
    sidecar.respond('gateway.session', (params) => {
      if (params.action === 'work_list') {
        if (roster === 'unsupported') return { state: 'refused', ...bare, reason: 'unsupported_projection' }
        if (roster === 'lost') return { state: 'unavailable', ...bare, reason: 'owner_connection_lost' }
        return { state: 'attached', ...bare, work: roster }
      }
      if (params.action === 'work_tail') return { state: 'attached', ...bare, work_tail: native.owner['subagent.tail'][params.work_id!]! }
      if (params.action === 'work_stop' || params.action === 'work_steer') return control(params)
      return attached(snapshot({ session_id: params.session_id, stored_session_id: params.session_id }))
    })
  })
  afterEach(async () => { db.close(); await s.close() })
  const { post } = ownerHelpers(() => ({ s, sidecar }))

  const read = async (session = sid, profile = 'default') => {
    const response = await s.get(`/api/background/tasks?session_id=${session}`, { headers: { cookie: `hermes_profile=${profile}` } })
    expect(response.status, await response.clone().text()).toBe(200)
    return await response.json() as { tasks: BackgroundTask[]; owner_work?: string; agents_working?: boolean; worker_count?: number }
  }
  const task = async (title: string, session = sid, profile = 'default') => {
    const found = (await read(session, profile)).tasks.find((t) => t.title === title)
    expect(found, title).toBeDefined()
    return found!
  }
  const ownerCalls = (action: string) => sidecar.calls.filter((c) => c.method === 'gateway.session' && (c.params as GatewaySessionParams).action === action).map((c) => c.params as GatewaySessionParams)
  const stop = (taskId: string, session = sid, profile = 'default') => s.get('/api/background/stop', { method: 'POST', headers: { 'content-type': 'application/json', cookie: `hermes_profile=${profile}` }, body: JSON.stringify({ session_id: session, task_id: taskId }) })
  const directStops = () => sidecar.calls.filter((c) => c.method === 'process.stop')

  it('lists resident and rebuilt subagents and the session\'s processes with the actions their owner permits', async () => {
    const body = await read()
    expect(body.owner_work).toBe('available')
    expect(body.agents_working).toBe(true)
    const byTitle = Object.fromEntries(body.tasks.map((t) => [t.title, t]))
    // TAL-2340: a running process's latest output line, by its Agent process id, which its starting tool row names.
    expect(byTitle['npm run dev']).toMatchObject({ kind: 'process', status: 'running', can_stop: true, result_available: true, pinned: true, active: true, process_id: 'proc_server', output_tail: 'listening on 5173' })
    expect(byTitle['npm run dev']!.can_steer ?? false).toBe(false)
    expect(byTitle['make build']).toMatchObject({ kind: 'process', status: 'completed', exit_code: 0, can_stop: false, active: false })
    expect(byTitle['make build']).not.toHaveProperty('output_tail')
    expect(byTitle['Read the logs']).toMatchObject({ kind: 'delegation', status: 'running', can_stop: true, can_steer: true, result_available: true })
    // A parent rebuilt since dispatch keeps its child readable, never controllable.
    expect(byTitle['Check the tests']).toMatchObject({ kind: 'delegation', status: 'running', can_stop: false, can_steer: false, result_available: false })
    // Ids are opaque: no native process or subagent id leaks into a client identity.
    for (const t of body.tasks) expect(t.task_id).not.toMatch(/proc_|sa-/)
    expect(ownerCalls('watch')).toHaveLength(0)

    const result = async (taskId: string) => s.get(`/api/background/result?session_id=${sid}&task_id=${encodeURIComponent(taskId)}`)
    expect(await (await result(byTitle['npm run dev']!.task_id)).json()).toMatchObject({ text: 'listening on 5173\n' })
    expect(ownerCalls('work_tail')).toHaveLength(0)
    expect(await (await result(byTitle['Read the logs']!.task_id)).json()).toMatchObject({ text: 'read_file logs/app.log\n' })
    expect(ownerCalls('work_tail')).toEqual([expect.objectContaining({ work_kind: 'subagent', work_id: 'sa-resident', authority_epoch: 1 })])
    expect((await result(byTitle['Check the tests']!.task_id)).status).toBe(404)
    expect(ownerCalls('work_tail')).toHaveLength(1)
  })

  it('redacts owner commands, goals, output and tails while controls keep the native identity', async () => {
    const secret = 'sk-synthetic-owner-work-secret-1234567890abcdef'
    roster = { ...native.work, processes: native.work.processes.map((p) => ({ ...p, command: `OPENAI_API_KEY=${secret} npm run dev`, output_tail: `token ${secret}\n` })),
      subagents: native.work.subagents.map((a) => ({ ...a, goal: `Use OPENAI_API_KEY=${secret}` })) }
    sidecar.respond('gateway.session', (params) => params.action === 'work_list' ? { state: 'attached', ...bare, work: roster as OwnerWork }
      : params.action === 'work_tail' ? { state: 'attached', ...bare, work_tail: { available: true, text: `OPENAI_API_KEY=${secret}`, truncated: false } }
      : params.action === 'work_stop' ? { state: 'attached', ...bare, work_outcome: 'stopped' } : attached(snapshot()))
    const listed = await (await s.get(`/api/background/tasks?session_id=${sid}`)).text()
    expect(listed).not.toContain(secret)
    const tasks = (JSON.parse(listed) as { tasks: BackgroundTask[] }).tasks
    for (const t of tasks.filter((t) => t.result_available)) {
      expect(await (await s.get(`/api/background/result?session_id=${sid}&task_id=${encodeURIComponent(t.task_id)}`)).text()).not.toContain(secret)
    }
    const server = tasks.find((t) => t.kind === 'process' && t.can_stop)!
    expect(await (await stop(server.task_id)).json()).toEqual({ outcome: 'stopped' })
    expect(ownerCalls('work_stop')).toEqual([expect.objectContaining({ work_kind: 'process', work_id: 'proc_server' })])
  })

  it('stops exactly one native row through its owner and never the sidecar\'s own registry', async () => {
    const server = await task('npm run dev')
    expect(await (await stop(server.task_id)).json()).toEqual({ outcome: 'stopped' })
    const child = await task('Read the logs')
    expect(await (await stop(child.task_id)).json()).toEqual({ outcome: 'stopped' })
    expect(ownerCalls('work_stop')).toEqual([
      expect.objectContaining({ work_kind: 'process', work_id: 'proc_server', authority_epoch: 1 }),
      expect.objectContaining({ work_kind: 'subagent', work_id: 'sa-resident', authority_epoch: 1 }),
    ])
    // A finished process and a rebuilt parent's child send nothing.
    expect(await (await stop((await task('make build')).task_id)).json()).toEqual({ outcome: 'not_running' })
    expect(await (await stop((await task('Check the tests')).task_id)).json()).toEqual({ outcome: 'not_running' })
    // The owner no longer finds the child: its own answer, not a success.
    control = () => ({ state: 'attached', ...bare, work_outcome: 'not_found' })
    expect(await (await stop(child.task_id)).json()).toEqual({ outcome: 'not_found' })
    expect(ownerCalls('work_stop')).toHaveLength(3)
    expect(directStops()).toHaveLength(0)
  })

  it('lists a child waiting for a slot as live work its owner can stop, and not as a running worker (TAL-3370)', async () => {
    const running = native.work.subagents.find((a) => a.subagent_id === 'sa-resident')!
    // Hermes Agent v1.1.1 registers a built child as `queued` before a runner takes it.
    roster = { ...native.work, processes: [], subagents: [running, { subagent_id: 'sa-queued', goal: 'Read the docs', status: 'queued', started_at: null, accepting_steer: false, resident: true }] }
    const body = await read()
    const waiting = body.tasks.find((t) => t.title === 'Read the docs')!
    expect(waiting).toMatchObject({ status: 'running', waiting: true, active: true, can_stop: true, can_steer: false, started_at: null, completed_at: null })
    expect(body.tasks.find((t) => t.title === running.goal)).not.toHaveProperty('waiting')
    expect(body).toMatchObject({ agents_working: true, worker_count: 1 })
    expect(await (await stop(waiting.task_id)).json()).toEqual({ outcome: 'stopped' })
    expect(ownerCalls('work_stop')).toEqual([expect.objectContaining({ work_kind: 'subagent', work_id: 'sa-queued', authority_epoch: 1 })])
    roster = { ...roster, subagents: roster.subagents.slice(1) }
    expect(await read()).toMatchObject({ agents_working: true, worker_count: 0 })
  })

  it('steers a resident child with the owner\'s queued or refused verdict and never sends to one that cannot take it', async () => {
    const steer = (taskId: string, text = 'Look at stderr too') => post('/api/background/steer', { session_id: sid, task_id: taskId, text })
    const child = await task('Read the logs')
    expect(await (await steer(child.task_id)).json()).toEqual({ outcome: 'queued' })
    control = () => ({ state: 'attached', ...bare, work_outcome: 'rejected' })
    expect(await (await steer(child.task_id)).json()).toEqual({ outcome: 'rejected' })
    expect(ownerCalls('work_steer')).toEqual([
      expect.objectContaining({ work_kind: 'subagent', work_id: 'sa-resident', text: 'Look at stderr too', authority_epoch: 1 }),
      expect.objectContaining({ work_kind: 'subagent', work_id: 'sa-resident', text: 'Look at stderr too' }),
    ])
    expect(await (await steer((await task('Check the tests')).task_id)).json()).toEqual({ outcome: 'rejected' })
    expect(await (await steer((await task('npm run dev')).task_id)).json()).toEqual({ outcome: 'rejected' })
    expect((await steer(child.task_id, '   ')).status).toBe(400)
    expect(ownerCalls('work_steer')).toHaveLength(2)
  })

  it('fences every id to its owner epoch, session and profile', async () => {
    const server = await task('npm run dev')
    const elsewhere = await task('npm run dev', otherSid)
    expect(elsewhere.task_id).not.toBe(server.task_id)
    expect(await (await stop(server.task_id, otherSid)).json()).toEqual({ outcome: 'not_found' })

    const otherPath = join(s.state, 'profiles', 'work', 'state.db')
    mkdirSync(join(otherPath, '..'), { recursive: true })
    const other = openStateDb(otherPath)
    try {
      other.exec(fixture.schema.join('\n'))
      for (const sql of fixture.inserts) other.exec(sql)
      const work = await task('npm run dev', sid, 'work')
      expect(work.task_id).not.toBe(server.task_id)
      expect(await (await stop(server.task_id, sid, 'work')).json()).toEqual({ outcome: 'not_found' })
    } finally { other.close() }

    // The owner restarted: the same native process id under a new authority is another row.
    roster = { ...native.work, authority_epoch: 2 }
    expect(await (await stop(server.task_id)).json()).toEqual({ outcome: 'not_found' })
    expect(ownerCalls('work_stop')).toHaveLength(0)
    // A restart between the read and the stop: the owner refuses the old authority, and nothing was stopped.
    control = () => ({ state: 'refused', ...bare, reason: 'owner_changed' })
    expect(await (await stop((await task('npm run dev')).task_id)).json()).toEqual({ outcome: 'not_found' })
    expect(ownerCalls('work_stop')).toEqual([expect.objectContaining({ work_id: 'proc_server', authority_epoch: 2 })])
    expect(directStops()).toHaveLength(0)
  })

  it('reports a managed worker as unsupported and an unreachable owner as unavailable, listing and stopping nothing', async () => {
    const server = await task('npm run dev')
    roster = 'unsupported'
    const unsupported = await read()
    expect(unsupported.owner_work).toBe('unsupported')
    expect(unsupported.tasks.filter((t) => t.kind === 'process' || t.kind === 'delegation')).toEqual([])
    expect(await (await stop(server.task_id)).json()).toEqual({ outcome: 'not_found' })
    roster = 'lost'
    expect((await read()).owner_work).toBe('unavailable')
    expect(ownerCalls('work_stop')).toHaveLength(0)
    expect(directStops()).toHaveLength(0)
  })

  it('never replays a stop whose outcome was lost, and settles the row from the owner', async () => {
    const server = await task('npm run dev')
    control = () => ({ state: 'unavailable', ...bare, reason: 'owner_connection_lost' })
    const response = await stop(server.task_id)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ outcome_unknown: true })
    expect(ownerCalls('work_stop')).toHaveLength(1)
    // The owner's roster is the only authority on what happened.
    roster = { ...native.work, processes: native.work.processes.map((p) => p.process_id === 'proc_server' ? { ...p, running: false, exited_at: 1700000100, completion_reason: 'killed', exit_code: -15 } : p) }
    expect(await task('npm run dev')).toMatchObject({ task_id: server.task_id, status: 'cancelled', can_stop: false, active: false })
    expect(ownerCalls('work_stop')).toHaveLength(1)
    expect(directStops()).toHaveLength(0)
  })

  it('answers exactly the shared fixture the App renders (TAL-1337)', async () => {
    // task_id, updated_at and session_id vary per server; everything else is the App's contract.
    const comparable = (body: unknown) => {
      const { session_id: _sid, tasks, ...rest } = body as { session_id: string; tasks: BackgroundTask[] }
      for (const t of tasks) expect(t.task_id).toMatch(/^owner-work-[0-9a-f]{32}$/)
      return { ...rest, tasks: tasks.map(({ task_id: _id, updated_at: _at, ...t }) => t) }
    }
    const shared = native.background_tasks
    expect(comparable(await read())).toEqual(comparable(shared.available))
    const server = await task('npm run dev')
    control = () => ({ state: 'unavailable', ...bare, reason: 'owner_connection_lost' })
    const lost = await stop(server.task_id)
    expect({ status: lost.status, body: await lost.json() }).toEqual(shared.stop_unconfirmed)
    roster = { ...native.work, processes: native.work.processes.map((p) => p.process_id === 'proc_server' ? { ...p, running: false, exited_at: 1700000100, completion_reason: 'killed', exit_code: -15 } : p) }
    expect(comparable(await read())).toEqual(comparable(shared.settled_after_unconfirmed_stop))
    roster = 'unsupported'
    expect(comparable(await read())).toEqual(comparable(shared.unsupported))
    roster = 'lost'
    expect(comparable(await read())).toEqual(comparable(shared.unavailable))
  })

  it('announces owner work changes through an open observation without opening one', async () => {
    const { observeOwner } = ownerHelpers(() => ({ s, sidecar }))
    const published = vi.spyOn(s.deps.events, 'publish')
    await read()
    expect(ownerCalls('watch')).toHaveLength(0)
    const watch = await observeOwner(snapshot({ running: true, pending: [] }))
    try {
      published.mockClear()
      watch.event('subagent.complete', { subagent_id: 'sa-resident', status: 'completed' })
      await vi.waitFor(() => { expect(published).toHaveBeenCalledWith('background_task', expect.objectContaining({ sessionId: sid })) })
    } finally { watch.finish(); await watch.read }
  })

  it.each([true, false])('keeps a finished child readable through Background Work once its owner\'s roster drops it, when the owner serves stored transcripts: %s (TAL-2072)', async (transcripts) => {
    const { observeOwner } = ownerHelpers(() => ({ s, sidecar }))
    const stored = [{ row_kind: 'message', role: 'user', text: 'Read the logs', row_id: 1 },
      { row_kind: 'message', role: 'tool', name: 'read_file', context: 'logs/app.log', tool_call_id: 'c1' },
      { row_kind: 'message', role: 'assistant', text: 'The log ends in a timeout.', row_id: 3 }]
    const owner = (params: GatewaySessionParams): GatewaySessionResult | Promise<GatewaySessionResult> =>
      params.action === 'work_list' ? { state: 'attached', ...bare, work: roster as OwnerWork }
        : params.action === 'work_transcript' ? { state: 'attached', ...bare, work_transcript: { available: params.work_id === 'sa-resident', running: false, rows: stored } }
        : attached(snapshot({ session_id: params.session_id, stored_session_id: params.session_id }))
    roster = { ...native.work, ...(transcripts ? { transcripts } : {}) }
    sidecar.respond('gateway.session', owner)
    const watch = await observeOwner(snapshot({ running: true, pending: [] }))
    watch.event('subagent.complete', { subagent_id: 'sa-resident', goal: 'Read the logs', status: 'completed', duration_seconds: 30 })
    watch.finish(); await watch.read
    // The owner unregisters a child as its run ends.
    roster = { ...roster, subagents: roster.subagents.filter((a) => a.subagent_id !== 'sa-resident') }
    sidecar.respond('gateway.session', owner)
    const finished = (await read()).tasks.find((t) => t.title === 'Read the logs')
    if (!transcripts) {
      // An older owner cannot read a finished child, so the row leaves with its roster entry, as before.
      expect(finished).toBeUndefined()
      return
    }
    expect(finished).toMatchObject({ kind: 'delegation', status: 'completed', can_stop: false, can_steer: false, result_available: true, active: false })
    const result = await s.get(`/api/background/result?session_id=${sid}&task_id=${encodeURIComponent(finished!.task_id)}`)
    expect(await result.json()).toEqual({ task_id: finished!.task_id, text: 'user: Read the logs\n\ntool read_file: logs/app.log\n\nassistant: The log ends in a timeout.' })
    expect(ownerCalls('work_transcript')).toEqual([expect.objectContaining({ work_kind: 'subagent', work_id: 'sa-resident', authority_epoch: 1 })])
    expect(ownerCalls('work_tail')).toHaveLength(0)
  })

  it('announces a background process the owner starts mid-turn (TAL-2266)', async () => {
    const { observeOwner } = ownerHelpers(() => ({ s, sidecar }))
    const published = vi.spyOn(s.deps.events, 'publish')
    const watch = await observeOwner(snapshot({ running: true, pending: [] }))
    const announced = () => published.mock.calls.filter(([reason]) => reason === 'background_task')
    try {
      published.mockClear()
      watch.event('tool.complete', { tool_call_id: 'call-ls', name: 'terminal', args: { command: 'ls' }, result: JSON.stringify({ output: 'a', exit_code: 0 }), is_error: false })
      watch.event('tool.complete', { tool_call_id: 'call-dev', name: 'terminal', args: { command: 'npm run dev', background: true }, result: JSON.stringify({ output: 'Background process started', session_id: 'proc_0123456789ab', pid: 7 }), is_error: false })
      await vi.waitFor(() => { expect(announced()).toEqual([['background_task', expect.objectContaining({ sessionId: sid })]]) })
    } finally { watch.finish(); await watch.read }
  })

  it('shows an announced child as waiting until it starts, and one stopped before that as stopped rather than failed (TAL-3370)', async () => {
    const { observeOwner } = ownerHelpers(() => ({ s, sidecar }))
    const published = vi.spyOn(s.deps.events, 'publish')
    const watch = await observeOwner(snapshot({ running: true, pending: [] }))
    const event = (id: string, type: string, payload: Record<string, unknown> = {}) => { watch.event(`subagent.${type}`, { subagent_id: id, goal: id, ...payload }) }
    published.mockClear()
    for (const id of ['ran', 'withdrawn']) event(id, 'spawn_requested', { status: 'queued' })
    // An open client rereads the work list, so a child that waits shows there with its Stop.
    await vi.waitFor(() => { expect(published).toHaveBeenCalledWith('background_task', expect.objectContaining({ sessionId: sid })) })
    event('ran', 'start')
    event('ran', 'complete', { status: 'interrupted', duration_seconds: 4 })
    event('withdrawn', 'complete', { status: 'interrupted', summary: 'Stopped before it started', duration_seconds: 0 })
    watch.finish()
    const frames = (await watch.read).filter((f) => f.event === 'tool' || f.event === 'tool_complete')
    for (const frame of frames) expect(ChatEventSchema.safeParse(frame).success, JSON.stringify(frame)).toBe(true)
    const of = (id: string) => frames.map((f) => f.data as Record<string, unknown>).filter((d) => d.id === `owner-subagent-${id}`)
      .map(({ waiting, stopped, is_error, duration }) => ({ waiting, stopped, is_error, duration }))
    expect(of('ran')).toEqual([{ waiting: true }, {}, { is_error: true, duration: 4 }])
    expect(of('withdrawn')).toEqual([{ waiting: true }, { stopped: true, is_error: false }])
    // Their shared group counts only the one that ran as failed.
    expect(frames.at(-1)?.data).toMatchObject({ group: { failed: 1, running: false } })
  })

  // TAL-2336: a failed owner call is named as failed on the run's Live Activity, as its transcript row shows it.
  it('keeps an owner call\'s failure on the run\'s current call', async () => {
    const { observeOwner } = ownerHelpers(() => ({ s, sidecar }))
    const watch = await observeOwner(snapshot({ running: true, pending: [] }))
    const current = () => [...s.deps.registry.activeRuns.values()].find((run) => run.session_id === sid)?.current_call
    try {
      watch.event('tool.start', { tool_call_id: 'call-test', name: 'terminal', args: { command: 'npm test' } })
      watch.event('tool.complete', { tool_call_id: 'call-test', name: 'terminal', args: { command: 'npm test' }, result: JSON.stringify({ output: 'boom', exit_code: 1 }), is_error: true })
      await vi.waitFor(() => { expect(current()?.done).toBe(true) })
      expect(activityTool(current()!, true, null)).toMatchObject({ kind: 'shell', target: 'npm test', done: true, failed: true })
    } finally { watch.finish(); await watch.read }
  })
})
