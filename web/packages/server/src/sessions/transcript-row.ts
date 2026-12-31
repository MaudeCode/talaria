/** What the transcript makes of one stored row, shared by the public projection, the outline and content search (TAL-1922). */
import { createHash, randomUUID } from 'node:crypto'
import { str } from '../util.js'

type Row = Record<string, unknown>

/**
 * A row's display decided by its kind alone: a tool result, a steer or the work a turn did before it was compacted
 * (TAL-3598) shows inside its turn's scene; a row without a role, a silent background row or a hidden row never shows.
 * `null`: its content decides.
 */
export function kindDisplay(row: Row): 'in_scene' | 'hidden' | null {
  if (row.role === 'tool' || row._steer) return 'in_scene'
  if (!row.role || row._background_silent || row.display_kind === 'hidden') return 'hidden'
  return row._before_compaction ? 'in_scene' : null
}

/**
 * The Agent row's own identity as a `message_id`: its message uid, else its row id. An authored edit that reused the uid is
 * a row of its own (TAL-1019), and a compaction carrier's summary shares its row id with the kept message. Null: not an
 * Agent row.
 */
export function agentMessageId(row: Row): string | null {
  const uid = row._state_db_authored_change === true ? '' : str(row._state_db_message_uid ?? row.message_uid)
  if (uid) return `agent:${uid}`
  const id = row._state_db_row_id ?? row.row_id
  return typeof id === 'number' ? `agent:${row._context_compression_marker === true ? 'summary' : 'row'}-${String(id)}` : null
}

/** The `message_id` of the prompt of turn `turnId`: the same while it is pending, checkpointed, recovered and settled. */
export const promptMessageId = (turnId: string): string => `prompt:${turnId}`

/**
 * TAL-3595: the one place a transcript row gets its `message_id`, in place. A row keeps the id it has; an Agent row takes
 * its own identity, so every read agrees; any other gets a random UUID (`mint` replaces it where the row cannot be saved
 * first). An id already `taken`, or used by an earlier row, gets a suffix. Returns whether any row changed.
 */
export function ensureMessageIds(rows: readonly unknown[], opts: { taken?: Pick<ReadonlySet<string>, 'has'>; mint?: (index: number) => string } = {}): boolean {
  const seen = new Set<string>()
  const copies = new Map<string, number>()
  const used = (id: string): boolean => seen.has(id) || opts.taken?.has(id) === true
  let changed = false
  rows.forEach((row, index) => {
    if (!isRow(row)) return
    const own = (typeof row.message_id === 'number' ? String(row.message_id) : str(row.message_id)) || agentMessageId(row) || (opts.mint?.(index) ?? randomUUID())
    let id = own
    // Each id's next suffix is remembered: an import can hold any number of rows with one id.
    for (let copy = copies.get(own) ?? 2; used(id); copy += 1) { id = `${own}:${String(copy)}`; copies.set(own, copy + 1) }
    seen.add(id)
    if (row.message_id === id) return
    row.message_id = id
    changed = true
  })
  return changed
}

/** The revision of an empty transcript. */
export const EMPTY_REVISION = '0'

/** TAL-3605: the transcript's revision once `row` follows the rows of `revision`: it changes with any row's id, order, text or calls. */
export const nextRevision = (revision: string, row: Row): string =>
  createHash('sha256').update(revision).update(JSON.stringify([row.message_id, row.role, row.content, row.tool_calls])).digest('hex')

/** The revision of a whole transcript, the same for every page read from it. */
export const transcriptRevision = (rows: readonly Row[]): string => rows.reduce(nextRevision, EMPTY_REVISION)

/** TAL-3602: `rows` for a copy of their chat, each under a new `message_id`, and the new id of each old one. */
export function withNewMessageIds<T extends Row>(rows: readonly T[]): { rows: T[]; renamed: Map<string, string> } {
  const renamed = new Map<string, string>()
  const copies = rows.map((row) => {
    const message_id = randomUUID()
    renamed.set(transcriptRowKey(row), message_id)
    return { ...row, message_id }
  })
  return { rows: copies, renamed }
}

/** The transcript's key for a row: its `message_id`. */
export const transcriptRowKey = (row: Row): string => str(row.message_id)

/** TAL-2676: where a profile last viewed a chat: its last row's key and timestamp then (key null: the chat was empty). */
export interface ViewedRow { message_id: string | null; timestamp: number | null }

/** TAL-2676: the position a public detail page ends at: its last row. */
export function viewedRow(rows: readonly unknown[]): ViewedRow {
  const row = rows.at(-1)
  return isRow(row) ? { message_id: transcriptRowKey(row), timestamp: rowTimestamp(row) } : { message_id: null, timestamp: null }
}

/**
 * TAL-2676: the key of the first standalone row (`_display: 'row'`, the projection's own decision) after `viewed` among
 * public detail rows starting at absolute `offset`; null when none follows. `undefined`: the page does not reach the
 * viewed row. A row is the viewed one only with the same key and timestamp.
 */
export function unreadAfter(rows: readonly unknown[], offset: number, viewed: ViewedRow | null): string | null | undefined {
  let start = 0
  if (viewed?.message_id === null && offset > 0) return undefined
  if (viewed && viewed.message_id !== null) {
    start = rows.findLastIndex((row) => isRow(row) && transcriptRowKey(row) === viewed.message_id && rowTimestamp(row) === viewed.timestamp) + 1
    if (!start) return undefined
  }
  for (let index = start; index < rows.length; index += 1) {
    const row = rows[index]
    if (isRow(row) && row._display === 'row') return transcriptRowKey(row)
  }
  return null
}

const isRow = (v: unknown): v is Row => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const rowTimestamp = (row: Row): number | null => (typeof row.timestamp === 'number' && Number.isFinite(row.timestamp) ? row.timestamp : null)
