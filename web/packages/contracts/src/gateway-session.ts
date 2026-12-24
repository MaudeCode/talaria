import { PlanGaugeSchema } from './plan-usage.js'
import { ContextDetailSchema, PromptCacheUsageFields } from './context-detail.js'
import { z } from 'zod'
import { CheckpointReadSchema } from './checkpoint.js'
import { ConnectorOperationSnapshotSchema, ConnectorOperationViewSchema } from './connector-operation.js'

const ObjectSchema = z.record(z.string(), z.unknown())
export const CapturedCommandSchema = z.string().min(1).max(8192).regex(/\S/, 'Command must not be blank')
/** UTF-16 limits cover the owner's 4000/2000 Unicode code points. Native owner redacts before bounding these captured streams. Never interpreted as terminal control sequences. */
export const CapturedCommandResultSchema = z.object({ stdout: z.string().max(8000), stderr: z.string().max(4000), code: z.number().int() })
/**
 * TAL-1338: one registered command the owner ran for its session (`command_dispatch`). `output` is the owner's reply text,
 * bounded; `prompt` means the owner answered with a turn for the client to send, which Talaria never submits from a command.
 */
export const OwnerCommandResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('output'), output: z.string().max(64_000) }),
  z.object({ kind: z.literal('prompt') }),
])
/** TAL-1338: a quick command the owner's profile config registers (`command_catalog`), listed as the owner lists it. */
export const OwnerQuickCommandSchema = z.object({ name: z.string().regex(/^[A-Za-z][\w-]*$/).max(64), description: z.string().max(200) })
export const OWNER_EXPORT_MAX_BYTES = 4 * 1024 * 1024
export const OwnerExportFormatSchema = z.enum(['json', 'markdown', 'html'])
export const OwnerExportSchema = z.object({
  format: OwnerExportFormatSchema, filename: z.string().min(1).max(255), content: z.string().max(OWNER_EXPORT_MAX_BYTES),
})
/** Closed Web reaction vocabulary; the owner always writes as the authenticated user. */
export const ReactionEmojiSchema = z.enum(['👍', '👎', '❤️', '😂', '😮', '🎉'])
export const ReactionStateSchema = z.object({
  items: z.array(z.object({ emoji: ReactionEmojiSchema, count: z.number().int().positive(), mine: z.boolean() })),
  selected: ReactionEmojiSchema.nullable(),
})
export const MessageReactionViewSchema = z.object({
  row_id: z.number().int().positive(), state: ReactionStateSchema,
  actions: z.array(z.object({ emoji: ReactionEmojiSchema.nullable(), result: ReactionStateSchema })),
})
export type ReactionState = z.infer<typeof ReactionStateSchema>
export type MessageReactionView = z.infer<typeof MessageReactionViewSchema>
export const GatewayAdmissionSchema = z.object({
  admission_id: z.string(), sequence: z.number().int(), status: z.enum(['queued', 'started', 'unknown', 'terminal']),
  outcome: z.string().nullable(), authority_epoch: z.number().int(), execution_generation: z.number().int().nullable(),
  controls: z.array(z.string()).optional(), steering: z.boolean().optional(),
  text: z.string().optional(), input_id: z.string().optional(),
  pending_steer: z.string().max(64_000).optional().describe('TAL-3123: bounded, redacted unabsorbed /steer returned on a terminal receipt (Hermes Agent v1.0.1+); absent on older owners or when no steer was left over.'),
})
/**
 * TAL-1344: the image kinds an owner chat takes, as the owner's `image.attach_bytes` stages them, at most
 * `OWNER_IMAGE_LIMIT` per message, `OWNER_IMAGE_MAX_BYTES` each and `OWNER_IMAGES_MAX_TOTAL_BYTES` together. The server verifies every file's bytes before staging.
 */
export const OwnerImageMimeSchema = z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
export const OWNER_IMAGE_LIMIT = 10
export const OWNER_IMAGE_MAX_BYTES = 20 * 1024 * 1024
/** All of one message's images together; the server also holds at most this many image bytes in flight at once. */
export const OWNER_IMAGES_MAX_TOTAL_BYTES = 32 * 1024 * 1024
/** TAL-3118: the owning profile's `approvals.mode`, as canonical `session.info` reports it. */
export const GatewayApprovalModeSchema = z.enum(['manual', 'smart', 'off'])
export type GatewayApprovalMode = z.infer<typeof GatewayApprovalModeSchema>
/** TAL-3118: allowlisted `session.info` fields carried on a canonical gateway snapshot. */
export const GatewaySnapshotInfoSchema = z.looseObject({
  terminal_backend: z.string().nullable().optional().describe('TAL-3118: the session\'s frozen terminal backend (`local`, `docker`, `ssh`, ...). Absent from older owners (v0.23.6, v1.0.0).'),
  approval_mode: z.string().nullable().optional().describe('TAL-3118: the owning profile\'s `approvals.mode` (`manual`, `smart`, `off`). Absent from older owners (v0.23.6, v1.0.0).'),
})
export const GatewaySnapshotSchema = z.object({
  plan_gauge: PlanGaugeSchema.nullable().optional(), ...PromptCacheUsageFields,
  session_id: z.string(), stored_session_id: z.string(), messages: z.array(ObjectSchema), message_count: z.number().int(),
  messages_omitted: z.boolean().optional().describe('TAL-2817: an attach that shows no rows (a control or a fence read): `messages` is empty, `message_count` stands.'),
  stored_rows: z.boolean().optional().describe("TAL-2817: `messages` are the chat's newest rows from its stored read, as `transcript` pages them, because its rows overflow one resume reply."),
  running: z.boolean(), authority_epoch: z.number().int(), replay_epoch: z.string(), last_sequence: z.number().int(),
  subscription_id: z.string(), revision: z.number().int(), execution_generation: z.number().int(),
  reactions_supported: z.boolean().optional(),
  image_attachments: z.boolean().optional().describe('TAL-1344: the owner stages images (`image-attach-v1`). Absent from older sidecars.'),
  transcripts: z.boolean().optional().describe('TAL-2072: the owner serves `transcript`, its stored history read. Absent on older owners.'),
  todo_state: z.object({ todos: z.array(ObjectSchema), revision: z.number().int().nonnegative().optional() }).nullable().optional()
    .describe('Canonical owner plan. Null clears it; omission retains transcript fallback for older owners.'),
  pending: z.array(GatewayAdmissionSchema.extend({ display_kind: z.string().nullish() })),
  prompts: z.array(ObjectSchema), info: GatewaySnapshotInfoSchema,
  pending_connection: ConnectorOperationSnapshotSchema.nullable().optional().describe("The owner's open connection operation. Null when none; omitted by older owners."),
})
/** Owner mutation receipts are distinct from prompt admissions. Applied mutations have no status. */
export const GatewayMutationReceiptSchema = z.looseObject({
  operation: z.string(), status: z.string().optional(),
})
/** TAL-1912: the owner's verdict on `session.steer`. A rejected steer never reached a turn that took it. */
export const GatewayCorrectionReceiptSchema = z.looseObject({ status: z.enum(['queued', 'redirected', 'rejected']), text: z.string() })
/** The server's model decision, shared by mutation responses and owner-session views. */
export const ModelChangeSchema = z.object({
  state: z.enum(['applied', 'deferred', 'confirmation_required', 'refused']),
  message: z.string().optional(), confirm: z.string().optional(),
  model: z.string().optional(), provider: z.string().nullable().optional(),
  reasoning: z.string().optional().describe('The level chosen with this model; a confirmed resend carries it again.'),
})
export type ModelChange = z.infer<typeof ModelChangeSchema>
/**
 * TAL-1336: the work an attached owner runs for one session, as its process and subagent rosters report it. A subagent is
 * `resident` when its owner can still tail and control it; a parent rebuilt since dispatch keeps its children readable only.
 */
export const OwnerWorkSchema = z.object({
  authority_epoch: z.number().int(),
  processes: z.array(z.object({ process_id: z.string().min(1), command: z.string(), running: z.boolean(), exit_code: z.number().int().nullable(),
    started_at: z.number().nullable(), exited_at: z.number().nullable(), completion_reason: z.string().nullable(), output_tail: z.string() })),
  subagents: z.array(z.object({ subagent_id: z.string().min(1), goal: z.string(), status: z.string(), started_at: z.number().nullable(),
    accepting_steer: z.boolean(), resident: z.boolean(),
    completed_at: z.number().nullable().optional().describe('TAL-2072: when a child the roster no longer lists finished; absent while it runs.') })),
  transcripts: z.boolean().optional().describe("TAL-2072: the owner serves each child's stored transcript, running or finished (`work_transcript`). Absent on older owners."),
})
export type OwnerWork = z.infer<typeof OwnerWorkSchema>
/** TAL-1336: the owner's verdict on one work control. `found: false` and an exited process are distinct from a refusal. */
export const OwnerWorkOutcomeSchema = z.enum(['stopped', 'not_running', 'not_found', 'queued', 'rejected'])
/**
 * TAL-1342: path and reference completion from a native owner chat's frozen workspace. The server finds the word before the
 * caret, refuses one that names a root of its own (absolute, home or parent), asks the owner, and ships each candidate's
 * label, kind and exact insertion text in the owner's order. Clients replace `before` from `replace_from` with `insert`.
 */
export const PATH_COMPLETION_LIMIT = 30
export const PathCompletionRequestSchema = z.strictObject({
  session_id: z.string().min(1), before: z.string().max(1024).describe('The draft up to the caret; at most its last 1024 UTF-16 units.'),
})
export const PathCompletionsSchema = z.object({
  available: z.boolean().describe('False when this chat has no native owner to ask, or its owner could not answer.'),
  reason: z.enum(['outside_workspace', 'not_owner_chat', 'owner_unavailable', 'workspace_not_allowed']).nullable()
    .describe('`workspace_not_allowed`: the caller may not browse the workspace the owner froze for this chat.'),
  replace_from: z.number().int().nonnegative().nullable().describe('Where in `before` the completed word starts. Null: nothing to complete.'),
  items: z.array(z.object({
    label: z.string(), detail: z.string(), kind: z.enum(['file', 'folder', 'reference']),
    insert: z.string().min(1).describe('Replaces `before` from `replace_from`; a reference value that needs quoting is quoted.'),
  })).max(PATH_COMPLETION_LIMIT),
})
export type PathCompletions = z.infer<typeof PathCompletionsSchema>
/** A detached native launch has no idempotency key. Unknown never permits an automatic resend. */
export const SideLaunchStateSchema = z.enum(['pending', 'accepted', 'failed', 'unsupported', 'unknown'])
/**
 * TAL-2072: display rows of an owner's stored read. `row_kind: 'compaction'` is a compaction handoff at its place in the
 * transcript (its summary in `text`); every other row is a display row, as a snapshot's `messages` holds it.
 */
export const OwnerTranscriptRowsSchema = z.array(ObjectSchema)
export const OwnerTranscriptPageSchema = z.object({
  rows: OwnerTranscriptRowsSchema, next_cursor: z.string().nullable(),
  reset: z.boolean().describe('The cursor no longer holds (a compaction, rewind or rewrite since): this page starts again from the first row.'),
})
export const SideLaunchSchema = z.object({ state: SideLaunchStateSchema, task_id: z.string().min(1).nullable() })
export const BackgroundCommandStartResultSchema = z.object({ ok: z.literal(true), task_id: z.string(), stream_id: z.string(), session_id: z.string(), launch: SideLaunchSchema.optional() })
/** TAL-2641: why the owner did not take a handoff request or cancel. Clients word each code. */
export const HandoffRefusalSchema = z.enum(['session_busy', 'handoff_in_flight', 'unknown_execution', 'destination_unavailable',
  'permission_denied', 'not_found', 'profile_mismatch', 'runtime_draining', 'runtime_retired', 'refused'])
/** TAL-2641: what the owner did with one handoff request or cancel. `unknown` is never sent again; the state read reconciles it. */
export const HandoffOutcomeSchema = z.enum(['queued', 'refused', 'unknown', 'cancelled', 'not_pending'])
/** TAL-2641: the owner's `handoff.*` answer as the sidecar bounds it. `state` null: the owner's record could not be read. */
export const GatewayHandoffSchema = z.object({
  session_id: z.string().min(1),
  destinations: z.array(z.object({ platform: z.string().min(1).max(64), home_name: z.string().min(1).max(120) }))
    .describe("The home channels this profile's owner would deliver to, by the Agent's own rule; never a chat id."),
  state: z.enum(['', 'pending', 'running', 'completed', 'failed']).nullable(), platform: z.string().max(64).nullable(),
  error: z.string().max(500).nullable().describe("The watcher's failure reason, redacted and bounded."),
  outcome: HandoffOutcomeSchema.nullable(), refusal: HandoffRefusalSchema.nullable(), home_name: z.string().max(120).nullable(),
})
export type SideLaunch = z.infer<typeof SideLaunchSchema>
export const GatewaySessionResultSchema = z.object({
  state: z.enum(['attached', 'stopped', 'unavailable', 'incompatible', 'refused']), reason: z.string().nullable(),
  replay_gap: z.boolean().optional(), snapshot: GatewaySnapshotSchema.nullable(), receipt: z.union([
    GatewayAdmissionSchema.extend({ voice_stopped: z.never().optional() }),
    GatewayMutationReceiptSchema.extend({ voice_stopped: z.never().optional() }),
    GatewayCorrectionReceiptSchema.extend({ voice_stopped: z.never().optional() }),
    z.strictObject({ voice_stopped: z.literal(true) }),
  ]).nullable(),
  model_change: ModelChangeSchema.optional(),
  launch: SideLaunchSchema.optional(),
  context_detail: ContextDetailSchema.optional(),
  export: OwnerExportSchema.optional(),
  checkpoint_diff: CheckpointReadSchema.optional(),
  shell: CapturedCommandResultSchema.optional(),
  connection: ConnectorOperationSnapshotSchema.optional().describe('`connection_status`, `connection_retry`: the operation as the owner holds it.'),
  connection_settled: z.boolean().optional().describe('`connection_respond`: the answer settled the operation, which the owner then closed.'),
  restarting: z.boolean().optional().describe("The owner is in a restart's after-turn wait: parked prompts stay answerable, new work is refused."),
  work: OwnerWorkSchema.optional().describe('`work_list`: the session\'s processes and subagents on its owner.'),
  work_tail: z.object({ available: z.boolean(), text: z.string(), truncated: z.boolean() }).optional().describe('`work_tail`: a resident subagent\'s live transcript tail.'),
  transcript: OwnerTranscriptPageSchema.optional().describe('`transcript`: one page of the session\'s stored history, read without attaching.'),
  work_transcript: z.object({ available: z.boolean(), running: z.boolean(), rows: OwnerTranscriptRowsSchema }).optional()
    .describe("`work_transcript`: a child's newest stored rows, running or finished; unavailable when its owner cannot place it."),
  work_outcome: OwnerWorkOutcomeSchema.optional().describe('`work_stop`, `work_steer`: what the owner did with this one row.'),
  completion: z.object({ items: z.array(z.object({ text: z.string(), display: z.string(), meta: z.string() })).max(100) }).optional()
    .describe("`complete_path`: the owner's listing for `word` in the session's frozen workspace, as it answered."),
  handoff: GatewayHandoffSchema.optional().describe('`handoff_state`, `handoff_request`, `handoff_fail`: the owner\'s verdict and its handoff record.'),
  lock: z.object({ status: z.enum(['ok', 'expired']), remaining: z.array(z.string()).optional() }).optional()
    .describe('`clarify_lock`: the batch question ids the owner still waits on; `expired` when the batch already ended.'),
  command_result: OwnerCommandResultSchema.optional().describe('`command_dispatch`: what the owner did with the command.'),
  quick_commands: z.array(OwnerQuickCommandSchema).max(200).optional().describe("`command_catalog`: the session profile's registered quick commands."),
})
/** TAL-1271: the owner's multi-question clarify, asked once of the viewers attached when it parks (watch stream `clarify_batch`). */
export const GatewayClarifyBatchSchema = z.object({
  request_id: z.string().min(1),
  questions: z.array(z.object({ qid: z.string().min(1), question: z.string(), choices: z.array(z.string()).optional(), multi_select: z.boolean().optional() })).min(1),
})
export type GatewayClarifyBatch = z.infer<typeof GatewayClarifyBatchSchema>
/** One row's move or Continue, never both. `env` travels only here: no snapshot, event, log or notice carries its values. */
export const ConnectionAnswerSchema = z.union([
  z.strictObject({ targets: z.tuple([z.strictObject({ name: z.string().min(1), status: z.enum(['approved', 'skipped']), env: z.record(z.string(), z.string()).optional() })]) }),
  z.strictObject({ settled_by: z.literal('continue') }),
])
export type ConnectionAnswer = z.infer<typeof ConnectionAnswerSchema>
export const GatewaySessionParamsSchema = z.object({
  profile_home: z.string().min(1), session_id: z.string().min(1),
  action: z.enum(['snapshot', 'watch', 'transcript', 'context_detail', 'submit', 'receipt', 'cancel', 'steer', 'steer_queued', 'replace_queued', 'interrupt', 'approval', 'clarify', 'clarify_lock', 'discard', 'mutate', 'export', 'checkpoint_diff', 'terminal_info', 'shell_exec', 'react', 'connection_status', 'connection_wake', 'connection_respond', 'connection_retry', 'work_list', 'work_tail', 'work_transcript', 'work_stop', 'work_steer', 'launch_background', 'launch_btw', 'command_dispatch', 'command_catalog', 'handoff_state', 'handoff_request', 'handoff_fail', 'complete_path']),
  row_id: z.number().int().positive().optional(), emoji: ReactionEmojiSchema.nullable().optional(),
  format: OwnerExportFormatSchema.optional(), redact: z.boolean().optional(),
  command: CapturedCommandSchema.optional(),
  name: z.string().regex(/^[A-Za-z][\w-]*$/).max(64).optional().describe('`command_dispatch`: the registered command, as typed without its slash.'),
  arg: z.string().max(8192).optional().describe('`command_dispatch`: the rest of the typed command.'),
  authority_epoch: z.number().int().nonnegative().optional(), replay_epoch: z.string().min(1).optional(),
  request_id: z.string().min(1).max(128).optional(), text: z.string().optional(),
  submission_id: z.string().min(1).max(128).optional(),
  images: z.array(z.strictObject({ data_base64: z.string().min(1), ext: z.enum(['png', 'jpg', 'gif', 'webp']) })).min(1).max(OWNER_IMAGE_LIMIT).optional()
    .describe('`submit`: verified image bytes the owner stages before admitting the input; needs `authority_epoch`. Staged paths never come back.'),
  show_reasoning: z.boolean().optional().describe('Whether the owner sends reasoning to the server observer; client visibility uses the current profile preference.'),
  admission_id: z.string().optional(), execution_generation: z.number().int().nonnegative().optional(),
  prompt_id: z.string().optional(), choice: z.enum(['once', 'session', 'always', 'deny']).optional(),
  include: z.array(z.number().int().positive()).optional().describe('`approval`: the listed jobs an allow keeps; Agent v1.1.0 requires it on a prompt with `jobs` and refuses it on any other.'),
  question_id: z.string().min(1).optional(), answer: z.string().optional(),
  expected_revision: z.number().int().nonnegative().optional(),
  operation: z.enum(['rename', 'archive', 'sidebar', 'branch', 'delete', 'rewind', 'reset', 'model', 'reasoning', 'workspace', 'compress']).optional(),
  payload: ObjectSchema.optional(),
  op_id: z.string().min(1).optional().describe('`connection_*`: the operation; bound by the owner to this session, and by `authority_epoch` to this owner.'),
  connection_answer: ConnectionAnswerSchema.optional(),
  connector: z.string().min(1).optional().describe('`connection_retry`: the target to run again.'),
  order: z.enum(['oldest', 'latest']).optional().describe('`transcript`: page forward from the first row or back from the newest.'),
  cursor: z.string().min(1).max(1024).optional().describe('`transcript`: the `next_cursor` of the page before, for the same order.'),
  limit: z.number().int().min(1).max(500).optional().describe('`transcript`: rows per page; a tool result may ride with its call beyond it.'),
  work_kind: z.enum(['process', 'subagent']).optional().describe('`work_tail`, `work_transcript`, `work_stop`, `work_steer`: the roster `work_id` comes from; bound by `authority_epoch` to this owner.'),
  work_id: z.string().min(1).optional(),
  word: z.string().min(1).max(512).optional().describe('`complete_path`: the word to complete. No root travels with it: the owner lists the session\'s own workspace.'),
  platform: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional().describe('`handoff_request`: the destination platform, one of the owner\'s `destinations`.'),
  rows: z.boolean().optional().describe('`snapshot`: false reads the fences, pending work and prompts without transcript rows. Defaults to true.'),
  reaction_poll_seconds: z.number().positive().optional().describe("`watch`: how often an idle watch rereads the transcript for another viewer's reaction, which the owner announces with no event. Defaults to 10."),
})
/**
 * TAL-1040: how a fresh chat's Agent runs, frozen at creation. `ignore_config` runs explicit settings without the profile's
 * config.yaml/.env; `safe` also leaves out plugins, MCP, hooks, rules, soul, skills and memory. Troubleshooting isolation,
 * not a security sandbox.
 */
export const ExecutionModeSchema = z.enum(['normal', 'ignore_config', 'safe'])
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>
/** `probe` asks whether the owner can create diagnostic sessions and creates nothing. Never carries a credential. */
export const GatewayCreateParamsSchema = z.object({
  profile_home: z.string().min(1), probe: z.boolean().optional(),
  request_id: z.string().min(1).max(128).optional(), execution_mode: ExecutionModeSchema.exclude(['normal']).optional(),
  cwd: z.string().min(1).optional(), model: z.string().min(1).optional(), provider: z.string().min(1).optional(), base_url: z.string().min(1).optional(),
  toolsets: z.array(z.string().min(1)).optional(),
})
export type GatewayCreateParams = z.infer<typeof GatewayCreateParamsSchema>
/** Why the server cannot start a fresh chat in a mode; clients word each code. */
export const ExecutionModeUnavailableSchema = z.enum(['agent_unsupported', 'served_profile', 'gateway_stopped', 'gateway_unavailable'])
export const ExecutionModesSchema = z.object({
  modes: z.array(z.object({ mode: ExecutionModeSchema, available: z.boolean(), reason: ExecutionModeUnavailableSchema.nullable(),
    can_reference: z.boolean().optional().describe('A fresh chat in this mode accepts earlier-conversation references. Absent means unavailable.'),
    can_attach: z.boolean().describe('A fresh chat in this mode accepts file attachments.') })),
  selectable: z.boolean().describe('TAL-2097: more than one mode is available, so a fresh chat has a mode to choose.'),
})
export type ExecutionModes = z.infer<typeof ExecutionModesSchema>
const OwnerActionBase = z.object({ session_id: z.string().min(1) })
const RecoveryAction = OwnerActionBase.extend({ admission_id: z.string().min(1), execution_generation: z.number().int().positive() })
export const OwnerActionRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ session_id: z.string().min(1), action: z.literal('react'), row_id: z.number().int().positive(), emoji: ReactionEmojiSchema.nullable() }),
  OwnerActionBase.extend({ action: z.literal('cancel'), admission_id: z.string().min(1) }),
  OwnerActionBase.extend({ action: z.literal('steer_queued'), admission_id: z.string().min(1) }),
  OwnerActionBase.extend({ action: z.literal('replace_queued'), admission_id: z.string().min(1),
    submission_id: z.string().min(1).max(128), text: z.string().trim().min(1) }),
  RecoveryAction.extend({ action: z.literal('discard') }),
  RecoveryAction.extend({ action: z.literal('retry') }),
  OwnerActionBase.extend({ action: z.literal('mutate'), request_id: GatewaySessionParamsSchema.shape.request_id.unwrap(),
    expected_revision: z.number().int().nonnegative(), execution_generation: z.number().int().nonnegative(),
    operation: z.enum(['rename', 'rewind', 'reset', 'model', 'reasoning', 'workspace', 'compress']), payload: ObjectSchema.describe('`reasoning`: `{effort}`, null resets to the profile. `model` may carry `reasoning` to commit both at once.') }),
])
export type OwnerActionRequest = z.infer<typeof OwnerActionRequestSchema>
/**
 * TAL-2641: one native handoff verb on the chat's own owner. `read` changes nothing; `request` asks the owner to move the
 * chat to `platform`'s home channel; `cancel` fails a request no watcher claimed yet. A request or cancel whose outcome is
 * unknown is never replayed: read the state again.
 */
export const SessionHandoffRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ session_id: z.string().min(1), action: z.literal('read') }),
  z.strictObject({ session_id: z.string().min(1), action: z.literal('request'), platform: GatewaySessionParamsSchema.shape.platform.unwrap() }),
  z.strictObject({ session_id: z.string().min(1), action: z.literal('cancel') }),
])
export type SessionHandoffRequest = z.infer<typeof SessionHandoffRequestSchema>
/** TAL-2641: why a chat cannot be handed off now. Clients word each code. */
export const HandoffUnavailableSchema = z.enum(['not_owned', 'unsupported', 'owner_unavailable', 'no_destination'])
/** TAL-2641: the chat's native handoff as the server decides it. Clients render these fields and derive none. */
export const SessionHandoffSchema = z.object({
  session_id: z.string().min(1), profile: z.string().describe('The profile whose owner holds the chat and its handoff record.'),
  available: z.boolean().describe('The chat\'s owner serves handoff and has at least one configured destination.'),
  unavailable_reason: HandoffUnavailableSchema.nullable(),
  destinations: z.array(z.object({ platform: z.string().min(1), label: z.string().min(1) }))
    .describe('Where a request delivers, shown before the user asks: the platform and its configured home channel name.'),
  state: z.enum(['none', 'pending', 'running', 'completed', 'failed', 'unknown'])
    .describe('`pending`: queued for the gateway; `running`: the gateway claimed it; `unknown`: the owner\'s record could not be read.'),
  platform: z.string().nullable().describe('The platform of the latest handoff.'),
  error: z.string().nullable().describe('Why the latest handoff failed, redacted and bounded.'),
  outcome: HandoffOutcomeSchema.nullable().describe('What the owner did with this request or cancel; null on a read.'),
  refusal: HandoffRefusalSchema.nullable(),
  can_request: z.boolean().describe('A request may be sent now.'),
  can_cancel: z.boolean().describe('The handoff is queued and no gateway claimed it, so a cancel can still fail it.'),
})
export type SessionHandoff = z.infer<typeof SessionHandoffSchema>
/** TAL-1319: one owner chat's own level, in `ReasoningStatus` terms. Read from its owner, never from the profile config. */
export const OwnerReasoningSchema = z.object({
  reasoning_effort: z.string().nullable().describe('The level this chat runs now, clamped for its route. Null is the provider default.'),
  supported_efforts: z.array(z.string()).describe('TAL-2506: normalized as `ReasoningStatus.supported_efforts`.'),
  effort_options: z.array(z.string()).describe('TAL-2529: the levels a picker offers, as `ReasoningStatus.effort_options`.'),
  settable_efforts: z.array(z.string()).optional().describe('Levels this owner lets the client select now. An empty list allows no picks. Older servers omit it.'),
  supports_reasoning_effort: z.boolean(), supports_thinking_toggle: z.boolean(),
  actions: z.array(z.enum(['set', 'reset'])).describe('What this client may ask the owner now. Empty while the owner cannot take a change.'),
  deferred: z.object({ effort: z.string().nullable() }).nullable().describe('A pick the owner holds for the end of the running turn; `reasoning_effort` stays the actual level. Null effort is a held reset.'),
})
export type OwnerReasoning = z.infer<typeof OwnerReasoningSchema>
/** The server decides every action. Native paths, principal bindings and transport tickets stay private. */
export const OwnerAttachmentSchema = z.object({
  state: GatewaySessionResultSchema.shape.state, reason: z.string().nullable(),
  can_submit: z.boolean(), can_interrupt: z.boolean(), can_attach: z.boolean(),
  attachment_mimes: z.array(OwnerImageMimeSchema).optional().describe('TAL-1344: the file kinds this chat takes, empty when `can_attach` is false. Pickers offer only these. Absent from older servers, which never attach.'),
  restarting: z.boolean().describe('The owning gateway is restarting once this turn ends; sending waits until it is back.'),
  revision: z.number().int().nullable(), execution_generation: z.number().int().nullable(),
  model_change: ModelChangeSchema.optional(),
  active_admission: GatewayAdmissionSchema.nullable().optional(),
  admissions: z.array(GatewayAdmissionSchema.extend({ actions: z.array(z.enum(['cancel', 'steer', 'edit', 'retry', 'discard'])) })),
  queued_input_count: z.number().int().nonnegative().describe('TAL-1531: how many inputs `admissions` shows, outcome-unknown ones included; every client shows this count. Absent from older servers.'),
  connection: ConnectorOperationViewSchema.nullable().optional().describe("TAL-1317: the owner's open connection operation, restored on attach. Absent outside a session view."),
  reasoning_control: OwnerReasoningSchema.optional().describe('Absent when the owner reports no level (an older owner or server) or outside a session view: the chat offers no picker.'),
  terminal_backend: z.string().min(1).optional().describe("TAL-3118: the session's frozen terminal backend (`local`, `docker`, `ssh`, ...), when reported by the owner. Absent from older owners (v0.23.6, v1.0.0)."),
  approval_mode: GatewayApprovalModeSchema.optional().describe("TAL-3118: the owning profile's live `approvals.mode` (`manual`, `smart`, `off`), when reported by the owner. Absent from older owners (v0.23.6, v1.0.0)."),
})
export type OwnerAttachment = z.infer<typeof OwnerAttachmentSchema>
export type GatewaySnapshot = z.infer<typeof GatewaySnapshotSchema>
export type GatewaySessionResult = z.infer<typeof GatewaySessionResultSchema>
export type GatewaySessionParams = z.infer<typeof GatewaySessionParamsSchema>
