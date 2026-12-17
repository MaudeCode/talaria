/** TAL-409: the App's pace and forecast cases (`ProviderQuotaWidgetTests`), ported to the server normaliser. */
import { describe, expect, it } from 'vitest'
import type { SidecarResultInput } from '@maudecode/talaria-web-contracts'
import { realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentConfig } from '../config/agent-config.js'
import { SidecarError } from '../sidecar/client.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { classifyQuotaSource, isoUtc, normalizeQuotaWindows, ProviderCatalog, quotaForecast } from './catalog.js'
import { QUOTA_THRESHOLD_DEFAULTS } from '../settings.js'
import { tempDir } from '../test/temp-dir.js'

const NOW = 1_900_000_000
const resetIn = (seconds: number): string => new Date((NOW + seconds) * 1000).toISOString()
const one = (window: Record<string, unknown>) => normalizeQuotaWindows([window], NOW).windows[0]!

describe('quota window pace', () => {
  it('weekly pace matches the App calculator at 10%, 30%, 32% and 90% used', () => {
    const pace = (used: number) => one({ label: 'Weekly', used_percent: used, reset_at: resetIn(5 * 86_400) }).pace
    expect(pace(10)).toEqual({ expected_remaining_percent: 71.4, expected_used_percent: 28.6, pace_delta_percent: 18.6, burn_rate: 0.35, minutes_to_reset: 7200, projected_minutes_to_empty: 25_920, elapsed_minutes: 2880, valid_until: isoUtc(resetIn(5 * 86_400)) })
    expect(pace(30)).toMatchObject({ pace_delta_percent: -1.4, burn_rate: 1.05, projected_minutes_to_empty: 6720 })
    expect(pace(32)).toMatchObject({ pace_delta_percent: -3.4, burn_rate: 1.12, projected_minutes_to_empty: 6120 })
    expect(pace(90)).toMatchObject({ pace_delta_percent: -61.4, burn_rate: 3.15, projected_minutes_to_empty: 320 })
  })

  it('a session window is 5h, or weekly when its reset is more than 5h away', () => {
    const session = one({ label: 'Session', used_percent: 10, reset_at: resetIn(4 * 3600) })
    expect(session.window_seconds).toBe(18_000)
    expect(session.pace).toMatchObject({ expected_remaining_percent: 80, expected_used_percent: 20, pace_delta_percent: 10 })
    const collapsed = one({ label: 'Session', used_percent: 12, reset_at: resetIn((6 * 24 + 6) * 3600) })
    expect(collapsed.window_seconds).toBe(604_800)
    expect(collapsed.pace).toMatchObject({ expected_remaining_percent: 89.3, expected_used_percent: 10.7, pace_delta_percent: -1.3 })
  })

  it('pace is null without a future reset, a usage value, or a known window length', () => {
    expect(one({ label: 'Weekly', used_percent: 10, reset_at: resetIn(-60) }).pace).toBeNull()
    expect(one({ label: 'Weekly', used_percent: 10 }).pace).toBeNull()
    // A window without a usage figure has no limit to show: neither percent, and no pace.
    expect(one({ label: 'Weekly', reset_at: resetIn(3600) })).toMatchObject({ used_percent: null, remaining_percent: null, pace: null })
    expect(one({ label: 'Monthly', used_percent: 10, reset_at: resetIn(3600) })).toMatchObject({ window_seconds: null, pace: null, forecast: null })
    // A provider-reported length wins over the label, and only 5h and weekly windows have a pace.
    expect(one({ label: 'Weekly', window_seconds: 3600, used_percent: 10, reset_at: resetIn(1800) })).toMatchObject({ label: '1-hour', window_seconds: 3600, pace: null })
    // `remaining_percent` stands in for a missing `used_percent`, and both ship normalized.
    expect(one({ label: '5h', remaining_percent: 70, reset_at: resetIn(3 * 3600) })).toMatchObject({ used_percent: 30, remaining_percent: 70, pace: { expected_remaining_percent: 60, expected_used_percent: 40, pace_delta_percent: 10 } })
  })

  it('a provider duration is authoritative: a 24-hour "Session" gets no 5h pace (TAL-1125)', () => {
    // Codex's 24-hour primary window, labelled "Session" by position, 50% used with an hour to reset.
    const daily = normalizeQuotaWindows([{ label: 'Session', limit_window_seconds: 86_400, used_percent: 50, reset_at: resetIn(3600) }], NOW)
    expect(daily.windows[0]).toMatchObject({ label: '24-hour', window_seconds: 86_400, pace: null, forecast: null })
    expect(daily).toMatchObject({ pace_window_index: null, session_window_index: null, weekly_window_index: null })
    // `window_seconds` wins over the alias; a matching label stays as the provider wrote it.
    expect(one({ label: 'Session', window_seconds: 18_000, limit_window_seconds: 86_400, used_percent: 10, reset_at: resetIn(4 * 3600) }))
      .toMatchObject({ label: 'Session', window_seconds: 18_000, pace: { expected_remaining_percent: 80 } })
    // A weekly-only response the provider still calls "Session" is weekly, though its reset is under 5h away.
    const weeklyOnly = normalizeQuotaWindows([{ label: 'Session', limit_window_seconds: 604_800, used_percent: 90, reset_at: resetIn(3600) }], NOW)
    expect(weeklyOnly.windows[0]).toMatchObject({ label: 'Weekly', window_seconds: 604_800, pace: { minutes_to_reset: 60, elapsed_minutes: 10_020 } })
    expect(weeklyOnly).toMatchObject({ pace_window_index: 0, session_window_index: null, weekly_window_index: 0 })
    // Swapped labels follow the durations; a fractional length truncates like the Agent's label lookup.
    const swapped = normalizeQuotaWindows([{ label: 'Weekly', limit_window_seconds: 18_000, used_percent: 10 }, { label: 'Session', limit_window_seconds: 604_800.9, used_percent: 20 }], NOW)
    expect(swapped.windows.map((w) => [w.label, w.window_seconds])).toEqual([['Session', 18_000], ['Weekly', 604_800]])
    expect(swapped).toMatchObject({ pace_window_index: 1, session_window_index: 0, weekly_window_index: 1 })
    // Two "Session" windows of different lengths keep one duration each.
    const both = normalizeQuotaWindows([{ label: 'Session', limit_window_seconds: 86_400, used_percent: 50, reset_at: resetIn(3600) }, { label: 'Session', limit_window_seconds: 18_000, used_percent: 7, reset_at: resetIn(7200) }], NOW)
    expect(both.windows.map((w) => [w.label, w.window_seconds, w.pace !== null])).toEqual([['Session', 18_000, true], ['24-hour', 86_400, false]])
    expect(both).toMatchObject({ pace_window_index: 0, session_window_index: 0, weekly_window_index: null })
    // Other lengths name themselves; a provider label that is not a generic Session/Weekly is kept.
    expect(one({ label: 'Weekly', limit_window_seconds: 172_800, used_percent: 1 }).label).toBe('2-day')
    expect(one({ label: 'Session', limit_window_seconds: 5400, used_percent: 1 }).label).toBe('Usage limit')
    expect(one({ label: 'Current session', limit_window_seconds: 86_400, used_percent: 1 }).label).toBe('Current session')
  })

  it('an absent, invalid or boolean duration falls back to the label heuristics (TAL-1125)', () => {
    for (const bad of [null, true, false, 0, -18_000, '86400', Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      for (const key of ['window_seconds', 'limit_window_seconds']) {
        expect(one({ label: 'Session', [key]: bad, used_percent: 10, reset_at: resetIn(4 * 3600) }), `${key}=${JSON.stringify(bad)}`)
          .toMatchObject({ label: 'Session', window_seconds: 18_000, pace: { expected_remaining_percent: 80 } })
      }
    }
  })

  it('the forecast budgets per day or hour and warns when the projection empties before reset', () => {
    const pace = { expected_remaining_percent: 50, expected_used_percent: 50, pace_delta_percent: -3.8, burn_rate: 1.18, minutes_to_reset: 3 * 24 * 60, projected_minutes_to_empty: 1.5 * 24 * 60, elapsed_minutes: 0, valid_until: resetIn(3 * 86_400) }
    expect(quotaForecast(pace, 75)).toEqual({ outcome: 'warning', budget_unit: 'day', budget_percent: 25, depletion_margin_minutes: -2160 })
    expect(quotaForecast({ ...pace, minutes_to_reset: 120, projected_minutes_to_empty: 600 }, 40)).toEqual({ outcome: 'safe', budget_unit: 'hour', budget_percent: 20, depletion_margin_minutes: 480 })
    expect(quotaForecast({ ...pace, projected_minutes_to_empty: null }, 75)).toMatchObject({ outcome: 'safe', depletion_margin_minutes: null })
  })

  it('selects the pace, session and weekly windows the App shows', () => {
    const indexes = (labels: string[]) => {
      const { pace_window_index, session_window_index, weekly_window_index } = normalizeQuotaWindows(labels.map((label) => ({ label, used_percent: 10 })), NOW)
      return { pace_window_index, session_window_index, weekly_window_index }
    }
    expect(indexes(['Session', 'Weekly'])).toEqual({ pace_window_index: 1, session_window_index: 0, weekly_window_index: 1 })
    expect(indexes(['Monthly', '5h limit'])).toEqual({ pace_window_index: 1, session_window_index: 1, weekly_window_index: null })
    expect(indexes(['Monthly'])).toEqual({ pace_window_index: null, session_window_index: null, weekly_window_index: null })
  })

  it('orders windows for display with a short label and marks the three a compact surface shows (TAL-2967)', () => {
    const { windows, pace_window_index, session_window_index, weekly_window_index } = normalizeQuotaWindows([
      { label: 'Weekly', window_seconds: 604_800, used_percent: 30 },
      { label: 'Current session', window_seconds: 86_400, used_percent: 20 },
      { label: 'Session', window_seconds: 18_000, used_percent: 10 },
      { label: 'Opus weekly', window_seconds: 604_800, used_percent: 40, scope: 'model' },
    ], NOW)
    // Shortest first; the two weekly windows keep the provider's order; a label with no short form ships null.
    expect(windows.map((w) => [w.label, w.short_label, w.compact])).toEqual([['Session', '5h', true], ['Current session', null, true], ['Weekly', 'week', true], ['Opus weekly', 'week', false]])
    expect({ pace_window_index, session_window_index, weekly_window_index }).toEqual({ pace_window_index: 2, session_window_index: 0, weekly_window_index: 2 })
    // A window of unknown length keeps the provider's order; the label words name the short form.
    expect(normalizeQuotaWindows(['Monthly', '5h limit', 'Week ahead'].map((label) => ({ label, used_percent: 1 })), NOW).windows.map((w) => [w.label, w.short_label]))
      .toEqual([['Monthly', 'month'], ['5h limit', '5h'], ['Week ahead', 'week']])
  })

  it('normalises reset stamps to ISO UTC and drops blank labels', () => {
    expect(isoUtc('2026-09-28 12:00:00+00:00')).toBe('2026-09-28T12:00:00Z')
    expect(isoUtc('2026-09-28T14:00:00.250+02:00')).toBe('2026-09-28T12:00:00.250Z')
    expect(isoUtc('2026-09-28T12:00:00')).toBe('2026-09-28T12:00:00Z')
    expect(isoUtc('soon')).toBeNull()
    expect(isoUtc(1_900_000_000)).toBeNull()
    expect(normalizeQuotaWindows([{ label: ' ' }, { label: ' 5h ' }, 'junk'], NOW).windows.map((w) => w.label)).toEqual(['5h'])
  })
})

describe('quota urgency (TAL-411)', () => {
  // The App calculator's cases (`ProviderQuotaWidgetTests`): 10%, 30%, 32% and 90% used five days before a weekly reset.
  const weekly = (used: number) => ({ label: 'Weekly', used_percent: used, reset_at: resetIn(5 * 86_400) })
  const classify = (raw: Record<string, unknown>[], status = 'available', thresholds = QUOTA_THRESHOLD_DEFAULTS) => {
    const { windows, pace_window_index } = normalizeQuotaWindows(raw, NOW)
    return classifyQuotaSource({ status, windows, pace_window_index }, thresholds)
  }

  it('names the window a one-figure row shows: the pace window, else the first, none without windows (TAL-1870)', () => {
    const session = { label: 'Session', used_percent: 10, reset_at: resetIn(3600) }
    expect(classify([session, weekly(30)]).headline_window_index).toBe(1)
    expect(classify([{ label: 'Daily', used_percent: 10 }]).headline_window_index).toBe(0)
    expect(classify([]).headline_window_index).toBeNull()
  })

  it('matches the App calculator at default thresholds on both bases', () => {
    expect(classify([weekly(10)]).urgency).toEqual({ remaining: 'healthy', pace: 'healthy' })
    expect(classify([weekly(30)]).urgency).toEqual({ remaining: 'healthy', pace: 'healthy' })
    expect(classify([weekly(32)]).urgency).toEqual({ remaining: 'healthy', pace: 'warning' })
    expect(classify([weekly(90)]).urgency).toEqual({ remaining: 'critical', pace: 'critical' })
    expect(classify([weekly(80)]).urgency.remaining).toBe('warning')
  })

  it('applies each threshold at its edge', () => {
    // 32% used: 3.4 points over pace at a 1.12x burn, projected empty before reset after 48h elapsed.
    expect(classify([weekly(32)], 'available', { ...QUOTA_THRESHOLD_DEFAULTS, pace_tolerance_percent: 4 }).urgency.pace).toBe('healthy')
    expect(classify([weekly(32)], 'available', { ...QUOTA_THRESHOLD_DEFAULTS, pace_tolerance_percent: 4, pace_warning_burn_rate_percent: 112 }).urgency.pace).toBe('warning')
    expect(classify([weekly(32)], 'available', { ...QUOTA_THRESHOLD_DEFAULTS, pace_warning_burn_rate_percent: 100, pace_critical_burn_rate_percent: 112 }).urgency.pace).toBe('critical')
    // The burn-rate breakpoints wait for the minimum elapsed time; tolerance still applies.
    const late = classify([weekly(32)], 'available', { ...QUOTA_THRESHOLD_DEFAULTS, pace_tolerance_percent: 4, pace_warning_burn_rate_percent: 100, pace_minimum_elapsed_hours: 49 })
    expect(late.windows[0]).toMatchObject({ projection_eligible: false, urgency: { pace: 'healthy' } })
    expect(classify([weekly(75)], 'available', { ...QUOTA_THRESHOLD_DEFAULTS, warning_remaining_percent: 25 }).urgency.remaining).toBe('warning')
    expect(classify([weekly(74)], 'available', { ...QUOTA_THRESHOLD_DEFAULTS, warning_remaining_percent: 25 }).urgency.remaining).toBe('healthy')
    expect(classify([weekly(90)], 'available', { ...QUOTA_THRESHOLD_DEFAULTS, critical_remaining_percent: 9 }).urgency.remaining).toBe('warning')
  })

  it('names pace over, on, or under the tolerance', () => {
    const status = (used: number, tolerance = 3) => classify([weekly(used)], 'available', { ...QUOTA_THRESHOLD_DEFAULTS, pace_tolerance_percent: tolerance }).windows[0]!.pace?.status
    expect(status(32)).toBe('over')
    expect(status(32, 4)).toBe('on')
    expect(status(10)).toBe('under')
  })

  it('a source without windows, an unavailable status, and a stale refresh classify without thresholds', () => {
    expect(classify([]).urgency).toEqual({ remaining: 'healthy', pace: 'healthy' })
    expect(classify([weekly(90)], 'exhausted').urgency).toEqual({ remaining: 'unavailable', pace: 'unavailable' })
    expect(classify([weekly(90)], 'stale').urgency).toEqual({ remaining: 'stale', pace: 'stale' })
    // Without a pace the pace basis falls back to remaining.
    expect(classify([{ label: 'Monthly', used_percent: 95 }]).urgency).toEqual({ remaining: 'critical', pace: 'critical' })
  })

  it('the source urgency reads the first window for remaining and the pace window for pace', () => {
    const source = classify([{ label: 'Session', used_percent: 95, reset_at: resetIn(3600) }, weekly(10)])
    expect(source.urgency).toEqual({ remaining: 'critical', pace: 'healthy' })
    expect(source.windows.map((w) => w.urgency.remaining)).toEqual(['critical', 'healthy'])
  })
})

type Snapshot = SidecarResultInput<'usage.account'>['snapshot']

/** One Codex pool account whose `usage.account` answer and pool outage the caller controls. */
function codexQuotas(account: () => Snapshot, poolDown = () => false) {
  const home = realpathSync(tempDir('talaria-quota-fresh-'))
  let clock = NOW
  const sidecar = new FakeSidecar()
  sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config: { model: { provider: 'openai-codex' } } }))
  sidecar.respond('providers.auth_status', (p) => ({ status: { logged_in: p.provider === 'openai-codex' } }))
  sidecar.respond('plugins.providers', () => ({ providers: [] }))
  sidecar.respond('providers.local_models', () => ({ provider_id: 'llamacpp', models: [], current_endpoint: null }))
  sidecar.respond('providers.model_ids', (p) => ({ provider: p.provider, model_ids: [] }))
  sidecar.respond('usage.pool_providers', () => { if (poolDown()) throw new SidecarError('synthetic pool outage', { condition: 'pool_unavailable' }); return { providers: ['openai-codex'] } })
  sidecar.respond('usage.pool', () => ({ entries: [{ credential_id: 'synthetic', label: 'Synthetic', status: 'available', unavailable_reason: null, retry_after: null, matches_api_key: false }] }))
  sidecar.respond('usage.account', () => ({ snapshot: account() }))
  const catalog = new ProviderCatalog({ sidecar: () => sidecar, config: new AgentConfig({ sidecar: () => sidecar, env: {} }), env: {}, now: () => clock, log: () => undefined, costBudget: () => null, isRootProfileHome: () => true })
  writeFileSync(join(home, 'config.yaml'), '# synthetic configuration\n')
  return {
    at: (seconds: number) => { clock = NOW + seconds },
    read: async (refresh = true) => ((await catalog.quotas(home, 'synthetic', { refresh })).sources as Record<string, unknown>[])[0] as Record<string, unknown> & { windows: Record<string, unknown>[] },
  }
}

const READING: Snapshot = { provider: 'openai-codex', available: true, fetched_at: isoUtc(resetIn(0)), windows: [{ label: '5h', used_percent: 25, reset_at: resetIn(3600) }], details: [] }

describe('quota freshness and pace expiry (TAL-1533)', () => {
  it('stale_since is 15 minutes after the provider read, is_stale is the server\'s stale copy, and its pace past reset needs a refresh', async () => {
    let poolDown = false
    const { at, read } = codexQuotas(() => READING, () => poolDown)
    expect(await read()).toMatchObject({ status: 'available', is_stale: false, stale_since: isoUtc(resetIn(900)), windows: [{ pace_needs_refresh: false }] })
    // The deadline follows the provider's read time, not this read's.
    at(901)
    expect(await read()).toMatchObject({ status: 'available', is_stale: false, stale_since: isoUtc(resetIn(900)) })
    // An outage keeps the last read as a stale copy; once its window resets, its pace describes the previous window.
    poolDown = true
    at(3599)
    expect(await read()).toMatchObject({ status: 'stale', is_stale: true, windows: [{ pace: { valid_until: isoUtc(resetIn(3600)) }, pace_needs_refresh: false }] })
    at(3600)
    expect(await read()).toMatchObject({ status: 'stale', windows: [{ pace_needs_refresh: true }] })
  })

  it('a usage read the provider rate-limited says until when, keeping the last reading as stale (TAL-3235)', async () => {
    const limited = { provider: 'openai-codex', available: false, unavailable_reason: null, retry_at: resetIn(1800), windows: [], details: [] }
    let answer: Snapshot = limited
    const first = codexQuotas(() => answer)
    // No earlier reading: rate-limited, with the time and no server sentence, so the client says until when.
    expect(await first.read()).toMatchObject({ status: 'rate_limited', retry_after: isoUtc(resetIn(1800)), unavailable_reason: null, status_message: null, display_level: 'unavailable', windows: [] })
    answer = READING
    const second = codexQuotas(() => answer)
    expect(await second.read()).toMatchObject({ status: 'available', retry_after: null })
    answer = limited
    expect(await second.read()).toMatchObject({ status: 'stale', is_stale: true, retry_after: isoUtc(resetIn(1800)), status_message: null, windows: [{ used_percent: 25 }] })
    // A cached rate-limited answer lasts only until its deadline, even inside the usage cache's 45 s.
    answer = { ...limited, retry_at: resetIn(30) }
    const third = codexQuotas(() => answer)
    expect(await third.read()).toMatchObject({ status: 'rate_limited' })
    answer = READING
    third.at(29)
    expect(await third.read(false)).toMatchObject({ status: 'rate_limited' })
    third.at(30)
    expect(await third.read(false)).toMatchObject({ status: 'available' })
  })
})
