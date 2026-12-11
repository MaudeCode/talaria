import { rmSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootTestServer, type TestServer, openStateDb } from '../test/harness.js'
import { CliSessionSource } from './cli-sessions.js'
import { Session } from './session.js'
import { cheapChangeFingerprint, type StateDbWorkerRequest } from './state-db.js'
import { GatewayWatcher } from './gateway-watcher.js'
import { tempDir } from '../test/temp-dir.js'

describe('batched sidebar reads and targeted lookup cache', () => {
  let server: TestServer
  let home: string
  let path: string
  let now: number
  let source: CliSessionSource
  const calls = vi.spyOn(Worker.prototype, 'postMessage')
  const ops = (): string[] => calls.mock.calls.map(([request]) => (request as StateDbWorkerRequest).op)
  beforeEach(async () => {
    server = await bootTestServer()
    home = tempDir('cli-batches-')
    path = join(home, 'state.db')
    const db = openStateDb(path)
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, title TEXT, model TEXT, message_count INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, timestamp REAL);
      CREATE INDEX idx_messages_session ON messages(session_id, timestamp)`)
    for (const [i, kind] of ['cli', 'webui', 'cron', 'webhook', 'kanban'].entries()) {
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, NULL, 1)').run(kind, kind, i, kind)
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)').run(i, kind, 'user', i)
    }
    db.close()
    // Cache-reuse cases begin with a settled database; writes below remain fresh.
    utimesSync(path, 1, 1)
    now = 100
    source = new CliSessionSource({ store: server.deps.sessionStore, profileHome: () => home, lastWorkspace: () => home,
      profilesMatch: server.deps.profilesMatch, now: () => now, log: () => undefined })
    calls.mockClear()
  })
  afterEach(async () => { await server.close() })

  it('crosses the worker boundary once for the four sidebar queries and storage', async () => {
    const read = await source.read('default')
    expect(read.rows.map((r) => r.session_id)).toEqual(['webui', 'cli', 'cron', 'webhook', 'kanban'])
    expect(read.storage).toEqual({ state: 'ok', reason: null })
    expect(ops()).toEqual(['rowBatches'])
  })

  it('reuses targeted lookups with the same sorted IDs until TTL, database or index changes', async () => {
    const first = await source.read('default', { sessionIds: ['cli', 'cron'], sidebarRows: true })
    calls.mockClear()
    expect(await source.read('default', { sessionIds: ['cron', 'cli'], sidebarRows: true })).toEqual(first)
    expect(ops()).toEqual([])
    first.rows[0]!.title = 'mutated caller copy'
    expect((await source.read('default', { sessionIds: ['cli', 'cron'], sidebarRows: true })).rows[0]?.title).toBe('cron')
    const changes: (() => void | Promise<void>)[] = [
      () => { now += 5 },
      () => { utimesSync(path, new Date(200_000), new Date(200_000)) },
      async () => { await server.deps.sessionStore.save(new Session({ session_id: 'index-change', title: 'Changed' }, { workspace: home, model: null })) },
      () => { source.invalidate() },
    ]
    for (const change of changes) {
      calls.mockClear()
      await change()
      await source.read('default', { sessionIds: ['cli', 'cron'], sidebarRows: true })
      expect(ops()).toEqual(['rowBatches'])
    }
  })

  it('invalidates a targeted snapshot on a WAL-only change', async () => {
    const db = openStateDb(path)
    try {
      db.exec('PRAGMA journal_mode=WAL')
      await source.read('default', { sessionIds: ['cli'] })
      calls.mockClear()
      db.exec("UPDATE sessions SET title = 'New WAL title' WHERE id = 'cli'")
      expect((await source.read('default', { sessionIds: ['cli'] })).rows[0]?.title).toBe('New WAL title')
      expect(ops()).toEqual(['rowBatches'])
    } finally { db.close() }
  })

  it.each([['coarse', 6, false], ['coarse', 0, false], ['coarse', 6, true], ['coarse', 0, true], ['ordinary', 6, false]] as const)('publishes same-size WAL activity with %s timestamps, cache advance %s and future tick %s', async (timestamps, advance, future) => {
    const db = openStateDb(path)
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
      ALTER TABLE sessions ADD COLUMN last_activity_at REAL;
      CREATE INDEX idx_sessions_effective_activity ON sessions(COALESCE(last_activity_at, started_at) DESC, started_at DESC, id DESC)`)
    // Exercise the current whole-second tick and clocks ahead of the sampling host.
    const tick = Math.floor(Date.now() / 1000) + (future ? 86400 : 0)
    const watcher = new GatewayWatcher('default', home, { rows: (profile) => source.read(profile), now: () => now, log: () => undefined })
    const sub = watcher.subscribe()
    const signatures: string[] = []
    try {
      for (const activity of [110, 111, 112, 113]) {
        db.exec('PRAGMA wal_checkpoint(RESTART)')
        db.prepare("UPDATE sessions SET title = ?, last_activity_at = ? WHERE id = 'cli'").run(`activity-${String(activity)}`, activity)
        if (timestamps === 'coarse') for (const file of [path, `${path}-wal`]) utimesSync(file, tick, tick)
        signatures.push([path, `${path}-wal`].map((file) => { const st = statSync(file, { bigint: true }); return `${st.size}:${st.mtimeNs}` }).join('|'))
        now += advance
        await watcher.pollOnce()
        const event = await sub.next(AbortSignal.timeout(100))
        expect(event?.sessions.find((row) => row.session_id === 'cli'), `committed activity ${String(activity)}`).toMatchObject({ title: `activity-${String(activity)}`, updated_at: activity })
      }
      if (timestamps === 'coarse') expect(signatures[3]).toBe(signatures[2])
      expect(ops().filter((op) => op === 'rowBatches')).toHaveLength(4)
      // Once settled, unchanged polls stay cheap, and parity still refreshes the rows.
      for (const file of [path, `${path}-wal`]) utimesSync(file, 1, 1)
      await watcher.pollOnce()
      calls.mockClear()
      for (let i = 0; i < 10; i++) { now += 5; expect(await watcher.pollOnce()).toBe(false) }
      expect(ops().filter((op) => op === 'rowBatches')).toHaveLength(0)
      now += 300
      expect(await watcher.pollOnce()).toBe(true)
      expect(ops().filter((op) => op === 'rowBatches')).toHaveLength(1)
      expect(await sub.next(AbortSignal.timeout(20))).toBeNull()
    } finally { sub.close(); watcher.stop(); db.close() }
  })

  it('publishes database disappearance after an uncertain signature', async () => {
    const tick = Math.floor(Date.now() / 1000) + 86400
    utimesSync(path, tick, tick)
    const watcher = new GatewayWatcher('default', home, { rows: (profile) => source.read(profile), now: () => now, log: () => undefined })
    const sub = watcher.subscribe()
    try {
      expect(await watcher.pollOnce()).toBe(true)
      expect((await sub.next())?.sessions.length).toBeGreaterThan(0)
      rmSync(path)
      expect(await watcher.pollOnce()).toBe(true)
      expect((await sub.next())?.sessions).toEqual([])
    } finally { sub.close(); watcher.stop() }
  })

  it('publishes a title-only Agent rename once through the real CLI row projection', async () => {
    const watcher = new GatewayWatcher('default', home, { rows: (profile) => source.read(profile), now: () => now, log: () => undefined })
    const sub = watcher.subscribe()
    try {
      expect(await watcher.pollOnce()).toBe(true)
      const initial = (await sub.next())!.sessions.find((row) => row.session_id === 'cli')!
      expect(initial).toMatchObject({ title: 'cli', updated_at: 0, message_count: 1 })
      const before = cheapChangeFingerprint(path)
      const db = openStateDb(path)
      try { db.exec("UPDATE sessions SET title = 'Renamed without activity' WHERE id = 'cli'") } finally { db.close() }
      expect(cheapChangeFingerprint(path)).not.toBe(before)
      now += 6
      const projected = (await source.read('default')).rows.find((row) => row.session_id === 'cli')!
      expect(projected).toMatchObject({ title: 'Renamed without activity', updated_at: initial.updated_at, message_count: initial.message_count })
      expect(await watcher.pollOnce()).toBe(true)
      const changed = await sub.next(AbortSignal.abort())
      expect(changed?.sessions.find((row) => row.session_id === 'cli')).toEqual({ ...initial, title: 'Renamed without activity' })
      expect(await sub.next(AbortSignal.abort())).toBeNull()
      await watcher.pollOnce()
      expect(await sub.next(AbortSignal.abort())).toBeNull()
      now += 300
      expect(await watcher.pollOnce()).toBe(true)
      expect(await sub.next(AbortSignal.abort())).toBeNull()
      expect(sub.ended).toBe(false)
    } finally { sub.close(); watcher.stop() }
  })

  it('bounds retained targeted snapshots while keeping recent ones cached', async () => {
    for (let i = 0; i <= 200; i += 1) await source.read('default', { sessionIds: [`absent-${String(i)}`] })
    calls.mockClear()
    await source.read('default', { sessionIds: ['absent-200'] })
    expect(ops()).toEqual([])
    await source.read('default', { sessionIds: ['absent-0'] })
    expect(ops()).toEqual(['rowBatches'])
  })

  it('isolates malformed background ownership metadata from healthy sidebar windows', async () => {
    const db = openStateDb(path)
    try {
      db.exec('CREATE TABLE worker_executions (session_id TEXT, lineage_json TEXT)')
      db.prepare('INSERT INTO worker_executions VALUES (?, ?)').run('cron', JSON.stringify({ broken: true }))
    } finally { db.close() }
    const read = await source.read('default')
    expect(read.rows.map((row) => row.session_id)).toEqual(['webui', 'cli', 'webhook', 'kanban'])
    expect(read.storage.state).toBe('unavailable')
    expect(ops()).toEqual(['rowBatches'])
  })

  it('refreshes a cached listing after a one-shot burst without letting it evict interactive chats (TAL-1379)', async () => {
    expect((await source.read('default')).rows.map((r) => r.session_id)).toEqual(['webui', 'cli', 'cron', 'webhook', 'kanban'])
    const db = openStateDb(path)
    try {
      for (let i = 0; i < 25; i++) {
        db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, NULL, 2)').run(`oneshot-${String(i)}`, 'oneshot', 100 + i, `One-shot ${String(i)}`)
        db.prepare('INSERT INTO messages (session_id, role, timestamp) VALUES (?, ?, ?)').run(`oneshot-${String(i)}`, 'user', 100 + i)
      }
    } finally { db.close() }
    now += 5
    const read = await source.read('default')
    expect(read.rows.map((r) => r.session_id)).toEqual(['webui', 'cli', 'cron', 'webhook', 'kanban'])
    expect(read.storage.state).toBe('ok')
    expect((await source.read('default', { sourceFilter: 'oneshot' })).rows).toHaveLength(25)
  })

  it('separates lookup flags, IDs, profile and source filter from a cached listing', async () => {
    expect((await source.read('default', { sessionIds: ['webui'] })).rows).toEqual([])
    expect((await source.read('default', { sessionIds: ['webui'], sidebarRows: true })).rows).toHaveLength(1)
    calls.mockClear()
    for (const opts of [{ sessionIds: [] }, { sessionIds: ['cli'] }, { sessionIds: ['webui'], keepEmpty: true }, { sourceFilter: 'cron' }, {}]) await source.read('default', opts)
    await source.read('other', { sessionIds: ['webui'] })
    expect(ops()).toEqual(Array<string>(6).fill('rowBatches'))
  })
})

describe('synthesized CLI session updated_at excludes ended_at (TAL-3108)', () => {
  it.each([
    ['current schema with last_activity_at', true, 'reaped-active', 1000, 2000, 9000, 2000],
    ['current schema with null last_activity_at', true, 'reaped-null-activity', 1000, null, 9000, 1000],
    ['legacy schema without last_activity_at', false, 'reaped-legacy', 1000, null, 9000, 1000],
  ] as const)('uses last_activity_at or started_at instead of ended_at on %s', async (_label, hasLastActivity, sid, startedAt, lastActivityAt, endedAt, expectedUpdatedAt) => {
    const server = await bootTestServer()
    const dbPath = join(server.state, 'state.db')
    const db = openStateDb(dbPath)
    try {
      db.exec(`CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT, title TEXT, model TEXT, cwd TEXT,
        started_at REAL, ${hasLastActivity ? 'last_activity_at REAL,' : ''} ended_at REAL,
        parent_session_id TEXT, end_reason TEXT, message_count INTEGER DEFAULT 0
      );
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)`)
      // One-turn untitled CLI session reaped by idle timeout: hidden from sidebar meta lookup, so synthesis reads stateDbSessionRow directly.
      if (hasLastActivity) {
        db.prepare("INSERT INTO sessions (id, source, title, started_at, last_activity_at, ended_at, end_reason, message_count) VALUES (?, 'cli', NULL, ?, ?, ?, 'idle_timeout', 2)").run(sid, startedAt, lastActivityAt, endedAt)
      } else {
        db.prepare("INSERT INTO sessions (id, source, title, started_at, ended_at, end_reason, message_count) VALUES (?, 'cli', NULL, ?, ?, 'idle_timeout', 2)").run(sid, startedAt, endedAt)
      }
      db.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, 'user', 'hi', ?), (?, 'assistant', 'hello', ?)").run(sid, startedAt, sid, lastActivityAt ?? startedAt)
      db.close()

      const { session, reason } = await server.deps.sessions.claimOrSynthesizeCliSession(sid)
      expect(reason).toBe('materialized')
      expect(session?.created_at).toBe(startedAt)
      expect(session?.updated_at).toBe(expectedUpdatedAt)
    } finally {
      if (db.isOpen) db.close()
      await server.close()
    }
  })
})
