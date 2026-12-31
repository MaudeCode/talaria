import { OutboundDraftActionSchema, OutboundDraftQuerySchema, OutboundDraftResultSchema } from '../outbound-drafts.js'
import { SourceReferenceSearchSchema } from '../views.js'
import { ContextDetailSchema } from '../context-detail.js'
import { oc, type OpenAPI } from '@orpc/contract'
import { z } from 'zod'
import { ModelSelectionWarningSchema, SessionDeleteRefusedSchema } from '../sidecar-shared.js'
import { ExecutionModesSchema, SessionHandoffRequestSchema, SessionHandoffSchema } from '../gateway-session.js'
import { AgentRuntimeMetadataSchema, SessionIdSchema, SessionRowSchema, SessionEnvelopeSchema, SessionsListSchema, SidebarGroupSchema, SessionNewRequestSchema, DraftSchema, DraftResponseSchema, ProjectSchema, ProjectsSchema, SessionStatusSchema, SessionUsageSchema, SessionSkillsSchema, SessionBotDeliveriesSchema, SessionOutlineSchema, SessionFindSchema, SessionDeleteResultSchema, StateDbCleanupFailedSchema, ShareReadSchema, ShareCreateResponseSchema, ActivityGroupSchema, ActivitySceneRowSchema, ActivitySummarySchema, ToolResultViewSchema, SessionSchema, AttachmentSchema } from '../views.js'

/** Session, project, share, and draft routes. Response rows are loose: the sidecar carries operator-defined extras. */

/** Visible rows in an initial transcript query and a terminal chat snapshot. */
export const TRANSCRIPT_WINDOW = 120

const Json = z.unknown()

export const OkSchema = z.object({ ok: z.literal(true) }).catchall(Json)
/** HTTP 409: nothing has changed; resend the same selection with this token only after confirmation. */
export const ModelConfirmationRequiredSchema = z.object({ error: z.string(), type: z.literal('model_confirmation_required'), warnings: z.array(ModelSelectionWarningSchema).min(1), confirm_token: z.string().min(1) })
export type ModelConfirmationRequired = z.infer<typeof ModelConfirmationRequiredSchema>
const SessionBody = z.object({ session_id: SessionIdSchema })
const SessionQuery = z.object({ session_id: z.string() })
/**
 * Counted on the shown (`_display: 'row'`) messages: `discard_user_turns` the user turns the cut removes, `discard_messages` the messages after the row at
 * `keep_count`. `confirm_token` names the rows counted; a confirmation carrying it cuts only while they are unchanged.
 */
export const TruncateConfirmRequiredSchema = z.object({ ok: z.literal(false), confirm_required: z.literal(true), discard_user_turns: z.number().int(), discard_messages: z.number().int(), confirm_token: z.string() })
/**
 * TAL-3602: a history action whose row the server could not settle on; nothing has changed. `message_not_found`: no row of
 * the transcript has this `message_id`. `message_position_mismatch`: `keep_count` counts to another row than `message_id`.
 */
export const MessageTargetErrorSchema = z.object({ error: z.string(), code: z.enum(['message_not_found', 'message_position_mismatch']) })
export type MessageTargetError = z.infer<typeof MessageTargetErrorSchema>
/** HTTP 409 of `GET /api/session`. `stale_cursor` (TAL-3605): no row has this `before_id`, because an undo, edit or clear removed it; the client reloads the tail. */
export const SessionReadErrorSchema = z.object({ error: z.string(), code: z.enum(['stale_cursor', 'session_profile_mismatch']), session_id: z.string().optional(), profile: z.string().optional() })
export type SessionReadError = z.infer<typeof SessionReadErrorSchema>
const conflictSpec = (description: string, schema: z.ZodType) => (op: OpenAPI.OperationObject): OpenAPI.OperationObject => ({ ...op, responses: { ...op.responses, 409: { description, content: { 'application/json': { schema: z.toJSONSchema(schema, { target: 'openapi-3.0' }) as Record<string, unknown> } } } } })
const messageTargetSpec = conflictSpec('The row could not be settled on. Nothing changed.', MessageTargetErrorSchema)

/**
 * The sidebar selection (TAL-2478): `project_id` (a project id, or `none` for rows without one) and `sidebar_source` narrow
 * the rows; a nested row files in its parent's project and tab. `sidebar_source: cli` while no row files in the CLI tab
 * lists the `webui` rows, so a client never shows an empty tab it cannot pick. `webui_session_count` and
 * `cli_session_count` still count every project.
 */
export const SessionsListQuerySchema = z.object({
  include_archived: z.string().optional(), all_profiles: z.string().optional(), sidebar_source: z.string().optional(), project_id: z.string().optional(),
  archived_limit: z.string().optional(), archived_offset: z.string().optional(),
  archived_only: z.string().optional().describe('TAL-2649: lists only archived rows, in the list order; implies `include_archived`.'),
  show_cli_sessions: z.string().optional(), show_claude_code_sessions: z.string().optional(), show_cron_sessions: z.string().optional(),
  show_messaging_sessions: z.string().optional().describe('TAL-2159: overrides the `show_messaging_sessions` setting for this request.'),
  show_webhook_sessions: z.string().optional(), show_kanban_sessions: z.string().optional(),
})
export type SessionsListQuery = z.infer<typeof SessionsListQuerySchema>

/**
 * TAL-308: the sidebar search. Any filter here (`project_id`, `sidebar_source`, `include_archived`, a `show_*` override)
 * selects the `/api/sessions` rows and order, so the response is the complete result and says `sidebar_filtered: true`.
 * Without one the search keeps its older store-only behavior.
 */
export const SessionsSearchQuerySchema = SessionsListQuerySchema.omit({ archived_limit: true, archived_offset: true, archived_only: true }).extend({
  q: z.string().optional(), content: z.string().optional(), depth: z.string().optional(),
})

export const SessionDetailQuerySchema = z.object({ session_id: z.string(), messages: z.string().optional(), msg_limit: z.string().optional(), msg_before: z.string().optional().describe('The position the page ends before, for clients that send no `before_id`.'), before_id: z.string().min(1).optional().describe('TAL-3605: the `message_id` of the oldest row the client holds (`first_id`): the page holds the rows before it. Without it and `msg_before`, the page is the tail. A row the transcript no longer has answers 409 `stale_cursor`.'), resolve_model: z.string().optional(), expand_renderable: z.string().optional() })





/** TAL-627: the most sessions one bulk call takes; TAL-606's select mode selects at most this many. */
export const SESSIONS_BULK_MAX = 200
/** TAL-627: one bulk action over many sessions; ids are unique and the server answers each in input order. */
export const SessionsBulkRequestSchema = z.object({
  action: z.enum(['archive', 'unarchive', 'delete']),
  session_ids: z.array(SessionIdSchema).min(1).max(SESSIONS_BULK_MAX).refine((ids) => new Set(ids).size === ids.length, 'session_ids must be unique'),
})
/**
 * Each id's outcome: `status`/`error`/`refused` are what the single-session route would have answered; one failure never
 * stops the rest.
 */
export const SessionsBulkResultSchema = z.object({
  results: z.array(z.object({ session_id: z.string(), ok: z.boolean(), status: z.number().int().optional(), error: z.string().optional(), state_db_cleanup_failed: StateDbCleanupFailedSchema.optional(), refused: SessionDeleteRefusedSchema.optional() })),
})

/** TAL-258: the handoff dock's body. `since` is a unix time (a numeric string is accepted); only later messages count. */
const HandoffInputSchema = z.object({ session_id: z.string().optional(), since: Json.optional() })
/** A round is a user message (consecutive ones merge) answered by the assistant; the dock is offered from `threshold` rounds. */
export const ConversationRoundsSchema = z.object({ ok: z.literal(true), rounds: z.number().int(), threshold: z.number().int(), should_show: z.boolean() })
/**
 * The summary the session's main model wrote of its last 50 messages, also appended to the transcript as a display-only
 * `handoff_summary` tool row. `fallback` marks the deterministic local summary (no credential, a failed call, or output
 * still cut off after the longer retry); `warning` says why a failed call fell back.
 */
export const HandoffSummarySchema = z.object({ ok: z.literal(true), summary: z.string(), message_count: z.number().int(), rounds: z.number().int(), fallback: z.boolean(), warning: z.string().optional() })

const tags = ['sessions']
/** The Agent's manual-compression feedback (`summarize_manual_compression`) plus the reference line stored as the anchor summary. */
export const CompressionSummarySchema = z.looseObject({ headline: z.string().optional(), token_line: z.string().optional(), note: z.string().nullable().optional(), reference_message: z.string().nullable().optional() })
const CompressInputSchema = z.object({ session_id: z.string().optional(), focus_topic: z.string().nullable().optional(), topic: z.string().nullable().optional() })
/** `POST /api/session/compress`: the compressed session (with its display `messages`), the summary, and the focus topic used. */
export const CompressResultSchema = z.looseObject({ ok: z.literal(true), session: SessionSchema, summary: CompressionSummarySchema, focus_topic: z.string().nullable() })
/**
 * Manual compression job state: `running` while the worker runs, `done` with the compress result's fields, `error` with
 * the status the synchronous route would have answered (`error_status`, plus `type`/`retryable` for a stale Agent runtime),
 * or `idle` when no job exists. Finished jobs stay readable for ten minutes so every open tab sees the same result.
 */
export const CompressionStatusSchema = z.looseObject({
  ok: z.boolean().optional(), status: z.enum(['running', 'done', 'error', 'idle']), session_id: z.string().nullable().optional(), focus_topic: z.string().nullable().optional(),
  session: SessionSchema.optional(), summary: CompressionSummarySchema.optional(), error: z.string().optional(), error_status: z.number().int().optional(),
  type: z.string().optional(), ...AgentRuntimeMetadataSchema.shape,
  started_at: z.number().optional(), updated_at: z.number().optional(),
})

/** One `state.db` session in a lineage report: the walked tip, a hidden compression segment, or a separate child session. */
export const LineageReportRowSchema = z.object({
  session_id: z.string(), role: z.enum(['tip', 'hidden_segment', 'child_session']), title: z.string().nullable(), source: z.string().nullable(),
  started_at: z.number().nullable(), updated_at: z.number().nullable(), end_reason: z.string().nullable(), active: z.boolean(), archived: z.boolean(),
})
/**
 * `GET /api/session/lineage/report`: a read-only walk of up to 20 compression-continuation parents (`segments`, tip first)
 * and their non-continuation `children`, newest first. `manual_review` flags a cycle, the hop limit, or a branched lineage.
 */
export const LineageReportSchema = z.object({
  mutation: z.literal(false), found: z.literal(true), session_id: z.string(), lineage_key: z.string(), tip_session_id: z.string(),
  total_segments: z.number().int(), materialized_segments: z.number().int(), segments: z.array(LineageReportRowSchema), children: z.array(LineageReportRowSchema), manual_review: z.boolean(),
})
/** `POST /api/session/compression-recovery/start`: the focused continuation opened for `source_session_id`, new or reused. */
export const CompressionRecoveryStartSchema = z.object({ ok: z.literal(true), session: SessionSchema, source_session_id: z.string(), recommended_recovery_action: z.string(), message: z.string() })

/**
 * One recovery finding. `repairable` findings are what `repair-safe` fixes (or, for `turn_journal_pending_turn`, only
 * reports); `unsafe_to_repair` ones need an operator. Message counts are -1 when the file is missing or unreadable.
 */
export const RecoveryAuditItemSchema = z.object({
  session_id: z.string(),
  kind: z.enum(['shrunken_live', 'unstamped_legacy_backup', 'malformed_orphan_backup', 'orphan_backup', 'orphan_backup_without_state_row', 'state_db_deleted_webui_tombstone', 'index_unreadable', 'index_missing_file', 'index_missing_entry', 'state_db_orphan_webui_row', 'state_db_missing_sidecar', 'state_db_unreadable', 'turn_journal_pending_turn', 'storage_integrity', 'search_index_mismatch']),
  category: z.enum(['repairable', 'unsafe_to_repair']),
  recommendation: z.enum(['restore_from_bak', 'manual_review', 'deleted_session_skipped', 'rebuild_index', 'materialize_from_state_db', 'audit_only_pending_turn_journal', 'rebuild_search_index']),
  live_messages: z.number().int(), bak_messages: z.number().int(), turn_id: z.string().optional(), event: z.string().optional(),
})
/** `GET /api/session/recovery/audit`: every session's backup, index, state.db, and turn-journal recovery findings; read-only. */
export const RecoveryAuditSchema = z.object({
  status: z.enum(['ok', 'warn', 'needs_manual_review']),
  summary: z.object({ ok: z.number().int(), repairable: z.number().int(), unsafe_to_repair: z.number().int() }),
  items: z.array(RecoveryAuditItemSchema),
})
/** `POST /api/session/recovery/repair-safe`: the audits before and after the repairs; 200 when `clean`, else 409 with this body. */
export const RecoveryRepairSchema = z.object({
  clean: z.boolean(), ok: z.boolean(), repaired: z.number().int(), before: RecoveryAuditSchema,
  backup_repair: z.object({ scanned: z.number().int(), restored: z.number().int(), orphaned_backups: z.number().int(), details: z.array(z.object({ session_id: z.string(), restored: z.boolean(), live_messages: z.number().int().optional(), bak_messages: z.number().int().optional(), skipped: z.string().optional(), error: z.string().optional() })) }),
  sidecar_repair: z.object({ scanned: z.number().int(), materialized: z.number().int(), details: z.array(z.object({ session_id: z.string(), materialized: z.boolean(), messages: z.number().int().optional(), skipped: z.string().optional(), error: z.string().optional() })) }),
  after: RecoveryAuditSchema,
})
export type RecoveryAuditItem = z.infer<typeof RecoveryAuditItemSchema>
export type RecoveryAudit = z.infer<typeof RecoveryAuditSchema>
export type RecoveryRepair = z.infer<typeof RecoveryRepairSchema>

const WEB_PUSH_ENDPOINT_MAX = 2048
/**
 * The four alert kinds a browser push subscription can turn off, all default on; TAL-2665: and an owner's opt-in alert
 * that a Talaria Web or Hermes Agent update is available, off by default and ignored for a subscription whose login is
 * not a server owner.
 */
export const WebPushPreferencesSchema = z.object({ notify_on_approval: z.boolean(), notify_on_input: z.boolean(), notify_on_completion: z.boolean(), notify_on_failure: z.boolean(), notify_on_update_available: z.boolean().default(false) })
export type WebPushPreferences = z.infer<typeof WebPushPreferencesSchema>

export const sessionsContract = {
  sessions: {
    references: oc.route({ method: 'GET', path: '/api/sessions/references', tags, summary: 'Bounded same-profile title search for new-chat references; no transcript snippets.' }).input(z.object({ q: z.string().max(200).optional() })).output(SourceReferenceSearchSchema),
    list: oc.route({ method: 'GET', path: '/api/sessions', tags, summary: 'Sidebar rows for the active profile.' }).input(SessionsListQuerySchema).output(SessionsListSchema),
    search: oc.route({ method: 'GET', path: '/api/sessions/search', tags, summary: 'Title, metadata and content matches; any sidebar filter answers from the /api/sessions rows, in their order.' }).input(SessionsSearchQuerySchema).output(z.looseObject({ sessions: z.array(SessionRowSchema), sidebar_groups: z.array(SidebarGroupSchema).optional(), query: z.string().optional(), count: z.number().int().optional(), all_profiles: z.boolean(), active_profile: z.string(), sidebar_filtered: z.boolean().optional() })),
    bulk: oc.route({ method: 'POST', path: '/api/sessions/bulk', tags, summary: 'Archive, unarchive or delete up to 200 sessions, one ordered result per id.' }).input(SessionsBulkRequestSchema).output(SessionsBulkResultSchema),
    cleanup: oc.route({ method: 'POST', path: '/api/sessions/cleanup', tags, summary: 'Delete empty Untitled sessions and index rows with no session file.' }).input(z.object({}).catchall(Json)).output(z.object({ ok: z.literal(true), cleaned: z.number().int() })),
    cleanupZeroMessage: oc.route({ method: 'POST', path: '/api/sessions/cleanup_zero_message', tags }).input(z.object({}).catchall(Json)).output(z.object({ ok: z.literal(true), cleaned: z.number().int() })),
  },
  session: {
    get: oc.route({ method: 'GET', path: '/api/session', tags, summary: 'One session with a bounded message window.', spec: conflictSpec('The page\'s cursor is stale, or the session belongs to another profile.', SessionReadErrorSchema) }).input(SessionDetailQuerySchema).output(SessionEnvelopeSchema),
    status: oc.route({ method: 'GET', path: '/api/session/status', tags }).input(SessionQuery).output(SessionStatusSchema),
    contextDetail: oc.route({ method: 'GET', path: '/api/session/context-detail', tags, summary: 'Read bounded, safe allocation estimates and context-file metadata from the existing Agent or the session\'s stored prompt and tools, never building an Agent.' }).input(SessionQuery.extend({ context_detail_key: z.string().min(1).max(128) })).output(ContextDetailSchema),
    usage: oc.route({ method: 'GET', path: '/api/session/usage', tags }).input(SessionQuery).output(SessionUsageSchema),
    skills: oc.route({ method: 'GET', path: '/api/session/skills', tags, summary: 'TAL-1649: the skills this conversation loaded and how often, counted by the server from successful loads only. Never inferred from transcript text; a session without recorded loads answers an empty list.' }).input(SessionQuery).output(SessionSkillsSchema),
    botDeliveries: oc.route({ method: 'GET', path: '/api/session/bot-deliveries', tags, summary: 'TAL-2684: the unsettled requests the active profile\'s bot sent its teammates, for its canonical Bot Chat only, read from the Agent\'s owner. 503 on a transient owner failure.' }).input(SessionQuery).output(SessionBotDeliveriesSchema),
    outline: oc.route({ method: 'GET', path: '/api/session/outline', tags, summary: 'TAL-2152: every user message of the chat, oldest first, as a one-line excerpt with the position its transcript page loads from. Built from the stored messages without tool results.' }).input(SessionQuery).output(SessionOutlineSchema),
    find: oc.route({ method: 'GET', path: '/api/session/find', tags, summary: 'TAL-2666: find in chat. Case- and accent-insensitive substring matches over the text the transcript shows on its own rows, redacted like it: a user message\'s `_display_text` or `content`, and rendered text blocks of a settled turn\'s answer. Link destinations and other Markdown markup that does not draw as text are excluded. `GET /health` advertises `session_find: true` for this response format. Folded work never matches: a turn\'s "Worked" rows (prose, reasoning, tools, steers), a running turn, markers, notices, deliveries and background updates. An empty or blank `q` answers no matches; an unknown session 404.' }).input(SessionQuery.extend({ q: z.string().optional() })).output(SessionFindSchema),
    new: oc.route({ method: 'POST', path: '/api/session/new', tags }).input(SessionNewRequestSchema).output(SessionEnvelopeSchema.extend({ worktree_skipped: z.string().optional() })),
    executionModes: oc.route({ method: 'GET', path: '/api/session/execution-modes', tags, summary: 'TAL-1040: which execution modes a fresh chat in the active profile can start in now.' }).input(z.object({})).output(ExecutionModesSchema),
    rename: oc.route({ method: 'POST', path: '/api/session/rename', tags }).input(SessionBody.extend({ title: z.string() })).output(SessionEnvelopeSchema.extend({
      search_title: z.string().optional().describe('TAL-1472: the confirmed title with the same redaction as the session list, for device search.'),
    })),
    delete: oc.route({ method: 'POST', path: '/api/session/delete', tags, summary: 'Delete a session and its Agent state.db rows. 409 with `refused: active_turn` while another Agent process runs or compresses it; the session is kept.' }).input(z.object({ session_id: z.string() })).output(SessionDeleteResultSchema),
    pin: oc.route({ method: 'POST', path: '/api/session/pin', tags }).input(SessionBody.extend({ pinned: z.boolean().optional() })).output(OkSchema.extend({ session: SessionRowSchema })),
    archive: oc.route({ method: 'POST', path: '/api/session/archive', tags }).input(SessionBody.extend({ archived: z.boolean().optional() })).output(OkSchema.extend({ session: SessionRowSchema })),
    move: oc.route({ method: 'POST', path: '/api/session/move', tags }).input(SessionBody.extend({ project_id: z.string().nullable().optional() })).output(OkSchema.extend({ session: SessionRowSchema })),
    duplicate: oc.route({ method: 'POST', path: '/api/session/duplicate', tags }).input(z.object({ session_id: z.string() })).output(SessionEnvelopeSchema),
    branch: oc.route({ method: 'POST', path: '/api/session/branch', tags, spec: messageTargetSpec }).input(SessionBody.extend({ message_id: z.string().min(1).optional().describe('TAL-3602: the last row to copy. Without it and `keep_count`, the whole chat is copied, up to a running turn\'s prompt.'), keep_count: z.number().int().nullable().optional().describe('The position after that row, for clients that send no `message_id`; sent with one, both must name the same row.'), title: z.string().nullable().optional() })).output(z.object({ session_id: z.string(), title: z.string(), parent_session_id: z.string() })),
    truncate: oc.route({ method: 'POST', path: '/api/session/truncate', tags, spec: messageTargetSpec, description: 'Edit and Regenerate: removes the row `message_id` names and every row after it. TAL-929: a cut that discards more than one user turn changes nothing and answers `confirm_required` with the counts to confirm, until resent with `confirm_deep_truncate` and the `confirm_token` of those same rows. A body without `confirm_deep_truncate` (a released App, which asks on the device) cuts at once; 503 when the profile\'s state.db cannot be read.' }).input(SessionBody.extend({ message_id: z.string().min(1).optional().describe('TAL-3602: the first row to remove, by its `message_id`.'), keep_count: Json.optional().describe('The position of that row, for clients that send no `message_id`; sent with one, both must name the same row.'), confirm_deep_truncate: z.boolean().optional(), confirm_token: z.string().optional() })).output(OkSchema.extend({ session: SessionRowSchema, last_user_text: z.string().optional().describe('TAL-2952: the prompt of the turn the cut lands in, as `/api/session/retry` names its `last_user_text`; Regenerate resends it. Absent when no user row precedes the cut and on an older server.'), last_user_attachments: z.array(AttachmentSchema).optional(), dropped_attachment_count: z.number().int().nonnegative().optional() }).or(TruncateConfirmRequiredSchema)),
    clear: oc.route({ method: 'POST', path: '/api/session/clear', tags }).input(SessionBody).output(OkSchema.extend({ session: SessionRowSchema })),
    retry: oc.route({ method: 'POST', path: '/api/session/retry', tags, description: '`last_user_text` is the stored row\'s text and `last_user_prompt` the prompt to show, both masked like the transcript. Resend `retry_token` and `last_user_attachments` through `/api/chat/start`: the token is bound to the session, works once, and runs the unmasked prompt.' }).input(SessionBody).output(z.object({ ok: z.literal(true), last_user_text: z.string(), last_user_prompt: z.string(), last_user_attachments: z.array(AttachmentSchema), removed_count: z.number().int(), retry_token: z.string() }).or(z.object({ error: z.string() }))),
    undo: oc.route({ method: 'POST', path: '/api/session/undo', tags }).input(SessionBody).output(z.object({ ok: z.literal(true), removed_count: z.number().int(), removed_preview: z.string(), changed_files: z.array(z.string()).max(8).describe('TAL-2069: up to 8 files, relative to the session\'s workspace, that the undone turns changed and are still on disk, by the Agent\'s checkpoints; empty when none or unknown. Checkpoints can restore them.') }).or(z.object({ error: z.string() }))),
    // TAL-1814: the raw `/model` arguments, parsed by the Agent. A read: the client applies the result as an ordinary model write. No `session_id` answers for an unsaved chat.
    modelCommand: oc.route({ method: 'POST', path: '/api/session/model-command', tags }).input(z.object({ session_id: SessionIdSchema.optional(), args: z.string(), current_model: z.string().nullable().optional().describe('The model the chat shows, kept by a provider-only command when Web has no record of the chat: an unsaved or Agent-owned one.') })).output(z.object({
      model: z.string().describe('The model the chat runs after this command.'),
      model_provider: z.string().nullable().describe('The provider of that model, when one is chosen.'),
      owner_payload: z.object({ model: z.string(), provider: z.string().optional(), reasoning: z.string().optional() }).optional().describe("The owner mutation an Agent-owned chat sends instead of the pair above, so `/model reset` stays the Agent's own request and `--reasoning` commits with its model."),
    })),
    update: oc.route({ method: 'POST', path: '/api/session/update', tags }).input(SessionBody.extend({ workspace: z.string().optional(), model: z.string().nullable().optional().describe("`reset` returns the chat to its profile's default model, as on every Agent surface."), model_provider: z.string().nullable().optional(), confirm_token: z.string().optional(),
      accept_switched_to: z.boolean().optional().describe('TAL-2155: the client can follow `switched_to`; without it a workspace change always applies in place.') }))
      .output(SessionEnvelopeSchema.extend({ switched_to: z.string().optional().describe('TAL-2155: with `new_chat_on_workspace_switch` on, a workspace change to a chat with messages leaves it unchanged and starts this new chat on the chosen workspace; `session` is the new chat.') })),
    toolsets: oc.route({ method: 'POST', path: '/api/session/toolsets', tags }).input(SessionBody.extend({ toolsets: z.array(z.string()).nullable().optional() })).output(z.object({ ok: z.literal(true), enabled_toolsets: z.array(z.string()).nullable() })),
    yoloGet: oc.route({ method: 'GET', path: '/api/session/yolo', tags }).input(SessionQuery).output(z.object({ yolo_enabled: z.boolean() })),
    // TAL-2612: `enabled` must be an explicit boolean; enabling reports `stale_cleared` when a parked approval was released.
    yoloSet: oc.route({ method: 'POST', path: '/api/session/yolo', tags }).input(z.object({ session_id: z.string(), enabled: z.boolean() })).output(z.object({ ok: z.literal(true), yolo_enabled: z.boolean(), stale_cleared: z.boolean().optional() })),
    // Accepts a JSON export's document as-is: its null `title`/`workspace`/`model`/`pinned` fall back to the defaults.
    import: oc.route({ method: 'POST', path: '/api/session/import', tags }).input(z.object({ messages: Json.optional(), tool_calls: Json.optional(), title: z.string().nullable().optional(), workspace: z.string().nullable().optional(), model: z.string().nullable().optional(), pinned: z.boolean().nullable().optional() }).catchall(Json)).output(OkSchema.extend({ session: SessionRowSchema })),
    regenerateTitle: oc.route({ method: 'POST', path: '/api/session/title/regenerate', tags, summary: 'Generate a title from the first (or latest) complete exchange through the auxiliary model and persist it.' }).input(SessionBody.extend({ prefer_latest: z.boolean().optional() })).output(z.looseObject({ session: SessionRowSchema, title: z.string(), status: z.string(), raw_preview: z.string() })),
    recoveryAudit: oc.route({ method: 'GET', path: '/api/session/recovery/audit', tags, summary: 'Owner only. Read-only audit of session backups, the index, state.db rows without a sidecar, and pending turn journals.' }).input(z.object({})).output(RecoveryAuditSchema),
    recoveryRepairSafe: oc.route({ method: 'POST', path: '/api/session/recovery/repair-safe', tags, summary: 'Owner only. Apply the repairable findings and audit again; 409 with the same body unless the result is clean.' }).input(z.object({}).catchall(Json)).output(RecoveryRepairSchema),
    lineageReport: oc.route({ method: 'GET', path: '/api/session/lineage/report', tags, summary: 'Read-only compression lineage of a state.db session; 404 when the active profile\'s state.db lacks it.' }).input(z.object({ session_id: z.string().optional() })).output(LineageReportSchema),
    compressionRecoveryStart: oc.route({ method: 'POST', path: '/api/session/compression-recovery/start', tags, summary: 'Open the focused continuation of a compression-exhausted session; a retry reuses the existing one.' }).input(z.object({ session_id: z.string().optional() })).output(CompressionRecoveryStartSchema),
    compress: oc.route({ method: 'POST', path: '/api/session/compress', tags, summary: 'Compress the session\'s model context now (iOS `/compress`). `focus_topic` (alias `topic`) is capped at 500 characters.' }).input(CompressInputSchema).output(CompressResultSchema),
    compressStart: oc.route({ method: 'POST', path: '/api/session/compress/start', tags, summary: 'Start (or join) the session\'s manual compression job; poll `compress/status`.' }).input(CompressInputSchema).output(CompressionStatusSchema),
    compressStatus: oc.route({ method: 'GET', path: '/api/session/compress/status', tags }).input(SessionQuery).output(CompressionStatusSchema),
    conversationRounds: oc.route({ method: 'POST', path: '/api/session/conversation-rounds', tags, summary: 'Count the session\'s conversation rounds in state.db and whether the handoff dock is due.' }).input(HandoffInputSchema).output(ConversationRoundsSchema),
    handoffSummary: oc.route({ method: 'POST', path: '/api/session/handoff-summary', tags, summary: 'Summarize the session\'s recent conversation for a handoff and append the summary card; needs the dock\'s round threshold.' }).input(HandoffInputSchema).output(HandoffSummarySchema),
    nativeHandoff: oc.route({ method: 'POST', path: '/api/session/native-handoff', tags, summary: 'TAL-2641: read, request or cancel moving the chat to a messaging platform\'s home channel through its own native owner. An unknown outcome is never replayed; read again.' }).input(SessionHandoffRequestSchema).output(SessionHandoffSchema),
    draftGet: oc.route({ method: 'GET', path: '/api/session/draft', tags }).input(SessionQuery).output(z.object({ draft: DraftSchema, draft_version: z.string().nullable() })),
    draftSave: oc.route({ method: 'POST', path: '/api/session/draft', tags }).input(z.object({ session_id: z.string(), text: Json.optional(), files: Json.optional(), draft_version: Json.optional() })).output(DraftResponseSchema),
    anchorSceneGet: oc.route({ method: 'GET', path: '/api/session/anchor-scene', tags }).input(z.object({ session_id: z.string(), message_ref: z.string().optional(), message_index: z.string().optional(), before: z.string().optional(), limit: z.string().optional() })).output(z.object({ scene_ref: z.string(), rows: z.array(ActivitySceneRowSchema), /** TAL-2332: the activity groups of these rows. */ activity_groups: z.array(ActivityGroupSchema).optional(), start: z.number().int(), end: z.number().int(), total: z.number().int(), complete: z.boolean() })),
    outboundDraft: oc.route({ method: 'GET', path: '/api/session/outbound-draft', tags, summary: 'Resolve a registered producer draft through its session tool result. A directive alone grants nothing.' }).input(OutboundDraftQuerySchema.extend({ card: z.coerce.number().int().positive() })).output(OutboundDraftResultSchema),
    outboundDraftAct: oc.route({ method: 'POST', path: '/api/session/outbound-draft', tags, summary: 'Edit or approve the exact reviewed version once. Never sends or starts a turn.' }).input(OutboundDraftActionSchema).output(OutboundDraftResultSchema),
    toolResult: oc.route({ method: 'GET', path: '/api/session/tool-result', tags, summary: 'One tool call\'s whole, redacted result, for a scene row a limited response clipped (`result_truncated`); 404 for an unknown call id.' }).input(z.object({ session_id: z.string(), tool_call_id: z.string() })).output(z.object({ tool_call_id: z.string(), result: z.string(), result_view: ToolResultViewSchema, raw_result: z.string().optional().describe('TAL-2338: the whole result as the row\'s raw view shows and copies it (`ToolCall.raw_result`); absent when empty and on an older server.') })),
    anchorSceneSave: oc.route({ method: 'POST', path: '/api/session/anchor-scene', tags }).input(z.object({ session_id: z.string(), scene: Json.optional(), message_ref: z.string().optional(), message_index: Json.optional(), message_offset: Json.optional(), message_window_index: Json.optional(), stream_id: z.string().optional() })).output(z.object({ ok: z.literal(true), message_index: z.number().int(), message_ref: z.string() })),
  },
  projects: {
    list: oc.route({ method: 'GET', path: '/api/projects', tags: ['projects'] }).input(z.object({ all_profiles: z.string().optional() })).output(ProjectsSchema),
    create: oc.route({ method: 'POST', path: '/api/projects/create', tags: ['projects'] }).input(z.object({ name: z.string(), color: z.string().nullable().optional(), profile: z.string().nullable().optional() })).output(z.object({ ok: z.literal(true), project: ProjectSchema })),
    rename: oc.route({ method: 'POST', path: '/api/projects/rename', tags: ['projects'] }).input(z.object({ project_id: z.string(), name: z.string(), color: z.string().nullable().optional() })).output(z.object({ ok: z.literal(true), project: ProjectSchema })),
    /** TAL-1032 (`setBindings`: a `bind` key would shadow `Function.prototype.bind` on the client proxy): omitted fields stay; null clears a default and an empty list clears the workspaces. The whole request is validated before anything is saved. */
    setBindings: oc.route({ method: 'POST', path: '/api/projects/bind', tags: ['projects'] }).input(z.object({
      project_id: z.string(), workspaces: z.array(z.string()).max(32).optional(), default_workspace: z.string().nullable().optional(), model: z.string().nullable().optional(), model_provider: z.string().nullable().optional(),
    })).output(z.object({ ok: z.literal(true), project: ProjectSchema })),
    delete: oc.route({ method: 'POST', path: '/api/projects/delete', tags: ['projects'] }).input(z.object({ project_id: z.string() })).output(z.object({ ok: z.literal(true) })),
  },
  share: {
    create: oc.route({ method: 'POST', path: '/api/share/create', tags: ['shares'] }).input(z.object({ session_id: z.string() })).output(ShareCreateResponseSchema),
    revoke: oc.route({ method: 'POST', path: '/api/share/revoke', tags: ['shares'] }).input(z.object({ session_id: z.string() })).output(OkSchema.extend({ session: SessionRowSchema })),
    read: oc.route({ method: 'GET', path: '/api/share/{token}', tags: ['shares'], summary: 'Public read of a shared conversation snapshot.' }).input(z.object({ token: z.string() })).output(ShareReadSchema),
  },
  activity: {
    summary: oc.route({ method: 'GET', path: '/api/activity/summary', tags: ['activity'], summary: 'TAL-2232: the running and waiting chats of the active profile (or `profile`) the requester may see, in display order.' })
      .input(z.object({ profile: z.string().optional() }))
      .output(ActivitySummarySchema),
  },
  talaria: {
    pair: oc.route({ method: 'POST', path: '/api/talaria/relay/pair', tags: ['talaria'], summary: 'Register this server with Talaria Relay (owner) or enroll the active profile (any session).' })
      .input(z.object({ relay_url: z.string(), publisher_id: z.string(), publisher_invitation: z.string(), label: z.string().optional() }))
      .output(z.object({ ok: z.literal(true), publisher_id: z.string() })),
    presence: oc.route({ method: 'POST', path: '/api/talaria/presence', tags: ['talaria'], summary: 'Renew or revoke one browser tab\'s activity lease; a fresh lease mutes relay alerts for the profile.' })
      .input(z.object({ tab_id: z.string(), active: z.boolean(), seq: z.number().int() }))
      .output(z.object({ ok: z.literal(true), lease_seconds: z.number().int() })),
    viewed: oc.route({ method: 'POST', path: '/api/talaria/viewed', tags: ['talaria'], summary: 'Report a session as viewed through now so the relay clears its finished runs from Live Activities; a no-op without a relay.' })
      .input(z.object({ session_id: z.string() }))
      .output(z.object({ ok: z.literal(true) })),
  },
  webPush: {
    status: oc.route({ method: 'GET', path: '/api/notifications/web-push', tags: ['notifications'], summary: 'The VAPID public key and, for this browser\'s endpoint in the active profile, its alert preferences.' })
      .input(z.object({ endpoint: z.string().max(WEB_PUSH_ENDPOINT_MAX).optional() }))
      .output(z.object({ public_key: z.string(), subscription: z.object({ preferences: WebPushPreferencesSchema }).nullable() })),
    subscribe: oc.route({ method: 'POST', path: '/api/notifications/web-push/subscriptions', tags: ['notifications'], summary: 'Save or update this browser\'s push subscription; a non-HTTPS endpoint or one on a private address is refused with 400.' })
      .input(z.object({ endpoint: z.string().max(WEB_PUSH_ENDPOINT_MAX), keys: z.object({ p256dh: z.string().max(256), auth: z.string().max(64) }), preferences: WebPushPreferencesSchema.optional() }))
      .output(z.object({ ok: z.literal(true), preferences: WebPushPreferencesSchema })),
    update: oc.route({ method: 'PATCH', path: '/api/notifications/web-push/subscriptions', tags: ['notifications'], summary: 'Update the alert preferences of this browser\'s push subscription.' })
      .input(z.object({ endpoint: z.string().max(WEB_PUSH_ENDPOINT_MAX), preferences: WebPushPreferencesSchema }))
      .output(z.object({ ok: z.literal(true), preferences: WebPushPreferencesSchema })),
    unsubscribe: oc.route({ method: 'DELETE', path: '/api/notifications/web-push/subscriptions', tags: ['notifications'], summary: 'Remove this browser\'s push subscription.' })
      .input(z.object({ endpoint: z.string().max(WEB_PUSH_ENDPOINT_MAX) }))
      .output(z.object({ ok: z.literal(true) })),
  },
}
