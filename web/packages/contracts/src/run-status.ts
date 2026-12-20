import { z } from 'zod'

/** A provider wait ends on retry, content, or the turn's terminal frame. Times are epoch seconds. */
export const RateLimitWaitSchema = z.object({ provider: z.string().nullable(), provider_label: z.string().nullable(), until: z.number(), until_kind: z.enum(['reset', 'retry']) })
export type RateLimitWait = z.infer<typeof RateLimitWaitSchema>

/** The sidecar's normalized provider phase. Unknown progress is null; clients never parse Agent text. */
export const ProviderPhaseSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('prompt_reading'), progress_percent: z.number().min(0).max(100).nullable() }),
  z.object({ phase: z.literal('network_wait'), host: z.string().min(1).max(255), port: z.int().min(1).max(65535), limit_minutes: z.int().nonnegative() }),
])
export type ProviderPhase = z.infer<typeof ProviderPhaseSchema>
