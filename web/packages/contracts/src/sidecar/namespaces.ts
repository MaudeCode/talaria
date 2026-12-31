import { DelegationRegistrySchema, DelegationBlockSchema } from '../delegation.js'
import { GroupSidecarParamsSchema, GroupSidecarResultSchema } from '../groups-native.js'
import { PlanGaugeSchema, ModelAllowanceSnapshotSchema } from '../plan-usage.js'
import { OutboundDraftRefSchema, OutboundDraftFieldsSchema, OutboundDraftResultSchema } from '../outbound-drafts.js'
import { McpCostPolicyDataSchema } from '../mcp-cost-policy.js'
import { McpEventsDataSchema } from '../mcp-events.js'
import { McpPackageServerSchema, McpToolsFilterSchema } from '../mcp-package.js'
import { ContextDetailSchema, ContextWindowSourceSchema, PromptCacheUsageFields } from '../context-detail.js'
import { z } from 'zod'
import { MediaProviderModelsSchema } from '../media-models.js'
import { AGENT_IMPORT_EXPORT_MAX_CHARS, AgentImportSourceSchema, AgentImportResultSchema } from '../agent-imports.js'
import { ProviderPhaseSchema } from '../run-status.js'
import { SpeedTierSchema } from '../speed.js'
import { FallbackCheckSidecarSchema } from '../fallback-check.js'
import { GatewayClarifyBatchSchema, GatewayCreateParamsSchema, GatewaySessionParamsSchema, GatewaySessionResultSchema } from '../gateway-session.js'
import { ConnectorOperationSnapshotSchema } from '../connector-operation.js'
import { CanonicalBotChatSchema, CommandBundleInvocationSchema, CommandBundleSchema, CronBlueprintFillInputSchema, CronBlueprintFillSchema, CronBlueprintsSchema, CronRunNowRefusalSchema, GatewayModeSchema, KanbanAssigneeSchema, KanbanBoardMetaSchema, KanbanCommentResultSchema, KanbanConfigSchema, KanbanDispatchSchema, KanbanEventSchema, KanbanInspectionSnapshotSchema, KanbanLinkResultSchema, KanbanRunStartShape, KanbanTaskLinksShape, KanbanTaskSchema, KanbanUnlinkResultSchema, ModelSelectionWarningSchema, NousAccountSchema, PendingWriteRefSchema, PendingWriteSchema, PluginCatalogQuerySchema, PluginCatalogSchema, PluginDisabledReasonSchema, PluginInstallInputSchema, PluginInstallResultSchema, PluginIdleTaskStateSchema, PluginOAuthClientSchema, PluginRuntimeApplicationSchema, PluginSettingFieldSchema, PluginUpdateAllResultSchema, PluginUpdateResultSchema, SessionDeleteRefusedSchema, SkillCatalogIdentitySchema, SkillSourceSchema, SkillReplayCaseResultSchema, SkillReplayPlanInputSchema, SkillReplayPlanSidecarSchema, SkillReplayRouteSchema, SkillRevisionIdSchema, SkillRevisionsInputSchema, SkillRevisionsSchema, ToolsetsCatalogSchema } from '../sidecar-shared.js'

/** Shared param shapes. */
export const ProfileHomeParams = z.object({ profile_home: z.string().min(1) })
export const BaseHomeParams = z.object({ base_home: z.string().min(1) })
const Ok = z.object({ ok: z.boolean() })
const Json = z.unknown()
const Loose = z.record(z.string(), z.unknown())

/** Process-wide additive plugin rules; the sidecar also pushes this shape as `redaction.policy`. */
export const RedactionPolicySchema = z.object({
  fingerprint: z.string().min(1),
  patterns: z.array(z.object({ pattern: z.string().min(1), literal_prefix: z.string().min(2) })),
})
export type RedactionPolicy = z.infer<typeof RedactionPolicySchema>
export const REDACTION_METHODS = {
  'redaction.policy': { params: z.object({}), result: RedactionPolicySchema },
} as const

export const TOOLSETS_METHODS = {
  'toolsets.catalog': { params: ProfileHomeParams.extend({ enabled_toolsets: z.array(z.string()).nullable() }), result: ToolsetsCatalogSchema },
  /** TAL-2282: the profile's default toolsets as an editor shows them, and one toolset turned on or off through the Agent's `hermes tools` saver. */
  'toolsets.defaults': { params: ProfileHomeParams, result: ToolsetsCatalogSchema },
  'toolsets.set_default': { params: ProfileHomeParams.extend({ name: z.string(), enabled: z.boolean() }), result: ToolsetsCatalogSchema },
} as const

// ── goals ──────────────────────────────────────────────────────────────
export const GoalStateSchema = z.object({
  goal: z.string(), status: z.string(), turns_used: z.number().int(), max_turns: z.number().int(),
  last_verdict: z.string().nullable(), last_reason: z.string().nullable(), paused_reason: z.string().nullable(),
})
const GoalSession = ProfileHomeParams.extend({ session_id: z.string().min(1), default_max_turns: z.number().int().positive().optional() })
/** TAL-808: `parked` is an active goal's live wait barrier: its reason and, for a timed wait, the Unix-seconds deadline. */
export const GoalParkedSchema = z.object({ reason: z.string().nullable(), until: z.number().nullable() })
export const GoalStatusSchema = z.object({ goal: GoalStateSchema.nullable(), active: z.boolean(), parked: GoalParkedSchema.nullable(), message: z.string(), message_key: z.string().optional(), message_args: z.array(Json).optional() })
export const GoalCommandResultSchema = z.object({
  ok: z.boolean(), action: z.string(), message: z.string(), goal: GoalStateSchema.nullable(), error: z.string().optional(), kickoff_prompt: z.string().optional(),
  message_key: z.string().optional(), message_args: z.array(Json).optional(),
})
export const GoalDecisionSchema = z.object({
  status: z.string().nullable(), should_continue: z.boolean(), continuation_prompt: z.string().nullable(), verdict: z.string(), reason: z.string(), message: z.string(),
  message_key: z.string().optional(), message_args: z.array(Json).optional(),
})
export const GOALS_METHODS = {
  'goals.get': { params: GoalSession, result: GoalStatusSchema },
  // `workspace`: the session's declared workspace, where the Agent runs goal gates (TAL-882). `authorize_gate`: only an
  // owner's own `/api/goal` request sets it; without it the sidecar refuses `gate add` (TAL-2198).
  'goals.command': { params: GoalSession.extend({ args: z.string(), stream_running: z.boolean().optional(), workspace: z.string().optional(), authorize_gate: z.boolean().optional() }), result: GoalCommandResultSchema },
  'goals.snapshot': { params: GoalSession, result: z.object({ goal: GoalStateSchema.nullable(), snapshot: z.string().nullable() }) },
  'goals.restore': { params: GoalSession.extend({ snapshot: z.string().nullable() }), result: z.object({ goal: GoalStateSchema.nullable() }) },
  'goals.evaluate': { params: GoalSession.extend({ last_response: z.string(), user_initiated: z.boolean().optional(), workspace: z.string().optional() }), result: GoalDecisionSchema },
} as const

// ── commands / plugins ─────────────────────────────────────────────────
export const CommandSchema = z.object({
  name: z.string(), description: z.string(), category: z.string(), aliases: z.array(z.string()), args_hint: z.string(), subcommands: z.array(z.string()),
  cli_only: z.boolean(), gateway_only: z.boolean(),
  /** `commands.exec` runs it: the sidecar's runtime commands and every plugin command (TAL-561). */
  exec: z.boolean(),
  /**
   * An Agent prompt built-in, which every Agent surface answers by sending its builder's prompt as the turn (TAL-817):
   * `expand` when `commands.expand_prompt` can build it on this Agent, `unsupported` when it cannot; null for any other command.
   */
  prompt: z.enum(['expand', 'unsupported']).nullable(),
  /**
   * TAL-2812: a name this Agent retired (v0.23.6+), with the invocation that replaced it. Nothing runs it on any surface, and
   * it stays reserved ahead of plugin and quick commands; absent on every other command and on Agents that retire none.
   */
  retired: z.string().optional(),
})

/** TAL-1914: `supported` is false on an Agent without `hermes_cli.plugins_auto_update` (before v0.23.0). */
export const PluginAutoUpdateStateSchema = z.object({ supported: z.boolean(), auto_apply: z.boolean(), check_hours: z.number().nonnegative() })

/**
 * A model-provider plugin installed and enabled in the profile (TAL-288); bundled providers are built-ins. `setup` is the Agent's
 * own verdict without spawning the plugin's CLI: `not_loaded` means the installed plugin could not be loaded (import failure, or its
 * provider id or directory name is taken by another profile's plugin in this process-wide registry).
 */
/** TAL-1812: `install_hint` is the catalog plugin that supplies a provider the profile names and no longer has (`setup: not_installed`). */
export const PluginProviderSchema = z.object({ name: z.string(), display_name: z.string(), auth_type: z.string(), setup: z.enum(['ready', 'missing_cli', 'needs_setup', 'not_loaded', 'not_installed', 'unavailable']), install_hint: z.string().regex(/^[a-z0-9_-]{1,64}$/).optional(), device_login: z.boolean().optional().describe('The installed provider implements all three Agent device-login hooks.'), account_usage: z.boolean().optional().describe('TAL-2187: the loaded provider overrides the Agent\'s account-usage hook; `usage.account` reads it. Absent on a provider or Agent without one.'), aliases: z.array(z.string()).optional().describe('Lowercased names the loaded provider declares for itself.') })
/** Profile-owned Agent dashboards use Web protocol panels; native Desktop bundles need migration. */
export const AgentDashboardPluginSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), label: z.string().max(80), version: z.string().max(40), description: z.string().max(300),
  enabled: z.boolean(), panel: z.string().nullable(), has_api: z.boolean(),
})
export const AgentDashboardResponseSchema = z.object({ status: z.number().int().min(200).max(599), body: z.string(), content_type: z.string() })
const DashboardNameParams = ProfileHomeParams.extend({ name: z.string() })

export const MAX_MANAGED_BUFFER_BYTES = 256 * 1024
const ManagedBufferName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const ManagedBufferSize = z.number().int().min(0).max(MAX_MANAGED_BUFFER_BYTES)

export const COMMANDS_METHODS = {
  'drafts.review': { params: OutboundDraftRefSchema.extend({ profile_home: z.string().min(1), session_id: z.string().min(1), action: z.enum(['read', 'edit', 'approve']), version: z.number().int().positive().optional(), revision: z.string().optional(), fields: OutboundDraftFieldsSchema.optional() }), result: OutboundDraftResultSchema },
  'commands.registry': { params: ProfileHomeParams, result: z.object({ commands: z.array(CommandSchema) }) },
  /**
   * With `session_id`, a plugin command runs under that chat's session binding and `workspace` (TAL-904) and receives the session
   * as its handler declares it; every recognised command fires the Agent's `pre_command` hook with that session (TAL-1267).
   */
  'commands.exec': { params: ProfileHomeParams.extend({ command: z.string().min(1), session_id: z.string().min(1).optional(), workspace: z.string().optional() }), result: z.object({ output: z.string(), source: z.enum(['agent', 'plugin']) }) },
  /**
   * `/<prompt built-in> [args]` as the turn text (`message`) the Agent's builder writes for the session's profile, workspace and toolsets.
   * `name` is the built-in's canonical name, null when the command is not one; `message` is null when this Agent has no builder for it.
   * A failing builder errors `prompt_expand_failed`. Every built-in fires the Agent's `pre_command` hook with `session_id` (TAL-1279).
   */
  'commands.expand_prompt': { params: ProfileHomeParams.extend({ command: z.string().min(1), session_id: z.string().min(1).optional(), workspace: z.string(), enabled_toolsets: z.array(z.string()).nullable() }), result: z.object({ name: z.string().nullable(), message: z.string().nullable() }) },
  'commands.bundles': { params: ProfileHomeParams, result: z.object({ bundles: z.array(CommandBundleSchema) }) },
  'commands.bundle_resolve': { params: ProfileHomeParams.extend({ command: z.string().min(1) }), result: CommandBundleInvocationSchema },
  'commands.moa_preset': { params: ProfileHomeParams.extend({ preset: z.string().nullable().optional() }), result: z.object({ moa: Loose }) },
  /** Fixed devkit buffer adapter. No arbitrary HTTP paths, promotion or cleanup. Native saves are unconditional. */
  'plugins.buffers': {
    params: ProfileHomeParams.extend({ action: z.enum(['list', 'read', 'save']), session_id: z.string().min(1).max(200), name: ManagedBufferName.optional(), content: z.string().max(MAX_MANAGED_BUFFER_BYTES).optional() }),
    result: z.object({ supported: z.boolean(), buffers: z.array(z.object({ name: ManagedBufferName, size: ManagedBufferSize, read_only: z.boolean() })).max(200), content: z.string().max(MAX_MANAGED_BUFFER_BYTES).optional(), size: ManagedBufferSize.optional(), read_only: z.boolean().optional(), write_semantics: z.literal('unconditional') }),
  },
  'plugins.dashboard_list': { params: ProfileHomeParams, result: z.object({ supported: z.boolean(), plugins: z.array(AgentDashboardPluginSchema) }) },
  /** TAL-2055: an enable the Agent refuses (a recalled plugin, a refused admission) fails with `data.condition: plugin_toggle_refused` and the Agent's reason; nothing is written. A package-managed install fails with `plugin_toggle_managed` before the Agent runs (TAL-3250). */
  'plugins.dashboard_toggle': { params: DashboardNameParams.extend({ enabled: z.boolean() }), result: z.object({ ok: z.literal(true) }) },
  'plugins.dashboard_asset': { params: DashboardNameParams.extend({ path: z.string() }), result: AgentDashboardResponseSchema },
  /** Buffered HTTP only. Cancellation abandons the result; the Agent has no handler-cancel operation. */
  'plugins.dashboard_request': { params: DashboardNameParams.extend({ path: z.string(), method: z.string(), query: z.string(), headers: z.record(z.string(), z.string()), body: z.string(), authenticated: z.boolean(), websocket: z.boolean() }), result: AgentDashboardResponseSchema },
  'plugins.providers': { params: ProfileHomeParams, result: z.object({ providers: z.array(PluginProviderSchema) }) },
  /** TAL-1357: an enabled plugin's off-peak status as it reports it, unvalidated (the server validates it); `absent` unless that plugin registers its status command, `failed` when the command fails or answers no JSON object. */
  'plugins.off_peak_status': { params: ProfileHomeParams.extend({ plugin: z.string().min(1) }), result: z.object({ state: z.enum(['ok', 'absent', 'failed']), status: z.object({ window: Json, next_window: Json, next_change_at: Json, pending: Json, approved: Json, queue_error: z.boolean() }).nullable() }) },
  'plugins.list': { params: ProfileHomeParams.extend({ selected_providers: z.record(z.string(), z.string()).optional() }), result: z.object({ plugins: z.array(z.object({ name: z.string(), key: z.string(), version: z.string(), description: z.string(), enabled: z.boolean(), kind: z.string(), activation: z.string(), hooks: z.array(z.string()), is_active_provider: z.boolean().optional(), update_available: z.boolean().optional(), latest_revision: z.string().optional(), disabled_reason: PluginDisabledReasonSchema.optional(), category: z.string().optional(), source: z.enum(['installed', 'bundled']).optional(), can_toggle: z.boolean().optional() })), supported_hooks: z.array(z.string()) }) },
  'plugins.catalog': { params: ProfileHomeParams.extend(PluginCatalogQuerySchema.shape), result: PluginCatalogSchema },
  'plugins.install': { params: ProfileHomeParams.extend(PluginInstallInputSchema.shape), result: PluginInstallResultSchema },
  'plugins.update': { params: ProfileHomeParams.extend({ key: z.string().min(1), accept_caution: z.boolean().optional(), consent_token: z.string().min(1).max(128).optional() }), result: PluginUpdateResultSchema },
  'plugins.update_all': { params: ProfileHomeParams, result: PluginUpdateAllResultSchema },
  'plugins.auto_update': { params: ProfileHomeParams, result: PluginAutoUpdateStateSchema },
  'plugins.auto_update_set': { params: ProfileHomeParams.extend({ enabled: z.boolean() }), result: PluginAutoUpdateStateSchema },
  /**
   * TAL-2133: the Agent's `dashboard_set_agent_plugin_enabled` (v0.22.7+). `supported` is false on an older Agent; `ok: false` carries
   * the Agent's refusal in `error` with nothing written; a managed install errors `plugin_enable_managed`. `name` is the canonical key.
   */
  'plugins.set_enabled': { params: ProfileHomeParams.extend({ key: z.string().min(1), enabled: z.boolean() }), result: z.object({ supported: z.boolean(), ok: z.boolean().optional(), name: z.string().optional(), unchanged: z.boolean().optional(), restart_required: z.boolean().optional(), error: z.string().optional() }) },
  /** TAL-820: each profile's `plugins.isolation` and installed third-party plugin count, read without loading a plugin. */
  'plugins.isolation': { params: BaseHomeParams, result: z.object({ profiles: z.array(z.object({ name: z.string(), isolation: z.enum(['in_process', 'host']), third_party_plugins: z.number().int() })) }) },
  /** TAL-3243: the active image and video generation providers' `list_models()` and configured models; null when none is active. */
  'plugins.media_models': { params: ProfileHomeParams, result: z.object({ image: MediaProviderModelsSchema.nullable(), video: MediaProviderModelsSchema.nullable() }) },
  /** TAL-806: plugins whose manifest declares settings; `supported` is false on an Agent without `hermes_cli.plugins_settings`. */
  'plugins.settings': { params: ProfileHomeParams, result: z.object({ supported: z.boolean(), plugins: z.array(z.object({ key: z.string(), fields: z.array(PluginSettingFieldSchema) })) }) },
  /**
   * TAL-1276: plugins whose manifest declares OAuth clients (Agent v0.22.3+), each client's sign-in state as
   * `hermes auth status <plugin>:<id>` reports it, and the hosts the CLI names before signing in: the code is approved
   * at `authorize_host` and exchanged at `token_host`. `supported` is false on an Agent without the plugin OAuth helpers.
   */
  'plugins.oauth_status': { params: ProfileHomeParams, result: z.object({ supported: z.boolean(), plugins: z.array(z.object({ key: z.string(), clients: z.array(PluginOAuthClientSchema) })) }) },
  /** TAL-1276: `hermes auth logout <plugin>:<id>`; `removed` is false when no grant was stored. Errors `oauth_unsupported` on older Agents. */
  'plugins.oauth_logout': { params: ProfileHomeParams.extend({ key: z.string().min(1), id: z.string().min(1) }), result: z.object({ key: z.string(), id: z.string(), removed: z.boolean() }) },
  /** TAL-2664: the profile's plugin idle tasks (persisted, then registered but unseeded). Runs nothing. */
  'plugins.idle_tasks': { params: ProfileHomeParams, result: z.object({ tasks: z.array(PluginIdleTaskStateSchema) }) },
  /**
   * TAL-2664: the Agent's `set_paused` on the task its own enumeration finds for `key` and `task`, confirmed by reading the state
   * back. Errors `idle_task_not_found` (not seeded in this profile) or
   * `idle_task_not_saved` (the read-back value differs). Runs nothing.
   */
  'plugins.idle_task_set_paused': { params: ProfileHomeParams.extend({ key: z.string().min(1), task: z.string().min(1), paused: z.boolean() }), result: PluginIdleTaskStateSchema },
  /**
   * TAL-806: write non-secret `values` through the Agent's locked plugin-state writer and return the refreshed fields.
   * An undeclared key, a secret or a type mismatch is invalid params; a managed install or key errors `plugin_settings_managed`.
   * `secret_envs` (secret key → `.env` name the caller wrote) is checked against the current manifest before anything is
   * written; a key that is no longer a secret stored under that name errors `plugin_settings_changed`.
   */
  'plugins.settings_save': { params: ProfileHomeParams.extend({ key: z.string().min(1), values: z.record(z.string(), Json), secret_envs: z.record(z.string(), z.string()).optional() }), result: z.object({ key: z.string(), written: z.array(z.string()), fields: z.array(PluginSettingFieldSchema), runtime_application: PluginRuntimeApplicationSchema.optional() }) },
} as const

// ── kanban ─────────────────────────────────────────────────────────────
const KanbanHome = ProfileHomeParams.extend({ allowed_assignees: z.array(z.string()).nullable().optional() })
const Board = KanbanHome.extend({ board: z.string().nullable().optional() })
const TaskEnvelope = z.object({ task: KanbanTaskSchema, read_only: z.boolean() })
export const KanbanBoardSchema = z.union([
  z.object({ changed: z.literal(false), latest_event_id: z.number().int(), read_only: z.boolean() }),
  z.object({
    /** The Agent workflow's columns in board order (TAL-796): `name` is the status key, `label` the Agent's English label. */
    changed: z.literal(true), columns: z.array(z.object({ name: z.string(), label: z.string(), tasks: z.array(KanbanTaskSchema) })), tenants: z.array(z.string()), assignees: z.array(z.string()),
    latest_event_id: z.number().int(), read_only: z.boolean(),
    filters: z.object({ tenant: z.string().nullable(), assignee: z.string().nullable(), include_archived: z.boolean(), only_mine: z.boolean(), profile: z.string().nullable() }),
  }),
])
export const KANBAN_METHODS = {
  'kanban.inspection': { params: Board.extend({ include_archived: z.boolean().optional(), search: z.string().nullable().optional(), assignee: z.string().nullable().optional() }), result: KanbanInspectionSnapshotSchema },
  'kanban.board': { params: Board.extend({ tenant: z.string().nullable().optional(), assignee: z.string().nullable().optional(), include_archived: z.boolean().optional(), only_mine: z.boolean().optional(), since: z.number().int().nullable().optional(), profile: z.string().nullable().optional() }), result: KanbanBoardSchema },
  'kanban.boards': { params: KanbanHome.extend({ include_archived: z.boolean().optional() }), result: z.object({ boards: z.array(KanbanBoardMetaSchema.extend({ is_current: z.boolean(), counts: z.record(z.string(), z.number().int()), total: z.number().int() })), current: z.string(), read_only: z.boolean() }) },
  'kanban.create_board': { params: KanbanHome.extend({ board_spec: Loose }), result: z.object({ board: KanbanBoardMetaSchema, current: z.string(), read_only: z.boolean() }) },
  'kanban.update_board': { params: KanbanHome.extend({ slug: z.string(), board_spec: Loose }), result: z.object({ board: KanbanBoardMetaSchema, read_only: z.boolean() }) },
  'kanban.delete_board': { params: KanbanHome.extend({ slug: z.string(), delete: z.boolean().optional() }), result: z.object({ result: Json, current: z.string(), read_only: z.boolean() }) },
  'kanban.switch_board': { params: KanbanHome.extend({ slug: z.string() }), result: z.object({ current: z.string(), read_only: z.boolean() }) },
  'kanban.task': { params: Board.extend({ task_id: z.string() }), result: z.object({ task: KanbanTaskSchema.extend(KanbanRunStartShape), comments: z.array(Loose), events: z.array(Loose), ...KanbanTaskLinksShape, runs: z.array(Loose), read_only: z.boolean() }) },
  'kanban.create_task': { params: Board.extend({ task: Loose }), result: TaskEnvelope },
  'kanban.patch_task': { params: Board.extend({ task_id: z.string(), patch: Loose }), result: TaskEnvelope },
  'kanban.task_action': { params: Board.extend({ task_id: z.string(), action: z.enum(['block', 'unblock']), reason: z.string().nullable().optional(), confirm_running_exit: z.boolean().optional() }), result: TaskEnvelope },
  'kanban.comment': { params: Board.extend({ task_id: z.string(), body: z.string(), author: z.string().optional() }), result: KanbanCommentResultSchema },
  'kanban.link': { params: Board.extend({ parent_id: z.string(), child_id: z.string() }), result: KanbanLinkResultSchema },
  'kanban.unlink': { params: Board.extend({ parent_id: z.string(), child_id: z.string() }), result: KanbanUnlinkResultSchema },
  'kanban.normalize_board': { params: Board, result: z.object({ board: z.string() }) },
  'kanban.events': { params: Board.extend({ since: z.number().int().optional(), limit: z.number().int().optional() }), result: z.object({ events: z.array(KanbanEventSchema), cursor: z.number().int(), latest_event_id: z.number().int(), read_only: z.boolean() }) },
  'kanban.config': { params: Board, result: KanbanConfigSchema },
  /** `column_order`: the Agent workflow's column keys in board order (TAL-796). */
  'kanban.stats': { params: Board, result: z.object({ column_order: z.array(z.string()) }).catchall(Json) },
  'kanban.assignees': { params: Board, result: z.object({ assignees: z.array(KanbanAssigneeSchema) }) },
  'kanban.task_log': { params: Board.extend({ task_id: z.string(), tail: z.number().int().optional() }), result: z.object({ task_id: z.string(), path: z.string(), exists: z.boolean(), size_bytes: z.number().int(), content: z.string(), truncated: z.boolean() }) },
  'kanban.bulk': { params: Board.extend({ bulk: Loose }), result: z.object({ results: z.array(z.object({ id: z.string(), ok: z.boolean(), error: z.string().optional() })), read_only: z.boolean() }) },
  'kanban.dispatch': { params: Board.extend({ dry_run: z.boolean().optional(), max: z.number().int().optional() }), result: KanbanDispatchSchema },
} as const

// ── state_db ───────────────────────────────────────────────────────────
const Session = ProfileHomeParams.extend({ session_id: z.string().min(1) })
export const STATE_DB_METHODS = {
  'state_db.sync_usage': { params: Session.extend({ input_tokens: z.number().int().optional(), output_tokens: z.number().int().optional(), estimated_cost: z.number().nullable().optional(), model: z.string().nullable().optional(), title: z.string().nullable().optional(), message_count: z.number().int().nullable().optional(), cache_read_tokens: z.number().int().optional(), cache_write_tokens: z.number().int().optional(), api_call_count: z.number().int().nullable().optional() }), result: Ok },
  /** TAL-574: `manual` writes a user-requested title (rename or regenerate) with `user` provenance; otherwise it is an `llm` auto title. TAL-2631: `replace_automatic` (an adaptive refresh) replaces an untitled, `derived` or `llm` title at `llm` provenance and never a `user` one. */
  'state_db.sync_title': { params: Session.extend({ title: z.string(), manual: z.boolean().optional(), title_source: z.enum(['derived', 'llm']).optional(), replace_automatic: z.boolean().optional() }), result: Ok },
  /** TAL-1821: every continuing session in the profile rebuilds its stored system prompt once, on its next turn. `ok: false` without a state.db or on an Agent before v0.22.6. */
  'state_db.request_prompt_refresh': { params: ProfileHomeParams, result: Ok },
  /**
   * TAL-792: also removes the session's compression continuations, resolved and removed in the same transaction (tip first).
   * `refused` when another Agent process holds a live turn lease or compression lock on any row the delete would remove;
   * nothing is removed. `deleted_ids` is the transaction's committed target set, including continuations/delegates; it
   * remains present when only post-commit artifact cleanup failed. TAL-2673: `committed` is false when the delete removed
   * nothing (refused, rolled back, or the Agent store did not open), and true once it committed or a missing state.db with
   * no pending cleanup left nothing to remove; `ok` false with `committed` true means only the file cleanup is pending.
   */
  'state_db.delete_cli_session': { params: Session, result: Ok.extend({ committed: z.boolean(), refused: SessionDeleteRefusedSchema.optional(), deleted_ids: z.array(z.string().min(1)).optional() }) },
  /** TAL-258: append one row through the Agent's `SessionDB.append_message` (bumps `message_count`); `ok` is false without a state.db. */
  'state_db.append_message': { params: Session.extend({ role: z.string().min(1), content: z.string(), tool_name: z.string().nullable().optional(), timestamp: z.number().nullable().optional() }), result: Ok },
  /**
   * TAL-1274: the Agent's low-disk session auto-prune question for the profile (Agent v0.22.3 `hermes_cli.prune_advisor`), as the
   * Agent's own `lines` naming `/autoprune on|off|later`; null while the Agent would not ask (disk not low, `sessions.auto_prune`
   * set, or snoozed) or has no advisor. May measure state.db, which takes seconds on a large store.
   */
  'state_db.prune_advice': { params: ProfileHomeParams, result: z.object({ advice: z.object({ lines: z.array(z.string()).min(1) }).nullable() }) },
} as const

// ── profiles ───────────────────────────────────────────────────────────
export const ProfileRowSchema = z.object({
  name: z.string(), path: z.string(), is_default: z.boolean(), gateway_running: z.boolean(), model: z.string().nullable(), provider: z.string().nullable(), has_env: z.boolean(),
  visible: z.boolean(), skill_count: z.number().int(), enabled_skills: z.number().int(), total_skills: z.number().int(),
  gateway_mode: GatewayModeSchema.default('stopped'),
  // Absent reads as no identity and no chat, so hand-built rows (test fakes) need not spell them out.
  display_name: z.string().default(''), description: z.string().default(''), has_avatar: z.boolean().default(false),
  display_name_overridden: z.boolean().default(false),
  canonical_session: CanonicalBotChatSchema.nullable().default(null),
})
export const PROFILES_METHODS = {
  'profiles.import': { params: ProfileHomeParams.extend({ action: z.enum(['discover', 'preview', 'apply', 'result']), agent: AgentImportSourceSchema.optional(), export_text: z.string().min(1).max(AGENT_IMPORT_EXPORT_MAX_CHARS).optional(), receipt: z.string().min(1).max(128).optional() }), result: AgentImportResultSchema },
  'profiles.list': { params: BaseHomeParams, result: z.object({ profiles: z.array(ProfileRowSchema) }) },
  /**
   * TAL-2656: on an Agent with `provision_profile`, one create through it, with `provisioning` naming its post-create
   * warnings (the profile exists) and, with `inherit_credentials`, what it carried over. Null on an older Agent, which
   * refuses `inherit_credentials`.
   */
  'profiles.create': {
    params: BaseHomeParams.extend({ name: z.string().min(1), clone_from: z.string().nullable().optional(), clone_config: z.boolean().optional(), inherit_credentials: z.boolean().optional() }),
    result: z.object({ profile: ProfileRowSchema, provisioning: z.object({ warnings: z.array(z.string()), inherited: z.array(z.string()) }).nullable().default(null) }),
  },
  'profiles.delete': { params: BaseHomeParams.extend({ name: z.string().min(1) }), result: z.object({ ok: z.literal(true) }) },
  /** TAL-2093: write the profile's own `display_name` (empty clears it) and `description` through the Agent's `write_profile_meta`; omitted fields stay. `name` is `default` for the root profile. */
  'profiles.set_meta': { params: BaseHomeParams.extend({ name: z.string().min(1), display_name: z.string().optional(), description: z.string().optional() }), result: z.object({ profile: ProfileRowSchema }) },
  'profiles.skills_stats': { params: ProfileHomeParams, result: z.object({ enabled: z.number().int(), total: z.number().int() }) },
  /** TAL-1578: the server's own skill file writes end the home's cached `profiles.skills_stats` count at once. */
  'profiles.skills_stats_invalidate': { params: ProfileHomeParams, result: z.object({ ok: z.literal(true) }) },
} as const

// ── skills ─────────────────────────────────────────────────────────────
/** `disabled` is absent on a row Talaria cannot toggle (`toggleable: false`), so a client that predates `toggleable` shows it no switch. */
export const SkillRowSchema = SkillCatalogIdentitySchema.extend({ name: z.string(), description: z.string(), category: z.string().nullable(), disabled: z.boolean().optional(), locked: z.boolean().nullable(), source: SkillSourceSchema, toggleable: z.boolean() })
export const SkillReplayCaseParamsSchema = z.object({
  profile_home: z.string().min(1), name: z.string().min(1).max(256), baseline: SkillRevisionIdSchema, candidate: SkillRevisionIdSchema, revision: SkillRevisionIdSchema, sha256: SkillRevisionIdSchema,
  fixture: SkillRevisionIdSchema, route: SkillReplayRouteSchema, max_input_tokens: z.number().int().positive(), max_output_tokens: z.number().int().positive(), max_price_per_million: z.number().positive(),
})
export const SkillViewSchema = z.union([
  z.object({ success: z.literal(true), name: z.string(), description: z.string(), tags: z.array(z.string()), related_skills: z.array(z.string()), content: z.string(), path: z.string(), skill_dir: z.string().nullable(), linked_files: z.record(z.string(), z.array(z.string())), editable: z.boolean().optional() }),
  /** `managed`: a `gateway:` guide the gateway owns refused the read; no local skill of that name answers for it. */
  /** `revoked_notice`: the Agent revoked this skill, so its content is never read; `deletable` when it is the profile's own (TAL-3323). */
  z.object({ success: z.literal(false), managed: z.literal(true).optional(), revoked_notice: z.string().optional(), editable: z.literal(false).optional(), deletable: z.boolean().optional(), error: z.string(), available_skills: z.array(z.string()).optional(), available_skills_truncated: z.boolean().optional(), total_skills: z.number().int().optional(), hint: z.string().optional() }),
])
export const SKILLS_METHODS = {
  'skills.revisions': { params: SkillRevisionsInputSchema.extend({ profile_home: z.string().min(1) }), result: SkillRevisionsSchema },
  'skills.replay_plan': { params: SkillReplayPlanInputSchema.extend({ profile_home: z.string().min(1) }), result: SkillReplayPlanSidecarSchema },
  'skills.replay_case': { params: SkillReplayCaseParamsSchema, result: SkillReplayCaseResultSchema },
  'skills.list': { params: ProfileHomeParams.extend({ category: z.string().nullable().optional() }), result: z.object({ success: z.boolean().optional(), skills: z.array(SkillRowSchema), categories: z.array(z.string()), count: z.number().int(), message: z.string().optional() }) },
  /** `file_path` opens one linked file of a managed `gateway:` guide; it answers not found for any other skill. */
  'skills.view': { params: ProfileHomeParams.extend({ name: z.string().min(1), file_path: z.string().min(1).optional() }), result: SkillViewSchema },
  'skills.set_locked': { params: ProfileHomeParams.extend({ name: z.string().min(1), locked: z.boolean() }), result: z.object({ status: z.enum(['ok', 'not_found', 'revoked', 'unreadable', 'failed']) }) },
  /** A `revoked` skill is found so it can be deleted; every other use refuses it. Its paths are null when several revoked copies share the name. */
  'skills.find': { params: ProfileHomeParams.extend({ name: z.string().min(1) }), result: z.object({ found: z.boolean(), revoked: z.literal(true).optional(), skill_dir: z.string().nullable(), skill_md: z.string().nullable(), load_name: z.string().optional(), declared_name: z.string().optional(), sibling_load_names: z.array(z.string()).optional() }) },
} as const

// ── mcp ────────────────────────────────────────────────────────────────
export const MCP_METHODS = {
  'mcp.cost_policies': { params: ProfileHomeParams.extend({ servers: Loose }), result: z.object({ supported: z.boolean(), policies: z.array(McpCostPolicyDataSchema) }) },
  /** Remote servers' url/headers rendered with the Agent's `${VAR}` rules in this profile's secret scope, for the server's health probe only (TAL-1565). */
  'mcp.probe_targets': { params: ProfileHomeParams.extend({ servers: Loose }), result: z.object({ targets: z.array(z.object({ name: z.string(), url: z.string(), headers: z.record(z.string(), z.string()) })) }) },
  'mcp.status': { params: ProfileHomeParams, result: z.object({ servers: z.array(z.object({ name: z.string() }).catchall(Json)) }) },
  'mcp.registry_tools': { params: ProfileHomeParams, result: z.object({ tools: z.array(z.object({ name: z.string(), server: z.string(), schema: Loose })) }) },
  'mcp.events': { params: ProfileHomeParams.extend({ servers: Loose }), result: McpEventsDataSchema },
  /** TAL-2932: plugin-owned servers and their `plugins.mcp_tools` policy; `supported` false on an Agent without its writers. */
  'mcp.package_servers': { params: ProfileHomeParams, result: z.object({ supported: z.boolean(), servers: z.array(McpPackageServerSchema) }) },
  /** TAL-2932: exactly one of `enabled` or `tools` (null clears the filter) through the Agent's writer, then the profile's live MCP reconcile. */
  'mcp.package_set': { params: ProfileHomeParams.extend({ name: z.string().min(1), enabled: z.boolean().optional(), tools: McpToolsFilterSchema.nullable().optional() }), result: z.object({ server: McpPackageServerSchema.nullable(), refreshed: z.boolean() }) },
} as const

// ── connectors (TAL-818) ───────────────────────────────────────────────
const ConnectorSlug = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/)
/** One portal policy layer's rules (the Agent's `PolicyBody`): `allow` names the apps that stay on, `deny` the ones off; `tools` turns single tools off. */
export const ConnectorPolicyBodySchema = z.object({
  mode: z.enum(['unrestricted', 'deny-all', 'allow', 'deny']),
  connectors: z.array(z.string()).optional(), disabled_connectors: z.array(z.string()).optional(),
  tools: z.record(z.string(), z.object({ disable: z.array(z.string()) })).optional(),
  tags: z.object({ enable: z.array(z.string()).optional(), disable: z.array(z.string()).optional() }).optional(),
})
const ConnectorOp = ProfileHomeParams.extend({ op_id: z.string().min(1) })
/**
 * Failures carry `data.condition`: `connectors_unavailable`, `connectors_sign_in`, `connectors_forbidden`, `connectors_org_required`,
 * `connector_not_found`, `connection_not_found`, `policy_conflict` (the member rules changed since `expected_revision`), `policy_invalid`,
 * `operation_not_found`, `operation_settled`, `operation_refused`, `connectors_failed`.
 */
const ConnectorOfferStatus = z.object({ available: z.boolean(), guest_id: z.string().nullable(), eligible: z.boolean(), due_in: z.number().int().nonnegative().nullable(), claimed: z.boolean() })
export const CONNECTORS_METHODS = {
  'connectors.offer.status': { params: ProfileHomeParams, result: ConnectorOfferStatus },
  'connectors.offer.claim': { params: ProfileHomeParams.extend({ guest_id: z.string().min(1) }), result: ConnectorOfferStatus },
  /** The Agent's `connectors_available()`; never creates an identity. */
  'connectors.available': { params: ProfileHomeParams, result: z.object({ available: z.boolean() }) },
  'connectors.catalog': { params: ProfileHomeParams, result: z.object({ connectors: z.array(z.object({ slug: z.string(), name: z.string(), description: z.string(), category: z.string(), logo_url: z.string().nullable() })) }) },
  'connectors.accounts': { params: ProfileHomeParams, result: z.object({ accounts: z.array(z.object({ connection_id: z.string(), connector: z.string(), status: z.string(), status_reason: z.string().nullable(), label: z.string(), alias: z.string().nullable(), active: z.boolean(), disabled: z.boolean(), created_at: z.string() })) }) },
  'connectors.remove': { params: ProfileHomeParams.extend({ connection_id: z.string().min(1) }), result: z.object({ connection_id: z.string(), connector: z.string(), status: z.literal('removed') }) },
  'connectors.tools': { params: ProfileHomeParams.extend({ connector: ConnectorSlug, refresh: z.boolean().optional() }), result: z.object({ connector: z.string(), tools: z.array(z.object({ slug: z.string(), name: z.string(), description: z.string(), facet: z.string(), hints: z.array(z.string()), categories: z.array(z.string()), deprecated: z.boolean() })) }) },
  'connectors.policy.get': { params: ProfileHomeParams, result: z.object({ layers: z.array(z.object({ kind: z.enum(['org', 'role', 'member']), revision: z.string(), body: ConnectorPolicyBodySchema })), effective: ConnectorPolicyBodySchema.extend({ revision: z.string() }) }) },
  /** One member-rule change: `enabled` turns the app on or off; `tool` with `tool_enabled` turns one of its tools on or off. */
  'connectors.policy.set': { params: ProfileHomeParams.extend({ connector: ConnectorSlug, expected_revision: z.string().min(1), enabled: z.boolean().optional(), tool: z.string().min(1).optional(), tool_enabled: z.boolean().optional() }), result: z.object({ revision: z.string() }) },
  /** Starts (or rejoins) the account-owned connect and waits for its authorization link. */
  'connectors.connect': { params: ProfileHomeParams.extend({ connector: ConnectorSlug, nous_account_id: z.string().min(1).optional() }), result: ConnectorOperationSnapshotSchema },
  'connectors.operation': { params: ConnectorOp, result: ConnectorOperationSnapshotSchema },
  'connectors.respond': { params: ConnectorOp.extend({ action: z.enum(['skip', 'retry', 'approve', 'continue']), target: z.string().optional(), env: z.record(z.string(), z.string()).optional() }), result: ConnectorOperationSnapshotSchema },
} as const

// ── tts ────────────────────────────────────────────────────────────────
/**
 * The Agent owns speech providers, credentials and output encoding, as with STT. TAL-3085: `tts.synthesize` and
 * `tts.dialogue_stream` fail as `tts_quota_exceeded` or `tts_auth_failed` when the provider refuses for good (with a fixed
 * message, never the provider's), else as `tts_failed`.
 */
export const TTS_METHODS = {
  'tts.synthesize': {
    params: ProfileHomeParams.extend({ text: z.string().min(1).max(5000), provider: z.string().min(1), speed: z.number().min(0.5).max(2).optional() }),
    result: z.object({ provider: z.string(), format: z.string(), audio_b64: z.string() }),
  },
  /**
   * TAL-2854: the profile's speaking voice. `providers` are the engines this profile can speak with, labelled by the Agent;
   * `key_env` is the `.env` name the Agent's setup saves the engine's key under (null when it takes none) and `key_set`
   * whether the Agent resolves a key, never the key. `voice_id` and `model_id` are ElevenLabs' (null for other engines).
   */
  'tts.voice': {
    params: ProfileHomeParams,
    result: z.object({ provider: z.string(), providers: z.array(z.object({ id: z.string(), label: z.string() })), key_env: z.string().nullable(), key_set: z.boolean(), voice_id: z.string().nullable(), model_id: z.string().nullable(), voice_search_available: z.boolean() }),
  },
  /** TAL-2854: one page of ElevenLabs voices through the Agent's `search_voices`; refused unless ElevenLabs speaks with a key. */
  'tts.voices': {
    params: ProfileHomeParams.extend({ source: z.enum(['account', 'library']), query: z.string().max(200).optional(), gender: z.string().max(200).optional(), age: z.string().max(200).optional(), accent: z.string().max(200).optional(), language: z.string().max(200).optional(), page: z.string().max(200).optional() }),
    result: z.object({ voices: z.array(z.object({ voice_id: z.string(), name: z.string(), detail: z.string().nullable(), preview_url: z.string().nullable() })), next_page: z.string().nullable() }),
  },
  /**
   * TAL-2907: one ElevenLabs websocket for a spoken reply, refused (`tts_dialogue_unavailable`) unless the profile speaks
   * ElevenLabs with a key and a v3 or v4 model (Text to Dialogue) or, TAL-3139, Flash or Turbo v2.5 (Text to Speech, which
   * takes the reply word by word). Emits `ready` with the `stream_id` that `tts.dialogue_push` feeds, then
   * each audio chunk as `audio` while ElevenLabs produces it, and returns once ElevenLabs finishes after `end`. The sidecar
   * keeps the socket alive while no text arrives; cancelling the call closes it. TAL-3141: `output_format` `pcm_24000`
   * streams 16-bit signed little-endian mono PCM at 24 kHz instead of the default `mp3_44100_128`.
   */
  'tts.dialogue_stream': {
    params: ProfileHomeParams.extend({ output_format: z.enum(['mp3_44100_128', 'pcm_24000']).optional() }),
    result: z.object({ audio_chunks: z.number().int() }),
    stream: z.discriminatedUnion('event', [
      z.object({ event: z.literal('ready'), data: z.object({ stream_id: z.string() }) }),
      z.object({ event: z.literal('audio'), data: z.object({ audio_b64: z.string() }) }),
    ]),
  },
  /**
   * TAL-2907: speak `text` on an open `tts.dialogue_stream`, in order; `end` closes the reply. TAL-3139: `text` is the reply
   * as written, which the sidecar turns into the Agent's read-aloud script (`text.spoken`'s) before ElevenLabs hears it; a
   * Text to Speech stream speaks what waits when `flush` asks (a tool call) or ElevenLabs has enough.
   */
  'tts.dialogue_push': { params: z.object({ stream_id: z.string().min(1), text: z.string().max(5000).optional(), flush: z.boolean().optional(), end: z.boolean().optional() }), result: z.object({ ok: z.literal(true) }) },
} as const

// ── stt ────────────────────────────────────────────────────────────────
export const STT_METHODS = {
  /**
   * `streaming` (TAL-802): `stt.streaming` is on and the provider has a live wire with credentials, so `stt.stream` would open.
   * `warm_supported` (TAL-916): the available provider is the local engine and the Agent can pre-load it (`tools.stt_lease`),
   * so `stt.warm` does real work.
   */
  'stt.capability': { params: ProfileHomeParams, result: z.object({ available: z.boolean(), provider: z.string(), streaming: z.boolean(), warm_supported: z.boolean() }) },
  /**
   * TAL-916: pre-load the profile's local engine (first-use download and model load) so the next `stt.transcribe` starts
   * hot. Blocks until loaded; a no-op (`warmed: false`) for remote providers, and `action: 'unsupported'` on an Agent
   * without the warmer.
   */
  'stt.warm': { params: ProfileHomeParams, result: z.object({ provider: z.string(), warmed: z.boolean(), action: z.string(), error: z.string().optional() }) },
  'stt.transcribe': { params: ProfileHomeParams.extend({ audio_b64: z.string().min(1), suffix: z.string().optional() }), result: z.object({ transcript: z.string(), filtered: z.boolean(), no_speech: z.boolean().optional() }) },
  /**
   * TAL-802: one live dictation. Opens the profile's streaming session for s16le mono PCM at `sample_rate` (the sidecar
   * resamples), emits `ready` with the `stream_id` that `stt.stream_audio` feeds, then `partial` text as the provider
   * recognizes it, and returns the session's final transcript once audio ends. Cancelling the call cancels the session.
   */
  'stt.stream': {
    params: ProfileHomeParams.extend({ sample_rate: z.number().int().min(8000).max(48000) }),
    result: z.object({ transcript: z.string(), filtered: z.boolean(), provider: z.string() }),
    stream: z.discriminatedUnion('event', [
      z.object({ event: z.literal('ready'), data: z.object({ stream_id: z.string() }) }),
      z.object({ event: z.literal('partial'), data: z.object({ text: z.string() }) }),
    ]),
  },
  /** TAL-802: feed one PCM chunk to an open `stt.stream`, in order; `end` marks the end of speech. */
  'stt.stream_audio': { params: z.object({ stream_id: z.string().min(1), audio_b64: z.string().optional(), end: z.boolean().optional() }), result: z.object({ ok: z.literal(true) }) },
} as const

// ── cron ───────────────────────────────────────────────────────────────
/** `running_elsewhere`: a live execution owner. `recovery_only`: a retained snapshot, not a source for new task context. */
export const CronJobSchema = z.object({ id: z.string(), name: z.string().nullable().optional(), profile: z.string().nullable(), toast_notifications: z.boolean(), notify_on_success: z.boolean().optional(), notify_on_failure: z.boolean().optional(), monitor: z.string(), continuity: z.boolean(), running_elsewhere: z.boolean().optional(), recovery_only: z.boolean().optional(), live_execution: z.object({ id: z.string(), stopping: z.boolean() }).nullable().optional(), wrap_response_supported: z.boolean().optional(), run_now_refusal: CronRunNowRefusalSchema.nullable().optional() }).catchall(Json)
const CronJob = ProfileHomeParams.extend({ job_id: z.string().min(1) })
const JobEnvelope = z.object({ job: CronJobSchema })
export const CronUsageSchema = z.object({ model: z.string().optional(), provider: z.string().optional(), estimated_cost_usd: z.number().optional(), duration_seconds: z.number().optional(), input_tokens: z.number().int().nullable().optional(), output_tokens: z.number().int().nullable().optional(), total_tokens: z.number().int().nullable().optional() })
export const CRON_METHODS = {
  'cron.blueprints': { params: ProfileHomeParams, result: CronBlueprintsSchema },
  'cron.blueprint_fill': { params: CronBlueprintFillInputSchema.extend({ profile_home: z.string().optional() }), result: CronBlueprintFillSchema },
  /** `probe_store` adds the store's write probe (TAL-810): null when writes land. */
  'cron.list': { params: ProfileHomeParams.extend({ probe_store: z.boolean().optional() }), result: z.object({ jobs: z.array(CronJobSchema), completions: z.array(z.object({ execution_id: z.string().min(1).max(128), job_id: z.string(), status: z.enum(['completed', 'failed', 'cancelled']), finished_at: z.string() })).max(50).optional(), wrap_response_supported: z.boolean().optional(), store_health: z.object({ store: z.string(), error: z.string(), since: z.string(), fix: z.string() }).nullable().optional() }) },
  'cron.get': { params: CronJob, result: z.object({ job: CronJobSchema.nullable() }) },
  'cron.create': { params: ProfileHomeParams.extend({ job: Loose, execution_home: z.string().nullable().optional() }), result: JobEnvelope },
  'cron.update': { params: CronJob.extend({ updates: Loose }), result: JobEnvelope },
  'cron.delete': { params: CronJob, result: z.object({ ok: z.literal(true), job_id: z.string() }) },
  // Python answered pause/resume with the raw `pause_job`/`resume_job` record (no API decoration).
  'cron.pause': { params: CronJob.extend({ reason: z.string().nullable().optional() }), result: z.object({ job: z.object({ id: z.string() }).catchall(Json) }) },
  'cron.resume': { params: CronJob, result: z.object({ job: z.object({ id: z.string() }).catchall(Json) }) },
  // TAL-1819: asks the job's live run to stop; `not_running` when nothing is in flight.
  'cron.cancel': { params: CronJob.extend({ reason: z.string().nullable().optional() }), result: z.object({ ok: z.literal(true), job_id: z.string(), status: z.enum(['stopping', 'not_running']) }) },
  'cron.run': { params: CronJob.extend({ execution_home: z.string().nullable().optional() }), result: z.union([
    z.object({ job_id: z.string(), status: z.literal('already_running'), elapsed: z.number() }),
    z.object({ job_id: z.string(), status: z.enum(['completed', 'failed', 'cancelled']), success: z.boolean(), error: z.string().nullable().optional(), delivery_error: z.string().nullable().optional() }),
  ]), stream: z.discriminatedUnion('event', [z.object({ event: z.literal('started'), data: z.object({ job_id: z.string() }) })]) },
  'cron.status': { params: z.object({ job_id: z.string().optional() }), result: z.union([z.object({ job_id: z.string(), running: z.boolean(), elapsed: z.number() }), z.object({ running: z.record(z.string(), z.number()) })]) },
  'cron.history': { params: CronJob.extend({ offset: z.number().int().optional(), limit: z.number().int().optional() }), result: z.object({ job_id: z.string(), runs: z.array(z.object({ filename: z.string(), size: z.number().int(), modified: z.number(), usage: CronUsageSchema })), total: z.number().int(), offset: z.number().int() }) },
  'cron.run_detail': { params: CronJob.extend({ filename: z.string().min(1) }), result: z.object({ job_id: z.string(), filename: z.string(), content: z.string(), snippet: z.string(), usage: CronUsageSchema }) },
  'cron.output': { params: CronJob.extend({ limit: z.number().int().optional() }), result: z.object({ job_id: z.string(), outputs: z.array(z.object({ filename: z.string(), content: z.string() })) }) },
  'cron.delivery_options': { params: ProfileHomeParams, result: z.object({ platforms: z.array(z.object({ value: z.string(), label: z.string() })), room_delivery_supported: z.boolean().optional() }) },
} as const

// ── providers / models ─────────────────────────────────────────────────
/**
 * `providers.model_ids` `fallback` (TAL-799): the Agent served its curated list because the live catalog was unreachable.
 * `providers.local_models` (TAL-798): the GGUFs staged for the Agent's managed llama.cpp provider `provider_id`, and the
 * running server's base URL (`current_endpoint`, null while it is off).
 */
export const PROVIDERS_METHODS = {
  'providers.nous_account': { params: ProfileHomeParams, result: z.object({ nous_account: NousAccountSchema.nullable() }) },
  'providers.auth_status': { params: ProfileHomeParams.extend({ provider: z.string().nullable().optional() }), result: z.object({ status: z.object({ logged_in: z.boolean() }).catchall(Json) }) },
  'providers.model_ids': { params: ProfileHomeParams.extend({ provider: z.string().min(1), force_refresh: z.boolean().optional() }), result: ModelAllowanceSnapshotSchema.extend({ provider: z.string(), model_ids: z.array(z.string()), fallback: z.boolean().default(false) }) },
  'providers.local_models': { params: ProfileHomeParams, result: z.object({ provider_id: z.string(), models: z.array(z.string()), current_endpoint: z.string().nullable() }) },
  /** TAL-2655: the profile's effective fallback chain through the Agent's static `hermes fallback check`, in chain order; no session, request, pool count or plugin install. */
  'providers.fallback_check': { params: ProfileHomeParams, result: FallbackCheckSidecarSchema },
  // TAL-1814: the Agent's one `/model` parser. An Agent without it reads the whole string as a model id. `errors` are its refusals; `unsupported_flags` parsed but cannot apply to a Web chat.
  'models.parse_switch_args': { params: z.object({ args: z.string() }), result: z.object({ target: z.string(), provider: z.string().nullable(), reset: z.boolean(), reasoning: z.string().nullable(), errors: z.array(z.string()), unsupported_flags: z.array(z.string()) }) },
  'models.selection_warnings': { params: ProfileHomeParams.extend({ session_id: z.string().min(1), model: z.string().min(1), provider: z.string().nullable(), base_url: z.string().optional().describe('The route the guards price; it carries the Agent metadata key only for the configured main endpoint'), current_model: z.string().nullable(), current_provider: z.string().nullable(), context_tokens: z.number().int().positive().nullable(), messages: z.array(Loose) }), result: z.object({ warnings: z.array(ModelSelectionWarningSchema), context_tokens: z.number().int().positive().nullable(), provider: z.string(), base_url: z.string() }) },
  'models.speed_tiers': { params: ProfileHomeParams.extend({ routes: z.array(z.object({ model: z.string().min(1), provider: z.string(), base_url: z.string().optional() })) }), result: z.object({ tiers: z.array(z.array(SpeedTierSchema)) }) },
  'models.context_length': { params: ProfileHomeParams.extend({ model: z.string().min(1), base_url: z.string().optional().describe('URL the context-window probe reads; it carries the Agent metadata key only for the configured main endpoint'), provider: z.string().optional(), config_context_length: z.number().int().nullable().optional() }), result: z.object({ model: z.string(), context_length: z.number().int().nullable(), context_window_source: ContextWindowSourceSchema.nullable().optional() }) },
  'models.estimate_tokens': { params: z.object({ messages: z.array(Loose) }), result: z.object({ tokens: z.number().int() }) },
} as const

// ── oauth ──────────────────────────────────────────────────────────────
/**
 * TAL-398: an Agent device-code sign-in (Nous Portal, OpenAI Codex, xAI, MiniMax) the sidecar runs for one profile home.
 * `oauth.start` answers the code to show; a sidecar thread polls the provider and writes the credential through the
 * Agent's own auth store. A flow belongs to the profile home that started it: poll and cancel from another home do not
 * find it. `error` is the Agent's reason for a flow that ended without a credential.
 *
 * TAL-1276: provider `plugin:<key>:<id>` is the browser sign-in of a plugin-declared OAuth client. Its start has no
 * `user_code`; `verification_url` is the authorize link, `redirect_uri` the loopback address the browser is sent back
 * to, and `authorize_host`/`token_host` the hosts the code goes to. It finishes when that redirect reaches the sidecar's
 * listener or through `oauth.submit_redirect` with the address the browser showed (`oauth_redirect_invalid` for any
 * other address, `oauth_flow_ended` once the flow ended).
 */
export const OAuthFlowStatusSchema = z.enum(['pending', 'approved', 'denied', 'expired', 'cancelled', 'error'])
const OAuthFlow = z.object({ flow_id: z.string(), provider: z.string(), status: OAuthFlowStatusSchema, error: z.string().nullable(), nous_account: NousAccountSchema.nullable().optional() })
const OAuthFlowParams = ProfileHomeParams.extend({ flow_id: z.string().min(1) })
export const OAUTH_METHODS = {
  'oauth.start': { params: ProfileHomeParams.extend({ provider: z.string().min(1) }), result: z.object({ flow_id: z.string(), provider: z.string(), status: z.literal('pending'), user_code: z.string().optional(), verification_url: z.string(), expires_in: z.number().int(), interval: z.number().int(), redirect_uri: z.string().optional(), authorize_host: z.string().optional(), token_host: z.string().optional() }) },
  'oauth.poll': { params: OAuthFlowParams, result: OAuthFlow },
  'oauth.cancel': { params: OAuthFlowParams, result: OAuthFlow },
  'oauth.submit_redirect': { params: OAuthFlowParams.extend({ url: z.string().min(1) }), result: OAuthFlow },
} as const

// ── aux / text / process / usage / gateway ─────────────────────────────
export const AuxUsageSchema = z.object({ prompt_tokens: z.number().int().optional(), completion_tokens: z.number().int().optional(), total_tokens: z.number().int().optional() })
export const AUX_METHODS = {
  /**
   * One auxiliary completion. TAL-258: `model` (with `provider`) asks that model itself, reasoning off and no tools, instead
   * of the task's auxiliary route; `credential_missing` means it has no credential. `provider_name_ambiguous` refuses
   * conflicting provider records before client construction, unless the task owns both its key and URL. `finish_reason` is the provider's, when known.
   * TAL-3101: `reasoning_disabled` turns the auxiliary route's reasoning off whatever the task's `reasoning_effort`.
   */
  'aux.complete': { params: ProfileHomeParams.extend({ task: z.string().min(1), messages: z.array(Loose).min(1), main_runtime: Loose.nullable().optional(), main_fallback: z.boolean().optional(), reasoning_disabled: z.boolean().optional(), max_tokens: z.number().int().nullable().optional(), temperature: z.number().nullable().optional(), model: z.string().nullable().optional(), provider: z.string().nullable().optional() }), result: z.object({ model: z.string(), text: z.string(), usage: AuxUsageSchema.nullable(), finish_reason: z.string().nullable().default(null) }), stream: z.discriminatedUnion('event', [z.object({ event: z.literal('token'), data: z.object({ text: z.string() }) })]) },
  'aux.delegation': { params: ProfileHomeParams.extend({ config: Loose }), result: DelegationRegistrySchema },
  'aux.delegation_backend': { params: ProfileHomeParams.extend({ backend: z.string(), config_path: z.string() }), result: Ok },
  'aux.delegation_routes': { params: ProfileHomeParams.extend({ backend: z.enum(['model_map', 'profile_routes']), block: DelegationBlockSchema, current: Loose }), result: z.object({ block: Loose }) },
  /**
   * TAL-800: the profile's auxiliary slots in Agent order (built-ins, then the profile's plugin tasks). `reasoning_effort`
   * is the slot's resolved effort (`''` = provider default); `effective` is the route an `inherit_from` task resolves to now.
   * `reserved`: the Agent's other `auxiliary.*` keys (settings and unlisted routes); a reset never touches them.
   * TAL-1285: `takes_reasoning` is whether the slot's route honours a `reasoning_effort`; null when the Agent does not say.
   */
  'aux.tasks': { params: ProfileHomeParams, result: z.object({ tasks: z.array(z.object({ key: z.string().min(1), label: z.string(), description: z.string(), inherit_from: z.string().nullable(), reasoning_effort: z.string(), effective: z.object({ provider: z.string(), model: z.string(), base_url: z.string() }).nullable(), takes_reasoning: z.boolean().nullable() })), reserved: z.array(z.string()) }) },
} as const
export const TEXT_METHODS = {
  'text.image_mode': { params: ProfileHomeParams.extend({ provider: z.string(), model: z.string(), cfg: Loose.nullable().optional(), requested_provider: z.string().optional() }), result: z.object({ mode: z.enum(['native', 'text']), reason: z.string(), supports_vision: z.boolean().nullable() }) },
  /** TAL-906: the Agent's read-aloud script (`prepare_spoken_text`); `text` as written on an Agent without it. */
  'text.spoken': { params: z.object({ text: z.string() }), result: z.object({ spoken_text: z.string() }) },
  /** TAL-3113: transcode an ISO-BMFF HEIC/HEIF/AVIF upload to PNG using the Agent interpreter's Pillow. */
  'text.transcode_heif': {
    params: z.object({
      data_base64: z.string().min(1),
      source_mime: z.enum(['image/heic', 'image/heif', 'image/avif']).optional(),
    }),
    result: z.object({
      ok: z.boolean(),
      png_base64: z.string().nullable().default(null),
      reason: z.enum(['ok', 'codec_unavailable', 'pixel_limit', 'invalid_image']).default('ok'),
      error: z.string().default(''),
    }),
  },
} as const
/**
 * TAL-886: the Agent's `MemoryStore` reading of a MEMORY.md / USER.md body: its char count and the profile's limit for that store.
 * TAL-784: `memory.write` replaces a memory page file with `content` only while its bytes still hash (SHA-256 hex) to `base`,
 * holding the Agent's per-file lock (`<file>.lock`); `written: false` means the file changed and is untouched.
 */
export const MEMORY_METHODS = {
  'memory.check': { params: ProfileHomeParams.extend({ target: z.enum(['memory', 'user']), content: z.string() }), result: z.object({ count: z.number().int(), limit: z.number().int() }) },
  'memory.write': { params: ProfileHomeParams.extend({ section: z.enum(['memory', 'user', 'soul']), base: z.string(), content: z.string() }), result: z.object({ written: z.boolean() }) },
} as const
const WriteApprovalParams = ProfileHomeParams.extend({ kind: z.enum(['skills', 'memory']), writes: z.array(PendingWriteRefSchema).min(1) })
const WriteApprovalResult = z.object({ results: z.array(z.object({ id: z.string(), done: z.boolean(), message: z.string() })) })
/**
 * TAL-819: the profile's staged writes of `kind`, oldest first, and whether its gate is on; `supported` is false on an Agent
 * without the review handlers. `approve` / `reject` run the Agent's `/skills` or `/memory` handler per write; `done` is true
 * once the record is gone (applied or dropped) and `message` is the handler's text. An approval whose diff no longer has the
 * reviewed `revision` is refused (`done: false`) without applying.
 */
export const WRITE_APPROVAL_METHODS = {
  'write_approval.pending': { params: ProfileHomeParams.extend({ kind: z.enum(['skills', 'memory']) }), result: z.object({ supported: z.boolean(), enabled: z.boolean(), items: z.array(PendingWriteSchema) }) },
  'write_approval.approve': { params: WriteApprovalParams, result: WriteApprovalResult },
  'write_approval.reject': { params: WriteApprovalParams, result: WriteApprovalResult },
} as const
export const ProcessEventSchema = z.object({ process_id: z.string(), consumed: z.boolean(), type: z.string().optional(), session_key: z.string().optional(), origin_ui_session_id: z.string().optional(), child_process: z.boolean().optional(), reconciliation_profile_home: z.string().optional(), ledger_profile_home: z.string().optional() }).catchall(Json)
export const PROCESS_METHODS = {
  'process.drain': { params: ProfileHomeParams.extend({ max_events: z.number().int().positive().optional() }), result: z.object({ events: z.array(ProcessEventSchema) }) },
  /** TAL-533: re-adopt the base home's and every named profile's checkpointed background processes in a fresh sidecar. */
  'process.recover': { params: BaseHomeParams, result: z.object({ homes: z.number().int() }) },
  'process.requeue': { params: z.object({ events: z.array(Loose) }), result: z.object({ requeued: z.number().int() }) },
  'process.mark_consumed': { params: z.object({ process_id: z.string().min(1) }), result: Ok },
  /** TAL-532: the subset whose full result the agent already consumed via wait/log; a poll preview does not count (TAL-1560). */
  'process.consumed': { params: z.object({ process_ids: z.array(z.string().min(1)) }), result: z.object({ consumed: z.array(z.string()) }) },
  /** TAL-459: the Agent's durable delivery ledger. A null claim means another consumer delivered (or holds) it; "" means nothing durable to acknowledge. */
  'process.claim_delivery': { params: ProfileHomeParams.extend({ event: Loose, consumer: z.string().min(1) }), result: z.object({ claim_id: z.string().nullable(), retryable: z.boolean().optional() }) },
  'process.complete_delivery': { params: ProfileHomeParams.extend({ event: Loose, claim_id: z.string() }), result: Ok },
  'process.release_delivery': { params: ProfileHomeParams.extend({ event: Loose, claim_id: z.string() }), result: Ok },
  /** Hands back a claim the busy target never admitted, without spending one of the Agent's delivery attempts. */
  'process.defer_delivery': { params: ProfileHomeParams.extend({ event: Loose, claim_id: z.string() }), result: Ok },
  'process.format_notification': { params: z.object({ event: Loose }), result: z.object({ text: z.string() }) },
  'process.stop': { params: ProfileHomeParams.extend({ session_id: z.string().min(1), process_id: z.string().min(1) }), result: z.object({ outcome: z.enum(['stopped', 'not_running', 'not_found']) }) },
  /** TAL-372: the Agent's view of these WebUI sessions' background work: ledger delegations (with live status) and notified processes. */
  'process.background_list': {
    params: ProfileHomeParams.extend({ session_ids: z.array(z.string().min(1)) }),
    result: z.object({
      delegations: z.array(z.object({
        delegation_id: z.string(), origin_ui_session_id: z.string(), state: z.string(), dispatched_at: z.number().nullable(), completed_at: z.number().nullable(),
        updated_at: z.number().nullable(), goals: z.array(z.string()), child_statuses: z.array(z.string()), has_result: z.boolean(), live_status: z.string().nullable(),
        /** TAL-494: the subagent sessions this unit ran (absent from a sidecar before TAL-494). */
        children: z.array(z.object({ goal: z.string(), session_id: z.string() })).optional(),
        /** TAL-2333: each finished subagent's outcome, the start of its summary and its seconds, in `child_statuses` order (absent from an older sidecar). */
        child_results: z.array(z.object({ status: z.string(), summary: z.string(), duration: z.number().nullable() })).optional(),
      })),
      processes: z.array(z.object({
        process_id: z.string(), session_key: z.string(), command: z.string(), started_at: z.number().nullable(), exited: z.boolean(), exited_at: z.number().nullable(),
        exit_code: z.number().int().nullable(), completion_reason: z.string(), watched: z.boolean(),
        /** TAL-2340: a running process's last non-empty output line without escape sequences, unredacted; empty once it exits (absent from an older sidecar). */
        output_tail: z.string().optional(),
      })),
    }),
  },
  'process.delegation_result': { params: ProfileHomeParams.extend({ session_id: z.string().min(1), delegation_id: z.string().min(1) }), result: z.object({ text: z.string() }) },
  /**
   * TAL-1579: counts only, over every ledger row of one WebUI session: delegations still running, and finished ones whose
   * completion is not yet delivered. `ledger: 'unknown'` (unreadable ledger) leaves both counts null, never zero.
   * `memory_live` is this process's live-registry probe, null when it cannot answer. Read-only.
   */
  'process.delegation_status': {
    params: ProfileHomeParams.extend({ session_id: z.string().min(1) }),
    result: z.object({ ledger: z.enum(['available', 'unknown']), running_count: z.number().int().nonnegative().nullable(), awaiting_delivery_count: z.number().int().nonnegative().nullable(), memory_live: z.boolean().nullable() }),
  },
} as const
export const AccountUsageSnapshotSchema = z.object({ provider: z.string().nullable(), available: z.boolean(), unavailable_reason: z.string().nullable().optional(), retry_at: z.string().nullable().optional().describe('TAL-3235: ISO-8601 UTC; the provider answered this account\'s usage read with 429 and is not asked again before then.'), windows: z.array(Loose), details: z.array(Json) }).catchall(Json)
/**
 * TAL-548: one credential-pool entry's local state (no network, no secrets); the server derives a quota source per entry.
 * `matches_api_key`: the entry's key is the configured key, passed as `api_key` or resolved from `env_vars` in the profile's secret scope.
 */
export const PoolEntrySchema = z.object({
  credential_id: z.string(), label: z.string(), status: z.enum(['available', 'exhausted', 'dead']), unavailable_reason: z.string().nullable(), retry_after: z.string().nullable(),
  matches_api_key: z.boolean(),
})
const BalanceNumber = z.number().nullable()
/**
 * TAL-548: one key-based balance read. The key is the pool entry's (`credential_id`), a raw `api_key`, or resolved from `env_vars` in the profile's secret scope.
 * `ok` carries the provider's sanitised fields: OpenRouter `quota`/`label`, DeepSeek `balances`/`is_available`, OpenCode Go
 * `windows`, CommandCode `windows` with each window's dollar `used` and `limit` plus `credits_remaining` (TAL-1657);
 * `http_error` carries the status code and, for a 401, the provider's `error.code` when it is allowlisted (TAL-2188).
 */
export const BalanceResultSchema = z.object({
  status: z.enum(['ok', 'no_key', 'http_error', 'unavailable']), http_status: z.number().int().nullable(), error_code: z.enum(['api_key_expired']).nullable().default(null),
  quota: z.object({ limit_remaining: BalanceNumber, usage: BalanceNumber, limit: BalanceNumber }).nullable(), label: z.string().nullable(),
  is_available: z.boolean().nullable(), balances: z.array(z.object({ currency: z.enum(['CNY', 'USD']), total: z.number(), granted: BalanceNumber, topped_up: BalanceNumber })),
  windows: z.array(z.object({ key: z.enum(['rolling', 'five_hour', 'weekly', 'monthly']), used_percent: z.number(), reset_at: z.string().nullable(), rate_limited: z.boolean(), used: BalanceNumber.default(null), limit: BalanceNumber.default(null) })),
  credits_remaining: BalanceNumber.default(null),
})
/** The providers `usage.balance` reads; both CommandCode providers bill one account (TAL-1657). */
export const BALANCE_PROVIDERS = ['openrouter', 'deepseek', 'opencode-go', 'commandcode', 'commandcode-anthropic'] as const
const CredentialId = z.string().min(1).nullable().optional()
/** TAL-807: the Agent's `CredentialPool.limit_state`: every live account benched until `resets_at`, else the given models no usable account serves until their ISO reset. */
export const PoolLimitSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('account'), resets_at: z.string() }),
  z.object({ scope: z.literal('models'), models: z.record(z.string(), z.string()) }),
])
/** TAL-2681: one provider grant with only its documented fields (`RateLimitResetCreditDetails`), times as ISO-8601 UTC. */
export const CodexResetCreditSchema = z.object({
  id: z.string(), reset_type: z.string().nullable(), status: z.string().nullable(), granted_at: z.string().nullable(), expires_at: z.string().nullable(), redeemed_at: z.string().nullable(), title: z.string().nullable(), description: z.string().nullable(),
})
const CodexResetCreditListSchema = z.object({ available_count: z.number().int().nullable(), credits: z.array(CodexResetCreditSchema) })
export const USAGE_METHODS = {
  'usage.account': { params: ProfileHomeParams.extend({ provider: z.string().min(1), base_url: z.string().nullable().optional(), api_key: z.string().nullable().optional(), credential_id: CredentialId }), result: z.object({ snapshot: AccountUsageSnapshotSchema.nullable() }) },
  'usage.pool': { params: ProfileHomeParams.extend({ provider: z.string().min(1), api_key: z.string().nullable().optional(), env_vars: z.array(z.string().min(1)).optional() }), result: z.object({ entries: z.array(PoolEntrySchema), has_api_key: z.boolean().optional() }) },
  /** TAL-548: the providers whose persisted credential pool holds an account the user added, keyed or not. */
  'usage.pool_providers': { params: ProfileHomeParams.extend({ key_envs: z.record(z.string(), z.array(z.string().min(1))).optional() }), result: z.object({ providers: z.array(z.string()), keys: z.record(z.string(), z.object({ present: z.boolean(), revision: z.string().nullable() })).default({}) }) },
  /** TAL-807: pool rate limits by provider slug, only for pooled providers that are limited; `models` are bare ids. */
  'usage.limits': { params: ProfileHomeParams.extend({ providers: z.array(z.object({ slug: z.string().min(1), models: z.array(z.string()) })) }), result: z.object({ limits: z.record(z.string(), PoolLimitSchema) }) },
  'usage.balance': { params: ProfileHomeParams.extend({ provider: z.enum(BALANCE_PROVIDERS), credential_id: CredentialId, api_key: z.string().nullable().optional(), env_vars: z.array(z.string().min(1)).optional() }), result: BalanceResultSchema },
  /** TAL-2681: one Codex account's banked usage-limit resets (a pool account's, else the signed-in one's); a read that redeems nothing. */
  'usage.reset_credits': { params: ProfileHomeParams.extend({ credential_id: CredentialId }), result: CodexResetCreditListSchema.extend({ status: z.enum(['ok', 'no_credentials', 'http_error', 'unavailable']), http_status: z.number().int().nullable() }) },
  /**
   * TAL-2681: spend exactly `credit_id` of that account, only when a fresh list holds it as available. `redeem_request_id` is
   * the caller's attempt id, reused when the attempt is retried. `unknown`: the answer was lost and the reread list does not
   * show the grant redeemed. `credits` is the reread list, null when it failed.
   */
  'usage.redeem_reset_credit': {
    params: ProfileHomeParams.extend({ credential_id: CredentialId, credit_id: z.string().min(1).max(256), redeem_request_id: z.string().min(1).max(128) }),
    result: z.object({ outcome: z.enum(['reset', 'nothing_to_reset', 'no_credit', 'already_redeemed', 'not_found', 'not_available', 'refused', 'unknown', 'unavailable', 'no_credentials']), http_status: z.number().int().nullable(), windows_reset: z.number().int().nullable(), credits: CodexResetCreditListSchema.nullable() }),
  },
} as const
export const EnvCatalogEntrySchema = z.object({
  key: z.string().min(1),
  description: z.string(),
  url: z.string().nullable(),
  category: z.string(),
  is_password: z.boolean(),
  advanced: z.boolean(),
  tools: z.array(z.string()),
  provider: z.string().nullable(),
  provider_label: z.string().nullable(),
  provider_primary: z.boolean(),
  provider_order: z.number().int().nullable(),
  channel_managed: z.boolean(),
})
export const EnvCatalogResultSchema = z.object({
  entries: z.array(EnvCatalogEntrySchema),
  channel_managed_keys: z.array(z.string()),
  channel_managed_prefixes: z.array(z.string()),
  managed_install: z.boolean(),
  managed_message: z.string().nullable(),
  managed_keys: z.array(z.string()),
  denylisted_keys: z.array(z.string()),
  denylisted_prefixes: z.array(z.string()),
})
export const CONFIG_METHODS = {
  // `config_path` is the server-resolved file (honouring HERMES_CONFIG_PATH); the sidecar reads and writes exactly that path.
  /** TAL-1833: `config` is the raw document; `resolved` is the Agent's `${VAR}` expansion under the profile's scope, null when the Agent cannot provide it. It can hold secrets, so it stays on the server. */
  /** TAL-3209: `version` identifies the file `config` was read from (the Agent's `cas_version`, else a digest); passed back as `config.set`'s `expected_version`, a write over a changed file is refused with condition `config_changed`. */
  'config.get': { params: ProfileHomeParams.extend({ config_path: z.string().min(1) }), result: z.object({ path: z.string(), exists: z.boolean(), config: Loose, version: z.string().optional(), resolved: Loose.nullable().optional(), managed: Loose.nullable().optional() }) },
  'config.set': { params: ProfileHomeParams.extend({ config_path: z.string().min(1), config: Loose, expected_version: z.string().min(1).optional() }), result: z.object({ ok: z.literal(true), path: z.string() }) },
  /** TAL-1825: whether the installed Agent's default config declares a dotted key, for settings only some supported Agents offer; TAL-3178: `default` is its `DEFAULT_CONFIG` value, null when that holds none. */
  'config.declares_key': { params: z.object({ key: z.string().min(1) }), result: z.object({ declared: z.boolean(), default: Json.default(null) }) },
  /** TAL-2660: Agent environment-key catalog facts, channel boundaries, managed locks and writer denylist; never returns secret values. */
  'config.env_catalog': { params: ProfileHomeParams, result: EnvCatalogResultSchema },
  /** TAL-797 / TAL-2660: `.env` edits through the Agent's locked writer; `null` removes a key, an empty value is skipped; line breaks, spaces, quotes, `#`, non-ASCII and display-mask sentinels are refused. `lifecycle: true` also reconciles config.yaml mirrors, credential_pool and provider model caches. */
  'config.env_write': {
    params: ProfileHomeParams.extend({
      updates: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().nullable()),
      lifecycle: z.boolean().optional(),
    }),
    result: z.object({
      ok: z.literal(true),
      path: z.string(),
      changed: z.boolean().optional(),
      removed_keys: z.array(z.string()).optional(),
    }),
  },
  /** TAL-2506 / TAL-3247: `efforts` are the Agent's levels trimmed, lowercased, non-empty and unique, narrowed for `base_url` via `filter_persistent` when available; `persistent_rejection` carries the Agent's refusal text when the route cannot take `persistent`. */
  'models.reasoning_efforts': { params: ProfileHomeParams.extend({ model: z.string(), provider: z.string(), base_url: z.string().optional() }), result: z.object({ efforts: z.array(z.string()), supports_reasoning: z.boolean().nullable(), persistent_rejection: z.string().nullable().optional() }) },
  /**
   * TAL-901: the Agent's personalities for `config` (its built-ins, then the top-level `personalities:` block, then
   * `agent.personalities`), by case-folded name in the Agent's order; `prompt` is the rendered overlay text.
   */
  'personalities.list': { params: z.object({ config: Loose }), result: z.object({ personalities: z.array(z.object({ name: z.string().min(1), description: z.string(), prompt: z.string() })) }) },
} as const
export const WORKTREE_METHODS = {
  'worktree.create': { params: ProfileHomeParams.extend({ repo_root: z.string().min(1) }), result: z.object({ path: z.string(), branch: z.string(), repo_root: z.string(), base: z.string().nullable() }) },
  /**
   * TAL-1254: relock Talaria's worktrees for this sidecar (`hermes pid=<pid>`) so the Agent's worktree sweep reads them as
   * live. `foreign_lock`: a lock that is not a `hermes pid=` one holds the tree and stays. A tree this sidecar does not
   * hold yet (a running process's `hermes pid=` lock, or a git failure) is absent from `results`; the caller retries it.
   */
  'worktree.retain': { params: z.object({ paths: z.array(z.string().min(1)) }), result: z.object({ results: z.record(z.string(), z.enum(['retained', 'missing', 'foreign_lock'])) }) },
} as const
/** TAL-913: a workspace's checkpoints, read and restored through the Agent's `CheckpointManager`; `store` is its shared git store. */
const CheckpointTarget = ProfileHomeParams.extend({ workspace: z.string().min(1) })
export const AgentCheckpointSchema = z.object({ hash: z.string(), short_hash: z.string(), timestamp: z.string(), reason: z.string(), files_changed: z.number().int(), insertions: z.number().int(), deletions: z.number().int() })
export const CHECKPOINTS_METHODS = {
  'checkpoints.list': { params: CheckpointTarget, result: z.object({ checkpoints: z.array(AgentCheckpointSchema), store: z.string() }) },
  /** `diff` is `git diff <checkpoint> --cached` over the workspace: `a/` is the checkpoint, `b/` the files now. */
  'checkpoints.diff': { params: CheckpointTarget.extend({ checkpoint: z.string().min(1) }), result: z.object({ stat: z.string(), diff: z.string() }) },
  /** TAL-2069: the files the turns an undo removed changed, relative to `workspace`, by the Agent's own `/undo` hint; `since` is when the undone span began (epoch seconds). Empty when unknown or on an Agent without the hint. */
  'checkpoints.undo_changed_files': { params: CheckpointTarget.extend({ since: z.number() }), result: z.object({ files: z.array(z.string()).max(8) }) },
  /**
   * Safe unless `all` (TAL-1260): only files still as the Agent last wrote them are reverted, and `kept_user_edits` names the
   * hand-edited ones left in place. `restored_files` is what a safe restore acted on; null when the whole tree was checked out.
   */
  'checkpoints.restore': {
    params: CheckpointTarget.extend({ checkpoint: z.string().min(1), all: z.boolean().optional() }),
    result: z.object({ restored_to: z.string(), reason: z.string(), restored_files: z.array(z.string()).nullable(), kept_user_edits: z.array(z.string()), skipped_oversize: z.array(z.string()), failed_deletes: z.array(z.string()) }),
  },
} as const
// ── chat / approval / clarify ──────────────────────────────────────────
/** The turn agent's session counters. `cost_status` is the Agent's pricing verdict for its last call (`unknown` when it could not price it). */
export const ChatUsageSchema = z.object({ plan_gauge: PlanGaugeSchema.nullable().optional(), ...PromptCacheUsageFields, prompt_tokens: z.number().int(), completion_tokens: z.number().int(), cache_read_tokens: z.number().int(), cache_write_tokens: z.number().int(), estimated_cost_usd: z.number().nullable(), cost_status: z.string().nullable().optional() })
/**
 * `failed`, `partial`, and `compression_exhausted` are the Agent's own turn-result flags, forwarded as sent; `failed` also sets `status: 'error'`.
 * `max_iterations_summary_request` is the Agent's text for the user row it appends to ask for a summary once its tool budget runs out
 * (`tool_limit_reached`); the server drops that trailing row of an exhausted turn from the transcript and the model context (TAL-537).
 * A completed `compressed` turn also carries `context_messages`, its `messages` with tool output pruned and capped for the model (row for row),
 * and `post_compression_context_tokens_estimate`, the next request's estimated size (TAL-539); both are null otherwise.
 * TAL-1690: `history_prefix_len` is how many leading rows of the transcript are byte-identical to the request's `conversation_history`, apart from the Agent's own `_db_persisted` flush marker; `messages` then
 * holds only the rows after them. It is absent, and `messages` whole, on a `compressed` turn or when the transcript does not start with that history.
 * TAL-3597: `current_turn_index` is where this turn's prompt row sits in the whole transcript (before `history_prefix_len` dropped rows), as the
 * Agent proved it by the row's identity; absent when no row of the transcript is that prompt. TAL-3598: a compaction can summarize the prompt; then
 * `current_turn_output_index` is where the rest of this turn's rows start in that transcript, by the ids the Agent issued for the turn.
 */
/**
 * The turn agent's context figures (`context_length`, `threshold_tokens`, `last_prompt_tokens`, `compression_count`). TAL-1005:
 * `next_turn_threshold_tokens` is the compression threshold the next turn runs under, the primary runtime's when a fallback ran
 * this one (the Agent restores the primary each turn); absent when the Agent reports none. TAL-1908: `context_window_source` is
 * the Agent's label for that `context_length`.
 */
const ChatContextSchema = z.looseObject({ next_turn_threshold_tokens: z.number().int().positive().optional(), context_window_source: ContextWindowSourceSchema.nullable().optional() })
export const ChatStartResultSchema = z.object({
  status: z.enum(['completed', 'cancelled', 'error']), messages: z.array(Loose), history_prefix_len: z.number().int().nonnegative().optional(), current_turn_index: z.number().int().nonnegative().optional(), current_turn_output_index: z.number().int().nonnegative().optional(), context_messages: z.array(Loose).nullable().optional(), post_compression_context_tokens_estimate: z.number().int().nullable().optional(), final_response: z.string(), error: z.string().nullable(),
  failed: z.boolean(), partial: z.boolean(), compression_exhausted: z.boolean(),
  tool_limit_reached: z.boolean(), max_iterations_summary_request: z.string(), usage: ChatUsageSchema,
  /** TAL-1076: the turn agent's counters when this turn bound it, the baseline of the turn's own usage; absent when no agent was bound. */
  usage_start: ChatUsageSchema.nullable().optional(), context: ChatContextSchema, model: z.string(), provider: z.string(),
  requested_model: z.string().optional().describe('TAL-978: the primary-route model the Agent requested for the turn, in the Agent\'s own normalized form; `model` and `provider` name the route that served it, a fallback when `model` differs. Absent when the Agent reports none.'),
  compressed: z.boolean(), agent_session_id: z.string(),
  token_sent: z.boolean(), pending_steer: z.string(), live_tool_calls: z.array(Loose),
  /**
   * TAL-2057: set together when the provider's safety filter refused the turn: the Agent's `failure_reason`
   * (`content_policy_blocked`) and its `content_refused_notice` copy. The sidecar has then taken the turn out of the model
   * context in state.db and kept the ask for display. Absent otherwise, and on an Agent without that retention (before v0.23.1).
   */
  failure_reason: z.string().optional(), content_refused_notice: z.string().optional(),
  /** TAL-2303: where the chat's local terminal is after the turn (the Agent's per-session `cd` record), for the server to save and send back as `chat.start`'s `terminal_cwd`; null without one. Absent for a remote terminal. */
  terminal_cwd: z.string().nullable().optional(),
})
const Text = z.object({ text: z.string() }).catchall(Json)
/**
 * A `tool_complete` frame carries `raw_result` (through the catch-all): the result object's first 64 top-level fields
 * (scalars as sent, text and nested values as capped text) or its capped text. The server decides `is_error` from it and never forwards it; `is_error` is only an older sidecar's `false`.
 * A `todo` tool's frame also carries `todo_result`, the tool's full result text, which the server turns into `todo_state` (TAL-397) and never forwards.
 * A result with a string `diff` also carries `result_diff`, that whole diff, which the server turns into `edit_diff` (TAL-448) and never forwards.
 * TAL-2335: `raw_args` is the call's arguments bounded like `raw_result` (nested values as capped JSON text), which the server
 * reads for the call's outcome (a batch's `operations`, which the display `args` snapshot keeps only as capped text) and never forwards.
 * TAL-909: `display_metadata` is the dict the sidecar returned for the Agent to persist on the tool-result row (a file edit's unified `diff`
 * from the Agent's before-snapshot); the server turns its `diff` into `edit_diff` when the result has none, and never forwards it.
 */
const ToolFrame = z.object({ event_type: z.string(), name: z.string().nullable().optional(), preview: Json.optional(), args: Loose.optional(), tid: z.string().optional(), is_error: z.boolean().optional() }).catchall(Json)
const TurnRowsSchema = z.object({ message_uids: z.array(z.string()) })
export const ChatStreamSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('token'), data: Text }),
  z.object({ event: z.literal('reasoning'), data: Text }),
  /** The Agent's pending steer text before a content frame (server-side steer consumption). */
  z.object({ event: z.literal('steer_pending'), data: Text }),
  z.object({ event: z.literal('interim_assistant'), data: Text }),
  /** TAL-3604: `message_uid`s of state.db rows the Agent issued for this turn, each sent once: its prompt first, then the rows it has saved. */
  z.object({ event: z.literal('turn_rows'), data: TurnRowsSchema }),
  /** TAL-397: the Agent's session counters, before the content frame that follows a change. */
  z.object({ event: z.literal('usage'), data: ChatUsageSchema }),
  z.object({ event: z.literal('tool'), data: ToolFrame }),
  z.object({ event: z.literal('tool_progress'), data: z.object({ tool_call_id: z.string(), message: z.string().nullable().optional(), progress: z.number().nullable().optional(), total: z.number().nullable().optional(), percent: z.number().nullable().optional() }) }),
  z.object({ event: z.literal('tool_complete'), data: ToolFrame }),
  z.object({ event: z.literal('approval'), data: Loose }),
  z.object({ event: z.literal('clarify'), data: Loose }),
  z.object({ event: z.literal('clarify_resolved'), data: z.looseObject({ reason: z.enum(['resolved', 'timeout', 'cancelled']).optional() }) }),
  /** TAL-818: a `manage_connections` card opened; `tool_call_id` is the call that opened it. */
  z.object({ event: z.literal('connection'), data: ConnectorOperationSnapshotSchema }),
  /** The Agent stopped waiting on an approval: `reason` is its settle cause (`resolved`, `timeout`, `interrupted`, `session_closed`). */
  z.object({ event: z.literal('approval_resolved'), data: z.looseObject({ approval_id: z.string(), session_id: z.string().optional(), reason: z.string().optional() }) }),
  z.object({ event: z.literal('compressing'), data: Loose }),
  /** TAL-1006: the Agent finished the compaction the last `compressing` started; an aborted one sends none. */
  z.object({ event: z.literal('compression_finished'), data: Loose }),
  z.object({ event: z.literal('warning'), data: Loose }),
  z.object({ event: z.literal('status'), data: Loose }),
  /**
   * TAL-803: the Agent's `AgentNotice` (`kind` `sticky` or `ttl`, `ttl_ms` only for `ttl`), the clear of one by `key`, and
   * `notices_reset` before a new agent for the session is built: the notices of the one it replaces with
   * `lapses_with_agent` lapse (an Agent startup warning, raised once per process, does not).
   */
  z.object({ event: z.literal('notice'), data: z.looseObject({ id: z.string().nullable().optional(), key: z.string().nullable().optional(), level: z.string(), kind: z.string(), ttl_ms: z.number().int().nullable().optional(), text: z.string(), lapses_with_agent: z.boolean().optional() }) }),
  z.object({ event: z.literal('notice_clear'), data: z.looseObject({ key: z.string() }) }),
  z.object({ event: z.literal('notices_reset'), data: Loose }),
  z.object({ event: z.literal('provider_phase'), data: z.object({ phase: ProviderPhaseSchema.nullable() }) }),
  /** TAL-821: the Agent's live rate-limit wait (`until`, epoch seconds: the limit's reset or the Agent's retry, as `until_kind` says); a null `until` ends it. */
  z.object({ event: z.literal('rate_limit_wait'), data: z.looseObject({ provider: z.string().nullable(), until: z.number().nullable(), until_kind: z.enum(['reset', 'retry']).optional() }) }),
])
/**
 * TAL-1423: the speed the server resolved for the chat (its own pick, else the profile's main-model tier), which replaces
 * the profile's `model.service_tier` for this agent; the Agent's resolver still decides what it sends. Absent: the profile's.
 */
const ServiceTierParam = z.enum(['default', 'priority', 'ultrafast']).optional()
export const CHAT_METHODS = {
  'chat.start': {
    params: ProfileHomeParams.extend({
      session_id: z.string().min(1), stream_id: z.string().min(1), workspace: z.string(), model: z.string(), model_provider: z.string().nullable().optional(),
      user_message: z.union([z.string(), z.array(Loose)]), system_message: z.string().nullable().optional(), conversation_history: z.array(Loose),
      enabled_toolsets: z.array(z.string()).nullable().optional(), max_iterations: z.number().int().nullable().optional(), max_tokens: z.number().int().nullable().optional(),
      clarify_timeout_seconds: z.number().nullable().optional(),
      /** Python `parse_reasoning_effort` output (`{enabled, effort}`) and the WebUI-only runtime instructions. */
      reasoning_config: z.object({ enabled: z.boolean(), effort: z.string().optional() }).nullable().optional(), ephemeral_system_prompt: z.string().nullable().optional(),
      service_tier: ServiceTierParam,
      /** TAL-529: the user's own text, which state.db stores in place of `user_message` (workspace prefix, attachment parts). */
      persist_user_message: z.string().optional(),
      /** TAL-529: a `/btw` side question, whose throwaway session the Agent keeps out of the profile's state.db. */
      ephemeral: z.boolean().optional(),
      /** TAL-801: a spoken turn, which the Agent runs on the profile's `auxiliary.voice_chat` slot when it has that route. */
      voice_turn: z.boolean().optional(),
      /** TAL-818: attach the Agent's `connection_callback`, so `manage_connections` streams a `connection` frame and waits on the card. */
      connect_card: z.boolean().optional(),
      /** Bind turn-local skill capture only for a client that renders the masked prompt. */
      skill_secret: z.boolean().optional(),
      /** TAL-903: `workspace` is a host path (the profile's terminal runs locally), so the Agent anchors AGENTS.md discovery and its memory provider there. A remote backend's target-side path is never read on the host. */
      workspace_local: z.boolean().optional(),
      /** TAL-2303: the local terminal directory the chat's last turn reported in this workspace, which the Agent's record takes; null (a new chat, a workspace move) or a directory that is gone starts the terminal where it is configured. */
      terminal_cwd: z.string().nullable().optional(),
    }),
    result: ChatStartResultSchema,
    stream: ChatStreamSchema,
  },
  'chat.interrupt': {
    params: z.object({ stream_id: z.string().optional(), session_id: z.string().optional() }),
    /**
     * `checkpoint`: the Agent's canonical transcript for the stopped turn, captured before the interrupt (absent until it has one).
     * `current_turn_index`: its row that is the turn's prompt, absent when none is.
     * `max_iterations_summary_request`: as `chat.start`'s, so a Stop during that summary drops the row (TAL-739).
     */
    result: z.object({ ok: z.boolean(), reason: z.string().optional(), pending_steer: z.string().optional(), checkpoint: z.array(Loose).optional(), current_turn_index: z.number().int().nonnegative().optional(), max_iterations_summary_request: z.string().optional() }),
  },
  /** TAL-3604: every `turn_rows` id of a running turn so far, read after any write it was making: a state.db row read before this call is the turn's only if named. */
  'chat.turn_rows': { params: z.object({ stream_id: z.string() }), result: TurnRowsSchema },
  'chat.steer': { params: z.object({ stream_id: z.string().optional(), session_id: z.string().optional(), text: z.string().min(1) }), result: z.object({ accepted: z.boolean(), fallback: z.string().nullable().optional() }) },
  /**
   * TAL-424: take `pending[index]` back out of the Agent's pending steer slot (Edit, Cancel). `pending` is the server's
   * not-yet-consumed steer texts, oldest first. `withdrawn: false` when the Agent already took it; the slot is untouched.
   */
  'chat.steer_withdraw': { params: z.object({ stream_id: z.string().optional(), session_id: z.string().optional(), pending: z.array(z.string().min(1)).min(1), index: z.number().int().nonnegative() }), result: z.object({ withdrawn: z.boolean() }) },
  /**
   * TAL-424: deliver `pending[index]` now with the Agent's `redirect`: `delivery: redirect` restarts the model request with
   * it (`joined` when one Agent row carries it and the correction before it), `delivery: steer` puts it last on the slot while tools yield. Not redirected: it stays pending, `requeued` in its
   * place (`kept`) or last (`last`); `withdrawn: false` when the Agent already took it, or `reason: not_running` when the run or Agent is absent.
   */
  'chat.steer_now': {
    params: z.object({ stream_id: z.string().optional(), session_id: z.string().optional(), pending: z.array(z.string().min(1)).min(1), index: z.number().int().nonnegative() }),
    result: z.object({ redirected: z.boolean(), withdrawn: z.boolean(), delivery: z.enum(['redirect', 'steer']).optional(), joined: z.boolean().optional(), requeued: z.enum(['kept', 'last']).optional(), reason: z.enum(['not_running']).optional() }),
  },
  /**
   * TAL-255: manual `/compress` of `conversation_history` through the Agent's `compress_now` on a throwaway agent. Nothing is
   * persisted: the server installs `messages` as the session's model context. `message` is the Agent's text for a result
   * that did not compress; `agent_session_id` is the state.db id after a possible rotation. A compressed result holds its
   * Agent's context-engine notification until `chat.compress_finalize` reports whether the server installed it.
   */
  'chat.compress': {
    params: ProfileHomeParams.extend({
      session_id: z.string().min(1), model: z.string(), model_provider: z.string().nullable().optional(), conversation_history: z.array(Loose),
      focus_topic: z.string().nullable().optional(), enabled_toolsets: z.array(z.string()).nullable().optional(),
    }),
    result: z.object({
      status: z.enum(['compressed', 'lock_skipped', 'nothing_to_do']), messages: z.array(Loose), before_tokens: z.number().int(), after_tokens: z.number().int(),
      summary: z.looseObject({ headline: z.string().optional(), token_line: z.string().optional(), note: z.string().nullable().optional() }).nullable(), message: z.string().nullable(), agent_session_id: z.string(),
      commit_token: z.string().nullable(),
    }),
  },
  /** TAL-1333: safe metadata from the existing matching resident Agent, never a new Agent. */
  'chat.context_detail': { params: ProfileHomeParams.extend({ session_id: z.string().min(1), model: z.string().nullable(), model_provider: z.string().nullable(), workspace: z.string().nullable() }), result: ContextDetailSchema },
  'chat.prompt_cache': { params: ProfileHomeParams.extend({ session_id: z.string().min(1), model: z.string().nullable(), model_provider: z.string().nullable(), base_url: z.string().optional() }), result: z.object(PromptCacheUsageFields) },
  /** TAL-3119: cache-only Nous Plan gauge fallback for idle/fresh direct chats; live agent headers win, older Agents return null. */
  'chat.plan_gauge': { params: ProfileHomeParams.extend({ session_id: z.string().min(1) }), result: z.object({ plan_gauge: PlanGaugeSchema.nullable() }) },
  /** TAL-255: second phase of `chat.compress`; `finalized: false` when the token is unknown or already expired. */
  'chat.compress_finalize': { params: z.object({ commit_token: z.string().min(1), committed: z.boolean() }), result: z.object({ finalized: z.boolean() }) },
  /**
   * TAL-3130: whether a plugin or consented shell hook in the profile handles `pre_llm_call`, which can withhold a prompt
   * from every model (TAL-1885); the on-send title reads a sent message only when none does.
   */
  'chat.prompt_policy': { params: ProfileHomeParams, result: z.object({ pre_llm_call: z.boolean() }) },
  /** Archive only emits on_session_delete for the committed local transition; it never closes the Agent session. */
  'chat.session_open': { params: ProfileHomeParams.extend({ session_id: z.string().min(1), reason: z.enum(['create', 'resume']) }), result: z.object({ ok: z.literal(true) }) },
  'chat.finalize_session': { params: ProfileHomeParams.extend({ session_id: z.string().min(1), reason: z.enum(['clear', 'delete', 'archive']), lineage: z.array(z.string().min(1)).max(10_000).optional() }), result: z.object({ messages: z.array(z.string()) }) },
  'chat.evict_agent': { params: z.object({ session_id: z.string().min(1), clear_session: z.boolean().optional() }), result: z.object({ evicted: z.boolean() }) },
  /**
   * TAL-3286: lock the password managers the session unlocked; the server calls it once the session sat 30 minutes
   * without a turn. `released` is false when a turn is running there, which keeps them until its own idle period ends.
   */
  'chat.release_vault': { params: z.object({ session_id: z.string().min(1) }), result: z.object({ released: z.boolean() }) },
  'chat.commit_memory': { params: ProfileHomeParams.extend({ session_id: z.string().min(1) }), result: z.object({ committed: z.boolean() }) },
  /**
   * TAL-902: `/refine [focus]`, the Agent's on-demand memory/skill review of `messages` (the session's model context) on the
   * session's cached agent, else one built from the turn parameters and cached like a turn's. `output` is the Agent's
   * wording: the review started, or why not (a turn is running, the conversation is empty).
   */
  'chat.refine': {
    params: ProfileHomeParams.extend({
      session_id: z.string().min(1), messages: z.array(Loose), focus: z.string(), model: z.string(), model_provider: z.string().nullable().optional(),
      enabled_toolsets: z.array(z.string()).nullable().optional(), max_iterations: z.number().int().nullable().optional(), max_tokens: z.number().int().nullable().optional(),
      reasoning_config: z.object({ enabled: z.boolean(), effort: z.string().optional() }).nullable().optional(),
      service_tier: ServiceTierParam,
      /** TAL-903: the session's workspace, as `chat.start` sends it, so the agent built here is the one its next turn reuses. */
      workspace: z.string().optional(), workspace_local: z.boolean().optional(),
    }),
    result: z.object({ output: z.string() }),
  },
  'approval.respond': { params: ProfileHomeParams.extend({ session_id: z.string().min(1), choice: z.enum(['once', 'session', 'always', 'deny']), request_id: z.string().nullable().optional(), include: z.array(z.number().int().positive()).optional() }), result: z.object({ ok: z.boolean(), resolved: z.number().int(), choice: z.string() }) },
  'approval.pending': { params: z.object({ session_id: z.string().min(1) }), result: z.object({ pending: z.array(Loose) }) },
  'approval.set_yolo': { params: z.object({ session_id: z.string().min(1), enabled: z.boolean() }), result: z.object({ yolo_enabled: z.boolean(), released: z.number().int() }) },
  'clarify.respond': { params: z.object({ profile_home: z.string().optional(), stream_id: z.string().optional(), session_id: z.string().optional(), clarify_id: z.string().optional(), response: z.string() }), result: z.object({ ok: z.boolean(), clarify_id: z.string().optional() }) },
} as const
const GatewayActionParams = ProfileHomeParams.extend({ interrupt: z.boolean().optional(), cli_profile: z.string().nullable().optional(), quick_timeout_seconds: z.number().optional(), background_wait_seconds: z.number().optional() })
/**
 * A lifecycle run of `hermes --profile <name> gateway <action>` for the profile at `profile_home` (TAL-894). `busy` means another
 * action holds the lock; `busy_live_work` is an Agent live-work refusal. `interrupt` explicitly consents to interruption.
 * `timed_out` marks a child killed after `background_wait_seconds` (a restart defaults to the Agent CLI's own
 * restart budget plus 30 s) or cancelled. `detail` is CLI output, never shown to a browser; `reason` is the Agent's first error line of a
 * failed run (TAL-884), the one line the server shows.
 */
const GatewayActionResult = z.object({ status: z.enum(['completed', 'failed', 'busy', 'busy_live_work']), message: z.string(), detail: z.string().optional(), returncode: z.number().int().optional(), reason: z.string().optional(), timed_out: z.boolean().optional() })
const GatewayActionStream = z.discriminatedUnion('event', [z.object({ event: z.literal('progress'), data: z.object({ phase: z.enum(['started', 'draining']) }) })])
export const GATEWAY_ACTIONS = ['start', 'stop', 'restart'] as const
export const GATEWAY_METHODS = {
  'gateway.session': { params: GatewaySessionParamsSchema, result: GatewaySessionResultSchema, stream: z.discriminatedUnion('event', [
    z.object({ event: z.literal('snapshot'), data: GatewaySessionResultSchema.extend({ replaying: z.boolean().optional(), reaction_only: z.boolean().optional() }) }),
    z.object({ event: z.literal('event'), data: Loose }),
    z.object({ event: z.literal('replay_complete'), data: z.object({}) }),
    z.object({ event: z.literal('clarify_batch'), data: GatewayClarifyBatchSchema }),
    z.object({ event: z.literal('restarting'), data: z.object({ restarting: z.literal(true) }) }),
  ]) },
  'gateway.create': { params: GatewayCreateParamsSchema, result: GatewaySessionResultSchema },
  'gateway.control': { params: GatewayActionParams.extend({ action: z.enum(GATEWAY_ACTIONS) }), result: GatewayActionResult, stream: GatewayActionStream },
  'gateway.restart': { params: GatewayActionParams, result: GatewayActionResult, stream: GatewayActionStream },
  /** TAL-805: the gateway mode of the profile `name` at `profile_home`; the root profile (`is_default`) is the host itself. */
  'gateway.mode': { params: ProfileHomeParams.extend({ name: z.string().min(1), is_default: z.boolean() }), result: z.object({ gateway_mode: GatewayModeSchema }) },
  /**
   * TAL-1627: who owns the loopback `port` Web monitors, from the Agent's own gateway identity checks for the profile at
   * `profile_home` (and, for a named profile, its host root). `owned`: a verified gateway of that profile owns every listener
   * on the port; `foreign`: another process holds the port (it has a listener the gateway does not own, or it accepts
   * loopback connections while no gateway of the profile listens), whatever its HTTP answers; `unbound`: a verified gateway
   * runs and the port is free; `stopped`: no gateway runs for the profile and the port is free; `unverified`: a gateway
   * runs whose identity or listener could not be proved. `start_command` is the exact CLI start the sidecar would run for the profile,
   * null when its profile name is not a valid profile id.
   */
  'gateway.ownership': {
    params: ProfileHomeParams.extend({ port: z.number().int().min(1).max(65535) }),
    result: z.object({ state: z.enum(['owned', 'foreign', 'unbound', 'stopped', 'unverified']), start_command: z.string().nullable() }),
  },
} as const
export const GROUP_METHODS = { 'gateway.groups': { params: GroupSidecarParamsSchema, result: GroupSidecarResultSchema } } as const
/**
 * TAL-2684: the native owner's read-only `bot_delivery.list` for `session_id` when it is the canonical Bot Chat of the
 * profile at `profile_home`, else `not_bot_chat` without reaching an owner. Rows keep the Agent's own `state`.
 * `unsupported`: an owner without the method (before v0.23.3) or one that cannot be verified; `stopped`: no owner runs;
 * `unavailable`: a transient failure.
 */
export const BOT_DELIVERY_METHODS = {
  'gateway.bot_deliveries': {
    params: ProfileHomeParams.extend({ session_id: z.string().min(1) }),
    result: z.object({
      state: z.enum(['available', 'not_bot_chat', 'unsupported', 'stopped', 'unavailable']), reason: z.string().nullable(),
      deliveries: z.array(z.object({
        delivery_id: z.string().min(1), target: z.string(), target_handle: z.string(),
        state: z.enum(['queued', 'claimed', 'working', 'waiting_on_you', 'failed']), since: z.number(), preview: z.string(), waiting_on: z.string().nullable(),
      })),
    }),
  },
} as const
