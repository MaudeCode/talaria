import { DelegationWriteSchema } from '../delegation.js'
import { EnvKeyDeleteInputSchema, EnvKeyDeleteResultSchema, EnvKeyMutationResultSchema, EnvKeySetInputSchema, EnvKeysListInputSchema, EnvKeysListSchema } from '../env-keys.js'
import { FallbackCheckSchema } from '../fallback-check.js'
import { AGENT_IMPORT_EXPORT_MAX_CHARS, AgentImportSourceSchema, AgentImportResultSchema } from '../agent-imports.js'
import { oc } from '@orpc/contract'
import { z } from 'zod'
import { PROFILE_DESCRIPTION_MAX, PROFILE_DISPLAY_NAME_MAX } from '../sidecar-shared.js'
import { KanbanPinnedBoardsSchema, SettingsSchema, SidebarSourceDisplayModeSchema, XSearchProviderSchema, ReasoningStatusSchema, PersonalitiesSchema, ModelsSchema, ModelsLiveSchema, SettingsModelPickerSchema, SettingsModelPickerQuerySchema, HiddenModelsSchema, ModelFavoriteSchema, ModelFavoritesSchema, MODEL_FAVORITES_MAX, ProvidersSchema, ProfileSchema, ProfileCreateResultSchema, ProfilesSchema, ActiveProfileSchema, ProfileSwitchSchema, AuxiliaryModelsSchema, ProviderQuotaSchema, ProviderQuotasSchema, ProviderCostHistorySchema, ResetCreditsSchema, ResetCreditRedemptionSchema, OnboardingStatusSchema, OnboardingProbeSchema, OnboardingOAuthSchema } from '../views.js'

/** Settings, profiles, models, providers, reasoning, personalities, and onboarding. */

const Json = z.unknown()
const Loose = z.record(z.string(), z.unknown())
const tags = ['settings']

export const ErrorSchema = z.object({ error: z.string() })

/** Mirror of `contracts/fixtures/feedback-attachment-limits.json`, which Relay enforces; a contract test keeps them equal. */
export const FEEDBACK_ATTACHMENT_LIMITS = {
  maxAttachments: 5,
  maxVideosPerReport: 1,
  maxVideoSeconds: 120,
  types: {
    'image/png': { kind: 'image', maxBytes: 10_000_000 },
    'image/jpeg': { kind: 'image', maxBytes: 10_000_000 },
    'image/heic': { kind: 'image', maxBytes: 10_000_000 },
    'image/webp': { kind: 'image', maxBytes: 10_000_000 },
    'video/mp4': { kind: 'video', maxBytes: 20_000_000 },
    'video/quicktime': { kind: 'video', maxBytes: 20_000_000 },
    'video/webm': { kind: 'video', maxBytes: 20_000_000 },
  },
  tierKinds: { verified: ['image', 'video'], unverified: [] },
} as const satisfies { maxAttachments: number; maxVideosPerReport: number; maxVideoSeconds: number; types: Record<string, { kind: 'image' | 'video'; maxBytes: number }>; tierKinds: Record<'verified' | 'unverified', readonly ('image' | 'video')[]> }
export type FeedbackAttachmentType = keyof typeof FEEDBACK_ATTACHMENT_LIMITS.types
export const FeedbackAttachmentTypeSchema = z.enum(Object.keys(FEEDBACK_ATTACHMENT_LIMITS.types) as [FeedbackAttachmentType, ...FeedbackAttachmentType[]])

const feedbackText = (max: number) => z.string().max(max).regex(/\S/, 'Must not be blank')
export const FEEDBACK_DIAGNOSTIC_REPORT_BYTES = 2 * 1024 * 1024
const FeedbackDiagnosticReportsSchema = z.array(z.strictObject({
  kind: z.enum(['crash', 'hang', 'cpuException', 'diskWrite']),
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  build: feedbackText(64),
  frames: z.array(z.string()),
})).max(10)
  .refine((reports) => new TextEncoder().encode(JSON.stringify(reports)).byteLength <= FEEDBACK_DIAGNOSTIC_REPORT_BYTES, 'Diagnostic reports exceed 2 MiB')
  .describe('Projected MetricKit summaries, up to 10 entries and 2 MiB of UTF-8 JSON in total.')

export const FeedbackSubmitSchema = z.strictObject({
  requestId: z.uuid(), kind: z.enum(['bug', 'feature', 'other']),
  title: z.string().max(120).optional().describe('Optional title. When omitted or blank, the server uses the first non-blank line of body, limited to 120 UTF-16 code units.'), body: feedbackText(8000),
  includeDiagnostics: z.boolean(),
  client: z.strictObject({ platform: z.enum(['web', 'ios']), appVersion: feedbackText(64).optional(), osVersion: feedbackText(64).optional(), deviceModel: feedbackText(64).optional(), diagnosticReports: FeedbackDiagnosticReportsSchema.optional() }),
  // Staging issues lowercase IDs and the App re-encodes them in uppercase; one form here means claiming, retry fingerprints and the repeat check agree.
  attachmentIds: z.array(z.uuid().toLowerCase()).min(1).max(FEEDBACK_ATTACHMENT_LIMITS.maxAttachments).refine((ids) => new Set(ids).size === ids.length, 'Must not repeat').optional(),
})
export const FeedbackDiagnosticsSchema = z.object({ text: z.string().max(16384), bytes: z.number().int().min(0).max(16384) })
/** What this server lets its clients attach; `enabled` is false unless this server is a registered (signed) Relay publisher. */
export const FeedbackOptionsSchema = z.object({
  diagnosticReportsSupported: z.boolean().optional().describe('Whether this server accepts client.diagnosticReports on feedback submission.'),
  attachments: z.object({
    enabled: z.boolean(), videoAllowed: z.boolean(),
    maxCount: z.number().int().nonnegative(), maxVideoCount: z.number().int().nonnegative(), maxImageBytes: z.number().int().nonnegative(), maxVideoBytes: z.number().int().nonnegative(), maxVideoSeconds: z.number().int().nonnegative(),
    acceptedTypes: z.array(FeedbackAttachmentTypeSchema),
  }),
})
/** One staged file from `POST /api/feedback/attachments`, referenced by `attachmentIds` within an hour. */
export const FeedbackAttachmentStagedSchema = z.object({ attachmentId: z.uuid(), contentType: FeedbackAttachmentTypeSchema, bytes: z.number().int().positive() })
export const FeedbackAttachmentResultSchema = z.object({ attachmentId: z.uuid(), status: z.enum(['sent', 'refused']), reason: z.enum(['tier', 'quota', 'disabled', 'invalid', 'expired']).optional() })
export const FeedbackResultSchema = z.object({ status: z.literal('sent'), reportId: z.string().min(1), attachments: z.array(FeedbackAttachmentResultSchema).max(FEEDBACK_ATTACHMENT_LIMITS.maxAttachments) })
export const FeedbackErrorSchema = z.discriminatedUnion('error', [
  ErrorSchema.extend({ error: z.literal('rate_limited'), retryAfterSeconds: z.number().int().nonnegative() }),
  ErrorSchema.extend({ error: z.enum(['feedback_unavailable', 'relay_unreachable', 'invalid']) }),
])

/** TAL-2845: the state each server-owned Settings root row shows at its trailing edge. */
export const SettingsOverviewSchema = z.object({
  default_model_label: z.string().nullable().describe("The active profile's default model as the model picker names it; null when none is set."),
  providers_configured: z.number().int().nonnegative().nullable().describe('How many providers the active profile has configured, as `/api/providers` groups them; null when the provider list cannot be read.'),
  tools_enabled: z.number().int().nonnegative().nullable().describe("How many available toolsets the active profile's new chats start with, as `/api/toolsets/defaults` selects them; null when the Agent cannot list them."),
  shows_tools: z.boolean().describe('TAL-3050: whether the Settings root shows the Tools row (true when the active profile exposes `agent_approvals` or at least one `available`/`not_available` toolset from `/api/toolsets/defaults`).'),
  update_pending: z.boolean().describe("Whether the last update check found a Web or Agent update this server can install. Reads the cached check and never starts one; false while update checks are off."),
})

export const ReasoningUnsupportedSchema = ErrorSchema.extend({ code: z.enum(['reasoning_unsupported', 'speed_unsupported']) })

const AdvancedBody = z.object({ advanced: Loose.nullable().optional() })

export const settingsContract = {
  feedback: {
    diagnostics: oc.route({ method: 'GET', path: '/api/feedback/diagnostics', tags, summary: 'Preview the redacted diagnostics attached to feedback.' }).output(FeedbackDiagnosticsSchema),
    options: oc.route({ method: 'GET', path: '/api/feedback/options', tags, summary: 'Attachment limits for this server: attachments are enabled only for a registered Relay publisher.' }).output(FeedbackOptionsSchema),
    submit: oc.route({ method: 'POST', path: '/api/feedback/submit', tags, summary: 'Forward feedback and its staged attachments to Relay; `attachments` reports each one as sent or refused with a reason. Reuse requestId after an unknown outcome. Errors: rate_limited with retryAfterSeconds (429), feedback_unavailable (503), relay_unreachable (502), invalid (400, including unknown, expired or another member\'s attachmentIds).' }).input(FeedbackSubmitSchema).output(FeedbackResultSchema),
  },
  settings: {
    get: oc.route({ method: 'GET', path: '/api/settings', tags, summary: 'Server settings plus auth-state, max_tokens, and version badges.' }).output(SettingsSchema),
    save: oc.route({ method: 'POST', path: '/api/settings', tags, summary: 'Save settings; `_set_password`, `_clear_password`, `_passwordless`, `_current_password`, and `max_tokens` are handled specially.' }).input(z.object({ kanban_pinned_boards: KanbanPinnedBoardsSchema.optional(), sidebar_source_display: z.record(z.string(), SidebarSourceDisplayModeSchema).optional(), x_search_provider: XSearchProviderSchema.optional() }).catchall(Json)).output(SettingsSchema),
    overview: oc.route({ method: 'GET', path: '/api/settings/overview', tags, summary: 'TAL-2845: the Settings root rows\' state for the active profile: default model, configured providers, enabled toolsets and a pending update.' }).output(SettingsOverviewSchema),
    linkCheck: oc.route({ method: 'POST', path: '/api/settings/link-check', tags, summary: 'Whether a clicked chat link opens without the confirmation dialog (only absolute HTTP(S) URLs, when `confirm_external_links` is off or the exact hostname is in `trusted_link_hosts`), and the hostname that dialog names (null when the URL has none).' }).input(z.object({ url: z.string().max(16384) })).output(z.object({ opens_directly: z.boolean(), host: z.string().nullable() })),
  },
  profileImport: {
    discover: oc.route({ method: 'GET', path: '/api/profile/import', tags, summary: 'Owner only: permitted local agent sources, the input each needs and reviewed importer availability.' }).output(AgentImportResultSchema),
    preview: oc.route({ method: 'POST', path: '/api/profile/import/preview', tags, summary: 'Owner only: preview with no source or profile writes. Consent binds the active profile, reviewed plugin and source/target snapshots.' }).input(z.strictObject({ agent: AgentImportSourceSchema, export_text: z.string().min(1).max(AGENT_IMPORT_EXPORT_MAX_CHARS).optional() }).refine((value) => (value.agent === 'grok-bot') === (value.export_text !== undefined), 'export_text is required for grok-bot and refused otherwise')).output(AgentImportResultSchema),
    result: oc.route({ method: 'GET', path: '/api/profile/import/result', tags, summary: 'Owner only: read back a consumed import. Never runs the importer.' }).input(z.strictObject({ receipt: z.string().min(1).max(128) })).output(AgentImportResultSchema),
    apply: oc.route({ method: 'POST', path: '/api/profile/import/apply', tags, summary: 'Owner only: consume preview consent once, or reconcile its recorded outcome. Never replays an unknown import.' }).input(z.strictObject({ receipt: z.string().min(1).max(128) })).output(AgentImportResultSchema),
  },
  profiles: {
    list: oc.route({ method: 'GET', path: '/api/profiles', tags }).output(ProfilesSchema),
    active: oc.route({ method: 'GET', path: '/api/profile/active', tags }).output(ActiveProfileSchema),
    switch: oc.route({ method: 'POST', path: '/api/profile/switch', tags, summary: 'Per-client switch: sets the profile cookie; never mutates the process-wide profile.' }).input(z.object({ name: z.string().optional(), profile: z.string().optional() })).output(ProfileSwitchSchema),
    create: oc.route({ method: 'POST', path: '/api/profile/create', tags }).input(z.object({ name: z.string().optional(), clone_from: z.string().nullable().optional(), clone_config: Json.optional(), base_url: z.string().nullable().optional(), api_key: z.string().nullable().optional(), default_model: z.string().nullable().optional(), model_provider: z.string().nullable().optional(), inherit_credentials: z.boolean().optional().describe('TAL-2656: share the main profile\'s API keys, logins and model with the new profile (default false).') })).output(ProfileCreateResultSchema),
    delete: oc.route({ method: 'POST', path: '/api/profile/delete', tags }).input(z.object({ name: z.string().optional(), profile: z.string().optional() })).output(z.object({ ok: z.literal(true), name: z.string() })),
    update: oc.route({ method: 'POST', path: '/api/profile/update', tags, summary: `TAL-2093, owner only: write a profile's own \`display_name\` (empty clears it) and \`description\` to its profile.yaml; omitted fields stay. Each is trimmed and must be one printable line of at most ${PROFILE_DISPLAY_NAME_MAX} and ${PROFILE_DESCRIPTION_MAX} characters. Errors: invalid (400, including a name resolving outside the profiles directory), forbidden (403, also in isolated profile mode), not_found (404, including a deleted profile), conflict (409 while the profile is being deleted).` }).input(z.object({ name: z.string(), display_name: z.string().optional(), description: z.string().optional() })).output(z.object({ ok: z.literal(true), profile: ProfileSchema })),
  },
  models: {
    picker: oc.route({ method: 'GET', path: '/api/models/picker', tags, summary: 'TAL-2193: profile-owned Settings model picker with provider, favorites, search and hidden-model filtering. The complete provider menu survives filtering.' }).input(SettingsModelPickerQuerySchema).output(SettingsModelPickerSchema),
    hidden: oc.route({ method: 'POST', path: '/api/models/hidden', tags, summary: 'TAL-2193: hide or restore one provider/model pair for this profile without changing its model selection or favorites.' }).input(ModelFavoriteSchema.extend({ hidden: z.boolean(), profile: z.string().optional() })).output(z.object({ ok: z.literal(true), hidden_models: HiddenModelsSchema })),
    delegation: oc.route({ method: 'POST', path: '/api/model/auxiliary/delegation', tags, summary: 'Persist a native delegation backend or replace one complete named route block.' }).input(DelegationWriteSchema).output(AuxiliaryModelsSchema),
    list: oc.route({ method: 'GET', path: '/api/models', tags, description: 'TAL-2481: with `q`, the catalog searched by it: each group\'s rows (and sections) whose label, id or provider label holds it, groups with none left out, and `offer_custom_id`.' }).input(z.object({ freshness: z.string().optional(), q: z.string().max(500).optional() })).output(ModelsSchema.extend({ offer_custom_id: z.boolean().optional().describe('With `q`: offer the trimmed query as a custom model id, because no catalog id is exactly it. Absent without `q`.') })),
    live: oc.route({ method: 'GET', path: '/api/models/live', tags }).input(z.object({ provider: z.string().optional() })).output(ModelsLiveSchema),
    refresh: oc.route({ method: 'POST', path: '/api/models/refresh', tags, summary: "Evict the live model cache for one provider (or all when omitted) and answer the rebuilt catalog; a named provider is re-read past the Agent's own catalog cache." }).input(z.object({ provider: z.string().optional() })).output(z.object({ ok: z.literal(true), provider: z.string().nullable(), models: ModelsSchema })),
    favorite: oc.route({ method: 'POST', path: '/api/models/favorite', tags, summary: "TAL-1857: star (`favorite: true`) or unstar one model for the request's profile and answer its favorites. A new star goes last; starring a starred model keeps its place. Refused with 400 past the profile's limit." }).input(ModelFavoriteSchema.extend({ favorite: z.boolean(), profile: z.string().optional() })).output(z.object({ ok: z.literal(true), favorites: z.array(ModelFavoriteSchema) })),
    importFavorites: oc.route({ method: 'POST', path: '/api/models/favorites/import', tags, summary: "TAL-1857: one-time import of a client's device favorites. Writes `favorites` (deduplicated, in order) only while the profile has never saved favorites; otherwise `imported` is false and nothing changes." }).input(z.object({ favorites: z.array(ModelFavoriteSchema).max(MODEL_FAVORITES_MAX), profile: z.string().optional() })).output(z.object({ ok: z.literal(true), imported: z.boolean(), favorites: ModelFavoritesSchema.unwrap() })),
    auxiliary: oc.route({ method: 'GET', path: '/api/model/auxiliary', tags }).output(AuxiliaryModelsSchema),
    fallback: oc.route({ method: 'GET', path: '/api/model/fallback', tags, summary: "TAL-2655: the active profile's fallback models in chain order, each with the Agent's static readiness verdict. Sends no inference request, moves no credential pool and installs no plugin." }).output(FallbackCheckSchema),
    set: oc.route({ method: 'POST', path: '/api/model/set', tags, summary: 'scope=main sets config.yaml model.default; scope=auxiliary assigns one task slot (`__reset__` clears all) and answers the refreshed auxiliary state. An auxiliary `model` may be a `/api/models` entry id; provider `auto` with an empty model clears the override. TAL-1285: an auxiliary write without `model` and `provider` changes only `reasoning_effort` and keeps the route.' }).input(AdvancedBody.extend({ scope: z.string().optional(), task: z.string().optional(), provider: z.string().optional(), model: z.string().optional(),
      reasoning_effort: z.string().nullable().optional().describe("TAL-1285, auxiliary only: one of the task's `reasoning.options` to save, or null/'' to clear the override. Omitted, a route change keeps the saved effort when the new route supports it and clears it otherwise. An effort outside the resulting route's options is rejected and nothing is written."),
      session_id: z.string().optional(), model_provider: z.string().nullable().optional(), explicit: z.boolean().optional() })).output(z.looseObject({ ok: z.boolean().optional(), session: Json.optional(), error: z.string().optional(), auxiliary: AuxiliaryModelsSchema.optional() })),
    setDefault: oc.route({ method: 'POST', path: '/api/default-model', tags }).input(AdvancedBody.extend({ model: z.string().optional(), provider: z.string().nullable().optional() })).output(z.object({ ok: z.literal(true), model: z.string(), provider: z.string().nullable() })),
  },
  providers: {
    list: oc.route({ method: 'GET', path: '/api/providers', tags, summary: '`q` keeps rows whose display name (or id when it has none) contains it, case-insensitively; `groups` lists the kept rows.' }).input(z.object({ q: z.string().optional() })).output(ProvidersSchema),
    setKey: oc.route({ method: 'POST', path: '/api/providers', tags, summary: 'Write (or clear when api_key is empty) a provider API key in the profile .env.' }).input(z.object({ provider: z.string().optional(), api_key: z.string().nullable().optional() })).output(z.object({ ok: z.literal(true), provider: z.string(), display_name: z.string(), action: z.string() })),
    delete: oc.route({ method: 'POST', path: '/api/providers/delete', tags }).input(z.object({ provider: z.string().optional() })).output(z.object({ ok: z.literal(true), provider: z.string(), display_name: z.string(), action: z.string() })),
    selfHosted: oc.route({ method: 'POST', path: '/api/providers/self-hosted', tags, summary: 'Save an Ollama or LM Studio endpoint (optional key) and make `model` the default; an endpoint whose `/models` does not answer is refused with 400 and nothing is saved.' }).input(Loose).output(Loose),
    quota: oc.route({ method: 'GET', path: '/api/provider/quota', tags }).input(z.object({ provider: z.string().optional(), refresh: z.string().optional() })).output(ProviderQuotaSchema),
    quotas: oc.route({ method: 'GET', path: '/api/provider/quotas', tags }).input(z.object({ source: z.string().optional(), refresh: z.string().optional(), provider: z.string().optional().describe('TAL-2151: the chat\'s provider id; the read then carries `composer`.') })).output(ProviderQuotasSchema),
    resetCredits: oc.route({ method: 'GET', path: '/api/provider/quotas/reset-credits', tags, summary: 'TAL-2681: the banked usage-limit resets of one quota source whose row has `reset_credits`. A read; it never redeems.' }).input(z.object({ source: z.string().min(1) })).output(ResetCreditsSchema),
    redeemResetCredit: oc.route({ method: 'POST', path: '/api/provider/quotas/reset-credits/redeem', tags, summary: "TAL-2681: spend exactly `credit_id` of the source's account, then reread its usage and grants. Reuse `request_id` to retry an attempt whose outcome was lost; a new attempt takes a new one. Unknown source: 404." }).input(z.object({ source: z.string().min(1), credit_id: z.string().min(1).max(256), request_id: z.string().min(8).max(128) })).output(ResetCreditRedemptionSchema),
    costHistory: oc.route({ method: 'GET', path: '/api/provider/cost-history', tags }).input(z.object({ provider: z.string().optional(), days: z.string().optional() })).output(ProviderCostHistorySchema),
  },
  envKeys: {
    list: oc.route({ method: 'GET', path: '/api/env-keys', tags, summary: 'TAL-2660: profile-scoped environment keys in ordered sections with masked display values and edit/removal eligibility; excludes channel-managed, operator-owned and writer-denylisted keys, and never returns plaintext secrets.' }).input(EnvKeysListInputSchema).output(EnvKeysListSchema),
    set: oc.route({ method: 'POST', path: '/api/env-keys', tags, summary: 'TAL-2660, owner only: set or replace a permitted environment key in the target profile .env through the shared locked writer and Agent credential lifecycle; rejects invalid names, display-mask sentinels, managed installs and restricted keys.' }).input(EnvKeySetInputSchema).output(EnvKeyMutationResultSchema),
    delete: oc.route({ method: 'POST', path: '/api/env-keys/delete', tags, summary: 'TAL-2660, owner only: remove a permitted environment key from the target profile .env and Agent credential stores; idempotent when already absent.' }).input(EnvKeyDeleteInputSchema).output(EnvKeyDeleteResultSchema),
  },
  reasoning: {
    get: oc.route({ method: 'GET', path: '/api/reasoning', tags, summary: "TAL-1647: with session_id, that chat's own effort coerced for its turn model and provider; another profile's chat is 404. A chat Web keeps no record of (a native chat), or no session_id, reads the profile default for model/provider/base_url." }).input(z.object({ auxiliary_task: z.string().trim().min(1).optional().describe('Read-only task capability preview for model/provider; incompatible with session_id. Omit model/provider to inspect the current route; an empty model with provider auto previews inheritance.'), session_id: z.string().trim().min(1).optional(), model: z.string().optional(), provider: z.string().optional(), base_url: z.string().optional() })).output(ReasoningStatusSchema),
    set: oc.route({ method: 'POST', path: '/api/reasoning', tags, summary: "Body is `{display: show|hide}` or `{effort, session_id?, model?, provider?, base_url?}`. TAL-1647: an effort with session_id is that chat's alone (`''` is the provider default) and answers its status as GET does; the profile default is unchanged. Read-only/native targets return 409 reasoning_unsupported and missing ones 404, without writes. Omit session_id only for explicit profile settings. TAL-1423: `{service_tier, session_id}` sets that chat's speed alone, one of its `supported_speed_tiers` (else 409 speed_unsupported, nothing written; 503 when the Agent cannot say), and answers its status; the profile's `model.service_tier` is never written here." }).input(z.object({ display: Json.optional(), effort: Json.optional(), service_tier: z.enum(['default', 'priority', 'ultrafast']).optional(), session_id: z.string().trim().min(1).optional(), model: z.string().nullable().optional(), provider: z.string().nullable().optional(), base_url: z.string().nullable().optional() })).output(ReasoningStatusSchema),
  },
  personalities: {
    list: oc.route({ method: 'GET', path: '/api/personalities', tags }).output(PersonalitiesSchema),
    set: oc.route({ method: 'POST', path: '/api/personality/set', tags }).input(z.object({ session_id: z.string().optional(), name: z.string().optional() })).output(z.object({ ok: z.literal(true), personality: z.string().nullable(), prompt: z.string() })),
  },
  onboarding: {
    status: oc.route({ method: 'GET', path: '/api/onboarding/status', tags }).output(OnboardingStatusSchema),
    setup: oc.route({ method: 'POST', path: '/api/onboarding/setup', tags }).input(Loose).output(z.looseObject({ ok: z.boolean().optional(), error: z.string().optional(), status: Json.optional() })),
    complete: oc.route({ method: 'POST', path: '/api/onboarding/complete', tags }).input(Loose.optional()).output(OnboardingStatusSchema),
    probe: oc.route({ method: 'POST', path: '/api/onboarding/probe', tags }).input(z.object({ provider: z.string().optional(), base_url: z.string().optional(), api_key: z.string().nullable().optional() })).output(OnboardingProbeSchema),
    oauthStart: oc.route({ method: 'POST', path: '/api/onboarding/oauth/start', tags, summary: "Start a device-code sign-in for a provider whose onboarding entry has `oauth_flow: 'device_code'`, or (TAL-1276, operator only) the browser sign-in of a plugin OAuth client with provider `plugin:<key>:<id>`." }).input(z.looseObject({ provider: z.string().optional() })).output(OnboardingOAuthSchema),
    oauthCancel: oc.route({ method: 'POST', path: '/api/onboarding/oauth/cancel', tags, summary: 'Cancel a pending device-code sign-in; nothing is saved after it.' }).input(z.looseObject({ flow_id: z.string().optional() })).output(OnboardingOAuthSchema),
    oauthPoll: oc.route({ method: 'GET', path: '/api/onboarding/oauth/poll', tags, summary: 'Report a device-code sign-in; `approved` means the Agent saved the credential.' }).input(z.object({ flow_id: z.string().optional() })).output(OnboardingOAuthSchema),
  },
}
