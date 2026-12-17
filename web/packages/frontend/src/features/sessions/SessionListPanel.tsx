import { Fragment, memo, useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent } from 'react'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive, ArchiveRestore, GitBranch, Search } from 'lucide-react'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import type { SessionRow, SidebarGroup, SidebarGroupKind } from '@maudecode/talaria-web-contracts'
import { PanelSearch } from '../../shell/PanelSearch'
import { cn } from '../../ui/cn'
import { useDebounced } from '../../lib/useDebounced'
import { HelpTip } from '../../ui/Field'
import { SectionHeader } from '../../ui/List'
import { Dialog } from '../../ui/Dialog'
import { useProjectsQuery } from '../../app/queries'
import { useSettingIntents, useSettingsQuery } from '../../app/settings'
import { OUTSIDE_SOURCE_SETTING_KEYS, SESSIONS_BULK_MAX } from '@maudecode/talaria-web-contracts'
import { SessionActions, SessionContextMenu, SessionMenuItems } from './SessionContextMenu'
import { SessionSelectionBar } from './SessionSelectionBar'
import { ContextMenu } from '../../ui/Menu'
import { NO_PROJECT, SessionFilterMenu, type SessionSource } from './SessionFilterMenu'
import { closeMobileSidebar } from '../../shell/useShellState'
import { inTextField } from '../../shell/useShortcuts'
import { useLocale } from '../../i18n/useLocale'
import { showToast } from '../toast/toast'
import { useResourceEffects, withEffects, withRestored } from './useResourceMutation'
import { useSessionArchive } from './useSessionArchive'
import { useSessionPin } from './useSessionPin'
import { getStreamContext, useStreamContext } from '../../stream/connection'
import { randomHex } from '../../lib/randomHex'
import { MotionList } from '../../ui/MotionList'
import { SwapText } from '../../ui/SwapText'
import { currentLocale } from '../../i18n/runtime'
import { formatDateTime } from '../../i18n/units'

const SESSION_DRAG_TYPE = 'application/x-talaria-session-pin'
const DAYS_IN_WEEK = 7

function localCalendarDay(date: Date): number {
  // Use the local date's UTC ordinal so a 23- or 25-hour day still counts as one day.
  return new Date(0).setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
}

/** TAL-3121: the collapsible group a `grouped` outside source files under (`docs/CONTRACTS.md`): `scheduled` for `cron`, else its id. */
const sourceGroupKind = (id: string): SidebarGroupKind => (id === 'cron' ? 'scheduled' : id)

/**
 * Session rows as the user's pending writes show them: resource effects applied, and each row filed by this tab's own
 * unconfirmed Settings write until the server's next list converges: (TAL-2159) a row whose `visibility_setting` switch it
 * turns off hidden, and (TAL-3121) a row whose `source_display_id` it moves hidden, under its source's section, or into
 * Recents. Without such a write the server's rows and `sidebar_group` stand.
 */
function useShownSessionRows() {
  const effects = useResourceEffects()
  const pending = useSettingIntents([...OUTSIDE_SOURCE_SETTING_KEYS, 'sidebar_source_display'])
  const modes = pending.sidebar_source_display as Record<string, string> | undefined
  return (rows: readonly SessionRow[]) => withEffects(rows, (r) => `session:${r.session_id}`, effects).flatMap((r): SessionRow[] => {
    if (r.visibility_setting && pending[r.visibility_setting] === false) return []
    const source = r.source_display_id
    const mode = source ? modes?.[source] : undefined
    if (!source || !mode) return [r]
    if (mode === 'hidden') return []
    const own = sourceGroupKind(source)
    if (mode === 'inline' && r.sidebar_group === own) return [{ ...r, sidebar_group: r.archived ? null : r.pinned ? 'pinned' : 'recent' }]
    if (mode === 'grouped' && r.sidebar_group !== own) return [{ ...r, sidebar_group: own }]
    return [r]
  })
}

export function useSessionListQuery(params: api.SessionListParams = {}) {
  return useQuery({ queryKey: keys.sessions.list(params as Record<string, string | boolean | number | undefined>), queryFn: ({ signal }) => api.fetchSessions(params, signal), staleTime: 10_000 })
}


export function relativeTime(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return m.session_time_unknown()
  const tsMs = ts * 1000
  const date = new Date(tsMs)
  const today = new Date(now)
  const daysAgo = localCalendarDay(today) - localCalendarDay(date)
  if (daysAgo <= 0) {
    const diff = Math.max(0, now - tsMs)
    const minute = 60_000
    const hour = 60 * minute
    if (diff < hour) return m.session_time_minutes_ago({ n: Math.max(1, Math.floor(diff / minute)) })
    return m.session_time_hours_ago({ n: Math.floor(diff / hour) })
  }
  if (daysAgo <= DAYS_IN_WEEK) return m.session_time_days_ago({ n: daysAgo })
  if (daysAgo < 2 * DAYS_IN_WEEK) return m.session_time_last_week()
  const options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }
  if (date.getFullYear() !== today.getFullYear()) options.year = 'numeric'
  return formatDateTime(currentLocale(), date, options)
}

type DateGroupId = 'pinned' | 'today' | 'yesterday' | 'week' | 'older'
/** A local date group (`DateGroupId`), or the `kind` of one of the server's collapsible groups (TAL-1639, TAL-3121). */
type GroupId = SidebarGroupKind

const DATE_GROUP_LABEL: Record<DateGroupId, () => string> = {
  pinned: () => m.session_time_bucket_pinned(),
  today: () => m.session_time_bucket_today(),
  yesterday: () => m.session_time_bucket_yesterday(),
  week: () => m.session_time_bucket_this_week(),
  older: () => m.session_time_bucket_older(),
}
const DATE_GROUP_ORDER = Object.keys(DATE_GROUP_LABEL) as DateGroupId[]
const isDateGroup = (id: GroupId): id is DateGroupId => id in DATE_GROUP_LABEL
/** The built-in collapsible groups' localized captions; a discovered source's group shows the server's title. */
const KNOWN_GROUP_LABEL: Partial<Record<string, () => string>> = {
  scheduled: () => m.session_group_scheduled(),
  webhook: () => m.session_group_webhook(),
  cli: () => m.settings_label_external_sessions(),
  claude_code: () => m.settings_label_claude_code_sessions(),
  messaging: () => m.settings_label_messaging_sessions(),
  kanban: () => m.settings_label_kanban_sessions(),
}

/** TAL-1639, TAL-3121: one of the server's collapsible groups, shown as a collapsed disclosure after the date groups. */
interface Disclosure { kind: SidebarGroupKind; label: string; count: string }
/** An older server's collapsible groups, which its `sidebar_groups` does not mark (TAL-1639). */
const LEGACY_DISCLOSURES: readonly SidebarGroupKind[] = ['scheduled', 'webhook']
interface ListCounts { scheduled_session_count?: number; scheduled_sessions_truncated?: boolean; webhook_session_count?: number; webhook_sessions_truncated?: boolean }

/**
 * TAL-3121: the disclosures the list shows, in the server's order: each `sidebar_groups` entry marked `collapsible`
 * (Scheduled and Webhook with their own counts from an older server that marks none), then the groups of rows this
 * tab's pending Settings write files under a source's section, by their source's label and shown row count.
 */
function sidebarDisclosures(groups: readonly SidebarGroup[] | undefined, list: ListCounts | undefined, rows: readonly SessionRow[], sourceLabel: (kind: SidebarGroupKind) => string | undefined): Disclosure[] {
  const count = (n: number, truncated: boolean | undefined) => `${n.toLocaleString(currentLocale())}${truncated ? '+' : ''}`
  const label = (kind: SidebarGroupKind, title?: string) => KNOWN_GROUP_LABEL[kind]?.() ?? title ?? sourceLabel(kind) ?? kind
  const served: Disclosure[] = groups?.some((g) => g.collapsible !== undefined)
    ? groups.filter((g) => g.collapsible).map((g) => ({ kind: g.kind, label: label(g.kind, g.title), count: count(g.count ?? 0, g.truncated) }))
    : [
      { kind: 'scheduled', label: label('scheduled'), count: count(list?.scheduled_session_count ?? 0, list?.scheduled_sessions_truncated) },
      { kind: 'webhook', label: label('webhook'), count: count(list?.webhook_session_count ?? 0, list?.webhook_sessions_truncated) },
    ]
  const pending = [...new Set(rows.flatMap((r) => r.sidebar_group && r.sidebar_group !== 'pinned' && r.sidebar_group !== 'recent' && !served.some((d) => d.kind === r.sidebar_group) ? [r.sidebar_group] : []))]
  return [...served, ...pending.map((kind) => ({ kind, label: label(kind), count: count(rows.filter((r) => r.sidebar_group === kind).length, false) }))]
}
/** Rows a closed-search disclosure previews before View all, as in the App sidebar. */
const DISCLOSURE_PREVIEW = 5
/** A status line in the list, inset like a session row (8px, 12px on a phone) so it aligns with the titles. */
const LIST_NOTE = 'px-2 py-2 text-sm text-muted max-[641px]:px-3'

/** Spoken status for a row that needs the user; the server names the kind. */
const attentionLabel = (kind: string | undefined) => kind === 'approval' ? m.session_attention_approval_title() : kind === 'clarify' ? m.session_attention_clarify_title() : kind === 'decision' ? m.session_attention_decision_title() : m.session_attention_generic_title()

/**
 * Files rows under the server's Pinned group and its collapsible `disclosures` (TAL-1534, TAL-1639, TAL-3121), the rest
 * under local-date groups by the server's `sort_ts`, keeping the server's order inside each group (TAL-306).
 */
export function groupSessionRows(rows: SessionRow[], now = Date.now(), disclosures: readonly SidebarGroupKind[] = LEGACY_DISCLOSURES): { id: GroupId; rows: SessionRow[] }[] {
  const today = localCalendarDay(new Date(now))
  const byGroup = new Map<GroupId, SessionRow[]>()
  for (const r of rows) {
    let g: GroupId
    if (r.sidebar_group === 'pinned' || (r.sidebar_group && disclosures.includes(r.sidebar_group))) {
      g = r.sidebar_group
    } else {
      const daysAgo = today - localCalendarDay(new Date(r.sort_ts * 1000))
      g = daysAgo <= 0 ? 'today' : daysAgo === 1 ? 'yesterday' : daysAgo <= DAYS_IN_WEEK ? 'week' : 'older'
    }
    const grouped = byGroup.get(g)
    if (grouped) grouped.push(r)
    else byGroup.set(g, [r])
  }
  return [...DATE_GROUP_ORDER, ...disclosures].flatMap((id) => { const grouped = byGroup.get(id); return grouped ? [{ id, rows: grouped }] : [] })
}

/**
 * TAL-1151, TAL-2478: the server's nesting. A row with a `sidebar_parent_session_id` shows only under that parent, which
 * lists it in `sidebar_children`; a row the user's pending write hides takes its nested rows with it.
 */
function sidebarTree(rows: readonly SessionRow[]): { roots: SessionRow[]; children: Map<string, SessionRow[]> } {
  const byId = new Map(rows.map((r) => [r.session_id, r]))
  const roots = rows.filter((r) => !r.sidebar_parent_session_id)
  return { roots, children: new Map(roots.map((r) => [r.session_id, (r.sidebar_children ?? []).flatMap((id) => byId.get(id) ?? [])])) }
}

/** The existing sidebar row, memoized so unchanged server rows retain their rendered subtree. */
export const SessionListItem = memo(function SessionListItem({ row, active, proj, preview, timeLabel, onArchive, selection, onDragStart, onDragEnd, nested = false, timeMotion }: {
  row: SessionRow
  /** TAL-1151: shown under its parent row. */
  nested?: boolean
  active: boolean
  proj: Awaited<ReturnType<typeof api.fetchProjects>>['projects'][number] | undefined
  preview: string | undefined
  timeLabel: string
  timeMotion?: { previous: string; enabled: boolean } | undefined
  onArchive: (row: SessionRow, archived: boolean) => void
  selection?: { selected: boolean; disabled: boolean; onSelect: () => void }
  onDragStart?: (event: DragEvent<HTMLAnchorElement>, row: SessionRow) => void
  onDragEnd?: () => void
}) {
  useLocale()
  const id = useId()
  const item = useRef<HTMLDivElement>(null)
  const displayTitle = row.title || m.untitled()
  // TAL-2153: the server sends `meta` only for detailed density; the message count is the one part formatted here.
  const meta = row.meta?.map((part) => typeof part === 'number' ? m.session_meta_messages({ n: part }) : part).join(' · ')
  const content = (<>
      <div className="session-text" id={`${id}-text`}>
        <div className="session-title-row">
          <span className="session-title" title={displayTitle}>{displayTitle}</span>
          {row.worktree_branch && <span className="session-worktree-badge" role="img" aria-label={`${m.session_worktree_badge()}: ${row.worktree_branch}`} title={`${m.session_worktree_badge()}: ${row.worktree_branch}`}><GitBranch size={12} aria-hidden="true" /></span>}
          {proj && <span className="session-project-dot" style={{ background: proj.color ?? 'var(--blue)' }} title={proj.name} />}
          <SwapText className="session-time" text={timeLabel} initialText={timeMotion?.previous} animate={timeMotion?.enabled ?? false} />
        </div>
        {meta && <div className="truncate text-xs text-muted" title={meta}>{meta}</div>}
        {preview && <div className="session-search-preview truncate text-[11px] text-muted" title={m.session_search_content_matches()}>{preview}</div>}
      </div>
  </>)
  if (selection) return <div role="listitem" data-motion-key={row.session_id}>
    <button type="button" role="checkbox" aria-checked={selection.selected} disabled={selection.disabled} onClick={selection.onSelect} className={cn('session-item w-full text-left pointer-coarse:min-h-11', nested && 'session-item-nested', selection.selected && 'active')} data-sid={row.session_id}>
      {content}<span aria-hidden="true">{selection.selected ? '✓' : ''}</span>
    </button>
  </div>
  // TAL-1120: the wrapper is the list item, so the anchor keeps its link role; its name skips the nested action buttons.
  // TAL-699: right-click or long-press on the row opens the kebab's items; a click still navigates.
  return (
    <div role="listitem" ref={item} data-motion-key={row.session_id}>
      <ContextMenu label={m.session_menu()} trigger={<Link
        to="/session/$sessionId"
        params={{ sessionId: row.session_id }}
        // TAL-1922: a content hit opens at the message it matched.
        search={row.match_message_key ? { msg: row.match_message_key } : {}}
        onClick={closeMobileSidebar}
        draggable={!!onDragStart && row.can_pin && !row.read_only}
        onDragStart={(event) => { if (onDragStart) onDragStart(event, row); else event.preventDefault() }}
        onDragEnd={onDragEnd}
        aria-labelledby={`${id}-text ${id}-status`}
        data-sid={row.session_id}
        data-source={row.is_cli_session ? (row.source_label ?? 'CLI') : undefined}
        aria-current={active ? 'page' : undefined}
        className={cn('session-item', nested && 'session-item-nested', active && 'active', row.is_streaming && 'streaming', row.is_cli_session && 'cli-session', row.attention && 'needs-attention', row.archived && 'archived')}
      >
        {content}
        {/* The row's left edge shows status by color; this says it in words (TAL-365). */}
        <span className="sr-only" id={`${id}-status`}>{row.is_streaming ? m.status_streaming() : row.attention ? attentionLabel(row.attention.kind) : null}</span>
        <div className="session-actions">
          {row.can_archive && <button type="button" className="session-archive-toggle" title={row.archived ? m.session_restore() : m.session_batch_archive()} aria-label={row.archived ? m.session_restore() : m.session_batch_archive()} onClick={(e) => { e.preventDefault(); e.stopPropagation(); onArchive(row, !row.archived) }}>
            {row.archived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />}
          </button>}
          <SessionContextMenu row={row} active={active} />
        </div>
      </Link>}>
        <SessionMenuItems row={row} active={active} anchor={item} />
      </ContextMenu>
    </div>
  )
})

export function SessionListPanel() {
  useLocale()
  const params: { sessionId?: string } = useParams({ strict: false })
  const activeId = params.sessionId ?? null
  const qc = useQueryClient()
  const [filter, setFilter] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [source, setSource] = useState<SessionSource>('webui')
  const [project, setProject] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  // TAL-606: select mode and its chosen ids, device-local; only rows the list shows count as selected. `session` names one
  // visit to select mode, so a bulk result that lands after Done and Select again leaves the new selection alone.
  const [select, setSelect] = useState<{ session: string; ids: string[] } | null>(null)
  const selected = select?.ids ?? []
  const setSelected = (next: (ids: string[]) => string[]) => setSelect((cur) => cur && { ...cur, ids: next(cur.ids) })
  // TAL-2478: the server lists only the chosen source tab, project and archive state.
  const projectParam = project === NO_PROJECT ? 'none' : (project ?? undefined)
  const listParams: api.SessionListParams = { sidebar_source: source, ...(projectParam ? { project_id: projectParam } : {}), ...(showArchived ? { include_archived: true } : {}) }
  const list = useSessionListQuery(listParams)
  const projects = useProjectsQuery()
  const data = list.data
  const effects = useResourceEffects()
  const shown = useShownSessionRows()
  // The user's own pending archive or move takes a row (and its nested rows) out of this view at once; a refusal
  // brings it back, and the server's next list converges.
  const leavesView = (r: SessionRow) => {
    const pending = effects[`session:${r.session_id}`]?.fields
    if (!pending) return false
    if (!showArchived && pending.archived === true) return true
    return projectParam !== undefined && 'project_id' in pending && (projectParam === 'none' ? !!pending.project_id : pending.project_id !== projectParam)
  }
  // TAL-3252: a chat an Undo restores shows at once, at its place in the server's newest-first order, until the list holds
  // it; only a list of its own source tab and project takes it.
  const listsRow = (r: SessionRow) => (r.sidebar_source ?? 'webui') === source && (projectParam === undefined || (projectParam === 'none' ? !r.project_id : r.project_id === projectParam))
  const rows = shown(withRestored(data?.sessions ?? [], (r) => `session:${r.session_id}`, effects, listsRow, (restored, listed) => listed.sort_ts < restored.sort_ts)).filter((r) => !leavesView(r))
  const tree = sidebarTree(rows)
  // The server counts each tab (a nested row in its parent's); an optimistic write that hides a row takes it and its nested rows off at once.
  const shownIds = new Set(rows.map((r) => r.session_id))
  const tabCount = (cli: boolean) => ((cli ? data?.cli_session_count : data?.webui_session_count) ?? 0)
    - (data?.sessions ?? []).reduce((n, r) => (!r.sidebar_parent_session_id && (r.sidebar_source === 'cli') === cli && !shownIds.has(r.session_id) ? n + 1 + (r.sidebar_children?.length ?? 0) : n), 0)
  const cliCount = tabCount(true)
  // TAL-308: the server searches within the listed project, source tab and archive state, from two characters.
  const term = filter.trim()
  const searching = term.length >= 2
  const q = useDebounced(term, 200)
  const [retainSearchMatches, setRetainSearchMatches] = useState(false)
  const searchFilters: api.SessionSearchFilters = { project_id: projectParam, sidebar_source: source, include_archived: showArchived }
  const search = useQuery({ queryKey: keys.sessions.search(q, searchFilters), queryFn: ({ signal }) => api.searchSessions(q, searchFilters, 5, signal), enabled: q.length >= 2, staleTime: 15_000,
    // Retain matches only within the same source, project and archive scope.
    placeholderData: (previous, query) => {
      const before = query?.queryKey[3] as api.SessionSearchFilters | undefined
      return retainSearchMatches && before?.project_id === searchFilters.project_id && before?.sidebar_source === searchFilters.sidebar_source && before?.include_archived === searchFilters.include_archived ? keepPreviousData(previous) : undefined
    },
  })
  // Disabled short-term queries never replace Query's previous data. A field cut below two characters drops the
  // matches at once; they re-arm only with a real result for the current term.
  if ((!searching || q.length < 2) && retainSearchMatches) setRetainSearchMatches(false)
  else if (searching && q === term && search.data && !search.isPlaceholderData && !retainSearchMatches) setRetainSearchMatches(true)
  const webuiCount = tabCount(false)
  // TAL-785: the server says when state.db could not serve the Agent sessions; an empty list alone would read as deleted history.
  const storage = data?.agent_storage
  const storageNotice = storage?.state === 'corrupt' ? m.agent_storage_corrupt() : storage?.state === 'unavailable' ? m.agent_storage_unavailable() : storage?.state === 'outdated' ? m.agent_storage_outdated() : null
  const projectList = withEffects(projects.data?.projects ?? [], (p) => `project:${p.project_id}`, effects)
  const projectsById = new Map(projectList.map((p) => [p.project_id, p]))
  const filterDetail = project === NO_PROJECT ? m.project_unassigned() : project ? projectsById.get(project)?.name : undefined
  // A search shows only the server's matches; until they arrive the list waits for them.
  const matches = searching && q.length >= 2 && (retainSearchMatches || q === term) ? search.data : undefined
  const { roots: filtered, children } = !searching ? tree : sidebarTree(matches ? shown(matches.sessions).filter((r) => !leavesView(r)) : [])
  const searchWaiting = searching && !matches
  const previews = new Map((matches?.sessions ?? []).flatMap((r) => (r.match_preview ? [[r.session_id, r.match_preview] as const] : [])))
  // TAL-3121: the server's collapsible groups, a search's own after the list's.
  const sourceLabels = useSettingsQuery(['sidebar_sources']).data?.sidebar_sources
  const disclosures = sidebarDisclosures([...(data?.sidebar_groups ?? []), ...(matches?.sidebar_groups ?? []).filter((g) => !data?.sidebar_groups.some((l) => l.kind === g.kind))], data, filtered, (kind) => sourceLabels?.find((s) => sourceGroupKind(s.id) === kind)?.label)
  const disclosureKinds = disclosures.map((d) => d.kind)
  const isDisclosure = (id: GroupId) => !isDateGroup(id)
  const groupLabel = (id: GroupId) => isDateGroup(id) ? DATE_GROUP_LABEL[id]() : disclosures.find((d) => d.kind === id)?.label ?? id
  const groups = groupSessionRows(filtered, undefined, disclosureKinds).map((g) => ({ ...g, label: groupLabel(g.id) }))
  const context = useStreamContext()
  const pin = useSessionPin()
  const scope = JSON.stringify([filter, project, source, showArchived])
  const [drag, setDrag] = useState<{ id: string; token: string; context: object; scope: string; list: typeof data; search: typeof search.data } | null>(null)
  const [dropTarget, setDropTarget] = useState<boolean | null>(null)
  const dragFocus = useRef<{ id: string; element: HTMLElement; context: object } | null>(null)
  // Group moves remount rows; retain existing focus through the optimistic move and rollback.
  useLayoutEffect(() => {
    const focus = dragFocus.current
    if (!focus) return
    if (focus.context !== context || (document.activeElement !== focus.element && (focus.element.isConnected || document.activeElement !== document.body))) { dragFocus.current = null; return }
    const item = [...document.querySelectorAll<HTMLElement>('#sessionList [data-sid]')].find((item) => item.dataset.sid === focus.id)
    const body = item?.closest<HTMLElement>('.session-date-body')
    const next = body?.style.display === 'none' ? body.parentElement?.querySelector<HTMLElement>('.session-date-header') : item
    if (next) { next.focus({ preventScroll: true }); dragFocus.current = { ...focus, element: next } }
    else dragFocus.current = null
  })
  const mutableRow = (id: string) => filtered.find((row) => row.session_id === id && row.can_pin && !row.read_only
    && data?.sessions.some((r) => r.session_id === id && r.can_pin && !r.read_only && (!r.profile || r.profile === data.active_profile)))
  const dragRow = drag?.context === context && drag.scope === scope && drag.list === data && drag.search === search.data
    ? mutableRow(drag.id)
    : undefined
  // A replacement snapshot or context retires this gesture, even if the same ID returns later.
  if (drag && !dragRow) { setDrag(null); setDropTarget(null) }
  const endDrag = () => { setDrag(null); setDropTarget(null) }
  const startDrag = (event: DragEvent<HTMLAnchorElement>, row: SessionRow) => {
    if (!mutableRow(row.session_id) || list.isError || search.isPlaceholderData || (event.target as Element).closest('button')) { event.preventDefault(); return }
    const token = randomHex()
    event.dataTransfer.clearData()
    event.dataTransfer.setData(SESSION_DRAG_TYPE, token)
    event.dataTransfer.effectAllowed = 'move'
    setDrag({ id: row.session_id, token, context, scope, list: data, search: search.data })
  }
  const acceptsDrop = (event: DragEvent, pinned: boolean) => !!dragRow && !!drag
    && !list.isError && !search.isPlaceholderData && drag.context === getStreamContext()
    && qc.getQueryData(keys.sessions.list(listParams as Record<string, string | boolean | undefined>)) === drag.list
    && (q.length < 2 || qc.getQueryData(keys.sessions.search(q, searchFilters)) === drag.search)
    && event.dataTransfer.types.length === 1 && event.dataTransfer.types.includes(SESSION_DRAG_TYPE)
    && (dragRow.sidebar_group === 'pinned') !== pinned
  const dropHandlers = (pinned: boolean) => ({
    onDragOver: (event: DragEvent) => {
      if (!acceptsDrop(event, pinned)) return
      event.preventDefault(); event.stopPropagation()
      event.dataTransfer.dropEffect = 'move'
      setDropTarget(pinned)
    },
    onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null) },
    onDrop: (event: DragEvent) => {
      event.preventDefault(); event.stopPropagation()
      if (event.dataTransfer.getData(SESSION_DRAG_TYPE) === drag?.token && acceptsDrop(event, pinned)) {
        const focused = document.activeElement
        if (focused instanceof HTMLElement && focused.closest('[data-sid]')?.getAttribute('data-sid') === drag.id) dragFocus.current = { id: drag.id, element: focused, context }
        pin.mutate({ id: drag.id, pinned })
      }
      endDrag()
    },
  })
  // Empty targets exist only during an internal gesture; ordinary visits keep the existing groups.
  if (dragRow && !groups.some((g) => g.id === 'pinned')) groups.unshift({ id: 'pinned', label: DATE_GROUP_LABEL.pinned(), rows: [] })
  if (dragRow && groups.every((g) => g.id === 'pinned' || isDisclosure(g.id))) groups.splice(groups.findIndex((g) => g.id === 'pinned') + 1, 0, { id: 'today', label: m.session_unpin(), rows: [] })
  // Disclosures start collapsed, each kind until the user opens it; a search opens them on every match, as in the App sidebar.
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const collapsedByUser = (id: GroupId) => collapsedGroups[id] ?? isDisclosure(id)
  const isCollapsed = (id: GroupId) => !(searching && isDisclosure(id)) && collapsedByUser(id)
  const shownRows = (g: { id: GroupId; rows: SessionRow[] }) => (isDisclosure(g.id) && !searching ? g.rows.slice(0, DISCLOSURE_PREVIEW) : g.rows)
  // View all closes when a row in it opens another session.
  const [viewAll, setViewAll] = useState<{ id: SidebarGroupKind; at: string | null } | null>(null)
  if (viewAll && viewAll.at !== activeId) setViewAll(null)
  const viewAllGroup = viewAll ? groups.find((g) => g.id === viewAll.id) : undefined
  const navIds = groups.flatMap((g) => (isCollapsed(g.id) ? [] : shownRows(g).flatMap((r) => [r.session_id, ...(children.get(r.session_id) ?? []).map((c) => c.session_id)])))
  const archive = useSessionArchive()
  const withNested = (r: SessionRow) => [r, ...(children.get(r.session_id) ?? [])]
  const selectedRows = filtered.flatMap(withNested).filter((r) => canSelect(r) && selected.includes(r.session_id))
  // Select all covers the dated groups, never the collapsed Scheduled and Webhook groups (as in the App).
  // One bulk call takes at most SESSIONS_BULK_MAX ids, so Select all stops there and other rows wait until one is cleared.
  const selectAll = groups.filter((g) => !isDisclosure(g.id)).flatMap((g) => g.rows.flatMap(withNested)).filter(canSelect).slice(0, SESSIONS_BULK_MAX).map((r) => r.session_id)
  // A bulk result settles only the ids it sent: the refused come back selected, rows chosen since stay chosen, and the
  // mode ends once nothing is left selected.
  const onBulkResult = (session: string, sent: readonly string[], failed: readonly string[]) => setSelect((cur) => {
    if (cur?.session !== session) return cur
    const ids = [...new Set([...cur.ids.filter((id) => !sent.includes(id)), ...failed])]
    return ids.length ? { session, ids } : null
  })
  const selection = select ? { ids: selected, full: selectedRows.length >= SESSIONS_BULK_MAX, onToggle: (id: string) => setSelected((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id])) } : undefined
  const onArchive = archive.mutate
  const navigate = useNavigate()
  // Legacy J/K: open the next or previous shown session in sidebar order, unless typing, modified, or inside a dialog or menu (TAL-613).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== 'j' && e.key !== 'k') || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || inTextField(e.target) || (e.target as Element | null)?.closest?.('[role="dialog"],[role="alertdialog"],[role="menu"]')) return
      const i = activeId ? navIds.indexOf(activeId) : -1
      if (i < 0) return
      e.preventDefault()
      const next = navIds[i + (e.key === 'j' ? 1 : -1)]
      if (next) void navigate({ to: '/session/$sessionId', params: { sessionId: next } })
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [navIds, activeId, navigate])
  const importInput = useRef<HTMLInputElement>(null)
  const importSession = useMutation({
    mutationFn: async (file: File) => {
      let doc: unknown
      try { doc = JSON.parse(await file.text()) } catch { throw new Error(m.import_invalid_json()) }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(m.import_invalid_json())
      return api.importSession(doc as Record<string, unknown>)
    },
    onSuccess: (r) => {
      showToast(m.session_imported())
      void qc.invalidateQueries({ queryKey: keys.sessions.all })
      closeMobileSidebar()
      void navigate({ to: '/session/$sessionId', params: { sessionId: r.session.session_id } })
    },
    onError: (e) => showToast(m.import_failed() + (e instanceof Error ? e.message : ''), 4000, 'error'),
  })

  return (
    <SessionActions rows={filtered}>
    <div className="panel-view active" id="panelChat">
      <PanelSearch
        title={<SectionHeader detail={filterDetail ? <span data-chats-detail title={filterDetail}>{filterDetail}</span> : null}>{m.sidebar_chats()}</SectionHeader>}
        actions={<SessionFilterMenu source={source} onSource={setSource} webuiCount={webuiCount} cliCount={cliCount} project={project} onProject={setProject} projects={projectList} hasUnprojected={data?.has_unprojected ?? false} showArchived={showArchived} onShowArchived={setShowArchived} onSelect={() => setSelect((cur) => cur ?? { session: randomHex(), ids: [] })} onImport={() => importInput.current?.click()} />}
        open={searchOpen} onOpenChange={setSearchOpen} value={filter} onValueChange={setFilter} clearLabel={m.clear_conversation_filter()} className="session-search"
        id="sessionSearch" placeholder={m.filter_conversations()} aria-label={m.filter_conversations()}
      />
      <input ref={importInput} type="file" accept=".json,application/json" hidden aria-label={m.import_session_json_tooltip()} onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) importSession.mutate(file) }} />
      {select && <SessionSelectionBar session={select.session} rows={selectedRows} selectable={selectAll} onSelected={(ids) => setSelected(() => ids)} onResult={onBulkResult} showArchived={showArchived} activeId={activeId} onDone={() => setSelect(null)} />}
      <MotionList items={groups.flatMap((g) => g.rows.flatMap((r) => [r, ...(children.get(r.session_id) ?? [])]))} itemKey={(r) => r.session_id}
        scope={JSON.stringify([scope, q, collapsedGroups, data?.active_profile, q.length >= 2 ? search.dataUpdatedAt : null])} context={context} ready={list.isSuccess}
        className="session-list" id="sessionList" selection={{ key: activeId, className: 'session-selection' }}>
        {(present, previous, animate) => {
          const tree = sidebarTree(present)
          const renderedGroups = groupSessionRows(tree.roots, undefined, disclosureKinds).map((g) => ({ ...g, label: groupLabel(g.id) }))
          for (const g of groups) if (!g.rows.length && !renderedGroups.some((r) => r.id === g.id)) renderedGroups.splice(groups.indexOf(g), 0, g)
          const timeMotion = { previous: new Map(previous.map((r) => [r.session_id, r])), enabled: animate }
          return (
            <>
              <span className="sr-only" role="status">{dropTarget === null ? '' : dropTarget ? m.session_pin() : m.session_unpin()}</span>
              {storageNotice && (
                <div className="session-list-error" role="status">
                  <div>{storageNotice}{storage?.reason && <HelpTip label={m.field_help_about({ label: storageNotice })}>{storage.reason}</HelpTip>}</div>
                </div>
              )}
              {list.isPending && <div className={LIST_NOTE} role="status">{m.loading()}</div>}
              {list.isError && (
                <div className="session-list-error" role="alert">
                  {m.error_generic()} <button type="button" className="linklike" onClick={() => { void list.refetch() }}>{m.retry()}</button>
                </div>
              )}
              {list.isSuccess && searchWaiting && (search.isError
                ? <div className="session-list-error" role="alert">{m.error_generic()} <button type="button" className="linklike" onClick={() => { void search.refetch() }}>{m.retry()}</button></div>
                : <div className={LIST_NOTE} role="status">{m.loading()}</div>)}
              {list.isSuccess && filtered.length === 0 && !searchWaiting && <div className={LIST_NOTE}>{searching ? m.no_matching_sessions() : m.no_sessions_yet()}</div>}
              {renderedGroups.map((g) => {
                const collapsed = isCollapsed(g.id)
                const disclosure = isDisclosure(g.id)
                const toggle = () => setCollapsedGroups((c) => ({ ...c, [g.id]: !collapsedByUser(g.id) }))
                return (
                  <div key={g.id} data-motion-group={g.id} className={cn('session-date-group', disclosure && 'session-disclosure', dropTarget !== null && dropTarget === (g.id === 'pinned') && 'session-drop-target')} {...(disclosure ? {} : dropHandlers(g.id === 'pinned'))}>
                    <div className={cn('session-date-header', g.id === 'pinned' && 'pinned')} role="button" tabIndex={0} aria-expanded={!collapsed} onClick={toggle} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle() } }}>
                      <span className={cn('session-date-caret', collapsed && 'collapsed')} aria-hidden="true">{'\u25BE'}</span>
                      <span>{g.label}</span>
                      {disclosure && <span className="session-disclosure-count">{disclosures.find((d) => d.kind === g.id)?.count}</span>}
                    </div>
                    <div className="session-date-body" style={collapsed ? { display: 'none' } : undefined}>
                      {shownRows(g).map((row) => <SessionTreeItem key={row.session_id} row={row} nested={tree.children.get(row.session_id)} activeId={activeId} projectsById={projectsById} previews={previews} onArchive={onArchive} timeMotion={timeMotion} selection={selection} {...(disclosure ? {} : { onDragStart: startDrag, onDragEnd: endDrag })} />)}
                      {disclosure && !searching && g.rows.length > DISCLOSURE_PREVIEW && <button type="button" className="session-view-all" onClick={() => setViewAll({ id: g.id, at: activeId })}>{m.session_group_view_all()}</button>}
                    </div>
                  </div>
                )
              })}
            </>
          )
        }}
      </MotionList>
      {viewAll && <SessionGroupDialog title={groupLabel(viewAll.id)} kind={viewAll.id} rows={viewAllGroup?.rows ?? []} nested={children} filters={searchFilters} activeId={activeId} projectsById={projectsById} onArchive={onArchive} onClose={() => setViewAll(null)} />}
    </div>
    </SessionActions>
  )
}

/** TAL-606: select mode offers a row the server lets the user archive or delete. */
const canSelect = (r: SessionRow) => r.can_archive || r.can_delete

type ProjectsById = Map<string, Awaited<ReturnType<typeof api.fetchProjects>>['projects'][number]>

/** A top-level sidebar row followed by the rows the server nests under it (TAL-1151). */
function SessionTreeItem({ row, nested, activeId, projectsById, previews, onArchive, onDragStart, onDragEnd, timeMotion, selection }: {
  row: SessionRow
  nested: SessionRow[] | undefined
  timeMotion?: { previous: Map<string, SessionRow>; enabled: boolean }
  activeId: string | null
  projectsById: ProjectsById
  previews: Map<string, string>
  onArchive: (row: SessionRow, archived: boolean) => void
  onDragStart?: (event: DragEvent<HTMLAnchorElement>, row: SessionRow) => void
  onDragEnd?: () => void
  /** TAL-606: select mode's chosen ids; a row the server lets neither archive nor delete is not selectable. */
  selection?: { ids: readonly string[]; full: boolean; onToggle: (id: string) => void } | undefined
}) {
  const pick = (r: SessionRow) => {
    if (!selection) return {}
    const selected = selection.ids.includes(r.session_id)
    return { selection: { selected, disabled: !canSelect(r) || (!selected && selection.full), onSelect: () => selection.onToggle(r.session_id) } }
  }
  const item = (r: SessionRow, isNested: boolean) => <SessionListItem key={r.session_id} row={r} nested={isNested} active={r.session_id === activeId} proj={r.project_id ? projectsById.get(r.project_id) : undefined} preview={previews.get(r.session_id)} timeLabel={relativeTime(r.sort_ts)} timeMotion={timeMotion ? { previous: relativeTime(timeMotion.previous.get(r.session_id)?.sort_ts ?? r.sort_ts), enabled: timeMotion.enabled } : undefined} onArchive={onArchive} {...(onDragStart ? { onDragStart, onDragEnd } : {})} {...pick(r)} />
  return <Fragment>{item(row, false)}{nested?.map((child) => item(child, true))}</Fragment>
}

/** TAL-1639, TAL-3121: every row of one collapsible server group, searched through the sidebar search within the panel's scope. */
function SessionGroupDialog({ title, kind, rows, nested, filters, activeId, projectsById, onArchive, onClose }: {
  title: string
  kind: SidebarGroupKind
  rows: SessionRow[]
  nested: Map<string, SessionRow[]>
  filters: api.SessionSearchFilters
  activeId: string | null
  projectsById: ProjectsById
  onArchive: (row: SessionRow, archived: boolean) => void
  onClose: () => void
}) {
  const [filter, setFilter] = useState('')
  const q = useDebounced(filter.trim(), 200)
  const shown = useShownSessionRows()
  const search = useQuery({ queryKey: keys.sessions.search(q, filters), queryFn: ({ signal }) => api.searchSessions(q, filters, 5, signal), enabled: q.length >= 2, staleTime: 15_000, placeholderData: keepPreviousData })
  const found = search.data ? sidebarTree(shown(search.data.sessions).filter((r) => filters.include_archived || !r.archived)) : null
  const matches = q.length < 2 ? rows : found ? found.roots.filter((r) => r.sidebar_group === kind) : null
  const children = q.length < 2 ? nested : found?.children ?? nested
  const previews = new Map((q.length >= 2 ? search.data?.sessions ?? [] : []).flatMap((r) => (r.match_preview ? [[r.session_id, r.match_preview] as const] : [])))
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }} title={title} className="max-h-[85dvh]!">
      <div className="session-search sidebar-search">
        <div className="session-search-field">
          <Search size={14} className="sidebar-search-icon" aria-hidden="true" />
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={m.filter_conversations()} aria-label={m.filter_conversations()} autoComplete="off" data-1p-ignore data-lpignore="true" />
        </div>
      </div>
      <SessionActions rows={matches ?? []}>
      <div className="session-list max-h-[60dvh]" role="list">
        {matches === null && search.isError ? <div className="session-list-error" role="alert">{m.error_generic()} <button type="button" className="linklike" onClick={() => { void search.refetch() }}>{m.retry()}</button></div>
          : matches === null ? <div className={LIST_NOTE} role="status">{m.loading()}</div>
          : matches.length === 0 ? <div className={LIST_NOTE}>{m.no_matching_sessions()}</div>
          : matches.map((row) => <SessionTreeItem key={row.session_id} row={row} nested={children.get(row.session_id)} activeId={activeId} projectsById={projectsById} previews={previews} onArchive={onArchive} />)}
      </div>
      </SessionActions>
    </Dialog>
  )
}
