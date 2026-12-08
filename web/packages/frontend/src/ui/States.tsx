import type { ReactNode } from 'react'
import { m } from '../paraglide/messages.js'
import { isApiError } from '../contracts/common'
import { Button } from './Button'
import { cn } from './cn'
import { currentLocale } from '../i18n/runtime'
import { formatDateTime } from '../i18n/units'

/** Centered live-status line; the pulsing accent dot is the app's "working" idiom (see LiveTurnView). */
export function LoadingState({ label, className, compact = false }: { label?: string; className?: string; compact?: boolean }) {
  return (
    <div className={cn('flex items-center justify-center gap-2 text-[13px] text-muted', compact ? 'p-1' : 'p-6', className)} role="status" aria-live="polite">
      <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-accent" aria-hidden="true" />
      {label ?? m.loading()}
    </div>
  )
}

/** Nothing to show. `compact` (TAL-2131) is one muted line inside a Settings group, with an optional trailing `action`; the full form keeps its dashed frame. */
export function EmptyState({ children, compact = false, action }: { children: ReactNode; compact?: boolean; action?: ReactNode }) {
  if (!compact) return <div className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted">{children}</div>
  return (
    <div data-empty="" className="flex min-h-11 items-center gap-2 py-2 text-sm text-muted">
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  )
}

/**
 * Typed error surface: never a blank pane. Malformed payloads and HTTP errors both land here with a retry.
 * An alert with its own wording and actions passes them as `children` in place of `error`.
 */
/** An error's own words, as `ErrorState` shows them. */
export const errorText = (error: unknown): string => isApiError(error) ? error.message : error instanceof Error ? error.message : String(error)

export function ErrorState({ error, onRetry, children }: { error?: unknown; onRetry?: () => void; children?: ReactNode }) {
  const detail = errorText(error)
  const kind = isApiError(error) ? error.kind : 'unknown'
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-lg border border-error/40 bg-surface p-3 text-sm">
      {children ?? (
        <>
          <div className="font-medium text-text">{m.error_generic()}</div>
          <div className="break-words text-xs text-muted" data-error-kind={kind}>{detail}</div>
        </>
      )}
      {onRetry && <div><Button onClick={onRetry}>{m.retry()}</Button></div>}
    </div>
  )
}

export function formatDate(ts: number | string | null | undefined): string {
  if (ts === null || ts === undefined || ts === '') return ''
  const n = epochMs(ts)
  if (!Number.isFinite(n)) return String(ts)
  return formatDateTime(currentLocale(), n)
}

/** A server timestamp (epoch seconds or ms, or an ISO string) as epoch ms; NaN when unparseable. */
export function epochMs(ts: number | string): number {
  return typeof ts === 'number' ? (ts > 1e12 ? ts : ts * 1000) : Date.parse(ts)
}

/**
 * US dollars at the precision small model costs need; `locale` defaults to the browser's. `digits` fixes the decimals for
 * one cent or more, while a smaller amount keeps up to four so it never reads as $0.00.
 */
export function formatUsd(n: number, locale?: string, digits?: number): string {
  const fixed = digits !== undefined && Math.abs(n) >= 0.01
  return n.toLocaleString(locale, { style: 'currency', currency: 'USD', ...(fixed ? { minimumFractionDigits: digits, maximumFractionDigits: digits } : { maximumFractionDigits: 4 }) })
}

export function formatBytes(n: number | null | undefined): string {
  if (!n && n !== 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}
