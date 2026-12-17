import { CapturedCommandSchema, CapturedCommandResultSchema } from '../gateway-session.js'
import { oc } from '@orpc/contract'
import { z } from 'zod'
import { TerminalIdSchema, TerminalViewSliceSchema } from '../terminal.js'
import { PromptQueueRunSchema, PromptQueueCardsSchema, PromptQueueActionSchema } from '../prompt-queue.js'
import { CronsSchema, CronContextSourcesSchema, CronRecentSchema, CronScriptsSchema, CronHistorySchema, CronRunSchema, CronStatusSchema, CronMutationSchema, TabIdSchema, KanbanInspectionSchema, KanbanBoardsViewSchema, KanbanBoardViewSchema, KanbanStatsViewSchema, KanbanTaskCardShape, KanbanTaskPolicyShape, ExtensionStatusSchema, ExtensionRegistrySchema } from '../views.js'
import { CronBlueprintsSchema, CronBlueprintFillInputSchema, CronBlueprintFillSchema, KanbanAssigneeSchema, KanbanBoardMetaSchema, KanbanCommentResultSchema, KanbanConfigSchema, KanbanDispatchSchema, KanbanEventSchema, KanbanLinkResultSchema, KanbanRunStartShape, KanbanTaskLinksShape, KanbanTaskSchema, KanbanUnlinkResultSchema } from '../sidecar-shared.js'

/** Crons, kanban, extensions, and the embedded terminal. */

const Json = z.unknown()
const Loose = z.record(z.string(), z.unknown())
const tags = ['automation']
const Ok = z.object({ ok: z.literal(true) })

const JobId = z.object({ job_id: z.string().optional() })
const JobHistoryId = JobId.extend({ job_store: z.string().min(1).max(64).optional() })
/** TAL-2297: the fields a task create or update may carry, values checked by the server and the Agent. Anything else, such as the scheduler's run bookkeeping (`fire_claim`, `manual_run_prompt`), is refused. */
const cronFields = (keys: readonly string[]) => z.strictObject(Object.fromEntries(keys.map((key) => [key, Json.optional()]))).extend({
  notify_on_success: z.boolean().optional(),
  notify_on_failure: z.boolean().optional(),
})
const CRON_FIELDS = ['name', 'prompt', 'schedule', 'deliver', 'skills', 'model', 'provider', 'profile', 'toast_notifications', 'monitor', 'continuity', 'script', 'no_agent', 'context_from', 'reasoning_effort', 'timezone', 'catch_up', 'grace_minutes', 'wrap_response'] as const
/** TAL-3241: `paused: true` stores the task paused in its first write, so it cannot fire before the user resumes it. */
export const CronCreateInputSchema = cronFields([...CRON_FIELDS, 'repeat']).extend({ paused: z.boolean().optional() })
/** The Agent dashboard's editable set (`_DASHBOARD_UPDATABLE_FIELDS`) without `repeat`, which a task keeps from its create. */
export const CronUpdateInputSchema = cronFields([...CRON_FIELDS, 'job_id', 'failure_deliver', 'skill', 'enabled', 'base_url', 'pinned', 'monitor_script', 'monitor_url', 'interpreter', 'enabled_toolsets', 'attach_to_session', 'workdir'])
// The Agent move table a task arrives with stays on the server; clients get `available_actions` (TAL-796).
const PolicyTaskSchema = KanbanTaskSchema.omit({ agent_move_targets: true }).extend({ ...KanbanTaskCardShape, ...KanbanTaskPolicyShape })
/** The newest Block or Unblock in the task's events (TAL-557); a client whose write outcome was lost compares `event_id` with the cursor it held when writing. */
const KanbanLastCardActionSchema = z.object({ action: z.enum(['block', 'unblock']), event_id: z.number().int() }).nullable()
export const TaskEnvelopeSchema = z.object({ task: PolicyTaskSchema, read_only: z.boolean() })
/** A card write taking a task out of Running must carry `confirm_running_exit: true`, or the server answers 409 (TAL-557). */
const CardWriteInput = z.object({ task_id: z.string(), confirm_running_exit: z.boolean().optional() }).catchall(Json)
const TerminalBody = z.object({ session_id: z.string().optional() })

export const TerminalStartSchema = z.discriminatedUnion('mode', [
  /** TAL-1974: `terminal_id` names the terminal attached, so a `terminal_open` card reopens that one or learns it is gone. */
  z.object({ ok: z.literal(true), mode: z.literal('web_pty'), session_id: z.string(), workspace: z.string(), running: z.boolean(), terminal_id: TerminalIdSchema }),
  z.object({ ok: z.literal(true), mode: z.literal('owner_command'), session_id: z.string(), workspace: z.string(), running: z.literal(false), target_key: z.string().min(1) }),
])

export const automationContract = {
  promptQueues: {
    list: oc.route({ method: 'GET', path: '/api/prompt-queues', tags }).output(z.object({ runs: z.array(PromptQueueRunSchema) })),
    create: oc.route({ method: 'POST', path: '/api/prompt-queues', tags }).input(z.object({ request_id: z.string().min(1).max(128), cards: PromptQueueCardsSchema })).output(PromptQueueRunSchema),
    edit: oc.route({ method: 'PATCH', path: '/api/prompt-queues/{id}', tags }).input(z.object({ id: z.string(), revision: z.number().int().nonnegative(), cards: PromptQueueCardsSchema })).output(PromptQueueRunSchema),
    action: oc.route({ method: 'POST', path: '/api/prompt-queues/{id}/action', tags }).input(z.object({ id: z.string(), revision: z.number().int().nonnegative(), action: PromptQueueActionSchema })).output(PromptQueueRunSchema),
  },
  crons: {
    blueprints: oc.route({ method: 'GET', path: '/api/cron/blueprints', tags }).output(CronBlueprintsSchema),
    blueprintFill: oc.route({ method: 'POST', path: '/api/cron/blueprints/fill', tags }).input(CronBlueprintFillInputSchema).output(CronBlueprintFillSchema),
    contextSources: oc.route({ method: 'POST', path: '/api/crons/context-sources', tags, summary: 'Read eligible context sources for the editor execution store.' }).input(z.object({ profile: z.string().optional(), editing_job_id: z.string().optional(), exclude_job_id: z.string().optional(), selected_refs: z.array(z.string()).optional() })).output(CronContextSourcesSchema),
    list: oc.route({ method: 'GET', path: '/api/crons', tags }).input(z.object({ all_profiles: z.string().optional(), tab_id: TabIdSchema.optional() })).output(CronsSchema),
    history: oc.route({ method: 'GET', path: '/api/crons/history', tags }).input(JobHistoryId.extend({ offset: z.string().optional(), limit: z.string().optional() })).output(CronHistorySchema),
    output: oc.route({ method: 'GET', path: '/api/crons/output', tags }).input(JobId.extend({ limit: z.string().optional() })).output(Loose),
    run: oc.route({ method: 'GET', path: '/api/crons/run', tags }).input(JobHistoryId.extend({ filename: z.string().optional() })).output(CronRunSchema),
    status: oc.route({ method: 'GET', path: '/api/crons/status', tags }).input(JobId).output(CronStatusSchema),
    recent: oc.route({ method: 'GET', path: '/api/crons/recent', tags, summary: "Each active-profile job's latest completion after `since` (Unix seconds), newest first. Not a run archive." }).input(z.object({ since: z.string().optional() })).output(CronRecentSchema),
    scripts: oc.route({ method: 'GET', path: '/api/crons/scripts', tags, summary: "The active profile's runnable job scripts, read-only." }).output(CronScriptsSchema),
    deliveryOptions: oc.route({ method: 'GET', path: '/api/crons/delivery-options', tags }).output(z.object({ platforms: z.array(z.object({ value: z.string(), label: z.string() })) })),
    create: oc.route({ method: 'POST', path: '/api/crons/create', tags }).input(CronCreateInputSchema).output(CronMutationSchema),
    update: oc.route({ method: 'POST', path: '/api/crons/update', tags }).input(CronUpdateInputSchema).output(CronMutationSchema),
    delete: oc.route({ method: 'POST', path: '/api/crons/delete', tags }).input(JobId).output(CronMutationSchema),
    runNow: oc.route({ method: 'POST', path: '/api/crons/run', tags, summary: 'Start a manual run in the sidecar; answers immediately with `status: running` (or `already_running`).' }).input(JobId).output(CronMutationSchema),
    cancel: oc.route({ method: 'POST', path: '/api/crons/cancel', tags, summary: "Ask a task's live run to stop, whoever started it. Answers `status: stopping` (or `not_running`); the run books `cancelled` once it winds down and its schedule is untouched." }).input(JobId).output(CronMutationSchema),
    pause: oc.route({ method: 'POST', path: '/api/crons/pause', tags }).input(JobHistoryId.extend({ reason: z.string().nullable().optional() })).output(CronMutationSchema),
    resume: oc.route({ method: 'POST', path: '/api/crons/resume', tags }).input(JobHistoryId).output(CronMutationSchema),
  },
  kanban: {
    inspection: oc.route({ method: 'GET', path: '/api/kanban/inspection', tags }).input(z.object({ board: z.string().optional(), search: z.string().optional(), assignee: z.string().optional(), tenant: z.string().optional(), only_mine: z.string().optional(), include_archived: z.string().optional(), running_only: z.string().optional() })).output(KanbanInspectionSchema),
    boards: oc.route({ method: 'GET', path: '/api/kanban/boards', tags }).input(z.object({ include_archived: z.string().optional() })).output(KanbanBoardsViewSchema),
    board: oc.route({ method: 'GET', path: '/api/kanban/board', tags }).input(z.object({ board: z.string().optional(), tenant: z.string().optional(), assignee: z.string().optional(), include_archived: z.string().optional(), only_mine: z.string().optional(), since: z.string().optional(),
      /** Case-insensitive text match on id, title, body, assignee and tenant (TAL-567). */
      search: z.string().optional() })).output(KanbanBoardViewSchema),
    config: oc.route({ method: 'GET', path: '/api/kanban/config', tags }).input(z.object({ board: z.string().optional() })).output(KanbanConfigSchema),
    updateConfig: oc.route({ method: 'PATCH', path: '/api/kanban/config', tags }).input(z.object({ lane_by_profile: Json.optional() })).output(KanbanConfigSchema),
    stats: oc.route({ method: 'GET', path: '/api/kanban/stats', tags }).input(z.object({ board: z.string().optional() })).output(KanbanStatsViewSchema),
    assignees: oc.route({ method: 'GET', path: '/api/kanban/assignees', tags }).input(z.object({ board: z.string().optional() })).output(z.object({ assignees: z.array(KanbanAssigneeSchema) })),
    events: oc.route({ method: 'GET', path: '/api/kanban/events', tags }).input(z.object({ board: z.string().optional(), since: z.string().optional(), limit: z.string().optional() })).output(z.object({ events: z.array(KanbanEventSchema), cursor: z.number().int(), latest_event_id: z.number().int(), read_only: z.boolean() })),
    createBoard: oc.route({ method: 'POST', path: '/api/kanban/boards', tags }).input(Loose).output(z.object({ board: KanbanBoardMetaSchema, current: z.string(), read_only: z.boolean() })),
    switchBoard: oc.route({ method: 'POST', path: '/api/kanban/boards/{slug}/switch', tags }).input(z.object({ slug: z.string() })).output(z.object({ current: z.string(), read_only: z.boolean() })),
    updateBoard: oc.route({ method: 'PATCH', path: '/api/kanban/boards/{slug}', tags }).input(z.object({ slug: z.string() }).catchall(Json)).output(z.object({ board: KanbanBoardMetaSchema, read_only: z.boolean() })),
    deleteBoard: oc.route({ method: 'DELETE', path: '/api/kanban/boards/{slug}', tags }).input(z.object({ slug: z.string(), delete: z.string().optional() })).output(z.object({ result: Json, current: z.string(), read_only: z.boolean() })),
    dispatch: oc.route({ method: 'POST', path: '/api/kanban/dispatch', tags }).input(z.object({ board: z.string().optional(), dry_run: z.string().optional(), max: z.string().optional() })).output(KanbanDispatchSchema),
    bulk: oc.route({ method: 'POST', path: '/api/kanban/tasks/bulk', tags }).input(Loose).output(z.object({ results: z.array(Loose), read_only: z.boolean() })),
    createTask: oc.route({ method: 'POST', path: '/api/kanban/tasks', tags }).input(Loose).output(TaskEnvelopeSchema),
    link: oc.route({ method: 'POST', path: '/api/kanban/links', tags }).input(Loose).output(KanbanLinkResultSchema),
    unlink: oc.route({ method: 'POST', path: '/api/kanban/links/delete', tags }).input(Loose).output(KanbanUnlinkResultSchema),
    unlinkDelete: oc.route({ method: 'DELETE', path: '/api/kanban/links', tags }).input(Loose).output(KanbanUnlinkResultSchema),
    task: oc.route({ method: 'GET', path: '/api/kanban/tasks/{task_id}', tags }).input(z.object({ task_id: z.string(), board: z.string().optional() })).output(z.looseObject({ task: PolicyTaskSchema.extend(KanbanRunStartShape), last_card_action: KanbanLastCardActionSchema, ...KanbanTaskLinksShape })),
    taskLog: oc.route({ method: 'GET', path: '/api/kanban/tasks/{task_id}/log', tags }).input(z.object({ task_id: z.string(), board: z.string().optional(), tail: z.string().optional() })).output(z.looseObject({ log: z.array(Json).optional(), entries: z.array(Json).optional() })),
    comment: oc.route({ method: 'POST', path: '/api/kanban/tasks/{task_id}/comments', tags }).input(z.object({ task_id: z.string() }).catchall(Json)).output(KanbanCommentResultSchema),
    block: oc.route({ method: 'POST', path: '/api/kanban/tasks/{task_id}/block', tags }).input(CardWriteInput).output(TaskEnvelopeSchema),
    unblock: oc.route({ method: 'POST', path: '/api/kanban/tasks/{task_id}/unblock', tags }).input(z.object({ task_id: z.string() }).catchall(Json)).output(TaskEnvelopeSchema),
    patch: oc.route({ method: 'POST', path: '/api/kanban/tasks/{task_id}/patch', tags }).input(CardWriteInput).output(TaskEnvelopeSchema),
    patchTask: oc.route({ method: 'PATCH', path: '/api/kanban/tasks/{task_id}', tags }).input(CardWriteInput).output(TaskEnvelopeSchema),
  },
  extensions: {
    status: oc.route({ method: 'GET', path: '/api/extensions/status', tags }).output(ExtensionStatusSchema),
    registry: oc.route({ method: 'GET', path: '/api/extensions/registry', tags, summary: '`q` keeps entries whose name or description contains it, case-insensitively; `total` counts the whole gallery.' }).input(z.object({ q: z.string().optional() })).output(ExtensionRegistrySchema),
    // `can_toggle`: the server's decision that Settings shows an enable switch for the row (`toggle` accepts its id).
    manifests: oc.route({ method: 'GET', path: '/api/extensions/manifests', tags, summary: '`q` keeps rows whose name, id or description contains it, case-insensitively; `total` and `enabled_count` count every row.' }).input(z.object({ q: z.string().optional() })).output(z.object({ protocol_version: z.literal(1), total: z.number().int(), enabled_count: z.number().int(), manifests: z.array(z.looseObject({ can_toggle: z.boolean(), agent_host: z.boolean().optional(), display_id: z.string().optional(), native_view: z.literal('meshy_gallery').optional() })) })),
    toggle: oc.route({ method: 'POST', path: '/api/extensions/toggle', tags, summary: '409 `plugin_toggle_refused` with the Agent\'s reason when it refuses to enable an Agent dashboard plugin (recalled by the catalog, or refused admission); nothing is written (TAL-2055). 409 `plugin_toggle_managed` on a package-managed Agent install (TAL-3250).' }).input(z.object({ id: Json.optional(), enabled: Json.optional() })).output(ExtensionStatusSchema),
    consent: oc.route({ method: 'POST', path: '/api/extensions/sidecar-proxy-consent', tags }).input(z.object({ id: Json.optional(), approved: Json.optional() })).output(ExtensionStatusSchema),
    install: oc.route({ method: 'POST', path: '/api/extensions/install', tags }).input(z.object({ id: Json.optional(), download_url: Json.optional(), sha256: Json.optional() })).output(z.object({ installed: z.literal(true), id: z.string(), version: z.string() })),
    uninstall: oc.route({ method: 'POST', path: '/api/extensions/uninstall', tags }).input(z.object({ id: Json.optional() })).output(z.object({ uninstalled: z.literal(true), id: z.string() })),
  },
  terminal: {
    exec: oc.route({ method: 'POST', path: '/api/terminal/exec', tags, summary: 'Execute one explicit captured command on the selected native owner. Unknown outcomes must never be replayed.' }).input(z.object({ session_id: z.string().min(1), mode: z.literal('owner_command'), target_key: z.string().min(1), command: CapturedCommandSchema })).output(CapturedCommandResultSchema),
    start: oc.route({ method: 'POST', path: '/api/terminal/start', tags, summary: 'Open the Web host PTY or select captured commands for a native owner (local origin when auth is off). With terminal_id, attach to that terminal of the session, closed or not, or answer 404 when it is gone (TAL-1974).' }).input(TerminalBody.extend({ rows: Json.optional(), cols: Json.optional(), restart: Json.optional(), terminal_id: z.string().optional() })).output(TerminalStartSchema),
    read: oc.route({ method: 'GET', path: '/api/terminal/read', tags, summary: 'Read the output of a terminal of the session after after_event_id, as the agent\'s terminal_read does, for a read-only terminal view; another session\'s or a replaced terminal answers 404 terminal_not_found (TAL-1997).' }).input(TerminalBody.extend({ terminal_id: z.string().optional(), after_event_id: z.string().optional(), max_lines: z.string().optional() })).output(TerminalViewSliceSchema),
    input: oc.route({ method: 'POST', path: '/api/terminal/input', tags }).input(TerminalBody.extend({ data: z.string().optional() })).output(Ok),
    resize: oc.route({ method: 'POST', path: '/api/terminal/resize', tags }).input(TerminalBody.extend({ rows: Json.optional(), cols: Json.optional() })).output(Ok),
    close: oc.route({ method: 'POST', path: '/api/terminal/close', tags }).input(TerminalBody).output(z.object({ ok: z.literal(true), closed: z.boolean() })),
  },
}
