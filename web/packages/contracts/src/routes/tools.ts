import { McpCostPatchSchema } from '../mcp-cost-policy.js'
import { McpToolsFilterSchema } from '../mcp-package.js'
import { MediaModelSetSchema, MediaModelsQuerySchema, MediaModelsSchema } from '../media-models.js'
import { MeshyCardQuerySchema, MeshyCardSchema, MeshyDetailsQuerySchema, MeshyDetailsSchema, MeshyOverviewSchema, MeshySaveImagesInputSchema, MeshySaveInputSchema, MeshySaveResultSchema, MeshyTaskQuerySchema, MeshyTaskResultSchema } from '../meshy.js'
import { oc, type OpenAPI } from '@orpc/contract'
import { AgentBackupCreateSchema, AgentBackupIdSchema, AgentBackupStatusSchema, AgentRestoreConfirmSchema, AgentRestoreStatusSchema } from '../agent-backup.js'
import { SkillRevisionsInputSchema, SkillRevisionsSchema } from '../sidecar-shared.js'
import { SkillReplayJobSchema, SkillReplayJobsSchema, SkillReplayPlanQuerySchema, SkillReplayPlanSchema, SkillReplayStartSchema } from '../skill-replay.js'
import { z } from 'zod'
import { AgentUpdateChannelInputSchema, ConnectorSignInOfferSchema, SkillsSchema, SkillContentSchema, SkillsUsageSchema, MemorySchema, PromptSchema, PromptsSchema, CommandsSchema, CommandClientSchema, CommandDecisionSchema, LogLevelFilterSchema, LogsSchema, InsightsSchema, AgentHealthSchema, SystemHealthSchema, McpServerSchema, McpServersSchema, McpToolsSchema, ConnectorsPageSchema, ConnectorToolsViewSchema, PluginsSchema, UpdatesCheckSchema, UpdatesSummarySchema, UpdateApplySchema, UpdateNotificationsSchema, UpdateNotificationSchema, TabIdSchema, FrontendBuildIdSchema, NotesSourcesSchema, NotesSearchSchema, NoteItemSchema, WikiStatusSchema, WikiBrowseSchema, WikiPageSchema, DashboardStatusSchema, DashboardConfigSchema, GatewayStatusSchema, GatewayActionSchema, ProjectOsDashboardSchema, TranscribeCapabilitySchema, SpeechPrepareSchema, SpeechVoiceSchema, SpeechVoiceSetSchema, SpeechVoicesQuerySchema, SpeechVoicesSchema, PluginSettingViewSchema, PluginAutoUpdateViewSchema, PluginIdleTaskViewSchema, OnboardingOAuthSchema } from '../views.js'
import { ConnectorOperationViewSchema } from '../connector-operation.js'
import { ScreenLeaseInputSchema, ScreenViewIdSchema, ScreenViewSchema } from '../screen.js'
import { PluginCatalogQuerySchema, PluginCatalogSchema, PluginInstallInputSchema, PluginInstallResultSchema, PluginRuntimeApplicationSchema, PluginUpdateResultSchema, PluginUpdateAllResultSchema, ToolsetsCatalogSchema, CommandBundleInvocationSchema, CommandBundleSchema, PendingWriteSchema, PendingWriteRefSchema } from '../sidecar-shared.js'

/** Skills, memory, prompts, commands, notes, insights, logs, health, MCP, plugins, updates, and diagnostics. */

const Json = z.unknown()
const Loose = z.record(z.string(), z.unknown())
const tags = ['tools']
const Ok = z.object({ ok: z.literal(true) })
/** TAL-1317: a view's `owner`, echoed on each read and move of a canonical owner's operation. */
const ConnectorOperationOwnerFields = { session_id: z.string().min(1).optional(), authority_epoch: z.coerce.number().int().nonnegative().optional() }


const AgentOptions = { agent_channel: AgentUpdateChannelInputSchema.optional(), agent_refresh_token: z.string().regex(/^[a-f0-9]{32}$/).optional(), confirmed_agent_revision: z.string().regex(/^[a-f0-9]{40}$/).optional() }
const Target = z.object({ target: z.string().optional(), channel: z.string().nullable().optional(), ...AgentOptions,
  version: z.string().min(1).max(128).optional().describe('TAL-946: a Stable `versions[].ref` of this target to install instead of the newest. Rejected when it is not listed or outside Stable.'),
  interrupt_token: z.string().regex(/^[a-f0-9]{32}$/).optional().describe('TAL-1629: the `interrupt_confirmation.token` a blocked Web update offered this operator. Sent once, with the same target, channel and version, it saves the named local chats as interrupted and updates; otherwise the update is refused again with fresh consent.'),
  confirmed_web_version: z.string().min(1).max(128).optional().describe('TAL-2835: the `agent_support_confirmation.version` of a refused Web update. Sent back with the same target and channel, it installs that version although it no longer supports the installed Hermes Agent; a confirmation naming another version is refused again.'),
  tab_id: TabIdSchema.optional() })

/** TAL-784: a save whose `revision` no longer matches the file (409), so it would overwrite later changes. The page reloads. */
export const MemoryWriteConflictSchema = z.object({ error: z.string(), code: z.literal('memory_conflict') })
/**
 * TAL-886: a refused memory save (422) leaves the file untouched. `memory_char_limit`: the MEMORY.md / USER.md body is over the
 * Agent store's char limit as its parser counts it. `memory_mask_ambiguous`: the body holds a mask the page showed for more than
 * one hidden value, so the server cannot tell which one it stands for. `memory_mask_edited`: the body edits the text of a mask.
 * A conflict (409, TAL-784) leaves it untouched too.
 */
const MemoryWriteRejectionSchema = z.union([
  z.object({ error: z.string(), code: z.literal('memory_char_limit'), char_limit: z.object({ count: z.number().int(), limit: z.number().int() }) }),
  z.object({ error: z.string(), code: z.enum(['memory_mask_ambiguous', 'memory_mask_edited']), mask: z.string() }),
])
export const MemoryWriteRefusalSchema = z.union([...MemoryWriteRejectionSchema.options, MemoryWriteConflictSchema])
export type MemoryWriteRefusal = z.infer<typeof MemoryWriteRefusalSchema>
const openApiSchema = (schema: z.ZodType): Record<string, unknown> => {
  const json = z.toJSONSchema(schema) as Record<string, unknown>
  delete json.$schema
  return json
}

/** User-requested preview, separate from Agent pending writes; apply accepts only this opaque receipt. */
export const MemoryCompactionPreviewSchema = z.object({
  section: z.enum(['memory', 'user']), revision: z.string(), proposed_revision: z.string(), receipt: z.string().min(1).max(64_000),
  source: z.string(), proposed: z.string(), diff: z.string(), model: z.string(), expires_at: z.number(),
})
export type MemoryCompactionPreview = z.infer<typeof MemoryCompactionPreviewSchema>
export const MemoryCompactionApplySchema = z.object({ ok: z.literal(true), section: z.enum(['memory', 'user']), revision: z.string() })

export const MemoryCompactionRefusalSchema = z.union([
  MemoryWriteRefusalSchema,
  z.object({ error: z.string(), code: z.enum(['memory_compaction_conflict', 'memory_compaction_invalid']) }),
  z.object({ error: z.string(), code: z.literal('memory_compaction_unavailable'), condition: z.string() }),
])
const compactionSpec = (op: OpenAPI.OperationObject): OpenAPI.OperationObject => ({ ...op, responses: {
  ...op.responses,
  ...Object.fromEntries([409, 422, 503].map((status) => [status, { description: 'Compaction refused or unavailable. The review is retained; no unconfirmed write is replayed.', content: { 'application/json': { schema: openApiSchema(MemoryCompactionRefusalSchema) } } }])),
} })

/**
 * TAL-2717: the profile cookie is shared by every tab. A skill or memory write names the `profile` its page's data came from
 * (`GET /api/skills` and `GET /api/memory` send it); one naming a profile that is no longer active is refused unwritten.
 * Omitting it writes to the active profile.
 */
const OwningProfile = z.string().optional()
export const ProfileChangedSchema = z.object({ error: z.string(), condition: z.literal('profile_changed') })
const profileChanged = { description: 'Refused; nothing was written. `condition: profile_changed`: `profile` is no longer the active profile.', content: { 'application/json': { schema: openApiSchema(z.union([ProfileChangedSchema, z.object({ error: z.string() })])) } } }
const profileChangedSpec = (op: OpenAPI.OperationObject): OpenAPI.OperationObject => ({ ...op, responses: { ...op.responses, 409: profileChanged } })

/** TAL-819: a kind's staged writes and whether the page shows its review panel. */
export const PendingWritesSchema = z.object({ kind: z.enum(['skills', 'memory']), visible: z.boolean(), enabled: z.boolean(), items: z.array(PendingWriteSchema) })
export type PendingWrites = z.infer<typeof PendingWritesSchema>
const PendingWritesReviewInput = z.object({ kind: z.enum(['skills', 'memory']), writes: z.array(PendingWriteRefSchema).min(1) })
const PendingWritesReviewSchema = z.object({ results: z.array(z.object({ id: z.string(), done: z.boolean(), message: z.string() })) })

export const toolsContract = {
  toolsetsCatalog: oc.route({ method: 'POST', path: '/api/toolsets', tags, summary: 'Read the current profile catalog with a draft selection. Null uses profile defaults. `q` keeps the rows whose name or description contains it, ignoring case; available rows come first.' }).input(z.object({ session_id: z.string().optional(), toolsets: z.array(z.string()).nullable(), q: z.string().max(200).optional() })).output(ToolsetsCatalogSchema),
  /** TAL-2282: the toolsets every new chat in the active profile starts with: the rows `hermes tools` offers plus Talaria's own. */
  toolsetDefaults: oc.route({ method: 'GET', path: '/api/toolsets/defaults', tags, summary: 'Read the active profile\'s default toolsets. A toolset `agent.disabled_toolsets` turns off reads as available and unselected; choosing it clears that entry. MCP servers are not listed.' }).output(ToolsetsCatalogSchema),
  toolsetDefaultsSet: oc.route({ method: 'PUT', path: '/api/toolsets/defaults', tags, summary: 'Turn one toolset on or off in the active profile\'s default toolsets (`platform_toolsets.cli`), applied to the saved list through the Agent\'s own `hermes tools` saver, and return them as read back. Each write changes only its own toolset.' }).input(z.object({ name: z.string(), enabled: z.boolean() })).output(ToolsetsCatalogSchema),
  skills: {
    revisions: oc.route({ method: 'GET', path: '/api/skills/revisions', tags, summary: 'Inspect actual saved skill history from the consented reviewed backend. Profile/skill-bound IDs refuse stale or foreign selections. No history is fabricated; inspection cannot execute checks, call providers, run a judge or change skills.' }).input(SkillRevisionsInputSchema).output(SkillRevisionsSchema),
    replayPlan: oc.route({ method: 'GET', path: '/api/skills/replays/plan', tags, summary: 'The consent summary for replaying the skill\'s saved cases against two exact revisions: case fixtures, the verified provider route and the reserved budget. Reads only.' }).input(SkillReplayPlanQuerySchema).output(SkillReplayPlanSchema),
    replays: oc.route({ method: 'GET', path: '/api/skills/replays', tags, summary: 'This owner\'s retained replay jobs for the skill in the active profile, newest first.' }).input(z.object({ name: z.string().min(1).max(256) })).output(SkillReplayJobsSchema),
    replayStart: oc.route({ method: 'POST', path: '/api/skills/replays', tags, summary: 'Admit one confirmed replay. The request binds owner, profile, skill, both revisions, case fixtures, route and budget; any drift refuses before a provider call. Repeating a request_id returns the admitted job. 409: drift, a reused request_id, a request_id whose results were pruned, or a replay already running.' }).input(SkillReplayStartSchema).output(SkillReplayJobSchema),
    replayCancel: oc.route({ method: 'POST', path: '/api/skills/replays/cancel', tags, summary: 'Stop a replay\'s remaining calls. A call already sent keeps its actual or unknown outcome. 404 outside the owner and profile that admitted it.' }).input(z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) })).output(SkillReplayJobSchema),
    list: oc.route({ method: 'GET', path: '/api/skills', tags, summary: 'TAL-2480: `q` keeps rows whose name, description or category contains it, case-insensitively, and `category` keeps that category\'s rows; `total`, `categories`, and ordered `category_groups` describe the whole install.' }).input(z.object({ q: z.string().optional(), category: z.string().optional() })).output(SkillsSchema),
    usage: oc.route({ method: 'GET', path: '/api/skills/usage', tags }).output(SkillsUsageSchema),
    content: oc.route({ method: 'GET', path: '/api/skills/content', tags, summary: 'Skill view, or one linked file when `file` is given. With `session_id`, a successful skill view counts as a load in that conversation (TAL-1649); a library preview passes none and counts nothing.' }).input(z.object({ name: z.string().optional(), file: z.string().optional(), session_id: z.string().optional() })).output(SkillContentSchema),
    save: oc.route({ method: 'POST', path: '/api/skills/save', tags, spec: profileChangedSpec }).input(z.object({ name: z.string().optional(), content: z.string().optional(), category: z.string().optional(), profile: OwningProfile })).output(z.object({ ok: z.literal(true), name: z.string(), path: z.string() })),
    delete: oc.route({ method: 'POST', path: '/api/skills/delete', tags, spec: profileChangedSpec }).input(z.object({ name: z.string().optional(), profile: OwningProfile })).output(z.object({ ok: z.literal(true), name: z.string() })),
    toggle: oc.route({ method: 'POST', path: '/api/skills/toggle', tags, summary: 'Writes `skills.disabled` (and `skills.platform_disabled.webui` when present) in config.yaml.', spec: profileChangedSpec }).input(z.object({ name: z.string().optional(), enabled: Json.optional(), profile: OwningProfile })).output(z.object({ ok: z.literal(true), name: z.string(), enabled: z.boolean() })),
    lock: oc.route({ method: 'POST', path: '/api/skills/lock', tags, summary: 'Locks a skill against Agent edits by recording it in the profile\'s `skills/.usage.json`, or clears the lock. A row\'s `locked` is null where a lock cannot be read or set. The user\'s own edits stay allowed. 404: unknown skill. 409: the Agent has no skill lock, or its record is unreadable or unwritable.', spec: profileChangedSpec }).input(z.object({ name: z.string().min(1), locked: z.boolean(), profile: OwningProfile })).output(z.object({ ok: z.literal(true), name: z.string(), locked: z.boolean() })),
  },
  memory: {
    compactionPreview: oc.route({ method: 'POST', path: '/api/memory/compaction/preview', tags, spec: compactionSpec, summary: 'Generate a bounded compaction through the configured compression auxiliary route, without writing. Secrets and protected entries are retained locally. Preview binds the active profile, source revision, proposal and expiry; an unavailable privacy-safe route returns 503.' }).input(z.object({ section: z.enum(['memory', 'user']), revision: z.string() })).output(MemoryCompactionPreviewSchema),
    compactionApply: oc.route({ method: 'POST', path: '/api/memory/compaction/apply', tags, spec: compactionSpec, summary: 'Explicitly apply the exact preview receipt through the Agent-format and locked revision gate. Stale, foreign or expired receipts are refused. Repeated acknowledgments reconcile with the exact proposed bytes without rewriting.' }).input(z.object({ receipt: z.string().min(1).max(64_000) })).output(MemoryCompactionApplySchema),
    get: oc.route({ method: 'GET', path: '/api/memory', tags }).input(z.object({ session_id: z.string().optional(), workspace: z.string().optional() })).output(MemorySchema),
    write: oc.route({ method: 'POST', path: '/api/memory/write', tags, summary: '`section` names the file (memory, user, soul); the legacy `target` alias is accepted. `revision` is the section\'s `*_revision` the edit started from; 409 refuses the save when the file changed since. Masks the page showed are restored to the values they hide; 422 refuses an ambiguous or edited mask, or a MEMORY.md / USER.md body over the Agent store limit.', spec: (op) => ({ ...op, responses: { ...op.responses, 409: { description: 'The file changed since `revision`, or `profile_changed`; the file is untouched.', content: { 'application/json': { schema: openApiSchema(z.union([MemoryWriteConflictSchema, ProfileChangedSchema])) } } }, 422: { description: 'Refused; the file is untouched.', content: { 'application/json': { schema: openApiSchema(MemoryWriteRejectionSchema) } } } } }) }).input(z.object({ section: z.string().optional(), target: z.string().optional(), content: z.string().optional(), revision: z.string(), profile: OwningProfile })).output(z.object({ ok: z.literal(true), section: z.string(), path: z.string() })),
  },
  pendingWrites: {
    list: oc.route({ method: 'GET', path: '/api/pending-writes', tags, summary: 'TAL-819: the active profile\'s skill or memory writes the Agent staged for approval, oldest first, each with the diff approving it applies. `visible` is whether the page shows its review panel (any write pending); `enabled` is the profile\'s `<kind>.write_approval` gate. `summary` and `diff` are redacted like the memory page (`api_redact_enabled`); `revision` is the hash of the raw diff. An Agent without the review handlers, or no running Agent, lists none.' })
      .input(z.object({ kind: z.enum(['skills', 'memory']) })).output(PendingWritesSchema),
    approve: oc.route({ method: 'POST', path: '/api/pending-writes/approve', tags, summary: 'TAL-819: apply each staged write through the Agent\'s `/skills` or `/memory approve`. Each write carries the `revision` the user reviewed; a write whose diff changed since is refused unapplied. `done` is false when the write was not applied (its record stays pending); `message` is the Agent\'s text either way, redacted.' })
      .input(PendingWritesReviewInput).output(PendingWritesReviewSchema),
    reject: oc.route({ method: 'POST', path: '/api/pending-writes/reject', tags, summary: 'TAL-819: discard each staged write through the Agent\'s `/skills` or `/memory reject`.' })
      .input(PendingWritesReviewInput).output(PendingWritesReviewSchema),
  },
  prompts: {
    list: oc.route({ method: 'GET', path: '/api/prompts', tags }).output(PromptsSchema),
    create: oc.route({ method: 'POST', path: '/api/prompts', tags }).input(z.object({ text: z.string().optional(), label: z.string().optional() })).output(z.object({ ok: z.literal(true), prompt: PromptSchema })),
    delete: oc.route({ method: 'DELETE', path: '/api/prompts', tags }).input(z.object({ id: z.string().optional() })).output(Ok),
  },
  commands: {
    list: oc.route({ method: 'GET', path: '/api/commands', tags, summary: "The active profile's slash-command catalog for the requester. TAL-2314: with `prefix` or `client`, the palette's rows for that typed prefix instead: commands `client` runs (without one, commands some client runs) whose name or alias starts with `prefix`, ignoring case, the exact name or alias first, the rest in catalog order, at most 40. TAL-1338: with `session_id` of a chat its native owner holds, the catalog also lists the quick commands that owner registers, which run there." })
      .input(z.object({ prefix: z.string().max(200).optional(), client: CommandClientSchema.optional(), session_id: z.string().optional() })).output(CommandsSchema),
    classify: oc.route({ method: 'POST', path: '/api/commands/classify', tags, summary: "TAL-1927: what `text` submitted in Web's composer does, from the requester's catalog for the active profile; with `session_id`, that chat must be visible, and a chat its native owner holds adds that owner's quick commands (TAL-1338). Side-effect free. 503 when a command token needs the Agent registry and it is unavailable." })
      .input(z.object({ text: z.string(), session_id: z.string().optional() })).output(CommandDecisionSchema),
    exec: oc.route({ method: 'POST', path: '/api/commands/exec', tags, summary: "Runs an `exec` command and returns its output. TAL-1338: with `session_id` of a chat its native owner holds, that owner runs the command under its own policy and workspace; `/refine`'s summary arrives later as a session notice. 409 when the owner refused it or its outcome is unknown, which is never retried. 409 `codex_runtime_managed` when `/codex-runtime` would switch a package-managed Agent install (TAL-3250)." }).input(z.object({ command: z.string().optional(), session_id: z.string().optional() })).output(z.object({ output: z.string() })),
    bundles: oc.route({ method: 'GET', path: '/api/commands/bundles', tags, summary: "The active profile's skill bundles; empty when the Agent is unavailable." }).output(z.object({ bundles: z.array(CommandBundleSchema) })),
    resolveBundle: oc.route({ method: 'POST', path: '/api/commands/bundles/resolve', tags, summary: 'Expands `/<bundle> [instruction]` into the user message that loads its skills. 404 for an unknown bundle. With `session_id`, its `loaded_skills` count as loads in that conversation (TAL-1649).' }).input(z.object({ command: z.string().optional(), session_id: z.string().optional() })).output(CommandBundleInvocationSchema),
    resolveMoa: oc.route({ method: 'GET', path: '/api/commands/moa/resolve', tags, summary: "The active profile's normalized MoA config merged with `preset`, or its default preset when that is absent or unknown. 503 when the Agent has no MoA." }).input(z.object({ preset: z.string().optional() })).output(z.looseObject({ preset: z.string(), usage: z.string() })),
  },
  notes: {
    sources: oc.route({ method: 'GET', path: '/api/notes/sources', tags }).output(NotesSourcesSchema),
    search: oc.route({ method: 'GET', path: '/api/notes/search', tags, summary: 'Notes in `source` (default `joplin`) matching `q` (`limit` 1-50, default 20). 404 while external notes sources are disabled or for an unknown source; 400 for a source that cannot be searched; 502 when the provider fails.' }).input(z.object({ source: z.string().optional(), q: z.string().optional(), limit: z.string().optional() })).output(NotesSearchSchema),
    item: oc.route({ method: 'GET', path: '/api/notes/item', tags, summary: 'One note from `source` (default `joplin`) for preview. 404 while external notes sources are disabled, for an unknown source, or for an unknown folder note; 400 for a source that cannot be searched or an invalid folder path; 502 for an invalid Joplin id or a provider failure.' }).input(z.object({ source: z.string().optional(), id: z.string().optional() })).output(NoteItemSchema),
  },
  wiki: {
    status: oc.route({ method: 'GET', path: '/api/wiki/status', tags, summary: 'LLM wiki summary from `WIKI_PATH` (env, then the profile `.env`), `skills.config.wiki.path` or `wiki.path` in config.yaml, else `~/wiki`. Always 200.' }).output(WikiStatusSchema),
    browse: oc.route({ method: 'GET', path: '/api/wiki/browse', tags, summary: 'Allowlisted `*.md` pages under `entities`, `concepts`, `comparisons`, and `queries`; 404 when the wiki directory is missing.' }).output(WikiBrowseSchema),
    page: oc.route({ method: 'GET', path: '/api/wiki/page', tags, summary: 'One allowlisted page, cut at 2 MiB. 400 for a missing or non-canonical path; 404 for anything not listed.' }).input(z.object({ path: z.string().optional() })).output(WikiPageSchema),
  },
  insights: oc.route({ method: 'GET', path: '/api/insights', tags, summary: 'Usage analytics for a trailing `days` preset (1 to 365, default 30) or, with `start` and/or `end`, a custom range on the server calendar (TAL-1117). Each endpoint is a `YYYY-MM-DD` day or exact unix seconds; `range` reports the interval served and any fallback.' }).input(z.object({
    days: z.string().optional(),
    start: z.string().optional().describe('TAL-1117: a `YYYY-MM-DD` day (from its midnight) or exact unix seconds. Omitted: the `days` window ending on `end`\'s last day. Blank or unreadable: the `days` preset, `range.fallback_reason` `invalid_start`.'),
    end: z.string().optional().describe('TAL-1117: a `YYYY-MM-DD` day (through its end) or exact unix seconds (exclusive). Omitted or after the clock: through now. Blank or unreadable: the `days` preset, `range.fallback_reason` `invalid_end`.'),
  })).output(InsightsSchema),
  logs: oc.route({ method: 'GET', path: '/api/logs', tags }).input(z.object({ file: z.string().optional(), tail: z.string().optional(), q: z.string().optional(), level: LogLevelFilterSchema.optional(), fallback: z.literal('agent').optional().describe('Resolve the source against the caller’s listed logs and use Agent if it is unlisted.') })).output(LogsSchema),
  ops: {
    agent: oc.route({ method: 'GET', path: '/api/health/agent', tags }).output(AgentHealthSchema),
    system: oc.route({ method: 'GET', path: '/api/system/health', tags }).output(SystemHealthSchema),
    restart: oc.route({ method: 'POST', path: '/api/health/restart', tags, summary: 'Restart the Hermes gateway for the active profile (operator only). 409 `gateway_externally_managed` (`GatewayLifecycleRefusal`) before anything runs when Web does not control the monitored Gateway (TAL-1627).' }).input(Loose.optional()).output(z.object({ ok: z.literal(true), message: z.string() })),
    dashboard: oc.route({ method: 'GET', path: '/api/dashboard/status', tags }).output(DashboardStatusSchema),
    dashboardConfig: oc.route({ method: 'GET', path: '/api/dashboard/config', tags, summary: "The active profile's `webui.dashboard` link settings. 400 when the stored URL is invalid." }).output(DashboardConfigSchema),
    saveDashboardConfig: oc.route({ method: 'POST', path: '/api/dashboard/config', tags, summary: "Writes `webui.dashboard.{enabled,url}` to the active profile's config.yaml; an empty `url` removes it. 400 for an invalid mode or URL." }).input(z.object({ enabled: Json.optional(), url: Json.optional() })).output(DashboardConfigSchema),
    projectOs: oc.route({ method: 'GET', path: '/api/project-os/dashboard', tags, summary: 'Project OS handoff, status, and docs for the current repo. Always 200.' }).input(z.object({ board: z.string().optional() })).output(ProjectOsDashboardSchema),
    shutdown: oc.route({ method: 'POST', path: '/api/shutdown', tags, summary: 'Stop the server process (operator only).' }).input(Loose.optional()).output(z.object({ status: z.literal('shutting_down') })),
  },
  gateway: {
    status: oc.route({ method: 'GET', path: '/api/gateway/status', tags }).output(GatewayStatusSchema),
    start: oc.route({ method: 'POST', path: '/api/gateway/start', tags, summary: 'Run `hermes gateway start` for the active profile (operator only). A named profile the Agent refuses its own gateway starts the host gateway from the root profile, then retries. 409 while another gateway action runs, 500 with the Agent\'s first error line on failure, 504 after 60 seconds. 409 `gateway_externally_managed` (`GatewayLifecycleRefusal`) before anything runs when Web does not control the monitored Gateway (TAL-1627).' }).input(Loose.optional()).output(GatewayActionSchema),
    stop: oc.route({ method: 'POST', path: '/api/gateway/stop', tags, summary: 'Run `hermes gateway stop` for the active profile (operator only). 409 while another gateway action runs, 500 with the Agent\'s first error line on failure, 504 after 60 seconds. 409 `gateway_externally_managed` (`GatewayLifecycleRefusal`) before anything runs when Web does not control the monitored Gateway (TAL-1627).' }).input(Loose.optional()).output(GatewayActionSchema),
    restart: oc.route({ method: 'POST', path: '/api/gateway/restart', tags, summary: 'Run `hermes gateway restart` for the active profile (operator only). A named profile the Agent refuses its own gateway starts the host gateway from the root profile, then retries. The old gateway drains for the Agent\'s own restart budget before it is replaced. 409 while another gateway action runs, 500 with the Agent\'s first error line on failure, 504 with the sidecar\'s timeout message once that budget runs out. 409 `gateway_externally_managed` (`GatewayLifecycleRefusal`) before anything runs when Web does not control the monitored Gateway (TAL-1627).' }).input(Loose.optional()).output(GatewayActionSchema),
  },
  /** TAL-2661: the owner's full native Agent-home backup, for the root profile only. Every route is owner-only. */
  agentBackup: {
    status: oc.route({ method: 'GET', path: '/api/agent-backup', tags, summary: 'Whether this request may back up the Agent home (`available`, else `unavailable_reason`), the host and root profile it covers, and the current or most recent backup.' }).output(AgentBackupStatusSchema),
    create: oc.route({ method: 'POST', path: '/api/agent-backup', tags, summary: 'Start `hermes backup` for the whole Agent home, every profile included, into a private server directory, and answer at once with `job.state` `running`; read the status for progress and the outcome. A previous archive is deleted first. 403 `agent_backup_unavailable` with `unavailable_reason` from a named profile, isolated profile mode or without an Agent; 409 `agent_backup_running` while one runs.' }).input(AgentBackupCreateSchema).output(AgentBackupStatusSchema),
    restoreStatus: oc.route({ method: 'GET', path: '/api/agent-backup/restore', tags, summary: 'Read the owner-only Agent-home restore capability and current action, including any recovery download.' }).output(AgentRestoreStatusSchema),
    restoreConfirm: oc.route({ method: 'POST', path: '/api/agent-backup/restore', tags, summary: 'Explicitly confirm one staged archive by id. Repeated confirmation reads the existing action without restoring again.' }).input(AgentRestoreConfirmSchema).output(AgentRestoreStatusSchema),
    discard: oc.route({ method: 'DELETE', path: '/api/agent-backup/{id}', tags, summary: 'Cancel the running backup `id` (its child is stopped and its files removed) or delete its finished archive. An unknown id changes nothing. Answers the status as it now stands.' }).input(z.object({ id: AgentBackupIdSchema })).output(AgentBackupStatusSchema),
  },
  mcp: {
    servers: oc.route({ method: 'GET', path: '/api/mcp/servers', tags }).output(McpServersSchema),
    tools: oc.route({ method: 'GET', path: '/api/mcp/tools', tags, summary: '`q` keeps tools whose name, server, or description contains it (case-insensitive); `total` counts every known tool.' }).input(z.object({ q: z.string().optional() })).output(McpToolsSchema),
    action: oc.route({ method: 'POST', path: '/api/mcp/servers/{name}', tags, summary: '`{enabled}` toggles, `{delete: true}` removes, `{url|command, ...}` adds or updates the server in config.yaml.' }).input(z.object({ name: z.string() }).catchall(Json)).output(Loose),
    toggle: oc.route({ method: 'PATCH', path: '/api/mcp/servers/{name}', tags }).input(z.object({ name: z.string(), enabled: Json.optional() })).output(z.object({ ok: z.literal(true), name: z.string(), enabled: z.boolean() })),
    update: oc.route({ method: 'PUT', path: '/api/mcp/servers/{name}', tags, }).input(z.object({ name: z.string(), config_revision: z.string().optional(), cost_policy: McpCostPatchSchema.optional(), events: z.boolean().optional(), parallel_calls: z.boolean().optional(), endpoint_revision: z.string().optional(), tools: McpToolsFilterSchema.nullable().optional() }).catchall(Json)).output(z.object({ ok: z.literal(true), server: McpServerSchema })),
    delete: oc.route({ method: 'DELETE', path: '/api/mcp/servers/{name}', tags }).input(z.object({ name: z.string() })).output(z.object({ ok: z.literal(true), deleted: z.string() })),
  },
  /**
   * TAL-818: Nous tool-gateway apps (the Agent's portal connectors). Failures carry `code`: `connectors_unavailable` (404),
   * `connectors_sign_in` / `connectors_forbidden` (403), `policy_conflict` / `connectors_org_required` / `operation_settled` /
   * `operation_refused` (409), `connector_not_found` / `connection_not_found` / `operation_not_found` (404), `policy_invalid` (400),
   * `connectors_failed` (502).
   */
  connectors: {
    available: oc.route({ method: 'GET', path: '/api/connectors/available', tags, summary: "Whether the active profile has connectors; false hides the Connectors page. Never creates an identity." }).output(z.object({ available: z.boolean() })),
    page: oc.route({ method: 'GET', path: '/api/connectors', tags, summary: 'Every catalog app with its accounts and member rules. `available: false` with no apps when the profile has no connectors.' }).output(ConnectorsPageSchema),
    dismissOffer: oc.route({ method: 'POST', path: '/api/connectors/sign-in-offer/dismiss', tags, summary: 'Acknowledge the current profile guest offer. Idempotent for the same offer; preserves native backoff.' }).input(z.object({ offer_id: z.string().min(1) })).output(ConnectorSignInOfferSchema),
    tools: oc.route({ method: 'GET', path: '/api/connectors/{connector}/tools', tags, summary: "One app's tools with their member and organization rules. `q` keeps the tools whose name contains it (case-insensitive)." }).input(z.object({ connector: z.string(), q: z.string().optional() })).output(ConnectorToolsViewSchema),
    setPolicy: oc.route({ method: 'POST', path: '/api/connectors/{connector}/policy', tags, summary: 'One member-rule change from `revision` (the page\'s `policy_revision`): `enabled` turns the app on or off, or `tool` with `tool_enabled` one of its tools. 409 `policy_conflict` when the rules changed since.' }).input(z.object({ connector: z.string(), revision: z.string().min(1), enabled: z.boolean().optional(), tool: z.string().min(1).optional(), tool_enabled: z.boolean().optional() })).output(z.object({ ok: z.literal(true), revision: z.string() })),
    connect: oc.route({ method: 'POST', path: '/api/connectors/{connector}/connect', tags, summary: "Starts the app's authorization (or rejoins an open one) and answers with its link; poll the operation until it settles." }).input(z.object({ connector: z.string(), nous_account_id: z.string().min(1).optional() })).output(ConnectorOperationViewSchema),
    removeAccount: oc.route({ method: 'DELETE', path: '/api/connectors/accounts/{connection_id}', tags, summary: 'Disconnects one account at the portal.' }).input(z.object({ connection_id: z.string().min(1) })).output(Ok),
    operation: oc.route({ method: 'GET', path: '/api/connectors/operations/{op_id}', tags, summary: "Reads the operation; with a view's `owner`, from that canonical owner's open operation." }).input(z.object({ op_id: z.string().min(1), ...ConnectorOperationOwnerFields })).output(ConnectorOperationViewSchema),
    respond: oc.route({ method: 'POST', path: '/api/connectors/operations/{op_id}', tags, summary: '`skip`, `retry` or `approve` (with `env`) one `target`, as its `actions` allow, or `continue` the card without the rest. `wake` asks the canonical owner in `owner` to look again, when the view offers `can_wake`.' }).input(z.object({ op_id: z.string().min(1), action: z.enum(['skip', 'retry', 'approve', 'continue', 'wake']), target: z.string().optional(), env: z.record(z.string(), z.string()).optional(), ...ConnectorOperationOwnerFields })).output(ConnectorOperationViewSchema),
  },
  plugins: oc.route({ method: 'GET', path: '/api/plugins', tags, summary: '`q` keeps rows whose name (or key when it has none) or description contains it, case-insensitively; `total` and `empty` describe the whole install.' }).input(z.object({ q: z.string().optional() })).output(PluginsSchema),
  pluginCatalog: oc.route({ method: 'GET', path: '/api/plugins/catalog', tags }).input(PluginCatalogQuerySchema).output(PluginCatalogSchema),
  pluginInstall: oc.route({ method: 'POST', path: '/api/plugins/install', tags, summary: 'Operator only: preview or confirm a reviewed catalog pin. Confirmation is single use and binds the profile, catalog entry, staged tree, and capability disclosure hash. Native scan and admission apply; installs disabled with no replacement, dependency approval, or Desktop UI grant. On Agent v1.0.1+, preview returns structured capability descriptions and passing grant_capabilities: true with the confirmation token grants declared supported host capabilities.' })
    .input(PluginInstallInputSchema).output(PluginInstallResultSchema),
  pluginUpdate: oc.route({ method: 'POST', path: '/api/plugins/update', tags, summary: 'Operator only: update a profile-installed Git plugin through the Agent scan transaction, or re-pin a catalog install to its reviewed pin. Holds the Agent\'s plugin update lock where it has one; a busy lock returns 409. A caution scan or a catalog pin that widens the plugin requires accept_caution plus the single-use consent_token bound to the profile, installation and what was reviewed; changed or expired consent returns 409. Dangerous always blocks. An update that moved the plugin loads it in the running gateway (TAL-3182): `restart_required` says the gateway still needs a restart for it.' })
    .input(z.object({ key: z.string().trim().min(1), accept_caution: z.boolean().default(false), consent_token: z.string().min(1).max(128).optional() }))
    .output(PluginUpdateResultSchema),
  pluginUpdateAll: oc.route({ method: 'POST', path: '/api/plugins/update-all', tags, summary: 'TAL-1914 (operator only): check the active profile\'s plugins and update each one the Agent can move unattended. Nothing changes for a `needs_review` or `skipped` row; each `updated` row says whether the gateway reloaded it, and `restart_required` whether any still needs a gateway restart (TAL-3182). 503 on an Agent before v0.23.0.' })
    .output(PluginUpdateAllResultSchema),
  pluginAutoUpdate: oc.route({ method: 'POST', path: '/api/plugins/auto-update', tags, summary: 'TAL-1914 (operator only): set `plugins.auto_apply` for the active profile through the Agent. 409 with the Agent\'s refusal on a managed config; 503 on an Agent before v0.23.0.' })
    .input(z.object({ enabled: z.boolean() })).output(PluginAutoUpdateViewSchema),
  pluginEnabled: oc.route({ method: 'POST', path: '/api/plugins/enabled', tags, summary: 'TAL-2133 (operator only): turn a plugin on or off for the active profile through the Agent\'s own writer, which resolves `key` to the canonical one it returns. Enabling loads the plugin now; disabling is config-only, so `restart_required` is true until the gateway restarts. 409 with the Agent\'s refusal (unknown plugin, refused admission); 403 on a managed install; 503 on an Agent before v0.22.7.' })
    .input(z.object({ key: z.string().min(1), enabled: z.boolean() })).output(z.object({ key: z.string(), enabled: z.boolean(), restart_required: z.boolean() })),
  pluginSettings: oc.route({ method: 'POST', path: '/api/plugins/settings', tags, summary: 'TAL-806 (operator only): save a plugin\'s manifest-declared settings. `values` holds non-secret fields as the form entered them (numbers and JSON as text); the server checks each against the field list, writes the changed ones to `plugins.entries.<key>.settings`, and writes `secrets` to the profile `.env` under each field\'s `env` name (an empty one removes it). Secrets are written first; when a later write is refused, the ones already written are restored. 400 for an undeclared key, a bad value or a `locked` secret; 409 when the manifest changed; 503 when the Agent sidecar stopped before confirming (secrets stay written); 403 on a managed install, 404 for an unknown plugin. After persistence, runtime_application separately reports applied, restart_required, or unknown; runtime reconnect failures never roll saved secrets back.' })
    .input(z.object({ key: z.string().min(1), values: z.record(z.string(), Json).optional(), secrets: z.record(z.string(), z.string()).optional() }))
    .output(z.object({ ok: z.literal(true), key: z.string(), written: z.array(z.string()), settings: z.array(PluginSettingViewSchema), runtime_application: PluginRuntimeApplicationSchema })),
  pluginIdleTask: oc.route({ method: 'POST', path: '/api/plugins/idle-task', tags, summary: 'TAL-2664 (operator only): pause or resume one plugin idle task of the active profile through the Agent, which finds it by plugin `key` and `task` name in its own enumeration; answers with the task as read back. Runs nothing. 404 for a task not seeded in this profile, 409 when the Agent did not keep the new value, 503 on an Agent before v0.23.2.' })
    .input(z.object({ key: z.string().min(1), task: z.string().min(1), paused: z.boolean() })).output(PluginIdleTaskViewSchema),
  pluginOAuthRedirect: oc.route({ method: 'POST', path: '/api/plugins/oauth/redirect', tags, summary: 'TAL-1276 (operator only): finish a plugin client\'s browser sign-in with `url`, the address the browser showed after the approval, when that address does not open on the Agent\'s machine. 400 `oauth_redirect_invalid` unless it is the flow\'s `redirect_uri` on 127.0.0.1 with the flow\'s `state`; 404 for an unknown flow, 409 `oauth_flow_ended` once it ended. Poll the flow afterwards.' })
    .input(z.object({ flow_id: z.string().min(1), url: z.string().min(1) })).output(OnboardingOAuthSchema),
  pluginOAuthLogout: oc.route({ method: 'POST', path: '/api/plugins/oauth/logout', tags, summary: 'TAL-1276 (operator only): sign out of a plugin-declared OAuth client (`hermes auth logout <key>:<id>`). `removed` is false when no grant was stored.' })
    .input(z.object({ key: z.string().min(1), id: z.string().min(1) })).output(z.object({ ok: z.literal(true), removed: z.boolean() })),
  updates: {
    check: oc.route({ method: 'GET', path: '/api/updates/check', tags, summary: 'Cached status; `POST` runs the check. Git source installs can update from completed releases (stable) or origin/main (experimental); direct global npm installs can update to completed stable npm releases.' }).output(UpdatesCheckSchema),
    checkNow: oc.route({ method: 'POST', path: '/api/updates/check', tags }).input(z.object({ force: Json.optional(), channel: z.string().nullable().optional(), agent_channel: AgentOptions.agent_channel })).output(UpdatesCheckSchema),
    apply: oc.route({ method: 'POST', path: '/api/updates/apply', tags }).input(Target).output(UpdateApplySchema),
    force: oc.route({ method: 'POST', path: '/api/updates/force', tags }).input(Target).output(UpdateApplySchema),
    clearLock: oc.route({ method: 'POST', path: '/api/updates/clear_lock', tags }).input(Target).output(UpdateApplySchema),
    summary: oc.route({ method: 'POST', path: '/api/updates/summary', tags }).input(z.strictObject({ target: z.enum(['webui', 'agent']) })).output(UpdatesSummarySchema),
  },
  updateNotifications: {
    list: oc.route({ method: 'GET', path: '/api/update-notifications', tags, summary: 'Server-owned notification history for the authenticated owner and active profile. A Web tab passes its tab_id and loaded_build so the server compares that build and keeps its tab-scoped refresh notice. Clients with task history support opt in to per-execution completion notices.' }).input(z.object({ tab_id: TabIdSchema.optional(), loaded_build: FrontendBuildIdSchema.optional(), cron_completions: z.literal('1').optional() })).output(UpdateNotificationsSchema),
    read: oc.route({ method: 'POST', path: '/api/update-notifications/{id}/read', tags }).input(z.object({ id: z.uuid(), read: z.literal(true), tab_id: TabIdSchema.optional() })).output(UpdateNotificationSchema),
    dismiss: oc.route({ method: 'POST', path: '/api/update-notifications/{id}/dismiss', tags }).input(z.object({ id: z.uuid(), dismiss: z.literal(true), tab_id: TabIdSchema.optional() })).output(z.object({ ok: z.literal(true) })),
    clear: oc.route({ method: 'POST', path: '/api/update-notifications/clear', tags }).input(z.object({ clear: z.literal(true), tab_id: TabIdSchema.optional(), loaded_build: FrontendBuildIdSchema.optional(), cron_completions: z.literal('1').optional() })).output(UpdateNotificationsSchema),
    cancel: oc.route({ method: 'POST', path: '/api/update-notifications/{id}/cancel', tags }).input(z.object({ id: z.uuid(), cancel: z.literal(true) })).output(UpdateNotificationSchema),
    action: oc.route({ method: 'POST', path: '/api/update-notifications/{id}/actions/{action_id}', tags }).input(z.object({ id: z.uuid(), action_id: z.string().min(1).max(64), perform: z.literal(true), tab_id: TabIdSchema.optional() })).output(UpdateNotificationSchema),
  },
  /** TAL-2380: take over or hand back the active profile's Bot Screen through an open viewer (`SCREEN_STREAM_PATH`); answers the screen as it now stands. */
  screen: {
    view: oc.route({ method: 'GET', path: '/api/screen/view', tags, summary: 'The screen as an open viewer sees it now, read afresh: `control` is `you` only while that viewer holds it. A client whose take-over or hand-back outcome is unknown reads this before keeping or rolling back. 404 when that viewer is not open.' }).input(z.object({ view_id: ScreenViewIdSchema })).output(ScreenViewSchema),
    lease: oc.route({ method: 'POST', path: '/api/screen/lease', tags, summary: 'Take over (`acquire`) or hand back (`release`) the screen an open viewer watches. 404 when that viewer is not open.' }).input(ScreenLeaseInputSchema).output(ScreenViewSchema),
  },
  transcribeCapability: oc.route({ method: 'GET', path: '/api/transcribe/capability', tags }).output(TranscribeCapabilitySchema),
  speech: {
    prepare: oc.route({ method: 'POST', path: '/api/speech/prepare', tags, summary: 'TAL-906: the read-aloud script for `text` (the Agent\'s `prepare_spoken_text`): Markdown, reasoning blocks, filenames, paths, UUIDs, hashes, and URLs are dropped, at most 4000 characters. `/api/tts` speaks the same script. The text as written, trimmed, when the Agent cannot prepare it.' })
      .input(z.object({ text: z.string().max(100_000) })).output(SpeechPrepareSchema),
    voice: oc.route({ method: 'GET', path: '/api/speech/voice', tags, summary: 'TAL-2854: the profile\'s speaking voice: its engine, whether that engine\'s key is set (never the key), and the ElevenLabs voice and model.' }).output(SpeechVoiceSchema),
    setVoice: oc.route({ method: 'POST', path: '/api/speech/voice', tags, summary: 'TAL-2854: change the profile\'s engine (`tts.provider`), ElevenLabs voice or model in the Agent config. 400 for an engine the profile cannot use or a model it does not offer; 409 (`voice_unsupported`) for a voice or model on another engine.' })
      .input(SpeechVoiceSetSchema).output(SpeechVoiceSchema),
    setKey: oc.route({ method: 'POST', path: '/api/speech/voice/key', tags, summary: 'TAL-2854: save (`api_key`) or remove (`null`) the current engine\'s API key in the profile `.env`; the key is never returned. Owner only. 409 (`key_unsupported`) when the engine takes no key.' })
      .input(z.object({ api_key: z.string().max(512).nullable() })).output(SpeechVoiceSchema),
    voices: oc.route({ method: 'GET', path: '/api/speech/voices', tags, summary: 'TAL-2854: one page of ElevenLabs voices (`account` or the public `library`) through the Agent. 409 `voice_search_unconfigured` unless ElevenLabs speaks with a key, `voice_search_unavailable` on an Agent without voice search; 502 when ElevenLabs refuses.' })
      .input(SpeechVoicesQuerySchema).output(SpeechVoicesSchema),
  },
  /** TAL-3243: the image and video generation model of the active profile. */
  mediaModels: {
    list: oc.route({ method: 'GET', path: '/api/media-models', tags, summary: 'TAL-3243: the active image and video generation providers\' models (name, price, clip lengths, end frame, camera and reference support) and the one each generates with. `q` and `takes` narrow each kind\'s `models`. A kind is null when the profile has no active provider for it.' }).input(MediaModelsQuerySchema).output(MediaModelsSchema),
    set: oc.route({ method: 'POST', path: '/api/media-models', tags, summary: 'TAL-3243: Owner only. Generate `kind` with `model` (`image_gen.model` / `video_gen.model` in the active profile\'s config). 400 for a model the provider does not list; 409 (`media_provider_unavailable`) when no provider of that kind is active, or (`profile_changed`) when `profile` is no longer the active profile.', spec: profileChangedSpec })
      .input(MediaModelSetSchema).output(MediaModelsSchema),
  },
  transcribeWarm: oc.route({ method: 'POST', path: '/api/transcribe/warm', tags, summary: 'Start loading the profile\'s speech-to-text engine in the background and answer at once (TAL-916). Send when a recording starts and the capability has warm_supported.' }).output(z.object({ ok: z.literal(true) })),
  /** TAL-1514: the reviewed native Meshy plugin, for the active profile. Nothing here generates or spends credits. */
  meshy: {
    overview: oc.route({ method: 'GET', path: '/api/meshy/overview', tags, summary: 'Meshy gallery for the active profile (TAL-1514).' }).output(MeshyOverviewSchema),
    card: oc.route({ method: 'GET', path: '/api/meshy/card', tags, summary: 'Resolve a model media ref found in its session assistant text.' }).input(MeshyCardQuerySchema).output(MeshyCardSchema),
    task: oc.route({ method: 'GET', path: '/api/meshy/task', tags, summary: 'One Meshy task snapshot; poll until terminal.' }).input(MeshyTaskQuerySchema).output(MeshyTaskResultSchema),
    details: oc.route({ method: 'GET', path: '/api/meshy/details', tags, summary: 'Formats, follow-up drafts and provenance of a task.' }).input(MeshyDetailsQuerySchema).output(MeshyDetailsSchema),
    save: oc.route({ method: 'POST', path: '/api/meshy/save', tags, summary: 'Explicitly download one existing format. Never overwrites.' }).input(MeshySaveInputSchema).output(MeshySaveResultSchema),
    saveImages: oc.route({ method: 'POST', path: '/api/meshy/save-images', tags, summary: 'Explicitly download an image set; reports partial sets.' }).input(MeshySaveImagesInputSchema).output(MeshySaveResultSchema),
  },
  clientEvents: oc.route({ method: 'POST', path: '/api/client-events/log', tags, summary: 'Bounded browser diagnostics; only whitelisted scalar fields are logged.' }).input(Loose).output(z.object({ ok: z.literal(true), event: z.string().nullable() })),
}
