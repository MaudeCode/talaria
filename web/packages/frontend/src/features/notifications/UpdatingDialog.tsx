import { ArrowRight, Check, CheckCircle2, Circle, CircleAlert, Clock3, LoaderCircle, Minimize2, RefreshCw, RotateCw, X } from 'lucide-react'
import type { UpdateNotification } from '@maudecode/talaria-web-contracts'
import { formatElapsed, formatPercent } from '../../i18n/units'
import { useLocale } from '../../i18n/useLocale'
import { m } from '../../paraglide/messages.js'
import { Badge, Dot } from '../../ui/Badge'
import { IconButton } from '../../ui/Button'
import { cn } from '../../ui/cn'
import { Dialog } from '../../ui/Dialog'
import { METER_RAIL_SLIM } from '../../ui/List'
import { formatBytes } from '../../ui/States'
import { RunElapsed } from '../chat/RunElapsed'

export type UpdateDialogTarget = 'webui' | 'agent'
const NAMES: Record<UpdateDialogTarget, string> = { webui: 'Talaria Web', agent: 'Hermes Agent' }
const ACTION_VARIANT = { default: 'default', primary: 'primary', destructive: 'danger' } as const
/** Each server action's §12 symbol: Restart now (`restart_gateway_now`, versioned `restart_gateway_now-<target>-<tasks>`) restarts,
 *  Reload refreshes, and any other action continues. Its label is the name and tooltip. */
const actionIcon = (actionId: string) => actionId === 'restart_gateway_now' || actionId.startsWith('restart_gateway_now-') ? RotateCw : actionId === 'reload' ? RefreshCw : ArrowRight
type Step = UpdateNotification['steps'][number]
/** A step's 22px timeline node: done a filled accent disc with a check, active a turning arc (orange while a restart waits, still under
 *  reduced motion), pending a hollow ring, failed an error disc with "!". */
function StepNode({ state, waiting }: { state: Step['state']; waiting: boolean }) {
  const base = 'flex size-[22px] shrink-0 items-center justify-center rounded-full'
  if (state === 'done') return <span aria-hidden="true" className={cn(base, 'bg-accent text-accent-fg')}><Check className="size-3.5" strokeWidth={3} /></span>
  if (state === 'failed') return <span aria-hidden="true" className={cn(base, 'bg-error text-xs font-bold text-white')}>!</span>
  if (state === 'active') return <span aria-hidden="true" className={cn(base, 'animate-spin border-2 border-t-transparent motion-reduce:animate-none', waiting ? 'border-warning' : 'border-accent')} />
  return <span aria-hidden="true" className={cn(base, 'border-2 border-border2')} />
}
const DETAIL = 'mt-1 whitespace-pre-line break-words text-muted'
const seconds = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 1000

export function StatusIcon({ notification }: { notification: UpdateNotification }) {
  if (notification.severity === 'critical' || notification.phase === 'failed' || notification.phase === 'unknown') return <CircleAlert className="size-5 text-error" aria-hidden="true" />
  if (notification.phase === 'succeeded') return <CheckCircle2 className="size-5 text-success" aria-hidden="true" />
  if (notification.kind === 'cron_completion' && notification.phase === 'cancelled') return <Circle className="size-5 text-muted" aria-hidden="true" />
  if (notification.severity === 'warning' || notification.phase === 'blocked' || notification.phase === 'awaiting_confirmation' || notification.phase === 'waiting_for_idle') return <Clock3 className="size-5 text-warning" aria-hidden="true" />
  return <LoaderCircle className={cn('size-5 text-accent-text', notification.active && 'animate-spin')} aria-hidden="true" />
}

/** TAL-2843: why the update stopped, as the server's one-line summary and each reason once (TAL-2840); else its raw explanation. */
function Failure({ row, fallback }: { row: UpdateNotification; fallback: string }) {
  if (!row.failure_summary) return <p className={DETAIL}>{fallback}</p>
  return <>
    <p className="mt-1 break-words text-muted">{row.failure_summary}</p>
    {(row.failure_reasons?.length ?? 0) > 0 && <ul className="mt-1.5 flex flex-col gap-1 border-t border-border pt-1.5">
      {row.failure_reasons?.map((item) => <li key={`${item.subject}:${item.reason}`} className="flex items-baseline gap-2 break-words text-muted"><Dot state="warning" className="translate-y-[-1px]" />{m.update_dialog_failure_reason(item)}</li>)}
    </ul>}
  </>
}

/** TAL-2843: the active step's measured progress as a bar and its figure: bytes in the shared size units, objects as a percent. The
 *  bar's value text carries the figure, so the status region does not announce it on every read. */
function Progress({ step, progress }: { step: Step; progress: NonNullable<Step['progress']> }) {
  const locale = useLocale()
  const text = progress.unit === 'bytes' ? m.update_dialog_progress({ done: formatBytes(progress.done), total: formatBytes(progress.total) }) : formatPercent(locale, (progress.done / progress.total) * 100, 0)
  return <div className="mt-1.5">
    <p className="text-xs text-muted tabular-nums" aria-hidden="true">{text}</p>
    <div role="progressbar" aria-label={step.label} aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done} aria-valuetext={text} className={cn(METER_RAIL_SLIM, 'mt-1')}>
      <div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, (progress.done / progress.total) * 100)}%` }} />
    </div>
  </div>
}

/** A step's time at the right: a finished step's duration, the active step's running time. */
function StepTime({ step }: { step: Step }) {
  const locale = useLocale()
  if (!step.started_at) return null
  const time = step.state === 'done' && step.finished_at ? formatElapsed(locale, seconds(step.started_at, step.finished_at))
    : step.state === 'active' ? <RunElapsed since={Date.parse(step.started_at)} showSeconds /> : null
  return time === null ? null : <span className="shrink-0 text-xs text-muted tabular-nums" data-step-time="">{time}</span>
}

/** The update's time from `started_at` to the server's `finished_at`, or its running time while that is null; null without them. */
function useElapsed(row: UpdateNotification) {
  const locale = useLocale()
  if (!row.started_at || row.finished_at === undefined) return null
  return row.finished_at === null ? <RunElapsed since={Date.parse(row.started_at)} showSeconds /> : formatElapsed(locale, seconds(row.started_at, row.finished_at))
}

/** The dialog's description under the title: the versions the server resolved and the update's elapsed time. */
function Summary({ row }: { row: UpdateNotification }) {
  const elapsed = useElapsed(row)
  if (!row.started_at && !row.from_version && !row.to_version) return null
  const versions = row.from_version && row.to_version ? `${row.from_version} → ${row.to_version}` : row.to_version ?? null
  return <span className="tabular-nums" data-update-summary="">{versions}{versions && elapsed !== null && ' · '}{elapsed}</span>
}

/** A succeeded update: a large green check, the product and version, its duration, and "Closing…" when the server closes it. */
function Finished({ row, name }: { row: UpdateNotification; name: string }) {
  const elapsed = useElapsed(row)
  // Without `to_version`, the server's last step names the version it verified (as the App does).
  const title = row.to_version ? `${name} ${row.to_version}` : row.steps.at(-1)?.label ?? row.title
  return <>
    <div className="flex flex-col items-center py-6 text-center">
      <span aria-hidden="true" className="flex size-[84px] items-center justify-center rounded-full bg-success text-white"><Check className="size-11" strokeWidth={2.5} /></span>
      <p className="mt-4 text-lg font-semibold text-strong">{title}</p>
      {typeof elapsed === 'string' && <p className="mt-1 text-muted tabular-nums">{m.update_dialog_updated_in({ duration: elapsed })}</p>}
      {row.dialog_close === 'auto' && <p className="mt-1 text-muted">{m.update_dialog_closing()}</p>}
    </div>
    {row.detail && <p className={DETAIL}>{row.detail}</p>}
  </>
}

/**
 * The Updating dialog for one update operation. `row` is the server's record and owns every step, state, label,
 * action, and how the dialog may close (TAL-1138); before it arrives the dialog only says the update is starting, or
 * that the server's answer is outstanding. It never infers success from reachability. TAL-2843: each step shows the
 * server's timings, progress, output and restart waits; the client only formats them.
 */
export function UpdatingDialog({ target, row, message, lost, reconnecting, reconnectAttempt, checking, actionPending, onAction, onCheckAgain, onClose, onHide }: {
  target: UpdateDialogTarget
  row: UpdateNotification | null
  /** The server's answer when it returned no operation record. */
  message: string | null
  /** The apply request lost the server before answering. */
  lost: boolean
  reconnecting: boolean
  /** The read attempt in progress since the last answer, from 2 once a read failed; 0 before any read failed. */
  reconnectAttempt: number
  checking: boolean
  /** A server action on `row` is in flight. */
  actionPending: boolean
  /** Perform one of `row`'s server actions (Restart now while the gateway restart waits, Reload once Web is ready). */
  onAction: (actionId: string) => void
  onCheckAgain: () => void
  onClose: () => void
  /** Hide a running update's dialog; the update goes on and its record stays in Notifications. */
  onHide: () => void
}) {
  const unverified = !row && !message && lost && !reconnecting
  const close = row ? row.dialog_close : message || unverified ? 'close' : 'none'
  const steps = row?.steps ?? []
  const failure = row?.detail ?? row?.message ?? null
  const finished = row?.phase === 'succeeded'
  const text = row ? (steps.length === 0 && !finished ? row.message : null) : message ?? (unverified ? m.update_dialog_unverified() : lost ? m.update_dialog_waiting() : m.update_dialog_starting())
  const output = row?.output_tail ?? []
  const waits = row?.restart_waiting_for ?? []
  const waiting = row?.waiting_for_restart ?? (row?.phase === 'waiting_for_idle' || waits.length > 0)
  // One header control: Hide while the server says the update runs (`active`), else the way the server lets the dialog close; none while it closes itself.
  const header = close === 'close' ? <IconButton variant="ghost" label={m.close()} onClick={onClose}><X aria-hidden="true" /></IconButton>
    : close === 'restart_later' ? <IconButton variant="ghost" label={m.update_dialog_restart_later()} onClick={onClose}><Clock3 aria-hidden="true" /></IconButton>
      : row?.active && close === 'none' ? <IconButton variant="ghost" label={m.update_dialog_hide()} onClick={onHide}><Minimize2 aria-hidden="true" /></IconButton> : null
  return (
    <Dialog open onOpenChange={(open) => { if (!open && (close === 'close' || close === 'restart_later')) onClose() }} title={m.update_dialog_title({ name: NAMES[target] })}
      description={row ? <Summary row={row} /> : undefined} action={header} className="max-[641px]:w-[calc(100%-16px)]">
      <div role="status" className="text-sm leading-5">
        {text !== null && <div className="flex items-start gap-3">
          <div className="mt-0.5 shrink-0">
            {row ? <StatusIcon notification={row} />
              : message || unverified ? <CircleAlert className="size-5 text-warning" aria-hidden="true" />
                : <LoaderCircle className="size-5 animate-spin text-accent-text" aria-hidden="true" />}
          </div>
          <p className="min-w-0 flex-1 text-text">{text}</p>
        </div>}
        {row && finished && <Finished row={row} name={NAMES[target]} />}
        {row && !finished && steps.length > 0 && <ol className="flex flex-col">
          {steps.map((step, index) => {
            const current = step.state === 'active' || step.state === 'failed'
            const last = index === steps.length - 1
            return <li key={step.id} className="flex gap-3" aria-current={step.state === 'active' ? 'step' : undefined} data-step={step.state} data-waiting={step.state === 'active' && waiting ? '' : undefined}>
              <div className="flex flex-col items-center">
                <StepNode state={step.state} waiting={waiting} />
                {!last && <span aria-hidden="true" className={cn('my-1 w-0.5 flex-1 rounded-full', step.state === 'done' ? 'bg-accent' : 'bg-border')} />}
              </div>
              <div className={cn('min-w-0 flex-1 pt-px', !last && 'pb-4')}>
                <div className="flex items-baseline gap-3">
                  <p className={cn('min-w-0 flex-1', step.state === 'pending' ? 'text-muted' : step.state === 'failed' ? 'text-error' : 'text-text', step.state === 'active' && 'font-medium')}>{step.label}</p>
                  <StepTime step={step} />
                </div>
                {step.state === 'active' && step.detail && <p className="mt-0.5 truncate text-xs text-text" title={step.detail}>{step.detail}</p>}
                {step.state === 'active' && step.progress && <Progress step={step} progress={step.progress} />}
                {step.state === 'active' && waits.length > 0 && <ul aria-label={m.update_dialog_waiting_for()} className="mt-1.5 flex flex-wrap gap-1.5">
                  {waits.map((wait, index) => <li key={`${wait.kind}:${wait.session_id ?? index}`} className="min-w-0 max-w-full"><Badge tone="inline-block max-w-full truncate border-border align-top text-muted" title={wait.label} dot="changed">{wait.label}</Badge></li>)}
                </ul>}
                {step.state === 'failed' && failure && <Failure row={row} fallback={failure} />}
                {current && output.length > 0 && <details className="mt-1.5">
                  <summary className="cursor-pointer text-xs text-muted">{m.update_dialog_output()}</summary>
                  <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap rounded-md border border-border-subtle bg-code-bg px-2.5 py-2 font-mono text-xs text-pre-text [overflow-wrap:anywhere]">{output.join('\n')}</pre>
                </details>}
              </div>
            </li>
          })}
        </ol>}
        {row?.detail && !finished && !steps.some((step) => step.state === 'failed') && <div className="mt-2"><Failure row={row} fallback={row.detail} /></div>}
        {reconnecting && <p className="mt-3 text-muted">{reconnectAttempt > 1 ? m.update_dialog_reconnecting_attempt({ count: reconnectAttempt }) : m.update_dialog_reconnecting()}</p>}
      </div>
      {(unverified || (row?.actions.length ?? 0) > 0) && <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
        {unverified && <IconButton variant="default" label={m.update_dialog_check_again()} onClick={onCheckAgain} disabled={checking}><RefreshCw aria-hidden="true" /></IconButton>}
        {row?.actions.map((item) => {
          const Icon = actionIcon(item.id)
          return <IconButton key={item.id} variant={ACTION_VARIANT[item.style]} label={item.label} disabled={actionPending} onClick={() => { onAction(item.id) }}><Icon aria-hidden="true" /></IconButton>
        })}
      </div>}
    </Dialog>
  )
}
