/** TAL-3595: every transcript row carries a `message_id` that never changes. */
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SessionSchema } from '@maudecode/talaria-web-contracts'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer, chatResult, json, openStateDb, type TestServer } from '../test/harness.js'
import { runTurn } from '../test/turns.js'
import { insertCompactionRow } from './compress.js'
import { Session } from './session.js'
import { ensureMessageIds } from './transcript-row.js'

type Row = Record<string, unknown>
const twin = { role: 'user', content: 'same words', timestamp: 10 }

describe('stable message ids', () => {
  const sidecar = new FakeSidecar()
  let s: TestServer
  let db: ReturnType<typeof openStateDb>
  beforeAll(async () => {
    s = await bootTestServer({ sidecar })
    db = openStateDb(join(s.state, 'state.db'))
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, model TEXT, started_at REAL, message_count INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, message_uid TEXT, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0)`)
  })
  afterAll(async () => { db.close(); await s.close() })

  const agentSession = (sid: string, source: string) => db.prepare('INSERT INTO sessions (id, source, title, model, started_at, message_count) VALUES (?, ?, ?, ?, 1, 4)').run(sid, source, 'Synthetic', 'test-model')
  const agentRow = (sid: string, role: string, content: string, timestamp: number, uid: string | null = null) => db.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)').run(sid, role, content, timestamp, uid)
  const save = async (sid: string, messages: Row[]): Promise<Session> => {
    const session = new Session({ session_id: sid, messages: messages.map((m) => ({ ...m })) }, { workspace: s.workspace, model: null })
    await s.deps.sessionStore.save(session)
    return session
  }
  /** `GET /api/session` rows; the reply satisfies the contract, so every row has a string id, and no two rows share one. */
  const read = async (sid: string, query = '', server = s): Promise<Row[]> => {
    const res = await server.get(`/api/session?session_id=${sid}${query}`)
    expect(res.status).toBe(200)
    const session = ((await res.json()) as { session: Row }).session
    expect(SessionSchema.safeParse(session).error).toBeUndefined()
    const rows = session.messages as Row[]
    expect(rows.every((m) => typeof m.message_id === 'string' && m.message_id !== '')).toBe(true)
    expect(new Set(rows.map((m) => m.message_id)).size).toBe(rows.length)
    return rows
  }
  const ids = async (sid: string, query = '', server = s) => (await read(sid, query, server)).map((m) => m.message_id)
  /** The document as a release without message ids wrote it. */
  const legacy = (sid: string, messages: Row[], extra: Row = {}) => s.deps.sessionStore.backend.write(sid, { doc: { ...new Session({ session_id: sid, ...extra }, { workspace: s.workspace, model: null }).toDocument(), messages: undefined, message_count: messages.length }, messages: { kind: 'replace', rows: messages } }, null)

  it('tells two rows with the same role, content and timestamp apart', async () => {
    await save('ids_twins', [twin, twin])
    expect(await ids('ids_twins')).toHaveLength(2)
  })

  it('tells rows that arrive with one shared id apart in linear work', () => {
    const rows: Row[] = Array.from({ length: 200 }, () => ({ role: 'user', content: 'imported', message_id: 'shared' }))
    const taken = new Set(['shared', ...rows.map((_, index) => `shared:${String(index + 2)}`)])
    const lookups = vi.spyOn(taken, 'has')
    ensureMessageIds(rows, { taken })
    expect(rows.map((m) => m.message_id)).toEqual(rows.map((_, index) => `shared:${String(index + rows.length + 2)}`))
    expect(lookups.mock.calls.length).toBeLessThan(rows.length * 5)
  })

  it('gives an old document its ids once, kept by the next load and a restart', async () => {
    await legacy('ids_legacy', [twin, { role: 'assistant', content: 'an answer', timestamp: 11, id: 7 }, twin])
    const first = await ids('ids_legacy')
    expect(await ids('ids_legacy')).toEqual(first)
    expect((await s.deps.sessionStore.backend.readDocument('ids_legacy'))?.messages.map((m) => m.message_id)).toEqual(first)
    const restarted = await bootTestServer({ env: { HERMES_HOME: s.state, TALARIA_WEB_STATE_DIR: s.state, TALARIA_WEB_DEFAULT_WORKSPACE: s.workspace } })
    try { expect(await ids('ids_legacy', '', restarted)).toEqual(first) } finally { await restarted.close() }
  })

  it('gives an old document the same ids again when saving them failed', async () => {
    await legacy('ids_unsaved', [twin, twin])
    const load = async () => (await s.deps.sessionStore.load('ids_unsaved'))!
    const idsOf = (session: Session) => session.messages.map((m) => m.message_id)
    const saving = vi.spyOn(s.deps.sessionStore.backend, 'write').mockRejectedValue(new Error('synthetic full disk'))
    try {
      const first = idsOf(await load())
      expect(first.every((id) => typeof id === 'string')).toBe(true)
      const again = await load()
      expect(idsOf(again)).toEqual(first)
      // Nothing is lost with it, so the cache need not hold it.
      expect(await s.deps.sessionStore.isEvictable(again)).toBe(true)
      expect(saving).toHaveBeenCalledTimes(2)
    } finally { saving.mockRestore() }
  })

  it('keeps an old chat\'s last-viewed position', async () => {
    await legacy('ids_viewed', [{ role: 'user', content: 'asked', timestamp: 10 }, { role: 'assistant', content: 'seen', timestamp: 11 }, { role: 'user', content: 'unseen', timestamp: 12 }], { viewed_positions: { default: { viewed_at: 12, message_id: '1-assistant', timestamp: 11 } } })
    const { session } = (await json(await s.get('/api/session?session_id=ids_viewed&msg_limit=50'))) as { session: { messages: Row[]; unread_from_message_id: string } }
    expect(session.unread_from_message_id).toBe(session.messages[2]!.message_id)
  })

  it('keeps an old last-viewed position on a CLI continuation row', async () => {
    const sid = 'ids_viewed_cli'
    const session = await save(sid, [twin])
    agentSession(sid, 'webui')
    s.deps.sessions.markStateDbSeen(session, await s.deps.sessions.stateDbRead(session))
    for (const [index, content] of ['seen in the CLI', 'unseen'].entries()) agentRow(sid, 'user', content, 20 + index, `cli-viewed-${String(index)}`)
    session.extra.viewed_positions = { default: { viewed_at: 20, message_id: '1-user', timestamp: 20 } }
    await s.deps.sessionStore.save(session)
    const reply = (await json(await s.get(`/api/session?session_id=${sid}&msg_limit=50`))).session as { messages: Row[]; unread_from_message_id: string }
    expect(reply.messages.map((m) => m.content)).toEqual(['same words', 'seen in the CLI', 'unseen'])
    expect(reply.unread_from_message_id).toBe(reply.messages[2]!.message_id)
  })

  it('lands an old chat\'s content search on its row', async () => {
    await legacy('ids_searched', [{ role: 'user', content: 'zebra question', timestamp: 10 }])
    const { sessions } = (await json(await s.get('/api/sessions/search?q=zebra&content=1'))) as { sessions: Row[] }
    expect(sessions.map((row) => [row.session_id, row.match_message_key])).toEqual([['ids_searched', (await ids('ids_searched'))[0]]])
  })

  const turn = [twin, { role: 'assistant', content: 'one', timestamp: 11 }, { role: 'user', content: 'two', timestamp: 12, _turn_id: 'turn-2' }, { role: 'assistant', content: 'done', timestamp: 13, _turn_id: 'turn-2' }]

  it('leaves existing ids unchanged when a compaction row is inserted before them', async () => {
    const session = await save('ids_compacted', turn)
    const before = await ids('ids_compacted')
    insertCompactionRow(session, 1, 'Earlier turns.', 11)
    await s.deps.sessionStore.save(session)
    const compacted = await ids('ids_compacted')
    expect([...compacted.slice(0, 2), ...compacted.slice(3)]).toEqual(before)
  })

  it('leaves existing ids unchanged when a state.db row is spliced in before them', async () => {
    const sid = 'ids_spliced'
    const session = await save(sid, turn)
    const before = await ids(sid)
    // The turn started from a CLI row its transcript lacks: settlement splices it in before the turn.
    agentSession(sid, 'webui')
    agentRow(sid, 'user', 'typed in the CLI', 11.5, 'cli-row')
    const stored = await s.deps.sessions.settlementRead(session)
    s.deps.sessions.settleStateDb(session, { turnId: 'turn-2', previousContext: stored.rows.map((m) => ({ ...m })), agentRows: [], read: stored })
    await s.deps.sessionStore.save(session)
    const settled = await read(sid)
    expect(settled.map((m) => m.content)).toEqual(['same words', 'one', 'typed in the CLI', 'two', 'done'])
    expect(settled.filter((m) => m.content !== 'typed in the CLI').map((m) => m.message_id)).toEqual(before)
  })

  it.each([['message uids', true], ['row ids only', false]])('reads an Agent row back with the same id on every read and page (%s)', async (_name, uids) => {
    const sid = `ids_agent_${String(uids)}`
    agentSession(sid, 'cli')
    for (let i = 0; i < 6; i += 1) agentRow(sid, i % 2 ? 'assistant' : 'user', 'same words', 100, uids ? `${sid}-${String(i)}` : null)
    const all = await ids(sid)
    expect(all).toHaveLength(6)
    expect(await ids(sid)).toEqual(all)
    expect([...await ids(sid, '&msg_limit=2&msg_before=2'), ...await ids(sid, '&msg_limit=2&msg_before=4'), ...await ids(sid, '&msg_limit=2')]).toEqual(all)
  })

  it('keeps a CLI continuation row\'s id when a turn settles it into the document', async () => {
    const sid = 'ids_continued'
    const session = await save(sid, [twin])
    agentSession(sid, 'webui')
    s.deps.sessions.markStateDbSeen(session, await s.deps.sessions.stateDbRead(session))
    await s.deps.sessionStore.save(session)
    agentRow(sid, 'user', 'typed in the CLI', 20, 'cli-continued')
    const shown = await ids(sid)
    expect(shown).toHaveLength(2)
    expect(await ids(sid, '&msg_limit=1')).toEqual(shown.slice(1))
    s.deps.sessions.settleStateDb(session, { turnId: 'later', previousContext: [], agentRows: [], read: await s.deps.sessions.settlementRead(session) })
    await s.deps.sessionStore.save(session)
    expect(session.messages).toHaveLength(2)
    expect(await ids(sid)).toEqual(shown)
  })

  it('shows a running turn\'s prompt under the id it settles with, on full and paged reads', async () => {
    const sid = 'ids_pending'
    await save(sid, [{ role: 'user', content: 'before', timestamp: 1 }, { role: 'assistant', content: 'earlier answer', timestamp: 2 }])
    let running: Row[][] = []
    sidecar.respond('chat.start', async (params) => {
      running = [await read(sid), await read(sid, '&msg_limit=10')]
      return chatResult([...params.conversation_history, { role: 'user', content: params.user_message }, { role: 'assistant', content: 'the answer' }])
    })
    await runTurn(s, sid, 'the prompt')
    const settled = await read(sid)
    expect(settled.map((m) => m.content)).toEqual(['before', 'earlier answer', 'the prompt', 'the answer'])
    expect(running).toHaveLength(2)
    for (const rows of running) expect(rows.map((m) => m.message_id)).toEqual(settled.slice(0, 3).map((m) => m.message_id))
  })

  it('recovers a dead run\'s prompt under the id it was pending with', async () => {
    const session = await save('ids_dead', [{ role: 'user', content: 'before', timestamp: 1 }])
    const now = Date.now() / 1000
    Object.assign(session, { active_stream_id: 'ids-dead-run', pending_user_message: 'lost prompt', pending_started_at: now - 5 })
    await s.deps.sessionStore.save(session)
    const pending = await ids('ids_dead')
    session.pending_started_at = now - 120
    await s.deps.sessionStore.save(session)
    expect((await ids('ids_dead')).slice(0, 2)).toEqual(pending)
  })
})
