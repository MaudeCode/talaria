/**
 * A settled turn's file changes (`file_changes` on its activity scene): the files its file-mutating calls touched and the
 * strongest action on each, in first-touch order, with the line counts its settlement recorded (TAL-2637). Clients show
 * these fields; they never classify tool names, pick path arguments or count lines themselves.
 */
import type { TurnFileChange } from '@maudecode/talaria-web-contracts'
import { isDict, str } from '../util.js'
import type { SceneTool } from './anchor.js'

type Action = TurnFileChange['action']

export interface SummaryRow { tool?: Pick<SceneTool, 'name' | 'args' | 'done' | 'is_error' | 'result_view'> }

/** A turn can end before a write returns, so completion alone does not confirm a change. */
export function toolSucceeded({ tool }: SummaryRow): boolean {
  return Boolean(tool?.done && tool.result_view && !tool.is_error)
}

/** Tools that change files. Reads, searches and shell commands are not attributed: their paths are not per-turn edits. */
const ACTIONS = new Map<string, Action>([
  ['create_file', 'added'],
  ['remove_file', 'deleted'], ['delete_file', 'deleted'], ['mcp_filesystem_remove_file', 'deleted'],
  ['move_file', 'renamed'], ['rename_file', 'renamed'], ['mcp_filesystem_move_file', 'renamed'],
  ['write_file', 'edited'], ['patch', 'edited'], ['edit_file', 'edited'], ['mcp_filesystem_write_file', 'edited'], ['mcp_filesystem_edit_file', 'edited'],
])

/** Generated and vendored trees, never attributed to a turn. */
const IGNORED = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.cache'])
const WRAPPING = /^[\s`"'<>()[\]{}]+|[\s`"'<>()[\]{}]+$/g
const PATH_MAX = 240

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** A tool path as the recap shows it, or null to drop it: unwrapped, without `~/` or `./`, and not a URL or ignored tree. */
function normalizeChangedPath(raw: string): string | null {
  let path = raw.replace(WRAPPING, '')
  if (!path || Array.from(path).length > PATH_MAX || path.includes('://')) return null
  if (path.startsWith('~/')) path = path.slice(2)
  while (path.startsWith('./')) path = path.slice(2)
  path = path.trim()
  return path && !path.split('/').some((part) => IGNORED.has(part)) ? path : null
}

/** The raw paths one call changed. A rename yields only its destination: the source no longer exists to show. */
function rawPaths(action: Action, args: Record<string, unknown>): string[] {
  if (action === 'renamed') {
    const destination = ['destination', 'path', 'file_path', 'filename'].map((k) => text(args[k])).find(Boolean)
    return destination ? [destination] : []
  }
  return [
    ...['path', 'file_path', 'filename'].map((k) => text(args[k])),
    ...(Array.isArray(args.paths) ? args.paths.map(text) : []),
    ...(Array.isArray(args.edits) ? args.edits.map((edit) => (isDict(edit) ? text(edit.path) : '')) : []),
  ].filter(Boolean)
}

/** The turn's file changes from successful calls (raw arguments, before any snapshot or redaction). */
export function turnFileChanges(rows: readonly { tool?: { name: string; args: unknown } }[]): TurnFileChange[] {
  const changes = new Map<string, Action>()
  for (const { tool } of rows) {
    const action = ACTIONS.get(str(tool?.name).trim().toLowerCase())
    if (!action || !isDict(tool?.args)) continue
    for (const raw of rawPaths(action, tool.args)) {
      const path = normalizeChangedPath(raw)
      if (!path) continue
      const existing = changes.get(path)
      // A path edited and (re)created in one turn reads as the stronger action; a later plain edit never downgrades it.
      if (!existing || (existing === 'edited' && action !== 'edited')) changes.set(path, action)
    }
  }
  return [...changes].map(([path, action]) => ({ path, action }))
}

/**
 * TAL-2637: what a turn's settlement records on its reply row (`_turn_files`): the commit `HEAD` named when it started
 * (null without one) and, per changed path, its added and deleted lines from that commit to the working tree.
 */
export interface TurnFilesRecord { base_revision: string | null; counts: [path: string, additions: number, deletions: number][] }

export function turnFilesRecord(value: unknown): TurnFilesRecord | null {
  if (!isDict(value) || !Array.isArray(value.counts)) return null
  const base = typeof value.base_revision === 'string' && value.base_revision ? value.base_revision : null
  const counts = value.counts.filter((c): c is [string, number, number] => Array.isArray(c) && typeof c[0] === 'string' && Number.isInteger(c[1]) && Number.isInteger(c[2]))
  return { base_revision: base, counts }
}

/** The turn's changes with their recorded counts; a path without a count (outside the workspace, or no base) is not diffable. */
export function withLineCounts(changes: TurnFileChange[], record: TurnFilesRecord | null): TurnFileChange[] {
  if (!record) return changes
  const counts = new Map(record.counts.map(([path, additions, deletions]) => [path, { additions, deletions }]))
  return changes.map((change) => {
    const count = record.base_revision ? counts.get(change.path) : undefined
    return { ...change, additions: count?.additions ?? 0, deletions: count?.deletions ?? 0, diffable: count !== undefined }
  })
}
