import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { MoreHorizontal, Plus, RefreshCw, X } from 'lucide-react'
import { useDebounced } from '../../lib/useDebounced'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { openKanbanEventStream, SSE_CLOSED } from '../../api/sse'
import type { z } from 'zod'
import type { KanbanTaskSchema } from '../../contracts'
import { HubPage } from '../../shell/AppShell'
import { FilterCheckboxItem, FilterMenu, FilterRadioItem } from '../../shell/FilterMenu'
import { PanelHeadButton } from '../../shell/PanelHead'
import { Button, IconButton } from '../../ui/Button'
import { Switch, FieldRow, TextInput } from '../../ui/Field'
import { Select } from '../../ui/Select'
import { ConfirmDialog, Dialog } from '../../ui/Dialog'
import { ContextMenu, Menu, MenuChoiceItem, MenuGroupLabel, MenuItem, MenuRadioGroup, MenuSeparator } from '../../ui/Menu'
import { MotionList } from '../../ui/MotionList'
import { RollingNumber } from '../../ui/RollingNumber'
import { Badge, Dot } from '../../ui/Badge'
import { METER_RAIL, SectionHeader } from '../../ui/List'
import { EmptyState, ErrorState, LoadingState, formatDate } from '../../ui/States'
import { showToast } from '../toast/toast'
import { showErrorToast } from '../toast/errorToast'
import { cn } from '../../ui/cn'
import { TAB_STRIP, tabClass } from '../../ui/TabStrip'
import { newResource, useResourceEffects, useResourceMutation, withCreated, withEffect, withEffects, type ResourceEffect } from '../sessions/useResourceMutation'
import { getStreamContext, useStreamContext } from '../../stream/connection'
import { isDefiniteRefusal } from '../../contracts/common'
import { useLocale } from '../../i18n/useLocale'
import { currentLocale } from '../../i18n/runtime'

// Same owner for single-card and bulk writes; profile/server identity comes from the connection context.
const cardResource = (board: string | undefined, id: string) => JSON.stringify(['kanban', board, id])
// Extend the existing board key: only snapshots touched by this write gate its reconciliation.
const kanbanReads = (board: string | undefined, ids: string[] = []) => {
  const key = keys.kanban.board(board)
  return [keys.kanban.inspection, [...key, 'view'], [...key, 'stats'], ...ids.flatMap((id) => [[...key, 'task', id], [...key, 'task-log', id]])]
}
function useKanbanMutation<V, R, T = unknown>(options: Omit<Parameters<typeof useResourceMutation<V, R, T>>[0], 'queryKey'>) {
  return useResourceMutation({ ...options, queryKey: ['kanban'] })
}
const boardSelection = 'kanban:selection'
const lanePreference = 'kanban:lanes'
const pinPreference = 'kanban:pins'
const linkResource = (board: string | undefined, parent: string, child: string) => JSON.stringify(['kanban-link', board, parent, child])
const boardResource = (slug: string) => `kanban-board:${slug}`
/** Overlay only the user's requested link pair; transitive traversal and classification remain server-owned. */
function withLinkEffects(ids: string[], board: string | undefined, taskId: string, pair: (id: string) => { parent: string; child: string }, effects: Record<string, ResourceEffect>, reference = (id: string) => id): string[] {
  const shown = new Set(ids)
  for (const [key, effect] of Object.entries(effects)) {
    if (!key.startsWith('["kanban-link"')) continue
    const [, , parent, child] = JSON.parse(key) as [string, unknown, string, string]
    const id = parent === taskId ? child : parent
    const link = pair(id)
    if (linkResource(board, link.parent, link.child) !== key) continue
    if (effect.remove) shown.delete(reference(id))
    else if (effect.value === true) shown.add(reference(id))
  }
  return [...shown]
}
// Pending creates per board, as `newResource` ids; their cards are shown but cannot be opened until the server names them.
const createKind = (board: string | undefined) => `kanban-task-${board ?? ''}`

type KanbanTask = z.infer<typeof KanbanTaskSchema>
interface KanbanColumn { name: string; label: string; tasks: KanbanTask[] }
// Layout placement extends the task, retaining its last column while an archive folds away.
type PlacedTask = KanbanTask & { motionLane: number; motionColumn: string }

/** Cards a pending status write moves leave their column and lead the target column until the server orders them. */
function withCardEffects(columns: KanbanColumn[], board: string | undefined, effects: Record<string, ResourceEffect>, created = true): KanbanColumn[] {
  const moved: KanbanTask[] = created ? withCreated([], createKind(board), effects) : []
  const kept = columns.map((col) => ({ ...col, tasks: col.tasks.filter((task) => {
    const status = effects[cardResource(board, String(task.id))]?.fields?.status
    if (typeof status !== 'string' || status === col.name) return true
    moved.push({ ...task, status })
    return false
  }) }))
  return moved.length ? kept.map((col) => ({ ...col, tasks: [...moved.filter((task) => task.status === col.name), ...col.tasks] })) : columns
}

/** Labels for the Agent's statuses; an unknown status shows the server's label, else the status as sent. */
const STATUS_LABELS: Record<string, () => string> = { triage: m.kanban_status_triage, todo: m.kanban_status_todo, scheduled: m.kanban_status_scheduled, ready: m.kanban_status_ready, running: m.kanban_status_running, blocked: m.kanban_status_blocked, review: m.kanban_status_review, done: m.kanban_status_done, archived: m.kanban_status_archived }
const statusLabel = (status: string, label?: string) => STATUS_LABELS[status]?.() ?? label ?? status

/** Refetches every Kanban query when the server's event stream reports a write from any client; a burst refreshes once.
 * `latestEventId` must be the shown board's own cursor, never placeholder data from the previous board. */
function useKanbanLiveRefresh(board: string | undefined, latestEventId: number | undefined) {
  const qc = useQueryClient()
  const ready = latestEventId !== undefined
  const since = useEffectEvent(() => latestEventId ?? 0)
  useEffect(() => {
    if (!ready) return
    let timer: number | undefined
    const refresh = () => { void qc.invalidateQueries({ queryKey: ['kanban'] }) }
    // The stream is pinned to the shown board, so a board switch reopens it at that board's cursor.
    const handle = openKanbanEventStream(board, since(), () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(refresh, 250)
    })
    // EventSource gives up on an error response; polling then keeps the board current while the page is visible.
    const poll = window.setInterval(() => { if (handle.readyState() === SSE_CLOSED && document.visibilityState === 'visible') refresh() }, 30_000)
    return () => { window.clearTimeout(timer); window.clearInterval(poll); handle.close() }
  }, [board, ready, qc])
}

/**
 * TAL-2327: the page with its open task in the address: `/kanban?board=&task=` opens that task on that board, and opening or
 * closing a task writes it, so a task link is shareable.
 */
export function KanbanRoute() {
  useLocale()
  const { board, task } = useSearch({ from: '/_app/kanban' })
  const navigate = useNavigate()
  return <KanbanPage openTaskId={task ?? null} board={board} onOpenTask={(id, onBoard) => { void navigate({ to: '/kanban', search: id ? { ...(onBoard ? { board: onBoard } : {}), task: id } : {} }) }} />
}

/** The board with its open task owned by the caller (the address in the app, state in tests); `board` is the board it asks for. */
export function KanbanPage({ openTaskId, board: requestedBoardSlug, onOpenTask }: { openTaskId: string | null; board?: string | undefined; onOpenTask: (task: string | null, board: string | undefined) => void }) {
  const qc = useQueryClient()
  const panelId = useId()
  const [mode, setMode] = useState('board')
  const [includeArchived, setIncludeArchived] = useState(false)
  const [assignee, setAssignee] = useState('')
  const [tenant, setTenant] = useState('')
  const [onlyMine, setOnlyMine] = useState(false)
  const [searchText, setSearchText] = useState('')
  const search = useDebounced(searchText.trim(), 250)
  const context = useStreamContext()
  const [selection, setSelection] = useState<{ context: object; board: string | undefined; ids: string[] }>({ context, board: undefined, ids: [] })
  const [bulkStatus, setBulkStatus] = useState('')
  const [creating, setCreating] = useState(false)
  const [creatingBoard, setCreatingBoard] = useState(false)
  const [archivingBoard, setArchivingBoard] = useState(false)
  const boards = useQuery({ queryKey: keys.kanban.boards, queryFn: api.fetchKanbanBoards, staleTime: 30_000 })
  const effects = useResourceEffects<string | boolean | string[]>()
  const requestedBoard = effects[boardSelection]
  const requestedView = effects[lanePreference]
  const requestedPins = effects[pinPreference]?.value
  const pinned = Array.isArray(requestedPins) ? requestedPins : boards.data?.pinned ?? []
  // Flat columns are already on the page, so turning lanes off shows at once. Lanes group cards by the server's
  // assignee lanes, which only its reread brings, so turning them on keeps the switch busy until then.
  const lanesOff = requestedView?.value === false
  const lanesStarting = requestedView?.value === true
  const boardList = withEffects(boards.data?.boards ?? [], (b) => boardResource(b.slug), effects)
  // Archiving the current board returns the server to its board that cannot be removed; the reread confirms which.
  const confirmedBoard = boards.data?.current && effects[boardResource(boards.data.current)]?.remove ? boardList.find((b) => !b.removable)?.slug : boards.data?.current
  const current = typeof requestedBoard?.value === 'string' ? requestedBoard.value : confirmedBoard
  const selected = selection.context === context && selection.board === current ? selection.ids : []
  const setSelected = (ids: string[]) => setSelection({ context: getStreamContext(), board: current, ids })
  const filters = { include_archived: includeArchived, assignee, tenant, only_mine: onlyMine, search }
  // Filter placeholders stay within one board. A destination board uses only its own cached answer.
  const board = useQuery({ queryKey: [...keys.kanban.board(current), 'view', filters], queryFn: () => api.fetchKanbanBoard(current, filters), staleTime: 10_000, enabled: boards.isSuccess, placeholderData: (previous, query) => query?.queryKey[2] === current ? previous : undefined })
  const stats = useQuery({ queryKey: [...keys.kanban.board(current), 'stats'], queryFn: () => api.fetchKanbanStats(current), staleTime: 10_000, enabled: boards.isSuccess })
  useKanbanLiveRefresh(current, board.isPlaceholderData ? undefined : board.data?.latest_event_id)
  const invalidate = (refetchType: 'active' | 'none' = 'active') => qc.invalidateQueries({ queryKey: ['kanban'], refetchType })
  const toastError = (e: unknown) => showErrorToast(e)
  const switchBoard = useKanbanMutation({ resource: () => boardSelection, effect: (slug: string) => ({ value: slug }), mutationFn: api.switchKanbanBoard, onError: toastError })
  const setOpenTaskId = (id: string | null) => { if (id !== openTaskId) onOpenTask(id, current) }
  // TAL-2327: a task link names its board; switch to it once, when the server lists it.
  const followedBoard = useRef<string | undefined>(undefined)
  const followBoard = useEffectEvent(() => {
    // An address without a board ends the follow, so returning to a task link switches to its board again.
    if (!requestedBoardSlug) { followedBoard.current = undefined; return }
    if (requestedBoardSlug === followedBoard.current || !boards.isSuccess) return
    followedBoard.current = requestedBoardSlug
    if (requestedBoardSlug !== current && boardList.some((b) => b.slug === requestedBoardSlug)) switchBoard.mutate(requestedBoardSlug)
  })
  useEffect(() => { followBoard() }, [requestedBoardSlug, boards.isSuccess])
  const savePins = useKanbanMutation({ resource: () => pinPreference, readKeys: () => [keys.kanban.boards], effect: (pins: string[]) => ({ value: pins }), mutationFn: (pins) => api.saveSettings({ kanban_pinned_boards: pins }), onError: toastError })
  const saveView = useKanbanMutation({ resource: () => lanePreference, readKeys: () => kanbanReads(current), effect: (lanes: boolean) => ({ value: lanes }), mutationFn: api.updateKanbanConfig, onSuccess: () => { void invalidate('none') }, onError: (e) => { void invalidate('none'); showToast(m.kanban_view_update_failed() + (e instanceof Error ? e.message : String(e)), 4000, 'error') } })
  const bulk = useKanbanMutation({
    resource: ({ ids, board }: { ids: string[]; status: string; board: string | undefined }) => ids.map((id) => cardResource(board, id)),
    readKeys: ({ board, ids }) => kanbanReads(board, ids),
    effect: ({ status }) => ({ fields: { status } }),
    mutationFn: ({ ids, status, board }) => api.bulkKanbanStatus(board, ids, status),
    onSuccess: (res, { board, ids }) => {
      const failed = res.results.filter((r) => r.ok === false).map((r) => `${String(r.id)}: ${typeof r.error === 'string' ? r.error : ''}`)
      if (failed.length) showToast(failed.join('; '), 6000, 'error')
      else showToast(m.saved())
      // Remove confirmed successes without replacing newer selections or restoring a cleared selection.
      const succeeded = new Set(res.results.filter((r) => r.ok === true).map((r) => String(r.id)))
      setSelection((selection) => selection.context === getStreamContext() && selection.board === board ? { ...selection, ids: selection.ids.filter((id) => !ids.includes(id) || !succeeded.has(id)) } : selection)
    },
    onError: toastError,
  })
  const archiveBoard = useKanbanMutation({
    resource: boardResource, readKeys: (slug) => [keys.kanban.boards, ...qc.getQueryCache().findAll({ queryKey: keys.kanban.inspection }).filter(q => q.queryKey[2] !== slug).map(q => q.queryKey)], effect: () => ({ remove: true }), mutationFn: (slug: string) => api.archiveKanbanBoard(slug),
    onSuccess: (_, slug) => {
      qc.removeQueries({ queryKey: keys.kanban.board(slug) })
      qc.removeQueries({ queryKey: [...keys.kanban.inspection, slug] })
      showToast(m.kanban_board_archived())
    },
    onError: toastError,
  })
  const createTask = useKanbanMutation({
    resource: ({ resource }: { resource: string; board: string | undefined; title: string; description: string; status: string }) => resource,
    readKeys: ({ board }) => kanbanReads(board), exclusive: true,
    effect: ({ resource, title, status }) => ({ fields: { id: resource, title, status, priority: 0, claim_live: false, has_completion_evidence: false, current_run_started_at: null, requires_running_exit_confirmation: false, selected_age_seconds: null, staleness: 'none' as const, available_actions: { block: false, unblock: false, complete: false, archive: false, move_to: [] } } }),
    mutationFn: ({ board, title, description, status }) => api.createKanbanTask(board, { title, description: description || undefined, status: status || undefined }),
    onError: toastError,
  })
  const columns = withCardEffects(board.data?.columns ?? [], current, effects)
  const serverReadOnly = !!board.data?.read_only
  // Filter placeholders cannot authorize writes; every write names its board, so a pending switch can.
  const stale = board.isPlaceholderData || !board.data
  const readOnly = serverReadOnly || stale
  const currentBoard = boardList.find((b) => b.slug === current)
  const pinnable = currentBoard && !currentBoard.archived ? currentBoard : undefined
  const boardWrites = boards.isSuccess && !serverReadOnly
  // The filter trigger names what narrows or widens the board; lanes only regroup it, so they are not a filter here.
  const activeFilters = [
    assignee && `${m.kanban_assignee()}: ${assignee}`,
    tenant && `${m.kanban_tenant()}: ${tenant}`,
    onlyMine && m.kanban_only_mine(),
    includeArchived && m.kanban_include_archived(),
  ].filter((label): label is string => !!label)
  const selectBoard = (slug: string) => {
    setSelection({ context: getStreamContext(), board: slug, ids: [] })
    setOpenTaskId(null); setCreating(false); setArchivingBoard(false)
    switchBoard.mutate(slug)
  }
  const movePin = (slug: string, index: number) => {
    if (!pinned.includes(slug) || index < 0 || index >= pinned.length || pinned.indexOf(slug) === index) return
    const next = pinned.filter(pin => pin !== slug)
    next.splice(index, 0, slug)
    savePins.mutate(next)
  }
  const pinItems = (slug: string) => {
    const index = pinned.indexOf(slug)
    return <>
      <MenuItem onClick={() => savePins.mutate(index < 0 ? [...pinned, slug] : pinned.filter(pin => pin !== slug))}>{index < 0 ? m.kanban_pin_board() : m.kanban_unpin_board()}</MenuItem>
      {index >= 0 && <>
        <MenuItem disabled={index === 0} onClick={() => movePin(slug, index - 1)}>{m.kanban_move_pin_left()}</MenuItem>
        <MenuItem disabled={index === pinned.length - 1} onClick={() => movePin(slug, index + 1)}>{m.kanban_move_pin_right()}</MenuItem>
      </>}
    </>
  }
  // The dialog follows the board's current copy of the task, so its actions track every refetch; a pending move
  // shows in it even when the target column is off screen.
  const boardTask = (board.data?.columns ?? []).flatMap((c) => c.tasks).find((t) => String(t.id) === openTaskId)
  // TAL-2327: a linked task the board does not show (archived, or filtered out) is read on its own, as the dialog reads it.
  const linkedTask = useQuery({ queryKey: [...keys.kanban.board(current), 'task', String(openTaskId)], queryFn: () => api.fetchKanbanTask(current, openTaskId ?? ''), staleTime: 10_000, enabled: !!openTaskId && !!board.data && !board.isPlaceholderData && !boardTask })
  const openTask = (() => {
    const found = boardTask ?? linkedTask.data?.task
    return found ? withEffect(found, effects[cardResource(current, String(found.id))]) : null
  })()
  // Selection is local UI state; a selected card a later filter hides drops out, so bulk acts only on cards on screen.
  const shown = new Set(columns.flatMap((c) => c.tasks.map((t) => String(t.id))))
  const shownSelected = selected.filter((id) => shown.has(id))
  const toggleSelected = (id: string) => setSelected(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id])
  // A chosen filter value stays listed even when the server's option list no longer carries it.
  const options = (values: unknown[] | undefined, chosen: string) => [...new Set([...(chosen ? [chosen] : []), ...(values ?? []).map(String)])]
  // A new task has no assignee yet, so it shows once: in the unassigned lane, else the first.
  const createdLane = board.data?.lanes ? Math.max(0, board.data.lanes.findIndex((lane) => !lane.assignee)) : 0
  // A column the board holds no task in is narrow; lanes follow the board's count so their columns stay aligned.
  const empty = new Set(columns.filter((col) => col.tasks.length === 0).map((col) => col.name))
  const layout = board.data?.lanes && !lanesOff ? board.data.lanes.map((lane, index) => ({ ...lane, columns: withCardEffects(lane.columns, current, effects, index === createdLane) })) : [{ assignee: null, count: 0, columns }]
  const placed: PlacedTask[] = layout.flatMap((lane, index) => lane.columns.flatMap(col => col.tasks.map(task => ({ ...task, motionLane: index, motionColumn: col.name }))))
  const motionScope = JSON.stringify([current, mode, filters, searchText, lanesOff, lanesStarting, board.data?.lane_by_profile])

  return (
    <HubPage
      title={m.tab_kanban()}
      toolbarClassName="[@media(max-height:450px)]:max-h-32 [@media(max-height:450px)]:overflow-y-auto"
      actions={
        <>
          <IconButton label={m.refresh()} onClick={() => { void invalidate() }}><RefreshCw size={16} aria-hidden="true" /></IconButton>
          {!serverReadOnly && <PanelHeadButton label={m.kanban_new_task()} className="primary" disabled={readOnly} onClick={() => setCreating(true)}><Plus size={16} aria-hidden="true" /></PanelHeadButton>}
        </>
      }
      toolbar={
        <>
          {boardList.length > 0 && (
            <label className="flex min-w-0 max-w-full items-center gap-2 text-xs text-muted">
              {m.kanban_board_label()}
              <Select value={current ?? ''} onValueChange={selectBoard} className="min-w-0 max-w-56" aria-label={m.kanban_board_label()}>
                {boardList.map((b) => <option key={b.slug} value={b.slug}>{b.name ?? b.slug}{b.total !== undefined ? ` (${b.total})` : ''}</option>)}
              </Select>
            </label>
          )}
          {(!!pinnable || boardWrites) && <Menu label={m.kanban_board_actions()} trigger={<IconButton label={m.kanban_board_actions()} className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"><MoreHorizontal size={16} aria-hidden="true" /></IconButton>}>
            {pinnable && pinItems(pinnable.slug)}
            {pinnable && boardWrites && <MenuSeparator />}
            {boardWrites && <MenuItem disabled={readOnly} onClick={() => setCreatingBoard(true)}>{m.kanban_new_board()}</MenuItem>}
            {boardWrites && currentBoard?.removable && <><MenuSeparator /><MenuItem disabled={readOnly} className="text-error" onClick={() => setArchivingBoard(true)}>{m.kanban_archive_board_title()}</MenuItem></>}
          </Menu>}
          {pinned.length > 0 && <div role="tablist" aria-label={m.kanban_pinned_boards()} className={TAB_STRIP}>
            {pinned.map((slug, index) => {
              const item = boardList.find(b => b.slug === slug)
              if (!item) return null
              const label = item.name ?? item.slug
              const menuLabel = m.kanban_board_actions_named({ a0: label })
              return <ContextMenu key={slug} label={menuLabel} trigger={<span className="inline-flex shrink-0 items-center">
                <button type="button" role="tab" id={`${panelId}-${slug}`} aria-selected={current === slug} aria-controls={panelId} className={cn(tabClass(current === slug), 'max-w-52 truncate pointer-coarse:min-h-11')} title={label} onClick={() => selectBoard(slug)}
                  draggable onDragStart={e => { e.dataTransfer.setData('application/x-talaria-kanban-pin', slug); e.dataTransfer.effectAllowed = 'move' }}
                  onDragOver={e => { if (e.dataTransfer.types.includes('application/x-talaria-kanban-pin')) e.preventDefault() }}
                  onDrop={e => { const source = e.dataTransfer.getData('application/x-talaria-kanban-pin'); if (pinned.includes(source)) { e.preventDefault(); movePin(source, index) } }}
                  onKeyDown={e => {
                    const direction = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0
                    if (e.altKey && direction) { e.preventDefault(); movePin(slug, index + direction) }
                    else if (!e.altKey && (direction || e.key === 'Home' || e.key === 'End')) {
                      e.preventDefault()
                      const tabs = e.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                      const next = e.key === 'Home' ? 0 : e.key === 'End' ? pinned.length - 1 : (index + direction + pinned.length) % pinned.length
                      tabs?.[next]?.focus()
                    }
                  }}><span className="truncate">{label}</span></button>
                <Menu label={menuLabel} trigger={<IconButton label={menuLabel} className="h-8 w-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11"><MoreHorizontal size={14} aria-hidden="true" /></IconButton>}>{pinItems(slug)}</Menu>
              </span>}>{pinItems(slug)}</ContextMenu>
            })}
          </div>}
          <Select value={mode} onValueChange={(v) => { setMode(v); setOpenTaskId(null); setSelected([]) }} aria-label={m.kanban_presentation()}>
            <option value="board">{m.kanban_view_board()}</option><option value="timeline">{m.kanban_view_timeline()}</option><option value="relationships">{m.kanban_view_relationships()}</option>
          </Select>
          <TextInput type="search" value={searchText} onChange={(e) => setSearchText(e.target.value)} placeholder={m.kanban_search_tasks()} aria-label={m.kanban_search_tasks()} className="h-8 basis-44 grow" />
          <FilterMenu label={activeFilters.length ? m.kanban_filters_active({ a0: activeFilters.join(', ') }) : m.kanban_filters()} filtered={activeFilters.length > 0} className="size-8">
            <MenuRadioGroup value={assignee} onValueChange={setAssignee}>
              <MenuGroupLabel>{m.kanban_assignee()}</MenuGroupLabel>
              <FilterRadioItem value="" disabled={onlyMine}>{m.kanban_all_assignees()}</FilterRadioItem>
              {options(board.data?.assignees, assignee).map((a) => <FilterRadioItem key={a} value={a} disabled={onlyMine}>{a}</FilterRadioItem>)}
            </MenuRadioGroup>
            {(tenant || (board.data?.tenants?.length ?? 0) > 0) && <>
              <MenuSeparator />
              <MenuRadioGroup value={tenant} onValueChange={setTenant}>
                <MenuGroupLabel>{m.kanban_tenant()}</MenuGroupLabel>
                <FilterRadioItem value="">{m.kanban_all_tenants()}</FilterRadioItem>
                {options(board.data?.tenants, tenant).map((t) => <FilterRadioItem key={t} value={t}>{t}</FilterRadioItem>)}
              </MenuRadioGroup>
            </>}
            <MenuSeparator />
            <FilterCheckboxItem checked={onlyMine} onCheckedChange={setOnlyMine}>{m.kanban_only_mine()}</FilterCheckboxItem>
            <FilterCheckboxItem checked={includeArchived} onCheckedChange={setIncludeArchived}>{m.kanban_include_archived()}</FilterCheckboxItem>
            {mode === 'board' && board.data && <FilterCheckboxItem checked={!lanesOff && board.data.lane_by_profile} disabled={lanesStarting} aria-busy={lanesStarting || undefined} onCheckedChange={(checked) => saveView.mutate(checked)}>{m.kanban_lanes_by_profile()}</FilterCheckboxItem>}
          </FilterMenu>
          {serverReadOnly && <span className="text-xs text-warning">{m.kanban_read_only()}</span>}
        </>
      }
    >
      <div id={panelId} role={current && pinned.includes(current) ? 'tabpanel' : undefined} aria-labelledby={current && pinned.includes(current) ? `${panelId}-${current}` : undefined}>
      {(boards.isPending || board.isPending) && <LoadingState />}
      {boards.isError && <ErrorState error={boards.error} onRetry={() => { void boards.refetch() }} />}
      {board.isError && <ErrorState error={board.error} onRetry={() => { void board.refetch() }} />}
      {boards.isSuccess && boards.data.boards.length === 0 && <EmptyState>{m.kanban_no_boards()}</EmptyState>}
      <MotionList items={placed} itemKey={task => String(task.id)} scope={motionScope} context={context} ready={mode === 'board' && board.isSuccess && stats.isSuccess && !board.isPlaceholderData} keyAttr="data-task-id" cards className="kanban-motion" id="kanbanMotion">
      {(present, previous, animate) => {
        const prior = new Map(previous.map(task => [String(task.id), task]))
        const renderColumns = (cols: KanbanColumn[], lane = 0) => <KanbanColumns board={current} columns={cols} present={present.filter(task => task.motionLane === lane)} previous={prior} animate={animate} lane={lane} empty={empty} readOnly={serverReadOnly} stale={stale} selected={selected} onToggle={toggleSelected} onOpen={setOpenTaskId} onChanged={() => { void invalidate() }} />
        return <>
          {mode === 'board' && stats.data && (
            <div role="group" aria-label={m.kanban_stats()} className="kanban-stats mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
              <span className="font-semibold text-text"><RollingNumber value={stats.data.total} text={m.kanban_stats_total({ a0: stats.data.total })} animate={animate} /></span>
              {stats.data.status_counts.map((c) => <span key={c.status}><strong className="text-text"><RollingNumber value={c.count} animate={animate} /></strong> {statusLabel(c.status)}</span>)}
            </div>
          )}
          {mode === 'board' && shownSelected.length > 0 && !serverReadOnly && board.data && (
            <div role="group" aria-label={m.kanban_bulk_action()} className="kanban-bulk-bar mb-3 flex flex-wrap items-center gap-2 border-b border-border pb-3 text-sm">
              <span className="text-muted">{m.kanban_selected_count({ a0: shownSelected.length })}</span>
              <Select value={bulkStatus} onValueChange={setBulkStatus} aria-label={m.kanban_status()} placeholder={m.kanban_status()}>
                {board.data.bulk_move_targets.map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
              <Button variant="primary" disabled={!bulkStatus || stale} onClick={() => bulk.mutate({ ids: shownSelected, status: bulkStatus, board: current })}>{m.kanban_apply()}</Button>
              <Button onClick={() => setSelected([])}>{m.kanban_clear_selection()}</Button>
            </div>
          )}
          {mode !== 'board' && boards.isSuccess && <KanbanInspection mode={mode} current={current} filters={filters} onChanged={() => { void invalidate() }} />}
          {mode === 'board' && board.isSuccess && (board.data.lanes && !lanesOff
            ? (
              <div className="flex flex-col gap-4">
                {layout.map((lane, laneIndex) => {
                  const name = lane.assignee ?? m.kanban_lane_unassigned()
                  return (
                    <section key={lane.assignee ?? ''} className="kanban-lane flex flex-col gap-2" aria-label={name}>
                      <header className="flex items-center gap-2 text-sm font-semibold text-text"><span>{name}</span><span className="text-xs font-normal text-muted">{lane.count}</span></header>
                      {renderColumns(lane.columns, laneIndex)}
                    </section>
                  )
                })}
              </div>
            )
            : renderColumns(columns))}
        </>
      }}
      </MotionList>
      {openTask && <TaskDialog key={JSON.stringify([current, openTaskId])} board={current} task={openTask} readOnly={readOnly} onClose={() => setOpenTaskId(null)} onChanged={() => { void invalidate() }} />}
      {creating && <CreateTaskDialog columns={board.data?.create_statuses ?? []} onClose={() => setCreating(false)} onSubmit={(task) => { setCreating(false); createTask.mutate({ ...task, board: current, resource: newResource(createKind(current)) }) }} />}
      {creatingBoard && <CreateBoardDialog onClose={() => setCreatingBoard(false)} onCreated={() => { setCreatingBoard(false); setSelected([]); void invalidate() }} />}
      <ConfirmDialog open={archivingBoard} onOpenChange={setArchivingBoard} title={m.kanban_archive_board_title()} description={m.kanban_archive_board_body({ a0: currentBoard?.name ?? current ?? '' })} confirmLabel={m.kanban_archive()} cancelLabel={m.cancel()} danger onConfirm={() => { if (current) { setSelected([]); setOpenTaskId(null); archiveBoard.mutate(current) } }} />
      </div>
    </HubPage>
  )
}

/** Shared task identity/metadata presentation; inspection adds timing or relationships beside it. */
function KanbanTaskButton({ task, onOpen, disabled, selected, row, sessionArrives = false, children }: { task: KanbanTask; sessionArrives?: boolean; onOpen: () => void; disabled?: boolean; selected?: boolean; row?: boolean; children?: ReactNode }) {
  const id = useId()
  return <button type="button" aria-labelledby={`${id}-title`} aria-describedby={`${id}-metadata`} disabled={disabled} onClick={onOpen} className={cn('w-full min-w-0 text-left text-sm text-text', row ? 'py-2 hover:text-accent-text' : 'kanban-card', selected && 'selected')} data-task-id={row ? String(task.id) : undefined}>
    <span id={`${id}-title`} className="block font-medium">{task.title ?? String(task.id)}</span>
    <span id={`${id}-metadata`} className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
      {task.assignee && <span>{task.assignee}</span>}
      {task.priority !== undefined && task.priority !== null && <Badge tone="border-border text-muted">{`P${String(task.priority)}`}</Badge>}
      {task.session_id && <Dot state="changed" arrive={sessionArrives} />}
      {children}
    </span>
  </button>
}

function KanbanInspection({ mode, current, filters, onChanged }: { mode: string; current: string | undefined; filters: Record<string, string | boolean | undefined>; onChanged: () => void }) {
  const [allBoards, setAllBoards] = useState(false)
  const [runningOnly, setRunningOnly] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const context = useStreamContext()
  const [selection, setSelection] = useState<{ key: string; context: object } | null>(null)
  const scope = allBoards ? undefined : current
  const params = { ...filters, running_only: runningOnly }
  const query = useQuery({ queryKey: [...keys.kanban.inspection, scope, params], queryFn: () => api.fetchKanbanInspection(scope, params), refetchInterval: 10_000 })
  const effects = useResourceEffects()
  const data = query.data
  // A new task is the user's own write; actual timing and relationships remain unknown until the server read.
  const provisional = withCreated<KanbanTask>([], createKind(current), effects).map(task => ({ key: String(task.id), board: current ?? '', board_name: current ?? '', task, ancestors: [], descendants: [], cycle: false, running_lineage: false, timing: { start: null, end: null, duration_seconds: null, offset: null, width: null } }))
  const nodes = [...provisional, ...(data?.nodes ?? [])].filter(n => !effects[boardResource(n.board)]?.remove)
  const selected = selection?.context === context ? nodes.find(n => n.key === selection.key) : undefined
  const selectedTask = selected ? withEffect(selected.task, effects[cardResource(selected.board, String(selected.task.id))]) : null
  const choose = (key: string) => setSelection({ key, context: getStreamContext() })
  return <section aria-label={mode === 'timeline' ? m.kanban_view_timeline() : m.kanban_view_relationships()}>
    <div className="mb-3 flex flex-wrap items-center gap-3">
      <Select value={allBoards ? 'all' : 'current'} onValueChange={(v) => { setAllBoards(v === 'all'); setSelection(null) }} aria-label={m.kanban_inspection_scope()}>
        <option value="current">{m.kanban_current_board()}</option><option value="all">{m.kanban_all_boards()}</option>
      </Select>
      <label className="flex items-center gap-2 text-xs text-muted"><Switch checked={runningOnly} onCheckedChange={setRunningOnly} aria-label={m.kanban_running_lineage()} />{m.kanban_running_lineage()}</label>
    </div>
    {query.isPending && <LoadingState />}
    {query.isError && <ErrorState error={query.error} onRetry={() => { void query.refetch() }} />}
    {data?.truncated && <p role="status" className="mb-3 text-sm text-warning">{m.kanban_inspection_truncated()}</p>}
    {data && nodes.length === 0 && <EmptyState>{m.kanban_no_tasks()}</EmptyState>}
    {mode === 'timeline' && data?.window.start !== null && data?.window.start !== undefined && <div className="mb-2 grid gap-x-6 text-xs text-muted sm:grid-cols-[minmax(12rem,1fr)_2fr]"><span className="hidden sm:block" aria-hidden="true" /><div className="flex flex-wrap justify-between gap-2"><span>{formatDate(data.window.start)}</span><span>{data.window.end === null ? m.kanban_timing_unknown() : formatDate(data.window.end)}</span></div></div>}
    <ul className="divide-y divide-border">
      {nodes.map(n => {
        const task = withEffect(n.task, effects[cardResource(n.board, String(n.task.id))])
        if (!task || (!filters.include_archived && effects[cardResource(n.board, String(n.task.id))]?.fields?.status === 'archived')) return null
        const reference = (id: string) => `${n.board}/${id}`
        const ancestors = withLinkEffects(n.ancestors, n.board, String(n.task.id), parent => ({ parent, child: String(n.task.id) }), effects, reference)
        const descendants = withLinkEffects(n.descendants, n.board, String(n.task.id), child => ({ parent: String(n.task.id), child }), effects, reference)
        return <li key={n.key} data-inspection-key={n.key} className="grid min-w-0 gap-x-6 py-2 sm:grid-cols-[minmax(12rem,1fr)_2fr]">
          <KanbanTaskButton row task={task} disabled={String(task.id).includes(':new:')} onOpen={() => choose(n.key)}><span>{n.board_name}</span><span>{statusLabel(task.status ?? '')}</span>{n.cycle && <span className="text-warning">{m.kanban_cycle()}</span>}</KanbanTaskButton>
          {mode === 'timeline' ? <div className="min-w-0 py-2 text-xs text-muted">
            {n.timing.offset !== null && n.timing.width !== null && <div className={cn(METER_RAIL, 'mb-2')} aria-hidden="true"><div className="absolute inset-y-0 min-w-px rounded-full bg-accent" style={{ left: `${n.timing.offset * 100}%`, width: `${n.timing.width * 100}%` }} /></div>}
            <span>{n.timing.start === null ? m.kanban_timing_unknown() : formatDate(n.timing.start)}</span>
            {n.timing.end !== null && <span> → {formatDate(n.timing.end)}</span>}
            <span className="ml-2">{n.timing.duration_seconds !== null ? m.kanban_duration_seconds({ count: Math.floor(n.timing.duration_seconds).toLocaleString(currentLocale()) }) : n.timing.start !== null ? m.kanban_timing_unknown() : null}</span>
          </div> : <div className="min-w-0 py-2 text-xs text-muted">
            {ancestors.length === 0 && descendants.length === 0 && <span>{m.kanban_no_relationships()}</span>}
            {(ancestors.length > 0 || descendants.length > 0) && <details open={expanded.has(n.key)} onToggle={(e) => { const open = e.currentTarget.open; setExpanded(prev => { if (prev.has(n.key) === open) return prev; const next = new Set(prev); if (open) next.add(n.key); else next.delete(n.key); return next }) }}>
              <summary className="cursor-pointer py-4">{m.kanban_view_relationships()}</summary>
              {expanded.has(n.key) && [{ label: m.kanban_ancestors(), refs: ancestors }, { label: m.kanban_descendants(), refs: descendants }].map(({ label, refs }) => refs.length > 0 && <div key={label} className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1"><span>{label}</span>{refs.map(key => <button key={key} type="button" className="min-h-11 break-all px-1 text-accent-text underline" onClick={() => choose(key)}>{key}</button>)}</div>)}
            </details>}
          </div>}
        </li>
      })}
    </ul>
    {selected && selectedTask && <TaskDialog key={selected.key} board={selected.board} task={selectedTask} readOnly={!!data?.read_only || query.isError} onClose={() => setSelection(null)} onChanged={onChanged} />}
  </section>
}

function KanbanColumns({ board, columns, present, previous, animate, lane, empty, readOnly, stale, selected, onToggle, onOpen, onChanged }: { board: string | undefined; columns: KanbanColumn[]; present: PlacedTask[]; previous: Map<string, PlacedTask>; animate: boolean; lane: number; empty: Set<string>; readOnly: boolean; stale: boolean; selected: string[]; onToggle: (id: string) => void; onOpen: (id: string) => void; onChanged: () => void }) {
  return (
    <div className="kanban-board" id="kanbanList">
      {columns.map((col) => (
        <section key={col.name} className="kanban-column gap-2" data-motion-group={JSON.stringify([lane, col.name])} data-empty={empty.has(col.name) ? '' : undefined} aria-label={statusLabel(col.name, col.label)}>
          <SectionHeader detail={<RollingNumber value={col.tasks.length} animate={animate} />}>{statusLabel(col.name, col.label)}</SectionHeader>
          <div className="flex flex-col gap-2">
            {col.tasks.length === 0 && <div className="text-xs text-muted">{m.kanban_no_tasks()}</div>}
            {present.filter(task => task.motionColumn === col.name).map((task) => {
              const id = String(task.id)
              return <KanbanCard key={id} sessionArrives={animate && previous.has(id) && !previous.get(id)?.session_id} board={board} task={task} readOnly={readOnly} stale={stale} selected={selected.includes(id)} onToggle={() => onToggle(id)} onOpen={() => onOpen(id)} onChanged={onChanged} />
            })}
          </div>
        </section>
      ))}
    </div>
  )
}

/**
 * One owner for a card's actions, shared by its dialog and its context menu (TAL-1157). The server owns which actions a
 * card offers and whether leaving Running needs confirmation (TAL-557); `confirmation` must be rendered by the caller.
 */
function useKanbanCardActions(board: string | undefined, task: KanbanTask, readOnly: boolean, onChanged: () => void) {
  const [pendingRunningExit, setPendingRunningExit] = useState<(() => void) | null>(null)
  const taskId = String(task.id)
  const act = useKanbanMutation({
    resource: () => cardResource(board, taskId),
    readKeys: () => kanbanReads(board, [taskId]),
    // Unblock lands in Ready, which the server may re-gate on parents.
    effect: ({ action, body }: { action: 'patch' | 'block' | 'unblock'; body: Record<string, unknown> }) => ({ fields: { status: action === 'block' ? 'blocked' : action === 'unblock' ? 'ready' : body.status } }),
    mutationFn: ({ action, body }) => api.kanbanTaskAction(board, task.id, action, body),
    onSuccess: () => { showToast(m.saved()) },
    // A refusal (the task changed since this board was read) refetches, so the card shows its current actions.
    onError: (e) => { showErrorToast(e) },
  })
  // Dispatch starts a worker on the server: only its control is busy.
  const dispatchTask = useMutation({ mutationFn: () => api.kanbanTaskAction(board, task.id, 'dispatch', {}), onSuccess: () => { showToast(m.saved()); onChanged() }, onError: (e) => { showErrorToast(e); onChanged() } })
  // A confirmed write says so; the server refuses to take a task out of Running without it.
  const request = (fn: (confirm: { confirm_running_exit: boolean }) => void) => { if (readOnly) return; if (task.requires_running_exit_confirmation) setPendingRunningExit(() => () => fn({ confirm_running_exit: true })); else fn({ confirm_running_exit: false }) }
  return {
    setStatus: (status: string) => request((confirm) => act.mutate({ action: 'patch', body: { status, ...confirm } })),
    block: () => request((confirm) => act.mutate({ action: 'block', body: confirm })),
    unblock: () => request(() => act.mutate({ action: 'unblock', body: {} })),
    dispatch: () => { if (!readOnly) dispatchTask.mutate() },
    dispatching: dispatchTask.isPending,
    confirmation: <ConfirmDialog open={pendingRunningExit !== null} onOpenChange={(o) => { if (!o) setPendingRunningExit(null) }} title={m.kanban_leave_running_title()} description={m.kanban_leave_running_body()} confirmLabel={m.kanban_continue()} cancelLabel={m.cancel()} danger onConfirm={() => pendingRunningExit?.()} />,
  }
}

/** A board card: click opens its dialog; right-click or long-press opens the same actions as a menu (TAL-1157). */
function KanbanCard({ board, task, sessionArrives, readOnly, stale, selected, onToggle, onOpen, onChanged }: { board: string | undefined; task: KanbanTask; sessionArrives: boolean; readOnly: boolean; stale: boolean; selected: boolean; onToggle: () => void; onOpen: () => void; onChanged: () => void }) {
  const id = String(task.id)
  // A pending create has no server identity yet, so it cannot be opened or acted on, the same as its checkbox.
  const provisional = id.includes(':new:')
  // Read-only and stale boards offer only Open.
  const writable = !readOnly && !stale
  const card = useKanbanCardActions(board, task, !writable || provisional, onChanged)
  const actions = task.available_actions
  const status = task.status ?? ''
  return (
    <>
      <ContextMenu
        label={m.kanban_task_menu()}
        trigger={
          <div data-task-id={id} className="flex items-start gap-2">
            {!readOnly && <input type="checkbox" className="mt-3 shrink-0" checked={selected} disabled={stale || provisional} onChange={onToggle} aria-label={m.kanban_select_task({ a0: task.title ?? id })} />}
            <div className="min-w-0 flex-1">
              <KanbanTaskButton sessionArrives={sessionArrives} task={task} disabled={provisional} selected={selected} onOpen={onOpen} />
            </div>
          </div>
        }
      >
        <MenuItem disabled={provisional} onClick={onOpen}>{m.kanban_open()}</MenuItem>
        {writable && (
          <>
            {actions.move_to.length > 0 && (
              <>
                <MenuSeparator />
                {/* The server's move targets in its order, after the current status. */}
                <MenuRadioGroup value={status} disabled={provisional} onValueChange={(next: string) => { if (next !== status) card.setStatus(next) }}>
                  <MenuGroupLabel>{m.kanban_move_to()}</MenuGroupLabel>
                  {[status, ...actions.move_to.filter((s) => s !== status)].map((s) => (
                    <MenuChoiceItem key={s} value={s} closeOnClick>{statusLabel(s)}</MenuChoiceItem>
                  ))}
                </MenuRadioGroup>
              </>
            )}
            <MenuSeparator />
            <MenuItem disabled={provisional || card.dispatching} onClick={card.dispatch}>{m.kanban_dispatch()}</MenuItem>
            {actions.block && <MenuItem disabled={provisional} onClick={card.block}>{m.kanban_block()}</MenuItem>}
            {actions.unblock && <MenuItem disabled={provisional} onClick={card.unblock}>{m.kanban_unblock()}</MenuItem>}
            {actions.complete && <MenuItem disabled={provisional} onClick={() => card.setStatus('done')}>{m.kanban_complete()}</MenuItem>}
            {actions.archive && <MenuItem disabled={provisional} onClick={() => card.setStatus('archived')}>{m.kanban_archive()}</MenuItem>}
            <MenuSeparator />
            <MenuItem disabled={provisional} onClick={onToggle}>{selected ? m.kanban_deselect() : m.kanban_select()}</MenuItem>
          </>
        )}
      </ContextMenu>
      {card.confirmation}
    </>
  )
}

function TaskDialog({ board, task, readOnly, onClose, onChanged }: { board: string | undefined; task: KanbanTask; readOnly: boolean; onClose: () => void; onChanged: () => void }) {
  const [comment, setComment] = useState('')
  const [parentId, setParentId] = useState('')
  const effects = useResourceEffects()
  const busy = readOnly
  const taskId = String(task.id)
  const log = useQuery({ queryKey: [...keys.kanban.board(board), 'task-log', String(task.id)], queryFn: () => api.fetchKanbanTaskLog(board, task.id), staleTime: 10_000 })
  const detail = useQuery({ queryKey: [...keys.kanban.board(board), 'task', String(task.id)], queryFn: () => api.fetchKanbanTask(board, task.id), staleTime: 10_000 })
  const link = useKanbanMutation({
    resource: ({ parent, child }: { parent: string; child: string; remove: boolean }) => linkResource(board, parent, child),
    readKeys: ({ parent, child }) => kanbanReads(board, [parent, child]),
    effect: ({ remove }) => remove ? { remove: true } : { value: true },
    mutationFn: ({ parent, child, remove }) => remove ? api.unlinkKanbanTasks(board, parent, child) : api.linkKanbanTasks(board, parent, child),
    onError: (e) => showErrorToast(e),
  })
  const links = detail.data?.links
  // A linked task the server could not name (since deleted) falls back to its id.
  const linked = new Map((detail.data?.link_tasks ?? []).map((t) => [t.id, t]))
  const card = useKanbanCardActions(board, task, readOnly, onChanged)
  // A sent comment joins the log at once; a refused one stays there with Retry instead of losing its text.
  const [unsent, setUnsent] = useState<string[]>([])
  const commentWrite = useKanbanMutation({
    resource: ({ resource }: { resource: string; text: string }) => resource,
    readKeys: () => kanbanReads(board, [taskId]), exclusive: true,
    effect: ({ text }) => ({ fields: { text } }),
    mutationFn: ({ text }) => api.kanbanTaskAction(board, task.id, 'comments', { body: text, text }),
    onError: (e) => showErrorToast(e),
  })
  const sendComment = (text: string) => commentWrite.mutate({ text, resource: newResource(`kanban-comment-${board ?? ''}-${taskId}`) }, { onError: (e) => { if (isDefiniteRefusal(e)) setUnsent((rows) => [...rows, text]) } })
  const sending = withCreated<{ text: string }>([], `kanban-comment-${board ?? ''}-${taskId}`, effects)
  const entries: unknown[] = log.data?.log ?? log.data?.entries ?? []
  const actions = task.available_actions
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }} title={task.title ?? String(task.id)} description={task.description ?? undefined} maxWidth={640}>
      <div className="flex flex-col gap-3 text-sm">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <span>{m.kanban_column_label()}:</span>
          <Select value={task.status ?? ''} disabled={busy || actions.move_to.length === 0} onValueChange={card.setStatus} aria-label={m.kanban_column_label()}>
            {[...new Set([task.status ?? '', ...actions.move_to])].map((c) => <option key={c} value={c}>{c}</option>)}
          </Select>
          {task.assignee && <span>{task.assignee}</span>}
          {task.session_id && <Link to="/session/$sessionId" params={{ sessionId: task.session_id }} className="text-accent-text underline">{m.kanban_open_session()}</Link>}
        </div>
        {!readOnly && (
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy || card.dispatching} aria-busy={card.dispatching || undefined} onClick={card.dispatch}>{m.kanban_dispatch()}</Button>
            {actions.block && <Button disabled={busy} onClick={card.block}>{m.kanban_block()}</Button>}
            {actions.unblock && <Button disabled={busy} onClick={card.unblock}>{m.kanban_unblock()}</Button>}
            {actions.complete && <Button disabled={busy} onClick={() => card.setStatus('done')}>{m.kanban_complete()}</Button>}
            {actions.archive && <Button disabled={busy} onClick={() => card.setStatus('archived')}>{m.kanban_archive()}</Button>}
          </div>
        )}
        <div role="group" aria-label={m.kanban_links()}>
          <div className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted">{m.kanban_links()}</div>
          {links && (
            <div className="grid gap-2 text-xs sm:grid-cols-2">
              {([[m.kanban_parents(), (id: string) => ({ parent: id, child: taskId }), links.parents], [m.kanban_children(), (id: string) => ({ parent: taskId, child: id }), links.children]] as const).map(([label, pair, ids]) => [label, pair, withLinkEffects(ids, board, taskId, pair, effects)] as const).map(([label, pair, ids]) => (
                <div key={label}>
                  <div className="text-muted">{label}</div>
                  {ids.length === 0 && <div className="text-muted">—</div>}
                  <ul>
                    {ids.map((id) => {
                      const named = linked.get(id)
                      return (
                        <li key={id} className="flex items-center gap-1">
                          {named ? <span className="min-w-0 truncate" title={id}>{named.title} <span className="text-muted">· {statusLabel(named.status)}</span></span> : <span className="font-mono">{id}</span>}
                          {!readOnly && <IconButton label={m.kanban_remove_dependency_named({ a0: named ? `${named.title} (${id})` : id })} className="h-6 w-6" onClick={() => link.mutate({ ...pair(id), remove: true })}><X size={12} aria-hidden="true" /></IconButton>}
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
          {!readOnly && (
            <form onSubmit={(e) => { e.preventDefault(); if (parentId.trim()) { link.mutate({ parent: parentId.trim(), child: taskId, remove: false }); setParentId('') } }} className="mt-2 flex gap-2">
              <TextInput value={parentId} onChange={(e) => setParentId(e.target.value)} placeholder={m.kanban_parents_placeholder()} aria-label={m.kanban_parents_placeholder()} />
              <Button type="submit" disabled={!parentId.trim()}>{m.kanban_add_dependency()}</Button>
            </form>
          )}
        </div>
        {card.confirmation}
        <div>
          <div className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted">{m.kanban_comments()}</div>
          {!readOnly && (
            <form onSubmit={(e) => { e.preventDefault(); if (comment.trim()) { sendComment(comment.trim()); setComment('') } }} className="flex gap-2">
              <TextInput value={comment} onChange={(e) => setComment(e.target.value)} placeholder={m.kanban_add_comment()} aria-label={m.kanban_add_comment()} />
              <Button type="submit">{m.add()}</Button>
            </form>
          )}
        </div>
        <div>
          <div className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted">{m.kanban_log()}</div>
          {log.isPending && <LoadingState />}
          {log.isSuccess && entries.length === 0 && sending.length === 0 && unsent.length === 0 && <div className="text-xs text-muted">—</div>}
          <ul className="max-h-60 overflow-y-auto text-xs">
            {entries.map((e, i) => {
              const row = typeof e === 'object' && e !== null ? (e as Record<string, unknown>) : {}
              const when = row.ts ?? row.created_at
              const text = [row.message, row.text, row.body, row.event].find((v) => typeof v === 'string')
              return <li key={i} className="border-b border-border-subtle py-1"><span className="text-muted">{formatDate(typeof when === 'number' || typeof when === 'string' ? when : null)}</span> {typeof text === 'string' ? text : JSON.stringify(e)}</li>
            })}
            {sending.map((row, i) => <li key={`sending-${i}`} className="border-b border-border-subtle py-1">{row.text}</li>)}
            {unsent.map((text, i) => (
              <li key={`unsent-${i}`} className="flex items-center gap-2 border-b border-border-subtle py-1">
                <span className="min-w-0 flex-1">{text}</span>
                <button type="button" className="linklike shrink-0" onClick={() => { setUnsent((rows) => rows.filter((_, j) => j !== i)); sendComment(text) }}>{m.retry()}</button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Dialog>
  )
}

/** Closes on Create: the card shows at once while the server creates it. */
function CreateTaskDialog({ columns, onClose, onSubmit }: { columns: string[]; onClose: () => void; onSubmit: (task: { title: string; description: string; status: string }) => void }) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [status, setStatus] = useState(columns[0] ?? '')
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }} title={m.kanban_new_task()}>
      <form onSubmit={(e) => { e.preventDefault(); if (title.trim()) onSubmit({ title: title.trim(), description: description.trim(), status }) }} className="flex flex-col gap-1">
        <FieldRow label={m.kanban_task_title()} htmlFor="kanbanTitle"><TextInput id="kanbanTitle" required value={title} onChange={(e) => setTitle(e.target.value)} /></FieldRow>
        <FieldRow label={m.kanban_description_placeholder()} htmlFor="kanbanDesc"><textarea id="kanbanDesc" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} className="w-full rounded-md border border-border bg-input px-3 py-2 text-sm text-text" /></FieldRow>
        <FieldRow label={m.kanban_column_label()} htmlFor="kanbanStatus"><Select id="kanbanStatus" value={status} onValueChange={(v) => setStatus(v)} className="w-full">{columns.map((c) => <option key={c} value={c}>{c}</option>)}</Select></FieldRow>
        <div className="mt-3 flex justify-end gap-2"><Button onClick={onClose}>{m.cancel()}</Button><Button variant="primary" type="submit">{m.create()}</Button></div>
      </form>
    </Dialog>
  )
}

function CreateBoardDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  // The server derives the slug from the name and switches to the new board.
  const create = useMutation({ mutationFn: () => api.createKanbanBoard(name.trim()), onSuccess: () => { onCreated() }, onError: (e) => setError(e instanceof Error ? e.message : String(e)) })
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }} title={m.kanban_new_board()}>
      <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate() }} className="flex flex-col gap-1">
        <FieldRow label={m.kanban_board_name()} htmlFor="kanbanBoardName"><TextInput id="kanbanBoardName" required value={name} onChange={(e) => setName(e.target.value)} /></FieldRow>
        {error && <div role="alert" className="text-sm text-error">{error}</div>}
        <div className="mt-3 flex justify-end gap-2"><Button onClick={onClose}>{m.cancel()}</Button><Button variant="primary" type="submit" disabled={create.isPending}>{m.create()}</Button></div>
      </form>
    </Dialog>
  )
}
