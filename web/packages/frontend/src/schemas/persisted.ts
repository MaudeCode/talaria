import { z } from 'zod'
import { SKIN_KEYS } from 'virtual:hermes-skin-meta'
import { AttachmentSchema, ChatStartRequestSchema, UploadResponseSchema } from '@maudecode/talaria-web-contracts'

export const ThemeSchema = z.enum(['light', 'dark', 'system'])
export type Theme = z.infer<typeof ThemeSchema>
export const SkinSchema = z.enum(SKIN_KEYS)
export type Skin = z.infer<typeof SkinSchema>
export const FontSizeSchema = z.enum(['default', 'small', 'large', 'xlarge'])
export type FontSize = z.infer<typeof FontSizeSchema>
export const ChatWidthSchema = z.enum(['comfortable', 'wide', 'full'])
export type ChatWidth = z.infer<typeof ChatWidthSchema>

/** Sidebar tab order and hidden tabs (`hermes-webui-tab-order`, `hermes-webui-hidden-tabs`). */
export const TabIdListSchema = z.array(z.string().trim().min(1).max(64)).max(32)

/**
 * Per-session composer draft mirror kept locally before the server draft round-trips. `revision` is the exact
 * `draft_version`-ordered stamp (TAL-564); a copy written before it existed ranks by `updatedAt`.
 */
export const LocalDraftSchema = z.object({ text: z.string().max(200_000), updatedAt: z.number(), revision: z.number().int().optional() })
/** Highest composer draft revision this browser has issued or seen (`hermes-draft-revision`, TAL-564). */
export const DraftRevisionSchema = z.number().int().nonnegative()

/** Send feedback reports (TAL-1574), cleared with the identity (`resetIdentityCache`): an unsent report belongs to its author. */
export const FEEDBACK_DRAFT_KEY = 'hermes-feedback-draft'
/**
 * One report; `requestId` is reused on every retry of unchanged content. `attachmentIds` are the staged files a send of
 * that request carried (TAL-1596), kept so a retry after a reload reproduces the same envelope.
 */
export const FeedbackDraftSchema = z.object({ requestId: z.uuid(), kind: z.enum(['bug', 'feature', 'other']), title: z.string().max(120), body: z.string().max(8000), includeDiagnostics: z.boolean(), attachmentIds: z.array(z.uuid()).max(5).optional() })
/** The form's draft plus the reports the server has not accepted yet (in flight, or set aside by a rollback). */
export const FeedbackDraftsSchema = z.object({ draft: FeedbackDraftSchema, held: z.array(FeedbackDraftSchema) })

/** A message queued behind the running turn (`hermes-queue:<sid>`, TAL-562): its text, upload receipts and the request it was composed against. */
export const QueuedTurnSchema = z.object({
  id: z.string().min(1).max(64),
  text: z.string(),
  attachments: z.array(UploadResponseSchema),
  request: z.object({ model: z.string().optional(), model_provider: z.string().nullable().optional(), workspace: z.string().optional(), profile: z.string(), request_id: z.uuid().optional() }),
  /** Sent by Interrupt: it runs next, after earlier interrupts and ahead of ordinary queued messages (TAL-3264). */
  interrupt: z.literal(true).optional(),
})
// No size caps: the composer queues without one, and a cap here would drop a whole queue the user built on reload.
export const QueuedTurnsSchema = z.array(QueuedTurnSchema)

/**
 * A started send the server has neither confirmed nor refused (`hermes-send:<sid>:<request_id>`, TAL-3608), so a reload keeps it. Its
 * `request_id` is what the server knows the message by; every resend reuses it. `person` is who wrote it (`auth.person.id`,
 * null while the server tells no people apart), so nobody else signing in on this browser sees it.
 */
export const KeptSendSchema = z.object({
  person: z.string().nullable(),
  text: z.string(),
  request: ChatStartRequestSchema.omit({ session_id: true, message: true }).extend({ request_id: z.uuid(), attachments: z.array(AttachmentSchema).optional() }),
  queueId: z.string().optional(),
  recover: z.boolean().optional(),
})
