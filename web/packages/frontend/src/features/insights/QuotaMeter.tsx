import type { z } from 'zod'
import { m } from '../../paraglide/messages.js'
import type { QuotaSourceSchema, QuotaLevel } from '@maudecode/talaria-web-contracts'
import { resetTime } from '../../i18n/units'
import { cn } from '../../ui/cn'
import { METER_RAIL, METER_RAIL_THIN, type FigureTone } from '../../ui/List'

export type QuotaSource = z.infer<typeof QuotaSourceSchema>
export type QuotaWindow = NonNullable<QuotaSource['windows']>[number]

/** Which server percent the headline, meter and marker show; the App's `ProviderQuotaPercentageMode`, `used` by default on both. */
export type QuotaPercentMode = 'used' | 'remaining'
export const QUOTA_PERCENT_MODES: QuotaPercentMode[] = ['used', 'remaining']
/** A stored or selected value as a mode; anything else is the default. */
export const toQuotaPercentMode = (value: string | null): QuotaPercentMode => (value === 'remaining' ? 'remaining' : 'used')

/** The colour per server level, as a meter fill and as an icon's text colour (TAL-2151's composer chip); `healthy` wears the accent like the App's rail, state colours are state only. */
export const LEVEL_COLOR: Record<QuotaLevel, { fill: string; text: string }> = {
  healthy: { fill: 'bg-accent', text: 'text-accent' }, warning: { fill: 'bg-warning', text: 'text-warning' }, critical: { fill: 'bg-error', text: 'text-error' },
  stale: { fill: 'bg-muted', text: 'text-muted' }, unavailable: { fill: 'bg-muted', text: 'text-muted' },
}
/** TAL-2162: the figure colour beside a meter per server level; only warning and critical tint it. */
export const LEVEL_TONE: Partial<Record<QuotaLevel, FigureTone>> = { warning: 'warning', critical: 'error' }

const STATUS_LABEL: Record<string, () => string> = {
  exhausted: m.provider_quota_status_exhausted, unavailable: m.provider_quota_status_unavailable, stale: m.quota_level_stale,
}

export const quotaSourceName = (s: QuotaSource): string => s.provider_label ?? s.provider_id ?? s.source_id

/** The server's plan name for a source's plan chip (§7), when it sends one as text. */
export const quotaSourcePlan = (s: QuotaSource | undefined): string | null => typeof s?.plan === 'string' && s.plan ? s.plan : null

/** The server's text for a source's status, else the localized status word; a rate-limited source says until when (TAL-3235). */
export function quotaStatusText(s: QuotaSource, locale: string): string {
  const status = s.status ?? 'unavailable'
  return s.status_message ?? (typeof s.retry_after === 'string' ? m.provider_quota_rate_limited_until({ time: resetTime(locale, s.retry_after) }) : STATUS_LABEL[status]?.() ?? status)
}

/** OpenRouter-style credits, for a source with no windows to show a percent from. */
export function quotaCreditsText(s: QuotaSource, locale: string): string | null {
  const remaining = s.quota?.limit_remaining
  return typeof remaining === 'number' ? m.provider_quota_credits_remaining({ amount: new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(remaining) }) : null
}

/** One window's server level and the server percents for the mode; the server ships both percents normalized. */
export function quotaWindowFigures(source: QuotaSource, w: QuotaWindow | undefined, mode: QuotaPercentMode) {
  const level: QuotaLevel = w?.display_level ?? source.display_level ?? 'unavailable'
  const percent = w ? (mode === 'used' ? w.used_percent : w.remaining_percent) : null
  const marker = w?.pace ? (mode === 'used' ? w.pace.expected_used_percent : w.pace.expected_remaining_percent) : null
  const modeLabel = mode === 'used' ? m.provider_quota_metric_used() : m.provider_quota_metric_remaining()
  return { level, percent, marker, modeLabel }
}

const clamp = (n: number) => `${String(Math.min(100, Math.max(0, n)))}%`

/** The quota meter: a server percent, filled by level, with the pace marker. `label` carries the percent and its mode (design system §10). `thin` (TAL-2131) is the 4px by 84px share at the end of a row. */
export function QuotaMeter({ level, percent, marker, label, thin }: { level: QuotaLevel; percent: number; marker: number | null; label: string; thin?: boolean }) {
  return (
    <div className={thin ? METER_RAIL_THIN : METER_RAIL} data-meter={thin ? 'thin' : undefined} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)} aria-label={label}>
      <div className={cn('h-full rounded-full', LEVEL_COLOR[level].fill)} style={{ width: clamp(percent) }} />
      {marker !== null && <div aria-hidden="true" className="absolute inset-y-0 w-px bg-text" style={{ left: clamp(marker) }} />}
    </div>
  )
}
