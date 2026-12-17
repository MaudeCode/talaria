import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { storageFull } from './util.js'

/** The error `node:sqlite` throws when `run` fails, from a real in-memory database. */
function sqliteError(setup: string, statement: string): unknown {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(setup)
    for (let i = 0; i < 64; i += 1) db.prepare(statement).run()
  } catch (error) { return error } finally { db.close() }
  throw new Error(`${statement} never failed`)
}

const postgresError = (code: string): Error => Object.assign(new Error(`synthetic SQLSTATE ${code}`), { code })

describe('storageFull (TAL-3249)', () => {
  const sqliteFull = sqliteError("PRAGMA max_page_count = 2; CREATE TABLE t (x TEXT)", "INSERT INTO t VALUES (printf('%4000s', 'x'))")
  const sqliteConstraint = sqliteError('CREATE TABLE t (x PRIMARY KEY)', 'INSERT INTO t VALUES (1)')

  it.each([
    ['a node:sqlite SQLITE_FULL error', sqliteFull],
    ['SQLITE_FULL as a cause', new Error('session save failed', { cause: sqliteFull })],
    ['Postgres SQLSTATE 53100 (disk_full)', postgresError('53100')],
    ['53100 as a cause', new Error('session save failed', { cause: postgresError('53100') })],
  ])('is true for %s', (_name, error) => {
    expect(storageFull(error)).toBe(true)
  })

  it.each([
    ['a node:sqlite constraint violation', sqliteConstraint],
    ['Postgres SQLSTATE 53200 (out_of_memory)', postgresError('53200')],
    ['Postgres SQLSTATE 23505 (unique_violation)', postgresError('23505')],
  ])('is false for %s', (_name, error) => {
    expect(storageFull(error)).toBe(false)
  })
})
