import type { MessageMatch, StorageBackend, StorageIssue } from './backend.js'
import { NEXT_REVISION, PgDb, SCHEMA_VERSION, type PostgresOptions, type Queries } from './postgres-db.js'
import { PostgresDocuments } from './postgres-documents.js'
import { sessionSearchEntry, sessionSearchMatches } from './search-text.js'
import { drive, run, type JournalRow, type Param, type SerializedRows, type SqlDialect, type Statement, type Steps } from './sql.js'
import { SqlJournal } from './sql-journal.js'
import { SqlSessions } from './sql-sessions.js'

export interface PostgresStorageOptions extends PostgresOptions { sessionDir: string; env?: Record<string, string | undefined>; stampingSince: () => number | Promise<number>; log?: (line: string) => void }

/** `TALARIA_STORAGE=postgres`: sessions, documents and run journals in one schema of a Postgres database. */
export class PostgresStorage implements StorageBackend {
  readonly kind = 'postgres'
  readonly sessions: SqlSessions
  readonly documents: PostgresDocuments
  readonly journals: SqlJournal
  private constructor(readonly db: PgDb, options: PostgresStorageOptions) {
    const dialect = new PostgresDialect(db)
    this.sessions = new SqlSessions(dialect, options.stampingSince)
    this.documents = new PostgresDocuments(db)
    this.journals = new SqlJournal(dialect, options.sessionDir, options.env)
  }
  /** Connects and migrates before returning, so an unreachable database fails startup instead of the first request. */
  static async open(options: PostgresStorageOptions): Promise<PostgresStorage> {
    return new PostgresStorage(await PgDb.open(options, options.log), options)
  }
  async close(): Promise<void> {
    if (this.db.isClosed) return
    await this.journals.close()
    await this.db.close()
  }
}

/** A LIKE pattern matching `term` literally anywhere (with `ESCAPE '\'`). */
const likeContaining = (term: string): string => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
/** Text as Postgres can store it: no NUL, and a lone surrogate arrives as U+FFFD. */
const searchable = (text: string): string => text.replaceAll('\0', '')
/** Whether the stored search text is the text itself, so a match on it is a real match. */
const exact = (text: string): boolean => !text.includes('\0') && !/\p{Cs}/u.test(text)
const exec = async (q: Queries, { mode, sql, params }: Statement): Promise<unknown> => mode === 'rows' ? await q.rows(sql, ...params) : mode === 'row' ? await q.row(sql, ...params) : await q.run(sql, ...params)

/** Postgres under the shared SQL adapters: a pool, where every transaction holds one client and its row locks. */
class PostgresDialect implements SqlDialect {
  readonly forUpdate = ' FOR UPDATE'
  readonly collate = ' COLLATE "C"'
  constructor(private readonly db: PgDb) {}
  get s(): string { return this.db.s }
  nextRevision(previous: string): string { return NEXT_REVISION(previous) }
  check(): void { this.db.check() }
  async rows<T>(sql: string, ...params: Param[]): Promise<T[]> { return await this.db.rows<T>(sql, ...params) }
  async row<T>(sql: string, ...params: Param[]): Promise<T | undefined> { return await this.db.row<T>(sql, ...params) }
  async run(sql: string, ...params: Param[]): Promise<number> { return await this.db.run(sql, ...params) }
  async steps<T>(steps: Steps<T>): Promise<T> { return await drive(steps, (statement) => exec(this.db, statement)) }
  async transaction<T>(steps: Steps<T>): Promise<T> { return await this.db.transaction((tx) => drive(steps, (statement) => exec(tx, statement))) }
  /** One multi-row insert: one statement, so one round trip that commits all of the rows or none. */
  async commitJournalRows(sessionId: string, runId: string, rows: readonly JournalRow[]): Promise<void> { await this.steps(this.insertJournalRows(sessionId, runId, rows)) }
  *insertJournalRows(sessionId: string, runId: string, rows: readonly JournalRow[]): Steps<void> {
    yield* run(`INSERT INTO ${this.s}journal_rows (session_id, stream_id, seq, row, written_at) SELECT $1, $2, u.seq, u.row, u.written FROM unnest($3::integer[], $4::text[], $5::double precision[]) AS u(seq, row, written)`,
      sessionId, runId, rows.map((row) => row.seq), rows.map((row) => row.row), rows.map((row) => row.written))
  }
  /** Every row in one statement, whatever the count. */
  *insertMessages(sid: string, start: number, { bodies, texts }: SerializedRows): Steps<void> {
    yield* run(`INSERT INTO ${this.s}messages (session_id, idx, body, search_text, search_exact) SELECT $1, $2 + u.n - 1, u.body, u.search_text, u.search_exact FROM unnest($3::text[], $4::text[], $5::boolean[]) WITH ORDINALITY AS u(body, search_text, search_exact, n)`,
      sid, start, bodies, texts.map(searchable), texts.map(exact))
  }
  /**
   * One statement for every session. Terms of three or more characters narrow candidates through the trigram index (a
   * LIKE with the term's wildcards escaped); shorter ones by `strpos`. `search_text` is computed on write from the same
   * function, so a candidate whose stored text is exact is a real match: each session returns its rows up to and
   * including the first such one, which for ordinary text is that row alone. The reference matcher decides on the stored
   * row, so results equal the JSON adapter's scan, including non-ASCII case folding.
   */
  async searchMessages(sids: readonly string[], terms: readonly string[], depth: number): Promise<Map<string, MessageMatch>> {
    const matches = new Map<string, MessageMatch>()
    if (!sids.length || !terms.length) return matches
    const params: (string | number | readonly string[])[] = [sids, depth]
    const where = ['session_id = ANY($1::text[])', '($2::integer = 0 OR idx < $2::integer)']
    // A term Postgres cannot store exactly can only be in a row whose stored text is not exact either.
    if (!terms.every(exact)) where.push('NOT search_exact')
    for (const term of terms) {
      const narrow = searchable(term)
      if (!narrow) continue
      params.push(Array.from(narrow).length >= 3 ? likeContaining(narrow) : narrow)
      where.push(Array.from(narrow).length >= 3 ? `search_text LIKE $${String(params.length)} ESCAPE '\\'` : `strpos(search_text, $${String(params.length)}) > 0`)
    }
    for (const row of await this.db.rows<{ session_id: string; idx: number; body: string }>(`SELECT session_id, idx, body FROM (
        SELECT session_id, idx, body, count(*) FILTER (WHERE search_exact) OVER (PARTITION BY session_id ORDER BY idx ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS exact_before
        FROM ${this.s}messages WHERE ${where.join(' AND ')}) AS candidates
      WHERE exact_before = 0 ORDER BY session_id, idx`, ...params)) {
      if (matches.has(row.session_id)) continue
      const entry = sessionSearchEntry(JSON.parse(row.body), row.idx)
      if (sessionSearchMatches(entry.text, terms)) matches.set(row.session_id, { idx: row.idx, ...entry })
    }
    return matches
  }
  /** The schema version, `pg_trgm` and the search index, and orphaned rows. */
  async integrityIssues(): Promise<StorageIssue[]> {
    const issues: StorageIssue[] = []
    const integrity = (kind: StorageIssue['kind'], category: StorageIssue['category'], recommendation: StorageIssue['recommendation']): StorageIssue => ({ session_id: '', kind, category, recommendation, live_messages: -1, bak_messages: -1 })
    const health = await this.db.row<{ version: number | null; trgm: boolean; search_index: boolean; orphans: string }>(`SELECT
      (SELECT max(version) FROM ${this.s}talaria_schema) AS version,
      EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS trgm,
      EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'messages_search') AS search_index,
      (SELECT count(*) FROM ${this.s}messages m WHERE NOT EXISTS (SELECT 1 FROM ${this.s}sessions s WHERE s.id = m.session_id))
        + (SELECT count(*) FROM ${this.s}shrink_backups b WHERE NOT EXISTS (SELECT 1 FROM ${this.s}sessions s WHERE s.id = b.session_id)) AS orphans`, this.db.schema)
    if ((health?.version ?? 0) !== SCHEMA_VERSION || Number(health?.orphans ?? 0) > 0) issues.push(integrity('storage_integrity', 'unsafe_to_repair', 'manual_review'))
    if (!health?.trgm || !health.search_index) issues.push(integrity('search_index_mismatch', 'repairable', 'rebuild_search_index'))
    return issues
  }
  async rebuildSearchIndex(): Promise<void> { await this.db.rebuildSearchIndex() }
}
