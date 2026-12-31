/** TAL-3610: one chat through every way a turn can end, read page by page after each: every message once, in order, under the id it had. */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SidecarParams } from '@maudecode/talaria-web-contracts'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer, chatResult, json, openStateDb, post, type TestServer } from '../test/harness.js'
import { settler } from '../test/turns.js'
import { tempDir } from '../test/temp-dir.js'
import { str } from '../util.js'

type Row = Record<string, unknown>
type Emit = Parameters<NonNullable<ReturnType<FakeSidecar['responderFor']>>>[1]

const sidecar = new FakeSidecar()
let state: string
let s: TestServer
let db: DatabaseSync
let sid: string

const boot = () => bootTestServer({ sidecar, env: { HERMES_HOME: state, TALARIA_WEB_STATE_DIR: state } })

beforeEach(async () => {
  state = tempDir('talaria-transcript-scenario-')
  s = await boot()
  db = openStateDb(join(state, 'state.db'))
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, message_uid TEXT, tool_calls TEXT, tool_call_id TEXT, display_kind TEXT, _compressed_summary INTEGER, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0)`)
  sid = str(((await json(await post(s, '/api/session/new'))).session as Row).session_id)
  db.prepare("INSERT INTO sessions VALUES (?, 'webui', 1)").run(sid)
  sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
})
afterEach(async () => { vi.restoreAllMocks(); db.close(); await s.close() })

/** Stores `rows` as the Agent or a CLI does: each under a uid and a time of its own unless it has one. */
let last = 0
const store = (...rows: Row[]): Row[] => rows.map((row) => {
  last = Math.max(Date.now() / 1000, last + 0.001)
  const stored: Row = { message_uid: randomUUID(), timestamp: last, ...row }
  db.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid, tool_calls, tool_call_id, display_kind, _compressed_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sid, str(row.role), str(row.content), Number(stored.timestamp), str(stored.message_uid), row.tool_calls ? JSON.stringify(row.tool_calls) : null, str(row.tool_call_id) || null, str(row.display_kind) || null, row._compressed_summary ? 1 : null)
  return stored
})
const say = (content: string): Row => ({ role: 'assistant', content })
const call = (id: string): Row => ({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: '{"path":"log"}' } }] })
const result = (id: string): Row => ({ role: 'tool', tool_call_id: id, content: 'pending' })

/** A running turn's Agent: `write` stores rows and reports their uids; `rows` is its transcript. */
interface Agent { emit: Emit; rows: Row[]; prompt: Row; write: (...rows: Row[]) => void; work: (id: string) => void }
type Reply = Partial<ReturnType<typeof chatResult>>
/** The next turns run `turn` after the Agent stored their prompt, and end with its transcript. */
const agent = (turn: (agent: Agent, signal: AbortSignal | undefined) => Reply | undefined | Promise<Reply | undefined>) => {
  sidecar.respond('chat.start', async (params: SidecarParams<'chat.start'>, emit, opts) => {
    const write = (...rows: Row[]): void => {
      const stored = store(...rows)
      emit({ event: 'turn_rows', data: { message_uids: stored.map((m) => str(m.message_uid)) } })
      live.rows.push(...stored)
    }
    const work = (tid: string): void => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', preview: 'log', args: { path: 'log' }, tid } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', preview: 'pending', raw_result: 'pending', args: { path: 'log' }, tid, is_error: false } })
      write(call(tid), result(tid))
    }
    const live: Agent = { emit, rows: [...params.conversation_history], prompt: {}, write, work }
    write({ role: 'user', content: params.persist_user_message ?? params.user_message })
    live.prompt = live.rows.at(-1)!
    // The Agent's checkpoint is its transcript when the Stop lands.
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: structuredClone(live.rows), current_turn_index: live.rows.indexOf(live.prompt) }))
    const reply = await turn(live, opts.signal)
    return chatResult(live.rows, { current_turn_index: live.rows.indexOf(live.prompt), ...reply })
  })
}
const start = async (message: string): Promise<string> => str((await json(await post(s, '/api/chat/start', { session_id: sid, message }))).stream_id)
const send = async (message: string): Promise<void> => { await s.deps.turns.finished(await start(message)) }

/** The whole chat, read three messages at a time from its newest to its first. */
const pages = async (): Promise<Row[]> => {
  const rows: Row[] = []
  for (let before = ''; ;) {
    const page = (await json(await s.get(`/api/session?session_id=${sid}&msg_limit=3${before && `&before_id=${encodeURIComponent(before)}`}`))).session as { messages: Row[]; first_id: string | null; _messages_offset: number }
    rows.unshift(...page.messages)
    if (!page._messages_offset) return rows
    before = str(page.first_id)
  }
}
const expected: string[] = []
let ids: string[] = []
/** Expects the chat to hold what it held and then `added`, each row once, the earlier ones under their ids. */
const grows = async (step: string, ...added: string[]): Promise<void> => {
  expected.push(...added)
  const rows = await pages()
  expect(rows.map((m) => `${str(m.role)}:${str(m.content)}`), step).toEqual(expected)
  const now = rows.map((m) => str(m.message_id))
  expect(new Set(now).size, step).toBe(now.length)
  expect(now.slice(0, ids.length), step).toEqual(ids)
  ids = now
}

it.each(['deferred', 'eager'] as const)('keeps every message of a chat once, in order and under one id (%s save)', async (mode) => {
  expected.length = 0
  ids = []
  const saves = (server: TestServer) => vi.spyOn((server.deps.turns as unknown as { deps: { saveMode: () => string } }).deps, 'saveMode').mockReturnValue(mode)
  saves(s)

  agent((a) => { a.write(say('Sure.')); return undefined })
  await send('ok')
  await send('ok')
  await grows('an identical exchange twice', 'user:ok', 'assistant:Sure.', 'user:ok', 'assistant:Sure.')

  agent(async (a, signal) => {
    a.work('c1')
    a.emit({ event: 'token', data: { text: 'The cause is' } })
    await new Promise<void>((resolve) => { signal?.addEventListener('abort', () => { resolve() }) })
    a.write(say('Operation interrupted.'))
    return { status: 'cancelled' }
  })
  const stopped = await start('ok')
  await s.sse(`/api/chat/stream?stream_id=${stopped}&replay=1`, (f) => f.event === 'token')
  await s.get(`/api/chat/cancel?stream_id=${stopped}`)
  await s.deps.turns.finished(stopped)
  await grows('a stopped turn', 'user:ok', 'assistant:', 'assistant:The cause is', 'assistant:')

  agent(async (a) => {
    a.work('c2')
    await post(s, '/api/chat/steer', { session_id: sid, text: 'ok', steer_id: 'steer-1' })
    a.write({ role: 'user', display_kind: 'steer', content: '[OUT-OF-BAND USER MESSAGE]\nok\n[/OUT-OF-BAND USER MESSAGE]' })
    a.emit({ event: 'steer_pending', data: { text: '' } })
    a.work('c3')
    a.write(say('Sure.'))
    return undefined
  })
  await send('ok')
  await grows('a steered turn', 'user:ok', 'assistant:', 'tool:pending', 'user:ok', 'assistant:', 'tool:pending', 'assistant:Sure.')

  agent((a) => {
    store({ role: 'user', content: 'ok' }, say('Sure.'))
    a.write(say('Sure.'))
    return undefined
  })
  await send('ok')
  await grows('a message another writer stored during a turn', 'user:ok', 'user:ok', 'assistant:Sure.', 'assistant:Sure.')

  agent((a) => {
    a.work('c4')
    a.emit({ event: 'compressing', data: { session_id: sid, message: 'Compressing context' } })
    // In place: the live rows are archived, and a summary with copies of the prompt and what follows it takes their place.
    db.prepare('UPDATE messages SET active = 0, compacted = 1 WHERE session_id = ?').run(sid)
    a.rows.splice(0, a.rows.length, ...store({ role: 'user', content: '[CONTEXT COMPACTION] earlier work', _compressed_summary: true }, a.prompt))
    a.prompt = a.rows[1]!
    a.emit({ event: 'compression_finished', data: { session_id: sid } })
    a.write(say('Sure.'))
    return { compressed: true, context_messages: structuredClone(a.rows) }
  })
  await send('ok')
  await grows('a turn that compacted', 'user:ok', 'assistant:', 'marker:[CONTEXT COMPACTION] earlier work', 'assistant:Sure.')

  let release = (): void => undefined
  agent(async (a) => {
    if (release.name !== 'sent') await new Promise<void>((resolve) => { release = function sent() { resolve() } })
    a.write(say('Sure.'))
    return undefined
  })
  const settle = settler(s)
  await start('ok')
  await vi.waitFor(() => { expect(release.name).toBe('sent') })
  await post(s, '/api/chat/queue/add', { session_id: sid, request_id: randomUUID(), text: 'ok' })
  release()
  await settle()
  await grows('a queued message', 'user:ok', 'assistant:Sure.', 'user:ok', 'assistant:Sure.')

  const save = s.deps.sessionStore.save.bind(s.deps.sessionStore)
  let failed = false
  vi.spyOn(s.deps.sessionStore, 'save').mockImplementation((session, opts) => {
    if (failed || session.active_stream_id || session.session_id !== sid) return save(session, opts)
    failed = true
    return Promise.reject(new Error('synthetic full disk'))
  })
  await send('ok')
  expect(failed).toBe(true)
  await grows('a failed save', 'user:ok', 'assistant:Sure.')

  await s.close()
  s = await boot()
  saves(s)
  await grows('a restart')
  await send('ok')
  await grows('a turn after the restart', 'user:ok', 'assistant:Sure.')
})
