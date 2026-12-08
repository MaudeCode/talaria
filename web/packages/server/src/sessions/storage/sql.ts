import type { MessageMatch, StorageIssue } from './backend.js'

export type Param = string | number | boolean | null | Buffer | readonly (string | number | boolean)[]
/** One statement for a dialect to run: `rows` returns every row, `row` the first, `run` how many rows changed. */
export interface Statement { mode: 'rows' | 'row' | 'run'; sql: string; params: Param[] }
/**
 * Statements and the decisions between them, as a generator a dialect drives: SQLite runs it in one synchronous turn,
 * so no other operation interleaves inside it, and Postgres awaits each statement in turn.
 */
export type Steps<T> = Generator<Statement, T, unknown>

export function* rows<T>(sql: string, ...params: Param[]): Steps<T[]> { return (yield { mode: 'rows', sql, params }) as T[] }
export function* row<T>(sql: string, ...params: Param[]): Steps<T | undefined> { return (yield { mode: 'row', sql, params }) as T | undefined }
export function* run(sql: string, ...params: Param[]): Steps<number> { return (yield { mode: 'run', sql, params }) as number }

/** Drives `steps` synchronously; a statement's failure is thrown into them. */
export function driveSync<T>(steps: Steps<T>, exec: (statement: Statement) => unknown): T {
  let next = steps.next()
  while (!next.done) {
    let result: unknown
    try { result = exec(next.value) } catch (error) { next = steps.throw(error); continue }
    next = steps.next(result)
  }
  return next.value
}
export async function drive<T>(steps: Steps<T>, exec: (statement: Statement) => Promise<unknown>): Promise<T> {
  let next = steps.next()
  while (!next.done) {
    let result: unknown
    try { result = await exec(next.value) } catch (error) { next = steps.throw(error); continue }
    next = steps.next(result)
  }
  return next.value
}

/** A transcript's rows as stored: each body, and its search text already lowercased. */
export interface SerializedRows { bodies: string[]; texts: string[] }
/** A run-journal row as stored. */
export interface JournalRow { seq: number; row: string; written: number }

/**
 * What differs between the SQL backends behind `SqlJournal` and `SqlSessions`. Shared statements use `$n` placeholders
 * and prefix every table with `s`.
 */
export interface SqlDialect {
  /** Prefixed to every table name: the Postgres schema and a dot, or nothing. */
  readonly s: string
  /** Appended to a SELECT that a transaction's later writes depend on. */
  readonly forUpdate: string
  /** Appended to an ORDER BY of text, so both backends order by code point. */
  readonly collate: string
  /** A new revision past `previous` (an SQL expression) and the clock in milliseconds. */
  nextRevision(previous: string): string
  check(): void
  rows<T>(sql: string, ...params: Param[]): Promise<T[]>
  row<T>(sql: string, ...params: Param[]): Promise<T | undefined>
  run(sql: string, ...params: Param[]): Promise<number>
  /** Runs `steps` outside a transaction: SQLite in one synchronous turn, Postgres one statement after another. */
  steps<T>(steps: Steps<T>): Promise<T>
  /** Runs `steps` in one write transaction; a throw anywhere rolls every change back. */
  transaction<T>(steps: Steps<T>): Promise<T>
  /** Commits a run-journal writer's held rows, all or none; `durable` asks SQLite to sync them to disk first. */
  commitJournalRows(sessionId: string, runId: string, rows: readonly JournalRow[], durable: boolean): Promise<void>
  insertJournalRows(sessionId: string, runId: string, rows: readonly JournalRow[]): Steps<void>
  insertMessages(sid: string, start: number, rows: SerializedRows): Steps<void>
  searchMessages(sids: readonly string[], terms: readonly string[], depth: number): Promise<Map<string, MessageMatch>>
  /** The database's own integrity and search-index checks. */
  integrityIssues(): Promise<StorageIssue[]>
  rebuildSearchIndex(): Promise<void>
}
