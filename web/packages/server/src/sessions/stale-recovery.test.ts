/** TAL-536: stale-stream cleanup recovers a dead run's journaled output instead of dropping it. */
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { FakeSidecar } from '../sidecar/fake.js'
import { deferred } from '../test/deferred.js'
import { bootTestServer, chatResult, json, post, type TestServer, openStateDb } from '../test/harness.js'
import { useJsonStorage } from '../test/storage.js'
import { messageText, pendingUserRow, stripWorkspacePrefix } from './merge.js'
import type { Message } from './session.js'

type Json = Record<string, unknown>
const MARKER = '**Interrupted:** The reply was interrupted before it could be saved.'
/** A model context as role and text, without the workspace prefix the prompt the Agent got carries. */
const said = (rows: Message[]) => rows.map((m) => [m.role, stripWorkspacePrefix(messageText(m.content))])

describe('stale-stream cleanup with a run journal', () => {
  let s: TestServer
  const sidecar = new FakeSidecar()
  /** The server's clock while a test holds it still, else the real one. */
  let clock: number | null = null
  beforeAll(async () => { s = await bootTestServer({ sidecar, now: () => clock ?? Date.now() / 1000 }) })
  afterAll(() => s.close())

  /** A session whose run died with the server, its journal holding `frames`. */
  const deadRun = async (streamId: string, frames: [string, Json][], seed?: (session: Json) => void): Promise<string> => {
    const res = await s.get('/api/session/new', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
    const sid = String(((await res.json()) as { session: Json }).session.session_id)
    const session = (await s.deps.sessionStore.get(sid))
    Object.assign(session, { active_stream_id: streamId, pending_user_message: 'summarize the repo', pending_attachments: [], pending_started_at: Date.now() / 1000 - 120 })
    seed?.(session as unknown as Json)
    await s.deps.sessionStore.save(session)
    const writer = (await s.deps.journal.writer(sid, streamId))
    for (const [event, payload] of frames) (await writer.appendSseEvent(event, payload))
    await writer.close()
    return sid
  }
  const recovered = async (sid: string) => {
    expect((await s.deps.sessions.clearStaleStreamState((await s.deps.sessionStore.get(sid)))).active_stream_id).toBeNull()
    return (await s.deps.sessionStore.get(sid))
  }
  const work: [string, Json][] = [
    ['reasoning', { text: 'Look at the files first.' }],
    ['token', { text: 'Checking ' }],
    ['token', { text: 'the tree.' }],
    ['tool', { name: 'terminal', args: { command: 'ls' }, id: 'call-1' }],
    ['tool_complete', { name: 'terminal', id: 'call-1', preview: 'README.md', is_error: false, duration: 0.2 }],
  ]

  it('a journal ending in done yields the full reply and no interruption marker', async () => {
    const sid = await deadRun('deadrun536done', [...work, ['token', { text: 'It is a monorepo.' }], ['done', { terminal_state: 'completed' }]])
    const { messages } = (await recovered(sid))
    expect(messages.map((m) => [m.role, m.content])).toEqual([['user', 'summarize the repo'], ['assistant', 'Checking the tree.'], ['assistant', 'It is a monorepo.']])
    expect(messages[1]).toMatchObject({ reasoning: 'Look at the files first.', _partial_tool_calls: [{ name: 'terminal', tid: 'call-1', done: true, snippet: 'README.md', is_error: false }] })
    expect(messages[2]).not.toHaveProperty('_partial')
    expect(messages.every((m) => m._turn_id === 'deadrun536done')).toBe(true)
    // The detail shows the recovered turn as answered.
    const detail = (await (await s.get(`/api/session?session_id=${sid}`)).json()) as { session: { messages: Json[] } }
    expect(detail.session.messages.some((m) => m.content === MARKER)).toBe(false)
    expect(detail.session.messages.at(-1)?._anchor_activity_scene).toMatchObject({ final_answer: 'It is a monorepo.' })
  })

  it('a journal of 9 MiB is recovered from its first output row to its last (TAL-3601)', async () => {
    const progress: [string, Json] = ['tool_progress', { id: 'call-1', text: 'x'.repeat(1024 * 1024) }]
    const sid = await deadRun('deadrun3601long', [...work.slice(0, 4), ...Array<[string, Json]>(9).fill(progress), ...work.slice(4), ['token', { text: 'It is a mono' }]])
    const { messages } = (await recovered(sid))
    expect(messages.map((m) => m.content)).toEqual(['summarize the repo', 'Checking the tree.', 'It is a mono', MARKER])
    expect(messages[1]).toMatchObject({ reasoning: 'Look at the files first.', _partial_tool_calls: [{ tid: 'call-1', done: true, snippet: 'README.md' }] })
  })

  it('a chat whose run died reads as recovering while its start is guarded, then shows the recovered turn once (TAL-3601)', async () => {
    const startedAt = Date.now() / 1000
    clock = startedAt + 29.95
    onTestFinished(() => { clock = null })
    const sid = await deadRun('deadrun3601guard', [...work, ['token', { text: 'It is a mono' }]], (session) => { session.pending_started_at = startedAt })
    const detail = async () => (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    const row = async () => ((await json(await s.get('/api/sessions'))).sessions as Json[]).find((r) => r.session_id === sid)
    const announced = s.deps.events.subscribe()
    onTestFinished(() => { announced.close() })
    const recovering = { is_streaming: true, active_stream_id: null, run_status: { phase: 'recovering' } }
    // As after a restart, the list has only what is stored.
    s.deps.sessionStore.sessions.clear()
    expect(await row()).toMatchObject(recovering)
    expect(await detail()).toMatchObject({ ...recovering, activity_phase: 'running' })
    // Told to read again once the guard ends.
    expect(await announced.next()).toMatchObject({ reason: 'session_recovery', session_id: sid })
    clock = startedAt + 30
    for (let read = 0; read < 2; read += 1) expect(((await detail()).messages as Json[]).map((m) => m.content)).toEqual(['summarize the repo', 'Checking the tree.', 'It is a mono', MARKER])
    expect(await row()).toMatchObject({ is_streaming: false, active_stream_id: null, run_status: null })
  })

  it('a read-only chat whose run died reads as idle everywhere: nothing will recover it (TAL-3601)', async () => {
    const sid = await deadRun('deadrun3601readonly', work, (session) => { Object.assign(session, { pending_started_at: Date.now() / 1000, read_only: true }) })
    const { session } = await json(await s.get(`/api/session?session_id=${sid}`)) as { session: Json }
    expect(session).toMatchObject({ is_streaming: false, run_status: null })
    expect(session.activity_phase).not.toBe('running')
    expect(await s.deps.sessions.agentQueue(await s.deps.sessionStore.get(sid))).toMatchObject({ is_streaming: false })
    expect(await s.deps.sessions.agentWaitResult(sid, 'ended')).toMatchObject({ is_streaming: false })
  })

  describe('on JSON storage', () => {
    // The row count is what matters here, and the SQL backends take longer to index that many rows than a test may run.
    useJsonStorage()
    let selected: TestServer
    beforeAll(async () => { const own = await bootTestServer({ sidecar: new FakeSidecar() }); selected = s; s = own })
    afterAll(async () => { await s.close(); s = selected })

    it('a run of more rows than one call takes as arguments is recovered (TAL-3601)', async () => {
      const sid = await deadRun('deadrun3601rows', [])
      const rows = 150_000
      const read = vi.spyOn(s.deps.journal, 'iterRunEvents').mockImplementation((function* () {
        for (let seq = 1; seq <= rows; seq += 1) {
          yield { seq, event: 'token', type: 'token', created_at: 1, payload: { text: 'Next.' } }
          yield { seq, event: 'tool', type: 'tool', created_at: 1, payload: { name: 'terminal', args: {}, id: `call-${seq}` } }
        }
      }) as never)
      onTestFinished(() => { read.mockRestore() })
      expect((await recovered(sid)).messages).toHaveLength(rows + 2)
    })
  })

  it('prose that never streamed and a steer keep their place among the calls', async () => {
    const call = (id: string): [string, Json][] => [['tool', { name: 'terminal', args: { command: 'ls' }, id }], ['tool_complete', { name: 'terminal', id, preview: 'README.md' }]]
    const sid = await deadRun('deadrun3598interim', [
      ['reasoning', { text: 'Look first.' }], ['interim_assistant', { text: 'Look first.', reasoning_echo: true }],
      ['token', { text: 'Listing.' }], ['interim_assistant', { text: 'Listing.', already_streamed: true }], ...call('call-1'),
      ['steer_consumed', { steer_id: 's1' }], ...call('call-2'),
      ['interim_assistant', { text: 'Once more.' }], ...call('call-3'),
      ['interim_assistant', { text: 'Wrapping up.' }], ['done', { terminal_state: 'completed', session: { messages: [] } }],
    ])
    const { messages } = (await recovered(sid))
    expect(messages.map((m) => [m.content, ((m._partial_tool_calls ?? []) as Json[]).map((tc) => tc.tid)])).toEqual([
      ['summarize the repo', []], ['Listing.', ['call-1']], ['', ['call-2']], ['Once more.', ['call-3']], ['Wrapping up.', []], [MARKER, []],
    ])
  })

  it('prose that never streamed is its own row before the answer that streamed after it (TAL-3616)', async () => {
    const sid = await deadRun('deadrun3616interim', [
      ['interim_assistant', { text: 'Working.' }], ['token', { text: 'Done.' }], ['done', { terminal_state: 'completed', session: { messages: [] } }],
    ])
    const { messages } = (await recovered(sid))
    expect(messages.map((m) => m.content)).toEqual(['summarize the repo', 'Working.', 'Done.'])
  })

  it('a journal ending mid-stream yields the partial output plus one marker', async () => {
    const sid = await deadRun('deadrun536mid', [...work, ['token', { text: 'It is a mono' }]])
    const { messages } = (await recovered(sid))
    expect(messages.map((m) => [m.role, m.content])).toEqual([['user', 'summarize the repo'], ['assistant', 'Checking the tree.'], ['assistant', 'It is a mono'], ['assistant', MARKER]])
    expect(messages[2]).toMatchObject({ _partial: true })
    expect(messages.filter((m) => m.content === MARKER)).toHaveLength(1)
    // TAL-2270: the served marker is the `web_interrupted` Talaria activity a shutdown saves.
    const served = ((await (await s.get(`/api/session?session_id=${sid}&messages=1`)).json()) as { session: { messages: Json[] } }).session.messages
    expect(served.find((m) => m.content === MARKER)?._talaria_activity).toMatchObject({ origin: 'talaria', kind: 'web_interrupted', summary: 'The reply was interrupted before it could be saved' })
  })

  it('an eager checkpoint keeps the prompt once and the model context gains it', async () => {
    const streamId = 'deadrun536eager'
    const history = [{ role: 'user', content: 'hi', timestamp: 1 }, { role: 'assistant', content: 'hello', timestamp: 2 }]
    const sid = await deadRun(streamId, [['token', { text: 'Part' }]], (session) => {
      const startedAt = Number(session.pending_started_at)
      session.messages = [...history, pendingUserRow('summarize the repo', [], startedAt, 'webui', streamId)]
      session.context_messages = [...history]
    })
    const after = (await recovered(sid))
    expect(after.messages.filter((m) => m.role === 'user' && m.content === 'summarize the repo')).toHaveLength(1)
    expect(after.messages.map((m) => m.content)).toEqual(['hi', 'hello', 'summarize the repo', 'Part', MARKER])
    // As a Stop settles it: the prompt the Agent was sent, then the prose that streamed.
    expect(said(after.context_messages)).toEqual([['user', 'hi'], ['assistant', 'hello'], ['user', 'summarize the repo'], ['assistant', 'Part']])
  })

  it('a done frame supplies an answer that never streamed, like the tool-limit summary', async () => {
    const streamId = 'deadrun536limit'
    const summary = { role: 'assistant', content: 'I ran out of tool calls; the tree has a README.', _turn_id: streamId }
    const sid = await deadRun(streamId, [...work, ['done', { terminal_state: 'tool_limit_reached', session: { messages: [summary] } }]])
    const { messages } = (await recovered(sid))
    expect(messages.map((m) => m.content)).toEqual(['summarize the repo', 'Checking the tree.', summary.content])
    expect(messages[2]).not.toHaveProperty('_partial')
  })

  it('a done frame without a final answer still gets the marker', async () => {
    const sid = await deadRun('deadrun536noanswer', [...work, ['done', { terminal_state: 'completed', session: { messages: [] } }]])
    expect((await recovered(sid)).messages.map((m) => m.content)).toEqual(['summarize the repo', 'Checking the tree.', MARKER])
  })

  it('the run\'s own state.db rows are covered by the recovered turn, and earlier CLI rows stay', async () => {
    const streamId = 'deadrun536statedb'
    const history = [{ role: 'user', content: 'hi', timestamp: 1 }, { role: 'assistant', content: 'hello', timestamp: 2 }]
    let startedAt = 0
    const sid = await deadRun(streamId, [...work, ['token', { text: 'It is a mono' }]], (session) => {
      startedAt = Number(session.pending_started_at)
      session.messages = [...history]
      session.context_messages = [...history]
    })
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', 1)
    const rows: [string, string, number][] = [['user', 'hi', 1], ['assistant', 'hello', 2], ['user', 'from the CLI', startedAt - 60], ['assistant', 'CLI answer', startedAt - 59], ['user', 'summarize the repo', startedAt + 1], ['assistant', 'Checking the tree.', startedAt + 2], ['tool', 'README.md', startedAt + 3]]
    for (const [role, content, ts] of rows) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
    db.close()
    await recovered(sid)
    const detail = (await (await s.get(`/api/session?session_id=${sid}`)).json()) as { session: { messages: Json[] } }
    const turn = ['summarize the repo', 'Checking the tree.', 'It is a mono', MARKER]
    expect(detail.session.messages.map((m) => m.content)).toEqual(['hi', 'hello', 'from the CLI', 'CLI answer', ...turn])
    // The Agent's own rows, then the prose that streamed past them.
    expect(said((await s.deps.sessions.readModelContext((await s.deps.sessionStore.get(sid)))))).toEqual([['user', 'hi'], ['assistant', 'hello'], ['user', 'from the CLI'], ['assistant', 'CLI answer'], ['user', 'summarize the repo'], ['assistant', 'Checking the tree.'], ['tool', 'README.md'], ['assistant', 'It is a mono']])
  })

  /** A state.db holding `rows` for `sid`, as the Agent and other clients committed them. */
  const stateDb = (sid: string, rows: [string, string, number][]): void => {
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', 1)
    for (const [role, content, ts] of rows) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
    db.close()
  }

  it('rows another client committed while the run was going stay in the transcript and the model context', async () => {
    const history = [{ role: 'user', content: 'hi', timestamp: 1 }, { role: 'assistant', content: 'hello', timestamp: 2 }]
    let startedAt = 0
    const sid = await deadRun('deadrun536concurrent', [...work, ['token', { text: 'It is a mono' }]], (session) => {
      startedAt = Number(session.pending_started_at)
      session.messages = [...history]
      session.context_messages = [...history]
    })
    stateDb(sid, [['user', 'hi', 1], ['assistant', 'hello', 2], ['user', 'summarize the repo', startedAt + 1], ['assistant', 'Checking the tree.', startedAt + 2], ['user', 'asked in the CLI meanwhile', startedAt + 5], ['assistant', 'CLI answer', startedAt + 6]])
    await recovered(sid)
    const detail = (await (await s.get(`/api/session?session_id=${sid}`)).json()) as { session: { messages: Json[] } }
    expect(detail.session.messages.map((m) => m.content)).toEqual(['hi', 'hello', 'summarize the repo', 'asked in the CLI meanwhile', 'CLI answer', 'Checking the tree.', 'It is a mono', MARKER])
    expect(said((await s.deps.sessions.readModelContext((await s.deps.sessionStore.get(sid)))))).toEqual([['user', 'hi'], ['assistant', 'hello'], ['user', 'summarize the repo'], ['user', 'asked in the CLI meanwhile'], ['assistant', 'CLI answer'], ['assistant', 'Checking the tree.'], ['assistant', 'It is a mono']])
  })

  it.each([
    ['', ['u-0', 'u-3'], [['user', 'asked in the CLI meanwhile'], ['assistant', 'CLI answer'], ['assistant', 'Checking the tree.']], ['asked in the CLI meanwhile', 'CLI answer', 'Checking the tree.', MARKER]],
    [', its last rows committed as the server died', ['u-0'], [['assistant', 'Checking the tree.'], ['tool', 'README.md'], ['assistant', 'delivered after the run']], ['delivered after the run', 'Checking the tree.', MARKER]],
  ] as [string, string[], [string, string][], string[]][])('the run\'s journal tells its state.db rows from another client\'s%s (TAL-3604)', async (_name, reported, rows, shown) => {
    let startedAt = 0
    const sid = await deadRun(`deadrun3604${String(reported.length)}`, [['turn_rows', { message_uids: reported }], ...work], (session) => { startedAt = Number(session.pending_started_at) })
    stateDb(sid, [['user', 'summarize the repo', startedAt + 1], ...rows.map(([role, content], i): [string, string, number] => [role, content, startedAt + 2 + i])])
    const db = openStateDb(join(s.state, 'state.db'))
    if (!db.prepare('PRAGMA table_info(messages)').all().some((column) => column.name === 'message_uid')) db.exec('ALTER TABLE messages ADD COLUMN message_uid TEXT')
    db.prepare("UPDATE messages SET message_uid = 'u-' || (id - (SELECT MIN(id) FROM messages WHERE session_id = ?)) WHERE session_id = ?").run(sid, sid)
    db.close()
    await recovered(sid)
    const detail = (await (await s.get(`/api/session?session_id=${sid}`)).json()) as { session: { messages: Json[] } }
    expect(detail.session.messages.map((m) => m.content)).toEqual(['summarize the repo', ...shown])
    const context = said(await s.deps.sessions.readModelContext(await s.deps.sessionStore.get(sid)))
    expect(context.filter(([, text]) => text !== 'README.md').map(([, text]) => text)).toEqual(['summarize the repo', ...shown.slice(0, -1)])
  })

  it('an attachment-only prompt the Agent never committed keeps its files in the model context', async () => {
    const history = [{ role: 'user', content: 'hi', timestamp: 1 }, { role: 'assistant', content: 'hello', timestamp: 2 }]
    const doc = { path: '/tmp/report.pdf', mime: 'application/pdf', name: 'report.pdf' }
    const sid = await deadRun('deadrun536files', [['token', { text: 'Reading it' }]], (session) => {
      Object.assign(session, { pending_user_message: '', pending_attachments: [doc], messages: [...history], context_messages: [...history] })
    })
    const after = (await recovered(sid))
    expect(said(after.context_messages)).toEqual([['user', 'hi'], ['assistant', 'hello'], ['user', '[Attached files: /tmp/report.pdf]'], ['assistant', 'Reading it']])
  })

  it('a prompt with files the Agent committed keeps the files in the model context, with the run\'s work (TAL-921)', async () => {
    const history = [{ role: 'user', content: 'hi', timestamp: 1 }, { role: 'assistant', content: 'hello', timestamp: 2 }]
    const doc = { path: '/tmp/report.pdf', mime: 'application/pdf', name: 'report.pdf' }
    let startedAt = 0
    const sid = await deadRun('deadrun921files', [['token', { text: 'Reading it' }]], (session) => {
      startedAt = Number(session.pending_started_at)
      Object.assign(session, { pending_attachments: [doc], messages: [...history], context_messages: [...history] })
    })
    // The Agent persists the prompt's text without the files it was sent with.
    stateDb(sid, [['user', 'hi', 1], ['assistant', 'hello', 2], ['user', 'summarize the repo', startedAt + 1], ['assistant', 'Checking the tree.', startedAt + 2]])
    const after = (await recovered(sid))
    expect(said(after.context_messages)).toEqual([['user', 'hi'], ['assistant', 'hello'], ['user', 'summarize the repo\n\n[Attached files: /tmp/report.pdf]'], ['assistant', 'Checking the tree.'], ['assistant', 'Reading it']])
  })

  it('a done run whose last segment is reasoning only is no answer', async () => {
    const sid = await deadRun('deadrun536thinking', [...work, ['reasoning', { text: 'That should do.' }], ['done', { terminal_state: 'completed', session: { messages: [] } }]])
    const { messages } = (await recovered(sid))
    expect(messages.map((m) => m.content)).toEqual(['summarize the repo', 'Checking the tree.', '', MARKER])
    expect(messages[2]).toMatchObject({ reasoning: 'That should do.', _partial: true })
  })

  it('a first turn with no model context yet gets one with the recovered output', async () => {
    const sid = await deadRun('deadrun536first', [...work, ['token', { text: 'It is a mono' }]])
    expect(said((await recovered(sid)).context_messages)).toEqual([['user', 'summarize the repo'], ['assistant', 'Checking the tree.\n\nIt is a mono']])
  })

  it('a done frame answer in structured content is the answer', async () => {
    const streamId = 'deadrun536blocks'
    const summary = { role: 'assistant', content: [{ type: 'thinking', thinking: 'Wrap up.' }, { type: 'text', text: 'The tree has a README.' }], _turn_id: streamId }
    const sid = await deadRun(streamId, [...work, ['done', { terminal_state: 'tool_limit_reached', session: { messages: [summary] } }]])
    expect((await recovered(sid)).messages.map((m) => m.content)).toEqual(['summarize the repo', 'Checking the tree.', 'The tree has a README.'])
  })

  /** Holds the first recovery at its journal read; `overlapping` resolves once `other` waits for the lock, reads the journal too, or `ended`. */
  const holdRecovery = (sid: string) => {
    const reading = deferred()
    const release = deferred()
    const original = s.deps.journal.iterRunEvents.bind(s.deps.journal)
    const reads = vi.spyOn(s.deps.journal, 'iterRunEvents').mockImplementationOnce(async function* (...args) { reading.resolve(); await release.promise; yield* original(...args) })
    const lock = vi.spyOn(s.deps.sessionStore, 'withLock')
    onTestFinished(() => { reads.mockRestore(); lock.mockRestore() })
    return {
      reading: reading.promise,
      release: () => { release.resolve() },
      overlapping: (ended: () => boolean) => vi.waitFor(() => { expect(ended() || reads.mock.calls.length > 1 || lock.mock.calls.filter(([id]) => id === sid).length > 1).toBe(true) }),
    }
  }

  it('two reads of a dead run recover it once (TAL-3399)', async () => {
    const sid = await deadRun('deadrun3399reads', [...work, ['token', { text: 'It is a mono' }]])
    const held = holdRecovery(sid)
    let ended = false
    const detail = s.deps.sessions.detail(sid, {})
    await held.reading
    const status = s.deps.sessions.status(sid).finally(() => { ended = true })
    await held.overlapping(() => ended)
    held.release()
    const [shown, counted] = await Promise.all([detail, status])
    const rows = ['summarize the repo', 'Checking the tree.', 'It is a mono', MARKER]
    expect((await s.deps.sessionStore.load(sid))!.messages.map((m) => m.content)).toEqual(rows)
    expect((shown.messages as Json[]).map((m) => m.content)).toEqual(rows)
    expect(counted.message_count).toBe(rows.length)
  })

  it('a turn started during the recovery of a dead run keeps its stream and prompt (TAL-3399)', async () => {
    const sid = await deadRun('deadrun3399turn', [...work, ['token', { text: 'It is a mono' }]])
    const answer = deferred()
    sidecar.respond('chat.start', async (params) => { await answer.promise; return chatResult([...params.conversation_history, { role: 'user', content: params.user_message }, { role: 'assistant', content: 'live answer' }]) })
    const held = holdRecovery(sid)
    const detail = s.deps.sessions.detail(sid, {})
    await held.reading
    let started = false
    const start = post(s, '/api/chat/start', { session_id: sid, message: 'live prompt' }).finally(() => { started = true })
    await held.overlapping(() => started)
    held.release()
    await detail
    const { stream_id: streamId } = await json(await start)
    try {
      expect(await s.deps.sessionStore.get(sid)).toMatchObject({ active_stream_id: streamId, pending_user_message: 'live prompt' })
    } finally { answer.resolve() }
    await s.sse(`/api/chat/stream?stream_id=${String(streamId)}`, (f) => f.event === 'stream_end')
    expect((await s.deps.sessionStore.load(sid))!.messages.map((m) => m.content)).toEqual(['summarize the repo', 'Checking the tree.', 'It is a mono', MARKER, 'live prompt', 'live answer'])
  })

  /** Runs `op` until it waits for the lock, then lets the holder drop the resident record, as a failed share save does. */
  const replacedWhileWaiting = async <T>(sid: string, op: () => Promise<T>): Promise<T> => {
    const store = s.deps.sessionStore
    const release = deferred()
    const held = store.withLock(sid, async () => { await release.promise; store.sessions.delete(sid) })
    const lock = vi.spyOn(store, 'withLock')
    onTestFinished(() => { lock.mockRestore() })
    const result = op()
    await vi.waitFor(() => { expect(lock.mock.calls.some(([id]) => id === sid)).toBe(true) })
    release.resolve()
    await held
    return result
  }

  it('a detail whose copy was replaced while it waited shows the recovered chat (TAL-3399)', async () => {
    const sid = await deadRun('deadrun3399detail', [['token', { text: 'It is a mono' }]])
    const shown = await replacedWhileWaiting(sid, () => s.deps.sessions.detail(sid, {}))
    expect((shown.messages as Json[]).map((m) => m.content)).toEqual(['summarize the repo', 'It is a mono', MARKER])
  })

  it('a turn whose copy was replaced while it waited starts on the recovered chat (TAL-3399)', async () => {
    const sid = await deadRun('deadrun3399start', [['token', { text: 'It is a mono' }]])
    sidecar.respond('chat.start', (params) => chatResult([...params.conversation_history, { role: 'user', content: params.user_message }, { role: 'assistant', content: 'live answer' }]))
    const response = await replacedWhileWaiting(sid, () => post(s, '/api/chat/start', { session_id: sid, message: 'live prompt' }))
    expect(response.status).toBe(200)
    await s.sse(`/api/chat/stream?stream_id=${String((await json(response)).stream_id)}`, (f) => f.event === 'stream_end')
    expect((await s.deps.sessionStore.load(sid))!.messages.map((m) => m.content)).toEqual(['summarize the repo', 'It is a mono', MARKER, 'live prompt', 'live answer'])
  })
})
