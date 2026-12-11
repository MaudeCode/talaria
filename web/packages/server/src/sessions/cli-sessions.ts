/**
 * Sidebar rows for Agent-owned sessions read from `state.db` (Python
 * `models.get_cli_sessions` / `_load_cli_sessions_uncached`): the interactive
 * window plus bounded cron, webhook, and kanban passes, with UI-owned title and
 * archived state from any WebUI sidecar file and the deleted-session tombstone
 * honoured. Results are cached for 5 s per profile keyed on the database stamp.
 * `read` queries `state.db` on the listing worker so the event loop stays free
 * (TAL-920), for the list and the single-session lookups alike (TAL-923).
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AGENT_STORAGE_OK, cronSessionJobId, isCliSessionRow, normalizeAgentSessionSource, readImportableAgentSessionRowBatchesAsync, stateDbReadFailure, stateDbSessionReadAsync, stateDbSidebarSourceCountsAsync, withStateDbListingReads, type Dict, type DiscoveredCustomSource, type ReadRowsOptions, type SidebarSourceCounts, type SidebarSourceOwnership } from './state-db.js'
import { BUILTIN_GROUP_RAW_SOURCES } from './source-kind.js'
import type { AgentStorage, SidebarSourceDisplayMode } from '@maudecode/talaria-web-contracts'
import { latestLineageSidecar, sanitizeSessionRow, type ListParams } from './list.js'
import type { SessionStore } from './store.js'
import { str } from '../util.js'
import { looksLikeDefaultCliTitle } from './titles.js'
import { settledFileStatKey } from '../fs/stat.js'

export const CLI_VISIBLE_SESSION_LIMIT = 20
const BACKGROUND_PROJECT_CHIP_LIMIT = 200
const CACHE_TTL_S = 5
const CACHE_SLOT_LIMIT = 200
const BACKGROUND_KINDS = ['cron', 'webhook', 'kanban'] as const
/**
 * Sources kept out of the default interactive window: the background kinds, which have their own bounded passes, and
 * two kinds with none: one-shot `hermes -z` runs and third-party integration runs tagged `--source tool`, which
 * `hermes sessions list` also hides. A delegating agent or integration can start hundreds of these a day; inside the
 * window they push every CLI/TUI/Desktop conversation out (TAL-1379, TAL-1861). An explicit `sourceFilter` and an
 * exact-id lookup still reach them, and a saved alias of one comes back through that lookup.
 */
const INTERACTIVE_WINDOW_EXCLUDED_SOURCES: readonly string[] = [...BACKGROUND_KINDS, 'oneshot', 'tool']

export interface CliSessionsDeps {
  store: SessionStore
  profileHome: (profile: string) => string
  lastWorkspace: (profile: string) => string | Promise<string>
  profilesMatch: ListParams['profilesMatch']
  /** Python `_state_row_project_id`: the profile's Cron Jobs / Webhooks chip, or null when the profile has not opted into projects. */
  backgroundProjectId?: (kind: 'cron' | 'webhook', profile: string) => string | null | Promise<string | null>
  now: () => number
  log: (line: string) => void
}

export interface CliLoadOptions {
  sourceFilter?: string | null
  sessionIds?: readonly string[]
  /** TAL-1040: keep the looked-up rows that have no visible turn yet (receipt-proven Web diagnostic chats). */
  keepEmpty?: boolean
  /**
   * With `sessionIds`: the rows the sidebar would list for those ids, whatever their source and recency: Web-born rows
   * included and compression chains collapsed, as its listing passes do (TAL-923).
   */
  sidebarRows?: boolean
  /** TAL-3120: discovered custom raw source names excluded from the 20-row interactive window. */
  excludeCustomSources?: readonly string[]
  /** TAL-3120: enabled custom raw source names queried in their own bounded `BACKGROUND_PROJECT_CHIP_LIMIT + 1` window. */
  customSources?: readonly string[]
  /** TAL-3120: interactive built-in source ids currently in `'grouped'` mode, each queried in its own bounded window. */
  groupedBuiltins?: readonly ('cli' | 'messaging')[]
}

export interface CliSessionRead {
  rows: Dict[]
  truncated: ReadonlySet<string>
  /** False when row metadata could not be built, independently of SQLite storage health. */
  buildSucceeded: boolean
  /** TAL-785: whether state.db could serve the rows; a corrupt or outdated one explains an empty Agent list. */
  storage: AgentStorage
}

function dbStamp(path: string): string | null {
  try { return settledFileStatKey(path) } catch { return 'missing' }
}

/** The identity of a `state.db` and its WAL as they stand; null within the Agent's two-second write window. */
export function stateDbStamp(dbPath: string): string | null {
  const stamps = [dbStamp(dbPath), dbStamp(`${dbPath}-wal`)]
  return stamps.includes(null) ? null : stamps.join('\n')
}

interface CacheSlot {
  cacheKey: string
  key: string | null
  dbPath: string
  sourceFilter: string | null
  sessionIds: readonly string[] | null
  keepEmpty: boolean
  sidebarRows: boolean
  excludeCustomSources: readonly string[]
  customSources: readonly string[]
  groupedBuiltins: readonly ('cli' | 'messaging')[]
}
/** A query's rows, or the error a background kind's read failed with. */
type QueryResult = Dict[] | Error
/** Every query's result in `queries` order; null when there is no state.db, an Error when the interactive read failed. */
type QueryResults = QueryResult[] | null | Error

export class CliSessionSource {
  private readonly cache = new Map<string, CliSessionRead & { key: string; until: number }>()
  private readonly countsCache = new Map<string, { key: string; until: number; value: SidebarSourceCounts }>()
  constructor(private readonly deps: CliSessionsDeps) {}

  dbPath(profile: string): string { return join(this.deps.profileHome(profile), 'state.db') }

  invalidate(): void {
    this.cache.clear()
    this.countsCache.clear()
  }

  /** TAL-3120: cached visible-session counts per built-in `state.db` source and per discovered custom source. */
  async sidebarSourceCounts(profile: string, ownership?: SidebarSourceOwnership): Promise<SidebarSourceCounts> {
    const dbPath = this.dbPath(profile)
    const empty: SidebarSourceCounts = { builtins: { cli: 0, messaging: 0, cron: 0, webhook: 0, kanban: 0 }, custom: [] }
    if (!existsSync(dbPath)) return empty
    if (ownership) {
      if (!ownership.serverOwner) {
        const personId = ownership.personId
        if (!personId) return empty
        if (!Object.values(ownership.webOwners).includes(personId) && !Object.values(ownership.foreignOwners).includes(personId)) {
          return empty
        }
      }
      const tombstones = [...(await this.deps.store.backend.tombstones.all())].sort()
      const counts = await stateDbSidebarSourceCountsAsync(dbPath, tombstones, ownership)
      return { builtins: { ...counts.builtins }, custom: counts.custom.map((entry) => ({ ...entry })) }
    }
    const tombstones = [...(await this.deps.store.backend.tombstones.all())].sort()
    const stamp = stateDbStamp(dbPath)
    const now = this.deps.now()
    const cacheKey = `${profile}\0${tombstones.join('\0')}`
    const key = stamp === null ? null : `${dbPath}\n${stamp}\n${tombstones.join('\0')}`
    const hit = this.countsCache.get(cacheKey)
    if (key !== null && hit?.key === key && hit.until > now) {
      return { builtins: { ...hit.value.builtins }, custom: hit.value.custom.map((entry) => ({ ...entry })) }
    }
    const counts = await stateDbSidebarSourceCountsAsync(dbPath, tombstones)
    for (const [k, entry] of this.countsCache) if (entry.until <= now) this.countsCache.delete(k)
    if (key === null) this.countsCache.delete(cacheKey)
    else this.countsCache.set(cacheKey, { key, until: now + CACHE_TTL_S, value: counts })
    return { builtins: { ...counts.builtins }, custom: counts.custom.map((entry) => ({ ...entry })) }
  }

  /** TAL-3120: cached discovery of non-built-in `sessions.source` values in `state.db`. */
  async discoverCustomSources(profile: string): Promise<DiscoveredCustomSource[]> {
    return (await this.sidebarSourceCounts(profile)).custom
  }

  /** TAL-3120: read `profile` with the discovered custom sources and grouped built-ins implied by `sourceDisplay`. */
  async readForDisplay(profile: string, sourceDisplay: Readonly<Record<string, SidebarSourceDisplayMode>>, opts: CliLoadOptions = {}): Promise<CliSessionRead> {
    if (opts.sourceFilter || opts.sessionIds !== undefined) return this.read(profile, opts)
    const discovered = await this.discoverCustomSources(profile)
    const excludeCustomSources = discovered.map((entry) => entry.raw)
    const customSources = discovered.filter((entry) => (sourceDisplay[entry.id] ?? 'grouped') !== 'hidden').map((entry) => entry.raw)
    const groupedBuiltins: ('cli' | 'messaging')[] = []
    if (sourceDisplay.cli === 'grouped') groupedBuiltins.push('cli')
    if (sourceDisplay.messaging === 'grouped') groupedBuiltins.push('messaging')
    return this.read(profile, { ...opts, excludeCustomSources, customSources, groupedBuiltins })
  }

  /** Python `get_cli_sessions(profile=...)` for one profile; Claude Code imports are not projected here. */
  async load(profile: string, opts: CliLoadOptions = {}): Promise<Dict[]> {
    return (await this.read(profile, opts)).rows
  }

  /** `load` plus the source kinds whose rows stopped at the per-kind window, from the same read (TAL-482). */
  async read(profile: string, opts: CliLoadOptions = {}): Promise<CliSessionRead> {
    const slot = await this.slot(profile, opts)
    const hit = this.cached(slot)
    if (hit) return hit
    const now = this.deps.now()
    let results: QueryResults = null
    let storage = AGENT_STORAGE_OK
    try {
      if (existsSync(slot.dbPath)) {
        const batch = await readImportableAgentSessionRowBatchesAsync(slot.dbPath, this.queries(slot))
        results = batch.rows
        storage = batch.storage
        if (results[0] instanceof Error) throw results[0]
      }
    } catch (error) {
      results = error as Error
    }
    return (await withStateDbListingReads(() => this.store(slot, now, profile, results, storage)))
  }

  private async slot(profile: string, opts: CliLoadOptions): Promise<CacheSlot> {
    const dbPath = this.dbPath(profile)
    const sourceFilter = str(opts.sourceFilter).trim().toLowerCase() || null
    const sessionIds = opts.sessionIds ?? null
    const excludeCustomSources = [...new Set((opts.excludeCustomSources ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))].sort()
    const customSources = [...new Set((opts.customSources ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))].sort()
    const groupedBuiltins = [...new Set(opts.groupedBuiltins ?? [])].sort()
    const stamp = stateDbStamp(dbPath)
    const revision = await this.deps.store.index().then((index) => index.revision, () => '')
    const extraKey = excludeCustomSources.length || customSources.length || groupedBuiltins.length
      ? [excludeCustomSources, customSources, groupedBuiltins]
      : null
    return {
      cacheKey: JSON.stringify([profile, sourceFilter, sessionIds === null ? null : [...new Set(sessionIds)].sort(), opts.keepEmpty === true, opts.sidebarRows === true, extraKey]),
      key: stamp === null ? null : `${dbPath}\n${stamp}\n${revision}`,
      dbPath,
      sourceFilter,
      sessionIds,
      keepEmpty: opts.keepEmpty === true,
      sidebarRows: opts.sidebarRows === true,
      excludeCustomSources,
      customSources,
      groupedBuiltins,
    }
  }

  private cached(slot: CacheSlot): CliSessionRead | null {
    const hit = this.cache.get(slot.cacheKey)
    if (slot.key === null || hit?.key !== slot.key || hit.until <= this.deps.now()) return null
    return { rows: hit.rows.map((r) => ({ ...r })), truncated: hit.truncated, buildSucceeded: hit.buildSucceeded, storage: hit.storage }
  }

  /**
   * Build the rows, degrade a failed read or build to none with the Python log line, and cache the outcome. A failed
   * read, interactive or background, decides the storage state (`corrupt` first, else `unavailable`), since it can reach
   * a damaged page the probe never touched; a probe that alone could not read says nothing about rows that were served.
   */
  private async store(slot: CacheSlot, now: number, profile: string, results: QueryResults, probed: AgentStorage): Promise<CliSessionRead> {
    let rows: Dict[]
    let buildSucceeded = true
    const truncated = new Set<string>()
    const failures = results instanceof Error ? [results] : (results ?? []).filter((r): r is Error => r instanceof Error)
    const failed = failures.map(stateDbReadFailure)
    const storage = failed.find((s) => s.state === 'corrupt') ?? failed[0] ?? (probed.state === 'unavailable' ? AGENT_STORAGE_OK : probed)
    try {
      if (results instanceof Error) throw results
      if (results) ({ rows, buildSucceeded } = await this.build(profile, slot, results, truncated))
      else rows = []
    } catch (error) {
      this.deps.log(`[webui] get_cli_sessions() failed; check state.db schema or path (${slot.dbPath}): ${(error as Error).message}`)
      rows = []
      buildSucceeded = false
    }
    // Targeted lookups have many identities; retire expired entries and bound retained snapshots.
    for (const [key, hit] of this.cache) if (hit.until <= now) this.cache.delete(key)
    if (this.cache.size >= CACHE_SLOT_LIMIT) this.cache.delete(this.cache.keys().next().value!)
    if (slot.key === null) this.cache.delete(slot.cacheKey)
    else this.cache.set(slot.cacheKey, { key: slot.key, until: now + CACHE_TTL_S, rows, truncated, buildSucceeded, storage })
    return { rows: rows.map((r) => ({ ...r })), truncated, buildSucceeded, storage }
  }

  private queries(slot: CacheSlot): ReadRowsOptions[] {
    const { sourceFilter } = slot
    const log = this.deps.log
    if (slot.sessionIds !== null) return [{ sessionIds: slot.sessionIds, limit: null, excludeSources: slot.sidebarRows ? null : ['webui'], compressionChains: slot.sidebarRows, keepEmpty: slot.keepEmpty, log }]
    const interactiveLimit = sourceFilter === null ? CLI_VISIBLE_SESSION_LIMIT : BACKGROUND_PROJECT_CHIP_LIMIT
    const interactiveExcluded = sourceFilter === null
      ? [...new Set([
          ...INTERACTIVE_WINDOW_EXCLUDED_SOURCES,
          ...slot.excludeCustomSources,
          ...slot.customSources,
          ...slot.groupedBuiltins.flatMap((builtin) => [...BUILTIN_GROUP_RAW_SOURCES[builtin]]),
        ])]
      : null
    // A filtered read takes one row past its window too, so a single-source list knows more exist (TAL-482).
    const out: ReadRowsOptions[] = [{ limit: sourceFilter === null ? interactiveLimit : interactiveLimit + 1, excludeSources: interactiveExcluded, includeSources: sourceFilter === null ? null : [sourceFilter], log }]
    // One row past the cap tells the sidebar that more sessions of this kind exist than it lists (TAL-482).
    if (sourceFilter === null) {
      for (const kind of BACKGROUND_KINDS) out.push({ limit: BACKGROUND_PROJECT_CHIP_LIMIT + 1, excludeSources: null, includeSources: [kind], log })
      for (const builtin of slot.groupedBuiltins) out.push({ limit: BACKGROUND_PROJECT_CHIP_LIMIT + 1, excludeSources: null, includeSources: [...BUILTIN_GROUP_RAW_SOURCES[builtin]], log })
      for (const raw of slot.customSources) out.push({ limit: BACKGROUND_PROJECT_CHIP_LIMIT + 1, excludeSources: null, includeSources: [raw], log })
    }
    return out
  }

  /**
   * UI-owned metadata of saved WebUI sidecars, from the session index parsed once per
   * build; only a sidecar file the index does not list is read (TAL-920).
   */
  private sidecarMetaLookup(): (sid: string) => Promise<Dict | undefined> {
    const store = this.deps.store
    let persisted: Set<string> | null = null
    let indexed: Map<string, Dict> | null = null
    return async (sid) => {
      persisted ??= (await store.backend.ids())
      if (!persisted.has(sid)) return undefined
      if (indexed === null) {
        let entries: Dict[] = []
        try { entries = (await store.readIndexEntries()) } catch { /* every sidecar falls back to its file */ }
        indexed = new Map(entries.flatMap((entry) => { const row = sanitizeSessionRow(entry, store, 'index'); return row ? [[str(row.session_id), row] as const] : [] }))
      }
      const entry = indexed.get(sid)
      if (entry) return entry
      const session = (await store.loadMetadataOnly(sid))
      return session?.compact()
    }
  }

  private cronJobNames(home: string): Map<string, string> {
    const names = new Map<string, string>()
    try {
      const path = join(home, 'cron', 'jobs.json')
      if (!existsSync(path)) return names
      const data = JSON.parse(readFileSync(path, 'utf8')) as { jobs?: { id?: unknown; name?: unknown }[] }
      for (const job of data.jobs ?? []) if (job.id && job.name) names.set(str(job.id), str(job.name))
    } catch { /* degrade to the generic title */ }
    return names
  }

  private async build(profile: string, slot: CacheSlot, results: QueryResult[], truncated: Set<string>): Promise<Pick<CliSessionRead, 'rows' | 'buildSucceeded'>> {
    const { sourceFilter } = slot
    const home = this.deps.profileHome(profile)
    let workspace: string | null = null
    const cliWorkspace = async (): Promise<string> => { workspace ??= (await this.deps.lastWorkspace(profile)); return workspace }
    let cronNames: Map<string, string> | null = null
    let cronAdmissions: Map<string, string> | null = null
    const cronTitle = async (sid: string): Promise<string | null> => {
      cronNames ??= this.cronJobNames(home)
      cronAdmissions ??= await stateDbSessionReadAsync(new Map<string, string>(), 'stateDbCronJobIds', slot.dbPath)
      const jobId = cronSessionJobId(sid, cronNames.keys(), cronAdmissions)
      return jobId === null ? null : cronNames.get(jobId) ?? null
    }
    const sidecarMeta = this.sidecarMetaLookup()
    const tombstone = (await this.deps.store.backend.tombstones.all())
    const out: Dict[] = []
    const seen = new Set<string>()
    // Memoised per scan (Python `_cron_pid` / `_webhook_pid`): one projects.json read per kind, not per row.
    const projectIds = new Map<'cron' | 'webhook', string | null>()
    const projectFor = async (kind: 'cron' | 'webhook'): Promise<string | null> => {
      if (!projectIds.has(kind)) { try { projectIds.set(kind, (await this.deps.backgroundProjectId?.(kind, profile)) ?? null) } catch { projectIds.set(kind, null) } }
      return projectIds.get(kind) ?? null
    }
    const toRow = async (row: Dict, sourceTag: string, defaultTitle: string): Promise<Dict> => {
      const sid = str(row.id)
      const meta = normalizeAgentSessionSource(row.source || sourceTag)
      let title = str(row.title) || null
      if (!title && sourceTag === 'cron') title = await cronTitle(sid) ?? title
      const lineage = Array.isArray(row._lineage_ids) ? row._lineage_ids.filter((id): id is string => typeof id === 'string') : null
      const lineageIds = lineage ?? [sid]
      const metadata = new Map(await Promise.all(lineageIds.map(async (id) => [id, await sidecarMeta(id)] as const)))
      const sidecar = latestLineageSidecar(lineageIds, profile, (id) => metadata.get(id), this.deps.profilesMatch)
      if (sidecar?.title && (!lineage || !title || !looksLikeDefaultCliTitle(sidecar))) title = str(sidecar.title)
      return {
        session_id: sid, title: title ?? defaultTitle, workspace: (lineage && str(sidecar?.workspace)) || (await cliWorkspace()), model: row.model || null,
        message_count: Number(row.message_count) || Number(row.actual_message_count) || 0,
        created_at: row.started_at, updated_at: row.last_activity ?? row.started_at, pinned: Boolean(sidecar?.pinned), archived: Boolean(sidecar?.archived),
        project_id: sourceTag === 'cron' || sourceTag === 'webhook' ? await projectFor(sourceTag) : lineage ? str(sidecar?.project_id) || null : null, profile, source_tag: sourceTag, raw_source: row.raw_source ?? meta.raw_source,
        user_id: row.user_id ?? null, chat_id: row.chat_id ?? row.origin_chat_id ?? null, chat_type: row.chat_type ?? null, thread_id: row.thread_id ?? null,
        session_key: row.session_key ?? null, platform: row.platform ?? null,
        session_source: row.session_source ?? meta.session_source, source_label: row.source_label ?? meta.source_label,
        parent_session_id: row.parent_session_id ?? null, parent_title: row.parent_title ?? null, parent_source: row.parent_source ?? null,
        relationship_type: row.relationship_type ?? null, _parent_lineage_root_id: row._parent_lineage_root_id ?? null,
        end_reason: row.end_reason ?? null, actual_message_count: row.actual_message_count ?? null, user_message_count: row.actual_user_message_count ?? null,
        _lineage_root_id: row._lineage_root_id ?? null, _lineage_tip_id: row._lineage_tip_id ?? null, _compression_segment_count: row._compression_segment_count ?? null,
        _lineage_ids: row._lineage_ids ?? null,
        is_cli_session: isCliSessionRow({ ...row, ...meta }),
      }
    }
    const interactiveLimit = sourceFilter === null ? CLI_VISIBLE_SESSION_LIMIT : BACKGROUND_PROJECT_CHIP_LIMIT
    const interactive = results[0] as Dict[]
    if (sourceFilter !== null && interactive.length > interactiveLimit) truncated.add(sourceFilter)
    for (const row of sourceFilter === null ? interactive : interactive.slice(0, interactiveLimit)) {
      const sid = str(row.id)
      const source = str(row.source) || 'cli'
      if (source === 'webui' && tombstone.has(sid) && !await this.deps.store.backend.exists(sid)) continue
      out.push(await toRow(row, source, `${source.charAt(0).toUpperCase()}${source.slice(1)} Session`))
      seen.add(sid)
    }
    if (sourceFilter !== null) return { rows: out, buildSucceeded: true }
    let buildSucceeded = true
    let offset = 1
    for (const kind of BACKGROUND_KINDS) {
      try {
        const rows = results[offset++] ?? []
        if (rows instanceof Error) throw rows
        if (rows.length > BACKGROUND_PROJECT_CHIP_LIMIT) truncated.add(kind)
        for (const row of rows.slice(0, BACKGROUND_PROJECT_CHIP_LIMIT)) {
          const sid = str(row.id)
          if (seen.has(sid) || (str(row.source) || kind).trim().toLowerCase() !== kind) continue
          out.push(await toRow(row, kind, `${kind.charAt(0).toUpperCase()}${kind.slice(1)} Session`))
          seen.add(sid)
        }
      } catch (error) {
        buildSucceeded = false
        this.deps.log(`[webui] ${kind} sidebar second pass failed: ${(error as Error).message}`)
      }
    }
    for (const builtin of slot.groupedBuiltins) {
      try {
        const rows = results[offset++] ?? []
        if (rows instanceof Error) throw rows
        if (rows.length > BACKGROUND_PROJECT_CHIP_LIMIT) truncated.add(builtin)
        const allowed = BUILTIN_GROUP_RAW_SOURCES[builtin]
        for (const row of rows.slice(0, BACKGROUND_PROJECT_CHIP_LIMIT)) {
          const sid = str(row.id)
          const raw = str(row.source) || builtin
          if (seen.has(sid) || !allowed.has(raw.trim().toLowerCase())) continue
          const meta = normalizeAgentSessionSource(raw)
          out.push(await toRow(row, raw, `${meta.source_label} Session`))
          seen.add(sid)
        }
      } catch (error) {
        buildSucceeded = false
        this.deps.log(`[webui] ${builtin} grouped sidebar pass failed: ${(error as Error).message}`)
      }
    }
    for (const raw of slot.customSources) {
      try {
        const rows = results[offset++] ?? []
        if (rows instanceof Error) throw rows
        if (rows.length > BACKGROUND_PROJECT_CHIP_LIMIT) truncated.add(`source:${raw}`)
        for (const row of rows.slice(0, BACKGROUND_PROJECT_CHIP_LIMIT)) {
          const sid = str(row.id)
          if (seen.has(sid) || (str(row.source) || raw).trim().toLowerCase() !== raw) continue
          if (tombstone.has(sid) && !await this.deps.store.backend.exists(sid)) continue
          const meta = normalizeAgentSessionSource(raw)
          out.push(await toRow(row, raw, `${meta.source_label} Session`))
          seen.add(sid)
        }
      } catch (error) {
        buildSucceeded = false
        this.deps.log(`[webui] ${raw} custom source sidebar pass failed: ${(error as Error).message}`)
      }
    }
    return { rows: out, buildSucceeded }
  }
}
