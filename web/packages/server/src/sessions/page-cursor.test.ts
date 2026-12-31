/** TAL-3605: a transcript pages back from the `message_id` of the oldest row a client holds. */
import type { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SessionEnvelopeSchema, type Session as SessionView } from '@maudecode/talaria-web-contracts'
import type { FakeSidecar } from '../sidecar/fake.js'
import type { TestServer } from '../test/harness.js'
import { attached, bootOwnerAttachment, sid as ownedSid, snapshot } from '../test/gateway-owner.js'
import { insertCompactionRow } from './compress.js'
import { Session } from './session.js'

type Row = Record<string, unknown>
const call = (...ids: string[]) => ids.map((id) => ({ id, type: 'function', function: { name: 'terminal', arguments: '{}' } }))
// Hidden rows, a call whose result follows another shown row, parallel calls, and a tail that ends on hidden rows.
const history: Row[] = [
  { role: 'user', content: 'hidden first', display_kind: 'hidden' },
  { role: 'user', content: 'question 1' },
  { role: 'assistant', content: 'on it', tool_calls: call('one') },
  { role: 'user', content: 'hidden between', display_kind: 'hidden' },
  { role: 'tool', content: 'result one', tool_call_id: 'one' },
  { role: 'assistant', content: 'answer 1' },
  { role: 'user', content: 'question 2' },
  { role: 'assistant', content: 'starting', tool_calls: call('two', 'three') },
  { role: 'assistant', content: 'still working' },
  { role: 'tool', content: 'result two', tool_call_id: 'two' },
  { role: 'user', content: 'hidden again', display_kind: 'hidden' },
  { role: 'tool', content: 'result three', tool_call_id: 'three' },
  { role: 'assistant', content: 'answer 2' },
  { role: 'user', content: 'hidden last', display_kind: 'hidden' },
].map((row, index) => ({ ...row, timestamp: index + 1 }))

describe('transcript paging by row id', () => {
  let s: TestServer
  let db: DatabaseSync
  let sidecar: FakeSidecar
  beforeAll(async () => {
    ({ s, db, sidecar } = await bootOwnerAttachment())
    await save('cursor_web', history)
    storeAgentChat('cursor_agent')
    sidecar.respond('gateway.session', () => attached(snapshot({ messages: history.map((row, index) => ({ ...row, row_id: index + 1 })), message_count: history.length })))
  })
  afterAll(async () => { db.close(); await s.close() })

  const read = async (sid: string, query = ''): Promise<SessionView> => {
    const response = await s.get(`/api/session?session_id=${sid}${query}`)
    expect(response.status).toBe(200)
    return SessionEnvelopeSchema.parse(await response.json()).session
  }
  const older = (sid: string, limit: number, page: SessionView) => read(sid, `&msg_limit=${String(limit)}&before_id=${encodeURIComponent(page.first_id!)}`)
  const ids = (page: SessionView) => page.messages!.map((row) => row.message_id)
  const save = async (sid: string, messages: Row[]): Promise<Session> => {
    const session = new Session({ session_id: sid, messages: messages.map((row) => ({ ...row })) }, { workspace: s.workspace, model: null })
    await s.deps.sessionStore.save(session)
    return session
  }
  const storeAgentChat = (sid: string) => {
    db.prepare('INSERT INTO sessions (id, source, started_at, message_count, title) VALUES (?, ?, 1, ?, ?)').run(sid, 'cli', history.length, 'Synthetic')
    const insert = db.prepare('INSERT INTO messages (session_id, role, content, timestamp, tool_call_id, tool_calls, display_kind) VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (const row of history) insert.run(sid, row.role as string, row.content as string, row.timestamp as number, row.tool_call_id as string ?? null, row.tool_calls ? JSON.stringify(row.tool_calls) : null, row.display_kind as string ?? null)
  }

  const chats = [['a Web chat', 'cursor_web'], ['a chat only the Agent stored', 'cursor_agent'], ['a chat its Agent owner holds', ownedSid]]
  it.each(chats)('walks %s from its tail to its first row, every row once and no call apart from its result', async (_name, sid) => {
    const full = await read(sid)
    expect(full.messages!.map((row) => row.content)).toEqual(history.map((row) => row.content))
    for (const limit of [1, 2, 3, 50]) {
      const pages = [await read(sid, `&msg_limit=${String(limit)}`)]
      while (pages[0]!.has_older) pages.unshift(await older(sid, limit, pages[0]!))
      expect(pages.flatMap(ids), `limit ${String(limit)}`).toEqual(ids(full))
      for (const page of pages) {
        expect([page.first_id, page.last_id, page.revision]).toEqual([ids(page)[0], ids(page).at(-1), full.revision])
        const calls = page.messages!.flatMap((row) => (row.tool_calls as { id: string }[] | undefined ?? []).map(({ id }) => id))
        expect(calls).toEqual(expect.arrayContaining(page.messages!.flatMap((row) => row.role === 'tool' ? [row.tool_call_id] : [])))
      }
      expect(pages[0]!.first_id).toBe(full.first_id)
    }
  })

  it('returns the same older page after rows are appended and inserted behind its cursor', async () => {
    const session = await save('cursor_moved', history)
    const tail = await read(session.session_id, '&msg_limit=2')
    const before = await older(session.session_id, 2, tail)
    insertCompactionRow(session, session.messages.length - 1, 'Earlier turns.', 13)
    session.messages.push({ role: 'user', content: 'question 3', timestamp: 20 }, { role: 'assistant', content: 'answer 3', timestamp: 21 })
    await s.deps.sessionStore.save(session)
    const after = await older(session.session_id, 2, tail)
    expect(after.messages).toEqual(before.messages)
    expect(after.revision).not.toBe(before.revision)
  })

  it('ends at the first row with an empty page', async () => {
    const { session_id: sid } = await save('cursor_first', history)
    expect(await older(sid, 2, await read(sid))).toMatchObject({ messages: [], first_id: null, last_id: null, has_older: false })
  })

  it.each(chats)('answers a cursor whose row is gone from %s with stale_cursor', async (_name, sid) => {
    for (const limit of ['', '&msg_limit=2']) {
      const response = await s.get(`/api/session?session_id=${sid}&before_id=gone${limit}`)
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'stale_cursor' })
    }
  })
})
