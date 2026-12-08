import { Dialog as BaseDialog } from '@base-ui/react/dialog'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Bell, History, Trash2, X } from 'lucide-react'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import type { UpdateNotification, UpdateNotifications } from '@maudecode/talaria-web-contracts'
import { isApiError } from '../../schemas/common'
import { m } from '../../paraglide/messages.js'
import { cn } from '../../ui/cn'
import { BACKDROP_MOTION, DIALOG_MOTION } from '../../ui/popupMotion'
import { SIDEBAR_ROW } from '../../shell/nav'
import { SidebarRowContent } from '../../shell/SidebarRowContent'
import { dismissToast, removeToast, showRichToast, showToast, type ToastAction } from '../toast/toast'
import { StatusIcon, UpdatingDialog, type UpdateDialogTarget } from './UpdatingDialog'
import { ServerStoppedOverlay } from '../notices/ServerStoppedOverlay'
import { useResourceEffects, useResourceMutation, withEffects } from '../sessions/useResourceMutation'
import { IconButton } from '../../ui/Button'
import { RowContextMenu } from '../../ui/Menu'
import { noticeKey, noticeReadKey, notificationReadKeys, useMarkNotificationRead } from './notificationRead'
import { currentLocale } from '../../i18n/runtime'
import { formatDateTime } from '../../i18n/units'

/** Server action that asks this tab to load the build the server now serves; the server clears the notice only after verifying it. */
const RELOAD_ACTION = 'reload'

const formatTimestamp = (value: string) => formatDateTime(currentLocale(), value, { dateStyle: 'medium', timeStyle: 'short' })

interface CenterContextValue { unread: number; show: () => void }
const CenterContext = createContext<CenterContextValue | null>(null)

/**
 * Settings' handle on the Updating dialog. `begin` opens it for the clicked target before the apply
 * request settles; `settle` hands over the apply response or error; `dismiss` hides it (the Agent
 * confirmation dialog takes over). Everything shown after that comes from the server's record.
 */
export interface UpdateProgress {
  begin: (target: UpdateDialogTarget) => void
  settle: (target: UpdateDialogTarget, outcome: { notification_id?: string | undefined; message?: string | undefined; error?: string | undefined; status?: string | undefined } | { failure: unknown }) => void
  dismiss: () => void
}
const ProgressContext = createContext<UpdateProgress | null>(null)
/** Null outside the app shell (isolated component tests). */
export const useUpdateProgress = () => useContext(ProgressContext)

/** The dialog's device-local state for the operation this tab just started, until the server's record takes over. */
interface Tracking {
  target: UpdateDialogTarget
  /** The tab's server record when the click happened; only a newer record (or `notificationId`) belongs to this start. */
  baseline: string | null
  notificationId: string | null
  /** When the apply request lost the server: the outcome is unknown until a later read answers. */
  lostAt: number | null
  /** The server's answer when it returned no operation record to follow. */
  message: string | null
}
/** The tab's server record as of now; a rejoin of the same record changes only its join time. */
const recordKey = (row: UpdateNotification | null, joinedAt: string | null) => row ? `${row.id}@${row.updated_at}@${joinedAt ?? ''}` : null
/** A lost connection or server failure leaves the apply outcome unknown until a notification read reconciles it. */
const lostServer = (error: unknown) => isApiError(error) ? error.kind === 'network' || error.kind === 'timeout' || (error.status >= 500 && error.status < 600) : true
/** How long an outcome that closes by itself (`dialog_close: 'auto'`) stays readable. */
const AUTO_CLOSE_MS = 2_500

export function UpdateNotificationProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const qc = useQueryClient()
  const navigate = useNavigate()
  const primed = useRef(false)
  const observedPhases = useRef(new Map<string, string>())
  const observedScope = useRef<string | null>(null)
  const observedCompletions = useRef('')
  const visiblePersistent = useRef(new Set<string>())
  const visibleServerToasts = useRef(new Set<string>())
  const persistentVersions = useRef(new Map<string, string>())
  const [tracking, setTracking] = useState<Tracking | null>(null)
  const notifications = useQuery({
    queryKey: keys.updateNotifications, queryFn: api.fetchUpdateNotifications, staleTime: 1_000,
    refetchOnWindowFocus: 'always', refetchOnReconnect: 'always',
    refetchInterval: (query) => {
      const data = query.state.data
      // Only transport cadence is local; the server owns whether an operation is active or presents a dialog.
      const active = data?.tab_update?.active || data?.tab_update?.presents_dialog
        || data?.notifications.some((row) => row.active || row.presents_dialog)
      return open || tracking?.message === null || active ? 2_000 : 30_000
    },
  })
  // The record whose dialog is open. The server opens it (`presents_dialog`); it stays open on that record until the
  // record's `dialog_close` lets the user close it, or closes it by itself.
  const [following, setFollowing] = useState<string | null>(null)
  // The record whose running dialog the user hid (device-local): the update goes on and stays in Notifications.
  const [hidden, setHidden] = useState<string | null>(null)
  const tabUpdate = notifications.data?.tab_update ?? null
  const tabJoinedAt = notifications.data?.tab_joined_at ?? null
  const records = (() => { const rows = notifications.data?.notifications ?? []; return tabUpdate && !rows.some((row) => row.id === tabUpdate.id) ? [tabUpdate, ...rows] : rows })()
  const started = tracking && tabUpdate?.target === tracking.target && (tabUpdate.id === tracking.notificationId || recordKey(tabUpdate, tabJoinedAt) !== tracking.baseline) ? tabUpdate : null
  // A hidden record comes back once it stops running: the dialog follows it again, so its outcome shows and closes
  // as its `dialog_close` says (the server stops presenting terminal outcomes by itself).
  const hiddenRow = hidden === null ? null : records.find((row) => row.id === hidden) ?? null
  if (hiddenRow && !hiddenRow.active) { setHidden(null); setFollowing(hiddenRow.id) }
  const presents = (row: typeof tabUpdate): row is NonNullable<typeof tabUpdate> => row !== null && row.presents_dialog && row.id !== hidden
  const presenting = (presents(tabUpdate) ? tabUpdate : null) ?? records.find(presents) ?? null
  // Once the record this tab started arrives, or the server presents one, the dialog follows that record.
  const opened = (started ?? presenting)?.id ?? null
  if (opened !== null && opened !== following) setFollowing(opened)
  if (started && tracking) setTracking(null)
  const dialogRow = started ?? presenting ?? records.find((row) => row.id === following) ?? null
  const dialogRowId = dialogRow?.id ?? null
  const closeDialog = () => { setTracking(null); setFollowing(null) }
  const autoClose = dialogRow?.dialog_close === 'auto' ? `${dialogRow.id}@${dialogRow.updated_at}` : null
  useEffect(() => {
    if (!autoClose) return
    const timer = setTimeout(closeDialog, AUTO_CLOSE_MS)
    return () => { clearTimeout(timer) }
  }, [autoClose, closeDialog])
  // The dialog replaces this record's phase toasts while it shows them.
  const shownRowId = dialogRowId
  const progress: UpdateProgress = ({
    begin: (target) => {
      setFollowing(null)
      setHidden(null)
      setTracking({ target, baseline: recordKey(tabUpdate, tabJoinedAt), notificationId: null, lostAt: null, message: null })
      void qc.invalidateQueries({ queryKey: keys.updateNotifications })
    },
    settle: (target, outcome) => {
      setTracking((current) => {
        if (current?.target !== target) return current
        if ('failure' in outcome) return lostServer(outcome.failure)
          ? { ...current, lostAt: Date.now() }
          : { ...current, message: outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure) }
        return outcome.notification_id ? { ...current, notificationId: outcome.notification_id } : { ...current, message: outcome.message ?? outcome.error ?? outcome.status ?? m.update_dialog_unverified() }
      })
      void qc.invalidateQueries({ queryKey: keys.updateNotifications })
    },
    dismiss: () => { closeDialog() },
  })
  useEffect(() => () => { for (const toastId of visibleServerToasts.current) removeToast(toastId) }, [])
  // A new service worker taking over is a signal that the server may serve a newer build: recheck now.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const recheck = () => { void qc.invalidateQueries({ queryKey: keys.updateNotifications }) }
    navigator.serviceWorker.addEventListener('controllerchange', recheck)
    return () => { navigator.serviceWorker.removeEventListener('controllerchange', recheck) }
  }, [qc])
  useEffect(() => {
    if (notifications.data || observedScope.current === null) return
    for (const toastId of visibleServerToasts.current) removeToast(toastId)
    primed.current = false
    observedPhases.current.clear()
    visiblePersistent.current.clear()
    visibleServerToasts.current.clear()
    persistentVersions.current.clear()
    observedScope.current = null
    setTracking(null)
    setFollowing(null)
  }, [notifications.data])
  // Dismiss, Clear all and read show at once; rows the server keeps come back with its answer.
  const effects = useResourceEffects()
  const dismiss = useResourceMutation({ resource: noticeKey, queryKey: [], readKeys: () => notificationReadKeys, effect: () => ({ remove: true }), mutationFn: api.dismissUpdateNotification, onError: (error) => showToast(`Couldn't dismiss the notification: ${error instanceof Error ? error.message : String(error)}`, 5_000, 'error') })
  const clear = useResourceMutation({
    resource: (ids: string[]) => ids.map(noticeKey), queryKey: [], readKeys: () => notificationReadKeys, effect: () => ({ remove: true }),
    mutationFn: () => api.clearUpdateNotifications(),
    onSuccess: (result) => {
      qc.setQueryData(keys.updateNotifications, result)
      const remaining = new Set(result.notifications.map((row) => `server-${row.id}`))
      for (const toastId of visibleServerToasts.current) if (!remaining.has(toastId)) dismissToast(toastId)
    },
    onError: (error) => showToast(`Couldn't clear notifications: ${error instanceof Error ? error.message : String(error)}`, 5_000, 'error'),
  })
  const action = useMutation({
    mutationFn: async ({ id, actionId }: { id: string; actionId: string }) => {
      const row = await api.performUpdateNotificationAction(id, actionId)
      if (actionId === RELOAD_ACTION) window.location.reload()
      return row
    },
    onSuccess: (row) => {
      qc.setQueryData<UpdateNotifications>(keys.updateNotifications, (current) => current ? { ...current, notifications: current.notifications.map((item) => item.id === row.id ? row : item) } : current)
      if (!row.requires_interaction) dismissToast(`server-${row.id}`)
      void qc.invalidateQueries({ queryKey: keys.updateNotifications })
    },
    onError: (error) => showToast(`Couldn't complete that notification action: ${error instanceof Error ? error.message : String(error)}`, 5_000, 'error'),
  })
  const read = useMarkNotificationRead()
  const serverRows = notifications.data?.notifications ?? []
  const rows = withEffects(withEffects(serverRows, (row) => noticeReadKey(row.id), effects), (row) => noticeKey(row.id), effects)
  // The badge drops each unread row the user just read or removed.
  const readNow = serverRows.filter((row) => row.unread && !rows.some((shown) => shown.id === row.id && shown.unread)).length
  const unread = Math.max(0, (notifications.data?.unread_count ?? 0) - readNow)

  const readMutate = read.mutate
  const markRead = (row: UpdateNotification) => { if (row.unread) readMutate(row.id) }
  const openDestination = (row: UpdateNotification) => {
    const destination = row.destination
    if (destination?.key === 'settings.system') {
      setOpen(false)
      void navigate({ to: '/settings/$section', params: { section: 'system' } })
    } else if (destination && 'execution_id' in destination) {
      setOpen(false)
      void navigate({ to: '/tasks', search: { job: destination.job_id, job_store: destination.profile, execution: destination.execution_id } })
    }
  }
  const interact = (row: UpdateNotification, options: { navigate?: boolean; closeToast?: boolean } = {}) => {
    if (options.closeToast) dismissToast(`server-${row.id}`)
    if (options.navigate) openDestination(row)
    if (row.kind !== 'cron_completion') markRead(row)
  }
  const performMutation = action.mutateAsync
  const performAction = (row: UpdateNotification, actionId: string) => performMutation({ id: row.id, actionId }).then(() => undefined)

  useEffect(() => {
    if (!notifications.data) return
    const completionSnapshot = notifications.data.notifications
      .filter((row) => row.kind === 'cron_completion')
      .map((row) => `${row.id}:${row.unread}`).join(',')
    if (observedCompletions.current !== completionSnapshot) {
      observedCompletions.current = completionSnapshot
      void qc.invalidateQueries({ queryKey: keys.crons.lists })
    }
    if (observedScope.current !== notifications.data.scope_id) {
      for (const toastId of visibleServerToasts.current) removeToast(toastId)
      primed.current = false
      observedPhases.current.clear()
      visiblePersistent.current.clear()
      visibleServerToasts.current.clear()
      persistentVersions.current.clear()
      if (observedScope.current !== null) { setTracking(null); setFollowing(null) }
      observedScope.current = notifications.data.scope_id
    }
    const destinationActions = (row: UpdateNotification): ToastAction[] => row.destination && (row.destination.key === 'settings.system' || 'execution_id' in row.destination) ? [{
      id: 'open-destination', label: row.destination.label, style: 'default',
      onSelect: () => interact(row, { navigate: true, closeToast: !row.requires_interaction }),
    }] : []
    const unresolvedPersistent = new Set<string>()
    let phaseChanged = false
    for (const row of notifications.data.notifications) {
      const toastId = `server-${row.id}`
      const priorPhase = observedPhases.current.get(row.id)
      const requiresInteraction = row.requires_interaction
      if ((row.id === shownRowId && !requiresInteraction) || (row.kind === 'cron_completion' && (!row.unread || row.show_toast !== true) && visibleServerToasts.current.has(toastId))) {
        removeToast(toastId)
        visibleServerToasts.current.delete(toastId)
      }
      if (requiresInteraction) {
        unresolvedPersistent.add(toastId)
        if (!visiblePersistent.current.has(toastId) || persistentVersions.current.get(toastId) !== row.updated_at) {
          showRichToast({
            id: toastId, revision: row.updated_at, title: row.title, text: row.message, ttl: 0,
            kind: row.severity === 'critical' ? 'error' : 'warning', dismissible: false,
            actions: [...row.actions.map((item) => ({ ...item, onSelect: () => performAction(row, item.id) })), ...destinationActions(row)],
            onBodySelect: () => interact(row, { navigate: row.destination?.key === 'settings.system' }),
            bodyLabel: `${row.title}. ${row.message}`,
          })
          visibleServerToasts.current.add(toastId)
          persistentVersions.current.set(toastId, row.updated_at)
        }
      } else if (primed.current && row.id !== shownRowId && (row.kind !== 'cron_completion' || (row.unread && row.show_toast === true)) && (priorPhase === undefined || ((row.kind === 'update' || row.kind === 'agent_recovery') && priorPhase !== row.phase))) {
        showRichToast({
          id: toastId,
          revision: row.updated_at,
          title: row.title,
          text: row.message,
          ttl: 4_500,
          kind: row.severity === 'critical' ? 'error' : row.severity === 'warning' ? 'warning' : 'info',
          dismissible: true,
          actions: [...row.actions.map((item) => ({ ...item, onSelect: () => performAction(row, item.id) })), ...destinationActions(row)],
          onDismiss: () => interact(row),
          onBodySelect: () => interact(row, { navigate: row.destination !== null, closeToast: true }),
          bodyLabel: `${row.title}. ${row.message}`,
        })
        visibleServerToasts.current.add(toastId)
      }
      if (primed.current && (row.kind === 'update' || row.kind === 'agent_recovery') && priorPhase !== row.phase) phaseChanged = true
      observedPhases.current.set(row.id, row.phase)
    }
    // TAL-1525: a server phase change can install a new version; reread what Settings shows about it.
    if (phaseChanged) for (const queryKey of [keys.updates.check, keys.health.system, keys.health.agent, keys.settings]) void qc.invalidateQueries({ queryKey })
    for (const toastId of visiblePersistent.current) if (!unresolvedPersistent.has(toastId)) dismissToast(toastId)
    const current = new Set(notifications.data.notifications.map((row) => `server-${row.id}`))
    for (const toastId of visibleServerToasts.current) if (!current.has(toastId)) dismissToast(toastId)
    visiblePersistent.current = unresolvedPersistent
    primed.current = true
  }, [notifications.data, interact, performAction, shownRowId, qc])

  const show = () => {
    setOpen(true)
    void qc.invalidateQueries({ queryKey: keys.updateNotifications })
    for (const row of rows) if (row.unread && row.kind !== 'cron_completion') markRead(row)
  }

  // The read endpoint is the dialog's connection probe: a failing or paused poll, or a lost apply not yet answered by a later read.
  const reconnecting = notifications.isError || notifications.failureCount > 0 || notifications.fetchStatus === 'paused'
    || (tracking?.lostAt != null && notifications.dataUpdatedAt <= tracking.lostAt)
  // TAL-2843: reads that failed since the last answer; the line names the attempt in progress.
  const [answeredAt, setAnsweredAt] = useState({ at: notifications.dataUpdatedAt, errors: notifications.errorUpdateCount })
  if (answeredAt.at !== notifications.dataUpdatedAt) setAnsweredAt({ at: notifications.dataUpdatedAt, errors: notifications.errorUpdateCount })
  const failedReads = notifications.errorUpdateCount - answeredAt.errors
  const dialogTarget = dialogRow?.target ?? tracking?.target ?? null

  return <CenterContext.Provider value={{ unread, show }}><ProgressContext.Provider value={progress}>
    {children}
    {dialogTarget && <UpdatingDialog
      target={dialogTarget}
      row={dialogRow}
      message={tracking?.message ?? null}
      lost={tracking?.lostAt != null}
      reconnecting={reconnecting}
      reconnectAttempt={failedReads > 0 ? failedReads + 1 : 0}
      checking={notifications.isFetching}
      actionPending={action.isPending && action.variables?.id === dialogRowId}
      onAction={(actionId) => { if (dialogRow) action.mutate({ id: dialogRow.id, actionId }) }}
      onCheckAgain={() => { void notifications.refetch() }}
      onClose={closeDialog}
      onHide={() => { setHidden(dialogRowId); closeDialog() }}
    />}
    <ServerStoppedOverlay suppressed={dialogTarget !== null || notifications.data?.notifications.some((row) => row.active && row.target === 'webui') === true} />
    <BaseDialog.Root open={open} onOpenChange={setOpen}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className={cn('fixed inset-0 z-[1300] bg-black/45', BACKDROP_MOTION)} />
        <BaseDialog.Popup className={cn('fixed right-4 top-4 z-[1301] flex max-h-[calc(100dvh-2rem)] w-[min(94%,420px)] flex-col overflow-hidden rounded-2xl border border-border bg-surface text-text shadow-md outline-none max-[641px]:inset-x-2 max-[641px]:top-auto max-[641px]:bottom-[calc(8px+env(safe-area-inset-bottom,0px))] max-[641px]:w-auto max-[641px]:max-h-[78dvh]', DIALOG_MOTION)}>
          <header className="flex items-start gap-3 border-b border-border px-5 py-4">
            <div className="flex-1 min-w-0"><BaseDialog.Title className="text-base font-semibold text-strong">{m.update_notifications()}</BaseDialog.Title><BaseDialog.Description className="mt-0.5 text-sm text-muted">{m.update_notifications_description()}</BaseDialog.Description></div>
            <button type="button" className="min-h-9 rounded-lg border-0 bg-transparent px-2 text-xs font-semibold text-accent-text transition-[transform,opacity] active:scale-[.97] disabled:cursor-default disabled:opacity-40" disabled={notifications.data?.can_clear !== true} onClick={() => clear.mutate(rows.filter((row) => row.can_dismiss).map((row) => row.id))}>{m.update_notifications_clear_all()}</button>
            <BaseDialog.Close className="flex size-9 items-center justify-center rounded-lg border-0 bg-transparent text-muted hover:bg-hover hover:text-text" aria-label={m.close()}><X size={18} aria-hidden="true" /></BaseDialog.Close>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {notifications.isPending ? <p className="px-3 py-10 text-center text-sm text-muted">{m.loading()}</p>
              : notifications.isError ? <p className="px-3 py-10 text-center text-sm text-error">{m.update_notifications_unavailable()}</p>
                : rows.length === 0 ? <div className="px-5 py-12 text-center"><Bell className="mx-auto mb-3 size-7 text-muted" aria-hidden="true" /><p className="text-sm font-medium text-text">{m.update_notifications_empty()}</p></div>
                  : <ul className="flex flex-col gap-1">{rows.map((row) => {
                    const requiresAction = row.requires_interaction
                    const actionPending = action.isPending && action.variables?.id === row.id
                    const history = row.destination?.key === 'tasks.history' ? { label: row.destination.label, run: () => interact(row, { navigate: true }) } : null
                    const remove = row.can_dismiss ? { label: m.dismiss(), run: () => dismiss.mutate(row.id), danger: true } : null
                    return <RowContextMenu key={row.id} label={row.title} actions={history ? (remove ? [history, remove] : [history]) : []} trigger={<li className={cn('group flex gap-3 rounded-xl px-3 py-3', row.unread && 'bg-accent-bg', requiresAction && 'ring-1 ring-error/35')}>
                      <div className="mt-0.5 shrink-0"><StatusIcon notification={row} /></div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-start gap-2"><p className="flex-1 text-sm font-semibold text-text">{row.title}</p>{row.unread && <span className="mt-1 size-2 shrink-0 rounded-full bg-accent" aria-label="Unread" />}</div>
                        <p className="mt-1 text-sm leading-5 text-muted">{row.message}</p>
                        {row.detail && <p className="mt-1 whitespace-pre-line break-words text-xs leading-5 text-muted">{row.detail}</p>}
                        {(row.actions.length > 0 || row.destination?.key === 'settings.system' || history) && <div className="mt-3 flex flex-wrap gap-2">
                          {row.actions.map((item) => <button key={item.id} type="button" disabled={actionPending} className={cn('inline-flex min-w-24 items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-[transform,background,color,opacity] active:scale-[.97] disabled:cursor-wait disabled:opacity-75', item.style === 'primary' ? 'border-accent bg-accent text-accent-fg' : item.style === 'destructive' ? 'border-error bg-error text-white' : 'border-border text-text hover:bg-hover')} onClick={() => action.mutate({ id: row.id, actionId: item.id })}>{item.label}</button>)}
                          {row.destination?.key === 'settings.system' && <button type="button" className="rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-text transition-transform active:scale-[.97] hover:bg-hover" onClick={() => { interact(row, { navigate: true }) }}>{row.destination.label}</button>}
                          {history && <IconButton variant="ghost" label={history.label} onClick={history.run}><History aria-hidden="true" /></IconButton>}
                        </div>}
                        <time className="mt-2 block text-[11px] text-muted" dateTime={row.updated_at}>{formatTimestamp(row.updated_at)}</time>
                      </div>
                      {remove && <button type="button" className="flex size-9 shrink-0 items-center justify-center rounded-lg border-0 bg-transparent text-muted opacity-70 hover:bg-hover hover:text-error group-hover:opacity-100" aria-label={remove.label} onClick={remove.run}><Trash2 size={16} aria-hidden="true" /></button>}
                    </li>} />
                  })}</ul>}
          </div>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  </ProgressContext.Provider></CenterContext.Provider>
}

export function UpdateNotificationCenterButton({ placement }: { placement: 'sidebar' | 'titlebar' }) {
  const center = useContext(CenterContext)
  if (!center) throw new Error('UpdateNotificationCenterButton requires UpdateNotificationProvider')
  const sidebar = placement === 'sidebar'
  const buttonClass = sidebar
    ? cn(SIDEBAR_ROW, 'sidebar-icon-row has-tooltip')
    : 'app-titlebar-notifications relative inline-flex size-11 shrink-0 items-center justify-center bg-transparent border-0 text-muted rounded-lg cursor-pointer [-webkit-app-region:no-drag] hover:bg-hover hover:text-text'
  return <button type="button" className={buttonClass} data-panel={sidebar ? 'update-notifications' : undefined} data-tooltip={sidebar ? m.update_notifications() : undefined} aria-label={m.update_notifications()} onClick={center.show}>
    {sidebar ? <SidebarRowContent icon={Bell} label={m.update_notifications_rail_label()} /> : <Bell size={18} strokeWidth={1.5} aria-hidden="true" />}
    {center.unread > 0 && <span className="absolute right-1.5 top-1.5 min-w-4 h-4 rounded-full bg-accent px-1 text-xs font-semibold leading-4 text-accent-fg text-center" aria-label={m.update_notifications_unread({ count: center.unread })}>{center.unread > 9 ? '9+' : center.unread}</span>}
  </button>
}
