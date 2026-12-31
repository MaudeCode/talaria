/** TAL-3607: a viewer's session stream reports every change of the transcript, by the `revision` a page of it carries. */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TestServer } from '../test/harness.js'
import { attached, bootOwnerAttachment, sid as ownedSid, snapshot } from '../test/gateway-owner.js'
import { Session } from '../sessions/session.js'

describe('session stream revisions', () => {
  let s: TestServer
  let db: DatabaseSync
  const closing: AbortController[] = []
  beforeAll(async () => {
    const owner = await bootOwnerAttachment()
    ;({ s, db } = owner)
    // The owner stays attached until its viewer leaves.
    owner.sidecar.respond('gateway.session', async (params, _emit, opts) => {
      if (params.action === 'watch') await new Promise((resolve) => { opts.signal!.addEventListener('abort', resolve, { once: true }) })
      return attached(snapshot())
    })
    s.deps.sessionCheckMs = 10
  })
  afterEach(() => { for (const controller of closing.splice(0)) controller.abort(); vi.restoreAllMocks() })
  afterAll(async () => { db.close(); await s.close() })

  const revision = async (sid: string): Promise<string> => ((await (await s.get(`/api/session?session_id=${sid}&msg_limit=1`)).json()) as { session: { revision: string } }).session.revision
  const post = async (path: string, sid: string) => { expect((await s.get(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: sid }) })).status).toBe(200) }
  const chat = async (sid: string, turns: number): Promise<string> => {
    const messages = Array.from({ length: turns }, (_, turn) => [{ role: 'user', content: `question ${String(turn)}`, timestamp: 2 * turn + 1 }, { role: 'assistant', content: `answer ${String(turn)}`, timestamp: 2 * turn + 2 }]).flat()
    await s.deps.sessionStore.save(new Session({ session_id: sid, messages }, { workspace: s.workspace, model: null }))
    return sid
  }
  const addAgentRow = (sid: string, content: string): void => {
    db.prepare('INSERT OR IGNORE INTO sessions (id, source, started_at, message_count, title) VALUES (?, ?, 1, 0, ?)').run(sid, 'cli', sid)
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, 'user', content, 1_000)
  }

  /** An open session stream: the updates it received, and a wait until it looked at the chat again. */
  const follow = async (sid: string, query = '') => {
    const updates: unknown[] = []
    const looks = vi.spyOn(s.deps.sessions, 'viewedRevision')
    const controller = new AbortController()
    closing.push(controller)
    const response = await fetch(`${s.base}/api/session/stream?session_id=${sid}${query}`, { signal: controller.signal })
    void (async () => {
      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of response.body!) {
        const blocks = (buffer += decoder.decode(chunk as Uint8Array, { stream: true })).split('\n\n')
        buffer = blocks.pop()!
        for (const block of blocks) if (block.includes('"source":"transcript"')) updates.push(JSON.parse(block.split('data: ')[1]!))
      }
    })().catch(() => undefined)
    const checked = async (): Promise<void> => {
      // A stream looks once at a time, so when the second look from here on starts, the first has reported.
      const from = looks.mock.calls.length
      await vi.waitFor(() => { expect(looks.mock.calls.length).toBeGreaterThan(from + 1) })
    }
    await checked()
    return { updates, checked }
  }

  it.each([['the page revision it holds', true], ['no revision', false]])('a stream opened with %s reports an outside message, an undo and a clear, and nothing else', async (_name, known) => {
    const sid = await chat(`chat_${String(known)}`, 2)
    const stream = await follow(sid, known ? `&known_revision=${await revision(sid)}` : '')
    const expected: unknown[] = []
    expect(stream.updates).toEqual(expected)
    for (const change of [async () => { addAgentRow(sid, 'typed in the CLI'); await Promise.resolve() }, () => post('/api/session/undo', sid), () => post('/api/session/clear', sid)]) {
      await change()
      expected.push({ session_id: sid, revision: await revision(sid), source: 'transcript' })
      await vi.waitFor(() => { expect(stream.updates).toEqual(expected) })
      // Another chat's write changes the same state.db and none of these rows.
      addAgentRow('another_chat', 'elsewhere')
      await stream.checked()
      expect(stream.updates).toEqual(expected)
    }
  })

  it('a stream opened after the chat shrank reports it, whatever the count', async () => {
    const sid = await chat('shrunk', 2)
    const known = await revision(sid)
    await post('/api/session/undo', sid)
    const stream = await follow(sid, `&known_count=4&known_revision=${known}`)
    await vi.waitFor(async () => { expect(stream.updates).toEqual([{ session_id: sid, revision: await revision(sid), source: 'transcript' }]) })
  })

  it('a transcript the server could not read is read again, though nothing changed since', async () => {
    const sid = await chat('unreadable', 1)
    addAgentRow(sid, 'typed in the CLI')
    const known = await revision(sid)
    addAgentRow(sid, 'typed while the read fails')
    const failing = vi.spyOn(s.deps.sessions, 'stateDbRead').mockResolvedValue({ rows: [], idCapable: false, ok: false, reason: 'busy', generation: null })
    const stream = await follow(sid, `&known_revision=${known}`)
    expect(stream.updates).toEqual([])
    failing.mockRestore()
    await vi.waitFor(async () => { expect(stream.updates).toEqual([{ session_id: sid, revision: await revision(sid), source: 'transcript' }]) })
  })

  it('a Claude Code chat reports the rows its own transcript file gains', async () => {
    const file = join(s.state, 'claude-projects', '-repo', 'one.jsonl')
    const say = (content: string) => { appendFileSync(file, `${JSON.stringify({ type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content } })}\n`) }
    mkdirSync(dirname(file), { recursive: true })
    say('first')
    const listed = (await (await s.get('/api/sessions?show_claude_code_sessions=1')).json()) as { sessions: { session_id: string; source_kind?: string }[] }
    const sid = listed.sessions.find((row) => row.source_kind === 'claude_code')!.session_id
    const stream = await follow(sid, `&known_revision=${await revision(sid)}`)
    say('second')
    await vi.waitFor(async () => { expect(stream.updates).toEqual([{ session_id: sid, revision: await revision(sid), source: 'transcript' }]) })
  })

  it('a chat only the Agent stored reports the rows its CLI adds; one its Agent owner publishes is left to the owner', async () => {
    addAgentRow('agent_only', 'first')
    const stream = await follow('agent_only', `&known_revision=${await revision('agent_only')}`)
    addAgentRow('agent_only', 'second')
    await vi.waitFor(async () => { expect(stream.updates).toEqual([{ session_id: 'agent_only', revision: await revision('agent_only'), source: 'transcript' }]) })
    expect((await follow(ownedSid, '&known_revision=other')).updates).toEqual([])
  })
})
