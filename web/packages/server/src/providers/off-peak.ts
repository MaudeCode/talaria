/**
 * TAL-1357: a provider's off-peak hours as an enabled plugin reports them. The plugin owns the schedule; the server only
 * validates and bounds its answer, keeps the last good reading, and says when that reading is stale or unknown.
 */
import type { OffPeakStatus, SidecarResult } from '@maudecode/talaria-web-contracts'

/** The plugins that report a provider's off-peak hours, by canonical provider id: the plugin's key and name. */
export const OFF_PEAK_SOURCES: Readonly<Record<string, { plugin: string; name: string }>> = {
  'ollama-cloud': { plugin: 'offpeak-bekci', name: 'Off-Peak Watch' },
}
/** How long a reading is shown without asking the plugin again. */
export const OFF_PEAK_FRESH_S = 60
/** How long the last reading stands in, as `stale`, for a plugin that stopped answering. */
const OFF_PEAK_STALE_S = 15 * 60
/** The furthest ahead a window change may lie; a weekend's off-peak block runs 66 hours. */
const MAX_AHEAD_S = 8 * 86_400
const MAX_COUNT = 1_000_000
const WINDOWS: Readonly<Record<string, OffPeakStatus['window']>> = { peak: 'peak', 'off-peak': 'off_peak', off_peak: 'off_peak' }

export interface OffPeakReading { window: 'peak' | 'off_peak'; next_window: 'peak' | 'off_peak'; next_change_s: number; pending: number | null; approved: number | null; read_s: number }

const count = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT ? value : null

/**
 * A plugin answer read at `at` (epoch seconds) as a reading, or null when its window is not one of the two, the next
 * window is the same, or the change time has no zone or is not ahead of `at` within eight days. Counts that are not
 * whole, non-negative and bounded, or that the plugin could not read from its queue, are both unknown.
 */
export function offPeakReading(status: NonNullable<SidecarResult<'plugins.off_peak_status'>['status']>, at: number): OffPeakReading | null {
  const window = WINDOWS[String(status.window)]
  const next = WINDOWS[String(status.next_window)]
  const when = typeof status.next_change_at === 'string' && /(Z|[+-]\d{2}:?\d{2})$/i.test(status.next_change_at.trim()) ? Date.parse(status.next_change_at.trim()) / 1000 : NaN
  if (!window || !next || window === next || !(when > at && when - at <= MAX_AHEAD_S)) return null
  const pending = count(status.pending)
  const approved = count(status.approved)
  const known = !status.queue_error && pending !== null && approved !== null
  return { window, next_window: next, next_change_s: when, pending: known ? pending : null, approved: known ? approved : null, read_s: at }
}

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z')

/**
 * What a client shows at `at`: the latest reading while its window still holds, `available` when the plugin gave it on
 * the last read (`current`), else `stale` for 15 minutes; otherwise `unavailable` with every figure null. The countdown rounds
 * up, so it never reads zero before the change and ends a client's countdown early.
 */
export function offPeakView(source: { plugin: string; name: string }, reading: OffPeakReading | null, current: boolean, at: number): OffPeakStatus {
  const shown = reading && at < reading.next_change_s && (current || at - reading.read_s < OFF_PEAK_STALE_S) ? reading : null
  return {
    source: source.plugin, name: source.name, status: shown ? (current ? 'available' : 'stale') : 'unavailable',
    window: shown?.window ?? null, next_window: shown?.next_window ?? null, next_change_at: shown ? iso(shown.next_change_s) : null,
    seconds_to_change: shown ? Math.ceil(shown.next_change_s - at) : null, pending: shown?.pending ?? null, approved: shown?.approved ?? null,
    read_at: reading ? iso(reading.read_s) : null,
  }
}
