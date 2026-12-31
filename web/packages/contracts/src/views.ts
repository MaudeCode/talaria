import { ContextWindowSourceSchema, PromptCacheStatusFields } from './context-detail.js'
import { DelegationSettingsSchema } from './delegation.js'
import { PlanGaugeSchema, PlanUsageSchema, ModelAllowanceSchema, ModelSectionsSchema } from './plan-usage.js'
import { McpCostPolicySchema } from './mcp-cost-policy.js'
import { McpEventsSchema } from './mcp-events.js'
import { McpToolFilterSchema } from './mcp-package.js'
import { McpParallelCallsSchema } from './mcp-parallel-calls.js'
import { ScreenViewSchema } from './screen.js'
/**
 * Pinned response shapes shared by every consumer (formerly the frontend's
 * hand-written `src/contracts/*` schemas). Known fields are typed; every
 * object keeps a catchall because sidecar rows carry operator-defined extras
 * that must survive a round trip (documented passthrough).
 */
import { z } from 'zod'
import { OutboundDraftRefSchema } from './outbound-drafts.js'
import { DecisionReviewRefSchema } from './decisions.js'
import { ProposalRefSchema } from './proposals.js'
import { ShowBlockRefSchema } from './show.js'
import { TerminalRefSchema } from './terminal.js'
import { DiffLineSchema } from './diff-line.js'
import { DisplayMediaSchema, FilePreviewKindSchema } from './display-media.js'
import { ProviderPhaseSchema, RateLimitWaitSchema } from './run-status.js'
import { AgentRefreshConfirmationSchema, AgentUpdateChannelSchema, AgentUpdateOperationSchema, CronRunNowRefusalSchema, KanbanTaskAgeSchema, RecoveryFailureReasonSchema } from './sidecar-shared.js'
export { AgentUpdateChannelInputSchema, AgentUpdateChannelSchema, normalizeAgentChannel, parseAgentChannelInput, type AgentUpdateChannel, type AgentUpdateChannelInput } from './sidecar-shared.js'
import { SpeedTierSchema } from './speed.js'
import { TranscribeResultSchema } from './transcribe-stream.js'
import { ExecutionModeSchema, OwnerAttachmentSchema, MessageReactionViewSchema, SideLaunchStateSchema } from './gateway-session.js'
import { NousAccountSchema, KanbanInspectionNodeSchema, KanbanInspectionSnapshotSchema, CanonicalBotChatSchema, GatewayModeSchema, PluginDisabledReasonSchema, PluginOAuthClientSchema, PluginSettingFieldSchema, SkillCatalogIdentitySchema, SkillSourceSchema } from './sidecar-shared.js'

export { SpeedTierSchema } from './speed.js'

const Json = z.unknown()
export const NullableString = z.string().nullable()
export const NullableNumber = z.number().nullable()
/** Unix seconds as the server emits them (float). */
export const UnixSeconds = z.number()

// ── sessions ─────────────────────────────────────────────────────────────

export const SessionIdSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/, 'invalid session id')
export type SessionId = z.infer<typeof SessionIdSchema>

export const AttachmentSchema = z.looseObject({
  download_url: z.string().regex(/^(?:\/api\/groups\/file\?|\.\/api\/media\?)/).optional().describe('Where clients load the attachment: a group file, or (TAL-2682) the session media URL of a photo the Agent\'s image notes name on a user row.'),
  filename: z.string().optional(), name: z.string().optional(), path: z.string().optional(), size: z.number().optional(), mime: z.string().optional(), is_image: z.boolean().optional(), rollback_token: z.string().optional(),
  kind: DisplayMediaSchema.shape.kind.optional().describe('TAL-2507: the server\'s display kind for this attachment, from its `is_image`, mime or name. Stamped on every session message, pending and upload attachment; clients render it and never classify names or mimes. Writes omit it.'),
})
export type Attachment = z.infer<typeof AttachmentSchema>

/**
 * TAL-3609: one message waiting for its chat's running turn. The server sends it, once, when the turn settles; `request_id`
 * is the one its turn is admitted under. `interrupt`: it was placed ahead of ordinary messages.
 */
export const QueuedMessageSchema = z.object({
  id: z.string().min(1).max(128).describe('Names the message in edit, move and remove.'),
  request_id: z.uuid(), text: z.string(), attachments: z.array(AttachmentSchema), interrupt: z.boolean(),
})
export type QueuedMessage = z.infer<typeof QueuedMessageSchema>
export const MessageQueueSchema = z.object({
  revision: z.number().int().nonnegative().describe('Rises with every change to the queue; of two copies of one chat\'s queue, the higher is the newer.'),
  entries: z.array(QueuedMessageSchema).describe('The messages no turn has taken, next first.'),
  refused: z.object({ entry_id: z.string(), reason: z.string() }).nullable().describe('Why the server could not send the next message. The queue then waits for its next change, `/api/chat/queue/retry`, or the next turn to settle.'),
})
export type MessageQueue = z.infer<typeof MessageQueueSchema>
export const MessageQueueResponseSchema = z.object({ session_id: SessionIdSchema, queue: MessageQueueSchema })
export type MessageQueueResponse = z.infer<typeof MessageQueueResponseSchema>
const QueueTarget = z.object({ session_id: SessionIdSchema })
const QueueEntryTarget = QueueTarget.extend({ id: QueuedMessageSchema.shape.id })
export const MessageQueueAddRequestSchema = QueueTarget.extend({
  request_id: z.uuid().describe('The message\'s own id, new for every message and reused for every retry of the add. The server queues or sends it once.'),
  text: z.string(), attachments: z.array(AttachmentSchema).optional(),
  interrupt: z.boolean().optional().describe('Place it after the interrupts already waiting and ahead of every other message.'),
  connect_card: z.boolean().optional().describe('As on `/api/chat/start`.'), skill_secret: z.boolean().optional().describe('As on `/api/chat/start`.'),
})
export type MessageQueueAddRequest = z.infer<typeof MessageQueueAddRequestSchema>
export const MessageQueueEditRequestSchema = QueueEntryTarget.extend({ text: z.string() })
export type MessageQueueEditRequest = z.infer<typeof MessageQueueEditRequestSchema>
export const MessageQueueMoveRequestSchema = QueueEntryTarget.extend({ before_id: QueuedMessageSchema.shape.id.nullable().describe('The message it goes in front of; null moves it to the end.') })
export type MessageQueueMoveRequest = z.infer<typeof MessageQueueMoveRequestSchema>
export const MessageQueueRemoveRequestSchema = QueueEntryTarget
export type MessageQueueRemoveRequest = z.infer<typeof MessageQueueRemoveRequestSchema>
export const MessageQueueTargetSchema = QueueTarget

/**
 * The server's display class for a tool call: clients map it to an icon and localized verb, and never classify names themselves.
 * TAL-2325: `image`, `audio` and `video` generate that medium; `image_analysis` and `video_analysis` describe one (an image
 * or video icon with an "Analyzing" verb).
 * TAL-2326: `session` searches past chats (`session_search`), `schedule` manages scheduled jobs (`cronjob_manage`),
 * `connection` manages connected apps (`manage_connections`) and `question` asks the user (`clarify`).
 * TAL-2327: `kanban` reads or changes Kanban tasks (every `kanban_*` tool); its `ToolVerb` picks the verb.
 * TAL-993: `todo` updates the run's to-do list (the Agent's `todo_list`, and its legacy `todo`).
 * TAL-2328: `browser` drives the agent's browser (`browser_exec`, `browser_cdp`, `browser_dialog`, `browser_vault`) and
 * `computer` the desktop (`computer_use`); a `ToolVerb` picks the verb of each.
 * TAL-2330: `mcp` runs an MCP server's tool (`mcp__<server>__<tool>`) and `connector` a hosted connector's
 * (`connectors__<app>__<tool>`); each names its app in `app` and its action in `target`.
 */
export const ToolKindSchema = z.enum(['shell', 'read', 'list', 'search', 'web', 'write', 'skill', 'memory', 'delegate', 'talaria', 'image', 'audio', 'video', 'image_analysis', 'video_analysis', 'session', 'schedule', 'connection', 'question', 'kanban', 'todo', 'browser', 'computer', 'mcp', 'connector', 'unknown'])
export type ToolKind = z.infer<typeof ToolKindSchema>
/**
 * TAL-2327: what a call of a kind whose tools act differently (`kanban`) does, which picks the verb clients show for it in
 * place of the kind's own: `create`d, `view`ed, `list`ed, `update`d, `complete`d, `block`ed or `comment`ed on.
 * TAL-2328: a `browser` call `run`s code, `send`s a command, `answer`s a dialog, `fill`s a login or `list`s saved logins; a
 * `computer` call `capture`s the screen, `click`s or `type`s. A browser or computer call with none reads as its kind's own.
 */
export const ToolVerbSchema = z.enum(['create', 'view', 'list', 'update', 'complete', 'block', 'comment', 'run', 'send', 'answer', 'fill', 'capture', 'click', 'type'])
export type ToolVerb = z.infer<typeof ToolVerbSchema>
/**
 * TAL-2317: the tools the sidecar's `talaria` and `harness` toolsets register, which the server shows as kind `talaria`.
 * `contracts/fixtures/talaria-tool-names.json` carries the same list for the sidecar test that pins it to the registry.
 */
export const TALARIA_TOOL_NAMES = [
  'session_list', 'queue_list', 'queue_send_now', 'queue_withdraw', 'session_new', 'session_send', 'session_wait', 'session_interrupt',
  'session_branch', 'session_update', 'session_handoff', 'session_compress', 'background_list', 'pending_list', 'clarify_respond',
  'approval_respond', 'project_list', 'project_create', 'project_rename', 'workspace_list', 'workspace_add', 'workspace_rename',
  'profile_list', 'goal_get', 'goal_set',
  'decision_review_put', 'decision_review_read', 'decision_review_record', 'propose', 'proposal_read', 'show', 'request_secret', 'notify',
  'background_start', 'deliver', 'terminal_open', 'terminal_read', 'report_issue', 'usage_read',
] as const
/**
 * TAL-2322: how the server shows each tool a supported Hermes Agent registers: its `kind` (the icon and verb clients map)
 * and its result `presentation`. A listed tool takes both from here; any other name (MCP, connector, plugin) keeps the
 * name-token rules and the generic result parser, and Talaria's own tools stay in `TALARIA_TOOL_NAMES`.
 * `terminal` shows a result's output streams, error and exit code; `diff` its file edit; `clarify` asks through the question
 * dialog while it runs and, answered, shows its questions and answers as `rows` (TAL-2326); `todo` and `delegate` show in
 * the session's todo list and subagent rows; `file_excerpt` and `matches` (TAL-2323), `links` and `pages` (TAL-2324),
 * `media` and `analysis` (TAL-2325) and `rows` (TAL-2326) show the result's `ToolResultView` section of that name; `generic`
 * reads the result's text, else its key/value fields (TAL-2318). `npm run fixtures` writes it to
 * `contracts/fixtures/tool-presentations.json`, which a sidecar test checks against the Agent's tool registry: a tool an
 * Agent release adds joins here as `generic` until its own view ships. TAL-2327: `verb`, where set, ships on each call.
 * TAL-2328: `code` (`browser_exec`) shows the code its call ran as a `file_excerpt` without a path, then its terminal
 * sections and the screenshot it saved as `media`; a `rows` tool's screenshot (`computer_use`) shows as `media` too.
 */
export const ToolPresentationSchema = z.enum(['terminal', 'diff', 'todo', 'delegate', 'clarify', 'file_excerpt', 'matches', 'links', 'pages', 'media', 'analysis', 'rows', 'code', 'generic'])
export type ToolPresentation = z.infer<typeof ToolPresentationSchema>
export const ToolPresentationEntrySchema = z.object({ kind: ToolKindSchema, presentation: ToolPresentationSchema, verb: ToolVerbSchema.optional() })
export type ToolPresentationEntry = z.infer<typeof ToolPresentationEntrySchema>
export const TOOL_PRESENTATIONS: Readonly<Record<string, ToolPresentationEntry>> = {
  a2a_call: { kind: 'unknown', presentation: 'generic' },
  a2a_discover: { kind: 'unknown', presentation: 'generic' },
  a2a_history: { kind: 'unknown', presentation: 'generic' },
  a2a_list: { kind: 'list', presentation: 'generic' },
  a2a_orchestrate: { kind: 'unknown', presentation: 'generic' },
  annotate_preview: { kind: 'unknown', presentation: 'generic' },
  browser_cdp: { kind: 'browser', presentation: 'rows', verb: 'send' },
  browser_dialog: { kind: 'browser', presentation: 'rows', verb: 'answer' },
  browser_exec: { kind: 'browser', presentation: 'code', verb: 'run' },
  browser_vault: { kind: 'browser', presentation: 'rows' },
  clarify: { kind: 'question', presentation: 'clarify' },
  close_terminal: { kind: 'shell', presentation: 'generic' },
  computer_use: { kind: 'computer', presentation: 'rows' },
  cronjob_manage: { kind: 'schedule', presentation: 'rows' },
  delegate_task: { kind: 'delegate', presentation: 'delegate' },
  desktop_preview: { kind: 'unknown', presentation: 'generic' },
  desktop_project: { kind: 'unknown', presentation: 'generic' },
  discord: { kind: 'unknown', presentation: 'generic' },
  discord_admin: { kind: 'unknown', presentation: 'generic' },
  drive_preview: { kind: 'unknown', presentation: 'generic' },
  execute_code: { kind: 'shell', presentation: 'terminal' },
  feishu_doc_read: { kind: 'read', presentation: 'generic' },
  feishu_drive_add_comment: { kind: 'unknown', presentation: 'generic' },
  feishu_drive_list_comment_replies: { kind: 'list', presentation: 'generic' },
  feishu_drive_list_comments: { kind: 'list', presentation: 'generic' },
  feishu_drive_reply_comment: { kind: 'unknown', presentation: 'generic' },
  focus_pane: { kind: 'unknown', presentation: 'generic' },
  gui_tour: { kind: 'unknown', presentation: 'generic' },
  image_generate: { kind: 'image', presentation: 'media' },
  kanban_attach: { kind: 'kanban', presentation: 'rows', verb: 'update' },
  kanban_attach_url: { kind: 'kanban', presentation: 'rows', verb: 'update' },
  kanban_attachments: { kind: 'kanban', presentation: 'rows', verb: 'view' },
  kanban_block: { kind: 'kanban', presentation: 'rows', verb: 'block' },
  kanban_comment: { kind: 'kanban', presentation: 'rows', verb: 'comment' },
  kanban_complete: { kind: 'kanban', presentation: 'rows', verb: 'complete' },
  kanban_create: { kind: 'kanban', presentation: 'rows', verb: 'create' },
  kanban_heartbeat: { kind: 'kanban', presentation: 'rows', verb: 'update' },
  kanban_link: { kind: 'kanban', presentation: 'rows', verb: 'update' },
  kanban_list: { kind: 'kanban', presentation: 'rows', verb: 'list' },
  kanban_request_changes: { kind: 'kanban', presentation: 'rows', verb: 'update' },
  kanban_request_review: { kind: 'kanban', presentation: 'rows', verb: 'update' },
  kanban_schedule: { kind: 'kanban', presentation: 'rows', verb: 'update' },
  kanban_show: { kind: 'kanban', presentation: 'rows', verb: 'view' },
  kanban_unblock: { kind: 'kanban', presentation: 'rows', verb: 'update' },
  manage_catalog: { kind: 'unknown', presentation: 'generic' },
  manage_connections: { kind: 'connection', presentation: 'rows' },
  memory: { kind: 'memory', presentation: 'rows' },
  patch: { kind: 'write', presentation: 'diff' },
  process_manage: { kind: 'shell', presentation: 'terminal' },
  react_to_message: { kind: 'unknown', presentation: 'generic' },
  read_file: { kind: 'read', presentation: 'file_excerpt' },
  read_terminal: { kind: 'shell', presentation: 'generic' },
  read_window_below: { kind: 'read', presentation: 'generic' },
  search_files: { kind: 'search', presentation: 'matches' },
  session_search: { kind: 'session', presentation: 'rows' },
  set_theme: { kind: 'unknown', presentation: 'generic' },
  setup_beat: { kind: 'unknown', presentation: 'generic' },
  show_tip: { kind: 'unknown', presentation: 'generic' },
  skill_manage: { kind: 'skill', presentation: 'rows' },
  skill_view: { kind: 'skill', presentation: 'rows' },
  skills_list: { kind: 'skill', presentation: 'rows' },
  terminal: { kind: 'shell', presentation: 'terminal' },
  text_to_speech: { kind: 'audio', presentation: 'media' },
  todo_list: { kind: 'todo', presentation: 'todo' },
  video_analyze: { kind: 'video_analysis', presentation: 'analysis' },
  video_generate: { kind: 'video', presentation: 'media' },
  vision_analyze: { kind: 'image_analysis', presentation: 'analysis' },
  web_extract: { kind: 'web', presentation: 'pages' },
  web_search: { kind: 'web', presentation: 'links' },
  write_file: { kind: 'write', presentation: 'diff' },
  x_search: { kind: 'search', presentation: 'links' },
  xai_video_edit: { kind: 'video', presentation: 'media' },
  xai_video_extend: { kind: 'video', presentation: 'media' },
}
export { DiffLineSchema } from './diff-line.js'
/**
 * TAL-604: one hunk of a unified diff: its `@@` `header`, the first old and new line numbers, the last new line it covers
 * (`new_end`, at least `new_start`), its added and removed line counts, and its lines. A diff without `@@` headers yields
 * one hunk per file with an empty `header` and null numbers.
 */
export const DiffHunkSchema = z.object({
  header: z.string(), old_start: z.number().int().nullable(), new_start: z.number().int().nullable(), new_end: z.number().int().nullable(),
  additions: z.number().int(), deletions: z.number().int(), lines: z.array(DiffLineSchema),
})
export type DiffHunk = z.infer<typeof DiffHunkSchema>
/**
 * TAL-448: a completed file-edit call's change, from its result's unified diff: `added` / `removed` count the whole diff's
 * lines (file headers excluded); `diff` is the redacted diff, capped at 400 lines, with `truncated` when cut, and `hunks`
 * that diff parsed (TAL-604). Absent on a call whose result has no diff.
 */
export const ToolEditDiffSchema = z.object({ added: z.number().int(), removed: z.number().int(), diff: z.string(), truncated: z.boolean(), hunks: z.array(DiffHunkSchema) })
export type ToolEditDiff = z.infer<typeof ToolEditDiffSchema>
/** The latest server-normalized MCP update; never stored with the transcript. */
export const ToolProgressSchema = z.object({ percent: z.number().min(0).max(100).nullable(), message: z.string().nullable() })
export type ToolProgress = z.infer<typeof ToolProgressSchema>
export const ToolApprovalOutcomeSchema = z.enum(['allowed', 'denied'])
export type ToolApprovalOutcome = z.infer<typeof ToolApprovalOutcomeSchema>
/** TAL-1169: the session whose agent answered another session's approval, and that session's title as the server names it. */
export const ApprovalAnswererSchema = z.object({ session_id: z.string(), title: z.string() })
export type ApprovalAnswerer = z.infer<typeof ApprovalAnswererSchema>
export const ApprovalAnsweredBySchema = ApprovalAnswererSchema.extend({ outcome: ToolApprovalOutcomeSchema })
export type ApprovalAnsweredBy = z.infer<typeof ApprovalAnsweredBySchema>
/**
 * TAL-2318: one top-level key of a tool call's arguments or JSON-object result, as the server renders it: a scalar inline, a
 * nested object as indented `key: value` lines, a list as `- item` lines, escaped line breaks undone. `multiline` is whether
 * `value` holds a line break.
 */
export const ToolFieldSchema = z.object({ key: z.string(), value: z.string(), multiline: z.boolean() })
export type ToolField = z.infer<typeof ToolFieldSchema>

/** Shared tool display fields. Progress is ephemeral, absent on older servers and null after completion. */
/** TAL-2330: the app an `mcp` or `connector` call runs in: its title as the Agent names it and, for a connector, its catalog logo. */
export const ToolAppSchema = z.object({ name: z.string(), logo_url: z.string().nullable() })
export type ToolApp = z.infer<typeof ToolAppSchema>
export const ToolDisplayFields = {
  args_fields: z.array(ToolFieldSchema).optional().describe('TAL-2318: the call\'s redacted arguments, one row per top-level key in the order the call sent them, each value capped. Absent when the arguments are not an object, and on an older server.'),
  progress: ToolProgressSchema.nullable().optional(), kind: ToolKindSchema.optional(), target: z.string().optional(), edit_diff: ToolEditDiffSchema.optional(),
  verb: ToolVerbSchema.optional().describe('TAL-2327: what a `kanban` call does, the verb clients show in place of its kind\'s own. TAL-2328: likewise a `browser` or `computer` call\'s, from its tool or its `action`. Absent for every other call.'),
  app: ToolAppSchema.optional().describe('TAL-2330: an `mcp` or `connector` call\'s app; clients show "<app.name> · <target>" and a connector\'s `logo_url` in place of its kind\'s icon. Absent for every other call.'),
  focus_path: NullableString.optional().describe('TAL-1458: a read or write call\'s file as a workspace-relative path, the file a companion page shows. TAL-1537: an absolute or `~/` path inside the session workspace counts, as its remainder under the workspace root. Absent for any other call, the workspace root itself, or a path outside the workspace.'),
  shows_card: z.literal(true).optional().describe('TAL-1968: the call puts a card in the transcript that the user must see (`show`, `propose`, `draft_card`); a client keeps it out of a folded run of tool calls. TAL-2027: an answered question (`clarify`) is one, whose `result_view.rows` clients show under its row without opening it. Absent for any other call.'),
  hidden: z.literal(true).optional().describe('TAL-2331: a `tool_search` or `tool_describe` call that did not fail, while the `show_tool_lookups` setting is off; clients leave it out of the transcript and its tool group. A failed lookup\'s completion omits it, which shows the call again. Absent for any other call.'),
  opens_raw: z.literal(true).optional().describe('TAL-2341: the `formatted_tool_results` setting is off, so the open row starts in its raw view (`raw_args`, `raw_result`); its raw toggle still switches. Absent while the setting is on.'),
  media_in_details: z.literal(true).optional().describe('TAL-2341: the `inline_tool_media` setting is off, so clients show `result_view.media` only inside the open row, and a media call is not a `shows_card` call. Absent while the setting is on.'),
  activity_unnamed: z.literal(true).optional().describe('TAL-2341: the `live_activity_current_tool` setting is off, so a Live Activity counts this call without naming it. Absent while the setting is on.'),
  raw_args: z.string().optional().describe('TAL-2338: the call\'s arguments as its row\'s raw view shows and copies them: redacted, as indented JSON when they are an object or list, else their text. A scene row\'s are the whole arguments; a live frame\'s the sidecar\'s bounded copy (a start frame\'s its display snapshot). Absent when empty, on a call outside a scene row or live frame, and on an older server; a frame without it keeps its start frame\'s.'),
  raw_result: z.string().optional().describe('TAL-2338: the call\'s result as its row\'s raw view shows and copies it, built like `raw_args`: a scene row\'s from its `result` text (clipped with it, `result_truncated`, when `GET /api/session/tool-result` has it whole), a live completion\'s from the sidecar\'s bounded result. Absent before the call completes, when empty, and on an older server.'),
  approval_answered_by: ApprovalAnsweredBySchema.optional().describe('TAL-1169: another session\'s agent answered the approval that held this call (`talaria.agent_approvals`): that session, its title, and whether the command was allowed or denied. Absent when the user answered or nothing asked.'),
}

const FocusPathField = z.string().optional().describe('TAL-2323: `path` as a workspace-relative file inside the session workspace (the TAL-1458 rule), which a client opens in the workspace browser. Absent for a path outside the workspace.')
/** TAL-2323: one line a `read_file` result returned: its line number in the file and its text, without the Agent's `N|` gutter. */
export const FileExcerptLineSchema = z.object({ n: z.number().int(), text: z.string() })
export type FileExcerptLine = z.infer<typeof FileExcerptLineSchema>
/**
 * TAL-2323: a `read_file` result: the file the call named (`path`, as the call wrote it), the lines it returned with their
 * real numbers from `start_line`, the file's `total_lines`, and whether the Agent stopped early (`truncated`), with the line
 * a further read continues from (`next_offset`). `language` is the highlight grammar a client's highlighter resolves: the
 * path's extension, null for an extracted document or a path without one.
 */
export const FileExcerptSchema = z.object({ path: z.string(), focus_path: FocusPathField, language: z.string().nullable(), start_line: z.number().int(), lines: z.array(FileExcerptLineSchema), total_lines: z.number().int().nullable(), truncated: z.boolean(), next_offset: z.number().int().optional(), wrapped_at: z.number().int().positive().optional().describe('TAL-2686: the width a read of a pruned tool-result archive wrapped its long lines at (the Agent\'s `long_lines_wrapped_at`), so each line number counts a wrapped line, not a line of the file. Absent for an unwrapped read and on an older server or Agent.') })
export type FileExcerpt = z.infer<typeof FileExcerptSchema>
/** TAL-2323: one matching line of a `search_files` result. */
export const SearchMatchSchema = z.object({ line: z.number().int(), text: z.string() })
export type SearchMatch = z.infer<typeof SearchMatchSchema>
/** TAL-2323: one file of a `search_files` result, as the Agent printed its path: its matching lines, or its match `count` for a count search; a file search lists the file with neither. */
export const SearchMatchFileSchema = z.object({ path: z.string(), focus_path: FocusPathField, count: z.number().int().optional(), matches: z.array(SearchMatchSchema) })
export type SearchMatchFile = z.infer<typeof SearchMatchFileSchema>
/** TAL-2323: a `search_files` result grouped by file, in the Agent's order: `total` as it counted, and whether it stopped at its limit (`truncated`). */
export const SearchMatchesSchema = z.object({ total: z.number().int(), truncated: z.boolean(), files: z.array(SearchMatchFileSchema) })
export type SearchMatches = z.infer<typeof SearchMatchesSchema>
/** TAL-2324: one link a `web_search` result listed or an `x_search` answer cited: its title (the URL when the Agent gave none), the host it opens (`domain`, without `www.`) and the search's one-line description. `url` is always http(s). */
export const ResultLinkSchema = z.object({ title: z.string(), url: z.string(), domain: z.string(), snippet: z.string().optional() })
export type ResultLink = z.infer<typeof ResultLinkSchema>
/** TAL-2324: a `web_search` result's links in the Agent's order, or an `x_search` result's Markdown `answer` above the links it cited. */
export const ResultLinksSchema = z.object({ answer: z.string().optional(), items: z.array(ResultLinkSchema) })
export type ResultLinks = z.infer<typeof ResultLinksSchema>
/** TAL-2324: one page a `web_extract` result read: its title, host and the start of its Markdown (`excerpt`), or the `error` that page failed with. `url` is http(s), empty for a URL the Agent refused as invalid, which shows as text. */
export const ResultPageSchema = z.object({ url: z.string(), domain: z.string(), title: z.string(), excerpt: z.string(), error: z.string().optional() })
export type ResultPage = z.infer<typeof ResultPageSchema>
/**
 * TAL-2326: where a result row opens in the client: a Talaria `session` (`id` its session id), the scheduled jobs page
 * (`crons`, `id` the job), connected apps (`connectors`) or a `skill` (`id` its name). TAL-2327: a Kanban task
 * (`kanban_task`, `id` the task, on `board`). TAL-1171: a session on another `profile` opens after switching to it; a
 * `crons` link always names its job, and a row whose result named no target has no link.
 */
export const ToolRowLinkSchema = z.object({
  kind: z.enum(['session', 'crons', 'connectors', 'skill', 'kanban_task']), id: z.string().optional(),
  /** TAL-2327: a `kanban_task`'s board slug, absent for the current board. */ board: z.string().optional(),
  profile: z.string().optional().describe('TAL-1171: the profile a `session` belongs to when the call searched another profile; clients switch to it before opening the chat. Absent for the chat\'s own profile, and on an older server.'),
})
export type ToolRowLink = z.infer<typeof ToolRowLinkSchema>
/** TAL-2326: one row of a result: its label, a muted `detail` line, a status dot (`pending` waits for approval) and where it opens. */
export const ToolRowSchema = z.object({ label: z.string(), detail: z.string().optional(), status: z.enum(['ok', 'warn', 'error', 'pending']).optional(), link: ToolRowLinkSchema.optional() })
export type ToolRow = z.infer<typeof ToolRowSchema>
/**
 * TAL-2326: a memory, skill, session search, scheduled job, connection or clarify result as a titled list of rows, and a
 * viewed skill's `markdown` under them.
 */
export const ToolRowsSchema = z.object({ title: z.string().optional(), rows: z.array(ToolRowSchema), markdown: z.string().optional() })
export type ToolRows = z.infer<typeof ToolRowsSchema>

/**
 * TAL-2335: what a finished call did, when that tells the user something, as a collapsed row shows it after its label. The
 * server decides which call gets one; clients only word `key` (with `count` or `value`) in each locale.
 * - `sent`, `created`, `approved`, `denied`, `goal_set`: a Talaria tool that acted.
 * - `memory_added`, `memory_updated`, `memory_removed` (`count` entries), `skill_created`, `skill_updated`, `removed`, and
 *   `pending_approval` for a write staged, or a scheduled job proposed, until the user approves it.
 * - `job_created` (`value` the next run, ISO 8601, when known), `paused`, `resumed`, `removed`, `ran_now`: a scheduled job.
 * - `moved_to` (`value` the status's name), `blocked`, `completed`, `commented`: a Kanban task.
 * - `connected` (`value` the apps), `needs_sign_in`: a connection.
 * - `answered` (`value` the answer's first line), `skipped`: a question.
 * - `no_matches`, `no_results`: a search that found nothing.
 * - `exit` (`count` the exit code): a command that exited non-zero; `failed` (`value` the error's first line): any other failure.
 * `tone` is `error` for `exit` and `failed`, `attention` while it waits on the user, else `neutral`. Never a size or a count
 * of results, lines or seconds.
 */
export const ToolOutcomeKeySchema = z.enum([
  'sent', 'approved', 'denied', 'goal_set', 'created', 'memory_added', 'memory_updated', 'memory_removed', 'skill_created', 'skill_updated',
  'pending_approval', 'job_created', 'paused', 'resumed', 'removed', 'ran_now', 'moved_to', 'blocked', 'completed', 'commented',
  'connected', 'needs_sign_in', 'answered', 'skipped', 'no_matches', 'no_results', 'exit', 'failed',
])
export type ToolOutcomeKey = z.infer<typeof ToolOutcomeKeySchema>
export const ToolOutcomeSchema = z.object({ key: ToolOutcomeKeySchema, tone: z.enum(['neutral', 'error', 'attention']), count: z.number().int().optional(), value: z.string().optional() })
export type ToolOutcome = z.infer<typeof ToolOutcomeSchema>

/** TAL-2336: the longest `target`, app name or outcome value a Live Activity shows, in UTF-16 code units as Relay counts them. */
export const ACTIVITY_TOOL_MAX = 64
const ActivityText = z.string().max(ACTIVITY_TOOL_MAX)
/**
 * TAL-2336: the call a Live Activity, its Dynamic Island and a push alert name: the run's latest running call, else its last
 * finished one, with the display fields its transcript row carries (redacted, each string capped at `ACTIVITY_TOOL_MAX`).
 * `done` picks the label's tense and `failed` (the call's `is_error`, absent when it did not fail) its failure wording. A call an approval holds carries the `pending_approval` outcome (`attention`). Sent to
 * Relay as `currentTool` on a live row; absent before the run's first call, on a finished row, and from an older server.
 */
export const ActivityToolSchema = z.object({
  kind: ToolKindSchema, target: ActivityText, done: z.boolean(), failed: z.literal(true).optional(), verb: ToolVerbSchema.optional(),
  app: z.object({ name: ActivityText }).optional(),
  outcome: ToolOutcomeSchema.extend({ value: ActivityText.optional() }).optional(),
})
export type ActivityTool = z.infer<typeof ActivityToolSchema>

/**
 * Server-selected precedence: compression, rate-limit wait, prompt reading, working. Null ends the run status. TAL-2337: while
 * the run works and a call runs, `current_tool` names it as its transcript row does (the one an approval holds carries the
 * `pending_approval` outcome); absent between calls and from an older server, which keep "Working". TAL-3601: `recovering` is a
 * run that lost its server, until its saved output can be put in the chat; clients without a label for it show the run as working.
 */
export const RunStatusSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('compressing') }),
  z.object({ phase: z.literal('rate_limit_wait'), wait: RateLimitWaitSchema }),
  ...ProviderPhaseSchema.options,
  z.object({ phase: z.literal('working'), current_tool: ActivityToolSchema.optional() }),
  z.object({ phase: z.literal('recovering') }),
])
export type RunStatus = z.infer<typeof RunStatusSchema>

/**
 * TAL-315: a tool result's display sections, decided by the server's one rule for live, replayed and persisted results
 * alike. Clients show `stdout`, `stderr`, a labelled `error` and a labelled `exit_code` (sent only when worth showing), or
 * `text`, in that order, then `approval_note` (TAL-1910: the Agent's note on why a flagged command ran), and never parse
 * result text. Each string is capped server-side; a client without the field shows `preview`.
 */
export const ToolResultViewSchema = z.object({ outbound_draft: OutboundDraftRefSchema.optional(), /** TAL-1963: the review a `decision_review_put` result made or revised, as it stood then; the card follows `decision_review` events. */ decision_review: DecisionReviewRefSchema.optional(), /** TAL-1967: the proposal a `propose` result made; the card follows `proposal` events. */ proposal: ProposalRefSchema.optional(), /** TAL-1968: the block a `show` result stored; the card loads it from `/api/show/{block_id}`. */ block: ShowBlockRefSchema.optional(), /** TAL-1974: the terminal a `terminal_open` result started; the card opens the session's terminal pane. */ terminal: TerminalRefSchema.optional(), text: z.string().optional(), /** TAL-2323: a `read_file` result's lines; clients show it in place of `text`, which keeps the Agent's text for older clients. TAL-2328: a `code`-presented call's code, with an empty `path`, which clients show above its terminal sections. */ file_excerpt: FileExcerptSchema.optional(), /** TAL-2323: a `search_files` result's matches by file; clients show it in place of `text`, which keeps the result for older clients. */ matches: SearchMatchesSchema.optional(), /** TAL-2324: a `web_search` or `x_search` result's links (and answer); clients show it in place of `text`, which keeps the result for older clients. */ links: ResultLinksSchema.optional(), /** TAL-2324: a `web_extract` result's pages; clients show it in place of `text`, which keeps the result for older clients. */ pages: z.array(ResultPageSchema).optional(), /** TAL-2325: the images, speech or video a media tool made, in order: a remote URL as the Agent gave it or a local file as an `/api/media` URL; clients show them under the row without expanding it, images inline and the rest as playable tiles. Empty for a failed call, whose `error` shows instead. */ media: z.array(DisplayMediaSchema).optional(), /** TAL-2325: what `vision_analyze` or `video_analyze` said about its image or video, as Markdown; image data never ships. */ analysis: z.string().optional(), /** TAL-2326: a `rows`-presented result's rows; clients show it in place of `text`, which keeps the result (without any connect URL) for older clients. */ rows: ToolRowsSchema.optional(), /** TAL-2318: a JSON-object result's top-level keys, in order, rendered like `ToolCall.args_fields`; `text` keeps the whole result for copy. Absent for any other result. */ fields: z.array(ToolFieldSchema).optional(), stdout: z.string().optional(), stderr: z.string().optional(), error: z.string().optional(), exit_code: z.number().int().optional(), approval_note: z.string().optional(), /** TAL-2335: the outcome a completed call's collapsed row shows after its label; absent when it has none, and on an older server. */ outcome: ToolOutcomeSchema.optional() })
export type ToolResultView = z.infer<typeof ToolResultViewSchema>

/**
 * Stored transcripts carry the OpenAI shape (`function.name` / `function.arguments` JSON string); live events carry `name` / `args`.
 * On an assistant row the server resolves every call (TAL-313, `session-sse-contract-v1.md`): Anthropic `tool_use` parts and
 * session-level-only calls join `tool_calls`; `done` is answered or outside the running turn; `is_error` is the server's
 * outcome rule over the result; `duration` is the seconds the live stream measured, else `null`; `result` is the redacted
 * result snippet, else `null`; `result_view` its display sections, else `null`. Clients render these and pair nothing themselves.
 */
export const ToolCallSchema = z.looseObject({
  ...ToolDisplayFields,
  name: z.string().optional(), args: Json.optional(), function: z.looseObject({ name: z.string().optional(), arguments: Json.optional() }).optional(), id: z.string().optional(), call_id: z.string().optional(), tool_call_id: z.string().optional(),
  done: z.boolean().optional(), is_error: z.boolean().optional(), preview: z.string().nullable().optional(), result: Json.optional(), result_view: ToolResultViewSchema.nullable().optional(), output: Json.optional(), duration: z.number().nullable().optional(), cost_usd: z.number().nullable().optional(),
  timestamp: z.number().nullable().optional(), event_type: z.string().optional(),
})
export type ToolCall = z.infer<typeof ToolCallSchema>

export const ContentPartSchema = z.looseObject({ type: z.string(), text: z.string().optional() })
export const MessageContentSchema = z.union([z.string(), z.array(ContentPartSchema), z.null()])
export const MessageRoleSchema = z.enum(['user', 'assistant', 'system', 'tool'])
/** Persisted rows have integer ids; live rows carry string ids. */
export const MessageIdSchema = z.union([z.string(), z.number()])

/**
 * TAL-372: the background work a delegation tool call started, on its scene row: the session's task ids it links to, their
 * combined status, and the subagent counts the row shows in place ("3 subagents · 2 done, 1 failed").
 */
const BackgroundStatusSchema = z.enum(['running', 'attention', 'completed', 'failed', 'cancelled', 'unknown'])
/**
 * TAL-2333: one subagent of a delegation row: the unit record it ran in (`task_id`, which Background › Agents lists), the
 * first line of its goal, its status, its seconds once finished, and the first line of its result summary.
 */
export const BackgroundAgentSchema = z.object({ task_id: z.string(), goal: z.string(), status: BackgroundStatusSchema, duration: z.number().optional(), summary: z.string().optional() })
export type BackgroundAgent = z.infer<typeof BackgroundAgentSchema>
export const BackgroundLinkSchema = z.object({
  task_ids: z.array(z.string()),
  status: BackgroundStatusSchema,
  agents: z.object({ total: z.number().int(), completed: z.number().int(), failed: z.number().int(), running: z.number().int() }),
  agents_detail: z.array(BackgroundAgentSchema).optional().describe('TAL-2333: each subagent, in dispatch order, which the row lists under its counts. Absent on an older server.'),
})
export type BackgroundLink = z.infer<typeof BackgroundLinkSchema>

export { DisplayMediaSchema, FilePreviewKindSchema, type DisplayMedia, type FilePreviewKind } from './display-media.js'

export const DiagramKindSchema = z.enum(['svg', 'mermaid'])
export const TranscriptDiagramPreviewSchema = z.object({
  kind: DiagramKindSchema,
  source: z.string().describe('The exact code text of a Markdown fence, without its delimiter lines.'),
})
export type TranscriptDiagramPreview = z.infer<typeof TranscriptDiagramPreviewSchema>

/** Server-issued presentation only. Neither provenance nor a target grants permission to act. */
export const TalariaActivitySchema = z.object({
  version: z.literal(1), origin: z.enum(['talaria', 'peer_agent']), id: z.string().min(1),
  kind: z.string().min(1), summary: z.string().min(1),
  details: z.string().optional(),
  sender: z.object({ session_id: z.string().min(1), name: z.string().min(1) }).optional().catch(undefined),
  target: z.object({ kind: z.enum(['decision_review', 'session']), id: z.string().min(1), path: z.string().regex(/^\/[^/]/) }).optional().catch(undefined),
})
export type TalariaActivity = z.infer<typeof TalariaActivitySchema>
/** Malformed optional presentation never discards the underlying message or stream event. */
export const OptionalTalariaActivitySchema = TalariaActivitySchema.optional().catch(undefined)

/** TAL-2332: one kind's calls in an activity group: how many there are and how many failed. Hidden lookups (TAL-2331) are not counted. */
export const ActivityGroupPartSchema = z.object({ kind: ToolKindSchema, count: z.number().int(), failed: z.number().int() })
export type ActivityGroupPart = z.infer<typeof ActivityGroupPartSchema>
/**
 * TAL-2332: a run of reasoning and tool rows the server folds under one header, ended by prose, a steer or a call whose card
 * stands alone (`shows_card`, which forms a group of its own). `parts` are its calls by kind in first-seen order; `failed`
 * counts its failed calls; `running` holds while any call is unfinished. Clients word the header from these alone.
 */
export const ActivityGroupSchema = z.object({ group_id: z.string(), parts: z.array(ActivityGroupPartSchema), failed: z.number().int(), running: z.boolean() })
export type ActivityGroup = z.infer<typeof ActivityGroupSchema>

/** One normalized activity row: the server decides role, order, tool completion/error, and steering consumption. */
export const ActivitySceneRowSchema = z.looseObject({
  talaria_activity: OptionalTalariaActivitySchema,
  row_id: z.string(), order_index: z.number().int(), role: z.enum(['prose', 'reasoning', 'tool', 'steering']), created_at: z.number().optional(),
  text: z.string().optional(), titles: z.array(z.string()).optional(),
  /** TAL-1175: a reasoning row's segment identity, equal to the `disclosure_key` of its live `reasoning` events; absent on inline thinking. */
  disclosure_key: z.string().optional(),
  /** TAL-186: a prose row's `text` with its media references rewritten for display (see `_display_content`), and its media. */
  display_text: z.string().optional(), media: z.array(DisplayMediaSchema).optional(),
  diagram_previews: z.array(TranscriptDiagramPreviewSchema).optional(),
  tool: z.looseObject({ id: z.string(), name: z.string(), ...ToolDisplayFields, args: Json.optional(), preview: z.string().nullable(), result: Json.optional(), result_view: ToolResultViewSchema.nullable().optional(), done: z.boolean(), is_error: z.boolean(), duration: z.number().nullable(), cost_usd: z.number().nullable(), background: BackgroundLinkSchema.optional(),
    /** TAL-331: a limited response clipped `result` (originally `result_chars` long); `GET /api/session/tool-result` serves it whole. */
    result_truncated: z.literal(true).optional(), result_chars: z.number().int().nullable().optional(),
    /** TAL-2340: the Agent process a shell call started in the background; the `BackgroundTask` with this `process_id` carries its `output_tail`. */
    process_id: z.string().optional() }).optional(),
  steering: z.looseObject({ steer_id: z.string(), consumed: z.boolean(), submitted_at: z.number().nullable(), consumed_at: z.number().nullable(), phase_duration: z.number().nullable().optional() }).optional(),
  group_id: z.string().optional().describe('TAL-2332: the activity group (`ActivityScene.activity_groups`) a reasoning or tool row belongs to; consecutive rows sharing it fold under one header. Absent on prose and steering rows, and on an older server.'),
  merged_count: z.number().int().min(2).optional().describe('TAL-2332: on the first of two or more consecutive successful calls of one kind and presentation in a group: how many calls the merged row stands for. Clients show one row with the plural summary that expands to each call.'),
  phase_activity: ActivityGroupSchema.optional().describe('TAL-2332: on a consumed steer, the calls of the work phase it ends (counted like a group, `group_id` `phase:<n>`), which that phase\'s "Worked" header words. Absent on any other row.'),
  merged_into: z.string().optional().describe('TAL-2332: the `row_id` of the merged row this call folds into; clients show it only inside that row. A call whose merged row is not loaded shows on its own.'),
})
export type ActivitySceneRow = z.infer<typeof ActivitySceneRowSchema>

/**
 * One file a turn changed: its normalized path as the tool reported it, and the strongest action taken on it (`added` /
 * `deleted` / `renamed` outrank a plain `edited`). TAL-2637: `additions` and `deletions` count its lines from the turn's
 * `base_revision` to the working tree when the turn settled, so a file the turn committed keeps its counts. `diffable`
 * says `GET /api/git/diff` with `base` set to that revision opens it; false without a base (a workspace outside Git, or
 * one whose `HEAD` could not be read), or for a path outside the workspace, whose counts are then 0. All three are absent
 * on a turn settled before them.
 */
export const TurnFileChangeSchema = z.looseObject({
  path: z.string(), action: z.enum(['added', 'edited', 'deleted', 'renamed']),
  additions: z.number().int().optional(), deletions: z.number().int().optional(), diffable: z.boolean().optional(),
})
export type TurnFileChange = z.infer<typeof TurnFileChangeSchema>

/**
 * TAL-2339: what a settled turn changed, as its reply's footer says it after the duration and model, in this order:
 * `files_changed` (files its successful file-mutating calls changed), `memories_saved` (memory entries added or updated),
 * `skills_updated` (skills created, updated or removed), `schedules_changed` (scheduled jobs created, paused, resumed or
 * removed), `tasks_updated` (Kanban tasks moved, blocked, completed or commented on) and `messages_sent`. Counted from the
 * turn's successful calls' outcomes (`ToolOutcomeSchema`); a key with nothing to count is absent. Clients only word each part.
 */
export const TurnSummaryKeySchema = z.enum(['files_changed', 'memories_saved', 'skills_updated', 'schedules_changed', 'tasks_updated', 'messages_sent'])
export type TurnSummaryKey = z.infer<typeof TurnSummaryKeySchema>
export const TurnSummaryPartSchema = z.object({ key: TurnSummaryKeySchema, count: z.number().int().min(1) })
export type TurnSummaryPart = z.infer<typeof TurnSummaryPartSchema>

/** `_anchor_activity_scene`: a completed turn's server-owned presentation: the rows under "Worked" (a tail preview plus paging fields), the visible final answer, the outcome, and the default disclosure. */
/** How a turn ended: every terminal chat frame carries it, and the turn's settled scene shows the same value. */
export const TurnTerminalStateSchema = z.enum(['completed', 'no_response', 'cancelled', 'interrupted', 'tool_limit_reached', 'compression_exhausted', 'error'])
export type TurnTerminalState = z.infer<typeof TurnTerminalStateSchema>

export const ActivitySceneSchema = z.looseObject({
  version: z.literal('activity_scene_v1'), activity_rows: z.array(ActivitySceneRowSchema), final_answer: z.string().optional(),
  /** TAL-456: an older settled final answer too long to lay out whole. Absent on the session-global newest settled visible reply and throughout the next running turn. Clients render the excerpt with a local "Show more". */
  final_answer_excerpt: z.string().optional().describe("Collapsed preview of an older settled final answer. Absent on the session-global newest visible reply; its exemption transfers only when a newer visible reply settles."), turn_duration: z.number().nullable().optional(),
  /** TAL-186: `final_answer` with its media references rewritten for display (see `_display_content`), and its media. */
  final_answer_display: z.string().optional(), final_answer_media: z.array(DisplayMediaSchema).optional(),
  final_answer_diagram_previews: z.array(TranscriptDiagramPreviewSchema).optional(),
  terminal_state: z.string().optional().describe('The turn\'s outcome: a `TurnTerminalState` (`completed`, `no_response`, `error`, `cancelled`, `interrupted`, `tool_limit_reached`, ...), or `running` for the running turn of a run with no journal to replay (TAL-374). A running scene holds every persisted row (no final answer) and renders open, with no "Worked" fold or outcome; the live rows streamed after attach continue it, and the settled scene replaces both.'),
  /** Whether the "Worked" disclosure opens by default: an unsuccessful outcome with work to read, or a running turn. */
  expanded_by_default: z.boolean().optional(),
  /** Seconds from the turn's last consumed steer to its end, when it has steers. */
  final_phase_duration: z.number().optional(),
  /** Whether any row of the whole scene (not only this preview) is a consumed steer. */
  has_consumed_steering: z.boolean().optional(),
  /** The files the whole turn's file-mutating calls changed, in first-touch order, each with its line counts (TAL-2637). */
  file_changes: z.array(TurnFileChangeSchema).optional(),
  /** TAL-2637: the full commit id `HEAD` named when the turn started in a Git workspace; the `base` its `file_changes` open with. Absent otherwise. */
  base_revision: z.string().optional(),
  /** TAL-2339: what the whole turn changed, for its reply's footer; empty when it changed nothing, absent on an older server. */
  turn_summary: z.array(TurnSummaryPartSchema).optional(),
  /** TAL-2332: the activity groups of the shipped rows, counted over each whole group (paged-out rows included). */
  activity_groups: z.array(ActivityGroupSchema).optional(),
  /** TAL-2332: the calls of the work phase after the turn's last consumed steer (the whole turn without one), which its "Worked" header words. */
  final_phase_activity: ActivityGroupSchema.optional(),
  activity_rows_total: z.number().int().optional(), activity_rows_offset: z.number().int().optional(), activity_rows_complete: z.boolean().optional(), activity_rows_omitted: z.number().int().optional(), activity_scene_ref: z.string().optional(),
})
export type ActivityScene = z.infer<typeof ActivitySceneSchema>

/** The server-owned result-review lifecycle (TAL-1022). */
export const BackgroundReviewStateSchema = z.enum(['waiting', 'reviewing', 'reviewed', 'failed', 'unknown'])
export type BackgroundReviewState = z.infer<typeof BackgroundReviewStateSchema>

/** One finished background item (see `_background_update.lines`). */
export const BackgroundLineSchema = z.object({ kind: z.enum(['agent', 'command', 'other']), status: z.enum(['completed', 'failed', 'notice']), label: z.string(), exit_code: z.number().int().nullable().optional(),
  /** Server-composed worker and parent outcome. Failure/unknown worker outcomes take precedence. */
  review_state: BackgroundReviewStateSchema.optional(),
})
export type BackgroundLine = z.infer<typeof BackgroundLineSchema>

/**
 * TAL-1076: one turn's own token, cache and cost figures, on its last assistant row: the Agent's counters at the turn's
 * end less those when it began. `estimated_cost` is null when the provider could not be priced; `cache_hit_percent` is
 * null when the turn read no cache or sent no prompt tokens.
 */
export const TurnUsageSchema = z.object({
  input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative(), cache_read_tokens: z.number().int().nonnegative(), cache_write_tokens: z.number().int().nonnegative(),
  estimated_cost: z.number().nonnegative().nullable(), cache_hit_percent: z.number().int().min(0).max(100).nullable(),
})
export type TurnUsage = z.infer<typeof TurnUsageSchema>

export const MessageSchema = z.looseObject({
  _talaria_activity: OptionalTalariaActivitySchema,
  role: z.string(), content: MessageContentSchema.optional(), id: MessageIdSchema.optional(),
  message_id: z.string().min(1).describe('TAL-3595: the row\'s identity and transcript key, unique in its transcript. Assigned when the row enters the session, never derived from its content or position, and unchanged by inserts, merges, compaction, paging and reloads. A running turn\'s prompt settles under the id it was pending with.'),
  request_id: z.string().optional().describe('TAL-3596: on a user row, the `request_id` of the chat start that sent it, the same while its turn runs and once saved. A client that lost its start response finds its message by it. Absent on older rows and on sends that carried none.'),
  timestamp: z.number().nullable().optional(),
  reaction_view: MessageReactionViewSchema.optional(),
  attachments: z.array(AttachmentSchema).optional(), tool_calls: z.array(ToolCallSchema).optional(),
  /**
   * TAL-302: an assistant row's whole reasoning as one string (its reasoning fields, typed thinking parts and inline
   * thinking blocks). Its `content` carries none of them and no leaked tool-call XML; `reasoning_content` and
   * `thinking` are not sent. Clients render both as shipped.
   */
  reasoning: z.string().optional(),
  tool_call_id: z.string().optional(), tool_use_id: z.string().optional(), name: z.string().optional(), badge: z.string().optional(), label: z.string().optional(),
  provider_details: Json.optional(), provider_details_label: z.string().optional(), recovery_control: Json.optional(), _anchor_activity_scene: ActivitySceneSchema.optional(),
  /** The turn this row belongs to; the server stamps every row it sends, so clients group turns by equality alone. */
  _turn_id: z.string().optional(),
  _spoken_reply: z.string().optional().describe('The settled voice turn’s visible reply, assembled by the server on its last assistant row.'),
  /** On a turn's last assistant row: seconds the turn ran. */
  _turnDuration: z.number().optional().describe('The turn\'s duration in seconds; present whenever the row\'s `_anchor_activity_scene.turn_duration` is (TAL-3028).'),
  /** On a turn's last assistant row: output tokens per second, when the turn reported usage. */
  _turnTps: z.number().optional(),
  /** On a settled turn's last assistant row, when the turn consumed tokens: that turn's own usage. Older rows omit it. */
  _turnUsage: TurnUsageSchema.optional(),
  /** Epoch seconds the row was written; `timestamp` when absent. */
  _ts: z.number().optional(),
  /** Reasoning titles an older Web stored on the row, in order. */
  reasoning_titles: z.array(z.string()).optional(),
  /** The running turn's prompt, which the turn's settlement replaces with its persisted row. */
  _active_turn_user: z.boolean().optional(),
  /** A consumed steer at its causal place in the turn: display-only, never model history. A steer only the Agent recorded has no timing. `after_message_id` is the place its `steer_consumed` event named. */
  _steer: z.looseObject({ steer_id: z.string(), submitted_at: z.number().nullable().optional(), consumed_at: z.number().optional(), after_message_id: z.string().optional(), phase_duration: z.number().optional() }).optional(),
  /** On a steered turn's last reply: seconds from the last consumed steer to the turn's end. */
  _final_phase_duration: z.number().optional(),
  _copy_button: z.boolean().optional().describe("Whether the assistant message has text eligible for the footer Copy button."),
  /** A settled body too long to lay out whole. The session-global newest settled visible assistant reply and running output carry no excerpt. Only a newer visible terminal answer transfers that exemption. Clients render `_display_excerpt` with a local "Show more" for full `content`. */
  _display_truncated: z.boolean().optional().describe("Whether this settled body has a collapsed preview. The newest settled visible assistant reply and active-turn output remain full."),
  _display_excerpt: z.string().optional().describe("Collapsed preview with full content retained. The newest settled visible assistant reply remains exempt throughout the next running turn, until a newer visible reply settles."),
  /** TAL-2504: clients fetch and show a link card for this URL; they never scan the body for one. */
  _link_preview_url: z.string().optional().describe("The URL a settled user or assistant row previews: its first http(s) URL outside code, log, shell or JSON lines. Absent on rows with `_display_excerpt`, tool rows and the running turn."),
  /**
   * TAL-452: a typed user message (never a steer, background update or marker) longer than 20 lines or 2,000
   * characters. Clients show it folded to a few lines with a local "Show more"; copy and edit use the whole `content`.
   * TAL-2638: a `scheduled_task` row carries it too, measured on `content`, for a client that shows that kind as a message.
   */
  _collapsible: z.boolean().optional(),
  /**
   * TAL-186: an assistant row's text with each media reference the server serves rewritten to standard Markdown: an
   * image to `![alt](url)`, any other file to `[name](url)`. Clients render it in place of `content` as one Markdown
   * document; `content` stays as stored for copy and edit. Absent when the text has no such reference.
   * TAL-2682: a user row whose text carries the Agent's image notes: only the typed text, possibly empty, with each photo
   * the notes name in `attachments`. Clients show it in place of the row's text.
   */
  _display_content: z.string().optional(),
  /**
   * TAL-2481: the text of a row whose `content` is a list of parts, joined by the server; clients show it in place of
   * joining parts. Absent when `content` is a string, which is the row's text.
   */
  _display_text: z.string().optional(),
  /** TAL-186: the media `_display_content` references, in content order. */
  _media: z.array(DisplayMediaSchema).optional(),
  /** Settled assistant fences with a picture preview. Older clients keep rendering the source. */
  _diagram_previews: z.array(TranscriptDiagramPreviewSchema).optional(),
  /**
   * TAL-371: an automatic background wakeup (delegation results, background process or watch notice), not a message the
   * user sent. TAL-1990: also the `update_continuation` prompt that continues a chat an Update anyway interrupted
   * (`kind` `other`). Clients render it as a "Background update" disclosure: a localized label per `kind` (with `count`), a
   * warning when `attention`, the server's one-line `summary`, and `content` in full on expansion.
   */
  _background_update: z.object({
    kind: z.enum(['delegation', 'process', 'mixed', 'other']), attention: z.boolean(), count: z.number().int().positive(), summary: z.string(),
    /**
     * One completion line per finished item. Clients show its label and exactly one leading icon from `review_state`,
     * with localized accessible/help wording. Parent review never overrides failed/unknown worker outcomes.
     * `content` stays available in full on expansion.
     */
    lines: z.array(BackgroundLineSchema),
    /** Parent review only, established from admission, the live run, and terminal evidence. */
    review_state: BackgroundReviewStateSchema.optional(),
  }).optional(),
  /**
   * TAL-305: a marker around context compaction, not a message anyone typed. Clients render a collapsed line with a
   * localized title per kind and the body on expansion: `_marker_body` when sent, else `content`. TAL-1566: each compaction
   * Web runs is one row in its place, with role `marker` and a stable `message_id`, display-only and excluded from model
   * history; it is never a turn's prompt or reply. TAL-2057: `content_refused` is a user's ask the provider's safety filter
   * refused, kept on screen and out of model history. Clients show `content` greyed with `_refused_notice`, and offer no
   * Edit, Retry or reply for it. TAL-2638: `scheduled_task` is a cron run's prompt: clients title it with `_marker_skills`
   * and show `_marker_body` (the job's own text, without the Agent's cron instructions) in place of the user's bubble;
   * Copy copies the stored `content` in full.
   */
  _marker_kind: z.enum(['context_compaction', 'preserved_task_list', 'content_refused', 'scheduled_task']).optional(),
  /** TAL-2057: why a `content_refused` ask got no answer, the Agent's own copy; always set on that kind, possibly empty. */
  _refused_notice: z.string().optional(),
  /** TAL-305: a preserved task list's card body, without its marker line. TAL-2638: a scheduled task's own prompt text. */
  _marker_body: z.string().optional(),
  /** TAL-2638: the skills a `scheduled_task` run loaded, in order; always set on that kind, possibly empty. */
  _marker_skills: z.array(z.string()).optional(),
  /**
   * TAL-815: an assistant row the Agent wrote as a notice, not the model's reply. `failed_turn`: the boundary closing a
   * turn that failed, with its copy in `content`. Clients show it as a notice in its place, never as a reply bubble or
   * part of a turn's reply; it is absent when Web's own error row already reports that turn. `session_finalize` is
   * a plugin's closing text after clear, with role `local_notice`, display-only and excluded from model history.
   * `wake_failed`: a group discussion's members could not be woken, with the Agent's error in `content`.
   * `lead_assigned`, `auto_routed`: a group discussion's routing picked members, named in `_lead_assignment`.
   * `paused_max_rounds`, `paused_max_messages`: a group discussion waits at that cap; clients show a localized line per
   * kind, with no `content`. The row exists only while the discussion stays paused.
   */
  _notice_kind: z.enum(['failed_turn', 'session_finalize', 'wake_failed', 'lead_assigned', 'auto_routed', 'paused_max_rounds', 'paused_max_messages']).optional(),
  /** Who a discussion routed to, as display names. A null lead means automatic routing; empty assignees means the lead took it alone. */
  _lead_assignment: z.object({ lead: z.string().nullable(), assignees: z.array(z.string()) }).optional(),
  /**
   * TAL-816: a user row of a messaging session that the Agent's gateway mirrored after a webhook route's or cron job's
   * delivery to the chat, not a message the user sent. Clients show it as a delivery notice titled by a localized label
   * per `kind` with `name`, and `body` (the delivered text, without its label line) beneath, never as a user bubble.
   */
  _delivery: z.object({ kind: z.enum(['webhook', 'cron']), name: z.string(), body: z.string() }).optional(),
  /** TAL-460: part of the Agent's reply to the background update just before it in the same turn. */
  _background_reply: z.boolean().optional(),
  /** TAL-460: that reply is only a silence marker; clients show the update's lines and nothing of this turn's reply. */
  _background_silent: z.boolean().optional(),
  /**
   * TAL-600: how clients show the row, on every row the server sends: `row` on its own, `in_scene` only inside its turn's
   * activity scene (a tool result, a consumed steer or, TAL-3598, what the turn did before it was compacted), `hidden` not at
   * all (a silent background reply, or a row with nothing to show).
   */
  _display: z.enum(['row', 'hidden', 'in_scene']).optional(),
})
export type Message = z.infer<typeof MessageSchema>

export const ComposerDraftSchema = z.looseObject({ text: z.string().optional(), files: z.array(Json).optional() })

/**
 * TAL-424: a steer the Agent has not taken yet, owned by the server and shown by every client in order. `state`
 * `sending_now`: a Send now is delivering it after the running tools yield. `actions` say what this client may offer.
 */
export const PendingSteerSchema = z.object({
  talaria_activity: OptionalTalariaActivitySchema,
  steer_id: z.string(), text: z.string(), submitted_at: z.number(), state: z.enum(['pending', 'sending_now']),
  actions: z.object({ edit: z.boolean(), cancel: z.boolean(), send_now: z.boolean() }),
})
export type PendingSteer = z.infer<typeof PendingSteerSchema>

/**
 * TAL-803: an out-of-band notice the Agent raised for the session (a memory provider that failed to load, credit and
 * usage warnings), one per `key`. The server keeps it until the Agent clears that key, `expires_at` passes, or a new agent
 * replaces the one that raised it.
 */
export const SessionNoticeSchema = z.object({
  key: z.string(), level: z.enum(['info', 'warn', 'error', 'success']), text: z.string(),
  expires_at: NullableNumber.describe('Unix seconds when the server drops it; null when only the Agent clears it.'),
})
export type SessionNotice = z.infer<typeof SessionNoticeSchema>

/**
 * TAL-808: the session's standing `/goal` while it runs, from the Agent's goal state. `parked` is an active goal waiting on
 * a process or a timer; `reason` is why it is paused or what it waits on. A done, cleared or absent goal is null.
 */
export const SessionGoalSchema = z.object({
  text: z.string(), status: z.enum(['active', 'paused', 'parked']), turns_used: z.number().int().nonnegative(), max_turns: z.number().int().nonnegative(),
  reason: NullableString, parked_until: NullableNumber.describe('Unix seconds a timed park ends; null otherwise.'),
})
export type SessionGoal = z.infer<typeof SessionGoalSchema>

/**
 * TAL-299: the context ring, computed by the server. `context_used_tokens` is the post-compression estimate, else the last
 * prompt (never the cumulative `input_tokens`); `context_window_tokens` is the model's window. The percents are rounded
 * and capped at 100. Each is null when unknown, and clients then show no percentage. TAL-1908: `context_window_source` labels
 * a window the Agent did not detect; null for a detected limit, an unknown window, and native-owner chats.
 */
export const ContextUsageFields = {
  context_used_tokens: z.number().int().positive().nullable().optional(), context_window_tokens: z.number().int().positive().nullable().optional(),
  context_usage_percent: z.number().int().min(0).max(100).nullable().optional(), context_threshold_percent: z.number().int().min(0).max(100).nullable().optional(),
  context_window_source: ContextWindowSourceSchema.nullable().optional(),
}

// TAL-312: the server validates both flags on every session payload; clients render them and never re-derive them.
/** TAL-460: who started the running turn; `background` means a background result did, and the user's next message replaces it. */
const ActiveTurnOriginSchema = z.enum(['user', 'background']).nullable().optional().describe('Who started the running turn; null while idle.')
const IsStreamingSchema = z.boolean().describe('True only while the session\'s run is a live stream on this server, or a lost one waits for its recovery (`run_status.phase` is `recovering`).')
const ActiveStreamIdSchema = NullableString.optional().describe('The live stream id; non-null only while `is_streaming` is true, and null while the run is recovering.')
const ReadOnlyReasonSchema = NullableString.optional().describe('Server-owned reason this session is display-only or its ownership cannot be verified.')
const ReadOnlySchema = z.boolean().describe('The session cannot be modified from Web: a read-only import, a view-only subagent child, or a foreign session whose owner refuses claiming.')
const CanBranchSchema = z.boolean().describe('Web may branch this session: never a subagent child or an ownership-locked session; other read-only sessions only when they are cron runs.')
const CanPinSchema = z.boolean().describe('Web may pin or unpin this session: never a subagent child or a session locked by canonical ownership or unreadable ownership storage.')
const CanArchiveSchema = z.boolean().describe('Web may archive or unarchive this session: never a subagent child or a session locked by canonical ownership or unreadable ownership storage.')
const CanDeleteSchema = z.boolean().describe('Web may delete this session: never a read-only session (a read-only import, a view-only subagent child, or a foreign session whose owner refuses claiming).')
const CanRenameSchema = z.boolean().describe('TAL-2478: Web may rename this session; the same gate as `can_delete`.')
const CanMoveSchema = z.boolean().describe('TAL-2478: Web may move this session to another project or out of one; the same gate as `can_delete`.')
const CanDuplicateSchema = z.boolean().describe('Web may duplicate this session: it has a WebUI copy, is not a subagent child, and is not locked by canonical ownership or unreadable ownership storage.')
const CanShareSchema = z.boolean().describe('Web may create or refresh a public share of this session: never a Claude Code import (TAL-551).')
// TAL-310: the server classifies every session's source once; clients file rows by it and never scan source markers.
export const SourceKindSchema = z.enum(['webui', 'cli', 'messaging', 'cron', 'webhook', 'subagent', 'claude_code', 'kanban', 'api', 'other'])
  .describe('The session\'s source family. `is_cli_session` is true only for `cli` and `claude_code`.')
// TAL-306: clients keep the server's list order and date-bucket by this; they never sort or pick a timestamp themselves.
const SortTsSchema = z.number().describe('Epoch seconds the session sorts and date-buckets by: `last_message_at`, else `updated_at`, else `created_at`.')
const IsMessagingSessionSchema = z.boolean().describe('`source_kind` is `messaging`: a gateway chat (Telegram, Signal, WhatsApp, …) the server imports before Web continues it.')

/**
 * The label every client shows for the session's workspace: its registered name in the session profile's registry, else
 * the folder name (TAL-303). Null without a workspace; absent from an older server, where clients show no label.
 */
const WorkspaceNameSchema = NullableString.optional()

/** TAL-454: the chat a `/branch` copied, with its redacted title. */
export const BranchedFromSchema = z.object({ session_id: SessionIdSchema, title: z.string() })
export type BranchedFrom = z.infer<typeof BranchedFromSchema>

export const MAX_SOURCE_REFERENCES = 5
export const SourceReferenceSchema = z.object({
  session_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).describe('Retained logical conversation identity.'),
  tip_session_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  profile: z.string().min(1).max(128),
})
export type SourceReference = z.infer<typeof SourceReferenceSchema>
export const AcceptedSourceReferenceSchema = SourceReferenceSchema.extend({ title: z.string() })
export type AcceptedSourceReference = z.infer<typeof AcceptedSourceReferenceSchema>
/** Full session record from `GET /api/session` and mutations returning `session`. */
export const SessionActivityPhaseSchema = z.enum(['starting', 'running', 'waiting_for_approval', 'waiting_for_input', 'completed', 'failed', 'cancelled', 'stale'])
export type SessionActivityPhase = z.infer<typeof SessionActivityPhaseSchema>
/** TAL-2232: the phases `GET /api/activity/summary` lists; a finished or stale row is left out. */
export const ActivitySummaryPhaseSchema = SessionActivityPhaseSchema.extract(['waiting_for_approval', 'waiting_for_input', 'running', 'starting'])
const ActivitySummaryRowSchema = z.object({
  session_id: SessionIdSchema,
  title: z.string(),
  phase: ActivitySummaryPhaseSchema,
  started_at: z.number().describe('When the run started (epoch seconds).'),
  updated_at: z.number().describe('When the row was built (epoch seconds).'),
  deep_link: z.string().describe('The chat\'s path in Talaria, such as `/sessions/<id>`.'),
  approval_id: z.string().optional().describe('With `waiting_for_approval`: the approval at the head of the queue, as `POST /api/approval/respond` takes it.'),
})
/**
 * TAL-2232: what is running and what needs the requester, for Siri, widgets and the watch without Relay pairing. Rows come
 * in display order: waiting for an approval, then for input, then running and starting rows, each newest start first.
 * TAL-2233: `waiting`, `running` and `approvals` are the server's groups of those rows, in the same order, so a client
 * lists a group as it comes.
 */
export const ActivitySummarySchema = z.object({
  running_count: z.number().int().describe('Rows running or starting.'),
  waiting_count: z.number().int().describe('Rows waiting for an approval or for input.'),
  rows: z.array(ActivitySummaryRowSchema),
  waiting: z.array(ActivitySummaryRowSchema).describe('The rows waiting for an approval or for input.'),
  running: z.array(ActivitySummaryRowSchema).describe('The rows running or starting.'),
  approvals: z.array(ActivitySummaryRowSchema).describe('The rows waiting for an approval that `POST /api/approval/respond` can answer by their `approval_id`.'),
})
export type ActivitySummary = z.infer<typeof ActivitySummarySchema>

/** Raw rows remain for older clients; current clients render only the server-normalized display items. */
export const TodoItemSchema = z.looseObject({ id: z.union([z.string(), z.number()]).optional(), text: z.string().optional(), content: z.string().optional(), title: z.string().optional(), status: z.string().optional(), done: z.boolean().optional(), completed: z.boolean().optional() })
export const TodoStateSchema = z.looseObject({
  display_items: z.array(z.object({ id: z.union([z.string(), z.number()]).optional(), text: z.string(), state: z.enum(['pending', 'in_progress', 'completed', 'cancelled']) })).optional(),
  total_count: z.number().int().nonnegative().optional(), completed_count: z.number().int().nonnegative().optional(),
  pending_count: z.number().int().nonnegative().optional(), in_progress_count: z.number().int().nonnegative().optional(), cancelled_count: z.number().int().nonnegative().optional(),
  plan_progress: z.object({ completed: z.number().int().nonnegative().max(9_999), total: z.number().int().nonnegative().max(9_999) }).optional()
    .describe('TAL-1422: completed items of all but cancelled ones while any is pending or in progress, else 0 of 0 (nothing left to track). Absent from older servers.'),
  session_id: z.string().optional(), todos: z.array(TodoItemSchema).optional(), summary: z.record(z.string(), z.unknown()).optional(),
  version: z.number().optional(), ts: z.number().optional(), source: z.string().optional(), description: z.string().optional(),
})
export type TodoState = z.infer<typeof TodoStateSchema>

/** TAL-2159: the settings for chats from outside Talaria, one switch per source; the server lists each source by its own key. */
export const OUTSIDE_SOURCE_SETTING_KEYS = ['show_cli_sessions', 'show_claude_code_sessions', 'show_messaging_sessions', 'show_cron_sessions', 'show_webhook_sessions', 'show_kanban_sessions'] as const
export type OutsideSourceSettingKey = (typeof OUTSIDE_SOURCE_SETTING_KEYS)[number]

/** TAL-3120: the six built-in outside sources in canonical Settings › Navigation order. */
export const BUILTIN_SIDEBAR_SOURCE_IDS = ['cli', 'claude_code', 'messaging', 'cron', 'webhook', 'kanban'] as const
export type BuiltinSidebarSourceId = (typeof BUILTIN_SIDEBAR_SOURCE_IDS)[number]
export const BuiltinSidebarSourceIdSchema = z.enum(BUILTIN_SIDEBAR_SOURCE_IDS)

/** TAL-3120: custom discovered source ids use a `source:` prefix so they never collide with built-in ids or `pinned`/`recent`. */
export const CUSTOM_SIDEBAR_SOURCE_ID_RE = /^source:[a-z0-9][a-z0-9._-]{0,63}$/
export const CustomSidebarSourceIdSchema = z.string().regex(CUSTOM_SIDEBAR_SOURCE_ID_RE)
export type CustomSidebarSourceId = `source:${string}`
export const SidebarSourceIdSchema = z.union([BuiltinSidebarSourceIdSchema, CustomSidebarSourceIdSchema])
export type SidebarSourceId = z.infer<typeof SidebarSourceIdSchema>

/** TAL-3120: per-source sidebar display mode. */
export const SidebarSourceDisplayModeSchema = z.enum(['hidden', 'grouped', 'inline'])
export type SidebarSourceDisplayMode = z.infer<typeof SidebarSourceDisplayModeSchema>

/** TAL-3120: one outside-source row in `GET /api/settings` and `POST /api/settings`. */
export const SidebarSourceSettingSchema = z.object({
  id: SidebarSourceIdSchema,
  label: z.string(),
  builtin: z.boolean(),
  mode: SidebarSourceDisplayModeSchema,
  session_count: z.number().int().nonnegative(),
  legacy_setting: z.enum(OUTSIDE_SOURCE_SETTING_KEYS).optional(),
})
export type SidebarSourceSetting = z.infer<typeof SidebarSourceSettingSchema>

/**
 * TAL-1534: the sidebar group a listed row belongs to; `pinned` rows come first in the canonical order. TAL-1639: cron
 * and webhook rows belong to `scheduled` and `webhook` instead, pinned or archived, and count in `scheduled_session_count`
 * and `webhook_session_count`. TAL-3120: any built-in or discovered custom source in `'grouped'` mode files under its own
 * collapsible group (`scheduled` for `cron`, `webhook` for `webhook`, the built-in id, or `source:<raw>`).
 */
export const BUILTIN_SIDEBAR_GROUP_KINDS = ['pinned', 'recent', 'scheduled', 'webhook', 'cli', 'claude_code', 'messaging', 'kanban'] as const
export const BuiltinSidebarGroupKindSchema = z.enum(BUILTIN_SIDEBAR_GROUP_KINDS)
export const SidebarGroupKindSchema = z.union([BuiltinSidebarGroupKindSchema, CustomSidebarSourceIdSchema])
export type SidebarGroupKind = z.infer<typeof SidebarGroupKindSchema>
/** One group present in a session list, with its English caption and optional collapsible source metadata; clients localize the known kinds. */
export const SidebarGroupSchema = z.object({
  kind: SidebarGroupKindSchema,
  title: z.string(),
  collapsible: z.boolean().optional(),
  count: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
  source_id: SidebarSourceIdSchema.optional(),
})
export type SidebarGroup = z.infer<typeof SidebarGroupSchema>

export const SessionSchema = z.looseObject({
  plan_gauge: PlanGaugeSchema.nullable().optional(), ...PromptCacheStatusFields,
  show_reasoning: z.boolean().optional().describe('Server-resolved display preference. Hidden reasoning is omitted from live events, history and activity scenes; older servers omit this field.'),
  activity_phase: SessionActivityPhaseSchema.optional(),
  refresh_after: z.number().int().positive().nullable().optional().describe('TAL-1760: seconds until a client rereads this detail, set only while a read-only delegated child is running (its state.db row has not ended and its parent\'s delegation still lists it). The next read after the child ends carries its settled scene and null. Older servers omit it.'),
  todo_state: TodoStateSchema.optional(),
  screen: ScreenViewSchema.optional().describe('TAL-2380: the session profile\'s Bot Screen (`ScreenView`); only the full session detail carries it. Clients show the Screen action only while `available`. `control` is never `you` here: the detail names no viewer.'),
  source_references: z.array(AcceptedSourceReferenceSchema).optional(),
  context_detail_key: z.string().nullable().optional().describe('Opaque identity for open-only context details; changes with owner epoch, model and context.'),
  composer_state_key: z.string().optional().describe('Opaque profile-home and owner identity for device-local composer state; never an API session id.'),
  clear_generation: NullableString.optional().describe('TAL-848: opaque marker that changes each time /clear empties the session; a client whose clear outcome is unknown compares it with its last read. Null before any clear; older servers omit it.'),
  session_id: SessionIdSchema, title: z.string(), workspace: z.string().optional(), created_workspace: z.string().nullable().optional(), model: NullableString.optional(), model_provider: NullableString.optional(),
  model_option_id: NullableString.optional().describe('TAL-301: the catalog entry id the stored model/provider selects; null when none.'),
  served_model: NullableString.optional().describe('TAL-978: the model that answered the last turn after a provider fallback; null when the configured model answered. `model` stays the configured model the next turn requests. Older servers omit it.'),
  served_model_provider: NullableString.optional().describe('TAL-978: the provider of `served_model`; null with it.'),
  messages: z.array(MessageSchema).optional(), tool_calls: z.array(ToolCallSchema).optional(), created_at: UnixSeconds.optional(), updated_at: UnixSeconds.optional(), last_message_at: NullableNumber.optional(),
  message_count: z.number().optional(), user_message_count: z.number().optional(), pinned: z.boolean().optional(), archived: z.boolean().optional(), project_id: NullableString.optional(), profile: NullableString.optional(),
  personality: NullableString.optional(), reasoning_effort: NullableString.optional().describe("TAL-1647: this chat's stored reasoning effort; null inherits the profile default, '' is the provider default. `GET /api/reasoning?session_id=` resolves it for the chat's model."), input_tokens: z.number().optional(), output_tokens: z.number().optional(), cache_read_tokens: z.number().optional(), cache_write_tokens: z.number().optional(),
  cache_hit_percent: NullableNumber.optional(), estimated_cost: NullableNumber.optional(), active_stream_id: ActiveStreamIdSchema, is_streaming: IsStreamingSchema, active_turn_origin: ActiveTurnOriginSchema, pending_steers: z.array(PendingSteerSchema).optional().describe('TAL-424: the active stream\'s pending steers, oldest first.'),
  message_queue: MessageQueueSchema.optional().describe('TAL-3609: the messages waiting for the chat\'s running turn; absent when it never queued one. The session stream\'s `message_queue` event carries every change.'),
  run_status: RunStatusSchema.nullable().optional().describe('Current server-selected run presentation; null when no turn runs. Older servers omit it.'),
  compression_started_at: NullableNumber.optional().describe('TAL-1006: when the compression clients show started (epoch seconds): the running manual job\'s, else the live run\'s open span; null when none runs.'),
  notices: z.array(SessionNoticeSchema).optional().describe('TAL-803: the Agent\'s active notices for the session, oldest first.'),
  goal: SessionGoalSchema.nullable().optional().describe('TAL-808: the standing /goal; null when none runs.'),
  decision_review: DecisionReviewRefSchema.nullable().optional().describe('TAL-1964: the session\'s newest open decision review; null when none is open.'),
  automatic_turns_held: z.boolean().optional().describe('TAL-899: the user pressed Stop, so no automatic turn (background wakeup or goal continuation) starts until their next message.'), has_pending_user_message: z.boolean().optional(),
  pending_user_message: NullableString.optional(), pending_attachments: z.array(AttachmentSchema).optional(), pending_started_at: NullableNumber.optional(), pending_user_source: NullableString.optional(),
  active_submission_id: NullableString.optional().describe('TAL-3095: the `submission_id` of the chat start that admitted `active_stream_id`; null when that turn came without one. A client that lost its start response proves its own admission by it.'),
  context_length: NullableNumber.optional(), threshold_tokens: NullableNumber.optional(), last_prompt_tokens: NullableNumber.optional(), post_compression_context_tokens_estimate: NullableNumber.optional(), ...ContextUsageFields,
  execution_mode: ExecutionModeSchema.optional().describe('TAL-1040: the Agent execution policy frozen when the session was created; absent from older servers.'),
  enabled_toolsets: z.array(z.string()).nullable().optional(), composer_draft: ComposerDraftSchema.optional(), is_cli_session: z.boolean().optional(), source_kind: SourceKindSchema, is_messaging_session: IsMessagingSessionSchema, sort_ts: SortTsSchema, read_only: ReadOnlySchema, read_only_reason: ReadOnlyReasonSchema, owner_attachment: OwnerAttachmentSchema.optional(), can_branch: CanBranchSchema, can_pin: CanPinSchema, can_archive: CanArchiveSchema, can_delete: CanDeleteSchema, can_duplicate: CanDuplicateSchema, can_share: CanShareSchema, source_tag: NullableString.optional(),
  can_compress: z.boolean().optional().describe('TAL-614: a manual compression would start now: writable, no running turn, and at least four model-history messages. Only the full session detail carries it; absent means no.'),
  confirms_deep_truncate: z.boolean().optional().describe('TAL-929: this server holds a `session.truncate` that discards more than one user turn until it is confirmed; absent on older servers, which cut at once.'),
  source_label: NullableString.optional(), session_source: NullableString.optional(), raw_source: NullableString.optional(), parent_session_id: NullableString.optional(), worktree_path: NullableString.optional(),
  worktree_branch: NullableString.optional(), worktree_repo_root: NullableString.optional(),
  worktree_retained: z.literal(true).optional().describe('TAL-1254: the last sidecar start found this worktree gone from git; the Agent\'s sweep keeps an archived one under `refs/hermes/archive/`. Absent while the worktree exists.'),
  worktree_restore_command: z.string().optional().describe('TAL-2677: the Agent CLI command that brings a retained worktree back (`hermes worktree restore <tree name>`), run from its repository. Present only with `worktree_retained`.'),
  share_token: NullableString.optional(), share_url: NullableString.optional(), share_created_at: NullableNumber.optional(), manual_title: z.boolean().optional(),
  compression_anchor_summary: NullableString.optional(), compression_recovery: z.record(z.string(), Json).optional(), recommended_recovery_action: NullableString.optional(), compression_recovery_action: NullableString.optional(),
  compression_recovery_source_session_id: NullableString.optional(), gateway_routing: Json.optional(), first_id: NullableString.optional().describe('TAL-3605: the `message_id` of the first row of `messages`, the `before_id` of the next older page; null when the page is empty. Set, with `last_id`, `has_older` and `revision`, on replies that page a transcript; older servers omit all four.'),
  last_id: NullableString.optional().describe('TAL-3605: the `message_id` of the last row of `messages`; null when the page is empty.'),
  has_older: z.boolean().optional().describe('TAL-3605: rows precede `first_id`; false exactly when the page starts at the transcript\'s first row.'),
  revision: z.string().optional().describe('TAL-3605: opaque identity of the whole transcript this reply was read from, equal on every page of it. It changes when a row is added, removed, moved or rewritten.'),
  _messages_offset: z.number().optional(), _messages_truncated: z.boolean().optional(), _msg_limit_max: z.number().optional(), _load_revision: z.string().optional(),
  /**
   * Where `messages` end in the run journal of `stream_id`: they hold nothing that journal delivers after `seq`, so a client
   * resumes that stream with `after_seq = seq` and renders the replay as-is. Null (no active run, or no journal to replay):
   * `messages` are the whole persisted transcript and a client attaches live without replay.
   */
  transcript_seq: z.object({ stream_id: z.string(), seq: z.number().int().nonnegative() }).nullable().optional(),
  /** The agent's display name: a named profile's own name, else the `bot_name` setting (TAL-458). */
  assistant_name: z.string().optional(),
  workspace_name: WorkspaceNameSchema,
  place_label: NullableString.optional().describe("The chat header place: its workspace label, else its profile display name, else null."),
  focus_path: NullableString.optional().describe('TAL-1458: the last non-null `focus_path` of the session\'s persisted tool calls, so a reopened chat shows its file before any stream event; null when none. TAL-1537: absolute paths inside the session workspace count.'),
  branched_from: BranchedFromSchema.nullable().optional().describe('TAL-454: the chat this one was branched from while it still loads (archived included); null for a compression continuation, a deleted or missing parent, and every other chat.'),
  unread_from_message_id: NullableString.optional().describe('TAL-2676: the `message_id` of the first standalone row (`_display: \'row\'`) added since the requesting profile last reported this chat viewed (`POST /api/talaria/viewed`); null when nothing is new, the chat was never viewed, or the viewed row is gone (a clear, truncation or retry replaced it, or it lies more than one page before the window). Only the chat-open read (`GET /api/session` with messages and no `msg_before`) carries it; older servers omit it.'),
  sidebar_group: BuiltinSidebarGroupKindSchema.extract(['scheduled', 'webhook']).nullable().optional().describe('TAL-2518: the automated group a cron or webhook session files under, the one `GET /api/sessions` gives its row; null for every other session, whose pinned or recent group only the list sets.'),
})
export type Session = z.infer<typeof SessionSchema>
export const SessionEnvelopeSchema = z.looseObject({ session: SessionSchema })

/** Sidebar row from `GET /api/sessions`. */

export const SessionRowSchema = z.looseObject({
  run_status: SessionSchema.shape.run_status,
  session_id: SessionIdSchema, title: z.string(), workspace: z.string().optional(), model: NullableString.optional(), created_at: UnixSeconds.optional(), updated_at: UnixSeconds.optional(), last_message_at: NullableNumber.optional(),
  message_count: z.number().optional(), pinned: z.boolean().optional(), archived: z.boolean().optional(), project_id: NullableString.optional(), profile: NullableString.optional(), is_streaming: IsStreamingSchema,
  is_cli_session: z.boolean().optional(), source_kind: SourceKindSchema, is_messaging_session: IsMessagingSessionSchema, sort_ts: SortTsSchema, cron_running: z.boolean().optional(), read_only: ReadOnlySchema, read_only_reason: ReadOnlyReasonSchema, owner_attachment: OwnerAttachmentSchema.optional(), can_branch: CanBranchSchema, can_pin: CanPinSchema, can_archive: CanArchiveSchema, can_delete: CanDeleteSchema, can_rename: CanRenameSchema, can_move: CanMoveSchema, can_duplicate: CanDuplicateSchema, can_share: CanShareSchema, attention: z.looseObject({ kind: z.string().optional(), count: z.number().optional() }).nullable().optional(),
  source_tag: NullableString.optional(), source_label: NullableString.optional(), session_source: NullableString.optional(), raw_source: NullableString.optional(), parent_session_id: NullableString.optional(),
  active_stream_id: ActiveStreamIdSchema, share_token: NullableString.optional(), share_url: NullableString.optional(), worktree_branch: NullableString.optional(), match_type: z.enum(['title', 'metadata', 'content']).optional(), match_preview: NullableString.optional(),
  match_message_idx: z.number().int().nonnegative().optional().describe('TAL-1922: on a content hit, the matched message\'s absolute index (the `_messages_offset` space of `GET /api/session`); omitted on title and metadata hits and when the transcript does not show that message on its own.'),
  match_message_key: z.string().optional().describe('TAL-1922: the `message_id` of the matched message, for `?msg=`; present exactly when `match_message_idx` is.'),
  project_name: NullableString.optional().describe('TAL-1472: the visible project name on the session list and its sidebar search, or null when no visible project is assigned.'),
  workspace_name: WorkspaceNameSchema,
  place_label: NullableString.optional().describe("The chat header place: its workspace label, else its profile display name, else null."),
  sidebar_group: SidebarGroupKindSchema.nullable().optional().describe('TAL-1534: the sidebar group `GET /api/sessions` and its sidebar search file the row under; null for an archived row outside `scheduled` and `webhook`. TAL-2518: other routes that return a session row set only `scheduled` or `webhook`, else null.'),
  sidebar_children: z.array(z.string()).optional().describe('TAL-2478: the ids of the listed rows nested under this one, in display order; clients render them under it and never nest by `sidebar_parent_session_id`. `GET /api/sessions` and its sidebar search set it; other routes omit it.'),
  sidebar_parent_session_id: NullableString.optional().describe('TAL-1151: the listed row this subagent row nests under (its nearest non-subagent ancestor, a compressed parent by its lineage tip, same profile); null when that row is not in the same response. A nested row files in its parent\'s project and source tab. `GET /api/sessions` and its sidebar search set it; older servers and other routes omit it.'),
  meta: z.array(z.union([z.string(), z.number().int()])).optional().describe('TAL-2153: the detailed row\'s second line, in display order: the model\'s name, the message count (the one number part, which clients format as a localized plural), the source when the chat did not start in Talaria, and the profile when the list spans profiles. `GET /api/sessions` and its sidebar search send it only while `sidebar_density` is `detailed`; clients join the parts as one line.'),
  visibility_setting: z.enum(OUTSIDE_SOURCE_SETTING_KEYS).nullable().optional().describe('TAL-2159: the Settings › Navigation switch that lists this row (its source, or for a subagent its parent\'s); null for a Talaria chat, which no switch hides. Clients hide the row at once while the user turns that switch off, and converge on the next list. `GET /api/sessions` and its sidebar search set it; other routes omit it.'),
  source_display_id: SidebarSourceIdSchema.nullable().optional().describe('TAL-3120: the canonical outside-source id (`cli`, `claude_code`, `messaging`, `cron`, `webhook`, `kanban`, or `source:<raw>`) governing this row (or for a subagent, its parent\'s); null for Talaria chats. Clients use it for optimistic updates on Settings changes. `GET /api/sessions` and its sidebar search set it; other routes omit it.'),
  access_provisional: z.boolean().optional().describe('TAL-2508: true when `read_only` and `can_branch` can change once `GET /api/session` claims or imports the session (CLI, Claude Code and messaging rows), so a client reloads that detail before trusting them; absent or false means they are final.'),
  sidebar_source: z.enum(['webui', 'cli']).optional().describe('TAL-1863: the source tab the row files in, the one verdict `webui_session_count`, `cli_session_count` and the `sidebar_source` request filter read. A subagent row takes its parent\'s tab, listed or not, in its own profile; with no resolvable parent it keeps its own (`webui`). `is_cli_session` stays false for a subagent. `GET /api/sessions` and its sidebar search set it; other routes omit it.'),
  ...ContextUsageFields,
})
export type SessionRow = z.infer<typeof SessionRowSchema>

/**
 * TAL-785: whether the Agent's `state.db` could serve the Agent session rows. `corrupt`: SQLite reports the file
 * damaged; `unavailable`: it could not be read for another reason (permissions, a lock, an I/O error); `outdated`: a
 * readable database from an older hermes-agent. `reason` explains a degraded state.
 */
export const AgentStorageSchema = z.object({ state: z.enum(['ok', 'corrupt', 'unavailable', 'outdated']), reason: z.string().nullable() })
export type AgentStorage = z.infer<typeof AgentStorageSchema>

export const SessionsListSchema = z.looseObject({
  sessions: z.array(SessionRowSchema).describe('Canonical display order (TAL-306): pinned first, then active (streaming or a pending prompt), then newest `sort_ts`, then `session_id`. Clients keep it.'), sidebar_reference_sessions: z.array(SessionRowSchema), server_time: z.number(), server_tz: z.string(), active_profile: z.string(), all_profiles: z.boolean(), include_archived: z.boolean(),
  archived_count: z.number().int(), archived_webui_count: z.number().int(), archived_cli_count: z.number().int(), other_profile_count: z.number().int(), cli_count: z.number().int(), webui_session_count: z.number().int(),
  cli_session_count: z.number().int(),
  // TAL-482: sidebar counts for the "Scheduled sessions" / "Webhook sessions" groups; `_truncated` means more exist than are listed.
  scheduled_session_count: z.number().int().nonnegative(), scheduled_sessions_truncated: z.boolean(),
  webhook_session_count: z.number().int().nonnegative(), webhook_sessions_truncated: z.boolean(),
  sidebar_groups: z.array(SidebarGroupSchema).describe('TAL-1534: the groups the `sessions` rows fill, in display order (archived rows fill only `scheduled` and `webhook`); a client captions only these.'),
  agent_storage: AgentStorageSchema.describe('Agent session storage health; a degraded state explains an empty or missing Agent session list.'),
  archived_limit: z.number().int().nullable().optional(), archived_offset: z.number().int().optional(),
  has_unprojected: z.boolean().describe('TAL-2478: a row of the requested source and archive state has no project, before the `project_id` filter; clients offer the Unassigned filter only then.'),
})
export type SessionsList = z.infer<typeof SessionsListSchema>

export const SessionStatusSchema = z.looseObject({
  activity_phase: SessionActivityPhaseSchema.optional(),
  session_id: SessionIdSchema, title: z.string().optional(), active_stream_id: ActiveStreamIdSchema, active_turn_origin: ActiveTurnOriginSchema, agent_running: IsStreamingSchema, is_streaming: IsStreamingSchema, read_only: ReadOnlySchema, read_only_reason: ReadOnlyReasonSchema, owner_attachment: OwnerAttachmentSchema.optional(), message_count: z.number().optional(), model: NullableString.optional(),
  profile: NullableString.optional(), workspace: z.string().optional(), input_tokens: z.number().optional(), output_tokens: z.number().optional(), total_tokens: z.number().optional(), estimated_cost: NullableNumber.optional(), updated_at: UnixSeconds.optional(),
})
export type SessionStatus = z.infer<typeof SessionStatusSchema>
export const SessionUsageSchema = z.looseObject({ plan_gauge: PlanGaugeSchema.nullable().optional(), ...PromptCacheStatusFields, input_tokens: z.number().optional(), output_tokens: z.number().optional(), total_tokens: z.number().optional(), estimated_cost: NullableNumber.optional(), model: NullableString.optional() })

export const ProjectSchema = z.looseObject({
  project_id: z.string(), name: z.string(), color: z.string().nullable().optional(), profile: NullableString.optional(), created_at: z.number().optional(),
  // TAL-1032 bindings and the catalog entry the bound pair selects; see docs/CONTRACTS.md "Project chat defaults" (no describe: it ships in the client).
  workspaces: z.array(z.string()).optional(), default_workspace: NullableString.optional(), model: NullableString.optional(), model_provider: NullableString.optional(),
  model_option_id: NullableString.optional(),
})
export const ProjectsSchema = z.looseObject({ projects: z.array(ProjectSchema), active_profile: z.string(), all_profiles: z.boolean(), other_profile_count: z.number().int() })
/** TAL-2673: an Agent delete that did not commit refuses the whole delete instead; this flag is only the pending file cleanup. */
export const StateDbCleanupFailedSchema = z.boolean().describe('The Agent delete committed, but its transcript file cleanup did not finish; the next delete retries it.')
export const SessionDeleteResultSchema = z.looseObject({ ok: z.literal(true), state_db_cleanup_failed: StateDbCleanupFailedSchema.optional() })

// ── chat ─────────────────────────────────────────────────────────────────

/** `voice_turn` (TAL-801): the turn was spoken (an App voice note), so the Agent runs it on `auxiliary.voice_chat`. */
export const ChatStartRequestSchema = z.looseObject({
  submission_id: z.string().min(1).max(128).optional().describe('Stable admission identity: a native owner deduplicates by it, and the server reports it as the session\'s `active_submission_id` while the turn it started runs (TAL-3095). Reuse only for an exact retry of the same submission.'),
  request_id: z.uuid().optional().describe('TAL-3596: the client\'s own id for this message, new for every message and reused for every retry of it. The server admits it once per session, also across a restart: a repeat starts nothing and answers with the running turn\'s `stream_id`, or with `status: settled` once that turn ended. A repeat is recognised while its row is in the transcript, and after Undo, Edit or Clear took the row away while the id is among the session\'s last 100 admitted request and steer ids. It stands in for `submission_id`. Omitted, every start is a new turn.'),
  session_id: SessionIdSchema, message: z.string().optional(), model: z.string().nullable().optional(), model_provider: z.string().nullable().optional(), workspace: z.string().nullable().optional(), profile: z.string().nullable().optional(),
  explicit_model_pick: z.boolean().optional(), attachments: z.array(z.union([AttachmentSchema, z.string()])).optional(), moa_config: z.boolean().optional(), regenerate: z.boolean().optional(), regeneration_revision: z.string().optional(),
  voice_turn: z.boolean().optional(),
  /** TAL-818: this client renders `connect_card`, so a `manage_connections` call waits on the card; without it the Agent answers with plain links. */
  connect_card: z.boolean().optional(),
  /** The starting client renders the masked `skill_secret` prompt; omitted by older and native clients. */
  skill_secret: z.boolean().optional(),
  /** TAL-1881: from `/api/session/retry`; the turn runs the prompt the server held, in place of `message`. */
  retry_token: z.string().min(1).max(128).optional(),
})
export type ChatStartRequest = z.infer<typeof ChatStartRequestSchema>
/** Accepted turn. `stream_id` is the owner identity for the SSE connection. */
export const ChatStartResponseSchema = z.looseObject({
  owner_attachment: OwnerAttachmentSchema.optional(), admission_id: z.string().optional(),
  stream_id: z.string().optional(), session_id: SessionIdSchema.optional(), turn_id: z.string().optional(), user_message_id: z.union([z.string(), z.number()]).nullable().optional(), pending_started_at: z.number().nullable().optional(),
  title: z.string().optional(), effective_model: z.string().optional(), effective_model_provider: z.string().optional(), queued: z.boolean().optional(), ok: z.boolean().optional(),
  status: z.string().optional().describe('`suppressed` (with a `reason`): nothing to run. `settled` (TAL-3596): this `request_id` was already admitted and its turn has ended; `user_message_id` names its saved row, null when the transcript the server serves does not hold it: Undo, Edit or Clear took it away, or an owner chat\'s history is too long or could not be read. The message ran either way, so do not send it again.'),
  reason: z.string().optional(), session: SessionSchema.optional(),
})
export type ChatStartResponse = z.infer<typeof ChatStartResponseSchema>
/**
 * `active` is whether this stream's channel is still live. `blocking_stream_id` (TAL-622) is the run that still holds the
 * stream's session: this run while it unwinds after a Stop, or a successor such as a goal continuation. A session delete
 * answers 409 while it is set, so a client draining a session before deleting it waits until it is null.
 */
export const StreamStatusSchema = z.looseObject({ activity_phase: SessionActivityPhaseSchema.optional(), active: z.boolean(), stream_id: z.string(), replay_available: z.boolean().optional(), journal: Json.optional(), blocking_stream_id: z.string().nullable() })
export type StreamStatus = z.infer<typeof StreamStatusSchema>
/**
 * TAL-424: a pending steer is no longer pending without the Agent taking it: Edit and Cancel by the user, `stopped` by a
 * Stop or a refused follow-up turn (`text` goes back to the composer), or `followup` once the server has sent it as the
 * next turn. `steer_id` is null for text another surface queued with the Agent.
 */
export const SteerWithdrawnSchema = z.object({ steer_id: z.string().nullable(), reason: z.enum(['edit', 'cancel', 'stopped', 'followup']), text: z.string() })
export type SteerWithdrawn = z.infer<typeof SteerWithdrawnSchema>
/**
 * `withdrawn_steers` (TAL-426): the steers this Stop withdrew, the same `steer_withdrawn` (stopped) the stream carries, so
 * a client that stops reading the stream once the Stop answers still gives its own text back.
 */
export const CancelResponseSchema = z.looseObject({ activity_phase: SessionActivityPhaseSchema.optional(), ok: z.boolean(), cancelled: z.boolean(), stream_id: z.string().optional(), withdrawn_steers: z.array(SteerWithdrawnSchema).optional(), error: z.string().optional() })
export const SteerWithdrawRequestSchema = z.object({ session_id: SessionIdSchema, steer_id: z.string().min(1), reason: z.enum(['edit', 'cancel']) })
export type SteerWithdrawRequest = z.infer<typeof SteerWithdrawRequestSchema>
/** `withdrawn: false` when the steer is unknown, already taken by the Agent (it then settles as consumed), or being sent. */
export const SteerWithdrawResponseSchema = z.object({ withdrawn: z.boolean(), text: z.string().optional() })
export const SteerSendNowRequestSchema = z.object({ session_id: SessionIdSchema, steer_id: z.string().min(1) })
/** The server decides why Send now did or did not deliver. `redirected` remains for older clients. */
export const SteerSendNowResponseSchema = z.object({ redirected: z.boolean(), outcome: z.enum(['delivered', 'next_step', 'not_running', 'taken', 'failed']) })
export type SteerSendNowResponse = z.infer<typeof SteerSendNowResponseSchema>

export const SteerIdSchema = z.string().optional().describe('The client\'s own id for this steer, 1-128 URL-safe characters. TAL-3596: the server delivers it once; a repeat answers with the first result, unless that was a refusal, which delivered nothing.')
/** `text` is delivered to the running agent; `display_text` is what the transcript shows. */
export const SteerRequestSchema = z.looseObject({ session_id: SessionIdSchema, text: z.string().min(1), display_text: z.string().optional(), steer_id: SteerIdSchema })
/** `accepted: false` with a `fallback` reason means the message was not delivered; the caller keeps the draft. */
/** TAL-460: a steer sent while a background turn runs starts the user's own turn instead; `started_turn` is its start response. */
export const SteerResponseSchema = z.looseObject({ accepted: z.boolean(), fallback: NullableString.optional(), stream_id: NullableString.optional(), steer_id: z.string().optional(), started_turn: ChatStartResponseSchema.optional(),
  outcome_unknown: z.boolean().optional().describe('The steer lost its acknowledgment and may have landed; `accepted` is false only because it is unconfirmed.') })
export type SteerResponse = z.infer<typeof SteerResponseSchema>

/**
 * TAL-2333: the call an approval holds, with its tool row's display fields (`ToolDisplayFields`). `args_fields` is absent for
 * a `shell` call, whose `command` the card shows instead, and when the arguments are not an object.
 */
export const ApprovalToolSchema = z.object({ name: z.string(), kind: ToolKindSchema, target: z.string(), verb: ToolDisplayFields.verb, app: ToolDisplayFields.app, args_fields: ToolDisplayFields.args_fields, activity_unnamed: ToolDisplayFields.activity_unnamed })
export type ApprovalTool = z.infer<typeof ApprovalToolSchema>
/**
 * TAL-974: what Allow session and Always allow cover, from the Agent's pattern keys. `kind` picks the clients' sentence;
 * `subject` is what it names: the Agent's danger description for `command_pattern`, the tool for `tool_rule`, the action and
 * mode for `computer_use`, null otherwise. TAL-3324: `scheduled_jobs` covers new jobs that only message the user. `always_is_session_only`: every key is a security finding, which an Always answer
 * keeps for this session only; false whenever Always saves any key permanently.
 */
export const ApprovalScopeSchema = z.object({
  kind: z.enum(['command_pattern', 'tool_rule', 'python', 'browser_code', 'ssh_config', 'computer_use', 'security_finding', 'scheduled_jobs', 'unknown']),
  subject: z.string().nullable(),
  always_is_session_only: z.boolean(),
})
export type ApprovalScope = z.infer<typeof ApprovalScopeSchema>
/**
 * TAL-2022: an AI summary of what the approval's command does, in the server's language. `pending` while the server
 * generates it (only this line shows a busy state), `ready` with its `text`, `unavailable` when no model answered.
 */
export const ApprovalExplanationSchema = z.object({ state: z.enum(['pending', 'ready', 'unavailable']), text: z.string().optional() })
export type ApprovalExplanation = z.infer<typeof ApprovalExplanationSchema>
/** TAL-3324: one scheduled job a `schedule` approval asks about; `index`, from 1, is what an answer's `include` names. */
export const ApprovalJobSchema = z.object({ index: z.number().int().positive(), name: z.string(), summary: z.string() })
export type ApprovalJob = z.infer<typeof ApprovalJobSchema>
export const ApprovalPendingSchema = z.looseObject({
  allowed_choices: z.array(z.enum(['once', 'session', 'always', 'deny']))
    .describe('The answers this approval accepts: all four when its owner named none (TAL-2481), empty when it offered none Talaria can send.'),
  can_enable_yolo: z.boolean().optional(),
  can_deny_with_instruction: z.boolean().optional()
    .describe('This approval offers deny and its turn can take a steer, so a deny may carry an instruction. Absent means no.'),
  tool_call_id: z.string().optional()
    .describe('The running tool call this approval holds, the `id` of its `tool` frame. Absent when the Agent names none.'),
  tool: ApprovalToolSchema.optional()
    .describe('TAL-2333: the held call as its tool row shows it, which the card draws as its header. Absent when the approval names no call this server saw start.'),
  head_id: z.string().optional()
    .describe('The identity Relay publishes as `approvalHeadId` for this approval, so a Live Activity answers only the approval it showed (TAL-1463). Absent without an `approval_id`.'),
  action_text: z.string().optional()
    .describe('What this approval runs on one line, its command or else its description, whole and at most 80 characters: the text a one-tap Allow on a notification or Live Activity sits beside (TAL-1469). Absent when the approval names neither, the text is longer, or `once` is not an allowed choice.'),
  description: z.string().optional()
    .describe('TAL-2333: what the approval asks, the Agent\'s description, else its question, else its reason. Clients show only this.'),
  allow_text: z.string().nullable().optional()
    .describe('TAL-2333: the whole text an Allow outside the card (Siri, Shortcuts) confirms: the command, else the Agent\'s own description, never its question or reason. Null when it names neither, so the user reviews it in the chat. Absent on an older server, whose `description` is the Agent\'s own.'),
  scope: ApprovalScopeSchema.nullable().optional()
    .describe('TAL-974: what Allow session and Always allow cover. Null when Allow session is not offered or the Agent named no pattern key; absent on an older server.'),
  explanation: ApprovalExplanationSchema.optional()
    .describe('TAL-2022: the "in plain words" line under the command. Absent while the `explain_approvals` setting is off, when the approval names no command or description, and on an older server.'),
  approval_kind: z.enum(['schedule', 'schedule_edit']).optional()
    .describe('TAL-3324: this approval saves new scheduled jobs (`schedule`) or changes one (`schedule_edit`); its `description` says which, and it has no `command`. Absent for every other approval.'),
  jobs: z.array(ApprovalJobSchema).min(1).optional()
    .describe('TAL-3324: the jobs a `schedule` approval saves. An answer other than deny may keep some of them with `include`. Absent when the approval lists none.'),
  approval_id: z.string().optional(), session_id: z.string().optional(), command: z.string().optional(), title: z.string().optional(), name: z.string().optional(), kind: z.string().optional(),
  reason: z.string().optional(), action: z.string().optional(), question: z.string().optional(), status: z.string().optional(), pending_count: z.number().optional(), run_id: z.string().optional(), mirror_token: z.string().optional(),
})
export type ApprovalPending = z.infer<typeof ApprovalPendingSchema>
export const PromptWithdrawalSchema = z.object({
  kind: z.enum(['approval', 'clarify']),
  reason: z.enum(['timeout', 'stopped', 'shutdown']),
})
export type PromptWithdrawal = z.infer<typeof PromptWithdrawalSchema>
export const PromptWithdrawalField = PromptWithdrawalSchema.nullable().optional()

export const ApprovalPendingEnvelopeSchema = z.looseObject({ pending: ApprovalPendingSchema.nullable(), pending_count: z.number().int(), withdrawn: PromptWithdrawalField })
export const ApprovalChoiceSchema = z.enum(['once', 'session', 'always', 'deny'])
export const ApprovalRespondRequestSchema = z.looseObject({ session_id: SessionIdSchema, choice: ApprovalChoiceSchema, approval_id: z.string().optional(), instruction: z.string().optional(),
  steer_id: z.string().optional().describe('TAL-3603: the client\'s own id for a direct chat\'s `instruction`, 1-128 URL-safe characters. `steer_withdrawn` names it when its text comes back, which can be before this request answers.'),
  command: z.string().optional(), yolo: z.boolean().optional(), run_id: z.string().optional(), mirror_token: z.string().optional(),
  include: z.array(z.number().int().positive()).optional()
    .describe('TAL-3324: the `index` of each of the approval\'s `jobs` to save. Omitted saves every job; a deny ignores it. An empty list, or an index the approval does not list, is refused with 400.') })
export const ApprovalRespondResponseSchema = z.looseObject({ ok: z.boolean(), choice: z.string().optional(), yolo_enabled: z.boolean().optional(), stale_cleared: z.boolean().optional(), error: z.string().optional(), pending_count: z.number().optional(),
  instruction_outcome: z.enum(['steered', 'queued', 'unconfirmed']).optional()
    .describe('Where a deny\'s instruction went: into the running turn, queued next in this session, or unknown because the steer lost its acknowledgment (it may have landed, so it is not sent again). An instruction nothing took or stored fails the request instead.') })
export type ApprovalInstructionOutcome = NonNullable<z.infer<typeof ApprovalRespondResponseSchema>['instruction_outcome']>

export const ClarifyChoiceSchema = z.union([z.string(), z.looseObject({ label: z.string().optional(), value: z.string().optional(), text: z.string().optional() })])
/** One question the client asks, in server order; answers are keyed by `qid`. A single-question prompt is one `q0` step. */
export const ClarifyStepSchema = z.looseObject({ qid: z.string(), question: z.string(), choices: z.array(z.string()), multi_select: z.boolean(),
  answered: z.boolean().optional().describe('TAL-1271: a gateway-owned batch question the owner already holds an answer for; it stays editable until the last answer.') })
export type ClarifyStep = z.infer<typeof ClarifyStepSchema>
/** Keyed step answers; a multi-select step takes a list. The server shapes them into the Agent's reply. */
export const ClarifyAnswersSchema = z.record(z.string(), z.union([z.string(), z.array(z.string())]))
export type ClarifyAnswers = z.infer<typeof ClarifyAnswersSchema>
/** TAL-887: one input of a password-manager prompt, answered under its `key`; a `secure` input is masked. */
export const VaultPromptFieldSchema = z.object({ key: z.enum(['master_password', 'identifier', 'password', 'code', 'secret']), secure: z.boolean() })
export type VaultPromptField = z.infer<typeof VaultPromptFieldSchema>
/**
 * TAL-887: the Agent asks for a password manager's master password (`vault_unlock`), a login to save for the page it is
 * on (`vault_save_login`), a one-time code (`vault_code`), a skill environment secret (`skill_secret`), or, through the
 * `harness` toolset's `request_secret`, any profile environment secret the agent names (`agent_secret`, TAL-1969). Clients
 * answer through `/api/clarify/respond` with keyed `answers`, or `decline`; an empty answer, a decline, a cancel and
 * `timeout_at` all resolve it unanswered. Answers never enter chat, logs, streams, or responses. Skill and agent secrets are
 * saved only to the invoking profile; the server writes an agent secret itself, so the Agent never holds the answer.
 */
export const VaultPromptSchema = z.object({
  kind: z.enum(['vault_unlock', 'vault_save_login', 'vault_code', 'skill_secret', 'agent_secret']),
  backend: z.string().nullable().describe('The password manager (`vault_unlock`).'),
  display_name: z.string().nullable().describe('Its display name (`vault_unlock`).'),
  origin: z.string().nullable().describe('The page origin the login is saved for (`vault_save_login`).'),
  site: z.string().nullable().describe('The site, by host (`vault_save_login`, `vault_code`).'),
  hint: z.string().nullable().describe('Where the code was sent, when the Agent says (`vault_code`).'),
  skill: z.object({ env_var: z.string(), skill_name: z.string(), help: z.string().nullable(), required_for: z.string().nullable() }).optional().describe('Profile-local environment setup metadata (`skill_secret`).'),
  secret: z.object({
    env_name: z.string().describe('The profile `.env` name the answer is saved under.'),
    purpose: z.string().describe('Why the agent asks, as it sent it.'),
    optional: z.boolean().describe('The agent can continue without it.'),
    existed_before: z.boolean().describe('The name already has a value, which a save replaces.'),
  }).optional().describe('The environment secret the agent asks for (`agent_secret`).'),
  fields: z.array(VaultPromptFieldSchema).describe('The inputs to show; empty when this viewer cannot answer.'),
  can_answer: z.boolean().optional().describe('False when this viewer may not answer: only the server owner answers an `agent_secret`. Absent means true.'),
  timeout_at: z.number().describe('Unix seconds when the Agent stops waiting.'),
})
export type VaultPrompt = z.infer<typeof VaultPromptSchema>
export const ClarifyPendingSchema = z.looseObject({
  steps: z.array(ClarifyStepSchema).optional(),
  head_id: z.string().optional()
    .describe('The identity Relay publishes as `inputHeadId` for this question, so a notification\'s Reply answers only the question it named (TAL-1469). Absent without a `clarify_id`.'),
  vault: VaultPromptSchema.optional(),
  clarify_id: z.string().optional(), session_id: z.string().optional(), question: z.string().optional(), description: z.string().optional(), choices: z.array(ClarifyChoiceSchema).optional(), title: z.string().optional(),
  name: z.string().optional(), kind: z.string().optional(), reason: z.string().optional(), action: z.string().optional(), status: z.string().optional(), raw_preview: z.string().optional(), timeout_at: z.number().optional(),
  timeout_seconds: z.number().optional(), pending_count: z.number().optional(), index: z.number().optional(), total: z.number().optional(),
})
export type ClarifyPending = z.infer<typeof ClarifyPendingSchema>
export const ClarifyPendingEnvelopeSchema = z.looseObject({ pending: ClarifyPendingSchema.nullable(), pending_count: z.number().int(), withdrawn: PromptWithdrawalField })
export const ClarifyRespondRequestSchema = z.looseObject({ session_id: SessionIdSchema, answers: ClarifyAnswersSchema.optional(), response: z.string().optional(), answer: z.string().optional(), choice: z.string().optional(), clarify_id: z.string().optional(), decline: z.boolean().optional() })
export const ClarifyRespondResponseSchema = z.looseObject({ ok: z.boolean(), response: z.string().optional(), error: z.string().optional(), stale: z.boolean().optional() })

export const DraftSchema = z.looseObject({ text: z.string(), files: z.array(Json) })
export const DraftResponseSchema = z.looseObject({ ok: z.literal(true), draft: DraftSchema, draft_version: z.string().nullable(), unchanged: z.boolean().optional() })
/** At most this many attachments ride one chat message; the server names each in the prompt (TAL-276, TAL-635). */
export const MAX_CHAT_ATTACHMENTS = 20
export const UploadResponseSchema = z.looseObject({ filename: z.string(), path: z.string(), size: z.number(), mime: z.string(), is_image: z.boolean().optional(), kind: AttachmentSchema.shape.kind, rollback_token: z.string().optional(), named_in_prompt: z.boolean().optional(), max_attachments_per_message: z.number().int().positive().optional() })
export type UploadResponse = z.infer<typeof UploadResponseSchema>
export const GoalViewSchema = z.looseObject({ text: z.string().optional(), state: z.string().optional(), status: z.string().optional(), turns: z.number().optional(), max_turns: z.number().optional(), reason: z.string().optional() })
export const GoalResponseSchema = z.looseObject({ ok: z.boolean().optional(), action: z.string().optional(), goal: GoalViewSchema.nullable().optional(), message: z.string().optional(), message_key: z.string().optional(), stream_id: z.string().optional(), status: z.string().optional(), reason: z.string().optional() })
/**
 * TAL-372: one piece of background work a session owns, the same record for every client, reload and restart.
 * - `task_id` is stable: the delegation unit's id, the process id, or the `/background` task id.
 * - `status` `attention` is a stalled agent or a matched watch; `unknown` is running work the Agent cannot confirm now.
 * - `title` is the goal, command or prompt (one line, never output); `agents` counts a delegation's subagents.
 * - `result_available` means `GET /api/background/result` returns its full result.
 * - `pinned` puts it in the chat's background tray: running work, and a finished `/background` result until dismissed.
 * - `dismissible` offers Dismiss: a finished `/background` result, or work nobody can confirm (`unknown`).
 * - `active`: not settled yet (running, attention or unknown); clients keep refreshing while any record is active.
 */
export const BackgroundTaskSchema = z.object({
  launch_state: SideLaunchStateSchema.optional().describe('Native launch receipt state. Unknown work must never be resent automatically.'),
  task_id: z.string(),
  kind: z.enum(['delegation', 'process', 'background_command']),
  status: BackgroundLinkSchema.shape.status,
  title: z.string(),
  started_at: z.number().nullable(),
  updated_at: z.number(),
  completed_at: z.number().nullable(),
  result_available: z.boolean(),
  /** TAL-494: each subagent session a delegation ran, by its goal: a read-only transcript to open. */
  child_sessions: z.array(z.object({ goal: z.string(), session_id: SessionIdSchema })),
  exit_code: z.number().int().nullable(),
  agents: BackgroundLinkSchema.shape.agents.nullable(),
  pinned: z.boolean(),
  dismissible: z.boolean(),
  /** TAL-1172: confirmed running work this session may stop. TAL-1336: a native-owner row stops through its owner. */
  can_stop: z.boolean().optional(),
  /** TAL-1336: a native-owner subagent that takes a steering message now. */
  can_steer: z.boolean().optional(),
  waiting: z.literal(true).optional().describe('TAL-3370: a native-owner subagent that has not started: it waits for a free slot (Hermes Agent v1.1.1). Its `status` stays `running`, so a client without this field shows live work it can stop; `started_at` is null and `worker_count` leaves it out. Absent once it starts, and from an older server.'),
  active: z.boolean(),
  process_id: z.string().optional().describe("TAL-2340: a `process` record's Agent process id, which the tool row that started it names as `process_id`."),
  output_tail: z.string().optional().describe('TAL-2340: while a `process` record runs, its latest output line (escape sequences removed, redacted, at most 200 characters), which its tool row shows under it. Absent once it ends or before it prints.'),
})
export type BackgroundTask = z.infer<typeof BackgroundTaskSchema>
/**
 * TAL-1579: an advisory summary of the session's delegations, never a guarantee that nothing arrives later.
 * - `availability`: `available` (counts are exact, zero included), `unknown` (the ledger could not be read; counts null),
 *   or `unsupported` (a native-owner session, whose owner does not report delivery; counts null).
 * - `running_count`: delegations still running; `awaiting_delivery_count`: finished ones whose completion has not reached the
 *   session yet. Both count every ledger row, beyond the listed tasks.
 * - `memory_live`: the Agent's live registry holds running work for the session (null when it cannot say); never added to the counts.
 * - `visible`: clients show the summary; `refresh`: clients keep refreshing while it is true.
 */
export const DelegationStatusSchema = z.object({
  availability: z.enum(['available', 'unknown', 'unsupported']),
  running_count: z.number().int().nonnegative().nullable(),
  awaiting_delivery_count: z.number().int().nonnegative().nullable(),
  memory_live: z.boolean().nullable(),
  visible: z.boolean(),
  refresh: z.boolean(),
})
export type DelegationStatus = z.infer<typeof DelegationStatusSchema>
/**
 * `agent_available: false` when the Agent could not be asked: running work then shows `unknown`. Reading never consumes a
 * result. `agents_working` (TAL-373): a delegation is running or needs attention, whatever `kind` the list is narrowed to;
 * the chat's side panel opens on Agents for it. Absent from servers before TAL-373. `delegation_status` (TAL-1579) is
 * absent from servers before TAL-1579. `owner_work` (TAL-1336), on a native-owner chat only: whether its owner's
 * processes and subagents are in `tasks` (`available`), run in a worker the owner cannot project (`unsupported`), or could
 * not be read now (`unavailable`).
 */
export const BackgroundTasksResponseSchema = z.object({ activity_phase: SessionActivityPhaseSchema.optional(), session_id: z.string(), tasks: z.array(BackgroundTaskSchema),
  pinned_count: z.number().int().nonnegative().describe('TAL-1531: how many of `tasks` are pinned; every client shows this count. Absent from older servers.'),
  agent_available: z.boolean(), agents_working: z.boolean().optional(),
  worker_count: z.number().int().nonnegative().max(9_999).optional().describe('TAL-1422: running subagents (not `waiting` ones), processes and `/background` tasks across every kind, the count a Live Activity shows. Absent from older servers.'),
  delegation_status: DelegationStatusSchema.optional(), owner_work: z.enum(['available', 'unsupported', 'unavailable']).optional() })
export const BackgroundTaskResultSchema = z.object({ task_id: z.string(), text: z.string(), launch_state: SideLaunchStateSchema.optional() })
export type BackgroundTaskResult = z.infer<typeof BackgroundTaskResultSchema>
export const BackgroundDismissRequestSchema = z.object({ session_id: SessionIdSchema, task_id: z.string().min(1) })
export const BackgroundStopResponseSchema = z.object({ outcome: z.enum(['stopped', 'not_running', 'not_found']) })
/** TAL-1336: a steering message for one native-owner subagent; `rejected` means no running child took it. */
export const BackgroundSteerRequestSchema = BackgroundDismissRequestSchema.extend({ text: z.string().trim().min(1).max(4000) })
export const BackgroundSteerResponseSchema = z.object({ outcome: z.enum(['queued', 'rejected', 'not_found']) })
export const BackgroundDismissResponseSchema = z.object({ ok: z.literal(true), task: BackgroundTaskSchema })
export const ShareCreateResponseSchema = z.looseObject({ ok: z.literal(true), share: z.looseObject({ token: z.string(), url: z.string(), title: z.string(), message_count: z.number().int(), created_at: z.number(), updated_at: z.number() }), session: SessionRowSchema })
export const ShareMessageSchema = z.looseObject({ role: z.string(), content: z.union([z.string(), z.null(), z.array(Json)]).optional() })
export const ShareSchema = z.looseObject({ title: z.string(), messages: z.array(ShareMessageSchema), message_count: z.number().int(), created_at: z.number().optional(), updated_at: z.number().optional(), model: NullableString.optional() })
export const ShareReadSchema = z.looseObject({ share: ShareSchema })

export const SourceReferenceSearchSchema = z.object({
  sessions: z.array(SessionRowSchema.extend({ source_reference: SourceReferenceSchema })),
  active_profile: z.string(), max_sources: z.number().int(),
})

/** The Agent's canonical profile id grammar (`hermes_constants.PROFILE_ID_RE`); `default` and every root alias match it. */
export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const SessionNewRequestSchema = z.looseObject({
  title: z.string().optional(), workspace: z.string().optional(), workspace_inherited_from_prev_session: z.boolean().optional(), model: z.string().nullable().optional(),
  model_provider: z.string().nullable().optional().describe("TAL-2505: sent without `model`, the chat starts on this provider's first catalog model; a provider the catalog does not list starts it on the profile default."),
  profile: z.union([z.literal(''), z.string().regex(PROFILE_ID_RE)]).nullable().optional().describe('TAL-2257: a profile id, or empty/null/absent for the active profile; any other string is refused before anything is created.'),
  prev_session_id: z.string().optional(), project_id: z.string().nullable().optional(), worktree: Json.optional(), enabled_toolsets: z.array(z.string()).nullable().optional(), parent_session_id: z.string().optional(),
  execution_mode: ExecutionModeSchema.optional().describe('TAL-1040: `ignore_config` and `safe` start the session through the Agent owner; omitted means normal.'),
  request_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional().describe('TAL-1040: stable creation identity for a diagnostic or referenced chat. Reuse it only to retry the same creation.'),
  source_references: z.array(SourceReferenceSchema).max(MAX_SOURCE_REFERENCES).optional().describe('Same-profile search pointers. Nonempty selections require request_id; unavailable or changed identities refuse creation.'),
})
/**
 * `streaming` (TAL-802): live dictation over `TRANSCRIBE_STREAM_PATH` would open for this profile (`stt.streaming` on, a live provider wire).
 * `warm_supported` (TAL-916): a client starting a recording should `POST /api/transcribe/warm` so the engine loads while the user speaks.
 */
export const TranscribeCapabilitySchema = z.looseObject({ ok: z.literal(true), available: z.boolean(), provider: z.string(), streaming: z.boolean(), warm_supported: z.boolean() })
/** TAL-906: what read-aloud speaks for a message; clients play it as is. */
export const SpeechPrepareSchema = z.object({ spoken_text: z.string() })
/**
 * TAL-3085: why speech synthesis failed. `tts_quota_exceeded` and `tts_auth_failed` are the provider's permanent refusals
 * (its credits are used up, or it rejects the key): retrying fails the same way until the operator fixes the account.
 * `tts_failed` is any other failure, which may pass on a retry. The provider's own message is never sent.
 */
export const TtsFailureConditionSchema = z.enum(['tts_quota_exceeded', 'tts_auth_failed', 'tts_failed'])
export type TtsFailureCondition = z.infer<typeof TtsFailureConditionSchema>
/** The failure conditions no retry fixes. */
export const PERMANENT_TTS_FAILURES: ReadonlySet<TtsFailureCondition> = new Set(['tts_quota_exceeded', 'tts_auth_failed'])
/** TAL-3085: the JSON body of a failed `POST /api/tts` or a speech stream that failed before its first audio. */
export const TtsFailureSchema = z.object({ error: z.string(), condition: TtsFailureConditionSchema })
export type TtsFailure = z.infer<typeof TtsFailureSchema>
/**
 * TAL-2854: the profile's speaking voice (Settings › Speech). `providers` are the engines this profile can speak with, with
 * the Agent's labels. `key_supported`: the engine takes an API key the server can save; `key_set`: the Agent resolves one
 * (the key itself is never sent). `voice_supported`: the engine's voice and model are chosen here (ElevenLabs), with
 * `voice_name` when the voice was picked from search, and `model_options` in display order, `fastest` marking Talk mode's
 * pick. `voice_search_available`: `GET /api/speech/voices` answers (ElevenLabs with a key, on an Agent with voice search);
 * otherwise the voice is typed as an ID. `voice_filters` lists the available voice search options in display order.
 */
export const SpeechVoiceSchema = z.object({
  provider: z.string().nullable().describe("The profile's `tts.provider`; null when it names none, which `/api/tts` refuses with `tts_unconfigured`."),
  providers: z.array(z.object({ id: z.string(), label: z.string() })),
  key_supported: z.boolean(),
  key_set: z.boolean(),
  voice_supported: z.boolean(),
  voice_id: z.string().nullable(),
  voice_name: z.string().nullable(),
  model_id: z.string().nullable(),
  model_options: z.array(z.object({ id: z.string(), label: z.string(), fastest: z.boolean() })),
  voice_search_available: z.boolean(),
  voice_filters: z.object({ gender: z.array(z.string()), age: z.array(z.string()), language: z.array(z.string()) })
    .describe('Voice search filter values in display order. Each list is empty when voice search is unavailable.'),
})
export const SpeechVoiceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
/** TAL-2854: change any of the profile's engine, ElevenLabs voice (with the name search showed) and model. */
export const SpeechVoiceSetSchema = z.object({
  provider: z.string().min(1).max(64).optional(),
  voice_id: SpeechVoiceIdSchema.optional(),
  voice_name: z.string().trim().min(1).max(120).optional(),
  model_id: z.string().min(1).max(64).optional(),
}).refine((input) => input.provider !== undefined || input.voice_id !== undefined || input.model_id !== undefined, { message: 'Choose an engine, voice or model' })
/** TAL-2854: one page of ElevenLabs voices; `page` is the previous page's `next_page`. */
export const SpeechVoicesQuerySchema = z.object({
  source: z.enum(['account', 'library']),
  query: z.string().max(200).optional(),
  gender: z.string().max(40).optional(),
  age: z.string().max(40).optional(),
  accent: z.string().max(40).optional(),
  language: z.string().max(40).optional(),
  page: z.string().max(200).optional(),
})
export const SpeechVoicesSchema = z.object({
  voices: z.array(z.object({ voice_id: z.string(), name: z.string(), detail: z.string().nullable(), preview_url: z.string().nullable() })),
  next_page: z.string().nullable(),
})
export type SpeechVoice = z.infer<typeof SpeechVoiceSchema>
export type SpeechVoiceSet = z.infer<typeof SpeechVoiceSetSchema>
export type SpeechVoicesQuery = z.infer<typeof SpeechVoicesQuerySchema>
export type SpeechVoices = z.infer<typeof SpeechVoicesSchema>
/**
 * `POST /api/transcribe`: the recording's transcript; `filtered` (TAL-917) when the server emptied a phrase Whisper invents on silent audio.
 * `no_speech` (TAL-1608): the provider ran cleanly and produced no transcript.
 */
export const TranscribeResponseSchema = TranscribeResultSchema.loose().extend({ ok: z.literal(true), no_speech: z.boolean().default(false) })

// ── settings, profiles, models, providers ───────────────────────────────

/** TAL-411: the request profile's quota urgency thresholds. A save patches the fields it sends, each rounded and clamped to its range (TAL-2136), and clamps critical to at most warning. */
export const QuotaThresholdsSchema = z.object({
  warning_remaining_percent: z.number().int().min(1).max(99), critical_remaining_percent: z.number().int().min(0).max(99), pace_tolerance_percent: z.number().int().min(0).max(25),
  pace_warning_burn_rate_percent: z.number().int().min(100).max(300), pace_critical_burn_rate_percent: z.number().int().min(100).max(400), pace_minimum_elapsed_hours: z.number().int().min(0).max(72),
})
export type QuotaThresholds = z.infer<typeof QuotaThresholdsSchema>
/** TAL-1075: where a browser goes after sign-in, resolved by the server against the page's mount exactly once. */
export const LoginRedirectSchema = z.object({ redirect_path: z.string().describe('Same-origin path-absolute destination for a browser sign-in, mounted exactly once.') })
export const LoginResponseSchema = z.looseObject({ ok: z.literal(true), message: z.string().optional(), ...LoginRedirectSchema.shape })
/** TAL-1569: Talaria Web update channels, in display order. Nightly is a daily snapshot of the Experimental artifact. */
export const WebUpdateChannelSchema = z.enum(['stable', 'nightly', 'experimental'])
export type WebUpdateChannel = z.infer<typeof WebUpdateChannelSchema>
/** Ordered board preferences; the server deduplicates and projects only active boards. */
export const KanbanPinnedBoardsSchema = z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)).max(100)
/** TAL-2513: which quota window the composer chip headlines. */
export const QuotaChipWindowSchema = z.enum(['most_constrained', 'shortest', 'longest'])
export type QuotaChipWindow = z.infer<typeof QuotaChipWindowSchema>
/** TAL-3130: when a new chat is named: never, from the sent message, after the first reply, or from the message then refined after the reply. */
export const AutoTitleTimingSchema = z.enum(['off', 'on_send', 'after_reply', 'both'])
export type AutoTitleTiming = z.infer<typeof AutoTitleTimingSchema>
/** TAL-2852: the Agent's voice conversation timing (`voice.*`, defaults from its `VOICE_DEFAULTS`) for both clients' Talk mode. */
/** TAL-3141: the `format` a client asks `/api/sessions/{session_id}/speech` for. */
export const SpeechFormatSchema = z.enum(['pcm', 'mp3'])
export type SpeechFormat = z.infer<typeof SpeechFormatSchema>
export const TalkTimingSchema = z.object({
  end_of_speech_ms: z.number().int().nonnegative().describe('Silence that ends a spoken turn, in milliseconds: fixed at 1200 by Talaria, independent of the Agent `voice` block.'),
  barge_in: z.boolean().describe('Speaking while a reply plays stops it: `voice.barge_in` (default true).'),
  barge_in_grace_ms: z.number().int().nonnegative().describe('How long after a reply starts playing speech cannot stop it: `voice.barge_in_grace_seconds` in milliseconds (default 500).'),
  barge_in_threshold_multiplier: z.number().nonnegative().describe('Speech that stops a reply is this many times louder than the room: `voice.barge_in_threshold_multiplier` (default 3.0).'),
  thinking_sound: z.boolean().describe('Play the thinking tone while the Agent works: the `talk_thinking_sound` setting (TAL-2915, default true), independent of the Agent `voice.thinking_sound`.'),
  speech_format: SpeechFormatSchema.optional().describe('TAL-3141: the `format` Talk mode asks `/api/sessions/{session_id}/speech` for: `pcm` when the profile\'s voice streams over an ElevenLabs websocket, else `mp3` (absent from older servers: `mp3`). The response\'s `Content-Type` still decides how it plays.'),
})
export type TalkTiming = z.infer<typeof TalkTimingSchema>
/** TAL-3128: the active profile's `x_search.provider` credential source (`auto` for null/unset, `xai` for API key, `xai-oauth` for xAI OAuth). */
export const XSearchProviderSchema = z.enum(['auto', 'xai', 'xai-oauth'])
export type XSearchProvider = z.infer<typeof XSearchProviderSchema>
export const SettingsSchema = z.looseObject({
  managed_fields: z.record(z.string(), z.object({ managed: z.literal(true) })).optional().describe('Administrator-managed fields keyed by Settings field name. The corresponding Settings value is effective and read-only.'),
  kanban_pinned_boards: KanbanPinnedBoardsSchema.optional().describe('TAL-1851: replace the active profile ordered board pins; stored in Talaria settings, independently of the Agent.'),
  bot_name: z.string().optional(), default_model: z.string().optional(), default_workspace: z.string().optional(), language: z.string().optional(), send_key: z.string().optional(), font_size: z.string().optional(),
  full_width_chat: z.boolean().optional(), chat_width: z.enum(['comfortable', 'wide', 'full']).optional(), auto_scroll_follow: z.boolean().optional(), render_user_markdown: z.boolean().optional(), chat_activity_display_mode: z.string().optional(), default_message_mode: z.string().optional(),
  talk_thinking_sound: z.boolean().optional().describe('TAL-2915: Talk mode plays its thinking tone while the Agent works (default true); the server ships it as `talk.thinking_sound`.'),
  fade_text_effect: z.boolean().optional().describe('TAL-2148: fade the streaming reply\'s new words in (default true); clients skip code and honour reduced motion.'),
  explain_approvals: z.boolean().optional().describe('TAL-2022: approval cards show an AI summary of what the command does (default false); off, the server generates none and sends no `explanation`. Changing it needs an owner session.'),
  show_tool_lookups: z.boolean().optional().describe('TAL-2331: show the Agent\'s `tool_search` and `tool_describe` calls in the transcript (default false); off, the server marks them `hidden`.'),
  formatted_tool_results: z.boolean().optional().describe('TAL-2341: open tool rows show the server\'s formatted result (default true); off, the server marks each call `opens_raw`.'),
  inline_tool_media: z.boolean().optional().describe('TAL-2341: the media a call made shows on its collapsed row (default true); off, the server marks each call `media_in_details`.'),
  tool_row_outcomes: z.boolean().optional().describe('TAL-2341: collapsed tool rows show what a call did (default true); off, the server leaves `result_view.outcome` out of transcript calls.'),
  merge_repeated_tool_calls: z.boolean().optional().describe('TAL-2341: repeated same-kind calls merge into one row (default true); off, the server sends no `merged_count` or `merged_into`.'),
  live_tool_progress: z.boolean().optional().describe('TAL-2341: running tool rows count their time and show a background command\'s latest output line (default true); off, the server sends no `started_at` or `process_id` on calls.'),
  status_chip_current_action: z.boolean().optional().describe('TAL-2341: the run status names the running call (default true); off, the server sends no `current_tool` and the status says Working.'),
  turn_summary: z.boolean().optional().describe('TAL-2341: a reply\'s footer says what its turn changed (default true); off, the server sends an empty `turn_summary`.'),
  live_activity_current_tool: z.boolean().optional().describe('TAL-2341: Live Activities and push alerts name the current call (default true); off, the server sends Relay no `currentTool`, alerts keep their fixed bodies and calls carry `activity_unnamed`.'),
  show_busy_placeholder_hint: z.boolean().optional().describe('TAL-2148: while a chat is busy and the draft is empty, the composer placeholder names the busy action (default true).'),
  session_endless_scroll: z.boolean().optional().describe('TAL-2148: older messages load while scrolling up (default true); off, a Load earlier messages button loads them.'),
  quota_chip_window: QuotaChipWindowSchema.optional().describe('TAL-2513: the window the composer quota chip headlines: the most constrained (default), the shortest or the longest.'),
  composer_controls_shown: z.number().int().nonnegative().optional().describe('TAL-2172, every settings read and save: how many of the composer controls Settings › Chat draws are shown (each `hide_composer_*` key while false, `show_quota_chip` while true).'),
  composer_controls_total: z.number().int().nonnegative().optional().describe('TAL-2172, every settings read and save: how many composer controls Settings › Chat draws.'),
  sidebar_items_shown: z.number().int().nonnegative().optional().describe('TAL-2175, every settings read and save: how many of the sidebar items Settings › Navigation draws are shown (each hideable destination `hidden_tabs` does not name, `show_sidebar_feedback` and `show_titlebar_profile` while true).'),
  sidebar_items_total: z.number().int().nonnegative().optional().describe('TAL-2175, every settings read and save: how many hideable sidebar items Settings › Navigation draws.'),
  outside_chats_shown: z.number().int().nonnegative().optional().describe('TAL-2175, TAL-3120, every settings read and save: how many of the outside sources in `sidebar_sources` have a display mode other than `hidden`.'),
  outside_chats_total: z.number().int().nonnegative().optional().describe('TAL-2175, TAL-3120, every settings read and save: how many outside sources `sidebar_sources` lists (the 6 built-ins plus discovered and configured custom sources).'),
  sidebar_source_display: z.record(z.string(), SidebarSourceDisplayModeSchema).optional().describe('TAL-3120: per-source sidebar display modes (`hidden`, `grouped`, or `inline`) keyed by canonical outside-source id.'),
  sidebar_sources: z.array(SidebarSourceSettingSchema).optional().describe('TAL-3120, every settings read and save: the 6 built-in outside sources in canonical order followed by discovered and configured custom sources sorted alphabetically by label.'),
  hidden_tabs: z.array(z.string()).optional(), composer_control_order: z.array(z.string()).optional(), show_cli_sessions: z.boolean().optional(), show_claude_code_sessions: z.boolean().optional(),
  show_messaging_sessions: z.boolean().optional().describe('TAL-2159: list chats from messaging apps (default true); `show_cli_sessions` lists terminal, desktop, API and other Agent chats only.'),
  show_cron_sessions: z.boolean().optional(), show_sidebar_feedback: z.boolean().optional().describe('TAL-1588: show Send feedback in the Web rail above Notifications.'), sidebar_quota_sources: z.array(z.string()).optional().describe('TAL-1870: the provider quota source ids the expanded Web sidebar pins, in order; the server keeps at most two unique ids.'), sidebar_source_ids: z.array(z.string()).optional().describe('TAL-1870, a save of `sidebar_quota_sources` only: the quota projection for the saved pins, as `/api/provider/quotas` ships it; absent if the read failed.'), sidebar_can_pin: z.boolean().optional().describe('TAL-1870, a save of `sidebar_quota_sources` only: whether another source can be pinned.'), show_webhook_sessions: z.boolean().optional(), show_kanban_sessions: z.boolean().optional(), check_for_updates: z.boolean().optional(), summarize_updates_automatically: z.boolean().optional(), ignore_agent_updates: z.boolean().optional(), continue_interrupted_chats: z.boolean().optional().describe('TAL-2270: continue each local chat a Web shutdown or restart saved as interrupted once Web starts again; off by default, owner-managed.'),
  auth_enabled: z.boolean().optional(), password_auth_enabled: z.boolean().optional(),
  password_state: z.enum(['ok', 'idle', 'warning', 'error']).optional().describe('TAL-2143: the Access password row\'s status: ok with a password, idle without one while sign-in is on, else the no-password warning level.'), password_env_var: z.boolean().optional(), passkeys_enabled: z.boolean().optional(), passwordless_enabled: z.boolean().optional(),
  auth_disabled_acknowledged: z.boolean().optional(), webui_version: z.string().optional(), agent_version: z.string().optional(), update_channel: z.string().optional(), update_channels: z.array(WebUpdateChannelSchema).optional().describe('TAL-1569: the Web update channels this server offers, in display order.'), agent_update_channel: AgentUpdateChannelSchema.optional().describe('TAL-3125: the Hermes Agent update channel (`stable`, `canary`, or `main`). Legacy saved `experimental` reads as `main`.'), agent_update_channels: z.array(AgentUpdateChannelSchema).optional().describe('TAL-3125: the Hermes Agent update channels this server offers, in display order.'), agent_channel_selectable: z.boolean().optional().describe('TAL-3125: whether this installation can change the Hermes Agent update channel.'), update_channel_version: NullableString.optional(),
  max_tokens: NullableNumber.optional(), max_tokens_effective: NullableNumber.optional(), max_tokens_fallback: NullableNumber.optional(),
  max_tokens_source: z.enum(['profile', 'agent', 'none']).optional().describe('TAL-2160, every settings read and save: where `max_tokens_effective` comes from: the profile\'s root `max_tokens`, the Agent\'s `agent.max_tokens`, or neither (no limit).'),
  auto_title_timing: AutoTitleTimingSchema.optional().describe('TAL-3130: when a new chat gets its generated title (default `both`): `on_send` names it from the sent message while the Agent replies, `after_reply` from the first exchange once the reply is done, `both` does the first and then refines it from the reply; `off` leaves the first-message title.'),
  auto_title_refresh_available: z.boolean().optional().describe('TAL-2160, every settings read and save: title generation is on for the active profile, so `auto_title_timing` can name new chats and `auto_title_refresh_every` can refresh generated titles.'),
  sync_to_insights_available: z.boolean().optional().describe('TAL-2160, every settings read and save: a sidecar is running, so `sync_to_insights` can copy Web chats into the Agent\'s database. Changing `sync_to_insights` needs an owner session.'),
  pinned_sessions_limit_max: z.number().int().positive().optional().describe('TAL-2160, every settings read and save: the largest `pinned_sessions_limit` the server accepts; the smallest is 1.'),
  tts_engine: z.string().optional(), tts_voice: z.string().optional(),
  talk: TalkTimingSchema.optional().describe('TAL-2852, every settings read and save: Talk mode timing from the active profile\'s Agent `voice` config, each missing key at the Agent default.'),
  dictation_append: z.boolean().optional(), persisted_speech_keys: z.array(z.string()).optional(),
  /** TAL-279: ask before opening external chat links; `trusted_link_hosts` are exact, server-normalized hostnames that skip the ask. */
  confirm_external_links: z.boolean().optional(), trusted_link_hosts: z.array(z.string()).optional(),
  activity_call_details: z.boolean().optional().describe('TAL-2336: Live Activities, Relay and push alerts name a call by its target, app and outcome text (default true); off, they carry only its kind, tense and outcome key. Changing it needs an owner session.'),
  trusted_link_hosts_count: z.number().int().optional().describe('TAL-2143: how many normalized `trusted_link_hosts` there are; load and save both answer it.'),
  provider_quota_thresholds: QuotaThresholdsSchema.optional(),
  agent_approvals: z.boolean().nullable().optional().describe('TAL-1169: the profile\'s `talaria.agent_approvals` (default false): whether an agent with the talaria toolset may approve once or deny another session\'s pending command. Null when the profile config cannot be read.'),
  compression_prepare_ahead: z.boolean().nullable().optional().describe('TAL-1825: the profile\'s `compression.prepare_ahead`; null when the Agent does not offer it.'),
  skill_index_desc_limit: z.number().int().nullable().optional().describe('TAL-2728: the active profile\'s `skills.index_desc_limit`, the characters of each skill description the Agent\'s system-prompt skill index shows, as the Agent reads it (clamped to the bounds). Null when unset, so the Agent default applies, or when the Agent does not offer it. Saving null resets it.'),
  skill_index_desc_limit_bounds: z.object({ default: z.number().int(), min: z.number().int(), max: z.number().int() }).nullable().optional().describe('TAL-2728: the Agent default and the range a save of `skill_index_desc_limit` accepts; null when the Agent does not offer the setting or the config cannot be read.'),
  x_search_provider: XSearchProviderSchema.nullable().optional().describe('TAL-3128: the active profile\'s `x_search.provider` credential source (`auto` for null/unset, `xai` for API key, `xai-oauth` for xAI OAuth); null when the session cannot manage the server or the Agent does not offer it. Changing it needs an owner session.'),
  redact_phone_numbers: z.boolean().nullable().optional().describe('TAL-2651: the active profile\'s `security.redact_phone_numbers` (default true): false keeps phone numbers readable in assistant replies, while tool calls, exports and every other secret stay masked. Null when the Agent does not offer it or the config cannot be read. Changing it needs an owner session.'),
  require_https_downloads: z.boolean().nullable().optional().describe('TAL-3226: the active profile\'s `security.require_https_downloads` (default false): true makes the Agent\'s package manager refuse a plain-http npm mirror, even for pinned downloads. Null when the Agent does not offer it or the config cannot be read. Changing it needs an owner session.'),
  group_discussion_max_rounds: z.number().int().positive().nullable().optional().describe('TAL-1828: the root config\'s `hosted_rooms.discussion.max_rounds`, as a gateway loads it (default 3). Null when the session cannot manage the server or this server cannot offer it.'),
  group_discussion_max_messages: z.number().int().positive().nullable().optional().describe('TAL-1828: the root config\'s `hosted_rooms.discussion.max_messages`, as a gateway loads it (default 10). Null as `group_discussion_max_rounds`.'),
  group_discussion_restart_required: z.boolean().nullable().optional().describe('TAL-1828: the running gateway loaded other limits at startup, so a saved change applies after a gateway restart. Null as `group_discussion_max_rounds`.'),
  screen_reader_mode: z.boolean().optional().describe('TAL-1605: give the Web workspace PTY an xterm accessibility tree; owner-command output always has one.'),
  workspace_panel_open: z.boolean().optional().describe('TAL-2154: open the Web chat workspace panel on each chat\'s first visit in a browser tab; the person\'s own open or close wins after that.'),
  workspace_todos_tab: z.boolean().optional().describe('TAL-2154: show a Todos page for the current chat in the Web chat workspace panel.'),
  chat_task_list: z.boolean().optional().describe('TAL-1122: show the current chat\'s `todo_state` as a collapsible strip at the top of the Web chat. Default false.'),
})
export type Settings = z.infer<typeof SettingsSchema>
export const ProfileSchema = z.looseObject({
  name: z.string(), path: z.string().optional(), is_active: z.boolean().optional(), is_default: z.boolean().optional(), model: NullableString.optional(), provider: NullableString.optional(), skill_count: z.number().optional(),
  model_label: NullableString.optional().describe('TAL-2659: the display name for the configured model. Null when unset. Sent by the profile list.'),
  provider_label: NullableString.optional().describe('TAL-2659: the display name for the configured provider. Null when unset. Sent by the profile list.'),
  total_skills: z.number().optional(), enabled_skills: z.number().optional(), gateway_running: z.boolean().optional(), has_env: z.boolean().optional(), visible: z.boolean().optional(),
  /** TAL-805: the profile's gateway mode; `gateway_running` is true exactly for `own` and `served`. */
  gateway_mode: GatewayModeSchema.optional(),
  /** TAL-213: Bot Mode identity from `profile.yaml` (the bot's roster title, else the profile's display name), one bounded printable line each. */
  display_name: z.string().optional(), description: z.string().optional(), has_avatar: z.boolean().optional(),
  /** TAL-2093: Bot Mode's roster title is the shown `display_name`, so a written display name stays hidden behind it. */
  display_name_overridden: z.boolean().optional(),
  /** TAL-2176: where the profile's avatar image loads (`/api/profile/avatar`), present exactly when `has_avatar` is true. */
  avatar_url: z.string().optional(),
  /** TAL-213: present only when the profile has a canonical Bot Chat; clients open `tip_session_id` after switching to the profile. */
  canonical_session: CanonicalBotChatSchema.nullable().optional(),
  /** TAL-2143, `/api/profiles` only: the gateway's status dot, `ok` while it runs and `idle` while it does not; absent with `gateway_running`. */
  gateway_state: z.enum(['ok', 'idle']).optional(),
  /** TAL-2143, `/api/profiles` only: the profile names no model or provider of its own, so it runs on the default model. */
  uses_default_model: z.boolean().optional(),
  /** TAL-2143, `/api/profiles` only: the profile has a display name other than its name, so the name shows muted after it. */
  name_differs: z.boolean().optional(),
  /** TAL-819: skill and memory writes the Agent staged for approval, reviewed on the Skills and Memory pages. */
  pending_writes: z.number().int().optional(),
})
export const ProfilesSchema = z.looseObject({
  profiles: z.array(ProfileSchema), active: z.string(), single_profile_mode: z.boolean().optional(),
  inherit_credentials_available: z.literal(true).optional().describe('TAL-2967: always true; App 1.27 hides credential sharing without it. TAL-3041 removes it.'),
  summary: z.object({ total: z.number().int(), gateways_running: z.number().int(), active_name: z.string() }).optional().describe('TAL-2143: Settings › Profiles\' figures, counted over profiles whose `visible` is not false, and the active profile\'s display name, else its name.'),
})
export type Profiles = z.infer<typeof ProfilesSchema>
/** TAL-2656: what a create that shared the main profile's keys and accounts carried over. */
export const ProfileInheritedSchema = z.enum(['keys', 'logins', 'model', 'voice'])
export type ProfileInherited = z.infer<typeof ProfileInheritedSchema>
/** TAL-2656: the most warnings a create answers, and the most characters of each. */
export const PROFILE_CREATE_WARNINGS_MAX = 5
export const PROFILE_CREATE_WARNING_CHARS = 300
export const ProfileCreateResultSchema = z.object({
  ok: z.literal(true), profile: ProfileSchema,
  warnings: z.array(z.string().max(PROFILE_CREATE_WARNING_CHARS)).max(PROFILE_CREATE_WARNINGS_MAX).optional().describe('TAL-2656: setup steps that failed after the profile was created, redacted, one line each. The profile exists; a retry of the create is refused as a duplicate.'),
  inherited: z.array(ProfileInheritedSchema).optional().describe('TAL-2656: with `inherit_credentials`, what the profile took from the main profile.'),
})
export const ActiveProfileSchema = z.looseObject({ name: z.string(), path: z.string().optional(), is_default: z.boolean().optional(), default_workspace: NullableString.optional() })
export const ProfileSwitchSchema = ProfilesSchema.extend({ is_default: z.boolean(), default_model: Json, default_model_provider: Json, default_workspace: z.string().nullable() })
export const AuxiliaryReasoningSchema = z.looseObject({
  saved: z.string().nullable().describe("The effort saved on the slot (`none` disables reasoning); null when none is saved and the slot inherits its default."),
  effective: z.string().nullable().describe("The effort the slot runs with; `''` is the default named by `default_source`; null when the Agent does not report it."),
  inherited: z.boolean().describe('No effort is saved, so the slot runs with its default.'),
  default_source: z.enum(['provider', 'parent']).describe("What the default is: the provider's (auxiliary tasks) or the parent agent's (delegation)."),
  options: z.array(z.string()).describe("Efforts the slot may save, in order (`none` last). Empty when `unavailable` is set."),
  unavailable: z.enum(['slot', 'model', 'agent']).nullable().describe("Why no effort can be saved: the slot ignores one, its route's model has no reasoning control, or the Agent did not say. Null when `options` apply."),
})
/** TAL-3247: canonical Hermes Agent reasoning effort vocabulary (`hermes_constants.VALID_REASONING_EFFORTS`). `persistent` is route-gated and never stepped onto or off the coercion ladder. */
export const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const
export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS)
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>
/** TAL-3247: reasoning effort choices offered in the scheduled-task editor, in server order. */
export const CRON_REASONING_EFFORT_OPTIONS = ['none', ...REASONING_EFFORTS] as const

/** `/api/reasoning`: config.yaml agent.reasoning_effort / display.show_reasoning, resolved for a model. */
export const ReasoningStatusSchema = z.looseObject({ auxiliary_reasoning: AuxiliaryReasoningSchema.optional().describe("Read-only auxiliary_task preview: current saved/effective fields and the proposed route's task-specific options."), show_reasoning: z.boolean().optional(), reasoning_effort: z.string().nullable().optional(), supported_efforts: z.array(z.string()).optional().describe("TAL-2506: the route's levels, trimmed, lowercased, non-empty and unique, in the Agent's order; render them as shipped. Absent only on the `auxiliary_task` preview."), effort_options: z.array(z.string()).optional().describe("TAL-2529: the efforts a picker offers, in order: `supported_efforts`, then the current `reasoning_effort` when it is non-empty and not listed (a saved `none`). The provider default (`''`) is not included; clients add their localized Default row. Absent only on the `auxiliary_task` preview."), supports_reasoning_effort: z.boolean().optional(), supports_thinking_toggle: z.boolean().optional(), supports_session_scope: z.boolean().optional(),
  service_tier: z.enum(['default', 'priority', 'ultrafast']).optional().describe("TAL-1423, with session_id only: the speed this chat's turns run at now. Its own pick when its route offers it, else the profile's main-model tier when the chat runs on that model and route, else `default`."),
  supported_speed_tiers: z.array(SpeedTierSchema).optional().describe("TAL-1423, with session_id only: the speeds a picker offers this chat, from the Agent's resolver for its turn model and route. Empty when the route has no faster tier, the Agent cannot say, or the chat cannot change speed here (a read-only or owner chat). Absent from an older server: hide the control.") })
export type ReasoningStatus = z.infer<typeof ReasoningStatusSchema>
export const QuotaLevelSchema = z.enum(['healthy', 'warning', 'critical', 'stale', 'unavailable'])
export type QuotaLevel = z.infer<typeof QuotaLevelSchema>
/** TAL-2258: the profile's main model, or its 1-based place in `fallback_providers`, matched by `provider_id` and `bare_id`. */
export const ConfiguredModelRoleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('main') }),
  z.object({ kind: z.literal('fallback'), position: z.number().int().positive() }),
])
export type ConfiguredModelRole = z.infer<typeof ConfiguredModelRoleSchema>
/**
 * TAL-301: `provider_id`/`bare_id` are the server's split of `id`; clients match a stored `(model, provider)` against them and send `id` back.
 * TAL-807: `limit` is present while the provider's credential pool cannot serve this model until `resets_at` (ISO-8601 UTC).
 */
export const ModelEntrySchema = z.looseObject({
  allowance: ModelAllowanceSchema.optional(),
  id: z.string(), label: z.string().optional(), provider: z.string().optional(), provider_id: z.string().optional(), bare_id: z.string().optional(), supports_fast_tier: z.boolean().optional(), supported_speed_tiers: z.array(SpeedTierSchema).optional(),
  limit: z.object({ scope: z.literal('model'), resets_at: z.string() }).optional(),
  preferences_editable: z.boolean().optional(),
  hidden: z.boolean().optional().describe('TAL-2193: this profile hides the model from its Settings picker.'),
  favorite: z.boolean().optional().describe('TAL-1857: the profile starred this `provider_id` and `bare_id` pair.'),
  configured_role: ConfiguredModelRoleSchema.optional().describe('TAL-2258: this pair is the profile\'s Main model or a Fallback; Main wins over a fallback naming the same pair, and a repeated fallback keeps its first position. Absent for every other model.'),
})
/** TAL-1857: one starred model, named by its routing provider and bare id. */
export const ModelFavoriteSchema = z.object({ provider_id: z.string().trim().toLowerCase().min(1).max(200), model: z.string().trim().min(1).max(500) })
export type ModelFavorite = z.infer<typeof ModelFavoriteSchema>
/** TAL-1857: the most favorites one profile keeps; a write past it is refused. */
export const MODEL_FAVORITES_MAX = 200
/** TAL-1857: a profile's favorites in starred order; `null` until it first saves one, which gates the one-time import. */
export const ModelFavoritesSchema = z.array(ModelFavoriteSchema).max(MODEL_FAVORITES_MAX).nullable()
export const HiddenModelsSchema = z.array(ModelFavoriteSchema).max(MODEL_FAVORITES_MAX)
/** TAL-807: a group's rate limit: every pool account benched until `resets_at`, else the entry ids (`models`) cooling down until their reset. */
export const ModelGroupLimitSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('account'), resets_at: z.string() }),
  z.object({ scope: z.literal('models'), models: z.record(z.string(), z.string()) }),
])
/**
 * TAL-807: `limit` is the provider's live pool rate limit; `quota_level` is the TAL-411 `remaining` level of the tightest
 * account-scope window in the provider's last account-usage read (a model-family window never counts), absent without one
 * and while the group is account-limited.
 */
export const CatalogAvailabilitySchema = z.object({ status: z.enum(['available', 'stale', 'unavailable']), authoritative: z.boolean(), unavailable_reason: NullableString, generation: z.string().min(1).describe('Opaque source generation; cached data from another generation must never be merged.') })
export type CatalogAvailability = z.infer<typeof CatalogAvailabilitySchema>
/**
 * TAL-1858: a provider group's icon, resolved by the server from `provider_id` alone. `asset` names
 * `static/brand/providers/<asset>.svg`, or is null for an unknown or custom provider, which shows `initials`; `color`
 * keeps the SVG's own colours instead of the text colour.
 */
export const ProviderIconSchema = z.object({ asset: z.string().nullable(), initials: z.string(), color: z.boolean() })
export type ProviderIcon = z.infer<typeof ProviderIconSchema>
export const ModelGroupSchema = z.looseObject({
  plan_usage: PlanUsageSchema.nullable().optional(), plan_stale: z.boolean().optional(), sections: ModelSectionsSchema.optional(),
  availability: CatalogAvailabilitySchema.optional(),
  provider: z.string(), provider_id: z.string().optional(), models: z.array(ModelEntrySchema),
  limit: ModelGroupLimitSchema.optional(), quota_level: QuotaLevelSchema.optional(),
  model_count: z.number().int().nonnegative().optional(),
  icon: ProviderIconSchema.optional().describe('TAL-1858: the picker group\'s provider icon.'),
})
export const ModelsSchema = z.looseObject({ availability: CatalogAvailabilitySchema.optional(), active_provider: NullableString.optional(), default_model: z.string().optional(), default_provider_id: NullableString.optional(), default_bare_id: z.string().optional(), default_option_id: NullableString.optional(), groups: z.array(ModelGroupSchema), aliases: z.record(z.string(), Json).optional(), configured_model_badges: z.record(z.string(), Json).optional(), favorites: ModelFavoritesSchema.optional(), hidden_models: HiddenModelsSchema.optional(), favorite_models: z.array(ModelEntrySchema).optional().describe('Profile favorites in starred order, including saved custom models outside the current catalog; ready for native composer rendering.'), favorite_option_ids: z.array(z.string()).optional().describe('TAL-1858: the ids of the entries `favorites` marks, in starred order; the picker lists Favorites in this order.') })
/** TAL-2193: a server-filtered Settings catalog; the unfiltered provider menu remains available for recovery. */
export const SettingsModelPickerSchema = ModelsSchema.extend({
  profile: z.string(), preferences_supported: z.literal(true),
  providers: z.array(z.object({ id: z.string(), label: z.string() })),
  hidden_models: HiddenModelsSchema,
  favorite_models: z.array(ModelEntrySchema).max(MODEL_FAVORITES_MAX),
  visible_favorite_models: z.array(ModelEntrySchema).max(MODEL_FAVORITES_MAX).describe('Favorites in starred order after the same provider, search and visibility filters as the catalog.'),
  total_count: z.number().int().nonnegative(),
})
export type SettingsModelPicker = z.infer<typeof SettingsModelPickerSchema>
export const SettingsModelPickerQuerySchema = z.object({
  q: z.string().max(500).optional(), provider: z.string().max(200).optional(),
  favorites: z.enum(['true', 'false']).optional(), show_hidden: z.enum(['true', 'false']).optional(),
  live: z.enum(['true', 'false']).optional(),
})
export type SettingsModelPickerQuery = z.infer<typeof SettingsModelPickerQuerySchema>
export const ModelsLiveSchema = z.looseObject({ availability: CatalogAvailabilitySchema.optional(), provider: z.string().optional(), source: z.string().optional(), models: z.array(ModelEntrySchema), count: z.number().optional(), error: z.string().optional() })
export type Models = z.infer<typeof ModelsSchema>
/** TAL-603: where a card's credential comes from; `other` is a source the server cannot name, shown as its raw `key_source`. */
export const KeySourceKindSchema = z.enum(['env', 'oauth', 'config', 'pool', 'plugin', 'other'])
export type KeySourceKind = z.infer<typeof KeySourceKindSchema>
/**
 * `has_key` reports a credential; `configured` (TAL-570) is the row's setup status, which a keyless Ollama or LM Studio endpoint also meets.
 * TAL-603: `is_active` marks the active provider's card; `key_source_kind` is the key badge (`null` without a credential);
 * `models_total` is the catalog size, never below `models.length`. `is_active` and `key_source_kind` are absent from older servers.
 * TAL-641: `removable` marks a key Remove would clear: a built-in, not self-hosted, provider whose only key is its own profile `.env` variable.
 * TAL-1812: `install_hint` names the reviewed catalog plugin (`POST /api/plugins/install`) that supplies this provider; only an operator's rows carry it.
 */
export const ProviderSchema = z.looseObject({
  id: z.string(), display_name: z.string().optional(), has_key: z.boolean().optional(), configured: z.boolean().optional(), configurable: z.boolean().optional(), is_oauth: z.boolean().optional(), is_plugin_provider: z.boolean().optional(), is_self_hosted: z.boolean().optional(),
  is_custom: z.boolean().optional(), key_source: z.string().optional(), base_url: NullableString.optional(), auth_error: NullableString.optional(), env_var: NullableString.optional(), models: z.array(ModelEntrySchema).optional(), models_total: z.number().optional(),
  nous_account: NousAccountSchema.nullable().optional(), nous_account_error: NullableString.optional(),
  is_active: z.boolean().optional(), key_source_kind: KeySourceKindSchema.nullable().optional(), removable: z.boolean().optional(), install_hint: z.string().optional(), device_login: z.boolean().optional().describe('Offer the existing device-code sign-in for this provider.'),
  setup: z.enum(['key', 'oauth', 'self_hosted', 'plugin', 'cli']).describe('TAL-2136, `/api/providers`: the one way to set this provider up; `cli` when only the Agent CLI can.'),
})
/** TAL-2127: one Settings › Providers group; `provider_ids` keeps the server's row order and its length is the header count. */
export const ProviderGroupSchema = z.looseObject({ id: z.enum(['configured', 'available']), provider_ids: z.array(z.string()) })
export const ProvidersSchema = z.looseObject({
  availability: CatalogAvailabilitySchema.optional(), providers: z.array(ProviderSchema), active_provider: NullableString.optional(),
  groups: z.array(ProviderGroupSchema).optional().describe('Configured first, then available; a group with no rows is omitted.'),
})
/** TAL-411: the server's classification per colour basis; `/api/provider/quotas` only, at the profile's thresholds. */
export const QuotaUrgencySchema = z.looseObject({ remaining: QuotaLevelSchema, pace: QuotaLevelSchema.describe('Burn rate and pace tolerance; the remaining classification when the window has no pace.') })
/** TAL-409: a window's pace as of the envelope's `computed_at`. Stale once `valid_until` (the window's reset) passes. */
export const QuotaPaceSchema = z.looseObject({
  expected_remaining_percent: z.number(), expected_used_percent: z.number().describe('100 − `expected_remaining_percent`; the pace marker in a Used-mode display.'), pace_delta_percent: z.number(), burn_rate: z.number(), minutes_to_reset: z.number(),
  projected_minutes_to_empty: NullableNumber.describe('Minutes until the window empties at the current burn; null when nothing has been used.'),
  elapsed_minutes: z.number(), valid_until: z.string(),
  status: z.enum(['over', 'on', 'under']).optional().describe('TAL-411, `/api/provider/quotas` only: over when behind pace by at least the tolerance, under when more than 1 point ahead.'),
})
export const QuotaForecastSchema = z.looseObject({
  outcome: z.enum(['safe', 'warning']).describe('`warning` when the projection empties the window before it resets.'),
  budget_unit: z.enum(['hour', 'day']), budget_percent: NullableNumber.describe('Remaining percent per `budget_unit` until reset.'),
  depletion_margin_minutes: NullableNumber.describe('Projected empty minus reset, in minutes; negative empties early, null when no depletion is projected.'),
})
export const QuotaWindowSchema = z.looseObject({
  label: z.string().describe('The provider label; a generic "Session"/"Weekly" its provider duration contradicts names that duration instead (`24-hour`).'),
  used_percent: NullableNumber, remaining_percent: NullableNumber, reset_at: NullableString.describe('ISO-8601 UTC.'), detail: NullableString,
  window_seconds: NullableNumber.describe('The provider duration (`window_seconds`, else `limit_window_seconds`), which outranks the label; else 5h or weekly from the label; null when unknown.'),
  scope: z.enum(['account', 'model']).optional().describe('TAL-2513: `model` for a window that caps only a model family (an Opus or Sonnet weekly limit), else `account`.'),
  pace: QuotaPaceSchema.nullable().describe('Null for a window without a future reset, a usage value, or a 5h/weekly length.'),
  forecast: QuotaForecastSchema.nullable(),
  short_label: z.enum(['5h', 'week', 'month']).nullable().optional().describe('TAL-2967: the short form a compact surface words in its own language; null when the label has none, so the label shows.'),
  compact: z.boolean().optional().describe('TAL-2967: one of the first three windows in display order, the set a widget shows.'),
  projection_eligible: z.boolean().optional().describe('TAL-411, `/api/provider/quotas` only: the burn-rate breakpoints apply (enough elapsed time and use, and the projection empties the window before reset).'),
  urgency: QuotaUrgencySchema.optional(),
  display_level: QuotaLevelSchema.optional().describe('TAL-1870, `/api/provider/quotas` only: the level this window\'s meter shows; the source status outranks the window\'s pace urgency.'),
})
/** A quota source's window, which every read of the source classifies as of its own time. */
const QuotaSourceWindowSchema = QuotaWindowSchema.extend({
  pace_needs_refresh: z.boolean().describe('TAL-1533: `pace` describes a window that reset by this read; hide it until a refresh brings the new window\'s pace.'),
})
const QuotaWindowIndex = z.number().int().nullable().optional()
/**
 * TAL-45: OpenRouter's credit block. The amounts are the provider's own (null when missing or nonfinite; past the cap as
 * reported), in `currency`. The percents of the cap are clamped to 0–100: remaining from `limit_remaining`, else the cap
 * less `usage`; null when uncapped or neither amount is known.
 */
export const QuotaCreditsSchema = z.looseObject({
  limit_remaining: NullableNumber, usage: NullableNumber, limit: NullableNumber,
  currency: NullableString.describe('ISO 4217 code of the amounts (`USD` for OpenRouter); null when the unit is unknown.'),
  is_capped: z.boolean().describe('`limit` is a positive cap.'),
  percent_used: NullableNumber, percent_remaining: NullableNumber,
  over_limit: z.boolean().describe('A capped account used past its cap.'),
})
export type QuotaCredits = z.infer<typeof QuotaCreditsSchema>
export const QuotaSourceSchema = z.looseObject({
  plan_usage: PlanUsageSchema.nullable().optional(), plan_stale: z.boolean().optional(),
  computed_at: z.string().optional().describe('Original reference time of this source, retained with stale windows.'),
  source_id: z.string(), provider_id: z.string().optional(), provider_label: z.string().optional(), account_label: z.string().optional(), status: z.string().optional(), supported: z.boolean().optional(), message: z.string().nullable().optional(),
  is_active_provider: z.boolean().optional(), quota: QuotaCreditsSchema.nullable().optional(), windows: z.array(QuotaSourceWindowSchema).optional().describe('TAL-2967: display order, shortest first when every window length is known, else the provider order.'), balances: Json.optional(), plan: Json.optional(), details: Json.optional(), unavailable_reason: Json.optional(), retry_after: Json.optional().describe('ISO-8601 UTC: when an exhausted account or a rate-limited usage read (status `rate_limited`, or `stale` with the last reading, TAL-3235) may be read again.'), fetched_at: Json.optional(),
  pace_window_index: QuotaWindowIndex.describe('The window a pace-coloured widget shows: the weekly one, else the first 5h/session window.'),
  headline_window_index: QuotaWindowIndex.describe('TAL-1870: the window a one-figure row shows: the pace window, else the first; null without windows.'),
  provider_headline: z.boolean().optional().describe('TAL-2135: the source a provider\'s one-figure row shows among its accounts in this read: the one whose headline window has the least remaining, else its first.'),
  display_name: z.string().optional().describe('TAL-1870: the provider, with its account when that tells two sources of one provider apart.'),
  status_message: z.string().nullable().optional().describe('TAL-1870: the server text a source status shows: its unavailable reason, else its message; null leaves the status word, which for a source with `retry_after` says it is rate-limited until then (TAL-3235).'),
  display_level: QuotaLevelSchema.optional().describe('TAL-1870: the effective level of a source with no window to show; the source status outranks its urgency.'),
  session_window_index: QuotaWindowIndex.describe('The session (else 5h) window.'), weekly_window_index: QuotaWindowIndex.describe('The weekly window.'),
  urgency: QuotaUrgencySchema.optional().describe('TAL-411: `remaining` of the first window, `pace` of the pace window; alerts and the source colour follow it.'),
  is_stale: z.boolean().describe('TAL-1533: the server shows last-confirmed data for this source (status `stale`).'),
  stale_since: NullableString.describe('TAL-1533: ISO-8601 UTC; 15 minutes after `fetched_at`, else after `computed_at`. A copy shown after it is stale.'),
  reset_credits: z.boolean().optional().describe('TAL-2681: the account can hold banked usage-limit resets; `/api/provider/quotas/reset-credits?source=` lists them.'),
})
/** TAL-2681: one banked usage-limit reset grant of a Codex account, as the server classifies the provider's row. */
export const ResetCreditSchema = z.object({
  id: z.string().describe("The provider's opaque grant id; a redemption spends exactly this grant."),
  state: z.enum(['available', 'redeeming', 'redeemed', 'expired', 'unknown']).describe('`expired`: available but past `expires_at`; `unknown`: a provider status the server does not know.'),
  redeemable: z.boolean().describe('The grant can be spent now: the row offers Use reset.'),
  title: NullableString.describe("The provider's name for the grant, such as \"Full reset (Weekly + 5 hr)\"."),
  description: NullableString,
  covers: z.array(z.enum(['session', 'weekly'])).nullable().describe("The quota windows the grant restores, from the provider's wording; null when the provider does not say."),
  granted_at: NullableString.describe('ISO-8601 UTC.'), expires_at: NullableString.describe('ISO-8601 UTC; null when it never expires.'), redeemed_at: NullableString.describe('ISO-8601 UTC.'),
})
export type ResetCredit = z.infer<typeof ResetCreditSchema>
/** TAL-2681: a quota source's banked resets. Opening or rereading the list never redeems one. */
export const ResetCreditsSchema = z.object({
  source_id: z.string(), computed_at: z.string().describe('ISO-8601 UTC reference time of `expired`.'),
  status: z.enum(['available', 'unsupported', 'unavailable']).describe('`unsupported`: the account cannot hold resets (no ChatGPT sign-in, or not a Codex account); `unavailable`: the provider did not answer.'),
  message: NullableString.describe('The reason for a status other than `available`, as shown.'),
  available_count: z.number().int().describe("The provider's count of grants to spend, else the `credits` rows."),
  credits: z.array(ResetCreditSchema).describe('Grants to spend, soonest expiry first; two identical grants stay two rows.'),
  history: z.array(ResetCreditSchema).describe('Every other grant (redeeming, redeemed, expired, unknown), most recent first.'),
})
export type ResetCredits = z.infer<typeof ResetCreditsSchema>
/** TAL-2681: the result of spending one grant. Usage and `reset_credits` are reread from the provider afterwards. */
export const ResetCreditRedemptionSchema = z.object({
  outcome: z.enum(['reset', 'nothing_to_reset', 'no_credit', 'already_redeemed', 'not_found', 'not_available', 'refused', 'unknown', 'unavailable', 'unsupported', 'in_progress'])
    .describe('`reset`: spent and the covered windows restored. `nothing_to_reset`: no window could be restored, nothing spent. `already_redeemed`: this attempt was processed before. `not_found`: the grant is not on this account. `not_available`: it is used or expired. `refused`: the provider declined. `unknown`: the answer was lost and the reread does not show the grant spent; retry with the same `request_id`. `in_progress`: another redemption for this account is running.'),
  windows_reset: z.number().int().nullable().describe("The provider's count of restored windows, when it gives one."),
  credit: ResetCreditSchema.nullable().describe('The chosen grant as the reread shows it; null when the reread failed or no longer lists it.'),
  reset_credits: ResetCreditsSchema.nullable().describe('The reread list; null when the provider did not answer it.'),
})
export type ResetCreditRedemption = z.infer<typeof ResetCreditRedemptionSchema>
/** An account-usage provider's normalised snapshot on `/api/provider/quota` (the same windows and indexes as a quotas source). */
export const QuotaAccountLimitsSchema = z.looseObject({
  plan_usage: PlanUsageSchema.nullable().optional(), plan_stale: z.boolean().optional(),
  available: z.boolean().optional(), stale: z.boolean().optional(), title: z.string().optional(), plan: Json.optional(), unavailable_reason: NullableString.optional(),
  windows: z.array(QuotaWindowSchema).describe('TAL-2967: display order, as a quotas source.'), details: Json.optional(), fetched_at: NullableString.describe('ISO-8601 UTC.'),
  pace_window_index: QuotaWindowIndex, session_window_index: QuotaWindowIndex, weekly_window_index: QuotaWindowIndex,
})
/** Python `get_provider_quota`: one provider's quota status. */
export const ProviderQuotaSchema = z.looseObject({
  computed_at: z.string().describe('ISO-8601 UTC reference time of every window `pace`.'),
  ok: z.boolean(), provider: NullableString, display_name: NullableString, supported: z.boolean(), status: z.string(), label: z.string().optional(), message: z.string(),
  quota: QuotaCreditsSchema.nullable().describe('OpenRouter credits, else null.'),
  account_limits: QuotaAccountLimitsSchema.nullable().optional(),
})
/** TAL-1357: whether a provider's off-peak hours are on now, as an enabled plugin that tracks them reports it, with its queue of work held for them. */
export const OffPeakWindowSchema = z.enum(['peak', 'off_peak'])
export const OffPeakStatusSchema = z.object({
  source: z.string().describe('The key of the plugin that reports it, such as `offpeak-bekci`.'),
  name: z.string().describe("The plugin's name, the detail's title."),
  status: z.enum(['available', 'stale', 'unavailable']).describe('`available`: read within the last minute. `stale`: the last reading, kept while its window has not changed and it is under 15 minutes old because the plugin did not answer now. `unavailable`: the plugin is enabled but its status is unknown; every other field but `read_at` is null.'),
  window: OffPeakWindowSchema.nullable().describe("The provider's window now."),
  next_window: OffPeakWindowSchema.nullable().describe('The window that starts at `next_change_at`.'),
  next_change_at: NullableString.describe('ISO-8601 UTC, always after `computed_at`. A client counts down to it and then reads again; it never works out the next window itself.'),
  seconds_to_change: z.number().int().nonnegative().nullable().describe('Whole seconds from `computed_at` to `next_change_at`, for a countdown on the monotonic clock.'),
  pending: z.number().int().nonnegative().nullable().describe("Queued items waiting for the user's approval; null when the plugin could not read its queue."),
  approved: z.number().int().nonnegative().nullable().describe('Queued items the user approved to run in the off-peak window; null with `pending`.'),
  read_at: NullableString.describe('ISO-8601 UTC of the reading shown; null when the plugin has never answered.'),
})
export type OffPeakStatus = z.infer<typeof OffPeakStatusSchema>
/** Python `get_provider_quotas`: the stable identity envelope the iOS quota widget persists (`scope_id`/`profile_id`). */
export const ProviderQuotasSchema = z.looseObject({ availability: CatalogAvailabilitySchema.optional(),
  version: z.number(), computed_at: z.string().describe('ISO-8601 UTC request reference time; coalesced or stale sources retain their own computed_at.'), scope_id: z.string(), profile_id: z.string(), active_provider: NullableString, requested_source_id: NullableString,
  missing_source: z.boolean().describe('True when `?source=` names a source id this scope no longer has; `sources` is then empty.'),
  sources: z.array(QuotaSourceSchema).describe('Each live source id exactly once, ordered by `provider_id`, then `account_label`, then `source_id`. Clients render this list as-is; a `?source=` read returns that one row.'),
  retained_display_level: QuotaLevelSchema.nullable().optional().describe('TAL-1870: the level of a cached row this read does not carry, shown with `availability.unavailable_reason`; null when `availability.authoritative`.'),
  sidebar_source_ids: z.array(z.string()).optional().describe('TAL-1870: the `sidebar_quota_sources` pins this read lists, in pinned order; the rows the expanded Web sidebar shows. Every pin while `availability.authoritative` is false.'),
  sidebar_can_pin: z.boolean().optional().describe('TAL-1870: whether another source can be pinned; a pin this read does not list does not count.'),
  composer: z.object({
    source_id: z.string(), name: z.string().describe('TAL-2513: the source\'s `display_name`, the detail\'s title.'),
    label: z.string().describe('The chip text: "21% left", else the window\'s detail, else the credit balance.'),
    percent_remaining: z.number().nullable(), level: QuotaLevelSchema.describe('The window\'s `display_level`.'),
    reset_at: NullableString.describe('TAL-2513: ISO-8601 UTC reset of the headline window; null for a credit balance or an unknown reset.'),
    windows: z.array(z.object({
      label: z.string(), percent_remaining: z.number().nullable(), detail: NullableString.describe('The window\'s own text, shown when it has no percent.'),
      reset_at: NullableString.describe('ISO-8601 UTC.'), level: QuotaLevelSchema.describe('The window\'s `display_level`.'), headline: z.boolean().describe('The window the chip shows.'),
    })).describe('TAL-2513: the detail the chip opens, rendered in this order: each window with a percent or detail, account windows before model-only ones, shortest first, unknown lengths last. Empty for a credit balance.'),
  }).nullable().optional().describe('TAL-2151: the composer chip\'s quota for `?provider=`: that provider\'s `provider_headline` source, headlined by the window `quota_chip_window` selects (TAL-2513): the most constrained account window, else the shortest or longest, falling back to the most constrained when an eligible window\'s length is unknown; model-only windows count only without an account figure. Null when it has no source or no figure. Absent without `?provider=`.'),
  off_peak: OffPeakStatusSchema.nullable().optional().describe('TAL-1357: the off-peak hours of `?provider=`, shown on its composer chip and detail beside its quota. Null when no enabled plugin reports them for that provider. Read only: nothing is approved, scheduled or switched. Absent without `?provider=`.'),
  summary: z.object({
    connected: z.number().int().describe('Configured providers.'),
    lowest: z.object({ source_id: z.string(), percent_remaining: z.number(), level: QuotaLevelSchema.describe('The window\'s `display_level`.') }).nullable().describe('The quota window with the least remaining across every source; null without a remaining percent.'),
    spend_month: z.number().nullable().describe('OpenRouter spend this UTC month, the sum of the cost history\'s daily deltas; null without an OpenRouter key or a known delta.'),
    spend_currency: z.string().nullable().describe('ISO 4217 code of `spend_month`; null with it.'),
    default_provider_name: z.string().nullable().describe('Display name of the provider serving the default model.'),
  }).optional().describe('TAL-2135: Settings › Providers\' figures; absent on a `?source=` read.'),
})
/** One day of OpenRouter spend on `/api/provider/cost-history` (TAL-412). */
export const CostSnapshotSchema = z.looseObject({
  date: z.string().describe('UTC day, `YYYY-MM-DD`.'), used: NullableNumber.describe('Cumulative OpenRouter usage in USD that day.'),
  delta: NullableNumber.describe("Spend since the previous day; the day's `used` after a credit reset; null for the first day or a missing `used`."),
  bar_percent: z.number().describe('Bar height: `delta` as a percent of the window\'s largest delta, at least 2 for any positive delta, 0 for a null delta.'),
})
/** Python `get_provider_cost_history`: OpenRouter daily spend with the server-computed monthly pace and budget standing. */
export const ProviderCostHistorySchema = z.looseObject({
  ok: z.boolean(), provider: NullableString, display_name: z.string().optional(), supported: z.boolean().optional(), status: z.string().describe('`available`, `unavailable` (the snapshots are the last known data), `no_key`, `unsupported`, or `missing_provider`.'), message: z.string(),
  window_days: z.number().int().optional(), snapshots: z.array(CostSnapshotSchema).optional(), limit: NullableNumber.optional(), label: NullableString.optional(),
  monthly_budget: NullableNumber.optional().describe('Settings `provider_cost_budget`.'),
  monthly_pace: NullableNumber.optional().describe('Mean of the non-null deltas × 30, in USD rounded to cents; null without a delta.'),
  has_enough_data: z.boolean().optional().describe('At least one non-null delta (two daily snapshots).'),
  budget_percent: NullableNumber.optional().describe('round(pace / budget × 100); null without a positive pace and a budget.'),
  budget_level: z.enum(['ok', 'warn', 'over']).nullable().optional().describe('`warn` from 80%, `over` from 100%; null without `budget_percent`.'),
  latest_day: z.object({ date: z.string(), spend: z.number() }).nullable().optional().describe('TAL-2135: the newest UTC day with a known spend (`delta`), the one a provider row captions; null without one.'),
  peak_day: z.object({ date: z.string(), spend: z.number() }).nullable().optional().describe('TAL-2479: the day with the largest known spend (the first of equal ones), the peak a spend chart names; null without one.'),
})
export type ProviderCostHistory = z.infer<typeof ProviderCostHistorySchema>
export const PersonalitiesSchema = z.looseObject({
  personalities: z.array(z.looseObject({ name: z.string(), description: z.string().optional() })),
  autocomplete_names: z.array(z.string()).describe('TAL-2500: `/personality` argument completions: `none` (the clear keyword) first, then each personality name trimmed, non-blank and once, in `personalities` order.'),
})
/** One auxiliary task slot in server order (TAL-388). The server owns ordering, normalization, and catalog matching. */
export const AuxiliaryTaskSchema = z.looseObject({
  task: z.string(), label: z.string(), description: z.string(),
  /** Saved provider (`auto` when unset) and bare model id. */
  provider: z.string(), model: z.string(),
  base_url: z.string().optional(), api_key_set: z.boolean().optional(),
  /** No override is saved: the task falls back to the main chat model. */
  is_auto: z.boolean(),
  /** TAL-2161: the slot differs from what Reset All restores: a pinned model, a saved effort, or (for `delegation`) a mode other than `default`. */
  changed: z.boolean(),
  /** Display of the model the task uses (the main chat model when `is_auto`): catalog label, else the saved model id, and its provider name. */
  value_label: z.string().nullable(), provider_label: z.string().nullable(),
  /** The `/api/models` entry id matching the saved provider/model pair; null for Auto or a model absent from the catalog. */
  selected_option_id: z.string().nullable(),
  /** False only for a pinned model the current catalog does not list; it stays visible and editable. */
  in_catalog: z.boolean(),
  /** TAL-800: the slot a plugin task inherits its route from; while the task is Auto, `value_label` names that slot's model. */
  inherit_from: z.string().nullable(),
  /** TAL-800: the reasoning effort the slot runs with (the Agent's default until one is saved; `''` = provider default); null when the Agent does not report its slots. */
  reasoning_effort: z.string().nullable(),
  /** TAL-1285: the slot's reasoning control, resolved by the server against the route the slot runs on (its pin, the slot it inherits, else the main model). */
  reasoning: AuxiliaryReasoningSchema,
})
export const AuxiliaryModelsSchema = z.looseObject({ delegation: DelegationSettingsSchema.optional(), main: z.looseObject({ model: z.string().optional(), provider: z.string().optional(), base_url: z.string().optional(), api_key_set: z.boolean().optional(), service_tier: z.enum(['', 'default', 'priority', 'ultrafast']).optional().describe('Empty string is the Standard value returned by older servers.'), supported_speed_tiers: z.array(SpeedTierSchema).optional() }), tasks: z.array(AuxiliaryTaskSchema),
  unlisted_overrides: z.boolean().optional().describe('TAL-2137: a disabled or removed plugin\'s task still holds a pinned route or saved effort, which Reset All clears though no listed task shows it.') })
export const MaxTokensSchema = z.looseObject({ max_tokens: NullableNumber, max_tokens_effective: NullableNumber, max_tokens_fallback: NullableNumber, max_tokens_source: z.enum(['profile', 'agent', 'none']) })

// ── workspaces, files, git ───────────────────────────────────────────────

/** A registry entry; `name` is never empty (the folder name when none is registered, `Home` for `default`), so pickers show it as-is (TAL-303). */
export const WorkspaceEntrySchema = z.looseObject({
  name: z.string().min(1),
  path: z.string(),
  /** TAL-2141: this entry is the `default_workspace` setting new chats start in, compared in the list's canonical spelling. */
  is_default: z.boolean().optional(),
  /** TAL-2141: the path is a directory the server can read now; absent for a remote terminal backend. */
  exists: z.boolean().optional(),
  /** TAL-2141: the path with the server user's home directory written as `~`. */
  display_path: z.string().optional(),
  /** TAL-2141: chats in this space from the session index; absent when the index cannot be read. */
  chat_count: z.number().int().optional(),
})
export type Workspace = z.infer<typeof WorkspaceEntrySchema>
export const WorkspacesSchema = z.looseObject({ workspaces: z.array(WorkspaceEntrySchema), last: NullableString.optional(), terminal_remote_backend: z.boolean().optional() })
export type Workspaces = z.infer<typeof WorkspacesSchema>
export const FileEntrySchema = z.looseObject({
  read_only: z.boolean().optional(), name: z.string(), path: z.string().optional(), is_dir: z.boolean().optional(), type: z.string().optional(), size: z.number().nullable().optional(), mtime: z.number().nullable().optional(), mtime_ns: z.union([z.number(), z.string()]).nullable().optional(),
  birthtime_ns: z.union([z.number(), z.string()]).nullable().optional(), hidden: z.boolean().optional(), workspace_sort_rank: z.number().int().optional(), target: z.string().optional(), target_outside_workspace: z.boolean().optional(),
})
export const FileSourceSchema = z.enum(['workspace', 'managed'])
export const FileReadSourceSchema = z.enum(['workspace', 'managed', 'local'])
const ManagedFileFields = { source: FileSourceSchema.describe('Which store the reply reads: workspace files or the session\'s managed buffers.'), read_only: z.boolean().optional(), write_semantics: z.literal('unconditional').optional() }
export const DirListingSchema = z.looseObject({ ...ManagedFileFields, unavailable: z.boolean().optional(), path: z.string().optional(), entries: z.array(FileEntrySchema), signature: z.string().optional(), workspace: z.string().optional(), workspace_recovered: z.boolean().optional(), is_git: z.boolean().optional() })
/** TAL-2652: why the server refuses one file's bytes: it is missing, or this viewer or the server process may not read it. */
export const FileAccessErrorKindSchema = z.enum(['not_found', 'forbidden'])
export type FileAccessErrorKind = z.infer<typeof FileAccessErrorKindSchema>
/** TAL-2652: the server's verdict on one file's bytes: the refusal, if any, and the byte actions it serves. */
export const FileAccessSchema = z.object({
  access_error: FileAccessErrorKindSchema.nullable().describe('Why the bytes are refused; null when the server serves them.'),
  download_allowed: z.boolean().describe('The raw or media route serves the file as a download.'),
  open_allowed: z.boolean().describe('The raw or media route serves the bytes inline for preview or playback.'),
})
export type FileAccess = z.infer<typeof FileAccessSchema>
/** `table` is a `csv` preview's leading rows (header first); `table_truncated` says the file has more. `preview_url` is an
 * `html` preview's app-relative frame URL, under which the page's relative assets also resolve. */
export const FileContentSchema = z.looseObject({ ...ManagedFileFields, name: z.string().optional(),
  path: z.string().optional(), content: z.string().optional(), lines: z.number().optional(), size: z.number().optional(), truncated: z.boolean().optional(), binary: z.boolean().optional(), mime: z.string().optional(),
  preview: FilePreviewKindSchema, table: z.array(z.array(z.string())).optional(), table_truncated: z.boolean().optional(),
  preview_too_large: z.boolean().describe('PDF, document, audio or video exceeds the 26,214,400-byte native preview limit.'),
  preview_url: z.string().optional(),
  office_format: z.enum(['docx', 'xlsx', 'pptx']).optional().describe('Format of this document\'s extracted Office text preview (TAL-262).'),
  editable: z.boolean().optional().describe('An Office text preview saves back through `files.officeSave`; only a plain-paragraph `.docx` is editable.'),
  edit_blocked_reason: z.string().optional().describe('Why an Office text preview is not editable, in English; clients show it as sent.'),
})
/** `indicator` is `changes` while there is uncommitted work or upstream commits to pull (TAL-2499). */
const GitBadgeSchema = z.looseObject({
  is_git: z.boolean().optional(), branch: NullableString.optional(), dirty: z.number().optional(), modified: z.number().optional(), untracked: z.number().optional(), ahead: z.number().optional(), behind: z.number().optional(),
  indicator: z.enum(['none', 'changes']),
})
export const GitInfoSchema = z.looseObject({ git: GitBadgeSchema.nullable().optional() })

// ── tools ────────────────────────────────────────────────────────────────

/**
 * TAL-3253: `source` says where the row comes from, and `toggleable` whether its enable switch and lock apply: false for the
 * connector gateway's `gateway:` guides, which the gateway checks on every call, and such a row carries no `disabled`, so a
 * client that predates `toggleable` shows it no switch. A server before both omits them; a client then treats the row as
 * local and toggleable.
 */
export const SkillSchema = z.looseObject({ ...SkillCatalogIdentitySchema.shape, name: z.string(), description: NullableString.optional(), category: NullableString.optional(), disabled: z.boolean().optional(), locked: z.boolean().nullable().optional(), source: SkillSourceSchema.optional(), toggleable: z.boolean().optional() })
/** TAL-2480: `skills` are the rows `q` and `category` matched; `total` counts every row and `categories` lists every row's category, sorted. */
export const SkillsSchema = z.looseObject({ skills: z.array(SkillSchema), total: z.number().int(), categories: z.array(z.string()), category_groups: z.array(z.object({ category: z.string().nullable(), names: z.array(z.string()) })).optional(),
  profile: z.string().describe('TAL-2717: the active profile these rows belong to; a write from this list sends it back as `profile`.') })
/**
 * `linked_files` groups the skill directory's files by folder (`references`, `templates`, ...); open one with `?file=`.
 * A linked file that is not UTF-8 text carries `binary: true` and its `size` instead of `content`.
 */
export const SkillContentSchema = z.looseObject({ editable: z.boolean().optional(),
  revoked_notice: z.string().optional().describe('TAL-3323: the Agent revoked this skill; its text is shown as sent and no content comes with it.'),
  deletable: z.boolean().optional().describe('Whether a revoked skill can be deleted here. Absent on any other skill, which can be deleted when it is `editable`.'),
  name: z.string().optional(), content: z.string().optional(), path: z.string().optional(), linked_files: z.record(z.string(), z.array(z.string())).optional(), binary: z.literal(true).optional(), size: z.number().optional(), success: z.boolean().optional(), message: z.string().optional(), ok: z.boolean().optional() })
/**
 * TAL-1649: one skill a direct conversation loaded, from the server's own count of successful skill loads (an Agent
 * `skill_view`, or an explicit load or bundle naming the session). `detail_available` says the active library still
 * resolves the skill, so a client may open its content; `description` is the library's, else null.
 */
export const SessionSkillSchema = SkillSchema.pick({ name: true }).extend({ description: z.string().nullable(), count: z.number().int().positive(), detail_available: z.boolean() })
export type SessionSkill = z.infer<typeof SessionSkillSchema>
/** Ordered by the server (most used first, then by name). A session with no recorded loads, legacy or read-only, is `[]`. */
export const SessionSkillsSchema = z.object({ session_id: z.string(), skills: z.array(SessionSkillSchema) })
export type SessionSkills = z.infer<typeof SessionSkillsSchema>
/**
 * TAL-2684: one request the profile's bot sent a teammate that the teammate has not settled, from the Agent's read-only
 * `bot_delivery.list`. `running` covers a teammate holding or working on it; `waiting_on_user` is its turn parked on the
 * user's `clarify` answer or `approval` (`waiting_on`). `since` is the delivery's last change in unix seconds; `preview`
 * is the request's text, redacted like the transcript. Failed and settled deliveries are not listed.
 */
export const BotDeliverySchema = z.object({
  delivery_id: z.string(), target: z.string(), target_handle: z.string(),
  state: z.enum(['queued', 'running', 'waiting_on_user']), waiting_on: z.enum(['clarify', 'approval']).nullable(),
  since: z.number(), preview: z.string(),
})
export type BotDelivery = z.infer<typeof BotDeliverySchema>
/**
 * TAL-2684: the unsettled teammate deliveries of the requesting profile's canonical Bot Chat, newest first. `not_bot_chat`:
 * the session is not that chat (another profile's Bot Chat included), and nothing is shown. `unavailable` with `reason`
 * `agent_unsupported` (an Agent before v0.23.3, or an owner Web cannot verify) or `gateway_stopped`. A transient owner
 * failure answers 503, so a client keeps the last list it had. Read-only: no route changes a delivery.
 */
export const SessionBotDeliveriesSchema = z.object({
  session_id: z.string(), state: z.enum(['available', 'unavailable', 'not_bot_chat']),
  reason: z.enum(['agent_unsupported', 'gateway_stopped']).nullable(), deliveries: z.array(BotDeliverySchema),
})
export type SessionBotDeliveries = z.infer<typeof SessionBotDeliveriesSchema>
/**
 * TAL-2152: the conversation outline, one entry per user message of the visible lineage (steers included), oldest first.
 * `index` is the message's absolute position, the `msg_before` coordinate its page loads from; `message_id` is its row's.
 * `excerpt` is its first line without Markdown, redacted like the transcript, at most 120 characters.
 */
export const SessionOutlineEntrySchema = z.object({ message_id: z.string(), index: z.number().int(), excerpt: z.string(), created_at: z.number().nullable() })
export type SessionOutlineEntry = z.infer<typeof SessionOutlineEntrySchema>
export const SessionOutlineSchema = z.object({ session_id: z.string(), entries: z.array(SessionOutlineEntrySchema),
  shown: z.boolean().describe('Whether the chat shows its outline: it has enough questions for a jump list to help.'),
  shown_after: z.number().int().describe('How many more questions the user must send before it shows; 0 when `shown`. Questions sent since this read count toward it.') })
export type SessionOutline = z.infer<typeof SessionOutlineSchema>
/**
 * TAL-2666: one find-in-chat match. `message_id` is the message whose shown text holds it; `range` is `[start, end)` in
 * UTF-16 code units of the user message or rendered assistant text block. `block` identifies the latter, including
 * repeated identical blocks in a single message.
 */
export const SessionFindMatchSchema = z.object({
  message_id: z.string(),
  range: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }),
  block: z.object({
    digest: z.string().regex(/^[a-f0-9]{64}$/).describe('SHA-256 of UTF-8 rendered prose with line breaks folded to spaces, or of code text prefixed with "code" and a NUL byte.'),
    occurrence: z.number().int().nonnegative().describe('Zero-based occurrence among blocks with this digest in this message.'),
  }).optional(),
})
export type SessionFindMatch = z.infer<typeof SessionFindMatchSchema>
export const SessionFindSchema = z.object({ session_id: z.string(), matches: z.array(SessionFindMatchSchema).max(1000).describe('In transcript order, then text order; non-overlapping; the first 1,000.'),
  count: z.number().int().nonnegative().max(1000).describe('Number of matches in this response.'),
  truncated: z.boolean().describe('Whether more matches exist past the first 1,000, which `matches` leaves out.') })
export type SessionFind = z.infer<typeof SessionFindSchema>
export const SkillsUsageSchema = z.looseObject({ usage: z.record(z.string(), z.looseObject({ use_count: z.number().optional(), view_count: z.number().optional(), patch_count: z.number().optional() })), skill_names: z.array(z.string()).optional(), total_invocations: z.number().optional(), unique_skills_used: z.number().optional() })
export const MemorySchema = z.looseObject({
  memory: z.string(), user: z.string(), soul: z.string(), project_context: z.string().optional(), memory_path: z.string().optional(), user_path: z.string().optional(), soul_path: z.string().optional(), project_context_path: z.string().optional(),
  project_context_name: z.string().optional(), project_context_workspace: z.string().optional(), memory_mtime: NullableNumber.optional(), user_mtime: NullableNumber.optional(), soul_mtime: NullableNumber.optional(), project_context_mtime: NullableNumber.optional(),
  project_context_shadowed: z.array(Json).optional(), external_notes_enabled: z.boolean().optional(),
  project_context_detail: z.string().nullable().describe('TAL-2498: the project-context footer line: `project_context_name` and `project_context_workspace` that are not blank, joined by ` — `; null when both are blank.'),
  /** TAL-784: the revision of each file as this read found it. A save sends the revision its edit started from. */
  memory_revision: z.string(), user_revision: z.string(), soul_revision: z.string(),
  /**
   * TAL-2126: each file's name as the server opened it (`''` for a disabled store), and the MEMORY.md / USER.md entries as the
   * Agent holds them (stripped, each once), masked as shown. Entries are absent past the server's cap; the page then shows the text.
   */
  memory_name: z.string().optional(), user_name: z.string().optional(), soul_name: z.string().optional(),
  memory_entries: z.array(z.string()).optional(), user_entries: z.array(z.string()).optional(),
  profile: z.string().describe('TAL-2717: the active profile these files belong to; a save sends it back as `profile`.'),
  memory_enabled: z.boolean().describe('TAL-3013: whether the config lets the server read and write MEMORY.md (`memory_enabled`, default on).'),
  user_enabled: z.boolean().describe('TAL-3013: whether the config lets the server read and write USER.md (`user_profile_enabled`, default on).'),
})
export type Memory = z.infer<typeof MemorySchema>
export const PromptSchema = z.looseObject({ id: z.string().optional(), name: z.string().optional(), title: z.string().optional(), label: z.string().optional(), text: z.string().optional(), content: z.string().optional(), created_at: z.number().optional() })
export const PromptsSchema = z.looseObject({ prompts: z.array(PromptSchema) })
/**
 * One slash command in the server's canonical catalog (TAL-314). `GET /api/commands` lists the client-handled commands
 * first, then the Agent registry, in display order; each name appears once. `handler` says who runs it, `clients` which
 * clients can run it, and `unsupported_message` is the English text a client outside `clients` shows when it is typed.
 * Clients suggest the entries listing them whose name or any alias starts with the typed text (case-insensitive); what
 * submitted text does is the server's `CommandDecision` (TAL-1927). `exec` marks an Agent entry `POST /api/commands/exec`
 * runs (TAL-561); `/refine` reviews that chat (TAL-902). `handler: 'prompt'` marks an Agent prompt built-in the server starts
 * the turn with its expansion of (TAL-817).
 */
export const CommandClientSchema = z.enum(['web', 'ios'])
export const CommandRowSchema = z.looseObject({
  name: z.string(), description: z.string().optional(), aliases: z.array(z.string()), args_hint: z.string().optional(), category: z.string().optional(),
  handler: z.enum(['client', 'agent', 'prompt']), clients: z.array(CommandClientSchema), unsupported_message: z.string().optional(),
  cli_only: z.boolean().optional(), gateway_only: z.boolean().optional(), subcommands: z.array(Json).optional(), exec: z.boolean(),
})
export const CommandsSchema = z.looseObject({ commands: z.array(CommandRowSchema) })
export type Command = z.infer<typeof CommandRowSchema>
export type CommandClient = z.infer<typeof CommandClientSchema>
/**
 * TAL-1927: what submitted composer text does, decided by the server from the requester's catalog. A command is `/name`
 * followed by whitespace or the end (so `/tmp/x.js explain` is `text`), matched case-insensitively against each entry's
 * name and aliases; `name` is the entry's canonical name and `args` the trimmed rest.
 * `text` starts a chat turn as typed (unknown slash words included). `client` runs the client's own handler for `name`.
 * `exec` posts the typed text to `POST /api/commands/exec` and shows its output instead of starting a turn (TAL-561).
 * `prompt` starts a chat turn as typed; the server sends the Agent's expansion (TAL-817). `unsupported` shows `message`
 * and keeps the text. Classifying runs nothing and persists nothing.
 */
export const CommandDecisionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text') }),
  z.object({ kind: z.enum(['client', 'exec', 'prompt']), name: z.string(), args: z.string() }),
  z.object({ kind: z.literal('unsupported'), name: z.string(), message: z.string() }),
])
export type CommandDecision = z.infer<typeof CommandDecisionSchema>
/** TAL-2139: a log line's level, from its first level token; a traceback continuation takes the line before it. */
export const LogLevelSchema = z.enum(['error', 'warning', 'info', 'debug'])
/** The Logs page's level filter: `warning` keeps warnings and errors, `error` keeps errors. */
export const LogLevelFilterSchema = z.enum(['warning', 'error'])
/**
 * One line of `lines`, classified: `time` the leading timestamp as written, `text` the line without it and the level
 * token, `matches` the `[start, end)` offsets of the search query in `text`.
 */
export const LogEntrySchema = z.object({ text: z.string(), level: LogLevelSchema.nullable(), time: z.string().nullable(), matches: z.array(z.tuple([z.number().int(), z.number().int()])).optional() })
/** A log the page lists, in display order; `exists` is false until the file is written. */
export const LogFileSchema = z.object({ id: z.string(), exists: z.boolean(), total_bytes: z.number().nullable() })
/**
 * `lines` is the raw tail. `entries` are those lines classified and filtered by `q` and `level`; `counts` cover the tail
 * before the filters, `count_tones` mark the counts that need attention, and `matched` counts what the filters keep.
 */
export const LogsSchema = z.looseObject({
  file: z.string(), tail: z.number().optional(), lines: z.array(z.string()), truncated: z.boolean().optional(), total_bytes: z.number().optional(), mtime: NullableNumber.optional(), hint: z.string().optional(),
  entries: z.array(LogEntrySchema).optional(), files: z.array(LogFileSchema).optional(),
  counts: z.object({ error: z.number().int(), warning: z.number().int(), lines: z.number().int() }).optional(), matched: z.number().int().optional(),
  /** The tone the page gives each count's figure: `error` or `warning` while the tail holds one, else null. */
  count_tones: z.object({ error: z.enum(['error']).nullable(), warning: z.enum(['warning']).nullable() }).optional(),
})
export type Logs = z.infer<typeof LogsSchema>
export type LogEntry = z.infer<typeof LogEntrySchema>
export type LogLevel = z.infer<typeof LogLevelSchema>
export type LogLevelFilter = z.infer<typeof LogLevelFilterSchema>
export type LogFile = z.infer<typeof LogFileSchema>
/** TAL-2479: a chart's peak point (the first of equal largest values; null for an empty series) and its scale maximum (the largest value, 0 when none is positive). Clients format both. */
export const ChartPeakSchema = z.object({ peak_index: z.number().int().nullable(), max: z.number() })
export type ChartPeak = z.infer<typeof ChartPeakSchema>
/**
 * TAL-1117: the interval an Insights read covers, resolved on the server calendar. A session counts when
 * `start <= activity < end`, or `<= end` while `through_now`. `start_date` and `end_date` are its first and last days,
 * `today` the server's current day (the latest a date control offers), `bucket` the span of each `daily_tokens` row.
 */
export const InsightsRangeSchema = z.object({
  mode: z.enum(['preset', 'custom']).describe('`custom` when `start`/`end` were served; `preset` for the trailing `days` window, including a fallback.'),
  start: z.number().describe('Unix seconds, inclusive.'),
  end: z.number().describe('Unix seconds: exclusive, or the server clock while `through_now`.'),
  through_now: z.boolean(),
  start_date: z.string(), end_date: z.string(), today: z.string(),
  timezone: z.string().describe('The IANA zone of the server calendar that dates, days and hours use.'),
  bucket: z.enum(['day', 'month']).describe('`month` once the range passes 366 days; each `daily_tokens` row then totals a month, dated by its first day in the range.'),
  fallback_reason: z.enum(['invalid_start', 'invalid_end', 'future']).nullable().describe('Why a requested custom range was not served: a blank or unreadable endpoint, or a start after the clock. Null otherwise.'),
  adjustments: z.array(z.enum(['reversed', 'capped'])).describe('How a served custom range differs from the request: its endpoints swapped, or its start moved up to five calendar years before its last day.'),
})
export type InsightsRange = z.infer<typeof InsightsRangeSchema>
export const InsightsSchema = z.looseObject({
  period_days: z.number().optional().describe('The days from `range.start_date` through `range.end_date`.'), range: InsightsRangeSchema, total_sessions: z.number().optional(), total_messages: z.number().optional(), total_tokens: z.number().optional(), total_input_tokens: z.number().optional(), total_output_tokens: z.number().optional(),
  total_cache_read_tokens: z.number().optional(), total_cache_hit_percent: NullableNumber.optional(), total_cost: z.number().optional(), activity_by_day: z.array(z.looseObject({ day: z.string(), sessions: z.number() })).optional(),
  activity_by_hour: z.array(z.looseObject({ hour: z.number(), sessions: z.number() })).optional(), daily_tokens: z.array(z.looseObject({ date: z.string(), input_tokens: z.number().optional(), output_tokens: z.number().optional(), total_tokens: z.number().optional().describe('TAL-1750: input plus output for the day.'), cache_read_tokens: z.number().optional(), cost: z.number().optional(), sessions: z.number().optional() })).optional(),
  /**
   * TAL-1750: one row per model with its token split, prompt-cache hit rate and its share of the period's sessions, tokens
   * and cost (whole percents). `display_share` is the one share a row shows: cost when any, else tokens, else sessions.
   */
  models: z.array(z.looseObject({
    model: z.string().optional(), sessions: z.number().optional(), input_tokens: z.number().optional(), output_tokens: z.number().optional(), total_tokens: z.number().optional(),
    cache_read_tokens: z.number().optional(), cache_hit_percent: NullableNumber.optional(), cost: z.number().optional(),
    session_share: z.number().optional(), token_share: z.number().optional(), cost_share: z.number().optional(), display_share: z.number().optional(),
  })).optional(),
  /** TAL-2479: each Usage chart's peak and maximum: `daily` per metric over `daily_tokens`, `by_day` over `activity_by_day`, `by_hour` over `activity_by_hour`. */
  chart_peaks: z.object({ daily: z.object({ tokens: ChartPeakSchema, cost: ChartPeakSchema, sessions: ChartPeakSchema }), by_day: ChartPeakSchema, by_hour: ChartPeakSchema }),
})
export type Insights = z.infer<typeof InsightsSchema>
export const DashboardStatusSchema = z.looseObject({ running: z.boolean(), enabled: z.string().optional(), url: z.string().optional(), browser_url: z.string().optional(), host: z.string().optional(), port: z.number().int().optional(), version: z.string().optional(), error: z.string().optional() })
/**
 * Gateway status for the Settings banner (TAL-266). `running` and `configured` come from the Agent health probe; when it
 * is inconclusive, stale running metadata or known gateway sessions mark the gateway configured. `platforms` are the
 * messaging platforms of known gateway sessions; `last_active` is the gateway session index's ISO mtime while running, else "".
 * TAL-805: `gateway_mode` is the active profile's mode and decides `running` when it is not null. It is null for a remote
 * gateway, or for the root profile when the sidecar cannot answer; a named profile whose mode is unconfirmed reads `stopped`.
 */
/**
 * TAL-1627: whether Web's local `hermes gateway` CLI controls the Gateway it monitors, the one answer every lifecycle entry
 * point (Gateway Start/Stop/Restart, health restart, the post-update restart) and Settings read. `local_gateway` (managed):
 * no explicit Gateway URL, or a loopback URL whose endpoint a verified gateway of the active profile owns now or owned
 * before (Web's custody record). `external_gateway`: a non-loopback, malformed or foreign-held URL. `local_gateway_unproven`:
 * a loopback URL no gateway of this profile has been proven to serve. `unverified`: the ownership evidence could not be read.
 * `start_command` is the profile's exact one-time CLI start, sent only for a stopped unproven loopback Gateway.
 */
export const GatewayLifecycleSchema = z.object({
  managed: z.boolean(),
  reason: z.enum(['local_gateway', 'external_gateway', 'local_gateway_unproven', 'unverified']),
  start_command: NullableString,
})
export type GatewayLifecycle = z.infer<typeof GatewayLifecycleSchema>
/** TAL-1627: the 409 body of a lifecycle action refused because Web does not control the monitored Gateway; nothing ran. */
export const GatewayLifecycleRefusalSchema = z.object({ error: z.string(), ok: z.literal(false), code: z.literal('gateway_externally_managed'), action: z.enum(['start', 'stop', 'restart']), lifecycle: GatewayLifecycleSchema })
export const GatewayStatusSchema = z.object({
  running: z.boolean(), configured: z.boolean(), gateway_mode: GatewayModeSchema.nullable(), platforms: z.array(z.object({ name: z.string(), label: z.string() })), last_active: z.string(), session_count: z.number().int(),
  health: z.object({ state: NullableString, reason: NullableString, gateway_state: NullableString }),
  lifecycle: GatewayLifecycleSchema.describe('TAL-1627: whether Start/Stop/Restart may run; clients offer them only when `managed`.'),
})
export type GatewayStatus = z.infer<typeof GatewayStatusSchema>
export const GatewayActionSchema = z.object({ ok: z.literal(true), action: z.enum(['start', 'stop', 'restart']), message: z.string(), status: GatewayStatusSchema })
export const DashboardConfigSchema = z.object({ enabled: z.enum(['auto', 'always', 'never']), url: z.string() })
/** A Project OS Markdown doc as the workspace reader returns it; it is not a file-browser read, so it has no `source` or `preview`. */
const ProjectOsDocSchema = FileContentSchema.omit({ source: true, preview: true, preview_too_large: true })
/**
 * Project OS dashboard for a repo found from the last workspace or the `board`'s default workdir (TAL-266). Every field is
 * null or empty when the profile has no local workspace I/O or no repo is found. `onboarding.active` means the docs came
 * from the repo root's `PROJECT.md`/`PLAN.md`/`STATUS.md` instead of `docs/project-os/`.
 */
export const ProjectOsDashboardSchema = z.object({
  workspace: NullableString, repo_root: NullableString, selected_board_slug: NullableString.optional(), git: GitBadgeSchema.nullable(),
  docs: z.object({ project: ProjectOsDocSchema.nullable(), plan: ProjectOsDocSchema.nullable(), status: ProjectOsDocSchema.nullable(), blocker_resolver: ProjectOsDocSchema.nullable() }).partial(),
  handoff: z.record(z.string(), Json).nullable(), active: z.record(z.string(), Json).nullable(), heartbeat: z.record(z.string(), Json).nullable(),
  onboarding: z.looseObject({ active: z.boolean(), doc_source: z.enum(['project-os', 'root']) }).optional(), goal_summary: z.string(),
})
export type ProjectOsDashboard = z.infer<typeof ProjectOsDashboardSchema>
/** One server projection used by chat readiness, HTTP refusals, and persisted stream errors. */
export const AgentRuntimeMetadataSchema = z.object({
  agent_runtime_reason: z.enum(['update_active', 'recovery_incomplete', 'source_changed', 'unknown']).optional(),
  agent_update_state: z.string().optional(),
  retryable: z.boolean().optional(),
  restart_scheduled: z.boolean().optional(),
})
export type AgentRuntimeMetadata = z.infer<typeof AgentRuntimeMetadataSchema>
/** TAL-951: whether Web chat can run, from the Agent sidecar's status; `condition` says why not, null when available. */
export const ChatReadinessSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(true), condition: z.null() }),
  z.object({ available: z.literal(false), condition: z.enum(['sidecar_unavailable', 'agent_incompatible', 'agent_runtime_stale']), ...AgentRuntimeMetadataSchema.shape }),
])
export type ChatReadiness = z.infer<typeof ChatReadinessSchema>
/** TAL-2162: a health row's dot; clients word `ok` and an `error` without `display_reason`. */
export const HealthDisplayStateSchema = z.enum(['ok', 'warning', 'error', 'idle'])
const healthDisplay = (what: string) => ({
  display_state: HealthDisplayStateSchema.describe(`TAL-2162: ${what}.`),
  display_reason: z.string().nullable().optional().describe('TAL-2162: the text beside the dot when not `ok`; null when there is none.'),
})
/** Messaging-gateway liveness (`alive`, `details`, `gateway_chat`) for Settings → System, plus Web chat readiness in `chat`. */
export const AgentHealthSchema = z.looseObject({ ...healthDisplay('`alive` true is `ok`, false `error` with `details.reason`, null `idle` with `details.state`'), chat: ChatReadinessSchema.optional().describe('Always sent since TAL-951; absent from older servers.'), gateway_lifecycle: GatewayLifecycleSchema.describe('TAL-1627: whether the gateway restart may run; clients offer it only when `managed`.'), alive: z.boolean().nullable().optional(), checked_at: z.string().optional(), details: z.looseObject({ state: z.string().optional(), reason: z.string().optional() }).optional(), gateway_chat: z.looseObject({ enabled: z.boolean().optional(), backend: z.string().optional(), base_url_configured: z.boolean().optional(), api_key_configured: z.boolean().optional() }).optional(), error: z.string().optional() })
export const SystemHealthSchema = z.looseObject({
  ...healthDisplay('`status` ok is `ok`, partial `warning`, unavailable `error`'),
  available: z.boolean().optional(), status: z.string().optional(), checked_at: z.string().optional(), cpu: Json.nullable().optional(), memory: Json.nullable().optional(),
  disk: z.looseObject({ percent: z.number().optional(), total_bytes: z.number().optional(), used_bytes: z.number().optional(), display_level: QuotaLevelSchema.describe('TAL-2162: `critical` from 95% used, `warning` from 85%, else `healthy`.') }).nullable().optional(),
  errors: z.array(z.looseObject({ code: z.string().optional(), metric: z.string().optional() })).optional(), webui_runtime: Json.optional(),
})
export const UpdateStateSchema = z.enum(['up_to_date', 'release_ready', 'commits_behind', 'local_changes', 'finish', 'manual', 'check_failed', 'off', 'unknown'])
export type UpdateState = z.infer<typeof UpdateStateSchema>
const AgentSupportSchema = z.enum(['supported', 'unchecked', 'unsupported'])
/** TAL-2835: a Web candidate's Agent window against the installed Agent; `unknown` when the release publishes no window. */
const WebAgentSupportSchema = z.enum([...AgentSupportSchema.options, 'unknown'])
const webAgentSupport = {
  agent_support: WebAgentSupportSchema.optional().describe('Web only (TAL-2835): the installed Hermes Agent against this release\'s published Agent window. `unsupported`: the Agent is older than the window, so installing it needs `confirmed_web_version`; `unchecked`: newer or unknown Agent; `unknown` (target only; a version entry omits both fields): no published window, or no pending update.'),
  agent_support_label: z.string().nullable().optional().describe('Web only (TAL-2835): `agent_support` worded to fit one phone line, such as `Needs Agent v0.23.4–v0.23.6`; null when `supported` or `unknown`.'),
}
export const UpdateVersionSchema = z.object({
  version: z.string().describe('The release as shown: the Agent tag or the Web release tag.'),
  ref: z.string().describe('What `updates.apply`/`updates.force` accept back as `version`: the Agent tag or the Web semver.'),
  sha: z.string().optional().describe('Agent only: the commit the tag peels to.'),
  release_url: z.string().nullable(),
  latest: z.boolean().describe('The channel\'s newest release, the one an update without `version` installs.'),
  folded: z.boolean().describe('Shown behind the folded "more versions" node: every entry except the newest.'),
  support: AgentSupportSchema.optional().describe('Agent only: this release\'s classification against the verified Agent window.'),
  support_label: z.string().optional().describe('Agent only: `support` worded to fit one phone line.'),
  ...webAgentSupport,
}).describe('TAL-946: one installable Stable release newer than the installed one.')
export type UpdateVersion = z.infer<typeof UpdateVersionSchema>
export const UpdateAvailabilitySchema = z.enum(['available', 'on_server', 'up_to_date', 'check_failed', 'off', 'unknown'])
export type UpdateAvailability = z.infer<typeof UpdateAvailabilitySchema>
export const UpdateTargetSchema = z.looseObject({
  failed_update: z.object({ version: z.string(), restored_version: z.string() }).optional().describe('Web only: the update that failed before HTTP readiness and the restored package version. Manual retry remains available.'),
  name: z.string().optional(), channel: z.enum(['stable', 'nightly', 'experimental', 'canary', 'main']).optional(),
  unsupported: z.boolean().optional().describe('Deprecated (TAL-350): `support === \'unchecked\'`, kept for older clients.'),
  support: AgentSupportSchema.optional().describe('Agent target only (TAL-350): `supported` when the target revision is exactly a release in the verified Agent window, else `unchecked`; an `unchecked` apply requires `confirmed_agent_revision`.'),
  support_label: z.string().optional().describe('Agent target only (TAL-946): `support` worded to fit one phone line.'),
  current_support: AgentSupportSchema.optional().describe('Agent target only: the installed Agent revision against the verified window; `unsupported` (TAL-2833) when it is a release older than the window\'s oldest, which only `current_support` reports.'),
  current_support_label: z.string().nullable().optional().describe('Agent target only (TAL-2833): the note shown beside the installed Agent, null when `current_support` is `supported`.'),
  ...webAgentSupport,
  agent_compatible_ref: z.string().nullable().optional().describe('Web target only (TAL-2835): when the newest release is `unsupported`, the `ref` of the newest listed version that still supports the installed Agent (served unfolded); else null. Automatic updates install it instead of the newest.'),
  supported_revision: z.string().optional(), supported_version: z.string().optional(), candidate_revision: z.string().optional(), behind: z.number().nullable().optional(), current_sha: z.string().nullable().optional(), latest_sha: z.string().nullable().optional(), compare_url: z.string().optional(), repo_url: z.string().optional(), error: z.string().optional(), ok: z.boolean().optional(), manual_update: z.boolean().optional(), no_git: z.boolean().optional(), install_kind: z.literal('npm').optional(), npm: z.string().optional(), channel_switch: z.boolean().optional(), dirty: z.boolean().optional(), metadata_repair: z.boolean().optional(), release_url: z.string().optional(), ignored: z.boolean().optional(), stale_check: z.boolean().optional(), current_version: z.string().optional(),
  state: UpdateStateSchema.describe('TAL-559: the status clients word; `off` when checks are disabled or Agent updates are ignored.'),
  can_apply: z.boolean().describe('The apply action is available for this target.'),
  availability: UpdateAvailabilitySchema.describe('TAL-2862: the status and apply availability shown in System settings.'),
  installed_unverified: z.boolean().describe('`release_ready` only: the installed revision sits on no release tag.'),
  manual_link: z.boolean().describe('Show the manual-install (releases) link.'),
  target_version: z.string().nullable().describe('The version the update path leads to, when one is shown.'),
  latest_release_tag: z.string().min(1).optional().describe('The latest known release tag for this component and channel, independent of the installed version or branch target.'),
  latest_release_tag_distinct: z.boolean().optional().describe('Show the latest release tag when this component’s installed and target lines do not already name it.'),
  summary_available: z.boolean().describe('TAL-759: offer "Summarize with AI" for this target (`release_ready` or `commits_behind`).'),
  versions: z.array(UpdateVersionSchema).describe('TAL-946: every installable Stable release newer than the installed one, newest first; empty unless `release_ready` can apply.'),
  folded_count: z.number().int().nonnegative().describe('How many `versions` are `folded`.'),
  figure_tone: z.literal('warning').nullable().optional().describe('TAL-2162, `/api/updates/check` Agent target only: `warning` while an update can be applied (`release_ready`, `commits_behind`, `finish`) or the gateway probe reports the Agent down.'),
})
export const AgentRecoveryStateSchema = z.object({ phase: z.enum(['idle', 'running', 'waiting', 'complete', 'blocked']), attempt: z.number().int().nonnegative(), detail: z.string(), retry_at: z.string().nullable(), operation_id: z.uuid().optional(), operation: AgentUpdateOperationSchema.optional(), verified_revision: z.string().regex(/^[a-f0-9]{40}$/).optional(), runtime_revision: z.string().regex(/^[a-f0-9]{40}$/).optional(), verified_version: z.string().nullable().optional(), failure_reasons: z.array(RecoveryFailureReasonSchema).optional() })
export type AgentRecoveryState = z.infer<typeof AgentRecoveryStateSchema>
export const UpdatesCheckSchema = z.looseObject({ agent_recovery: AgentRecoveryStateSchema.optional(), disabled: z.boolean().optional(), cached: z.boolean().optional(), channel: z.string().optional(), agent_channel: AgentUpdateChannelSchema.optional(), checked_at: z.number().optional(), include_agent: z.boolean().optional(), webui: UpdateTargetSchema.nullable().optional(), agent: UpdateTargetSchema.nullable().optional() })
export const UpdatesSummarySchema = z.object({
  ok: z.boolean(), target: z.enum(['webui', 'agent']), summary: z.string(),
  current_version: z.string().nullable().describe('The installed version this summary starts from.'),
  target_version: z.string().nullable().describe('The version this summary leads to, when the update names one.'),
  summary_sections: z.array(z.object({ title: z.string(), items: z.array(z.string()) })).describe('Display-ready headed bullet lists; empty when nothing is pending.'),
  generated_by: z.enum(['llm', 'fallback', 'none']).describe('`fallback` when no model answered; `none` when the target has no pending update to summarize.'),
  source: z.enum(['release_notes', 'commits', 'none']).describe('Stable targets summarize the release notes they install; commit-tracking targets, or unreadable notes, use commit subjects.'),
  cached: z.boolean(),
})
export type UpdatesSummary = z.infer<typeof UpdatesSummarySchema>
/**
 * TAL-1629: a Web update blocked only by this server's own local chats. Its operator may update anyway: the update saves
 * those `runs` chats as interrupted first. The token is good once, until `expires_at`, for the same operator, update and chats.
 */
export const UpdateInterruptConfirmationSchema = z.object({
  token: z.string().regex(/^[a-f0-9]{32}$/),
  runs: z.number().int().positive(),
  expires_at: z.iso.datetime(),
})
export const UpdateApplySchema = z.looseObject({
  recovery_only: z.boolean().optional().describe('Only a retained transaction was repaired; the selected update outcome remains unverified.'),
  recovery_pending: z.boolean().optional().describe('The initiating operation remains active through automatic recovery; follow its notification_id without replaying the update.'),
  verified_revision: z.string().regex(/^[a-f0-9]{40}$/).optional(), verified_version: z.string().nullable().optional(),
  recovery_compatibility: z.object({ manual_execution: z.boolean(), bot_chat_delivery: z.boolean() }).optional()
    .describe('Whether the target Agent can reconcile retained manual execution and pending Bot Chat records. A false value blocks the update before any source or repair-intent change.'),
  ok: z.boolean().optional(), status: z.string().optional(), error: z.string().optional(), message: z.string().optional(), lock: Json.optional(), confirmation_required: z.boolean().optional(), refresh_confirmation: AgentRefreshConfirmationSchema.optional(), candidate_revision: z.string().optional(), supported_revision: z.string().optional(), supported_version: z.string().optional(), agent_channel: AgentUpdateChannelSchema.optional(), notification_id: z.uuid().optional(), channel_switch: z.boolean().optional(), backup_dir: z.string().nullable().optional(), backup_failed: z.boolean().optional(), stash_conflict: z.boolean().optional(), gateway_restart: z.string().optional().describe('TAL-953: `waiting_for_idle` when an Agent update left the gateway restart to wait for the gateway\'s running work; the update notification reports its outcome.'),
  interrupt_failed: z.boolean().optional().describe('TAL-1629: a confirmed Update anyway stopped, but could not save every interrupted chat, so nothing was installed.'),
  interrupt_confirmation: UpdateInterruptConfirmationSchema.optional(),
  agent_support_confirmation: z.object({
    version: z.string().describe('Send back as `confirmed_web_version` to install it anyway.'),
    installed_agent_version: z.string().nullable(),
    supported_range: z.string().nullable().describe('The Agent releases this Web version supports, such as `v0.23.4–v0.23.6`.'),
    message: z.string(),
  }).optional().describe('TAL-2835: with `confirmation_required`, the Web update would drop the installed Hermes Agent; nothing was installed.') })
/** `verifying` (TAL-1138): the gateway restarted, and the server is checking that the new gateway process and the Agent runtime answer. */
export const UpdateNotificationPhaseSchema = z.enum(['applying', 'awaiting_confirmation', 'waiting_for_idle', 'restarting', 'verifying', 'recovering', 'succeeded', 'blocked', 'failed', 'unknown'])
export const UpdateNotificationActionSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/),
  label: z.string().min(1).max(80),
  style: z.enum(['default', 'primary', 'destructive']),
  acknowledges: z.boolean(),
})
export const CronCompletionNoticeSchema = z.object({
  execution_id: z.string().min(1).max(128),
  completed_at: z.number(),
  outcome: z.enum(['succeeded', 'failed', 'cancelled']),
  notification_id: z.uuid(),
  unread: z.boolean(),
})
export type CronCompletionNotice = z.infer<typeof CronCompletionNoticeSchema>
export const CronHistoryDestinationSchema = z.object({
  key: z.literal('tasks.history'),
  label: z.string().min(1).max(80),
  job_id: z.string().min(1).max(64),
  profile: z.string().min(1).max(64),
  execution_id: CronCompletionNoticeSchema.shape.execution_id,
})
export type CronHistoryDestination = z.infer<typeof CronHistoryDestinationSchema>
export const UpdateNotificationDestinationSchema = z.union([CronHistoryDestinationSchema, z.object({
  key: z.string().min(1).max(64).regex(/^(?!tasks\.history$)[a-z0-9][a-z0-9_.-]*$/),
  label: z.string().min(1).max(80),
})])
export type UpdateNotificationDestination = z.infer<typeof UpdateNotificationDestinationSchema>
/** TAL-2841: how far the active step has come, such as bytes of the package downloaded or Git objects received. */
export const UpdateStepProgressSchema = z.object({
  done: z.number().int().nonnegative(),
  total: z.number().int().positive(),
  unit: z.enum(['bytes', 'objects']),
})
/**
 * TAL-1138: one step of an update as its Updating dialog lists it; the server derives every label and state. TAL-2841: an
 * update started by this server lists the job's own steps (Web: `download` to `switch`; Agent: `fetch`, `merge`,
 * `dependencies`) in place of the single `install` step older records keep.
 */
export const UpdateStepSchema = z.object({
  id: z.enum(['install', 'download', 'verify', 'dependencies', 'self_check', 'switch', 'fetch', 'merge', 'web_restart', 'ready', 'gateway_wait', 'gateway_restart', 'agent_ready', 'recovery']),
  label: z.string().min(1).max(80),
  state: z.enum(['done', 'active', 'pending', 'failed']),
  started_at: z.iso.datetime().nullable().optional().describe('TAL-2841: when the step started; null while pending, absent on records from before step timings.'),
  finished_at: z.iso.datetime().nullable().optional().describe('TAL-2841: when the step finished or failed; null until then.'),
  duration_ms: z.number().int().nonnegative().nullable().optional().describe('TAL-3013: milliseconds from `started_at` to `finished_at`; null until the step finished, absent where those are.'),
  detail: z.string().max(160).nullable().optional().describe('TAL-2841: the active step\'s current one-line status, such as the latest npm output line or what the Agent waits for.'),
  progress: UpdateStepProgressSchema.nullable().optional().describe('TAL-2841: the active step\'s measured progress, when the job can count it.'),
})
/** TAL-2841: one piece of running work a waiting restart waits for. A chat is named by its title. */
export const UpdateRestartWaitSchema = z.object({
  kind: z.enum(['chat', 'run', 'terminal', 'scheduled']),
  label: z.string().min(1).max(160),
  session_id: z.string().max(128).nullable(),
})
export const AgentUpdateRecoverySchema = z.object({
  operation: AgentUpdateOperationSchema, attempt_error: z.string().max(2000).nullable(), runtime_revision: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  rollback: z.boolean().nullable().optional(),
  outcome: z.enum(['recovering', 'target_installed', 'baseline_restored', 'other_revision', 'blocked', 'unknown']),
})
export const UpdateNotificationSchema = z.object({
  id: z.uuid(),
  kind: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/).describe('What the record reports: `update` (an update operation), `update_available` (TAL-2001: a newer version of `target` can be installed from System settings; phase `available`, one record per target, rewritten as unread when the version changes), `agent_warning`, `agent_recovery`, `web_refresh`, or another server notice. Clients show an unknown kind as a generic row.'),
  target: z.enum(['webui', 'agent']).nullable(),
  phase: z.union([UpdateNotificationPhaseSchema, z.string().min(1).max(64)]),
  severity: z.enum(['info', 'warning', 'critical']),
  persistent: z.boolean(),
  requires_acknowledgement: z.boolean(),
  actions: z.array(UpdateNotificationActionSchema).max(4),
  destination: UpdateNotificationDestinationSchema.nullable(),
  title: z.string(),
  message: z.string(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  read_at: z.iso.datetime().nullable(),
  acknowledged_at: z.iso.datetime().nullable(),
  acknowledged_action_id: z.string().nullable(),
  verified_revision: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  verified_version: z.string().min(1).max(80).nullable(),
  /** The apply's own explanation of a failed or blocked attempt, or of a success that needs attention (an Agent update that kept local edits in the git stash), line breaks kept; null otherwise. */
  detail: z.string().max(2000).nullable(),
  recovery: AgentUpdateRecoverySchema.optional(),
  failure_summary: z.string().min(1).max(200).optional().describe('TAL-2840: one line naming why automatic Agent recovery stopped and how many services it could not finish, such as `3 gateway services: configuration changed`; absent when nothing failed or from servers that predate it.'),
  failure_reasons: z.array(RecoveryFailureReasonSchema).max(16).optional().describe('TAL-2840: each service automatic Agent recovery could not finish, once, in the order recovery reported them: `subject` is the service name and `reason` a short clause. Clients list these instead of `detail`, which keeps the raw text for logs.'),
  /** Whether this completion may interrupt the reader with a toast. Its inbox and task markers still show. */
  show_toast: z.boolean().optional(),
  unread: z.boolean(),
  active: z.boolean(),
  requires_interaction: z.boolean(),
  can_dismiss: z.boolean(),
  /** TAL-1138: the update's steps in order; empty for records that are not updates. */
  steps: z.array(UpdateStepSchema).max(12),
  output_tail: z.array(z.string().max(160)).max(6).optional().describe('TAL-2841: the last lines of npm and Git output while an update runs, redacted, oldest first.'),
  restart_waiting_for: z.array(UpdateRestartWaitSchema).max(24).optional().describe('TAL-2841: while the phase is `waiting_for_idle` or `restarting`, the running work the restart waits for; empty once nothing blocks it.'),
  waiting_for_restart: z.boolean().describe('TAL-2862: the active timeline step is waiting for a restart, including a wait before any blockers are listed.'),
  from_version: z.string().min(1).max(80).nullable().optional().describe('TAL-2841: the version installed when the update started, once the job resolved it.'),
  to_version: z.string().min(1).max(80).nullable().optional().describe('TAL-2841: the version the update installs, once the job resolved it.'),
  started_at: z.iso.datetime().optional().describe('TAL-2841: when the update operation started.'),
  finished_at: z.iso.datetime().nullable().optional().describe('TAL-2843: when the update operation ended (`succeeded`, `failed`, `blocked` or `unknown`), the finish of its last step; null while it runs or waits. Clients show `duration_ms`, or a running time from `started_at` while it is null.'),
  duration_ms: z.number().int().nonnegative().nullable().optional().describe('TAL-3013: milliseconds from `started_at` to `finished_at`; null while the update runs or waits, absent where those are.'),
  /** TAL-1138: every client that sees this record opens its Updating dialog, which cannot be closed while this holds; Web may hide it while `active`, and the update goes on. */
  presents_dialog: z.boolean(),
  /** TAL-1138: how an open Updating dialog for this record closes: not at all, with Close, with Restart later (the wait goes on), or by itself after showing the outcome. */
  dialog_close: z.enum(['none', 'close', 'restart_later', 'auto']),
})
export const FrontendBuildIdSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const TabIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
/** Server comparison of the frontend build one Web tab loaded against the build the server now serves. */
export const FrontendBuildSchema = z.object({
  current_build: FrontendBuildIdSchema.nullable(),
  loaded_build: FrontendBuildIdSchema.nullable(),
  refresh_required: z.boolean(),
  notification_id: z.uuid().nullable(),
})
export const UpdateNotificationsSchema = z.object({
  scope_id: z.string().min(1).max(64),
  frontend_build: FrontendBuildSchema,
  notifications: z.array(UpdateNotificationSchema),
  /** Update operation the requesting tab most recently started or rejoined from Settings (even once dismissed); its Updating dialog follows this record. */
  tab_update: UpdateNotificationSchema.nullable(),
  /** When the requesting tab last started or rejoined `tab_update`; a rejoin changes only this. */
  tab_joined_at: z.iso.datetime().nullable(),
  unread_count: z.number().int().nonnegative(),
  clearable_count: z.number().int().nonnegative(),
  can_clear: z.boolean(),
})
export type UpdateNotification = z.infer<typeof UpdateNotificationSchema>
export type UpdateNotifications = z.infer<typeof UpdateNotificationsSchema>
export type UpdateStepProgress = z.infer<typeof UpdateStepProgressSchema>
export type UpdateRestartWait = z.infer<typeof UpdateRestartWaitSchema>
/** TAL-806: a plugin setting as Settings shows it; `locked` marks a secret the server's launch environment supplies, so an edit would not take effect. */
export const PluginSettingViewSchema = PluginSettingFieldSchema.extend({ locked: z.boolean().optional() })
export type PluginSettingView = z.infer<typeof PluginSettingViewSchema>
/** TAL-1276: a plugin OAuth client as Settings shows it; `can_sign_out` is true while the profile stores a grant for it (any state but `logged_out`). */
export const PluginOAuthClientViewSchema = PluginOAuthClientSchema.extend({ can_sign_out: z.boolean() })
export type PluginOAuthClientView = z.infer<typeof PluginOAuthClientViewSchema>
/**
 * TAL-2664: one plugin idle task as Settings shows it. `status`: `paused`; `ok` or `error` from its last run; `waiting` when an
 * owner seeded it and it has not run; `not_seeded` when a loaded plugin registered it and no owner has observed it yet.
 * `next_due_at` is null while paused or unseeded. `can_pause`: this session may pause or resume it (owner, seeded task).
 */
export const PluginIdleTaskStatusSchema = z.enum(['paused', 'ok', 'error', 'waiting', 'not_seeded'])
export const PluginIdleTaskViewSchema = z.object({ name: z.string(), status: PluginIdleTaskStatusSchema, paused: z.boolean(), run_count: z.number().int().nonnegative(), last_run_at: z.iso.datetime().nullable(), next_due_at: z.iso.datetime().nullable(), interval_hours: z.number().nullable(), last_result: z.string().nullable(), can_pause: z.boolean() })
export type PluginIdleTaskView = z.infer<typeof PluginIdleTaskViewSchema>
/**
 * TAL-2664: who runs the profile's plugin idle tasks. `gateway`: its gateway is running and polls them. `none`: no gateway, so
 * Talaria only shows them (nothing here runs a task).
 */
export const PluginIdleTaskRunnerSchema = z.enum(['gateway', 'none'])
export const PluginSchema = z.looseObject({ key: z.string(), name: z.string().optional(), kind: z.string().optional(), enabled: z.boolean().optional(), description: z.string().optional(), version: z.string().optional(), activation: z.string().optional(), is_active_provider: z.boolean().optional(), hooks: z.array(Json).optional(),
  /** TAL-2132: the key's first path segment (`image_gen` for `image_gen/fal`), `""` when it has none. */
  category: z.string().optional(),
  /** TAL-2132: `installed` when the plugin's directory sits directly in the profile's `plugins/`, else `bundled` (shipped with the Agent). */
  source: z.enum(['installed', 'bundled']).optional(),
  /** TAL-2133: `POST /api/plugins/enabled` can turn this plugin on or off; false for an `exclusive` backend and on an Agent before v0.22.7. */
  can_toggle: z.boolean().optional(),
  /** Stored Agent check, absent when the installed Agent lacks cached update support. */
  update: z.object({ available: z.boolean(), latest_revision: z.string().optional() }).optional(),
  /** TAL-1829: an Agent update turned this plugin off and later updates retry it; absent otherwise and on Agents before v0.22.6. */
  disabled_reason: PluginDisabledReasonSchema.optional(),
  /** TAL-806: the manifest's `config_schema` fields with current values; absent when the plugin declares none. */
  settings: z.array(PluginSettingViewSchema).optional(),
  /**
   * TAL-1276: the OAuth clients the manifest declares (Agent v0.22.3+), each with its sign-in state and the two hosts the
   * sign-in sends the code to. Sign in through `/api/onboarding/oauth/start` with provider `plugin:<key>:<id>`; absent
   * when the plugin declares none or the Agent cannot sign in to plugin clients.
   */
  oauth_clients: z.array(PluginOAuthClientViewSchema).optional(),
  /** TAL-2664: the plugin's idle tasks in this profile, by name; absent when it has none or the Agent has none. */
  idle_tasks: z.array(PluginIdleTaskViewSchema).optional() })
/**
 * TAL-1914: the active profile's `plugins.auto_apply` and `plugins.auto_update_check_hours`. `inactive_reason` says why the switch
 * has no effect: the apply tick runs only in a gateway (`no_gateway`), and a zero interval never runs it (`checks_off`).
 */
export const PluginAutoUpdateViewSchema = z.object({ auto_apply: z.boolean(), check_hours: z.number().nonnegative(), inactive_reason: z.enum(['no_gateway', 'checks_off']).nullable() })
export type PluginAutoUpdateView = z.infer<typeof PluginAutoUpdateViewSchema>
/**
 * `auto_update` (TAL-1914): present only on an Agent with the switch and Update all (v0.23.0+), which hides both on older Agents.
 * `read_only` (TAL-806): this session may not save plugin `settings` (not the server owner, or no sidecar).
 * `plugin_isolation_advisory` (TAL-820): more than one profile has third-party plugins installed and one of those runs them
 * `in_process`, so Settings recommends `plugins.isolation: host`; Talaria never sets the mode.
 */
/** TAL-2132: Settings › Tools › Plugins' groups, in display order. */
export const PluginGroupIdSchema = z.enum(['installed', 'platforms', 'web', 'image_gen', 'video_gen', 'browser', 'dashboard_auth', 'memory', 'model_providers', 'other'])
export type PluginGroupId = z.infer<typeof PluginGroupIdSchema>
/**
 * TAL-2132: `installed` holds every `source: installed` row, comes first and is present even when empty; a bundled row joins the
 * group its `category` names (`-` read as `_`), else `other`. Rows sort by name; other empty groups are left out. With `q`, only
 * groups with a match are listed and `plugin_keys` holds only matches, while both counts describe the whole group. `enabled_percent` is the share turned on, 0 for an empty group.
 */
export const PluginGroupSchema = z.object({ id: PluginGroupIdSchema, plugin_keys: z.array(z.string()), enabled_count: z.number().int(), total_count: z.number().int(), enabled_percent: z.number().min(0).max(100) })
/** TAL-2132: the install's figures, regardless of `q`; `updates_tone` is `warning` while a plugin has an update waiting. */
export const PluginsSummarySchema = z.object({ installed: z.number().int(), bundled: z.number().int(), enabled: z.number().int(), total: z.number().int(), updates: z.number().int(), updates_tone: z.enum(['warning']).nullable() })
export const PluginsSchema = z.looseObject({ plugins: z.array(PluginSchema), total: z.number().int().optional().describe('Installed plugins before the `q` filter (TAL-2129).'), empty: z.boolean().optional(), read_only: z.boolean().optional(), supported_hooks: z.array(z.string()).optional(), unavailable: z.boolean().optional(), plugin_isolation_advisory: z.boolean().optional(), auto_update: PluginAutoUpdateViewSchema.optional(), idle_task_runner: PluginIdleTaskRunnerSchema.optional(), groups: z.array(PluginGroupSchema).optional(), summary: PluginsSummarySchema.optional() })
/** `active`: the Agent holds the server connected. `failed` (TAL-1845): it reports a failed connect or a parked connection. */
export const McpServerStatusSchema = z.enum(['active', 'configured', 'disabled', 'failed', 'invalid_config'])
export const McpServerSchema = z.looseObject({ cost_policy: McpCostPolicySchema.nullable().optional(), events: McpEventsSchema.optional(), parallel_calls: McpParallelCallsSchema.optional(), tool_filter: McpToolFilterSchema.optional(), name: z.string(), id: z.string().optional(), transport: z.string().optional(), enabled: z.boolean().optional(), can_toggle: z.boolean().optional().describe('Whether PATCH can enable or disable this server; false for invalid config, and for a plugin-owned server on an older Agent or a managed install (TAL-2932).'), active: z.boolean().optional(), status: McpServerStatusSchema.optional(), tools: z.number().optional(), tool_count: z.number().int().nullable().optional(), health: z.string().optional(), health_detail: z.string().optional(), health_checked_at: Json.optional(), health_pending: z.boolean().optional() })
export const McpServersSchema = z.looseObject({ servers: z.array(McpServerSchema), health_pending: z.boolean().optional(), reload_required: z.boolean().optional(), toggle_supported: z.boolean().optional() })
/** TAL-818: one connected account of a Nous tool-gateway app; `name` is its alias, else the vendor label. `problem` is its gateway status while it is not active, else null. */
export const ConnectorAccountViewSchema = z.object({ connection_id: z.string(), name: z.string(), problem: z.enum(['pending', 'failed', 'expired', 'revoked', 'inactive']).nullable(), status_reason: z.string().nullable(), active: z.boolean(), created_at: z.string() })
/**
 * TAL-818: one app on the Connectors page. `accounts` are its live accounts, active first. `enabled`: Hermes may use it (the
 * member rule allows it and no other layer locks it). `org_locked` means an organization or role rule keeps it off whatever the member rule says. `rules_editable`: the switch
 * may change the member rule (readable rules and no lock). `tools_off` counts the tools the member rules turn off.
 */
export const ConnectorViewSchema = z.object({
  slug: z.string(), name: z.string(), description: z.string(), category: z.string(), logo_url: z.string().nullable(),
  connected: z.boolean(), accounts: z.array(ConnectorAccountViewSchema), enabled: z.boolean(), org_locked: z.boolean(), rules_editable: z.boolean(), tools_off: z.number().int(),
})
/**
 * TAL-818: the Connectors page. `available` is the Agent's connectors gate; false hides the page. `policy_revision` is the
 * member rules' revision every rule change sends back; null when the rules are read-only (no member layer, or unreadable),
 * so no switch changes them. `sign_in_required` offers Nous sign-in without creating a guest on reads.
 * `rules_error`: why the rules could not be read; every app then reads off (fails closed).
 */
export const ConnectorSignInOfferSchema = z.object({
  available: z.boolean(), due: z.boolean().describe('The native eligible due check at this read; an already delivered offer remains visible independently.'), visible: z.boolean(), offer_id: z.string().nullable(),
  actions: z.array(z.enum(['sign_in', 'dismiss'])), refresh_after: z.number().int().positive().nullable(),
})
export type ConnectorSignInOffer = z.infer<typeof ConnectorSignInOfferSchema>
export const ConnectorsPageSchema = z.object({ available: z.boolean(), sign_in_required: z.boolean().default(false), sign_in_offer: ConnectorSignInOfferSchema.optional(), connectors: z.array(ConnectorViewSchema), policy_revision: z.string().nullable(), rules_error: z.string().nullable() })
/**
 * TAL-818: one app's tools: `enabled`: Hermes may use it (the member rules leave it on and nothing locks it); `locked`: an
 * organization or role rule (by name or tag) keeps it off. `editable`: its switch may change the member rule (readable rules, the app on in them, and no lock).
 */
export const ConnectorToolsViewSchema = z.object({
  connector: z.string(), policy_revision: z.string().nullable(),
  tools: z.array(z.object({ slug: z.string(), name: z.string(), description: z.string(), facet: z.enum(['read', 'write', 'destructive', 'unclassified']), deprecated: z.boolean(), enabled: z.boolean(), locked: z.boolean(), editable: z.boolean() })),
})
export type ConnectorsPage = z.infer<typeof ConnectorsPageSchema>
export type ConnectorView = z.infer<typeof ConnectorViewSchema>
export type ConnectorToolsView = z.infer<typeof ConnectorToolsViewSchema>
export const McpToolsSchema = z.looseObject({ tools: z.array(z.looseObject({ name: z.string().optional(), server: z.string().optional(), description: z.string().optional() })), total: z.number().int().optional(), source: z.string().optional(), inventory_scope: z.string().optional(), unavailable_servers: z.array(z.string()).optional() })
/**
 * One notes source: `joplin`, a `folder:<name>` from `webui_notes_folders`, or a name-matched MCP server (`kind: 'mcp'`).
 * `searchable` is false for an MCP server no adapter reads; searching it answers 400.
 */
export const NotesSourceSchema = z.object({ id: z.string(), name: z.string(), kind: z.enum(['joplin', 'folder', 'mcp']), enabled: z.boolean(), searchable: z.boolean(), tools: z.array(Json) })
export const NotesSourcesSchema = z.looseObject({ enabled: z.boolean().optional(), sources: z.array(NotesSourceSchema).optional(), source: z.string().optional(), inventory_scope: z.string().optional(), recent_ai_notes: z.array(Json).optional(), attach_supported: z.boolean().optional(), automatic_recall_unchanged: z.boolean().optional() })
/**
 * A notes search hit: bounded, redacted display text and a snippet around the query. `source` is the source id. Joplin
 * gives its raw `updated_time`; a folder note gives its path under the root as `id`, its directory as `parent_id`,
 * and its mtime in epoch milliseconds.
 */
export const NoteSearchResultSchema = z.object({ id: z.string(), title: z.string(), snippet: z.string(), parent_id: z.string(), updated_time: Json, source: z.string() })
export const NotesSearchSchema = z.object({ source: z.string(), query: z.string(), results: z.array(NoteSearchResultSchema) })
/** One note for preview: `body` is cut at 50,000 characters (with a notice) and redacted. A folder note has no `created_time` (null). */
export const NoteItemSchema = z.object({ source: z.string(), note: z.object({ id: z.string(), title: z.string(), body: z.string(), parent_id: z.string(), updated_time: Json, created_time: Json, source: z.string() }) })
/** LLM wiki summary: counts and timestamps only, never page bodies or the wiki path. `error` names the exception type when `status` is `error`. */
export const WikiStatusSchema = z.object({
  available: z.boolean(), enabled: z.boolean(), status: z.enum(['missing', 'not_directory', 'ready', 'empty', 'error']), entry_count: z.number().int(), page_count: z.number().int(), raw_source_count: z.number().int(),
  last_updated: z.string().nullable(), last_writer: z.string(), path_configured: z.boolean(), path_source: z.string(), toggle_available: z.literal(false), toggle_reason: z.string(), docs_url: z.string(), error: z.string().optional(),
})
export const WikiBrowseSchema = z.object({ pages: z.array(z.object({ name: z.string(), path: z.string(), size: z.number().int(), mtime: z.number().int() })) })
export const WikiPageSchema = z.object({ content: z.string(), path: z.string() })


// ── onboarding ───────────────────────────────────────────────────────────

/** `oauth_flow` (TAL-398): `device_code` when the provider signs in through `/api/onboarding/oauth/*` instead of taking an API key; `oauth_label` then names the account to sign in with, and `signed_in` says whether the profile already holds its credential. */
export const OnboardingProviderSchema = z.looseObject({ id: z.string(), name: z.string().optional(), label: z.string().optional(), kind: z.string().optional(), oauth: z.boolean().optional(), needs_key: z.boolean().optional(), base_url: NullableString.optional(), models: z.array(Json).optional(), category: z.string().optional(), default_model: z.string().optional(), oauth_flow: z.literal('device_code').nullable().optional(), oauth_label: z.string().optional(), signed_in: z.boolean().optional() })
export const OnboardingStatusSchema = z.looseObject({
  completed: z.boolean(),
  settings: z.looseObject({ bot_name: z.string().optional(), default_model: z.string().optional(), default_workspace: NullableString.optional(), password_enabled: z.boolean().optional() }).optional(),
  setup: z.looseObject({ providers: z.array(OnboardingProviderSchema).optional(), categories: z.array(Json).optional(), current: z.looseObject({ provider: z.string().optional(), model: z.string().optional(), base_url: z.string().optional() }).optional(), current_is_oauth: z.boolean().optional(), unsupported_note: z.string().optional() }).optional(),
  system: z.looseObject({ hermes_found: z.boolean().optional(), imports_ok: z.boolean().optional(), chat_ready: z.boolean().optional(), provider_ready: z.boolean().optional(), provider_configured: z.boolean().optional(), setup_state: z.string().optional(), provider_note: z.string().optional(), provider_note_key: z.string().optional(), missing_modules: z.array(z.string()).optional(), import_errors: z.record(z.string(), z.string()).optional(), config_path: z.string().optional(), env_path: z.string().optional() }).optional(),
  workspaces: z.looseObject({ items: z.array(WorkspaceEntrySchema).optional(), last: NullableString.optional() }).optional(),
  models: ModelsSchema.optional(),
})
export type OnboardingStatus = z.infer<typeof OnboardingStatusSchema>
export const OnboardingProbeSchema = z.looseObject({ ok: z.boolean().optional(), success: z.boolean().optional(), error: z.string().optional(), message: z.string().optional(), models: z.array(Json).optional() })
/**
 * One device-code sign-in (TAL-398). `status` is `pending` until the flow ends `approved`, `denied`, `expired`, `cancelled`
 * or `error`; `ok` is false for every ending without a credential, and `error` then carries the Agent's reason.
 * `user_code`, `verification_url`, `expires_in` and `interval` (seconds between polls) come with the start.
 */
export const OnboardingOAuthSchema = z.looseObject({
  nous_account: NousAccountSchema.nullable().optional(),
  ok: z.boolean().optional(), status: z.string().optional(), url: z.string().optional(), verification_url: z.string().optional(), user_code: z.string().optional(), message: z.string().optional(),
  error: z.string().nullable().optional(), flow_id: z.string().optional(), provider: z.string().optional(), expires_in: z.number().int().optional(), interval: z.number().int().optional(),
  /**
   * TAL-1276, a plugin client's browser sign-in (`plugin:<key>:<id>`, no `user_code`): `verification_url` is the
   * authorize link, `authorize_host` and `token_host` the hosts the code goes to, and `redirect_uri` the address the
   * browser is sent back to. When that address does not open on this machine, send the one the browser shows to
   * `/api/plugins/oauth/redirect`.
   */
  authorize_host: z.string().optional(), token_host: z.string().optional(), redirect_uri: z.string().optional(),
})

// ── automation ───────────────────────────────────────────────────────────

export const CronScheduleSchema = z.looseObject({ kind: z.string().optional(), expr: z.string().optional(), minutes: z.number().optional(), run_at: z.string().optional(), display: z.string().optional() })
export const CronRepeatSchema = z.looseObject({ times: NullableNumber.optional(), completed: z.number().optional() })
export const CronDerivedStateSchema = z.enum(['needs_attention', 'schedule_error', 'paused', 'off', 'error', 'active'])
export type CronDerivedState = z.infer<typeof CronDerivedStateSchema>
/** TAL-2479: the status a job's row shows: `stopping` while a stop is on its way, else `running` during a live run, else `derived_state`. */
export const CronShownStateSchema = z.enum([...CronDerivedStateSchema.options, 'running', 'stopping'])
export type CronShownState = z.infer<typeof CronShownStateSchema>
/** How a run ended, classified by the server: `cancelled` is an operator's stop, never a failure. */
export const CronRunOutcomeSchema = z.enum(['succeeded', 'failed', 'cancelled', 'unknown'])
export const CronJobViewSchema = z.looseObject({
  read_only: z.boolean().optional(), owner_profile: NullableString.optional(), id: z.string().optional(), job_id: z.string().optional(), name: z.string().nullable().optional(), prompt: z.string().optional(), schedule: z.union([z.string(), CronScheduleSchema]).optional(),
  /** Server-filled (TAL-298): `schedule_display` is the schedule text clients show; `schedule_input` is the editor prefill the scheduler accepts back. */
  schedule_display: z.string(), schedule_input: z.string(), enabled: z.boolean().optional(), paused: z.boolean().optional(), paused_reason: NullableString.optional(), state: NullableString.optional(), last_status: NullableString.optional(), last_error: NullableString.optional(),
  last_delivery_error: NullableString.optional(), next_run_at: z.union([z.string(), z.number(), z.null()]).optional(), last_run_at: z.union([z.string(), z.number(), z.null()]).optional(), repeat: z.union([CronRepeatSchema, z.number(), z.null()]).optional(),
  status: z.string().optional(), last_run: Json.optional(), next_run: Json.optional(), profile: NullableString.optional(), session_id: NullableString.optional(), model: NullableString.optional(), provider: NullableString.optional(), model_option_id: NullableString.optional(), workspace: NullableString.optional(),
  workdir: NullableString.optional(), deliver: NullableString.optional(),
  /** Server-resolved Group Chat name, otherwise the raw delivery target. Absent on older servers. */
  deliver_label: z.string().optional(),
  skills: z.array(z.string()).optional(), no_agent: z.boolean().optional(), script: NullableString.optional(), monitor: NullableString.optional(), continuity: z.boolean().optional(),
  context_from: z.union([z.array(z.string()), z.string(), z.null()]).optional(), reasoning_effort: NullableString.optional(), toast_notifications: z.boolean().optional(), notify_on_success: z.boolean().optional(), notify_on_failure: z.boolean().optional(), running: z.boolean().optional(),
  /** Server-derived (TAL-296): the job's status, whether it needs attention, and whether its primary action is Resume. `shown_state` overlays live runs on it. */
  derived_state: CronDerivedStateSchema.optional(), needs_attention: z.boolean().optional(), resumable: z.boolean().optional(),
  shown_state: CronShownStateSchema,
  /** Server-redacted (TAL-2479): the job's schedule, status and error fields as JSON text for Copy diagnostics; never its prompt, origin or chat ids. */
  diagnostics: z.string(),
  /** Server-derived (TAL-599): a known cause clients explain in the needs-attention banner. */
  attention_hint: z.enum(['croniter_missing']).nullable(),
  /** Server-derived (TAL-1819): a live run this client may stop, whoever started it; a stop on its way until that run ends; and how the latest run ended. */
  can_stop: z.boolean(), stopping: z.boolean(), last_outcome: CronRunOutcomeSchema,
  /** The visible execution notices for this task, newest first, in the same owner/profile scope as the notification badge. */
  completion_notifications: z.array(CronCompletionNoticeSchema).optional(),
  latest_completion: CronCompletionNoticeSchema.nullable().optional(),
  has_unread_completion: z.boolean().optional(),
  /** Server-derived (TAL-2642): whether Run now may start this task, and else why: a paused, turned-off or finished task is refused, never resumed. */
  can_run_now: z.boolean(), run_now_refusal: CronRunNowRefusalSchema.nullable(),
  /** Server-normalized (TAL-810): the job's latest failed run, kept after later successes; `at` is epoch seconds, null when unparseable. */
  last_failure: z.object({ at: z.number().nullable(), detail: z.string() }).nullable(),
  /** Server-derived (TAL-1850): the distinct platforms whose last delivery may not have arrived, empty when none. A re-send may duplicate the post, so clients offer no retry. */
  delivery_unconfirmed_platforms: z.array(z.string()),
  /** Server-normalized (TAL-1820): the job's schedule policy, null when unset. `timezone` is the IANA zone the schedule runs in, also named in `schedule_display`, else the profile's zone. `catch_up` is true to run once for missed runs, false to skip them, else the Agent's default. `grace_minutes` overrides the catch-up window; 0 never catches up. */
  timezone: z.string().nullable(), catch_up: z.boolean().nullable(), grace_minutes: z.number().nullable(),
  /** Server-normalized (TAL-2634): whether the installed Agent reads a task's own output wrapping (0.23.2 and later), and the task's override: true wraps delivered output in the task header and footer, false delivers it as written, null follows the profile's `cron.wrap_response`. Always null where unsupported; clients offer the control only when supported. */
  wrap_response_supported: z.boolean(), wrap_response: z.boolean().nullable(),
  /** TAL-3247: server-computed reasoning effort choices for editing this task, including any unlisted saved effort via `pickerEfforts`. Absent on older servers. */
  reasoning_effort_options: z.array(z.string()).optional(),
})
export type CronJob = z.infer<typeof CronJobViewSchema>
/** TAL-810: a listed profile's cron store whose writes fail (full disk, read-only mount, permissions), so its scheduler skips every run. `error` and `fix` are the Agent's text; `since` is the last write that landed (epoch seconds), null when unknown. */
export const CronStoreHealthSchema = z.object({ profile: z.string(), store: z.string(), error: z.string(), fix: z.string(), since: z.number().nullable() })
export type CronStoreHealth = z.infer<typeof CronStoreHealthSchema>
export const CronsSchema = z.looseObject({
  jobs: z.array(CronJobViewSchema),
  /** TAL-601: `jobs` arrive in display order (running first, then soonest next run, none last, then name); clients keep it. Absent from older servers. */
  ordered: z.boolean().optional(),
  active_profile: z.string().optional(), all_profiles: z.boolean().optional(), other_profile_count: z.number().optional(), cron_unavailable: z.boolean().optional(),
  unwritable_stores: z.array(CronStoreHealthSchema),
  /** TAL-2634: whether the installed Agent reads a task's own `wrap_response`, so a new task's editor offers it. */
  wrap_response_supported: z.boolean(),
  /** TAL-3064: server accepts per-task `notify_on_success` and `notify_on_failure` fields. Absent from older servers. */
  notification_controls_supported: z.boolean().optional(),
  /** TAL-3247: reasoning effort levels the scheduled-task editor offers, in server order. Absent from older servers. */
  reasoning_effort_options: z.array(z.string()).optional(),
})
export type Crons = z.infer<typeof CronsSchema>
export const CronContextSourcesSchema = z.object({ profile: z.string(), sources: z.array(z.object({ job_id: z.string(), label: z.string(), selectable: z.boolean() })) })
export type CronContextSources = z.infer<typeof CronContextSourcesSchema>
/** `GET /api/crons/recent` row: one job's latest completion, ordered and classified by the server. */
export const CronRecentCompletionSchema = z.object({
  job_id: z.string(), name: z.string().nullable(), status: z.string().nullable(), outcome: CronRunOutcomeSchema, completed_at: z.number(),
  toast_notifications: z.boolean(), session_id: z.string(), message_count: z.number().int().optional(),
})
export type CronRecentCompletion = z.infer<typeof CronRecentCompletionSchema>
export const CronRecentSchema = z.object({ completions: z.array(CronRecentCompletionSchema), since: z.number() })
/** TAL-1762: one `.py` or `.sh` file under the active profile's `scripts/` directory, top level or one subdirectory deep. `name` is the value a job's `script` field takes; `mtime` is Unix seconds; `description` is its first docstring or comment line. */
export const CronScriptSchema = z.object({ name: z.string(), size: z.number().int().nonnegative(), mtime: z.number(), description: z.string().nullable() })
/** `GET /api/crons/scripts`: rows sorted by `name`; `unavailable_reason` is set when `directory` exists but cannot be read, so an empty list is never a refusal. */
export const CronScriptsSchema = z.object({ directory: z.string(), scripts: z.array(CronScriptSchema), unavailable_reason: z.string().nullable() })
export type CronScripts = z.infer<typeof CronScriptsSchema>
export const CronMutationSchema = z.looseObject({ ok: z.boolean().optional(), job: CronJobViewSchema.optional(), job_id: z.string().optional(), status: z.string().optional(), error: z.string().optional(), elapsed: z.number().optional() })
export const CronRunUsageSchema = z.looseObject({ input_tokens: NullableNumber.optional(), output_tokens: NullableNumber.optional(), total_tokens: NullableNumber.optional(), estimated_cost_usd: NullableNumber.optional(), duration_seconds: NullableNumber.optional(), model: z.string().optional(), provider: z.string().optional() })
export const CronRunSummarySchema = z.looseObject({ filename: z.string(), size: z.number(), modified: z.number(), usage: CronRunUsageSchema.optional() })
export const CronHistorySchema = z.looseObject({ job_id: z.string().optional(), runs: z.array(CronRunSummarySchema), total: z.number().optional(), offset: z.number().optional() })
export type CronHistory = z.infer<typeof CronHistorySchema>
/** `response` is server-extracted (TAL-599): the agent's reply after the run file's `## Response` heading, else the whole text. */
export const CronRunSchema = z.looseObject({ content: z.string().optional(), snippet: z.string().optional(), response: z.string().optional(), usage: CronRunUsageSchema.optional(), error: z.string().optional() })
export const CronStatusSchema = z.looseObject({ running: z.union([z.boolean(), z.record(z.string(), z.number())]).optional() })
/** Card actions the server offers for a task's current status (TAL-557); clients show exactly these. `move_to` lists the statuses a Move may target, in display order. */
export const KanbanTaskActionsSchema = z.object({ block: z.boolean(), unblock: z.boolean(), complete: z.boolean(), archive: z.boolean(), move_to: z.array(z.string()) })
export const KanbanStalenessSchema = z.enum(['none', 'warning', 'critical'])
/**
 * The Agent task keys a card shows (TAL-3025), each normalized to its type by the server; `comment_count` and `link_counts`
 * come with board rows only. `selected_age_seconds` is the age the card shows.
 */
export const KanbanTaskCardShape = {
  body: NullableString.optional(), tenant: NullableString.optional(), comment_count: z.number().int().optional(), link_counts: z.object({ parents: z.number().int(), children: z.number().int() }).optional(),
  claim_lock: NullableString.optional(), claim_expires: z.number().nullable().optional(), current_run_id: z.number().int().nullable().optional(),
  max_runtime_seconds: z.number().int().nullable().optional(), worker_pid: z.number().int().nullable().optional(), age_seconds: KanbanTaskAgeSchema.optional(),
}
/** Server-computed card policy on every task the Kanban routes return (TAL-557). `requires_running_exit_confirmation`: any action takes the task out of a live run, so clients confirm first.
 * `selected_age_seconds`: the age a card shows, a running task's since its start and any other's since its creation, `null` when unknown; `staleness`: how stale the server judges that age (TAL-2648). */
export const KanbanTaskPolicyShape = { available_actions: KanbanTaskActionsSchema, requires_running_exit_confirmation: z.boolean(), selected_age_seconds: z.number().nullable(), staleness: KanbanStalenessSchema }
export const KanbanTaskViewSchema = z.looseObject({ id: z.union([z.string(), z.number()]), title: z.string().optional(), status: z.string().optional(), assignee: NullableString.optional(), priority: z.union([z.string(), z.number()]).nullable().optional(), tags: z.array(z.string()).optional(), session_id: NullableString.optional(), archived: z.boolean().optional(), created_at: Json.optional(), updated_at: Json.optional(), ...KanbanTaskCardShape, ...KanbanTaskPolicyShape })
/** A board column in the Agent workflow's order (TAL-796): `name` is the status key, `label` the Agent's English label. */
export const KanbanColumnSchema = z.looseObject({ name: z.string(), label: z.string(), tasks: z.array(KanbanTaskViewSchema) })
/** One bounded profile-scoped read shared by timeline and relationship layouts. Null timing means unknown, never planned effort. */
export const KanbanInspectionSchema = KanbanInspectionSnapshotSchema.extend({
  nodes: z.array(KanbanInspectionNodeSchema.extend({ task: KanbanTaskViewSchema,
    ancestors: z.array(z.string()), descendants: z.array(z.string()), cycle: z.boolean(), running_lineage: z.boolean(),
    timing: z.object({ start: z.number().nullable(), end: z.number().nullable(), duration_seconds: z.number().nullable(), offset: z.number().nullable(), width: z.number().nullable() }),
  })).max(500),
  window: z.object({ start: z.number().nullable(), end: z.number().nullable() }),
})
/** One profile lane (TAL-567): an assignee's tasks (`null` = unassigned) across every board column, with its task count. */
export const KanbanLaneSchema = z.object({ assignee: z.string().nullable(), count: z.number().int(), columns: z.array(KanbanColumnSchema) })
export const KanbanBoardViewSchema = z.looseObject({ columns: z.array(KanbanColumnSchema).optional(), assignees: z.array(Json).optional(), filters: Json.optional(), latest_event_id: z.number().optional(), read_only: z.boolean().optional(), tenants: z.array(Json).optional(), changed: z.boolean().optional(),
  /** Statuses a bulk status change may target (TAL-557). */
  bulk_move_targets: z.array(z.string()),
  /** Statuses a new task may start in (TAL-796). */
  create_statuses: z.array(z.string()),
  /** The saved board view (TAL-567): `true` groups the board into `lanes` by assignee. */
  lane_by_profile: z.boolean(),
  /** Present when `lane_by_profile`: the columns split into profile lanes, assignees in name order, unassigned last. */
  lanes: z.array(KanbanLaneSchema).optional() })
export const KanbanBoardsViewSchema = z.looseObject({ boards: z.array(z.looseObject({ slug: z.string(), name: z.string().nullable().optional(), is_current: z.boolean().optional(), total: z.number().optional(), archived: z.boolean().optional(), color: z.string().optional(), icon: z.string().optional(), description: z.string().optional(),
  /** Whether the board can be archived or deleted; the default board (TAL-567) and an archived board (TAL-795) cannot. */
  removable: z.boolean() })), current: z.string().optional(), read_only: z.boolean().optional(),
  pinned: KanbanPinnedBoardsSchema.describe('TAL-1851: ordered pinned board slugs for this profile, excluding missing and archived boards.') })
/** Board-wide task counts (TAL-567): `status_counts` in board-column order, unknown statuses after; `total` excludes archived tasks. */
export const KanbanStatsViewSchema = z.looseObject({ by_status: z.record(z.string(), z.number()), total: z.number().int(), status_counts: z.array(z.object({ status: z.string(), count: z.number().int() })) })
/**
 * TAL-2142: one gallery entry as Settings shows it. The server drops entries without an id, decides `installed`, and
 * reduces the registry's permission declaration to the keys that grant something (the same reduction installed rows use).
 */
export const ExtensionRegistryEntrySchema = z.looseObject({
  id: z.string(), name: z.string(), description: z.string(), version: z.string(), installed: z.boolean(),
  capabilities: z.array(z.string()), permissions: z.array(z.string()), homepage: z.string().nullable(), download_url: z.string(), sha256: z.string(),
})
export type ExtensionRegistryEntry = z.infer<typeof ExtensionRegistryEntrySchema>
/** `entries` honour `q`; `total` counts the whole gallery. `error` is set when the registry could not be read. */
export const ExtensionRegistrySchema = z.looseObject({ entries: z.array(ExtensionRegistryEntrySchema), total: z.number().int(), error: z.string().optional() })
export const ExtensionStatusSchema = z.looseObject({
  enabled: z.boolean(), extension_dir_configured: z.boolean().optional(), extension_dir_valid: z.boolean().optional(), script_urls: z.array(z.string()).optional(), stylesheet_urls: z.array(z.string()).optional(), sidecars: z.array(Json).optional(),
  extensions: z.array(z.looseObject({ id: z.string(), enabled: z.boolean().optional(), name: z.string().optional(), version: z.string().optional() })).optional(), warnings: z.array(Json).optional(),
  manifest: z.looseObject({ configured: z.boolean().optional(), loaded: z.boolean().optional(), status: z.string().optional(), entry_count: z.number().optional() }).optional(), counts: z.record(z.string(), z.number()).optional(), gallery_installed: z.record(z.string(), Json).optional(),
})
