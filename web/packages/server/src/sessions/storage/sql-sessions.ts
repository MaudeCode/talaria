import { str } from '../../util.js'
import { isSafeSessionId, type Message } from '../session.js'
import { RevisionConflict, type MessageMatch, type SessionBackend, type SessionChange, type SessionIndexEntry, type ShrinkBackup, type StorageIssue, type StoredSession } from './backend.js'
import { backupIssue, backupStatus, indexIssues } from './json-recovery.js'
import { sessionSearchMessageText } from './search-text.js'
import { row, run, type SerializedRows, type SqlDialect, type Steps } from './sql.js'

/** Splice moves the tail out of the way first, so renumbering never collides with the (session_id, idx) key. */
const SHIFT = 1_000_000_000
type Dict = Record<string, unknown>
/** Postgres returns a `bigint` revision as text, SQLite as a number. */
interface SessionRow { doc: string; message_count: number; revision: number | string }
interface BackupRow { doc: string; messages: string; saved_at: number; revision: number | string }

/** The statements whose plans the cost tests inspect. */
export const SESSION_SQL = {
  readMessages: (s: string) => `SELECT body FROM ${s}messages WHERE session_id = $1 AND idx >= $2 AND idx < $3 ORDER BY idx`,
} as const

const serializeRows = (rows: readonly Message[]): SerializedRows => ({ bodies: rows.map((row) => JSON.stringify(row)), texts: rows.map((row) => sessionSearchMessageText(row).toLowerCase()) })
/** Rows as one JSON array, so a whole transcript reads in one statement without parsing each row separately. */
const parseRows = (text: string): Message[] => JSON.parse(text) as Message[]
const AGGREGATE_BODIES = (s: string, sid: string) => `(SELECT '[' || coalesce(string_agg(body, ',' ORDER BY idx), '') || ']' FROM ${s}messages WHERE session_id = ${sid})`
const clamp = (n: number): number => Math.min(Math.max(0, n), 2 ** 31 - 1)

/** Sessions, their transcripts, the session index, tombstones and shrink backups, for SQLite and Postgres. */
export class SqlSessions implements SessionBackend {
  constructor(private readonly d: SqlDialect, private readonly stampingSince: () => number | Promise<number>) {}
  private get s(): string { return this.d.s }
  private checked(sid: string): string {
    this.d.check()
    if (!isSafeSessionId(sid)) throw new Error(`Unsafe session_id ${JSON.stringify(sid)}`)
    return sid
  }
  private async row(sid: string): Promise<SessionRow | undefined> {
    return await this.d.row<SessionRow>(`SELECT doc, message_count, revision FROM ${this.s}sessions WHERE id = $1`, this.checked(sid))
  }

  async exists(sid: string): Promise<boolean> { return (await this.row(sid)) !== undefined }
  async revision(sid: string): Promise<string | null> { const found = await this.row(sid); return found ? String(found.revision) : null }
  async readDocument(sid: string, opts: { metadataOnly?: boolean } = {}): Promise<StoredSession | null> {
    if (opts.metadataOnly) {
      // Every row records its count, so a metadata read never needs the transcript.
      const found = await this.row(sid)
      return found ? { doc: JSON.parse(found.doc) as Dict, messages: [], messageCount: found.message_count, revision: String(found.revision), metadataOnly: true } : null
    }
    // One statement, so the document and its rows come from the same committed revision.
    const found = await this.d.row<SessionRow & { messages: string }>(`SELECT doc, message_count, revision, ${AGGREGATE_BODIES(this.s, '$1')} AS messages FROM ${this.s}sessions WHERE id = $1`, this.checked(sid))
    if (!found) return null
    const messages = parseRows(found.messages)
    return { doc: JSON.parse(found.doc) as Dict, messages, messageCount: messages.length, revision: String(found.revision), metadataOnly: false }
  }
  async readMessages(sid: string, range: { start: number; end: number }): Promise<Message[]> {
    const end = Number.isFinite(range.end) ? range.end : Number.MAX_SAFE_INTEGER
    return (await this.d.rows<{ body: string }>(SESSION_SQL.readMessages(this.s), this.checked(sid), clamp(range.start), clamp(end))).map((r) => JSON.parse(r.body) as Message)
  }
  async searchMessages(sids: readonly string[], terms: readonly string[], depth: number): Promise<Map<string, MessageMatch>> {
    this.d.check()
    return await this.d.searchMessages(sids, terms, depth)
  }
  /**
   * One transaction. The session row is locked (or created) only when `expected` still names its revision, so a stale
   * writer raises `RevisionConflict` instead of overwriting a newer save.
   */
  async write(sid: string, change: SessionChange, expected: string | null): Promise<string> {
    this.checked(sid)
    if (change.doc.session_id !== sid) throw new Error('Session document identity does not match its key')
    const edit = change.messages
    const doc: Dict = {}
    for (const [key, value] of Object.entries(change.doc)) if (key !== 'messages') doc[key] = value
    // TAL-1739: the store hands over live session state, so the document and rows are serialized before the first await.
    const docText = JSON.stringify(doc)
    const rows = edit.kind === 'unchanged' ? { bodies: [], texts: [] } : serializeRows(edit.rows)
    const { s, d } = this
    const insert = this.insert.bind(this)
    return await d.transaction((function* () {
      let before = 0
      if (expected !== null) {
        const current = yield* row<{ message_count: number }>(`SELECT message_count FROM ${s}sessions WHERE id = $1 AND revision = $2${d.forUpdate}`, sid, expected)
        if (!current) throw new RevisionConflict(sid)
        before = current.message_count
      }
      const from = edit.kind === 'splice' ? Math.min(Math.max(0, edit.from), before) : 0
      const removed = edit.kind === 'splice' ? Math.max(0, Math.min(edit.deleteCount, before - from)) : 0
      const count = rows.bodies.length
      const after = edit.kind === 'append' ? before + count : edit.kind === 'splice' ? before - removed + count : edit.kind === 'replace' ? count : before
      const stored = Object.hasOwn(change.doc, 'message_count') && doc.message_count !== after ? JSON.stringify({ ...JSON.parse(docText) as Dict, message_count: after }) : docText
      const updatedAt = typeof doc.updated_at === 'number' ? doc.updated_at : null
      let revision: number | string | undefined
      if (expected === null) {
        revision = (yield* row<{ revision: number | string }>(`INSERT INTO ${s}sessions (id, doc, message_count, revision, updated_at) VALUES ($1, $2, $3, ${d.nextRevision('0')}, $4) ON CONFLICT (id) DO NOTHING RETURNING revision`, sid, stored, after, updatedAt))?.revision
        if (revision === undefined) throw new RevisionConflict(sid)
      } else {
        // The same rule as the JSON `.bak`: keep the transcript a shrinking write is about to drop.
        if (after < before) {
          yield* run(`INSERT INTO ${s}shrink_backups (session_id, doc, messages, saved_at, revision) SELECT id, doc, ${AGGREGATE_BODIES(s, '$1')}, $2, ${d.nextRevision('0')} FROM ${s}sessions WHERE id = $1
            ON CONFLICT (session_id) DO UPDATE SET doc = excluded.doc, messages = excluded.messages, saved_at = excluded.saved_at, revision = excluded.revision`, sid, Date.now() / 1000)
        }
        revision = (yield* row<{ revision: number | string }>(`UPDATE ${s}sessions SET doc = $2, message_count = $3, revision = ${d.nextRevision('revision')}, updated_at = $4 WHERE id = $1 RETURNING revision`, sid, stored, after, updatedAt))!.revision
      }
      if (edit.kind === 'append') yield* insert(sid, before, rows)
      else if (edit.kind === 'replace') { if (before) yield* run(`DELETE FROM ${s}messages WHERE session_id = $1`, sid); yield* insert(sid, 0, rows) }
      else if (edit.kind === 'splice') {
        const delta = count - removed
        if (removed) yield* run(`DELETE FROM ${s}messages WHERE session_id = $1 AND idx >= $2 AND idx < $3`, sid, from, from + removed)
        const tail = delta !== 0 && from + removed < before
        if (tail) yield* run(`UPDATE ${s}messages SET idx = idx + $2 WHERE session_id = $1 AND idx >= $3`, sid, SHIFT, from + removed)
        yield* insert(sid, from, rows)
        if (tail) yield* run(`UPDATE ${s}messages SET idx = idx - $2 WHERE session_id = $1 AND idx >= $3`, sid, SHIFT - delta, SHIFT)
      }
      return String(revision)
    })())
  }
  private *insert(sid: string, start: number, rows: SerializedRows): Steps<void> {
    if (rows.bodies.length) yield* this.d.insertMessages(sid, start, rows)
  }
  async delete(sid: string, opts: { tombstone: boolean }): Promise<boolean> {
    this.checked(sid)
    const s = this.s
    const tombstone = this.addTombstone.bind(this)
    await this.d.transaction((function* () {
      yield* run(`DELETE FROM ${s}sessions WHERE id = $1`, sid)
      if (opts.tombstone) yield* tombstone(sid)
    })())
    return true
  }
  async ids(): Promise<Set<string>> { return new Set((await this.d.rows<{ id: string }>(`SELECT id FROM ${this.s}sessions`)).map((r) => r.id)) }
  async hasIndex(): Promise<boolean> { return (await this.d.row(`SELECT 1 AS present FROM ${this.s}session_index WHERE id = 1`)) !== undefined }
  async index(): Promise<{ entries: SessionIndexEntry[]; revision: string }> {
    const found = await this.d.row<{ entries: string; revision: number | string }>(`SELECT entries, revision FROM ${this.s}session_index WHERE id = 1`)
    if (!found) throw Object.assign(new Error('session index is missing'), { code: 'ENOENT' })
    const entries = JSON.parse(found.entries) as unknown
    if (!Array.isArray(entries)) throw new Error('session index must be a list')
    return { entries: entries as SessionIndexEntry[], revision: String(found.revision) }
  }
  async writeIndex(entries: SessionIndexEntry[]): Promise<void> {
    await this.d.run(`INSERT INTO ${this.s}session_index AS i (id, entries, revision) VALUES (1, $1, ${this.d.nextRevision('0')}) ON CONFLICT (id) DO UPDATE SET entries = excluded.entries, revision = ${this.d.nextRevision('i.revision')}`, JSON.stringify(entries))
  }
  async deleteIndex(): Promise<void> { await this.d.run(`DELETE FROM ${this.s}session_index WHERE id = 1`) }
  private *addTombstone(sid: string): Steps<void> { yield* run(`INSERT INTO ${this.s}session_tombstones (id, deleted_at) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, sid, Date.now() / 1000) }
  readonly tombstones = {
    has: async (sid: string): Promise<boolean> => (await this.d.row(`SELECT 1 AS present FROM ${this.s}session_tombstones WHERE id = $1`, sid)) !== undefined,
    all: async (): Promise<Set<string>> => new Set((await this.d.rows<{ id: string }>(`SELECT id FROM ${this.s}session_tombstones`)).map((r) => r.id)),
    add: async (sid: string): Promise<void> => { await this.d.steps(this.addTombstone(sid)) },
    remove: async (sid: string): Promise<void> => { await this.d.run(`DELETE FROM ${this.s}session_tombstones WHERE id = $1`, sid) },
  }
  private backupSql(): string { return `SELECT doc, messages, saved_at, revision FROM ${this.s}shrink_backups WHERE session_id = $1` }
  /** The live document and its backup, each with `messages`, as the shared restore rule reads them. */
  private *backupStatus(sid: string, stampingSince: number) {
    const backup = yield* row<BackupRow>(this.backupSql(), sid)
    if (!backup) return null
    const live = yield* row<SessionRow & { messages: string }>(`SELECT doc, message_count, revision, ${AGGREGATE_BODIES(this.s, '$1')} AS messages FROM ${this.s}sessions WHERE id = $1`, sid)
    if (!live) return null
    const liveDoc = { ...JSON.parse(live.doc) as Dict, messages: parseRows(live.messages) }
    const bakDoc: Dict & { messages: Message[] } = { ...JSON.parse(backup.doc) as Dict, messages: JSON.parse(backup.messages) as Message[] }
    return { status: backupStatus(sid, liveDoc, bakDoc, backup.saved_at, stampingSince), live, backup, bakDoc }
  }
  private async restore(sid: string, guard?: (live: SessionRow, backup: { revision: number | string }) => boolean): Promise<boolean> {
    if (!isSafeSessionId(sid)) return false
    const stampingSince = await this.stampingSince()
    const { s, d } = this
    const status = this.backupStatus.bind(this)
    const insert = this.insert.bind(this)
    return await d.transaction((function* () {
      yield* run(`SELECT 1 AS present FROM ${s}sessions WHERE id = $1${d.forUpdate}`, sid)
      const found = yield* status(sid, stampingSince)
      if (found?.status.recommend !== 'restore' || (guard && !guard(found.live, found.backup))) return false
      // Like the JSON adapter's `.bak` publication: the backup becomes the session as it was saved.
      const rows = found.bakDoc.messages
      const updatedAt = found.bakDoc.updated_at
      yield* run(`UPDATE ${s}sessions SET doc = $2, message_count = $3, revision = ${d.nextRevision('revision')}, updated_at = $4 WHERE id = $1`, sid, found.backup.doc, rows.length, typeof updatedAt === 'number' ? updatedAt : null)
      yield* run(`DELETE FROM ${s}messages WHERE session_id = $1`, sid)
      yield* insert(sid, 0, serializeRows(rows))
      return true
    })())
  }
  readonly shrinkBackup = {
    discard: async (sid: string): Promise<void> => { await this.d.run(`DELETE FROM ${this.s}shrink_backups WHERE session_id = $1`, this.checked(sid)) },
    restore: async (sid: string): Promise<boolean> => await this.restore(sid),
    read: async (sid: string): Promise<ShrinkBackup | null> => {
      const backup = await this.d.row<BackupRow>(this.backupSql(), this.checked(sid))
      return backup ? { doc: JSON.parse(backup.doc) as Dict, messages: JSON.parse(backup.messages) as Message[], savedAt: backup.saved_at } : null
    },
    write: async (sid: string, backup: ShrinkBackup): Promise<void> => {
      this.checked(sid)
      const doc = { ...backup.doc }
      delete doc.messages
      await this.d.run(`INSERT INTO ${this.s}shrink_backups (session_id, doc, messages, saved_at, revision) VALUES ($1, $2, $3, $4, ${this.d.nextRevision('0')})
        ON CONFLICT (session_id) DO UPDATE SET doc = excluded.doc, messages = excluded.messages, saved_at = excluded.saved_at, revision = excluded.revision`, sid, JSON.stringify(doc), JSON.stringify(backup.messages), backup.savedAt)
    },
  }
  /** The database's own checks, then the backup and index rules every adapter shares. */
  async diagnose(): Promise<StorageIssue[]> {
    this.d.check()
    const issues = await this.d.integrityIssues()
    const stampingSince = await this.stampingSince()
    for (const { session_id: sid } of await this.d.rows<{ session_id: string }>(`SELECT session_id FROM ${this.s}shrink_backups ORDER BY session_id${this.d.collate}`)) {
      const found = await this.d.steps(this.backupStatus(sid, stampingSince))
      if (!found) continue
      const doc = JSON.parse(found.live.doc) as Dict
      const issue = backupIssue(found.status, { session_id: sid, live_messages: found.status.live_messages, bak_messages: found.status.bak_messages, profile: str(doc.profile) || 'default', revision: String(found.live.revision), backupRevision: String(found.backup.revision) })
      if (issue) issues.push(issue)
    }
    const index = await this.d.row<{ entries: string }>(`SELECT entries FROM ${this.s}session_index WHERE id = 1`)
    if (index) {
      let indexed: Set<string> | null = null
      try { indexed = new Set((JSON.parse(index.entries) as Dict[]).map((e) => e.session_id).filter((id): id is string => typeof id === 'string')) } catch { /* reported as unreadable */ }
      const counts = new Map((await this.d.rows<{ id: string; message_count: number }>(`SELECT id, message_count FROM ${this.s}sessions`)).map((r) => [r.id, r.message_count]))
      issues.push(...indexIssues(indexed, new Set(counts.keys()), (sid) => counts.get(sid) ?? -1))
    }
    return issues
  }
  async repair(issue: StorageIssue): Promise<boolean> {
    this.d.check()
    if (issue.recommendation === 'rebuild_search_index') { await this.d.rebuildSearchIndex(); return true }
    if (issue.recommendation !== 'restore_from_bak') return false
    return await this.restore(issue.session_id, (live, backup) => String(live.revision) === issue.revision && String(backup.revision) === issue.backupRevision)
  }
}
