import { mkdirSync, unlinkSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runStorage } from '../../cli/storage.js'
import { dropTestSchema, startTestPostgres, testSchema, type TestPostgres } from '../../test/postgres.js'
import type { StorageBackend } from './backend.js'
import { copyStorage, verifyStorage } from './copy.js'
import { JsonStorage } from './json.js'
import { JsonlStorage } from './jsonl.js'
import { PostgresStorage } from './postgres.js'
import { SqliteStorage } from './sqlite.js'
import { tempDir } from '../../test/temp-dir.js'

const stores: StorageBackend[] = []
const schemas: string[] = []
let postgres: TestPostgres
beforeAll(async () => { postgres = await startTestPostgres() }, 60_000)
afterAll(async () => { await postgres.stop() })
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const schema of schemas.splice(0)) await dropTestSchema(postgres.url, schema)
})
const env = { TALARIA_WEB_RUN_JOURNAL_KEEP_RECENT: '0' }
function jsonStore(stateDir: string): JsonStorage { const store = new JsonStorage({ directory: join(stateDir, 'sessions'), stateDir, env, now: () => Date.now() / 1000, stampingSince: () => 0 }); stores.push(store); return store }
function jsonlStore(stateDir: string): JsonlStorage { const store = new JsonlStorage({ directory: join(stateDir, 'sessions-jsonl'), sessionDir: join(stateDir, 'sessions'), stateDir, env, now: () => Date.now() / 1000, stampingSince: () => 0 }); stores.push(store); return store }
function sqliteStore(stateDir: string): SqliteStorage { const store = new SqliteStorage({ path: join(stateDir, 'talaria.db'), sessionDir: join(stateDir, 'sessions'), env, stampingSince: () => 0 }); stores.push(store); return store }
async function postgresStore(schema = testSchema()): Promise<PostgresStorage> {
  if (!schemas.includes(schema)) schemas.push(schema)
  const store = await PostgresStorage.open({ url: postgres.url, schema, poolMax: 4, sessionDir: join(tempDir('talaria-storage-copy-'), 'sessions'), env, stampingSince: () => 0 })
  stores.push(store)
  return store
}
/** A destination backend, and a direct edit of its stored rows behind the port. */
const DESTINATIONS = [
  { name: 'SQLite', open: () => Promise.resolve(sqliteStore(tempDir('talaria-storage-copy-'))), tamper: (store: StorageBackend, sql: string, ...params: string[]) => { (store as SqliteStorage).db.db.prepare(sql.replaceAll(/\$\d/g, '?')).run(...params); return Promise.resolve() } },
  { name: 'Postgres', open: async () => await postgresStore(), tamper: async (store: StorageBackend, sql: string, ...params: string[]) => { const db = (store as PostgresStorage).db; await db.run(sql.replaceAll(/\b(messages|documents)\b/g, `${db.s}$1`), ...params) } },
] as const
const doc = (sid: string, extra: Record<string, unknown> = {}) => ({ session_id: sid, title: `Title ${sid}`, created_at: 10, updated_at: 20, message_count: 0, ...extra })
const rows = (sid: string, count: number) => Array.from({ length: count }, (_, n) => ({ role: n % 2 ? 'assistant' : 'user', content: `${sid} É ${String(n)}`, timestamp: n }))

/** Sessions, tombstones, a shrink backup, the index, drafts, shares, settings, auth and passkeys, and live and pruned journals. */
async function seed(store: StorageBackend): Promise<void> {
  const { sessions, documents, journals } = store
  await sessions.write('alpha', { doc: doc('alpha'), messages: { kind: 'replace', rows: rows('alpha', 3) } }, null)
  const beta = await sessions.write('beta', { doc: doc('beta', { context_messages: [] }), messages: { kind: 'replace', rows: rows('beta', 5) } }, null)
  await sessions.write('beta', { doc: doc('beta', { context_messages: [] }), messages: { kind: 'replace', rows: rows('beta', 2) } }, beta)
  await sessions.write('gamma', { doc: doc('gamma'), messages: { kind: 'replace', rows: rows('gamma', 1) } }, null)
  await sessions.delete('gamma', { tombstone: true })
  await sessions.tombstones.add('ghost')
  await sessions.writeIndex([{ session_id: 'alpha', message_count: 3 }, { session_id: 'beta', message_count: 2 }])
  await documents.put('drafts', 'alpha', { text: 'draft', files: [], _draft_version: '1000' }, null)
  await documents.put('shares', 'share-1', { session_id: 'alpha', title: 'Shared' }, null)
  await documents.put('settings', 'settings', { theme: 'dark', language: 'en' }, null)
  await documents.put('auth', 'sessions', { token: { created: 1, expires: 2 } }, null)
  await documents.put('auth', 'signing-key', Buffer.from('synthetic signing key').toString('base64'), null)
  await documents.put('passkeys', 'passkeys', { credentials: [{ id: 'credential', counter: 1 }] }, null)
  const settled = await journals.open('alpha', 'run-old', { durability: 'eager' })
  await settled.append({ event: 'token', payload: { text: 'old' }, created_at: 1 }, { terminal: false })
  await settled.append({ event: 'done', payload: {}, created_at: 2 }, { terminal: true })
  await settled.close()
  const archived = await journals.open('alpha', 'run-archived', { durability: 'eager' })
  await archived.append({ event: 'token', payload: { text: 'kept' }, created_at: 1 }, { terminal: false })
  await archived.append({ event: 'done', payload: {}, created_at: 2 }, { terminal: true })
  await archived.close()
  expect(await journals.prune(Date.now() / 1000 + 1)).toBe(2)
  // Both backends archive both; dropping one archive leaves the summary-only history an earlier release pruned.
  if (store instanceof JsonStorage) unlinkSync(join(store.directory, '_run_journal', 'alpha', '_archive', 'run-old.jsonl.gz'))
  else if (store instanceof SqliteStorage) store.db.db.prepare("DELETE FROM journal_archives WHERE stream_id = 'run-old'").run()
  else if (store instanceof PostgresStorage) await store.db.run(`DELETE FROM ${store.db.s}journal_archives WHERE stream_id = 'run-old'`)
  const live = await journals.open('alpha', 'run-live', { durability: 'eager' })
  await live.append({ event: 'token', payload: { text: 'live' }, created_at: 3 }, { terminal: false })
  await live.close()
}

/** Every seeded item, read back through the storage port. */
async function contents(store: StorageBackend) {
  const { sessions, documents, journals } = store
  const items: Record<string, unknown> = {}
  for (const sid of ['alpha', 'beta']) {
    const stored = await sessions.readDocument(sid)
    items[sid] = { doc: stored?.doc, messages: stored?.messages }
    const backup = await sessions.shrinkBackup.read(sid)
    items[`${sid}.bak`] = backup && { doc: backup.doc, messages: backup.messages, savedAt: Math.round(backup.savedAt) }
  }
  items.gamma = await sessions.exists('gamma')
  items.tombstones = [...await sessions.tombstones.all()].sort()
  items.index = (await sessions.index()).entries
  for (const [namespace, key] of [['drafts', 'alpha'], ['shares', 'share-1'], ['settings', 'settings'], ['auth', 'sessions'], ['auth', 'signing-key'], ['passkeys', 'passkeys']] as const) items[`${namespace}/${key}`] = (await documents.get(namespace, key))?.value
  items.streams = await journals.streams('alpha')
  items.live = await journals.readRunEvents('alpha', 'run-live')
  items.pruned = await journals.summary('alpha', 'run-old')
  items.archived = { rows: await journals.readRunEvents('alpha', 'run-archived'), summary: await journals.summary('alpha', 'run-archived') }
  return items
}

describe.each(DESTINATIONS)('a copy to $name', ({ open, tamper }) => {
  it('copies a JSON store, verifies it, and copies nothing on a re-run', async () => {
    const state = tempDir('talaria-storage-copy-')
    const json = jsonStore(state)
    await seed(json)
    const destination = await open()
    const first = await copyStorage(json, destination)
    expect(first.failures).toEqual([])
    expect(first.copied).toBeGreaterThan(10)
    expect(await verifyStorage(json, destination)).toEqual([])
    const expected = await contents(json)
    expect(expected['beta.bak']).toMatchObject({ messages: rows('beta', 5) })
    expect(expected.pruned).toMatchObject({ journal_pruned: true, terminal: true })
    expect((expected.archived as { rows: unknown[] }).rows, 'archived rows copy as rows').toHaveLength(2)
    expect(await contents(destination)).toEqual(expected)

    expect(await copyStorage(json, destination)).toEqual({ copied: 0, unchanged: first.copied + first.unchanged, failures: [] })

    // A destination row changed after the copy fails verification.
    await tamper(destination, "UPDATE messages SET body = $1 WHERE session_id = 'alpha' AND idx = 1", JSON.stringify({ role: 'assistant', content: 'tampered' }))
    expect(await verifyStorage(json, destination)).toEqual(['session alpha'])
    await tamper(destination, "UPDATE documents SET value = $1 WHERE ns = 'settings'", JSON.stringify({ theme: 'light' }))
    expect(await verifyStorage(json, destination)).toEqual(['session alpha', 'document settings/settings'])
  })

  it('mirrors the source: verification reports destination-only items and the copy removes them', async () => {
    const json = jsonStore(tempDir('talaria-storage-copy-'))
    await seed(json)
    const destination = await open()
    expect((await copyStorage(json, destination)).failures).toEqual([])
    // State only the destination has, as after deleting a chat while running on it and copying back.
    await destination.sessions.write('stale', { doc: doc('stale'), messages: { kind: 'replace', rows: rows('stale', 2) } }, null)
    await destination.sessions.tombstones.add('extra-tombstone')
    await destination.documents.put('drafts', 'stale', { text: 'stale draft', files: [] }, null)
    const run = await destination.journals.open('stale', 'run-stale', { durability: 'eager' })
    await run.append({ event: 'token', payload: {}, created_at: 5 }, { terminal: false })
    await run.close()
    expect(await verifyStorage(json, destination)).toEqual(['extra session stale', 'extra tombstone extra-tombstone', 'extra document drafts/stale', 'extra journal stale/run-stale'])
    const report = await copyStorage(json, destination)
    expect(report.failures).toEqual([])
    expect(await verifyStorage(json, destination)).toEqual([])
    expect(await destination.sessions.exists('stale')).toBe(false)
    expect(await destination.sessions.tombstones.has('extra-tombstone')).toBe(false)
    expect(await destination.documents.get('drafts', 'stale')).toBeNull()
    expect(await destination.journals.streams('stale')).toEqual([])
    expect(await contents(destination)).toEqual(await contents(json))
    expect((await copyStorage(json, destination)).copied).toBe(0)
})
})

it.each([
  { name: 'JSON', open: () => jsonStore(tempDir('talaria-storage-copy-')) },
  { name: 'JSONL', open: () => jsonlStore(tempDir('talaria-storage-copy-')) },
  ...DESTINATIONS,
])('detects and removes a destination-only session index in $name', async ({ open }) => {
  const source = jsonStore(tempDir('talaria-storage-copy-'))
  const destination = await open()
  await destination.sessions.writeIndex([{ session_id: 'stale', message_count: 1 }])

  expect(await verifyStorage(source, destination)).toEqual(['session index'])
  expect(await copyStorage(source, destination)).toEqual({ copied: 1, unchanged: 0, failures: [] })
  expect(await destination.sessions.hasIndex()).toBe(false)
  expect(await verifyStorage(source, destination)).toEqual([])
  expect(await copyStorage(source, destination)).toEqual({ copied: 0, unchanged: 0, failures: [] })
})

it('refuses to approve a copy while the source holds a backup without its session', async () => {
  const state = tempDir('talaria-storage-copy-')
  const json = jsonStore(state)
  await seed(json)
  // beta's live file is lost and only its pre-shrink backup remains: recovery can still restore it.
  unlinkSync(join(state, 'sessions', 'beta.json'))
  const sqlite = sqliteStore(tempDir('talaria-storage-copy-'))
  const report = await copyStorage(json, sqlite)
  expect(report.failures).toEqual(['backup beta: its session is missing; restore it with session recovery or remove the backup before copying'])
  expect(await verifyStorage(json, sqlite)).toContain('backup beta: its session is missing; restore it with session recovery or remove the backup before copying')
})

it('copies a JSON store to JSONL, verifies it, and copies nothing on a re-run', async () => {
  const json = jsonStore(tempDir('talaria-storage-copy-'))
  await seed(json)
  const jsonl = jsonlStore(tempDir('talaria-storage-copy-'))
  const first = await copyStorage(json, jsonl)
  expect(first.failures).toEqual([])
  expect(await verifyStorage(json, jsonl)).toEqual([])
  expect(await contents(jsonl)).toEqual(await contents(json))
  expect(await copyStorage(json, jsonl)).toEqual({ copied: 0, unchanged: first.copied + first.unchanged, failures: [] })
})

it('copies a SQLite store back to JSON', async () => {
  const sqlite = sqliteStore(tempDir('talaria-storage-copy-'))
  await seed(sqlite)
  const json = jsonStore(tempDir('talaria-storage-copy-'))
  expect((await copyStorage(sqlite, json)).failures).toEqual([])
  expect(await verifyStorage(sqlite, json)).toEqual([])
  const expected = await contents(sqlite)
  expect(expected.pruned).toMatchObject({ journal_pruned: true, terminal: true })
  expect((expected.archived as { rows: unknown[] }).rows, 'archived rows copy as rows').toHaveLength(2)
  expect(await contents(json)).toEqual(expected)
})

async function cli(home: string, port: number, argv: string[], extra: Record<string, string> = {}) {
  const out: string[] = []
  const err: string[] = []
  const webRoot = join(home, 'web')
  mkdirSync(webRoot, { recursive: true })
  const code = await runStorage({ env: { HERMES_HOME: home, TALARIA_WEB_STATE_DIR: join(home, 'webui'), TALARIA_WEB_PORT: String(port), TALARIA_WEB_CTL_ISOLATE_WORKTREE: '0', PATH: process.env.PATH, ...extra }, webRoot, home, log: (line) => out.push(line), warn: (line) => err.push(line) }, argv)
  return { code, out: out.join('\n'), err: err.join('\n') }
}
const listen = (server: Server): Promise<number> => new Promise((resolve) => { server.listen(0, '127.0.0.1', () => { resolve((server.address() as AddressInfo).port) }) })

it('talaria-web storage copy refuses while a server answers, then copies, verifies and prints the setting', async () => {
  const home = tempDir('talaria-storage-copy-')
  await seed(jsonStore(join(home, 'webui')))
  for (const store of stores.splice(0)) await store.close()
  const server = createServer((_req, res) => { res.end('ok') })
  const port = await listen(server)
  try {
    const refused = await cli(home, port, ['copy', '--from', 'json', '--to', 'sqlite'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain(`a server is answering on 127.0.0.1:${String(port)}`)
  } finally { await new Promise((resolve) => server.close(resolve)) }
  const copied = await cli(home, port, ['copy', '--from=json', '--to=sqlite'])
  expect(copied.err).toBe('')
  expect(copied.code).toBe(0)
  expect(copied.out.split('\n').at(-1)).toBe('TALARIA_STORAGE=sqlite')
  const again = await cli(home, port, ['copy', '--from', 'json', '--to', 'sqlite'])
  expect(again.out).toContain('Copied or removed 0 items')
  expect(await contents(sqliteStore(join(home, 'webui')))).toEqual(await contents(jsonStore(join(home, 'webui'))))
  expect((await cli(home, port, ['copy', '--from', 'json', '--to', 'json'])).code).toBe(2)
  expect((await cli(home, port, ['copy', '--from', 'json', '--to', 'mysql'])).err).toContain('Unknown TALARIA_STORAGE="mysql"')
})

it('talaria-web storage copy moves a JSON install onto Postgres and copies nothing on a re-run', async () => {
  const home = tempDir('talaria-storage-copy-')
  await seed(jsonStore(join(home, 'webui')))
  for (const store of stores.splice(0)) await store.close()
  const schema = testSchema()
  schemas.push(schema)
  const target = { TALARIA_STORAGE_URL: postgres.url, TALARIA_STORAGE_SCHEMA: schema }
  // A port nothing answers on: the server is stopped, and the unreachable database below refuses connections.
  const probe = createServer()
  const port = await listen(probe)
  await new Promise((resolve) => probe.close(resolve))
  const copied = await cli(home, port, ['copy', '--from', 'json', '--to', 'postgres'], target)
  expect(copied.err).toBe('')
  expect(copied.code).toBe(0)
  expect(copied.out.split('\n').at(-1)).toBe('TALARIA_STORAGE=postgres')
  expect((await cli(home, port, ['copy', '--from', 'json', '--to', 'postgres'], target)).out).toContain('Copied or removed 0 items')
  expect(await contents(await postgresStore(schema))).toEqual(await contents(jsonStore(join(home, 'webui'))))
  const unreachable = await cli(home, port, ['copy', '--from', 'json', '--to', 'postgres'], { TALARIA_STORAGE_URL: `postgres://talaria:copy-secret@127.0.0.1:${String(port)}/postgres` })
  expect(unreachable.code).toBe(1)
  expect(unreachable.err).toMatch(/Postgres storage at postgres:\/\/talaria:\*+@127\.0\.0\.1:\d+\/postgres could not start/)
  expect(unreachable.err).not.toContain('copy-secret')
})
