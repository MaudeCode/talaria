import type { UseQueryResult } from '@tanstack/react-query'
import type { z } from 'zod'
import { m } from '../../paraglide/messages.js'
import { useLocale } from '../../i18n/useLocale'
import { formatBurnRate, formatMinutes, formatPercent, resetTime } from '../../i18n/units'
import type { ProviderQuotasSchema } from '@maudecode/talaria-web-contracts'
import { Badge, Mark } from '../../ui/Badge'
import { Button } from '../../ui/Button'
import { MetricCell, Row, RowList, SectionHeader } from '../../ui/List'
import { EmptyState, ErrorState, LoadingState } from '../../ui/States'
import { cn } from '../../ui/cn'
import { ResetCredits } from './ResetCredits'
import { QuotaMeter, quotaCreditsText, quotaSourceName, quotaSourcePlan, quotaStatusText, quotaWindowFigures, type QuotaPercentMode, type QuotaSource, type QuotaWindow } from './QuotaMeter'

/**
 * Every `/api/provider/quotas` source with every window laid out like the App's Insights rows (TAL-1750, TAL-1782):
 * the window's headline percent in the chosen mode, a meter with the pace marker, the reset beside the forecast,
 * then Pace / Burn / Budget cells. Each value is a contract field (TAL-409 pace, TAL-411 urgency); the client only
 * formats. Settings › Providers (TAL-2135) shares `QuotaWindowMeter` and `quotaPaceWord`.
 */
export function ProviderQuotaRows({ quotas, mode, onRefresh }: { quotas: UseQueryResult<z.infer<typeof ProviderQuotasSchema>>; mode: QuotaPercentMode; onRefresh: () => void }) {
  const locale = useLocale()
  const data = quotas.data
  return (
    <section className="flex flex-col gap-2" data-section="insights-quotas">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-text">{m.provider_quota_title()}</h2>
        <Button onClick={onRefresh} disabled={quotas.isFetching}>{quotas.isFetching ? m.provider_quota_refreshing() : m.providers_quota_refresh()}</Button>
      </div>
      {data?.availability?.unavailable_reason && <p role="status" className="text-xs text-muted">{data.availability.unavailable_reason}</p>}
      {quotas.isPending && <LoadingState compact />}
      {quotas.isError && !data && <ErrorState error={quotas.error} onRetry={onRefresh} />}
      {data?.sources.length === 0 && <EmptyState>{m.insights_quotas_empty()}</EmptyState>}
      {data && data.sources.length > 0 && (() => {
        // Accounts with windows or credits first; the rest (unsupported providers, rejected keys) in a compact group.
        const withData = data.sources.filter((s) => (s.windows?.length ?? 0) > 0 || s.quota)
        const unavailable = data.sources.filter((s) => !withData.includes(s))
        return (
          <>
            {withData.length > 0 && <RowList>{withData.map((s) => <QuotaSourceRow key={s.source_id} source={s} mode={mode} locale={locale} />)}</RowList>}
            {unavailable.length > 0 && (
              <section className="mt-4 flex flex-col gap-1" data-section="insights-quotas-unavailable">
                <SectionHeader>{m.insights_quotas_unavailable()}</SectionHeader>
                <RowList>
                  {unavailable.map((s) => (
                    <Row compact key={s.source_id} data-quota-source={s.source_id} data-quota-status={s.status ?? 'unavailable'}>
                      <span className="font-medium text-text">{quotaSourceName(s)}</span>
                      <span className="text-muted">{quotaStatusText(s, locale)}</span>
                      {/* TAL-2681: an exhausted Codex account has no windows, and its banked resets matter most then. */}
                      {s.reset_credits && <ResetCredits sourceId={s.source_id} account={s.account_label || quotaSourceName(s)} locale={locale} />}
                    </Row>
                  ))}
                </RowList>
              </section>
            )}
          </>
        )
      })()}
    </section>
  )
}

function QuotaSourceRow({ source: s, mode, locale }: { source: QuotaSource; mode: QuotaPercentMode; locale: string }) {
  const name = quotaSourceName(s)
  const account = s.account_label && s.account_label !== name ? s.account_label : null
  const plan = quotaSourcePlan(s)
  const status = s.status ?? 'unavailable'
  const stale = status === 'stale' || status === 'unavailable'
  const credits = quotaCreditsText(s, locale)
  const detail = Array.isArray(s.details) && typeof s.details[0] === 'string' ? s.details[0] : null
  return (
    <Row data-quota-source={s.source_id} data-quota-status={status}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-sm font-semibold text-text">{name}</span>
        {account && <span className="text-xs text-muted">{account}</span>}
        {plan && <Badge tone="border-border text-muted">{plan}</Badge>}
        {s.is_active_provider && <Mark>{m.provider_quota_active_provider()}</Mark>}
        {status !== 'available' && <span className={cn('text-xs', stale ? 'text-warning' : 'text-error')}>{quotaStatusText(s, locale)}</span>}
      </div>
      {(s.windows ?? []).map((w, i) => <QuotaWindowRow key={`${w.label}-${String(i)}`} window={w} source={s} mode={mode} locale={locale} />)}
      {(s.windows ?? []).length === 0 && credits !== null && <div className="text-xs text-text tabular-nums">{credits}</div>}
      {detail && <div className="text-xs text-muted">{detail}</div>}
      {s.reset_credits && <ResetCredits sourceId={s.source_id} account={account ?? name} locale={locale} />}
      {(s.computed_at || typeof s.fetched_at === 'string') && (
        <div className={cn('text-xs', stale ? 'text-warning' : 'text-muted')}>
          {s.computed_at && m.provider_quota_as_of({ time: resetTime(locale, s.computed_at) })}
          {s.computed_at && typeof s.fetched_at === 'string' && ' · '}
          {typeof s.fetched_at === 'string' && m.provider_quota_last_checked({ a0: resetTime(locale, s.fetched_at) })}
          {stale && ` · ${m.quota_level_stale()}`}
        </div>
      )}
    </Row>
  )
}

function QuotaWindowRow({ window: w, source, mode, locale }: { window: QuotaWindow; source: QuotaSource; mode: QuotaPercentMode; locale: string }) {
  const { pace, forecast } = w
  const { level, percent, modeLabel } = quotaWindowFigures(source, w, mode)
  return (
    <div className="flex flex-col gap-1.5" data-quota-window={w.label} data-level={level}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium text-text">{w.label}</span>
        {percent !== null ? (
          <span className="flex items-baseline gap-1.5">
            <span className="text-lg font-semibold tabular-nums text-strong">{formatPercent(locale, percent)}</span>
            <span className="text-xs text-muted">{modeLabel}</span>
          </span>
        ) : w.detail && <span className="text-xs text-muted">{w.detail}</span>}
      </div>
      <QuotaWindowMeter window={w} source={source} mode={mode} locale={locale} countdown />
      {pace && (
        <div className="mt-0.5 flex gap-2">
          <MetricCell id="pace" label={m.provider_quota_pace_label()} value={quotaPaceWord(pace, locale)} />
          <MetricCell id="burn" label={m.provider_quota_burn_label()} value={formatBurnRate(locale, pace.burn_rate)} />
          {forecast?.budget_percent != null && <MetricCell id="budget" label={m.provider_quota_budget_label()} value={(forecast.budget_unit === 'day' ? m.provider_quota_budget_day_short : m.provider_quota_budget_hour_short)({ percent: formatPercent(locale, forecast.budget_percent) })} />}
        </div>
      )}
    </div>
  )
}

/** A window's pace as the server words it: over or under by its delta, else on pace. */
export const quotaPaceWord = (pace: NonNullable<QuotaWindow['pace']>, locale: string): string =>
  pace.status === 'over' ? m.provider_quota_pace_over_short({ percent: formatPercent(locale, -pace.pace_delta_percent) }) : pace.status === 'under' ? m.provider_quota_pace_under_short({ percent: formatPercent(locale, pace.pace_delta_percent) }) : m.provider_quota_on_pace()

/**
 * One window's meter with its pace marker, the reset at the left and the server's forecast at the right (`text-warning`
 * only on a `warning` outcome). Insights adds the server's minutes to reset (`countdown`); Settings › Providers (TAL-2135)
 * puts its own headline above it.
 */
export function QuotaWindowMeter({ window: w, source, mode, locale, countdown: withCountdown }: { window: QuotaWindow; source: QuotaSource; mode: QuotaPercentMode; locale: string; countdown?: boolean }) {
  const { pace, forecast } = w
  const { level, percent, marker, modeLabel } = quotaWindowFigures(source, w, mode)
  // The server's minutes to reset, as of its `computed_at`; the list rereads every minute.
  const countdown = withCountdown && pace ? formatMinutes(locale, pace.minutes_to_reset) : null
  return (
    <>
      {percent !== null && <QuotaMeter level={level} percent={percent} marker={marker} label={`${w.label}: ${formatPercent(locale, percent)} ${modeLabel}`} />}
      {(w.reset_at || forecast || (percent !== null && w.detail)) && (
        <div className="flex items-baseline justify-between gap-3 text-xs text-muted">
          <span>
            {w.reset_at ? <>{m.provider_quota_resets({ time: resetTime(locale, w.reset_at) })}{countdown && ` · ${countdown}`}</> : percent !== null && w.detail}
          </span>
          {forecast && (
            <span className={cn('shrink-0', forecast.outcome === 'warning' && 'text-warning')} data-forecast={forecast.outcome}>
              {forecast.outcome === 'warning' && forecast.depletion_margin_minutes !== null ? m.provider_quota_empty_early({ duration: formatMinutes(locale, forecast.depletion_margin_minutes) }) : m.provider_quota_lasts_through_reset()}
            </span>
          )}
        </div>
      )}
    </>
  )
}
