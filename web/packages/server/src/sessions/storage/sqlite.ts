/* eslint-disable @typescript-eslint/require-await -- node:sqlite is synchronous; each step completes before its promise resolves. */
import type { SQLInputValue } from 'node:sqlite'
import type { MessageMatch, StorageBackend, StorageIssue } from './backend.js'
import { sessionSearchEntry, sessionSearchMatches } from './search-text.js'
import { driveSync, run, type JournalRow, type Param, type SerializedRows, type SqlDialect, type Statement, type Steps } from './sql.js'
import { SqlJournal } from './sql-journal.js'
import { SESSION_SQL as SHARED_SESSION_SQL, SqlSessions } from './sql-sessions.js'
import { SqliteDb } from './sqlite-db.js'
import { SqliteDocuments } from './sqlite-documents.js'

export interface SqliteStorageOptions { path: string; sessionDir: string; env?: Record<string, string | undefined>; stampingSince: () => number | Promise<number> }

/** `TALARIA_STORAGE=sqlite`: sessions, documents and run journals in one Talaria-owned database. */
export class SqliteStorage implements StorageBackend {
  readonly kind = 'sqlite'
  readonly db: SqliteDb
  readonly sessions: SqlSessions
  readonly documents: SqliteDocuments
  readonly journals: SqlJournal
  constructor(options: SqliteStorageOptions) {
    this.db = new SqliteDb(options.path)
    const dialect = new SqliteDialect(this.db)
    this.sessions = new SqlSessions(dialect, options.stampingSince)
    this.documents = new SqliteDocuments(this.db)
    this.journals = new SqlJournal(dialect, options.sessionDir, options.env)
  }
  async close(): Promise<void> {
    if (this.db.isClosed) return
    await this.journals.close()
    this.db.close()
  }
}

/** SQLite numbers its placeholders `?n`. */
const placeholders = (sql: string): string => sql.replace(/\$(\d+)/g, '?$1')

/** The statements whose plans the cost tests inspect. */
export const SESSION_SQL = {
  readMessages: placeholders(SHARED_SESSION_SQL.readMessages('')),
  searchScope: 'm.session_id IN (SELECT value FROM json_each(?)) AND (? = 0 OR m.idx < ?)',
} as const

/** A GLOB pattern matching `term` literally anywhere. */
const globContaining = (term: string): string => `*${term.replace(/[*?[]/g, (c) => `[${c}]`)}*`

/**
 * SQLite under the shared SQL adapters. Every statement and every run of steps completes synchronously, so nothing
 * interleaves inside a transaction even though the adapters await it.
 */
class SqliteDialect implements SqlDialect {
  readonly s = ''
  readonly forUpdate = ''
  readonly collate = ''
  constructor(private readonly db: SqliteDb) {}
  nextRevision(previous: string): string { return `max(${previous} + 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))` }
  check(): void { this.db.check() }
  private exec(statement: Statement): unknown {
    const sql = placeholders(statement.sql)
    const params = statement.params as SQLInputValue[]
    return statement.mode === 'rows' ? this.db.all(sql, ...params) : statement.mode === 'row' ? this.db.get(sql, ...params) : this.db.run(sql, ...params)
  }
  async rows<T>(sql: string, ...params: Param[]): Promise<T[]> { this.check(); return this.exec({ mode: 'rows', sql, params }) as T[] }
  async row<T>(sql: string, ...params: Param[]): Promise<T | undefined> { this.check(); return this.exec({ mode: 'row', sql, params }) as T | undefined }
  async run(sql: string, ...params: Param[]): Promise<number> { this.check(); return this.exec({ mode: 'run', sql, params }) as number }
  async steps<T>(steps: Steps<T>): Promise<T> { this.check(); return driveSync(steps, (statement) => this.exec(statement)) }
  async transaction<T>(steps: Steps<T>, synchronous: 'FULL' | 'NORMAL' = 'FULL'): Promise<T> { return this.db.transaction(() => driveSync(steps, (statement) => this.exec(statement)), synchronous) }
  async commitJournalRows(sessionId: string, runId: string, rows: readonly JournalRow[], durable: boolean): Promise<void> {
    await this.transaction(this.insertJournalRows(sessionId, runId, rows), durable ? 'FULL' : 'NORMAL')
  }
  *insertJournalRows(sessionId: string, runId: string, rows: readonly JournalRow[]): Steps<void> {
    for (const row of rows) yield* run('INSERT INTO journal_rows (session_id, stream_id, seq, row, written_at) VALUES ($1, $2, $3, $4, $5)', sessionId, runId, row.seq, row.row, row.written)
  }
  *insertMessages(sid: string, start: number, { bodies, texts }: SerializedRows): Steps<void> {
    for (const [offset, body] of bodies.entries()) yield* run('INSERT INTO messages (session_id, idx, body, search_text) VALUES ($1, $2, $3, $4)', sid, start + offset, body, texts[offset]!)
  }
  /**
   * One statement for every session. Terms of three or more characters narrow candidates through the trigram index;
   * shorter ones through `instr`. The index only narrows: the reference matcher decides on the original text, so results
   * equal the JSON adapter's scan, including non-ASCII case folding, and a hidden row indexed before TAL-1946 never matches.
   */
  async searchMessages(sids: readonly string[], terms: readonly string[], depth: number): Promise<Map<string, MessageMatch>> {
    const matches = new Map<string, MessageMatch>()
    if (!sids.length || !terms.length) return matches
    // Trigrams are of code points, so count those rather than UTF-16 units.
    const codePoints = (term: string): number => Array.from(term).length
    const long = terms.filter((term) => codePoints(term) >= 3)
    const short = terms.filter((term) => codePoints(term) < 3)
    const where = [...long.map(() => 's.search_text GLOB ?'), SESSION_SQL.searchScope, ...short.map(() => 'instr(m.search_text, ?) > 0')].join(' AND ')
    const from = long.length ? 'message_search s CROSS JOIN messages m ON m.rowid = s.rowid' : 'messages m'
    const params = [...long.map(globContaining), JSON.stringify(sids), depth, depth, ...short]
    for (const row of this.db.all<{ session_id: string; idx: number; body: string }>(`SELECT m.session_id, m.idx, m.body FROM ${from} WHERE ${where} ORDER BY m.session_id, m.idx`, ...params)) {
      if (matches.has(row.session_id)) continue
      const entry = sessionSearchEntry(JSON.parse(row.body), row.idx)
      if (sessionSearchMatches(entry.text, terms)) matches.set(row.session_id, { idx: row.idx, ...entry })
    }
    return matches
  }
  async integrityIssues(): Promise<StorageIssue[]> {
    const issues: StorageIssue[] = []
    const integrity = (kind: StorageIssue['kind'], category: StorageIssue['category'], recommendation: StorageIssue['recommendation']): StorageIssue => ({ session_id: '', kind, category, recommendation, live_messages: -1, bak_messages: -1 })
    const problems = this.db.all<{ integrity_check: string }>('PRAGMA integrity_check').filter((r) => r.integrity_check !== 'ok')
    const orphans = this.db.get<{ n: number }>('SELECT count(*) AS n FROM messages WHERE session_id NOT IN (SELECT id FROM sessions)')?.n ?? 0
    if (problems.length || orphans) issues.push(integrity('storage_integrity', 'unsafe_to_repair', 'manual_review'))
    try { this.db.db.exec("INSERT INTO message_search (message_search, rank) VALUES ('integrity-check', 1)") } catch { issues.push(integrity('search_index_mismatch', 'repairable', 'rebuild_search_index')) }
    return issues
  }
  async rebuildSearchIndex(): Promise<void> { this.db.transaction(() => { this.db.db.exec("INSERT INTO message_search (message_search) VALUES ('rebuild')") }) }
}
