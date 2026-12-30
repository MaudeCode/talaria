/**
 * Read-only projection of the Agent's `state.db` (Python `api/agent_sessions.py`):
 * importable agent session rows with compression-chain collapse, CLI visibility
 * rules, the O(1) change fingerprint used by the gateway watcher, and existence
 * probes. Uses cached read-only `node:sqlite` handles with a bounded busy timeout
 * and a fresh snapshot per read; no path here ever writes to the database.
 */
import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { AsyncLocalStorage } from 'node:async_hooks'
import { startupTimingScope } from '../startup-timing.js'
import { settledFileStatKey } from '../fs/stat.js'
import type { AgentStorage, CustomSidebarSourceId, ExecutionMode } from '@maudecode/talaria-web-contracts'
import { str } from '../util.js'
import { agentMessageId, ensureMessageIds } from './transcript-row.js'
import { stateDbMessageFingerprint, stateDbMessageKey } from './state-db-identity.js'
import { userPromptText } from './prompt-text.js'
import { builtinSourceIdFromRaw, INTERACTIVE_SOURCES, MESSAGING_SOURCES, normalizeCustomSourceRaw } from './source-kind.js'
import { personMaySee, type PersonAccess } from '../auth/person.js'
import { looksLikeDefaultCliTitle, normalizeSourceName } from './titles.js'

export type Dict = Record<string, unknown>

export const CLI_MIN_UNTITLED_USER_MESSAGE_COUNT = 2
/** The Agent's `_READ_BUSY_TIMEOUT_S` (TAL-890): a DELETE-journal commit by another process blocks readers across its fsyncs. */
const STATE_DB_BUSY_TIMEOUT_MS = 5000
/** The gateway watcher's change check stays cheap; a lock there fails over to a full projection. */
const STATE_DB_FINGERPRINT_BUSY_TIMEOUT_MS = 500

const SOURCE_LABELS: Record<string, string> = {
  bluebubbles: 'BlueBubbles', dingtalk: 'DingTalk', feishu: 'Feishu', qqbot: 'QQBot', yuanbao: 'Yuanbao', whatsapp_cloud: 'WhatsApp Cloud',
  acp: 'ACP', api_server: 'API', cli: 'CLI', cron: 'Cron', discord: 'Discord', email: 'Email', kanban: 'Kanban', wecom: 'WeCom', wecom_callback: 'WeCom Callback',
  slack: 'Slack', telegram: 'Telegram', tool: 'Tool', tui: 'TUI', webhook: 'Webhook', webui: 'WebUI', weixin: 'Weixin', matrix: 'Matrix', signal: 'Signal',
  imsg: 'iMessage (imsg)', photon: 'iMessage via Photon', google_chat: 'Google Chat', googlechat: 'Google Chat', simplex: 'SimpleX Chat', buzz: 'Buzz', raft: 'Raft',
  ntfy: 'ntfy', a2a: 'A2A', homeassistant: 'Home Assistant',
}

const lower = (v: unknown): string => str(v).trim().toLowerCase()

/** Python `normalize_agent_session_source`: the durable `{raw_source, session_source, source_label}` contract. */
export function normalizeAgentSessionSource(rawSource: unknown): { raw_source: string | null; session_source: string; source_label: string } {
  const raw = lower(rawSource) || 'unknown'
  let sessionSource: string
  if (raw === 'webui') sessionSource = 'webui'
  else if (INTERACTIVE_SOURCES.has(raw)) sessionSource = 'cli'
  else if (MESSAGING_SOURCES.has(raw)) sessionSource = 'messaging'
  else if (raw === 'cron') sessionSource = 'cron'
  else if (raw === 'webhook') sessionSource = 'webhook'
  else if (raw === 'kanban') sessionSource = 'kanban'
  else if (raw === 'tool') sessionSource = 'tool'
  else if (raw === 'api_server') sessionSource = 'api'
  else sessionSource = 'other'
  const label = SOURCE_LABELS[raw] ?? (raw === 'unknown' ? 'Agent' : raw.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()))
  return { raw_source: raw === 'unknown' ? null : raw, session_source: sessionSource, source_label: label }
}

const positiveInt = (v: unknown): number => { const n = Number.parseFloat(str(v)); return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0 }
const score = (...values: unknown[]): number => { for (const v of values) { if (v === null || v === undefined || v === '') continue; const n = Number.parseFloat(str(v)); if (Number.isFinite(n)) return n } return 0 }

function countUserTurns(row: Dict): number {
  const explicit = row.actual_user_message_count ?? row.user_message_count
  if (explicit !== null && explicit !== undefined) return positiveInt(explicit)
  const messages = row.messages
  return Array.isArray(messages) ? messages.filter((m) => lower(m && typeof m === 'object' ? (m as Dict).role : m) === 'user').length : 0
}

function hasCliLineage(row: Dict): boolean {
  return positiveInt(row._compression_segment_count) > 1 || Boolean(row._lineage_root_id)
}

/** Which rows `isCliSessionRow` treats as CLI sessions beyond the shared source rules. */
export interface CliRowRules {
  /** `messaging` in any source field marks a non-CLI row; otherwise only `session_source` is checked. */
  messagingAnywhere?: boolean
  /** A row flagged `is_cli_session` with a default CLI title and no messaging source counts (Python's legacy flag). */
  flaggedDefaultTitle?: boolean
}

/** The session list's rules: no legacy flag, and `messaging` in any field (TAL-2972 kept both callers' rules as found). */
export const LIST_CLI_ROW_RULES: CliRowRules = { messagingAnywhere: true, flaggedDefaultTitle: false }

/** Python `is_cli_session_row`: rows that get the CLI-imported treatment. */
export function isCliSessionRow(row: Dict, { messagingAnywhere = false, flaggedDefaultTitle = true }: CliRowRules = {}): boolean {
  const source = lower(row.session_source)
  const sourceTag = lower(row.source_tag)
  const rawSource = lower(row.raw_source)
  const sourceName = lower(row.source)
  const sourceLabel = lower(row.source_label)
  const all = new Set([source, sourceTag, rawSource, sourceName, sourceLabel])
  if (all.has('webui')) return false
  const nonCli = new Set([...MESSAGING_SOURCES, 'cron', 'webhook', 'kanban', 'tool', 'api', 'api_server', 'subagent'])
  for (const v of all) if (v && nonCli.has(v)) return false
  if (source === 'messaging' || (messagingAnywhere && all.has('messaging'))) return false
  if (source === 'cli') return true
  if (source === 'external_agent' || source === 'external-agent') return true
  if ([sourceTag, rawSource, sourceName, sourceLabel].some((v) => INTERACTIVE_SOURCES.has(v))) return true
  return flaggedDefaultTitle && Boolean(row.is_cli_session) && ![source, sourceTag, rawSource, sourceName].some((v) => MESSAGING_SOURCES.has(v)) && looksLikeDefaultCliTitle(row)
}

/** Python `is_cli_session_row_visible`. */
export function isCliSessionRowVisible(row: Dict): boolean {
  if (!isCliSessionRow(row)) return true
  if (row._lineage_root_id && row._lineage_tip_id) return true
  const actual = positiveInt(row.actual_message_count)
  const messageCount = actual || positiveInt(row.message_count)
  if (messageCount <= 0) return false
  if (actual > 0 && countUserTurns(row) > 0 && (row.ended_at === null || row.ended_at === undefined) && !row.end_reason) return true
  const interactive = new Set([row.source, row.source_tag, row.raw_source, row.source_label].map(normalizeSourceName))
  if (interactive.has('tui')) return true
  if (interactive.has('acp') || interactive.has('desktop')) return countUserTurns(row) > 0
  if (hasCliLineage(row)) return true
  if (!looksLikeDefaultCliTitle(row)) return true
  return countUserTurns(row) >= CLI_MIN_UNTITLED_USER_MESSAGE_COUNT
}

// ── compression-chain projection ─────────────────────────────────────────

/** The Agent's `_CHAIN_CAP`: the most hops a walk along a compression lineage takes. Its visited check stops a cycle sooner. */
const COMPRESSION_CHAIN_CAP = 1000
/** The most ids the Agent's `_resume_lineage_ids` returns, a tighter defensive bound than `_CHAIN_CAP`. */
const RESUME_LINEAGE_CAP = 100

function isContinuationSession(parent: Dict | undefined, child: Dict | undefined): boolean {
  if (!parent || !child) return false
  if (lower(child.source) === 'tool' || explicitForkMarkers(child, true).length > 0) return false
  if (lower(child.session_source) === 'fork') return false
  if (isChatWorkerEdge(parent, child)) return false
  const parentSource = lower(parent.source)
  const childSource = lower(child.source)
  if (parentSource && childSource && parentSource !== childSource) return false
  if (!['compression', 'cli_close'].includes(str(parent.end_reason))) return false
  const endedAt = parent.ended_at
  if (endedAt === null || endedAt === undefined) return true
  const started = Number.parseFloat(str(child.started_at || 0))
  const ended = Number.parseFloat(str(endedAt))
  return Number.isFinite(started) && Number.isFinite(ended) && started + 1.0 >= ended
}

/**
 * `ids` plus every session a compression continuation (`isContinuationSession`) joins to one of them, up and down, at
 * most `COMPRESSION_CHAIN_CAP` in all: the rows `projectAgentSessionRows` needs to collapse their chains as the sidebar
 * listing does. Forks and other children are never followed, so they cannot crowd a continuation out of the cap.
 */
function compressionChainIds(db: DatabaseSync, cols: Set<string>, ids: string[]): string[] {
  if (!['parent_session_id', 'end_reason'].every((c) => cols.has(c))) return ids
  const fields = ['id', 'source', 'session_source', 'model_config', 'created_source', 'started_at', 'parent_session_id', 'end_reason', 'ended_at'].map((c) => cols.has(c) ? c : `NULL AS ${c}`).join(', ')
  const row = db.prepare(`SELECT ${fields} FROM sessions WHERE id = ?`)
  const children = db.prepare(`SELECT ${fields} FROM sessions WHERE parent_session_id = ?`)
  const seen = new Set(ids)
  const pending = [...ids]
  const visit = (next: string): void => { if (next && !seen.has(next) && seen.size < COMPRESSION_CHAIN_CAP) { seen.add(next); pending.push(next) } }
  while (pending.length) {
    const current = row.get(pending.pop()!) as Dict | undefined
    if (!current) continue
    const parentId = str(current.parent_session_id)
    if (parentId && isContinuationSession(row.get(parentId), current)) visit(parentId)
    if (['compression', 'cli_close'].includes(str(current.end_reason))) for (const child of children.all(str(current.id)) as Dict[]) if (isContinuationSession(current, child)) visit(str(child.id))
  }
  return [...seen]
}

function continuationRootId(rowsById: Map<string, Dict>, sessionId: string | null): string | null {
  if (!sessionId) return null
  let rootId = sessionId
  let currentId = rootId
  const seen = new Set([currentId])
  for (let i = 0; i <= rowsById.size; i += 1) {
    const current = rowsById.get(currentId)
    const parentId = str(current?.parent_session_id)
    const parent = parentId ? rowsById.get(parentId) : undefined
    if (!parent || !isContinuationSession(parent, current)) return rootId
    if (seen.has(parentId)) return rootId
    rootId = parentId
    currentId = parentId
    seen.add(currentId)
  }
  return rootId
}

/** Python `_project_agent_session_rows`: collapse compression chains into one sidebar row pointing at the freshest importable tip. */
export function projectAgentSessionRows(rows: Dict[], keepEmpty = false): Dict[] {
  const rowsById = new Map(rows.map((r) => [str(r.id), r]))
  const childrenByParent = new Map<string, Dict[]>()
  const continuationChildIds = new Set<string>()
  for (const row of rows) {
    const parentId = str(row.parent_session_id)
    if (!parentId) continue
    const list = childrenByParent.get(parentId) ?? []
    list.push(row)
    childrenByParent.set(parentId, list)
    const parent = rowsById.get(parentId)
    if (isContinuationSession(parent, row)) continuationChildIds.add(str(row.id))
    else {
      row.relationship_type = 'child_session'
      row.parent_title = parent?.title ?? null
      row.parent_source = parent?.source ?? null
      const parentRoot = continuationRootId(rowsById, parentId)
      if (parentRoot) row._parent_lineage_root_id = parentRoot
    }
  }
  for (const children of childrenByParent.values()) children.sort((a, b) => score(b.started_at) - score(a.started_at))
  const compressionTip = (row: Dict): [Dict | null, number] => {
    let latest: Dict | null = positiveInt(row.actual_message_count) > 0 ? row : null
    let segments = 0
    let bestDepth = 1
    let bestScore = latest ? score(latest.last_activity, latest.started_at) : 0
    const stack: [Dict, number][] = [[row, 1]]
    const seen = new Set<string>()
    while (stack.length) {
      const [current, depth] = stack.pop()!
      const currentId = str(current.id)
      if (!currentId || seen.has(currentId)) continue
      seen.add(currentId)
      segments += 1
      const currentScore = score(current.last_activity, current.started_at)
      if (positiveInt(current.actual_message_count) > 0 && (currentScore > bestScore || (currentScore === bestScore && depth >= bestDepth))) {
        latest = current
        bestDepth = depth
        bestScore = currentScore
      }
      for (const child of childrenByParent.get(currentId) ?? []) {
        const childId = str(child.id)
        if (!childId || seen.has(childId) || !isContinuationSession(current, child)) continue
        stack.push([child, depth + 1])
      }
    }
    return [latest, Math.max(segments, 1)]
  }
  const projected: Dict[] = []
  for (const row of rows) {
    if (row._lineage_root_id && row._lineage_tip_id) { projected.push({ ...row }); continue }
    if (continuationChildIds.has(str(row.id))) continue
    let segments = 1
    let tip: Dict | null = row
    if (['compression', 'cli_close'].includes(str(row.end_reason))) [tip, segments] = compressionTip(row)
    // `keepEmpty` (a direct lookup of receipt-proven Web diagnostic chats, TAL-1040) keeps a turnless plain row.
    if (!tip || positiveInt(tip.actual_message_count) <= 0) { if (keepEmpty && tip === row) projected.push({ ...row }); continue }
    if (tip === row) { projected.push({ ...row }); continue }
    const merged: Dict = { ...row }
    for (const key of ['id', 'model', 'message_count', 'actual_message_count', 'actual_user_message_count', 'ended_at', 'end_reason', 'last_activity']) if (key in tip) merged[key] = tip[key]
    // TAL-2791 (Agent `project_compression_tips`): an untitled tip takes the nearest title walking back to the root along its
    // own continuation path, never one from a sibling branch.
    const nearestTitle = (): unknown => {
      const seen = new Set<string>()
      for (let current: Dict | undefined = tip; current && !seen.has(str(current.id)); current = rowsById.get(str(current.parent_session_id))) {
        if (current.title) return current.title
        if (str(current.id) === str(row.id)) break
        seen.add(str(current.id))
      }
      return row.title
    }
    if (lower(tip.source) === 'tui') {
      merged.title = nearestTitle()
      if (tip.source) merged.source = tip.source
    } else {
      if (!merged.title) merged.title = nearestTitle()
      if (!merged.source) merged.source = tip.source
    }
    merged._lineage_root_id = row.id
    merged._lineage_tip_id = tip.id
    merged._compression_segment_count = segments
    projected.push(merged)
  }
  projected.sort((a, b) => score(b.last_activity, b.started_at) - score(a.last_activity, a.started_at))
  return projected
}

// ── sqlite access ─────────────────────────────────────────────────────────

interface ReadonlyStateDb {
  db: DatabaseSync
  ino: bigint
  dev: bigint
  mtimeNs: bigint
  schemaVersion: number | null
  /** SQLite's `data_version`: it changes on every commit by another connection, so equal values mean an unchanged database. */
  dataVersion: number | null
  columns: Map<string, Set<string>>
  indexes: Map<string, Set<string>>
  /** Ownership receipts matching a sorted segment set, valid only for `dataVersion` (TAL-3092). */
  receiptScans: Map<string, { key: string; value: unknown }[]>
  /** `stateDbWebDiagnosticIds`' answer, valid only for `dataVersion` (TAL-3096). */
  webDiagnosticIds: string[] | null
  /** `stateDbSidebarSourceCounts` answers keyed by sorted tombstones, valid only for `dataVersion` (TAL-3120). */
  sidebarSourceCounts: Map<string, SidebarSourceCounts>
}

/** Bound descriptors and page caches even when deleted profiles are never read again. */
const STATE_DB_HANDLE_CACHE_MAX = 16
const readonlyStateDbs = new Map<string, ReadonlyStateDb>()
const schemaCaches = new WeakMap<DatabaseSync, ReadonlyStateDb>()

/** Cache ownership ends at shutdown; worker termination also disposes its native SQLite resources. */
function closeStateDbs(paths: Iterable<string> = readonlyStateDbs.keys()): void {
  for (const path of paths) {
    const cached = readonlyStateDbs.get(path)
    if (cached?.db.isOpen) cached.db.close()
    readonlyStateDbs.delete(path)
  }
}
process.once('exit', () => { closeStateDbs() })

/** One handle per file identity. The caller ends the read snapshot in finally, leaving closure to the cache. */
function openStateDbReadonly(dbPath: string, busyTimeoutMs = STATE_DB_BUSY_TIMEOUT_MS): DatabaseSync {
  const { ino, dev, mtimeNs } = statSync(dbPath, { bigint: true })
  let cached = readonlyStateDbs.get(dbPath)
  // Raw writes need not advance SQLite's change counter; revalidate the main file after any such change.
  if (cached && (cached.ino !== ino || cached.dev !== dev || cached.mtimeNs !== mtimeNs || !cached.db.isOpen)) {
    closeStateDbs([dbPath])
    cached = undefined
  }
  if (!cached) {
    if (readonlyStateDbs.size >= STATE_DB_HANDLE_CACHE_MAX) closeStateDbs([readonlyStateDbs.keys().next().value!])
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: busyTimeoutMs })
    cached = { db, ino, dev, mtimeNs, schemaVersion: null, dataVersion: null, columns: new Map(), indexes: new Map(), receiptScans: new Map(), webDiagnosticIds: null, sidebarSourceCounts: new Map() }
    schemaCaches.set(db, cached)
  }
  readonlyStateDbs.delete(dbPath)
  readonlyStateDbs.set(dbPath, cached)
  const { db } = cached
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`)
    // The schema cookie and all probes/queries must describe the same committed snapshot.
    db.exec('BEGIN')
    const version = (db.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version
    const dataVersion = (db.prepare('PRAGMA data_version').get() as { data_version: number }).data_version
    if (cached.schemaVersion !== version || cached.dataVersion !== dataVersion) {
      cached.receiptScans.clear()
      cached.webDiagnosticIds = null
      cached.sidebarSourceCounts.clear()
    }
    if (cached.schemaVersion !== version) {
      cached.columns.clear()
      cached.indexes.clear()
      cached.schemaVersion = version
    }
    cached.dataVersion = dataVersion
    return db
  } catch (error) {
    closeStateDbs([dbPath])
    throw error
  }
}

function finishStateDbRead(db: DatabaseSync): void {
  try { db.exec('COMMIT') } catch {
    // A failed read can poison COMMIT too; discard the handle without hiding the reader's failure result.
    db.close()
  }
}

const rethrow = (error: unknown): never => { throw error }

/** One read snapshot of `dbPath`: `read`'s answer, or `fallback`'s when the database cannot be opened or the read throws. */
function withStateDb<T>(dbPath: string, fallback: (error: unknown) => T, read: (db: DatabaseSync) => T, busyTimeoutMs?: number): T {
  let db: DatabaseSync
  try { db = openStateDbReadonly(dbPath, busyTimeoutMs) } catch (error) { return fallback(error) }
  try { return read(db) } catch (error) { return fallback(error) } finally { finishStateDbRead(db) }
}

/** A failed probe throws, so unreadable storage is never mistaken for an older schema (TAL-785). */
function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const cache = schemaCaches.get(db)!.columns
  let columns = cache.get(table)
  if (!columns) {
    columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name))
    cache.set(table, columns)
  }
  return columns
}

function tableIndexes(db: DatabaseSync, table: string): Set<string> {
  const cache = schemaCaches.get(db)!.indexes
  const indexes = cache.get(table)
  if (indexes) return indexes
  try {
    const found = new Set((db.prepare(`PRAGMA index_list(${table})`).all() as { name: string }[]).map((r) => r.name))
    cache.set(table, found)
    return found
  } catch { return new Set() }
}

/** Agent `_sql_freshest_of`: the `last_activity_at` heartbeat can lag a newer message, so it never ranks alone. */
function freshestActivity(lastActivityAt: string, lastMessage: string): string {
  return `MAX(COALESCE(${lastActivityAt}, 0), COALESCE(${lastMessage}, 0), COALESCE(s.started_at, 0))`
}

/** Stale Agent statistics can favor a non-covering index and read every message row. */
function lastMessageTimestamp(indexed: boolean, alias = 'm'): string {
  return `(SELECT MAX(${alias}.timestamp) FROM messages ${alias}${indexed ? ' INDEXED BY idx_messages_session' : ''} WHERE ${alias}.session_id = s.id)`
}

interface LocalLineage { owner: string; ids: string[]; context: string[]; rows: Dict[]; title: unknown }
const LOCAL_POLICY_PREFIX = 'gateway.local_policy.v1:'
/**
 * TAL-3092: the receipts `sessionSources`' fallback must see, filtered in SQLite so unrelated receipts (megabytes of
 * embedded config) never reach JavaScript: every one JavaScript would refuse, then every one naming a segment of ?3. CASE
 * keeps malformed JSON away from the JSON functions. SQLite reads the first of duplicate keys and JSON.parse the last,
 * and json_tree paths keep an escaped key's spelling (`lin\u0065age`) where JSON.parse decodes it, so a receipt with
 * either at the top level or in `entry` passes too. The scalar calls share SQLite's parse cache; the one json_tree walk
 * is the only reparse.
 */
const RECEIPT_SCAN = `SELECT key, value FROM state_meta WHERE key GLOB ?1 AND CASE
  WHEN key = ?2 OR typeof(value) != 'text' OR NOT json_valid(value) THEN 1
  WHEN json_type(value) != 'object' OR json_type(value, '$.session_id') IS NOT 'text' OR json_type(value, '$.entry') IS NOT 'object'
    OR json_type(value, '$.entry.session_id') IS NOT 'text'
    OR json_array_length(value, '$.lineage') = 0 THEN 1
  ELSE json_extract(value, '$.session_id') IN (SELECT value FROM json_each(?3))
    OR json_extract(value, '$.legacy_session_id') IN (SELECT value FROM json_each(?3))
    OR json_extract(value, '$.entry.session_id') IN (SELECT value FROM json_each(?3))
    OR (SELECT count(*) FILTER (WHERE path != '$.lineage') != count(DISTINCT fullkey) FILTER (WHERE path != '$.lineage')
        OR max(path IN ('$', '$.entry') AND instr(fullkey, char(92)) > 0)
        OR max(path = '$.lineage' AND (type != 'text' OR value IN (SELECT value FROM json_each(?3))))
      FROM json_tree(state_meta.value) WHERE path IN ('$', '$.entry', '$.lineage'))
  END ORDER BY key`

/** Read-only equivalent of Agent validate_local_lineage. A receipt, never a reset edge alone, proves ownership. */
function localLineages(db: DatabaseSync, sid?: string): Map<string, LocalLineage> {
  const result = new Map<string, LocalLineage>()
  if (!tableColumns(db, 'state_meta').has('value')) return result
  const cols = tableColumns(db, 'sessions')
  if (!['chat_id', 'user_id', 'session_key', 'model_config', 'parent_session_id', 'end_reason'].every((c) => cols.has(c))) return result
  const meta = db.prepare('SELECT value FROM state_meta WHERE key = ?')
  const fetch = db.prepare('SELECT * FROM sessions WHERE id IN (SELECT value FROM json_each(?))')
  const messageCols = tableColumns(db, 'messages')
  const lastMessage = ['session_id', 'timestamp'].every((c) => messageCols.has(c)) ? lastMessageTimestamp(tableIndexes(db, 'messages').has('idx_messages_session')) : 'NULL'
  const activity = freshestActivity(cols.has('last_activity_at') ? 's.last_activity_at' : 'NULL', lastMessage)
  // Agent _CHAIN_STEP_SQL prefers a compression child, then a live child, then recency and id.
  const children = db.prepare(`SELECT s.* FROM sessions s WHERE s.parent_session_id = ? ORDER BY CASE WHEN s.end_reason = 'compression' THEN 0 WHEN s.ended_at IS NULL THEN 1 ELSE 2 END, ${activity} DESC, s.started_at DESC, s.id DESC`)
  const explicitChild = (child: Dict, includeReset: boolean): boolean => {
    return lower(child.source) === 'tool' || lower(child.session_source) === 'fork'
      || explicitForkMarkers(child, includeReset).length > 0
  }
  const compressionChildren = (parent: Dict): Dict[] => str(parent.end_reason) === 'compression'
    ? (children.all(str(parent.id)) as Dict[]).filter((child) => !explicitChild(child, true)) : []
  const owner = sid ? (db.prepare('SELECT chat_id FROM sessions WHERE id = ?').get(sid) as Dict | undefined)?.chat_id || sid : null
  const receipts = owner
    ? db.prepare('SELECT key, value FROM state_meta WHERE key = ?').all(`${LOCAL_POLICY_PREFIX}${str(owner)}`)
    : db.prepare('SELECT key, value FROM state_meta WHERE key GLOB ?').iterate(`${LOCAL_POLICY_PREFIX}*`)
  for (const saved of receipts as Iterable<{ key: string; value: string }>) {
    try {
      if (saved.value.length > 1_000_000) continue
      const receipt = JSON.parse(saved.value) as Dict
      const owner = saved.key.slice(LOCAL_POLICY_PREFIX.length)
      const ids = receipt.lineage
      const entry = receipt.entry as Dict | undefined
      if (receipt.session_id !== owner || !Array.isArray(ids) || ids.length < 2 || ids.length > COMPRESSION_CHAIN_CAP
        || !ids.every((id): id is string => typeof id === 'string' && Boolean(id)) || new Set(ids).size !== ids.length
        || ids[0] !== owner || ids.at(-1) !== entry?.session_id) continue
      if (!['profile_id', 'principal_id', 'request_id', 'route'].every((key) => typeof receipt[key] === 'string' && receipt[key])) continue
      if ('legacy_session_id' in receipt) {
        const legacy = meta.get(`gateway.local_legacy.v1:${owner}`) as { value: string } | undefined
        if (receipt.legacy_session_id !== owner || !legacy) continue
        const binding = JSON.parse(legacy.value) as Dict
        if (!['session_id', 'profile_id', 'principal_id', 'legacy_session_id'].every((key) => binding[key] === receipt[key])) continue
      } else {
        // Python json.dumps uses ensure_ascii=True, including UTF-16 surrogate pairs.
        const identity = JSON.stringify([receipt.profile_id, receipt.principal_id, receipt.request_id]).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
        if (owner !== `local-${createHash('sha256').update(identity).digest('hex')}`) continue
      }
      const byId = new Map((fetch.all(JSON.stringify(ids)) as Dict[]).map((row) => [str(row.id), row]))
      const rows = ids.map((id) => byId.get(id))
      if (!rows.every((row): row is Dict => Boolean(row) && row!.chat_id === owner && row!.user_id === receipt.principal_id && row!.session_key === receipt.route)) continue
      let contextStart = 0
      let valid = true
      for (let i = 1; i < rows.length; i += 1) {
        const parent = rows[i - 1]!, child = rows[i]!
        if (child.parent_session_id !== parent.id || explicitChild(child, false)) { valid = false; break }
        if (parent.end_reason === 'session_reset') {
          const config = jsonLoadsIfString(child.model_config) as Dict | null
          if (!config || config._reset_from !== parent.id) { valid = false; break }
          contextStart = i
        } else {
          const next = compressionChildren(parent)
          if (next[0]?.id !== child.id) { valid = false; break }
        }
      }
      if (!valid || compressionChildren(rows.at(-1)!).length) continue
      const lineage = { owner, ids, context: ids.slice(contextStart), rows, title: [...rows].reverse().find((row) => row.title)?.title ?? null }
      for (const id of ids) result.set(id, lineage)
    } catch { /* Malformed receipts cannot attach history to another conversation. */ }
  }
  return result
}

/** The validated receipt's current physical target, or the original id on old Agents / unproven metadata. */
export function stateDbLocalTarget(dbPath: string, sid: string, opts: { onRead?: (target: string) => void } = {}): string {
  if (!existsSync(dbPath)) { opts.onRead?.(sid); return sid }
  return withStateDb(dbPath, () => sid, (db) => {
    const target = localLineages(db, sid).get(sid)?.ids.at(-1) ?? sid
    opts.onRead?.(target)
    return target
  })
}

/** `stateDbLocalTarget` plus whether state.db answered (a missing one does), so only a real answer seeds a routing cache. */
function stateDbLocalTargetRead(dbPath: string, sid: string): { target: string; read: boolean } {
  let read = false
  const target = stateDbLocalTarget(dbPath, sid, { onRead: () => { read = true } })
  return { target, read }
}

export const AGENT_STORAGE_OK: AgentStorage = Object.freeze({ state: 'ok', reason: null })

/**
 * The corrupt-storage reason when `error` is SQLite's `SQLITE_CORRUPT` or `SQLITE_NOTADB` (the Agent's
 * `hermes_state_health`), else null. The message is matched too, since a listing worker failure crosses the thread
 * boundary as its message alone.
 */
export function stateDbCorruptReason(error: unknown): string | null {
  const code = (error as { errcode?: unknown } | null)?.errcode
  const message = error instanceof Error ? error.message : String(error)
  const corrupt = (typeof code === 'number' && [11, 26].includes(code & 0xff)) || /malformed|not a database/i.test(message)
  return corrupt ? `Agent session storage (state.db) is damaged: ${message}. Agent sessions are unavailable until it is repaired or restored from a backup.` : null
}

/** The storage state a failed `state.db` read reports: `corrupt` when SQLite says the file is damaged, else `unavailable`. */
export function stateDbReadFailure(error: unknown): AgentStorage {
  const corrupt = stateDbCorruptReason(error)
  if (corrupt) return { state: 'corrupt', reason: corrupt }
  return { state: 'unavailable', reason: `Agent session storage (state.db) could not be read: ${error instanceof Error ? error.message : String(error)}.` }
}

function outdatedStateDbStorage(): AgentStorage {
  return { state: 'outdated', reason: "state.db has no 'source' column (older hermes-agent?). Agent sessions unavailable. Upgrade hermes-agent to fix this." }
}

export interface ReadRowsOptions {
  limit?: number | null
  /** A direct metadata lookup uses the same projection without the sidebar's recency window. */
  sessionIds?: readonly string[]
  /** With `sessionIds`: keep those rows even without a visible turn (TAL-1040's receipt-proven Web diagnostic chats). */
  keepEmpty?: boolean
  /** With `sessionIds`: also read each id's compression chain, so the projection collapses it into the sidebar's row (TAL-923). */
  compressionChains?: boolean
  excludeSources?: readonly string[] | null
  includeSources?: readonly string[] | null
  log?: (line: string) => void
}

const warnedNoSourceColumn = new Set<string>()
let readDelayMs = 0

/** Test hook: each listing read (and each listing worker request) blocks its thread this long first, standing in for a slow `state.db` (TAL-920). */
export function setStateDbReadDelayForTests(ms: number): void { readDelayMs = ms }

/**
 * Python `read_importable_agent_session_rows`. The recency slice is bounded to
 * `limit * 8` candidates before the messages aggregate runs; subagent parents
 * already in the candidate set are re-added after the slice, so the result can
 * exceed `limit`. Missing-index self-heal is not attempted: this handle is
 * read-only, so the pre-aggregated join path serves databases without
 * `idx_messages_session` exactly as Python does when its heal fails.
 */
export function readImportableAgentSessionRows(dbPath: string, opts: ReadRowsOptions = {}): Dict[] {
  const result = readImportableAgentSessionRowBatches(dbPath, [opts]).rows[0]!
  if (result instanceof Error) throw result
  return result
}

/** Per-query failures preserve healthy sidebar kinds while still reporting damaged storage. */
export interface AgentSessionRowBatches { rows: (Dict[] | Error)[]; storage: AgentStorage }

/** All listing windows share one read snapshot, schema, validated local lineages and ownership lookup. */
export function readImportableAgentSessionRowBatches(dbPath: string, queries: ReadRowsOptions[]): AgentSessionRowBatches {
  if (!existsSync(dbPath)) return { rows: queries.map(() => []), storage: AGENT_STORAGE_OK }
  if (readDelayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, readDelayMs)
  return withStateDb(dbPath, rethrow, (db) => {
    const sessionCols = tableColumns(db, 'sessions')
    const messageCols = tableColumns(db, 'messages')
    if (!sessionCols.has('source')) {
      if (!warnedNoSourceColumn.has(dbPath)) {
        warnedNoSourceColumn.add(dbPath)
        queries[0]?.log?.(`[webui] agent session listing skipped: state.db at ${dbPath} has no 'source' column (older hermes-agent?). Agent sessions unavailable. Upgrade hermes-agent to fix this.`)
      }
      return { rows: queries.map(() => []), storage: outdatedStateDbStorage() }
    }
    const only = queries.length === 1 ? queries[0]?.sessionIds : undefined
    const local = localLineages(db, only?.length === 1 ? only[0] : undefined)
    const col = (name: string): string => (sessionCols.has(name) ? `s.${name}` : `NULL AS ${name}`)
    const messagesHasSessionId = messageCols.has('session_id')
    const messagesHasTimestamp = messageCols.has('timestamp')
    const countCol = messageCols.has('id') ? 'id' : 'session_id'
    const messageIndexes = messagesHasSessionId && messagesHasTimestamp ? tableIndexes(db, 'messages') : new Set<string>()
    const sessionIndexes = tableIndexes(db, 'sessions')
    const hasPolicies = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'state_meta'").get())
    const messagesIndexPresent = messageIndexes.has('idx_messages_session')
    const userMessagesIndexPresent = messageIndexes.has('idx_messages_session_user')
    let actualCountExpr: string
    let userCountExpr: string
    let baseLastActivityExpr: string
    let joinClause = ''
    let groupByClause = ''
    if (messagesHasSessionId) {
      if (messagesIndexPresent) {
        actualCountExpr = 'CASE WHEN NOT EXISTS(SELECT 1 FROM messages am WHERE am.session_id = s.id) THEN 0 WHEN COALESCE(s.message_count, 0) > 0 THEN s.message_count ELSE (SELECT COUNT(*) FROM (SELECT 1 FROM messages ac WHERE ac.session_id = s.id LIMIT 2)) END'
        if (messageCols.has('role')) {
          userCountExpr = userMessagesIndexPresent
            ? "(SELECT COUNT(*) FROM (SELECT 1 FROM messages um WHERE um.session_id = s.id AND um.role = 'user' LIMIT 2))"
            : "EXISTS(SELECT 1 FROM messages um WHERE um.session_id = s.id AND LOWER(um.role) = 'user')"
        } else userCountExpr = actualCountExpr
        baseLastActivityExpr = messagesHasTimestamp ? lastMessageTimestamp(messagesIndexPresent, 'lm') : 'NULL'
      } else {
        actualCountExpr = `COUNT(m.${countCol})`
        userCountExpr = messageCols.has('role') ? "EXISTS(SELECT 1 FROM messages um WHERE um.session_id = s.id AND LOWER(um.role) = 'user')" : `COUNT(m.${countCol})`
        baseLastActivityExpr = messagesHasTimestamp ? 'MAX(m.timestamp)' : 'NULL'
        joinClause = 'LEFT JOIN messages m ON m.session_id = s.id'
        groupByClause = 'GROUP BY s.id'
      }
    } else {
      actualCountExpr = 's.message_count'
      userCountExpr = 's.message_count'
      baseLastActivityExpr = 'NULL'
    }
    // Roles that are all NULL carry no evidence of who spoke, so a legacy Desktop history stays listed by its message count.
    if (messagesHasSessionId && messageCols.has('role')) userCountExpr = `CASE WHEN LOWER(s.source) = 'desktop' AND NOT EXISTS(SELECT 1 FROM messages rm WHERE rm.session_id = s.id AND rm.role IS NOT NULL) THEN ${actualCountExpr} ELSE ${userCountExpr} END`
    const candidates = (opts: ReadRowsOptions): Dict[] => {
      const limit = opts.limit === undefined ? 200 : opts.limit
      const exclude = opts.excludeSources === undefined ? ['cron', 'webui'] : opts.excludeSources
      const include = opts.includeSources ?? null
      let lastActivityExpr = baseLastActivityExpr
      let orderBy = 'ORDER BY s.started_at DESC'
      let latestMessagesCte: string | null = null
      let candidateOrder = 'ORDER BY s.started_at DESC'
      const where = ['s.source IS NOT NULL']
      const params: string[] = []
      if (opts.sessionIds !== undefined) {
        where.push('s.id IN (SELECT value FROM json_each(?))')
        const ids = opts.sessionIds.map((id) => local.get(id)?.ids.at(-1) ?? id)
        params.push(JSON.stringify(opts.compressionChains ? compressionChainIds(db, sessionCols, ids) : ids))
      }
      const superseded = [...local].filter(([id, lineage]) => id !== lineage.ids.at(-1)).map(([id]) => id)
      if (superseded.length) { where.push('s.id NOT IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(superseded)) }
      const policySource = (id: string): string => `(SELECT CASE WHEN json_valid(value) THEN NULLIF(TRIM(json_extract(value, '$.policy.source')), '') END FROM state_meta WHERE key = '${LOCAL_POLICY_PREFIX}' || ${id})`
      const sourceSql = hasPolicies ? `COALESCE(${policySource('s.id')}, ${sessionCols.has('chat_id') ? policySource('s.chat_id') : 'NULL'}, s.source)` : 's.source'
      const normalizedSourceSql = `LOWER(TRIM(${sourceSql}))`
      const included = (include ?? []).map((v) => str(v).trim().toLowerCase()).filter(Boolean)
      if (included.length) { where.push(`${normalizedSourceSql} IN (${included.map(() => '?').join(', ')})`); params.push(...included) }
      const excluded = (exclude ?? []).map((v) => str(v).trim().toLowerCase()).filter(Boolean)
      if (excluded.length) { where.push(`${normalizedSourceSql} NOT IN (${excluded.map(() => '?').join(', ')})`); params.push(...excluded) }
      const preaggregated = messagesHasSessionId && messagesHasTimestamp && included.length === 1 && included[0] === 'cron' && !messagesIndexPresent
      // TAL-1163: the Agent's activity index preselects the window; exact recency is computed for those candidates only.
      const activityIndexed = limit !== null && messagesHasSessionId && messagesHasTimestamp && sessionCols.has('last_activity_at')
        && sessionIndexes.has('idx_sessions_effective_activity')
      if (activityIndexed) {
        lastActivityExpr = freshestActivity('s.last_activity_at', lastActivityExpr)
        orderBy = 'ORDER BY last_activity DESC'
        candidateOrder = 'ORDER BY COALESCE(s.last_activity_at, s.started_at) DESC, s.started_at DESC, s.id DESC'
      } else if (preaggregated) {
        orderBy = 'ORDER BY COALESCE(MAX(m.timestamp), s.started_at) DESC'
        latestMessagesCte = 'latest_messages AS (SELECT mx.session_id AS session_id, MAX(mx.timestamp) AS last_message_at FROM messages mx GROUP BY mx.session_id)'
        candidateOrder = 'ORDER BY COALESCE(lm.last_message_at, s.started_at) DESC, s.started_at DESC'
      } else if (messagesHasSessionId && messagesHasTimestamp) {
        orderBy = messagesIndexPresent ? 'ORDER BY COALESCE(last_activity, s.started_at) DESC' : 'ORDER BY COALESCE(MAX(m.timestamp), s.started_at) DESC'
        candidateOrder = `ORDER BY COALESCE(${lastMessageTimestamp(messagesIndexPresent, 'mx')}, s.started_at) DESC, s.started_at DESC`
      }
      const selectSql = `SELECT s.id, s.title, s.model, s.message_count, s.started_at, s.source, ${['model_config', 'created_source', 'session_source', 'user_id', 'chat_id', 'chat_type', 'thread_id', 'session_key', 'origin_chat_id', 'origin_user_id', 'platform', 'parent_session_id', 'ended_at', 'end_reason'].map(col).join(', ')}, ${actualCountExpr} AS actual_message_count, ${userCountExpr} AS actual_user_message_count, ${lastActivityExpr} AS last_activity`
      let raw: Dict[]
      if (limit !== null) {
        const resultLimit = Math.max(0, Math.trunc(limit))
        if (resultLimit === 0) return []
        const candidateLimit = Math.max(resultLimit * 8, resultLimit)
        const candidateCte = latestMessagesCte
          ? `WITH ${latestMessagesCte}, candidates AS (SELECT s.id FROM sessions s LEFT JOIN latest_messages lm ON lm.session_id = s.id WHERE ${where.join(' AND ')} ${candidateOrder} LIMIT ?)`
          : `WITH candidates AS (SELECT s.id FROM sessions s WHERE ${where.join(' AND ')} ${candidateOrder} LIMIT ?)`
        raw = db.prepare(`${candidateCte} ${selectSql} FROM sessions s JOIN candidates c ON c.id = s.id ${joinClause} ${groupByClause} ${orderBy}`).all(...params, candidateLimit)
      } else {
        raw = db.prepare(`${selectSql} FROM sessions s ${joinClause} WHERE ${where.join(' AND ')} ${groupByClause} ${orderBy}`).all(...params)
      }
      return raw
    }
    const batches = queries.map((opts) => {
      try { return candidates(opts) } catch (error) { return error as Error }
    })
    const ids = [...new Set(batches.flatMap((rows) => rows instanceof Error ? [] : rows.map((r) => str(r.id))))]
    let owners: Map<string, StateDbSessionSource> | undefined
    try { owners = sessionSources(db, sessionCols, ids) } catch (error) {
      if (queries.length === 1) throw error
      // Retry ownership per window only on damage, so a background failure cannot hide healthy interactive rows.
    }
    const rows = batches.map((batch, i) => {
      if (batch instanceof Error) return batch
      let batchOwners = owners
      if (batchOwners === undefined) {
        try { batchOwners = sessionSources(db, sessionCols, batch.map((row) => str(row.id))) } catch (error) { return error as Error }
      }
      let raw = batch
      const opts = queries[i]!
      const limit = opts.limit === undefined ? 200 : opts.limit
      raw = raw.map((r) => { const owner = batchOwners.get(str(r.id)); return { ...r, source: typeof owner === 'object' ? owner.source : owner || r.source } })
      const keepEmpty = opts.keepEmpty === true && opts.sessionIds !== undefined
      let projected = projectAgentSessionRows(raw.map((r) => {
        const lineage = local.get(str(r.id))
        if (!lineage) return { ...r }
        const root = lineage.rows[0]!
        const title = lineage.title || r.title
        return { ...r, title, started_at: root.started_at, last_activity: r.last_activity ?? r.started_at, parent_session_id: root.parent_session_id,
          _lineage_root_id: lineage.owner, _lineage_tip_id: r.id, _lineage_ids: [...lineage.ids], _compression_segment_count: lineage.ids.length }
      }), keepEmpty)
      // TAL-3120: resolve non-subagent ancestor source directly from state.db when a subagent's parent sits in another
      // window or was hidden/capped, so subagents always inherit their parent's canonical source key and display mode.
      const parentSourceMemo = new Map<string, string | null>()
      const parentLookup = sessionCols.has('parent_session_id')
        ? db.prepare(`SELECT id, source, parent_session_id, ${sessionCols.has('chat_id') ? 'chat_id' : 'NULL AS chat_id'}, ${sessionCols.has('created_source') ? 'created_source' : 'NULL AS created_source'} FROM sessions WHERE id = ?`)
        : null
      const policyLookup = hasPolicies ? db.prepare('SELECT value FROM state_meta WHERE key = ?') : null
      const effectiveRowSource = (row: Dict): string => {
        if (lower(row.created_source) === 'kanban') return 'kanban'
        if (policyLookup) {
          for (const keyId of [str(row.id), str(row.chat_id)].filter(Boolean)) {
            const saved = policyLookup.get(`${LOCAL_POLICY_PREFIX}${keyId}`) as { value?: string } | undefined
            if (!saved?.value) continue
            try {
              const parsed = JSON.parse(saved.value) as { policy?: { source?: unknown } }
              const s = str(parsed.policy?.source).trim()
              if (s) return s
            } catch { /* ignore malformed receipt */ }
          }
        }
        return str(row.source)
      }
      const resolveAncestorSource = (startParentId: string): string | null => {
        if (!parentLookup || !startParentId) return null
        if (parentSourceMemo.has(startParentId)) return parentSourceMemo.get(startParentId)!
        const seen = new Set<string>()
        let currentId = startParentId
        let resolved: string | null = null
        for (let hop = 0; hop < 16 && currentId && !seen.has(currentId); hop += 1) {
          seen.add(currentId)
          const parentRow = parentLookup.get(currentId) as Dict | undefined
          if (!parentRow) break
          const src = effectiveRowSource(parentRow)
          if (src && lower(src) !== 'subagent') { resolved = src; break }
          currentId = str(parentRow.parent_session_id)
        }
        parentSourceMemo.set(startParentId, resolved)
        return resolved
      }
      projected = projected.map((r) => {
        const parent = local.get(str(r.parent_session_id))
        // A subagent-created row is listed as a subagent whatever `source` the peer stamp gave it (TAL-3234).
        const source = isDelegateChildRow(r) ? 'subagent' : r.source
        const base: Dict = { ...r, source, ...normalizeAgentSessionSource(source), ...(parent ? { _parent_lineage_root_id: parent.owner, parent_title: parent.title, parent_source: parent.rows.at(-1)?.source ?? null } : {}) }
        if (lower(base.raw_source || base.source) === 'subagent' && !base.parent_source && str(base.parent_session_id)) {
          const ancestorSource = resolveAncestorSource(str(base.parent_session_id))
          if (ancestorSource) base.parent_source = ancestorSource
        }
        return base
      })
      if (!keepEmpty) projected = projected.filter(isCliSessionRowVisible)
      if (limit === null) return projected
      const selected = projected.slice(0, Math.max(0, Math.trunc(limit)))
      const have = new Set(selected.map((r) => str(r.id)))
      const byId = new Map(projected.filter((r) => r.id).map((r) => [str(r.id), r]))
      const pending = [...selected]
      while (pending.length) {
        const row = pending.pop()!
        if (lower(row.raw_source || row.source) !== 'subagent') continue
        const parentId = str(row.parent_session_id)
        if (!parentId || have.has(parentId)) continue
        const parent = byId.get(parentId)
        if (!parent || lower(parent.raw_source || parent.source) !== 'subagent') continue
        selected.push(parent)
        have.add(parentId)
        pending.push(parent)
      }
      return selected
    })
    return { rows, storage: AGENT_STORAGE_OK }
  })
}

/** Python `agent_session_rows_existing`: batch existence probe; assumes present on any failure so nothing is pruned by mistake. */
export function agentSessionRowsExisting(dbPath: string, sessionIds: Iterable<string>): Set<string> {
  const wanted = new Set([...sessionIds].map((s) => s.trim()).filter(Boolean))
  if (!wanted.size || !existsSync(dbPath)) return wanted
  return withStateDb(dbPath, () => wanted, (db) => {
    if (!tableColumns(db, 'sessions').has('id')) return wanted
    const existing = new Set<string>()
    const ids = [...wanted]
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500)
      for (const row of db.prepare(`SELECT id FROM sessions WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as { id: string }[]) existing.add(row.id)
    }
    return existing
  })
}

/** Scheduler admissions are the identity of gateway-fired cron runs, whose session ids stay local-*. */
function cronAdmissionJobIds(db: DatabaseSync, terminalOnly = false): Map<string, string> {
  const found = new Map<string, string>()
  const cols = tableColumns(db, 'session_admissions')
  if (!['request_id', 'target_session_id', 'principal_id'].every((col) => cols.has(col)) || (terminalOnly && !cols.has('status'))) return found
  // The principal predicate selects the Agent's partial covering index, excluding interactive admissions.
  const rows = db.prepare(`SELECT target_session_id, request_id FROM session_admissions WHERE principal_id = 'cron-owner' AND request_id LIKE 'cron:%'${terminalOnly ? " AND status = 'terminal'" : ''}`).all() as { target_session_id: string; request_id: string }[]
  for (const row of rows) {
    const match = /^cron:([^:]+):([^:]+)$/.exec(row.request_id)
    if (match) found.set(row.target_session_id, match[1]!)
  }
  return found
}

/** Read-only admission lookup, built once per session listing; older Agent stores have none. */
export function stateDbCronJobIds(dbPath: string): Map<string, string> {
  if (!existsSync(dbPath)) return new Map()
  return withStateDb(dbPath, () => new Map<string, string>(), (db) => cronAdmissionJobIds(db))
}

/** Shared job identity rule for completion links and sidebar titles, including legacy job ids with underscores. */
export function cronSessionJobId(sid: string, jobIds: Iterable<string>, admissions: ReadonlyMap<string, string>): string | null {
  const admitted = admissions.get(sid)
  if (admitted) return admitted
  const legacy = /^cron_(.+)_\d{8}_\d{6}$/.exec(sid)
  if (legacy) return legacy[1]!
  // Preserve prefix matching for older non-timestamp session ids.
  return [...jobIds].filter((id) => sid.startsWith(`cron_${id}_`)).reduce<string | null>((best, id) => best === null || id.length > best.length ? id : best, null)
}

export interface CronSessionInfo { session_id: string; message_count: number | null }

/**
 * Python `_latest_cron_session_info_for_jobs`: the newest-started cron session for each completed job, excluding
 * non-terminal gateway admissions so the next run cannot steal the completion link. A session id
 * belongs to its scheduler admission's job or its legacy timestamp identity. Non-timestamp ids retain the longest
 * matching job prefix, so `a` never claims a known `a_b`'s sessions. A
 * missing, locked, or unrecognized state.db answers an empty map; callers send no enrichment.
 */
export function latestCronSessionInfo(dbPath: string, jobIds: Iterable<string>, completedIds: Iterable<string>): Map<string, CronSessionInfo> {
  const found = new Map<string, CronSessionInfo>()
  const ids = [...new Set([...jobIds].map((id) => id.trim()).filter(Boolean))]
  const wanted = new Set([...completedIds].map((id) => id.trim()).filter(Boolean))
  if (!ids.length || !wanted.size || !existsSync(dbPath)) return found
  return withStateDb(dbPath, () => new Map<string, CronSessionInfo>(), (db) => {
    const cols = tableColumns(db, 'sessions')
    if (!cols.has('id') || !cols.has('source')) return found
    const admissions = cronAdmissionJobIds(db, true)
    const count = cols.has('message_count') ? 's.message_count' : 'NULL'
    const order = cols.has('started_at') ? 'COALESCE(s.started_at, 0) DESC, s.id DESC' : 's.id DESC'
    const indexed = tableIndexes(db, 'sessions').has('idx_sessions_source_id') ? ' INDEXED BY idx_sessions_source_id' : ''
    const query = db.prepare(`SELECT s.id AS id, ${count} AS message_count FROM sessions s${indexed} WHERE s.source = 'cron' ORDER BY ${order} LIMIT ? OFFSET ?`)
    const batchSize = wanted.size * 8
    // Stream older rows only if needed: a busy job must not hide another job's completion link.
    for (const [limit, offset] of [[batchSize, 0], [-1, batchSize]] as const) {
      for (const row of query.iterate(limit, offset) as Iterable<{ id: unknown; message_count: unknown }>) {
        const sid = typeof row.id === 'string' ? row.id : ''
        const owner = cronSessionJobId(sid, ids, admissions)
        if (owner === null || !wanted.has(owner) || found.has(owner)) continue
        found.set(owner, { session_id: sid, message_count: Number.isFinite(Number(row.message_count)) && row.message_count !== null ? Math.trunc(Number(row.message_count)) : null })
        if (found.size === wanted.size) return found
      }
    }
    return found
  })
}

/** A source label remains display metadata; canonical receipts and ledgers independently retain write ownership. */
export const CANONICAL_READ_ONLY_REASON = 'This session is owned by the Agent gateway and is display-only in Talaria.'
export const OWNERSHIP_UNAVAILABLE_REASON = 'Agent session ownership could not be verified. The session is read-only until storage is readable.'
export const RETIRED_READ_ONLY_REASON = 'The Agent has retired this session identity. Open or import a new conversation to continue.'
/** `execution_mode` (TAL-1040) is the frozen bypass in the owner's creation receipt; absent without a readable receipt. */
export type StateDbSessionSource = string | { source: string; canonical: true; reason?: string; execution_mode?: ExecutionMode }

/** Ownership fences outlive the fully validated localLineages history: even a pruned or broken receipt cannot release a writer. */
function sessionSources(db: DatabaseSync, cols: Set<string>, ids: string[]): Map<string, StateDbSessionSource> {
  const sources = new Map<string, StateDbSessionSource>()
  const canReadRows = cols.has('id') && cols.has('source')
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name))
  const walk = canReadRows ? resumeLineageWalker(db, cols) : (sid: string): string[] => [sid]
  const lineages = new Map(ids.map((id) => [id, walk(id)]))
  const segments = [...new Set([...lineages.values()].flat())]
  const rows = new Map<string, Dict>()
  for (let i = 0; canReadRows && i < segments.length; i += 400) {
    const chunk = segments.slice(i, i + 400)
    for (const row of db.prepare(`SELECT id, source, ${cols.has('chat_id') ? 'chat_id' : 'NULL AS chat_id'} FROM sessions WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as Dict[]) rows.set(str(row.id), row)
  }
  const candidates = [...new Set([...segments, ...[...rows.values()].map((r) => str(r.chat_id)).filter(Boolean)])]
  const candidateSet = new Set(candidates)
  const policies = new Map<string, Dict | null>()
  const receiptOwners = new Map<string, string>()
  const retired = new Set<string>()
  const bindings = new Set<string>()
  const wanted = new Set(segments)
  const policyValue = (value: unknown): Dict | null => {
    try { const parsed: unknown = JSON.parse(str(value)); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Dict : null } catch { return null }
  }
  const rememberPolicy = (owner: string, policy: Dict | null): void => {
    const entry = policy?.entry
    const target = entry && typeof entry === 'object' && !Array.isArray(entry) ? (entry as Dict).session_id : null
    const lineage: unknown[] = Array.isArray(policy?.lineage) ? policy.lineage as unknown[] : []
    const aliases = [owner, policy?.session_id, policy?.legacy_session_id, target, ...lineage]
    if (!candidateSet.has(owner) && !aliases.some((id) => typeof id === 'string' && wanted.has(id))) return
    policies.set(owner, policy)
    for (const id of aliases) if (typeof id === 'string' && wanted.has(id) && !receiptOwners.has(id)) receiptOwners.set(id, owner)
  }
  if (tables.has('state_meta')) {
    const prefixes = [LOCAL_POLICY_PREFIX, 'gateway.retired_session.v1.', 'gateway.api.binding.v1.']
    const keys = candidates.flatMap((owner) => prefixes.map((prefix) => `${prefix}${owner}`))
    const metadata = new Map<string, string>()
    const read = db.prepare('SELECT key, value FROM state_meta WHERE key IN (SELECT value FROM json_each(?))')
    for (let i = 0; i < keys.length; i += 400) {
      for (const row of read.all(JSON.stringify(keys.slice(i, i + 400))) as { key: string; value: string }[]) metadata.set(row.key, row.value)
    }
    // Keep receipt precedence in candidate order, independent of SQLite's key ordering.
    for (const owner of candidates) {
      const key = `${LOCAL_POLICY_PREFIX}${owner}`
      if (metadata.has(key)) rememberPolicy(owner, policyValue(metadata.get(key)))
      if (metadata.has(`gateway.retired_session.v1.${owner}`)) retired.add(owner)
      if (metadata.has(`gateway.api.binding.v1.${owner}`)) bindings.add(owner)
    }
  }
  const ledgerIds = new Set<string>()
  const ledgerCandidates = JSON.stringify(candidates)
  for (const [table, column] of [['session_admissions', 'target_session_id'], ['worker_executions', 'session_id']] as const) {
    if (!tables.has(table) || !candidates.length) continue
    const hasLineage = tableColumns(db, table).has('lineage_json')
    for (let i = 0; i < candidates.length; i += 400) {
      const chunk = candidates.slice(i, i + 400)
      const marks = chunk.map(() => '?').join(',')
      for (const row of db.prepare(`SELECT ${column} AS id FROM ${table} WHERE ${column} IN (${marks})`).all(...chunk) as { id: string }[]) ledgerIds.add(row.id)
    }
    if (hasLineage) {
      // Bind the complete set once so unrelated history never crosses into JavaScript, even across candidate chunks.
      const scan = db.prepare(`SELECT ${column} AS id, lineage_json FROM ${table} WHERE lineage_json IS NOT NULL AND
        (${column} IN (SELECT value FROM json_each(?)) OR EXISTS
          (SELECT 1 FROM json_each(lineage_json) WHERE value IN (SELECT value FROM json_each(?))))`)
      for (const row of scan.iterate(ledgerCandidates, ledgerCandidates) as Iterable<{ id: string; lineage_json: string }>) {
        const lineage: unknown = JSON.parse(row.lineage_json)
        if (!Array.isArray(lineage) || !lineage.every((v) => typeof v === 'string')) throw new Error('Unreadable Agent admission lineage')
        ledgerIds.add(row.id)
        for (const sid of lineage) ledgerIds.add(sid)
      }
    }
  }
  // Pruned/reset segments can survive only in a receipt, without a row or chat_id to follow.
  if (tables.has('state_meta') && segments.some((id) => !receiptOwners.has(id) && !ledgerIds.has(id) && !retired.has(id) && !bindings.has(id))) {
    const scans = schemaCaches.get(db)!.receiptScans
    const scanKey = JSON.stringify([...segments].sort())
    let matched = scans.get(scanKey)
    if (!matched) {
      matched = db.prepare(RECEIPT_SCAN).all(`${LOCAL_POLICY_PREFIX}*`, LOCAL_POLICY_PREFIX, scanKey) as { key: string; value: unknown }[]
      // One snapshot sees few distinct segment sets; a reset bounds memory without an LRU.
      if (scans.size >= 64) scans.clear()
      scans.set(scanKey, matched)
    }
    for (const raw of matched) {
      const policy = policyValue(raw.value)
      const entry = policy?.entry
      const target = entry && typeof entry === 'object' && !Array.isArray(entry) ? (entry as Dict).session_id : null
      if (!policy || typeof policy.session_id !== 'string' || typeof target !== 'string' || (policy.lineage !== undefined && (!Array.isArray(policy.lineage) || !policy.lineage.length || !policy.lineage.every((id) => typeof id === 'string')))) throw new Error('Unreadable Agent ownership receipt')
      const owner = raw.key.slice(LOCAL_POLICY_PREFIX.length)
      if (!owner) throw new Error('Unreadable Agent ownership receipt')
      rememberPolicy(owner, policy)
    }
  }
  const kanban = new Set(kanbanOwnedIds(db, cols, new Map([...lineages].filter(([id]) => rows.has(id)))))
  for (const id of ids) {
    const row = rows.get(id)
    let source = kanban.has(id) ? 'kanban' : str(row?.source)
    let canonical = false
    let retiredId = false
    let mode: ExecutionMode | undefined
    for (const segment of lineages.get(id) ?? [id]) {
      const chatId = str(rows.get(segment)?.chat_id)
      for (const owner of new Set([segment, chatId, receiptOwners.get(segment)].filter((v): v is string => Boolean(v)))) {
        if (retired.has(owner)) retiredId = true
        if (ledgerIds.has(owner) || bindings.has(owner)) canonical = true
        if (!policies.has(owner)) continue
        const policy = policies.get(owner)
        // A broken receipt never releases its owner or a physical row naming that owner.
        canonical = true
        const origin = policy?.policy
        if (origin && typeof origin === 'object' && !Array.isArray(origin)) {
          const frozen = origin as Dict
          if (str(frozen.source)) source = str(frozen.source)
          mode ??= frozen.safe_mode === true ? 'safe' : frozen.ignore_user_config === true ? 'ignore_config' : 'normal'
        }
      }
    }
    const authority = canonical
    // LOCAL is the canonical transport. Missing receipts cannot prove it safe to claim.
    if (lower(source) === 'local') canonical = true
    if (!row && !canonical && !retiredId) continue
    const owned = { source, canonical: true as const, ...(mode ? { execution_mode: mode } : {}) }
    sources.set(id, retiredId && !authority ? { ...owned, reason: RETIRED_READ_ONLY_REASON } : canonical ? owned : source)
  }
  return sources
}

/** TAL-1040: the request-id prefix Talaria mints for the diagnostic chats it asks an owner to create; its receipt keeps it. */
export const WEB_DIAGNOSTIC_REQUEST_PREFIX = 'talaria-web:'

/** Owner ids whose creation receipt carries Talaria's request prefix: chats Web started, shown whatever the external-session setting. */
export function stateDbWebDiagnosticIds(dbPath: string): string[] {
  if (!existsSync(dbPath)) return []
  return withStateDb(dbPath, () => [], (db) => {
    if (!tableColumns(db, 'state_meta').has('value')) return []
    // Every unfiltered listing asks; the scan parses every receipt, so one snapshot answers it once (TAL-3096).
    const cache = schemaCaches.get(db)!
    cache.webDiagnosticIds ??= (db.prepare("SELECT key FROM state_meta WHERE key GLOB ? AND json_valid(value) AND json_extract(value, '$.request_id') GLOB ?")
      .all(`${LOCAL_POLICY_PREFIX}*`, `${WEB_DIAGNOSTIC_REQUEST_PREFIX}*`) as { key: string }[]).map((row) => row.key.slice(LOCAL_POLICY_PREFIX.length))
    return [...cache.webDiagnosticIds]
  })
}

/** Batched source/ownership probe. An unreadable authority answers null so callers fail closed. */
export function stateDbSessionSources(dbPath: string, sessionIds: Iterable<string>): Map<string, StateDbSessionSource> | null {
  const ids = [...new Set([...sessionIds].map((s) => s.trim()).filter(Boolean))]
  if (!ids.length || !existsSync(dbPath)) return new Map()
  return withStateDb(dbPath, () => null, (db) => {
    return sessionSources(db, tableColumns(db, 'sessions'), ids)
  })
}

/** A row's `model_config` object; empty when absent or malformed. */
function modelConfig(row: Dict): Dict {
  let cfg: unknown = row.model_config
  if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { return {} } }
  return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg as Dict : {}
}

/** The same marker parser serves conservative history boundaries and exact-parent ownership walks. */
function explicitForkMarkers(row: Dict, includeReset: boolean): unknown[] {
  const c = modelConfig(row)
  return [c._branched_from, c._delegate_from, ...(includeReset ? [c._reset_from] : [])].filter((m) => m !== undefined && m !== null)
}

const isSet = (v: unknown): boolean => v !== undefined && v !== null

/**
 * Agent `_DELEGATE_CHILD_SQL` (TAL-3234): a row a subagent created, by `_delegate_from` or `created_source = 'subagent'`
 * (which the peer stamp that relabels `source` never rewrites), unless the chat owns it (`_reset_from`, `_chat_adopted`).
 * A store without `created_source` decides by the marker alone.
 */
function isDelegateChildRow(row: Dict): boolean {
  const c = modelConfig(row)
  return (Boolean(str(c._delegate_from)) || str(row.created_source) === 'subagent') && !isSet(c._reset_from) && !isSet(c._chat_adopted)
}

/** Agent `_CHAT_WORKER_EDGE_SQL`: a subagent-created `child` of a chat segment, never its continuation; a worker run's own segments still continue each other. */
function isChatWorkerEdge(parent: Dict, child: Dict): boolean {
  const c = modelConfig(parent)
  const workerParent = (str(parent.created_source) === 'subagent' || str(parent.source) === 'subagent' || Boolean(str(c._delegate_from))) && !isSet(c._chat_adopted)
  return !workerParent && isDelegateChildRow(child)
}

/** Python `_is_explicit_fork_child_row`: a tool child, or a branch/delegate (`includeReset`: also reset) fork of its parent. */
function isExplicitForkChild(row: Dict, includeReset: boolean): boolean {
  if (str(row.source) === 'tool') return true
  const markers = explicitForkMarkers(row, includeReset)
  const parentId = row.parent_session_id
  return parentId ? markers.includes(parentId) : markers.length > 0
}

/**
 * Python `_resume_lineage_ids`: `sid` and the compression ancestors a resume loads, root first. Each hop's parent ended
 * `compression` and the child is no branch, reset, delegate or tool fork. The walk stops at a cycle or
 * `RESUME_LINEAGE_CAP` ids; without the lineage columns it is `[sid]`.
 */
function resumeLineageWalker(db: DatabaseSync, cols: Set<string>): (sid: string) => string[] {
  if (!['parent_session_id', 'end_reason'].every((c) => cols.has(c))) return (sid) => [sid]
  const extra = ['model_config', 'created_source'].map((c) => cols.has(c) ? c : `NULL AS ${c}`).join(', ')
  const select = db.prepare(`SELECT id, source, parent_session_id, end_reason, ${extra} FROM sessions WHERE id = ?`)
  return (sid) => {
    const chain = [sid]
    let current = select.get(sid) as Dict | undefined
    if (!current || isExplicitForkChild(current, false)) return chain
    while (chain.length < RESUME_LINEAGE_CAP) {
      const parentId = str(current.parent_session_id)
      if (!parentId || chain.includes(parentId) || isExplicitForkChild(current, true)) break
      const parent = select.get(parentId) as Dict | undefined
      if (str(parent?.end_reason) !== 'compression' || isChatWorkerEdge(parent!, current)) break
      chain.push(parentId)
      current = parent!
    }
    return chain.reverse()
  }
}

/**
 * TAL-793 (Agent `is_kanban_owned_session`): the `ids` whose compression lineage has a `kanban` `source` or
 * `created_source` (schema v31; `source` alone decides before it), a Kanban worker's transcript only its dispatcher continues.
 */
function kanbanOwnedIds(db: DatabaseSync, cols: Set<string>, lineages: Map<string, string[]>): string[] {
  if (!lineages.size) return []
  const segments = [...new Set([...lineages.values()].flat())]
  const match = cols.has('created_source') ? "(source = 'kanban' OR created_source = 'kanban')" : "source = 'kanban'"
  const kanban = new Set<string>()
  for (let i = 0; i < segments.length; i += 500) {
    const chunk = segments.slice(i, i + 500)
    for (const row of db.prepare(`SELECT id FROM sessions WHERE id IN (${chunk.map(() => '?').join(',')}) AND ${match}`).all(...chunk) as { id: string }[]) kanban.add(row.id)
  }
  return [...lineages].filter(([, lineage]) => lineage.some((sid) => kanban.has(sid))).map(([id]) => id)
}

/** Python `state_db_has_session`: true only when `sid` is a row of the sessions table; a missing or unreadable db is false. */
export function stateDbHasSession(dbPath: string, sid: string): boolean {
  const id = sid.trim()
  if (!id || !existsSync(dbPath)) return false
  return withStateDb(dbPath, () => false, (db) => {
    if (!tableColumns(db, 'sessions').has('id')) return false
    return db.prepare('SELECT 1 FROM sessions WHERE id = ? LIMIT 1').get(id) !== undefined
  })
}

/** True when a session has a live message; never materializes its transcript or compaction archive. */
export function stateDbSessionHasMessages(dbPath: string, sid: string): boolean {
  const id = sid.trim()
  if (!id || !existsSync(dbPath)) return false
  return withStateDb(dbPath, () => false, (db) => {
    const cols = tableColumns(db, 'messages')
    if (!cols.has('session_id')) return false
    const active = cols.has('active') ? ' AND (active IS NULL OR active != 0)' : ''
    return db.prepare(`SELECT 1 FROM messages WHERE session_id = ?${active} LIMIT 1`).get(id) !== undefined
  })
}

/**
 * Python `_cheap_change_fingerprint`: `MAX(rowid)` of both tables, the file
 * stamps of the DB and its WAL, and the SQLite change counter (header bytes
 * 24..28). Returns null when unreadable or too fresh to rule out same-tick
 * writes, so the caller projects instead.
 */
export function cheapChangeFingerprint(dbPath: string, onError?: (reason: string, error: unknown) => void): string | null {
  try {
    const parts: unknown[] = []
    withStateDb(dbPath, rethrow, (db) => {
      for (const table of ['sessions', 'messages']) {
        try { parts.push((db.prepare(`SELECT MAX(rowid) AS m FROM ${table}`).get() as { m: number | null } | undefined)?.m ?? null) } catch { parts.push(null) }
      }
    }, STATE_DB_FINGERPRINT_BUSY_TIMEOUT_MS)
    for (const path of [dbPath, `${dbPath}-wal`]) {
      try {
        const stamp = settledFileStatKey(path)
        if (stamp === null) return null
        parts.push(stamp)
      } catch { parts.push(null) }
    }
    try {
      const fd = openSync(dbPath, 'r')
      try {
        const header = Buffer.alloc(28)
        const n = readSync(fd, header, 0, 28, 0)
        parts.push(n >= 28 ? header.readUInt32BE(24) : null)
      } finally { closeSync(fd) }
    } catch { parts.push(null) }
    return JSON.stringify(parts)
  } catch (error) {
    onError?.('change check failed', error)
    return null
  }
}

// ── off-thread listing (TAL-920) ──────────────────────────────────────────

type ListingCall =
  | { op: 'rowBatches'; dbPath: string; queries: Omit<ReadRowsOptions, 'log'>[] }
  | { op: 'rows'; dbPath: string; opts: Omit<ReadRowsOptions, 'log'> }
  | { op: 'fingerprint'; dbPath: string }
  | { [K in SessionReadName]: { op: 'session'; read: K; args: Parameters<typeof SESSION_READS[K]> } }[SessionReadName]
  | { op: 'crash' | 'stop' }
/** A request to a state.db worker; `delayMs` carries the test read delay across the thread boundary. */
export type StateDbWorkerRequest = ListingCall & { id: number; delayMs: number; queuedAtNs?: bigint; testBarrier?: SharedArrayBuffer }
/** The call's result or error message, plus the log lines and `[reason, message]` failures it reported in the worker. */
export interface StateDbWorkerReply { id: number; value?: unknown; error?: string; logs: string[]; failures: [string, string][]; timing?: { queue_wait_ms: number; execution_ms: number } }

interface PendingCall { resolve: (reply: StateDbWorkerReply) => void; reject: (error: Error) => void }
interface ListingWorker { worker: Worker; pending: Map<number, PendingCall> }

const STATE_DB_WORKER_LANES = ['listing', 'authority', 'session'] as const
type StateDbWorkerLane = typeof STATE_DB_WORKER_LANES[number]
const listingWorkers = new Map<StateDbWorkerLane, ListingWorker>()
const listingReadScope = new AsyncLocalStorage<'listing'>()

/** Keep a sidebar phase's nested reads on its lane without changing interactive callers' defaults. */
export function withStateDbListingReads<T>(read: () => T): T { return listingReadScope.run('listing', read) }

let nextCallId = 0
/** Set until every worker exits during shutdown; calls then reject instead of starting another worker. */
let stoppingWorker = false

/** Reject every call still waiting on `current` and forget it, so the next call starts a fresh worker. */
function retireListingWorker(current: ListingWorker, error: Error): void {
  for (const [lane, worker] of listingWorkers) if (worker === current) listingWorkers.delete(lane)
  for (const call of current.pending.values()) call.reject(error)
  current.pending.clear()
}

/** Each lane lazily starts one long-lived worker and keeps its own FIFO and read-only handle cache. */
function startedListingWorker(lane: StateDbWorkerLane): ListingWorker {
  const existing = listingWorkers.get(lane)
  if (existing) return existing
  // Source runs (vitest) load the TypeScript worker; the build runs the compiled one beside this module.
  const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js'
  const current: ListingWorker = { worker: new Worker(new URL(`./state-db-worker.${ext}`, import.meta.url)), pending: new Map() }
  current.worker.unref()
  current.worker.on('message', (reply: StateDbWorkerReply) => {
    const call = current.pending.get(reply.id)
    if (!call) return
    current.pending.delete(reply.id)
    if (!current.pending.size) current.worker.unref()
    call.resolve(reply)
  })
  current.worker.on('error', (error: Error) => { retireListingWorker(current, error) })
  current.worker.on('exit', (code) => { retireListingWorker(current, new Error(`state.db worker exited with code ${String(code)}`)) })
  listingWorkers.set(lane, current)
  return current
}

function callListingWorker(call: ListingCall, lane?: StateDbWorkerLane): Promise<StateDbWorkerReply> {
  // A multi-read caller the stop interrupted goes on to its next read; that read must not restart the worker.
  if (stoppingWorker) return Promise.reject(new Error('state.db worker stopped'))
  const target = lane ?? listingReadScope.getStore() ?? (call.op === 'session' ? SESSION_READ_LANES[call.read] : 'listing')
  const current = startedListingWorker(target)
  const id = ++nextCallId
  const timing = startupTimingScope.getStore()
  return new Promise((resolve, reject) => {
    current.pending.set(id, { resolve: (reply) => {
      if (reply.timing) timing?.workerRead(target, call.op === 'session' ? call.read : call.op, reply.timing)
      resolve(reply)
    }, reject })
    // A call in flight keeps the process alive until it settles; an idle worker never does.
    current.worker.ref()
    current.worker.postMessage({ ...call, id, delayMs: readDelayMs, queuedAtNs: process.hrtime.bigint() } satisfies StateDbWorkerRequest)
  })
}

/** `readImportableAgentSessionRows` on the listing worker, so a slow `state.db` never blocks the event loop. Rejects when the worker fails. */
export async function readImportableAgentSessionRowsAsync(dbPath: string, opts: ReadRowsOptions = {}): Promise<Dict[]> {
  const { log, ...query } = opts
  const reply = await callListingWorker({ op: 'rows', dbPath, opts: query })
  for (const line of reply.logs) log?.(line)
  if (reply.error !== undefined) throw new Error(reply.error)
  return reply.value as Dict[]
}

/** One worker crossing for all sidebar windows and their storage health. */
export async function readImportableAgentSessionRowBatchesAsync(dbPath: string, queries: ReadRowsOptions[]): Promise<AgentSessionRowBatches> {
  const reply = await callListingWorker({ op: 'rowBatches', dbPath, queries: queries.map((opts) => ({ ...opts, log: undefined })) })
  for (const line of reply.logs) queries[0]?.log?.(line)
  if (reply.error !== undefined) throw new Error(reply.error)
  return reply.value as AgentSessionRowBatches
}

/** `cheapChangeFingerprint` on the listing worker; a worker failure reports as a failed change check. */
export async function cheapChangeFingerprintAsync(dbPath: string, onError?: (reason: string, error: unknown) => void): Promise<string | null> {
  let reply: StateDbWorkerReply
  try {
    reply = await callListingWorker({ op: 'fingerprint', dbPath })
  } catch (error) {
    onError?.('change check failed', error)
    return null
  }
  for (const [reason, message] of reply.failures) onError?.(reason, new Error(message))
  return reply.value as string | null
}

/** `stateDbSessionSources` on the authority worker; a worker failure is an unreadable state.db (null), so owners stay locked. */
export function stateDbSessionSourcesAsync(dbPath: string, sessionIds: Iterable<string>): Promise<Map<string, StateDbSessionSource> | null> {
  return stateDbSessionReadAsync(null, 'stateDbSessionSources', dbPath, [...sessionIds])
}

/** TAL-3120: a discovered non-built-in `sessions.source` in `state.db`. */
export interface DiscoveredCustomSource {
  raw: string
  id: CustomSidebarSourceId
  label: string
  session_count: number
}

/** TAL-3120: cached visible-session counts per built-in `state.db` source and per discovered custom source. */
export interface SidebarSourceCounts {
  builtins: Record<'cli' | 'messaging' | 'cron' | 'webhook' | 'kanban', number>
  custom: DiscoveredCustomSource[]
}

export interface SidebarSourceOwnership extends PersonAccess {
  webOwners: Record<string, string | null>
  foreignOwners: Record<string, string>
}

const emptySidebarSourceCounts = (): SidebarSourceCounts => ({
  builtins: { cli: 0, messaging: 0, cron: 0, webhook: 0, kanban: 0 },
  custom: [],
})

const cloneSidebarSourceCounts = (counts: SidebarSourceCounts): SidebarSourceCounts => ({
  builtins: { ...counts.builtins },
  custom: counts.custom.map((entry) => ({ ...entry })),
})

function resolveStateDbRowOwner(
  startId: string,
  webOwners: Readonly<Record<string, string | null>>,
  foreignOwners: Readonly<Record<string, string>>,
  local: ReadonlyMap<string, LocalLineage>,
  parentById: ReadonlyMap<string, string>,
): string | null {
  const seen = new Set<string>()
  let cur = startId
  for (let hop = 0; hop < 32 && cur && !seen.has(cur); hop += 1) {
    seen.add(cur)
    if (Object.prototype.hasOwnProperty.call(webOwners, cur)) return webOwners[cur] ?? null
    if (Object.prototype.hasOwnProperty.call(foreignOwners, cur)) return foreignOwners[cur] ?? null
    const lineage = local.get(cur)
    if (lineage) {
      for (let i = lineage.ids.length - 1; i >= 0; i -= 1) {
        const seg = lineage.ids[i]!
        if (seen.has(seg)) continue
        seen.add(seg)
        if (Object.prototype.hasOwnProperty.call(webOwners, seg)) return webOwners[seg] ?? null
        if (Object.prototype.hasOwnProperty.call(foreignOwners, seg)) return foreignOwners[seg] ?? null
      }
      cur = parentById.get(lineage.ids[0]!) ?? ''
      continue
    }
    cur = parentById.get(cur) ?? ''
  }
  return null
}

/**
 * TAL-3120: return non-tip session ids in legacy `compression` / `cli_close` continuation chains, matching
 * `projectAgentSessionRows()` so source counts reflect collapsed sidebar conversations rather than raw segments.
 */
function supersededContinuationIds(db: DatabaseSync, sessionCols: Set<string>, messageCols: Set<string>): string[] {
  if (!['id', 'parent_session_id', 'end_reason'].every((c) => sessionCols.has(c))) return []
  const col = (name: string): string => (sessionCols.has(name) ? `s.${name}` : `NULL AS ${name}`)
  const hasMessagesSql = messageCols.has('session_id')
    ? 'EXISTS(SELECT 1 FROM messages m WHERE m.session_id = s.id)'
    : (sessionCols.has('message_count') ? 'COALESCE(s.message_count, 0) > 0' : '1')
  const lastActivitySql = ['session_id', 'timestamp'].every((c) => messageCols.has(c))
    ? lastMessageTimestamp(tableIndexes(db, 'messages').has('idx_messages_session'))
    : 'NULL'
  const activitySql = freshestActivity(sessionCols.has('last_activity_at') ? 's.last_activity_at' : 'NULL', lastActivitySql)
  const chainRows = db.prepare(`
    SELECT s.id, ${col('source')}, ${col('session_source')}, ${col('model_config')}, ${col('created_source')}, ${col('started_at')},
           s.parent_session_id, s.end_reason, ${col('ended_at')},
           ${activitySql} AS last_activity, ${hasMessagesSql} AS has_messages
    FROM sessions s
    WHERE s.end_reason IN ('compression', 'cli_close')
       OR s.parent_session_id IN (SELECT id FROM sessions WHERE end_reason IN ('compression', 'cli_close'))
  `).all() as Dict[]
  if (!chainRows.length) return []
  const byId = new Map<string, Dict>(chainRows.map((row) => [str(row.id), row]))
  const childrenByParent = new Map<string, Dict[]>()
  const continuationChildIds = new Set<string>()
  for (const row of chainRows) {
    const parentId = str(row.parent_session_id)
    if (!parentId) continue
    const parent = byId.get(parentId)
    if (!isContinuationSession(parent, row)) continue
    continuationChildIds.add(str(row.id))
    const list = childrenByParent.get(parentId) ?? []
    list.push(row)
    childrenByParent.set(parentId, list)
  }
  const superseded: string[] = []
  for (const root of chainRows) {
    const rootId = str(root.id)
    if (continuationChildIds.has(rootId) || !childrenByParent.has(rootId)) continue
    let best: Dict | null = Number(root.has_messages) > 0 ? root : null
    let bestDepth = 1
    let bestScore = best ? score(best.last_activity, best.started_at) : 0
    const members: string[] = []
    const seen = new Set<string>()
    const stack: [Dict, number][] = [[root, 1]]
    while (stack.length) {
      const [current, depth] = stack.pop()!
      const id = str(current.id)
      if (seen.has(id)) continue
      seen.add(id)
      members.push(id)
      const currentScore = score(current.last_activity, current.started_at)
      if (Number(current.has_messages) > 0 && (!best || currentScore > bestScore || (currentScore === bestScore && depth > bestDepth))) {
        best = current
        bestDepth = depth
        bestScore = currentScore
      }
      if (['compression', 'cli_close'].includes(str(current.end_reason))) {
        for (const child of childrenByParent.get(id) ?? []) stack.push([child, depth + 1])
      }
    }
    const chosenId = best ? str(best.id) : null
    for (const id of members) {
      if (id !== chosenId) superseded.push(id)
    }
  }
  return superseded
}

/**
 * TAL-3120: count visible `state.db` sessions by built-in outside source and discover every non-built-in `sessions.source`
 * with >= 1 visible session, honoring `state_meta` policy overrides, `created_source = 'kanban'`, local lineage
 * supersession, legacy compression/`cli_close` continuation collapse, deleted tombstones, and (under
 * `TALARIA_WEB_PERSON_ISOLATION`) `personMaySee` ownership. Unfiltered reads are cached per SQLite `data_version`.
 */
export function stateDbSidebarSourceCounts(
  dbPath: string,
  tombstones?: ReadonlySet<string> | readonly string[],
  ownership?: SidebarSourceOwnership,
): SidebarSourceCounts {
  if (!existsSync(dbPath)) return emptySidebarSourceCounts()
  if (ownership && !ownership.serverOwner && !ownership.personId) return emptySidebarSourceCounts()
  const deletedIds = tombstones ? [...new Set([...tombstones].map((id) => id.trim()).filter(Boolean))].sort() : []
  const cacheKey = deletedIds.join('\0')
  return withStateDb(dbPath, emptySidebarSourceCounts, (db) => {
    const cache = schemaCaches.get(db)!.sidebarSourceCounts
    if (!ownership) {
      const hit = cache.get(cacheKey)
      if (hit) return cloneSidebarSourceCounts(hit)
    }
    const sessionCols = tableColumns(db, 'sessions')
    if (!sessionCols.has('id') || !sessionCols.has('source')) return emptySidebarSourceCounts()
    const messageCols = tableColumns(db, 'messages')
    const hasPolicies = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'state_meta'").get())
    const local = localLineages(db)
    const supersededLocal = [...local].filter(([id, lineage]) => id !== lineage.ids.at(-1)).map(([id]) => id)
    const supersededLegacy = supersededContinuationIds(db, sessionCols, messageCols)
    const excludedIds = [...new Set([...supersededLocal, ...supersededLegacy, ...deletedIds])]
    const policySource = (id: string): string => `(SELECT CASE WHEN json_valid(value) THEN NULLIF(TRIM(json_extract(value, '$.policy.source')), '') END FROM state_meta WHERE key = '${LOCAL_POLICY_PREFIX}' || ${id})`
    const rawSourceSql = hasPolicies
      ? `COALESCE(${policySource('s.id')}, ${sessionCols.has('chat_id') ? policySource('s.chat_id') : 'NULL'}, s.source)`
      : 's.source'
    const effectiveSourceSql = sessionCols.has('created_source')
      ? `CASE WHEN LOWER(TRIM(COALESCE(s.created_source, ''))) = 'kanban' THEN 'kanban' ELSE ${rawSourceSql} END`
      : rawSourceSql
    const where: string[] = ['s.source IS NOT NULL']
    const params: string[] = []
    if (excludedIds.length) {
      where.push('s.id NOT IN (SELECT value FROM json_each(?))')
      params.push(JSON.stringify(excludedIds))
    }
    if (messageCols.has('session_id')) where.push('EXISTS(SELECT 1 FROM messages m WHERE m.session_id = s.id)')
    else if (sessionCols.has('message_count')) where.push('COALESCE(s.message_count, 0) > 0')
    const counts = emptySidebarSourceCounts()
    const customMap = new Map<string, number>()
    if (ownership) {
      const parentById = new Map<string, string>()
      if (sessionCols.has('parent_session_id')) {
        for (const link of db.prepare('SELECT id, parent_session_id FROM sessions WHERE parent_session_id IS NOT NULL').all() as { id: string; parent_session_id: string | null }[]) {
          const id = str(link.id).trim()
          const parent = str(link.parent_session_id).trim()
          if (id && parent) parentById.set(id, parent)
        }
      }
      const rows = db.prepare(`SELECT s.id AS id, LOWER(TRIM(${effectiveSourceSql})) AS raw FROM sessions s WHERE ${where.join(' AND ')}`).all(...params) as { id: string; raw: string | null }[]
      for (const row of rows) {
        const raw = str(row.raw).trim().toLowerCase()
        if (!raw) continue
        const builtin = builtinSourceIdFromRaw(raw)
        const custom = builtin && builtin !== 'claude_code' ? null : normalizeCustomSourceRaw(raw)
        if ((!builtin || builtin === 'claude_code') && !custom) continue
        const owner = resolveStateDbRowOwner(str(row.id).trim(), ownership.webOwners, ownership.foreignOwners, local, parentById)
        if (!personMaySee(ownership, owner)) continue
        if (builtin && builtin !== 'claude_code') counts.builtins[builtin] += 1
        else if (custom) customMap.set(custom, (customMap.get(custom) ?? 0) + 1)
      }
    } else {
      const rows = db.prepare(`SELECT LOWER(TRIM(${effectiveSourceSql})) AS raw, COUNT(*) AS cnt FROM sessions s WHERE ${where.join(' AND ')} GROUP BY raw`).all(...params) as { raw: string | null; cnt: number }[]
      for (const row of rows) {
        const raw = str(row.raw).trim().toLowerCase()
        const cnt = Math.max(0, Math.trunc(row.cnt || 0))
        if (!raw || cnt <= 0) continue
        const builtin = builtinSourceIdFromRaw(raw)
        if (builtin && builtin !== 'claude_code') {
          counts.builtins[builtin] += cnt
          continue
        }
        const normalized = normalizeCustomSourceRaw(raw)
        if (!normalized) continue
        customMap.set(normalized, (customMap.get(normalized) ?? 0) + cnt)
      }
    }
    counts.custom = [...customMap.entries()]
      .map(([raw, session_count]): DiscoveredCustomSource => ({
        raw,
        id: `source:${raw}`,
        label: normalizeAgentSessionSource(raw).source_label,
        session_count,
      }))
      .sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id))
    if (!ownership) {
      if (cache.size >= 32) cache.clear()
      cache.set(cacheKey, counts)
    }
    return cloneSidebarSourceCounts(counts)
  })
}

/** TAL-3120: read-only cached discovery of arbitrary non-built-in `sessions.source` values in `state.db`. */
export function discoverCustomSources(dbPath: string, tombstones?: ReadonlySet<string> | readonly string[]): DiscoveredCustomSource[] {
  return stateDbSidebarSourceCounts(dbPath, tombstones).custom
}

/** `stateDbWebDiagnosticIds` on the listing worker; a failed read lists none, so the setting still governs every other row. */
export function stateDbWebDiagnosticIdsAsync(dbPath: string): Promise<string[]> {
  return stateDbSessionReadAsync([], 'stateDbWebDiagnosticIds', dbPath)
}

/** TAL-3120: `stateDbSidebarSourceCounts` on the listing worker; degrades to empty counts when unreadable. */
export function stateDbSidebarSourceCountsAsync(
  dbPath: string,
  tombstones?: readonly string[],
  ownership?: SidebarSourceOwnership,
): Promise<SidebarSourceCounts> {
  return stateDbSessionReadAsync(emptySidebarSourceCounts(), 'stateDbSidebarSourceCounts', dbPath, tombstones, ownership)
}

/** TAL-3120: `discoverCustomSources` on the listing worker; degrades to an empty list when unreadable. */
export function discoverCustomSourcesAsync(dbPath: string, tombstones?: readonly string[]): Promise<DiscoveredCustomSource[]> {
  return stateDbSessionReadAsync([], 'discoverCustomSources', dbPath, tombstones)
}

/** `agentSessionRowsExisting` on the authority worker; a worker failure assumes every row present, so nothing is pruned. */
export function agentSessionRowsExistingAsync(dbPath: string, sessionIds: Iterable<string>): Promise<Set<string>> {
  const ids = [...sessionIds]
  return stateDbSessionReadAsync(new Set(ids.map((s) => s.trim()).filter(Boolean)), 'agentSessionRowsExisting', dbPath, ids)
}

/**
 * TAL-923: the single-session readers behind chat start, session detail, and the mutation gates, run on the worker.
 * TAL-1162: and the transcript reads behind turn history, settlement, and the detail's page tail.
 * TAL-1256: shared cron admission identities and completion links use this same dispatcher.
 * TAL-1745: the session recovery scan, which may wait out a writer for its full busy timeout.
 */
export const SESSION_READS = { stateDbSessionSources, stateDbWebDiagnosticIds, stateDbSidebarSourceCounts, discoverCustomSources, agentSessionRowsExisting, stateDbHasSession, stateDbSessionHasMessages, stateDbSessionMessageSummary, insightsSessionRows, countConversationRounds, stateDbTailToolContent, stateDbLineageReport, stateDbCronJobIds, latestCronSessionInfo, stateDbLocalTargetRead, stateDbSessionRow, stateDbSessionMessages, stateDbCompressionLineage, stateDbSessionRead, stateDbSessionTailRead, stateDbSettlementRead, stateDbRecoveryCounts, stateDbRecoveryTranscript }
type SessionReadName = keyof typeof SESSION_READS

/** Exhaustive policy: authority never waits for transcript materialization; sidebar-scoped probes stay on listing. */
const SESSION_READ_LANES = {
  stateDbSessionSources: 'authority', agentSessionRowsExisting: 'authority', stateDbWebDiagnosticIds: 'listing',
  stateDbSidebarSourceCounts: 'listing', discoverCustomSources: 'listing',
  stateDbHasSession: 'authority', stateDbSessionHasMessages: 'authority', stateDbSessionMessageSummary: 'authority', stateDbLocalTargetRead: 'authority', stateDbSessionRow: 'authority',
  insightsSessionRows: 'session', countConversationRounds: 'session', stateDbTailToolContent: 'session', stateDbLineageReport: 'session',
  stateDbCronJobIds: 'session', latestCronSessionInfo: 'session', stateDbSessionMessages: 'session', stateDbCompressionLineage: 'session',
  stateDbSessionRead: 'session', stateDbSessionTailRead: 'session', stateDbSettlementRead: 'session',
  stateDbRecoveryCounts: 'session', stateDbRecoveryTranscript: 'session',
} satisfies Record<SessionReadName, StateDbWorkerLane>

/**
 * A `SESSION_READS` reader on its authority or transcript lane, so expensive reads cannot hold up authority. Each reader
 * already answers a failed read with `fallback`'s value; a worker failure answers it too. Without a state.db the reader
 * answers here, as it opens nothing then.
 */
export async function stateDbSessionReadAsync<K extends SessionReadName>(fallback: ReturnType<typeof SESSION_READS[K]>, read: K, ...args: Parameters<typeof SESSION_READS[K]>): Promise<ReturnType<typeof SESSION_READS[K]>> {
  if (!existsSync(args[0])) return (SESSION_READS[read] as (...a: unknown[]) => ReturnType<typeof SESSION_READS[K]>)(...args)
  try {
    const reply = await callListingWorker({ op: 'session', read, args } as ListingCall)
    return reply.error === undefined ? reply.value as ReturnType<typeof SESSION_READS[K]> : fallback
  } catch {
    return fallback
  }
}

/** Test hook: crash one lane, or all when omitted, while its calls are in flight. */
export function crashStateDbWorkerForTests(lane?: StateDbWorkerLane): Promise<unknown> {
  return Promise.all((lane ? [lane] : STATE_DB_WORKER_LANES).map((target) => callListingWorker({ op: 'crash' }, target)))
}

/** Stop every worker (server shutdown). Calls in flight reject; later calls start fresh workers. */
export async function stopStateDbWorker(): Promise<void> {
  closeStateDbs()
  const workers = [...listingWorkers.values()]
  if (!workers.length) return
  stoppingWorker = true
  try {
    await Promise.all(workers.map(async (current) => {
      retireListingWorker(current, new Error('state.db worker stopped'))
      const exited = new Promise<void>((resolve) => { current.worker.once('exit', () => { resolve() }) })
      // Idle workers close their cache through process.exit; a blocked read still cannot delay shutdown.
      const force = setTimeout(() => { void current.worker.terminate() }, 100)
      try {
        current.worker.postMessage({ op: 'stop', id: 0, delayMs: 0 } satisfies StateDbWorkerRequest)
        await exited
      } finally { clearTimeout(force) }
    }))
  } finally {
    stoppingWorker = false
  }
}

// ── message reader ────────────────────────────────────────────────────────

const STATE_DB_CONTENT_JSON_PREFIX = '\0json:'
// `display_kind` / `display_metadata`: the Agent's own tag for rows it writes itself (steers, delivered notifications; TAL-371).
const OPTIONAL_MESSAGE_COLUMNS = ['tool_call_id', 'tool_calls', 'tool_name', 'reasoning', 'reasoning_details', 'codex_reasoning_items', 'reasoning_content', 'codex_message_items', 'api_content', 'display_kind', 'display_metadata', 'absorbed_message_uids', '_compressed_summary'] as const
const JSON_MESSAGE_COLUMNS = new Set(['tool_calls', 'reasoning_details', 'codex_reasoning_items', 'codex_message_items', 'display_metadata', 'absorbed_message_uids'])

/** Python `_decode_state_db_content`: the Agent's sentinel-prefixed structured content, left untouched otherwise. */
function decodeStateDbContent(value: unknown): unknown {
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : value
  if (typeof text !== 'string' || !text.startsWith(STATE_DB_CONTENT_JSON_PREFIX)) return text
  try {
    const payload = text.slice(STATE_DB_CONTENT_JSON_PREFIX.length)
    let unsafeInteger = false
    const decoded: unknown = JSON.parse(payload, (_key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')) unsafeInteger = true
      return value
    })
    // Python keeps arbitrary-precision integers. Retain the JSON text rather than silently rounding any of them.
    return unsafeInteger ? payload : decoded
  } catch {
    return text
  }
}

function jsonLoadsIfString(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return value }
}

// Agent v0.22.3's ordinary kept-tail handoff. Only its explicit flag and exact wrapper prove a carrier.
const PRIOR_CONTEXT_HEADER = '[PRIOR CONTEXT — for reference only; not a new message]'
const COMPACTION_SUMMARY_DELIMITER = '\n\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\n'

function compactionCarrier(row: Dict): { prior: string; summary: string } | null {
  if (row._compressed_summary !== 1 && row._compressed_summary !== true) return null
  const content = decodeStateDbContent(row.content)
  if ((row.role !== 'user' && row.role !== 'assistant') || typeof content !== 'string' || !content.startsWith(`${PRIOR_CONTEXT_HEADER}\n`)) return null
  const boundary = content.indexOf(COMPACTION_SUMMARY_DELIMITER, PRIOR_CONTEXT_HEADER.length)
  if (boundary < 0) return null
  // Remove only the separators the Agent added; preserve the kept reply's own whitespace.
  const prior = content.slice(PRIOR_CONTEXT_HEADER.length + 1, boundary)
  const summary = content.slice(boundary + COMPACTION_SUMMARY_DELIMITER.length).trim()
  return prior && summary ? { prior, summary } : null
}

/** Python `_project_state_db_message`: one row → WebUI message (`tool_name → name`, empty optionals omitted). */
function projectStateDbMessage(row: Dict, hasId: boolean): Dict {
  const msg: Dict = { role: row.role, content: compactionCarrier(row)?.prior ?? decodeStateDbContent(row.content), timestamp: row.timestamp }
  for (const col of OPTIONAL_MESSAGE_COLUMNS) {
    if (col === '_compressed_summary' || !(col in row)) continue
    const value = row[col]
    if (value === null || value === undefined || value === '') continue
    msg[col === 'absorbed_message_uids' ? '_absorbed_message_uids' : col] = JSON_MESSAGE_COLUMNS.has(col) ? jsonLoadsIfString(value) : value
  }
  // TAL-493: the merge tells rows committed after the session's last read by this id.
  if (hasId && row.id !== null && row.id !== undefined) msg._state_db_row_id = row.id
  if (typeof row.message_uid === 'string' && row.message_uid.length) msg._state_db_message_uid = row.message_uid
  if (msg.role === 'tool' && msg.tool_name && !msg.name) msg.name = msg.tool_name
  return msg
}

/**
 * Python `get_state_db_session_messages(sid, stitch_continuations=True)`: the session's active rows in durable order,
 * walking compatible compression/close parents so a continued CLI conversation reads as one transcript.
 */
/** The state.db file's identity (inode and creation time); a recreated or replaced database gets a new one. */
function stateDbGeneration(dbPath: string): string | null {
  try { const st = statSync(dbPath); return `${String(st.ino)}:${String(st.birthtimeMs)}` } catch { return null }
}

// Agent v0.21.6's exact in-flight request wrapper. Unknown rewrites are not copy evidence.
const INFLIGHT_REPLAY_HEADER = '[STILL IN PROGRESS — this is the active request, restated after the compaction boundary because it was not finished yet. Continue it; do not start over.]'

/** User content without the Agent's exact in-flight request frame: a text prefix, or the leading text parts of a multimodal replay. */
function withoutReplayFrame(content: unknown): { replay: boolean; content: unknown } {
  if (typeof content === 'string') {
    const replay = content.startsWith(`${INFLIGHT_REPLAY_HEADER}\n`)
    return { replay, content: (replay ? content.slice(INFLIGHT_REPLAY_HEADER.length + 1) : content).trim() }
  }
  if (!Array.isArray(content)) return { replay: false, content }
  // Multimodal replays prepend a text block and retain all original parts, including media.
  const parts: unknown[] = content
  let start = 0
  while (start < parts.length) {
    const first = parts[start]
    if (!first || typeof first !== 'object' || Array.isArray(first)) break
    const part = first as Dict
    if (part.type !== 'text' || part.text !== `${INFLIGHT_REPLAY_HEADER}\n` || Object.keys(part).some((k) => k !== 'type' && k !== 'text')) break
    start += 1
  }
  return { replay: start > 0, content: parts.slice(start) }
}

/** Compare the kept payload after the Agent's exact request/carrier wrappers and stale api_content are removed. */
function replayPayload(row: Dict): { copyKey: string; replayKey: string; replay: boolean; carrier: string | null } {
  const message = projectStateDbMessage(row, false)
  delete message.timestamp
  const copyKey = JSON.stringify(message)
  const { replay, content } = row.role === 'user' ? withoutReplayFrame(message.content) : { replay: false, content: message.content }
  message.content = content
  delete message.api_content // _reappend_inflight_user_task drops this stale model-facing sidecar.
  return { copyKey, replayKey: JSON.stringify(message), replay, carrier: compactionCarrier(row)?.summary ?? null }
}

// Agent v0.23.6 `_SUMMARY_END_MARKER`: the handoff boundary a carrier re-states the cut request after.
const SUMMARY_END_MARKER = '--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---'

/**
 * TAL-2818: Agent v0.23.6 `restates_inflight_request`. A request compaction cut mid-turn is re-stated under the in-flight
 * frame as its own user row, or after a carrier's last end marker (keeping the request's uid or absorbing it). `request`
 * is the re-stated payload without the frame, `uids` the request it repeats, and `summary` the carrier's handoff.
 */
function restatement(row: Dict): { request: unknown; uids: string[]; summary: string | null } | null {
  const content = decodeStateDbContent(row.content)
  if (row._compressed_summary !== 1 && row._compressed_summary !== true) {
    const unframed = row.role === 'user' && typeof row.message_uid === 'string' ? withoutReplayFrame(content) : null
    return unframed?.replay ? { request: unframed.content, uids: [row.message_uid as string], summary: null } : null
  }
  if (typeof content !== 'string') return null // ponytail: string carriers only; the Agent appends the restated text to one.
  const boundary = content.lastIndexOf(SUMMARY_END_MARKER)
  const rest = boundary < 0 ? '' : content.slice(boundary + SUMMARY_END_MARKER.length).trimStart()
  if (!rest.startsWith(`${INFLIGHT_REPLAY_HEADER}\n`)) return null
  const absorbed = jsonLoadsIfString(row.absorbed_message_uids)
  const uids = [row.message_uid, ...(Array.isArray(absorbed) ? absorbed as unknown[] : [])].filter((uid): uid is string => typeof uid === 'string' && uid.length > 0)
  const handoff = compactionCarrier(row)?.summary ?? content
  return { request: rest.slice(INFLIGHT_REPLAY_HEADER.length + 1).trim(), uids, summary: handoff.slice(0, handoff.lastIndexOf(SUMMARY_END_MARKER) + SUMMARY_END_MARKER.length).trim() }
}

/**
 * TAL-2818: the authored row each re-statement on a display page repeats. Agent v0.23.6 folds the re-statement into its
 * request's display slot; the latest earlier row of that slot with the request's uid that is not itself a re-statement is
 * the current authored generation, the one typed (the re-statement trims its whitespace). It counts only when it holds the
 * same request, so an intervening edit is never crossed. An unfolded re-statement (older Agents) or a typed lookalike has none.
 */
function restatedOriginals(db: DatabaseSync, available: Set<string>, selected: string[], display: Dict[]): Map<unknown, Dict> {
  const originals = new Map<unknown, Dict>()
  if (!available.has('message_uid')) return originals
  const plain = available.has('_compressed_summary') ? ' AND COALESCE(o._compressed_summary, 0) = 0' : ''
  const find = db.prepare(`SELECT ${selected.map((c) => `o.${c}`).join(', ')}, o.session_id FROM messages AS o JOIN messages AS r ON r.id = ?
    WHERE o.session_id = r.session_id AND o.display_order = r.display_order AND o.id < r.id AND o.role = 'user' AND (o.active = 1 OR o.compacted = 1)${plain}
      AND o.message_uid IN (SELECT value FROM json_each(?)) ORDER BY o.id DESC`)
  const same = (a: unknown, b: unknown): boolean => typeof a === 'string' ? typeof b === 'string' && a.trim() === b.trim() : JSON.stringify(a) === JSON.stringify(b)
  for (const row of display) {
    const restated = restatement(row)
    if (!restated?.uids.length) continue
    let original: Dict | undefined
    for (const candidate of find.iterate(Number(row.id), JSON.stringify(restated.uids)) as Iterable<Dict>) {
      if (!restatement(candidate)) { original = candidate; break }
    }
    if (original && same(restated.request, decodeStateDbContent(original.content))) originals.set(row.id, original)
  }
  return originals
}

/**
 * Compare adjacent generations, never all rows of one UID with its oldest archive. The archive retains
 * authored payload changes even after active/compacted flags change. Only unchanged timestamp copies or
 * exact request restatements inherit identity; edits (including A -> B -> A) start at their own row ID.
 */
function replayIdentities(db: DatabaseSync, chain: string[], rows: Dict[], available: Set<string>): Map<number, { id: number; changed: boolean; sourceKey: string; summaryId: number }> {
  const identities = new Map<number, { id: number; changed: boolean; sourceKey: string; summaryId: number }>()
  // Tool-result text can be pruned without changing its tool-call identity; retain the existing rule.
  const uids = [...new Set(rows.filter((row) => row.role !== 'tool').map((row) => row.message_uid).filter((uid): uid is string => typeof uid === 'string' && uid.length > 0))]
  if (!uids.length) return identities
  const liveIds = new Set(rows.map((row) => row.id))
  type Previous = ReturnType<typeof replayPayload> & { identity: number; changed: boolean; sourceKey: string; summaryId: number; timestamp: unknown; active: unknown; compacted: unknown }
  const previous = new Map<string, Previous>()
  const columns = ['id', 'message_uid', 'active', 'compacted', 'role', 'content', 'timestamp', ...OPTIONAL_MESSAGE_COLUMNS.filter((c) => available.has(c))]
  // One ordered scan of the selected sessions, filtering against a materialized UID set. Stream the rows;
  // memory holds only the preceding payload per live UID, not the accumulated archive. NULL/nonstandard
  // active flags take exactly the same path and do not depend on the Agent's partial active=1 UID index.
  const history = db.prepare(`SELECT ${columns.join(', ')} FROM messages WHERE session_id IN (${chain.map(() => '?').join(', ')}) AND message_uid IN (SELECT value FROM json_each(?)) ORDER BY id`)
  for (const row of history.iterate(...chain, JSON.stringify(uids)) as Iterable<Dict>) {
    const uid = row.message_uid as string
    const payload = replayPayload(row)
    const prior = previous.get(uid)
    const copy = payload.copyKey === prior?.copyKey && row.timestamp === prior.timestamp
    const restatement = payload.replayKey === prior?.replayKey && (
      (payload.replay && (prior.active !== 0 || prior.compacted === 1)) ||
      (payload.carrier && row.timestamp === prior.timestamp))
    const identity = prior && (copy || restatement) ? prior.identity : Number(row.id)
    const changed = prior ? (copy || restatement ? prior.changed : true) : false
    const sourceKey = prior && (copy || restatement) ? prior.sourceKey : stateDbMessageFingerprint(projectStateDbMessage(row, false))
    const summaryId = payload.carrier && payload.carrier === prior?.carrier && row.timestamp === prior.timestamp ? prior.summaryId : Number(row.id)
    if (prior && row.role !== 'tool' && liveIds.has(row.id)) identities.set(Number(row.id), { id: identity, changed, sourceKey, summaryId })
    previous.set(uid, { ...payload, identity, changed, sourceKey, summaryId, timestamp: row.timestamp, active: row.active, compacted: row.compacted })
  }
  return identities
}

/**
 * `reason`: why a failed read failed (TAL-785). `model`: a display read's default (active-row) projection, present only when
 * the Agent's display index served `rows` (TAL-825).
 */
export interface StateDbRead { rows: Dict[]; idCapable: boolean; ok: boolean; reason: string | null; generation: string | null; model?: Dict[] }

// Agent v0.21.5+ `hermes_state_messages.py`: the display set (live rows plus compaction archives), minus model-only rows
// (micro-compaction's join of adjacent user turns), and the probe for a visible row its read-only reader cannot index.
const DISPLAY_ACTIVE_SQL = '(active = 1 OR compacted = 1)'
const displayVisibleSql = (metadata: string): string => ` AND COALESCE(json_extract(CASE WHEN json_valid(${metadata}) THEN ${metadata} ELSE json_object() END, '$.model_only'), 0) = 0`
const DISPLAY_INDEX_MISSING_SQL = `SELECT 1 FROM messages WHERE session_id = ? AND ${DISPLAY_ACTIVE_SQL} AND (display_order IS NULL OR display_identity IS NULL) LIMIT 1`
// Agent v0.22.6 `not_a_later_tool_copy_sql`: compaction can carry a tool result forward as a stub in a later display slot;
// the archived original in the earlier slot is the one that shows. Matched on identity only, never bodies.
const notALaterToolCopySql = (row: string, originalVisible: string): string => ` AND NOT (${row}.role = 'tool' AND ${row}.message_uid IS NOT NULL AND EXISTS (
  SELECT 1 FROM messages AS original WHERE original.session_id = ${row}.session_id AND original.timestamp = ${row}.timestamp AND original.message_uid = ${row}.message_uid
    AND original.role = 'tool' AND original.active = 0 AND original.compacted = 1 AND +original.display_order < ${row}.display_order${originalVisible}))`

// Agent v1.0.0 `sidecar_steer_text`: a steer row whose content holds the turn's prompt (its marker only in the
// `api_content` sidecar) is its own message, keyed on that sidecar; every other row has no key (TAL-2947). The marker's
// lead is ASCII, so it reads the same in a JSON-encoded parts list.
const STEER_MARKER_LEAD = '[OUT-OF-BAND USER MESSAGE'
const sidecarSteerSql = (available: Set<string>, row: string): string => available.has('display_kind') && available.has('api_content')
  ? `(CASE WHEN ${row}.role = 'user' AND ${row}.display_kind = 'steer' AND instr(COALESCE(${row}.content, ''), '${STEER_MARKER_LEAD}') = 0
      AND instr(COALESCE(${row}.api_content, ''), '${STEER_MARKER_LEAD}') > 0 THEN ${row}.api_content END)` : 'NULL'

/**
 * TAL-825: the Agent's `_display_rows_from_conn` on each segment, root to tip: one row per Agent-maintained `display_order`
 * group, its live copy first. Null when the schema predates the display index or a visible row is still unindexed (the
 * Agent backfills those on its next write; a read-only reader cannot). TAL-2947: a sidecar steer row never stands for
 * another row of its group (Agent `display_copy_order_sql`); one an older build stored in its prompt's group shows as
 * its own row after the prompt, until the Agent's next compaction re-keys it into a group of its own (last written by
 * Agent v0.23.6).
 */
function displayRows(db: DatabaseSync, available: Set<string>, selected: string[], chain: string[]): Dict[] | null {
  if (!['id', 'active', 'compacted', 'display_order', 'display_identity'].every((c) => available.has(c))) return null
  const missing = db.prepare(DISPLAY_INDEX_MISSING_SQL)
  if (chain.some((segment) => missing.get(segment))) return null
  const hasMetadata = available.has('display_metadata')
  // Unqualified on purpose, as in the Agent: inside the correlated subquery it binds to `candidate`.
  const visible = hasMetadata ? displayVisibleSql('display_metadata') : ''
  const notACopy = (row: string): string => available.has('message_uid') ? notALaterToolCopySql(row, hasMetadata ? displayVisibleSql('original.display_metadata') : '') : ''
  const steer = (row: string): string => sidecarSteerSql(available, row)
  const steerLast = available.has('display_kind') ? `CASE WHEN candidate.display_kind = 'steer' THEN instr(COALESCE(candidate.content, ''), '${STEER_MARKER_LEAD}') = 0 ELSE 0 END, ` : ''
  const page = db.prepare(`WITH page AS (SELECT display_order, ${steer('messages')} AS steer, MIN(id) AS first FROM messages WHERE session_id = ? AND ${DISPLAY_ACTIVE_SQL}${visible}${notACopy('messages')} GROUP BY display_order, steer)
    SELECT ${selected.map((c) => `chosen.${c}`).join(', ')}, chosen.session_id FROM page JOIN messages AS chosen ON chosen.id = (
      SELECT candidate.id FROM messages AS candidate WHERE candidate.session_id = ? AND candidate.display_order = page.display_order AND ${steer('candidate')} IS page.steer
        AND (candidate.active = 1 OR candidate.compacted = 1)${visible}${notACopy('candidate')} ORDER BY ${steerLast}candidate.active DESC, candidate.id DESC LIMIT 1)
    ORDER BY page.display_order ASC, page.first ASC`)
  return chain.flatMap((segment) => page.all(segment, segment) as Dict[])
}

export function stateDbSessionMessages(dbPath: string, sid: string, opts: { stitch?: boolean } = {}): Dict[] {
  return stateDbSessionRead(dbPath, sid, opts).rows
}

/**
 * `stateDbSessionMessages`, whether the read succeeded (`ok`), and whether its `messages` table has an `id` column
 * (TAL-493: an empty id-capable read is a baseline of 0; a missing database or a failed read says nothing).
 */
export function stateDbSessionRead(dbPath: string, sid: string, opts: { stitch?: boolean; lineage?: string[] | null; display?: boolean } = {}): StateDbRead {
  return readStateDbSession(dbPath, sid, opts)
}

/** What a turn's settlement reads: the transcript, the compression lineage now, and, when that moved, the transcript it names. */
export interface StateDbSettlementRead extends StateDbRead { lineage: string[]; rotated: StateDbRead | null }

/**
 * A settlement's reads in one request: the transcript under `recorded` (the session's `state_db_lineage`), the lineage
 * the Agent's compression rotations give it now, and, when that differs from `recorded`, the transcript under it.
 */
export function stateDbSettlementRead(dbPath: string, sid: string, recorded: string[] | null): StateDbSettlementRead {
  const read = stateDbSessionRead(dbPath, sid, { stitch: false, lineage: recorded?.[0] === sid ? recorded : null })
  const lineage = stateDbCompressionLineage(dbPath, sid)
  const moved = JSON.stringify(lineage) !== JSON.stringify(recorded ?? [sid])
  return { ...read, lineage, rotated: moved ? stateDbSessionRead(dbPath, sid, { stitch: false, lineage: lineage.length > 1 && lineage[0] === sid ? lineage : null }) : null }
}

// ── session recovery (TAL-259, off-thread since TAL-1745) ─────────────────

/** Python `STATE_DB_RECOVERY_BUSY_TIMEOUT_MS`: a recovery scan waits out a writer rather than read a lock as "nothing missing". */
const STATE_DB_RECOVERY_BUSY_TIMEOUT_MS = 5000
export const RECOVERY_WORKTREE_FIELDS = ['worktree_path', 'worktree_branch', 'worktree_repo_root', 'worktree_created_at'] as const

/** A WebUI-origin `sessions` row with its transcript's length. */
export interface StateDbRecoveryRow extends Dict { id: string; count: number }
/** `ids` is null when the db is missing or older (fail-open); `unreadable` when it exists but could not be read. */
export interface StateDbRecoveryScan { ids: string[] | null; rows: StateDbRecoveryRow[]; unreadable: boolean }

/** Python `_read_state_db_missing_sidecar_rows` without the transcripts: every session id, and each WebUI row's counts. */
function stateDbRecoveryCounts(dbPath: string): StateDbRecoveryScan {
  const absent: StateDbRecoveryScan = { ids: null, rows: [], unreadable: false }
  if (!existsSync(dbPath)) return absent
  return withStateDb(dbPath, () => ({ ...absent, unreadable: true }), (db) => {
    const cols = tableColumns(db, 'sessions')
    if (!cols.has('id')) return absent
    const ids = (db.prepare('SELECT id FROM sessions').all() as Dict[]).map((r) => str(r.id))
    if (!cols.has('source')) return { ids, rows: [], unreadable: false }
    const opt = (name: string, fallback = 'NULL'): string => (cols.has(name) ? name : `${fallback} AS ${name}`)
    const select = ['id', opt('title'), opt('model'), opt('started_at', '0'), opt('parent_session_id'), opt('workspace'), ...RECOVERY_WORKTREE_FIELDS.map((f) => opt(f))]
    const order = cols.has('started_at') ? 'COALESCE(started_at, 0) DESC' : 'rowid'
    const rows = db.prepare(`SELECT ${select.join(', ')} FROM sessions WHERE source = 'webui' ORDER BY ${order}`).all() as Dict[]
    const msgCols = tableColumns(db, 'messages')
    const counts = new Map<string, number>()
    if (['session_id', 'role', 'content'].every((c) => msgCols.has(c))) {
      for (const r of db.prepare("SELECT session_id, COUNT(*) AS count FROM messages WHERE session_id IN (SELECT TRIM(id) FROM sessions WHERE source = 'webui') GROUP BY session_id").all() as Dict[]) counts.set(str(r.session_id), Number(r.count))
    }
    return { ids, rows: rows.map((row) => { const id = str(row.id).trim(); return { ...row, id, count: counts.get(id) ?? 0 } }), unreadable: false }
  }, STATE_DB_RECOVERY_BUSY_TIMEOUT_MS)
}

/** The transcript a recovered sidecar is built from (Python `_state_db_row_to_sidecar`), or null when unreadable. */
function stateDbRecoveryTranscript(dbPath: string, sid: string): Dict[] | null {
  if (!existsSync(dbPath)) return null
  return withStateDb(dbPath, () => null, (db) => {
    const cols = tableColumns(db, 'messages')
    if (!['session_id', 'role', 'content'].every((c) => cols.has(c))) return []
    const order = cols.has('timestamp') && cols.has('id') ? 'timestamp, id' : 'rowid'
    const rows = db.prepare(`SELECT role, content, ${cols.has('timestamp') ? 'timestamp' : 'NULL AS timestamp'}, rowid AS row_id, ${cols.has('message_uid') ? 'message_uid' : 'NULL AS message_uid'} FROM messages WHERE session_id = ? ORDER BY ${order}`).all(sid) as Dict[]
    return rows.map((m) => ({ role: m.role, content: m.content || '', ...(m.timestamp !== null ? { timestamp: m.timestamp } : {}), message_id: agentMessageId(m) }))
  }, STATE_DB_RECOVERY_BUSY_TIMEOUT_MS)
}

/** The same snapshot and provenance projection, restricted to physical rows past the seen marker. */
export function stateDbSessionTailRead(dbPath: string, sid: string, afterId: number, opts: { lineage?: string[] | null; unidentified?: readonly ReadonlyMap<string, number>[] } = {}): StateDbRead & { anchor?: Dict; requiresFullRead?: boolean } {
  return readStateDbSession(dbPath, sid, { ...opts, stitch: false, afterId })
}

/** The sessions whose rows make up `id`'s transcript, in order, and the validated local lineage that names them. */
function transcriptChain(db: DatabaseSync, id: string, opts: { stitch?: boolean; lineage?: string[] | null }): { local: LocalLineage | undefined; chain: string[] } {
  // TAL-529: an explicit lineage (the session and its compression continuations) replaces the parent walk.
  const local = localLineages(db, id).get(id)
  const chain = local ? (opts.stitch === false ? [local.ids.at(-1) ?? id] : [...local.context]) : opts.lineage?.length ? [...opts.lineage] : [id]
  if (!local && !opts.lineage?.length && (opts.stitch ?? true)) {
    const sessionCols = tableColumns(db, 'sessions')
    if (['parent_session_id', 'end_reason', 'started_at', 'source'].every((c) => sessionCols.has(c))) {
      const extra = ['model_config', 'session_source', 'created_source'].map((c) => sessionCols.has(c) ? c : `NULL AS ${c}`).join(', ')
      const select = db.prepare(`SELECT id, source, started_at, parent_session_id, ended_at, end_reason, ${extra} FROM sessions WHERE id = ?`)
      let current = select.get(id) as Dict | undefined
      const seen = new Set([id])
      for (let hop = 0; hop < COMPRESSION_CHAIN_CAP && current; hop += 1) {
        const parentId = str(current.parent_session_id)
        if (!parentId || seen.has(parentId)) break
        const parent = select.get(parentId) as Dict | undefined
        if (!parent || !isContinuationSession(parent, current)) break
        chain.unshift(parentId)
        seen.add(parentId)
        current = parent
      }
    }
  }
  return { local, chain }
}

/** How many rows the stitched transcript of `stateDbSessionRead` holds and its newest timestamp; `reason` when unreadable. */
export interface StateDbMessageSummary { count: number; last: number | null; reason: string | null }

/**
 * TAL-1249: the stitched transcript's size and recency without loading it, for a metadata-only detail. A missing
 * database or messages table is an empty transcript; a failed read is unknown (`reason`), never empty.
 */
export function stateDbSessionMessageSummary(dbPath: string, sid: string): StateDbMessageSummary {
  const empty: StateDbMessageSummary = { count: 0, last: null, reason: null }
  const id = sid.trim()
  if (!id || !existsSync(dbPath)) return empty
  return withStateDb(dbPath, (error) => ({ ...empty, reason: stateDbReadFailure(error).reason }), (db) => {
    const available = tableColumns(db, 'messages')
    if (!['role', 'content', 'timestamp'].every((c) => available.has(c))) return empty
    const { chain } = transcriptChain(db, id, {})
    const activeClause = available.has('active') ? ' AND (active IS NULL OR active != 0)' : ''
    // A compaction carrier reads as its kept reply plus its summary (`compactionCarrier`).
    const carriers = available.has('_compressed_summary')
      ? "SUM(CASE WHEN _compressed_summary = 1 AND role IN ('user', 'assistant') AND substr(content, 1, ?) = ? AND instr(content, ?) > 0 THEN 1 ELSE 0 END)" : '0'
    const carrierArgs = available.has('_compressed_summary') ? [PRIOR_CONTEXT_HEADER.length + 1, `${PRIOR_CONTEXT_HEADER}\n`, COMPACTION_SUMMARY_DELIMITER] : []
    const row = db.prepare(`SELECT COUNT(*) AS n, ${carriers} AS carriers, MAX(timestamp) AS last FROM messages WHERE session_id IN (${chain.map(() => '?').join(', ')})${activeClause}`)
      .get(...carrierArgs, ...chain) as { n: number; carriers: number | null; last: number | null }
    return { count: row.n + (row.carriers ?? 0), last: row.last, reason: null }
  })
}

function readStateDbSession(dbPath: string, sid: string, opts: { stitch?: boolean; lineage?: string[] | null; display?: boolean; afterId?: number; unidentified?: readonly ReadonlyMap<string, number>[] }): StateDbRead & { anchor?: Dict; requiresFullRead?: boolean } {
  const none: StateDbRead = { rows: [], idCapable: false, ok: false, reason: null, generation: null }
  const id = sid.trim()
  if (!id || !existsSync(dbPath)) return none
  return withStateDb(dbPath, (error) => ({ ...none, reason: stateDbReadFailure(error).reason }), (db) => {
    const available = tableColumns(db, 'messages')
    if (!['role', 'content', 'timestamp'].every((c) => available.has(c))) return { ...none, ok: available.size > 0 }
    const hasId = available.has('id')
    const selected = [hasId ? 'id' : 'rowid AS _rowid', ...(available.has('message_uid') ? ['message_uid'] : []), 'role', 'content', 'timestamp', ...OPTIONAL_MESSAGE_COLUMNS.filter((c) => available.has(c))]
    const { local, chain } = transcriptChain(db, id, opts)
    const activeClause = available.has('active') ? ' AND (active IS NULL OR active != 0)' : ''
    if (opts.afterId !== undefined && !hasId) return { ...none, ok: true }
    const range = opts.afterId === undefined ? '' : ' AND id > ?'
    const rangeArgs = opts.afterId === undefined ? [] : [opts.afterId]
    const order = hasId ? 'id' : 'timestamp'
    const rows = db.prepare(`SELECT ${selected.join(', ')}, session_id FROM messages WHERE session_id IN (${chain.map(() => '?').join(', ')})${activeClause}${range} ORDER BY ${order} ASC`).all(...chain, ...rangeArgs) as Dict[]
    // TAL-825: a display read paints the Agent's display rows; identity passes below treat both projections alike.
    const display = opts.display && opts.afterId === undefined ? displayRows(db, available, selected, chain) : null
    const originals = display ? restatedOriginals(db, available, selected, display) : new Map<unknown, Dict>()
    const read = display ? [...rows, ...display, ...originals.values()] : rows
    const twinOf = new Map<unknown, Dict>()
    // TAL-709: an in-place compaction archives the live rows and re-inserts each as a copy that keeps its role and timestamp
    // (content may be pruned). A copy takes the id of the oldest archived row it copies, so the merge sees a row it has
    // already read instead of a new one. Only a compaction archive (`compacted = 1`) vouches for a changed copy: a rewound
    // row (`compacted = 0`, also the compaction's carried tail) counts only for the same tool call or the same content, so
    // an edit that kept its timestamp stays new. TAL-2619: a carried user row also counts when its text is the same once the
    // server's own decorations are stripped (a prompt carried forward in its model form), or when it is empty (a consumed
    // steer carried forward without its text); an empty user row is never authored text. TAL-2950: a cold-cache prune that
    // cannot name the history rows it was sent copies them without archiving the originals, so the original may be live.
    // TAL-3042: a copy takes its original's message uid too, so it matches the transcript row that kept the original's uid.
    if (hasId && available.has('active')) {
      // One indexed lookup per live row ((session_id, timestamp)): the archive is never loaded, however many
      // compactions it holds. User candidates come back with both texts and are compared here.
      const sameCall = available.has('tool_call_id') ? " AND COALESCE(a.tool_call_id, '') = COALESCE(m.tool_call_id, '')" : ''
      const vouched = [available.has('compacted') ? 'a.compacted = 1' : '', available.has('tool_call_id') ? 'm.tool_call_id IS NOT NULL' : '', 'a.content = m.content'].filter(Boolean).join(' OR ')
      const twinUid = available.has('message_uid') ? 'a.message_uid' : 'NULL'
      // TAL-2947: a sidecar steer row shares its prompt's role, content and timestamp; it copies only its own steer.
      const sameSteer = ` AND ${sidecarSteerSql(available, 'a')} IS ${sidecarSteerSql(available, 'm')}`
      const pairs = db.prepare(`SELECT m.id AS id, a.id AS twin, ${twinUid} AS twin_uid, CASE WHEN ${vouched} THEN 1 ELSE 0 END AS vouched, CASE WHEN m.role = 'user' THEN m.content END AS copy, CASE WHEN m.role = 'user' THEN a.content END AS original FROM messages m JOIN messages a ON a.session_id = m.session_id AND a.role = m.role AND a.timestamp = m.timestamp AND a.id < m.id${sameCall}${sameSteer} WHERE m.session_id IN (${chain.map(() => '?').join(', ')}) AND (m.active IS NULL OR m.active != 0) AND (${vouched} OR m.role = 'user')${opts.afterId === undefined ? '' : ' AND m.id > ?'} ORDER BY a.id`).all(...chain, ...rangeArgs) as Dict[]
      const carriedPrompt = (pair: Dict): boolean => str(pair.copy).trim() === '' || userPromptText(str(pair.copy)) === userPromptText(str(pair.original))
      for (const pair of pairs) if (!twinOf.has(pair.id) && (pair.vouched === 1 || carriedPrompt(pair))) twinOf.set(pair.id, pair)
    }
    let identities: ReturnType<typeof replayIdentities> | undefined
    if (hasId && ['message_uid', 'active', 'compacted'].every((c) => available.has(c))) identities = replayIdentities(db, local?.context ?? chain, read, available)
    // TAL-493: the database file's identity, so a marker taken in a replaced state.db is never applied to its successor.
    const generation = stateDbGeneration(dbPath)
    const project = (row: Dict): Dict[] => {
      const message = projectStateDbMessage(row, hasId)
      const pair = twinOf.get(row.id)
      if (typeof pair?.twin === 'number') message._state_db_row_id = pair.twin
      if (typeof pair?.twin_uid === 'string' && pair.twin_uid) message._state_db_message_uid = pair.twin_uid
      const identity = identities?.get(Number(row.id))
      // A known changed generation overrides even a coincidental legacy timestamp twin.
      if (identity !== undefined) {
        message._state_db_row_id = identity.id
        if (identity.id !== row.id) message._state_db_source_key = identity.sourceKey
        if (identity.changed) message._state_db_authored_change = true
      }
      // The kept reply and summary have independent archive identities; neither can consume the other's copy.
      const carrier = compactionCarrier(row)
      const messages = carrier ? [message, summaryMarker(row, carrier.summary)] : [message]
      if (hasId) for (const m of messages) m._state_db_generation = generation
      else for (const m of messages) m.message_id = agentMessageId({ ...m, row_id: row._rowid })
      return messages
    }
    const summaryMarker = (row: Dict, summary: string): Dict => ({ role: 'assistant', content: summary, timestamp: row.timestamp,
      _context_compression_marker: true, ...(hasId ? { _state_db_row_id: identities?.get(Number(row.id))?.summaryId ?? row.id, _state_db_generation: generation } : {}) })
    // TAL-2818: a display shows a re-stated request as the row the person typed, and a carrier's handoff without it.
    const projectDisplay = (row: Dict): Dict[] => {
      const original = originals.get(row.id)
      if (!original) return project(row)
      const summary = restatement(row)!.summary
      return summary === null ? project(original) : [...project(original), summaryMarker(row, summary)]
    }
    const model = rows.flatMap(project)
    const projected = display ? display.flatMap(projectDisplay) : model
    // TAL-3595: an Agent row's `message_id` is its own identity, so every read and page of it agrees.
    ensureMessageIds(projected)
    if (display) ensureMessageIds(model)
    let anchor: Dict | undefined
    if (opts.afterId !== undefined) {
      anchor = projected.find((m) => m._state_db_row_id === opts.afterId)
      if (!anchor) {
        const row = db.prepare(`SELECT ${selected.join(', ')}, session_id FROM messages WHERE session_id IN (${chain.map(() => '?').join(', ')}) AND id = ?${activeClause} LIMIT 1`).get(...chain, opts.afterId) as Dict | undefined
        if (row) ensureMessageIds([anchor = { ...project(row).at(-1)!, _state_db_generation: generation }])
      }
    }
    let requiresFullRead = false
    if (opts.afterId !== undefined && opts.unidentified) {
      const matches = projected.filter((m) => opts.unidentified!.some((keys) => keys.has(stateDbMessageKey(m))))
      if (matches.length) {
        // Projection can normalize content/timestamps. A bounded role-key superset is conservative copy detection.
        const roles = [...new Set(matches.map((m) => m.role))]
        const covered = db.prepare(`SELECT 1 FROM messages WHERE session_id IN (${chain.map(() => '?').join(', ')}) AND id <= ? AND role IN (SELECT value FROM json_each(?))${activeClause} LIMIT 1`).get(...chain, opts.afterId, JSON.stringify(roles))
        requiresFullRead = Boolean(covered) || available.has('message_uid')
      }
    }
    return { rows: projected, idCapable: hasId, ok: true, reason: null, generation, requiresFullRead, ...(anchor ? { anchor } : {}), ...(display ? { model } : {}) }
  })
}

/**
 * TAL-529: `sid` and each compression continuation the Agent rotated it to, down to the live tip (Python
 * `resolve_live_compression_tip`). The walk stops at the last unambiguous row: no continuation, several, a cycle, or
 * `COMPRESSION_CHAIN_CAP` hops. A missing or unreadable database is `[sid]`.
 */
export function stateDbCompressionLineage(dbPath: string, sid: string): string[] {
  const id = sid.trim()
  const lineage = [id]
  if (!id || !existsSync(dbPath)) return lineage
  return withStateDb(dbPath, () => lineage.slice(0, 1), (db) => {
    const local = localLineages(db, id).get(id)
    if (local) return [...local.ids]
    const sessionCols = tableColumns(db, 'sessions')
    if (!['id', 'parent_session_id', 'end_reason', 'ended_at', 'started_at', 'source'].every((c) => sessionCols.has(c))) return lineage
    const sessionSource = sessionCols.has('session_source') ? 'session_source' : 'NULL AS session_source'
    const extra = ['model_config', 'created_source'].map((c) => sessionCols.has(c) ? c : `NULL AS ${c}`).join(', ')
    const cols = `id, source, ${sessionSource}, started_at, parent_session_id, ended_at, end_reason, ${extra}`
    let current = db.prepare(`SELECT ${cols} FROM sessions WHERE id = ?`).get(id) as Dict | undefined
    const children = db.prepare(`SELECT ${cols} FROM sessions WHERE parent_session_id = ?`)
    for (let hop = 0; hop < COMPRESSION_CHAIN_CAP && current; hop += 1) {
      const parent = current
      const next = (children.all(str(parent.id)) as Dict[]).filter((child) => isContinuationSession(parent, child))
      if (next.length !== 1 || lineage.includes(str(next[0]!.id))) break
      current = next[0]
      lineage.push(str(current!.id))
    }
    return lineage
  })
}

function lineageReportRow(row: Dict, role: 'tip' | 'hidden_segment' | 'child_session'): Dict {
  const ended = row.ended_at ?? null
  return {
    session_id: row.id, role, title: row.title ?? null, source: row.source ?? null, started_at: row.started_at ?? null, updated_at: ended ?? row.started_at ?? null,
    end_reason: row.end_reason ?? null, active: ended === null, archived: false,
  }
}

export const emptyLineageReport = (sid: string): Dict => ({
  mutation: false, found: false, session_id: sid, lineage_key: sid, tip_session_id: sid, total_segments: 0, materialized_segments: 0, segments: [], children: [], manual_review: false,
})

/**
 * Python `read_session_lineage_report`: a read-only report of `sid`'s compression lineage. The walk follows up to
 * `maxHops` continuation parents (the tip first, the root last), then lists each segment's non-continuation children,
 * newest first. A cycle, a hop limit hit, or a continuation off the walked path marks `manual_review`. A missing,
 * unreadable, or too-old database, or an unknown id, answers `found: false`.
 */
export function stateDbLineageReport(dbPath: string, rawSid: string, maxHops = COMPRESSION_CHAIN_CAP): Dict {
  const sid = rawSid.trim()
  if (!sid || !existsSync(dbPath)) return emptyLineageReport(sid)
  return withStateDb(dbPath, () => emptyLineageReport(sid), (db) => {
    const local = localLineages(db, sid).get(sid)
    const cols = tableColumns(db, 'sessions')
    if (!['id', 'parent_session_id', 'end_reason'].every((c) => cols.has(c))) return emptyLineageReport(sid)
    const col = (name: string, fallback = 'NULL'): string => (cols.has(name) ? `s.${name}` : `${fallback} AS ${name}`)
    const select = `SELECT s.id, ${col('source')}, ${col('session_source')}, ${col('title')}, ${col('started_at', '0')}, s.parent_session_id, ${col('ended_at')}, s.end_reason FROM sessions s`
    const byId = db.prepare(`${select} WHERE s.id = ?`)
    const fetch = (id: unknown): Dict | null => (id ? (byId.get(str(id)) as Dict | undefined) ?? null : null)
    const target = fetch(sid)
    if (!target) return emptyLineageReport(sid)
    const segments = local ? [...local.rows].reverse().slice(0, Math.max(1, maxHops)) : [target]
    const seen = new Set(segments.map((row) => str(row.id)))
    let manualReview = local ? local.ids.length > maxHops : true
    for (let hop = 0; !local && hop < maxHops; hop += 1) {
      const current = segments[segments.length - 1]!
      const parentId = str(current.parent_session_id)
      const parent = fetch(parentId)
      if (!parent || seen.has(parentId)) { manualReview = Boolean(parentId && seen.has(parentId)); break }
      if (!isContinuationSession(parent, current)) { manualReview = false; break }
      segments.push(parent)
      seen.add(parentId)
    }
    const segmentIds = segments.map((row) => str(row.id))
    const children = (db.prepare(`${select} WHERE s.parent_session_id IN (${segmentIds.map(() => '?').join(', ')})`).all(...segmentIds) as Dict[])
    const childRows: Dict[] = []
    for (const parent of segments) {
      const own = children.filter((child) => str(child.parent_session_id) === str(parent.id) && !seen.has(str(child.id)))
      own.sort((a, b) => (Number(b.started_at) || 0) - (Number(a.started_at) || 0))
      for (const child of own) {
        // A continuation off the walked path means a branched lineage or an older selected segment: flag it, list nothing.
        if (isContinuationSession(parent, child)) manualReview = true
        else childRows.push(child)
      }
    }
    return {
      mutation: false, found: true, session_id: sid, lineage_key: segments[segments.length - 1]!.id, tip_session_id: segments[0]!.id,
      total_segments: segments.length, materialized_segments: segments.length,
      segments: segments.map((row, idx) => lineageReportRow(row, idx === 0 ? 'tip' : 'hidden_segment')),
      children: childRows.map((row) => lineageReportRow(row, 'child_session')),
      manual_review: manualReview,
    }
  })
}

/** The `sessions` row for `sid` (source and lifecycle columns), or null. */
export function stateDbSessionRow(dbPath: string, sid: string): Dict | null {
  const id = sid.trim()
  if (!id || !existsSync(dbPath)) return null
  return withStateDb(dbPath, () => null, (db) => {
    const cols = tableColumns(db, 'sessions')
    const wanted = ['id', 'source', 'title', 'model', 'cwd', 'started_at', 'last_activity_at', 'ended_at', 'parent_session_id', 'end_reason', 'model_config', 'created_source'].filter((c) => cols.has(c))
    if (!wanted.includes('id')) return null
    const row = db.prepare(`SELECT ${wanted.join(', ')} FROM sessions WHERE id = ?`).get(id) as Dict | undefined
    // A subagent-created row reads as a subagent whatever `source` the peer stamp gave it (TAL-3234).
    return row ? { ...row, ...(isDelegateChildRow(row) ? { source: 'subagent' } : {}) } : null
  })
}

/**
 * TAL-550 (Python `_handle_insights`): usage of the non-Web sessions active since `cutoff`, shaped like session index
 * entries. Activity is the latest of start, `last_activity_at`, and last message (excluding `ended_at` so background
 * closes do not pull idle sessions into recent windows), so a long-lived gateway session still counts.
 * `webui` rows mirror index sessions and are skipped; a missing column reads as empty and a missing or unreadable
 * state.db answers no rows.
 */
export function insightsSessionRows(dbPath: string, cutoff: number): Dict[] {
  if (!existsSync(dbPath)) return []
  return withStateDb(dbPath, () => [], (db) => {
    const cols = tableColumns(db, 'sessions')
    if (!cols.has('id') || !cols.has('started_at')) return []
    const col = (name: string): string => (cols.has(name) ? `s.${name}` : 'NULL')
    const messageCols = tableColumns(db, 'messages')
    const hasMessages = messageCols.has('session_id') && messageCols.has('timestamp')
    const indexed = hasMessages && tableIndexes(db, 'messages').has('idx_messages_session')
    // Without the index a per-session lookup scans messages once per session; one grouped scan replaces it.
    const lastMessage = !hasMessages ? 'NULL' : indexed ? lastMessageTimestamp(indexed) : 'lm.last_message_at'
    const messageCte = hasMessages && !indexed ? 'latest_messages AS MATERIALIZED (SELECT session_id, MAX(timestamp) AS last_message_at FROM messages GROUP BY session_id)' : ''
    const join = messageCte ? 'LEFT JOIN latest_messages lm ON lm.session_id = s.id' : ''
    const source = cols.has('source') ? "LOWER(COALESCE(s.source, '')) != 'webui'" : '1'
    const activityIndexed = cols.has('last_activity_at') && tableIndexes(db, 'sessions').has('idx_sessions_effective_activity')
    const activity = freshestActivity(col('last_activity_at'), lastMessage)
    // The heartbeat can lag a message or start time; union their candidates before the exact activity check.
    const candidates = activityIndexed ? [
      'SELECT s.id FROM sessions s INDEXED BY idx_sessions_effective_activity WHERE COALESCE(s.last_activity_at, s.started_at) >= ?',
      'SELECT id FROM sessions WHERE started_at >= ?',
      ...(hasMessages ? [indexed ? 'SELECT DISTINCT session_id AS id FROM messages WHERE timestamp >= ?' : 'SELECT session_id AS id FROM latest_messages WHERE last_message_at >= ?'] : []),
    ] : []
    const ctes = [messageCte, ...(activityIndexed ? [`candidates AS MATERIALIZED (SELECT DISTINCT id FROM (${candidates.join(' UNION ALL ')}))`] : [])].filter(Boolean)
    const withClause = ctes.length ? `WITH ${ctes.join(', ')} ` : ''
    // CROSS JOIN keeps the candidate IDs ahead of the expensive per-session freshness projection.
    const from = activityIndexed ? 'candidates c CROSS JOIN sessions s ON s.id = c.id' : 'sessions s'
    const ordering = activityIndexed ? ' ORDER BY COALESCE(s.last_activity_at, s.started_at) DESC' : ''
    const rows = db.prepare(`${withClause}SELECT * FROM (SELECT s.id AS id, ${col('model')} AS model, ${col('message_count')} AS message_count, ${col('input_tokens')} AS input_tokens,
      ${col('output_tokens')} AS output_tokens, ${col('cache_read_tokens')} AS cache_read_tokens, ${col('cache_write_tokens')} AS cache_write_tokens, ${col('estimated_cost_usd')} AS estimated_cost_usd, s.started_at AS started_at,
      ${activity} AS last_activity
      FROM ${from} ${join} WHERE ${source}${ordering}) WHERE last_activity >= ?`).all(...Array<number>(candidates.length + 1).fill(cutoff)) as Dict[]
    // The Agent stores uncached input apart from cache reads and writes; Insights counts the whole prompt as a Talaria chat does.
    return rows.map((r) => ({
      session_id: str(r.id), model: r.model, message_count: r.message_count, input_tokens: [r.input_tokens, r.cache_read_tokens, r.cache_write_tokens].reduce<number>((n, v) => n + (Number(v) || 0), 0), output_tokens: r.output_tokens,
      cache_read_tokens: r.cache_read_tokens, estimated_cost: r.estimated_cost_usd, created_at: r.started_at, updated_at: r.last_activity,
    }))
  })
}

/** A state.db `timestamp` in unix seconds: a number, or an ISO-8601 string (Python `fromisoformat`); null when unreadable. */
export function stateDbTimestampSeconds(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value.trim())
  return Number.isFinite(ms) ? ms / 1000 : null
}

/** Python `CONVERSATION_ROUND_THRESHOLD`: the handoff dock is offered from this many rounds. */
export const CONVERSATION_ROUND_THRESHOLD = 10

/**
 * Python `count_conversation_rounds` (TAL-258): a round is a user message answered by the assistant; consecutive user
 * messages merge into one. With `since`, only rows stamped after it count (an unreadable stamp still counts). A missing
 * or unreadable database is 0.
 */
export function countConversationRounds(dbPath: string, sid: string, since: number | null = null): number {
  if (!existsSync(dbPath)) return 0
  const rows = withStateDb<Dict[] | null>(dbPath, () => null, (db) => db.prepare('SELECT role, timestamp FROM messages WHERE session_id = ? ORDER BY timestamp ASC').all(sid))
  if (!rows) return 0
  let rounds = 0
  let seenUser = false
  let answered = false
  for (const row of rows) {
    if (since !== null) {
      const ts = stateDbTimestampSeconds(row.timestamp)
      if (ts !== null && ts <= since) continue
    }
    const role = lower(row.role)
    if (role === 'user') {
      if (seenUser && answered) { rounds += 1; answered = false }
      seenUser = true
    } else if (role === 'assistant' && seenUser) {
      answered = true
    }
  }
  return seenUser && answered ? rounds + 1 : rounds
}

/** The content of the session's newest row when that row is a `tool` row (the handoff marker's tail dedupe, TAL-258); else null. */
export function stateDbTailToolContent(dbPath: string, sid: string): string | null {
  if (!existsSync(dbPath)) return null
  return withStateDb(dbPath, () => null, (db) => {
    const row = db.prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY rowid DESC LIMIT 1').get(sid) as Dict | undefined
    const content = row?.role === 'tool' ? decodeStateDbContent(row.content) : null
    return typeof content === 'string' ? content : null
  })
}
