import { describe, expect, it } from 'vitest'
import { initialStreamState, isTerminal, liveText, streamReducer, type StreamState } from './reducer'
import { parseChatEvent } from '@maudecode/talaria-web-contracts'
import { sessionFixture } from '../test/fixtures'

const SID = 'sess-1'
const STREAM = 'stream-a'

function ev(state: StreamState, name: string, data: unknown, opts: { id?: string; streamId?: string; now?: number } = {}): StreamState {
  const event = parseChatEvent(name, JSON.stringify(data))
  if (!event) throw new Error(`unparseable ${name}`)
  return streamReducer(state, { type: 'event', sessionId: SID, streamId: opts.streamId ?? STREAM, event, lastEventId: opts.id ?? '', now: opts.now ?? 1000 })
}

function started(): StreamState {
  return streamReducer(initialStreamState, { type: 'start', sessionId: SID, streamId: STREAM, turnId: 't1', userMessageId: 'u1', userText: 'hi', now: 1 })
}

describe('stream reducer: ordering and projection', () => {
  it('times a running call from the server start, so a replay keeps its clock, and keeps the process its completion names (TAL-2340)', () => {
    let s = ev(started(), 'tool', { name: 'terminal', id: 'bg', started_at: 900 }, { now: 1_000_000 })
    expect(s.turns[SID]!.tools.bg!.startedAt).toBe(900_000)
    // A start without the server's time (a replayed native-owner frame) has no clock, never its arrival time.
    s = ev(s, 'tool', { name: 'terminal', id: 'replayed' }, { now: 1_000_000 })
    expect(s.turns[SID]!.tools.replayed!.startedAt).toBeUndefined()
    s = ev(s, 'tool_complete', { name: 'terminal', id: 'bg', process_id: 'proc_0123456789ab' })
    expect(s.turns[SID]!.tools.bg).toMatchObject({ done: true, processId: 'proc_0123456789ab' })
  })

  it('keeps a live computer call\'s screen action through its completion, and gives no other call one (TAL-2380)', () => {
    let s = ev(started(), 'tool', { name: 'computer_use', id: 'cu', screen_action: true })
    s = ev(s, 'tool', { name: 'terminal', id: 'sh' })
    s = ev(s, 'tool_complete', { name: 'computer_use', id: 'cu' })
    expect(s.turns[SID]!.tools.cu).toMatchObject({ done: true, screenAction: true })
    expect(s.turns[SID]!.tools.sh!.screenAction).toBeUndefined()
  })

  it('marks a subagent waiting until its next frame, and stopped when it was withdrawn before one (TAL-3370)', () => {
    let s = started()
    for (const id of ['ran', 'withdrawn']) s = ev(s, 'tool', { name: 'subagent_progress', id, waiting: true })
    expect(s.turns[SID]!.tools.ran!.waiting).toBe(true)
    s = ev(s, 'tool', { name: 'subagent_progress', id: 'ran' })
    expect(s.turns[SID]!.tools.ran!.waiting).toBeUndefined()
    s = ev(s, 'tool_complete', { name: 'subagent_progress', id: 'withdrawn', is_error: false, stopped: true })
    expect(s.turns[SID]!.tools.withdrawn).toMatchObject({ done: true, isError: false, stopped: true })
    expect(s.turns[SID]!.tools.withdrawn!.waiting).toBeUndefined()
  })

  it('replaces a native replay gap without duplicating old tokens or reviving a terminal turn', () => {
    let s = ev(started(), 'token', { text: 'old output' }, { id: `${STREAM}:1` })
    const snapshot = { session: sessionFixture({ session_id: SID }), replay_gap: true }
    s = ev(s, 'session_snapshot', snapshot, { id: `${STREAM}:2` })
    expect(liveText(s.turns[SID]!)).toBe('')
    expect(s.turns[SID]!.warning).toBe('owner_replay_gap')
    s = ev(s, 'token', { text: 'new output' }, { id: `${STREAM}:3` })
    expect(liveText(s.turns[SID]!)).toBe('new output')
    s = ev(s, 'done', { session: snapshot.session }, { id: `${STREAM}:4` })
    expect(ev(s, 'session_snapshot', snapshot, { id: `${STREAM}:5` }).turns[SID]!.status).toBe('done')
  })
  it('appends tokens in order and merges consecutive text', () => {
    let s = started()
    s = ev(s, 'token', { text: 'Hel' })
    s = ev(s, 'token', { text: 'lo' })
    const turn = s.turns[SID]!
    expect(turn.status).toBe('streaming')
    expect(liveText(turn)).toBe('Hello')
    expect(turn.segments).toHaveLength(1)
  })
  it('splits prose around tool calls and completes them by id', () => {
    let s = started()
    s = ev(s, 'token', { text: 'Let me check. ' })
    s = ev(s, 'tool', { name: 'read_file', args: { path: 'a.txt' }, id: 'c1' })
    s = ev(s, 'tool_complete', { name: 'read_file', id: 'c1', is_error: false, duration: 0.3, preview: 'ok' })
    s = ev(s, 'token', { text: 'Done.' })
    const turn = s.turns[SID]!
    expect(turn.segments.map((x) => x.kind)).toEqual(['text', 'tool', 'text'])
    expect(turn.tools.c1).toMatchObject({ done: true, isError: false, duration: 0.3, preview: 'ok' })
  })
  it('keeps a connector call\'s app from its start frame, and takes the logo its completion adds (TAL-2330)', () => {
    let s = started()
    s = ev(s, 'tool', { name: 'connectors__gmail__GMAIL_SEND_EMAIL', id: 'g', kind: 'connector', target: 'Send email', app: { name: 'Gmail', logo_url: null } })
    expect(s.turns[SID]!.tools.g).toMatchObject({ kind: 'connector', app: { name: 'Gmail', logo_url: null } })
    s = ev(s, 'tool_complete', { name: 'connectors__gmail__GMAIL_SEND_EMAIL', id: 'g', is_error: false, kind: 'connector', app: { name: 'Gmail', logo_url: 'https://logos.example/gmail.svg' } })
    expect(s.turns[SID]!.tools.g).toMatchObject({ done: true, target: 'Send email', app: { name: 'Gmail', logo_url: 'https://logos.example/gmail.svg' } })
  })
  it('settles each same-name call by its own id when they finish out of order, and a replay adds no card', () => {
    const run = (s: StreamState, from = 1) => [
      ['tool', { id: 'a', name: 'terminal', args: { command: 'a' } }],
      ['tool', { id: 'b', name: 'terminal', args: { command: 'b' } }],
      ['tool_complete', { id: 'b', name: 'terminal', is_error: false, duration: 0.2, preview: 'B' }],
      ['tool_complete', { id: 'a', name: 'terminal', is_error: true, duration: 1.5, preview: 'A' }],
    ].reduce((acc, [name, data], i) => ev(acc, name as string, data, { id: `${STREAM}:${String(from + i)}` }), s)
    const live = run(started())
    const turn = live.turns[SID]!
    expect(turn.toolOrder).toEqual(['a', 'b'])
    expect(turn.tools.a).toMatchObject({ done: true, isError: true, duration: 1.5, preview: 'A' })
    expect(turn.tools.b).toMatchObject({ done: true, isError: false, duration: 0.2, preview: 'B' })
    // A reconnect from the start of the journal re-delivers the same frames.
    expect(run(live).turns[SID]).toEqual(turn)
  })
  it('accumulates reasoning with bounded titles', () => {
    let s = started()
    s = ev(s, 'reasoning', { text: 'think ', titles: ['Plan', ' ', 'Check'] })
    s = ev(s, 'reasoning', { text: 'more' })
    const turn = s.turns[SID]!
    expect(turn.reasoningText).toBe('think more')
    expect(turn.reasoningTitles).toEqual(['Plan', 'Check'])
    expect(turn.segments[0]).toMatchObject({ kind: 'reasoning', text: 'think more' })
  })
  it('records approval and clarify prompts and clears them on done', () => {
    let s = started()
    s = ev(s, 'approval', { allowed_choices: ['once', 'session', 'always', 'deny'], approval_id: 'a1', command: 'rm -rf x', pending_count: 1 })
    expect(s.turns[SID]!.approval?.approval_id).toBe('a1')
    s = ev(s, 'clarify', { clarify_id: 'q1', question: 'Which?', choices: ['a', 'b'] })
    expect(s.turns[SID]!.clarify?.question).toBe('Which?')
    s = ev(s, 'done', { session: { session_id: SID, title: 'T' }, usage: { input_tokens: 3 } })
    expect(s.turns[SID]!.approval).toBeNull()
    expect(s.turns[SID]!.clarify).toBeNull()
    expect(s.turns[SID]!.doneSession?.title).toBe('T')
  })
  it('drops the approval card when the server withdraws the last approval (TAL-514)', () => {
    let s = started()
    s = ev(s, 'approval', { allowed_choices: ['once', 'session', 'always', 'deny'], approval_id: 'a1', command: 'rm -rf x', pending_count: 1 })
    const status = s.turns[SID]!.status
    s = ev(s, 'approval_cleared', { session_id: SID, pending_count: 0 })
    expect(s.turns[SID]!.approval).toBeNull()
    expect(s.turns[SID]!.status).toBe(status)
  })
  it('clears only the approval the client answered, never the one queued behind it (TAL-1783)', () => {
    let s = started()
    s = ev(s, 'approval', { allowed_choices: ['once', 'session', 'always', 'deny'], approval_id: 'next', command: 'git tag', pending_count: 1 })
    s = streamReducer(s, { type: 'clear_approval', sessionId: SID, approvalId: 'answered' })
    expect(s.turns[SID]!.approval?.approval_id).toBe('next')
    s = streamReducer(s, { type: 'clear_approval', sessionId: SID, approvalId: 'next' })
    expect(s.turns[SID]!.approval).toBeNull()
  })
  it('projects metering, context status, steer consumption and compression', () => {
    let s = started()
    s = ev(s, 'metering', { tps: 21.5, tps_available: true, usage: { input_tokens: 100, output_tokens: 10, estimated_cost: null, cache_read_tokens: 0, cache_write_tokens: 0 } })
    s = ev(s, 'context_status', { state: 'near_limit', message: 'x' })
    s = ev(s, 'steer_consumed', { steer_id: 's1', text: 'also do y' })
    s = ev(s, 'steer_consumed', { steer_id: 's1', text: 'also do y' })
    const turn = s.turns[SID]!
    expect(turn.tps).toBe(21.5)
    expect(turn.contextStatus?.state).toBe('near_limit')
    expect(turn.segments.filter((seg) => seg.kind === 'steering')).toEqual([{ kind: 'steering', steerId: 's1', text: 'also do y' }])
  })
  it('keeps the compression span\'s server start across heartbeats, and closes it on compressed or the turn\'s end (TAL-1006)', () => {
    let s = ev(started(), 'compressing', { session_id: SID, started_at: 900 }, { now: 960_000 })
    expect(s.turns[SID]!.compressionStartedAt).toBe(900_000)
    s = ev(s, 'compressing', { session_id: SID, started_at: 900 }, { now: 1_020_000 })
    expect(s.turns[SID]!.compressionStartedAt).toBe(900_000)
    s = ev(s, 'compressed', { session_id: SID })
    expect(s.turns[SID]!.compressionStartedAt).toBeNull()
    s = ev(s, 'compressing', { session_id: SID, started_at: 1_100 }, { now: 1_100_000 })
    expect(s.turns[SID]!.compressionStartedAt).toBe(1_100_000)
    s = ev(s, 'done', { terminal_state: 'completed' })
    expect(s.turns[SID]!.compressionStartedAt).toBeNull()
  })
  it('takes an open span\'s start from the session when it attaches past the span\'s frames (TAL-1006)', () => {
    const attach = (state: StreamState, serverCompressionStartedAt: number | null, now: number): StreamState =>
      streamReducer(state, { type: 'attach', sessionId: SID, streamId: STREAM, now, replay: true, serverStartedAt: 800, serverCompressionStartedAt })
    let s = attach(initialStreamState, 900, 960_000)
    expect(s.turns[SID]!.compressionStartedAt).toBe(900_000)
    // A reconnect keeps the start it knows; a session without a span leaves it to the stream.
    s = attach(s, 950, 970_000)
    expect(s.turns[SID]!.compressionStartedAt).toBe(900_000)
    expect(attach(initialStreamState, null, 960_000).turns[SID]!.compressionStartedAt).toBeNull()
  })
  it('times a pre-upgrade compressing frame without its start from its first receipt, kept across heartbeats (TAL-1006)', () => {
    let s = ev(started(), 'compressing', { session_id: SID }, { now: 5_000 })
    expect(s.turns[SID]!.compressionStartedAt).toBe(5_000)
    s = ev(s, 'compressing', { session_id: SID }, { now: 65_000 })
    expect(s.turns[SID]!.compressionStartedAt).toBe(5_000)
  })
})

describe('stream reducer: consumed steering', () => {
  it('places a consumed steer after the tool that had completed, where the server persists it', () => {
    let s = started()
    s = ev(s, 'token', { text: 'Reading a.' })
    s = ev(s, 'tool', { id: 'ta', name: 'read_file' })
    s = ev(s, 'tool_complete', { id: 'ta', name: 'read_file', result: 'A' })
    s = ev(s, 'tool', { id: 'tb', name: 'read_file' })
    s = ev(s, 'steer_consumed', { steer_id: 's1', text: 'check b too', after_tool_call_id: 'ta' })
    s = ev(s, 'steer_consumed', { steer_id: 's0', text: 'before any tool', after_tool_call_id: null })
    const kinds = s.turns[SID]!.segments.map((seg) => (seg.kind === 'steering' ? `steer:${seg.steerId}` : seg.kind === 'tool' ? `tool:${seg.toolId}` : seg.kind))
    expect(kinds).toEqual(['steer:s0', 'text', 'tool:ta', 'steer:s1', 'tool:tb'])
  })

  it('keeps steers taken after the same tool in consumption order', () => {
    let s = started()
    s = ev(s, 'tool', { id: 'ta', name: 'read_file' })
    s = ev(s, 'tool_complete', { id: 'ta', name: 'read_file', result: 'A' })
    s = ev(s, 'tool', { id: 'tb', name: 'read_file' })
    for (const id of ['s1', 's2']) s = ev(s, 'steer_consumed', { steer_id: id, text: id, after_tool_call_id: 'ta' })
    const kinds = s.turns[SID]!.segments.map((seg) => (seg.kind === 'steering' ? `steer:${seg.steerId}` : seg.kind === 'tool' ? `tool:${seg.toolId}` : seg.kind))
    expect(kinds).toEqual(['tool:ta', 'steer:s1', 'steer:s2', 'tool:tb'])
  })
})

describe('stream reducer: server pending steers (TAL-425)', () => {
  const open = { edit: true, cancel: true, send_now: true }
  const pending = (steer_id: string, extra: Record<string, unknown> = {}) => ({ steer_id, text: steer_id.toUpperCase(), submitted_at: 1, state: 'pending', actions: open, ...extra })
  const rows = (s: StreamState) => s.turns[SID]!.pendingSteers.map((p) => [p.steerId, p.state])

  it('shows the server\'s pending steers in its order until each is taken or withdrawn, and never brings one back', () => {
    let s = ev(started(), 'steer_pending', pending('s1'))
    s = ev(s, 'steer_pending', pending('s2'))
    expect(s.turns[SID]!.pendingSteers[0]).toEqual({ steerId: 's1', text: 'S1', state: 'pending', actions: open })
    s = ev(s, 'steer_pending', pending('s1', { state: 'sending_now', actions: { edit: false, cancel: false, send_now: false } }))
    expect(rows(s)).toEqual([['s2', 'pending'], ['s1', 'sending_now']])
    s = ev(s, 'steer_withdrawn', { steer_id: 's2', reason: 'cancel', text: 'S2' })
    s = ev(s, 'steer_consumed', { steer_id: 's1', text: 'S1', after_tool_call_id: null })
    expect(rows(s)).toEqual([])
    // A replayed frame for a steer already closed does not resurrect it.
    s = ev(s, 'steer_pending', pending('s2'))
    expect(rows(s)).toEqual([])
  })

  it('shows this tab\'s steer as sending only until the server has it, and drops a refused one', () => {
    let s = streamReducer(started(), { type: 'steer_sending', sessionId: SID, steerId: 's1', text: 'Check b' })
    s = streamReducer(s, { type: 'steer_sending', sessionId: SID, steerId: 's2', text: 'Check c' })
    expect(s.turns[SID]!.pendingSteers[0]).toEqual({ steerId: 's1', text: 'Check b', state: 'sending', actions: { edit: false, cancel: false, send_now: false } })
    s = ev(s, 'steer_pending', pending('s1'))
    s = streamReducer(s, { type: 'steer_refused', sessionId: SID, steerId: 's2' })
    expect(rows(s)).toEqual([['s1', 'pending']])
    // The Agent took it before the POST returned: nothing is left to show.
    s = streamReducer(s, { type: 'steer_sending', sessionId: SID, steerId: 's3', text: 'x' })
    s = ev(s, 'steer_consumed', { steer_id: 's3', text: 'x' })
    expect(rows(s)).toEqual([['s1', 'pending']])
  })

  it('seeds from the session on attach without bringing back one this view already saw closed', () => {
    let s = ev(started(), 'steer_withdrawn', { steer_id: 's1', reason: 'edit', text: 'S1' })
    s = streamReducer(s, { type: 'pending_steers', sessionId: SID, streamId: STREAM, steers: [pending('s1'), pending('s2')] as never })
    expect(rows(s)).toEqual([['s2', 'pending']])
    // Seeding again keeps what events already said.
    s = ev(s, 'steer_pending', pending('s2', { state: 'sending_now' }))
    s = streamReducer(s, { type: 'pending_steers', sessionId: SID, streamId: STREAM, steers: [pending('s2')] as never })
    expect(rows(s)).toEqual([['s2', 'sending_now']])
    // A seed for another stream is not this turn's.
    s = streamReducer(s, { type: 'pending_steers', sessionId: SID, streamId: 'other', steers: [pending('s9')] as never })
    expect(rows(s)).toEqual([['s2', 'sending_now']])
  })
})

describe('stream reducer: idempotency and ownership', () => {
  it('drops replayed events at or below the last applied cursor and keeps newer ones', () => {
    let s = started()
    s = ev(s, 'token', { text: 'a' }, { id: `${STREAM}:1` })
    s = ev(s, 'token', { text: 'b' }, { id: `${STREAM}:2` })
    s = ev(s, 'token', { text: 'b' }, { id: `${STREAM}:2` })
    s = ev(s, 'token', { text: 'a' }, { id: `${STREAM}:1` })
    s = ev(s, 'token', { text: 'c' }, { id: `${STREAM}:3` })
    expect(liveText(s.turns[SID]!)).toBe('abc')
    expect(s.turns[SID]!.lastSeq).toBe(3)
  })
  it('does not treat cursors from another stream as sequence numbers', () => {
    let s = started()
    s = ev(s, 'token', { text: 'a' }, { id: `${STREAM}:7` })
    // A lower number under another stream's cursor, or no cursor at all, is not a replay of this stream.
    s = ev(s, 'token', { text: 'b' }, { id: 'other:5' })
    s = ev(s, 'token', { text: 'c' })
    expect(liveText(s.turns[SID]!)).toBe('abc')
    expect(s.turns[SID]!.lastSeq).toBe(7)
  })
  it('ignores events from a stream that does not own the turn', () => {
    let s = started()
    s = ev(s, 'token', { text: 'mine' })
    const before = s
    s = ev(s, 'token', { text: 'stale' }, { streamId: 'stream-old' })
    expect(s).toBe(before)
    s = ev(s, 'done', {}, { streamId: 'stream-old' })
    expect(s.turns[SID]!.status).toBe('streaming')
  })
  it('ignores content after a terminal event and finalizes only once', () => {
    let s = started()
    s = ev(s, 'token', { text: 'x' })
    s = ev(s, 'done', { session: { session_id: SID, title: 'A' } }, { now: 5 })
    s = ev(s, 'token', { text: 'late' })
    s = ev(s, 'tool', { name: 'shell', id: 'z' })
    s = ev(s, 'apperror', { type: 'error', message: 'boom' }, { now: 9 })
    const turn = s.turns[SID]!
    expect(liveText(turn)).toBe('x')
    expect(turn.status).toBe('done')
    expect(turn.doneAt).toBe(5)
    expect(turn.error).toBeNull()
    expect(turn.toolOrder).toEqual([])
  })
})

describe('stream reducer: every lifecycle exit', () => {
  it('normal completion: done then stream_end', () => {
    let s = started()
    s = ev(s, 'done', { session: { session_id: SID, title: 'A' }, usage: { input_tokens: 1 } })
    s = ev(s, 'stream_end', { session_id: SID })
    // A done frame journaled before terminal_state shipped still reads as a completed turn.
    expect(s.turns[SID]).toMatchObject({ status: 'done', streamEnded: true, terminalState: 'completed' })
    expect(isTerminal(s.turns[SID]!.status)).toBe(true)
  })
  it('terminal error: apperror carries type, message and continuation', () => {
    let s = started()
    s = ev(s, 'apperror', { type: 'chat_admission_timeout', message: 'busy', hint: 'retry', continuation_session_id: 'c2' })
    expect(s.turns[SID]).toMatchObject({ status: 'error', streamEnded: true, error: { type: 'chat_admission_timeout', message: 'busy', hint: 'retry', continuationSessionId: 'c2' } })
  })
  it('legacy error event and interrupted apperror map to error and cancelled', () => {
    let s = started()
    s = ev(s, 'error', { message: 'legacy' })
    expect(s.turns[SID]!.status).toBe('error')
    let c = started()
    c = ev(c, 'apperror', { type: 'interrupted', terminal_state: 'interrupted', message: 'stopped' })
    expect(c.turns[SID]).toMatchObject({ status: 'cancelled', cancelledMessage: 'stopped', error: null })
  })
  it.each([
    ['done', { terminal_state: 'no_response' }, 'done', 'no_response'],
    ['apperror', { type: 'cancelled', terminal_state: 'cancelled', message: 'stopped' }, 'cancelled', 'cancelled'],
    ['apperror', { type: 'compression_exhausted', terminal_state: 'compression_exhausted', message: 'full' }, 'error', 'compression_exhausted'],
    ['apperror', { type: 'cancelled', message: 'no outcome' }, 'error', 'error'],
    ['cancel', { terminal_state: 'cancelled' }, 'cancelled', 'cancelled'],
  ] as const)('takes the outcome of %s from its terminal_state, never from the error type (%j)', (name, data, status, terminalState) => {
    const s = ev(started(), name, data)
    expect(s.turns[SID]).toMatchObject({ status, terminalState })
  })
  it('cancellation: cancel event finalizes and ends the stream', () => {
    let s = started()
    s = ev(s, 'token', { text: 'partial' })
    s = ev(s, 'cancel', {})
    expect(s.turns[SID]).toMatchObject({ status: 'cancelled', streamEnded: true })
    expect(liveText(s.turns[SID]!)).toBe('partial')
  })
  it('reconnect: connection error marks reconnecting; open resumes streaming without losing text', () => {
    let s = started()
    s = ev(s, 'token', { text: 'keep' })
    s = streamReducer(s, { type: 'connection', sessionId: SID, streamId: STREAM, status: 'error' })
    expect(s.turns[SID]!.status).toBe('reconnecting')
    s = streamReducer(s, { type: 'connection', sessionId: SID, streamId: STREAM, status: 'open' })
    expect(s.turns[SID]!.status).toBe('streaming')
    expect(liveText(s.turns[SID]!)).toBe('keep')
  })
  it('replay: attach to a running stream after reload and apply journal events once', () => {
    let s = streamReducer(initialStreamState, { type: 'attach', sessionId: SID, streamId: STREAM, now: 1, replay: true })
    expect(s.turns[SID]).toMatchObject({ status: 'connecting', replayed: true })
    s = ev(s, 'token', { text: 'r1' }, { id: `${STREAM}:1` })
    s = ev(s, 'token', { text: 'r1' }, { id: `${STREAM}:1` })
    s = ev(s, 'done', {}, { id: `${STREAM}:2` })
    expect(liveText(s.turns[SID]!)).toBe('r1')
    expect(s.turns[SID]!.status).toBe('done')
  })
  it('starts the turn clock at the server run start, or locally until the server reports one (TAL-922)', () => {
    const now = 1_700_000_100_000
    const start = (serverStartedAt: number | null | undefined) => streamReducer(initialStreamState, { type: 'start', sessionId: SID, streamId: STREAM, turnId: null, userMessageId: null, userText: '', now, serverStartedAt }).turns[SID]!.startedAt
    expect(start(1_700_000_000)).toBe(1_700_000_000_000)
    expect(start(null)).toBe(now)
    expect(start(undefined)).toBe(now)
    expect(start(0)).toBe(now)
    expect(start(Number.NaN)).toBe(now)
    // A server clock ahead of this device still starts the timer now, not at a future instant.
    expect(start(1_700_000_500)).toBe(now)
    let s = streamReducer(initialStreamState, { type: 'attach', sessionId: SID, streamId: STREAM, now, replay: true, serverStartedAt: 1_700_000_000 })
    expect(s.turns[SID]!.startedAt).toBe(1_700_000_000_000)
    s = streamReducer(s, { type: 'attach', sessionId: SID, streamId: STREAM, now: now + 5000, replay: true })
    expect(s.turns[SID]!.startedAt).toBe(1_700_000_000_000)
    s = streamReducer(s, { type: 'attach', sessionId: SID, streamId: STREAM, now: now + 6000, replay: true, serverStartedAt: 1_699_999_990 })
    expect(s.turns[SID]!.startedAt).toBe(1_699_999_990_000)
  })
  it('session replacement: a new start for the same session replaces the turn', () => {
    let s = started()
    s = ev(s, 'token', { text: 'old' })
    s = streamReducer(s, { type: 'start', sessionId: SID, streamId: 'stream-b', turnId: 't2', userMessageId: 'u2', userText: 'again', now: 2 })
    expect(s.turns[SID]!.streamId).toBe('stream-b')
    expect(liveText(s.turns[SID]!)).toBe('')
    s = ev(s, 'token', { text: 'late' }, { streamId: STREAM })
    expect(liveText(s.turns[SID]!)).toBe('')
  })
  it('profile change and teardown drop the local turn without touching other sessions', () => {
    let s = started()
    s = streamReducer(s, { type: 'start', sessionId: 'other', streamId: 'so', turnId: null, userMessageId: null, userText: '', now: 1 })
    s = streamReducer(s, { type: 'teardown', sessionId: SID })
    expect(s.turns[SID]).toBeUndefined()
    expect(s.turns.other).toBeDefined()
    expect(streamReducer(s, { type: 'teardown', sessionId: SID })).toBe(s)
  })
  it('settle: stream_end without done converges on the persisted session', () => {
    let s = started()
    s = ev(s, 'token', { text: 'x' })
    s = ev(s, 'stream_end', { session_id: SID })
    expect(s.turns[SID]!.status).toBe('streaming')
    s = streamReducer(s, { type: 'settle', sessionId: SID, streamId: STREAM, session: { session_id: SID, title: 'settled', is_streaming: false, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_duplicate: true, can_share: true, source_kind: 'webui', is_messaging_session: false, sort_ts: 0 } })
    expect(s.turns[SID]).toMatchObject({ status: 'done', streamEnded: true })
    expect(s.turns[SID]!.doneSession?.title).toBe('settled')
  })
})

it('projects MCP progress by call id and clears it on completion (TAL-1268)', () => {
  let s = ev(started(), 'tool', { id: 'a', name: 'mcp__index' }, { id: `${STREAM}:1` })
  s = ev(s, 'tool_progress', { id: 'a', progress: { percent: 42, message: 'indexing files' } }, { id: `${STREAM}:1` })
  expect(s.turns[SID]!.tools.a).toMatchObject({ progress: { percent: 42, message: 'indexing files' } })
  s = ev(s, 'tool_complete', { id: 'a', name: 'mcp__index', progress: null })
  expect(s.turns[SID]!.tools.a).toMatchObject({ progress: null })
})

it.each(['done', 'cancel', 'error', 'apperror', 'stream_end'])('clears MCP progress on %s', (event) => {
  let s = ev(started(), 'tool', { id: 'a', name: 'mcp__index' })
  s = ev(s, 'tool_progress', { id: 'a', progress: { percent: 0, message: 'starting' } })
  s = ev(s, event, {})
  expect(s.turns[SID]!.tools.a).toMatchObject({ progress: null })
  s = ev(s, 'tool_progress', { id: 'a', progress: { percent: 99, message: 'late' } })
  expect(s.turns[SID]!.tools.a).toMatchObject({ progress: null })
})

it('clears MCP progress when server status reconciles a missing terminal frame', () => {
  let s = ev(started(), 'tool', { id: 'a', name: 'mcp__index', progress: { percent: 42, message: 'indexing files' } })
  expect(s.turns[SID]!.tools.a).toMatchObject({ progress: { percent: 42 } })
  s = streamReducer(s, { type: 'settle', sessionId: SID, streamId: STREAM, session: null })
  expect(s.turns[SID]!.tools.a).toMatchObject({ progress: null })
})
