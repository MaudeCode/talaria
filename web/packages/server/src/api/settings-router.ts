/** Settings, profiles, models, providers, reasoning, personalities, onboarding (Python `api/routes.py` handlers of the same paths). */
import { feedbackDiagnostics, feedbackOptions, submitFeedback } from '../feedback.js'
import { dashboardScope } from '../tools/dashboard-plugins.js'
import { implement } from '@orpc/server'
import { RuntimeCredentialError, writeRuntimeCredential } from '../providers/runtime-env.js'
import { QuotaChipWindowSchema, normalizeAgentChannel, parseAgentChannelInput, settingsContract, XSearchProviderSchema } from '@maudecode/talaria-web-contracts'
import { AGENT_UPDATE_CHANNELS, cachedUpdateCheck, updatePending, WEB_UPDATE_CHANNELS } from '../tools/updates.js'
import { gatewayRecordedAt, type GatewayProcess } from '../tools/health.js'
import { home, HttpError, httpError, type ApiContext } from './router.js'
import { requestSessionIdGuard } from './session-visibility.js'
import type { AppDeps, RequestContext } from '../http/context.js'
import { activeProfileName, buildProfileCookie, ensureTrustedAuthSession, queueSignInCookie, sessionCanManageServer } from '../auth/gate.js'
import type { Session } from '../sessions/session.js'
import { forwardedClientIp, isLoopback, rawPeerIsTrustedProxy } from '../http/origin.js'
import { isPrivateLan } from '../http/addresses.js'
import { HttpFailure } from '../sessions/service.js'
import { SidecarError } from '../sidecar/client.js'
import type { ModelFavorite, SidecarParams, SidecarResult } from '@maudecode/talaria-web-contracts'
import { agentApprovals, configBoolean, managedAgentApprovals, managedSecuritySwitch, managedXSearchProvider, securitySwitch, securitySwitchKey, SECURITY_SWITCHES, setSecuritySwitch, setXSearchProvider, X_SEARCH_PROVIDER_KEY, xSearchProvider, auxiliaryModels, auxiliaryReasoning, previewAuxiliaryReasoning, compressionPrepareAhead, dict, parseSkillIndexDescLimit, setSkillIndexDescLimit, SKILL_INDEX_DESC_LIMIT_KEY, SKILL_INDEX_DESC_LIMIT_RANGE, skillIndexDescLimitStatus, parseProviderQualifiedModel, DISCUSSION_LIMITS_KEY, discussionLimits, type DiscussionLimits, modelSection, canonicaliseProviderId, MAX_TOKENS_UNAVAILABLE, maxTokensStatus, PERSISTENT_REASONING_EFFORT, persistentRejectionMessage, PREPARE_AHEAD_KEY, resolvedReasoningRoute, talkTiming, findPersonality, reasoningStatus, chatServiceTier, effectiveServiceTier, type SpeedTier, setAgentApprovals, setAuxiliaryModel, setDefaultModel, setMaxTokens, unlistedAuxiliaryOverrides, validReasoningEffort, type AuxEfforts, type Dict } from '../config/agent-config.js'
import { validateProfileName } from '../profiles/profiles.js'
import { EnvWriteError } from '../providers/env-file.js'
import { deleteEnvKey, listEnvKeys, setEnvKey } from '../providers/env-keys.js'
import { composerQuota, displayName, labelForModel, providerEnvVar, providerListing, searchedCatalog, stampAuxiliarySelections, type QuotaSourceRow } from '../providers/catalog.js'
import { OAUTH_PROVIDERS, SUPPORTED_PROVIDER_SETUPS, VALID_REASONING_EFFORTS } from '../providers/tables.js'
import { buildSidebarSources, displayBotName, KANBAN_PINS_BY_PROFILE_KEY, PINNED_SESSIONS_LIMIT_RANGE, MODEL_FAVORITES_BY_PROFILE_KEY, HIDDEN_MODELS_BY_PROFILE_KEY, QUOTA_THRESHOLDS_BY_PROFILE_KEY, SIDEBAR_SOURCE_PRIOR_MODE_KEY, TTS_VOICE_NAMES_KEY, SETTINGS_SPEECH_KEYS, pyBool, resolveSidebarSourceDisplay, sidebarQuotaProjection, composerControlCount, navigationCounts } from '../settings.js'
import { isDict, str } from '../util.js'
import { checkExternalLink, linkPreferences } from '../links.js'
import { titleGenerationEnabled } from '../sessions/turn.js'
import { forgetPluginFlow, isPluginFlow, rememberPluginFlow } from '../tools/plugin-oauth.js'
import { speechSocket } from '../tools/speech-voice.js'
import { fallbackCheckView } from '../providers/fallback-check.js'
import { truthy } from '../config.js'
import { requestPromptRefresh } from '../tools/memory.js'

const os = implement(settingsContract).$context<ApiContext>().use(requestSessionIdGuard)

/** A refused model, reasoning or delegation write: a typed failure as `httpError` maps it, anything else, a sidecar error included, a 400 with its message. */
function refusedWrite(error: unknown): HttpError {
  const mapped = httpError(error)
  return mapped && !(error instanceof SidecarError && mapped.status === 500) ? mapped : new HttpError(400, str((error as Error).message))
}

/**
 * The active profile's auxiliary slots, stamped against the same catalog `/api/models` answers. TAL-1285: the
 * independent reads (speed tiers, ownership, delegation, the Agent's slots and their reasoning, the catalog) run together.
 */
const auxiliaryState = async (ctx: RequestContext): Promise<Dict> => {
  const profileHome = home(ctx)
  const config = await ctx.deps.agentConfig.read(profileHome)
  const main = modelSection(config)
  const model = str(main.default ?? main.name).trim()
  const [[tiers = []], canEdit, delegation, { slots, reserved, reasoning }, catalog] = await Promise.all([
    // Speed availability must not prevent reading or editing the independent auxiliary slots.
    model ? ctx.deps.agentConfig.speedTiers(profileHome, config, [{ model, provider: str(main.provider) }]).catch(() => []) : Promise.resolve([]),
    canManageServer(ctx),
    ctx.deps.agentConfig.delegation(profileHome, config),
    ctx.deps.agentConfig.auxiliarySlots(profileHome).then(async ({ slots, reserved }) => ({ slots, reserved, reasoning: await auxiliaryReasoning(config, slots, auxEfforts(ctx)) })),
    ctx.deps.catalog.models(profileHome),
  ])
  // Native profile identities and lending routes are owner-only configuration.
  const visible = canEdit ? delegation : { ...delegation, profiles: [], model_map: { options: [], default: null }, profile_routes: { profiles: [], default: null } }
  // TAL-2161: how many routes the configured mode holds, counted for every session though only owners see them listed;
  // null for a mode without named routes.
  const routes = delegation.configured === 'model_map' ? delegation.model_map.options : delegation.configured === 'profile_routes' ? delegation.profile_routes.profiles : null
  return { ...stampAuxiliarySelections(auxiliaryModels(config, tiers, slots, reasoning), catalog, delegation.configured), delegation: { ...visible, can_edit: canEdit, route_count: routes ? routes.length : null }, unlisted_overrides: unlistedAuxiliaryOverrides(config, slots, reserved) }
}
/** The `/personality` argument that clears it, offered first among the completions. */
const CLEAR_PERSONALITY_KEYWORD = 'none'
const CLEAR_PERSONALITY = new Set([CLEAR_PERSONALITY_KEYWORD, 'default', 'clear'])
/** TAL-2500: `/personality` completions: the clear keyword, then each trimmed, non-blank name once, in the Agent's order. */
const personalityAutocompleteNames = (rows: { name: string }[]): string[] =>
  [...new Set([CLEAR_PERSONALITY_KEYWORD, ...rows.map((r) => r.name.trim()).filter(Boolean)])]

/** Python `addr.is_loopback or addr.is_private`: CGNAT/Tailscale `100.64.0.0/10` peers are remote. */
const ipIsLoopbackOrPrivate = (addr: string): boolean => isLoopback(addr.trim()) || isPrivateLan(addr)

/** Python `_onboarding_request_is_local`: forwarded headers count only behind a trusted proxy with the opt-in. */
export function onboardingRequestIsLocal(ctx: RequestContext): boolean {
  const env = ctx.deps.config.env
  const trustForwarded = truthy(env.TALARIA_WEB_TRUST_FORWARDED_FOR)
  const peerTrusted = rawPeerIsTrustedProxy(ctx.peer, env)
  if (trustForwarded && peerTrusted) {
    const client = forwardedClientIp(ctx.headerAll('x-forwarded-for'), ctx.header('x-real-ip'), ctx.peer, env)
    return client !== null && ipIsLoopbackOrPrivate(client)
  }
  if (!ipIsLoopbackOrPrivate(ctx.peer)) return false
  if (isLoopback(ctx.peer)) return true
  // A (non-empty) forwarded header on a non-loopback peer means an untrusted relay: fail closed.
  return !(ctx.headerAll('x-forwarded-for').some((v) => v.trim()) || (ctx.header('x-real-ip') ?? '').trim())
}

/** Python `_onboarding_gate_allows`. */
export async function onboardingGateAllows(ctx: RequestContext, authEnabled?: boolean): Promise<boolean> {
  const enabled = authEnabled ?? (await ctx.deps.auth.isAuthEnabled())
  if (enabled || truthy(ctx.deps.config.env.TALARIA_WEB_ONBOARDING_OPEN)) return true
  return onboardingRequestIsLocal(ctx)
}

async function canManageServer(ctx: RequestContext): Promise<boolean> {
  return sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx))
}

/** TAL-2201: the `advanced` fields that re-point a model route or write its credential; only the owner sets them. */
const CONNECTION_FIELDS = ['base_url', 'api_key', 'api_key_clear']

async function requireOwnerForConnection(ctx: RequestContext, advanced: unknown): Promise<void> {
  if (isDict(advanced) && CONNECTION_FIELDS.some((key) => key in advanced) && !(await canManageServer(ctx))) throw new HttpError(403, 'Owner session required')
}

async function authFields(ctx: RequestContext, into: Dict): Promise<void> {
  const auth = ctx.deps.auth
  into.auth_enabled = await auth.isAuthEnabled()
  into.password_auth_enabled = (await auth.getPasswordHash()) !== null
  // TAL-2143: the Access password row's dot: set, unset behind another sign-in, else the no-password level (auth/gate.ts).
  into.password_state = into.password_auth_enabled ? 'ok' : into.auth_enabled ? 'idle'
    : (await ctx.deps.settings.load()).auth_disabled_acknowledged ? 'warning' : 'error'
  if (auth.passkeyFeatureFlagEnabled()) {
    const registered = await auth.passkeysEnabled()
    into.passkeys_enabled = registered
    into.passwordless_enabled = registered && !into.password_auth_enabled
  } else {
    into.passkeys_enabled = false
    into.passwordless_enabled = false
  }
}

/** `/api/settings`; the bootstrap shell ships it too (TAL-1712). */
export async function settingsPayload(ctx: RequestContext): Promise<Dict> {
  const deps = ctx.deps
  const settings: Dict = (await deps.settings.load())
  const raw = await deps.settings.readRaw()
  settings.persisted_speech_keys = [...SETTINGS_SPEECH_KEYS].filter((k) => k in raw).sort()
  Reflect.deleteProperty(settings, 'password_hash')
  Object.assign(settings, MAX_TOKENS_UNAVAILABLE)
  try { Object.assign(settings, maxTokensStatus(await deps.agentConfig.read(home(ctx)))) } catch { /* unavailable: nulls stand */ }
  await authFields(ctx, settings)
  await derivedFields(ctx, settings)
  return settings
}

/** Fields computed from the environment or the settings, not stored: load and save both return them so a save never blanks them in the client cache. */
async function derivedFields(ctx: RequestContext, into: Dict): Promise<void> {
  const deps = ctx.deps
  const profile = activeProfileName(ctx)
  const sidecar = deps.sidecar()
  const [sourceCounts, claudeCount, agentChannelSelectable] = await Promise.all([
    deps.sessions.sidebarSourceCounts(profile).catch(() => ({ builtins: {}, custom: [] })),
    canManageServer(ctx).then(async (owner) => owner
      ? (await deps.sessions.deps.claudeCode?.rows(await deps.workspaces.lastWorkspace(profile)).then((rows) => rows.length, () => 0)) ?? 0
      : 0, () => 0),
    !deps.isolatedProfileMode() && sidecar
      ? sidecar.call('runtime.agent_update_channel', { action: 'status' }).then((r) => r.ok && r.selectable, () => false)
      : Promise.resolve(false),
  ])
  const sidebarSources = buildSidebarSources(into, {
    builtins: { ...sourceCounts.builtins, claude_code: claudeCount },
    custom: sourceCounts.custom,
  })
  into.sidebar_source_display = resolveSidebarSourceDisplay(into)
  into.sidebar_sources = sidebarSources
  Reflect.deleteProperty(into, SIDEBAR_SOURCE_PRIOR_MODE_KEY)
  Object.assign(into, composerControlCount(into), navigationCounts(into, sidebarSources))
  into.password_env_var = Boolean((deps.config.env.TALARIA_WEB_PASSWORD ?? '').trim())
  // TAL-2143: Settings › Access shows the normalized host count on its closed Trusted link hosts row.
  into.trusted_link_hosts_count = Array.isArray(into.trusted_link_hosts) ? into.trusted_link_hosts.length : 0
  into.webui_version = deps.version
  into.agent_version = deps.agentVersion()
  into.update_channel = str(into.update_channel) || 'stable'
  into.update_channels = [...WEB_UPDATE_CHANNELS]
  into.agent_update_channel = normalizeAgentChannel(into.agent_update_channel)
  into.agent_update_channels = [...AGENT_UPDATE_CHANNELS]
  into.agent_channel_selectable = agentChannelSelectable
  into.update_channel_version = deps.version
  Reflect.deleteProperty(into, KANBAN_PINS_BY_PROFILE_KEY)
  into.kanban_pinned_boards = await deps.settings.kanbanPins(activeProfileName(ctx))
  Reflect.deleteProperty(into, QUOTA_THRESHOLDS_BY_PROFILE_KEY)
  Reflect.deleteProperty(into, MODEL_FAVORITES_BY_PROFILE_KEY)
  Reflect.deleteProperty(into, HIDDEN_MODELS_BY_PROFILE_KEY)
  Reflect.deleteProperty(into, TTS_VOICE_NAMES_KEY)
  into.provider_quota_thresholds = (await deps.settings.quotaThresholds(activeProfileName(ctx)))
  into.compression_prepare_ahead = await compressionPrepareAhead(deps.agentConfig, home(ctx))
  Object.assign(into, await skillIndexDescLimitStatus(deps.agentConfig, home(ctx)))
  into.x_search_provider = (await canManageServer(ctx)) ? await xSearchProvider(deps.agentConfig, home(ctx)) : null
  for (const sw of SECURITY_SWITCHES) into[sw.field] = await securitySwitch(sw, deps.agentConfig, home(ctx))
  const talkConfig = await deps.agentConfig.read(home(ctx)).catch(() => ({}))
  into.talk = { ...talkTiming(talkConfig, into.talk_thinking_sound !== false), speech_format: speechSocket(talkConfig) ? 'pcm' : 'mp3' }
  // TAL-2160: title refresh rewrites only generated titles, so it runs only while the profile generates them.
  into.auto_title_refresh_available = await deps.agentConfig.read(home(ctx)).then(titleGenerationEnabled, () => false)
  // TAL-2160: the insights sync writes through the sidecar, so it does nothing without one.
  into.sync_to_insights_available = deps.sidecar() !== null
  into.pinned_sessions_limit_max = PINNED_SESSIONS_LIMIT_RANGE[1]
  into.agent_approvals = null
  Object.assign(into, await groupDiscussionFields(ctx, into.group_discussion_restart_baseline))
  Reflect.deleteProperty(into, 'group_discussion_restart_baseline')
  const pins = await managedSettings(ctx, into.group_discussion_max_rounds !== null, true, into).catch(() => ({}))
  into.managed_fields = Object.fromEntries(Object.entries(pins).map(([field, pin]) => {
    into[field] = pin.value
    return [field, { managed: true }]
  }))
}

const DISCUSSION_LIMIT_FIELDS = { group_discussion_max_rounds: 'max_rounds', group_discussion_max_messages: 'max_messages' } as const
const ROOT_PROFILE = 'default'
const PROFILE_MANAGED_FIELDS = ['max_tokens', 'compression_prepare_ahead', 'agent_approvals', 'x_search_provider', ...SECURITY_SWITCHES.map((sw) => sw.field)]

interface ManagedSetting { key: string; value: unknown }

async function managedSettings(ctx: RequestContext, includeDiscussion: boolean, includeProfile: boolean, projection?: Dict): Promise<Record<string, ManagedSetting>> {
  const store = ctx.deps.agentConfig
  const fields: Record<string, ManagedSetting> = {}
  if (includeProfile) {
    const { config, managed } = await store.readWithManaged(home(ctx))
    const agent = dict(managed.agent)
    if ('max_tokens' in managed || 'max_tokens' in agent) {
      const status = maxTokensStatus({ ...config, ...managed, agent: { ...dict(config.agent), ...agent } })
      if (projection) Object.assign(projection, status)
      if ('max_tokens' in managed) fields.max_tokens = { key: 'max_tokens', value: status.max_tokens }
    }
    const compression = dict(managed.compression)
    if ('prepare_ahead' in compression) fields.compression_prepare_ahead = { key: PREPARE_AHEAD_KEY, value: configBoolean(compression.prepare_ahead) }
    const approvals = managedAgentApprovals(managed)
    if (projection) projection.agent_approvals = approvals ?? configBoolean(dict(config.talaria).agent_approvals)
    if (approvals !== undefined) fields.agent_approvals = { key: 'talaria.agent_approvals', value: approvals }
    for (const sw of SECURITY_SWITCHES) {
      const pin = managedSecuritySwitch(sw, managed)
      // A pin of a key the installed Agent does not read stays hidden, as the switch does.
      if (pin !== undefined && projection?.[sw.field] !== null) fields[sw.field] = { key: securitySwitchKey(sw), value: pin }
    }
    const xSearch = managedXSearchProvider(managed)
    if (xSearch !== undefined && projection?.x_search_provider !== null) fields.x_search_provider = { key: X_SEARCH_PROVIDER_KEY, value: xSearch }
  }
  if (includeDiscussion) {
    const { config, managed } = await store.readWithManaged(ctx.deps.profileHome(ROOT_PROFILE), { profileFile: true })
    const pins = dict(dict(managed.hosted_rooms).discussion)
    const rooms = dict(config.hosted_rooms)
    const limits = discussionLimits({ hosted_rooms: { discussion: { ...dict(rooms.discussion), ...pins } } })
    for (const [field, limit] of Object.entries(DISCUSSION_LIMIT_FIELDS)) {
      if (projection && Object.keys(pins).length) projection[field] = limits[limit]
      if (limit in pins) fields[field] = { key: `hosted_rooms.discussion.${limit}`, value: limits[limit] }
    }
  }
  return fields
}

const rootGateways = (ctx: RequestContext): Promise<GatewayProcess[]> => ctx.deps.gatewayRestarts.gateways(ROOT_PROFILE).catch(() => [])

/** TAL-1828: the limits a gateway older than `saved_at` loaded at startup. Kept in settings so a Web restart still knows. */
interface DiscussionRestartBaseline { limits: DiscussionLimits; saved_at: number }
const isRestartBaseline = (value: unknown): value is DiscussionRestartBaseline => isDict(value) && isDict(value.limits) && typeof value.saved_at === 'number'

/** Every gateway now running recorded its start after the save, so it read the file. No gateway, or an unreadable record, proves nothing. */
const restartedSince = (baseline: DiscussionRestartBaseline, live: GatewayProcess[]): boolean =>
  live.length > 0 && live.every(({ dir }) => (gatewayRecordedAt(dir) ?? 0) > baseline.saved_at)

/** A pinned profile's server cannot reach the `<root>/config.yaml` the Agent reads. */
const discussionLimitsOffered = async (ctx: RequestContext): Promise<boolean> => !ctx.deps.isolatedProfileMode() && await ctx.deps.agentConfig.declaresKey(DISCUSSION_LIMITS_KEY)

async function groupDiscussionFields(ctx: RequestContext, baseline: unknown): Promise<Dict> {
  const unavailable = { group_discussion_max_rounds: null, group_discussion_max_messages: null, group_discussion_restart_required: null }
  if (!(await canManageServer(ctx)) || !(await discussionLimitsOffered(ctx))) return unavailable
  let limits: DiscussionLimits
  try { limits = discussionLimits(await ctx.deps.agentConfig.read(ctx.deps.profileHome(ROOT_PROFILE), { profileFile: true })) } catch { return unavailable }
  const pending = isRestartBaseline(baseline) && (limits.max_rounds !== baseline.limits.max_rounds || limits.max_messages !== baseline.limits.max_messages)
  return { group_discussion_max_rounds: limits.max_rounds, group_discussion_max_messages: limits.max_messages, group_discussion_restart_required: pending && !restartedSince(baseline, await rootGateways(ctx)) }
}

/**
 * Writes both limits, so a save next to a malformed value is the one that loads. A still-unapplied baseline keeps its
 * limits, since its gateway has read no save since. `saved_at` follows the write, so a gateway starting during it, which
 * read the old file, never counts as restarted. All of it under the config lock, so overlapping saves agree.
 */
async function saveGroupDiscussionLimits(ctx: RequestContext, patch: Partial<DiscussionLimits>, pins: Record<string, ManagedSetting>): Promise<void> {
  const gateways = await rootGateways(ctx)
  let loaded: DiscussionLimits
  await ctx.deps.agentConfig.update(ctx.deps.profileHome(ROOT_PROFILE), async (config) => {
    const before = discussionLimits(config)
    const prior = (await ctx.deps.settings.readRaw()).group_discussion_restart_baseline
    loaded = isRestartBaseline(prior) && !restartedSince(prior, gateways) ? prior.limits : before
    const rooms = dict(config.hosted_rooms)
    const writable = { ...before, ...patch }
    for (const [field, limit] of Object.entries(DISCUSSION_LIMIT_FIELDS)) {
      if (field in pins) Reflect.deleteProperty(writable, limit)
    }
    config.hosted_rooms = { ...rooms, discussion: { ...dict(rooms.discussion), ...writable } }
  }, { profileFile: true, afterWrite: async () => { await ctx.deps.settings.save({ group_discussion_restart_baseline: { limits: loaded, saved_at: Date.now() } }) } })
}

/**
 * TAL-1870: a quota read with the sidebar's pins projected over its rows; TAL-2151: with `provider`, also the composer chip's
 * quota for it, headlined by the `quota_chip_window` setting (TAL-2513), and its off-peak hours (TAL-1357).
 */
async function quotasWithSidebar(ctx: RequestContext, opts: { sourceId?: string | null; refresh?: boolean; provider?: string | null }) {
  const body = await ctx.deps.catalog.quotas(home(ctx), activeProfileName(ctx), opts)
  const settings = await ctx.deps.settings.load()
  const pick = QuotaChipWindowSchema.catch('most_constrained').parse(settings.quota_chip_window)
  return {
    ...body, ...sidebarQuotaProjection(settings.sidebar_quota_sources, body.sources, (body.availability as { authoritative: boolean }).authoritative),
    ...(opts.provider ? { composer: composerQuota(body.sources as QuotaSourceRow[], opts.provider, pick), off_peak: await ctx.deps.catalog.offPeak(home(ctx), opts.provider, opts.refresh === true) } : {}),
  }
}

async function saveSettings(ctx: RequestContext, input: Dict): Promise<Dict> {
  const deps = ctx.deps
  const auth = deps.auth
  const body: Dict = { ...input }
  if (['summarize_updates_automatically', 'auto_apply_updates', 'update_channel', 'agent_update_channel', 'check_for_updates', 'ignore_agent_updates', 'continue_interrupted_chats'].some((key) => key in body) && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage updates')
  // Link safety applies to every user of this server, so only an owner may relax it.
  if (['confirm_external_links', 'trusted_link_hosts'].some((key) => key in body) && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage link safety')
  // Redaction decides what every user of this server sees, so only an owner may change it.
  if (['api_redact_enabled', 'redact_phone_numbers'].some((key) => key in body) && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage secret redaction')
  // TAL-3226: the Agent's package downloads serve every user of the profile.
  if ('require_https_downloads' in body && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage package download security')
  // TAL-2336: call details leave the server for every user's Live Activities and push alerts.
  if ('activity_call_details' in body && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage call details outside the chat')
  // TAL-2022: approval summaries send every user's approvals through the model, so only an owner may turn them on.
  if ('explain_approvals' in body && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage approval summaries')
  // TAL-2160: the insights sync copies every Web chat into the Agent's database.
  if ('sync_to_insights' in body && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage the insights sync')
  // The Agent reads Group Chat limits from the root config, for every profile.
  if (Object.keys(DISCUSSION_LIMIT_FIELDS).some((key) => key in body) && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage Group Chat limits')
  // TAL-3128: choosing which xAI credential source x_search uses applies to every user of the profile.
  if ('x_search_provider' in body && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage X search credentials')
  Reflect.deleteProperty(body, 'managed_fields')
  if ('x_search_provider' in body) {
    if (!XSearchProviderSchema.safeParse(body.x_search_provider).success) throw new HttpError(400, 'x_search_provider must be auto, xai, or xai-oauth')
    if (!(await deps.agentConfig.declaresKey(X_SEARCH_PROVIDER_KEY))) throw new HttpError(409, 'This Agent does not offer choosing the X search credential source.', { condition: 'setting_unavailable' })
  }
  // TAL-2728: null or empty resets the profile's skill index width to the Agent default.
  const skillIndexProvided = 'skill_index_desc_limit' in body
  const skillIndexLimit = parseSkillIndexDescLimit(body.skill_index_desc_limit)
  Reflect.deleteProperty(body, 'skill_index_desc_limit')
  Reflect.deleteProperty(body, 'skill_index_desc_limit_bounds')
  if (skillIndexProvided) {
    if (skillIndexLimit === undefined) throw new HttpError(400, `skill_index_desc_limit must be null or a whole number from ${String(SKILL_INDEX_DESC_LIMIT_RANGE.min)} to ${String(SKILL_INDEX_DESC_LIMIT_RANGE.max)}`)
    if (!(await deps.agentConfig.declaresKey(SKILL_INDEX_DESC_LIMIT_KEY))) throw new HttpError(409, 'This Agent does not offer a skill index description limit.', { condition: 'setting_unavailable' })
  }
  const hasProfilePatch = PROFILE_MANAGED_FIELDS.some((key) => key in body)
  const hasDiscussionPatch = Object.keys(DISCUSSION_LIMIT_FIELDS).some((key) => key in body)
  const pins = hasProfilePatch || hasDiscussionPatch ? await managedSettings(ctx, hasDiscussionPatch, hasProfilePatch) : {}
  if (hasProfilePatch || hasDiscussionPatch) {
    for (const [field, { key, value }] of Object.entries(pins)) {
      if (!(field in body)) continue
      if (body[field] !== value) throw new HttpError(409, `${key} is administrator-managed`, { condition: 'config_key_managed' })
      Reflect.deleteProperty(body, field)
    }
  }
  if ('bot_name' in body) body.bot_name = displayBotName(body.bot_name)
  const authEnabledBefore = await auth.isAuthEnabled()
  const passwordAuthBefore = authEnabledBefore && (await auth.getPasswordHash()) !== null
  const cookie = ctx.authCookie()
  const loggedInBefore = Boolean(cookie && auth.verifySession(cookie))
  const requestedPassword = typeof body._set_password === 'string' && body._set_password.trim() !== ''
  const requestedPasswordless = pyBool(body._passwordless)
  Reflect.deleteProperty(body, '_passwordless')
  const requestedClear = pyBool(body._clear_password) || requestedPasswordless
  if (requestedPasswordless) body._clear_password = true
  if ((requestedPassword || requestedClear) && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage owner authentication credentials')
  const currentPassword = body._current_password
  Reflect.deleteProperty(body, '_current_password')
  if ((requestedPassword || requestedClear) && (deps.config.env.TALARIA_WEB_PASSWORD ?? '').trim()) {
    throw new HttpError(409, 'TALARIA_WEB_PASSWORD env var is set — it overrides the settings password. Unset the env var and restart the server before changing the password here.')
  }
  const maxTokensProvided = 'max_tokens' in body
  const maxTokensValue = body.max_tokens
  Reflect.deleteProperty(body, 'max_tokens')
  const prepareAheadProvided = 'compression_prepare_ahead' in body
  const prepareAhead = body.compression_prepare_ahead
  Reflect.deleteProperty(body, 'compression_prepare_ahead')
  const xSearchProviderProvided = 'x_search_provider' in body
  const xSearchProviderValue = body.x_search_provider
  Reflect.deleteProperty(body, 'x_search_provider')
  const agentApprovalsProvided = 'agent_approvals' in body
  const agentApprovalsValue = body.agent_approvals
  Reflect.deleteProperty(body, 'agent_approvals')
  if (agentApprovalsProvided && typeof agentApprovalsValue !== 'boolean') throw new HttpError(400, 'agent_approvals must be a boolean')
  const securityWrites = SECURITY_SWITCHES.filter((sw) => sw.field in body).map((sw) => {
    const value = body[sw.field]
    Reflect.deleteProperty(body, sw.field)
    if (typeof value !== 'boolean') throw new HttpError(400, `${sw.field} must be a boolean`)
    return { sw, value }
  })
  const discussionPatch: Partial<DiscussionLimits> = {}
  for (const [field, limit] of Object.entries(DISCUSSION_LIMIT_FIELDS)) {
    if (!(field in body)) continue
    const value = body[field]
    if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new HttpError(400, `${field} must be a positive integer`)
    discussionPatch[limit] = value as number
    Reflect.deleteProperty(body, field)
  }
  // Only saveGroupDiscussionLimits writes the baseline.
  Reflect.deleteProperty(body, 'group_discussion_restart_baseline')
  if (requestedPassword && !authEnabledBefore && !(await onboardingGateAllows(ctx, authEnabledBefore))) {
    throw new HttpError(403, 'First password setup is only available from local networks when auth is not enabled. To bootstrap this on a remote server, set TALARIA_WEB_ONBOARDING_OPEN=1.')
  }
  if (authEnabledBefore && passwordAuthBefore && (requestedPassword || requestedClear)) {
    if (typeof currentPassword !== 'string' || !currentPassword) throw new HttpError(403, 'Current password is required to change or disable authentication.')
    if (!(await auth.verifyPassword(currentPassword))) throw new HttpError(403, 'Current password is incorrect.')
  }
  if (requestedPasswordless) {
    if (!auth.passkeyFeatureFlagEnabled()) throw new HttpError(409, 'Passkey support is disabled. Enable TALARIA_WEB_PASSKEY before going passwordless.')
    if (!await auth.passkeysEnabled()) throw new HttpError(409, 'Register a passkey before going passwordless.')
  }
  const cfgHome = home(ctx)
  // A definite YAML refusal must precede every sibling settings or credential mutation.
  if (prepareAheadProvided) {
    if (typeof prepareAhead !== 'boolean') throw new HttpError(400, 'compression_prepare_ahead must be a boolean')
    if (!(await deps.agentConfig.declaresKey(PREPARE_AHEAD_KEY))) throw new HttpError(409, 'This Agent does not offer prepared compaction.', { condition: 'setting_unavailable' })
    await deps.agentConfig.update(cfgHome, (c) => { c.compression = { ...dict(c.compression), prepare_ahead: prepareAhead } })
  }
  if (skillIndexLimit !== undefined) {
    await setSkillIndexDescLimit(deps.agentConfig, cfgHome, skillIndexLimit)
    await requestPromptRefresh(deps.sidecar(), cfgHome, deps.log)
  }
  if (xSearchProviderProvided) await setXSearchProvider(deps.agentConfig, cfgHome, XSearchProviderSchema.parse(xSearchProviderValue))
  if (agentApprovalsProvided) await setAgentApprovals(deps.agentConfig, cfgHome, agentApprovalsValue as boolean)
  for (const { sw } of securityWrites) {
    if (!(await deps.agentConfig.declaresKey(securitySwitchKey(sw)))) throw new HttpError(409, sw.unavailable, { condition: 'setting_unavailable' })
  }
  for (const { sw, value } of securityWrites) await setSecuritySwitch(sw, deps.agentConfig, cfgHome, value)
  if (Object.keys(discussionPatch).length) {
    if (!(await discussionLimitsOffered(ctx))) throw new HttpError(409, 'This Agent does not offer Group Chat limits.', { condition: 'setting_unavailable' })
    await saveGroupDiscussionLimits(ctx, discussionPatch, pins)
  }
  const maxTokens = maxTokensProvided ? await setMaxTokens(deps.agentConfig, cfgHome, maxTokensValue) : null
  // TAL-3125: sync Agent channel changes to root config.yaml under UpdateLock before persisting settings.json.
  if ('agent_update_channel' in body) {
    const requestedChannel = parseAgentChannelInput(body.agent_update_channel)
    if (requestedChannel !== null) {
      body.agent_update_channel = requestedChannel
      const currentChannel = normalizeAgentChannel((await deps.settings.load()).agent_update_channel)
      const sidecar = deps.sidecar()
      if (!sidecar || deps.isolatedProfileMode()) {
        if (requestedChannel !== currentChannel) throw new HttpError(409, 'Agent update channel cannot be changed for this installation.', { condition: 'agent_channel_not_selectable' })
        Reflect.deleteProperty(body, 'agent_update_channel')
      } else {
        let res: SidecarResult<'runtime.agent_update_channel'>
        try {
          res = await sidecar.call('runtime.agent_update_channel', { action: 'set', channel: requestedChannel })
        } catch (error) {
          throw refusedWrite(error)
        }
        if (!res.ok) {
          if (!res.selectable && requestedChannel === currentChannel) {
            Reflect.deleteProperty(body, 'agent_update_channel')
          } else if (res.reason === 'managed' || res.reason === 'managed_config') {
            throw new HttpError(403, 'Agent update channel is managed and cannot be changed.', { condition: 'config_key_managed' })
          } else if (res.reason === 'update_in_progress') {
            throw new HttpError(409, 'Cannot change the Agent update channel while an update is running.', { condition: 'update_in_progress' })
          } else {
            throw new HttpError(409, res.reason?.includes(' ') ? res.reason : 'Agent update channel cannot be changed for this installation.', { condition: 'agent_channel_not_selectable' })
          }
        } else if (res.synced) {
          deps.agentConfig.invalidate(deps.profileHome(ROOT_PROFILE))
          deps.agentConfig.invalidate(cfgHome)
        }
      }
    }
  }
  if (!requestedPasswordless && requestedClear) await deps.clearPasskeys()
  const ack = body._auth_disabled_acknowledged
  Reflect.deleteProperty(body, '_auth_disabled_acknowledged')
  if (ack !== undefined && ack !== null && !(await auth.isAuthEnabled())) body.auth_disabled_acknowledged = pyBool(ack)
  else if ((await auth.isAuthEnabled()) || requestedPassword) body.auth_disabled_acknowledged = false

  const saved: Dict = await deps.settings.save(body, { profile: activeProfileName(ctx), sessionCookie: cookie })
  const raw = await deps.settings.readRaw()
  saved.persisted_speech_keys = [...SETTINGS_SPEECH_KEYS].filter((k) => k in raw).sort()
  Reflect.deleteProperty(saved, 'password_hash')
  try {
    Object.assign(saved, maxTokens ?? maxTokensStatus(await deps.agentConfig.read(cfgHome)))
  } catch (error) {
    if (maxTokensProvided) throw error
    Object.assign(saved, MAX_TOKENS_UNAVAILABLE)
  }
  const authEnabledAfter = await auth.isAuthEnabled()
  const authJustEnabled = requestedPassword && authEnabledAfter && !authEnabledBefore
  let loggedInAfter = loggedInBefore
  if (authJustEnabled && !loggedInBefore) {
    queueSignInCookie(ctx, auth.createSession({ authType: 'password' }))
    loggedInAfter = true
  }
  saved.auth_enabled = authEnabledAfter
  saved.logged_in = loggedInAfter
  saved.auth_just_enabled = authJustEnabled
  await authFields(ctx, saved)
  saved.auth_enabled = authEnabledAfter
  await derivedFields(ctx, saved)
  if ('sidebar_quota_sources' in input) {
    // A write's own projection lets the client keep it without a reread; a failed read leaves that to the next read.
    try {
      const { sidebar_source_ids, sidebar_can_pin } = await quotasWithSidebar(ctx, {})
      return { ...saved, sidebar_source_ids, sidebar_can_pin }
    } catch { /* the write itself succeeded */ }
  }
  return saved
}

/** The Agent's reasoning levels for a model; null when the sidecar cannot answer (TAL-1285 fails closed on that). */
const auxEfforts = (ctx: RequestContext): AuxEfforts => async (model, provider, baseUrl) => {
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) return null
  try {
    const result = await sidecar.call('models.reasoning_efforts', {
      profile_home: home(ctx),
      model,
      provider,
      ...(baseUrl ? { base_url: baseUrl } : {}),
    })
    return { efforts: result.efforts, persistent_rejection: result.persistent_rejection ?? null }
  } catch {
    return null
  }
}
const effortsResolver = (ctx: RequestContext) => async (model: string, provider: string, baseUrl: string): Promise<string[]> => (await auxEfforts(ctx)(model, provider, baseUrl))?.efforts ?? []
/** TAL-3247: `persistent` is accepted only where the route's own `supported_efforts` include it. */
const assertPersistentOffered = async (ctx: RequestContext, config: Dict, opts: { model?: string | null; provider?: string | null; baseUrl?: string | null }): Promise<void> => {
  const route = resolvedReasoningRoute(config, opts)
  const result = route.model ? await auxEfforts(ctx)(route.model, route.provider, route.baseUrl) : null
  if (!result || !result.efforts.includes(PERSISTENT_REASONING_EFFORT)) {
    throw new HttpError(400, persistentRejectionMessage(route.model, result?.persistent_rejection))
  }
}
/** TAL-2078: the model a status is read for, with a picked catalog id (`@provider:model`) split as a turn splits it. */
const requestedModel = (ctx: RequestContext, input: { model?: string | null | undefined; provider?: string | null | undefined }) => {
  const [model, provider] = ctx.deps.sessions.deps.modelStateFromRequest(input.model ?? null, input.provider ?? null, null)
  return { model, provider }
}
/** TAL-1423: the speeds the Agent offers a chat's turn route; none for a chat it cannot change here. `strict` refuses an unanswered lookup. */
const chatSpeedTiers = async (ctx: RequestContext, config: Dict, chat: Session, strict = false): Promise<SpeedTier[]> => {
  const [model, provider] = ctx.deps.sessions.turnModel(chat)
  if (!model || await ctx.deps.sessions.isReadOnly(chat)) return []
  const lookup = ctx.deps.agentConfig.speedTiers(home(ctx), config, [{ model, provider: provider ?? '' }]).then(([tiers]) => tiers ?? [])
  return strict ? lookup.catch((error: unknown) => { throw new HttpError(503, String(error instanceof Error ? error.message : error)) }) : lookup.catch(() => [])
}
/** TAL-1647, TAL-1423: a chat's reasoning status: its own effort and speed, resolved for the model and provider its turns run on. */
const chatReasoningStatus = async (ctx: RequestContext, config: Dict, chat: Session) => {
  const [model, provider] = ctx.deps.sessions.turnModel(chat)
  const [status, tiers] = await Promise.all([reasoningStatus(config, effortsResolver(ctx), { model, provider, effort: chat.reasoning_effort }), chatSpeedTiers(ctx, config, chat)])
  return { ...status, service_tier: effectiveServiceTier(chatServiceTier(config, chat.service_tier, model, provider), tiers), supported_speed_tiers: tiers }
}
/** TAL-1647, TAL-1423: a chat's own effort or speed; native and other read-only chats never fall through to the profile default. */
const setChatTraits = async (ctx: RequestContext, sid: string, traits: Parameters<RequestContext['deps']['sessions']['setChatTraits']>[1], admit?: (chat: Session) => Promise<void>) => {
  try {
    return await ctx.deps.sessions.setChatTraits(sid, traits, admit)
  } catch (error) {
    if (error instanceof HttpFailure && error.status === 403) throw new HttpError(409, `${traits.service_tier === undefined ? 'Reasoning' : 'Speed'} changes are unavailable for this conversation`, { code: traits.service_tier === undefined ? 'reasoning_unsupported' : 'speed_unsupported' })
    throw error
  }
}

const OAUTH_GATE_DENIED = 'Onboarding OAuth is only available from local networks when auth is not enabled. To bypass this on a remote server, set TALARIA_WEB_ONBOARDING_OPEN=1.'

/**
 * TAL-398: a device-code sign-in runs in the Agent sidecar, which writes the credential to the profile's own auth store;
 * so does a plugin client's browser sign-in (TAL-1276). Callers check the onboarding gate first.
 */
export async function oauthCall<M extends 'oauth.start' | 'oauth.poll' | 'oauth.cancel' | 'oauth.submit_redirect'>(ctx: RequestContext, method: M, params: SidecarParams<M>): Promise<SidecarResult<M>> {
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) throw new HttpError(503, 'Provider sign-in needs the Agent sidecar, which is not running.', { condition: 'sidecar_unavailable' })
  try {
    return await sidecar.call(method, params)
  } catch (error) {
    if (!(error instanceof SidecarError)) throw error
    const status = { sidecar_unavailable: 503, oauth_flow_not_found: 404, plugin_not_found: 404, oauth_unsupported: 409, oauth_superseded: 409, oauth_flow_ended: 409, oauth_redirect_invalid: 400, invalid_params: 400 }[error.condition] ?? (error.code === -32602 ? 400 : 502)
    throw new HttpError(status, error.message, { condition: error.condition })
  }
}

/** One flow's state as the onboarding view renders it: `ok` is false for every ending without a credential. */
export function oauthView(flow: SidecarResult<'oauth.poll'>): Dict {
  if (flow.status !== 'pending') forgetPluginFlow(flow.flow_id)
  return { ok: flow.status === 'pending' || flow.status === 'approved', flow_id: flow.flow_id, provider: flow.provider, status: flow.status, error: flow.error, ...(flow.nous_account !== undefined ? { nous_account: flow.nous_account } : {}) }
}

function oauthFlowId(raw: unknown): string {
  const flowId = str(raw).trim()
  if (!flowId) throw new HttpError(400, 'flow_id is required')
  return flowId
}

async function importProfile(ctx: RequestContext, input: Omit<SidecarParams<'profiles.import'>, 'profile_home'>) {
  if (!await canManageServer(ctx)) throw new HttpError(403, 'Only the server owner can import agent setup.')
  const profileHome = home(ctx)
  if (input.action !== 'result' && ctx.deps.agentConfig.path(profileHome) !== ctx.deps.agentConfig.path(profileHome, { profileFile: true })) {
    return { status: 'unavailable' as const, sources: [], items: [], stripped_secrets: [], receipt: null, can_apply: false, catalog_required: false, message: 'Importing setup requires the active profile default config path. Custom configuration paths are unsupported.' }
  }
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) return { status: input.action === 'result' ? 'unknown' as const : 'unavailable' as const, sources: [], items: [], stripped_secrets: [], receipt: null, can_apply: false, message: 'Install and enable Agent Importers from the plugin catalog.' }
  try {
    const result = await sidecar.call('profiles.import', { ...input, profile_home: home(ctx) }, { timeoutMs: 0 })
    if (['applied', 'partial', 'unknown'].includes(result.status)) {
      ctx.deps.agentConfig.invalidate(home(ctx))
      ctx.deps.catalog.invalidate()
    }
    return result
  } catch {
    // Native exception text can include source credentials or file content. Never forward or log it.
    return { status: input.action !== 'preview' && input.action !== 'discover' ? 'unknown' as const : 'unavailable' as const, sources: [], items: [], stripped_secrets: [], receipt: null, can_apply: false, message: input.action !== 'preview' && input.action !== 'discover' ? 'Import outcome is unknown. Check the profile before starting a new preview.' : 'The reviewed importer is unavailable.' }
  }
}

/** `/api/profiles` in the request's profile; the agent's `profile_list` calls it too (TAL-1170). */
export async function profileList(deps: AppDeps) {
  const active = deps.activeProfile()
  const profiles = await deps.profiles.list(active)
  // TAL-2143: Settings › Profiles' figures, over the profiles the Agent has not hidden, and the active profile's shown name.
  const visible = profiles.filter((p) => p.visible !== false)
  const current = profiles.find((p) => p.name === active)
  const summary = { total: visible.length, gateways_running: visible.filter((p) => p.gateway_running === true).length, active_name: str(current?.display_name) || active }
  // TAL-2143: each row's gateway dot (none without `gateway_running`), whether it runs on the default model, and whether
  // its name differs from the display name shown before it.
  const rows = profiles.map((p) => {
    const model = str(p.model).trim(), provider = canonicaliseProviderId(p.provider)
    return {
      ...p,
      ...(typeof p.gateway_running === 'boolean' ? { gateway_state: p.gateway_running ? 'ok' : 'idle' } : {}),
      model_label: model ? labelForModel(model, []) : null,
      provider_label: provider ? displayName(provider) : null,
      uses_default_model: !model && !provider,
      name_differs: !!str(p.display_name) && str(p.display_name) !== str(p.name),
    }
  })
  return { profiles: rows as never[], active, single_profile_mode: deps.isolatedProfileMode(), inherit_credentials_available: true as const, summary }
}

/**
 * TAL-2845: the Settings root rows' state. Each value comes from the read its page makes (`/api/models`, `/api/providers`,
 * `/api/toolsets/defaults`, the cached `/api/updates/check`); a source that cannot be read leaves its value null.
 */
async function settingsOverview(ctx: RequestContext) {
  const profileHome = home(ctx)
  const sidecar = ctx.deps.sidecar()
  const [catalog, providers, toolsets, settings, approvals] = await Promise.all([
    ctx.deps.catalog.models(profileHome).catch(() => null),
    ctx.deps.catalog.providers(profileHome).catch(() => null),
    sidecar ? sidecar.call('toolsets.defaults', { profile_home: profileHome }).catch(() => null) : Promise.resolve(null),
    ctx.deps.settings.load(),
    agentApprovals(ctx.deps.agentConfig, profileHome),
  ])
  const defaultModel = str(catalog?.default_model).trim()
  const defaultEntry = catalog?.groups.flatMap((group) => group.models).find((entry) => entry.id === catalog.default_option_id)
  const hasVisibleToolsets = toolsets?.toolsets.some((row) => row.group === 'available' || row.group === 'not_available') === true
  return {
    default_model_label: catalog && defaultModel ? defaultEntry?.label || labelForModel(defaultModel, catalog.groups) : null,
    providers_configured: providers ? providers.providers.filter((row) => row.configured === true).length : null,
    tools_enabled: toolsets ? toolsets.toolsets.filter((row) => row.available && row.selected).length : null,
    shows_tools: typeof approvals === 'boolean' || hasVisibleToolsets,
    update_pending: updatePending(cachedUpdateCheck(ctx.deps.updates, settings)),
  }
}

export const settingsRouter = os.router({
  feedback: {
    diagnostics: os.feedback.diagnostics.handler(({ context: { ctx } }) => feedbackDiagnostics(ctx.deps, home(ctx))),
    options: os.feedback.options.handler(({ context: { ctx } }) => feedbackOptions(ctx.deps)),
    submit: os.feedback.submit.handler(({ input, context: { ctx } }) => submitFeedback(ctx.deps, home(ctx), input)),
  },
  settings: {
    get: os.settings.get.handler(async ({ context: { ctx } }) => (await settingsPayload(ctx))),
    save: os.settings.save.handler(({ input, context: { ctx } }) => saveSettings(ctx, input)),
    overview: os.settings.overview.handler(({ context: { ctx } }) => settingsOverview(ctx)),
    linkCheck: os.settings.linkCheck.handler(async ({ input, context: { ctx } }) => checkExternalLink(input.url, linkPreferences((await ctx.deps.settings.load())))),
  },
  profileImport: {
    discover: os.profileImport.discover.handler(({ context: { ctx } }) => importProfile(ctx, { action: 'discover' })),
    preview: os.profileImport.preview.handler(({ input, context: { ctx } }) => importProfile(ctx, { action: 'preview', ...input })),
    result: os.profileImport.result.handler(({ input, context: { ctx } }) => importProfile(ctx, { action: 'result', ...input })),
    apply: os.profileImport.apply.handler(({ input, context: { ctx } }) => importProfile(ctx, { action: 'apply', ...input })),
  },
  profiles: {
    list: os.profiles.list.handler(({ context: { ctx } }) => profileList(ctx.deps)),
    active: os.profiles.active.handler(async ({ context: { ctx } }) => await ctx.deps.profiles.activePayload(activeProfileName(ctx)) as never),
    switch: os.profiles.switch.handler(async ({ input, context: { ctx } }) => {
      const name = str(input.name ?? input.profile).trim()
      if (!name) throw new HttpError(400, 'name is required')
      // Python `switch_profile`: an invalid name is a `ValueError`, which the route answered as 404.
      if (name !== 'default') { try { validateProfileName(name) } catch (error) { throw new HttpError(404, (error as Error).message) } }
      const info = await ensureTrustedAuthSession(ctx)
      if (ctx.trusted.rejected) throw new HttpError(401, 'Authentication required')
      const bound = str(info?.bound_profile).trim() || null
      if (bound && name !== bound) throw new HttpError(403, 'Profile is bound to the current session')
      const result = await ctx.deps.profiles.switch(name)
      ctx.deps.catalog.invalidate()
      // Revocation is owner-wide; the validated target also lets an escaped source home be left.
      ctx.deps.dashboardPlugins.invalidateOwner(dashboardScope(ctx, name))
      const sessionCookie = ctx.trusted.cookieValue ?? null
      if (!(sessionCookie && bound && name === bound)) ctx.queueCookie(await buildProfileCookie(ctx, name, sessionCookie))
      return result as never
    }),
    create: os.profiles.create.handler(async ({ input, context: { ctx } }) => {
      if (!(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage profiles')
      const name = str(input.name).trim()
      if (!name) throw new HttpError(400, 'name is required')
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) throw new HttpError(400, 'Invalid profile name: lowercase letters, numbers, hyphens, underscores only')
      const cloneFrom = input.clone_from === null || input.clone_from === undefined ? null : str(input.clone_from).trim()
      if (cloneFrom !== null && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(cloneFrom)) throw new HttpError(400, 'Invalid clone_from name')
      const baseUrl = str(input.base_url).trim() || null
      if (baseUrl && !/^https?:\/\//.test(baseUrl)) throw new HttpError(400, 'base_url must start with http:// or https://')
      const created = await ctx.deps.profiles.create({ name, clone_from: cloneFrom, clone_config: pyBool(input.clone_config), base_url: baseUrl, api_key: str(input.api_key).trim() || null, default_model: str(input.default_model).trim() || null, model_provider: str(input.model_provider).trim() || null, inherit_credentials: input.inherit_credentials === true })
      return { ok: true as const, profile: created.profile as never, ...(created.warnings.length ? { warnings: created.warnings } : {}), ...(created.inherited.length ? { inherited: created.inherited } : {}) }
    }),
    update: os.profiles.update.handler(async ({ input, context: { ctx } }) => {
      if (!(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage profiles')
      const name = input.name.trim()
      if (!name) throw new HttpError(400, 'name is required')
      const profile = await ctx.deps.profiles.update(name, { display_name: input.display_name, description: input.description }, activeProfileName(ctx))
      return { ok: true as const, profile: profile as never }
    }),
    delete: os.profiles.delete.handler(async ({ input, context: { ctx } }) => {
      if (!(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to manage profiles')
      const name = str(input.name ?? input.profile).trim()
      if (!name) throw new HttpError(400, 'name is required')
      const active = activeProfileName(ctx)
      const result = await ctx.deps.profiles.delete(name, active)
      // A client scoped to the profile it just deleted goes back to `default`; a later write under the stale cookie
      // would otherwise recreate `profiles/<name>` through the config writer.
      if (active === name) ctx.queueCookie(await buildProfileCookie(ctx, 'default', ctx.trusted.cookieValue ?? null))
      return result
    }),
  },
  models: {
    picker: os.models.picker.handler(({ input, context: { ctx } }) => ctx.deps.catalog.settingsModelPicker(home(ctx), activeProfileName(ctx), input)),
    hidden: os.models.hidden.handler(({ input, context: { ctx } }) => modelPreferenceWrite(async () => ({ ok: true as const, hidden_models: await ctx.deps.settings.setModelHidden(modelPreferenceProfile(ctx, input.profile), canonicalModelPreference(input), input.hidden) }))),
    list: os.models.list.handler(async ({ input, context: { ctx } }) => {
      const freshness = str(input.freshness).trim().toLowerCase()
      if (freshness && freshness !== 'session_visit') throw new HttpError(400, `unknown models freshness: ${freshness}`)
      const catalog = await ctx.deps.catalog.pickerModels(home(ctx), activeProfileName(ctx))
      return (input.q?.trim() ? searchedCatalog(catalog, input.q) : catalog) as never
    }),
    live: os.models.live.handler(({ input, context: { ctx } }) => ctx.deps.catalog.liveModels(home(ctx), str(input.provider)) as never),
    refresh: os.models.refresh.handler(async ({ input, context: { ctx } }) => {
      const provider = str(input.provider).trim().toLowerCase() || null
      ctx.deps.catalog.invalidate(home(ctx), provider ?? undefined, { preserveConfirmed: true })
      ctx.deps.agentConfig.invalidate(home(ctx))
      // The Agent keeps its own catalog cache; a provider refresh reaches past it.
      if (provider) await ctx.deps.catalog.liveModelIds(home(ctx), provider, { force: true })
      return { ok: true as const, provider, models: await ctx.deps.catalog.pickerModels(home(ctx), activeProfileName(ctx)) } as never
    }),
    favorite: os.models.favorite.handler(({ input, context: { ctx } }) => modelPreferenceWrite(async () => ({ ok: true as const, favorites: await ctx.deps.settings.setModelFavorite(modelPreferenceProfile(ctx, input.profile), canonicalModelPreference(input), input.favorite) }))),
    importFavorites: os.models.importFavorites.handler(async ({ input, context: { ctx } }) => ({ ok: true as const, ...(await ctx.deps.settings.importModelFavorites(modelPreferenceProfile(ctx, input.profile), input.favorites.map(canonicalModelPreference))) })),
    delegation: os.models.delegation.handler(async ({ context: { ctx }, input }) => {
      try {
        await ctx.deps.agentConfig.setDelegation(home(ctx), input)
        return await auxiliaryState(ctx) as never
      } catch (error) { throw refusedWrite(error) }
    }),
    auxiliary: os.models.auxiliary.handler(({ context: { ctx } }) => auxiliaryState(ctx) as never),
    fallback: os.models.fallback.handler(async ({ context: { ctx } }) => {
      const profileHome = home(ctx)
      // Labels are cosmetic: a catalog failure must not hide the verdicts.
      const [result, catalog] = await Promise.all([ctx.deps.agentConfig.fallbackCheck(profileHome), ctx.deps.catalog.models(profileHome).catch(() => undefined)])
      return fallbackCheckView(result, catalog)
    }),
    set: os.models.set.handler(async ({ input, context: { ctx } }) => {
      const scope = str(input.scope).trim()
      const provider = str(input.provider).trim() || 'auto'
      const model = str(input.model).trim()
      await requireOwnerForConnection(ctx, input.advanced)
      try {
        if (scope === 'auxiliary') {
          if (str(input.task).trim() === '__reset__' && !(await canManageServer(ctx))) throw new HttpError(403, 'An owner session is required to reset delegation settings')
          const saved = await setAuxiliaryModel(ctx.deps.agentConfig, home(ctx), str(input.task).trim(), { provider: input.provider, model: input.model, reasoning_effort: input.reasoning_effort, advanced: input.advanced }, auxEfforts(ctx))
          ctx.deps.catalog.invalidate()
          // The write is saved; a catalog failure only drops the refreshed state, and clients then reread it.
          const auxiliary = await auxiliaryState(ctx).catch(() => undefined)
          return { ...saved, ...(auxiliary ? { auxiliary: auxiliary as never } : {}) }
        }
        if (scope === 'main') return await setDefaultModel(ctx.deps.agentConfig, home(ctx), model, provider === 'auto' ? null : provider, input.advanced)
      } catch (error) {
        throw refusedWrite(error)
      } finally {
        ctx.deps.catalog.invalidate()
      }
      throw new HttpError(400, `unknown scope: ${scope}`)
    }),
    setDefault: os.models.setDefault.handler(async ({ input, context: { ctx } }) => {
      const provider = str(input.provider).trim().toLowerCase() === 'auto' ? null : input.provider ?? null
      await requireOwnerForConnection(ctx, input.advanced)
      try {
        return await setDefaultModel(ctx.deps.agentConfig, home(ctx), input.model, provider, input.advanced)
      } catch (error) {
        throw refusedWrite(error)
      } finally {
        ctx.deps.catalog.invalidate()
      }
    }),
  },
  providers: {
    list: os.providers.list.handler(async ({ input, context: { ctx } }) => {
      const payload = providerListing(await ctx.deps.catalog.providers(home(ctx)), input.q)
      // The install route is operator-only; a member's card keeps its explanation without the offer.
      if (payload.providers.some((row) => row.install_hint) && !(await canManageServer(ctx))) for (const row of payload.providers) delete row.install_hint
      return payload as never
    }),
    setKey: os.providers.setKey.handler(({ input, context: { ctx } }) => setProviderKey(ctx, str(input.provider).trim().toLowerCase(), input.api_key === null || input.api_key === undefined ? null : str(input.api_key).trim() || null)),
    delete: os.providers.delete.handler(async ({ input, context: { ctx } }) => {
      const pid = str(input.provider).trim().toLowerCase()
      // The YAML copy goes first and its failure is the response: a credential deletion is only "removed" once every
      // persisted source is clear. Provider detection canonicalises ids, so every alias block (`providers.ramp` for
      // `router`) must go too.
      const canonical = canonicaliseProviderId(pid)
      await ctx.deps.agentConfig.update(home(ctx), (c) => {
        let changed = false
        const providers = c.providers
        if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
          for (const [key, p] of Object.entries(providers as Dict)) {
            if (canonicaliseProviderId(key) !== canonical) continue
            if (p && typeof p === 'object' && 'api_key' in (p as Dict)) { Reflect.deleteProperty(p, 'api_key'); changed = true }
          }
        }
        const model = c.model
        if (model && typeof model === 'object' && !Array.isArray(model) && canonicaliseProviderId((model as Dict).provider) === canonical && 'api_key' in (model as Dict)) { Reflect.deleteProperty(model, 'api_key'); changed = true }
        return changed
      })
      return setProviderKey(ctx, pid, null)
    }),
    selfHosted: os.providers.selfHosted.handler(async ({ input, context: { ctx } }) => { const r = await ctx.deps.onboarding.selfHosted(input); ctx.deps.catalog.invalidate(); return r }),
    quota: os.providers.quota.handler(({ input, context: { ctx } }) => ctx.deps.catalog.quota(home(ctx), str(input.provider).trim() || null, { refresh: truthy(input.refresh) }) as never),
    quotas: os.providers.quotas.handler(({ input, context: { ctx } }) => quotasWithSidebar(ctx, { sourceId: str(input.source).trim() || null, refresh: truthy(input.refresh), provider: str(input.provider).trim() || null }) as never),
    resetCredits: os.providers.resetCredits.handler(async ({ input, context: { ctx } }) => {
      const body = await ctx.deps.catalog.resetCredits(home(ctx), activeProfileName(ctx), input.source)
      if (!body) throw new HttpError(404, 'Unknown OpenAI Codex quota source')
      return body
    }),
    redeemResetCredit: os.providers.redeemResetCredit.handler(async ({ input, context: { ctx } }) => {
      const body = await ctx.deps.catalog.redeemResetCredit(home(ctx), activeProfileName(ctx), input.source, input.credit_id, input.request_id)
      if (!body) throw new HttpError(404, 'Unknown OpenAI Codex quota source')
      return body
    }),
    costHistory: os.providers.costHistory.handler(({ input, context: { ctx } }) => {
      const parsed = Number.parseInt(str(input.days ?? '7').trim() || '7', 10)
      const days = Number.isFinite(parsed) ? Math.max(1, Math.min(parsed, 365)) : 7
      return ctx.deps.catalog.costHistory(home(ctx), str(input.provider).trim() || null, days) as never
    }),
  },
  envKeys: {
    list: os.envKeys.list.handler(({ input, context: { ctx } }) => listEnvKeys(ctx, input)),
    set: os.envKeys.set.handler(({ input, context: { ctx } }) => setEnvKey(ctx, input)),
    delete: os.envKeys.delete.handler(({ input, context: { ctx } }) => deleteEnvKey(ctx, input)),
  },
  reasoning: {
    get: os.reasoning.get.handler(async ({ input, context: { ctx } }) => {
      if (input.auxiliary_task !== undefined) {
        if (input.session_id !== undefined) throw new HttpError(400, 'Use either auxiliary_task or session_id')
        try {
          return { auxiliary_reasoning: await previewAuxiliaryReasoning(ctx.deps.agentConfig, home(ctx), input.auxiliary_task, input, auxEfforts(ctx)) } as never
        } catch (error) { throw refusedWrite(error) }
      }
      const config = await ctx.deps.agentConfig.read(home(ctx))
      // TAL-1647: a chat answers with its own effort for the model its turns run on; a chat Web keeps no record of reads the profile's.
      const chat = input.session_id === undefined ? null : await ctx.deps.sessions.visibleSessionRecord(input.session_id)
      return (chat ? chatReasoningStatus(ctx, config, chat) : reasoningStatus(config, effortsResolver(ctx), { ...requestedModel(ctx, input), baseUrl: input.base_url ?? null })) as never
    }),
    set: os.reasoning.set.handler(async ({ input, context: { ctx } }) => {
      const h = home(ctx)
      if (input.display !== undefined && input.display !== null) {
        const flag = str(input.display).trim().toLowerCase()
        let show: boolean
        if (['show', 'on', 'true', '1'].includes(flag)) show = true
        else if (['hide', 'off', 'false', '0'].includes(flag)) show = false
        else throw new HttpError(400, `display must be show|hide|on|off (got '${str(input.display)}')`)
        // A global display.show_reasoning overrides every gateway platform, so Web writes only its own platform key.
        const config = await ctx.deps.agentConfig.update(h, (c) => {
          const display = dict(c.display)
          const platforms = dict(display.platforms)
          platforms.webui = { ...dict(platforms.webui), show_reasoning: show }
          display.platforms = platforms
          c.display = display
        })
        return reasoningStatus(config, effortsResolver(ctx)) as never
      }
      if (input.service_tier !== undefined) {
        // TAL-1423: a chat's speed is that chat's alone; the profile's `model.service_tier` is only written by Settings.
        if (input.session_id === undefined) throw new HttpError(400, 'service_tier needs a session_id')
        const tier = input.service_tier
        const config = await ctx.deps.agentConfig.read(h)
        const chat = await setChatTraits(ctx, input.session_id, { service_tier: tier }, async (target) => {
          if (!(await chatSpeedTiers(ctx, config, target, true)).some((t) => t.service_tier === tier)) throw new HttpError(409, 'This speed is not available for the conversation\'s model', { code: 'speed_unsupported' })
        })
        return chatReasoningStatus(ctx, config, chat)
      }
      if (input.effort !== undefined && input.effort !== null) {
        const raw = str(input.effort).trim().toLowerCase()
        if (!validReasoningEffort(raw)) throw new HttpError(400, `Unknown reasoning effort '${str(input.effort)}'. Valid: none, ${VALID_REASONING_EFFORTS.join(', ')}.`)
        if (input.session_id !== undefined) {
          // TAL-1647: a chat's change is that chat's alone; the profile default stays as it was.
          const config = await ctx.deps.agentConfig.read(h)
          const chat = await setChatTraits(ctx, input.session_id, { reasoning_effort: raw }, raw === PERSISTENT_REASONING_EFFORT ? async (target) => {
            const [model, provider] = ctx.deps.sessions.turnModel(target)
            await assertPersistentOffered(ctx, config, { model, provider })
          } : undefined)
          return chatReasoningStatus(ctx, config, chat)
        }
        const routeOpts = { ...requestedModel(ctx, input), baseUrl: input.base_url ?? null }
        const config = await ctx.deps.agentConfig.update(h, async (c) => {
          if (raw === PERSISTENT_REASONING_EFFORT) await assertPersistentOffered(ctx, c, routeOpts)
          const agent = c.agent && typeof c.agent === 'object' && !Array.isArray(c.agent) ? (c.agent as Dict) : {}
          if (raw) agent.reasoning_effort = raw
          else Reflect.deleteProperty(agent, 'reasoning_effort')
          c.agent = agent
        })
        return reasoningStatus(config, effortsResolver(ctx), routeOpts) as never
      }
      throw new HttpError(400, "reasoning: must supply 'display', 'effort' or 'service_tier'")
    }),
  },
  personalities: {
    list: os.personalities.list.handler(async ({ context: { ctx } }) => {
      const rows = await ctx.deps.agentConfig.agentPersonalities(home(ctx))
      return { personalities: rows.map(({ name, description }) => ({ name, description })), autocomplete_names: personalityAutocompleteNames(rows) }
    }),
    set: os.personalities.set.handler(async ({ input, context: { ctx } }) => {
      const sid = str(input.session_id).trim()
      if (!sid) throw new HttpError(400, 'Missing required field: session_id')
      if (input.name === undefined) throw new HttpError(400, 'Missing required field: name')
      let name = str(input.name).trim()
      if (!(await ctx.deps.sessions.sessionIdVisible(sid))) throw new HttpError(404, 'Session not found')
      let prompt = ''
      if (name) {
        const found = findPersonality(await ctx.deps.agentConfig.agentPersonalities(home(ctx)), name)
        // TAL-612: `none`, `default`, and `clear` clear it unless a personality has that name.
        if (found) [name, prompt] = [found.name, found.prompt]
        else if (CLEAR_PERSONALITY.has(name.toLowerCase())) name = ''
        else throw new HttpError(404, `Personality "${name}" not found`)
      }
      const personality = await ctx.deps.sessions.setPersonality(sid, name || null)
      return { ok: true as const, personality, prompt }
    }),
  },
  onboarding: {
    status: os.onboarding.status.handler(async ({ context: { ctx } }) => await ctx.deps.onboarding.status() as never),
    setup: os.onboarding.setup.handler(async ({ input, context: { ctx } }) => {
      if (!(await onboardingGateAllows(ctx))) throw new HttpError(403, 'Onboarding setup is only available from local networks when auth is not enabled. To bypass this on a remote server, set TALARIA_WEB_ONBOARDING_OPEN=1.')
      const result = await ctx.deps.onboarding.setup(input)
      ctx.deps.catalog.invalidate()
      return result
    }),
    complete: os.onboarding.complete.handler(async ({ context: { ctx } }) => {
      if (!(await onboardingGateAllows(ctx))) throw new HttpError(403, 'Onboarding is only available from local networks when auth is not enabled. To bypass this on a remote server, set TALARIA_WEB_ONBOARDING_OPEN=1.')
      return (await ctx.deps.onboarding.complete()) as never
    }),
    probe: os.onboarding.probe.handler(async ({ input, context: { ctx } }) => {
      if (!(await onboardingGateAllows(ctx))) throw new HttpError(403, 'Onboarding probe is only available from local networks when auth is not enabled. To bypass this on a remote server, set TALARIA_WEB_ONBOARDING_OPEN=1.')
      try {
        return await ctx.deps.onboarding.probe(str(input.base_url), str(input.api_key).trim() || null)
      } catch (error) {
        throw new HttpError(500, `probe failed: ${str((error as Error).message)}`)
      }
    }),
    oauthStart: os.onboarding.oauthStart.handler(async ({ input, context: { ctx } }) => {
      if (!(await onboardingGateAllows(ctx))) throw new HttpError(403, OAUTH_GATE_DENIED)
      const raw = str(input.provider).trim()
      // A plugin key keeps its case; built-in provider ids are lowercase.
      const plugin = isPluginFlow(raw)
      const provider = plugin ? raw : raw.toLowerCase()
      if (!provider) throw new HttpError(400, 'provider is required')
      if (plugin) {
        // TAL-1276: like plugin settings, a plugin client's sign-in is the server owner's.
        if (!(await canManageServer(ctx))) throw new HttpError(403, 'Only the server owner can sign in to a plugin\'s OAuth client.')
      } else if (SUPPORTED_PROVIDER_SETUPS[provider]?.oauth_flow !== 'device_code') {
        const catalog = await ctx.deps.catalog.providers(home(ctx))
        if (!catalog.providers.some((row) => row.id === provider && row.device_login === true)) {
          throw new HttpError(400, `'${displayName(provider)}' does not sign in with a device code here. Run \`hermes auth\` in a terminal for it.`)
        }
      }
      const flow = await oauthCall(ctx, 'oauth.start', { profile_home: home(ctx), provider })
      if (plugin) rememberPluginFlow(flow.flow_id, home(ctx), flow)
      return {
        ok: true, flow_id: flow.flow_id, provider: flow.provider, status: flow.status, user_code: flow.user_code, verification_url: flow.verification_url, url: flow.verification_url,
        expires_in: flow.expires_in, interval: flow.interval, redirect_uri: flow.redirect_uri, authorize_host: flow.authorize_host, token_host: flow.token_host,
      }
    }),
    oauthCancel: os.onboarding.oauthCancel.handler(async ({ input, context: { ctx } }) => {
      if (!(await onboardingGateAllows(ctx))) throw new HttpError(403, OAUTH_GATE_DENIED)
      const flow = await oauthCall(ctx, 'oauth.cancel', { profile_home: home(ctx), flow_id: oauthFlowId(input.flow_id) })
      // The cancel answer is about the request: a flow that had already ended keeps its own ending.
      return { ...oauthView(flow), ok: flow.status === 'cancelled' }
    }),
    oauthPoll: os.onboarding.oauthPoll.handler(async ({ input, context: { ctx } }) => {
      if (!(await onboardingGateAllows(ctx))) throw new HttpError(403, OAUTH_GATE_DENIED)
      const flow = await oauthCall(ctx, 'oauth.poll', { profile_home: home(ctx), flow_id: oauthFlowId(input.flow_id) })
      // A new credential changes which providers and models the catalog lists.
      if (flow.status === 'approved') ctx.deps.catalog.invalidate()
      return oauthView(flow)
    }),
  },
})

/** A provider or speech engine key (TAL-2854) into the profile `.env` under `envVar`; `null` removes it. */
export async function writeApiKey(ctx: RequestContext, envVar: string, apiKey: string | null): Promise<void> {
  if (apiKey) {
    if (apiKey.includes('\n') || apiKey.includes('\r')) throw new HttpError(400, 'API key must not contain newline characters.')
    if (apiKey.length < 8) throw new HttpError(400, 'API key appears too short.')
  }
  // The running sidecar must confirm the change first: a credential the file no longer holds may not linger in it.
  try {
    await writeRuntimeCredential({ env: ctx.deps.config.env, sidecar: ctx.deps.sidecar, log: ctx.deps.log }, ctx.deps.isRootProfile(activeProfileName(ctx)), home(ctx), envVar, apiKey)
  } catch (error) {
    if (error instanceof RuntimeCredentialError) throw new HttpError(503, error.message)
    if (error instanceof EnvWriteError) throw new HttpError(error.status, `Failed to save API key: ${error.message}`, { condition: error.condition })
    throw new HttpError(400, `Failed to save API key: ${str((error as Error).message)}`)
  }
}

/** Python `set_provider_key`: `.env` write; `null` removes the key. */
async function setProviderKey(ctx: RequestContext, pid: string, apiKey: string | null): Promise<{ ok: true; provider: string; display_name: string; action: string }> {
  if (!pid) throw new HttpError(400, 'provider is required')
  if (OAUTH_PROVIDERS.has(pid)) throw new HttpError(400, `'${displayName(pid)}' uses OAuth authentication. Use \`hermes model\` in the terminal to configure it.`)
  const envVar = providerEnvVar(pid)
  if (!envVar) throw new HttpError(400, `Cannot configure API key for '${displayName(pid)}'. This provider does not have a known env var mapping.`)
  await writeApiKey(ctx, envVar, apiKey)
  ctx.deps.agentConfig.invalidate(home(ctx))
  ctx.deps.catalog.invalidate()
  return { ok: true, provider: pid, display_name: displayName(pid), action: apiKey ? 'updated' : 'removed' }
}

/** Preference capacity is a definitive client refusal; unrelated failures retain their normal status. */
async function modelPreferenceWrite<T>(write: () => Promise<T>): Promise<T> {
  try { return await write() }
  catch (error) { if (error instanceof RangeError) throw new HttpError(400, error.message); throw error }
}

/** A queued picker write must never migrate into the profile another window just selected. */
function modelPreferenceProfile(ctx: RequestContext, expected: string | undefined): string {
  const profile = activeProfileName(ctx)
  if (expected !== undefined && expected !== profile) throw new HttpError(409, 'The active profile changed. Reopen the model picker.')
  return profile
}

/** Older App favorites store catalog ids; split their provider qualification once, on the server. */
function canonicalModelPreference(value: ModelFavorite): ModelFavorite {
  const parsed = parseProviderQualifiedModel(value.model)
  if (!parsed) return { provider_id: value.provider_id, model: value.model }
  if (parsed[1] !== value.provider_id) throw new HttpError(400, 'Model and provider do not match')
  return { provider_id: value.provider_id, model: parsed[0] }
}
