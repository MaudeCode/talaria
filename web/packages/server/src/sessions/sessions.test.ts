import { randomUUID } from 'node:crypto'
import { sessionDirectory, sessionIndexPath, sessionPath, useJsonStorage, useSelectedStorage } from '../test/storage.js'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { readMetadataJsonPrefixWithSignature, statSignature } from './storage/json-files.js'
import { Session, titleFrom } from './session.js'
import { compactionRow } from './merge.js'
import { allSessions } from './list.js'
import { stampCompressionExhaustedRecovery } from './turn.js'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { SidecarResult } from '@maudecode/talaria-web-contracts'
import { bootTestServer, type TestServer, openStateDb, post, json, chatResult } from '../test/harness.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { BLANK_SECTION, docx, docxPackage, pptx, xlsx } from '../test/office-fixtures.js'
import { SidecarError } from '../sidecar/client.js'
import { str } from '../util.js'
import { diffHunks } from '../text/diff.js'
import { rememberConnectorLogos } from './tool-display.js'
import { LOGO_DATA_URL, withGlobalFetch } from '../test/logo-host.js'
import { JsonJournalWriter as RunJournalWriter } from './storage/json-journal.js'
import typedRows from '../test/fixtures/agent-typed-rows.json' with { type: 'json' }
import { tempDir } from '../test/temp-dir.js'
import { runTurn } from '../test/turns.js'

useJsonStorage()

type Json = Record<string, unknown>
const completedTurn = (messages: Json[]): SidecarResult<'chat.start'> => chatResult(messages, { final_response: str(messages.at(-1)?.content), usage: { prompt_tokens: 10, completion_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {} })

async function newSession(s: TestServer, body: Json = {}): Promise<Json> {
  const res = await post(s, '/api/session/new', body)
  expect(res.status).toBe(200)
  return (await json(res)).session as Json
}

/** Spies the session lock for this test; the returned wait resolves once `count` callers have asked for `sid`'s lock. */
function lockRequests(s: TestServer): (sid: string, count: number) => Promise<void> {
  const lock = vi.spyOn(s.deps.sessionStore, 'withLock')
  onTestFinished(() => { lock.mockRestore() })
  return (sid, count) => vi.waitFor(() => { expect(lock.mock.calls.filter(([id]) => id === sid).length).toBeGreaterThanOrEqual(count) }, { timeout: 15_000 })
}

/** New sessions stay in memory until their first message (Python `new_session`), so persist through the store. */
async function writeMessages(s: TestServer, sid: string, messages: Json[]): Promise<void> {
  const session = (await s.deps.sessionStore.get(sid))
  session.messages = messages
  await s.deps.sessionStore.save(session)
}

describe('malformed session rows (TAL-37)', () => {
  it('lists and searches usable rows with corrected types, consistent counts and no file writes', async () => {
    const s = await bootTestServer()
    try {
      const dir = sessionDirectory(s.deps.sessionStore)
      mkdirSync(dir, { recursive: true })
      const valid = { session_id: 'good-row', title: 'needle good', message_count: 2, last_message_at: 100, updated_at: 100, profile: 'default', archived: false }
      const drifted = { ...valid, session_id: 'drifted-row', title: undefined, message_count: '12', created_at: '90', pinned: 'false', archived: false }
      const missing = { ...valid, session_id: undefined, title: 'needle missing' }
      const files = new Map<string, string>()
      for (const [name, row] of [['good-row', valid], ['drifted-row', drifted], ['missing-row', missing]] as const) {
        const path = join(dir, `${name}.json`)
        const bytes = JSON.stringify({ ...row, messages: [{ role: 'user', message_id: 'm1', content: 'needle' }] })
        writeFileSync(path, bytes)
        files.set(path, bytes)
      }
      writeFileSync(sessionIndexPath(s.deps.sessionStore), JSON.stringify([valid, drifted, missing]))
      for (const path of ['/api/sessions', '/api/sessions/search?q=', '/api/sessions/search?q=needle']) {
        const res = await s.get(path)
        expect(res.status, await res.clone().text()).toBe(200)
        const body = await json(res)
        const rows = body.sessions as Json[]
        expect(rows.map((r) => r.session_id).sort()).toEqual(['drifted-row', 'good-row'])
        expect(rows.find((r) => r.session_id === 'drifted-row')).toMatchObject({ title: '', message_count: 12, created_at: 90, pinned: false, archived: false })
        if (path === '/api/sessions') expect(body).toMatchObject({ webui_session_count: 2, cli_session_count: 0, archived_count: 0, other_profile_count: 0 })
        if (path.endsWith('q=needle')) expect(body.count).toBe(2)
      }
      for (const [path, bytes] of files) expect(readFileSync(path, 'utf8')).toBe(bytes)
      expect(s.logs.filter((line) => line.includes('missing-row.json'))).toHaveLength(1)
    } finally {
      await s.close()
    }
  })
})

describe('server-computed context ring (TAL-299)', () => {
  it('fills the ring on index rows written before the fields existed, in the list and in search', async () => {
    const s = await bootTestServer()
    try {
      const dir = sessionDirectory(s.deps.sessionStore)
      mkdirSync(dir, { recursive: true })
      const base = { title: 'ring row', message_count: 2, last_message_at: 100, updated_at: 100, profile: 'default', archived: false }
      const rows = [
        { ...base, session_id: 'ring-cumulative', input_tokens: 900_000, context_length: 200_000 },
        { ...base, session_id: 'ring-compressed', post_compression_context_tokens_estimate: 30_000, last_prompt_tokens: 150_000, context_length: 200_000, threshold_tokens: 160_000 },
      ]
      for (const row of rows) writeFileSync(join(dir, `${row.session_id}.json`), JSON.stringify({ ...row, messages: [{ role: 'user', content: 'ring' }] }))
      writeFileSync(sessionIndexPath(s.deps.sessionStore), JSON.stringify(rows))
      for (const path of ['/api/sessions', '/api/sessions/search?q=ring']) {
        const listed = (await json(await s.get(path))).sessions as Json[]
        expect(listed.find((r) => r.session_id === 'ring-cumulative'), path).toMatchObject({ context_used_tokens: null, context_window_tokens: 200_000, context_usage_percent: null })
        expect(listed.find((r) => r.session_id === 'ring-compressed'), path).toMatchObject({ context_used_tokens: 30_000, context_window_tokens: 200_000, context_usage_percent: 15, context_threshold_percent: 80 })
      }
    } finally {
      await s.close()
    }
  })

  it('takes the window from the model catalog when the session has none, with no guessed default', async () => {
    const s = await bootTestServer()
    try {
      const sid = String((await newSession(s)).session_id)
      const session = (await s.deps.sessionStore.get(sid))
      session.messages = [{ role: 'user', content: 'hi' }]
      session.last_prompt_tokens = 64_000
      session.context_length = null
      await s.deps.sessionStore.save(session)
      const lookup = vi.spyOn(s.deps.sessions.deps, 'contextLengthFor').mockReturnValue(null)
      const detail = async () => (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
      expect(await detail()).toMatchObject({ context_used_tokens: 64_000, context_window_tokens: null, context_usage_percent: null })
      lookup.mockReturnValue(256_000)
      expect(await detail()).toMatchObject({ context_used_tokens: 64_000, context_window_tokens: 256_000, context_usage_percent: 25, context_window_source: null })
      const source = vi.spyOn(s.deps.sessions.deps, 'contextWindowSourceFor').mockReturnValue('fallback')
      expect(await detail()).toMatchObject({ context_window_tokens: 256_000, context_window_source: 'fallback' })
      source.mockRestore()
      lookup.mockRestore()
    } finally {
      await s.close()
    }
  })
})

describe('session lifecycle over HTTP', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('creates a session with the default workspace and lists it with the ETag contract', async () => {
    const session = await newSession(s)
    expect(String(session.session_id)).toMatch(/^[0-9a-f]{12}$/)
    expect(session.workspace).toBe(realpathSync(s.workspace))
    // Python keeps a brand-new session in memory until its first message.
    expect(existsSync(join(s.state, 'sessions', `${String(session.session_id)}.json`))).toBe(false)
    await writeMessages(s, String(session.session_id), [{ role: 'user', content: 'hi' }])

    const res = await s.get('/api/sessions')
    expect(res.status).toBe(200)
    const etag = res.headers.get('etag')
    expect(etag).toBeTruthy()
    const body = await json(res)
    expect((body.sessions as Json[]).map((r) => r.session_id)).toContain(session.session_id)
    expect(body.active_profile).toBe('default')
    expect(typeof body.server_time).toBe('number')

    const notModified = await s.get('/api/sessions', { headers: { 'if-none-match': etag ?? '' } })
    expect(notModified.status).toBe(304)
    expect(readFileSync(join(s.state, 'sessions', '_index.json'), 'utf8')).toContain(String(session.session_id))
  })

  it('validates session ids and reports unknown sessions as 404', async () => {
    expect((await s.get('/api/session?session_id=../etc')).status).toBe(404)
    expect((await s.get('/api/session?session_id=deadbeef0000')).status).toBe(404)
    const res = await post(s, '/api/session/rename', { session_id: 'deadbeef0000', title: 'x' })
    expect(res.status).toBe(404)
    expect(await json(res)).toEqual({ error: 'Session not found' })
  })

  it('returns the sidebar-redacted Spotlight title for a confirmed rename', async () => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'hello' }])
    const fixtureSecret = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
    const result = await post(s, '/api/session/rename', { session_id: sid, title: `Launch with ${fixtureSecret}` })
    expect(result.status).toBe(200)
    const listed = ((await json(await s.get('/api/sessions'))).sessions as Json[]).find((row) => row.session_id === sid)
    expect(listed?.title).toMatch(/^Launch with /)
    expect(listed?.title).not.toContain(fixtureSecret)
    expect((await json(result)).search_title).toBe(listed?.title)
  })

  it('renames, archives, pins with the configured cap, and moves between projects', async () => {
    const a = await newSession(s)
    const sid = String(a.session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'hi' }])
    let res = await post(s, '/api/session/rename', { session_id: sid, title: '  New title  ' })
    expect(res.status).toBe(200)
    expect(((await json(res)).session as Json).title).toBe('New title')

    res = await post(s, '/api/session/archive', { session_id: sid, archived: true })
    expect(res.status).toBe(200)
    let list = await json(await s.get('/api/sessions'))
    expect((list.sessions as Json[]).some((r) => r.session_id === sid)).toBe(false)
    expect(list.archived_count).toBeGreaterThanOrEqual(1)
    list = await json(await s.get('/api/sessions?include_archived=1'))
    expect((list.sessions as Json[]).some((r) => r.session_id === sid && r.archived === true)).toBe(true)
    await post(s, '/api/session/archive', { session_id: sid, archived: false })

    await s.deps.settings.save({ pinned_sessions_limit: 1 })
    expect((await post(s, '/api/session/pin', { session_id: sid, pinned: true })).status).toBe(200)
    const b = await newSession(s)
    res = await post(s, '/api/session/pin', { session_id: b.session_id, pinned: true })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Up to 1 sessions can be pinned. Unpin one before pinning another.')
    expect((await post(s, '/api/session/pin', { session_id: sid, pinned: false })).status).toBe(200)
    // Two concurrent pins racing for the last slot: the quota check and save run as one serialized transaction, so
    // exactly one wins even when the first is parked on its session lock past the other's check.
    let releaseA: () => void = () => undefined
    const holdA = s.deps.sessionStore.withLock(sid, () => new Promise<void>((resolve) => { releaseA = resolve }))
    const queued = lockRequests(s)
    const entered = vi.spyOn(s.deps.sessions, 'pin')
    const transactions = vi.spyOn(s.deps.sessions as unknown as { pinUnserialized: (id: string, pinned: boolean) => Promise<unknown> }, 'pinUnserialized')
    onTestFinished(() => { entered.mockRestore(); transactions.mockRestore() })
    const pinA = post(s, '/api/session/pin', { session_id: sid, pinned: true })
    await queued(sid, 1)
    const pinB = post(s, '/api/session/pin', { session_id: b.session_id, pinned: true })
    await vi.waitFor(() => { expect(entered).toHaveBeenCalledWith(b.session_id, true) }, { timeout: 15_000 })
    // B queues behind A's open count-and-save; unserialized, B's own would already be running against the stale count.
    expect(transactions.mock.calls.map(([id]) => id)).toEqual([sid])
    releaseA()
    await holdA
    const [resA, resB] = await Promise.all([pinA, pinB])
    expect([resA.status, resB.status].sort()).toEqual([200, 400])
    const pinnedNow = ((await json(await s.get('/api/sessions'))).sessions as Json[]).filter((r) => r.pinned === true)
    expect(pinnedNow).toHaveLength(1)
    await post(s, '/api/session/pin', { session_id: sid, pinned: false })
    await post(s, '/api/session/pin', { session_id: b.session_id, pinned: false })

    res = await post(s, '/api/projects/create', { name: 'Proj', color: '#abc' })
    expect(res.status).toBe(200)
    const project = (await json(res)).project as Json
    res = await post(s, '/api/session/move', { session_id: sid, project_id: project.project_id })
    expect(res.status).toBe(200)
    expect(((await json(res)).session as Json).project_id).toBe(project.project_id)
    res = await post(s, '/api/session/move', { session_id: sid, project_id: 'missing' })
    expect(res.status).toBe(404)
    expect((await post(s, '/api/projects/delete', { project_id: project.project_id })).status).toBe(200)
    const detail = await json(await s.get(`/api/session?session_id=${sid}`))
    expect((detail.session as Json).project_id).toBeNull()
  })

  it('returns a bounded message window with the truncation markers', async () => {
    const a = await newSession(s)
    const sid = String(a.session_id)
    const messages: Json[] = []
    for (let i = 0; i < 12; i += 1) messages.push({ role: i % 2 ? 'assistant' : 'user', content: `m${i}`, timestamp: 1000 + i })
    await writeMessages(s, sid, messages)
    const res = await s.get(`/api/session?session_id=${sid}&msg_limit=4`)
    expect(res.status).toBe(200)
    const session = (await json(res)).session as Json
    const got = session.messages as Json[]
    expect(got.map((m) => m.content)).toEqual(['m8', 'm9', 'm10', 'm11'])
    expect(session._messages_truncated).toBe(true)
    expect(session._messages_offset).toBe(8)
    expect(session._msg_limit_max).toBe(500)
    const before = (await json(await s.get(`/api/session?session_id=${sid}&msg_limit=4&msg_before=8`))).session as Json
    expect((before.messages as Json[]).map((m) => m.content)).toEqual(['m4', 'm5', 'm6', 'm7'])
  })

  it('marks a long user message collapsible in full detail and in every window (TAL-452)', async () => {
    const sid = String((await newSession(s)).session_id)
    const long = Array.from({ length: 30 }, (_, i) => `log ${i}`).join('\n')
    const messages: Json[] = []
    for (let i = 0; i < 8; i += 1) messages.push({ role: i % 2 ? 'assistant' : 'user', content: i % 2 ? long : i === 4 ? long : `m${i}`, timestamp: 1000 + i })
    await writeMessages(s, sid, messages)
    for (const query of ['', '&msg_limit=4', '&msg_limit=2&msg_before=6']) {
      const got = ((await json(await s.get(`/api/session?session_id=${sid}${query}`))).session as Json).messages as Json[]
      expect(got.map((m) => m._collapsible ?? null), query).toEqual(got.map((m) => (m.timestamp === 1004 ? true : null)))
      expect(got.some((m) => m.timestamp === 1004), query).toBe(true)
    }
  })

  it('truncates, undoes, retries, clears, and keeps a .bak when the file shrinks', async () => {
    const a = await newSession(s)
    const sid = String(a.session_id)
    ;(await writeMessages(s, sid, [
      { role: 'user', content: 'first' }, { role: 'assistant', content: 'one' },
      { role: 'user', content: 'second' }, { role: 'assistant', content: 'two' },
    ]))
    let res = await post(s, '/api/session/undo', { session_id: sid })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ ok: true, removed_count: 2, removed_preview: 'second' })
    expect(existsSync(join(s.state, 'sessions', `${sid}.json.bak`))).toBe(true)

    res = await post(s, '/api/session/retry', { session_id: sid })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ ok: true, last_user_text: 'first', removed_count: 2 })
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages).toEqual([])

    // TAL-515: what to resend is the prompt as typed, without the lines the server adds, and the files that reached the
    // model (only those with a path); `last_user_text` stays the stored text.
    const stored = '[Workspace::v1: /tmp/ws]\nSummarize the logs\n\n[Attached files: /tmp/notes.txt]'
    const file = { filename: 'notes.txt', path: '/tmp/notes.txt', mime: 'text/plain' }
    await writeMessages(s, sid, [{ role: 'user', content: stored, attachments: [file, 'legacy.txt'] }, { role: 'assistant', content: 'fine' }])
    res = await post(s, '/api/session/retry', { session_id: sid })
    expect(await json(res)).toEqual({ ok: true, last_user_text: stored, last_user_prompt: 'Summarize the logs', last_user_attachments: [{ ...file, kind: 'file' }], removed_count: 2, retry_token: expect.any(String) as string })
    // Without files to resend, a trailing attached-files line is the user's own text.
    await writeMessages(s, sid, [{ role: 'user', content: 'See\n\n[Attached files: example.txt]', attachments: ['legacy.txt'] }, { role: 'assistant', content: 'fine' }])
    res = await post(s, '/api/session/retry', { session_id: sid })
    expect(await json(res)).toMatchObject({ ok: true, last_user_prompt: 'See\n\n[Attached files: example.txt]', last_user_attachments: [] })
    // Nothing resendable: the exchange stays.
    await writeMessages(s, sid, [{ role: 'user', content: '', attachments: ['legacy.txt'] }, { role: 'assistant', content: 'fine' }])
    res = await post(s, '/api/session/retry', { session_id: sid })
    expect(await json(res)).toEqual({ error: 'The last message has nothing to resend.' })
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages).toHaveLength(2)

    ;(await writeMessages(s, sid, [
      { role: 'user', content: 'a' }, { role: 'assistant', content: '', reasoning: 'think', tool_calls: [{ id: 't', name: 'read_file' }] },
      { role: 'tool', tool_call_id: 't', content: 'x' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' },
    ]))
    res = await post(s, '/api/session/truncate', { session_id: sid, keep_count: 4 })
    expect(res.status).toBe(200)
    // The kept turns come back with the server's scenes, like the detail, so a client replacing its transcript keeps them.
    const kept = ((await json(res)).session as Json).messages as Json[]
    expect((kept.at(-1)?._anchor_activity_scene as Json | undefined)?.final_answer).toBe('b')
    res = await post(s, '/api/session/truncate', { session_id: sid, keep_count: 1 })
    expect(res.status).toBe(200)
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages).toHaveLength(1)
    res = await post(s, '/api/session/truncate', { session_id: sid, keep_count: -1 })
    expect(res.status).toBe(400)
    const beforeClear = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).clear_generation
    expect(beforeClear).toBeNull()
    res = await post(s, '/api/session/clear', { session_id: sid })
    expect(res.status).toBe(200)
    const cleared = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect(cleared.messages).toEqual([])
    // TAL-848: a client whose clear outcome is unknown tells from this marker that the clear committed.
    expect(typeof cleared.clear_generation).toBe('string')
    expect(cleared.clear_generation).not.toBe(beforeClear)
  })

  it('duplicates and branches sessions with parent lineage', async () => {
    const a = await newSession(s)
    const sid = String(a.session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }, { role: 'user', content: 'z' }])
    let res = await post(s, '/api/session/duplicate', { session_id: sid })
    expect(res.status).toBe(200)
    const dup = (await json(res)).session as Json
    expect(dup.session_id).not.toBe(sid)
    expect(((await json(await s.get(`/api/session?session_id=${String(dup.session_id)}`))).session as Json).messages).toHaveLength(3)

    res = await post(s, '/api/session/branch', { session_id: sid, keep_count: 2, title: 'Branch' })
    expect(res.status).toBe(200)
    const branch = await json(res)
    expect(branch.parent_session_id).toBe(sid)
    expect(branch.title).toBe('Branch')
    const child = (await json(await s.get(`/api/session?session_id=${String(branch.session_id)}`))).session as Json
    expect(child.messages).toHaveLength(2)
    expect(child.parent_session_id).toBe(sid)
  })

  it('links a branch, and only a branch, to the chat it came from while that chat loads (TAL-454)', async () => {
    const secret = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'
    const detail = async (id: unknown): Promise<Json> => (await json(await s.get(`/api/session?session_id=${String(id)}`))).session as Json
    const sid = String((await newSession(s)).session_id)
    const parent = (await s.deps.sessionStore.get(sid))
    Object.assign(parent, { title: `Deploy with ${secret}`, messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] })
    stampCompressionExhaustedRecovery(parent, 'Context length exceeded.', '')
    await s.deps.sessionStore.save(parent)
    const branch = await json(await post(s, '/api/session/branch', { session_id: sid }))
    const linked = (await detail(branch.session_id)).branched_from as Json
    expect(linked).toEqual({ session_id: sid, title: expect.stringContaining('Deploy with') as unknown })
    expect(linked.title).not.toContain(secret)
    // An archived parent still opens.
    expect((await post(s, '/api/session/archive', { session_id: sid, archived: true })).status).toBe(200)
    expect(((await detail(branch.session_id)).branched_from as Json).session_id).toBe(sid)
    // An ordinary chat, and a compression continuation, which is also a fork of its parent, link nowhere.
    expect((await detail(sid)).branched_from).toBeNull()
    const continuation = (await json(await post(s, '/api/session/compression-recovery/start', { session_id: sid }))).session as Json
    expect(continuation).toMatchObject({ parent_session_id: sid, session_source: 'fork' })
    expect((await detail(continuation.session_id)).branched_from).toBeNull()
    // A deleted parent can no longer be opened.
    expect((await post(s, '/api/session/delete', { session_id: sid })).status).toBe(200)
    expect((await detail(branch.session_id)).branched_from).toBeNull()

    // A cron run lives only in state.db; a branch of it links to it there.
    const cron = 'cron_tal454_run'
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, title, started_at) VALUES (?, ?, ?, ?)').run(cron, 'cron', 'Nightly report', 100)
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(cron, 'assistant', 'All green.', 101)
    db.close()
    const cronBranch = await post(s, '/api/session/branch', { session_id: cron })
    expect(cronBranch.status).toBe(200)
    const cronBranchId = (await json(cronBranch)).session_id
    expect((await detail(cronBranchId)).branched_from).toEqual({ session_id: cron, title: 'Nightly report' })
    // Once its transcript rows are gone the run no longer opens, so the branch links nowhere.
    const pruned = openStateDb(join(s.state, 'state.db'))
    pruned.prepare('DELETE FROM messages WHERE session_id = ?').run(cron)
    pruned.close()
    expect((await detail(cronBranchId)).branched_from).toBeNull()
  })

  it('serves the shared branched example as the contract fixture records it (TAL-454)', async () => {
    const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).branched_session as Json
    const stored = fixture.stored_parent as Json
    await s.deps.sessionStore.save(new Session({ ...stored, messages: [{ role: 'user', content: 'x' }] }, { workspace: s.state, model: null }))
    const branch = await json(await post(s, '/api/session/branch', { session_id: stored.session_id }))
    const served = (await json(await s.get(`/api/session?session_id=${String(branch.session_id)}`))).session as Json
    const expected = fixture.session as Json
    for (const key of ['title', 'parent_session_id', 'session_source', 'branched_from']) expect(served[key], key).toEqual(expected[key])
  })

  it('deletes a session, tombstones it, and prunes it from the index', async () => {
    const a = await newSession(s)
    const sid = String(a.session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'bye' }])
    const res = await post(s, '/api/session/delete', { session_id: sid })
    expect(res.status).toBe(200)
    // No sidecar in this harness, so no Agent state.db to retire: a Web-only delete succeeds (TAL-2673).
    expect(await json(res)).toEqual({ ok: true, state_db_cleanup_failed: false })
    expect(existsSync(join(s.state, 'sessions', `${sid}.json`))).toBe(false)
    expect((await s.get(`/api/session?session_id=${sid}`)).status).toBe(404)
    expect(readFileSync(join(s.state, 'sessions', '_index.json'), 'utf8')).not.toContain(sid)
    const tomb = JSON.parse(readFileSync(join(s.state, 'sessions', '_deleted_webui_sessions.json'), 'utf8')) as Json
    expect(tomb.version).toBe(1)
    expect(tomb.ids).toContain(sid)
    // Python answers a repeat delete idempotently.
    expect((await post(s, '/api/session/delete', { session_id: sid })).status).toBe(200)
  })

  it('archives, unarchives and deletes many sessions in one bulk call, one ordered result per id (TAL-627)', async () => {
    const persisted = async (): Promise<string> => {
      const sid = String((await newSession(s)).session_id)
      await writeMessages(s, sid, [{ role: 'user', content: 'bulkprobe' }])
      return sid
    }
    const [first, readOnly, subagent, running, last] = [await persisted(), await persisted(), await persisted(), await persisted(), await persisted()]
    const tweak = async (sid: string, apply: (x: Session) => void): Promise<void> => { const stored = (await s.deps.sessionStore.get(sid)); apply(stored); (await s.deps.sessionStore.save(stored)) }
    await tweak(readOnly, (x) => { x.read_only = true })
    await tweak(subagent, (x) => { x.source_tag = 'subagent' })
    await tweak(running, (x) => { x.active_stream_id = 'bulkprobe-run' })
    const bulk = (action: string, session_ids: string[]): Promise<Response> => post(s, '/api/sessions/bulk', { action, session_ids })
    const archived = async (sid: string): Promise<unknown> => (await s.deps.sessionStore.get(sid)).archived
    const rows = (await json(await s.get('/api/sessions'))).sessions as Json[]
    expect([first, readOnly, subagent].map((sid) => rows.find((r) => r.session_id === sid)?.can_delete)).toEqual([true, false, false])
    // TAL-2478: rename and move share the delete gate.
    for (const flag of ['can_rename', 'can_move']) expect([first, readOnly, subagent].map((sid) => rows.find((r) => r.session_id === sid)?.[flag]), flag).toEqual([true, false, false])

    const archive = await bulk('archive', [first, subagent, 'bulkprobe-unknown', last])
    expect(archive.status, await archive.clone().text()).toBe(200)
    expect((await json(archive)).results).toEqual([
      { session_id: first, ok: true },
      { session_id: subagent, ok: false, status: 400, error: 'Subagent sessions are view-only and cannot be archived from WebUI' },
      { session_id: 'bulkprobe-unknown', ok: false, status: 404, error: 'Session not found' },
      { session_id: last, ok: true },
    ])
    expect([(await archived(first)), (await archived(subagent)), (await archived(last))]).toEqual([true, false, true])

    const unarchive = await json(await bulk('unarchive', [first, last]))
    expect(unarchive.results).toEqual([{ session_id: first, ok: true }, { session_id: last, ok: true }])
    expect([(await archived(first)), (await archived(last))]).toEqual([false, false])

    s.deps.registry.liveIds.add('bulkprobe-run')
    try {
      const del = await json(await bulk('delete', [readOnly, first, running, subagent, last]))
      // No sidecar in this harness: each Web-only delete succeeds with nothing to clean up, as the single route does.
      expect(del.results).toEqual([
        { session_id: readOnly, ok: false, status: 400, error: 'Read-only imported sessions cannot be deleted from WebUI' },
        { session_id: first, ok: true, state_db_cleanup_failed: false },
        { session_id: running, ok: false, status: 409, error: 'Session has an active run; stop it before deleting' },
        { session_id: subagent, ok: false, status: 400, error: 'Subagent sessions are view-only and cannot be deleted from WebUI' },
        { session_id: last, ok: true, state_db_cleanup_failed: false },
      ])
    } finally {
      s.deps.registry.liveIds.delete('bulkprobe-run')
    }
    for (const sid of [first, last]) expect(existsSync(join(s.state, 'sessions', `${sid}.json`)), sid).toBe(false)
    for (const sid of [readOnly, running, subagent]) expect(existsSync(join(s.state, 'sessions', `${sid}.json`)), sid).toBe(true)

    for (const body of [{ action: 'archive', session_ids: [] }, { action: 'archive', session_ids: [running, running] }, { action: 'archive', session_ids: Array.from({ length: 201 }, (_, i) => `bulk-${i}`) }, { action: 'pin', session_ids: [running] }, { action: 'archive', session_ids: ['../escape'] }]) {
      expect((await post(s, '/api/sessions/bulk', body)).status, JSON.stringify(body).slice(0, 80)).toBe(400)
    }
  })

  it('imports, searches, and reports status and usage', async () => {
    let res = await post(s, '/api/session/import', { title: 'Imported', messages: [{ role: 'user', content: 'needle in the hay' }, { role: 'assistant', content: 'found' }] })
    expect(res.status).toBe(200)
    const imported = (await json(res)).session as Json
    expect(imported.title).toBe('Imported')
    res = await s.get('/api/sessions/search?q=needle')
    expect(res.status).toBe(200)
    const found = await json(res)
    expect((found.sessions as Json[]).map((r) => r.session_id)).toContain(imported.session_id)
    res = await s.get(`/api/session/status?session_id=${String(imported.session_id)}`)
    expect(res.status).toBe(200)
    expect((await json(res)).session_id).toBe(imported.session_id)
    res = await s.get(`/api/session/usage?session_id=${String(imported.session_id)}`)
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ input_tokens: 0, output_tokens: 0, total_tokens: 0 })
    expect((await s.get('/api/session/status')).status).toBe(400)
  })

  it('imports its own JSON export as a new session (TAL-607)', async () => {
    let res = await post(s, '/api/session/import', { title: 'Round trip', messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'answer' }] })
    const first = String(((await json(res)).session as Json).session_id)
    res = await s.get(`/api/session/export?session_id=${first}`)
    res = await post(s, '/api/session/import', JSON.parse(await res.text()) as Json)
    expect(res.status, await res.clone().text()).toBe(200)
    const second = (await json(res)).session as Json
    expect(second.session_id).not.toBe(first)
    expect(second.title).toBe('Round trip')
  })

  it('reports streaming only for a live runtime stream, or without one while its lost run is recovering, on detail, list, search, status and mutation replies (TAL-312)', async () => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'streamprobe question' }, { role: 'assistant', content: 'ok' }])
    // A lost run: the persisted id is not a live stream, and a fresh pending prompt keeps the stale sweep from clearing it (TAL-3601).
    const stored = (await s.deps.sessionStore.get(sid))
    stored.title = 'Streamprobe'
    stored.active_stream_id = 'streamprobe1'
    stored.pending_user_message = 'still pending'
    stored.pending_started_at = Date.now() / 1000
    await s.deps.sessionStore.save(stored)
    const payloads = async (): Promise<Json[]> => {
      const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
      const row = ((await json(await s.get('/api/sessions'))).sessions as Json[]).find((r) => r.session_id === sid)!
      const hit = ((await json(await s.get('/api/sessions/search?q=streamprobe'))).sessions as Json[]).find((r) => r.session_id === sid)!
      const status = await json(await s.get(`/api/session/status?session_id=${sid}`))
      const pinned = (await json(await post(s, '/api/session/pin', { session_id: sid, pinned: false }))).session as Json
      return [detail, row, hit, status, pinned]
    }
    for (const payload of await payloads()) expect(payload).toMatchObject({ is_streaming: true, active_stream_id: null, read_only: false })
    expect((await payloads())[3]?.agent_running).toBe(true)
    s.deps.registry.liveIds.add('streamprobe1')
    try {
      for (const payload of await payloads()) expect(payload).toMatchObject({ is_streaming: true, active_stream_id: 'streamprobe1' })
      expect((await payloads())[3]?.agent_running).toBe(true)
    } finally {
      s.deps.registry.liveIds.delete('streamprobe1')
    }
  })

  it('marks a sidebar row streaming while a run it never persisted holds the registry (TAL-1564)', async () => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'nativeprobe question' }, { role: 'assistant', content: 'ok' }])
    const row = async (): Promise<Json> => ((await json(await s.get('/api/sessions'))).sessions as Json[]).find((r) => r.session_id === sid)!
    // A native-owner watch registers its run without writing the Web session's active_stream_id.
    s.deps.registry.create('nativeprobe-run', sid)
    s.deps.registry.registerActiveRun({ stream_id: 'nativeprobe-run', session_id: sid, phase: 'running', started_at: Date.now() / 1000, workspace: '', model: null, provider: null, ephemeral: false, origin: 'user' })
    try {
      expect(await row()).toMatchObject({ is_streaming: true, active_stream_id: 'nativeprobe-run' })
    } finally {
      s.deps.registry.retire('nativeprobe-run')
    }
    expect(await row()).toMatchObject({ is_streaming: false, active_stream_id: null })
  })

  it('ships sort_ts on detail, list and search rows, and lists a pinned row above a streaming one (TAL-306)', async () => {
    const [pinned, streaming] = [String((await newSession(s)).session_id), String((await newSession(s)).session_id)]
    await writeMessages(s, pinned, [{ role: 'user', content: 'sortprobe pinned', timestamp: 1000 }, { role: 'assistant', content: 'ok', timestamp: 1001 }])
    await writeMessages(s, streaming, [{ role: 'user', content: 'sortprobe streaming', timestamp: 2000 }, { role: 'assistant', content: 'ok', timestamp: 2001 }])
    expect((await post(s, '/api/session/pin', { session_id: pinned, pinned: true })).status).toBe(200)
    const stored = (await s.deps.sessionStore.get(streaming))
    stored.active_stream_id = 'sortprobe-run'
    await s.deps.sessionStore.save(stored)
    s.deps.registry.liveIds.add('sortprobe-run')
    try {
      const list = ((await json(await s.get('/api/sessions'))).sessions as Json[]).map((r) => r.session_id)
      expect(list.indexOf(pinned)).toBeLessThan(list.indexOf(streaming))
      const detail = (await json(await s.get(`/api/session?session_id=${streaming}`))).session as Json
      const row = ((await json(await s.get('/api/sessions'))).sessions as Json[]).find((r) => r.session_id === streaming)!
      const hit = ((await json(await s.get('/api/sessions/search?q=sortprobe'))).sessions as Json[]).find((r) => r.session_id === streaming)!
      for (const payload of [detail, row, hit]) expect(payload.sort_ts).toBe(payload.last_message_at)
    } finally {
      s.deps.registry.liveIds.delete('sortprobe-run')
      await post(s, '/api/session/pin', { session_id: pinned, pinned: false })
    }
  })

  it('marks persisted read-only and subagent sessions read_only on every payload (TAL-312)', async () => {
    const readOnly = String((await newSession(s)).session_id)
    const subagent = String((await newSession(s)).session_id)
    for (const [sid, apply] of [[readOnly, (x: Session) => { x.read_only = true }], [subagent, (x: Session) => { x.source_tag = 'subagent' }]] as const) {
      const stored = (await s.deps.sessionStore.get(sid))
      apply(stored)
      stored.title = 'Roprobe'
      stored.messages = [{ role: 'user', content: 'roprobe' }, { role: 'assistant', content: 'ok' }]
      await s.deps.sessionStore.save(stored)
      const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
      const hit = ((await json(await s.get('/api/sessions/search?q=roprobe'))).sessions as Json[]).find((r) => r.session_id === sid)!
      const status = await json(await s.get(`/api/session/status?session_id=${sid}`))
      for (const payload of [detail, hit, status]) expect(payload, sid).toMatchObject({ read_only: true, is_streaming: false })
      expect(detail).not.toHaveProperty('is_read_only')
      // The server refuses to branch either, and says so up front.
      for (const payload of [detail, hit]) expect(payload.can_branch, sid).toBe(false)
      expect((await post(s, '/api/session/branch', { session_id: sid })).status, sid).toBeGreaterThanOrEqual(400)
      // Pin, archive and duplicate refuse only the subagent child; each flag matches its endpoint's outcome.
      const allowed = sid === readOnly
      for (const payload of [detail, hit]) expect(payload, sid).toMatchObject({ can_pin: allowed, can_archive: allowed, can_duplicate: allowed, can_delete: false })
      for (const [path, body] of [['/api/session/pin', { session_id: sid, pinned: false }], ['/api/session/archive', { session_id: sid, archived: false }], ['/api/session/duplicate', { session_id: sid }]] as const) {
        expect((await post(s, path, body)).status === 200, `${sid} ${path}`).toBe(allowed)
      }
      // Share refuses only a Claude Code import (TAL-732), so both stay shareable.
      for (const payload of [detail, hit]) expect(payload.can_share, sid).toBe(true)
    }
  })

  it('offers branching exactly where the branch gate allows it, including a read-only cron run (TAL-312)', async () => {
    const writable = String((await newSession(s)).session_id)
    const cron = String((await newSession(s)).session_id)
    const stored = (await s.deps.sessionStore.get(cron))
    stored.read_only = true
    stored.source_tag = 'cron'
    await s.deps.sessionStore.save(stored)
    for (const sid of [writable, cron]) {
      await writeMessages(s, sid, [{ role: 'user', content: 'branchprobe' }, { role: 'assistant', content: 'ok' }])
      const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
      expect(detail.can_branch, sid).toBe(true)
      expect((await post(s, '/api/session/branch', { session_id: sid })).status, sid).toBe(200)
    }
  })

  it('stores composer drafts with monotonic versions and 409 on stale writes', async () => {
    const a = await newSession(s)
    const sid = String(a.session_id)
    let res = await post(s, '/api/session/draft', { session_id: sid, text: 'hello', draft_version: '10' })
    expect(res.status).toBe(200)
    let body = await json(res)
    expect(body.draft).toEqual({ text: 'hello', files: [] })
    expect(body.draft_version).toBe('10')
    expect(existsSync(join(s.state, 'sessions', '_drafts', `${sid}.json`))).toBe(true)

    res = await post(s, '/api/session/draft', { session_id: sid, text: 'older', draft_version: '5' })
    expect(res.status).toBe(409)
    body = await json(res)
    expect(body.error).toBe('Composer draft changed in another request')
    expect(body.draft_version).toBe('10')

    res = await post(s, '/api/session/draft', { session_id: sid, text: 'hello', draft_version: '10' })
    expect(res.status).toBe(200)
    expect((await json(res)).unchanged).toBe(true)

    res = await s.get(`/api/session/draft?session_id=${sid}`)
    expect(res.status).toBe(200)
    expect((await json(res)).draft).toEqual({ text: 'hello', files: [] })
    expect((await post(s, '/api/session/draft', { session_id: sid, draft_version: true })).status).toBe(400)
    expect((await post(s, '/api/session/draft', { session_id: 'deadbeef0000', text: 'x' })).status).toBe(404)
  })

  it('creates, reads, and revokes shares with the noindex header', async () => {
    const a = await newSession(s)
    const sid = String(a.session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'share me' }, { role: 'assistant', content: 'ok' }])
    let res = await post(s, '/api/share/create', { session_id: sid })
    expect(res.status).toBe(200)
    const share = (await json(res)).share as Json
    expect(String(share.token)).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(share.message_count).toBe(2)
    res = await s.get(`/api/share/${String(share.token)}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    const read = (await json(res)).share as Json
    expect((read.messages as Json[]).map((m) => m.content)).toEqual(['share me', 'ok'])
    res = await post(s, '/api/share/revoke', { session_id: sid })
    expect(res.status).toBe(200)
    expect((await s.get(`/api/share/${String(share.token)}`)).status).toBe(404)
    expect((await s.get('/api/share/../etc')).status).toBe(404)
  })

  it('ships each shared row its public share URL, sidebar list included (TAL-563)', async () => {
    const a = await newSession(s)
    const sid = String(a.session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'share me' }, { role: 'assistant', content: 'ok' }])
    const created = await json(await post(s, '/api/share/create', { session_id: sid }))
    const url = String((created.share as Json).url)
    expect(url).toBe(`/share/${String((created.share as Json).token)}`)
    expect((created.session as Json).share_url).toBe(url)
    const row = async () => ((await json(await s.get('/api/sessions'))).sessions as Json[]).find((r) => r.session_id === sid)
    expect((await row())?.share_url).toBe(url)
    const revoked = await json(await post(s, '/api/share/revoke', { session_id: sid }))
    expect((revoked.session as Json).share_url).toBeNull()
    expect((await row())?.share_url).toBeNull()
  })

  it('ships each list and sidebar-search row its meta line only while sidebar_density is detailed (TAL-2153)', async () => {
    const sid = String((await newSession(s)).session_id)
    const stored = await s.deps.sessionStore.get(sid)
    stored.model = 'anthropic/claude-opus-5-5'
    stored.messages = [{ role: 'user', content: 'meta line' }, { role: 'assistant', content: 'ok' }]
    await s.deps.sessionStore.save(stored)
    const rows = async () => Promise.all(['/api/sessions', '/api/sessions/search?q=meta&include_archived=0'].map(async (path) => ((await json(await s.get(path))).sessions as Json[]).find((r) => r.session_id === sid)))
    for (const row of await rows()) expect(row).not.toHaveProperty('meta')
    await s.deps.settings.save({ sidebar_density: 'detailed' })
    try {
      for (const row of await rows()) expect(row?.meta).toEqual(['Claude Opus 5.5', 2])
    } finally { await s.deps.settings.save({ sidebar_density: 'compact' }) }
  })

  it('revokes a session share when the session is deleted', async () => {
    const a = await newSession(s)
    const sid = String(a.session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'share me' }, { role: 'assistant', content: 'ok' }])
    const token = String(((await json(await post(s, '/api/share/create', { session_id: sid }))).share as Json).token)
    expect((await s.get(`/api/share/${token}`)).status).toBe(200)
    expect((await post(s, '/api/session/delete', { session_id: sid })).status).toBe(200)
    expect((await s.get(`/api/share/${token}`)).status).toBe(404)
  })

  it('revokes a cleared session share when zero-message cleanup removes it', async () => {
    const a = await newSession(s)
    const sid = String(a.session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'share me' }, { role: 'assistant', content: 'ok' }])
    const token = String(((await json(await post(s, '/api/share/create', { session_id: sid }))).share as Json).token)
    expect((await post(s, '/api/session/clear', { session_id: sid })).status).toBe(200)
    expect((await s.get(`/api/share/${token}`)).status).toBe(200)
    expect((await post(s, '/api/sessions/cleanup_zero_message', {})).status).toBe(200)
    expect((await s.get(`/api/session?session_id=${sid}`)).status).toBe(404)
    expect((await s.get(`/api/share/${token}`)).status).toBe(404)
  })

  it('cleans up zero-message sessions and toggles yolo', async () => {
    const a = await newSession(s)
    await writeMessages(s, String(a.session_id), [])
    const res = await post(s, '/api/sessions/cleanup_zero_message', {})
    expect(res.status).toBe(200)
    expect(((await json(res)).cleaned as number)).toBeGreaterThanOrEqual(1)
    expect((await s.get(`/api/session?session_id=${String(a.session_id)}`)).status).toBe(404)
    const b = await newSession(s)
    const yolo = async (): Promise<Json> => await json(await s.get(`/api/session/yolo?session_id=${String(b.session_id)}`))
    expect(await yolo()).toEqual({ yolo_enabled: false })
    // TAL-2612: only an explicit boolean changes the policy; a missing or truthy value never enables it.
    for (const body of [{}, { enabled: 'true' }, { enabled: 1 }]) expect((await post(s, '/api/session/yolo', { session_id: b.session_id, ...body })).status).toBe(400)
    expect(await yolo()).toEqual({ yolo_enabled: false })
    expect((await post(s, '/api/session/yolo', { session_id: b.session_id, enabled: true })).status).toBe(200)
    expect(await yolo()).toEqual({ yolo_enabled: true })
    for (const enabled of [0, '', null]) expect((await post(s, '/api/session/yolo', { session_id: b.session_id, enabled })).status).toBe(400)
    expect(await yolo()).toEqual({ yolo_enabled: true })
    expect((await post(s, '/api/session/yolo', { session_id: b.session_id, enabled: false })).status).toBe(200)
    expect(await yolo()).toEqual({ yolo_enabled: false })
  })
})

describe('pin cap and hidden snapshots', () => {
  useSelectedStorage()
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())
  const newChat = async (): Promise<string> => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]
    await s.deps.sessionStore.save(session)
    return sid
  }

  it('a pinned hidden pre-compression snapshot does not consume pin quota', async () => {
    const hidden = (await s.deps.sessionStore.get(await newChat()))
    hidden.pre_compression_snapshot = true
    hidden.pinned = true
    await s.deps.sessionStore.save(hidden)
    for (let i = 0; i < 3; i += 1) {
      const res = await post(s, '/api/session/pin', { session_id: await newChat(), pinned: true })
      expect(res.status, String(i)).toBe(200)
    }
    const fourth = await post(s, '/api/session/pin', { session_id: await newChat(), pinned: true })
    expect(fourth.status).toBe(400)
  })
})

describe('sidebar search filters (TAL-308)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('answers from the sidebar rows: project, source, archived, match types, projection and order', async () => {
    const project = String(((await json(await post(s, '/api/projects/create', { name: 'Filtered' }))).project as Json).project_id)
    const seed = async (title: string, fields: Partial<Session>, text: string, ts: number): Promise<string> => {
      const sid = String((await newSession(s)).session_id)
      const stored = (await s.deps.sessionStore.get(sid))
      Object.assign(stored, { title, ...fields })
      stored.messages = [{ role: 'user', content: text, timestamp: ts }, { role: 'assistant', content: 'ok', timestamp: ts + 1 }]
      await s.deps.sessionStore.save(stored)
      return sid
    }
    const inProject = await seed('Alpha plan', { project_id: project, model: 'gpt-5-mini' }, 'the zebra crossing', 5000)
    const elsewhere = await seed('Beta', { project_id: null }, 'another zebra', 6000)
    const archived = await seed('Gamma', { project_id: project, archived: true }, 'archived zebra', 7000)
    const cli = await seed('Cli zebra work', { project_id: project, session_source: 'cli', source_tag: 'cli' }, 'cli turn', 4000)
    const stale = await seed('Delta', { project_id: project, active_stream_id: 'deadstream308', pending_user_message: 'pending', pending_started_at: Date.now() / 1000 }, 'stale zebra', 3000)
    const search = async (query: string): Promise<Json> => json(await s.get(`/api/sessions/search?${query}`))
    const ids = (body: Json): string[] => (body.sessions as Json[]).map((r) => String(r.session_id))

    const all = await search(`q=zebra&project_id=${project}&show_cli_sessions=1`)
    // Only this project's sidebar rows, in the list's own order.
    const listed = ids(await json(await s.get('/api/sessions?show_cli_sessions=1'))).filter((id) => [inProject, cli, stale].includes(id))
    expect(ids(all)).toEqual(listed)
    expect(all.sidebar_filtered).toBe(true)
    const types = Object.fromEntries((all.sessions as Json[]).map((r) => [String(r.session_id), String(r.match_type)]))
    expect(types).toEqual({ [inProject]: 'content', [cli]: 'title', [stale]: 'content' })
    expect((all.sessions as Json[]).find((r) => r.session_id === inProject)?.match_preview).toBe('the zebra crossing')
    expect((all.sessions as Json[]).find((r) => r.session_id === stale)).toMatchObject({ is_streaming: true, active_stream_id: null })
    expect(ids(await search(`q=zebra&project_id=${project}&show_cli_sessions=1&sidebar_source=webui`)).sort()).toEqual([inProject, stale].sort())
    expect(ids(await search(`q=zebra&project_id=${project}&show_cli_sessions=1&sidebar_source=cli`))).toEqual([cli])
    expect(ids(await search(`q=zebra&project_id=${project}&include_archived=1`))).toContain(archived)
    expect(ids(await search('q=zebra&project_id=none'))).toEqual([elsewhere])
    expect(ids(await search('q=zebra&project_id=unknown-project'))).toEqual([])
    const metadata = await search('q=gpt-5&include_archived=0')
    expect(metadata.sessions).toEqual([expect.objectContaining({ session_id: inProject, match_type: 'metadata' })])
    // Without a filter the older store-wide search stays: other projects and archived rows included.
    const legacy = await search('q=zebra')
    expect(legacy.sidebar_filtered).toBeUndefined()
    expect(ids(legacy)).toEqual(expect.arrayContaining([inProject, elsewhere, archived]))
  })
})

describe('archived-only session list (TAL-2649)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('lists only archived rows in the list order; without the flag the list is unchanged', async () => {
    const seed = async (fields: Partial<Session>, ts: number): Promise<string> => {
      const sid = String((await newSession(s)).session_id)
      const stored = (await s.deps.sessionStore.get(sid))
      Object.assign(stored, fields)
      stored.messages = [{ role: 'user', content: 'hi', timestamp: ts }, { role: 'assistant', content: 'ok', timestamp: ts + 1 }]
      await s.deps.sessionStore.save(stored)
      return sid
    }
    const olderArchived = await seed({ archived: true }, 5000)
    const visible = await seed({}, 6000)
    const newerArchived = await seed({ archived: true }, 7000)
    const list = async (query: string): Promise<Json[]> => (await json(await s.get(`/api/sessions${query}`))).sessions as Json[]
    const ids = (rows: Json[]): string[] => rows.map((r) => String(r.session_id))

    const archivedOnly = await list('?archived_only=1')
    expect(ids(archivedOnly)).toEqual([newerArchived, olderArchived])
    expect(archivedOnly.map((r) => [r.archived, r.can_archive, r.can_delete])).toEqual([[true, true, true], [true, true, true]])
    expect(ids(await list('?archived_only=1&archived_limit=1&archived_offset=1'))).toEqual([olderArchived])
    expect(ids(await list(''))).toEqual([visible])
    expect(ids(await list('?include_archived=1'))).toEqual([newerArchived, visible, olderArchived])
  })
})

describe('multi-word session search (TAL-453)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('matches every term in any order within the title, one message or one metadata field', async () => {
    const seed = async (title: string, texts: string[], fields: Partial<Session> = {}): Promise<string> => {
      const sid = String((await newSession(s)).session_id)
      const stored = (await s.deps.sessionStore.get(sid))
      Object.assign(stored, { title, ...fields })
      stored.messages = texts.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content, timestamp: 9000 + i }))
      await s.deps.sessionStore.save(stored)
      return sid
    }
    const titled = await seed('Relay deploy checklist', ['nothing here'])
    const content = await seed('Login', ['the bug in auth', 'fixed'])
    const split = await seed('Split', ['auth is down', 'found a bug'])
    const late = await seed('Long', [`a bug ${'filler '.repeat(30)}somewhere in auth`])
    const metadata = await seed('Model', ['hello'], { model: 'quasar-turbo-max' })
    const hits = async (q: string, extra = ''): Promise<Json[]> => (await json(await s.get(`/api/sessions/search?q=${encodeURIComponent(q)}${extra}`))).sessions as Json[]
    const ids = (rows: Json[]): string[] => rows.map((r) => String(r.session_id))

    expect(await hits('deploy relay')).toEqual([expect.objectContaining({ session_id: titled, match_type: 'title' })])
    const authBug = await hits('auth bug')
    expect(ids(authBug)).toEqual(expect.arrayContaining([content, late]))
    expect(ids(authBug)).not.toContain(split)
    expect(authBug.find((r) => r.session_id === content)).toMatchObject({ match_type: 'content', match_preview: 'the bug in auth' })
    // The preview centres on the earliest term, even when a later term falls outside the excerpt.
    expect(String(authBug.find((r) => r.session_id === late)?.match_preview)).toMatch(/^a bug filler/)
    // Extra whitespace and duplicate terms do not change the result; one term behaves as an exact substring.
    expect(ids(await hits('  relay   deploy relay '))).toEqual([titled])
    expect(ids(await hits('checklist'))).toEqual([titled])
    expect(ids(await hits('lay dep'))).toEqual([titled])
    expect(ids(await hits('deploy-relay'))).toEqual([])
    // The sidebar search applies the same rule to titles, metadata fields and messages.
    const sidebar = '&project_id=none&include_archived=0'
    expect(ids(await hits('checklist relay', sidebar))).toEqual([titled])
    expect(await hits('max quasar', sidebar)).toEqual([expect.objectContaining({ session_id: metadata, match_type: 'metadata' })])
    expect(ids(await hits('bug auth', sidebar)).sort()).toEqual([content, late].sort())
  })
})

describe('content search landing (TAL-1922)', () => {
  useSelectedStorage()
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('places each content hit on the transcript row a paged detail read shows, on the resident and stored paths', async () => {
    const sid = String((await newSession(s)).session_id)
    const stored = (await s.deps.sessionStore.get(sid))
    Object.assign(stored, { title: 'Landing chat', model: 'landmodel-x' })
    stored.messages = [
      { role: 'user', content: 'opening question', timestamp: 9000 },
      { role: 'assistant', content: 'landprobe withheld', display_kind: 'hidden', timestamp: 9001 },
      compactionRow('Context compacted', 9002, 'landing'),
      { role: 'user', content: 'landprobe alpha question', message_id: 'landing-alpha', timestamp: 9003 },
      { role: 'assistant', content: '', message_id: 'landing-work', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'terminal', arguments: '{}' } }], timestamp: 9004 },
      { role: 'tool', tool_call_id: 'call-1', content: 'landprobe tool output', message_id: 'landing-tool', timestamp: 9005 },
      { role: 'assistant', content: 'landprobe beta answer', message_id: 'landing-beta', timestamp: 9006 },
      ...Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `later ${String(i)}`, timestamp: 9007 + i })),
    ]
    await s.deps.sessionStore.save(stored)
    const sidebar = '&project_id=none&include_archived=0'
    const hit = async (q: string, extra = ''): Promise<Json | undefined> => ((await json(await s.get(`/api/sessions/search?q=${encodeURIComponent(q)}${extra}`))).sessions as Json[]).find((r) => r.session_id === sid)
    const landing = (row: Json | undefined) => row && { match_type: row.match_type, match_message_idx: row.match_message_idx, match_message_key: row.match_message_key }
    const expectHits = async () => {
      for (const route of ['&depth=0', `&depth=0${sidebar}`]) {
        expect(landing(await hit('landprobe alpha', route)), route).toEqual({ match_type: 'content', match_message_idx: 3, match_message_key: 'landing-alpha' })
        expect(landing(await hit('landprobe beta', route)), route).toEqual({ match_type: 'content', match_message_idx: 6, match_message_key: 'landing-beta' })
        // A tool result shows inside its turn, so the hit opens the chat at the bottom.
        expect(landing(await hit('landprobe tool', route)), route).toEqual({ match_type: 'content', match_message_idx: undefined, match_message_key: undefined })
        expect(await hit('landprobe withheld', route), route).toBeUndefined()
        expect(landing(await hit('landing chat', route)), route).toEqual({ match_type: 'title', match_message_idx: undefined, match_message_key: undefined })
        // The default depth searches only the first five messages.
        expect(landing(await hit('landprobe alpha', route.replace('depth=0', 'depth=3'))), route).toBeUndefined()
        expect(landing(await hit('landprobe alpha', route.replace('&depth=0', ''))), route).toEqual({ match_type: 'content', match_message_idx: 3, match_message_key: 'landing-alpha' })
      }
      expect(landing(await hit('landmodel', sidebar))).toEqual({ match_type: 'metadata', match_message_idx: undefined, match_message_key: undefined })
    }
    expect(s.deps.sessionStore.sessions.has(sid)).toBe(true)
    await expectHits()
    s.deps.sessionStore.sessions.delete(sid)
    await expectHits()
    expect(s.deps.sessionStore.sessions.has(sid)).toBe(false)

    // Page the transcript as the client does until the matched row is loaded; the shared fixture pins the rows it projects.
    const cases: Json[] = []
    for (const query of ['landprobe alpha', 'landprobe beta']) {
      const row = (await hit(query, '&depth=0'))!
      const idx = Number(row.match_message_idx)
      let page = (await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=4`))).session as Json
      while (Number(page._messages_offset) > idx) page = (await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=4&msg_before=${String(page._messages_offset)}`))).session as Json
      const offset = Number(page._messages_offset)
      const messages = page.messages as Json[]
      expect(str(messages[idx - offset]?.content), query).toContain(query)
      cases.push({ query, match_message_idx: idx, match_message_key: row.match_message_key, offset, messages: messages.map((m) => Object.fromEntries(['role', 'message_id', '_display'].flatMap((k) => (k in m ? [[k, m[k]]] : [])))) })
    }
    expect({ cases }).toEqual(JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/session-search-landing.json'), 'utf8')))
  })
})

describe('session store disk freshness', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('a cached session whose file was deleted underneath it is evicted and never recreated by a later mutation', async () => {
    const sid = String((await newSession(s)).session_id)
    const cached = (await s.deps.sessionStore.get(sid))
    cached.title = 'persisted'
    await s.deps.sessionStore.save(cached)
    rmSync(sessionPath(s.deps.sessionStore, sid))
    await expect(async () => (await s.deps.sessionStore.get(sid))).rejects.toThrow()
    await expect(async () => (await s.deps.sessionStore.get(sid, { metadataOnly: true }))).rejects.toThrow()
    expect((await post(s, '/api/session/rename', { session_id: sid, title: 'ghost' })).status).toBe(404)
    expect(existsSync(sessionPath(s.deps.sessionStore, sid))).toBe(false)
  })

  it('a metadata-only read is signed by the inode it read, so a file replaced meanwhile is reloaded', async () => {
    const sid = String((await newSession(s)).session_id)
    const full = (await s.deps.sessionStore.get(sid))
    full.title = 'old owner'
    await s.deps.sessionStore.save(full)
    const path = sessionPath(s.deps.sessionStore, sid)
    const before = readMetadataJsonPrefixWithSignature(path)
    // Atomic replacement after the descriptor was opened: the signature must describe the old inode, not the new file.
    const replacement = { ...(JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>), title: 'new owner' }
    writeFileSync(`${path}.tmp`, JSON.stringify(replacement))
    renameSync(`${path}.tmp`, path)
    expect(before.prefix).toContain('old owner')
    expect(before.signature).not.toBe(statSignature(path))
    s.deps.sessionStore.sessions.delete(sid)
    const stub = (await s.deps.sessionStore.loadMetadataOnly(sid))
    expect(stub?.title).toBe('new owner')
    expect(stub?.sidecarLoadedSignature).toBe(statSignature(path))
  })

  it('reloads a cached session whose read identity is unknown instead of trusting the stale snapshot', async () => {
    const sid = String((await newSession(s)).session_id)
    const cached = (await s.deps.sessionStore.get(sid))
    cached.title = 'cached title'
    await s.deps.sessionStore.save(cached)
    // Another process replaces the transcript; the cached read happened while the file was changing.
    const doc = JSON.parse(readFileSync(sessionPath(s.deps.sessionStore, sid), 'utf8')) as Record<string, unknown>
    doc.title = 'written by the Agent'
    writeFileSync(sessionPath(s.deps.sessionStore, sid), JSON.stringify(doc))
    cached.sidecarLoadedSignature = null
    expect((await s.deps.sessionStore.get(sid)).title).toBe('written by the Agent')
    expect((await s.deps.sessionStore.get(sid)).sidecarLoadedSignature).not.toBeNull()
  })
})

describe('projects, workspaces, and files over HTTP', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('lists the current project name with each assigned chat', async () => {
    const project = (await json(await post(s, '/api/projects/create', { name: 'Release planning' }))).project as Json
    const sid = String((await newSession(s, { project_id: project.project_id })).session_id)
    const chat = await s.deps.sessionStore.get(sid)
    chat.title = 'Prepare release'
    chat.messages = [{ role: 'user', content: 'Plan the release', timestamp: 1_770_000_000 }]
    await s.deps.sessionStore.save(chat)
    const list = (headers: Record<string, string> = {}) => s.get('/api/sessions', { headers })
    const projectName = async (response: Response) => {
      expect(response.status).toBe(200)
      const row = ((await json(response)).sessions as Json[]).find((row) => row.session_id === sid)
      expect(row).toBeDefined()
      return row?.project_name
    }

    const before = await list()
    const etag = before.headers.get('etag')!
    expect(await projectName(before)).toBe('Release planning')
    expect((await post(s, '/api/projects/rename', { project_id: project.project_id, name: 'Ship checklist' })).status).toBe(200)
    expect(await projectName(await list({ 'If-None-Match': etag }))).toBe('Ship checklist')
    expect((await post(s, '/api/projects/delete', { project_id: project.project_id })).status).toBe(200)
    expect(await projectName(await list())).toBeNull()
  })

  it('projects require a name, validate colours, and list per profile', async () => {
    expect((await post(s, '/api/projects/create', { name: '   ' })).status).toBe(400)
    let res = await post(s, '/api/projects/create', { name: 'Alpha', color: 'red' })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Invalid color format')
    res = await post(s, '/api/projects/create', { name: 'Alpha', color: '#ff0000' })
    expect(res.status).toBe(200)
    const project = (await json(res)).project as Json
    expect(project.profile).toBe('default')
    res = await post(s, '/api/projects/rename', { project_id: project.project_id, name: 'Beta', color: null })
    expect(res.status).toBe(200)
    expect(((await json(res)).project as Json).color).toBeNull()
    const list = await json(await s.get('/api/projects'))
    expect((list.projects as Json[]).map((p) => p.name)).toEqual(['Beta'])
    expect((await post(s, '/api/projects/rename', { project_id: 'nope', name: 'x' })).status).toBe(404)
    const raw = JSON.parse(readFileSync(join(s.state, 'projects.json'), 'utf8')) as Json[]
    expect(raw[0]?.name).toBe('Beta')
  })

  it('workspaces strip pasted quotes, reject duplicates and system paths, reorder, and rename', async () => {
    const dir = join(realpathSync(s.workspace), 'proj')
    mkdirSync(dir)
    let res = await post(s, '/api/workspaces/add', { path: `"${dir}"` })
    expect(res.status).toBe(200)
    let list = (await json(res)).workspaces as Json[]
    expect(list.map((w) => w.path)).toContain(dir)
    expect(list.find((w) => w.path === dir)?.name).toBe('proj')
    res = await post(s, '/api/workspaces/add', { path: dir })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Workspace already in list')
    res = await post(s, '/api/workspaces/add', { path: '/etc' })
    expect(res.status).toBe(400)
    res = await post(s, '/api/workspaces/add', { path: join(s.workspace, 'missing') })
    expect(res.status).toBe(400)
    res = await post(s, '/api/workspaces/add', { path: join(realpathSync(s.workspace), 'made'), create: true })
    expect(res.status).toBe(200)
    expect(existsSync(join(realpathSync(s.workspace), 'made'))).toBe(true)

    res = await post(s, '/api/workspaces/reorder', { paths: [join(realpathSync(s.workspace), 'made'), dir] })
    expect(res.status).toBe(200)
    list = (await json(res)).workspaces as Json[]
    expect(list.slice(0, 2).map((w) => w.path)).toEqual([join(realpathSync(s.workspace), 'made'), dir])
    res = await post(s, '/api/workspaces/rename', { path: dir, name: 'Renamed' })
    expect(res.status).toBe(200)
    res = await s.get('/api/workspaces')
    expect(res.status).toBe(200)
    const body = await json(res)
    expect((body.workspaces as Json[]).find((w) => w.path === dir)?.name).toBe('Renamed')
    expect(body.terminal_remote_backend).toBe(false)
    res = await post(s, '/api/workspaces/remove', { path: dir })
    expect(((await json(res)).workspaces as Json[]).some((w) => w.path === dir)).toBe(false)
    const suggest = await json(await s.get(`/api/workspaces/suggest?prefix=${encodeURIComponent(join(realpathSync(s.workspace), 'ma'))}`))
    expect(suggest.suggestions).toContain(join(realpathSync(s.workspace), 'made'))
  })

  it('lists the shared workspace-list fixture, the directory listing the App decodes (TAL-3025)', async () => {
    const ws = join(realpathSync(s.workspace), 'listing-fixture')
    mkdirSync(join(ws, 'docs'), { recursive: true })
    onTestFinished(() => { rmSync(ws, { recursive: true, force: true }) })
    writeFileSync(join(ws, 'README.md'), '# Notes\n')
    writeFileSync(join(ws, 'docs', 'plan.txt'), 'one\ntwo\n')
    for (const path of ['docs/plan.txt', 'docs', 'README.md']) utimesSync(join(ws, path), 1_770_000_000, 1_770_000_000)
    const sid = String((await newSession(s, { workspace: ws })).session_id)
    // A directory's own timestamps and the listing signature depend on the host file system; the App reads neither.
    const { signature: _signature, workspace: _workspace, ...listing } = await json(await s.get(`/api/list?session_id=${sid}`))
    const entries = (listing.entries as Json[]).map(({ birthtime_ns: _birth, mtime_ns: _ns, ...entry }) => entry)
    const shared = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/workspace-list.json', import.meta.url), 'utf8')) as { view: Json }
    expect({ ...listing, entries }).toEqual(shared.view)
  })

  it('file operations stay inside the workspace and reject symlink escapes', async () => {
    const ws = realpathSync(s.workspace)
    const session = await newSession(s, { workspace: ws })
    const sid = String(session.session_id)
    let res = await post(s, '/api/file/create', { session_id: sid, path: 'notes/a.txt', content: 'hello' })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, path: 'notes/a.txt' })
    expect((await post(s, '/api/file/create', { session_id: sid, path: 'notes/a.txt', content: '' })).status).toBe(400)
    res = await s.get(`/api/list?session_id=${sid}&path=notes`)
    expect(res.status).toBe(200)
    const listing = await json(res)
    expect((listing.entries as Json[]).map((e) => e.name)).toEqual(['a.txt'])
    expect(listing.workspace).toBe(ws)
    res = await s.get(`/api/file?session_id=${sid}&path=notes/a.txt`)
    expect(res.status).toBe(200)
    expect((await json(res)).content).toBe('hello')
    res = await post(s, '/api/file/save', { session_id: sid, path: 'notes/a.txt', content: 'changed' })
    expect(res.status).toBe(200)
    expect(readFileSync(join(ws, 'notes', 'a.txt'), 'utf8')).toBe('changed')
    expect((await post(s, '/api/file/create-dir', { session_id: sid, path: 'sub' })).status).toBe(200)
    res = await post(s, '/api/file/rename', { session_id: sid, path: 'notes/a.txt', new_name: 'b.txt' })
    expect(res.status).toBe(200)
    expect((await json(res)).new_path).toBe('notes/b.txt')
    res = await post(s, '/api/file/move', { session_id: sid, path: 'notes/b.txt', destination: 'sub' })
    expect(res.status).toBe(200)
    expect((await json(res)).new_path).toBe('sub/b.txt')
    expect((await post(s, '/api/file/move', { session_id: sid, path: 'sub', dest_dir: 'sub' })).status).toBe(400)

    expect((await s.get(`/api/file?session_id=${sid}&path=../../etc/passwd`)).status).toBe(404)
    expect((await post(s, '/api/file/save', { session_id: sid, path: '../outside.txt', content: 'x' })).status).toBe(400)
    expect(existsSync(join(s.state, 'outside.txt'))).toBe(false)
    symlinkSync(s.state, join(ws, 'escape'))
    expect((await post(s, '/api/file/delete', { session_id: sid, path: 'escape' })).status).toBe(400)
    expect((await s.get(`/api/file?session_id=${sid}&path=escape/settings.json`)).status).toBe(404)
    expect((await s.get(`/api/list?session_id=${sid}&path=escape`)).status).toBe(404)

    res = await post(s, '/api/file/delete', { session_id: sid, path: 'sub' })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Set recursive=true to delete directories')
    expect((await post(s, '/api/file/delete', { session_id: sid, path: 'sub', recursive: true })).status).toBe(200)
    expect(readdirSync(ws)).not.toContain('sub')
    expect((await s.get('/api/list?session_id=deadbeef0000')).status).toBe(404)
  })

  it('file reads name the preview kind; media skips the text read and CSV ships parsed rows', async () => {
    const ws = realpathSync(s.workspace)
    const sid = String((await newSession(s, { workspace: ws })).session_id)
    const big = Buffer.alloc(500_000, 1)
    writeFileSync(join(ws, 'p.PNG'), big)
    writeFileSync(join(ws, 'd.pdf'), '%PDF-1.4')
    writeFileSync(join(ws, 'a.mp3'), 'ID3')
    writeFileSync(join(ws, 'v.webm'), 'x')
    writeFileSync(join(ws, 'i.svg'), '<svg/>')
    writeFileSync(join(ws, 'page.html'), '<p>hi</p>')
    writeFileSync(join(ws, 'n.md'), '# hi')
    writeFileSync(join(ws, 'blob.bin'), Buffer.from([0x68, 0, 0xff]))
    writeFileSync(join(ws, 't.txt'), 'plain\n')
    writeFileSync(join(ws, 'rows.csv'), `name,note\r\n"Ada","said ""hi"", twice"\r\n\r\n${Array.from({ length: 600 }, (_, i) => `r${String(i)},x`).join('\n')}\n`)
    const read = async (path: string) => {
      const res = await s.get(`/api/file?session_id=${sid}&path=${path}`)
      expect(res.status).toBe(200)
      return json(res)
    }
    expect(await read('p.PNG')).toEqual({ source: 'workspace', path: 'p.PNG', size: 500_000, preview: 'image', mime: 'image/png', preview_too_large: false, download_allowed: true, open_allowed: true })
    expect(await read('d.pdf')).toMatchObject({ preview: 'pdf', mime: 'application/pdf' })
    expect(await read('a.mp3')).toMatchObject({ preview: 'audio' })
    expect(await read('v.webm')).toMatchObject({ preview: 'video' })
    expect(await read('i.svg')).toMatchObject({ preview: 'image' })
    expect(await read('page.html')).toMatchObject({ preview: 'html', content: '<p>hi</p>' })
    expect(await read('n.md')).toMatchObject({ preview: 'markdown', content: '# hi' })
    expect(await read('t.txt')).toMatchObject({ preview: 'text', content: 'plain\n', lines: 1 })
    const blob = await read('blob.bin')
    expect(blob).toMatchObject({ preview: 'binary', binary: true, size: 3 })
    expect(blob.content).toBeUndefined()
    expect(blob.lines).toBeUndefined()
    const csv = await read('rows.csv')
    expect(csv).toMatchObject({ preview: 'csv', table_truncated: true })
    const rows = csv.table as string[][]
    expect(rows.slice(0, 3)).toEqual([['name', 'note'], ['Ada', 'said "hi", twice'], ['r0', 'x']])
    expect(rows).toHaveLength(500)
  })

  it('file reads preview Office documents as text and refuse a hostile archive (TAL-262)', async () => {
    const ws = realpathSync(s.workspace)
    const sid = String((await newSession(s, { workspace: ws })).session_id)
    writeFileSync(join(ws, 'plan.docx'), await docx('Goals', 'Ship it'))
    writeFileSync(join(ws, 'table.docx'), await docxPackage(`<w:tbl/>${BLANK_SECTION}`))
    writeFileSync(join(ws, 'budget.xlsx'), await xlsx([{ name: 'Q1', rows: Array.from({ length: 501 }, (_, i) => ({ A1: { v: String(i) } })) }]))
    writeFileSync(join(ws, 'deck.pptx'), await pptx([['Hello']]))
    writeFileSync(join(ws, 'bomb.docx'), await docxPackage(BLANK_SECTION, [['zeros.bin', Buffer.alloc(300_000)]]))
    const read = async (path: string) => {
      const res = await s.get(`/api/file?session_id=${sid}&path=${path}`)
      return { status: res.status, body: await json(res) }
    }
    expect(await read('plan.docx')).toMatchObject({ status: 200, body: { source: 'workspace', preview: 'document', office_format: 'docx', content: 'Goals\nShip it', editable: true } })
    expect((await read('plan.docx')).body.edit_blocked_reason).toBeUndefined()
    expect(await read('table.docx')).toMatchObject({ status: 200, body: { preview: 'document', editable: false, edit_blocked_reason: 'docx contains unsupported structures' } })
    expect(await read('budget.xlsx')).toMatchObject({ status: 200, body: { preview: 'document', office_format: 'xlsx', editable: false, edit_blocked_reason: 'xlsx preview is read-only', truncated: true } })
    expect(await read('deck.pptx')).toMatchObject({ status: 200, body: { preview: 'document', office_format: 'pptx', content: 'Slide 1\nHello', editable: false } })
    expect(await read('bomb.docx')).toEqual({ status: 400, body: { error: 'Office preview exceeds safe archive limits' } })
  })

  it('office-save writes an editable .docx and leaves the file untouched on every refusal (TAL-262)', async () => {
    const ws = realpathSync(s.workspace)
    const sid = String((await newSession(s, { workspace: ws })).session_id)
    const files: Record<string, Buffer> = {
      'edit.docx': await docx('Before'),
      'table.docx': await docxPackage(`<w:tbl/>${BLANK_SECTION}`),
      'sheet.xlsx': await xlsx([{ name: 'S', rows: [] }]),
      'deck.pptx': await pptx([['x']]),
      'notes.txt': Buffer.from('plain'),
    }
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(ws, name), bytes)
    mkdirSync(join(ws, 'folder.docx'))
    symlinkSync(join(ws, 'edit.docx'), join(ws, 'link.docx'))
    const save = async (path: string, content = 'After', session = sid) => {
      const res = await post(s, '/api/file/office-save', { session_id: session, path, content })
      return { status: res.status, body: await json(res) }
    }
    const refusals: [string, number, string, string?][] = [
      ['edit.docx', 404, 'Session not found', 'deadbeef0000'],
      ['missing.docx', 404, 'File not found'],
      ['link.docx', 400, 'Cannot save to a symlinked entry'],
      ['folder.docx', 400, 'Cannot save: path is a directory'],
      ['notes.txt', 400, 'Office save is only available for .docx, .xlsx, and .pptx files'],
      ['sheet.xlsx', 400, 'xlsx is preview-only'],
      ['deck.pptx', 400, 'pptx is preview-only'],
      ['table.docx', 400, 'docx contains unsupported structures'],
    ]
    for (const [path, status, error, session] of refusals) expect(await save(path, 'After', session), path).toEqual({ status, body: { error } })
    expect(await save('edit.docx', 'x'.repeat(120_001))).toEqual({ status: 400, body: { error: 'DOCX content exceeds the editable size limit' } })
    const remote = vi.spyOn(s.deps.workspaces, 'profileSupportsLocalIo').mockReturnValue(false)
    try { expect((await save('edit.docx')).status).toBe(400) } finally { remote.mockRestore() }
    let release!: () => void
    const held = s.deps.git.holdWorkspace(ws, () => new Promise<void>((resolve) => { release = resolve }))
    try { expect((await save('edit.docx')).status).toBe(409) } finally { release(); await held }
    for (const [name, bytes] of Object.entries(files)) expect(readFileSync(join(ws, name)).equals(bytes), name).toBe(true)

    const saved = await save('edit.docx', 'After\n\nMore')
    expect(saved).toMatchObject({ status: 200, body: { ok: true, path: 'edit.docx', preview: 'document', office_format: 'docx', content: 'After\n\nMore', editable: true } })
    expect(saved.body.size).toBe(readFileSync(join(ws, 'edit.docx')).length)
    expect((await json(await s.get(`/api/file?session_id=${sid}&path=edit.docx`))).content).toBe('After\n\nMore')
  })

  it('file operations keep the Python validation contract: require(), Office guard, listing timestamps, launcher errors', async () => {
    const ws = realpathSync(s.workspace)
    const sid = String((await newSession(s, { workspace: ws })).session_id)
    // `require()` rejects empty strings and names every missing field.
    let res = await post(s, '/api/file/create', { session_id: sid, path: '' })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Missing required field(s): path')
    res = await post(s, '/api/file/rename', { session_id: '', path: 'x', new_name: '' })
    expect((await json(res)).error).toBe('Missing required field(s): session_id, new_name')
    res = await post(s, '/api/file/move', { session_id: sid, path: 'x' })
    expect((await json(res)).error).toBe('Missing required field(s): dest_dir')
    // `recursive` is truthy-checked like `body.get("recursive")`.
    mkdirSync(join(ws, 'rdir'))
    expect((await post(s, '/api/file/delete', { session_id: sid, path: 'rdir', recursive: 1 })).status).toBe(200)
    // Office documents are refused by the text save, which points at their own save (TAL-262).
    writeFileSync(join(ws, 'doc.docx'), 'PK\u0003\u0004binary')
    res = await post(s, '/api/file/save', { session_id: sid, path: 'doc.docx', content: 'x' })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Use /api/file/office-save for Office documents')
    expect(readFileSync(join(ws, 'doc.docx'), 'utf8')).toBe('PK\u0003\u0004binary')
    // Listing timestamps are decimal strings.
    const listing = await json(await s.get(`/api/list?session_id=${sid}`))
    const doc = (listing.entries as Json[]).find((e) => e.name === 'doc.docx')
    expect(typeof doc?.mtime_ns).toBe('string')
    // A NUL byte in a path is invalid input, not a lookup miss.
    expect((await post(s, '/api/file/create', { session_id: sid, path: 'a\u0000b' })).status).toBe(400)
    // A workspace the trust policy rejects makes the listing a 404 with the policy text (Python `_handle_list`).
    const stray = tempDir('talaria-stray-')
    const strayed = (await s.deps.sessionStore.get(sid))
    strayed.workspace = stray
    await s.deps.sessionStore.save(strayed)
    res = await s.get(`/api/list?session_id=${sid}`)
    expect(res.status).toBe(404)
    expect(String((await json(res)).error)).toContain(stray)
    rmSync(stray, { recursive: true, force: true })
    strayed.workspace = ws
    await s.deps.sessionStore.save(strayed)
  })
})

describe('a truncate that discards more than one user turn waits for confirmation (TAL-929)', () => {
  let s: TestServer
  beforeAll(async () => {
    s = await bootTestServer()
    // The Agent's state.db, as every profile it has run in has one.
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.close()
  })
  afterAll(() => s.close())
  it.each([true, false])('returns the cut image when available (%s)', async (available) => {
    const sid = String((await newSession(s)).session_id)
    const dir = join(s.deps.blobs.attachmentRoot(), sid)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'edit.png')
    if (available) writeFileSync(path, 'image bytes')
    const image = { path, filename: 'edit.png', mime: 'image/png', is_image: true }
    await writeMessages(s, sid, [{ role: 'user', content: 'Edit this', attachments: [image] }])

    const response = await post(s, '/api/session/truncate', { session_id: sid, keep_count: 0, confirm_deep_truncate: false })
    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject(available
      ? { ok: true, last_user_attachments: [{ ...image, kind: 'image' }] }
      : { ok: true, last_user_attachments: [], dropped_attachment_count: 1 })
  })

  // TAL-2952: Regenerate resends the cut turn's prompt as Retry derives it, so the App never searches its transcript.
  it('names the user text of the turn a cut lands in, files and all, rows after its prompt', async () => {
    const sid = String((await newSession(s)).session_id)
    const stored = '[Workspace::v1: /tmp/ws]\nSummarize the logs\n\n[Attached files: /tmp/notes.txt]'
    const file = { filename: 'notes.txt', path: '/tmp/notes.txt', mime: 'text/plain' }
    await writeMessages(s, sid, [
      { role: 'user', content: 'first' }, { role: 'assistant', content: 'one' },
      { role: 'user', content: stored, attachments: [file] },
      { role: 'assistant', content: 'Reading the logs.' }, { role: 'assistant', content: 'Here is the summary.' },
    ])

    const response = await post(s, '/api/session/truncate', { session_id: sid, keep_count: 4, confirm_deep_truncate: true })
    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject({ ok: true, last_user_text: stored })
  })

  it.each(['duplicate', 'branch'])('restores a usable attachment in a %s chat', async (action) => {
    const source = String((await newSession(s)).session_id)
    const dir = join(s.deps.blobs.attachmentRoot(), source)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'image.png')
    writeFileSync(path, 'attachment bytes')
    await writeMessages(s, source, [{ role: 'user', content: 'Edit this', attachments: [{ path, filename: 'image.png', mime: 'image/png' }] }])
    const copy = await json(await post(s, `/api/session/${action}`, { session_id: source }))
    const sid = String(action === 'duplicate' ? (copy.session as Json).session_id : copy.session_id)

    const edited = await json(await post(s, '/api/session/truncate', { session_id: sid, keep_count: 0, confirm_deep_truncate: false }))
    expect(edited).toMatchObject({ ok: true, dropped_attachment_count: 0, last_user_attachments: [{ filename: 'image.png' }] })
    const restored = (edited.last_user_attachments as Json[])[0]!
    const query = new URLSearchParams({ session_id: sid, path: String(restored.path) })
    const download = await s.get(`/api/file/raw?${query.toString()}`)
    expect(await download.text()).toBe('attachment bytes')
  })

  // Eight stored rows, seven shown: the tool result folds into its turn's scene. Six are later than the first.
  const threeTurns = (): Json[] => [
    { role: 'user', content: 'u1', timestamp: 100 }, { role: 'assistant', content: 'a1', timestamp: 101 },
    { role: 'user', content: 'u2', timestamp: 102 }, { role: 'assistant', content: '', tool_calls: [{ id: 't', name: 'read_file' }], timestamp: 103 },
    { role: 'tool', tool_call_id: 't', content: 'x', timestamp: 104 }, { role: 'assistant', content: 'a2', timestamp: 105 },
    { role: 'user', content: 'u3', timestamp: 106 }, { role: 'assistant', content: 'a3', timestamp: 107 },
  ]
  const seed = async (): Promise<string> => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = threeTurns()
    session.context_messages = threeTurns()
    await s.deps.sessionStore.save(session)
    return sid
  }

  it('refuses a cut at the first of three user turns without the flag and changes nothing', async () => {
    const sid = await seed()
    const file = join(s.state, 'sessions', `${sid}.json`)
    const before = readFileSync(file, 'utf8')
    const stored = (await s.deps.sessionStore.get(sid))
    const boundaries = { watermark: stored.truncation_watermark, boundary: stored.truncation_boundary }
    const res = await post(s, '/api/session/truncate', { session_id: sid, keep_count: 0, confirm_deep_truncate: false })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: false, confirm_required: true, discard_user_turns: 3, discard_messages: 6, confirm_token: expect.stringMatching(/^[0-9a-f]{32}$/) as unknown })
    expect(readFileSync(file, 'utf8')).toBe(before)
    const after = (await s.deps.sessionStore.get(sid))
    expect(after.messages).toHaveLength(8)
    expect(after.context_messages).toHaveLength(8)
    expect({ watermark: after.truncation_watermark, boundary: after.truncation_boundary }).toEqual(boundaries)
  })

  it('cuts with the token of the rows it confirmed, and cuts one turn or less without one', async () => {
    let sid = await seed()
    const held = await json(await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2, confirm_deep_truncate: false }))
    // The flag alone, or a token for other rows, confirms nothing.
    for (const body of [{ confirm_deep_truncate: true }, { confirm_deep_truncate: true, confirm_token: 'stale' }, { confirm_deep_truncate: false, confirm_token: held.confirm_token }]) {
      expect(await json(await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2, ...body }))).toEqual(held)
    }
    let res = await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2, confirm_deep_truncate: true, confirm_token: held.confirm_token })
    expect(((await json(res)).session as Json).messages).toHaveLength(2)
    sid = await seed()
    res = await post(s, '/api/session/truncate', { session_id: sid, keep_count: 6, confirm_deep_truncate: false })
    expect(((await json(res)).session as Json).messages).toHaveLength(6)
    sid = await seed()
    res = await post(s, '/api/session/truncate', { session_id: sid, keep_count: 3, confirm_deep_truncate: false })
    expect(((await json(res)).session as Json).messages).toHaveLength(3)
  })

  it('asks again when a turn arrives between the question and the confirmation', async () => {
    const sid = await seed()
    const held = await json(await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2, confirm_deep_truncate: false }))
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [...threeTurns(), { role: 'user', content: 'u4', timestamp: 108 }, { role: 'assistant', content: 'a4', timestamp: 109 }]
    await s.deps.sessionStore.save(session)
    const again = await json(await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2, confirm_deep_truncate: true, confirm_token: held.confirm_token }))
    expect(again).toMatchObject({ ok: false, confirm_required: true, discard_user_turns: 3, discard_messages: 6 })
    expect(again.confirm_token).not.toBe(held.confirm_token)
    expect((await s.deps.sessionStore.get(sid)).messages).toHaveLength(10)
  })

  it('counts the turns a CLI continuation added in state.db, which the detail shows', async () => {
    const sid = String((await newSession(s)).session_id)
    const rows: [string, string, number][] = [['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'u2', 102], ['assistant', 'a2', 103], ['user', 'u3', 104], ['assistant', 'a3', 105]]
    await writeMessages(s, sid, rows.slice(0, 2).map(([role, content, timestamp]) => ({ role, content, timestamp })))
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'cli', 100)
    for (const [role, content, ts] of rows) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
    db.close()
    const shown = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
    expect(shown.map((m) => m.content)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3'])
    expect(await json(await post(s, '/api/session/truncate', { session_id: sid, keep_count: 0, confirm_deep_truncate: false }))).toMatchObject({ ok: false, confirm_required: true, discard_user_turns: 3, discard_messages: 5 })
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
    expect(served.map((m) => m.content)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3'])
  })

  it('keeps a CLI row committed during the confirmed cut, which its count never saw', async () => {
    const sid = String((await newSession(s)).session_id)
    const rows: [string, string, number][] = [['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'u2', 102], ['assistant', 'a2', 103], ['user', 'u3', 104], ['assistant', 'a3', 105]]
    await writeMessages(s, sid, rows.slice(0, 2).map(([role, content, timestamp]) => ({ role, content, timestamp })))
    const dbPath = join(s.state, 'state.db')
    const insert = (role: string, content: string, ts: number): void => {
      const db = openStateDb(dbPath)
      db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
      db.close()
    }
    const db = openStateDb(dbPath)
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'cli', 100)
    db.close()
    for (const [role, content, ts] of rows) insert(role, content, ts)
    const held = await json(await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2, confirm_deep_truncate: false }))
    // The CLI commits a turn just after the confirmed request first reads state.db.
    const sessions = s.deps.sessions
    const read = sessions.stateDbRead.bind(sessions)
    const spy = vi.spyOn(sessions, 'stateDbRead').mockImplementationOnce(async (session) => { const result = await read(session); insert('user', 'from the CLI meanwhile', 200); return result })
    try {
      expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2, confirm_deep_truncate: true, confirm_token: held.confirm_token })).status).toBe(200)
    } finally { spy.mockRestore() }
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
    expect(served.map((m) => m.content)).toEqual(['u1', 'a1', 'from the CLI meanwhile'])
  })

  it.each([['no model history', false], ['its own model history', true]])('keeps the state.db turns before a cut inside the continuation, with %s', async (_name, withContext) => {
    const sid = String((await newSession(s)).session_id)
    const rows: [string, string, number][] = [['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'u2', 102], ['assistant', 'a2', 103], ['user', 'u3', 104], ['assistant', 'a3', 105]]
    const local = rows.slice(0, 2).map(([role, content, timestamp]) => ({ role, content, timestamp }))
    await writeMessages(s, sid, local)
    if (withContext) {
      const stored = (await s.deps.sessionStore.get(sid))
      stored.context_messages = local.map((m) => ({ ...m }))
      await s.deps.sessionStore.save(stored)
    }
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'cli', 100)
    for (const [role, content, ts] of rows) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
    db.close()
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 4, confirm_deep_truncate: false })).status).toBe(200)
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
    expect(served.map((m) => m.content)).toEqual(['u1', 'a1', 'u2', 'a2'])
    expect((await s.deps.sessions.readModelContext((await s.deps.sessionStore.get(sid)))).map((m) => m.content)).toEqual(['u1', 'a1', 'u2', 'a2'])
  })

  it('cuts at once for a released App, which asks on the device and sends no confirm_deep_truncate', async () => {
    const sid = await seed()
    const res = await json(await post(s, '/api/session/truncate', { session_id: sid, keep_count: 0 }))
    expect(res.ok).toBe(true)
    expect((res.session as Json).messages).toEqual([])
  })

  it('refuses a held cut when state.db cannot be read, whether or not the session recorded rows from it', async () => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'u1', timestamp: 100 }, { role: 'assistant', content: 'a1', timestamp: 101 }])
    // No turn recorded state.db rows for it (state_db_seen_id stays null), and state.db is briefly away.
    expect((await s.deps.sessionStore.get(sid)).state_db_seen_id ?? null).toBeNull()
    const dbPath = join(s.state, 'state.db')
    renameSync(dbPath, `${dbPath}.away`)
    try {
      const res = await post(s, '/api/session/truncate', { session_id: sid, keep_count: 0, confirm_deep_truncate: false })
      expect(res.status).toBe(503)
      expect((await s.deps.sessionStore.get(sid)).messages).toHaveLength(2)
    } finally { renameSync(`${dbPath}.away`, dbPath) }
  })

  it('tells clients this server holds a deep cut', async () => {
    const sid = await seed()
    expect(((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).confirms_deep_truncate).toBe(true)
  })
})

describe('truncation keeps deleted state.db turns deleted (TAL-504)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('serves and sends only the kept turns after a truncate of a CLI-continued session', async () => {
    const sid = String((await newSession(s)).session_id)
    const rows: [string, string, number][] = [['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'u2', 102], ['assistant', 'a2', 103], ['user', 'u3', 104], ['assistant', 'a3', 105]]
    await writeMessages(s, sid, rows.map(([role, content, timestamp]) => ({ role, content, timestamp })))
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'cli', 100)
    for (const [role, content, ts] of rows) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
    db.close()
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2 })).status).toBe(200)
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
    expect(served.map((m) => m.content)).toEqual(['u1', 'a1'])
    expect((await s.deps.sessions.readModelContext((await s.deps.sessionStore.get(sid)))).map((m) => m.content)).toEqual(['u1', 'a1'])
  })

  it('does not carry the cut to a duplicate, whose state.db has no deleted suffix', async () => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'u1', timestamp: 100 }, { role: 'assistant', content: 'a1', timestamp: 101 }, { role: 'user', content: 'u2', timestamp: 102 }])
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2 })).status).toBe(200)
    const copy = String(((await json(await post(s, '/api/session/duplicate', { session_id: sid }))).session as Json).session_id)
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(copy, 'cli', 100)
    for (const [role, content, ts] of [['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'from the CLI', 200], ['assistant', 'CLI answer', 201]] as const) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(copy, role, content, ts)
    db.close()
    const served = ((await json(await s.get(`/api/session?session_id=${copy}&messages=1`))).session as Json).messages as Json[]
    expect(served.map((m) => m.content)).toEqual(['u1', 'a1', 'from the CLI', 'CLI answer'])
  })
})

describe('a CLI turn committed after a cut shows on an id-less state.db (TAL-998)', () => {
  let s: TestServer
  let clock = 150
  beforeAll(async () => { s = await bootTestServer({ now: () => clock }) })
  afterAll(() => s.close())

  type Row = [string, string, number]
  async function idlessSession(rows: Row[]): Promise<{ sid: string, insert: (list: Row[]) => void }> {
    clock = 150
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, rows.map(([role, content, timestamp]) => ({ role, content, timestamp })))
    const insert = (list: Row[]): void => {
      const db = openStateDb(join(s.state, 'state.db'))
      db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
      for (const [role, content, ts] of list) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
      db.close()
    }
    insert(rows)
    return { sid, insert }
  }
  const served = async (sid: string): Promise<unknown[]> => (((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]).map((m) => m.content)
  const model = async (sid: string): Promise<unknown[]> => (await s.deps.sessions.readModelContext((await s.deps.sessionStore.get(sid)))).map((m) => m.content)

  it('serves a CLI row committed after a cut at 0 and sends it to the model', async () => {
    const { sid, insert } = await idlessSession([['user', 'u1', 100], ['assistant', 'a1', 101]])
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 0 })).status).toBe(200)
    insert([['user', 'from the CLI afterwards', 200]])
    expect(await served(sid)).toEqual(['from the CLI afterwards'])
    expect(await model(sid)).toEqual(['from the CLI afterwards'])
  })

  it('serves a CLI row committed after a cut that kept two rows, without a new Web turn', async () => {
    const { sid, insert } = await idlessSession([['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'u2', 102], ['assistant', 'a2', 103]])
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2 })).status).toBe(200)
    insert([['user', 'from the CLI afterwards', 200]])
    expect(await served(sid)).toEqual(['u1', 'a1', 'from the CLI afterwards'])
    expect(await model(sid)).toEqual(['u1', 'a1', 'from the CLI afterwards'])
  })

  it.each([
    ['truncate', { keep_count: 2 }, ['u1', 'a1']],
    ['undo', {}, ['u1', 'a1']],
    ['retry', {}, ['u1', 'a1']],
    ['clear', {}, []],
  ] as const)('keeps the deleted suffix and rows stamped before the cut hidden after %s', async (path, body, kept) => {
    const { sid, insert } = await idlessSession([['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'u2', 102], ['assistant', 'a2', 103]])
    expect((await post(s, `/api/session/${path}`, { session_id: sid, ...body })).status).toBe(200)
    expect((await s.deps.sessionStore.get(sid)).truncation_cut_at).toBe(150)
    insert([['user', 'stamped at the cut', 150], ['user', 'from the CLI afterwards', 200]])
    expect(await served(sid)).toEqual([...kept, 'from the CLI afterwards'])
    expect(await model(sid)).toEqual([...kept, 'from the CLI afterwards'])
  })

  it('merges a session cut before truncation_cut_at existed exactly as before', async () => {
    const { sid, insert } = await idlessSession([['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'u2', 102], ['assistant', 'a2', 103]])
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2 })).status).toBe(200)
    const stored = await s.deps.sessionStore.get(sid)
    stored.truncation_cut_at = null
    await s.deps.sessionStore.save(stored)
    insert([['user', 'from the CLI afterwards', 200]])
    expect(await served(sid)).toEqual(['u1', 'a1'])
  })

  it('ignores the cut time after an older release saves the session', async () => {
    const { sid, insert } = await idlessSession([['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'u2', 102], ['assistant', 'a2', 103]])
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2 })).status).toBe(200)
    insert([['user', 'from the CLI afterwards', 200]])
    expect(await served(sid)).toEqual(['u1', 'a1', 'from the CLI afterwards'])
    // A Stable truncate at keep 2 cuts the CLI row, changes no field this version reads, and keeps the unknown cut time.
    const path = join(s.state, 'sessions', `${sid}.json`)
    const doc = JSON.parse(readFileSync(path, 'utf8')) as Json
    doc.updated_at = Number(doc.updated_at) + 60
    writeFileSync(path, JSON.stringify(doc))
    s.deps.sessionStore.sessions.delete(sid)
    expect(await served(sid)).toEqual(['u1', 'a1'])
    expect(await model(sid)).toEqual(['u1', 'a1'])
    // A later save by this version does not make the stale cut time valid again.
    clock = 300
    expect((await post(s, '/api/session/rename', { session_id: sid, title: 'renamed' })).status).toBe(200)
    expect(await served(sid)).toEqual(['u1', 'a1'])
  })
})

describe('state.db rows past the last read merge by row id (TAL-493)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
  })
  afterAll(() => s.close())

  type Row = [string, string, number, string?]
  const rows = (list: Row[]): Json[] => list.map(([role, content, timestamp]) => ({ role, content, timestamp }))
  /** Commits rows to the Agent's state.db for `sid`, as a CLI or gateway writer would, and returns their uids. */
  function commit(sid: string, list: Row[]): string[] {
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, reasoning TEXT, message_uid TEXT)')
    db.prepare('INSERT OR IGNORE INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'cli', 100)
    const uids = list.map(([role, content, ts, reasoning]) => {
      const uid = randomUUID()
      db.prepare('INSERT INTO messages (session_id, role, content, timestamp, reasoning, message_uid) VALUES (?, ?, ?, ?, ?, ?)').run(sid, role, content, ts, reasoning ?? null, uid)
      return uid
    })
    db.close()
    return uids
  }
  type Emit = (frame: { event: string; data: Json }) => void
  /** Commits rows of the running turn as its Agent does: it names them in a `turn_rows` frame and returns them with their uids. */
  function own(sid: string, emit: Emit, list: Row[]): Json[] {
    const uids = commit(sid, list)
    emit({ event: 'turn_rows', data: { message_uids: uids } })
    return list.map(([role, content], i) => ({ role, content, message_uid: uids[i] }))
  }
  function maxId(sid: string): number {
    const db = openStateDb(join(s.state, 'state.db'))
    try { return (db.prepare('SELECT MAX(id) AS id FROM messages WHERE session_id = ?').get(sid) as { id: number }).id } finally { db.close() }
  }
  async function served(sid: string): Promise<unknown[]> {
    return (((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]).map((m) => m.content)
  }
  const sent = async (sid: string): Promise<unknown[]> => (await s.deps.sessions.readModelContext((await s.deps.sessionStore.get(sid)))).map((m) => m.content)
  async function seeded(list: Row[]): Promise<string> {
    const sid = String((await newSession(s)).session_id)
    const uids = commit(sid, list)
    await writeMessages(s, sid, rows(list).map((m, i) => ({ ...m, message_uid: uids[i] })))
    return sid
  }
  const FOUR: Row[] = [['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'u2', 102], ['assistant', 'a2', 103]]

  it.each(['existing', 'replaced', 'failed-replaced'])('keeps numeric-only absorbed rows represented after an empty starting read with %s database (TAL-1019)', async (mode) => {
    const sidecar = new FakeSidecar()
    const fresh = await bootTestServer({ sidecar, now: () => 1000 })
    const sid = String((await newSession(fresh)).session_id)
    const path = join(fresh.state, 'state.db')
    const db = openStateDb(path)
    try {
      db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
      sidecar.respond('chat.start', (params) => {
        expect(params.conversation_history).toEqual([])
        const insert = db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)')
        const id = Number(insert.run(sid, 'user', 'continue', 200).lastInsertRowid)
        if (mode === 'existing') {
          insert.run(sid, 'user', 'continue', 202)
          insert.run(sid, 'user', 'Unrelated CLI work', 203)
        } else {
          const replacement = openStateDb(`${path}.new`)
          try {
            replacement.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
            replacement.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, 'user', 'Unrelated CLI work', 1200)
          } finally { replacement.close() }
          renameSync(`${path}.new`, path)
          if (mode === 'failed-replaced') throw new SidecarError('sidecar exited', { condition: 'sidecar_unavailable' })
        }
        return { ...completedTurn([
          { role: 'user', content: 'continue', timestamp: 100, message_uid: 'agent-only', _absorbed_row_ids: [id] },
          { role: 'assistant', content: 'Verified the result.', timestamp: 201 },
        ]), agent_session_id: sid }
      })
      const start = await json(await post(fresh, '/api/chat/start', { session_id: sid, message: 'continue' }))
      await fresh.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (frame) => frame.event === 'stream_end')
      const expected = ['continue', ...(mode === 'existing' ? ['continue'] : []), 'Unrelated CLI work', 'Verified the result.']
      for (let reopen = 0; reopen < 2; reopen += 1) {
        fresh.deps.sessionStore.sessions.delete(sid)
        const detail = (await json(await fresh.get(`/api/session?session_id=${sid}`))).session as Json
        const shown = detail.messages as Json[]
        const context = (await fresh.deps.sessions.readModelContext((await fresh.deps.sessionStore.get(sid))))
        if (mode === 'failed-replaced') {
          expect(shown).toHaveLength(3)
          expect(shown[0]?.content).toBe('continue')
          expect(shown[1]?.content).toBe('Unrelated CLI work')
          expect(shown[2]?._error).toBe(true)
          expect(context.filter((m) => m.content === 'Unrelated CLI work')).toHaveLength(1)
        } else {
          expect(shown.map((m) => m.content)).toEqual(expected)
          expect(context.map((m) => m.content)).toEqual(expected)
        }
      }
    } finally { db.close(); await fresh.close() }
  })

  it('a truncate covers the rows it read; a later row stamped before the cut still appears', async () => {
    const sid = await seeded(FOUR)
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2 })).status).toBe(200)
    const covered = maxId(sid)
    commit(sid, [['user', 'late CLI', 100.5], ['assistant', 'late reply', 100.6]])
    expect(await served(sid)).toEqual(['u1', 'a1', 'late CLI', 'late reply'])
    expect((await sent(sid))).toEqual(['u1', 'a1', 'late CLI', 'late reply'])
    expect((await s.deps.sessionStore.get(sid)).state_db_seen_id).toBe(covered)
  })

  it('a truncate before the session has any state.db row still lets its first late row through', async () => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, rows(FOUR))
    commit(sid, [])
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2 })).status).toBe(200)
    commit(sid, [['user', 'first CLI row', 100.5]])
    expect(await served(sid)).toEqual(['u1', 'a1', 'first CLI row'])
    expect((await sent(sid))).toEqual(['u1', 'a1', 'first CLI row'])
    expect((await s.deps.sessionStore.get(sid)).state_db_seen_id).toBe(0)
  })

  it('undo and retry cover the rows they read; a later row stamped before the cut still appears', async () => {
    for (const path of ['/api/session/undo', '/api/session/retry']) {
      const sid = await seeded(FOUR)
      expect((await post(s, path, { session_id: sid })).status, path).toBe(200)
      const covered = maxId(sid)
      expect(await served(sid), path).toEqual(['u1', 'a1'])
      commit(sid, [['user', 'late CLI', 101.5]])
      expect(await served(sid), path).toEqual(['u1', 'a1', 'late CLI'])
      expect((await sent(sid)), path).toEqual(['u1', 'a1', 'late CLI'])
      expect((await s.deps.sessionStore.get(sid)).state_db_seen_id, path).toBe(covered)
    }
  })

  /** The transcript rows as the detail ships them, whose ids clients send back. */
  const detailRows = async (sid: string): Promise<Json[]> => ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
  const idOf = async (sid: string, content: string): Promise<string> => String((await detailRows(sid)).find((m) => m.content === content)!.message_id)
  /** The session as stored, read without the server's cache. */
  const reopened = (sid: string): Promise<unknown[]> => { s.deps.sessionStore.sessions.delete(sid); return served(sid) }

  // TAL-3602: Edit names the user row it reopens, Regenerate the reply it replaces.
  it.each([['Edit', 'u2', ['inserted', 'u1', 'a1']], ['Regenerate', 'a2', ['inserted', 'u1', 'a1', 'u2']]] as const)('%s cuts at the row its message_id names after a row was inserted before it', async (_action, content, kept) => {
    const sid = await seeded(FOUR)
    const message_id = await idOf(sid, content)
    const session = await s.deps.sessionStore.get(sid)
    session.messages = [{ role: 'assistant', content: 'inserted', timestamp: 99 }, ...session.messages]
    await s.deps.sessionStore.save(session)
    const res = await post(s, '/api/session/truncate', { session_id: sid, message_id, confirm_deep_truncate: false })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ ok: true, last_user_text: 'u2' })
    expect(await reopened(sid)).toEqual(kept)
  })

  it('cuts and branches at a CLI row by its message_id', async () => {
    const sid = await seeded(FOUR)
    commit(sid, [['user', 'u3', 104], ['assistant', 'a3', 105]])
    const branch = await json(await post(s, '/api/session/branch', { session_id: sid, message_id: await idOf(sid, 'u3') }))
    expect(await served(String(branch.session_id))).toEqual(['u1', 'a1', 'u2', 'a2', 'u3'])
    expect((await post(s, '/api/session/truncate', { session_id: sid, message_id: await idOf(sid, 'a3') })).status).toBe(200)
    expect(await reopened(sid)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3'])
  })

  it.each([
    ['an id the chat does not hold', () => ({ message_id: 'gone' }), 'message_not_found'],
    ['a keep_count that disagrees with the id', (id: string) => ({ message_id: id, keep_count: 1 }), 'message_position_mismatch'],
  ] as const)('refuses %s and changes nothing', async (_name, target, code) => {
    const sid = await seeded(FOUR)
    const body = { session_id: sid, ...target(await idOf(sid, 'u2')) }
    const updatedAt = (await s.deps.sessionStore.get(sid)).updated_at
    const refusals = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/history-target-refusals.json', import.meta.url), 'utf8')) as Record<string, unknown>
    for (const path of ['truncate', 'branch']) {
      const res = await post(s, `/api/session/${path}`, body)
      expect(res.status, path).toBe(409)
      expect(await json(res), path).toEqual(refusals[code])
    }
    // Not even the time of its last change, which orders the chat list.
    expect((await s.deps.sessionStore.get(sid)).updated_at).toBe(updatedAt)
    expect(await reopened(sid)).toEqual(['u1', 'a1', 'u2', 'a2'])
    // Both naming one row is the same cut.
    expect((await post(s, '/api/session/truncate', { session_id: sid, message_id: await idOf(sid, 'u2'), keep_count: 2 })).status).toBe(200)
    expect(await reopened(sid)).toEqual(['u1', 'a1'])
  })

  // TAL-3602: the last exchange can be one the Agent recorded from the CLI.
  it.each(['undo', 'retry'])('%s removes only the last CLI exchange, also after a reload', async (action) => {
    const sid = await seeded(FOUR.slice(0, 2))
    commit(sid, [['user', 'cli 1', 104], ['assistant', 'cli answer 1', 105], ['user', 'cli 2', 106], ['assistant', 'cli answer 2', 107]])
    const kept = ['u1', 'a1', 'cli 1', 'cli answer 1']
    const res = await post(s, `/api/session/${action}`, { session_id: sid })
    expect(await json(res)).toMatchObject({ ok: true, removed_count: 2, ...(action === 'retry' ? { last_user_prompt: 'cli 2' } : { removed_preview: 'cli 2' }) })
    expect(await reopened(sid)).toEqual(kept)
    expect(await sent(sid)).toEqual(kept)
    // The next ones remove the first CLI exchange, then the Web exchange.
    expect(await json(await post(s, `/api/session/${action}`, { session_id: sid }))).toMatchObject({ ok: true, removed_count: 2 })
    expect(await reopened(sid)).toEqual(['u1', 'a1'])
    expect(await json(await post(s, `/api/session/${action}`, { session_id: sid }))).toMatchObject({ ok: true, removed_count: 2 })
    expect(await reopened(sid)).toEqual([])
  })

  // TAL-3602
  it('duplicates every visible row in order, each under a new id', async () => {
    const sid = await seeded(FOUR)
    commit(sid, [['user', 'cli 1', 104], ['assistant', 'cli answer 1', 105]])
    const source = await detailRows(sid)
    const copy = String(((await json(await post(s, '/api/session/duplicate', { session_id: sid }))).session as Json).session_id)
    for (const reload of [false, true]) {
      if (reload) s.deps.sessionStore.sessions.delete(copy)
      const rows = await detailRows(copy)
      expect(rows.map((m) => [m.role, m.content])).toEqual(source.map((m) => [m.role, m.content]))
      expect(new Set([...source, ...rows].map((m) => m.message_id)).size).toBe(12)
    }
    expect(await sent(copy)).toEqual(['u1', 'a1', 'u2', 'a2', 'cli 1', 'cli answer 1'])
    // The source keeps its ids.
    expect(await detailRows(sid)).toEqual(source)
  })

  it.each(['undo', 'retry', 'duplicate'])('refuses %s when the state.db read fails, since the last exchange can be in it', async (action) => {
    const sid = await seeded(FOUR)
    const read = vi.spyOn(s.deps.sessions, 'stateDbRead').mockResolvedValueOnce({ rows: [], idCapable: false, ok: false, reason: 'state.db is busy', generation: null })
    try { expect((await post(s, `/api/session/${action}`, { session_id: sid })).status).toBe(503) } finally { read.mockRestore() }
    expect(await reopened(sid)).toEqual(['u1', 'a1', 'u2', 'a2'])
  })

  it('a clear covers every row it read; a row committed after it appears', async () => {
    const sid = await seeded(FOUR)
    expect((await post(s, '/api/session/clear', { session_id: sid })).status).toBe(200)
    const covered = maxId(sid)
    expect(await served(sid)).toEqual([])
    commit(sid, [['user', 'after clear', 50]])
    expect(await served(sid)).toEqual(['after clear'])
    expect((await sent(sid))).toEqual(['after clear'])
    expect((await s.deps.sessionStore.get(sid)).state_db_seen_id).toBe(covered)
  })

  it('a turn in a compressed chat without a marker keeps a late row its context never held (TAL-3604)', async () => {
    const sid = await seeded(FOUR)
    const session = await s.deps.sessionStore.get(sid)
    session.context_messages = rows([['user', '[CONTEXT COMPACTION] u1 and a1', 103]])
    await s.deps.sessionStore.save(session)
    commit(sid, [['user', 'late CLI', 50], ['assistant', 'late reply', 51]])
    const shown = await served(sid)
    expect(shown).toEqual(['u1', 'a1', 'u2', 'a2', 'late CLI', 'late reply'])
    await turn(sid, 'next')
    expect(await reopened(sid)).toEqual([...shown, 'next', 'next answered'])
  })

  it('manual compression covers the rows it read; a later row stamped before the boundary still appears', async () => {
    compresses()
    const sid = await seeded(FOUR)
    expect((await post(s, '/api/session/compress', { session_id: sid })).status).toBe(200)
    const covered = maxId(sid)
    expect(await served(sid)).toEqual(['u1', 'a1', 'u2', 'a2', 'Compressed'])
    commit(sid, [['user', 'late CLI', 102.5]])
    expect(await served(sid)).toEqual(['u1', 'a1', 'u2', 'a2', 'Compressed', 'late CLI'])
    expect((await sent(sid))).toEqual(['u1', 'a2', 'late CLI'])
    expect((await s.deps.sessionStore.get(sid)).state_db_seen_id).toBe(covered)
  })

  /** The sidecar's answer to a manual compression that keeps the first and last model rows. */
  function compresses(): void {
    sidecar.respond('runtime.ensure_current', () => ({ current: true as const, agent_revision: null }))
    sidecar.respond('chat.compress', (params) => {
      const history = params.conversation_history
      return { status: 'compressed', messages: [history[0]!, history.at(-1)!], before_tokens: 400, after_tokens: 120, message: null, agent_session_id: params.session_id, commit_token: null, summary: { noop: false, headline: 'Compressed', token_line: '', note: null } }
    })
  }

  it('shows a late row older than the newest local row in a chat without a marker, before and after a compression (TAL-3604)', async () => {
    const sid = String((await newSession(s)).session_id)
    // The Agent stamped the rows of the Web turn itself, so its copies match no local timestamp.
    await writeMessages(s, sid, rows([['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'web', 300], ['assistant', 'web reply', 301]]))
    commit(sid, [['user', 'u1', 100], ['assistant', 'a1', 101], ['user', 'web', 299.5], ['assistant', 'web reply', 300.5], ['user', 'late CLI', 200], ['assistant', 'late reply', 201]])
    expect((await s.deps.sessionStore.get(sid)).state_db_seen_id).toBeNull()
    const shown = ['u1', 'a1', 'web', 'web reply', 'late CLI', 'late reply']
    expect(await served(sid)).toEqual(shown)
    expect(await sent(sid)).toEqual(shown)
    compresses()
    expect((await post(s, '/api/session/compress', { session_id: sid })).status).toBe(200)
    expect((await reopened(sid)).filter((c) => c !== 'Compressed')).toEqual(shown)
  })

  /** A Web turn whose Agent writes its own rows to state.db, stamped by the Agent rather than the server. */
  async function turn(sid: string, message: string, result: 'completed' | 'failed' = 'completed', concurrent: Row[] = []): Promise<unknown[]> {
    let history: Json[] = []
    sidecar.respond('chat.start', (params, emit) => {
      history = params.conversation_history
      const prompt = own(sid, emit, [['user', message, 200]])
      commit(sid, concurrent)
      const done = completedTurn([...history, ...prompt, ...own(sid, emit, [['assistant', `${message} answered`, 201]])])
      return result === 'completed' ? done : { ...done, failed: true, error: 'provider down' }
    })
    await runTurn(s, sid, message)
    return history.map((m) => m.content)
  }

  it('a settled turn covers the rows it read; a later row stamped before the newest Web row reaches the transcript and the next turn', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'next')
    const settled = await served(sid)
    expect(settled.at(-1)).toBe('next answered')
    commit(sid, [['user', 'late CLI', 150], ['assistant', 'late reply', 151]])
    expect(await served(sid)).toEqual([...settled, 'late CLI', 'late reply'])
    expect((await turn(sid, 'again')).slice(-2)).toEqual(['late CLI', 'late reply'])
    expect((await s.deps.sessionStore.get(sid)).state_db_seen_id).toBe(maxId(sid))
  })

  it('a CLI row committed while a Web turn runs stays in the transcript and reaches the next turn', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    // One row stamped before the settled Web rows, one after them; both commit before the settlement reads state.db.
    await turn(sid, 'second', 'completed', [['user', 'CLI meanwhile', 150], ['assistant', 'CLI later', 4e9]])
    const settled = await served(sid)
    expect(settled.filter((c) => typeof c === 'string' && /^(CLI meanwhile|CLI later|second answered)$/.test(c)).sort()).toEqual(['CLI later', 'CLI meanwhile', 'second answered'])
    expect((await turn(sid, 'third')).filter((c) => c === 'CLI meanwhile' || c === 'CLI later').sort()).toEqual(['CLI later', 'CLI meanwhile'])
  })

  it('a stopped background turn covers the rows its worker commits while unwinding', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    sidecar.respond('process.mark_consumed', () => ({ ok: true }))
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      emit({ event: 'token', data: { text: 'Looking at the backup' } })
      opts.signal?.addEventListener('abort', () => {
        const work = own(sid, emit, [['assistant', 'background work after stop', 300]])
        resolve({ ...completedTurn([...params.conversation_history, { role: 'user', content: str(params.user_message) }, ...work]), status: 'cancelled' })
      })
    }))
    await s.deps.completions.processOne({ process_id: 'proc_bg493', session_id: 'proc_bg493', type: 'completion', command: 'backup', exit_code: 0, output: 'ok', origin_ui_session_id: sid, consumed: false })
    const streamId = str((await s.deps.sessionStore.get(sid)).active_stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    await s.get(`/api/chat/cancel?stream_id=${streamId}`)
    // The worker unwinds after the quiet Stop settled; its settlement is the one under test.
    await s.deps.turns.finished(streamId)
    expect((await served(sid)).filter((c) => c === 'background work after stop')).toEqual([])
    expect((await sent(sid)).filter((c) => c === 'background work after stop')).toEqual([])
  })

  it('falls back to the cut\'s watermark after an older release saves the session without moving a boundary', async () => {
    const sid = await seeded(FOUR)
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 4 })).status).toBe(200)
    commit(sid, [['user', 'u3', 104], ['assistant', 'a3', 105]])
    expect(await served(sid)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3'])
    // A Stable truncate at the same keep_count changes no boundary field; it only saves, keeping the unknown marker.
    const path = join(s.state, 'sessions', `${sid}.json`)
    const doc = JSON.parse(readFileSync(path, 'utf8')) as Json
    doc.updated_at = Number(doc.updated_at) + 60
    writeFileSync(path, JSON.stringify(doc))
    s.deps.sessionStore.sessions.delete(sid)
    expect(await served(sid)).toEqual(['u1', 'a1', 'u2', 'a2'])
    expect((await sent(sid))).toEqual(['u1', 'a1', 'u2', 'a2'])
    // A later save by this version that reads no state.db (a rename) does not make the stale marker valid again.
    expect((await post(s, '/api/session/rename', { session_id: sid, title: 'renamed' })).status).toBe(200)
    expect(await served(sid)).toEqual(['u1', 'a1', 'u2', 'a2'])
    expect((await sent(sid))).toEqual(['u1', 'a1', 'u2', 'a2'])
  })

  it('a truncate that changes nothing locally while state.db is unavailable still hides the suffix it cut', async () => {
    const sid = await seeded(FOUR)
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 4 })).status).toBe(200)
    commit(sid, [['user', 'u3', 104], ['assistant', 'a3', 105]])
    expect(await served(sid)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3'])
    const path = join(s.state, 'state.db')
    renameSync(path, `${path}.away`)
    try {
      expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 4 })).status).toBe(200)
    } finally { renameSync(`${path}.away`, path) }
    expect(await served(sid)).toEqual(['u1', 'a1', 'u2', 'a2'])
    expect((await sent(sid))).toEqual(['u1', 'a1', 'u2', 'a2'])
  })

  function ensureAgentColumns(db: DatabaseSync): void {
    const cols = new Set((db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name))
    if (!cols.has('active')) db.exec('ALTER TABLE messages ADD COLUMN active INTEGER DEFAULT 1')
    if (!cols.has('compacted')) db.exec('ALTER TABLE messages ADD COLUMN compacted INTEGER DEFAULT 0')
    if (!cols.has('tool_call_id')) db.exec('ALTER TABLE messages ADD COLUMN tool_call_id TEXT')
  }

  /**
   * The Agent's in-place compaction: archive every live row (`compacted = 1`; the carried tail, here the tool results,
   * `compacted = 0`) and re-insert each as a copy that keeps its uid, role, timestamp and tool call.
   */
  function compactInPlace(sid: string, rewrite: (content: string) => string, carried: (row: { role: string; tool_call_id: string | null }) => boolean = (row) => row.tool_call_id !== null, { archive = true } = {}): void {
    const db = openStateDb(join(s.state, 'state.db'))
    try {
      ensureAgentColumns(db)
      const live = db.prepare('SELECT id, role, content, timestamp, tool_call_id, message_uid FROM messages WHERE session_id = ? AND (active IS NULL OR active != 0) ORDER BY id').all(sid) as { id: number; role: string; content: string; timestamp: number; tool_call_id: string | null; message_uid: string | null }[]
      if (archive) for (const row of live) db.prepare('UPDATE messages SET active = 0, compacted = ? WHERE id = ?').run(carried(row) ? 0 : 1, row.id)
      for (const row of live) db.prepare('INSERT INTO messages (session_id, role, content, timestamp, tool_call_id, message_uid) VALUES (?, ?, ?, ?, ?, ?)').run(sid, row.role, rewrite(row.content), row.timestamp, row.tool_call_id, row.message_uid)
    } finally { db.close() }
  }

  it('an in-place compaction during a turn adds no rows to the transcript (TAL-709)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1 bulky tool output', 101], ['user', 'u2', 102], ['assistant', 'a2', 103]])
    const db = openStateDb(join(s.state, 'state.db'))
    try {
      ensureAgentColumns(db)
      db.prepare('INSERT INTO messages (session_id, role, content, timestamp, tool_call_id) VALUES (?, ?, ?, ?, ?)').run(sid, 'tool', 'bulky tool result', 150, 'call_1')
    } finally { db.close() }
    await turn(sid, 'status')
    const before = await served(sid)
    sidecar.respond('chat.start', (params, emit) => {
      // A CLI row lands mid-turn, before the compaction copies it.
      const prompt = own(sid, emit, [['user', 'status', 300]])
      commit(sid, [['user', 'CLI meanwhile', 300.5]])
      // The Agent prunes bulky output and re-inserts this turn's prompt with the bytes it sent.
      compactInPlace(sid, (content) => (content === 'a1 bulky tool output' || content === 'bulky tool result' ? '[Duplicate tool output — same content as a more recent call]' : content === 'status' ? '[Workspace::v1: /w]\nstatus' : content))
      return completedTurn([...params.conversation_history, ...prompt, ...own(sid, emit, [['assistant', 'status again answered', 301]])])
    })
    const { frames } = await runTurn(s, sid, 'status')
    const settled = await served(sid)
    expect(settled).toEqual([...before, 'status', 'CLI meanwhile', 'status again answered'])
    expect(((frames.find((f) => f.event === 'done')?.data as Json).session as Json).message_count).toBe(settled.length)
    s.deps.sessionStore.sessions.delete(sid)
    expect(await served(sid)).toEqual(settled)
    // A CLI row committed after the compaction still arrives.
    commit(sid, [['user', 'late CLI', 400]])
    expect((await served(sid)).slice(-2)).toEqual(['status again answered', 'late CLI'])
  })

  it("an in-place compaction adds no rows when the transcript's rows carry the Agent's message uids (TAL-3042)", async () => {
    const sid = String((await newSession(s)).session_id)
    // The Agent returns each turn's rows with their state.db message uid; the Web keeps it on its own rows.
    await writeMessages(s, sid, [
      { role: 'user', content: 'u1', timestamp: 100, message_uid: 'uid-u1', _turn_id: 't1' },
      { role: 'assistant', content: 'a1', timestamp: 101, message_uid: 'uid-a1', _turn_id: 't1' },
    ])
    commit(sid, [['user', 'u1', 100], ['assistant', 'a1', 101]])
    const db = openStateDb(join(s.state, 'state.db'))
    try {
      ensureAgentColumns(db)
      db.prepare("UPDATE messages SET message_uid = 'uid-' || content WHERE session_id = ?").run(sid)
    } finally { db.close() }
    await turn(sid, 'status')
    const before = await served(sid)
    sidecar.respond('chat.start', (_params, emit) => {
      // The compaction carries the live rows forward unchanged, each as a copy with a new uid.
      compactInPlace(sid, (content) => content, () => true)
      const copies = openStateDb(join(s.state, 'state.db'))
      try {
        copies.prepare("UPDATE messages SET message_uid = 'copy-' || id WHERE session_id = ? AND active = 1").run(sid)
        own(sid, emit, [['user', 'again', 300], ['assistant', 'again answered', 301]])
        // The Agent's result is its compacted history: the copies and this turn's rows, each with its uid.
        return completedTurn(copies.prepare('SELECT role, content, timestamp, message_uid FROM messages WHERE session_id = ? AND active = 1 ORDER BY id').all(sid))
      } finally { copies.close() }
    })
    await runTurn(s, sid, 'again')
    // The next turn starts from the compacted context, which holds the copies.
    sidecar.respond('chat.start', (params, emit) => completedTurn([...params.conversation_history, ...own(sid, emit, [['user', 'next', 400], ['assistant', 'next answered', 401]])]))
    await runTurn(s, sid, 'next')
    expect(await served(sid)).toEqual([...before, 'again', 'again answered', 'next', 'next answered'])
  })

  it('a cold-cache prune that copies the history and leaves the originals active adds no rows to the transcript (TAL-2950)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', '', 101], ['user', 'u2', 102], ['assistant', 'a2', 103]])
    const db = openStateDb(join(s.state, 'state.db'))
    try {
      ensureAgentColumns(db)
      db.prepare('INSERT INTO messages (session_id, role, content, timestamp, tool_call_id) VALUES (?, ?, ?, ?, ?)').run(sid, 'tool', 'bulky tool result', 101.5, 'call_1')
    } finally { db.close() }
    await turn(sid, 'status')
    const before = await served(sid)
    sidecar.respond('chat.start', (params, emit) => {
      // The Agent re-inserts the pruned history and archives nothing.
      compactInPlace(sid, (content) => (content === 'bulky tool result' ? '[Duplicate tool output — same content as a more recent call]' : content), undefined, { archive: false })
      const prompt = own(sid, emit, [['user', 'again', 300]])
      commit(sid, [['user', 'CLI meanwhile', 300.5]])
      return completedTurn([...params.conversation_history, ...prompt, ...own(sid, emit, [['assistant', 'again answered', 301]])])
    })
    await runTurn(s, sid, 'again')
    expect(await served(sid)).toEqual([...before, 'again', 'CLI meanwhile', 'again answered'])
    expect((await sent(sid)).filter((c) => c === 'u1')).toEqual(['u1'])
  })

  it('a compaction that carries an attachment prompt forward with its attached-files line and a steer emptied appends neither (TAL-2619)', async () => {
    const sid = String((await newSession(s)).session_id)
    const attachment = { name: 'shot.jpg', path: '/w/shot.jpg', mime: 'image/jpeg' }
    const uids = commit(sid, [['user', 'look at this', 100], ['user', 'and the whole list', 101], ['assistant', 'a1', 102]])
    await writeMessages(s, sid, [
      { role: 'user', content: 'look at this', timestamp: 100, message_uid: uids[0], attachments: [attachment] },
      { role: 'user', content: 'and the whole list', timestamp: 101, message_uid: uids[1] },
      { role: 'assistant', content: 'a1', timestamp: 102, message_uid: uids[2] },
    ])
    await turn(sid, 'status')
    const before = await served(sid)
    sidecar.respond('chat.start', (params, emit) => {
      const prompt = own(sid, emit, [['user', 'redo', 300]])
      commit(sid, [['user', 'CLI meanwhile', 300.5]])
      // The carried tail (`active = 0, compacted = 0`): the prompt comes back in its model form, the steer comes back empty.
      compactInPlace(sid, (content) => (content === 'look at this' ? 'look at this\n\n[Attached files: /w/shot.jpg]' : content === 'and the whole list' ? '' : content), (row) => row.role === 'user')
      return completedTurn([...params.conversation_history, ...prompt, ...own(sid, emit, [['assistant', 'redone', 301]])])
    })
    const { frames } = await runTurn(s, sid, 'redo')
    const settled = await served(sid)
    expect(settled).toEqual([...before, 'redo', 'CLI meanwhile', 'redone'])
    expect(((frames.find((f) => f.event === 'done')?.data as Json).session as Json).message_count).toBe(settled.length)
    s.deps.sessionStore.sessions.delete(sid)
    const reloaded = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
    expect(reloaded.map((m) => m.content)).toEqual(settled)
    expect(reloaded[0]).toMatchObject({ content: 'look at this', attachments: [attachment] })
  })

  it('a CLI edit that keeps its timestamp after a rewind is not mistaken for a compaction copy (TAL-709)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    commit(sid, [['user', 'typo', 150]])
    // A settled turn covers the CLI row.
    await turn(sid, 'second')
    expect(await served(sid)).toContain('typo')
    // The CLI rewinds the row (`active = 0, compacted = 0`) and re-inserts the edited text under the same timestamp.
    const db = openStateDb(join(s.state, 'state.db'))
    try {
      ensureAgentColumns(db)
      db.prepare("UPDATE messages SET active = 0, compacted = 0 WHERE session_id = ? AND content = 'typo'").run(sid)
    } finally { db.close() }
    commit(sid, [['user', 'fixed typo', 150]])
    expect(await served(sid)).toContain('fixed typo')
  })

  it('keeps a state.db row that repeats the text of an earlier Web prompt after a reload (TAL-3604)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'continue')
    commit(sid, [['user', '[Workspace::v1: /w]\ncontinue', 300], ['assistant', 'CLI reply', 301]])
    const shown = await served(sid)
    expect(shown.slice(-2)).toEqual([expect.stringMatching(/continue$/), 'CLI reply'])
    await turn(sid, 'next')
    expect(await reopened(sid)).toEqual([...shown, 'next', 'next answered'])
  })

  it('shows each Agent row of a saved transcript once, whatever another row says (TAL-3604)', async () => {
    const sid = String((await newSession(s)).session_id)
    const attachments = [{ name: 'shot.jpg', path: '/w/shot.jpg', mime: 'image/jpeg' }]
    const kept: Json[] = [
      { role: 'user', content: 'u1', timestamp: 100, attachments, _turn_id: 't1', _absorbed_row_ids: [10], _absorbed_message_uids: ['uid-11'] },
      { role: 'tool', content: 'full output', timestamp: 101, tool_call_id: 'call_1', _state_db_row_id: 2, _turn_id: 't1' },
      { role: 'assistant', content: 'a1', timestamp: 102, _turn_id: 't1' },
      // Other rows that repeat the prompt: its text and timestamp, its workspace tag, its attached-files line.
      { role: 'user', content: 'u1', timestamp: 100, _state_db_row_id: 12 },
      { role: 'user', content: '[Workspace::v1: /w]\nu1', timestamp: 103, _state_db_row_id: 13 },
      { role: 'user', content: 'u1\n\n[Attached files: /w/shot.jpg]', timestamp: 104, _state_db_row_id: 14 },
      // A compaction summary shares its row id with the reply it was stored with.
      { role: 'assistant', content: 'summary', timestamp: 105, _context_compression_marker: true, _state_db_row_id: 15 },
      { role: 'assistant', content: 'kept reply', timestamp: 105, _state_db_row_id: 15 },
      // Row ids start over in a replaced database.
      { role: 'user', content: 'new database', timestamp: 106, _state_db_row_id: 12, _state_db_generation: 'next' },
    ]
    const copies: Json[] = [
      // The rows the turn absorbed, by row id and by message uid.
      { role: 'user', content: 'u1', timestamp: 150, _state_db_row_id: 10 },
      { role: 'user', content: 'u1', timestamp: 99, _state_db_row_id: 11, _state_db_message_uid: 'uid-11' },
      // A pruned copy of the turn's own row and one of another writer's.
      { role: 'tool', content: '[Duplicate tool output]', timestamp: 107, tool_call_id: 'call_1', _state_db_row_id: 2 },
      { role: 'user', content: '', timestamp: 108, _state_db_row_id: 12 },
    ]
    const session = await s.deps.sessionStore.get(sid)
    session.messages = [...kept, ...copies]
    // The model context keeps the rows a turn absorbed, so its bytes do not change.
    session.context_messages = [...kept, ...copies]
    await s.deps.sessionStore.save(session)
    expect(await reopened(sid)).toEqual(kept.map((m) => m.content))
    expect((await s.deps.sessionStore.get(sid)).context_messages.map((m) => m.content)).toEqual([...kept, ...copies.slice(0, 2)].map((m) => m.content))
  })

  it('a settlement whose state.db read fails keeps the marker', async () => {
    const sid = await seeded(FOUR)
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 2 })).status).toBe(200)
    const path = join(s.state, 'state.db')
    // state.db is unavailable while the turn settles, then comes back.
    sidecar.respond('chat.start', (params) => { renameSync(path, `${path}.away`); return completedTurn([...params.conversation_history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'offline answer' }]) })
    try {
      await runTurn(s, sid, 'offline')
    } finally { if (existsSync(`${path}.away`)) renameSync(`${path}.away`, path) }
    commit(sid, [['user', 'late CLI', 101.5]])
    expect((await served(sid)).at(-1)).toBe('late CLI')
    expect((await sent(sid)).at(-1)).toBe('late CLI')
  })

  it('a turn that fails without a result covers the rows its Agent wrote instead of showing them', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    sidecar.respond('chat.start', (_params, emit) => { own(sid, emit, [['user', 'crashing', 200], ['assistant', 'crashed work', 201]]); throw new Error('worker crashed') })
    await runTurn(s, sid, 'crashing')
    expect((await served(sid)).filter((c) => c === 'crashed work')).toEqual([])
    // TAL-921: the next prompt remembers the work, once.
    expect((await sent(sid)).filter((c) => c === 'crashed work')).toEqual(['crashed work'])
  })

  it('the first settlement of a session without a marker keeps a CLI row committed during the turn', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    expect((await s.deps.sessionStore.get(sid)).state_db_seen_id).toBeNull()
    await turn(sid, 'first', 'completed', [['user', 'CLI during first turn', 150]])
    expect((await served(sid)).filter((c) => c === 'CLI during first turn')).toHaveLength(1)
    expect((await sent(sid)).filter((c) => c === 'CLI during first turn')).toHaveLength(1)
  })

  it('CLI rows that arrived before a Web turn stay in the transcript, in order, after it settles', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    commit(sid, [['user', 'CLI ask', 300], ['assistant', 'CLI reply', 301]])
    await turn(sid, 'second')
    const shown = await served(sid)
    expect(shown.filter((c) => c === 'CLI ask' || c === 'CLI reply')).toEqual(['CLI ask', 'CLI reply'])
    expect(shown.indexOf('CLI reply')).toBeLessThan(shown.indexOf('second'))
    await turn(sid, 'failing', 'failed')
    expect((await served(sid)).filter((c) => c === 'CLI ask' || c === 'CLI reply')).toEqual(['CLI ask', 'CLI reply'])
  })

  it('the Agent\'s max-iterations summary request in state.db stays out of the transcript and the next turn (TAL-537)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    const request = 'Summarize; no more tools.'
    sidecar.respond('chat.start', (params, emit) => {
      const done = completedTurn([...params.conversation_history, ...own(sid, emit, [['user', 'loop', 200], ['user', request, 201], ['assistant', 'summary', 202]])])
      return { ...done, tool_limit_reached: true, max_iterations_summary_request: request }
    })
    await runTurn(s, sid, 'loop')
    expect((await served(sid)).slice(-2)).toEqual([expect.stringContaining('loop'), 'summary'])
    expect((await sent(sid))).not.toContain(request)
    expect(await turn(sid, 'next')).not.toContain(request)
  })

  it('a Stop during the max-iterations summary keeps the Agent\'s state.db copy of its request out of the transcript and the next turn (TAL-739)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    const request = 'Summarize; no more tools.'
    let checkpoint: Json[] = []
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint, max_iterations_summary_request: request }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      checkpoint = [...params.conversation_history, ...own(sid, emit, [['user', 'loop', 300], ['assistant', 'Checked the pods.', 301], ['user', request, 302]])]
      emit({ event: 'token', data: { text: 'Checked the pods.' } })
      opts.signal?.addEventListener('abort', () => {
        resolve({ ...completedTurn(checkpoint), status: 'cancelled', max_iterations_summary_request: request })
      })
    }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'loop' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    await s.get(`/api/chat/cancel?stream_id=${streamId}`)
    await s.deps.turns.finished(streamId)
    expect(await served(sid)).not.toContain(request)
    expect(await sent(sid)).not.toContain(request)
    const history = await turn(sid, 'next')
    expect(history.slice(-2)).toEqual(['loop', 'Checked the pods.'])
    expect(history).not.toContain(request)
  })

  it('a concurrent row that repeats a row of the current turn stays when the turn\'s own row is already local', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    sidecar.respond('chat.start', (params, emit) => {
      const rows = own(sid, emit, [['user', 'same', 200], ['assistant', 'done', 201]])
      commit(sid, [['assistant', 'done', 150]])
      return completedTurn([...params.conversation_history, ...rows])
    })
    await runTurn(s, sid, 'same')
    expect((await served(sid)).filter((c) => c === 'done')).toHaveLength(2)
    expect((await sent(sid)).filter((c) => c === 'done')).toHaveLength(2)
  })

  it('a concurrent row that repeats an earlier message exactly stays in the transcript', async () => {
    const sid = await seeded([['user', 'continue', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    await turn(sid, 'second', 'completed', [['user', 'continue', 150]])
    expect((await served(sid)).filter((c) => c === 'continue')).toHaveLength(2)
    expect((await sent(sid)).filter((c) => c === 'continue')).toHaveLength(2)
  })

  it('a turn whose starting state.db read failed does not cover earlier CLI rows when it fails without a result', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    commit(sid, [['user', 'CLI before', 150]])
    expect((await served(sid)).at(-1)).toBe('CLI before')
    const path = join(s.state, 'state.db')
    renameSync(path, `${path}.away`)
    sidecar.respond('chat.start', () => { renameSync(`${path}.away`, path); throw new Error('worker crashed') })
    try {
      await runTurn(s, sid, 'crashing')
    } finally { if (existsSync(`${path}.away`)) renameSync(`${path}.away`, path) }
    expect((await served(sid)).filter((c) => c === 'CLI before')).toEqual(['CLI before'])
    expect((await sent(sid)).filter((c) => c === 'CLI before')).toEqual(['CLI before'])
  })

  it('a reasoning-only row committed while a Web turn runs stays in the transcript', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    await turn(sid, 'second', 'completed', [['assistant', '', 150, 'CLI plan only']])
    const shown = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
    expect(shown.filter((m) => m.reasoning === 'CLI plan only')).toHaveLength(1)
  })

  it('a Stop whose canonical checkpoint lands after the cancel covers the work it carries and keeps a concurrent CLI row', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      emit({ event: 'token', data: { text: 'partial' } })
      opts.signal?.addEventListener('abort', () => {
        const work = own(sid, emit, [['assistant', 'after stop', 300]])
        commit(sid, [['user', 'CLI during stop', 301]])
        resolve({ ...completedTurn([...params.conversation_history, { role: 'user', content: str(params.user_message) }, ...work]), status: 'cancelled' })
      })
    }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'halt' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    await s.get(`/api/chat/cancel?stream_id=${streamId}`)
    // The worker's late settlement installs the checkpoint as the model context.
    await s.deps.turns.finished(streamId)
    expect((await s.deps.sessionStore.get(sid)).context_messages.some((m) => m.content === 'after stop')).toBe(true)
    const shown = await served(sid)
    expect(shown.filter((c) => c === 'after stop' || c === 'CLI during stop')).toEqual(['CLI during stop'])
  })

  it('drops the marker after an older release moves the boundary', async () => {
    const sid = await seeded(FOUR)
    expect((await post(s, '/api/session/truncate', { session_id: sid, keep_count: 4 })).status).toBe(200)
    commit(sid, [['user', 'u3', 104], ['assistant', 'a3', 105]])
    expect(await served(sid)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3'])
    // A Stable truncate keeps the unknown marker but moves the watermark and the shrink generation.
    const stable = (await s.deps.sessionStore.get(sid))
    stable.messages = stable.messages.slice(0, 2)
    stable.truncation_watermark = 101
    stable.truncation_boundary = 101
    stable.intentional_shrink_generation = 'stable-truncate'
    await s.deps.sessionStore.save(stable)
    expect(await served(sid)).toEqual(['u1', 'a1'])
    expect((await sent(sid))).toEqual(['u1', 'a1'])
  })

  it('a failed turn covers the rows its Agent wrote, so they do not replay', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    await turn(sid, 'doomed', 'failed')
    expect((await served(sid)).filter((c) => c === 'doomed answered')).toEqual([])
    expect((await s.deps.sessionStore.get(sid)).state_db_seen_id).toBe(maxId(sid))
  })

  it('a stopped turn covers the rows its Agent wrote, so they do not replay', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      own(sid, emit, [['user', 'stopped', 200], ['assistant', 'partial', 201]])
      emit({ event: 'token', data: { text: 'partial' } })
      opts.signal?.addEventListener('abort', () => { resolve({ ...completedTurn([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' }) })
    }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'stopped' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    await s.get(`/api/chat/cancel?stream_id=${streamId}`)
    await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'cancel')
    expect((await served(sid)).filter((c) => c === 'stopped' || c === 'partial')).toEqual(['stopped', 'partial'])
    expect((await s.deps.sessionStore.get(sid)).state_db_seen_id).toBe(maxId(sid))
  })

  /** TAL-921: the running turn's Agent commits rows that carry tool calls, tool results, or a steer's display kind. */
  function commitAgentRows(sid: string, emit: Emit, list: Json[]): Json[] {
    commit(sid, [])
    const rows: Json[] = list.map((m) => ({ ...m, message_uid: randomUUID() }))
    const db = openStateDb(join(s.state, 'state.db'))
    try {
      const cols = new Set((db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name))
      for (const col of ['tool_calls', 'tool_call_id', 'display_kind']) if (!cols.has(col)) db.exec(`ALTER TABLE messages ADD COLUMN ${col} TEXT`)
      for (const m of rows) db.prepare('INSERT INTO messages (session_id, role, content, timestamp, tool_calls, tool_call_id, display_kind, message_uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(sid, str(m.role), str(m.content), Number(m.timestamp), m.tool_calls ? JSON.stringify(m.tool_calls) : null, str(m.tool_call_id) || null, str(m.display_kind) || null, str(m.message_uid))
    } finally { db.close() }
    emit({ event: 'turn_rows', data: { message_uids: rows.map((m) => m.message_uid) } })
    return rows
  }
  const call = { id: 'call_921', type: 'function', function: { name: 'terminal', arguments: '{}' } }
  /** A turn's prompt and one tool round, as the Agent commits them. */
  const toolRound = (prompt: string): Json[] => [{ role: 'user', content: prompt, timestamp: 200 }, { role: 'assistant', content: '', tool_calls: [call], timestamp: 201 }, { role: 'tool', content: 'tool output', tool_call_id: 'call_921', timestamp: 202 }]
  const toolRoundSent = (prompt: string): Json[] => [{ role: 'user', content: prompt }, { role: 'assistant', content: '', tool_calls: ['call_921'] }, { role: 'tool', content: 'tool output', tool_call_id: 'call_921' }]
  /** The history the next Web turn sends the Agent: each row's role, content, and tool call ids. */
  async function nextHistory(sid: string): Promise<Json[]> {
    let history: Json[] = []
    sidecar.respond('chat.start', (params) => {
      history = params.conversation_history
      return completedTurn([...history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'continued' }])
    })
    await runTurn(s, sid, 'Continue')
    return history.map((m) => ({ role: m.role, content: m.content, ...(Array.isArray(m.tool_calls) ? { tool_calls: (m.tool_calls as Json[]).map((tc) => tc.id) } : {}), ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}) }))
  }
  const FIRST_SENT: Json[] = [{ role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'first' }, { role: 'assistant', content: 'first answered' }]

  it.each(['after', 'before'])('a turn the sidecar dies under %s it named its rows leaves its committed tool work in the next turn\'s history, closed by an assistant row (TAL-921)', async (when) => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    sidecar.respond('chat.start', (_params, emit) => { commitAgentRows(sid, when === 'after' ? emit : () => undefined, toolRound('inspect')); throw new SidecarError('sidecar exited', { condition: 'sidecar_unavailable' }) })
    await runTurn(s, sid, 'inspect')
    // The transcript still shows the recovered prompt and the error, never the covered rows.
    const shown = await served(sid)
    expect(shown.slice(-2)).toEqual(['inspect', expect.stringContaining('sidecar exited')])
    expect(shown).not.toContain('tool output')
    expect(await nextHistory(sid)).toEqual([...FIRST_SENT, ...toolRoundSent('inspect'), { role: 'assistant', content: 'Operation interrupted.' }])
    expect((await served(sid)).filter((c) => c === 'tool output')).toEqual([])
  })

  it('a turn the sidecar dies under on a fresh session leaves its work in the next turn\'s history (TAL-921)', async () => {
    const sid = String((await newSession(s)).session_id)
    sidecar.respond('chat.start', (_params, emit) => { commitAgentRows(sid, emit, toolRound('inspect')); throw new SidecarError('sidecar exited', { condition: 'sidecar_unavailable' }) })
    await runTurn(s, sid, 'inspect')
    expect(await nextHistory(sid)).toEqual([...toolRoundSent('inspect'), { role: 'assistant', content: 'Operation interrupted.' }])
    expect(await served(sid)).not.toContain('tool output')
  })

  it('an Agent-reported failure leaves the rows its result carries in the next turn\'s history (TAL-921)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    sidecar.respond('chat.start', (params, emit) => {
      const rows = commitAgentRows(sid, emit, toolRound('inspect'))
      return { ...completedTurn([...params.conversation_history, ...rows]), failed: true, error: 'provider down' }
    })
    await runTurn(s, sid, 'inspect')
    expect(await served(sid)).not.toContain('tool output')
    expect(await nextHistory(sid)).toEqual([...FIRST_SENT, ...toolRoundSent('inspect'), { role: 'assistant', content: 'Operation interrupted.' }])
    expect(await served(sid)).not.toContain('tool output')
  })

  it('a Stop without the Agent\'s checkpoint leaves its committed tool work in the next turn\'s history (TAL-921)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      commitAgentRows(sid, emit, toolRound('halt'))
      emit({ event: 'token', data: { text: 'looking' } })
      opts.signal?.addEventListener('abort', () => { resolve({ ...completedTurn([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' }) })
    }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'halt' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    await s.get(`/api/chat/cancel?stream_id=${streamId}`)
    await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'cancel')
    expect(await served(sid)).not.toContain('tool output')
    expect(await nextHistory(sid)).toEqual([...FIRST_SENT, ...toolRoundSent('halt'), { role: 'assistant', content: 'looking' }])
    expect(await served(sid)).not.toContain('tool output')
  })

  it('a CLI row committed while a failed turn settles stays in the transcript and reaches the next turn (TAL-921)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    const service = s.deps.sessions
    const read = service.settlementRead.bind(service)
    // The CLI commits right after the settlement's first state.db read.
    let armed = false
    const spy = vi.spyOn(service, 'settlementRead').mockImplementation(async (session) => {
      const rows = await read(session)
      if (armed) { armed = false; commit(sid, [['user', 'CLI meanwhile', 300]]) }
      return rows
    })
    try {
      sidecar.respond('chat.start', (_params, emit) => { commitAgentRows(sid, emit, toolRound('inspect')); armed = true; throw new SidecarError('sidecar exited', { condition: 'sidecar_unavailable' }) })
      await runTurn(s, sid, 'inspect')
    } finally { spy.mockRestore() }
    expect((await served(sid)).filter((c) => c === 'CLI meanwhile')).toEqual(['CLI meanwhile'])
    expect((await nextHistory(sid)).filter((m) => m.content === 'CLI meanwhile')).toHaveLength(1)
  })

  it('a compression-exhausted failure leaves the next turn\'s history as it was (TAL-921)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    sidecar.respond('chat.start', (_params, emit) => { commitAgentRows(sid, emit, toolRound('overflow')); throw new SidecarError('compression_exhausted: context length exceeded and cannot compress further', { condition: 'sidecar_error' }) })
    await runTurn(s, sid, 'overflow')
    // The recovered prompt stays display-only: the next request never replays it.
    expect((await sent(sid))).toEqual(['u1', 'a1', 'first', 'first answered', 'overflow'])
  })

  it('a steer the Agent applied before the sidecar died reaches the next turn once, as the Agent\'s row (TAL-921)', async () => {
    const sid = await seeded([['user', 'u1', 100], ['assistant', 'a1', 101]])
    await turn(sid, 'first')
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    let die: () => void = () => undefined
    let emitLive: ((frame: { event: string; data: Json }) => void) | null = null
    sidecar.respond('chat.start', (_params, emit) => new Promise((_resolve, reject) => {
      emitLive = emit
      die = () => {
        commitAgentRows(sid, emit, [...toolRound('inspect'), { role: 'user', content: 'then stop', display_kind: 'steer', timestamp: 203 }])
        reject(new SidecarError('sidecar exited', { condition: 'sidecar_unavailable' }))
      }
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', args: {}, tid: 'call_921' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', tid: 'call_921', preview: 'tool output' } })
    }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'inspect' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'tool_complete')
    await post(s, '/api/chat/steer', { session_id: sid, text: 'then stop', steer_id: 'steer-921' })
    emitLive!({ event: 'steer_pending', data: { text: '' } })
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'steer_consumed')
    die()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
    expect(messages.filter((m) => m._steer)).toHaveLength(1)
    expect(await nextHistory(sid)).toEqual([...FIRST_SENT, ...toolRoundSent('inspect'), { role: 'user', content: 'then stop' }, { role: 'assistant', content: 'Operation interrupted.' }])
    expect(await served(sid)).not.toContain('tool output')
  })

  it('a concurrent row that shares only its first 500 characters with a held message stays in the transcript', async () => {
    const long = 'x'.repeat(600)
    const sid = await seeded([['user', 'u1', 100], ['assistant', `${long} held`, 101]])
    await turn(sid, 'first')
    await turn(sid, 'second', 'completed', [['assistant', `${long} new tail`, 150]])
    expect((await served(sid)).filter((c) => c === `${long} new tail`)).toHaveLength(1)
  })

  it('drops the marker when state.db is recreated and its ids start over', async () => {
    const fresh = await bootTestServer()
    try {
      const sid = String(((await json(await post(fresh, '/api/session/new', {}))).session as Json).session_id)
      await writeMessages(fresh, sid, rows(FOUR))
      const path = join(fresh.state, 'state.db')
      const insert = (session: string, list: Row[]): void => {
        const db = openStateDb(path)
        db.exec('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
        for (const [role, content, ts] of list) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(session, role, content, ts)
        db.close()
      }
      // Other sessions' rows push this session's ids well above what a new database reaches.
      insert('other', Array.from({ length: 10 }, (_, i): Row => ['user', `other ${String(i)}`, i]))
      insert(sid, FOUR)
      const session = (await fresh.deps.sessionStore.get(sid))
      fresh.deps.sessions.markStateDbSeen(session, await fresh.deps.sessions.stateDbRead(session))
      await fresh.deps.sessionStore.save(session)
      expect(session.state_db_seen_id).toBe(14)
      // The profile is deleted and recreated: a new state.db, ids from 1, and the CLI continues the chat.
      rmSync(path)
      insert(sid, [['user', 'u3', 104], ['assistant', 'a3', 105]])
      const shown = (((await json(await fresh.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]).map((m) => m.content)
      expect(shown).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3'])
    } finally { await fresh.close() }
  })

  it('drops the marker when a recreated state.db reuses its row\'s role and timestamp', async () => {
    const fresh = await bootTestServer()
    try {
      const sid = String(((await json(await post(fresh, '/api/session/new', {}))).session as Json).session_id)
      await writeMessages(fresh, sid, rows(FOUR))
      const path = join(fresh.state, 'state.db')
      const build = (target: string, list: Row[]): void => {
        const db = openStateDb(target)
        db.exec('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
        for (const [role, content, ts] of list) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
        db.close()
      }
      build(path, FOUR)
      const session = (await fresh.deps.sessionStore.get(sid))
      fresh.deps.sessions.markStateDbSeen(session, await fresh.deps.sessions.stateDbRead(session))
      await fresh.deps.sessionStore.save(session)
      expect(session.state_db_seen_id).toBe(4)
      // A rebuilt database whose id 4 is again an assistant row at 103, among new CLI rows.
      build(`${path}.new`, [['user', 'r1', 110], ['user', 'r2', 111], ['user', 'r3', 112], ['assistant', 'r4', 103]])
      renameSync(`${path}.new`, path)
      const shown = (((await json(await fresh.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]).map((m) => m.content)
      expect(shown).toEqual(['u1', 'a1', 'u2', 'a2', 'r1', 'r2', 'r3', 'r4'])
    } finally { await fresh.close() }
  })

  it('keeps a cut\'s watermark for a state.db without message ids', async () => {
    const legacy = await bootTestServer()
    try {
      const sid = String(((await json(await post(legacy, '/api/session/new', {}))).session as Json).session_id)
      await writeMessages(legacy, sid, rows(FOUR))
      const insert = (list: Row[]): void => {
        const db = openStateDb(join(legacy.state, 'state.db'))
        db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
        for (const [role, content, ts] of list) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
        db.close()
      }
      insert(FOUR)
      expect((await post(legacy, '/api/session/truncate', { session_id: sid, keep_count: 2 })).status).toBe(200)
      insert([['user', 'late CLI', 100.5]])
      expect((((await json(await legacy.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]).map((m) => m.content)).toEqual(['u1', 'a1'])
      expect((await legacy.deps.sessionStore.get(sid)).state_db_seen_id).toBeNull()
    } finally { await legacy.close() }
  })
})

describe('a compressed Web session follows its state.db lineage (TAL-529)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
  })
  afterAll(() => s.close())

  /** Runs SQL against the profile's state.db with the Agent's lineage columns. */
  function db<T>(fn: (conn: DatabaseSync) => T): T {
    const conn = openStateDb(join(s.state, 'state.db'))
    try {
      conn.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, parent_session_id TEXT, ended_at REAL, end_reason TEXT); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, message_uid TEXT)')
      return fn(conn)
    } finally { conn.close() }
  }
  /** Commits rows, each under its text as its uid. */
  const insert = (conn: DatabaseSync, sid: string, list: [string, string, number][]): void => {
    for (const [role, content, ts] of list) conn.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)').run(sid, role, content, ts, content)
  }
  async function served(sid: string): Promise<unknown[]> {
    return (((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]).map((m) => m.content)
  }

  /** A Web session whose next turn the Agent compresses: it ends the Web id and continues on `<sid>-tip`. */
  async function compressedSession(concurrent: [string, string, number][] = []): Promise<string> {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'u1', timestamp: 100, message_uid: 'u1' }, { role: 'assistant', content: 'a1', timestamp: 101, message_uid: 'a1' }])
    db((conn) => {
      conn.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', 100)
      insert(conn, sid, [['user', 'u1', 100], ['assistant', 'a1', 101]])
    })
    sidecar.respond('chat.start', (params, emit) => {
      const own = [{ role: 'user', content: str(params.user_message), message_uid: str(params.user_message) }, { role: 'assistant', content: 'next answered', message_uid: 'next answered' }]
      const context = [{ role: 'user', content: '[summary] u1/a1', message_uid: '[summary] u1/a1' }, { role: 'assistant', content: 'a1', message_uid: 'a1' }]
      db((conn) => {
        conn.prepare("UPDATE sessions SET ended_at = 200, end_reason = 'compression' WHERE id = ?").run(sid)
        conn.prepare('INSERT INTO sessions (id, source, started_at, parent_session_id) VALUES (?, ?, ?, ?)').run(`${sid}-tip`, 'webui', 200, sid)
        // The continuation restates the compressed context, then takes the turn's own rows.
        insert(conn, `${sid}-tip`, [['user', '[summary] u1/a1', 200], ['assistant', 'a1', 200], ['user', str(params.user_message), 201], ...concurrent, ['assistant', 'next answered', 202]])
      })
      emit({ event: 'turn_rows', data: { message_uids: own.map((m) => m.message_uid) } })
      return { ...completedTurn([...context, ...own]), compressed: true, agent_session_id: `${sid}-tip` }
    })
    await runTurn(s, sid, 'next')
    return sid
  }

  it('shows a CLI turn on the compression tip without replaying the compressed context', async () => {
    const sid = await compressedSession()
    const settled = await served(sid)
    expect(settled.slice(-2)).toEqual(['next', 'next answered'])
    expect(settled).not.toContain('[summary] u1/a1')
    db((conn) => { insert(conn, `${sid}-tip`, [['user', 'CLI on tip', 300], ['assistant', 'CLI reply', 301]]) })
    expect(await served(sid)).toEqual([...settled, 'CLI on tip', 'CLI reply'])
  })

  it('shows a CLI row committed to the compression tip before the turn settles (TAL-3604)', async () => {
    const sid = await compressedSession([['user', 'CLI on tip meanwhile', 201.5]])
    expect((await served(sid)).toSorted()).toEqual(['CLI on tip meanwhile', 'a1', 'next', 'next answered', 'u1'])
    expect((await s.deps.sessionStore.get(sid)).context_messages.filter((m) => m.content === 'CLI on tip meanwhile')).toHaveLength(1)
  })

  it('deleting the session removes its compression continuation too, resolved inside one sidecar transaction (TAL-792)', async () => {
    const sid = await compressedSession()
    const calls: unknown[] = []
    sidecar.respond('state_db.delete_cli_session', (params) => { calls.push(params); return { ok: true, committed: true } })
    expect(await json(await post(s, '/api/session/delete', { session_id: sid }))).toEqual({ ok: true, state_db_cleanup_failed: false })
    // The sidecar resolves the continuations inside its delete transaction, so a compression finishing meanwhile is covered.
    expect(calls).toEqual([expect.objectContaining({ session_id: sid })])
    expect(calls[0]).not.toHaveProperty('session_ids')
  })
})

describe('session detail marks background wakeups as updates (TAL-371)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const detail = async (sid: string, query = ''): Promise<Json[]> => ((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages as Json[]

  it('labels a stored wakeup, keeps a typed marker a user message, and agrees in every window', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [
      { role: 'user', content: '[ASYNC DELEGATION BATCH COMPLETE — deleg_typed]\nI typed this myself', timestamp: 1000 },
      { role: 'assistant', content: 'Noted.', timestamp: 1001 },
      { role: 'user', content: '[IMPORTANT: Background process proc_1 completed (exit_code=0).]\nCommand: make', timestamp: 1002, _source: 'process_wakeup', _turn_id: 'wake-legacy' },
      { role: 'assistant', content: 'The build passed.', timestamp: 1003, _turn_id: 'wake-legacy' },
    ]
    await s.deps.sessionStore.save(session)
    for (const query of ['', '&msg_limit=120', '&msg_limit=2', '&msg_limit=1', '&msg_limit=1&msg_before=3']) {
      for (const m of await detail(sid, query)) {
        if (m.timestamp === 1000) expect(m, query).not.toHaveProperty('_background_update')
        // No event metadata survives for an older wakeup, so it gets the generic label.
        if (m.timestamp === 1002) expect(m._background_update, query).toEqual({ kind: 'other', attention: false, count: 1, summary: 'IMPORTANT: Background process proc_1 completed (exit_code=0).', review_state: 'unknown', lines: [{ kind: 'other', status: 'completed', label: 'IMPORTANT: Background process proc_1 completed (exit_code=0).', review_state: 'unknown' }] })
        if (m.role === 'assistant') expect(m).not.toHaveProperty('_background_update')
        // TAL-460: the reply to the wakeup is marked in every window, even one that starts after the wakeup row.
        if (m.timestamp === 1001) expect(m, query).not.toHaveProperty('_background_reply')
        if (m.timestamp === 1003) expect(m._background_reply, query).toBe(true)
      }
    }
  })

  it('labels the Agent\'s own delivery row from its state.db display kind', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'dispatch', timestamp: 1000 }, { role: 'assistant', content: 'Dispatched.', timestamp: 1001 }]
    await s.deps.sessionStore.save(session)
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, display_kind TEXT, display_metadata TEXT)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', 1000)
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, 'user', 'dispatch', 1000)
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, 'assistant', 'Dispatched.', 1001)
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp, display_kind, display_metadata) VALUES (?, ?, ?, ?, ?, ?)').run(sid, 'user', '[IMPORTANT: 3 background subagent delegations completed for this session.]\n…', 1002, 'async_delegation_complete', JSON.stringify({ delegation_id: 'deleg_db', task_count: 3, completed_count: 2, failed_count: 1 }))
    db.close()
    const row = (await detail(sid)).find((m) => m.timestamp === 1002)
    expect(row?._background_update).toEqual({ kind: 'delegation', attention: true, count: 1, summary: 'IMPORTANT: 3 background subagent delegations completed for this session.', review_state: 'unknown', lines: [{ kind: 'other', status: 'failed', label: 'IMPORTANT: 3 background subagent delegations completed for this session.', review_state: 'failed' }] })
  })
  it('serves the shared background-update example exactly as the contract fixture records it', async () => {
    const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).background_update_session as Json
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    // The stored rows are what the server reads; `_background_update` is what it adds on the way out.
    session.messages = (fixture.messages as Json[]).map((m) => { const stored = { ...m }; delete stored._background_update; return stored })
    session.extra.background_updates = fixture.background_updates
    await s.deps.sessionStore.save(session)
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=50`))).session as Json).messages
    expect(served).toEqual(fixture.messages)
  })
})

describe('session detail classifies the rows the Agent types for display (TAL-815)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  /** The served rows of a session whose rows the released Agent wrote to state.db, in order. */
  const servedRows = async (query = ''): Promise<Json[]> => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [])
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec(['DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS system_prompts; DROP TABLE IF EXISTS sessions;', ...typedRows.schema, ...typedRows.inserts].join('\n').replaceAll(`'${typedRows.sessionId}'`, `'${sid}'`))
    db.close()
    return ((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages as Json[]
  }
  /** The full served transcript, keyed by stored timestamp. */
  const served = async (): Promise<Map<number, Json>> => new Map((await servedRows()).map((m) => [Number(m.timestamp), m]))

  it('shows a failed turn\'s boundary as a notice and never shows a hidden or untyped [System: row', async () => {
    const rows = await served()
    // The stream-cut nudge is the Agent's scaffold, not the user's message: never shown, and it opens no turn.
    expect.soft(rows.get(1003)).toMatchObject({ role: 'user', _display: 'hidden' })
    expect.soft(rows.get(1003)?._turn_id).toBe(rows.get(1000)?._turn_id)
    // The failed turn's boundary is a notice, not the reply; the turn's scene stays on its last real assistant row.
    for (const at of [1004, 1010]) {
      expect.soft(rows.get(at)).toMatchObject({ role: 'assistant', _display: 'row', _notice_kind: 'failed_turn' })
      expect.soft(rows.get(at)).not.toHaveProperty('_anchor_activity_scene')
    }
    expect.soft(rows.get(1001)?._anchor_activity_scene).toMatchObject({ terminal_state: 'no_response' })
    // The interrupt placeholder is empty and hidden; its turn's scene sits on the tool call it closed.
    expect.soft(rows.get(1008)).toMatchObject({ role: 'assistant', content: '', _display: 'hidden' })
    expect.soft(rows.get(1008)).not.toHaveProperty('_anchor_activity_scene')
    expect.soft(rows.get(1006)?._anchor_activity_scene).toBeDefined()
    // Typed prompts stay ordinary user rows.
    for (const at of [1000, 1005, 1009]) expect.soft(rows.get(at)).toMatchObject({ role: 'user', _display: 'row' })
  })

  it('fills a limited window with rows the reader sees, never with a hidden scaffold', async () => {
    // The page before the first boundary (full index 4) ends on the hidden `[System:` row; one visible row is still due.
    const rows = await servedRows('&msg_limit=1&msg_before=4')
    expect(rows.filter((m) => m._display !== 'hidden' && m._display !== 'in_scene').map((m) => m.timestamp)).toEqual([1001])
  })

  it('serves the shared notice example exactly as the contract fixture records it', async () => {
    const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).notice_session as Json
    const sid = String((await newSession(s)).session_id)
    // The stored rows carry only the Agent's own kinds; everything else is what the server adds on the way out.
    await writeMessages(s, sid, (fixture.stored as Json[]))
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=50`))).session as Json).messages
    expect(served).toEqual(fixture.messages)
  })

  it('serves a cron run\'s prompt as the shared scheduled task example records it (TAL-2638)', async () => {
    const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).scheduled_task_session as Json
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, (fixture.stored as Json[]))
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=50`))).session as Json).messages
    expect(served).toEqual(fixture.messages)
  })
})

describe('session detail shows mirrored deliveries in a messaging session as delivery notices (TAL-816)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const webhook = '[Webhook delivery: ambush-nfl]\nHenderson OUT Wednesday'
  const cron = '[Cron delivery: Morning Brief]\nRain until noon.\n\n- Standup at 9'
  /** A state.db `source` session holding `rows` as the gateway and its mirror wrote them. */
  const seed = (sid: string, source: string, rows: [string, string][]): void => {
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, source, 1000)
    rows.forEach(([role, content], i) => db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, 1000 + i))
    db.close()
  }
  const served = async (sid: string): Promise<Json[]> => ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]

  it('serves both mirrored deliveries of a Telegram session as notices and the user\'s own rows as messages', async () => {
    seed('tg-deliveries', 'telegram', [['user', 'Any news?'], ['assistant', 'Not yet.'], ['user', webhook], ['user', cron], ['user', 'So he is out?'], ['assistant', 'Yes.']])
    const rows = await served('tg-deliveries')
    expect(rows.map((m) => [m.role, m._display, m._delivery ?? null])).toEqual([
      ['user', 'row', null],
      ['assistant', 'row', null],
      ['user', 'row', { kind: 'webhook', name: 'ambush-nfl', body: 'Henderson OUT Wednesday' }],
      ['user', 'row', { kind: 'cron', name: 'Morning Brief', body: 'Rain until noon.\n\n- Standup at 9' }],
      ['user', 'row', null],
      ['assistant', 'row', null],
    ])
  })

  it('leaves the same prefix a user typed in a webui session, stored or in state.db, as their message', async () => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: webhook, timestamp: 900 }, { role: 'assistant', content: 'Noted.', timestamp: 901 }])
    seed(sid, 'webui', [['user', cron]])
    const rows = await served(sid)
    expect(rows.filter((m) => m.role === 'user').map((m) => [m.content, m._delivery ?? null])).toEqual([[webhook, null], [cron, null]])
  })

  it('keeps a label without its newline, or with nothing named, as the user\'s message', async () => {
    seed('tg-near-misses', 'telegram', [['user', '[Cron delivery: Morning Brief] Rain'], ['user', '[Cron delivery: ]\nRain'], ['user', ' [Webhook delivery: x]\nbody']])
    expect((await served('tg-near-misses')).map((m) => m._delivery ?? null)).toEqual([null, null, null])
  })

  it('keeps a messaging session\'s deliveries as notices in its duplicate and branch, which are WebUI sessions', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    Object.assign(session, { source_tag: 'telegram', raw_source: 'telegram', session_source: 'messaging', messages: [{ role: 'user', content: 'Any news?', timestamp: 900 }, { role: 'assistant', content: 'Not yet.', timestamp: 901 }, { role: 'user', content: webhook, timestamp: 902 }, { role: 'user', content: cron, timestamp: 903 }] })
    await s.deps.sessionStore.save(session)
    const duplicate = String(((await json(await post(s, '/api/session/duplicate', { session_id: sid }))).session as Json).session_id)
    const branch = String((await json(await post(s, '/api/session/branch', { session_id: sid }))).session_id)
    for (const copy of [duplicate, branch]) {
      const rows = await served(copy)
      expect(rows.map((m) => (m._delivery as Json | undefined)?.kind ?? m.role), copy).toEqual(['user', 'assistant', 'webhook', 'cron'])
    }
  })

  it('serves the shared delivery example exactly as the contract fixture records it', async () => {
    const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).delivery_session as Json
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    // A Telegram chat Web has stored; `_delivery` is what the server adds on the way out.
    Object.assign(session, fixture.session as Json, { messages: fixture.stored })
    await s.deps.sessionStore.save(session)
    expect(await served(sid)).toEqual(fixture.messages)
  })
})

describe('assistant display normalization on every read (TAL-302)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  /** Each stored assistant shape, keyed by timestamp, with the content and reasoning every read must ship for it. */
  const shapes: [number, unknown, Json, unknown, string | undefined][] = [
    [1001, '<think>plan A</think>Answer A', {}, 'Answer A', 'plan A'],
    [1003, 'Intro <thinking>mid</thinking>Answer B', {}, 'Intro Answer B', 'mid'],
    [1005, 'Answer C <|channel|>thought\nunfinished', {}, 'Answer C', 'unfinished'],
    [1007, '<|turn|>thinking\nturn plan<turn|>Answer D', {}, 'Answer D', 'turn plan'],
    [1009, 'Answer E <function_calls><invoke name="x"/></function_calls>', {}, 'Answer E', undefined],
    [1011, 'Answer F\n<｜DSML｜function_calls><｜DSML｜invoke name="x">', {}, 'Answer F', undefined],
    [1013, [{ type: 'thinking', thinking: 'typed plan' }, { type: 'text', text: 'Answer G' }], {}, [{ type: 'text', text: 'Answer G' }], 'typed plan'],
    [1015, 'Answer H', { reasoning_content: 'shared', reasoning: 'shared', thinking: 'extra <tool_call>{"name":"x"}</tool_call>' }, 'Answer H', 'shared\n\nextra'],
  ]
  const stored = shapes.flatMap(([ts, content, fields]) => [{ role: 'user', content: `ask ${String(ts)}`, timestamp: ts - 1 }, { role: 'assistant', content, timestamp: ts, ...fields }])

  it('ships clean content and one reasoning string in full detail, every window and a state.db row, without rewriting the file', async () => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, stored)
    s.deps.sessionStore.sessions.delete(sid)
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', 1000)
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, 'user', 'from cli', 3000)
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, 'assistant', '<thinking>cli plan</thinking>CLI answer <tool_call>{"name":"x"}</tool_call>', 3001)
    db.close()
    const want = new Map<number, [unknown, string | undefined]>([...shapes.map(([ts, , , content, reasoning]): [number, [unknown, string | undefined]] => [ts, [content, reasoning]]), [3001, ['CLI answer', 'cli plan']]])
    const path = join(s.state, 'sessions', `${sid}.json`)
    const before = readFileSync(path)
    for (const query of ['', '&msg_limit=120', '&msg_limit=4', '&msg_limit=6&msg_before=8']) {
      const messages = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages as Json[]
      const assistants = messages.filter((m) => m.role === 'assistant')
      expect(assistants.length).toBeGreaterThan(0)
      for (const m of assistants) {
        const [content, reasoning] = want.get(Number(m.timestamp))!
        expect({ content: m.content, reasoning: m.reasoning, reasoning_content: m.reasoning_content, thinking: m.thinking }, `${String(m.timestamp)}${query}`).toEqual({ content, reasoning, reasoning_content: undefined, thinking: undefined })
        // The turn's scene agrees with the row: the same answer and the same reasoning.
        const scene = m._anchor_activity_scene as Json
        expect(scene.final_answer, `${String(m.timestamp)}${query}`).toBe(typeof content === 'string' ? content : 'Answer G')
        expect((scene.activity_rows as Json[]).filter((row) => row.role === 'reasoning').map((row) => row.text).join('\n\n') || undefined).toBe(reasoning)
      }
    }
    expect(readFileSync(path)).toEqual(before)
  })

  it('serves the shared inline-thinking example exactly as the contract fixture records it', async () => {
    const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).inline_thinking_session as Json
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, fixture.stored as Json[])
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=50`))).session as Json).messages as Json[]
    expect(served).toEqual(fixture.messages)
    // The rows say what every client shows: the row's prose and reasoning, and the scene's answer, as the example expects.
    for (const [id, want] of Object.entries(fixture.expected as Record<string, { prose: string; reasoning: string }>)) {
      const row = served.find((m) => m.message_id === id)!
      expect([row.content, row.reasoning ?? '', (row._anchor_activity_scene as Json).final_answer], id).toEqual([id === 'typed-parts' ? [{ type: 'text', text: want.prose }] : want.prose, want.reasoning, want.prose])
    }
  })
})

describe('session detail stamps compaction markers (TAL-305)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('marks state.db compaction and task-list rows in full detail and every window, without rewriting the file', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'start', timestamp: 1000 }, { role: 'assistant', content: 'Started.', timestamp: 1001 }]
    await s.deps.sessionStore.save(session)
    s.deps.sessionStore.sessions.delete(sid)
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'cli', 1000)
    const rows: [string, string, number][] = [
      ['user', 'start', 1000], ['assistant', 'Started.', 1001],
      ['user', '[CONTEXT COMPACTION] Earlier turns were summarised.', 1002],
      ['user', '[Your active task list was preserved across context compression]\n- [ ] ship it', 1003],
      ['user', 'What is context compaction?', 1004],
      ['assistant', 'Context compaction is how the Agent shortens history.', 1005],
    ]
    for (const [role, content, ts] of rows) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
    db.close()
    const path = join(s.state, 'sessions', `${sid}.json`)
    const before = readFileSync(path)
    for (const query of ['', '&msg_limit=120', '&msg_limit=3', '&msg_limit=2&msg_before=4']) {
      const messages = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages as Json[]
      const byTs = new Map(messages.map((m) => [m.timestamp, m]))
      if (byTs.has(1002)) expect(byTs.get(1002)?._marker_kind, query).toBe('context_compaction')
      if (byTs.has(1003)) expect([byTs.get(1003)?._marker_kind, byTs.get(1003)?._marker_body], query).toEqual(['preserved_task_list', '- [ ] ship it'])
      for (const ts of [1000, 1001, 1004, 1005]) if (byTs.has(ts)) expect(byTs.get(ts), `${query} ${String(ts)}`).not.toHaveProperty('_marker_kind')
      expect(messages.some((m) => m._marker_kind), query).toBe(true)
    }
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  it('keeps a legacy turn scene on its reply when an assistant marker follows it', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [
      { role: 'user', content: 'Check the build', timestamp: 1000 },
      { role: 'assistant', content: 'Build passes.', reasoning: 'Ran the build.', timestamp: 1001 },
      { role: 'assistant', content: '[CONTEXT COMPACTION] Earlier turns were summarised.', timestamp: 1002 },
    ]
    await s.deps.sessionStore.save(session)
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
    const [reply, marker] = [messages.find((m) => m.timestamp === 1001), messages.find((m) => m.timestamp === 1002)]
    expect(marker?._marker_kind).toBe('context_compaction')
    expect(marker).not.toHaveProperty('_anchor_activity_scene')
    expect((reply?._anchor_activity_scene as Json | undefined)?.final_answer).toBe('Build passes.')
  })

  it('serves the shared marker example exactly as the contract fixture records it', async () => {
    const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).marker_session as Json
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = (fixture.messages as Json[]).map(({ role, content, timestamp, message_id }) => ({ role, content, timestamp, message_id }))
    await s.deps.sessionStore.save(session)
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=50`))).session as Json).messages
    expect(served).toEqual(fixture.messages)
  })

  it('serves the shared compaction row example exactly as the contract fixture records it (TAL-1566)', async () => {
    const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).compaction_row_session as Json
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    Object.assign(session, structuredClone(fixture.stored))
    await s.deps.sessionStore.save(session)
    // Read back from its file, as a session an earlier release compacted loads.
    s.deps.sessionStore.sessions.delete(sid)
    const served = (await json(await s.get(`/api/session?session_id=${sid}&${String(fixture.query)}`))).session as Json
    const expected = fixture.session as Json
    const named = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(sid, 'compaction-row')) as T
    for (const key of ['_messages_offset', 'first_id', 'last_id', 'has_older', 'messages']) expect(named(served[key])).toEqual(expected[key])
    expect(served).not.toHaveProperty('compression_reference')
  })
})

describe('session detail ships each row\'s text (TAL-2481)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('joins a row of content parts into `_display_text` in every window, and leaves a string row as its own text', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [
      { role: 'user', content: [{ type: 'text', text: 'Describe' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }, { type: 'input_text', input_text: 'this image' }], timestamp: 1000 },
      { role: 'assistant', content: 'A plain reply', timestamp: 1001 },
    ]
    await s.deps.sessionStore.save(session)
    for (const query of ['', '&msg_limit=120']) {
      const messages = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages as Json[]
      expect(messages.map((m) => m._display_text), query).toEqual(['Describe\nthis image', undefined])
    }
  })
})

describe('session detail collapses very long message bodies (TAL-456)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('stamps an excerpt on long settled rows in every window, leaves short rows alone, and never rewrites the file', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [
      { role: 'user', content: `${'w'.repeat(2500)}\n${'r'.repeat(20000)}`, timestamp: 1000 },
      { role: 'assistant', content: 'short reply', timestamp: 1001 },
      { role: 'user', content: 'tiny', timestamp: 1002 },
      { role: 'assistant', content: [{ type: 'text', text: 'p'.repeat(5000) }], timestamp: 1003 },
    ]
    await s.deps.sessionStore.save(session)
    s.deps.sessionStore.sessions.delete(sid)
    const path = join(s.state, 'sessions', `${sid}.json`)
    const before = readFileSync(path)
    for (const query of ['', '&msg_limit=120', '&msg_limit=2', '&msg_limit=2&msg_before=2']) {
      const res = await s.get(`/api/session?session_id=${sid}&messages=1${query}`)
      expect(res.status, query).toBe(200)
      for (const m of ((await json(res)).session as Json).messages as Json[]) {
        const long = m.timestamp === 1000
        expect(m._display_truncated, `${query} ${String(m.timestamp)}`).toBe(long ? true : undefined)
        if (m.timestamp === 1000) expect(m._display_excerpt).toBe('w'.repeat(2500))
        if (m.timestamp === 1003) {
          expect(m).not.toHaveProperty('_display_excerpt')
          expect(m._anchor_activity_scene).not.toHaveProperty('final_answer_excerpt')
        }
        if (m.timestamp === 1001) expect(m._anchor_activity_scene).not.toHaveProperty('final_answer_excerpt')
        if (!long) expect(m).not.toHaveProperty('_display_excerpt')
      }
    }
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  it('ships Copy eligibility in full detail and paginated history', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = await s.deps.sessionStore.get(sid)
    session.messages = [
      { role: 'user', content: 'Question', timestamp: 1000 },
      { role: 'assistant', content: ' \n ', timestamp: 1001 },
      { role: 'assistant', content: 'Answer', timestamp: 1002 },
      { role: 'user', content: 'Follow-up', timestamp: 1003 },
    ]
    await s.deps.sessionStore.save(session)
    for (const query of ['', '&msg_limit=3&msg_before=3']) {
      const response = await s.get(`/api/session?session_id=${sid}&messages=1${query}`)
      expect(response.status).toBe(200)
      const messages = ((await json(response)).session as Json).messages as Json[]
      expect(messages.filter((message) => '_copy_button' in message).map((message) => [message.timestamp, message._copy_button]), query).toEqual([[1002, true]])
    }
  })

  it('serves the shared long-body example exactly as the contract fixture records it', async () => {
    const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).long_body_session as Json
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = (fixture.messages as Json[]).map(({ role, content, timestamp, message_id }) => ({ role, content, timestamp, message_id }))
    await s.deps.sessionStore.save(session)
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=50`))).session as Json).messages
    expect(served).toEqual(fixture.messages)
  })

  it('serves the shared collapsible-prompt example exactly as the contract fixture records it (TAL-452)', async () => {
    const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).collapsible_user_session as Json
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = (fixture.messages as Json[]).map(({ role, content, timestamp, message_id }) => ({ role, content, timestamp, message_id }))
    await s.deps.sessionStore.save(session)
    const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=50`))).session as Json).messages as Json[]
    expect(served.map((m) => m._collapsible ?? null)).toEqual([true, null, null, null])
    expect(served).toEqual(fixture.messages)
  })
})

describe('session detail rewrites media references for display (TAL-186)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('serves the shared media example exactly as the contract fixture records it', async () => {
    const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).media_session as Json
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    // Synthetic paths that exist nowhere: the reply's own MEDIA: token grants the chart, so the URLs are the same on every host.
    session.workspace = String(fixture.workspace)
    session.messages = fixture.stored as Json[]
    await s.deps.sessionStore.save(session)
    for (const query of ['', '&msg_limit=50']) {
      const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages
      const shared = JSON.parse(JSON.stringify(served).replaceAll(sid, String(fixture.session_id))) as Json[]
      expect(shared, query).toEqual(fixture.messages)
    }
  })
})

describe('session detail lifts the Agent\'s image notes out of user rows (TAL-2682)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('shows each prompt\'s typed text and its photos as served attachments, and titles from the typed text', async () => {
    const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).image_notes_session as Json
    // The fixture's photos sit under a synthetic root: here they are real files in the server's workspace, so `/api/media` serves them.
    const root = String(fixture.workspace)
    const ws = realpathSync(s.workspace)
    for (const name of ['cat.png', 'chart.png']) writeFileSync(join(ws, name), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    const encoded = (path: string): string => new URLSearchParams({ path }).toString().slice('path='.length)
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    const stored = JSON.parse(JSON.stringify(fixture.stored).replaceAll(root, ws)) as Json[]
    session.messages = stored
    await s.deps.sessionStore.save(session)
    expect(titleFrom(stored)).toBe('Explain the chart')
    for (const query of ['', '&msg_limit=50']) {
      const served = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages as Json[]
      const users = served.filter((m) => m.role === 'user')
      expect(users.map((m) => m._display_content), query).toEqual(['', 'Explain the chart', 'What breed is this?'])
      const [cat, chart] = users.slice(0, 2).map((m) => (m.attachments as Json[])[0]!.download_url as string)
      expect([cat, chart], query).toEqual(['cat.png', 'chart.png'].map((name) => `./api/media?${new URLSearchParams({ path: join(ws, name), session_id: sid }).toString()}`))
      for (const url of [cat!, chart!]) expect((await s.get(`/${url.slice(2)}`)).status, query).toBe(200)
      // A Windows host's path is lifted too, as a named photo this server cannot serve.
      expect(users[2]!.attachments, query).toEqual([{ name: 'dog.jpg', kind: 'image' }])
      const shared = JSON.parse(JSON.stringify(served).replaceAll(sid, String(fixture.session_id)).replaceAll(encoded(ws), encoded(root)).replaceAll(ws, root)) as Json[]
      expect(shared, query).toEqual(fixture.messages)
    }
  })
})

describe('session detail with legacy string attachments (TAL-277)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  /** A session file as the Python server wrote it: attachments as bare filenames, read back from disk. */
  async function legacySession(attachments: unknown[], pending: unknown[] = []): Promise<{ sid: string; path: string }> {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [
      { role: 'user', content: 'look at this', timestamp: 1000, attachments },
      { role: 'assistant', content: 'seen', timestamp: 1001 },
    ]
    session.pending_attachments = pending
    await s.deps.sessionStore.save(session)
    s.deps.sessionStore.sessions.delete(sid)
    return { sid, path: join(s.state, 'sessions', `${sid}.json`) }
  }

  it('ships bare-filename attachments as filename-only objects in every window without rewriting the file', async () => {
    const upload = { name: 'upload.png', path: '/uploads/upload.png', mime: 'image/png', is_image: true }
    const { sid, path } = await legacySession(['example.png', upload], ['draft.txt'])
    const before = readFileSync(path)
    for (const query of ['', '&msg_limit=120', '&msg_limit=1&msg_before=1']) {
      const res = await s.get(`/api/session?session_id=${sid}&messages=1${query}`)
      expect(res.status).toBe(200)
      const session = (await json(res)).session as Json
      const user = (session.messages as Json[]).find((m) => m.role === 'user')
      expect(user?.attachments).toEqual([{ name: 'example.png', filename: 'example.png', kind: 'image' }, { ...upload, kind: 'image' }])
      expect(session.pending_attachments).toEqual([{ name: 'draft.txt', filename: 'draft.txt', kind: 'file' }])
    }
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  it('classifies every attachment from its mime, else from a mime its name implies (TAL-2507)', async () => {
    const { sid } = await legacySession([
      { name: 'scan', path: '/uploads/scan', mime: 'image/png' },
      { name: 'photo.heic', path: '/uploads/photo.heic' },
      { name: 'Voice note', path: '/uploads/memo.m4a', mime: '' },
      'notes',
    ], [{ name: 'clip.m4a', path: '/uploads/clip.m4a' }])
    const session = (await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json
    const kinds = (attachments: unknown) => (attachments as Json[]).map((a) => a.kind)
    expect(kinds((session.messages as Json[]).find((m) => m.role === 'user')?.attachments)).toEqual(['image', 'image', 'audio', 'file'])
    expect(kinds(session.pending_attachments)).toEqual(['audio'])
  })

  it('still refuses an attachment that is neither a filename nor an object', async () => {
    const { sid } = await legacySession([42])
    expect((await s.get(`/api/session?session_id=${sid}&messages=1`)).status).toBe(500)
  })
})

describe('session detail transcript cursor (TAL-316)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
  })
  afterAll(() => s.close())

  const detail = async (sid: string, query = ''): Promise<Json> => (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
  const contents = (session: Json): unknown[] => (session.messages as Json[]).map((m) => m.content)

  /** A session with one settled turn whose next run is held mid-turn (prose, tool, prose) with its rows partly in state.db. */
  async function runningTurn(): Promise<{ sid: string; streamId: string; release: () => void }> {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'earlier', timestamp: 1000 }, { role: 'assistant', content: 'earlier reply', timestamp: 1001 }])
    let release: () => void = () => undefined
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      emit({ event: 'turn_rows', data: { message_uids: ['read it', 'Reading.', 'A'] } })
      emit({ event: 'token', data: { text: 'Reading.' } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', args: {}, tid: 't1' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', tid: 't1', preview: 'A' } })
      emit({ event: 'token', data: { text: 'Done' } })
      release = () => { resolve(completedTurn([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Reading.', tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 't1', content: 'A' }, { role: 'assistant', content: 'Done' }])) }
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'read it' }))
    const streamId = String(start.stream_id)
    const startedAt = Number(start.pending_started_at)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token' && (f.data as Json).text === 'Done')
    // The Agent has already written the prompt, the first prose segment and the tool round to state.db.
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, tool_calls TEXT, tool_call_id TEXT, tool_name TEXT, reasoning TEXT, message_uid TEXT)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', 1000)
    const call = JSON.stringify([{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{}' } }])
    const rows: [string, string, number, string | null, string | null, string | null][] = [['user', 'earlier', 1000, null, null, null], ['assistant', 'earlier reply', 1001, null, null, null], ['user', 'read it', startedAt + 0.5, null, null, null], ['assistant', 'Reading.', startedAt + 1, call, null, 'Plan the read.'], ['tool', 'A', startedAt + 2, null, 't1', null]]
    for (const [role, content, ts, toolCalls, toolCallId, reasoning] of rows) db.prepare('INSERT INTO messages (session_id, role, content, timestamp, tool_calls, tool_call_id, reasoning, message_uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(sid, role, content, ts, toolCalls, toolCallId, reasoning, content)
    db.close()
    return { sid, streamId, release }
  }

  it('omits a journaled running turn\'s output, keeps its prompt, and resuming from the cursor renders each segment once', async () => {
    const { sid, streamId, release } = await runningTurn()
    const session = await detail(sid)
    expect(contents(session)).toEqual(['earlier', 'earlier reply', 'read it'])
    expect(session.transcript_seq).toEqual({ stream_id: streamId, seq: 0 })
    // Its output is replayed, so no row carries a scene for it (TAL-374).
    expect((session.messages as Json[]).map((m) => (m._anchor_activity_scene as Json | undefined)?.terminal_state)).toEqual([undefined, 'completed', undefined])
    expect(session.message_count).toBe(3)
    // Every window agrees: the omission applies before windowing.
    const window = await detail(sid, '&msg_limit=2')
    expect(window.transcript_seq).toEqual({ stream_id: streamId, seq: 0 })
    expect(contents(window)).toEqual(['earlier reply', 'read it'])
    expect(window.message_count).toBe(3)
    const older = await detail(sid, '&msg_limit=2&msg_before=1')
    expect(contents(older)).toEqual(['earlier'])
    // Resuming from the stated cursor delivers the running turn once, in order.
    const seq = (session.transcript_seq as { seq: number }).seq
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_seq=${String(seq)}`, (f) => f.event === 'token' && (f.data as Json).text === 'Done')
    expect(frames.filter((f) => ['token', 'tool', 'tool_complete'].includes(f.event)).map((f) => `${f.event}:${String((f.data as Json).text ?? (f.data as Json).name)}`))
      .toEqual(['token:Reading.', 'tool:read_file', 'tool_complete:read_file', 'token:Done'])
    const ids = frames.map((f) => f.id).filter(Boolean)
    expect(new Set(ids).size).toBe(ids.length)
    release()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    // A settled session states no cursor and returns its whole transcript.
    const settled = await detail(sid)
    expect(settled.transcript_seq).toBeNull()
    expect(contents(settled)).toContain('Done')
  })

  it('returns the persisted transcript unchanged and no cursor when the running turn has no journal', async () => {
    const { sid, release } = await runningTurn()
    const findRunSummary = vi.spyOn(s.deps.journal, 'findRunSummary').mockResolvedValue(null)
    try {
      const session = await detail(sid)
      expect(session.transcript_seq).toBeNull()
      expect(contents(session)).toEqual(['earlier', 'earlier reply', 'read it', 'Reading.', 'A'])
    } finally {
      findRunSummary.mockRestore()
      release()
    }
  })

  it.each([['branch', 'journaled', true], ['branch', 'unjournaled', false], ['duplicate', 'journaled', true]] as const)('%s copies a %s running chat up to its completed turns, in display and model context (TAL-3263)', async (action, _label, journaled) => {
    const { sid, streamId, release } = await runningTurn()
    const findRunSummary = journaled ? null : vi.spyOn(s.deps.journal, 'findRunSummary').mockResolvedValue(null)
    try {
      const startedAt = Number((await s.deps.sessionStore.get(sid)).pending_started_at)
      const reply = await json(await post(s, `/api/session/${action}`, { session_id: sid }))
      const child = await s.deps.sessionStore.get(String(reply.session_id ?? (reply.session as Json).session_id))
      for (const rows of [child.messages, child.context_messages]) {
        expect(rows.map((m) => m.content)).toEqual(['earlier', 'earlier reply'])
        expect(rows.every((m) => m._turn_id !== streamId && Number(m.timestamp ?? 0) < startedAt)).toBe(true)
      }
    } finally {
      findRunSummary?.mockRestore()
      release()
    }
  })

  it.each([['the Agent has saved', true], ['only the turn holds', false]])('branches and edits at a running prompt %s, by the id the chat shows (TAL-3602)', async (_label, saved) => {
    const { sid, release } = await runningTurn()
    try {
      if (!saved) {
        const db = openStateDb(join(s.state, 'state.db'))
        db.prepare("DELETE FROM messages WHERE session_id = ? AND content NOT LIKE 'earlier%'").run(sid)
        db.close()
      }
      const session = await s.deps.sessionStore.get(sid)
      session.context_messages = structuredClone(session.messages)
      const message_id = ((await detail(sid)).messages as Json[]).find((m) => m.content === 'read it')?.message_id
      const branch = await json(await post(s, '/api/session/branch', { session_id: sid, message_id }))
      const child = await s.deps.sessionStore.get(String(branch.session_id))
      for (const rows of [child.messages, child.context_messages]) expect(rows.map((m) => m.content)).toEqual(['earlier', 'earlier reply', 'read it'])
      expect((await post(s, '/api/session/truncate', { session_id: sid, message_id })).status).toBe(200)
      expect((await s.deps.sessionStore.get(sid)).messages.map((m) => m.content)).toEqual(['earlier', 'earlier reply'])
    } finally { release() }
  })

  it('ships a running turn without a journal as an open running scene of its persisted rows, in every window (TAL-374)', async () => {
    const { sid, release } = await runningTurn()
    const findRunSummary = vi.spyOn(s.deps.journal, 'findRunSummary').mockResolvedValue(null)
    try {
      for (const query of ['', '&msg_limit=50']) {
        const session = await detail(sid, query)
        expect(session.transcript_seq).toBeNull()
        const scenes = (session.messages as Json[]).flatMap((m): [unknown, Json][] => (m._anchor_activity_scene ? [[m.content, m._anchor_activity_scene as Json]] : []))
        expect(scenes.map(([content, scene]) => [content, scene.terminal_state])).toEqual([['earlier reply', 'completed'], ['Reading.', 'running']])
        const running = scenes[1]![1]
        expect(running).toMatchObject({ final_answer: '', expanded_by_default: true, activity_rows_complete: true })
        expect((running.activity_rows as Json[]).map((r) => [r.role, r.text ?? (r.tool as Json).name])).toEqual([['reasoning', 'Plan the read.'], ['prose', 'Reading.'], ['tool', 'read_file']])
        expect(((running.activity_rows as Json[])[2]?.tool as Json).result).toBe('A')
      }
    } finally {
      findRunSummary.mockRestore()
      release()
    }
  })

  it('states no cursor and keeps the persisted turn when its journal missed a frame', async () => {
    const append = Object.getOwnPropertyDescriptor(RunJournalWriter.prototype, 'appendSseEvent')?.value as (this: RunJournalWriter, event: string, data: unknown) => ReturnType<RunJournalWriter['appendSseEvent']>
    const failing = vi.spyOn(RunJournalWriter.prototype, 'appendSseEvent').mockImplementation(function (this: RunJournalWriter, event: string, data: unknown) {
      if (event === 'tool') throw new Error('disk full')
      return append.call(this, event, data)
    })
    let turn: Awaited<ReturnType<typeof runningTurn>> | null = null
    try {
      turn = await runningTurn()
    } finally {
      failing.mockRestore()
    }
    try {
      const session = await detail(turn.sid)
      expect(session.transcript_seq).toBeNull()
      expect(contents(session)).toEqual(['earlier', 'earlier reply', 'read it', 'Reading.', 'A'])
    } finally {
      turn.release()
    }
  })

  it('an idle session states no cursor', async () => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'hi', timestamp: 10 }, { role: 'assistant', content: 'hello', timestamp: 11 }])
    const session = await detail(sid)
    expect(session.transcript_seq).toBeNull()
    expect(contents(session)).toEqual(['hi', 'hello'])
  })
})

describe('another writer\'s state.db rows while a Web turn runs (TAL-3604)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
  })
  afterAll(() => s.close())

  /** Commits one row and returns its message uid. */
  function commit(sid: string, role: string, content: string, timestamp: number): string {
    const db = openStateDb(join(s.state, 'state.db'))
    try {
      db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, message_uid TEXT)')
      db.prepare('INSERT OR IGNORE INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', 1000)
      const uid = `${sid}:${content}`
      db.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)').run(sid, role, content, timestamp, uid)
      return uid
    } finally { db.close() }
  }
  const contents = async (sid: string, query = ''): Promise<unknown[]> => (((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages as Json[]).map((m) => m.content)

  /** A chat whose next turn has saved its prompt and a first reply, all reported, and is held there. A Stop hands back `stopped`. */
  async function runningTurn(stopped: Promise<Json[]> = Promise.resolve([])): Promise<{ sid: string; streamId: string; startedAt: number; emit: (event: string, data: Json) => void; finish: () => Promise<void> }> {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'earlier', timestamp: 1000 }, { role: 'assistant', content: 'earlier reply', timestamp: 1001 }])
    commit(sid, 'user', 'earlier', 1000)
    commit(sid, 'assistant', 'earlier reply', 1001)
    let release: () => void = () => undefined
    let send: (event: string, data: Json) => void = () => undefined
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      send = (event, data) => { emit({ event, data }) }
      const now = Date.now() / 1000
      send('turn_rows', { message_uids: [commit(sid, 'user', 'prompt', now)] })
      send('turn_rows', { message_uids: [commit(sid, 'assistant', 'Reading.', now)] })
      send('token', { text: 'Reading.' })
      const turn = [{ role: 'user', content: str(params.user_message), message_uid: `${sid}:prompt` }, { role: 'assistant', content: 'Reading.', message_uid: `${sid}:Reading.` }]
      release = () => {
        const done = { role: 'assistant', content: 'Done', message_uid: commit(sid, 'assistant', 'Done', Date.now() / 1000) }
        send('turn_rows', { message_uids: [done.message_uid] })
        resolve(completedTurn([...params.conversation_history, ...turn, done]))
      }
      opts.signal?.addEventListener('abort', () => { void stopped.then((messages) => { resolve({ ...completedTurn(messages), status: 'cancelled' }) }) })
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'prompt' }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    return { sid, streamId, startedAt: Number(start.pending_started_at), emit: send, finish: async () => {
      release()
      await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    } }
  }

  it('shows them at once after the prompt and keeps them there when the turn settles, in full and windowed reads', async () => {
    const { sid, startedAt, finish } = await runningTurn()
    commit(sid, 'user', 'CLI meanwhile', startedAt + 1)
    commit(sid, 'assistant', 'CLI reply', startedAt + 2)
    for (const query of ['', '&msg_limit=50']) expect(await contents(sid, query)).toEqual(['earlier', 'earlier reply', 'prompt', 'CLI meanwhile', 'CLI reply'])
    await finish()
    for (const query of ['', '&msg_limit=50']) expect(await contents(sid, query)).toEqual(['earlier', 'earlier reply', 'prompt', 'CLI meanwhile', 'CLI reply', 'Reading.', 'Done'])
    // The model reads them in the same order, so a later cut in the chat cuts there too.
    expect((await s.deps.sessions.readModelContext(await s.deps.sessionStore.get(sid))).map((m) => m.content)).toEqual(await contents(sid))
  })

  it('keeps them, and none of the turn\'s own rows, when the turn is stopped', async () => {
    const { sid, streamId, startedAt } = await runningTurn()
    commit(sid, 'user', 'CLI meanwhile', startedAt + 1)
    expect((await s.get(`/api/chat/cancel?stream_id=${streamId}`)).status).toBe(200)
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end' || f.event === 'cancel')
    expect(await contents(sid)).toEqual(['earlier', 'earlier reply', 'prompt', 'CLI meanwhile', 'Reading.', ''])
  })

  it('keeps their order when the Agent hands back a stopped turn after its first settlement', async () => {
    let handBack: (messages: Json[]) => void = () => undefined
    const { sid, streamId, startedAt } = await runningTurn(new Promise((resolve) => { handBack = resolve }))
    commit(sid, 'user', 'CLI first', startedAt + 1)
    expect((await s.get(`/api/chat/cancel?stream_id=${streamId}`)).status).toBe(200)
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end' || f.event === 'cancel')
    commit(sid, 'user', 'CLI second', startedAt + 2)
    handBack([['user', 'earlier'], ['assistant', 'earlier reply'], ['user', 'prompt'], ['assistant', 'Reading.']].map(([role, content]) => ({ role, content })))
    await s.deps.turns.finished(streamId)
    expect(await contents(sid)).toEqual(['earlier', 'earlier reply', 'prompt', 'CLI first', 'CLI second', 'Reading.', ''])
    const context = (await s.deps.sessions.readModelContext(await s.deps.sessionStore.get(sid))).map((m) => m.content)
    expect(context).toEqual(['earlier', 'earlier reply', 'prompt', 'CLI first', 'CLI second', 'Reading.'])
  })

  it('asks the Agent about a row no frame has reported yet, so the turn\'s own never shows as another writer\'s', async () => {
    const { sid, startedAt, finish } = await runningTurn()
    const own = commit(sid, 'assistant', 'Saved ahead of its frame', startedAt + 1)
    commit(sid, 'user', 'CLI meanwhile', startedAt + 2)
    sidecar.respond('chat.turn_rows', () => ({ message_uids: [own] }))
    try {
      for (const query of ['&msg_limit=50', '']) expect(await contents(sid, query)).toEqual(['earlier', 'earlier reply', 'prompt', 'CLI meanwhile'])
    } finally { sidecar.respond('chat.turn_rows', undefined) }
    await finish()
  })

  it('journals which rows are the turn\'s and sends no client the record', async () => {
    const { sid, streamId, finish } = await runningTurn()
    await finish()
    const journaled = (await s.deps.journal.readRunEvents(sid, streamId)).filter((e) => e.event === 'turn_rows').flatMap((e) => (e.payload as { message_uids: string[] }).message_uids)
    expect(journaled).toEqual([`${sid}:prompt`, `${sid}:Reading.`, `${sid}:Done`])
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    expect(frames.map((f) => f.event)).toContain('token')
    expect(frames.map((f) => f.event)).not.toContain('turn_rows')
  })
})

describe('session detail keeps the running turn\'s prompt (TAL-368)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
  })
  afterAll(() => s.close())

  const detail = async (sid: string, query = ''): Promise<Json> => (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
  const users = (session: Json): Json[] => (session.messages as Json[]).filter((m) => m.role === 'user')

  /** A deferred-save turn held after its first token; the Agent has written nothing to state.db. */
  async function heldTurn(message: string, history: Json[], attachments?: Json[]): Promise<{ sid: string; streamId: string; startedAt: number; release: () => void }> {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, history)
    let release: () => void = () => undefined
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      emit({ event: 'turn_rows', data: { message_uids: ['prompt', 'step one', 'step two', 'step three'] } })
      emit({ event: 'token', data: { text: 'Agent is still working.' } })
      const turn = [{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Agent is still working.' }]
      release = () => { resolve(completedTurn(turn)) }
      opts.signal?.addEventListener('abort', () => { resolve({ ...completedTurn(turn.slice(0, 1)), status: 'cancelled' }) })
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message, ...(attachments ? { attachments } : {}) }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    return { sid, streamId, startedAt: Number(start.pending_started_at), release }
  }

  const history = [{ role: 'user', content: 'continue', timestamp: 1000 }, { role: 'assistant', content: 'earlier reply', timestamp: 1001 }]

  it('shows the pending prompt exactly once, last, in full and windowed reads, and settles to one canonical row', async () => {
    const { sid, streamId, release } = await heldTurn('Unique pending follow-up', history, [{ name: 'notes.txt', path: '/tmp/notes.txt', mime: 'text/plain' }])
    expect((await s.deps.sessionStore.get(sid)).messages).toHaveLength(2)
    for (const session of [await detail(sid), await detail(sid, '&msg_limit=1')]) {
      const last = (session.messages as Json[]).at(-1)
      expect(last).toMatchObject({ role: 'user', content: 'Unique pending follow-up', _turn_id: streamId, _active_turn_user: true })
      expect(JSON.stringify(last?.attachments)).toContain('notes.txt')
      expect(users(session).filter((m) => m.content === 'Unique pending follow-up')).toHaveLength(1)
      expect(session.message_count).toBe(3)
      expect(session.transcript_seq).toEqual({ stream_id: streamId, seq: 0 })
    }
    // The projection is a read: deferred save still holds the prompt back from the sidecar.
    expect((await s.deps.sessionStore.get(sid)).messages).toHaveLength(2)
    release()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    const res = await s.get(`/api/session?session_id=${sid}&messages=1`)
    expect(res.status, await res.clone().text()).toBe(200)
    const settled = users((await json(res)).session as Json)
    expect(settled.map((m) => m.content)).toEqual(['continue', 'Unique pending follow-up'])
    expect(settled[1]?.attachments).toEqual([{ name: 'notes.txt', path: '/tmp/notes.txt', mime: 'text/plain', kind: 'file' }])
    expect(settled.some((m) => m._active_turn_user)).toBe(false)
  })

  it('keeps a repeated prompt distinct from identical older text', async () => {
    const { sid, release } = await heldTurn('continue', history)
    try {
      const session = await detail(sid)
      expect(users(session).map((m) => m.content)).toEqual(['continue', 'continue'])
      expect(users(session)[1]?._active_turn_user).toBe(true)
    } finally {
      release()
    }
  })

  it('keeps the Agent\'s state.db prompt once, stamped as the running turn with its attachments', async () => {
    const { sid, streamId, startedAt, release } = await heldTurn('from state db', history, [{ name: 'plan.md', path: '/tmp/plan.md', mime: 'text/markdown' }])
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, tool_calls TEXT, tool_call_id TEXT, tool_name TEXT, message_uid TEXT)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', 1000)
    for (const [role, content, ts] of [['user', 'continue', 1000], ['assistant', 'earlier reply', 1001], ['user', '[Workspace::v1: /tmp/ws]\nfrom state db', startedAt + 0.5]] as const) db.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)').run(sid, role, content, ts, ts > startedAt && role === 'user' ? 'prompt' : content)
    db.close()
    try {
      const prompts = users(await detail(sid))
      expect(prompts.map((m) => m.content)).toEqual(['continue', 'from state db'])
      expect(prompts[1]).toMatchObject({ _turn_id: streamId, _active_turn_user: true, attachments: [{ name: 'plan.md', path: '/tmp/plan.md', mime: 'text/markdown' }] })
      // Without a journal the persisted rows stand as they are, still with one prompt.
      const findRunSummary = vi.spyOn(s.deps.journal, 'findRunSummary').mockResolvedValue(null)
      try {
        expect(users(await detail(sid)).map((m) => m.content)).toEqual(['continue', 'from state db'])
      } finally {
        findRunSummary.mockRestore()
      }
    } finally {
      release()
    }
  })

  it('keeps the prompt in a limited window of a long running turn without a journal', async () => {
    const { sid, streamId, startedAt, release } = await heldTurn('long degraded run', history)
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, tool_calls TEXT, tool_call_id TEXT, tool_name TEXT, message_uid TEXT)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', 1000)
    for (const [role, content, ts] of [['user', 'continue', 1000], ['assistant', 'earlier reply', 1001], ['user', 'long degraded run', startedAt + 0.1], ['assistant', 'step one', startedAt + 1], ['assistant', 'step two', startedAt + 2], ['assistant', 'step three', startedAt + 3]] as const) db.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)').run(sid, role, content, ts, ts > startedAt && role === 'user' ? 'prompt' : content)
    db.close()
    const findRunSummary = vi.spyOn(s.deps.journal, 'findRunSummary').mockResolvedValue(null)
    try {
      const window = await detail(sid, '&msg_limit=1')
      expect((window.messages as Json[]).map((m) => m.content)).toEqual(['long degraded run', 'step one', 'step two', 'step three'])
      expect((window.messages as Json[])[0]).toMatchObject({ _turn_id: streamId, _active_turn_user: true })
      expect(window._messages_offset).toBe(2)
      // The older page ends before the prompt, so the prompt is never delivered twice.
      expect((await detail(sid, '&msg_limit=10&msg_before=2')).messages as Json[]).toHaveLength(2)
    } finally {
      findRunSummary.mockRestore()
      release()
    }
  })

  it('projects the prompt without a journal, and a cancelled turn settles to one row with its attachments', async () => {
    const { sid, streamId } = await heldTurn('cancel me', history, [{ name: 'cat.png', path: '/tmp/cat.png', mime: 'image/png' }])
    const findRunSummary = vi.spyOn(s.deps.journal, 'findRunSummary').mockResolvedValue(null)
    try {
      const session = await detail(sid)
      expect(session.transcript_seq).toBeNull()
      expect(users(session).map((m) => m.content)).toEqual(['continue', 'cancel me'])
    } finally {
      findRunSummary.mockRestore()
    }
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'cancel')
    const settled = users(await detail(sid))
    expect(settled.map((m) => m.content)).toEqual(['continue', 'cancel me'])
    expect(JSON.stringify(settled[1]?.attachments)).toContain('cat.png')
    expect(settled[1]?._active_turn_user).toBeUndefined()
  })
})

describe('session detail resolves each tool call\'s outcome (TAL-313)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const RUN = 'tool-run-live'
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  /** One turn per persisted shape: OpenAI calls (one failing), an Anthropic `tool_use` call, a call only the session-level list holds, and a running turn. */
  const transcript: Json[] = [
    { role: 'user', content: 'Read a.txt and run the tests', message_id: 'tool-user-openai', timestamp: 2000, _turn_id: 'tool-run-openai' },
    { role: 'assistant', content: '', message_id: 'tool-openai-calls', timestamp: 2001, _turn_id: 'tool-run-openai', tool_calls: [call('call-read', 'read_file', { path: 'a.txt' }), call('call-exit', 'terminal', { command: 'make test' })] },
    { role: 'tool', message_id: 'result-call-read', tool_call_id: 'call-read', content: 'A contents', timestamp: 2002, _turn_id: 'tool-run-openai' },
    { role: 'tool', message_id: 'result-call-exit', tool_call_id: 'call-exit', content: '{"exit_code": 2, "output": "1 failed"}', timestamp: 2003, _turn_id: 'tool-run-openai' },
    { role: 'assistant', content: 'a.txt is read; one test fails.', message_id: 'tool-openai-answer', timestamp: 2004, _turn_id: 'tool-run-openai' },
    { role: 'user', content: 'Search for TODOs', message_id: 'tool-user-anthropic', timestamp: 2010, _turn_id: 'tool-run-anthropic' },
    { role: 'assistant', content: [{ type: 'text', text: 'Searching.' }, { type: 'tool_use', id: 'toolu-search', name: 'search_files', input: { pattern: 'TODO' } }], message_id: 'tool-anthropic-calls', timestamp: 2011, _turn_id: 'tool-run-anthropic' },
    { role: 'tool', message_id: 'result-toolu-search', tool_use_id: 'toolu-search', content: '{"error": "permission denied"}', timestamp: 2012, _turn_id: 'tool-run-anthropic' },
    { role: 'assistant', content: 'The search failed.', message_id: 'tool-anthropic-answer', timestamp: 2013, _turn_id: 'tool-run-anthropic' },
    { role: 'user', content: 'What day is it?', message_id: 'tool-user-session', timestamp: 2020, _turn_id: 'tool-run-session' },
    { role: 'assistant', content: 'Checking.', message_id: 'tool-session-calls', timestamp: 2021, _turn_id: 'tool-run-session' },
    { role: 'tool', message_id: 'result-call-date', content: 'Sat Sep 27', timestamp: 2022, _turn_id: 'tool-run-session' },
    { role: 'assistant', content: 'It is Saturday.', message_id: 'tool-session-answer', timestamp: 2023, _turn_id: 'tool-run-session' },
    { role: 'user', content: 'Run the build', message_id: 'tool-user-live', timestamp: 2030, _turn_id: RUN },
    { role: 'assistant', content: 'Building.', message_id: 'tool-live-calls', timestamp: 2031, _turn_id: RUN, tool_calls: [call('call-build', 'terminal', { command: 'make' })] },
  ]
  /** The live stream recorded these at settlement; the Anthropic call predates durations. */
  const sessionToolCalls: Json[] = [
    { name: 'read_file', snippet: 'A contents', tid: 'call-read', assistant_msg_idx: 1, args: { path: 'a.txt' }, is_error: false, duration: 1.25 },
    { name: 'terminal', snippet: '{"exit_code": 2, "output": "1 failed"}', tid: 'call-exit', assistant_msg_idx: 1, args: { command: 'make test' }, is_error: true, duration: 3.5 },
    { name: 'search_files', snippet: '{"error": "permission denied"}', tid: 'toolu-search', assistant_msg_idx: 6, args: { pattern: 'TODO' } },
    { name: 'terminal', snippet: 'Sat Sep 27', tid: 'call-date', assistant_msg_idx: 10, args: { command: 'date' }, is_error: false, duration: 0.42 },
  ]

  async function seeded(): Promise<string> {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.tool_calls = structuredClone(sessionToolCalls)
    session.title = 'Tool outcomes'
    session.active_stream_id = RUN
    await s.deps.sessionStore.save(session)
    s.deps.registry.liveIds.add(RUN)
    return sid
  }
  const detail = async (sid: string, query = ''): Promise<Json> => (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
  const callsById = (session: Json): Map<string, Json[]> => new Map((session.messages as Json[]).filter((m) => m.role === 'assistant').map((m) => [str(m.message_id), (m.tool_calls as Json[] | undefined) ?? []]))
  const outcomes = (calls: Json[] | undefined) => (calls ?? []).map((c) => ({ id: c.id, name: (c.function as Json).name, done: c.done, is_error: c.is_error, duration: c.duration, result: c.result }))

  it('ships done, is_error, duration and result on every call in every persisted shape, the same in every window', async () => {
    const sid = await seeded()
    try {
      const full = await detail(sid)
      const calls = callsById(full)
      expect(outcomes(calls.get('tool-openai-calls'))).toEqual([
        { id: 'call-read', name: 'read_file', done: true, is_error: false, duration: 1.25, result: 'A contents' },
        { id: 'call-exit', name: 'terminal', done: true, is_error: true, duration: 3.5, result: '{"exit_code": 2, "output": "1 failed"}' },
      ])
      // The Anthropic call joins tool_calls in the OpenAI shape; its content blocks stay as written. It predates durations.
      expect(outcomes(calls.get('tool-anthropic-calls'))).toEqual([{ id: 'toolu-search', name: 'search_files', done: true, is_error: true, duration: null, result: '{"error": "permission denied"}' }])
      expect((full.messages as Json[]).find((m) => m.message_id === 'tool-anthropic-calls')?.content).toMatchObject(transcript[6]?.content as Json[])
      // A call only the session-level list recorded joins its owning assistant row.
      expect(outcomes(calls.get('tool-session-calls'))).toEqual([{ id: 'call-date', name: 'terminal', done: true, is_error: false, duration: 0.42, result: 'Sat Sep 27' }])
      // The running turn's unanswered call is not done.
      expect(outcomes(calls.get('tool-live-calls'))).toEqual([{ id: 'call-build', name: 'terminal', done: false, is_error: false, duration: null, result: null }])
      // Answers carry no tool calls.
      expect(calls.get('tool-openai-answer')).toEqual([])
      // Each completed turn's scene shows the same outcomes.
      const sceneTools = (id: string) => (((full.messages as Json[]).find((m) => m.message_id === id)?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool').map((r) => { const t = r.tool as Json; return [t.id, t.done, t.is_error, t.duration] })
      expect(sceneTools('tool-openai-answer')).toEqual([['call-read', true, false, 1.25], ['call-exit', true, true, 3.5]])
      expect(sceneTools('tool-anthropic-answer')).toEqual([['toolu-search', true, true, null]])
      expect(sceneTools('tool-session-answer')).toEqual([['call-date', true, false, 0.42]])
      // Every window resolves the same values as the full detail.
      for (const query of ['&msg_limit=2', '&msg_limit=3&msg_before=8', '&msg_limit=1&msg_before=2', '&msg_limit=2&msg_before=11']) {
        const window = callsById(await detail(sid, query))
        expect(window.size).toBeGreaterThan(0)
        for (const [id, windowCalls] of window) expect(windowCalls, `${query} ${id}`).toEqual(calls.get(id))
      }
      // The projection writes nothing back: stored rows keep their persisted shape.
      const stored = JSON.parse(readFileSync(sessionPath(s.deps.sessionStore, sid), 'utf8')) as Json
      expect(stored.messages).toEqual(transcript)
      expect(stored.tool_calls).toEqual(sessionToolCalls)
    } finally {
      s.deps.registry.liveIds.delete(RUN)
    }
  })

  it('matches the shared contract fixture', async () => {
    const sid = await seeded()
    try {
      const full = await detail(sid)
      const fixture = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as Json).tool_outcomes_session as Json
      const actual = Object.fromEntries(Object.keys(fixture).map((key) => [key, full[key]]))
      expect({ ...actual, session_id: fixture.session_id }).toEqual(fixture)
    } finally {
      s.deps.registry.liveIds.delete(RUN)
    }
  })
})

describe('workspace routes preserve unresolved config state (TAL-730)', () => {
  it('leaves registry bytes intact across GET and refused writes, then supports local mutations after recovery', async () => {
    const s = await bootTestServer()
    try {
      const root = realpathSync(s.workspace)
      const entries = ['first', 'second'].map((name) => ({ path: join(root, name), name }))
      for (const entry of entries) mkdirSync(entry.path)
      const added = join(root, 'added')
      mkdirSync(added)
      const file = join(s.state, 'workspaces.json')
      const bytes = JSON.stringify(entries, null, 4) + '\n'
      writeFileSync(file, bytes)
      const config = vi.spyOn(s.deps.agentConfig, 'peekResolved').mockReturnValue(null)
      // The registry entries the list shows, without the row fields TAL-2141 derives from them.
      const registry = async (response?: Response) => ((await json(response ?? await s.get('/api/workspaces'))).workspaces as { path: string; name: string }[]).map(({ path, name }) => ({ path, name }))
      try {
        const listed = await s.get('/api/workspaces')
        expect(listed.status).toBe(200)
        expect(await registry(listed)).not.toEqual(entries)
        expect(readFileSync(file, 'utf8')).toBe(bytes)
        for (const [route, body, status] of [
          ['remove', { path: entries[0]!.path }, 503],
          ['rename', { path: entries[0]!.path, name: 'Renamed' }, 503],
          ['reorder', { paths: entries.map((entry) => entry.path).reverse() }, 503],
          ['add', { path: added }, 400],
        ] as const) {
          const response = await post(s, `/api/workspaces/${route}`, body)
          expect(response.status, route).toBe(status)
          if (status === 503) expect((await json(response)).error).toBe('config.yaml is unavailable; retry')
          expect(readFileSync(file, 'utf8'), route).toBe(bytes)
        }
        config.mockReturnValue({})
        expect(await registry()).toEqual(entries)
        expect((await post(s, '/api/workspaces/add', { path: added, name: 'Added' })).status).toBe(200)
        expect((await post(s, '/api/workspaces/rename', { path: entries[0]!.path, name: 'Renamed' })).status).toBe(200)
        const paths = [added, entries[1]!.path, entries[0]!.path]
        expect((await post(s, '/api/workspaces/reorder', { paths })).status).toBe(200)
        expect(await registry()).toEqual([
          { path: added, name: 'Added' }, entries[1], { path: entries[0]!.path, name: 'Renamed' },
        ])
        expect((await post(s, '/api/workspaces/remove', { path: added })).status).toBe(200)
        expect(await registry()).toEqual([entries[1], { path: entries[0]!.path, name: 'Renamed' }])
      } finally { config.mockRestore() }
    } finally { await s.close() }
  })
})

describe('chat header place label', () => {
  it('ships the workspace label, then the profile display name, then null on session detail', async () => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar })
    try {
      const root = realpathSync(s.state)
      sidecar.respond('profiles.list', () => ({
        profiles: [{ name: 'default', path: root, is_default: true, display_name: 'Personal', gateway_running: false,
          model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 }],
      }))
      const session = await s.deps.sessionStore.newSession({ workspace: root, profile: 'default' })
      const detail = async () => (await json(await s.get(`/api/session?session_id=${session.session_id}`))).session as Json

      expect((await detail()).place_label).toBe(root.split('/').at(-1))
      // The store fills missing workspaces with the execution default. Exercise a workspace-less projection directly
      // with the same resident session to cover the fallback without changing the persisted workspace contract.
      session.workspace = ''
      expect((await detail()).place_label).toBe('Personal')
      session.profile = null
      expect((await detail()).place_label).toBeNull()
    } finally {
      await s.close()
    }
  })
})

describe('server-resolved workspace display names (TAL-303)', () => {
  it('ships the registered name, else the basename, on detail, list and search rows, from each session profile\'s registry', async () => {
    const s = await bootTestServer()
    try {
      const root = realpathSync(s.state)
      const [registered, unregistered, home, unnamed] = ['src/talaria-main', 'src/scratch', 'home-ws', 'src/unnamed'].map((p) => join(root, p))
      for (const dir of [registered!, unregistered!, home!, unnamed!]) mkdirSync(dir, { recursive: true })
      const registry = [{ path: registered, name: 'Talaria' }, { path: home, name: 'default' }, { path: unnamed, name: '' }]
      writeFileSync(join(s.state, 'workspaces.json'), JSON.stringify(registry))
      // The `work` profile names the same folder differently; its rows follow its own registry.
      const workState = join(s.state, 'profiles', 'work', 'webui_state')
      mkdirSync(workState, { recursive: true })
      writeFileSync(join(workState, 'workspaces.json'), JSON.stringify([{ path: registered, name: 'Work Talaria' }]))
      // Its config.yaml exists but has never been read, so its terminal backend is still unknown: a label grants no access, so
      // the name holds on the first read too.
      writeFileSync(join(s.state, 'profiles', 'work', 'config.yaml'), 'model: work-model\n')
      const dir = sessionDirectory(s.deps.sessionStore)
      mkdirSync(dir, { recursive: true })
      const base = { title: 'needle', message_count: 1, last_message_at: 100, updated_at: 100, archived: false }
      const rows = [
        { ...base, session_id: 'ws-registered', workspace: registered, profile: 'default' },
        { ...base, session_id: 'ws-unregistered', workspace: unregistered, profile: 'default' },
        { ...base, session_id: 'ws-home', workspace: home, profile: 'default' },
        { ...base, session_id: 'ws-unnamed', workspace: unnamed, profile: 'default' },
        { ...base, session_id: 'ws-work', workspace: registered, profile: 'work' },
        { ...base, session_id: 'ws-ghost', workspace: registered, profile: 'ghost' },
      ]
      for (const row of rows) writeFileSync(join(dir, `${row.session_id}.json`), JSON.stringify({ ...row, messages: [{ role: 'user', content: 'needle' }] }))
      writeFileSync(sessionIndexPath(s.deps.sessionStore), JSON.stringify(rows))
      const want = { 'ws-registered': 'Talaria', 'ws-unregistered': 'scratch', 'ws-home': 'Home', 'ws-unnamed': 'unnamed', 'ws-work': 'Work Talaria', 'ws-ghost': 'talaria-main' }
      for (const path of ['/api/sessions?all_profiles=1', '/api/sessions/search?q=needle&all_profiles=1', '/api/sessions/search?q=&all_profiles=1']) {
        const listed = (await json(await s.get(path))).sessions as Json[]
        expect(Object.fromEntries(listed.map((r) => [r.session_id, r.workspace_name])), path).toEqual(want)
      }
      // Naming reads a registry; it never creates a profile's state for a row that names one without any.
      expect(existsSync(join(s.state, 'profiles', 'ghost'))).toBe(false)
      for (const sid of ['ws-registered', 'ws-unregistered', 'ws-home', 'ws-unnamed']) {
        const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
        expect(detail.workspace_name, sid).toBe(want[sid as keyof typeof want])
      }
      // Pickers read the same names: no registry entry is ever nameless.
      const listedWorkspaces = (await json(await s.get('/api/workspaces'))).workspaces as Json[]
      expect(listedWorkspaces.map((w) => [w.path, w.name])).toEqual([[registered, 'Talaria'], [home, 'Home'], [unnamed, 'unnamed']])
      // A rename shows on the next read.
      expect((await post(s, '/api/workspaces/rename', { path: registered, name: 'Renamed' })).status).toBe(200)
      expect(((await json(await s.get('/api/session?session_id=ws-registered'))).session as Json).workspace_name).toBe('Renamed')
    } finally {
      await s.close()
    }
  })
})

describe('session detail ships each tool result view (TAL-315)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  /** One turn per result shape the ticket names: a terminal result, a nested JSON string, an array of text parts, plain text. */
  const transcript: Json[] = [
    { role: 'user', content: 'Build, read, search and date', message_id: 'view-user', timestamp: 3000, _turn_id: 'view-run' },
    { role: 'assistant', content: '', message_id: 'view-calls', timestamp: 3001, _turn_id: 'view-run', tool_calls: [
      call('call-make', 'terminal', { command: 'make' }), call('call-nested', 'read_file', { path: 'notes.txt' }), call('call-parts', 'web_search', { query: 'hermes' }), call('call-date', 'terminal', { command: 'date' }),
    ] },
    { role: 'tool', message_id: 'result-call-make', tool_call_id: 'call-make', content: '{"output": "built\\nok", "stderr": "warning: deprecated", "exit_code": 2, "error": null, "approval": "Command was flagged (synthetic pattern) and auto-approved by an approval the user gave earlier in this session."}', timestamp: 3002, _turn_id: 'view-run' },
    { role: 'tool', message_id: 'result-call-nested', tool_call_id: 'call-nested', content: JSON.stringify(JSON.stringify({ content: 'line one\nline two' })), timestamp: 3003, _turn_id: 'view-run' },
    { role: 'tool', message_id: 'result-call-parts', tool_call_id: 'call-parts', content: '[{"type": "text", "text": "first"}, {"type": "text", "text": "second"}]', timestamp: 3004, _turn_id: 'view-run' },
    { role: 'tool', message_id: 'result-call-date', tool_call_id: 'call-date', content: 'Sat Sep 27', timestamp: 3005, _turn_id: 'view-run' },
    { role: 'assistant', content: 'Done.', message_id: 'view-answer', timestamp: 3006, _turn_id: 'view-run' },
  ]

  it('matches the shared contract fixture in full detail and every window, on the calls and the scene alike', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'Tool result views'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_result_views as Json
    const expected = fixture.expected as Json
    for (const query of ['', '&msg_limit=50']) {
      const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
      const messages = served.messages as Json[]
      expect(messages, query).toEqual((fixture.session as Json).messages)
      const calls = messages.find((m) => m.message_id === 'view-calls')?.tool_calls as Json[]
      expect(Object.fromEntries(calls.map((c) => [c.id, c.result_view])), query).toEqual(expected)
      const rows = ((messages.find((m) => m.message_id === 'view-answer')?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool')
      expect(Object.fromEntries(rows.map((r) => [(r.tool as Json).id, (r.tool as Json).result_view])), query).toEqual(expected)
    }
  })
})

describe('session detail ships read_file and search_files sections (TAL-2323)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  /** A cut-short read, a path-grouped content search, a count search, a repeat read and a wrapped archive read, as Agent v0.23 returns them. */
  const transcript: Json[] = [
    { role: 'user', content: 'Read app.ts and find run', message_id: 'file-user', timestamp: 6000, _turn_id: 'file-run' },
    { role: 'assistant', content: '', message_id: 'file-calls', timestamp: 6001, _turn_id: 'file-run', tool_calls: [
      call('call-read', 'read_file', { path: 'src/app.ts', offset: 12, limit: 2 }), call('call-search', 'search_files', { pattern: 'run' }),
      call('call-count', 'search_files', { pattern: 'run', output_mode: 'count' }), call('call-again', 'read_file', { path: 'src/app.ts', offset: 12, limit: 2 }),
      call('call-archive', 'read_file', { path: '/home/u/.hermes/cache/tool_results/call_1.json' }),
    ] },
    { role: 'tool', message_id: 'result-call-read', tool_call_id: 'call-read', content: JSON.stringify({ content: '12|import { run } from \'./run\'\n13|run(2)', total_lines: 40, file_size: 600, truncated: true, hint: 'Use offset=14 to continue reading (showing 12-13 of 40 lines)' }), timestamp: 6002, _turn_id: 'file-run' },
    { role: 'tool', message_id: 'result-call-search', tool_call_id: 'call-search', content: JSON.stringify({ total_count: 5, matches_format: 'path-grouped', matches_text: 'src/app.ts\n  1: import { run } from \'./run\'\n  13: run(2)\nsrc/run.ts\n  1: export function run(n: number) {}\n  4: run(0)\n  9: run(1)' }), timestamp: 6003, _turn_id: 'file-run' },
    { role: 'tool', message_id: 'result-call-count', tool_call_id: 'call-count', content: JSON.stringify({ total_count: 5, counts: { 'src/app.ts': 2, 'src/run.ts': 3 } }), timestamp: 6004, _turn_id: 'file-run' },
    { role: 'tool', message_id: 'result-call-again', tool_call_id: 'call-again', content: JSON.stringify({ status: 'unchanged', message: 'File unchanged since last read.', path: 'src/app.ts', dedup: true, content_returned: false }), timestamp: 6005, _turn_id: 'file-run' },
    // TAL-2686: Agent v0.23.3 paging a pruned tool-result archive, a long line wrapped into numbered lines of 20 characters.
    { role: 'tool', message_id: 'result-call-archive', tool_call_id: 'call-archive', content: JSON.stringify({ content: `1|${'a'.repeat(20)}\n2|tail`, total_lines: 2, file_size: 24, truncated: false, extracted_document: true, long_lines_wrapped_at: 20 }), timestamp: 6006, _turn_id: 'file-run' },
    { role: 'assistant', content: 'Done.', message_id: 'file-answer', timestamp: 6007, _turn_id: 'file-run' },
  ]

  it('matches the shared contract fixture in full detail and every window, on the calls and the scene alike', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'Tool file views'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_file_views as Json
    const expected = fixture.expected as Json
    expect(expected['call-again']).toEqual({ text: 'Unchanged since the last read' })
    for (const query of ['', '&msg_limit=50']) {
      const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
      const messages = served.messages as Json[]
      expect(messages, query).toEqual((fixture.session as Json).messages)
      const calls = messages.find((m) => m.message_id === 'file-calls')?.tool_calls as Json[]
      expect(Object.fromEntries(calls.map((c) => [c.id, c.result_view])), query).toEqual(expected)
      const rows = ((messages.find((m) => m.message_id === 'file-answer')?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool')
      expect(Object.fromEntries(rows.map((r) => [(r.tool as Json).id, (r.tool as Json).result_view])), query).toEqual(expected)
    }
  })
})

describe('session detail ships web_search, x_search and web_extract sections (TAL-2324)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  /** A web search, an X search with an inline citation, and an extract with one page read and one blocked, as Agent v0.23 returns them. */
  const transcript: Json[] = [
    { role: 'user', content: 'Search for Hermes', message_id: 'web-user', timestamp: 7000, _turn_id: 'web-run' },
    { role: 'assistant', content: '', message_id: 'web-calls', timestamp: 7001, _turn_id: 'web-run', tool_calls: [
      call('call-web', 'web_search', { query: 'hermes agent' }), call('call-x', 'x_search', { query: 'hermes agent' }),
      call('call-extract', 'web_extract', { urls: ['https://example.com/hermes', 'https://blocked.example/'] }),
    ] },
    { role: 'tool', message_id: 'result-call-web', tool_call_id: 'call-web', content: JSON.stringify({ success: true, data: { web: [{ title: 'Hermes Agent', url: 'https://www.example.com/hermes', description: 'An open agent.', position: 1 }, { title: 'Docs', url: 'https://docs.example.org/start', description: 'Getting started.', position: 2 }] } }), timestamp: 7002, _turn_id: 'web-run' },
    { role: 'tool', message_id: 'result-call-x', tool_call_id: 'call-x', content: JSON.stringify({ success: true, provider: 'xai', tool: 'x_search', query: 'hermes agent', answer: 'People **like** it.', citations: ['https://x.com/a/status/1', 'https://x.com/b/status/2'], inline_citations: [{ url: 'https://x.com/b/status/2', title: 'Post by b', start_index: 0, end_index: 6 }], degraded: false, degraded_reason: null }), timestamp: 7003, _turn_id: 'web-run' },
    { role: 'tool', message_id: 'result-call-extract', tool_call_id: 'call-extract', content: JSON.stringify({ results: [{ url: 'https://example.com/hermes', title: 'Hermes', content: '# Hermes\n\nAn open agent.', error: null }, { url: 'https://blocked.example/', title: '', content: '', error: 'Blocked by website policy', blocked_by_policy: { host: 'blocked.example', rule: 'blocked.example', source: 'config' } }] }), timestamp: 7004, _turn_id: 'web-run' },
    { role: 'assistant', content: 'Done.', message_id: 'web-answer', timestamp: 7005, _turn_id: 'web-run' },
  ]

  it('matches the shared contract fixture in full detail and every window, on the calls and the scene alike', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'Tool web views'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_web_views as Json
    const expected = fixture.expected as Json
    expect((expected['call-x'] as Json).links).toMatchObject({ answer: 'People **like** it.' })
    for (const query of ['', '&msg_limit=50']) {
      const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
      const messages = served.messages as Json[]
      expect(messages, query).toEqual((fixture.session as Json).messages)
      const calls = messages.find((m) => m.message_id === 'web-calls')?.tool_calls as Json[]
      expect(Object.fromEntries(calls.map((c) => [c.id, c.result_view])), query).toEqual(expected)
      const rows = ((messages.find((m) => m.message_id === 'web-answer')?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool')
      expect(Object.fromEntries(rows.map((r) => [(r.tool as Json).id, (r.tool as Json).result_view])), query).toEqual(expected)
    }
  })
})

describe('session detail ships memory, skill, session, scheduled job, connection and clarify rows (TAL-2326)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  /** A memory write, a staged skill write, a skill view, a past-chat search, a paused job, a connect operation and an answered question, as Agent v0.23 returns them. */
  const transcript: Json[] = [
    { role: 'user', content: 'Tidy up', message_id: 'rows-user', timestamp: 9000, _turn_id: 'rows-run' },
    { role: 'assistant', content: '', message_id: 'rows-calls', timestamp: 9001, _turn_id: 'rows-run', tool_calls: [
      call('call-memory', 'memory', { target: 'user', operations: [{ action: 'add', content: 'Prefers short replies' }] }),
      call('call-skill', 'skill_manage', { action: 'create', name: 'digest', content: '# Digest' }),
      call('call-view', 'skill_view', { name: 'pdf' }),
      call('call-search', 'session_search', { query: 'deploy' }),
      call('call-cron', 'cronjob_manage', { action: 'pause', job_id: 'job-1' }),
      call('call-connect', 'manage_connections', { action: 'connect', connectors: ['github'] }),
      call('call-clarify', 'clarify', { questions: [{ question: 'Which branch?', choices: ['main', 'dev'] }] }),
    ] },
    { role: 'tool', message_id: 'result-call-memory', tool_call_id: 'call-memory', content: JSON.stringify({ success: true, done: true, target: 'user', usage: '4% — 88/2,200 chars', entry_count: 2, message: 'Applied 1 operation(s).', note: 'Write saved.' }), timestamp: 9002, _turn_id: 'rows-run' },
    { role: 'tool', message_id: 'result-call-skill', tool_call_id: 'call-skill', content: JSON.stringify({ success: true, staged: true, pending_id: 'pend-1', gist: 'New digest skill', message: 'Waiting for the user to approve.' }), timestamp: 9003, _turn_id: 'rows-run' },
    { role: 'tool', message_id: 'result-call-view', tool_call_id: 'call-view', content: JSON.stringify({ success: true, name: 'pdf', description: 'Read PDFs', tags: [], content: '# PDF\n\nUse **pdftotext**.', path: 'pdf/SKILL.md', linked_files: null, readiness_status: 'setup_needed', setup_needed: true, setup_note: 'Set $PDF_KEY.' }), timestamp: 9004, _turn_id: 'rows-run' },
    { role: 'tool', message_id: 'result-call-search', tool_call_id: 'call-search', content: JSON.stringify({ success: true, mode: 'discover', query: 'deploy', detail: 'summary', results: [{ session_id: 'past-1', when: 'November 16, 2026 at 09:00 AM', source: 'web', model: 'm', title: 'Deploy fix', matched_role: 'user', snippet: 'the deploy failed' }], count: 1 }), timestamp: 9005, _turn_id: 'rows-run' },
    { role: 'tool', message_id: 'result-call-cron', tool_call_id: 'call-cron', content: JSON.stringify({ success: true, job: { job_id: 'job-1', name: 'Morning digest', schedule: 'every day at 09:00', next_run_at: null, last_status: 'ok', enabled: false, state: 'paused' } }), timestamp: 9006, _turn_id: 'rows-run' },
    { role: 'tool', message_id: 'result-call-connect', tool_call_id: 'call-connect', content: JSON.stringify({ targets: [{ name: 'github', kind: 'connector', action: 'connect', state: 'initiated', connect_url: 'https://portal.example/authorize?code=abc' }], status: 'initiated', note: 'Show each connect_url to the user.' }), timestamp: 9007, _turn_id: 'rows-run' },
    { role: 'tool', message_id: 'result-call-clarify', tool_call_id: 'call-clarify', content: JSON.stringify({ responses: [{ question: 'Which branch?', choices_offered: ['main', 'dev'], status: 'answered', user_response: 'dev' }], outcome: 'answered' }), timestamp: 9008, _turn_id: 'rows-run' },
    { role: 'assistant', content: 'Done.', message_id: 'rows-answer', timestamp: 9009, _turn_id: 'rows-run' },
  ]

  it('matches the shared contract fixture in full detail and every window, on the calls and the scene alike, with no connect URL shown', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'Tool rows views'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_rows_views as Json
    const expected = fixture.expected as Json
    expect((expected['call-search'] as Json).rows).toMatchObject({ rows: [{ link: { kind: 'session', id: 'past-1' } }] })
    // What a client shows, which every served view below equals, never carries the connect URL.
    expect(JSON.stringify(expected)).not.toContain('portal.example')
    for (const query of ['', '&msg_limit=50']) {
      const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
      const messages = served.messages as Json[]
      expect(messages, query).toEqual((fixture.session as Json).messages)
      const calls = messages.find((m) => m.message_id === 'rows-calls')?.tool_calls as Json[]
      expect(Object.fromEntries(calls.map((c) => [c.id, c.result_view])), query).toEqual(expected)
      expect(Object.fromEntries(calls.map((c) => [c.id, c.kind])), query).toMatchObject({ 'call-search': 'session', 'call-cron': 'schedule', 'call-connect': 'connection', 'call-clarify': 'question' })
      const rows = ((messages.find((m) => m.message_id === 'rows-answer')?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool')
      expect(Object.fromEntries(rows.map((r) => [(r.tool as Json).id, (r.tool as Json).result_view])), query).toEqual(expected)
    }
  })
})

describe('session detail ships Kanban rows (TAL-2327)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  /** A Kanban list, a new task on a named board, a completion and a comment, as Agent v0.23 returns them. */
  const transcript: Json[] = [
    { role: 'user', content: 'Plan the release', message_id: 'kanban-user', timestamp: 9100, _turn_id: 'kanban-run' },
    { role: 'assistant', content: '', message_id: 'kanban-calls', timestamp: 9101, _turn_id: 'kanban-run', tool_calls: [
      call('call-list', 'kanban_list', { status: 'ready' }),
      call('call-create', 'kanban_create', { title: 'Write release notes', assignee: 'scout', board: 'ops' }),
      call('call-complete', 'kanban_complete', { task_id: 't_1', summary: 'Shipped' }),
      call('call-comment', 'kanban_comment', { task_id: 't_1', body: 'Looks good' }),
    ] },
    { role: 'tool', message_id: 'result-call-list', tool_call_id: 'call-list', content: JSON.stringify({ tasks: [{ id: 't_1', title: 'Fix login', assignee: 'scout', status: 'ready', priority: 0 }], count: 1, limit: 50, truncated: false, next_limit: null, promoted: 0 }), timestamp: 9102, _turn_id: 'kanban-run' },
    { role: 'tool', message_id: 'result-call-create', tool_call_id: 'call-create', content: JSON.stringify({ ok: true, task_id: 't_9', status: 'running', workspace_kind: null, workspace_path: null, project_id: null, gated: false, subscribed: false }), timestamp: 9103, _turn_id: 'kanban-run' },
    { role: 'tool', message_id: 'result-call-complete', tool_call_id: 'call-complete', content: JSON.stringify({ ok: true, task_id: 't_1', run_id: 4, attachments: [] }), timestamp: 9104, _turn_id: 'kanban-run' },
    { role: 'tool', message_id: 'result-call-comment', tool_call_id: 'call-comment', content: JSON.stringify({ ok: true, task_id: 't_1', comment_id: 7 }), timestamp: 9105, _turn_id: 'kanban-run' },
    { role: 'assistant', content: 'Done.', message_id: 'kanban-answer', timestamp: 9106, _turn_id: 'kanban-run' },
  ]

  it('matches the shared contract fixture in full detail and every window, on the calls and the scene alike', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'Kanban rows'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_kanban_views as Json
    const expected = fixture.expected as Json
    expect((expected['call-create'] as Json).rows).toMatchObject({ rows: [{ label: 'Write release notes', link: { kind: 'kanban_task', id: 't_9', board: 'ops' } }] })
    for (const query of ['', '&msg_limit=50']) {
      const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
      const messages = served.messages as Json[]
      expect(messages, query).toEqual((fixture.session as Json).messages)
      const calls = messages.find((m) => m.message_id === 'kanban-calls')?.tool_calls as Json[]
      expect(Object.fromEntries(calls.map((c) => [c.id, c.result_view])), query).toEqual(expected)
      expect(Object.fromEntries(calls.map((c) => [c.id, [c.kind, c.verb]])), query).toEqual({ 'call-list': ['kanban', 'list'], 'call-create': ['kanban', 'create'], 'call-complete': ['kanban', 'complete'], 'call-comment': ['kanban', 'comment'] })
      const rows = ((messages.find((m) => m.message_id === 'kanban-answer')?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool')
      expect(Object.fromEntries(rows.map((r) => [(r.tool as Json).id, (r.tool as Json).result_view])), query).toEqual(expected)
      expect(rows.map((r) => (r.tool as Json).verb), query).toEqual(['list', 'create', 'complete', 'comment'])
    }
  })
})

describe('session detail names MCP and connector calls by app and action (TAL-2330)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer(); await withGlobalFetch(() => rememberConnectorLogos([{ slug: 'gmail', logo_url: 'https://logos.example/gmail.svg' }, { slug: 'notion', logo_url: null }])) })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  /** An MCP call, a connector call on a named account whose app has a catalog logo, and one whose app has none. */
  const transcript: Json[] = [
    { role: 'user', content: 'File the bug and tell the team', message_id: 'app-user', timestamp: 9300, _turn_id: 'app-run' },
    { role: 'assistant', content: '', message_id: 'app-calls', timestamp: 9301, _turn_id: 'app-run', tool_calls: [
      call('call-mcp', 'mcp__github__create_issue', { repo: 'acme/web', title: 'Login fails' }),
      call('call-mail', 'connectors__gmail__GMAIL_SEND_EMAIL', { to: 'team@example.com', subject: 'Bug filed', connector_alias: 'work' }),
      call('call-notion', 'connectors__notion__NOTION_CREATE_PAGE', { title: 'Bug notes' }),
    ] },
    { role: 'tool', message_id: 'result-call-mcp', tool_call_id: 'call-mcp', content: JSON.stringify({ number: 42, url: 'https://github.com/acme/web/issues/42' }), timestamp: 9302, _turn_id: 'app-run' },
    { role: 'tool', message_id: 'result-call-mail', tool_call_id: 'call-mail', content: JSON.stringify({ successful: true, data: { id: 'm1' } }), timestamp: 9303, _turn_id: 'app-run' },
    { role: 'tool', message_id: 'result-call-notion', tool_call_id: 'call-notion', content: JSON.stringify({ successful: true, data: { id: 'p1' } }), timestamp: 9304, _turn_id: 'app-run' },
    { role: 'assistant', content: 'Filed #42 and told the team.', message_id: 'app-answer', timestamp: 9305, _turn_id: 'app-run' },
  ]

  it('matches the shared contract fixture in every window, on the calls and the scene alike', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'MCP and connector calls'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_app_views as Json
    const named = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(sid, 'app-session')) as T
    for (const query of ['', '&msg_limit=50']) {
      const messages = named(((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages as Json[])
      expect(messages, query).toEqual((fixture.session as Json).messages)
      const display = (c: Json) => [c.kind, c.target, c.app]
      const expected = [
        ['mcp', 'Create issue', { name: 'GitHub', logo_url: null }],
        ['connector', 'Send email (work)', { name: 'Gmail', logo_url: LOGO_DATA_URL }],
        ['connector', 'Create page', { name: 'Notion', logo_url: null }],
      ]
      expect((messages.find((m) => m.message_id === 'app-calls')?.tool_calls as Json[]).map(display), query).toEqual(expected)
      const rows = ((messages.find((m) => m.message_id === 'app-answer')?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool')
      expect(rows.map((r) => display(r.tool as Json)), query).toEqual(expected)
    }
  })
})

describe('session detail hides the Agent\'s tool lookups while Settings does (TAL-2331)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  /** A lookup that worked, one that failed, and the call the lookup led to: the scenario the live and replay owners share (TAL-2394). */
  const lookups = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_lookup_views as Json
  const transcript = lookups.transcript as Json[]

  it('marks a lookup that worked hidden on the calls and the scene, never a failed one, until the setting shows them', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'Tool lookups'
    await s.deps.sessionStore.save(session)
    const read = async () => JSON.parse(JSON.stringify(((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages).replaceAll(sid, 'lookup-session')) as Json[]
    const hidden = (messages: Json[]) => {
      const calls = messages.find((m) => m.message_id === 'lookup-calls')?.tool_calls as Json[]
      const rows = ((messages.find((m) => m.message_id === 'lookup-answer')?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool').map((r) => r.tool as Json)
      return [calls, rows].map((list) => list.map((c) => [c.id, c.is_error, c.hidden ?? false]))
    }
    const messages = await read()
    expect(messages).toEqual((lookups.session as Json).messages)
    const off = [['call-describe', false, true], ['call-search', true, false], ['call-list', false, false]]
    expect(hidden(messages)).toEqual([off, off])
    const save = (on: boolean) => s.get('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ show_tool_lookups: on }) })
    expect((await json(await save(true))).show_tool_lookups).toBe(true)
    const on = off.map(([id, error]) => [id, error, false])
    expect(hidden(await read())).toEqual([on, on])
    await save(false)
  })
})

describe('session detail applies each Tool calls switch (TAL-2341)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const at = (m: Json, i: number): Json => ({ ...m, timestamp: 9500 + i, _turn_id: 'switch-run' })
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const reply = (id: string, content: string): Json => ({ role: 'tool', message_id: `result-${id}`, tool_call_id: id, content })
  /** Two reads that merge, a memory write with an outcome the turn summary counts, a background command and a media call. */
  const transcript = [
    { role: 'user', content: 'Tidy up', message_id: 'switch-user' },
    { role: 'assistant', content: '', message_id: 'switch-calls', tool_calls: [
      call('r1', 'read_file', { path: 'a.txt' }), call('r2', 'read_file', { path: 'b.txt' }), call('m1', 'memory', { action: 'add', target: 'memory', content: 'x' }),
      call('t1', 'terminal', { command: 'npm run dev', background: true }), call('i1', 'image_generate', { prompt: 'a cat' }),
    ] },
    reply('r1', 'a'), reply('r2', 'b'), reply('m1', '{"success":true}'), reply('t1', '{"output":"","session_id":"proc_abc","exit_code":0}'), reply('i1', '{"success":true}'),
    { role: 'assistant', content: 'Done.', message_id: 'switch-answer' },
  ].map(at)

  it('leaves out or marks exactly its own feature while a switch is off; an absent key reads as its default', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    await s.deps.sessionStore.save(session)
    const view = async () => {
      const messages = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]
      const calls = messages.find((m) => m.message_id === 'switch-calls')?.tool_calls as Json[]
      const scene = messages.find((m) => m.message_id === 'switch-answer')?._anchor_activity_scene as Json
      const rows = (scene.activity_rows as Json[]).filter((r) => r.role === 'tool')
      const tool = (id: string) => rows.find((r) => (r.tool as Json).id === id)?.tool as Json
      const every = (flag: string) => [...calls, ...rows.map((r) => r.tool as Json)].map((c) => c[flag] === true)
      return {
        outcome: ((tool('m1').result_view as Json | null)?.outcome as Json | undefined)?.key ?? null,
        merged: rows.map((r) => r.merged_count ?? r.merged_into ?? null),
        process: tool('t1').process_id ?? null,
        raw: every('opens_raw'), media: every('media_in_details'), unnamed: every('activity_unnamed'),
        card: tool('i1').shows_card ?? false,
        summary: scene.turn_summary,
      }
    }
    const none = Array(10).fill(false)
    const defaults = { outcome: 'memory_added', merged: [2, 'tool:r1', null, null, null], process: 'proc_abc', raw: none, media: none, unnamed: none, card: true, summary: [{ key: 'memories_saved', count: 1 }] }
    expect(await view()).toEqual(defaults)
    const all = Array(10).fill(true)
    const off: [string, Record<string, unknown>][] = [
      ['formatted_tool_results', { raw: all }], ['inline_tool_media', { media: all, card: false }], ['tool_row_outcomes', { outcome: null }],
      ['merge_repeated_tool_calls', { merged: [null, null, null, null, null] }], ['live_tool_progress', { process: null }],
      ['turn_summary', { summary: [] }], ['live_activity_current_tool', { unnamed: all }],
    ]
    const save = (patch: Json) => s.get('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })
    for (const [key, changed] of off) {
      await save({ [key]: false })
      expect(await view(), key).toEqual({ ...defaults, ...changed })
      await save({ [key]: true })
    }
  })
})

describe('session detail ships browser and computer-use views (TAL-2328)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const png = 'iVBORw0KGgoAAAANSUhEUgAA'.repeat(80)
  const ran = { success: true, exit_code: 0, output: 'Pricing: $10/month', screenshot_path: '/srv/hermes/cache/browser-use/workspace/default/pricing.png' }
  const summary = "capture mode=som 1440x900 app=Safari window='Pricing'\n2 interactable element(s):\n  (shareable screenshot saved to /srv/hermes/cache/computer_use/cap_1.png)\n  #1 AXButton 'Buy' @ [10, 10, 80, 30]\n  #2 AXLink 'Docs' @ [100, 10, 40, 20]"
  /** Browser code with a native-vision screenshot, a CDP screenshot, a dialog, a vault list and fill, a desktop capture and a click, as Agent v0.23 returns them. */
  const transcript: Json[] = [
    { role: 'user', content: 'Check the pricing page', message_id: 'browser-user', timestamp: 9200, _turn_id: 'browser-run' },
    { role: 'assistant', content: '', message_id: 'browser-calls', timestamp: 9201, _turn_id: 'browser-run', tool_calls: [
      call('call-exec', 'browser_exec', { code: '# Open the pricing page\ngoto("https://example.com/pricing")\nprint(page_info())' }),
      call('call-cdp', 'browser_cdp', { method: 'Page.captureScreenshot', params: {} }),
      call('call-dialog', 'browser_dialog', { action: 'accept' }),
      call('call-list', 'browser_vault', { action: 'list' }),
      call('call-fill', 'browser_vault', { action: 'fill', handle: 'h1' }),
      call('call-capture', 'computer_use', { action: 'capture', app: 'Safari' }),
      call('call-click', 'computer_use', { action: 'click', element: 1, app: 'Safari' }),
    ] },
    { role: 'tool', message_id: 'result-call-exec', tool_call_id: 'call-exec', content: [{ type: 'text', text: `${JSON.stringify(ran)}\n\nThe screenshot from this call is attached — inspect it with your native vision.` }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${png}` } }], timestamp: 9202, _turn_id: 'browser-run' },
    { role: 'tool', message_id: 'result-call-cdp', tool_call_id: 'call-cdp', content: JSON.stringify({ success: true, method: 'Page.captureScreenshot', result: { data: png } }), timestamp: 9203, _turn_id: 'browser-run' },
    { role: 'tool', message_id: 'result-call-dialog', tool_call_id: 'call-dialog', content: JSON.stringify({ success: true, action: 'accept', dialog: { type: 'alert', message: 'Saved', default_prompt: '' } }), timestamp: 9204, _turn_id: 'browser-run' },
    { role: 'tool', message_id: 'result-call-list', tool_call_id: 'call-list', content: JSON.stringify({ success: true, items: [{ handle: 'h1', backend: 'local', label: 'Example', kind: 'login', origin: 'https://example.com', available: true, identifier: 'owner@example.com', identifier_type: 'email' }] }), timestamp: 9205, _turn_id: 'browser-run' },
    { role: 'tool', message_id: 'result-call-fill', tool_call_id: 'call-fill', content: JSON.stringify({ success: true, filled_fields: 2, backend: 'local', kind: 'login', origin: 'https://example.com', next: 'Submit.' }), timestamp: 9206, _turn_id: 'browser-run' },
    { role: 'tool', message_id: 'result-call-capture', tool_call_id: 'call-capture', content: [{ type: 'text', text: summary }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }], timestamp: 9207, _turn_id: 'browser-run' },
    { role: 'tool', message_id: 'result-call-click', tool_call_id: 'call-click', content: JSON.stringify({ ok: true, action: 'click', message: 'Clicked AXButton "Buy"', verdict: { decision: 'done' } }), timestamp: 9208, _turn_id: 'browser-run' },
    { role: 'assistant', content: 'Done.', message_id: 'browser-answer', timestamp: 9209, _turn_id: 'browser-run' },
  ]

  it('matches the shared contract fixture in full detail and every window, on the calls and the scene alike, with no image data', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'Browser and computer views'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_browser_views as Json
    const expected = fixture.expected as Json
    expect((expected['call-exec'] as Json).file_excerpt).toMatchObject({ path: '', language: 'python', total_lines: 3 })
    const named = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(sid, 'browser-session')) as T
    for (const query of ['', '&msg_limit=50']) {
      const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
      const text = JSON.stringify(served)
      expect(text).not.toContain(png.slice(0, 64))
      expect(text).not.toContain('base64')
      const messages = named(served.messages as Json[])
      expect(messages, query).toEqual((fixture.session as Json).messages)
      const calls = messages.find((m) => m.message_id === 'browser-calls')?.tool_calls as Json[]
      expect(Object.fromEntries(calls.map((c) => [c.id, c.result_view])), query).toEqual(expected)
      expect(calls[0]!.args_fields, query).toEqual([])
      expect(calls.map((c) => [c.kind, c.verb ?? null]), query).toEqual([['browser', 'run'], ['browser', 'send'], ['browser', 'answer'], ['browser', 'list'], ['browser', 'fill'], ['computer', 'capture'], ['computer', 'click']])
      const rows = ((messages.find((m) => m.message_id === 'browser-answer')?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool')
      expect(Object.fromEntries(rows.map((r) => [(r.tool as Json).id, (r.tool as Json).result_view])), query).toEqual(expected)
    }
  })

  it('serves the screenshot a browser or computer-use call saved through the session\'s media URL', async () => {
    const sid = String((await newSession(s)).session_id)
    const ws = realpathSync(s.workspace)
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    writeFileSync(join(ws, 'page.png'), bytes)
    writeFileSync(join(ws, 'desk.png'), bytes)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [
      { role: 'user', content: 'look', message_id: 'u', timestamp: 1, _turn_id: 't' },
      { role: 'assistant', content: '', message_id: 'a', timestamp: 2, _turn_id: 't', tool_calls: [call('c1', 'browser_exec', { code: 'shot()' }), call('c2', 'computer_use', { action: 'capture' })] },
      { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ success: true, exit_code: 0, output: join(ws, 'page.png'), screenshot_path: join(ws, 'page.png') }), timestamp: 3, _turn_id: 't' },
      { role: 'tool', tool_call_id: 'c2', content: `capture mode=som 800x600 app=Finder\n0 interactable element(s):\n  (shareable screenshot saved to ${join(ws, 'desk.png')})`, timestamp: 4, _turn_id: 't' },
      { role: 'assistant', content: 'Done.', message_id: 'b', timestamp: 5, _turn_id: 't' },
    ]
    await s.deps.sessionStore.save(session)
    const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json
    const calls = (served.messages as Json[]).find((m) => m.message_id === 'a')?.tool_calls as Json[]
    const urls = calls.map((c) => ((c.result_view as Json).media as Json[])[0]?.url as string)
    expect(urls).toEqual([join(ws, 'page.png'), join(ws, 'desk.png')].map((path) => `./api/media?${new URLSearchParams({ path, session_id: sid }).toString()}`))
    for (const url of urls) expect((await s.get(`/${url.slice(2)}`)).status).toBe(200)
  })
})

describe('session detail ships media and analysis sections (TAL-2325)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const base64 = `data:image/png;base64,${'iVBORw0KGgo'.repeat(50)}`
  /** A generated image (local and remote), speech, a video, a failed generation and two analyses, as Agent v0.23 returns them. */
  const transcript: Json[] = [
    { role: 'user', content: 'Make media', message_id: 'media-user', timestamp: 8000, _turn_id: 'media-run' },
    { role: 'assistant', content: '', message_id: 'media-calls', timestamp: 8001, _turn_id: 'media-run', tool_calls: [
      call('call-image', 'image_generate', { prompt: 'a cat', aspect_ratio: 'square' }), call('call-speech', 'text_to_speech', { text: 'Hello' }),
      call('call-video', 'video_generate', { prompt: 'a wave' }), call('call-failed', 'image_generate', { prompt: 'a dog' }),
      call('call-vision', 'vision_analyze', { image_url: '/srv/hermes/in.png', question: 'What is it?' }), call('call-native', 'vision_analyze', { image_url: '/srv/hermes/in.png', question: 'And now?' }),
    ] },
    { role: 'tool', message_id: 'result-call-image', tool_call_id: 'call-image', content: JSON.stringify({ success: true, image: '/srv/hermes/cache/generated/images/cat.png', additional_images: ['https://cdn.example/cat-2.png'], model: 'flux', prompt: 'a cat', aspect_ratio: 'square', modality: 'text', provider: 'fal' }), timestamp: 8002, _turn_id: 'media-run' },
    { role: 'tool', message_id: 'result-call-speech', tool_call_id: 'call-speech', content: JSON.stringify({ success: true, file_path: '/srv/hermes/cache/audio/tts_1.mp3', file_paths: ['/srv/hermes/cache/audio/tts_1.mp3'], media_tag: 'MEDIA:/srv/hermes/cache/audio/tts_1.mp3', provider: 'edge', voice_compatible: false }), timestamp: 8003, _turn_id: 'media-run' },
    { role: 'tool', message_id: 'result-call-video', tool_call_id: 'call-video', content: JSON.stringify({ success: true, video: 'https://cdn.example/wave.mp4', model: 'grok', prompt: 'a wave', modality: 'text', aspect_ratio: '16:9', duration: 5, provider: 'xai' }), timestamp: 8004, _turn_id: 'media-run' },
    { role: 'tool', message_id: 'result-call-failed', tool_call_id: 'call-failed', content: JSON.stringify({ success: false, image: null, error: 'FAL_KEY is not set', error_type: 'auth_required' }), timestamp: 8005, _turn_id: 'media-run' },
    { role: 'tool', message_id: 'result-call-vision', tool_call_id: 'call-vision', content: JSON.stringify({ success: true, analysis: 'A **cat** on a sofa.' }), timestamp: 8006, _turn_id: 'media-run' },
    // The Agent's history keeps a native-vision result as the content list it handed the model.
    { role: 'tool', message_id: 'result-call-native', tool_call_id: 'call-native', content: [{ type: 'text', text: 'Image loaded into your context.' }, { type: 'image_url', image_url: { url: base64 } }], timestamp: 8007, _turn_id: 'media-run' },
    { role: 'assistant', content: 'Done.', message_id: 'media-answer', timestamp: 8008, _turn_id: 'media-run' },
  ]

  it('matches the shared contract fixture in full detail and every window, on the calls and the scene alike, with no image data', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'Tool media views'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_media_views as Json
    const expected = fixture.expected as Json
    expect((expected['call-image'] as Json).media).toHaveLength(2)
    // The fixture names the session `media-session`; a served URL carries this one's id.
    const named = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(sid, 'media-session')) as T
    for (const query of ['', '&msg_limit=50']) {
      const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
      expect(JSON.stringify(served)).not.toContain('base64')
      const messages = named(served.messages as Json[])
      expect(messages, query).toEqual((fixture.session as Json).messages)
      const calls = messages.find((m) => m.message_id === 'media-calls')?.tool_calls as Json[]
      expect(Object.fromEntries(calls.map((c) => [c.id, c.result_view])), query).toEqual(expected)
      const answer = messages.find((m) => m.message_id === 'media-answer')?._anchor_activity_scene as Json
      const rows = (answer.activity_rows as Json[]).filter((r) => r.role === 'tool')
      expect(Object.fromEntries(rows.map((r) => [(r.tool as Json).id, (r.tool as Json).result_view])), query).toEqual(expected)
      // The worklog that made media opens, as a shown card's does.
      expect(answer.expanded_by_default).toBe(true)
    }
  })

  it('serves a media tool\'s local file through the session\'s media URL and refuses one in a denied location', async () => {
    const sid = String((await newSession(s)).session_id)
    const ws = realpathSync(s.workspace)
    writeFileSync(join(ws, 'made.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    mkdirSync(join(s.state, 'sessions'), { recursive: true })
    const denied = join(s.state, 'sessions', 'leak.png')
    writeFileSync(denied, 'secret')
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [
      { role: 'user', content: 'draw', message_id: 'u', timestamp: 1, _turn_id: 't' },
      { role: 'assistant', content: '', message_id: 'a', timestamp: 2, _turn_id: 't', tool_calls: [call('c1', 'image_generate', {}), call('c2', 'image_generate', {})] },
      { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ success: true, image: join(ws, 'made.png') }), timestamp: 3, _turn_id: 't' },
      { role: 'tool', tool_call_id: 'c2', content: JSON.stringify({ success: true, image: denied }), timestamp: 4, _turn_id: 't' },
      { role: 'assistant', content: 'Done.', message_id: 'b', timestamp: 5, _turn_id: 't' },
    ]
    await s.deps.sessionStore.save(session)
    const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json
    const calls = (served.messages as Json[]).find((m) => m.message_id === 'a')?.tool_calls as Json[]
    const [made, leak] = calls.map((c) => ((c.result_view as Json).media as Json[])[0]?.url as string)
    expect(made).toBe(`./api/media?${new URLSearchParams({ path: join(ws, 'made.png'), session_id: sid }).toString()}`)
    const image = await s.get(`/${made!.slice(2)}`)
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toBe('image/png')
    expect((await s.get(`/${leak!.slice(2)}`)).status).toBe(403)
  })
})

describe('session detail ships each file edit\'s diff (TAL-448)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const diff = '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,4 @@\n import { run } from \'./run\'\n-run(1)\n+run(2)\n+run(3)\n export {}\n'
  /** A patch whose result carries a unified diff, and a write whose result has none. */
  const transcript: Json[] = [
    { role: 'user', content: 'Edit app.ts and write notes', message_id: 'edit-user', timestamp: 4000, _turn_id: 'edit-run' },
    { role: 'assistant', content: '', message_id: 'edit-calls', timestamp: 4001, _turn_id: 'edit-run', tool_calls: [call('call-patch', 'patch', { path: 'src/app.ts' }), call('call-write', 'write_file', { path: 'notes.txt' })] },
    { role: 'tool', message_id: 'result-call-patch', tool_call_id: 'call-patch', content: JSON.stringify({ success: true, diff, files_modified: ['src/app.ts'] }), timestamp: 4002, _turn_id: 'edit-run' },
    { role: 'tool', message_id: 'result-call-write', tool_call_id: 'call-write', content: JSON.stringify({ bytes_written: 5, dirs_created: false }), timestamp: 4003, _turn_id: 'edit-run' },
    { role: 'assistant', content: 'Done.', message_id: 'edit-answer', timestamp: 4004, _turn_id: 'edit-run' },
  ]

  it('matches the shared contract fixture in full detail and every window, on the calls and the scene alike', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'Tool edit diffs'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_edit_diffs as Json
    const expected = fixture.expected as Json
    expect(expected).toEqual({ 'call-patch': { added: 2, removed: 1, diff: diff.trimEnd(), truncated: false, hunks: diffHunks(diff) } })
    for (const query of ['', '&msg_limit=50']) {
      const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
      const messages = served.messages as Json[]
      expect(messages, query).toEqual((fixture.session as Json).messages)
      const edits = (calls: Json[]): Json => Object.fromEntries(calls.filter((c) => c.edit_diff !== undefined).map((c) => [String(c.id), c.edit_diff] as const))
      expect(edits(messages.find((m) => m.message_id === 'edit-calls')?.tool_calls as Json[]), query).toEqual(expected)
      const rows = ((messages.find((m) => m.message_id === 'edit-answer')?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool')
      expect(edits(rows.map((r) => r.tool as Json)), query).toEqual(expected)
    }
  })

  it('builds a write_file and a skill edit\'s diff from the display_metadata the Agent persisted on its row (TAL-909)', async () => {
    const write = '--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+three\n'
    const skill = '--- a/skills/demo/SKILL.md\n+++ b/skills/demo/SKILL.md\n@@ -1 +1,2 @@\n # Demo\n+Use it for demos.\n'
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [
      { role: 'user', content: 'Write notes and update the skill', message_id: 'meta-user', timestamp: 5000, _turn_id: 'meta-run' },
      { role: 'assistant', content: '', message_id: 'meta-calls', timestamp: 5001, _turn_id: 'meta-run', tool_calls: [call('call-write', 'write_file', { path: 'notes.txt' }), call('call-skill', 'skill_manage', { action: 'edit', name: 'demo' })] },
      { role: 'tool', message_id: 'result-call-write', tool_call_id: 'call-write', content: JSON.stringify({ bytes_written: 10, dirs_created: false }), display_metadata: { diff: write }, timestamp: 5002, _turn_id: 'meta-run' },
      { role: 'tool', message_id: 'result-call-skill', tool_call_id: 'call-skill', content: JSON.stringify({ success: true, message: 'Skill demo updated.' }), display_metadata: { diff: skill }, timestamp: 5003, _turn_id: 'meta-run' },
      { role: 'assistant', content: 'Done.', message_id: 'meta-answer', timestamp: 5004, _turn_id: 'meta-run' },
    ]
    session.title = 'Tool edit diffs from metadata'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_edit_metadata_diffs as Json
    const expected = fixture.expected as Json
    expect(expected).toEqual({
      'call-write': { added: 1, removed: 1, diff: write.trimEnd(), truncated: false, hunks: diffHunks(write) },
      'call-skill': { added: 1, removed: 0, diff: skill.trimEnd(), truncated: false, hunks: diffHunks(skill) },
    })
    for (const query of ['', '&msg_limit=50']) {
      const served = (await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json
      const messages = served.messages as Json[]
      expect(messages, query).toEqual((fixture.session as Json).messages)
      const edits = (calls: Json[]): Json => Object.fromEntries(calls.filter((c) => c.edit_diff !== undefined).map((c) => [String(c.id), c.edit_diff] as const))
      expect(edits(messages.find((m) => m.message_id === 'meta-calls')?.tool_calls as Json[]), query).toEqual(expected)
      const rows = ((messages.find((m) => m.message_id === 'meta-answer')?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool')
      expect(edits(rows.map((r) => r.tool as Json)), query).toEqual(expected)
    }
  })
})

describe('session toolsets (TAL-631)', () => {
  it('normalizes the saved names on the server: trimmed, blanks dropped, nothing left means the profile defaults', async () => {
    const s = await bootTestServer()
    try {
      const sid = str((await newSession(s)).session_id)
      const save = async (toolsets: unknown): Promise<Response> => post(s, '/api/session/toolsets', { session_id: sid, toolsets })

      expect(await json(await save([' web ', '', 'terminal  ', ' ']))).toEqual({ ok: true, enabled_toolsets: ['web', 'terminal'] })
      expect(await json(await save(['  ', '']))).toEqual({ ok: true, enabled_toolsets: null })
      expect(await json(await save([]))).toEqual({ ok: true, enabled_toolsets: null })
      expect(await json(await save(null))).toEqual({ ok: true, enabled_toolsets: null })
      expect((await save([7])).status).toBe(400)
    } finally {
      await s.close()
    }
  })
})

describe('compression recovery start (TAL-257)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  /** A persisted session whose last turn exhausted compression (`stampCompressionExhaustedRecovery`). */
  async function exhausted(fields: Partial<Session> = {}): Promise<string> {
    const sid = String((await newSession(s)).session_id)
    const stored = (await s.deps.sessionStore.get(sid))
    Object.assign(stored, { title: 'Long task', messages: [{ role: 'user', content: 'long task' }, { role: 'assistant', content: 'compression exhausted' }], ...fields })
    stampCompressionExhaustedRecovery(stored, 'Context length exceeded.', '')
    await s.deps.sessionStore.save(stored)
    return sid
  }
  const start = (sid: unknown): Promise<Response> => post(s, '/api/session/compression-recovery/start', { session_id: sid })
  const childFiles = (sid: string): Json[] => readdirSync(sessionDirectory(s.deps.sessionStore)).filter((n) => n.endsWith('.json') && !n.startsWith('_'))
    .map((n) => JSON.parse(readFileSync(join(sessionDirectory(s.deps.sessionStore), n), 'utf8')) as Json).filter((d) => d.compression_recovery_source_session_id === sid)

  it('creates a focused continuation linked to the source with an empty transcript', async () => {
    const sid = await exhausted({ model: 'gpt-4o', model_provider: 'openai', project_id: 'proj_1', enabled_toolsets: ['web'], context_messages: [{ role: 'user', content: 'large context' }] })
    const source = (await s.deps.sessionStore.get(sid))
    const res = await start(sid)
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body).toMatchObject({ ok: true, source_session_id: sid, recommended_recovery_action: 'start_focused_continuation', message: 'Started a focused continuation. Describe the next narrow task to continue.' })
    const child = body.session as Json
    expect(child.session_id).not.toBe(sid)
    expect(child).toMatchObject({ title: 'Long task (focused continuation)', parent_session_id: sid, workspace: source.workspace, model: 'gpt-4o', model_provider: 'openai', project_id: 'proj_1', profile: source.profile, session_source: 'fork', enabled_toolsets: ['web'], messages: [] })
    const saved = JSON.parse(readFileSync(join(sessionDirectory(s.deps.sessionStore), `${String(child.session_id)}.json`), 'utf8')) as Json
    expect(saved).toMatchObject({ parent_session_id: sid, session_source: 'fork', context_messages: [], compression_recovery_source_session_id: sid, compression_recovery_action: 'start_focused_continuation' })
    // The source keeps its recovery action.
    expect((await s.deps.sessionStore.get(sid)).compression_recovery.recommended_action).toBe('start_focused_continuation')
  })

  it('does not merge the parent transcript into the child', async () => {
    const sid = await exhausted()
    const child = (await json(await start(sid))).session as Json
    const detail = (await json(await s.get(`/api/session?session_id=${String(child.session_id)}`))).session as Json
    expect(detail.messages).toEqual([])
    expect((await s.deps.sessionStore.get(String(child.session_id))).messages).toEqual([])
  })

  it('reuses the existing continuation, from the cache or from disk', async () => {
    const sid = await exhausted()
    const first = String(((await json(await start(sid))).session as Json).session_id)
    const second = await json(await start(sid))
    expect((second.session as Json).session_id).toBe(first)
    expect(String(second.message)).toMatch(/^Opened the existing/)
    s.deps.sessionStore.sessions.clear()
    const third = await start(sid)
    expect(third.status).toBe(200)
    expect(((await json(third)).session as Json).session_id).toBe(first)
    expect(childFiles(sid)).toHaveLength(1)
  })

  it('creates one continuation for concurrent starts', async () => {
    const sid = await exhausted()
    const bodies = await Promise.all(Array.from({ length: 5 }, async () => json(await start(sid))))
    expect(new Set(bodies.map((b) => (b.session as Json).session_id)).size).toBe(1)
    expect(bodies.filter((b) => String(b.message).startsWith('Started'))).toHaveLength(1)
    expect(childFiles(sid)).toHaveLength(1)
  })

  it('answers 404 without a child when a delete wins the source lock', async () => {
    const sid = await exhausted()
    let release!: () => void
    const held = s.deps.sessionStore.withLock(sid, () => new Promise<void>((resolve) => { release = resolve }))
    const queued = lockRequests(s)
    const pending = start(sid)
    await queued(sid, 1)
    await s.deps.sessionStore.delete(sid)
    release()
    await held
    const res = await pending
    expect([res.status, (await json(res)).error]).toEqual([404, 'Session not found'])
    expect(childFiles(sid)).toEqual([])
  })

  it('ignores an existing continuation from another profile', async () => {
    const sid = await exhausted()
    const foreign = new Session({ session_id: 'foreignchild1', title: 'Foreign focused continuation', profile: 'other-profile', parent_session_id: sid, compression_recovery_source_session_id: sid, compression_recovery_action: 'start_focused_continuation' }, { workspace: s.state, model: null })
    await s.deps.sessionStore.save(foreign)
    s.deps.sessionStore.sessions.clear()
    const body = await json(await start(sid))
    expect((body.session as Json).session_id).not.toBe('foreignchild1')
    expect((body.session as Json).profile).toBe((await s.deps.sessionStore.get(sid)).profile)
    expect(new Set(childFiles(sid).map((c) => c.profile))).toEqual(new Set([(await s.deps.sessionStore.get(sid)).profile, 'other-profile']))
  })

  it('answers 400, 404 and 409 like the Python route', async () => {
    const plain = String((await newSession(s)).session_id)
    await writeMessages(s, plain, [{ role: 'user', content: 'hi' }])
    const subagent = await exhausted({ source_tag: 'subagent' })
    const foreign = new Session({ session_id: 'recoveryforeign', title: 'x', profile: 'other-profile', messages: [{ role: 'user', content: 'hi' }] }, { workspace: s.state, model: null })
    stampCompressionExhaustedRecovery(foreign, '', '')
    await s.deps.sessionStore.save(foreign)
    const cases: [unknown, number, string][] = [
      [undefined, 400, 'Missing required field(s): session_id'],
      ['   ', 400, 'session_id is required'],
      [subagent, 400, 'Subagent sessions are view-only and cannot start compression recovery from WebUI'],
      ['recoverymissing', 404, 'Session not found'],
      ['recoveryforeign', 404, 'Session not found'],
      [plain, 409, 'Session does not have a compression recovery action.'],
    ]
    for (const [sid, status, error] of cases) {
      const res = await start(sid)
      expect([sid, res.status, (await json(res)).error]).toEqual([sid, status, error])
    }
    expect(childFiles('recoveryforeign')).toEqual([])
  })
})

describe('POST /api/sessions/cleanup (TAL-257)', () => {
  let s: TestServer
  beforeEach(async () => { s = await bootTestServer() })
  afterEach(() => s.close())

  const dir = (): string => sessionDirectory(s.deps.sessionStore)
  const file = (sid: string, title: string, messages: Json[] = [{ role: 'user', content: 'hi' }]): void => {
    mkdirSync(dir(), { recursive: true })
    writeFileSync(join(dir(), `${sid}.json`), JSON.stringify({ session_id: sid, title, messages, created_at: 1, updated_at: 1 }))
  }
  const index = (rows: Json[]): void => { mkdirSync(dir(), { recursive: true }); writeFileSync(sessionIndexPath(s.deps.sessionStore), JSON.stringify(rows)) }
  const indexIds = (): string[] => (JSON.parse(readFileSync(sessionIndexPath(s.deps.sessionStore), 'utf8')) as Json[]).map((e) => String(e.session_id))
  const cleanup = async (): Promise<Json> => { const res = await post(s, '/api/sessions/cleanup', {}); expect(res.status).toBe(200); return json(res) }

  it('deletes empty Untitled sessions and index-only ghosts, keeping file-backed and in-memory rows', async () => {
    file('sess-a', 'Legit')
    file('sess-b', 'Untitled')
    file('sess-zero', 'Untitled', [])
    file('sess-titled-empty', 'Named', [])
    const live = String((await newSession(s)).session_id)
    index([{ session_id: 'sess-a' }, { session_id: 'sess-b' }, { session_id: 'sess-zero' }, { session_id: 'sess-titled-empty' }, { session_id: live }, { session_id: 'sess-ghost-a', title: 'Untitled', message_count: 5 }, { session_id: 'sess-ghost-b', title: 'Something' }])
    expect(await cleanup()).toEqual({ ok: true, cleaned: 3 })
    expect(existsSync(join(dir(), 'sess-zero.json'))).toBe(false)
    expect(existsSync(join(dir(), 'sess-titled-empty.json'))).toBe(true)
    expect(indexIds().sort()).toEqual(['sess-a', 'sess-b', 'sess-titled-empty', live].sort())
  })

  it('tolerates a missing, empty, or corrupt index and an entry without an id', async () => {
    expect(await cleanup()).toEqual({ ok: true, cleaned: 0 })
    index([])
    expect(await cleanup()).toEqual({ ok: true, cleaned: 0 })
    file('sess-real', 'Real')
    index([{ session_id: 'sess-real' }, { title: 'NoId' }])
    expect(await cleanup()).toEqual({ ok: true, cleaned: 0 })
    expect(JSON.parse(readFileSync(sessionIndexPath(s.deps.sessionStore), 'utf8'))).toHaveLength(2)
    writeFileSync(sessionIndexPath(s.deps.sessionStore), 'not valid json')
    expect(await cleanup()).toEqual({ ok: true, cleaned: 0 })
    expect(readFileSync(sessionIndexPath(s.deps.sessionStore), 'utf8')).toBe('not valid json')
  })

  it('rebuilds a corrupt index when it removed session files', async () => {
    file('sess-orphan', 'Untitled', [])
    file('sess-keep', 'Keep')
    writeFileSync(sessionIndexPath(s.deps.sessionStore), 'corrupt json')
    expect(await cleanup()).toEqual({ ok: true, cleaned: 1 })
    expect(indexIds()).toEqual(['sess-keep'])
  })
})

describe('session draft deletion (TAL-1073)', () => {
  let s: TestServer
  beforeEach(async () => { s = await bootTestServer() })
  afterEach(() => { vi.restoreAllMocks(); return s.close() })

  const ownerPath = (sid: string): string => sessionPath(s.deps.sessionStore, sid)
  const draftPath = (sid: string): string => join(s.state, 'sessions', '_drafts', `${sid}.json`)
  const draftText = (sid: string): string | null => existsSync(draftPath(sid)) ? String((JSON.parse(readFileSync(draftPath(sid), 'utf8')) as Json).text) : null
  const writeDraftFile = (sid: string, text: string): void => { mkdirSync(join(s.state, 'sessions', '_drafts'), { recursive: true }); writeFileSync(draftPath(sid), JSON.stringify({ text, files: [], _draft_version: '10' })) }
  const withDraft = async (text = 'unsent synthetic text'): Promise<string> => {
    const sid = String((await newSession(s)).session_id)
    expect((await post(s, '/api/session/draft', { session_id: sid, text, draft_version: '10' })).status).toBe(200)
    expect([existsSync(ownerPath(sid)), draftText(sid)]).toEqual([true, text])
    return sid
  }
  const failNextDraftDelete = () => vi.spyOn(s.deps.sessionStore.deps.drafts, 'delete').mockRejectedValueOnce(new Error('synthetic EIO'))
  const call = async (path: string, body: Json = {}): Promise<[number, Json]> => { const res = await post(s, path, body); return [res.status, await json(res)] }

  it('removes an eligible session and its draft in both cleanup modes, idempotently', async () => {
    for (const path of ['/api/sessions/cleanup_zero_message', '/api/sessions/cleanup']) {
      const sid = await withDraft()
      expect(await call(path), path).toEqual([200, { ok: true, cleaned: 1 }])
      expect([existsSync(ownerPath(sid)), draftText(sid)], path).toEqual([false, null])
      expect(await call(path), path).toEqual([200, { ok: true, cleaned: 0 }])
    }
  })

  it('reports a failed draft delete on explicit delete, and a retried delete removes the draft', async () => {
    const sid = await withDraft()
    failNextDraftDelete()
    expect(await call('/api/session/delete', { session_id: sid })).toEqual([500, { error: 'Failed to delete session data' }])
    expect([existsSync(ownerPath(sid)), draftText(sid)]).toEqual([false, 'unsent synthetic text'])
    expect((await call('/api/session/delete', { session_id: sid }))[0]).toBe(200)
    expect(draftText(sid)).toBeNull()
  })

  it('retries the surviving draft of an already-deleted owner during cleanup without counting it', async () => {
    const sid = await withDraft()
    failNextDraftDelete()
    expect((await call('/api/session/delete', { session_id: sid }))[0]).toBe(500)
    expect(await call('/api/sessions/cleanup_zero_message')).toEqual([200, { ok: true, cleaned: 0 }])
    expect([existsSync(ownerPath(sid)), draftText(sid)]).toEqual([false, null])
  })

  it('reports a failed draft delete during cleanup, then removes the orphan on the next cleanup', async () => {
    const sid = await withDraft()
    failNextDraftDelete()
    expect(await call('/api/sessions/cleanup_zero_message')).toEqual([500, { error: 'Failed to delete session data' }])
    expect([existsSync(ownerPath(sid)), draftText(sid)]).toEqual([false, 'unsent synthetic text'])
    expect(await call('/api/sessions/cleanup_zero_message')).toEqual([200, { ok: true, cleaned: 0 }])
    expect(draftText(sid)).toBeNull()
  })

  it('waits for a held session lock and revalidates eligibility before deleting', async () => {
    const sid = await withDraft()
    let release!: () => void
    const held = s.deps.sessionStore.withLock(sid, () => new Promise<void>((resolve) => { release = resolve }))
    const queued = lockRequests(s)
    const cleanup = call('/api/sessions/cleanup_zero_message')
    await queued(sid, 1)
    expect([existsSync(ownerPath(sid)), draftText(sid)]).toEqual([true, 'unsent synthetic text'])
    // The lock holder gives the session its first message before releasing.
    await writeMessages(s, sid, [{ role: 'user', content: 'now kept' }])
    release()
    await held
    expect(await cleanup).toEqual([200, { ok: true, cleaned: 0 }])
    expect([existsSync(ownerPath(sid)), draftText(sid)]).toEqual([true, 'unsent synthetic text'])
  })

  it('applies a queued draft save before cleanup, and a stale save after it resurrects nothing', async () => {
    const sid = await withDraft()
    let release!: () => void
    const held = s.deps.sessionStore.withLock(sid, () => new Promise<void>((resolve) => { release = resolve }))
    const queued = lockRequests(s)
    const save = call('/api/session/draft', { session_id: sid, text: 'queued text', draft_version: '11' })
    await queued(sid, 1)
    const cleanup = call('/api/sessions/cleanup_zero_message')
    await queued(sid, 2)
    release()
    await held
    expect((await save)[0]).toBe(200)
    expect(await cleanup).toEqual([200, { ok: true, cleaned: 1 }])
    expect([existsSync(ownerPath(sid)), draftText(sid)]).toEqual([false, null])
    expect((await call('/api/session/draft', { session_id: sid, text: 'stale text', draft_version: '12' }))[0]).toBe(404)
    expect([existsSync(ownerPath(sid)), draftText(sid)]).toEqual([false, null])
  })

  it('skips a zero-message session whose first turn is in flight', async () => {
    const sid = await withDraft()
    const stored = await s.deps.sessionStore.get(sid)
    stored.active_stream_id = 'tal1073-run'
    stored.pending_user_message = 'first prompt'
    await s.deps.sessionStore.save(stored)
    s.deps.registry.liveIds.add('tal1073-run')
    try {
      expect(await call('/api/sessions/cleanup_zero_message')).toEqual([200, { ok: true, cleaned: 0 }])
      expect([existsSync(ownerPath(sid)), draftText(sid)]).toEqual([true, 'unsent synthetic text'])
    } finally { s.deps.registry.liveIds.delete('tal1073-run') }
  })

  it('keeps every draft and reports failure when the session directory cannot be listed', async () => {
    const dir = sessionDirectory(s.deps.sessionStore)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'tal1073-unlisted.json'), JSON.stringify({ session_id: 'tal1073-unlisted', title: 'Kept', messages: [{ role: 'user', content: 'hi' }], created_at: 1, updated_at: 1 }))
    writeDraftFile('tal1073-unlisted', 'unlisted text')
    // Simulate EACCES on the session directory: the lenient listing reads as empty and the owner lookup throws.
    const store = s.deps.sessionStore
    vi.spyOn(store.backend, 'ids').mockResolvedValue(new Set<string>())
    vi.spyOn(store.backend, 'exists').mockRejectedValue(Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' }))
    expect(await call('/api/sessions/cleanup_zero_message')).toEqual([500, { error: 'Failed to delete session data' }])
    expect([existsSync(join(dir, 'tal1073-unlisted.json')), draftText('tal1073-unlisted')]).toEqual([true, 'unlisted text'])
  })

  it('keeps live owners\' drafts and removes only orphans, even with a corrupt index', async () => {
    const dir = sessionDirectory(s.deps.sessionStore)
    mkdirSync(dir, { recursive: true })
    // Disk-only owners, one in another profile, never loaded into the cache.
    for (const [sid, profile] of [['tal1073-disk', 'default'], ['tal1073-other', 'work']] as const) {
      writeFileSync(join(dir, `${sid}.json`), JSON.stringify({ session_id: sid, title: 'Kept', profile, messages: [{ role: 'user', content: 'hi' }], created_at: 1, updated_at: 1 }))
      writeDraftFile(sid, `${sid} text`)
    }
    // A cache-only first session that has not reached disk yet.
    const cached = String((await newSession(s)).session_id)
    expect(existsSync(ownerPath(cached))).toBe(false)
    writeDraftFile(cached, 'cache-only text')
    writeDraftFile('tal1073-orphan', 'orphan text')
    writeFileSync(sessionIndexPath(s.deps.sessionStore), 'corrupt json')
    expect(await call('/api/sessions/cleanup_zero_message')).toEqual([200, { ok: true, cleaned: 0 }])
    expect([draftText('tal1073-disk'), draftText('tal1073-other'), draftText(cached), draftText('tal1073-orphan')]).toEqual(['tal1073-disk text', 'tal1073-other text', 'cache-only text', null])
  })
})

describe('the file a companion page shows (TAL-1458)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())
  const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/focus-path.json'), 'utf8')) as { stored_tool_calls: Json[]; session: Json } & Record<'tool_a' | 'tool_b' | 'shell', { data: Json }>

  it('reports the last persisted call\'s focus path on the detail and on mutation replies', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'Edit the demo' }, { role: 'assistant', content: 'Done.' }]
    session.tool_calls = fixture.stored_tool_calls
    await s.deps.sessionStore.save(session)
    const expected = fixture.session.focus_path
    expect(((await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=50`))).session as Json).focus_path).toBe(expected)
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).focus_path).toBe(expected)
    expect(((await json(await post(s, '/api/session/rename', { session_id: sid, title: 'Demo' }))).session as Json).focus_path).toBe(expected)
  })

  it('is null for a session without a workspace-relative file call', async () => {
    const sid = String((await newSession(s)).session_id)
    await writeMessages(s, sid, [{ role: 'user', content: 'hi' }])
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).focus_path).toBeNull()
  })
})

describe('project deletion unlinks every session that names it (TAL-1028)', () => {
  it('a cache-only new chat drops the deleted project before its first save', async () => {
    const s = await bootTestServer()
    const store = s.deps.sessionStore
    try {
      const pid = String(((await json(await post(s, '/api/projects/create', { name: 'Doomed' }))).project as Json).project_id)
      const sid = String((await newSession(s, { project_id: pid })).session_id)
      expect(existsSync(sessionPath(store, sid))).toBe(false)
      expect((await post(s, '/api/projects/delete', { project_id: pid })).status).toBe(200)
      expect(((await json(await s.get('/api/projects'))).projects as Json[]).some((p) => p.project_id === pid)).toBe(false)
      expect(existsSync(sessionPath(store, sid))).toBe(false)
      expect(existsSync(sessionIndexPath(store))).toBe(false)
      expect((await post(s, '/api/session/rename', { session_id: sid, title: 'Renamed' })).status).toBe(200)
      expect(store.sessions.get(sid)!.project_id).toBeNull()
      expect((JSON.parse(readFileSync(sessionPath(store, sid), 'utf8')) as Json).project_id).toBeNull()
      expect((((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json)).project_id).toBeNull()
    } finally {
      await s.close()
    }
  })

  it('clears cache-only drafts, resident, disk-only, metadata-only and active sessions without persisting drafts', async () => {
    const s = await bootTestServer()
    const store = s.deps.sessionStore
    const liveIds = s.deps.sessions.deps.runtime.activeStreamIds
    const onDisk = (sid: string): Json | null => existsSync(sessionPath(store, sid)) ? JSON.parse(readFileSync(sessionPath(store, sid), 'utf8')) as Json : null
    const detail = async (sid: string): Promise<Json> => (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    try {
      const project = async (name: string): Promise<string> => String(((await json(await post(s, '/api/projects/create', { name }))).project as Json).project_id)
      const doomed = await project('Doomed'), kept = await project('Kept')
      const saved = async (projectId: string): Promise<string> => {
        const sid = String((await newSession(s, { project_id: projectId })).session_id)
        await writeMessages(s, sid, [{ role: 'user', content: 'hi', timestamp: 1 }])
        return sid
      }
      const draft = String((await newSession(s, { project_id: doomed })).session_id)
      const keptDraft = String((await newSession(s, { project_id: kept })).session_id)
      store.sessions.get(keptDraft)!.composer_draft = { text: 'unsent', files: [] }
      const resident = await saved(doomed)
      const diskOnly = await saved(doomed)
      store.sessions.delete(diskOnly)
      const stub = await saved(doomed)
      store.sessions.set(stub, (await store.loadMetadataOnly(stub))!)
      expect(store.sessions.get(stub)!.loadedMetadataOnly).toBe(true)
      const active = await saved(doomed)
      const keptSaved = await saved(kept)
      store.sessions.get(active)!.active_stream_id = 'tal-1028-stream'
      liveIds.add('tal-1028-stream')
      expect(onDisk(draft)).toBeNull()
      const indexRows = async (sid: string): Promise<Json[]> => (await store.readIndexEntries()).filter((row) => row.session_id === sid)
      const draftRows = (await indexRows(draft)).length

      expect((await post(s, '/api/projects/delete', { project_id: doomed })).status).toBe(200)
      expect(((await json(await s.get('/api/projects'))).projects as Json[]).map((p) => p.project_id)).toEqual([kept])

      // The cache-only draft is unlinked in memory and stays unpersisted; no index row is added or left stale.
      expect(store.sessions.get(draft)!.project_id).toBeNull()
      expect(onDisk(draft)).toBeNull()
      expect((await indexRows(draft)).map((row) => row.project_id)).toEqual(Array<null>(draftRows).fill(null))
      // Its next ordinary save persists project_id:null; the dead ID never reappears.
      expect((await post(s, '/api/session/rename', { session_id: draft, title: 'Renamed draft' })).status).toBe(200)
      expect(onDisk(draft)?.project_id).toBeNull()
      expect((await detail(draft)).project_id).toBeNull()

      for (const sid of [resident, diskOnly, stub]) {
        expect(onDisk(sid)?.project_id, sid).toBeNull()
        expect((onDisk(sid)?.messages as Json[]).map((m) => m.content), sid).toEqual(['hi'])
        expect((await detail(sid)).project_id, sid).toBeNull()
      }
      expect((await store.readIndexEntries()).filter((row) => row.project_id === doomed)).toEqual([])

      // A running turn is unlinked in memory; its own next save persists the change.
      const live = store.sessions.get(active)!
      expect(live.project_id).toBeNull()
      liveIds.delete('tal-1028-stream')
      live.active_stream_id = null
      await store.save(live)
      expect(onDisk(active)?.project_id).toBeNull()

      // Other projects keep their sessions, and an unrelated draft stays unpersisted with its unsent text.
      expect(onDisk(keptSaved)?.project_id).toBe(kept)
      expect(store.sessions.get(keptDraft)!.project_id).toBe(kept)
      expect(store.sessions.get(keptDraft)!.composer_draft).toEqual({ text: 'unsent', files: [] })
      expect(onDisk(keptDraft)).toBeNull()

      // Repeated deletion keeps its refusal.
      expect((await post(s, '/api/projects/delete', { project_id: doomed })).status).toBe(404)
    } finally {
      liveIds.delete('tal-1028-stream')
      await s.close()
    }
  })
})

describe('session detail ships each call\'s outcome (TAL-2335)', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  const fixturePath = join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json')
  const call = (id: string, name: string, args: Json): Json => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const reply = (id: string, result: Json, timestamp: number, turn: string): Json => ({ role: 'tool', message_id: `result-${id}`, tool_call_id: id, content: JSON.stringify(result), timestamp, _turn_id: turn })
  const diff = '--- a/src/auth/session.ts\n+++ b/src/auth/session.ts\n@@ -10,3 +10,4 @@\n-const expiry = Math.floor(ttl)\n+const expiry = Math.ceil(ttl)\n+// Round up so the cookie outlives the token.\n export { expiry }\n'
  /** The owner-approved mock's three turns: Talaria tools and agent state, code and search, then web, a question, Kanban, apps and a skill. The apps are MCP tools, which carry no catalog logo another test may have cached. */
  const transcript: Json[] = [
    { role: 'user', content: 'Tell the release chat it\'s shipped, approve its deploy, remember I prefer Postgres, and pause the daily digest.', message_id: 'outcome-user-1', timestamp: 9500, _turn_id: 'outcome-run-1' },
    { role: 'assistant', content: '', message_id: 'outcome-calls-1', timestamp: 9501, _turn_id: 'outcome-run-1', tool_calls: [
      call('call-list', 'session_list', { query: 'release' }),
      call('call-send', 'session_send', { session_id: 'release-chat', message: 'Shipped.' }),
      call('call-approve', 'approval_respond', { session_id: 'release-chat', approval_id: 'approval-1', choice: 'once' }),
      call('call-goal', 'goal_set', { session_id: 'release-chat', goal: 'Watch the deploy' }),
      call('call-memory', 'memory', { action: 'add', target: 'user', content: 'Prefers Postgres' }),
      call('call-pause', 'cronjob_manage', { action: 'pause', job_id: 'digest' }),
    ] },
    reply('call-list', { sessions: [{ session_id: 'release-chat', title: 'Release' }] }, 9502, 'outcome-run-1'),
    reply('call-send', { outcome: 'queued', stream_id: null, steer_id: 'steer-1' }, 9503, 'outcome-run-1'),
    reply('call-approve', { ok: true, choice: 'once' }, 9504, 'outcome-run-1'),
    reply('call-goal', { ok: true, action: 'set' }, 9505, 'outcome-run-1'),
    reply('call-memory', { success: true, done: true, target: 'user', usage: '5% — 110/2,200 chars', entry_count: 3, message: 'Applied 1 operation(s).' }, 9506, 'outcome-run-1'),
    reply('call-pause', { success: true, job: { job_id: 'digest', name: 'Daily digest', schedule: 'every day at 08:00', next_run_at: null, enabled: false, state: 'paused' } }, 9507, 'outcome-run-1'),
    { role: 'assistant', content: 'Done. The release chat has the message, its deploy is approved, Postgres is saved as your preference, and the daily digest is paused.', message_id: 'outcome-answer-1', timestamp: 9508, _turn_id: 'outcome-run-1' },
    { role: 'user', content: 'Why is the login test failing?', message_id: 'outcome-user-2', timestamp: 9510, _turn_id: 'outcome-run-2' },
    { role: 'assistant', content: '', message_id: 'outcome-calls-2', timestamp: 9511, _turn_id: 'outcome-run-2', tool_calls: [
      call('call-test', 'terminal', { command: 'npm test -- auth.spec.ts' }),
      call('call-status', 'terminal', { command: 'git status' }),
      call('call-grep', 'search_files', { pattern: 'TODO(auth)' }),
      call('call-read', 'read_file', { path: 'src/auth/session.ts' }),
      call('call-patch', 'patch', { path: 'src/auth/session.ts', old_string: 'Math.floor(ttl)', new_string: 'Math.ceil(ttl)' }),
    ] },
    reply('call-test', { output: 'FAIL auth.spec.ts\n  expected cookie to outlive token', exit_code: 1, error: null }, 9512, 'outcome-run-2'),
    reply('call-status', { output: 'On branch main\nnothing to commit', exit_code: 0, error: null }, 9513, 'outcome-run-2'),
    reply('call-grep', { total_count: 0, matches: [] }, 9514, 'outcome-run-2'),
    reply('call-read', { content: '10|const expiry = Math.floor(ttl)', total_lines: 40 }, 9515, 'outcome-run-2'),
    reply('call-patch', { success: true, diff }, 9516, 'outcome-run-2'),
    { role: 'assistant', content: 'The session cookie expired one second early because the expiry was rounded down. I changed it to round up; the test passes now.', message_id: 'outcome-answer-2', timestamp: 9517, _turn_id: 'outcome-run-2' },
    { role: 'user', content: 'Check for a newer Agent release, then file it and move the login ticket along.', message_id: 'outcome-user-3', timestamp: 9520, _turn_id: 'outcome-run-3' },
    { role: 'assistant', content: '', message_id: 'outcome-calls-3', timestamp: 9521, _turn_id: 'outcome-run-3', tool_calls: [
      call('call-web', 'web_search', { query: 'hermes agent 0.23.2 release' }),
      call('call-web-none', 'web_search', { query: 'hermes agent 0.24 changelog' }),
      call('call-ask', 'clarify', { questions: [{ question: 'Which repository to file in?', choices: ['MaudeCode/talaria', 'MaudeCode/hermes'] }] }),
      call('call-move', 'kanban_request_review', { task_id: 't_login', summary: 'Fixed the redirect' }),
      call('call-issue', 'mcp__github__create_issue', { title: 'Agent 0.23.2 is out' }),
      call('call-mail', 'mcp__gmail__send_email', { to: 'owner@example.com', subject: 'Agent 0.23.2' }),
      call('call-skill', 'skill_manage', { action: 'edit', name: 'deploy-checklist', content: '# Deploy checklist' }),
    ] },
    reply('call-web', { success: true, data: { web: [{ title: 'Hermes Agent 0.23.2', url: 'https://example.com/hermes/0.23.2', description: 'Release notes' }] } }, 9522, 'outcome-run-3'),
    reply('call-web-none', { success: true, data: { web: [] } }, 9523, 'outcome-run-3'),
    reply('call-ask', { responses: [{ question: 'Which repository to file in?', choices_offered: ['MaudeCode/talaria', 'MaudeCode/hermes'], status: 'answered', user_response: 'MaudeCode/talaria' }], outcome: 'answered' }, 9524, 'outcome-run-3'),
    reply('call-move', { ok: true, task_id: 't_login', status: 'review' }, 9525, 'outcome-run-3'),
    reply('call-issue', { error: 'Resource not accessible by integration' }, 9526, 'outcome-run-3'),
    reply('call-mail', { id: 'message-1', threadId: 'thread-1' }, 9527, 'outcome-run-3'),
    reply('call-skill', { success: true, staged: true, pending_id: 'pending-1', gist: 'Add a rollback step', message: 'Waiting for the user to approve.' }, 9528, 'outcome-run-3'),
    { role: 'assistant', content: '0.23.2 is out. GitHub refused the issue because the integration can\'t write to that repository, so I emailed you the details instead. The login ticket is in Review.', message_id: 'outcome-answer-3', timestamp: 9529, _turn_id: 'outcome-run-3' },
  ]
  const expected: Record<string, Json | undefined> = {
    'call-list': undefined, 'call-send': { key: 'sent', tone: 'neutral' }, 'call-approve': { key: 'approved', tone: 'neutral' }, 'call-goal': { key: 'goal_set', tone: 'neutral' },
    'call-memory': { key: 'memory_added', tone: 'neutral', count: 1 }, 'call-pause': { key: 'paused', tone: 'neutral' },
    'call-test': { key: 'exit', tone: 'error', count: 1 }, 'call-status': undefined, 'call-grep': { key: 'no_matches', tone: 'neutral' }, 'call-read': undefined, 'call-patch': undefined,
    'call-web': undefined, 'call-web-none': { key: 'no_results', tone: 'neutral' }, 'call-ask': { key: 'answered', tone: 'neutral', value: 'MaudeCode/talaria' },
    'call-move': { key: 'moved_to', tone: 'neutral', value: 'Review' }, 'call-issue': { key: 'failed', tone: 'error', value: 'Resource not accessible by integration' },
    'call-mail': undefined, 'call-skill': { key: 'pending_approval', tone: 'attention' },
  }

  it('matches the shared contract fixture, each call with the outcome its row shows, on the calls and the scene alike', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = structuredClone(transcript)
    session.title = 'Tool row outcomes'
    await s.deps.sessionStore.save(session)
    const fixture = (JSON.parse(readFileSync(fixturePath, 'utf8')) as Json).tool_outcome_views as Json
    for (const query of ['', '&msg_limit=50']) {
      const messages = JSON.parse(JSON.stringify(((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages).replaceAll(sid, 'outcome-session')) as Json[]
      expect(messages, query).toEqual((fixture.session as Json).messages)
      for (const turn of [1, 2, 3]) {
        const calls = messages.find((m) => m.message_id === `outcome-calls-${String(turn)}`)?.tool_calls as Json[]
        const rows = ((messages.find((m) => m.message_id === `outcome-answer-${String(turn)}`)?._anchor_activity_scene as Json).activity_rows as Json[]).filter((r) => r.role === 'tool').map((r) => r.tool as Json)
        for (const list of [calls, rows]) for (const c of list) expect((c.result_view as Json | null)?.outcome, `${query} ${String(c.id)}`).toEqual(expected[String(c.id)])
      }
    }
  })
})

describe('session persistence and streaming flags', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('save writes the session JSON with its id and messages', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'persist me' }]
    await s.deps.sessionStore.save(session)
    const raw = JSON.parse(readFileSync(join(s.state, 'sessions', `${sid}.json`), 'utf8')) as Json
    expect(raw.session_id).toBe(sid)
    expect((raw.messages as Json[])[0]).toMatchObject({ role: 'user', content: 'persist me' })
  })

  it('pending prompt, start time, and stream id survive a reload from disk', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.pending_user_message = 'still pending'
    session.pending_started_at = 1234.5
    session.active_stream_id = 'stream-restart'
    await s.deps.sessionStore.save(session)
    s.deps.sessionStore.sessions.delete(sid)
    const reloaded = (await s.deps.sessionStore.get(sid))
    expect(reloaded).toMatchObject({ pending_user_message: 'still pending', pending_started_at: 1234.5, active_stream_id: 'stream-restart' })
  })

  it('live stream ids mark both indexed and in-memory sessions as streaming', async () => {
    const indexed = String((await newSession(s)).session_id)
    const inMemory = String((await newSession(s)).session_id)
    for (const [sid, stream] of [[indexed, 'live-1'], [inMemory, 'live-2']] as const) {
      const session = (await s.deps.sessionStore.get(sid))
      session.messages = [{ role: 'user', content: 'hi' }]
      session.active_stream_id = stream
      await s.deps.sessionStore.save(session)
      s.deps.registry.liveIds.add(stream)
    }
    s.deps.sessionStore.sessions.delete(indexed)
    const rows = (await allSessions(s.deps.sessionStore))
    for (const sid of [indexed, inMemory]) expect(rows.find((r) => r.session_id === sid)).toMatchObject({ is_streaming: true })
    expect(rows.find((r) => r.session_id === indexed)?.active_stream_id).toBe('live-1')
    s.deps.registry.liveIds.delete('live-1')
    s.deps.registry.liveIds.delete('live-2')
  })

  it('a persisted stream id does not resurrect streaming after a restart', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'hi' }]
    session.active_stream_id = 'gone-after-restart'
    await s.deps.sessionStore.save(session)
    s.deps.sessionStore.sessions.delete(sid)
    const row = (await allSessions(s.deps.sessionStore)).find((r) => r.session_id === sid)
    expect(row?.active_stream_id).toBe('gone-after-restart')
    expect(row?.is_streaming).toBe(false)
  })

  it('the HTTP list repairs a stale stream id before serialising', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'hi' }]
    session.active_stream_id = 'stale-list'
    await s.deps.sessionStore.save(session)
    const rows = (await json(await s.get('/api/sessions'))).sessions as Json[]
    expect(rows.find((r) => r.session_id === sid)).toMatchObject({ active_stream_id: null, is_streaming: false })
  })

  it('clear persists empty transcript, context, and tool calls with a clear generation', async () => {
    const sid = String((await newSession(s)).session_id)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }]
    session.context_messages = [{ role: 'user', content: 'hi' }]
    session.tool_calls = [{ name: 't' }]
    await s.deps.sessionStore.save(session)
    const res = await post(s, '/api/session/clear', { session_id: sid })
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.ok).toBe(true)
    expect((body.session as Json).active_stream_id ?? null).toBeNull()
    expect((body.session as Json).pending_user_message ?? null).toBeNull()
    const raw = JSON.parse(readFileSync(join(s.state, 'sessions', `${sid}.json`), 'utf8')) as Json
    expect(raw.messages).toEqual([])
    expect(raw.context_messages).toEqual([])
    expect(raw.tool_calls).toEqual([])
    expect(String(raw.clear_generation)).toMatch(/^[0-9a-f]{32}$/)
  })
})

describe('import scrubbing and ephemeral projection', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => { sidecar = new FakeSidecar(); s = await bootTestServer({ sidecar }) })
  afterAll(() => s.close())

  it('an import drops provider sidecars and row-id aliases but keeps nested alias-named keys', async () => {
    const res = await post(s, '/api/session/import', {
      messages: [{ role: 'user', content: { text: 'hi', api_content: 'nested stays' }, api_content: 'provider only', _state_db_row_id: 4, state_db_row_id: 5 }, { role: 'assistant', content: 'yo', _db_row_id: 6 }],
      tool_calls: [{ name: 'read', api_content: 'gone', _state_db_row_id: 7 }],
    })
    expect(res.status, await res.clone().text()).toBe(200)
    const sid = String(((await json(res)).session as Json).session_id)
    const raw = JSON.parse(readFileSync(join(s.state, 'sessions', `${sid}.json`), 'utf8')) as Json
    const messages = raw.messages as Json[]
    for (const m of messages) for (const k of ['api_content', '_state_db_row_id', 'state_db_row_id', '_db_row_id']) expect(m, k).not.toHaveProperty(k)
    expect((messages[0]!.content as Json).api_content).toBe('nested stays')
    expect((raw.tool_calls as Json[])[0]).not.toHaveProperty('api_content')
    expect((raw.tool_calls as Json[])[0]).not.toHaveProperty('_state_db_row_id')
  })

  it('a non-list tool_calls answers 400 and creates nothing', async () => {
    const before = (await s.deps.sessionStore.backend.ids()).size
    const res = await post(s, '/api/session/import', { messages: [{ role: 'user', content: 'hi' }], tool_calls: { name: 'not a list' } })
    expect(res.status).toBe(400)
    expect((await s.deps.sessionStore.backend.ids()).size).toBe(before)
  })

  it('a btw turn ends with only role, content and an id per message', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    sidecar.respond('chat.start', (params) => ({
      status: 'completed', messages: [{ role: 'user', content: str(params.user_message), api_content: 'secret', _state_db_row_id: 1 }, { role: 'assistant', content: 'because', api_content: 'secret' }], final_response: 'because', error: null, failed: false, partial: false, compression_exhausted: false,
      tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {}, model: 'm', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [],
    }))
    const started = await json(await post(s, '/api/btw', { session_id: sid, question: 'why?' }))
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(started.stream_id)}&replay=1`, (f) => f.event === 'done')
    const done = frames.find((f) => f.event === 'done')?.data as Json
    expect(done.ephemeral).toBe(true)
    const session = done.session as Json
    expect(session.session_id).toBe(started.session_id)
    expect(session.messages).toEqual([{ role: 'user', content: expect.any(String) as unknown, message_id: expect.any(String) as unknown }, { role: 'assistant', content: 'because', message_id: expect.any(String) as unknown }])
    await vi.waitFor(() => { expect(existsSync(join(s.state, 'sessions', `${String(started.session_id)}.json`))).toBe(false) })
  })
})

describe('runtime seams from review round 10', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  const synced: Json[] = []
  /** One session's title syncs. An earlier test's chat can still sync its own title after `done`, so no test reads `synced` whole or by position. */
  const syncedFor = (sid: string): Json[] => synced.filter((params) => params.session_id === sid)
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    sidecar.respond('state_db.sync_title', (params) => { synced.push(params); return { ok: true as const } })
    s = await bootTestServer({ sidecar })
  })
  afterAll(() => s.close())

  it('a provider-qualified model is split before it is persisted or sent to the sidecar', async () => {
    const created = (await json(await post(s, '/api/session/new', { model: '@nous:openai/gpt-5.4-mini' }))).session as Json
    expect(created).toMatchObject({ model: 'openai/gpt-5.4-mini', model_provider: 'nous' })
    let seen: Json | null = null
    sidecar.respond('chat.start', (params) => { seen = params; return { status: 'completed', messages: [{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }], final_response: 'ok', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {}, model: 'm', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] } })
    const started = await json(await post(s, '/api/chat/start', { session_id: created.session_id, message: 'hi', model: '@nous:openai/gpt-5.4-mini' }))
    await s.sse(`/api/chat/stream?stream_id=${String(started.stream_id)}&replay=1`, (f) => f.event === 'done')
    expect(seen).toMatchObject({ model: 'openai/gpt-5.4-mini', model_provider: 'nous' })
    const updated = (await json(await post(s, '/api/session/update', { session_id: created.session_id, model: '@openrouter:anthropic/claude-sonnet-4.6' }))).session as Json
    expect(updated).toMatchObject({ model: 'anthropic/claude-sonnet-4.6', model_provider: 'openrouter' })
  })

  it('renaming a session syncs the title to state.db only when sync_to_insights is on', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const other = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    await post(s, '/api/session/rename', { session_id: sid, title: 'quiet' })
    expect(syncedFor(sid)).toEqual([])
    await s.deps.settings.save({ sync_to_insights: true })
    try {
      // The rename response waits for the state.db acknowledgement, so an immediate insights read sees the new title.
      let entered!: () => void
      let ackSync!: () => void
      const syncing = new Promise<void>((resolve) => { entered = resolve })
      const acknowledged = new Promise<void>((resolve) => { ackSync = resolve })
      const original = sidecar.responderFor('state_db.sync_title')
      sidecar.respond('state_db.sync_title', async (params) => { if (params.session_id === sid) { entered(); await acknowledged } synced.push(params); return { ok: true as const } })
      const renaming = post(s, '/api/session/rename', { session_id: sid, title: 'loud' })
      let settled = false
      void renaming.then(() => { settled = true })
      try {
        await syncing
        // Another session's whole rename, sync included, runs while this one waits: a response that did not wait would be back first.
        expect((await post(s, '/api/session/rename', { session_id: other, title: 'foreign' })).status).toBe(200)
        expect(syncedFor(other)).toHaveLength(1)
        expect(settled).toBe(false)
        ackSync()
        expect((await renaming).status).toBe(200)
      } finally {
        ackSync()
        await renaming
        sidecar.respond('state_db.sync_title', original)
      }
      expect(syncedFor(sid).at(-1)).toMatchObject({ session_id: sid, title: 'loud', profile_home: s.state, manual: true })
      // Regenerating a manually named session applies the full generated-title transition (manual flag cleared,
      // generated flag set) and syncs the new title as a user-requested one, so it replaces the manual name in state.db.
      const manual = (await s.deps.sessionStore.get(sid))
      manual.messages = [{ role: 'user', content: 'How do I rotate the deploy key on the staging cluster safely?' }, { role: 'assistant', content: 'Rotate it in two steps: add the new key, then remove the old one once every node picked it up.' }]
      await s.deps.sessionStore.save(manual)
      expect((await s.deps.sessionStore.get(sid)).manual_title).toBe(true)
      sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Rotate staging deploy key', usage: null }))
      const regenerated = await post(s, '/api/session/title/regenerate', { session_id: sid })
      expect(regenerated.status, await regenerated.clone().text()).toBe(200)
      expect((await json(regenerated)).title).toBe('Rotate staging deploy key')
      const after = (await s.deps.sessionStore.get(sid))
      expect([after.title, after.manual_title, after.llm_title_generated]).toEqual(['Rotate staging deploy key', false, true])
      expect(syncedFor(sid).at(-1)).toMatchObject({ session_id: sid, title: 'Rotate staging deploy key', manual: true })
    } finally {
      await s.deps.settings.save({ sync_to_insights: false })
    }
  })

  it('a generated title syncs to state.db as a model title, and a local summary as derived (TAL-2588)', async () => {
    sidecar.respond('chat.start', (params) => ({ status: 'completed', messages: [...(params.conversation_history as Json[]), { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Run chown on the volume.' }], final_response: 'Run chown on the volume.', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {}, model: 'm', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] }))
    const titled = async (aux: () => { model: string; text: string; usage: null }): Promise<Json[]> => {
      sidecar.respond('aux.complete', aux)
      const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
      await runTurn(s, sid, 'fix the docker volume permissions', { query: '&replay=1' })
      return syncedFor(sid)
    }
    await s.deps.settings.save({ sync_to_insights: true })
    try {
      expect((await titled(() => { throw new Error('no aux model') }))[0]).toMatchObject({ title: 'fix docker volume permissions', manual: false, title_source: 'derived' })
      // TAL-3130: the title named at send is tentative, so it syncs as derived and the refined model title replaces it.
      expect((await titled(() => ({ model: 'aux', text: 'Docker volume permissions', usage: null }))).slice(0, 2)).toMatchObject([
        { title: 'Docker volume permissions', manual: false, title_source: 'derived' },
        { title: 'Docker volume permissions', manual: false, title_source: 'llm' },
      ])
    } finally {
      await s.deps.settings.save({ sync_to_insights: false })
    }
  })

  it('a settled turn syncs the session usage to state.db only when sync_to_insights is on', async () => {
    const usageSynced: Json[] = []
    sidecar.respond('state_db.sync_usage', (params) => { usageSynced.push(params); return { ok: true as const } })
    sidecar.respond('chat.start', (params) => ({ status: 'completed', messages: [...(params.conversation_history as Json[]), { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }], final_response: 'ok', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 120, completion_tokens: 30, cache_read_tokens: 40, cache_write_tokens: 8, estimated_cost_usd: 0.0125 }, context: {}, model: 'used-model', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] }))
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const turn = async (message: string): Promise<void> => {
      await runTurn(s, sid, message, { query: '&replay=1' })
    }
    await turn('quiet turn')
    expect(usageSynced).toEqual([])
    await s.deps.settings.save({ sync_to_insights: true })
    try {
      await turn('loud turn')
      expect(usageSynced).toHaveLength(1)
      const session = (await s.deps.sessionStore.get(sid))
      expect(usageSynced[0]).toMatchObject({
        profile_home: s.state, session_id: sid, input_tokens: 120, output_tokens: 30, cache_read_tokens: 40, cache_write_tokens: 8,
        estimated_cost: 0.0125, model: 'used-model', message_count: session.messages.length,
      })
      expect(session.messages.length).toBeGreaterThan(0)
      // A failed or cancelled turn persists the counters the stream reported, so state.db follows those exits too.
      for (const [status, usage] of [['error', { prompt_tokens: 200, completion_tokens: 50, cache_read_tokens: 60, cache_write_tokens: 9, estimated_cost_usd: 0.02 }], ['cancelled', { prompt_tokens: 260, completion_tokens: 70, cache_read_tokens: 80, cache_write_tokens: 10, estimated_cost_usd: 0.03 }]] as const) {
        sidecar.respond('chat.start', () => ({ status, messages: [], final_response: '', error: status === 'error' ? 'HTTP 500: upstream failed' : null, failed: status === 'error', partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage, context: {}, model: 'used-model', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: false, pending_steer: '', live_tool_calls: [] }))
        const before = usageSynced.length
        await turn(`${status} turn`)
        await expect.poll(() => usageSynced.length).toBe(before + 1)
        const settled = (await s.deps.sessionStore.get(sid))
        expect(usageSynced.at(-1)).toMatchObject({ session_id: sid, input_tokens: settled.input_tokens, output_tokens: settled.output_tokens, estimated_cost: settled.estimated_cost, message_count: settled.messages.length })
        if (status === 'cancelled') expect(usageSynced.at(-1)).toMatchObject({ input_tokens: usage.prompt_tokens, estimated_cost: usage.estimated_cost_usd })
      }
    } finally {
      await s.deps.settings.save({ sync_to_insights: false })
    }
  })

  it('a settled turn syncs only a manual title with its usage, leaving an automatic title to its own provenance (TAL-2626, TAL-2631)', async () => {
    const usageSynced: Json[] = []
    sidecar.respond('state_db.sync_usage', (params) => { usageSynced.push(params); return { ok: true as const } })
    sidecar.respond('chat.start', (params) => ({ status: 'completed', messages: [...(params.conversation_history as Json[]), { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }], final_response: 'ok', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {}, model: 'm', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] }))
    let generatedTitle = 'Docker volume permissions'
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: generatedTitle, usage: null }))
    const turns = s.deps.turns as unknown as { deps: { titleRefreshEvery: (() => number) | undefined } }
    const refreshEvery = turns.deps.titleRefreshEvery
    const newSession = async (): Promise<string> => String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const turn = async (sid: string, message: string): Promise<void> => {
      await runTurn(s, sid, message, { query: '&replay=1' })
    }
    const titleSyncs = (sid: string): Json[] => syncedFor(sid).map(({ title, manual, title_source, replace_automatic }) => ({ title, manual, title_source, replace_automatic }))
    // Titled while Sync to Insights was off: a later turn still fills the state.db row with it.
    const titledEarlier = await newSession()
    await turn(titledEarlier, 'fix the docker volume permissions')
    expect(titleSyncs(titledEarlier)).toEqual([])
    await s.deps.settings.save({ sync_to_insights: true })
    try {
      const sid = await newSession()
      await turn(sid, 'fix the docker volume permissions')
      expect(usageSynced).toHaveLength(1)
      expect(usageSynced[0]).toMatchObject({ session_id: sid, message_count: 2 })
      expect(usageSynced[0]).not.toHaveProperty('title')
      // The tentative title named at send (TAL-3130), then the generated title over it; the trailing lowest-rank fill cannot replace it.
      const generated = { title: 'Docker volume permissions', manual: false }
      expect(titleSyncs(sid)).toEqual([{ ...generated, title_source: 'derived' }, { ...generated, title_source: 'llm' }, { ...generated, title_source: 'derived' }])
      await turn(titledEarlier, 'and the log directory?')
      expect(usageSynced.at(-1)).not.toHaveProperty('title')
      expect(titleSyncs(titledEarlier)).toEqual([{ ...generated, title_source: 'derived' }])
      // TAL-2631: an adaptive refresh is a model title over the earlier one, so only it asks state.db to replace one.
      turns.deps.titleRefreshEvery = () => 2
      generatedTitle = 'Docker volumes'
      await turn(sid, 'and the volume owner?')
      turns.deps.titleRefreshEvery = refreshEvery
      const refreshed = { title: 'Docker volumes', manual: false }
      expect(titleSyncs(sid).slice(3)).toEqual([{ ...refreshed, title_source: 'llm', replace_automatic: true }, { ...refreshed, title_source: 'derived' }])
      await post(s, '/api/session/rename', { session_id: sid, title: 'Volume fix' })
      await turn(sid, 'and the log directory?')
      expect(usageSynced.at(-1)).toMatchObject({ session_id: sid, title: 'Volume fix' })
      expect(titleSyncs(sid).at(-1)).toEqual({ title: 'Volume fix', manual: true, title_source: undefined })
    } finally {
      turns.deps.titleRefreshEvery = refreshEvery
      await s.deps.settings.save({ sync_to_insights: false })
    }
  })

  it('a model switch resolves the context length and its guard route from the sidecar with the profile config inputs and the detail load reports it', async () => {
    let seenInputs: Json | null = null
    let seenGuard: Json | null = null
    sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: { model: { provider: 'custom', base_url: 'https://llm.example/v1' }, providers: { custom: { api_key: 'sk-custom-1234', models: [{ id: 'big-model', context_length: 1_000_000 }] } } } }))
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
    s.deps.agentConfig.invalidate()
    sidecar.respond('models.context_length', (params) => { seenInputs = params; return { model: params.model, context_length: params.config_context_length ?? 200_000 } })
    sidecar.respond('models.selection_warnings', (params) => { seenGuard = params; return { warnings: [], context_tokens: null, provider: params.provider ?? '', base_url: params.base_url ?? '' } })
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const updated = (await json(await post(s, '/api/session/update', { session_id: sid, model: 'big-model', model_provider: 'custom' }))).session as Json
    expect(updated.context_length).toBe(1_000_000)
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect(detail.context_length).toBe(1_000_000)
    expect(s.deps.sessions.deps.contextLengthFor('big-model', 'custom')).toBe(1_000_000)
    expect(seenInputs).toMatchObject({ model: 'big-model', provider: 'custom', base_url: 'https://llm.example/v1', config_context_length: 1_000_000 })
    // TAL-2616: the guard prices the same route the probe reads, so the sidecar never selects a runtime credential for it.
    expect(seenGuard).toMatchObject({ model: 'big-model', provider: 'custom', base_url: 'https://llm.example/v1' })
  })
})
