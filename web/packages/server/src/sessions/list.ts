/**
 * The sidebar list (Python `all_sessions`, `_build_session_list_cache_payload`,
 * `_session_list_payload_to_response`) built from the sidebar index, resident
 * sessions, and sidecar metadata refreshes. CLI / messaging rows from
 * state.db are not merged yet (P7 pending); the shape and every filter that
 * does not depend on them are kept so that layer slots in unchanged.
 */
import { oneLine, str } from '../util.js'
import { createHash } from 'node:crypto'
import { redactedRunStatus, redactText } from '../redact.js'
import { CONTEXT_USAGE_FIELDS, Session, contextUsage, sharePath, stripSidebarHeavyMetadata } from './session.js'
import type { SessionStore } from './store.js'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { AGENT_STORAGE_OK, CANONICAL_READ_ONLY_REASON, OWNERSHIP_UNAVAILABLE_REASON, isCliSessionRow, isCliSessionRowVisible, LIST_CLI_ROW_RULES, normalizeAgentSessionSource, type StateDbSessionSource } from './state-db.js'
import { customSourceId, isBuiltinSidebarSourceId, MESSAGING_SOURCES, sourceKind, type SourceKind } from './source-kind.js'
import { BUILTIN_SIDEBAR_SOURCE_BY_ID, BUILTIN_SIDEBAR_SOURCES } from '../settings.js'
import { CUSTOM_SIDEBAR_SOURCE_ID_RE, type AgentStorage, type CustomSidebarSourceId, type OutsideSourceSettingKey, type RunStatus, type SidebarGroup, type SidebarGroupKind, type SidebarSourceDisplayMode, type SidebarSourceId } from '@maudecode/talaria-web-contracts'
import { labelForModel } from '../providers/catalog.js'

export type Row = Record<string, unknown>
const num = (v: unknown): number => { const n = Number(v ?? 0); return Number.isFinite(n) && n > 0 ? n : 0 }
import { sanitizeSessionRow } from './storage/row.js'
export { sanitizeSessionRow } from './storage/row.js'

export function sessionSortTimestamp(row: Row): number {
  return num(row.last_message_at) || num(row.updated_at) || num(row.created_at)
}

const isActiveRow = (r: Row): boolean => Boolean(r.is_streaming || r.has_pending_user_message || r.pending_user_message)

/** TAL-306: the canonical list order clients keep as-is: pinned, then active, then newest `sort_ts`, then session id. */
export function compareSessionRows(a: Row, b: Row): number {
  const [ia, ib] = [str(a.session_id), str(b.session_id)]
  return Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || Number(isActiveRow(b)) - Number(isActiveRow(a))
    || sessionSortTimestamp(b) - sessionSortTimestamp(a) || (ia < ib ? -1 : ia > ib ? 1 : 0)
}

export function sidebarMessageCount(row: Row): number {
  for (const key of ['message_count', 'actual_message_count']) {
    const value = Math.trunc(Number(row[key] ?? 0)) || 0
    if (value > 0) return value
  }
  return 0
}

export function isIntentionallyBackground(row: Row): boolean {
  const kind = sourceKind(row)
  return kind === 'cron' || kind === 'webhook' || kind === 'kanban'
}

/** The rows `allSessions` leaves out: background runs (the list adds them back by their switch) and superseded snapshots. */
export function hideFromDefaultSidebar(row: Row): boolean {
  if (isIntentionallyBackground(row)) return true
  if (row.pre_compression_snapshot) return !row._show_pre_compression_snapshot
  return false
}

function hasLiveState(row: Row): boolean {
  return Boolean(row.active_stream_id || row.has_pending_user_message || row.pending_user_message)
}

export function lineageRootId(row: Row, byId: Map<string, Row>): string {
  const sid = str(row.session_id)
  const explicit = str(row._lineage_root_id).trim()
  if (explicit) return explicit
  if (str(row.relationship_type).trim().toLowerCase() === 'child_session') return sid
  let root = sid
  let parent = str(row.parent_session_id)
  if (str(row.session_source).trim().toLowerCase() === 'fork') return root
  const seen = new Set([sid])
  while (parent && !seen.has(parent) && byId.has(parent)) {
    root = parent
    seen.add(root)
    parent = str(byId.get(root)?.parent_session_id)
  }
  return root
}

/** Background runs filed in a project with messages; the list shows them while their source's switch is on (TAL-2159). */
function includeProjectBackground(candidates: Row[], visible: Row[]): Row[] {
  const visibleIds = new Set(visible.map((r) => str(r.session_id)).filter(Boolean))
  const out = [...visible]
  for (const row of candidates) {
    const sid = str(row.session_id)
    if (!sid || visibleIds.has(sid) || !isIntentionallyBackground(row) || !row.project_id || sidebarMessageCount(row) <= 0) continue
    out.push(row)
  }
  return out
}

function preserveMessagefulDiscoverability(candidates: Row[], visible: Row[]): Row[] {
  const byId = new Map(candidates.filter((r) => r.session_id).map((r) => [str(r.session_id), r]))
  const coveredRoots = new Set(visible.filter((r) => sidebarMessageCount(r) > 0).map((r) => lineageRootId(r, byId)))
  const visibleIds = new Set(visible.map((r) => str(r.session_id)).filter(Boolean))
  const rescue = new Map<string, Row>()
  for (const row of candidates) {
    const sid = str(row.session_id)
    if (!sid || visibleIds.has(sid) || sidebarMessageCount(row) <= 0 || isIntentionallyBackground(row)) continue
    const root = lineageRootId(row, byId)
    if (coveredRoots.has(root)) continue
    const current = rescue.get(root)
    const better = !current || sidebarMessageCount(row) > sidebarMessageCount(current) || (sidebarMessageCount(row) === sidebarMessageCount(current) && sessionSortTimestamp(row) > sessionSortTimestamp(current))
    if (better) rescue.set(root, { ...row, discoverability_warning: 'rescued_messageful_hidden_session' })
  }
  if (!rescue.size) return visible
  return [...visible, ...rescue.values()]
}

function preferFullerSnapshots(rows: Row[]): Row[] {
  const byId = new Map(rows.filter((r) => r.session_id).map((r) => [str(r.session_id), r]))
  const groups = new Map<string, Row[]>()
  for (const row of rows) {
    if (sourceKind(row) === 'cron') continue
    const root = lineageRootId(row, byId)
    const group = groups.get(root) ?? []
    group.push(row)
    groups.set(root, group)
  }
  const show = new Set<string>()
  const hide = new Set<string>()
  for (const group of groups.values()) {
    const visible = group.filter((r) => !r.pre_compression_snapshot)
    const snapshots = group.filter((r) => Boolean(r.pre_compression_snapshot))
    if (!visible.length || !snapshots.length || visible.some(hasLiveState)) continue
    const bestVisibleCount = Math.max(...visible.map(sidebarMessageCount))
    const bestSnapshot = snapshots.reduce((a, b) => (sidebarMessageCount(b) > sidebarMessageCount(a) || (sidebarMessageCount(b) === sidebarMessageCount(a) && sessionSortTimestamp(b) > sessionSortTimestamp(a)) ? b : a))
    if (sidebarMessageCount(bestSnapshot) <= bestVisibleCount) continue
    const newestVisibleTs = Math.max(...visible.map(sessionSortTimestamp))
    const snapshotId = str(bestSnapshot.session_id)
    if (!snapshotId) continue
    show.add(snapshotId)
    if (newestVisibleTs > sessionSortTimestamp(bestSnapshot)) continue
    if (visible.filter((r) => sidebarMessageCount(r) > 0).length > 1) continue
    for (const r of visible) if (r.session_id) hide.add(str(r.session_id))
  }
  if (!show.size && !hide.size) return rows
  const out: Row[] = []
  for (const row of rows) {
    const sid = str(row.session_id)
    if (hide.has(sid)) continue
    out.push(show.has(sid) ? { ...row, _show_pre_compression_snapshot: true } : row)
  }
  return out
}

function looksLikeStaleZeroMessageRow(row: Row): boolean {
  return Math.trunc(Number(row.message_count ?? 0)) === 0 && Math.trunc(Number(row.user_message_count ?? 0)) > 0
}

function isEmptyUntitledDraft(row: Row): boolean {
  return str(row.title || 'Untitled') === 'Untitled' && Math.trunc(Number(row.message_count ?? 0)) === 0 && !row.active_stream_id && !row.has_pending_user_message && !row.worktree_path
}

export interface AllSessionsOptions { sidebarMetadataOnly?: boolean }

/** Python `all_sessions` without the state.db lineage overlay. */
export async function allSessions(store: SessionStore, opts: AllSessionsOptions = {}): Promise<Row[]> {
  const activeStreamIds = store.deps.activeStreamIds()
  // Only reuse this read's validated objects; replacements still need validation.
  const sanitizedRows = new WeakSet<Row>()
  const finish = (result: Row[]): Row[] => {
    result = result.flatMap((row) => { const clean = sanitizedRows.has(row) ? row : sanitizeSessionRow(row, store); return clean ? [clean] : [] })
    result = preferFullerSnapshots(result)
    const candidates = result
    const visible = candidates.filter((r) => !hideFromDefaultSidebar(r))
    let rows = preserveMessagefulDiscoverability(candidates, visible)
    rows = includeProjectBackground(candidates, rows)
    for (const r of rows) {
      Reflect.deleteProperty(r, '_show_pre_compression_snapshot')
      if (!r.profile) r.profile = 'default'
      // An index row written before TAL-299 lacks the ring's figures; its persisted inputs still give them.
      // ponytail: no model-catalog window fallback here (detail has one); a session gains `context_length` on its first turn.
      Object.assign(r, contextUsage(r))
      // The sidebar drops the token; an index row written before TAL-563 lacks the URL it implies.
      r.share_url ??= sharePath(r.share_token)
      if (opts.sidebarMetadataOnly) stripSidebarHeavyMetadata(r)
    }
    return rows.sort(compareSessionRows)
  }
  try {
    let entries: Row[]
    try { entries = await store.readIndexEntries() }
    catch {
      try { await store.writeIndex() } catch { /* retry the index before falling back to the scan */ }
      entries = await store.readIndexEntries()
    }
    let index = entries.flatMap((row) => {
      const clean = sanitizeSessionRow(row, store, 'index')
      if (clean) sanitizedRows.add(clean)
      return clean ? [clean] : []
    })
    const inMemory = new Set(store.sessions.keys())
    const persisted = (await store.backend.ids())
    if (!index.length && (await store.hasPersistedSessionFiles())) throw new Error('empty session index while session files exist')
    index = index.filter((r) => inMemory.has(str(r.session_id)) || persisted.has(str(r.session_id)))
    if (!index.length && (await store.hasPersistedSessionFiles())) throw new Error('session index has no live rows while session files exist')
    const backfilled: Session[] = []
    index = await Promise.all(index.map(async (r) => {
      if ('last_message_at' in r) return r
      const full = (await store.load(str(r.session_id)))
      if (!full) return r
      backfilled.push(full)
      return full.compact({ sidebarMetadataOnly: opts.sidebarMetadataOnly ?? false })
    }))
    if (backfilled.length) { try { (await store.writeIndex(backfilled)) } catch { /* ignore */ } }
    for (const r of index) r.is_streaming = Boolean(r.active_stream_id && activeStreamIds.has(str(r.active_stream_id)))
    const indexMap = new Map(index.map((r) => [str(r.session_id), r]))
    for (const s of store.sessions.values()) indexMap.set(s.session_id, s.compact({ includeRuntime: true, activeStreamIds, sidebarMetadataOnly: opts.sidebarMetadataOnly ?? false }))
    const missing = [...persisted].filter((sid) => !indexMap.has(sid)).sort()
    const recovered: Session[] = []
    for (const sid of missing) {
      const sidecar = (await store.loadMetadataOnly(sid))
      if (!sidecar) continue
      indexMap.set(sidecar.session_id, sidecar.compact({ includeRuntime: true, activeStreamIds, sidebarMetadataOnly: opts.sidebarMetadataOnly ?? false }))
      recovered.push(sidecar)
    }
    if (recovered.length) { try { (await store.writeIndex(recovered)) } catch { /* ignore */ } }
    const indexCounts = (await store.indexMessageCounts(index))
    const refreshed = (await refreshIndexRowsFromSidecarMetadata(store, [...indexMap.values()], indexCounts, activeStreamIds))
    let result = refreshed.filter((r) => r.session_id)
    result = result.filter((r) => !isEmptyUntitledDraft(r))
    return finish(result)
  } catch {
    /* fall back to the full scan */
  }
  const out = (await store.scanAll())
  for (const s of store.sessions.values()) if (!out.some((x) => x.session_id === s.session_id)) out.push(s)
  const rows = out
    .filter((s) => !(s.title === 'Untitled' && s.messages.length === 0 && !s.active_stream_id && !s.hasPendingPrompt && !s.worktree_path))
    .map((s) => s.compact({ includeRuntime: true, activeStreamIds, sidebarMetadataOnly: opts.sidebarMetadataOnly ?? false }))
  return finish(rows)
}

async function sidecarMtimeAfterIndexTimestamp(store: SessionStore, row: Row): Promise<boolean> {
  const sid = str(row.session_id)
  if (!sid) return false
  // A backend revision is opaque; refresh legacy rows whenever persisted data exists.
  return await store.backend.revision(sid) !== null
}

async function rowMayNeedSidecarRefresh(store: SessionStore, row: Row, staleSnapshotIds: Set<string>): Promise<boolean> {
  if (hasLiveState(row)) return true
  const sid = str(row.session_id)
  if (!row.pre_compression_snapshot) {
    if (str(row.session_source).trim().toLowerCase() === 'fork') return false
    if (row.message_count === null || row.message_count === undefined || row.last_message_at === null || row.last_message_at === undefined) return true
    const lineageShaped = Boolean(row.parent_session_id || row._lineage_root_id || row._compression_segment_count)
    const needsMtime = Boolean(sid) && (looksLikeStaleZeroMessageRow(row) || (lineageShaped && (row.user_message_count === null || row.user_message_count === undefined)))
    return needsMtime && await sidecarMtimeAfterIndexTimestamp(store, row)
  }
  if (sid && looksLikeStaleZeroMessageRow(row) && str(row.session_source).trim().toLowerCase() !== 'fork' && await sidecarMtimeAfterIndexTimestamp(store, row)) return true
  if (row.message_count === null || row.message_count === undefined || row.last_message_at === null || row.last_message_at === undefined) return true
  return Boolean(sid) && staleSnapshotIds.has(sid)
}

async function staleSnapshotRefreshIds(store: SessionStore, rows: Row[]): Promise<Set<string>> {
  const byId = new Map(rows.filter((r) => r.session_id).map((r) => [str(r.session_id), r]))
  const groups = new Map<string, Row[]>()
  for (const row of rows) {
    if (sourceKind(row) === 'cron') continue
    const root = lineageRootId(row, byId)
    groups.set(root, [...(groups.get(root) ?? []), row])
  }
  const ids = new Set<string>()
  for (const group of groups.values()) {
    const visible = group.filter((r) => !r.pre_compression_snapshot)
    const snapshots = group.filter((r) => Boolean(r.pre_compression_snapshot))
    if (!visible.length || !snapshots.length || visible.some(hasLiveState)) continue
    const bestVisible = Math.max(...visible.map(sidebarMessageCount))
    for (const snapshot of snapshots) {
      const sid = str(snapshot.session_id)
      if (!sid || sidebarMessageCount(snapshot) > bestVisible) continue
      if (snapshot.user_message_count !== null && snapshot.user_message_count !== undefined && Math.trunc(Number(snapshot.message_count ?? 0)) > 0 && snapshot.last_message_at !== null && snapshot.last_message_at !== undefined) continue
      if (await sidecarMtimeAfterIndexTimestamp(store, snapshot)) ids.add(sid)
    }
  }
  return ids
}

const REFRESH_KEYS = ['message_count', 'updated_at', 'last_message_at', 'title', 'workspace', 'model', 'model_provider', 'created_at', 'pinned', 'archived', 'project_id', 'profile', 'pre_compression_snapshot', 'parent_session_id', 'source_tag', 'raw_source', 'session_source', 'source_label', 'active_stream_id', 'has_pending_user_message', 'pending_user_message', 'pending_started_at']

async function refreshIndexRowsFromSidecarMetadata(store: SessionStore, rows: Row[], indexCounts: Map<string, number>, activeStreamIds: Set<string>): Promise<Row[]> {
  const stale = await staleSnapshotRefreshIds(store, rows)
  const out: Row[] = []
  for (const row of rows) {
    const sid = str(row.session_id)
    if (!await rowMayNeedSidecarRefresh(store, row, stale) || !sid) { out.push(row); continue }
    const sidecar = (await store.loadMetadataOnly(sid, { indexMessageCounts: indexCounts }))
    if (!sidecar) { out.push(row); continue }
    const compact = sidecar.compact({ includeRuntime: true, activeStreamIds })
    const refreshed = { ...row }
    for (const key of REFRESH_KEYS) if (compact[key] !== null && compact[key] !== undefined) refreshed[key] = compact[key]
    refreshed.message_count = Math.max(Math.trunc(Number(row.message_count ?? 0)) || 0, Math.trunc(Number(compact.message_count ?? 0)) || 0)
    if (sessionSortTimestamp(compact) > sessionSortTimestamp(row)) {
      refreshed.updated_at = compact.updated_at ?? refreshed.updated_at
      refreshed.last_message_at = compact.last_message_at ?? refreshed.last_message_at
    }
    out.push(refreshed)
  }
  return out
}

// ── /api/sessions payload ─────────────────────────────────────────────────

export const SIDEBAR_SESSION_RESPONSE_FIELDS = new Set([
  'session_id', 'title', 'display_title', '_state_db_title', 'workspace', 'model', 'model_provider', 'message_count', 'user_message_count', 'created_at', 'updated_at',
  'last_message_at', 'pinned', 'archived', 'project_id', 'profile', 'input_tokens', 'output_tokens', 'estimated_cost', 'cache_read_tokens', 'cache_write_tokens',
  'cache_hit_percent', 'personality', 'context_length', 'config_context_length', ...CONTEXT_USAGE_FIELDS, 'source_tag', 'raw_source', 'session_source', 'source_label',
  'is_cli_session', 'is_messaging_session', 'is_streaming', 'cron_running', 'active_stream_id', 'has_pending_user_message', 'pending_started_at',
  'worktree_path', 'worktree_branch', 'parent_session_id', 'parent_title', 'parent_source', 'relationship_type', 'pre_compression_snapshot', '_lineage_root_id',
  '_lineage_tip_id', '_compression_segment_count', '_lineage_collapsed_count', '_parent_lineage_root_id', '_parent_lineage_tip_id', '_cross_surface_child_session',
  'match_type', 'match_preview', 'read_only', 'read_only_reason', 'can_branch', 'can_pin', 'can_archive', 'can_delete', 'can_rename', 'can_move', 'can_duplicate', 'can_share', 'gateway_routing', 'share_url',
  'execution_mode', 'sidebar_parent_session_id', 'sidebar_children', 'sidebar_source', 'visibility_setting', 'source_display_id',
])

/**
 * TAL-1151, TAL-2478: the nesting `rows` show, in their order. A row keeps its `sidebar_parent_session_id` only while
 * that parent is in `rows` too, and each row lists the rows nested under it as `sidebar_children`.
 */
export function withSidebarChildren(rows: Row[]): Row[] {
  const ids = new Set(rows.map((r) => str(r.session_id)))
  const children = new Map<string, string[]>()
  const pruned = rows.map((r) => {
    const parent = str(r.sidebar_parent_session_id)
    if (!parent) return r
    if (!ids.has(parent)) return { ...r, sidebar_parent_session_id: null }
    const nested = children.get(parent)
    if (nested) nested.push(str(r.session_id))
    else children.set(parent, [str(r.session_id)])
    return r
  })
  return pruned.map((r) => ({ ...r, sidebar_children: children.get(str(r.session_id)) ?? [] }))
}

function isCliSessionForSettings(row: Row): boolean {
  // TAL-310: never count or filter as CLI a row the wire files under another kind.
  const kind = sourceKind(row)
  if (kind !== 'cli' && kind !== 'claude_code') return false
  if (isCliSessionRow(row, LIST_CLI_ROW_RULES)) return true
  if (!row.is_cli_session) return false
  const source = str(row.source).trim().toLowerCase()
  if (MESSAGING_SOURCES.has(source) || source === 'messaging') return false
  const title = str(row.title).trim().toLowerCase()
  return ['', 'untitled', 'cli', 'cli session'].includes(title) || (title.endsWith(' session') && (!source || source === 'cli'))
}

/**
 * TAL-2202: how far a listing reaches past the request's profile. `all` lists other profiles' rows; `counted` only counts
 * them (`other_profile_count`, which offers "All profiles"); `none` does neither (isolated mode, or a non-owner).
 */
export type ProfileReach = 'all' | 'counted' | 'none'

export interface ListParams {
  activeProfile: string
  allProfiles: boolean
  /** Whether `other_profile_count` counts the rows other profiles hold. */
  countOtherProfiles: boolean
  includeArchived: boolean
  /** TAL-2649: only the archived rows of the `includeArchived` listing (the iOS Archived Chats screen). */
  archivedOnly?: boolean
  visibleOnly: boolean
  showCliSessions: boolean
  showClaudeCodeSessions: boolean
  showMessagingSessions: boolean
  showPreviousMessagingSessions: boolean
  showCronSessions: boolean
  showWebhookSessions: boolean
  showKanbanSessions: boolean
  /** TAL-3120: per-source display modes (`hidden`, `grouped`, `inline`) keyed by canonical outside-source id. */
  sourceDisplay?: Readonly<Record<string, SidebarSourceDisplayMode>>
  sidebarSource: 'webui' | 'cli' | null
  /** TAL-2478: the rows of one project, or `none` for rows without one; a nested row files in its parent's project. */
  projectId?: string | null
  archivedLimit: number | null
  archivedOffset: number
  profilesMatch: (a: string | null | undefined, b: string | null | undefined) => boolean
  /** state.db rows for the sidebar (Python `get_cli_sessions`); omitted when no non-WebUI source is shown. */
  cliRows?: Row[]
  /** Gateway `sessions.json` identity map for the messaging dedupe (Python `_load_gateway_session_identity_map`). */
  gatewayIdentity?: Map<string, GatewayIdentity>
  sourceFilter?: string | null
  /** TAL-1040: owner sessions Web created as diagnostic chats; listed even when external Agent sessions are hidden. */
  webDiagnosticIds?: ReadonlySet<string>
  /** TAL-358: batched active-profile state.db owner lookup (`stateDbSessionSources`) for the sidecar owner lock and the `cliRows` claim gate. */
  stateDbSources?: OwnerSources
  /** TAL-482: background kinds whose state.db rows stopped at the per-kind cap, so more exist than `cliRows` holds. */
  truncatedSources?: ReadonlySet<string>
  /** TAL-785: the state.db storage health `cliRows` came from; omitted when no Agent source is shown. */
  agentStorage?: AgentStorage
  /** TAL-590: removes the sidebar rows' orphaned imports (Python #3238) and answers their ids, which the list drops. */
  pruneOrphanedImports?: (rows: Row[]) => Promise<Set<string>>
  /** The sidebar's `allSessions` rows when the caller already read them for its state.db lookups (TAL-920). */
  webuiRows?: Row[]
  /** TAL-48: the request may see this row (`SessionService.personMaySee` on its owner); omitted when isolation is off. */
  rowVisible?: (row: Row) => boolean
  /** TAL-2153: `sidebar_density` is `detailed`, so each row carries its `meta` line. */
  detailedRows?: boolean
}

export interface GatewayIdentity { session_key: string; chat_id: string; thread_id: string; chat_type: string; user_id: string; platform: string; raw_source: string }

const first = (...values: unknown[]): string => { for (const v of values) { if (v === null || v === undefined) continue; const t = str(v).trim(); if (t) return t } return '' }
const STALE_MESSAGING_END_REASONS = new Set(['session_reset', 'session_switch'])
const identityCache = new Map<string, { mtime: number; map: Map<string, GatewayIdentity> }>()

/** Python `_load_gateway_session_identity_map`: `<home>/sessions/sessions.json` keyed by session id, cached on mtime. */
export function loadGatewaySessionIdentityMap(path: string): Map<string, GatewayIdentity> {
  if (!existsSync(path)) return new Map()
  let mtime: number
  try { mtime = statSync(path).mtimeMs } catch { return new Map() }
  const hit = identityCache.get(path)
  if (hit?.mtime === mtime) return new Map(hit.map)
  let raw: unknown
  try { raw = JSON.parse(readFileSync(path, 'utf8')) } catch { return new Map() }
  const map = new Map<string, GatewayIdentity>()
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const entry of Object.values(raw as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const e = entry as Row
      const sid = first(e.session_id)
      if (!sid) continue
      const origin = (e.origin && typeof e.origin === 'object' && !Array.isArray(e.origin) ? e.origin : {}) as Row
      const platform = first(origin.platform, e.platform)
      map.set(sid, { session_key: first(e.session_key, e.key), chat_id: first(origin.chat_id, e.chat_id), thread_id: first(origin.thread_id, e.thread_id), chat_type: first(origin.chat_type, e.chat_type), user_id: first(origin.user_id, e.user_id), platform, raw_source: platform })
    }
  }
  identityCache.set(path, { mtime, map })
  return new Map(map)
}

const isKnownMessagingSource = (raw: string): boolean => MESSAGING_SOURCES.has(raw.trim().toLowerCase())

function sessionMessagingRawSource(row: Row): string {
  const raw = first(row.raw_source, row.source_tag, row.source, row.platform) || first(row.source_label) || 'messaging'
  return raw.toLowerCase()
}

/** Python `_is_messaging_session_record`. */
export function isMessagingSessionRecord(row: Row): boolean {
  if (str(row.session_source) === 'messaging') return true
  return isKnownMessagingSource(first(row.raw_source, row.source_tag, row.source, row.source_label))
}

/**
 * Python `_is_claimable_cli_source`: a denylist of foreign families that own their sessions. A `kanban` state.db owner
 * (`stateDbSessionSources` folds in the lineage's `created_source`) refuses whatever the row's tag says (TAL-793).
 */
export function isClaimableCliSource(meta: Row, stateDbSource: StateDbSessionSource): boolean {
  if (typeof stateDbSource === 'object' || meta.read_only) return false
  if (stateDbSource.trim().toLowerCase() === 'kanban') return false
  const sessionSource = str(meta.session_source).trim().toLowerCase()
  if (['messaging', 'external_agent'].includes(sessionSource)) return false
  const tag = str(meta.source_tag || meta.raw_source).trim().toLowerCase()
  const refused = new Set(['claude_code', 'cron', 'external_agent', 'gateway', 'kanban', 'messaging', 'subagent', 'unknown'])
  if (tag && refused.has(tag)) return false
  if (isMessagingSessionRecord(meta)) return false
  if (!tag && stateDbSource && refused.has(stateDbSource.trim().toLowerCase())) return false
  return true
}

/**
 * TAL-358: marks read-only each WebUI sidecar row whose active-profile state.db owner (`sessions.source`) refuses
 * claiming, as a sidecar-less row from that owner is. A sidecar persisted as WebUI- or fork-born stays WebUI-owned
 * for legacy source tags, but cannot override a canonical receipt or ledger. Owners are batched per profile; an
 * unreadable state.db (null) locks every candidate, since an unknown owner is not a released one.
 */
/** A synchronous batched owner lookup: `stateDbSessionSources` answers read before the build that consults them. */
export type OwnerSources = (ids: string[], profile?: string) => Map<string, StateDbSessionSource> | null

export function withOwnerLocks(rows: Row[], stateDbSources: OwnerSources): Row[] {
  const byProfile = ownerLockCandidates(rows)
  const ownersByProfile = new Map([...byProfile].map(([profile, ids]) => [profile, stateDbSources([...ids], profile)]))
  return rows.map((r) => {
    const owners = ownersByProfile.get(str(r.profile) || 'default')
    const owner = owners?.get(str(r.session_id).trim())
    if (typeof owner === 'object') return { ...r, ...(owner.source ? { ...normalizeAgentSessionSource(owner.source), source_tag: owner.source } : {}), ...(owner.execution_mode ? { execution_mode: owner.execution_mode } : {}), read_only: true, read_only_reason: owner.reason ?? CANONICAL_READ_ONLY_REASON }
    const webui = ['source_tag', 'raw_source', 'session_source'].some((k) => ['webui', 'fork'].includes(str(r[k]).trim().toLowerCase()))
    if (!owners || (!webui && owner && !isClaimableCliSource({ source_tag: owner, ...normalizeAgentSessionSource(owner) }, owner))) return { ...r, read_only: true, ...(!owners ? { read_only_reason: OWNERSHIP_UNAVAILABLE_REASON } : {}) }
    return r
  })
}

/** Every sidecar is checked in its own profile, including cached WebUI/fork tags. */
export function ownerLockCandidates(rows: Row[]): Map<string, Set<string>> {
  const byProfile = new Map<string, Set<string>>()
  for (const row of rows) {
    const profile = str(row.profile) || 'default'
    const ids = byProfile.get(profile) ?? new Set<string>()
    ids.add(str(row.session_id).trim())
    byProfile.set(profile, ids)
  }
  return byProfile
}

/** Python `_session_is_subagent_view_only` on a row: a delegated child by any source marker. */
export function isSubagentRow(row: Row): boolean {
  return str(row.source_tag || row.raw_source || row.session_source || row.source).trim().toLowerCase() === 'subagent'
}

const isSubagentListRow = (row: Row): boolean => sourceKind(row) === 'subagent' || isSubagentRow(row)

/**
 * TAL-1151: where each subagent row's chain ends among `rows`: its nearest non-subagent ancestor through
 * `parent_session_id`, or the last subagent reached (itself included) when the next parent is missing. A parent id
 * matches the row whose lineage (`_lineage_ids`, root or tip) contains it, in the child's own profile. A parent segment
 * inside a collapsed compression chain matches by the chain root the projection names (`_parent_lineage_root_id`).
 */
function sidebarChainEnds(rows: Row[], profilesMatch: ListParams['profilesMatch']): Map<Row, Row> {
  const ends = new Map<Row, Row>()
  if (!rows.some(isSubagentListRow)) return ends
  const byId = new Map<string, Row[]>()
  for (const row of rows) for (const id of sessionLineageIds(row)) { const listed = byId.get(id); if (listed) listed.push(row); else byId.set(id, [row]) }
  for (const row of rows) {
    if (!isSubagentListRow(row)) continue
    const profile = str(row.profile) || null
    const seen = new Set([row])
    let current = row
    for (;;) {
      const parent = [current.parent_session_id, current._parent_lineage_root_id].map((id) => str(id).trim()).filter(Boolean)
        .map((id) => byId.get(id)?.find((r) => profilesMatch(str(r.profile) || null, profile))).find(Boolean)
      if (!parent || seen.has(parent)) break
      seen.add(parent)
      current = parent
      if (!isSubagentListRow(parent)) break
    }
    ends.set(row, current)
  }
  return ends
}

/** TAL-1151: each subagent row's host among `rows`, by child id; a parent missing from `rows` leaves the child without one. */
export function sidebarHosts(rows: Row[], profilesMatch: ListParams['profilesMatch']): Map<string, Row> {
  const hosts = new Map<string, Row>()
  for (const [row, end] of sidebarChainEnds(rows, profilesMatch)) if (!isSubagentListRow(end)) hosts.set(str(row.session_id), end)
  return hosts
}

/**
 * TAL-3120: single chokepoint mapping any row (or a subagent's resolved ancestor) to `null` (Talaria WebUI chat) or its
 * canonical outside-source id (`'cli' | 'claude_code' | 'messaging' | 'cron' | 'webhook' | 'kanban' | 'source:<raw>'`).
 */
export function outsideSourceKey(row: Row): SidebarSourceId | null {
  const kind = sourceKind(row)
  switch (kind) {
    case 'webui': return null
    case 'claude_code': return 'claude_code'
    case 'messaging': return 'messaging'
    case 'cron': return 'cron'
    case 'webhook': return 'webhook'
    case 'kanban': return 'kanban'
    case 'cli':
    case 'api':
    case 'subagent': return 'cli'
    case 'other': {
      const raw = [row.raw_source, row.source_tag, row.source, row.session_source]
        .map((v) => str(v).trim().toLowerCase())
        .find((v) => Boolean(v) && v !== 'other')
      return customSourceId(raw) ?? 'cli'
    }
  }
}

type BuiltinListSwitchParams = Pick<ListParams, 'showCliSessions' | 'showClaudeCodeSessions' | 'showMessagingSessions' | 'showCronSessions' | 'showWebhookSessions' | 'showKanbanSessions' | 'sourceDisplay'>

function builtinSwitchOn(id: keyof typeof BUILTIN_SIDEBAR_SOURCE_BY_ID, p: BuiltinListSwitchParams): boolean {
  switch (id) {
    case 'cli': return p.showCliSessions
    case 'claude_code': return p.showClaudeCodeSessions
    case 'messaging': return p.showMessagingSessions
    case 'cron': return p.showCronSessions
    case 'webhook': return p.showWebhookSessions
    case 'kanban': return p.showKanbanSessions
  }
}

/** TAL-3120: effective display mode for `sourceId` under `params` (custom sources default to `'grouped'`). */
export function effectiveListSourceMode(sourceId: SidebarSourceId, params: BuiltinListSwitchParams): SidebarSourceDisplayMode {
  if (params.sourceDisplay && sourceId in params.sourceDisplay) return params.sourceDisplay[sourceId]!
  if (isBuiltinSidebarSourceId(sourceId)) {
    return builtinSwitchOn(sourceId, params) ? BUILTIN_SIDEBAR_SOURCE_BY_ID[sourceId].defaultShownMode : 'hidden'
  }
  return 'grouped'
}

/** TAL-3120: the sidebar group id a `'grouped'` outside source files under (`cron` -> `'scheduled'`, `webhook` -> `'webhook'`). */
export function sidebarGroupForSource(sourceId: SidebarSourceId): SidebarGroupKind {
  return isBuiltinSidebarSourceId(sourceId) ? BUILTIN_SIDEBAR_SOURCE_BY_ID[sourceId].groupKind : sourceId
}

/** TAL-3120: canonical English group caption for a `'grouped'` outside source. */
export function sidebarGroupTitleForSource(sourceId: SidebarSourceId): string {
  if (isBuiltinSidebarSourceId(sourceId)) return BUILTIN_SIDEBAR_SOURCE_BY_ID[sourceId].groupTitle
  return normalizeAgentSessionSource(sourceId.slice('source:'.length)).source_label
}

function legacyVisibilitySetting(sourceId: SidebarSourceId | null): OutsideSourceSettingKey | null {
  return sourceId && isBuiltinSidebarSourceId(sourceId) ? BUILTIN_SIDEBAR_SOURCE_BY_ID[sourceId].legacySetting : null
}

/**
 * TAL-1863: stamps every row's `sidebar_source`, the one verdict the counts, the request filter and the client's tabs
 * read. `rows` is the whole set before the archive filter and cap, so a subagent files with an archived or capped parent;
 * a parent outside it answers through the chain end's `parent_source`, and with neither the subagent keeps its own tab.
 * TAL-2159, TAL-3120: the same chain end resolves `source_display_id` via `outsideSourceKey`, drops `'hidden'` rows,
 * and stamps `source_display_id` alongside legacy `visibility_setting` (kept for the 6 built-ins). A chat Web created
 * through the owner is listed whatever its source (TAL-1040).
 */
function withSidebarSources(rows: Row[], params: ListParams): Row[] {
  const ends = sidebarChainEnds(rows, params.profilesMatch)
  return rows.flatMap((row) => {
    const end = ends.get(row) ?? row
    const decider = isSubagentListRow(end) && end.parent_source ? normalizeAgentSessionSource(end.parent_source) : end
    const sourceId = isWebDiagnosticRow(row, params.webDiagnosticIds) ? null : outsideSourceKey(decider)
    if (sourceId && effectiveListSourceMode(sourceId, params) === 'hidden') return []
    return [{ ...row, sidebar_source: isCliSessionForSettings(decider) ? 'cli' : 'webui', visibility_setting: legacyVisibilitySetting(sourceId), source_display_id: sourceId }]
  })
}

/**
 * TAL-312: the streaming and read-only flags every session payload ships. `is_streaming` holds only while the row's
 * `active_stream_id` is a live runtime stream, and a stale id goes out as `null`; `read_only` folds the persisted flag
 * with the view-only subagent rule (a not-claimable foreign row or owner-locked sidecar arrives already marked); the
 * `can_*` flags mirror the branch, pin, archive, delete, duplicate and share gates; `sort_ts` is the time the row sorts and
 * date-buckets by (TAL-306). TAL-3601: a chat whose lost run waits for its recovery (`SessionService.recovering`) reads as
 * running too, with a `recovering` run status and no stream to attach. Clients render these as-is.
 */
export function withSessionWireFlags<T extends Row>(row: T, activeStreamIds: ReadonlySet<string>, recovering = false): T {
  const r: Row = row
  const streamId = str(r.active_stream_id)
  r.is_streaming = Boolean(streamId && activeStreamIds.has(streamId))
  if (!r.is_streaming) r.active_stream_id = null
  // TAL-460: who started the running turn; a `background` one gives way to the user's next message.
  if ('active_turn_origin' in r && !r.is_streaming) r.active_turn_origin = null
  // TAL-310: the source family clients file the row under; `is_cli_session` is derived from it.
  const kind = sourceKind(r)
  r.source_kind = kind
  r.is_messaging_session = kind === 'messaging'
  r.is_cli_session = kind === 'cli' || kind === 'claude_code'
  const subagent = kind === 'subagent' || isSubagentRow(r)
  if (subagent) { r.read_only = true; r.is_cli_session = false } else r.read_only = Boolean(r.read_only)
  // Recovery never settles a read-only session's run.
  if (recovering && !r.read_only) {
    r.is_streaming = true
    r.run_status ??= { phase: 'recovering' }
    if ('activity_phase' in r) r.activity_phase = 'running'
  }
  // The branch gate (`SessionService.branch`): never a subagent child, and a read-only source only when it is a cron run.
  const ownerReadOnly = r.read_only && Boolean(r.read_only_reason)
  r.can_branch = !ownerReadOnly && !subagent && (!r.read_only || str(r.source_tag || r.raw_source).trim().toLowerCase() === 'cron')
  // TAL-2508: a CLI, Claude Code or messaging row's access can change once its detail load claims or imports it; a
  // subagent child stays view-only.
  r.access_provisional = !subagent && (kind === 'cli' || kind === 'claude_code' || kind === 'messaging')
  // TAL-2518: a row outside the list (session detail, a created or duplicated chat) still files under its automated group;
  // `GET /api/sessions` replaces this with the row's full group.
  r.sidebar_group = automatedSidebarGroup(kind)
  // Pin and archive refuse only subagent children; duplicate also needs the WebUI sidecar it copies, so a sidecar-less
  // foreign row arrives with `can_duplicate: false`. Rename, move and delete follow `read_only` (the mutation gate).
  // A Claude Code import is a live view Web never stores (TAL-551), so it cannot be pinned or archived either.
  const stored = !ownerReadOnly && !subagent && kind !== 'claude_code'
  r.can_pin = stored
  r.can_archive = stored
  r.can_delete = !r.read_only
  r.can_rename = !r.read_only
  r.can_move = !r.read_only
  r.can_duplicate = !ownerReadOnly && !subagent && r.can_duplicate !== false
  // `SessionService.createShare` refuses only a Claude Code import (TAL-732).
  r.can_share = kind !== 'claude_code'
  r.sort_ts = sessionSortTimestamp(r)
  return row
}

/** Channel identity a state.db row carries; sidebar rows overlay it and a claimed sidecar keeps it. */
export const CLI_IDENTITY_FIELDS = ['user_id', 'chat_id', 'chat_type', 'thread_id', 'session_key', 'platform'] as const

/** Python `_merge_cli_sidebar_metadata`: state.db truth for drifting metadata, UI-owned archived/pinned kept. */
export function mergeCliSidebarMetadata(ui: Row, meta: Row): Row {
  const merged: Row = { ...ui, is_cli_session: isCliSessionRow(meta) }
  for (const key of ['source_tag', 'raw_source', 'session_source', 'source_label', ...CLI_IDENTITY_FIELDS, 'parent_session_id', 'end_reason', 'actual_message_count', '_lineage_root_id', '_lineage_tip_id', '_compression_segment_count']) {
    const value = first(meta[key])
    if (value) merged[key] = value
  }
  if (meta.created_at !== null && meta.created_at !== undefined) merged.created_at = meta.created_at
  if (meta.updated_at !== null && meta.updated_at !== undefined) merged.updated_at = meta.updated_at
  if (meta.last_message_at !== null && meta.last_message_at !== undefined) merged.last_message_at = meta.last_message_at
  if (meta.message_count !== null && meta.message_count !== undefined) merged.message_count = Math.max(num(merged.message_count), num(meta.message_count))
  else if (meta.actual_message_count !== null && meta.actual_message_count !== undefined) merged.message_count = Math.max(num(merged.message_count), num(meta.actual_message_count))
  if (meta.title && (!merged.title || merged.title === 'Untitled')) merged.title = meta.title
  if (meta.model && (!merged.model || merged.model === 'unknown')) merged.model = meta.model
  return merged
}

function sessionSourceIsWebui(row: Row): boolean {
  return ['source_tag', 'raw_source', 'session_source', 'source'].some((k) => str(row[k]).trim().toLowerCase() === 'webui')
}

/** TAL-1040: a chat Web created through the owner, by its receipt identity anywhere in the row's lineage (compression moves the tip). */
export function isWebDiagnosticRow(row: Row, ids: ReadonlySet<string> | undefined): boolean {
  return ids !== undefined && ids.size > 0 && [...sessionLineageIds(row)].some((id) => ids.has(id))
}

export function sessionLineageIds(row: Row): Set<string> {
  const ids = new Set<string>()
  for (const key of ['session_id', '_lineage_root_id', '_lineage_tip_id']) if (row[key]) ids.add(str(row[key]))
  if (Array.isArray(row._lineage_ids)) for (const id of row._lineage_ids) if (typeof id === 'string') ids.add(id)
  return ids
}

/** The newest saved physical member owns UI metadata; listing and materialization use this same selection. */
export function latestLineageSidecar(ids: readonly string[], profile: string | null, lookup: (id: string) => Row | undefined, profilesMatch: ListParams['profilesMatch']): Row | undefined {
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const row = lookup(ids[i]!)
    if (row && profilesMatch(str(row.profile) || null, profile)) return row
  }
  return undefined
}

/** Receipt members are aliases of the current target. Keep UI metadata, never an old member's transcript counts. */
export function reconcileLocalSessionRows(rows: Row[], cli: Row[], profilesMatch: ListParams['profilesMatch']): Row[] {
  const byId = new Map(rows.map((row) => [str(row.session_id), row]))
  const members = new Map<string, Row>()
  const chosen = new Map<string, { row: Row; meta: Row }>()
  for (const meta of cli) {
    if (!Array.isArray(meta._lineage_ids)) continue
    const ids = meta._lineage_ids.filter((id): id is string => typeof id === 'string')
    for (const id of ids) members.set(id, meta)
    const row = latestLineageSidecar(ids, str(meta.profile) || null, (id) => byId.get(id), profilesMatch)
    if (row) chosen.set(str(meta.session_id), { row, meta })
  }
  const other = rows.filter((row) => { const meta = members.get(str(row.session_id)); return !meta || !profilesMatch(str(row.profile) || null, str(meta.profile) || null) })
  for (const [target, { row, meta }] of chosen) {
    const merged = mergeCliSidebarMetadata(row, meta)
    if (str(row.session_id) !== target) {
      merged.message_count = meta.message_count ?? 0
      merged.user_message_count = meta.user_message_count ?? 0
      merged.last_message_at = meta.last_message_at ?? meta.updated_at
    }
    other.push({ ...merged, session_id: target })
  }
  return other
}

/** Python `_dedupe_cli_sidebar_sessions_for_api`: the state rows no listed row represents; their switches gate them later (TAL-2159). */
export function dedupeCliSidebarSessions(cli: Row[], represented: Set<string>, webCreated?: ReadonlySet<string>): Row[] {
  return cli.filter((r) => !represented.has(str(r.session_id)) && !(sessionSourceIsWebui(r) && [...sessionLineageIds(r)].some((id) => represented.has(id))) && (isCliSessionRowVisible(r) || isWebDiagnosticRow(r, webCreated)))
}

function messagingSessionIdentity(row: Row, raw: string, identity: Map<string, GatewayIdentity>, isPreCompressionContinuation: (row: Row) => boolean): string {
  const sid = first(row.session_id)
  if (sid && isPreCompressionContinuation(row)) return `${raw}|session_id:${sid}`
  const meta = identity.get(sid) ?? null
  const sessionKey = first(meta?.session_key, row.session_key, row.gateway_session_key)
  if (sessionKey) return `${raw}|session_key:${sessionKey}`
  const chatId = first(meta?.chat_id, row.chat_id, row.origin_chat_id)
  const threadId = first(meta?.thread_id, row.thread_id)
  const chatType = first(meta?.chat_type, row.chat_type)
  const userId = first(meta?.user_id, row.user_id, row.origin_user_id)
  const parts: string[] = []
  if (chatType) parts.push(`chat_type:${chatType}`)
  if (chatId) parts.push(`chat_id:${chatId}`)
  if (threadId) parts.push(`thread_id:${threadId}`)
  if (userId) parts.push(`user_id:${userId}`)
  return parts.length ? `${raw}|${parts.join('|')}` : raw
}

/** Python `_keep_latest_messaging_session_per_source`. */
function keepLatestMessagingSessionPerSource(rows: Row[], opts: { showPrevious: boolean; identity: Map<string, GatewayIdentity>; isPreCompressionSnapshotId: (sid: string) => boolean }): Row[] {
  if (opts.showPrevious) return [...rows].sort((a, b) => sessionSortTimestamp(b) - sessionSortTimestamp(a))
  const isPreCompressionContinuation = (row: Row): boolean => { const parent = first(row.parent_session_id); return Boolean(parent && opts.isPreCompressionSnapshotId(parent)) }
  const activeIds = new Set([...opts.identity.keys()].filter(Boolean))
  const sessionIds = new Set(rows.map((r) => first(r.session_id)))
  const visibleActiveIds = new Set([...activeIds].filter((id) => sessionIds.has(id)))
  const activeSources = new Set([...opts.identity.entries()].filter(([sid]) => visibleActiveIds.has(sid)).map(([, m]) => first(m.raw_source, m.platform).toLowerCase()).filter(isKnownMessagingSource))
  const shouldHideStale = (row: Row): boolean => {
    const raw = sessionMessagingRawSource(row)
    if (!isKnownMessagingSource(raw) || !visibleActiveIds.size || !activeSources.has(raw)) return false
    const sid = first(row.session_id)
    if (sid && visibleActiveIds.has(sid)) return false
    if (STALE_MESSAGING_END_REASONS.has(first(row.end_reason))) return true
    const meta = opts.identity.get(sid) ?? null
    const durable = Boolean(first(meta?.session_key, row.session_key, row.gateway_session_key, meta?.chat_id, row.chat_id, row.origin_chat_id, meta?.thread_id, row.thread_id))
    if (!durable) return !isPreCompressionContinuation(row)
    if (row.parent_session_id && !isPreCompressionContinuation(row)) return true
    return num(row.message_count) <= 0 && num(row.actual_message_count) <= 0
  }
  const kept: Row[] = []
  const bestBySource = new Map<string, Row>()
  for (const row of rows) {
    const raw = sessionMessagingRawSource(row)
    const key = sourceKind(row) === 'messaging' && isKnownMessagingSource(raw) ? messagingSessionIdentity(row, raw, opts.identity, isPreCompressionContinuation) : null
    if (!key) { kept.push(row); continue }
    if (shouldHideStale(row)) continue
    const current = bestBySource.get(key)
    if (!current || sessionSortTimestamp(row) > sessionSortTimestamp(current)) bestBySource.set(key, row)
  }
  kept.push(...bestBySource.values())
  kept.sort((a, b) => sessionSortTimestamp(b) - sessionSortTimestamp(a))
  return kept
}

export const CLI_VISIBLE_SESSION_CAP = 20

/** Python `_cap_recent_cli_sessions`, per kind (TAL-2159): the newest `cap` inline terminal/desktop rows, and as many inline Claude Code rows. Grouped sources keep their own bounded window (TAL-3120). */
export function capRecentCliSessions(rows: Row[], cap = CLI_VISIBLE_SESSION_CAP, sourceDisplay?: Readonly<Record<string, SidebarSourceDisplayMode>>): Row[] {
  if (cap <= 0) return rows
  const seen = new Map<SourceKind, number>()
  return rows.filter((r) => {
    const kind = sourceKind(r)
    if (kind !== 'cli' && kind !== 'claude_code') return true
    if (sourceDisplay?.[kind] === 'grouped') return true
    const n = (seen.get(kind) ?? 0) + 1
    seen.set(kind, n)
    return n <= cap
  })
}

function sessionHasServerVisibleMessages(row: Row): boolean {
  // A validated local reset keeps its empty current target discoverable under the existing lineage identity.
  if (row._lineage_root_id && row._lineage_tip_id) return true
  // A worktree chat owns a directory on disk from creation; its row is where the user removes it (TAL-605).
  if (sidebarMessageCount(row) > 0 || row.worktree_path) return true
  const attention = row.attention
  if (attention && typeof attention === 'object' && (attention as Row).kind && num((attention as Row).count) > 0) return true
  return Boolean(row.is_streaming || row.active_stream_id || row.pending_user_message || row.has_pending_user_message)
}

function hiddenArchivedReferences(visible: Row[], archived: Row[]): Row[] {
  const archivedById = new Map(archived.filter((r) => r.archived && r.session_id).map((r) => [str(r.session_id), r]))
  if (!archivedById.size) return []
  const references: Row[] = []
  const added = new Set<string>()
  const visibleIds = new Set(visible.map((r) => str(r.session_id)))
  for (const row of visible) {
    let parentId = str(row.parent_session_id).trim()
    const seen = new Set<string>()
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      if (visibleIds.has(parentId)) break
      const parent = archivedById.get(parentId)
      if (!parent) break
      if (!added.has(parentId)) { references.push(parent); added.add(parentId) }
      parentId = str(parent.parent_session_id).trim()
    }
  }
  return references
}

export interface ListPayload {
  sessions: Row[]
  sidebar_reference_sessions: Row[]
  cli_count: number
  archived_count: number
  archived_webui_count: number
  archived_cli_count: number
  webui_session_count: number
  cli_session_count: number
  scheduled_session_count: number
  scheduled_sessions_truncated: boolean
  webhook_session_count: number
  webhook_sessions_truncated: boolean
  agent_storage: AgentStorage
  include_archived: boolean
  archived_limit: number | null
  archived_offset: number
  has_unprojected: boolean
  all_profiles: boolean
  active_profile: string
  other_profile_count: number
  settings: Record<string, boolean>
  /** TAL-3120: resolved per-source display map used by `sessionListResponse` to assign `sidebar_group`. */
  source_display?: Readonly<Record<string, SidebarSourceDisplayMode>>
  /** TAL-3120: per-source truncation flags (`'cron'`, `'webhook'`, `'cli'`, `'source:<raw>'`, etc.) for collapsible groups. */
  truncated_sources?: ReadonlySet<string>
}

/** Python `_build_session_list_cache_payload`; of its orphaned-sidecar prunes only the imported one (#3238) applies. */
export async function buildSessionListPayload(store: SessionStore, params: ListParams): Promise<ListPayload> {
  let webuiSessions: Row[] = (params.webuiRows ?? (await allSessions(store, { sidebarMetadataOnly: true }))).map((r) => ({ ...r, is_cli_session: isCliSessionRow(r, LIST_CLI_ROW_RULES) }))
  const orphans = await params.pruneOrphanedImports?.(webuiSessions)
  if (orphans?.size) webuiSessions = webuiSessions.filter((r) => !orphans.has(str(r.session_id)))
  // Before the state.db overlay below replaces the sidecar's own source fields, which the WebUI-born exception reads.
  if (params.stateDbSources) webuiSessions = withOwnerLocks(webuiSessions, params.stateDbSources)
  let dedupedCli: Row[] = []
  if (params.cliRows) {
    const cliRows = params.cliRows.flatMap((r) => { const clean = sanitizeSessionRow(r, store, 'state.db'); return clean ? [clean] : [] })
    webuiSessions = reconcileLocalSessionRows(webuiSessions, cliRows, params.profilesMatch)
    const cliById = new Map(cliRows.map((r) => [str(r.session_id), r]))
    webuiSessions = webuiSessions.map((s) => {
      const meta = cliById.get(str(s.session_id))
      if (!meta) return s
      if (isMessagingSessionRecord(meta)) { const merged = mergeCliSidebarMetadata(s, meta); if (merged.session_id !== meta.session_id) merged.session_id = meta.session_id; return merged }
      // Python `_apply_sidebar_state_db_overrides`: the state.db source classification is authoritative over stale sidecar JSON.
      for (const key of ['source_tag', 'raw_source', 'session_source', 'source_label']) if (meta[key]) s[key] = meta[key]
      return s
    })
    webuiSessions = webuiSessions.map((r) => ({ ...r, is_cli_session: isCliSessionRow(r, LIST_CLI_ROW_RULES) }))
    // A copy with messages is never judged stricter than its own state.db row: dropping a legacy Desktop history's copy,
    // which counts no user turns, would let the bare row stand in without its project.
    const ownRowVisible = (s: Row): boolean => {
      const own = cliById.get(str(s.session_id))
      return own !== undefined && isCliSessionRowVisible(own) && params.profilesMatch(str(own.profile) || null, str(s.profile) || null) && num(s.message_count) > 0
    }
    webuiSessions = webuiSessions.filter((s) => isCliSessionRowVisible(s) || ownRowVisible(s))
    const represented = new Set<string>()
    for (const s of webuiSessions) for (const id of sessionLineageIds(s)) represented.add(id)
    dedupedCli = dedupeCliSidebarSessions(cliRows, represented, params.webDiagnosticIds)
    const owners = params.stateDbSources ? params.stateDbSources(dedupedCli.map((r) => str(r.session_id))) : new Map<string, string>()
    // A sidecar-less foreign row whose owner refuses claiming is read-only, as its detail and mutations are; an
    // unreadable owner read (null) locks every row, as it locks sidecars.
    dedupedCli = withOwnerLocks(dedupedCli.map((r) => ({ ...r, read_only: !owners || !isClaimableCliSource(r, owners.get(str(r.session_id)) || str(r.source)), can_duplicate: false })), () => owners)
  }
  // TAL-48: person isolation drops other people's rows (and, for non-owners, unowned ones) before any count.
  const rowVisible = params.rowVisible ?? (() => true)
  const merged = withSidebarSources([...webuiSessions, ...dedupedCli].filter(rowVisible).sort((a, b) => sessionSortTimestamp(b) - sessionSortTimestamp(a)), params)
  let scoped: Row[]
  let otherProfileCount = 0
  if (params.allProfiles) scoped = merged
  else {
    // Claude Code transcripts belong to no Hermes profile, so every profile lists them for the owner (TAL-551, TAL-2202).
    scoped = merged.filter((r) => sourceKind(r) === 'claude_code' || params.profilesMatch(str(r.profile) || null, params.activeProfile))
    otherProfileCount = params.countOtherProfiles ? merged.length - scoped.length : 0
  }
  const identity = params.gatewayIdentity ?? new Map<string, GatewayIdentity>()
  const indexedParents = new Map((await store.readIndexEntries().catch(() => [])).flatMap((row) => {
    // Older indexes omit the flag; only an explicit boolean can replace the document read.
    return typeof row?.session_id === 'string' && typeof row.pre_compression_snapshot === 'boolean' ? [[row.session_id, row] as const] : []
  }))
  const snapshots = new Set<string>()
  for (const parent of new Set(scoped.map((row) => str(row.parent_session_id)))) {
    if (!/^[a-z0-9_]+$/.test(parent)) continue
    const row = indexedParents.get(parent) ?? await store.loadMetadataOnly(parent)
    if (row?.pre_compression_snapshot) snapshots.add(parent)
  }
  const isPreCompressionSnapshotId = (sid: string): boolean => snapshots.has(sid)
  const dedupeOpts = { showPrevious: params.showPreviousMessagingSessions, identity, isPreCompressionSnapshotId }
  let archivedScoped = keepLatestMessagingSessionPerSource([...scoped], dedupeOpts)
  let visibleScoped = keepLatestMessagingSessionPerSource(scoped.filter((r) => !r.archived), dedupeOpts)
  archivedScoped = capRecentCliSessions(archivedScoped, CLI_VISIBLE_SESSION_CAP, params.sourceDisplay)
  visibleScoped = capRecentCliSessions(visibleScoped, CLI_VISIBLE_SESSION_CAP, params.sourceDisplay)
  if (params.visibleOnly) {
    // A Web-created diagnostic chat exists from creation, like a worktree chat, even before its first turn ran.
    const visible = (r: Row): boolean => sessionHasServerVisibleMessages(r) || isWebDiagnosticRow(r, params.webDiagnosticIds)
    archivedScoped = archivedScoped.filter(visible)
    visibleScoped = visibleScoped.filter(visible)
  }
  const inCliTab = (r: Row): boolean => r.sidebar_source === 'cli'
  const archivedWebuiCount = archivedScoped.filter((r) => r.archived && !inCliTab(r)).length
  const archivedCliCount = archivedScoped.filter((r) => r.archived && inCliTab(r)).length
  const fullScoped = params.includeArchived ? archivedScoped : visibleScoped
  const webuiSessionCount = fullScoped.filter((r) => !inCliTab(r)).length
  const cliSessionCount = fullScoped.filter(inCliTab).length
  // TAL-2478: with no CLI tab to pick, a `cli` request lists the WebUI rows.
  const source = params.sidebarSource === 'cli' && !cliSessionCount ? 'webui' : params.sidebarSource
  const filterSource = (rows: Row[]) => (source ? rows.filter((r) => r.sidebar_source === source) : [...rows])
  const visibleFiltered = filterSource(visibleScoped)
  const archivedFiltered = filterSource(archivedScoped)
  let result = filterSource(fullScoped)
  if (params.includeArchived && params.archivedLimit !== null) {
    const limit = Math.max(0, Math.trunc(params.archivedLimit))
    const offset = Math.max(0, Math.trunc(params.archivedOffset || 0))
    result = [...visibleFiltered.filter((r) => !r.archived), ...archivedFiltered.filter((r) => Boolean(r.archived)).slice(offset, offset + limit)]
  }
  if (params.archivedOnly) result = result.filter((r) => Boolean(r.archived))
  const references = params.includeArchived ? [] : hiddenArchivedReferences(visibleFiltered, archivedFiltered)
  const truncated = params.truncatedSources ?? new Set<string>()
  // TAL-1151: a subagent row nests under its host when the host is listed too, and files in the host's project.
  const hosts = sidebarHosts(result, params.profilesMatch)
  const listed = result.map((r): Row => { const host = hosts.get(str(r.session_id)); return host ? { ...r, sidebar_parent_session_id: host.session_id, project_id: host.project_id ?? null } : { ...r, sidebar_parent_session_id: null } })
  // TAL-2478: a nested row carries its host's project, so the project filter keeps or drops them together.
  const project = params.projectId?.trim() || null
  const resolvedSourceDisplay: Record<string, SidebarSourceDisplayMode> = { ...params.sourceDisplay }
  for (const spec of BUILTIN_SIDEBAR_SOURCES) {
    if (!(spec.id in resolvedSourceDisplay)) resolvedSourceDisplay[spec.id] = effectiveListSourceMode(spec.id, params)
  }
  return {
    sessions: project === 'none' ? listed.filter((r) => !r.project_id) : project ? listed.filter((r) => str(r.project_id) === project) : listed,
    has_unprojected: listed.some((r) => !r.project_id),
    sidebar_reference_sessions: references.map((r) => ({ ...r })),
    cli_count: 0,
    archived_count: archivedWebuiCount + archivedCliCount,
    archived_webui_count: archivedWebuiCount,
    archived_cli_count: archivedCliCount,
    webui_session_count: webuiSessionCount,
    cli_session_count: cliSessionCount,
    scheduled_session_count: visibleFiltered.filter((r) => sourceKind(r) === 'cron').length,
    scheduled_sessions_truncated: params.showCronSessions && truncated.has('cron'),
    webhook_session_count: visibleFiltered.filter((r) => sourceKind(r) === 'webhook').length,
    webhook_sessions_truncated: params.showWebhookSessions && truncated.has('webhook'),
    agent_storage: params.agentStorage ?? AGENT_STORAGE_OK,
    include_archived: params.includeArchived,
    archived_limit: params.archivedLimit,
    archived_offset: params.archivedOffset,
    all_profiles: params.allProfiles,
    active_profile: params.activeProfile,
    other_profile_count: otherProfileCount,
    source_display: resolvedSourceDisplay,
    truncated_sources: truncated,
    settings: {
      show_cli_sessions: params.showCliSessions,
      show_messaging_sessions: params.showMessagingSessions,
      show_previous_messaging_sessions: params.showPreviousMessagingSessions,
      show_cron_sessions: params.showCronSessions,
      show_claude_code_sessions: params.showClaudeCodeSessions,
      show_webhook_sessions: params.showWebhookSessions,
      show_kanban_sessions: params.showKanbanSessions,
    },
  }
}

export interface RuntimeOverlay {
  activeStreamIds: Set<string>
  runningCronJobs: Map<string, number>
  /** The session's registered run stream, with its Web session when a direct turn owns it. */
  live: (sid: string) => { stream_id: string; session: Session | undefined } | undefined
  attention: (sid: string) => Row | null
  /** The live stream's server-selected presentation, else null. */
  runStatus?: (streamId: string) => RunStatus | null
  /** TAL-3601: the row's run is lost and waits for its recovery. */
  recovering?: (row: Row) => boolean
}

const CRON_RUN_TS_RE = /^\d{8}_\d{6}$/

function cronRunning(sid: string, row: Row, prefixes: [string, string, number][]): boolean {
  if (!prefixes.length || !sid) return false
  const createdAt = num(row.created_at)
  for (const [, prefix, startedAt] of [...prefixes].sort((a, b) => b[1].length - a[1].length)) {
    if (sid.startsWith(prefix) && CRON_RUN_TS_RE.test(sid.slice(prefix.length))) return createdAt >= startedAt
  }
  return false
}

/** Overlay live runtime state and cron liveness, then sort canonically (Python `_session_list_cache_overlay_runtime_rows`). */
export function overlayRuntimeRows(rows: Row[], overlay: RuntimeOverlay): Row[] {
  const prefixes: [string, string, number][] = [...overlay.runningCronJobs].map(([jid, started]) => [jid, `cron_${jid}_`, started])
  const out: Row[] = []
  for (const row of rows) {
    const item = { ...row }
    const sid = str(item.session_id).trim()
    const live = overlay.live(sid)
    if (live) item.active_stream_id = live.stream_id
    const session = live?.session
    if (session) {
      item.has_pending_user_message = session.hasPendingPrompt
      for (const key of ['pending_started_at', 'updated_at', 'last_message_at'] as const) {
        const current = num(item[key])
        const raw = key === 'last_message_at' ? session.compact().last_message_at : (session as unknown as Row)[key]
        if (num(raw) > current) item[key] = raw
      }
    }
    const streamId = str(item.active_stream_id)
    item.is_streaming = Boolean(streamId && overlay.activeStreamIds.has(streamId))
    item.cron_running = cronRunning(sid, item, prefixes)
    out.push(item)
  }
  return out.sort(compareSessionRows)
}

/**
 * TAL-1534: the sidebar group the canonical order (pinned first) files a row under; an archived row is in none.
 * TAL-1639, TAL-3120: a row whose outside source is `'grouped'` (pinned or archived) files under its collapsible group;
 * `'inline'` outside sources and WebUI rows file under `'pinned'` / `'recent'`.
 */
function sidebarGroup(row: Row, sourceDisplay?: Readonly<Record<string, SidebarSourceDisplayMode>>): SidebarGroupKind | null {
  const sourceId = 'source_display_id' in row
    ? (row.source_display_id as SidebarSourceId | null)
    : outsideSourceKey(row)
  if (sourceId !== null) {
    const mode = sourceDisplay && sourceId in sourceDisplay
      ? sourceDisplay[sourceId]!
      : isBuiltinSidebarSourceId(sourceId)
        ? BUILTIN_SIDEBAR_SOURCE_BY_ID[sourceId].defaultShownMode
        : 'grouped'
    if (mode === 'grouped') return sidebarGroupForSource(sourceId)
  }
  return row.archived ? null : row.pinned ? 'pinned' : 'recent'
}

/** TAL-1639: the group a cron or webhook row files under, pinned or archived; null for every other source. */
function automatedSidebarGroup(kind: SourceKind): 'scheduled' | 'webhook' | null {
  return kind === 'cron' ? 'scheduled' : kind === 'webhook' ? 'webhook' : null
}

/**
 * TAL-1534, TAL-3120: build the ordered `sidebar_groups` array from listed rows (`GET /api/sessions` and sidebar-filtered
 * `GET /api/sessions/search`). `'pinned'` and `'recent'` come first, then grouped built-ins in canonical order, then
 * grouped custom sources sorted alphabetically by title.
 */
export function buildSidebarGroups(sessions: readonly Row[], truncatedSources?: ReadonlySet<string>): SidebarGroup[] {
  const groups: SidebarGroup[] = []
  if (sessions.some((r) => r.sidebar_group === 'pinned')) groups.push({ kind: 'pinned', title: 'Pinned' })
  if (sessions.some((r) => r.sidebar_group === 'recent')) groups.push({ kind: 'recent', title: 'Recents' })
  for (const spec of BUILTIN_SIDEBAR_SOURCES) {
    const count = sessions.filter((r) => r.sidebar_group === spec.groupKind).length
    if (count > 0) {
      groups.push({
        kind: spec.groupKind,
        title: spec.groupTitle,
        collapsible: true,
        count,
        truncated: Boolean(truncatedSources?.has(spec.id)),
        source_id: spec.id,
      })
    }
  }
  const customCounts = new Map<CustomSidebarSourceId, number>()
  for (const row of sessions) {
    const kind = row.sidebar_group
    if (typeof kind === 'string' && CUSTOM_SIDEBAR_SOURCE_ID_RE.test(kind)) {
      const id = kind as CustomSidebarSourceId
      customCounts.set(id, (customCounts.get(id) ?? 0) + 1)
    }
  }
  const customGroups: SidebarGroup[] = [...customCounts.entries()]
    .map(([id, count]): SidebarGroup => ({
      kind: id,
      title: sidebarGroupTitleForSource(id),
      collapsible: true,
      count,
      truncated: Boolean(truncatedSources?.has(id)),
      source_id: id,
    }))
    .sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) || a.kind.localeCompare(b.kind))
  groups.push(...customGroups)
  return groups
}

type SidebarRowLabels = (row: Row) => { workspace_name: string | null; project_name?: string | null }

function sidebarSessionResponseItem(row: Row, redactEnabled: boolean, overlay: RuntimeOverlay, labels: SidebarRowLabels, sourceDisplay?: Readonly<Record<string, SidebarSourceDisplayMode>>): Row {
  const item: Row = {}
  for (const [k, v] of Object.entries(row)) if (SIDEBAR_SESSION_RESPONSE_FIELDS.has(k)) item[k] = v
  Object.assign(item, labels(row))
  if (typeof item.title === 'string') item.title = redactText(item.title, redactEnabled)
  for (const field of ['display_title', '_state_db_title', 'parent_title']) if (typeof item[field] === 'string') item[field] = redactText(item[field], redactEnabled)
  // Python reconciles stale stream state before serialising (#2157): a dead stream id is not exposed as active.
  withSessionWireFlags(item, overlay.activeStreamIds, overlay.recovering?.(item))
  item.run_status = item.active_stream_id ? redactedRunStatus(overlay.runStatus?.(str(item.active_stream_id)) ?? null, redactEnabled) : item.run_status ?? null
  item.attention = overlay.attention(str(row.session_id))
  item.sidebar_group = sidebarGroup(row, sourceDisplay)
  return item
}

/**
 * TAL-2153: a detailed row's second line, in display order: the model's name, the message count (a number clients
 * format), the source when the chat did not start in Talaria, and the profile when the list spans profiles.
 */
export function sidebarRowMeta(row: Row, allProfiles: boolean): (string | number)[] {
  const model = str(row.model).trim()
  const count = sidebarMessageCount(row)
  const source = sourceKind(row) === 'webui' ? '' : str(row.source_label).trim()
  return [model && labelForModel(model, []), count, source, allProfiles ? str(row.profile) : ''].filter((part) => part !== '' && part !== 0)
}

export interface ListResponse extends Record<string, unknown> {
  sessions: Row[]
  sidebar_reference_sessions: Row[]
  server_time: number
  server_tz: string
  active_profile: string
  all_profiles: boolean
  include_archived: boolean
  archived_count: number
  archived_webui_count: number
  archived_cli_count: number
  other_profile_count: number
  cli_count: number
  webui_session_count: number
  cli_session_count: number
  scheduled_session_count: number
  scheduled_sessions_truncated: boolean
  webhook_session_count: number
  webhook_sessions_truncated: boolean
  sidebar_groups: SidebarGroup[]
  agent_storage: AgentStorage
  archived_limit?: number
  archived_offset?: number
  has_unprojected: boolean
}

export function serverTz(date = new Date()): string {
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`
}

/** Python `_session_list_payload_to_response`; the ETag covers everything but `server_time`. */
export function sessionListResponse(payload: ListPayload, overlay: RuntimeOverlay, redactEnabled: boolean, now: number, labels: SidebarRowLabels, detailedRows = false): { body: ListResponse; etag: string } {
  const runtimeRows = withSidebarChildren(overlayRuntimeRows(payload.sessions, overlay))
  const sessions = runtimeRows.map((r) => {
    const item = sidebarSessionResponseItem(r, redactEnabled, overlay, labels, payload.source_display)
    return detailedRows ? { ...item, meta: sidebarRowMeta(r, payload.all_profiles) } : item
  })
  const references = payload.sidebar_reference_sessions.map((r) => ({ ...sidebarSessionResponseItem(r, redactEnabled, overlay, labels, payload.source_display), _sidebar_reference_only: true }))
  const tz = serverTz()
  const body: ListResponse = {
    server_time: now,
    server_tz: tz,
    sessions,
    sidebar_reference_sessions: references,
    cli_count: payload.cli_count,
    archived_count: payload.archived_count,
    archived_webui_count: payload.archived_webui_count,
    archived_cli_count: payload.archived_cli_count,
    include_archived: payload.include_archived,
    all_profiles: payload.all_profiles,
    active_profile: payload.active_profile,
    other_profile_count: payload.other_profile_count,
    webui_session_count: payload.webui_session_count,
    cli_session_count: payload.cli_session_count,
    scheduled_session_count: payload.scheduled_session_count,
    scheduled_sessions_truncated: payload.scheduled_sessions_truncated,
    webhook_session_count: payload.webhook_session_count,
    webhook_sessions_truncated: payload.webhook_sessions_truncated,
    sidebar_groups: buildSidebarGroups(sessions, payload.truncated_sources),
    agent_storage: payload.agent_storage,
    has_unprojected: payload.has_unprojected,
  }
  if (payload.archived_limit !== null) {
    body.archived_limit = Math.trunc(payload.archived_limit) || 0
    body.archived_offset = Math.trunc(payload.archived_offset) || 0
  }
  const tail = JSON.stringify(Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'server_time' && k !== 'server_tz')))
  const etag = `"${createHash('sha256').update(tail, 'utf8').digest('hex')}-${tz}"`
  return { body, etag }
}

// ── search ────────────────────────────────────────────────────────────────

export { sessionSearchMessageText, sessionSearchTerms, sessionSearchMatches } from './storage/search-text.js'

/** An excerpt of `text` centred on the earliest occurrence of any of `terms`. */
export function sessionSearchPreview(text: string, terms: readonly string[], maxLen = 124): string {
  const normalized = oneLine(text)
  if (!normalized) return ''
  const lower = normalized.toLowerCase()
  let idx = -1
  let q = ''
  for (const term of terms) {
    const at = lower.indexOf(term)
    if (at >= 0 && (idx < 0 || at < idx)) { idx = at; q = term }
  }
  if (idx < 0) return ''
  const limit = Math.max(32, maxLen)
  if (normalized.length <= limit) return normalized
  const context = Math.max(12, Math.floor((limit - q.length) / 2))
  let start = Math.max(0, idx - context)
  let end = Math.min(normalized.length, idx + q.length + context)
  if (start > 0) {
    while (start < idx && normalized[start] !== ' ') start += 1
    if (start >= idx) start = Math.max(0, idx - context)
  }
  if (end < normalized.length) {
    while (end > idx + q.length && normalized[end - 1] !== ' ') end -= 1
    if (end <= idx + q.length) end = Math.min(normalized.length, idx + q.length + context)
  }
  let excerpt = normalized.slice(start, end).trim()
  if (start > 0) excerpt = '...' + excerpt
  if (end < normalized.length) excerpt += '...'
  return excerpt
}
