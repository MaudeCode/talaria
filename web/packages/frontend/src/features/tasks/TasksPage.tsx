/**
 * Tasks workbench: the page lists scheduled jobs and prompt queues, and an item
 * opens as a detail with a way back (or the create/edit form). Selection lives in
 * `?job=` so a task can be linked and the browser back button works; the editor is transient.
 */
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useMutation, useMutationState, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { Check, Copy, ListOrdered, Pause, Play, Plus, RefreshCw, Square, Trash2, type LucideIcon } from 'lucide-react'
import { copyWithToast } from '../../lib/clipboard'
import { m } from '../../paraglide/messages.js'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import type { CronJob, CronStoreHealth } from '@maudecode/talaria-web-contracts'
import { HubPage } from '../../shell/AppShell'
import { PanelHeadButton } from '../../shell/PanelHead'
import { useMediaQuery } from '../../shell/useShellState'
import { useLocale } from '../../i18n/useLocale'
import { BackButton, Button, IconButton } from '../../ui/Button'
import { Dot } from '../../ui/Badge'
import { HelpTip } from '../../ui/Field'
import { RightPanel } from '../../shell/RightPanel'
import { ConfirmDialog } from '../../ui/Dialog'
import { Row as ListRow, RowList } from '../../ui/List'
import { TabStrip } from '../../ui/TabStrip'
import type { TasksTab } from '../../schemas/url'
import { ContextMenu, MenuItem, RowContextMenu } from '../../ui/Menu'
import { EmptyState, ErrorState, LoadingState, epochMs, formatBytes, formatDate } from '../../ui/States'
import { resetTime } from '../../i18n/units'
import { showToast } from '../toast/toast'
import { showErrorToast } from '../toast/errorToast'
import { cn } from '../../ui/cn'
import { contextFromList, cronResource, jobId, runningIds, usageStrip } from './cronJob'
import { Markdown } from '../chat/render/Markdown'
import { runNowRefusal, statusLabel } from './automationStatus'
import { usePromptQueues, queueSelection } from './PromptQueue'
import type { CronCompletionNotice, PromptQueueRun } from '@maudecode/talaria-web-contracts'
import { JobForm, type EditorMode } from './JobForm'
import { reasoningLevelLabel } from '../composer/chips'
import { useResourceEffects, useResourceMutation, withCreated, withEffects, type ResourceEffect } from '../sessions/useResourceMutation'
import { getStreamContext, useStreamContext } from '../../stream/connection'
import { noticeKey, noticeReadKey, useMarkNotificationRead } from '../notifications/notificationRead'
import { currentLocale } from '../../i18n/runtime'

type CronAction = Parameters<typeof api.cronAction>[0]
type CronWrite = Exclude<CronAction, 'run'>
const runKey = ['cron-run'] as const

/** The job as stop, pause, resume or delete leaves it, shown until the server's next read. */
function cronEffect(action: CronWrite): ResourceEffect {
  if (action === 'delete') return { remove: true }
  if (action === 'stop') return { fields: { stopping: true, shown_state: 'stopping', can_stop: false } }
  return { fields: action === 'pause'
    ? { derived_state: 'paused', shown_state: 'paused', resumable: true, can_run_now: false, run_now_refusal: 'paused' }
    : { derived_state: 'active', shown_state: 'active', resumable: false, needs_attention: false, paused_reason: null, can_run_now: true, run_now_refusal: null } }
}
interface Editor { mode: EditorMode; job: CronJob | null; execution: string | undefined }
/** One entry of a job's action list, which its detail toolbar and its row's right-click and long-press menu both render. `unavailable` is the server's reason it cannot run. */
interface JobAction { label: string; run: () => void; Icon?: LucideIcon; busy?: boolean; danger?: boolean; unavailable?: string | null }


export { statusLabel } from './automationStatus'

export function TasksRoute() {
  useLocale()
  const { job, tab, job_store, execution } = useSearch({ from: '/_app/tasks' })
  const navigate = useNavigate()
  return useTasksWorkbench(job ?? null, (id) => { void navigate({ to: '/tasks', search: id ? { job: id } : {} }) }, tab ?? 'jobs', (next) => { void navigate({ to: '/tasks', search: next === 'jobs' ? {} : { tab: next }, replace: true }) }, job_store, execution)
}

const TABS = [{ id: 'jobs', label: () => m.tasks_tab_jobs() }, { id: 'scripts', label: () => m.tasks_tab_scripts() }] as const

/** The list and its details over one query set; `selectedId` and `tab` are owned by the caller (the URL in the app, state in tests). */
export function useTasksWorkbench(selectedId: string | null, onSelect: (id: string | null) => void, tab: TasksTab, onTab: (tab: TasksTab) => void, jobStore?: string, execution?: string): ReactNode {
  const qc = useQueryClient()
  const context = useStreamContext()
  const selection = useRef(selectedId)
  useEffect(() => { selection.current = selectedId }, [selectedId])
  const [allProfiles, setAllProfiles] = useState(false)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [deletion, setDeletion] = useState<{ context: object; job: CronJob } | null>(null)
  const confirmDelete = deletion?.context === context ? deletion.job : null
  const effects = useResourceEffects()
  // The list polls because it carries `last_run_at`, the only completion signal that covers scheduled runs
  // (the status map below only tracks runs started from the UI).
  const crons = useQuery({ queryKey: keys.crons.list(allProfiles), queryFn: () => api.fetchCrons(allProfiles), staleTime: 15_000, refetchInterval: (query) => query.state.data?.jobs.some((job) => job.stopping) ? 3_000 : 30_000 })
  const status = useQuery({ queryKey: keys.crons.status, queryFn: api.fetchCronStatus, refetchInterval: 10_000, staleTime: 5_000 })
  const scripts = useQuery({ queryKey: keys.crons.scripts, queryFn: api.fetchCronScripts, staleTime: 15_000, enabled: tab === 'scripts' && !selectedId })
  const invalidate = () => qc.invalidateQueries({ queryKey: keys.crons.all })
  const action = useResourceMutation({
    resource: ({ job, context: owner }: { action: CronWrite; job: CronJob; context: object }) => {
      // Fence stale handlers before ownership or transport starts in a replacement profile.
      if (owner !== getStreamContext()) throw new Error(m.error_generic())
      return cronResource(job)
    },
    queryKey: keys.crons.all,
    // History/output are independent reads and must not block action reconciliation.
    readKeys: () => [keys.crons.list(false), keys.crons.list(true), keys.crons.status],
    effect: ({ action }) => cronEffect(action),
    mutationFn: ({ action, job }) => api.cronAction(action, {
      job_id: jobId(job),
      ...(jobStore && (action === 'pause' || action === 'resume') ? { job_store: jobStore } : {}),
    }),
    onSuccess: (res, vars) => showToast(vars.action === 'stop' ? (res.status === 'not_running' ? m.cron_job_not_running() : m.cron_job_stopping()) : vars.action === 'pause' ? m.cron_job_paused() : vars.action === 'resume' ? m.cron_job_resumed() : m.cron_job_deleted()),
    onError: (e) => showErrorToast(e),
  })
  // Run now executes on the server: each job's button stays busy until its own run request settles, so a run is never sent twice.
  const starting = new Set(useMutationState({ filters: { mutationKey: runKey, status: 'pending' }, select: (mutation) => mutation.state.variables as { job: CronJob; context: object } | undefined })
    .flatMap((run) => run?.context === context ? [cronResource(run.job)] : []))
  const runNow = useMutation({
    mutationKey: runKey,
    mutationFn: ({ job, context: owner }: { job: CronJob; context: object }) => {
      if (owner !== getStreamContext()) throw new Error(m.error_generic())
      return api.cronAction('run', { job_id: jobId(job) })
    },
    onSuccess: (res, vars) => {
      if (vars.context !== getStreamContext()) return
      showToast(res.status === 'already_running' ? m.cron_job_already_running() : m.cron_job_triggered())
      void invalidate()
    },
    onError: (e, vars) => { if (vars.context === getStreamContext()) showErrorToast(e) },
  })
  const jobs = withCreated(withEffects(crons.data?.jobs ?? [], cronResource, effects), 'cron', effects).map((job) => {
    const notices = job.completion_notifications
    if (!notices?.some((row) => effects[noticeReadKey(row.notification_id)] ?? effects[noticeKey(row.notification_id)])) return job
    const shown = withEffects(withEffects(notices, (row) => noticeReadKey(row.notification_id), effects), (row) => noticeKey(row.notification_id), effects)
    return { ...job, completion_notifications: shown, has_unread_completion: shown.some((row) => row.unread) }
  })
  const unwritable = crons.data?.unwritable_stores ?? []
  const running = runningIds(status.data)
  // A run that just finished has written its output file and updated last_run/last_status:
  // the mutation's invalidation fired when /run started, so refetch again when the running set shrinks.
  const wasRunning = useRef(running)
  useEffect(() => {
    const finished = [...wasRunning.current].some((id) => !running.has(id))
    wasRunning.current = running
    if (finished) void qc.invalidateQueries({ queryKey: keys.crons.all })
  }, [running, qc])
  const selected = selectedId ? jobs.find((j) => jobId(j) === selectedId && (!jobStore || j.owner_profile === jobStore)) ?? null : null
  // A new last_run_at on the selected job means a run wrote its output: refetch that job's history.
  const lastRun = selected?.last_run_at ?? null
  const latestExecution = selected?.latest_completion?.execution_id
  const seenRun = useRef({ id: selectedId, lastRun, latestExecution })
  useEffect(() => {
    const changed = seenRun.current.id === selectedId && (seenRun.current.lastRun !== lastRun || seenRun.current.latestExecution !== latestExecution)
    seenRun.current = { id: selectedId, lastRun, latestExecution }
    if (changed && selectedId) void qc.invalidateQueries({ queryKey: keys.crons.history(selectedId) })
  }, [selectedId, lastRun, latestExecution, qc])
  const run = (act: CronAction, job: CronJob) => {
    if (job.read_only) return
    if (act === 'run') { if (!starting.has(cronResource(job))) runNow.mutate({ job, context }); return }
    if (act === 'delete' && selection.current === jobId(job)) onSelect(null)
    action.mutate({ action: act, job, context })
  }
  const select = (id: string | null) => { selection.current = id; setEditor(null); onSelect(id) }
  const startEditor = (mode: EditorMode, job: CronJob | null) => { setEditor({ mode, job, execution }) }
  const jobActions = (job: CronJob): JobAction[] => {
    if (job.read_only) return []
    const actions: JobAction[] = [{ label: m.cron_run_now(), Icon: Play, busy: starting.has(cronResource(job)), unavailable: runNowRefusal(job), run: () => run('run', job) }]
    if (job.can_stop) actions.push({ label: m.cron_stop(), Icon: Square, run: () => run('stop', job) })
    if (job.resumable === true) actions.push({ label: m.cron_resume(), Icon: Play, run: () => run('resume', job) })
    if (job.resumable === false) actions.push({ label: m.cron_pause(), Icon: Pause, run: () => run('pause', job) })
    actions.push(
      { label: m.edit(), run: () => startEditor('edit', job) },
      { label: m.cron_duplicate(), Icon: Copy, run: () => startEditor('duplicate', job) },
      { label: m.delete(), Icon: Trash2, danger: true, run: () => setDeletion({ context, job }) },
    )
    return actions
  }

  const queues = usePromptQueues(selectedId, select)
  const back = <BackButton onClick={() => select(null)} />

  let main: ReactNode
  if (queues.body) {
    main = queues.body
  } else if (editor && editor.execution === execution) {
    main = (
      <JobForm
        mode={editor.mode}
        job={editor.job}
        jobs={jobs}
        wrapResponseSupported={crons.data?.wrap_response_supported === true}
        reasoningEffortOptions={crons.data?.reasoning_effort_options}
        onCancel={() => setEditor(null)}
        onSubmitted={(id) => { setEditor(null); if (id) onSelect(id) }}
        onCreated={(id) => { if (id && context === getStreamContext()) onSelect(id) }}
      />
    )
  } else if (!selectedId) {
    main = (
      <TaskList
        tab={tab}
        onTab={onTab}
        scripts={tab === 'scripts' ? <ScriptList query={scripts} /> : null}
        queues={queues.runs}
        onNewQueue={() => select('queue:new')}
        jobs={jobs}
        pending={crons.isPending}
        error={crons.isError ? crons.error : null}
        otherProfileCount={crons.data?.other_profile_count ?? 0}
        allProfiles={allProfiles}
        jobActions={jobActions}
        unavailable={!!crons.data?.cron_unavailable}
        unwritable={unwritable}
        onSelect={select}
        onNew={() => startEditor('create', null)}
        onRefresh={() => { void (tab === 'scripts' ? scripts.refetch() : crons.refetch()) }}
        onToggleAllProfiles={() => setAllProfiles((v) => !v)}
      />
    )
  } else if (crons.isPending) {
    main = <HubPage title={m.tab_tasks()} actions={back}><LoadingState /></HubPage>
  } else if (crons.isError && !crons.data) {
    main = <HubPage title={m.tab_tasks()} actions={back}><ErrorState error={crons.error} onRetry={() => { void crons.refetch() }} /></HubPage>
  } else if (!selected) {
    main = <HubPage title={m.tab_tasks()} actions={back}><EmptyState>{m.cron_task_not_found()}</EmptyState></HubPage>
  } else {
    main = (
      <TaskDetail
        job={selected}
        jobs={jobs}
        jobStore={jobStore}
        execution={execution}
        starting={starting.has(cronResource(selected))}
        unwritable={unwritable}
        back={back}
        jobActions={jobActions}
        onAction={(act) => run(act, selected)}
      />
    )
  }
  main = (
    <>
      {main}
      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(o) => { if (!o) setDeletion(null) }}
        title={m.cron_delete_confirm_title()}
        description={confirmDelete?.name ?? ''}
        confirmLabel={m.delete()}
        cancelLabel={m.cancel()}
        danger
        onConfirm={() => { if (confirmDelete) run('delete', confirmDelete) }}
      />
    </>
  )
  return main
}

// ── List ─────────────────────────────────────────────────────────────────────

function TaskList({ tab, onTab, scripts, queues, onNewQueue, jobs, pending, error, otherProfileCount, allProfiles, jobActions, unavailable, unwritable, onSelect, onNew, onRefresh, onToggleAllProfiles }: {
  tab: TasksTab; onTab: (tab: TasksTab) => void; scripts: ReactNode; queues: PromptQueueRun[]; onNewQueue: () => void; jobs: CronJob[]; pending: boolean; error: unknown; otherProfileCount: number; allProfiles: boolean; jobActions: (job: CronJob) => JobAction[]; unavailable: boolean; unwritable: CronStoreHealth[]
  onSelect: (id: string) => void; onNew: () => void; onRefresh: () => void; onToggleAllProfiles: () => void
}) {
  const rows = jobs.map((job) => ({ job, id: jobId(job), state: job.shown_state }))
  // Paused jobs are folded away so they do not drown the live ones (legacy #4026).
  const live = rows.filter((r) => r.state !== 'paused' && r.state !== 'off')
  const parked = rows.filter((r) => r.state === 'paused' || r.state === 'off')
  const item = ({ job, id, state }: typeof rows[number]) => <AutomationListItem key={cronResource(job)} id={id} title={job.name || m.untitled()} state={state} status={statusLabel(state)} onSelect={onSelect} disabled={id.includes(':new:')} readOnly={job.read_only} unread={job.has_unread_completion ?? false} schedule={job.schedule_display} next={job.next_run_at ?? null} last={job.last_run_at ?? null} actions={jobActions(job)} />
  return (
    <HubPage title={m.tab_tasks()} actions={
      <>
        <PanelHeadButton label={m.refresh()} onClick={onRefresh}><RefreshCw size={14} aria-hidden="true" /></PanelHeadButton>
        <Button onClick={onNewQueue}><ListOrdered size={12} aria-hidden="true" /> {m.prompt_queue_new()}</Button>
        <Button variant="primary" onClick={onNew}><Plus size={12} aria-hidden="true" /> {m.cron_new_job()}</Button>
      </>
    } toolbar={<TabStrip label={m.tab_tasks()} tabs={TABS} value={tab} onChange={onTab} panelPrefix="tasks" />}>
      {scripts ?? (
        <div role="tabpanel" id="tasks-jobs">
          <UnwritableStores stores={unwritable} className="mb-4" />
          {unavailable && <p role="status" className="mb-4 text-xs text-warning">{m.cron_gateway_unavailable()}</p>}
          {pending && <LoadingState />}
          {error !== null && <ErrorState error={error} onRetry={onRefresh} />}
          {!pending && error === null && jobs.length === 0 && queues.length === 0 && <EmptyState>{otherProfileCount > 0 && !allProfiles ? m.cron_no_jobs_in_profile() : m.cron_no_jobs()}</EmptyState>}
          <section data-section="tasks">
            <RowList>
              {queues.map((queue) => <AutomationListItem key={queue.id} id={queueSelection(queue.id)} title={queue.title} state={queue.phase} status={statusLabel(queue.phase)} onSelect={onSelect} />)}
              {live.map(item)}
            </RowList>
            {parked.length > 0 && (
              <details className="mt-4" data-section="tasks-paused">
                <summary className="cursor-pointer py-2 text-xs font-medium uppercase tracking-wider text-muted">{m.cron_paused_group({ n: parked.length })}</summary>
                <RowList>{parked.map(item)}</RowList>
              </details>
            )}
            {(otherProfileCount > 0 || allProfiles) && (
              <button type="button" className="linklike mt-4 text-left text-xs text-muted" onClick={onToggleAllProfiles}>
                {allProfiles ? m.cron_hide_other_profiles() : m.cron_show_other_profiles({ n: otherProfileCount })}
              </button>
            )}
          </section>
        </div>
      )}
    </HubPage>
  )
}

/** TAL-1762: the profile's job scripts as the server lists them; read-only, so rows carry no action. */
function ScriptList({ query }: { query: UseQueryResult<Awaited<ReturnType<typeof api.fetchCronScripts>>> }) {
  const locale = useLocale()
  const data = query.data
  return (
    <section role="tabpanel" id="tasks-scripts" data-section="task-scripts">
      {query.isPending && <LoadingState />}
      {query.isError && <ErrorState error={query.error} onRetry={() => { void query.refetch() }} />}
      {data?.unavailable_reason && <p role="status" className="mb-4 text-xs text-warning">{m.cron_scripts_unavailable({ reason: data.unavailable_reason })}</p>}
      {data && !data.unavailable_reason && data.scripts.length === 0 && <EmptyState>{m.cron_scripts_empty({ directory: data.directory })}</EmptyState>}
      <RowList>
        {data?.scripts.map((script) => (
          <ListRow key={script.name} data-script={script.name}>
            <span className="flex w-full min-w-0 flex-col gap-1.5">
              <span className="flex w-full min-w-0 items-baseline gap-2"><span className="min-w-0 flex-1 truncate font-mono text-sm font-semibold">{script.name}</span><span className="shrink-0 text-xs tabular-nums text-muted">{formatBytes(script.size)} · <span title={formatDate(script.mtime)}>{resetTime(locale, epochMs(script.mtime))}</span></span></span>
              {script.description && <span className="w-full truncate text-xs text-muted">{script.description}</span>}
            </span>
          </ListRow>
        ))}
      </RowList>
    </section>
  )
}

/** One automation row for scheduled jobs and explicit prompt runs. */
function AutomationListItem({ id, title, state, status, onSelect, disabled = false, readOnly = false, unread = false, schedule, next = null, last = null, actions = [] }: { id: string; title: string; state: string; status: { label: string; tone: string }; onSelect: (id: string) => void; disabled?: boolean; readOnly?: boolean | undefined; unread?: boolean; schedule?: string; next?: string | number | null; last?: string | number | null; actions?: JobAction[] }) {
  const locale = useLocale()
  // Each part shows only when the server sent it; the exact time sits in `title`.
  const parts = [
    schedule && <span key="schedule" className="font-mono">{schedule}</span>,
    ...([['next', next, m.cron_next()], ['last', last, m.cron_last()]] as const).map(([key, at, label]) => at !== null && Number.isFinite(epochMs(at)) && <span key={key} data-run={key} title={formatDate(at)}>{label} {resetTime(locale, epochMs(at))}</span>),
  ].filter(Boolean)
  // -my-4 stretches the button over the row's padding so the whole row is the target.
  const row = (
    <button type="button" disabled={disabled} onClick={() => onSelect(id)} data-job-id={id} data-state={state} className={cn('-my-4 flex w-full flex-col gap-1.5 border-0 bg-transparent py-4 text-left text-text hover:bg-hover', readOnly && 'opacity-75')}>
      <span className="flex w-full min-w-0 items-baseline gap-2"><span className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</span>{unread && <UnreadCompletion />}<span className={cn('shrink-0 text-xs', status.tone)}>{status.label}</span></span>
      {parts.length > 0 && <span className="w-full truncate text-xs text-muted" data-job-runs>{parts.map((part, i) => <Fragment key={i}>{i > 0 && ' · '}{part}</Fragment>)}</span>}
    </button>
  )
  return <ListRow>
    {disabled || actions.length === 0 ? row : (
      <ContextMenu label={title} trigger={row}>
        {actions.map(({ label, run, busy, danger, unavailable }) => <MenuItem key={label} disabled={busy === true || !!unavailable} {...(danger ? { className: 'text-error' } : {})} onClick={run}>
          {label}{unavailable && <span className="ml-auto pl-4 text-xs text-muted">{unavailable}</span>}
        </MenuItem>)}
      </ContextMenu>
    )}
  </ListRow>
}

// ── Main view ────────────────────────────────────────────────────────────────

/** TAL-810: stores whose writes fail; their schedulers skip every run until the store is writable again. */
function UnwritableStores({ stores, className }: { stores: CronStoreHealth[]; className?: string }) {
  if (!stores.length) return null
  return (
    <section className={className} role="alert">
      <div className="text-sm font-medium text-warning">{m.cron_store_unwritable_title()}</div>
      {stores.map((store) => (
        <div key={store.store} className="mt-2 text-[13px] text-text">
          <div className="font-mono text-[12px] text-error"><span className="font-sans text-muted">{store.profile}: </span>{store.error}</div>
          <div className="mt-1">{store.fix}</div>
          {store.since !== null && <div className="mt-1 text-muted">{m.cron_store_last_saved({ when: formatDate(store.since) })}</div>}
        </div>
      ))}
    </section>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-text">{children}</dd>
    </>
  )
}

const DL = 'grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-[13px]'

function UnreadCompletion() {
  return <><Dot state="changed" className="self-center" arrive /><span className="sr-only">{m.cron_unread_completion()}</span></>
}

function TaskDetail({ job, jobs, starting, unwritable, back, jobActions, onAction, jobStore, execution }: {
  job: CronJob; jobs: CronJob[]; unwritable: CronStoreHealth[]; back: ReactNode; jobActions: (job: CronJob) => JobAction[]; onAction: (action: CronAction) => void
  starting: boolean
  jobStore?: string | undefined
  execution?: string | undefined
}) {
  const id = jobId(job)
  const refusalId = useId()
  const refusal = runNowRefusal(job)
  const state = job.shown_state
  const readOnly = !!job.read_only
  const attention = job.needs_attention === true
  const isScript = !!job.no_agent
  const nextRun = job.next_run_at ?? null
  const lastRun = job.last_run_at ?? null
  const st = statusLabel(state)
  const ownerProfile = (job.owner_profile ?? job.profile ?? '').trim()
  const profileLabel = (job.profile ?? '').trim() || m.cron_profile_server_default()
  const model = job.provider && job.model ? `${job.provider}/${job.model}` : job.model ?? job.provider ?? ''
  const contextFrom = contextFromList(job).map((ref) => jobs.find((j) => jobId(j) === ref)?.name || ref)
  // A row the user just created has no server fields until the reread.
  const unconfirmed = job.delivery_unconfirmed_platforms?.join(', ')
  const copyDiagnostics = () => { copyWithToast(job.diagnostics, m.cron_diagnostics_copied()) }
  const lastErrors = (job.last_error || job.last_delivery_error) && (
    <div className="flex flex-col gap-1 text-[13px]">
      {job.last_error && <div><span className="text-muted">{m.cron_last_error_label()}: </span><span className="font-mono text-[12px] text-error">{job.last_error}</span></div>}
      {job.last_delivery_error && <div><span className="text-muted">{m.cron_delivery_error_label()}: </span><span className="font-mono text-[12px] text-error">{job.last_delivery_error}</span></div>}
    </div>
  )
  const toolbar = readOnly
    ? <div className="text-xs text-muted" role="note">{m.cron_read_only_profile({ profile: ownerProfile })}</div>
    : (
      <fieldset className="flex flex-wrap gap-2" aria-label={job.name ?? id}>
        {jobActions(job).map(({ label, run, Icon, busy, danger, unavailable }) => <Button key={label} {...(danger ? { variant: 'ghost-danger' as const } : {})} {...(busy ? { 'aria-busy': true, disabled: true } : {})} {...(unavailable ? { disabled: true, 'aria-describedby': `${refusalId}-toolbar` } : {})} onClick={run}>{Icon && <Icon size={12} aria-hidden="true" />} {label}</Button>)}
        {refusal && <span id={`${refusalId}-toolbar`} className="self-center text-xs text-muted">{refusal}</span>}
      </fieldset>
    )
  return (
    <HubPage title={job.name || m.untitled()} actions={back} toolbar={toolbar} id="taskDetail">
      <div className="mx-auto flex max-w-3xl flex-col gap-6" data-testid="cron-detail" data-state={state}>
        <UnwritableStores stores={unwritable} />
        {!readOnly && attention && (
          <ErrorState>
            <div className="font-medium text-warning">{m.cron_status_needs_attention()}</div>
            <p className="text-[13px] text-text">{m.cron_attention_desc()}</p>
            {job.attention_hint === 'croniter_missing' && <p className="text-[13px] text-text">{m.cron_attention_croniter_hint()}</p>}
            {job.last_error && <p className="font-mono text-[12px] text-error">{job.last_error}</p>}
            {job.last_delivery_error && <p className="font-mono text-[12px] text-error">{job.last_delivery_error}</p>}
            <fieldset className="flex flex-wrap gap-2">
              <Button onClick={() => onAction('resume')}>{m.cron_attention_resume()}</Button>
              <Button disabled={starting || !!refusal} aria-busy={starting || undefined} aria-describedby={refusal ? `${refusalId}-attention` : undefined} onClick={() => onAction('run')}>{m.cron_attention_run_once()}</Button>
              <Button onClick={copyDiagnostics}>{m.cron_attention_copy_diagnostics()}</Button>
              {refusal && <span id={`${refusalId}-attention`} className="self-center text-xs text-muted">{refusal}</span>}
            </fieldset>
          </ErrorState>
        )}
        {!attention && lastErrors && (readOnly
          ? <section role="alert">{lastErrors}</section>
          : <ErrorState>{lastErrors}<div><Button onClick={copyDiagnostics}>{m.cron_attention_copy_diagnostics()}</Button></div></ErrorState>)}
        {unconfirmed && <p role="status" className="text-xs text-warning">{m.cron_delivery_unconfirmed({ platforms: unconfirmed })}</p>}
        <div className="grid gap-x-10 gap-y-6 md:grid-cols-2">
          <section>
            <h2 className="mb-2 text-xs font-medium text-muted">{m.cron_schedule_preset_label()}</h2>
            <dl className={DL}>
              <Row label={m.cron_status_label()}><span className={st.tone}>{st.label}</span>{job.paused_reason && <span className="text-muted"> · {job.paused_reason}</span>}</Row>
              <Row label={m.cron_schedule_preset_label()}><code>{job.schedule_display}</code></Row>
              {job.catch_up != null && <Row label={m.cron_catch_up_label()}>{job.catch_up ? m.cron_catch_up_run_once() : m.cron_catch_up_skip()}</Row>}
              {job.grace_minutes != null && <Row label={m.cron_grace_minutes_label()}>{job.grace_minutes}</Row>}
              <Row label={m.cron_next()}>{nextRun ? formatDate(nextRun) : m.not_available()}</Row>
              <Row label={m.cron_last()}>{lastRun ? formatDate(lastRun) : m.never()}{job.last_outcome === 'cancelled' && <span className="text-muted"> · {m.cron_last_stopped()}</span>}</Row>
              {job.last_failure && <Row label={m.cron_last_failure_label()}>{job.last_failure.at !== null && <span className="text-muted">{formatDate(job.last_failure.at)} · </span>}<span className="font-mono text-[12px] text-error">{job.last_failure.detail}</span></Row>}
              <Row label={m.cron_deliver_label()}>{job.deliver_label ?? (job.deliver || 'local')}</Row>
              {job.wrap_response != null && <Row label={m.cron_wrap_response_label()}>{job.wrap_response ? m.cron_wrap_response_on() : m.cron_wrap_response_off()}</Row>}
              <Row label={m.cron_profile_label()}>{profileLabel}{readOnly && ownerProfile && <span className="text-muted"> · {m.cron_owner_profile_label()}: {ownerProfile}</span>}</Row>
            </dl>
          </section>
          <section>
            <h2 className="mb-2 text-xs font-medium text-muted">{m.cron_configuration()}</h2>
            <dl className={DL}>
              <Row label={m.cron_mode_label()}>{isScript ? m.cron_mode_script() : m.cron_mode_agent()}</Row>
              {!isScript && <Row label={m.cron_model_label()}>{model ? <code>{model}</code> : m.cron_model_use_default()}</Row>}
              {!isScript && <Row label={m.cron_skills_label()}>{job.skills?.length ? job.skills.join(', ') : '—'}</Row>}
              {job.script && <Row label={m.cron_script_path_label()}><code>{job.script}</code></Row>}
              {job.workdir && <Row label={m.cron_workdir_label()}><code>{job.workdir}</code></Row>}
              {job.monitor && <Row label={m.cron_monitor_label()}><code>{job.monitor}</code></Row>}
              {!isScript && <Row label={m.cron_continuity_label()}>{job.continuity ? m.cron_toast_notifications_enabled() : m.cron_toast_notifications_disabled()}</Row>}
              {contextFrom.length > 0 && <Row label={m.cron_context_from_label()}>{contextFrom.join(', ')}</Row>}
              {job.reasoning_effort && <Row label={m.cron_reasoning_effort_label()}>{reasoningLevelLabel(job.reasoning_effort)}</Row>}
              <Row label={m.cron_notify_on_success_label()}>{job.notify_on_success === false ? m.cron_toast_notifications_disabled() : m.cron_toast_notifications_enabled()}</Row>
              <Row label={m.cron_notify_on_failure_label()}>{job.notify_on_failure === false ? m.cron_toast_notifications_disabled() : m.cron_toast_notifications_enabled()}</Row>
              <Row label={m.cron_toast_notifications_label()}>{job.toast_notifications === false ? m.cron_toast_notifications_disabled() : m.cron_toast_notifications_enabled()}</Row>
            </dl>
          </section>
        </div>
        <section>
          <h2 className="mb-1 text-xs font-medium text-muted">{m.cron_prompt_label()}{isScript && <HelpTip label={m.field_help_about({ label: m.cron_prompt_label() })}>{m.cron_script_path_hint()}</HelpTip>}</h2>
          {isScript
            ? <code className="text-[13px]">{job.script || '—'}</code>
            : <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-sans text-[13px] text-text">{job.prompt || '—'}</pre>}
        </section>
        {!readOnly && <RunHistory key={cronResource(job)} jobId={id} isScript={isScript} jobStore={jobStore} notices={job.completion_notifications} execution={execution} />}
      </div>
    </HubPage>
  )
}

function RunHistory({ jobId: id, isScript, jobStore, notices, execution }: { jobId: string; isScript: boolean; jobStore?: string | undefined; notices?: CronCompletionNotice[] | undefined; execution?: string | undefined }) {
  const history = useQuery({ queryKey: keys.crons.history(id, jobStore), queryFn: () => jobStore ? api.fetchCronHistory(id, 50, jobStore) : api.fetchCronHistory(id), staleTime: 15_000 })
  const markRead = useMarkNotificationRead()
  const highlighted = useRef<HTMLLIElement>(null)
  const historySection = useRef<HTMLElement>(null)
  useEffect(() => {
    if (execution) (highlighted.current ?? historySection.current)?.scrollIntoView?.({ block: 'nearest' })
  }, [execution])
  type Output = NonNullable<typeof history.data>['runs'][number]
  const [picked, setPicked] = useState<Output | null>(null)
  // The panel starts collapsed on every task; picking a run opens it.
  const [open, setOpen] = useState(false)
  // The layout row only has a right panel from 901px up; below that the run opens under the table.
  const hasRightPanel = useMediaQuery('(min-width: 901px)')
  const title = m.cron_runs_title()
  const runs = history.data?.runs ?? []
  const total = history.data?.total ?? runs.length
  const current = picked ?? runs[0] ?? null
  const outputCount = runs.length > 0 ? ` (${total > runs.length ? m.cron_runs_showing({ total, shown: runs.length }) : String(total)})` : ''
  const pick = (run: Output) => {
    if (open && run.filename === current?.filename) { setOpen(false); return }
    setPicked(run); setOpen(true)
  }
  return (
    <section ref={historySection} aria-label={title}>
      <h2 className="mb-2 text-xs font-medium text-muted">{title}{!notices?.length && outputCount}</h2>
      {!!notices?.length && <RowList>{notices.map((notice) => {
        const selected = notice.execution_id === execution
        const status = statusLabel(notice.outcome === 'succeeded' ? 'completed' : notice.outcome)
        const timestamp = formatDate(notice.completed_at)
        const read = { label: m.cron_mark_run_read(), run: () => markRead.mutate(notice.notification_id) }
        return <RowContextMenu key={notice.execution_id} label={`${status.label} ${timestamp}`} actions={notice.unread ? [read] : []} trigger={
          <ListRow compact ref={selected ? highlighted : undefined} aria-current={selected ? 'true' : undefined} data-execution-id={notice.execution_id} className={cn('items-center px-3', selected && 'bg-accent-bg')}>
            <span className="flex min-w-0 flex-1 items-center gap-2 text-xs" title={notice.execution_id}>
              <span className={status.tone}>{status.label}</span>
              <time className="text-muted" dateTime={new Date(notice.completed_at * 1000).toISOString()}>{timestamp}</time>
              {notice.unread && <UnreadCompletion />}
            </span>
            {notice.unread && <IconButton variant="ghost" label={read.label} onClick={read.run}><Check aria-hidden="true" /></IconButton>}
          </ListRow>
        } />
      })}</RowList>}
      {history.isPending && <LoadingState />}
      {history.isError && !history.data && <ErrorState error={history.error} onRetry={() => { void history.refetch() }} />}
      {history.data && runs.length === 0 && <div className="text-[13px] text-muted">{notices?.length ? m.cron_no_saved_output() : m.cron_no_runs_yet()}</div>}
      {runs.length > 0 && (
        <table className="w-full border-collapse text-[13px]">
          {!!notices?.length && <caption className="mt-3 px-3 text-left text-xs text-muted">{m.cron_saved_output()}{outputCount}</caption>}
          <tbody>
            {runs.map((run) => {
              const active = open && run.filename === current?.filename
              return (
                <tr key={run.filename} className={cn('cursor-pointer border-b border-border-subtle last:border-b-0 hover:bg-hover', active && 'bg-(--menu-active-bg) text-(--menu-active-fg)')} onClick={() => pick(run)}>
                  <td className="px-3 py-2"><button type="button" className="text-left" aria-pressed={active} title={run.filename} onClick={(e) => { e.stopPropagation(); pick(run) }}>{formatDate(run.modified)}</button></td>
                  <td className="px-3 py-2 text-xs text-muted">{isScript ? '' : usageStrip(run.usage, currentLocale())}</td>
                  <td className="px-3 py-2 text-right text-xs text-muted">{formatBytes(run.size)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {current && (hasRightPanel
        ? (
          <RightPanel open={open} onToggle={() => pick(current)} onClose={() => setOpen(false)} label={title} panelId="cron-run" title={title} subtitle={formatDate(current.modified)}>
            <div className="min-h-0 flex-1 overflow-auto p-3 text-[13px]"><RunBody key={current.filename} jobId={id} filename={current.filename} isScript={isScript} jobStore={jobStore} /></div>
          </RightPanel>
        )
        : open && <div className="mt-3"><RunBody key={current.filename} jobId={id} filename={current.filename} isScript={isScript} jobStore={jobStore} /></div>)}
    </section>
  )
}

function RunBody({ jobId: id, filename, isScript, jobStore }: { jobId: string; filename: string; isScript: boolean; jobStore?: string | undefined }) {
  const run = useQuery({ queryKey: keys.crons.run(id, filename, jobStore), queryFn: () => jobStore ? api.fetchCronRun(id, filename, jobStore) : api.fetchCronRun(id, filename), staleTime: Infinity })
  if (run.isPending) return <LoadingState />
  if (run.isError || run.data.error) return <div className="text-xs text-error" role="alert">{m.cron_run_load_failed()} {run.isError ? (run.error instanceof Error ? run.error.message : String(run.error)) : run.data.error}</div>
  const body = run.data.response ?? ''
  const usage = usageStrip(run.data.usage, currentLocale())
  return (
    <div data-testid="cron-run-output">
      {usage && <div className="mb-2 text-[11px] text-muted">{usage}</div>}
      {isScript
        ? <pre className="overflow-auto whitespace-pre-wrap rounded-md border border-border-subtle bg-code-bg p-3 font-mono text-[12px] text-pre-text">{body}</pre>
        : <Markdown text={body} />}
    </div>
  )
}
