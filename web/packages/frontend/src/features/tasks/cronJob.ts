/** Pure display helpers over the cron job view. The server derives each job's shown status (`shown_state`, TAL-2479), schedule text (`schedule_display` / `schedule_input`, TAL-298) and diagnostics. */
import type { CronJob, CronRunUsageSchema, CronStatusSchema } from '../../contracts'
import type { z } from 'zod'
import { formatCompact } from '../../i18n/units'
import { m } from '../../paraglide/messages.js'
import { formatUsd } from '../../ui/States'

export function jobId(job: CronJob): string {
  return job.id ?? job.job_id ?? ''
}

/** One write owner per job; server/profile replacement is fenced by the shared connection context. */
export const cronResource = (job: CronJob) => JSON.stringify(['cron', job.owner_profile ?? job.profile ?? '', jobId(job)])

/** Legacy `next_run` / `last_run` (epoch or ISO) fall back for the `*_at` timestamps of newer agents. */
export function nextRunAt(job: CronJob): string | number | null {
  return job.next_run_at ?? (typeof job.next_run === 'number' || typeof job.next_run === 'string' ? job.next_run : null)
}
export function lastRunAt(job: CronJob): string | number | null {
  return job.last_run_at ?? (typeof job.last_run === 'number' || typeof job.last_run === 'string' ? job.last_run : null)
}

export function contextFromList(job: CronJob): string[] {
  const raw = job.context_from
  const refs = Array.isArray(raw) ? raw : typeof raw === 'string' && raw.trim() ? [raw.trim()] : []
  return refs.filter((ref) => ref.toLowerCase() !== 'self')
}

export function runningIds(status: z.infer<typeof CronStatusSchema> | undefined): Set<string> {
  return new Set(status && typeof status.running === 'object' ? Object.keys(status.running) : [])
}

/** A run's usage line in the app's `locale`: tokens, cost and model. */
export function usageStrip(usage: z.infer<typeof CronRunUsageSchema> | undefined, locale: string): string {
  if (!usage) return ''
  const tokens = (n: number | null | undefined) => n && Number.isFinite(n) && n > 0 ? formatCompact(locale, n) : ''
  const parts: string[] = []
  const input = tokens(usage.input_tokens)
  const output = tokens(usage.output_tokens)
  const total = usage.total_tokens ?? 0
  if (input || output) parts.push(m.usage_tokens_in_out({ input: input || formatCompact(locale, 0), output: output || formatCompact(locale, 0) }))
  else if (tokens(total)) parts.push(m.usage_tokens_total({ count: total, total: tokens(total) }))
  const cost = Number(usage.estimated_cost_usd)
  if (Number.isFinite(cost) && cost > 0) parts.push(formatUsd(cost, locale, 3))
  if (usage.model) parts.push(usage.model)
  return parts.join(' · ')
}
