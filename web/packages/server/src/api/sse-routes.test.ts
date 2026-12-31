import { keepRecent, useJsonStorage } from '../test/storage.js'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { bootTestServer, type SseFrame, type TestServer, post } from '../test/harness.js'
import { browserKeys, stubPushService } from '../test/notifications.js'
import { JsonJournal } from '../sessions/storage/json-journal.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { journalEvent } from '../sessions/journal.js'
import type { StreamChannel, StreamSubscriber } from '../sessions/streams.js'

useJsonStorage()

const io = vi.hoisted(() => ({ full: [] as string[], asyncFull: [] as string[], tails: [] as { path: string; position: number }[], syncJournal: [] as string[] }))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof fs>()
  const syncJournalFds = new Set<number>()
  const noteSync = (name: string, path: unknown): void => { if (String(path).includes('_run_journal')) io.syncJournal.push(`${name} ${String(path)}`) }
  return { ...real, readdirSync: vi.fn(real.readdirSync), readFileSync: vi.fn((...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]).endsWith('.jsonl')) io.full.push(String(args[0]))
    noteSync('readFileSync', args[0])
    return real.readFileSync(...args)
  }), lstatSync: ((...args: Parameters<typeof fs.lstatSync>) => { noteSync('lstatSync', args[0]); return real.lstatSync(...args) }) as typeof fs.lstatSync, openSync: (...args: Parameters<typeof fs.openSync>) => {
    const fd = real.openSync(...args)
    if (String(args[0]).includes('_run_journal') && !(Number(args[1]) & real.constants.O_WRONLY)) { syncJournalFds.add(fd); noteSync('openSync', args[0]) }
    return fd
  }, readSync: ((...args: Parameters<typeof fs.readSync>) => { if (syncJournalFds.has(args[0])) noteSync('readSync', args[0]); return real.readSync(...args) }) as typeof fs.readSync }
})
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof fsp>()
  const paths = new WeakMap<fsp.FileHandle, string>()
  return { ...real, readdir: vi.fn(real.readdir), open: vi.fn(async (...args: Parameters<typeof fsp.open>) => {
    const handle = await real.open(...args)
    const path = String(args[0])
    paths.set(handle, path)
    if (path.endsWith('.jsonl') && args[1] === 'r') {
      const read = handle.read.bind(handle)
      vi.spyOn(handle, 'read').mockImplementation((...readArgs: Parameters<typeof read>) => {
        io.tails.push({ path, position: Number(Array.from(readArgs)[3]) })
        return read(...readArgs)
      })
    }
    return handle
  }), readFile: vi.fn(async (...args: Parameters<typeof fsp.readFile>) => {
    const path = typeof args[0] === 'object' && 'fd' in args[0] ? paths.get(args[0]) ?? '' : String(args[0])
    if (path.endsWith('.jsonl')) { io.full.push(path); io.asyncFull.push(path) }
    return real.readFile(...args)
  }) }
})

let server: TestServer | undefined
afterEach(async () => { vi.restoreAllMocks(); await server?.close(); server = undefined })

it.each(['/api/sessions/events', '/api/sessions/events?gateway=1'])('sends initial first on every connection to %s', async (path) => {
  const s = server = await bootTestServer()
  for (let connection = 0; connection < 2; connection++) {
    const frames = await s.sse(path, () => true, { timeoutMs: 1000 })
    expect(frames[0]).toMatchObject({ event: 'initial', data: {} })
  }
})

it.each([true, false])('reconnect reads each journal once and only the active tail, initially attached=%s', async (initiallyAttached) => {
  const s = server = await bootTestServer()
  const session = await s.deps.sessionStore.newSession()
  const sid = session.session_id
  const journal = s.deps.journal
  const old = await journal.writer(sid, 'past')
  await old.appendSseEvent('token', { text: 'past' }, { createdAt: 1 })
  await old.appendSseEvent('done', {}, { createdAt: 2 })
  await old.close()
  const active = await journal.writer(sid, 'active')
  const first = await active.appendSseEvent('token', { text: 'before reconnect 🌲' }, { createdAt: 3 })
  const channel = s.deps.registry.create('active', sid)
  channel.put(['token', first.payload, first.event_id])
  s.deps.registry.registerActiveRun({ stream_id: 'active', session_id: sid, started_at: 3, phase: 'running', workspace: '', model: null, provider: null, ephemeral: false })
  if (!initiallyAttached) vi.spyOn(s.deps.registry, 'activeRunStreamForSession').mockReturnValueOnce(null)
  const full = journal.readSessionRunEvents.bind(journal)
  vi.spyOn(journal, 'readSessionRunEvents').mockImplementationOnce(async (...args) => {
    const replay = await full(...args)
    for (const [event, payload] of [['token', { text: 'during reconnect' }], ['stream_end', {}]] as const) {
      const row = await active.appendSseEvent(event, payload)
      channel.put([event, row.payload, row.event_id])
    }
    return replay
  })
  io.full.length = 0; io.asyncFull.length = 0; io.tails.length = 0
  const frames = await s.sse(`/api/sessions/${sid}/events`, (f) => f.event === 'stream_end', { headers: { 'Last-Event-ID': 'past:1' } })
  expect(frames.map((f) => f.id)).toEqual(['past:2', 'active:1', 'active:2', 'active:3'])
  for (const rid of ['past', 'active']) expect(io.full.filter((path) => path.endsWith(`/${rid}.jsonl`))).toHaveLength(1)
  expect(io.asyncFull).toHaveLength(2)
  expect(io.tails.length).toBeLessThanOrEqual(1)
  expect(io.tails.every(({ path, position }) => path.endsWith('/active.jsonl') && position > Buffer.byteLength(JSON.stringify(first)))).toBe(true)
  await active.close()
})

it('falls back to a snapshot when an unseen run finishes before idle attachment', async () => {
  const s = server = await bootTestServer()
  const session = await s.deps.sessionStore.newSession()
  const sid = session.session_id
  const journal = s.deps.journal
  const past = await journal.writer(sid, 'past')
  await past.appendSseEvent('token', { text: 'cursor' }, { createdAt: 1 })
  await past.close()
  const full = journal.readSessionRunEvents.bind(journal)
  const readReplay = vi.spyOn(journal, 'readSessionRunEvents').mockImplementationOnce(async (...args) => {
    const replay = await full(...args)
    const missed = await journal.writer(sid, 'missed')
    await missed.appendSseEvent('token', { text: 'finished while idle' }, { createdAt: 2 })
    await missed.appendSseEvent('stream_end', {}, { createdAt: 3 })
    await missed.close()
    const active = await journal.writer(sid, 'successor')
    const channel = s.deps.registry.create('successor', sid)
    for (const event of ['token', 'stream_end']) {
      const row = await active.appendSseEvent(event, { text: 'successor' }, { createdAt: 4 })
      channel.put([event, row.payload, row.event_id])
    }
    await active.close()
    s.deps.registry.registerActiveRun({ stream_id: 'successor', session_id: sid, started_at: 4, phase: 'running', workspace: '', model: null, provider: null, ephemeral: false })
    return replay
  })
  io.full.length = 0; io.asyncFull.length = 0; io.tails.length = 0
  const frames = await s.sse(`/api/sessions/${sid}/events`, (f) => f.event === 'session_snapshot' || f.event === 'stream_end', { headers: { 'Last-Event-ID': 'past:1' } })
  expect(frames.map((f) => f.event)).toEqual(['session_snapshot'])
  expect(readReplay).toHaveBeenCalledTimes(1)
  expect(io.full).toHaveLength(1)
})

it('filters coalesced Web audio instructions to the SSE request profile', async () => {
  const s = server = await bootTestServer()
  const received = s.sse('/api/sessions/events', (frame) => {
    if (frame.event === 'initial') {
      for (const profile of ['default', 'foreign']) s.deps.events.publish('web_completion', { profile, webAudio: { identity: profile, scope: profile, profile, eligible: true, expires_at: Date.UTC(2100, 0, 1) } })
    }
    return frame.event === 'sessions_changed'
  })
  const frames = await received
  expect(frames.find((frame) => frame.event === 'sessions_changed')?.data).toMatchObject({ web_audio: [{ identity: 'default', profile: 'default' }] })
})

// TAL-1954: a completion published while a tab is between connections still plays once it resumes.
const completion = (identity: string, profile = 'default', expiresAt = Date.UTC(2100, 0, 1)) => ({ identity, scope: profile, profile, eligible: true, expires_at: expiresAt })
const publishCompletion = (s: TestServer, identity: string, profile = 'default', expiresAt?: number): void => { s.deps.events.publish('web_completion', { profile, webAudio: completion(identity, profile, expiresAt) }) }
/** One session-list connection, read through a sentinel published after `initial` so it ends without a timeout. */
const connectList = (s: TestServer, headers: Record<string, string> = {}): Promise<SseFrame[]> => s.sse('/api/sessions/events', (frame) => {
  if (frame.event === 'initial') s.deps.events.publish('sentinel')
  return (frame.data as { reason?: string }).reason === 'sentinel'
}, { headers })
/** What `EventSource` sends when it reconnects: the newest `id:` it saw, or no header at all. */
const resumeFrom = (frames: SseFrame[]): Record<string, string> => {
  const id = frames.filter((frame) => frame.id).at(-1)?.id
  return id ? { 'last-event-id': id } : {}
}
const played = (frames: SseFrame[]): string[] => frames.filter((frame) => frame.event === 'sessions_changed').flatMap((frame) => ((frame.data as { web_audio?: { identity: string }[] }).web_audio ?? []).map((item) => item.identity))

it('says on each completion whether Web Push delivers it to the browser that opened the stream (TAL-2478)', async () => {
  const s = server = await bootTestServer()
  stubPushService(s)
  const endpoint = 'https://push.example/send/stream-1'
  const keys = browserKeys()
  const subscription = (method: string, body: unknown): Promise<Response> => s.get('/api/notifications/web-push/subscriptions', { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  expect((await subscription('POST', { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } })).status).toBe(200)
  const delivers = async (query: string): Promise<unknown[]> => {
    const frames = await s.sse(`/api/sessions/events${query}`, (frame) => {
      if (frame.event === 'initial') publishCompletion(s, 'run')
      return frame.event === 'sessions_changed'
    })
    return ((frames.find((frame) => frame.event === 'sessions_changed')?.data as { web_audio: { push_delivers?: unknown }[] }).web_audio).map((item) => item.push_delivers)
  }
  const opened = `?push_endpoint=${encodeURIComponent(endpoint)}`
  expect(await delivers(opened)).toEqual([true])
  expect(await delivers('')).toEqual([false])
  expect(await delivers(`?push_endpoint=${encodeURIComponent('https://push.example/send/another')}`)).toEqual([false])
  const off = { notify_on_approval: true, notify_on_input: true, notify_on_completion: false, notify_on_failure: true }
  expect((await subscription('PATCH', { endpoint, preferences: off })).status).toBe(200)
  expect(await delivers(opened)).toEqual([false])
})

it('plays a completion published between connections to a client resuming with Last-Event-ID, once', async () => {
  const s = server = await bootTestServer()
  const first = await connectList(s)
  publishCompletion(s, 'missed')
  // A resumed connection that drops after `initial`, before its replay frame, must not move the cursor past the sound.
  const dropped = (await connectList(s, resumeFrom(first))).slice(0, 1)
  expect(dropped.map((frame) => frame.event)).toEqual(['initial'])
  const resumed = await connectList(s, resumeFrom(dropped))
  expect(played(resumed)).toEqual(['missed'])
  expect(played(await connectList(s, resumeFrom(resumed))), 'a completion at or below the cursor is not sent again').toEqual([])
})

it.each([
  ['no cursor', {}],
  // Number() and parseInt() both read this as 0, which would replay everything.
  ['a malformed cursor', { 'last-event-id': '0x0' }],
])('replays no retained completion to a connection with %s', async (_label, headers: Record<string, string>) => {
  const s = server = await bootTestServer()
  await connectList(s)
  publishCompletion(s, 'retained')
  expect(played(await connectList(s, headers))).toEqual([])
})

it('replays only unexpired completions for the request profile, at most the newest 32', async () => {
  const s = server = await bootTestServer()
  let cursor = resumeFrom(await connectList(s))
  publishCompletion(s, 'expired', 'default', Date.UTC(2020, 0, 1))
  publishCompletion(s, 'foreign', 'foreign')
  publishCompletion(s, 'fresh')
  const resumed = await connectList(s, cursor)
  expect(played(resumed)).toEqual(['fresh'])
  cursor = resumeFrom(resumed)
  for (let i = 0; i < 40; i++) publishCompletion(s, `run-${String(i)}`)
  expect(played(await connectList(s, cursor))).toEqual(Array.from({ length: 32 }, (_, i) => `run-${String(i + 8)}`))
})

// TAL-1561: a replay never re-opens a prompt its own run already settled.
const clarifyTool = { name: 'clarify', tid: 'call-clarify', args: { question: 'Which?' } }
const clarifyDone = { name: 'clarify', tid: 'call-clarify', preview: '{"outcome": "submitted"}' }
const question = (id: string) => ({ clarify_id: id, question: `Question ${id}?`, choices_offered: ['A', 'B'], kind: 'clarify', pending_count: 1 })
const approval = (id: string, pending = 1) => ({ approval_id: id, request_id: id, command: 'rm -rf /tmp/probe', description: 'delete', pending_count: pending })

async function writeRun(s: TestServer, sid: string, runId: string, rows: [string, unknown][], createdAt: number, live?: StreamChannel): Promise<void> {
  const writer = await s.deps.journal.writer(sid, runId)
  for (const [index, [event, payload]] of rows.entries()) {
    const row = await writer.appendSseEvent(event, payload, { createdAt: createdAt + index })
    live?.put([event, row.payload, row.event_id])
  }
  await writer.close()
}

function liveRun(s: TestServer, sid: string, streamId: string): StreamChannel {
  const channel = s.deps.registry.create(streamId, sid)
  s.deps.registry.registerActiveRun({ stream_id: streamId, session_id: sid, started_at: 1, phase: 'running', workspace: '', model: null, provider: null, ephemeral: false })
  return channel
}

it('a detail read and a stream attach read run journals only through async I/O, live or archived', async () => {
  const s = server = await bootTestServer({ env: keepRecent(0) })
  const session = await s.deps.sessionStore.newSession()
  const sid = session.session_id
  const journal = s.deps.journal as JsonJournal
  const archived = await journal.writer(sid, 'archived')
  await archived.appendSseEvent('token', { text: 'past' })
  await archived.appendSseEvent('done', {})
  await archived.close()
  expect((await journal.pruneSettled({ now: Date.now() / 1000 + 10, retentionSeconds: 1 })).pruned).toBe(1)
  const active = await journal.writer(sid, 'active')
  await active.appendSseEvent('token', { text: 'streaming' })
  const started = Date.now() / 1000
  session.active_stream_id = 'active'
  session.pending_started_at = started
  await s.deps.sessionStore.save(session)
  liveRun(s, sid, 'active')
  io.syncJournal.length = 0
  const detail = await (await s.get(`/api/session?session_id=${sid}&messages=1`)).json() as { session: { transcript_seq: unknown } }
  expect(detail.session.transcript_seq, 'the detail resolved the journaled active turn').toEqual({ stream_id: 'active', seq: 0 })
  for (const [stream, last] of [['archived', 'archived:2'], ['active', 'active:1']] as const) {
    const frames = await s.sse(`/api/chat/stream?stream_id=${stream}&after_seq=0`, (f) => f.id === last, { timeoutMs: 2000 })
    expect(frames.map((f) => f.id)).toContain(last)
  }
  expect(io.syncJournal).toEqual([])
  await active.close()
})

it.each(['done', 'cancel', 'apperror'])('chat replay of a run that ended with %s omits its settled approval and clarify', async (terminal) => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  await writeRun(s, sid, 'ended', [['token', { text: 'hi' }], ['tool', clarifyTool], ['clarify', question('q1')], ['tool_complete', clarifyDone], ['approval', approval('a1', 2)], [terminal, terminal === 'apperror' ? { message: 'boom' } : {}]], 1)
  const frames = await s.sse('/api/chat/stream?stream_id=ended&after_seq=0', () => false, { timeoutMs: 2000 })
  expect(frames.map((f) => [f.event, f.id])).toEqual([['token', 'ended:1'], ['tool', 'ended:2'], ['tool_complete', 'ended:4'], [terminal, 'ended:6']])
})

// `buffer`: the channel still holds every frame for the reconnecting tab; `journal`: its bounded buffer kept only the
// newest one, so the journal supplies the rest.
it.each(['journal', 'buffer'])('chat %s replay of an active run omits a settled clarify but keeps a pending approval, a later question and unproven prompts', async (source) => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const channel = liveRun(s, sid, 'live')
  // A completion without a readable tool name proves nothing about the question before it.
  const unnamed = { preview: 'unnamed' }
  await writeRun(s, sid, 'live', [['tool', clarifyTool], ['clarify', question('q1')], ['tool_complete', clarifyDone], ['approval', approval('a1', 2)], ['tool', clarifyTool], ['clarify', question('q2')], ['tool_complete', unnamed]], 1, source === 'buffer' ? channel : undefined)
  if (source === 'journal') channel.put(['tool_complete', unnamed, 'live:7'])
  const replay = vi.spyOn(s.deps.journal, 'iterRunEvents')
  const frames = await s.sse('/api/chat/stream?stream_id=live&after_seq=0', (f) => f.id === 'live:7', { timeoutMs: 2000 })
  expect(frames.map((f) => [f.event, f.id])).toEqual([['tool', 'live:1'], ['tool_complete', 'live:3'], ['approval', 'live:4'], ['tool', 'live:5'], ['clarify', 'live:6'], ['tool_complete', 'live:7']])
  expect(frames.find((f) => f.event === 'approval')?.data).toMatchObject({ approval_id: 'a1', pending_count: 2 })
  expect(frames.find((f) => f.event === 'clarify')?.data).toMatchObject({ clarify_id: 'q2' })
  // The frames came through the path under test, and the settlement lookahead read only the replay's own window.
  const windows = replay.mock.calls.map((call) => call[2])
  expect(windows.some((w) => w?.afterSeq === 0 && w.maxSeq === 6)).toBe(source === 'journal')
  expect(windows).toContainEqual({ afterSeq: 2, maxSeq: source === 'journal' ? 6 : 7 })
})

// TAL-2331, TAL-2394: the shared lookup scenario runs live with lookups hidden. A replay re-decides `hidden` from the setting
// in force; every other field, the group records included, replays as the live frame carried it.
it('replays the shared lookup run with the visibility the setting decides now and every other field as sent live', async () => {
  type Json = Record<string, unknown>
  const scenario = (JSON.parse(fs.readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Record<string, Json>).tool_lookup_views!
  const transcript = scenario.transcript as Json[]
  const calls = transcript.flatMap((m) => (m.tool_calls as Json[] | undefined) ?? []).map((c) => ({ tid: String(c.id), ...(c.function as { name: string; arguments: string }) }))
  const sidecar = new FakeSidecar()
  sidecar.respond('chat.start', (_params, emit) => {
    for (const c of calls) emit({ event: 'tool', data: { event_type: 'tool.started', name: c.name, args: JSON.parse(c.arguments) as Json, tid: c.tid } })
    for (const reply of transcript.filter((m) => m.role === 'tool')) {
      const c = calls.find((call) => call.tid === reply.tool_call_id)!
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: c.name, args: JSON.parse(c.arguments) as Json, tid: c.tid, preview: reply.content, raw_result: JSON.parse(String(reply.content)) as Json } })
    }
    return { status: 'completed', messages: transcript, final_response: String(transcript.at(-1)?.content), error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: 0 }, context: { context_length: 1000 }, model: 'test-model', provider: 'test', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] }
  })
  const s = server = await bootTestServer({ sidecar })
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const streamId = String(((await (await post(s, '/api/chat/start', { session_id: sid, message: transcript[0]!.content })).json()) as Json).stream_id)
  const tools = (frames: SseFrame[]) => frames.filter((f) => f.event === 'tool' || f.event === 'tool_complete').map((f): Json => ({ event: f.event, ...(f.data as Json) }))
  const live = tools(await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end'))
  const pick = (frame: Json) => Object.fromEntries(Object.entries(frame).filter(([key]) => ['event', 'id', 'is_error', 'hidden', 'group_id', 'group'].includes(key)))
  expect(live.map(pick)).toEqual(scenario.live_frames)
  // The last live record is the group the settled reply's scene ships.
  const answer = ((scenario.session as Json).messages as Json[]).find((m) => m.message_id === 'lookup-answer')!
  expect(live.at(-1)?.group).toEqual(((answer._anchor_activity_scene as Json).activity_groups as Json[])[0])
  const replay = async () => tools(await s.sse(`/api/chat/stream?stream_id=${streamId}&after_seq=0`, (f) => f.event === 'stream_end'))
  expect(await replay()).toEqual(live)
  await post(s, '/api/settings', { show_tool_lookups: true })
  expect(await replay()).toEqual(live.map(({ hidden: _hidden, ...frame }) => frame))
  // TAL-2341: and the Tool calls switches in force now: no timer start, and every call opening raw.
  expect(live.filter((f) => typeof f.started_at === 'number')).toHaveLength(3)
  await post(s, '/api/settings', { show_tool_lookups: false, live_tool_progress: false, formatted_tool_results: false })
  expect(await replay()).toEqual(live.map(({ started_at: _start, ...frame }) => ({ ...frame, opens_raw: true })))
  await post(s, '/api/settings', { live_tool_progress: true, formatted_tool_results: true })
})

it('per-session journal replay settles prompts only from their own run', async () => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  await writeRun(s, sid, 'past', [['token', { text: 'cursor' }], ['done', {}]], 1)
  await writeRun(s, sid, 'errored', [['approval', approval('a0')], ['tool', clarifyTool], ['clarify', question('q0')], ['tool_complete', clarifyDone], ['apperror', { message: 'boom' }]], 10)
  const channel = liveRun(s, sid, 'active')
  // Seqs 2 and 3 sit below the errored run's settlement rows; another run's evidence never settles them.
  await writeRun(s, sid, 'active', [['token', { text: 'working' }], ['clarify', question('q7')], ['approval', approval('a2', 2)]], 20, channel)
  const frames = await s.sse(`/api/sessions/${sid}/events`, (f) => f.id === 'active:3', { headers: { 'Last-Event-ID': 'past:1' }, timeoutMs: 2000 })
  expect(frames.filter((f) => f.id).map((f) => [f.event, f.id])).toEqual([['done', 'past:2'], ['tool', 'errored:2'], ['tool_complete', 'errored:4'], ['apperror', 'errored:5'], ['token', 'active:1'], ['clarify', 'active:2'], ['approval', 'active:3']])
})

it.each(['chat', 'session'])('%s stream backfill of dropped frames omits a settled clarify', async (kind) => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const channel = liveRun(s, sid, 'live')
  let subscribed!: (sub: StreamSubscriber) => void
  const attached = new Promise<StreamSubscriber>((resolve) => { subscribed = resolve })
  const subscribe = channel.subscribeWithSnapshot.bind(channel)
  vi.spyOn(channel, 'subscribeWithSnapshot').mockImplementation(() => { const result = subscribe(); subscribed(result[0]); return result })
  const received = s.sse(kind === 'chat' ? '/api/chat/stream?stream_id=live' : `/api/sessions/${sid}/events`, (f) => f.id === 'live:5', { timeoutMs: 2000 })
  const sub = await attached
  await writeRun(s, sid, 'live', [['tool', clarifyTool], ['clarify', question('q1')], ['tool_complete', clarifyDone], ['approval', approval('a1')]], 1)
  // The bounded queue dropped rows 1-4 while the writer waited on a slow reader; row 5 arrives live.
  sub.gap = { firstEventId: 'live:1', unjournaled: false, dropped: 4, signals: new Map() }
  const writer = await s.deps.journal.writer(sid, 'live')
  const row = await writer.appendSseEvent('token', { text: 'after' })
  await writer.close()
  channel.put(['token', row.payload, row.event_id])
  const frames = await received
  expect(frames.filter((f) => f.id).map((f) => [f.event, f.id])).toEqual([['tool', 'live:1'], ['tool_complete', 'live:3'], ['approval', 'live:4'], ['token', 'live:5']])
})

// TAL-2644, TAL-2694: a run without a usable journal buffers its frames while no tab is attached. The Agent saves an
// assistant row before its tools run, so a reload's persisted rows hold the output before the last tool frame: a `tail=1`
// attach skips it and receives the unsaved row's buffered prefix once, as one reasoning and one token frame, ahead of the
// buffered prompts. A plain attach still receives the whole buffer.
it.each([
  ['tail=1', [['reasoning', 'plan'], ['token', 'pre'], ['approval', ''], ['clarify', ''], ['token', 'post'], ['done', ''], ['stream_end', '']]],
  ['', [['token', 'saved'], ['tool', ''], ['approval', ''], ['tool_complete', ''], ['clarify', ''], ['reasoning', 'pl'], ['reasoning', 'an'], ['token', 'p'], ['token', 're'], ['token', 'post'], ['done', ''], ['stream_end', '']]],
] as const)('chat attach with "%s" delivers %j', async (query, expected) => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const channel = liveRun(s, sid, 'live')
  const buffered = [['token', { text: 'saved' }], ['tool', { id: 't', name: 'terminal' }], ['approval', { approval_id: 'a1' }], ['tool_complete', { id: 't', name: 'terminal' }], ['clarify', { clarify_id: 'q1' }], ['reasoning', { text: 'pl' }], ['reasoning', { text: 'an' }], ['token', { text: 'p' }], ['token', { text: 're' }]] as const
  for (const [event, data] of buffered) channel.put([event, data, null])
  let subscribed!: () => void
  const attached = new Promise<void>((resolve) => { subscribed = resolve })
  const subscribe = channel.subscribeWithSnapshot.bind(channel)
  vi.spyOn(channel, 'subscribeWithSnapshot').mockImplementation((...args) => { const result = subscribe(...args); subscribed(); return result })
  const received = s.sse(`/api/chat/stream?stream_id=live&${query}`, (f) => f.event === 'stream_end', { timeoutMs: 2000 })
  await attached
  channel.put(['token', { text: 'post' }, null])
  channel.put(['done', {}, null])
  channel.put(['stream_end', {}, null])
  const frames = (await received).filter((f) => f.event !== 'run_status')
  expect(frames.map((f) => [f.event, f.event === 'token' || f.event === 'reasoning' ? (f.data as { text: string }).text : ''])).toEqual(expected)
})

it('every viewer that attaches to a running stream receives the buffered start of its reply (TAL-3607)', async () => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const channel = liveRun(s, sid, 'live')
  await writeRun(s, sid, 'live', [['token', { text: 'Hel' }], ['approval', approval('a1')], ['token', { text: 'lo' }]], 1, channel)
  const attach = async (query: string, last: string) => (await s.sse(`/api/chat/stream?stream_id=live${query}`, (f) => f.id === last, { timeoutMs: 2000 })).filter((f) => f.id).map((f) => [f.event, f.id, (f.data as { text?: string }).text])
  const start = [['token', 'live:1', 'Hel'], ['approval', 'live:2', undefined], ['token', 'live:3', 'lo']]
  expect(await attach('&tail=1', 'live:3')).toEqual(start)
  // The first viewer is gone or still there: another one is attached while the run goes on.
  const [viewer] = channel.subscribeWithSnapshot()
  channel.put(['token', { text: '!' }, 'live:4'])
  expect(await attach('&tail=1', 'live:4')).toEqual([['token', 'live:1', 'Hel'], ['approval', 'live:2', undefined], ['token', 'live:4', 'lo!']])
  expect(await attach('', 'live:4')).toEqual([['token', 'live:1', 'Hel'], ['approval', 'live:2', undefined], ['token', 'live:3', 'lo'], ['token', 'live:4', '!']])
  channel.unsubscribe(viewer)
})

it.each([
  { journal: 'stored later', stored: true, expected: [['token', 'live:2'], ['token', 'live:3']] },
  { journal: 'never stored', stored: false, expected: [['apperror', null]] },
])('a running stream resumed before a frame that went live unnamed and was $journal leaves no silent gap (TAL-3607)', async ({ stored, expected }) => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const channel = liveRun(s, sid, 'live')
  const [viewer] = channel.subscribeWithSnapshot()
  const row = (seq: number) => journalEvent(sid, 'live', seq, 'token', { text: String(seq) }, { createdAt: seq })
  await s.deps.sessionStore.deps.storage.journals.importRun(sid, 'live', { rows: stored ? [row(1), row(2), row(3)] : [row(1), row(3)], summary: null })
  for (const id of ['live:1', null, 'live:3']) channel.put(['token', { text: id }, id])
  channel.unsubscribe(viewer)
  const resume = async (after: number, last: string | null) => (await s.sse(`/api/chat/stream?stream_id=live&after_seq=${String(after)}`, (f) => f.id === last && f.event !== 'run_status', { timeoutMs: 2000 })).filter((f) => f.event !== 'run_status').map((f) => [f.event, f.id])
  expect(await resume(1, stored ? 'live:3' : null)).toEqual(expected)
  // A viewer whose cursor is past that frame resumes as usual.
  channel.put(['token', { text: '4' }, 'live:4'])
  expect(await resume(3, 'live:4')).toEqual([['token', 'live:4']])
})

it.each([
  { journal: 'stored later', stored: true, expected: [['token', 'live:2'], ['token', 'live:3']] },
  { journal: 'never stored', stored: false, expected: [['apperror', null]] },
])('a viewer that resumes between an unnamed frame and the next named one misses nothing in silence when the frame was $journal (TAL-3607)', async ({ stored, expected }) => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const channel = liveRun(s, sid, 'live')
  const row = (seq: number) => journalEvent(sid, 'live', seq, 'token', { text: String(seq) }, { createdAt: seq })
  await s.deps.sessionStore.deps.storage.journals.importRun(sid, 'live', { rows: stored ? [row(1), row(2), row(3)] : [row(1), row(3)], summary: null })
  const [viewer] = channel.subscribeWithSnapshot()
  for (const id of ['live:1', null]) channel.put(['token', { text: id }, id])
  const subscribe = channel.subscribeWithSnapshot.bind(channel)
  vi.spyOn(channel, 'subscribeWithSnapshot').mockImplementationOnce((...args) => { const result = subscribe(...args); queueMicrotask(() => { channel.put(['token', { text: '3' }, 'live:3']) }); return result })
  const frames = await s.sse('/api/chat/stream?stream_id=live&after_seq=1', (f) => f.event === 'apperror' || f.id === 'live:3', { timeoutMs: 2000 })
  expect(frames.filter((f) => f.event !== 'run_status').map((f) => [f.event, f.id])).toEqual(expected)
  channel.unsubscribe(viewer)
})

it('an attach refused for the stream limit leaves the frames for its retry (TAL-3607)', async () => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const channel = liveRun(s, sid, 'live')
  vi.spyOn(s.deps.streamSlots, 'claim').mockImplementationOnce(() => { channel.put(['token', { text: 'start' }, null]); return null })
  expect((await s.get('/api/chat/stream?stream_id=live&tail=1')).status).toBe(503)
  const frames = await s.sse('/api/chat/stream?stream_id=live', (f) => f.event === 'token', { timeoutMs: 2000 })
  expect(frames.at(-1)?.data).toEqual({ text: 'start' })
})

it.each(['after_seq=0', 'after_event_id=live:1', 'replay=1'])('chat attach rejects tail=1 with the cursor %s', async (cursor) => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  liveRun(s, sid, 'live')
  const res = await s.get(`/api/chat/stream?stream_id=live&tail=1&${cursor}`)
  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({ error: 'tail cannot be combined with a resume cursor' })
})

/** Listings of the journals root, sync or async, since the last mock clear. */
function rootListings(journal: JsonJournal): number {
  return [...vi.mocked(fs.readdirSync).mock.calls, ...vi.mocked(fsp.readdir).mock.calls].filter(([path]) => String(path) === journal.root()).length
}

it('a cold chat reconnect that names its session resolves the journal without listing other sessions', async () => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const journal = s.deps.journal as JsonJournal
  for (let i = 0; i < 200; i++) fs.mkdirSync(join(journal.root(), `s${String(i).padStart(3, '0')}`), { recursive: true })
  const before = new JsonJournal(journal.sessionDir)
  const writer = await before.writer(sid, 'ended')
  for (const [event, payload] of [['token', { text: 'a' }], ['done', {}]] as const) await writer.appendSseEvent(event, payload)
  await writer.close()
  await before.close()
  vi.mocked(fs.readdirSync).mockClear(); vi.mocked(fsp.readdir).mockClear()
  const frames = await s.sse(`/api/chat/stream?stream_id=ended&session_id=${sid}`, (f) => f.id === 'ended:2', { headers: { 'Last-Event-ID': 'ended:1' }, timeoutMs: 2000 })
  expect(frames.map((f) => f.id)).toEqual(['ended:2'])
  expect(rootListings(journal)).toBe(0)
})

it('chat reconnect among 200 session journals lists the journals root once in total and never once warm', async () => {
  const s = server = await bootTestServer()
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const journal = s.deps.journal as JsonJournal
  for (let i = 0; i < 200; i++) fs.mkdirSync(join(journal.root(), `s${String(i).padStart(3, '0')}`), { recursive: true })
  // A run written before a restart: another journal on the same directory leaves this server's owner map cold.
  const before = new JsonJournal(journal.sessionDir)
  const writer = await before.writer(sid, 'ended')
  for (const [event, payload] of [['token', { text: 'a' }], ['token', { text: 'b' }], ['done', {}]] as const) await writer.appendSseEvent(event, payload)
  await writer.close()
  await before.close()
  const lookups = vi.spyOn(journal, 'findRunSummary')
  const reconnect = async (streamId: string, until: string): Promise<{ ids: (string | null)[]; listings: number; lookups: number }> => {
    vi.mocked(fs.readdirSync).mockClear(); vi.mocked(fsp.readdir).mockClear(); lookups.mockClear()
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.id === until, { headers: { 'Last-Event-ID': `${streamId}:1` }, timeoutMs: 2000 })
    return { ids: frames.map((f) => f.id), listings: rootListings(journal), lookups: lookups.mock.calls.length }
  }
  expect(await reconnect('ended', 'ended:3')).toEqual({ ids: ['ended:2', 'ended:3'], listings: 1, lookups: 1 })
  expect(await reconnect('ended', 'ended:3')).toEqual({ ids: ['ended:2', 'ended:3'], listings: 0, lookups: 1 })
  // A run started on this server is warm from its first row.
  const channel = liveRun(s, sid, 'live')
  const [otherTab] = channel.subscribeWithSnapshot()
  await writeRun(s, sid, 'live', [['token', { text: 'a' }], ['token', { text: 'b' }], ['token', { text: 'c' }]], 1, channel)
  channel.unsubscribe(otherTab)
  expect(await reconnect('live', 'live:3')).toEqual({ ids: ['live:2', 'live:3'], listings: 0, lookups: 1 })
})
