/** TAL-3399: a session's saves, deletes and cached reads keep each other's results when they overlap. */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { deferred } from '../test/deferred.js'
import { bootTestServer, post, type TestServer } from '../test/harness.js'
import type { SessionService } from './service.js'
import { Session } from './session.js'
import { SessionBusy, SessionNotFound, SessionStore, type SessionStoreDeps } from './store.js'

type Op = (sessions: SessionService, sid: string) => Promise<unknown>

const METADATA_MUTATIONS: [string, Op][] = [
  ['persistGeneratedTitle', (sessions, sid) => sessions.persistGeneratedTitle(sid, 'Generated', 'session_title')],
  ['rename', (sessions, sid) => sessions.rename(sid, 'Renamed')],
  ['pin', (sessions, sid) => sessions.pin(sid, true)],
  ['move', (sessions, sid) => sessions.move(sid, null)],
  ['setToolsets', (sessions, sid) => sessions.setToolsets(sid, ['web'])],
  ['setPersonality', (sessions, sid) => sessions.setPersonality(sid, 'concise')],
  ['truncate', (sessions, sid) => sessions.truncate(sid, 0)],
  ['clear', (sessions, sid) => sessions.clear(sid)],
]

describe('overlapping session writes', () => {
  let s: TestServer
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  /** Runs `op` until it waits for `sid`'s lock, or ends without asking for it, while `holder` is midway through its own turn on the lock. */
  async function duringHolder(sid: string, op: () => Promise<unknown>, holder: { read?: () => Promise<void>; write: () => Promise<void> }): Promise<[unknown, unknown]> {
    const store = s.deps.sessionStore
    const reading = deferred()
    const release = deferred()
    const held = store.withLock(sid, async () => { await holder.read?.(); reading.resolve(); await release.promise; await holder.write() }).then(() => null, (error: unknown) => error)
    await reading.promise
    const lock = vi.spyOn(store, 'withLock')
    onTestFinished(() => { lock.mockRestore() })
    let ended = false
    const outcome = op().then(() => null, (error: unknown) => error).finally(() => { ended = true })
    await vi.waitFor(() => { expect(ended || lock.mock.calls.some(([id]) => id === sid)).toBe(true) })
    release.resolve()
    return Promise.all([held, outcome])
  }

  /** The holder's read-modify-write of one field nothing else here writes; the copy it saved becomes the resident session. */
  function otherWriter(sid: string): { read: () => Promise<void>; write: () => Promise<void> } {
    const store = s.deps.sessionStore
    let copy: Session
    return {
      read: async () => { copy = (await store.load(sid))! },
      write: async () => { copy.extra.other_writer = 'kept'; await store.save(copy); store.sessions.set(sid, copy) },
    }
  }

  async function saved(fields: Partial<Session> = {}): Promise<string> {
    const session = await s.deps.sessionStore.newSession()
    Object.assign(session, { messages: [{ role: 'user', content: 'question', timestamp: 1 }, { role: 'assistant', content: 'answer', timestamp: 2 }], ...fields })
    await s.deps.sessionStore.save(session)
    return session.session_id
  }
  const reloaded = async (sid: string): Promise<Session> => (await s.deps.sessionStore.load(sid))!

  it.each(METADATA_MUTATIONS)('%s that waited for a delete answers not found and does not bring the chat back', async (_name, op) => {
    const store = s.deps.sessionStore
    // A new chat has no stored revision yet, so nothing but the lock can stop its save.
    const sid = (await store.newSession()).session_id
    const [, outcome] = await duringHolder(sid, () => op(s.deps.sessions, sid), { write: async () => { await store.delete(sid) } })
    expect(await store.backend.exists(sid)).toBe(false)
    expect(store.sessions.has(sid)).toBe(false)
    expect(outcome).toMatchObject({ status: 404 })
  })

  it.each<[string, Op]>([
    ...METADATA_MUTATIONS,
    ['saveAnchorScene', (sessions, sid) => sessions.saveAnchorScene({ session_id: sid, message_index: 1, scene: { version: 'activity_scene_v1', activity_rows: [] } })],
    ['branch', (sessions, sid) => sessions.branch(sid, {})],
  ])('%s keeps what another writer saved while it waited', async (_name, op) => {
    const sid = await saved()
    expect(await duringHolder(sid, () => op(s.deps.sessions, sid), otherWriter(sid))).toEqual([null, null])
    expect((await reloaded(sid)).extra.other_writer).toBe('kept')
  })

  it('a branch forks the transcript the writer it waited for left', async () => {
    const sid = await saved()
    const store = s.deps.sessionStore
    let branch = ''
    await duringHolder(sid, async () => { branch = String((await s.deps.sessions.branch(sid, {})).session_id) }, {
      write: async () => { const copy = (await store.load(sid))!; copy.messages = copy.messages.slice(0, 1); await store.save(copy); store.sessions.set(sid, copy) },
    })
    expect((await reloaded(branch)).messages.map((m) => m.content)).toEqual(['question'])
  })

  it('unlinking a deleted project keeps what another writer saved while it waited', async () => {
    const sid = await saved({ project_id: 'tal3399project' })
    expect(await duringHolder(sid, () => s.deps.sessionStore.unlinkProject('tal3399project'), otherWriter(sid))).toEqual([null, null])
    const after = await reloaded(sid)
    expect([after.project_id, after.extra.other_writer]).toEqual([null, 'kept'])
  })

  async function savedInMissingWorkspace(): Promise<string> {
    const gone = join(s.workspace, 'tal3399-gone')
    mkdirSync(gone)
    const sid = await saved({ workspace: gone })
    rmSync(gone, { recursive: true })
    return sid
  }

  it('recovering a missing workspace keeps what another writer saved while it waited', async () => {
    const sid = await savedInMissingWorkspace()
    const gone = (await reloaded(sid)).workspace
    let status = 0
    expect(await duringHolder(sid, async () => { status = (await s.get(`/api/list?session_id=${sid}`)).status }, otherWriter(sid))).toEqual([null, null])
    expect(status).toBe(200)
    const after = await reloaded(sid)
    expect(after.workspace).not.toBe(gone)
    expect(after.extra.other_writer).toBe('kept')
  })

  it('a file delete that recovers a missing workspace acts in the one chosen while it waited', async () => {
    const chosen = join(s.workspace, 'tal3399-chosen')
    mkdirSync(chosen)
    const files = [join(s.workspace, 'tal3399.txt'), join(chosen, 'tal3399.txt')]
    for (const file of files) writeFileSync(file, 'x')
    const sid = await savedInMissingWorkspace()
    await duringHolder(sid, () => post(s, '/api/file/delete', { session_id: sid, path: 'tal3399.txt' }), {
      write: async () => { const chat = await s.deps.sessionStore.get(sid); chat.workspace = chosen; await s.deps.sessionStore.save(chat) },
    })
    expect(files.map((file) => existsSync(file))).toEqual([true, false])
  })

  it('a file delete that waited for its chat to be deleted deletes nothing', async () => {
    const file = join(s.workspace, 'tal3399-deleted-chat.txt')
    writeFileSync(file, 'x')
    const sid = await savedInMissingWorkspace()
    let status = 0
    await duringHolder(sid, async () => { status = (await post(s, '/api/file/delete', { session_id: sid, path: 'tal3399-deleted-chat.txt' })).status }, {
      write: async () => { await s.deps.sessionStore.delete(sid) },
    })
    expect([status, existsSync(file)]).toEqual([404, true])
  })

  it.each<[string, { cached: boolean; metadataOnly: boolean }]>([
    ['a full read', { cached: false, metadataOnly: false }],
    ['a metadata read', { cached: false, metadataOnly: true }],
    ['the full read behind a cached header', { cached: true, metadataOnly: false }],
  ])('%s that a delete overtakes finds nothing and caches nothing', async (_name, { cached, metadataOnly }) => {
    const store = s.deps.sessionStore
    const sid = await saved()
    store.sessions.delete(sid)
    if (cached) await store.get(sid, { metadataOnly: true })
    const read = deferred()
    const release = deferred()
    const method = metadataOnly ? 'loadMetadataOnly' : 'load'
    const original = store[method].bind(store)
    const spy = vi.spyOn(store, method).mockImplementationOnce(async (id: string) => { const session = await original(id); read.resolve(); await release.promise; return session })
    onTestFinished(() => { spy.mockRestore() })
    const outcome = store.get(sid, { metadataOnly }).then(() => null, (error: unknown) => error)
    await read.promise
    expect(await store.delete(sid)).toBe(true)
    release.resolve()
    expect(await outcome).toBeInstanceOf(SessionNotFound)
    expect(store.sessions.has(sid)).toBe(false)
  })

  it('completing a cached header that a delete overtakes finds nothing and caches nothing', async () => {
    const store = s.deps.sessionStore
    const sid = await saved()
    store.sessions.delete(sid)
    const header = await store.get(sid, { metadataOnly: true })
    const original = store.load.bind(store)
    const spy = vi.spyOn(store, 'load').mockImplementationOnce(async (id) => { const session = await original(id); await store.delete(sid); return session })
    onTestFinished(() => { spy.mockRestore() })
    await expect(store.ensureFull(sid, header)).rejects.toBeInstanceOf(SessionNotFound)
    expect(store.sessions.has(sid)).toBe(false)
  })

  it('deleting a session drops its index row that a failed write left queued', async () => {
    const store = s.deps.sessionStore
    await saved()
    await store.index()
    const broken = vi.spyOn(store.backend, 'writeIndex').mockRejectedValue(new Error('synthetic index failure'))
    onTestFinished(() => { broken.mockRestore() })
    const sid = await saved()
    await expect(store.index()).rejects.toThrow('synthetic index failure')
    const { indexPending } = store as unknown as { indexPending: Map<string, unknown> }
    expect(indexPending.has(sid)).toBe(true)
    await store.delete(sid)
    expect(indexPending.has(sid)).toBe(false)
  })
})

describe('the session lock', () => {
  const lockStore = () => {
    const store = new SessionStore({} as SessionStoreDeps)
    return { store, locks: (store as unknown as { locks: Map<string, unknown> }).locks }
  }

  it('leaves no timer behind once it is acquired', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const { store } = lockStore()
    expect(await store.withLock('sid', () => vi.getTimerCount(), { timeoutMs: 5000 })).toBe(0)
  })

  it('a caller that gave up keeps later callers waiting for the holder, and the lock is forgotten after the last one', async () => {
    const { store, locks } = lockStore()
    const release = deferred()
    const order: string[] = []
    const held = store.withLock('sid', async () => { await release.promise; order.push('holder') })
    await expect(store.withLock('sid', () => { order.push('gave up') }, { timeoutMs: 1 })).rejects.toBeInstanceOf(SessionBusy)
    const later = store.withLock('sid', () => { order.push('later') })
    release.resolve()
    await Promise.all([held, later])
    expect(order).toEqual(['holder', 'later'])
    await vi.waitFor(() => { expect(locks.size).toBe(0) })
  })

  it('is forgotten when the last caller gave up', async () => {
    const { store, locks } = lockStore()
    const release = deferred()
    const held = store.withLock('sid', () => release.promise)
    await expect(store.withLock('sid', () => undefined, { timeoutMs: 1 })).rejects.toBeInstanceOf(SessionBusy)
    expect(locks.size).toBe(1)
    release.resolve()
    await held
    await vi.waitFor(() => { expect(locks.size).toBe(0) })
  })
})
