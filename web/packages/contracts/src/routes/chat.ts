import { oc } from '@orpc/contract'
import { z } from 'zod'
import { BackgroundCommandStartResultSchema, ModelChangeSchema, OwnerActionRequestSchema, PathCompletionRequestSchema, PathCompletionsSchema, SideLaunchSchema } from '../gateway-session.js'
import { ChatStartRequestSchema, ChatStartResponseSchema, MessageQueueAddRequestSchema, MessageQueueEditRequestSchema, MessageQueueMoveRequestSchema, MessageQueueRemoveRequestSchema, MessageQueueResponseSchema, MessageQueueTargetSchema, StreamStatusSchema, CancelResponseSchema, SteerIdSchema, SteerResponseSchema, SteerWithdrawRequestSchema, SteerWithdrawResponseSchema, SteerSendNowRequestSchema, SteerSendNowResponseSchema, ApprovalPendingEnvelopeSchema, ApprovalRespondRequestSchema, ApprovalRespondResponseSchema, ClarifyPendingEnvelopeSchema, ClarifyRespondResponseSchema, ClarifyAnswersSchema, GoalResponseSchema, SessionSchema, BackgroundTaskSchema, BackgroundTasksResponseSchema, BackgroundTaskResultSchema, BackgroundDismissRequestSchema, BackgroundDismissResponseSchema, BackgroundStopResponseSchema, BackgroundSteerRequestSchema, BackgroundSteerResponseSchema, DiagramKindSchema } from '../views.js'

/** Agent turns, approvals, clarify prompts, goals, background tasks, and side questions. */

const Json = z.unknown()
const tags = ['chat']

export const ApprovalRespondSchema = z.object({ session_id: z.string().optional(), choice: z.string().optional(), approval_id: z.string().optional(), instruction: z.string().optional().describe('With `deny` and `approval_id`, where `can_deny_with_instruction` is true: reaches the running turn before the deny.'), include: ApprovalRespondRequestSchema.shape.include, yolo: z.boolean().optional(), run_id: z.string().optional(), mirror_token: z.string().optional() }).catchall(Json)
export const ClarifyRespondSchema = z.object({ session_id: z.string().optional(), answers: ClarifyAnswersSchema.optional(), response: z.string().optional(), answer: z.string().optional(), choice: z.string().optional(), clarify_id: z.string().optional(), decline: z.boolean().optional() }).catchall(Json)
/** Legacy blocking chat (`POST /api/chat`): no current client; `result` is the server's own summary, not the Agent result. */
export const ChatSyncRequestSchema = z.object({ session_id: z.string().optional(), message: z.string().optional(), workspace: z.string().nullable().optional(), model: z.string().nullable().optional(), model_provider: z.string().nullable().optional() }).catchall(Json)
export const ChatSyncResponseSchema = z.object({ answer: z.string(), status: z.enum(['done', 'partial']), session: SessionSchema, result: z.object({ final_response: z.string(), completed: z.boolean(), interrupted: z.boolean() }) })
export const GoalRequestSchema = z.object({ session_id: z.string().optional(), args: z.string().optional(), text: z.string().optional(), profile: z.string().optional(), workspace: z.string().optional(), model: z.string().nullable().optional(), model_provider: z.string().nullable().optional(), explicit_model_pick: z.boolean().optional() }).catchall(Json)

export const chatContract = {
  chat: {
    ownerAction: oc.route({ method: 'POST', path: '/api/chat/owner-action', tags, summary: 'A typed, generation-fenced action through the canonical session owner. Retry acknowledges unknown work and returns its text to the draft; it never executes it.' })
      .input(OwnerActionRequestSchema)
      .output(z.object({ ok: z.literal(true), session: SessionSchema, model_change: ModelChangeSchema.optional(), draft: z.string().optional() })),
    pathCompletions: oc.route({ method: 'POST', path: '/api/chat/path-completions', tags, summary: "Complete the path or reference before the caret from a native owner chat's frozen workspace (TAL-1342)." })
      .input(PathCompletionRequestSchema).output(PathCompletionsSchema),
    sync: oc.route({ method: 'POST', path: '/api/chat', tags, summary: 'Legacy blocking turn: runs one turn to its end and answers with the reply.' }).input(ChatSyncRequestSchema).output(ChatSyncResponseSchema),
    start: oc.route({ method: 'POST', path: '/api/chat/start', tags, summary: 'Admit one agent turn and return the stream id for `/api/chat/stream`.', description: 'A worktree chat whose worktree directory is gone is refused with 409 and `condition: worktree_missing`, carrying `worktree_path` and `worktree_restore_command`; the turn never runs in another checkout (TAL-2677).' }).input(ChatStartRequestSchema).output(ChatStartResponseSchema),
    steer: oc.route({ method: 'POST', path: '/api/chat/steer', tags }).input(z.object({ session_id: z.string().optional(), text: z.string().optional(), display_text: z.string().optional(), steer_id: SteerIdSchema }).catchall(Json)).output(SteerResponseSchema),
    steerWithdraw: oc.route({ method: 'POST', path: '/api/chat/steer/withdraw', tags, summary: 'Take a pending steer back (Edit, Cancel) before the Agent takes it.' }).input(SteerWithdrawRequestSchema).output(SteerWithdrawResponseSchema),
    steerSendNow: oc.route({ method: 'POST', path: '/api/chat/steer/send-now', tags, summary: 'Deliver a pending steer now instead of after the running tools.' }).input(SteerSendNowRequestSchema).output(SteerSendNowResponseSchema),
    cancel: oc.route({ method: 'GET', path: '/api/chat/cancel', tags }).input(z.object({ stream_id: z.string().optional() })).output(CancelResponseSchema),
    /** TAL-3609: a chat's queued messages. A change to a message a turn already took answers 409. */
    queue: {
      read: oc.route({ method: 'GET', path: '/api/chat/queue', tags, summary: 'The messages waiting for the chat\'s running turn.' }).input(MessageQueueTargetSchema).output(MessageQueueResponseSchema),
      add: oc.route({ method: 'POST', path: '/api/chat/queue/add', tags, summary: 'Queue a message for when the running turn settles; an idle chat sends it at once.', description: 'A chat a native owner runs keeps no queue here: the message goes to that owner\'s own queue (`owner_attachment.admissions`).' }).input(MessageQueueAddRequestSchema).output(MessageQueueResponseSchema),
      edit: oc.route({ method: 'POST', path: '/api/chat/queue/edit', tags, summary: 'Change a queued message\'s text.' }).input(MessageQueueEditRequestSchema).output(MessageQueueResponseSchema),
      move: oc.route({ method: 'POST', path: '/api/chat/queue/move', tags, summary: 'Move a queued message.' }).input(MessageQueueMoveRequestSchema).output(MessageQueueResponseSchema),
      remove: oc.route({ method: 'POST', path: '/api/chat/queue/remove', tags, summary: 'Remove a queued message and the files uploaded for it.' }).input(MessageQueueRemoveRequestSchema).output(MessageQueueResponseSchema),
      retry: oc.route({ method: 'POST', path: '/api/chat/queue/retry', tags, summary: 'Send the next message again after a refusal.' }).input(MessageQueueTargetSchema).output(MessageQueueResponseSchema),
    },
    streamStatus: oc.route({ method: 'GET', path: '/api/chat/stream/status', tags }).input(z.object({ stream_id: z.string().optional() })).output(StreamStatusSchema),
  },
  approval: {
    pending: oc.route({ method: 'GET', path: '/api/approval/pending', tags: ['approval'] }).input(z.object({ session_id: z.string().optional() })).output(ApprovalPendingEnvelopeSchema),
    respond: oc.route({ method: 'POST', path: '/api/approval/respond', tags: ['approval'] }).input(ApprovalRespondSchema).output(ApprovalRespondResponseSchema),
  },
  clarify: {
    pending: oc.route({ method: 'GET', path: '/api/clarify/pending', tags: ['approval'] }).input(z.object({ session_id: z.string().optional() })).output(ClarifyPendingEnvelopeSchema),
    respond: oc.route({ method: 'POST', path: '/api/clarify/respond', tags: ['approval'] }).input(ClarifyRespondSchema).output(ClarifyRespondResponseSchema),
  },
  goal: oc.route({ method: 'POST', path: '/api/goal', tags }).input(GoalRequestSchema).output(GoalResponseSchema),
  background: {
    start: oc.route({ method: 'POST', path: '/api/background', tags }).input(z.object({ session_id: z.string().optional(), prompt: z.string().optional() }).catchall(Json)).output(BackgroundCommandStartResultSchema),
    /** `kind` narrows the list to one kind (TAL-373: the Agents page lists delegations only). */
    tasks: oc.route({ method: 'GET', path: '/api/background/tasks', tags, summary: 'The background work a session owns: delegations, notified processes and /background tasks (TAL-372).' }).input(z.object({ session_id: z.string(), kind: BackgroundTaskSchema.shape.kind.optional() })).output(BackgroundTasksResponseSchema),
    result: oc.route({ method: 'GET', path: '/api/background/result', tags }).input(z.object({ session_id: z.string(), task_id: z.string() })).output(BackgroundTaskResultSchema),
    stop: oc.route({ method: 'POST', path: '/api/background/stop', tags }).input(BackgroundDismissRequestSchema).output(BackgroundStopResponseSchema),
    steer: oc.route({ method: 'POST', path: '/api/background/steer', tags, summary: 'Send a steering message to one native-owner subagent that offers `can_steer` (TAL-1336).' }).input(BackgroundSteerRequestSchema).output(BackgroundSteerResponseSchema),
    dismiss: oc.route({ method: 'POST', path: '/api/background/dismiss', tags }).input(BackgroundDismissRequestSchema).output(BackgroundDismissResponseSchema),
    ack: oc.route({ method: 'POST', path: '/api/bg-task-complete-ack', tags }).input(z.object({ session_id: z.string().optional(), task_id: z.string().optional(), process_id: z.string().optional() }).catchall(Json)).output(z.object({ ok: z.literal(true), session_id: z.string(), task_id: z.string(), noop: z.literal(true) })),
  },
  renderDiagram: oc.route({ method: 'POST', path: '/api/render/diagram', tags: ['render'], summary: 'Prepare SVG or render Mermaid as a standalone image. Omitted kind uses Mermaid. Return an error when the source cannot be rendered.' })
    .input(z.object({ source: z.string().max(100_000), kind: DiagramKindSchema.optional() }))
    .output(z.union([z.object({ svg: z.string() }), z.object({ error: z.string() })])),
  btw: oc.route({ method: 'POST', path: '/api/btw', tags, summary: 'Side question outside the parent transcript, on its native owner or in a hidden Web session.' }).input(z.object({ session_id: z.string().optional(), question: z.string().optional() }).catchall(Json)).output(z.object({ stream_id: z.string(), session_id: z.string(), parent_session_id: z.string(), task_id: z.string().optional(), launch: SideLaunchSchema.optional() })),
}
