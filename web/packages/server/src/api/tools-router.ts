/** Skills, memory, prompts, commands, notes, insights, logs, health, MCP, plugins, updates, diagnostics (Python `api/routes.py` handlers of the same paths). */
import type { InferContractRouterInputs } from '@orpc/contract'
import { implement } from '@orpc/server'
import { kanbanCall } from './automation-router.js'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { toolsContract, type GatewayLifecycle, type GatewayMode, type GatewayStatus, type PluginAutoUpdateView, type PluginIdleTaskView, type PluginOAuthClientView, type PluginSettingField, type SidecarMethodName, type SidecarParams, type SidecarResult } from '@maudecode/talaria-web-contracts'
import { HttpError, requireFields, type ApiContext } from './router.js'
import { requestSessionIdGuard } from './session-visibility.js'
import type { RequestContext } from '../http/context.js'
import { clientStreamKey } from './sse-routes.js'
import { activeProfileName, profilesMatch, ensureTrustedAuthSession, sessionCanManageServer, requestCanManageServer } from '../auth/gate.js'
import { currentChatReadiness, HttpFailure } from '../sessions/service.js'
import { SessionNotFound } from '../sessions/store.js'
import { stateDbSessionReadAsync } from '../sessions/state-db.js'
import { ConfigUnavailable, type Config, type Dict } from '../config/agent-config.js'
import { SidecarError } from '../sidecar/client.js'
import { createPrompt, deletePrompt, externalNotesEnabled, loadPrompts, readMemory, requestPromptRefresh, writeMemory, previewMemoryCompaction, applyMemoryCompaction, type MemoryWriteDeps } from '../tools/memory.js'
import { notesSources, notesSourcesFor, type NotesDeps } from '../tools/notes/registry.js'
import { NotesSourceError, type NotesSource } from '../tools/notes/source.js'
import { catalogNames, connectorOperation, connectorsPage, connectorTools, offeredMove, rememberCatalogNames } from '../tools/connectors.js'
import { rememberConnectorLogos } from '../sessions/tool-display.js'
import { resolveWikiLocation, wikiPages, type WikiLocation } from '../tools/wiki.js'
import { buildInsights } from '../tools/insights.js'
import { skillListing } from '../tools/skills.js'
import { canonicalExecCommand, classifyCommand, COMMAND_REGISTRY_UNAVAILABLE, commandCatalog, commandToken, SESSION_EXEC_COMMANDS, suggestCommands } from '../tools/commands.js'
import { spokenText } from './tools-raw.js'
import { searchSpeechVoices, setSpeechKey, setSpeechVoice, speechVoice } from '../tools/speech-voice.js'
import { agentHealth, applyDashboardConfig, dashboardConfig, dashboardStatus, forgetGatewayProbes, gatewayStatus, logCatalog, parseDashboardConfig, readLogTail, remoteGatewayBaseUrl, systemHealth } from '../tools/health.js'
import { EXTERNALLY_MANAGED } from '../tools/gateway-lifecycle.js'
import { assertAgentRestoreScope } from '../tools/agent-restore.js'
import { AgentBackupRunning, agentBackupRefusal, agentBackupStatus } from '../tools/agent-backup.js'
import { NOT_CONTROLLED, restartGateway } from '../tools/gateway-restart.js'
import { projectOsDashboard } from '../tools/project-os.js'
import { PluginSettingsInvalid, planPluginSettings, pluginSettingsView, serializePluginSettingsSave } from '../tools/plugin-settings.js'
import { checkPastedRedirect } from '../tools/plugin-oauth.js'
import { pluginListing } from '../tools/plugin-listing.js'
import { oauthCall, oauthView } from './settings-router.js'
import { credentialShadowed, RuntimeCredentialError, writeRuntimeCredential } from '../providers/runtime-env.js'
import { EnvWriteError, loadEnvFile } from '../providers/env-file.js'
import { loadGatewaySessionIdentityMap } from '../sessions/list.js'
import { gitBadge } from '../workspace/git.js'
import { sanitizeError } from '../workspace/media.js'
import { MeshyError } from '../tools/meshy.js'
import { dashboardScope } from '../tools/dashboard-plugins.js'
import { cachedUpdateCheck, isWebChannel, normalizeWebChannel, updatesCheckView, type UpdateProgress, type WebChannel } from '../tools/updates.js'
import { pyBool } from '../settings.js'
import { filterAsync, str } from '../util.js'
import { redactString } from '../redact.js'
import { isGatewayRestartNow, updateNotificationOwner } from '../tools/update-notifications.js'
import { updateNotificationScope } from './notification-scope.js'

const os = implement(toolsContract).$context<ApiContext>().use(requestSessionIdGuard)

function failure(error: unknown): never {
  if (error instanceof HttpError) throw error
  if (error instanceof HttpFailure) throw new HttpError(error.status, error.message, error.extra)
  if (error instanceof SessionNotFound) throw new HttpError(404, 'Session not found')
  if (error instanceof ConfigUnavailable) throw new HttpError(503, error.message)
  if (error instanceof SidecarError) throw new HttpError(error.condition === 'sidecar_unavailable' ? 503 : 500, error.message, { condition: error.condition })
  throw error
}

/** Handler boundary: contract outputs are pinned loose objects (index signatures), so the concrete return type is erased here like the `as never` casts elsewhere. */
async function run<T>(fn: () => Promise<T> | T): Promise<never> {
  try {
    return (await fn()) as never
  } catch (error) {
    return failure(error)
  }
}

const home = (ctx: RequestContext): string => ctx.deps.profileHome(activeProfileName(ctx))
/**
 * TAL-2717: the profile cookie is shared by every tab, so a page still showing another profile names the one its data came
 * from; a write naming a profile that is no longer active lands nowhere. Without `profile` (the App) the write goes as before.
 */
function activeHome(ctx: RequestContext, profile: string | undefined): string {
  const active = activeProfileName(ctx)
  if (profile !== undefined && !profilesMatch(ctx, profile, active)) throw new HttpError(409, `The active profile changed to ${active} in another tab. Nothing was saved.`, { condition: 'profile_changed' })
  return ctx.deps.profileHome(active)
}

/** TAL-1514: Meshy work for the active profile, aborted when the request goes away. */
function meshy<T>(ctx: RequestContext, fn: (signal: AbortSignal) => Promise<T>): Promise<never> {
  return run(async () => {
    try { return await untilClosed(ctx, fn) } catch (error) {
      if (error instanceof MeshyError) throw new HttpFailure(error.status, error.message)
      throw error
    }
  })
}

/** `fn` with a signal that aborts when the request goes away. */
async function untilClosed<T>(ctx: RequestContext, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController()
  const close = (): void => { abort.abort() }
  ctx.res.once('close', close)
  try { return await fn(abort.signal) } finally { ctx.res.off('close', close) }
}

/** Profile homes with an `stt.warm` in flight (TAL-916). */
const warmingHomes = new Set<string>()

function runningSidecar(ctx: RequestContext): NonNullable<ReturnType<RequestContext['deps']['sidecar']>> {
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) throw new HttpError(503, 'Hermes Agent sidecar is not running')
  return sidecar
}

/** The Agent registry rows the command catalog lists; null without the Agent, where the client commands still list. */
async function agentCommands(ctx: RequestContext): Promise<Parameters<typeof commandCatalog>[0] | null> {
  const sidecar = ctx.deps.sidecar()
  try {
    return sidecar ? (await sidecar.call('commands.registry', { profile_home: home(ctx) })).commands : null
  } catch {
    return null
  }
}

/** TAL-1338: the Agent registry rows, plus the quick commands the native owner of `sessionId` registers. */
async function sessionAgentCommands(ctx: RequestContext, sessionId: string | undefined): Promise<Parameters<typeof commandCatalog>[0] | null> {
  const agent = await agentCommands(ctx)
  const sid = str(sessionId).trim()
  if (agent === null || !sid) return agent
  const quick = await ctx.deps.sessions.owner?.quickCommands(sid).catch(() => null)
  return quick?.length ? [...agent, ...quick] : agent
}

/** One running command per principal and per profile; null when either is taken. */
function claimCommandSlots(ctx: RequestContext): (() => void) | null {
  const releasePrincipal = ctx.deps.commandSlots.claim(JSON.stringify(['principal', ctx.notificationOwner ?? clientStreamKey(ctx)]))
  const releaseProfile = releasePrincipal ? ctx.deps.commandSlots.claim(JSON.stringify(['profile', home(ctx)])) : null
  if (!releaseProfile) {
    releasePrincipal?.()
    return null
  }
  return () => { releaseProfile(); releasePrincipal?.() }
}

/** A slash command's sidecar failure: `notFound` is 404, bad input 400, the rest as `failure` maps them. */
function commandFailure(error: unknown, notFound: string, message: string): never {
  if (error instanceof SidecarError && error.condition === notFound) throw new HttpError(404, message)
  return inputFailure(error)
}

/** A sidecar refusal of bad input is 400; the rest as `failure` maps them. */
function inputFailure(error: unknown): never {
  if (error instanceof SidecarError && (error.condition === 'invalid_params' || error.code === -32602)) throw new HttpError(400, error.message)
  return failure(error)
}

type ToolsetsCatalog = SidecarResult<'toolsets.catalog'>

/**
 * TAL-2144: each row's `can_deselect`, whether its switch can change: an available row can be chosen, a chosen row can be
 * dropped (TAL-2282: even one that is unavailable now) unless it is the last. Available rows come first.
 */
function catalogRows(catalog: ToolsetsCatalog, needle = ''): ToolsetsCatalog {
  const selected = new Set(catalog.selected_toolsets)
  const toolsets = catalog.toolsets.map((row) => ({ ...row, can_deselect: selected.has(row.name) ? selected.size > 1 : row.available }))
  const shown = needle ? toolsets.filter((row) => row.name.toLowerCase().includes(needle) || row.description.toLowerCase().includes(needle)) : toolsets
  return { ...catalog, toolsets: [...shown.filter((row) => row.group === 'available'), ...shown.filter((row) => row.group !== 'available')] }
}

/** TAL-820: several profiles have third-party plugins and one of them loads its plugins into the shared sidecar process. */
async function pluginIsolationAdvisory(ctx: RequestContext): Promise<boolean> {
  if (ctx.deps.isolatedProfileMode()) return false
  const { profiles } = await runningSidecar(ctx).call('plugins.isolation', { base_home: ctx.deps.profileHome('default') })
  const withPlugins = profiles.filter((profile) => profile.third_party_plugins > 0)
  return withPlugins.length > 1 && withPlugins.some((profile) => profile.isolation === 'in_process')
}

/** TAL-806: the active profile's plugins that declare settings; none on an Agent without the settings module. */
async function pluginSettingsList(ctx: RequestContext) {
  const result = await runningSidecar(ctx).call('plugins.settings', { profile_home: home(ctx) })
  return result.plugins.map((entry) => ({ key: entry.key, fields: pluginSettingsFieldsView(ctx, entry.fields) }))
}

/** TAL-1276: each plugin's declared OAuth clients by key; empty on an Agent without plugin OAuth. */
async function pluginOAuthClients(ctx: RequestContext) {
  const result = await runningSidecar(ctx).call('plugins.oauth_status', { profile_home: home(ctx) })
  return new Map(result.supported ? result.plugins.map((entry) => [entry.key, entry.clients.map((client) => ({ ...client, can_sign_out: client.state !== 'logged_out' }))]) : [])
}

/** TAL-2664: an ISO time the Agent wrote, as UTC; null when it does not parse. */
const isoOrNull = (value: string | null): string | null => {
  const time = value ? Date.parse(value) : Number.NaN
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}

/** TAL-2664: one idle task as Settings shows it; the server decides its status, its next due time and whether it can be paused. */
function pluginIdleTaskView(state: SidecarResult<'plugins.idle_task_set_paused'>, editable: boolean): PluginIdleTaskView {
  return {
    name: state.task, status: state.paused ? 'paused' : !state.seeded ? 'not_seeded' : state.last_status ?? 'waiting', paused: state.paused,
    run_count: state.run_count, last_run_at: isoOrNull(state.last_run_at), next_due_at: state.paused || !state.seeded ? null : isoOrNull(state.next_due_at),
    interval_hours: state.interval_hours, last_result: state.last_result, can_pause: editable && state.seeded,
  }
}

/** TAL-2664: each plugin's idle tasks by key, and who runs them: the gateway's housekeeping, or nothing. An unreadable gateway reads as none. */
async function pluginIdleTasks(ctx: RequestContext, editable: boolean) {
  const result = await runningSidecar(ctx).call('plugins.idle_tasks', { profile_home: home(ctx) })
  const byKey = new Map<string, PluginIdleTaskView[]>()
  if (!result.supported) return { runner: 'unsupported' as const, byKey }
  for (const state of result.tasks) byKey.set(state.plugin, [...byKey.get(state.plugin) ?? [], pluginIdleTaskView(state, editable)])
  const running = await currentGatewayStatus(ctx).then((status) => status.running, () => false)
  return { runner: running ? 'gateway' as const : 'none' as const, byKey }
}

/** TAL-1914: the switch's state and why it has no effect. An unreadable gateway reads as none. */
async function pluginAutoUpdateView(ctx: RequestContext, state: { auto_apply: boolean; check_hours: number }): Promise<PluginAutoUpdateView> {
  const running = await currentGatewayStatus(ctx).then((status) => status.running, () => false)
  return { auto_apply: state.auto_apply, check_hours: state.check_hours, inactive_reason: !running ? 'no_gateway' : state.check_hours === 0 ? 'checks_off' : null }
}

/** TAL-2664: a pause or resume the Agent refused, as the HTTP status the route names. */
const IDLE_TASK_STATUS: Record<string, number> = { idle_task_not_found: 404, idle_task_not_saved: 409, idle_tasks_unsupported: 503 }

/** TAL-1914: the Agent's refusal on any plugin update route. */
function throwPluginUpdateError(error: unknown): never {
  if (error instanceof SidecarError) {
    if (error.condition === 'plugin_not_found') throw new HttpError(404, error.message)
    if (['plugin_update_refused', 'plugin_update_consent_changed'].includes(error.condition)) throw new HttpError(409, error.message, { condition: error.condition })
  }
  throw error
}

const pluginSettingsFieldsView = (ctx: RequestContext, fields: PluginSettingField[]) => {
  const rootProfile = ctx.deps.isRootProfile(activeProfileName(ctx))
  return pluginSettingsView(fields, (envVar) => credentialShadowed(ctx.deps.config.env, rootProfile, envVar))
}

/** A refusal that proves nothing was written; a timeout or a sidecar exit leaves the outcome unknown. */
const definitiveRefusal = (error: unknown): boolean =>
  error instanceof SidecarError ? ['plugin_settings_managed', 'plugin_settings_changed', 'plugin_not_found'].includes(error.condition) || error.code === -32602
    : error instanceof EnvWriteError ? error.condition !== 'sidecar_unavailable'
    : error instanceof RuntimeCredentialError

/** TAL-818: a sidecar `connectors.*` condition as the HTTP status the contract names; the body's `code` is the condition. */
const CONNECTOR_STATUS: Record<string, number> = {
  connectors_unavailable: 404, connector_not_found: 404, connection_not_found: 404, operation_not_found: 404,
  connectors_sign_in: 403, connectors_forbidden: 403, policy_invalid: 400, connectors_failed: 502,
  policy_conflict: 409, connectors_org_required: 409, operation_settled: 409, operation_refused: 409,
}

async function connectorCall<M extends SidecarMethodName>(ctx: RequestContext, method: M, params: Omit<SidecarParams<M>, 'profile_home'>): Promise<SidecarResult<M>> {
  try {
    // A connect waits up to 31 s for its link; every portal request inside a call is bounded at 30 s.
    return await runningSidecar(ctx).call(method, { ...params, profile_home: home(ctx) } as SidecarParams<M>, { timeoutMs: 90_000 })
  } catch (error) {
    const status = error instanceof SidecarError ? CONNECTOR_STATUS[error.condition] : undefined
    if (status !== undefined) throw new HttpError(status, (error as Error).message, { code: (error as SidecarError).condition })
    if (error instanceof SidecarError && error.code === -32602) throw new HttpError(400, error.message)
    throw error
  }
}

/** The catalog's app names for the active profile: the last page read's, else one catalog read; none when it fails. */
async function connectorNames(ctx: RequestContext): Promise<Record<string, string>> {
  return catalogNames(home(ctx)) ?? await connectorCall(ctx, 'connectors.catalog', {}).then((r) => rememberCatalogNames(home(ctx), r.connectors), () => ({}))
}

/** An operation as the contract shows it, with the apps' catalog names. */
const operationView = async (ctx: RequestContext, snapshot: SidecarResult<'connectors.operation'>) => connectorOperation(snapshot, await connectorNames(ctx))

/** TAL-1317: the canonical owner a view's `owner` names, or null for a direct operation. */
function connectionOwner(ctx: RequestContext, { session_id, authority_epoch }: { session_id?: string | undefined; authority_epoch?: number | undefined }) {
  if (session_id === undefined && authority_epoch === undefined) return null
  if (session_id === undefined || authority_epoch === undefined) throw new HttpError(400, 'session_id and authority_epoch name one owner together')
  const gateway = ctx.deps.sessions.owner
  if (!gateway) throw new HttpError(503, 'Native owner connection unavailable')
  return { gateway, session_id, authority_epoch }
}

/** Read failures never create an identity. Auth refusals become a page sign-in state; unreadable rules fail closed. */
const connectorRead = <M extends 'connectors.catalog' | 'connectors.accounts' | 'connectors.policy.get'>(ctx: RequestContext, method: M): Promise<{ value: SidecarResult<M> | null; error: string | null; signInRequired: boolean }> =>
  connectorCall(ctx, method, {} as Omit<SidecarParams<M>, 'profile_home'>).then((value) => ({ value, error: null, signInRequired: false }), (error: unknown) => {
    if (error instanceof HttpError && (method === 'connectors.policy.get' || error.data?.code === 'connectors_sign_in')) {
      return { value: null, error: error.message, signInRequired: error.data?.code === 'connectors_sign_in' }
    }
    throw error
  })

const health = (ctx: RequestContext): Promise<Dict> => agentHealth({ env: ctx.deps.config.env, hermesHome: ctx.deps.config.hermesHome, profileHome: () => home(ctx), fetch: () => ctx.deps.fetch, now: ctx.deps.nowSeconds })
/** TAL-2162: the gateway probe reports the Agent down; a failed probe is not a verdict. */
const gatewayDown = (ctx: RequestContext): Promise<boolean> => health(ctx).then((h) => h.alive === false, () => false)

/**
 * TAL-805: the active profile's gateway mode from sidecar `gateway.mode`; null for a remote gateway. A named profile never
 * borrows the root's health: when the sidecar cannot answer, it reads `stopped`, while the root profile reads null and keeps
 * its health. The root profile's gateway in another container (`health` alive from its fresh runtime status) is invisible
 * to the sidecar's process checks, so it stays `own`.
 */
async function gatewayMode(ctx: RequestContext, health: Dict): Promise<GatewayMode | null> {
  if (remoteGatewayBaseUrl(ctx.deps.config.env) !== null) return null
  const sidecar = ctx.deps.sidecar()
  const name = activeProfileName(ctx)
  const isDefault = ctx.deps.isRootProfile(name)
  let mode: GatewayMode | null = null
  try {
    if (sidecar) mode = (await sidecar.call('gateway.mode', { profile_home: home(ctx), name, is_default: isDefault }, { timeoutMs: 10_000 })).gateway_mode
  } catch {
    mode = null
  }
  if (mode === null) return isDefault ? null : 'stopped'
  return mode === 'stopped' && isDefault && health.alive === true ? 'own' : mode
}

/** Python `_gateway_status_payload` for the active profile. */
async function currentGatewayStatus(ctx: RequestContext): Promise<GatewayStatus> {
  const sessionsPath = join(home(ctx), 'sessions', 'sessions.json')
  const probe = await health(ctx)
  const [mode, lifecycle] = await Promise.all([gatewayMode(ctx, probe), ctx.deps.gatewayLifecycle(home(ctx))])
  return gatewayStatus(probe, loadGatewaySessionIdentityMap(sessionsPath), sessionsPath, mode, lifecycle)
}

/**
 * TAL-1627: every lifecycle entry point asks first. A Gateway Web does not control is refused with a typed 409 before any
 * sidecar lock or CLI runs. Each dispatch then clears the probe cache, so the status it returns reads the Gateway afresh.
 */
async function controlledGateway<T>(ctx: RequestContext, action: 'start' | 'stop' | 'restart', run: () => Promise<T>): Promise<T> {
  const lifecycle: GatewayLifecycle = await ctx.deps.gatewayLifecycle(home(ctx))
  if (!lifecycle.managed) throw new HttpError(409, EXTERNALLY_MANAGED, { ok: false, code: 'gateway_externally_managed', action, lifecycle })
  return run()
}

const GATEWAY_ACTION_TIMEOUT_S = 60

/** Python `_handle_gateway_lifecycle` through sidecar `gateway.control`: 409 busy, 504 timeout, 500 failure; only the Agent's first error line (`reason`) leaves the server, never its CLI output (TAL-884). */
async function gatewayAction(ctx: RequestContext, action: 'start' | 'stop' | 'restart'): Promise<Dict> {
  return controlledGateway(ctx, action, () => runGatewayAction(ctx, action))
}

async function runGatewayAction(ctx: RequestContext, action: 'start' | 'stop' | 'restart'): Promise<Dict> {
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) throw new HttpError(500, 'Hermes Agent sidecar is not running', { ok: false, action })
  let outcome
  try {
    // A restart drains the old gateway for the Agent's own exit budget (TAL-894): the sidecar picks that wait, and the call has no deadline (TAL-980).
    outcome = action === 'restart'
      ? await sidecar.call('gateway.control', { profile_home: home(ctx), action, interrupt: true }, { timeoutMs: 0 })
      : await sidecar.call('gateway.control', { profile_home: home(ctx), action, interrupt: true, background_wait_seconds: GATEWAY_ACTION_TIMEOUT_S }, { timeoutMs: 300_000 })
  } catch (error) {
    throw new HttpError(500, sanitizeError(error), { ok: false, action })
  } finally {
    forgetGatewayProbes()
  }
  if (outcome.status === 'busy_live_work') throw new HttpError(409, outcome.reason || 'The gateway still has live work.', { ok: false, action })
  if (outcome.status === 'busy') throw new HttpError(409, 'Another gateway action is already in progress; try again shortly.', { ok: false, action })
  if (outcome.timed_out) throw new HttpError(504, outcome.message, { ok: false, action })
  if (outcome.status === 'failed' && outcome.returncode !== undefined) {
    const error = outcome.reason ? `Gateway ${action} failed: ${outcome.reason}` : `Gateway ${action} failed with exit code ${String(outcome.returncode)}`
    throw new HttpError(500, error, { ok: false, action, returncode: outcome.returncode })
  }
  if (outcome.status === 'failed') throw new HttpError(500, outcome.message, { ok: false, action })
  return { ok: true, action, message: `Gateway ${action} completed.`, status: await currentGatewayStatus(ctx) }
}

const principalHash = (...parts: string[]): string => createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex')

/** TAL-1563: a replay belongs to the authenticated owner and the profile that admitted it. */
async function replayScope(ctx: RequestContext): Promise<{ owner: string; profile: string }> {
  return { owner: updateNotificationOwner(await ensureTrustedAuthSession(ctx)), profile: activeProfileName(ctx) }
}
const replayRedact = (ctx: RequestContext) => (text: string): string => redactString(text, ctx.deps.sessions.deps.redactEnabled())

async function inboxScope(ctx: RequestContext, tab: string | undefined, includeCron: boolean) {
  const scope = await updateNotificationScope(ctx, tab)
  return includeCron ? ctx.deps.crons.reconcileCompletions(scope) : scope
}

async function applyWithNotification(
  ctx: RequestContext,
  input: InferContractRouterInputs<typeof toolsContract>['updates']['apply'],
  action: 'apply' | 'force' | 'clearLock',
): Promise<Dict> {
  const target = updateTarget(input.target)
  const confirmed = input.confirmed_agent_revision !== undefined || input.agent_refresh_token !== undefined || input.confirmed_web_version !== undefined
  const scope = await updateNotificationScope(ctx, input.tab_id)
  const active = ctx.deps.updateNotifications.activeUpdate(scope, target)
  if (active) (await ctx.deps.updateNotifications.watch(scope, active.id))
  if (active && (active.phase === 'applying' || active.phase === 'restarting' || active.phase === 'verifying' || active.phase === 'recovering')) {
    return { ok: false, status: 'already_in_progress', message: 'Update already in progress', notification_id: active.id }
  }
  const notification = active ?? (await ctx.deps.updateNotifications.begin(scope, target))
  if (active?.phase === 'awaiting_confirmation' && confirmed) (await ctx.deps.updateNotifications.transition(notification.id, 'applying'))
  // TAL-1138: the gateways running before an Agent update; the update's check needs a new process for each.
  const gatewaysBefore = target === 'agent' ? await ctx.deps.gatewayRestarts.gateways(scope.profile).catch(() => []) : []
  try {
    const options = { operationId: notification.id,
      onTransaction: (baseline: string, selected: string) => ctx.deps.updateNotifications.bindAgentOperation(notification.id, baseline, selected),
      onFailure: (detail: unknown, identity?: { revision: string | null; version: string | null }) => ctx.deps.updateNotifications.handoffAgentRecovery(notification.id, detail, identity),
      agentChannel: input.agent_channel, confirmedRevision: input.confirmed_agent_revision, version: input.version, refreshToken: input.agent_refresh_token, mutationIntent: principalHash(scope.owner, scope.profile, notification.id),
      // TAL-1629: an Update anyway confirmation belongs to the operator and profile it was offered to.
      operator: principalHash(scope.owner, scope.profile), interruptToken: input.interrupt_token, confirmedWebVersion: input.confirmed_web_version,
      // TAL-1429, TAL-2841: the Updating dialog follows each job step and what it waits for; a lost write only delays that.
      onProgress: (event: UpdateProgress) => { ctx.deps.updateNotifications.progress(notification.id, event).catch(() => undefined) } }
    const result = action === 'apply' ? await ctx.deps.updates.apply(target, bodyChannel(input.channel), () => true, options)
      : action === 'force' ? await ctx.deps.updates.force(target, bodyChannel(input.channel), options)
        : await ctx.deps.updates.clearLock(target, options)
    const verifiedIdentity = typeof result.verified_revision === 'string'
      ? { revision: result.verified_revision, version: typeof result.verified_version === 'string' ? result.verified_version : null }
      : undefined
    if (result.recovery_only === true) {
      await ctx.deps.updateNotifications.transition(notification.id, 'unknown', null, verifiedIdentity, `Retained Agent recovery was attempted. The requested update outcome is unverified. ${str(result.message)}`)
      return { ...result, ok: false, notification_id: notification.id }
    }
    if (result.recovery_pending === true) return { ...result, notification_id: notification.id }
    if (result.confirmation_required === true) (await ctx.deps.updateNotifications.transition(notification.id, 'awaiting_confirmation', null, verifiedIdentity, result.message))
    else if (result.restart_blocked === true) (await ctx.deps.updateNotifications.transition(notification.id, 'blocked', null, verifiedIdentity, result.message))
    else if (result.ok !== true) (await ctx.deps.updateNotifications.transition(notification.id, 'failed', null, verifiedIdentity, result.message || result.error))
    else if (target === 'webui' && result.restart_scheduled === true) {
      await ctx.deps.updateNotifications.transition(notification.id, 'restarting', str(result.sourceRevision || result.candidate_revision), verifiedIdentity)
    } else if (target === 'agent' && result.gateway_restart === 'resumed') {
      // TAL-1138: the native updater restarted the gateways inside its writer pause. Agent responding still needs the
      // new gateway processes and a current Agent runtime; a scheduled Web restart runs that check from the new server.
      // TAL-1627: the updater restarts only the local gateways it paused; a monitored Gateway Web does not control is named as not restarted.
      const controlled = await ctx.deps.gatewayLifecycle(home(ctx)).then((lifecycle) => lifecycle.managed, () => false)
      const detail = [result.stash_conflict === true ? str(result.message) : null, controlled ? null : NOT_CONTROLLED].filter(Boolean).join('\n\n') || null
      await ctx.deps.updateNotifications.recordGatewayBaseline(notification.id, gatewaysBefore)
      await ctx.deps.updateNotifications.transition(notification.id, 'verifying', null, verifiedIdentity, detail)
      if (result.restart_scheduled === true) (await ctx.deps.updateNotifications.markWebRestart(notification.id))
      else void ctx.deps.gatewayRestarts.verify(notification.id, scope.profile, gatewaysBefore, detail)
    } else if (result.gateway_restart === 'waiting_for_idle' || (target === 'agent' && ctx.deps.gatewayRestarts.pendingId() !== null)) {
      // TAL-953: the gateway restarts once its own work drains. A restart already waiting covers this update too, and a
      // repeated request that found the Agent current follows that wait rather than reporting success before it.
      const detail = result.stash_conflict === true ? str(result.message) : null
      await ctx.deps.updateNotifications.transition(notification.id, 'waiting_for_idle', null, verifiedIdentity, detail)
      // TAL-1138: a scheduled Web restart goes first, and the restarted server resumes this wait.
      if (result.restart_scheduled === true && ctx.deps.gatewayRestarts.pendingId() === null) {
        await ctx.deps.updateNotifications.markWebRestart(notification.id)
        return { ...result, notification_id: notification.id }
      }
      const pending = (await ctx.deps.gatewayRestarts.schedule(notification.id, scope.profile, detail))
      if (pending !== notification.id) (await ctx.deps.updateNotifications.watch(scope, pending))
      return { ...result, notification_id: pending }
    } else {
      // A kept Agent stash needs the user's attention; its recovery commands ride on the success record.
      await ctx.deps.updateNotifications.transition(notification.id, 'succeeded', null, verifiedIdentity, result.stash_conflict === true ? result.message : undefined)
    }
    return { ...result, notification_id: notification.id }
  } catch (error) {
    const detail = error instanceof Error ? error.message : null
    if (!await ctx.deps.updateNotifications.handoffAgentRecovery(notification.id, detail)) await ctx.deps.updateNotifications.transition(notification.id, 'failed', null, undefined, detail)
    throw error
  }
}

/** Rate limiter keyed by client IP over a sliding window (Python `_csp_report_rate_limited` / `_client_event_rate_limited`). */
export class WindowLimiter {
  private readonly hits = new Map<string, number[]>()
  private readonly dropped = new Map<string, number>()
  constructor(private readonly windowSeconds: number, private readonly max: number, private readonly now: () => number = () => Date.now() / 1000) {}
  /** `onFirstDrop` runs for the first refusal of `key` in a window, so a caller logs a flood once (TAL-2216). */
  limited(key: string, onFirstDrop?: () => void): boolean {
    const now = this.now()
    const cutoff = now - this.windowSeconds
    if (this.hits.size > 4096) for (const [k, ts] of this.hits) if (!ts.some((t) => t >= cutoff)) this.hits.delete(k)
    const stamps = (this.hits.get(key) ?? []).filter((t) => t >= cutoff)
    if (stamps.length >= this.max) {
      this.hits.set(key, stamps)
      const last = this.dropped.get(key)
      if (last === undefined || last < cutoff) {
        if (this.dropped.size > 4096) for (const [k, t] of this.dropped) if (t < cutoff) this.dropped.delete(k)
        this.dropped.set(key, now)
        onFirstDrop?.()
      }
      return true
    }
    stamps.push(now)
    this.hits.set(key, stamps)
    return false
  }
}

const CLIENT_EVENT_FIELDS: Record<string, number> = { event: 64, source: 80, session_id: 128, stream_id: 128, visibility_state: 32, url_path: 256, reason: 160 }

/**
 * TAL-1829: an Agent update reason as Settings shows it. It quotes installer output, which can hold an index URL's credentials,
 * and non-owners read this list, so `api_redact_enabled` does not turn this off. The Agent and sidecar both cut a reason at 300
 * characters. A cut can leave `https://user:passw` with no `@` for the redactor to match, so a URL whose authority runs to the
 * end of a reason at that length is dropped.
 */
function pluginDisabledReason(reason: string): string {
  const masked = redactString(reason, true)
  return reason.length < 300 ? masked : masked.replace(/\S*:\/\/[^\s/]*$/, '…')
}

/** Python `_sanitize_client_event_payload`: bounded scalar metadata only. */
export function sanitizeClientEvent(payload: unknown): Dict {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { event: 'unknown' }
  const body = payload as Dict
  const out: Dict = {}
  for (const [field, limit] of Object.entries(CLIENT_EVENT_FIELDS)) {
    const raw = body[field]
    if (raw === null || raw === undefined) continue
    let text = str(raw).trim()
    if (!text) continue
    if (field === 'url_path') {
      let path: string
      try { path = new URL(text.slice(0, 1024), 'http://x').pathname || '/' } catch { path = text.split('?', 1)[0] ?? '/' }
      if (!path.startsWith('/')) path = '/' + path.replace(/^\/+/, '')
      text = path
    }
    out[field] = text.slice(0, limit)
  }
  // Python keeps `ready_state` (0..3, never a bool) and `online` (bool or a yes/no string) as typed values.
  const readyState = body.ready_state
  if (typeof readyState === 'number' && Number.isInteger(readyState) && readyState >= 0 && readyState <= 3) out.ready_state = readyState
  const online = body.online
  if (typeof online === 'boolean') out.online = online
  else if (typeof online === 'string') {
    const lowered = online.trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(lowered)) out.online = true
    else if (['false', '0', 'no', 'off'].includes(lowered)) out.online = false
  }
  if (!out.event) out.event = 'unknown'
  return out
}

async function memoryWorkspace(ctx: RequestContext, sessionId: string, workspace: string): Promise<string | null> {
  if (sessionId) {
    try {
      const session = (await ctx.deps.sessionStore.get(sessionId, { metadataOnly: true }))
      if (!ctx.deps.workspaces.profileSupportsLocalIo(session.profile)) return null
      const ws = str(session.workspace).trim()
      return ws ? ctx.deps.workspaces.resolvePath(ws, session.profile) : null
    } catch {
      return null
    }
  }
  const profile = activeProfileName(ctx)
  if (!ctx.deps.workspaces.profileSupportsLocalIo(profile)) return null
  const raw = workspace || (ctx.deps.config.env.TERMINAL_CWD ?? '') || (await ctx.deps.workspaces.lastWorkspace(profile))
  if (!raw) return null
  try { return (await ctx.deps.workspaces.resolveTrusted(raw, profile, await requestCanManageServer(ctx))) } catch { return null }
}

const notesDeps = (ctx: RequestContext): NotesDeps => ({ env: ctx.deps.config.env, fetch: ctx.deps.fetch, redact: ctx.deps.sessions.deps.redactEnabled(), home: ctx.deps.config.homeDir })

/**
 * The requested notes source (default `joplin`, matched case-insensitively): 404 while the drawer is disabled or for
 * an unknown id, 400 for an MCP server no adapter reads. `extra` rides on every refusal.
 */
async function notesSource(ctx: RequestContext, raw: string | undefined, extra: Dict): Promise<NotesSource> {
  const config = await ctx.deps.agentConfig.read(home(ctx))
  if (!externalNotesEnabled(ctx.deps.config.env, config)) throw new HttpError(404, 'External notes sources are disabled.', { source: 'disabled', ...extra })
  const id = str(raw).trim().toLowerCase() || 'joplin'
  const entry = notesSourcesFor(config, notesDeps(ctx)).find((e) => e.id.toLowerCase() === id)
  if (!entry) throw new HttpError(404, 'Unknown notes source', { source: id, ...extra })
  if (!entry.source) throw new HttpError(400, 'This notes source cannot be searched', { source: entry.id, ...extra })
  return entry.source
}

/** A provider failure answers 502 with its fixed message. */
async function notesCall<T>(source: NotesSource, extra: Dict, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof NotesSourceError) throw new HttpError(502, error.message, { source: source.id, ...extra })
    throw error
  }
}

/** Python `int(limit or 20)`, falling back to 20 for anything unparseable or zero. */
const notesLimit = (raw: string | undefined): number => (/^\s*[+-]?\d+\s*$/.test(raw ?? '') ? Number.parseInt(String(raw).trim(), 10) : 0) || 20

/** The wiki root for the active profile; an unreadable config.yaml falls through to the default. */
async function wikiLocation(ctx: RequestContext): Promise<WikiLocation> {
  const profileHome = home(ctx)
  const config: Config = await ctx.deps.agentConfig.read(profileHome).catch(() => ({}))
  return resolveWikiLocation(ctx.deps.config.env, profileHome, config, ctx.deps.config.homeDir)
}

/** TAL-819: the Agent's review handler per write; its message can quote the entry text an approval replaced or removed. */
async function reviewPendingWrites(ctx: RequestContext, verb: 'approve' | 'reject', input: { kind: 'skills' | 'memory'; writes: { id: string; revision: string }[] }) {
  const { results } = await runningSidecar(ctx).call(`write_approval.${verb}`, { profile_home: home(ctx), kind: input.kind, writes: input.writes })
  return { results: results.map((r) => ({ ...r, message: redactString(r.message, ctx.deps.sessions.deps.redactEnabled()) })) }
}

function memoryWriteDeps(ctx: RequestContext, profileHome: string): MemoryWriteDeps {
  return {
    key: ctx.deps.auth.signingKey(),
    check: (target, content) => runningSidecar(ctx).call('memory.check', { profile_home: profileHome, target, content }),
    write: (section, base, content) => runningSidecar(ctx).call('memory.write', { profile_home: profileHome, section, base, content }),
  }
}

export const toolsRouter = os.router({
  // TAL-2144: the menu's search and its Not available section, decided here so the client renders the rows as sent.
  toolsetsCatalog: os.toolsetsCatalog.handler(({ input, context: { ctx } }) => run(async () => {
    const catalog = await runningSidecar(ctx).call('toolsets.catalog', { profile_home: home(ctx), enabled_toolsets: input.toolsets })
    return catalogRows(catalog, input.q?.trim().toLowerCase())
  })),
  toolsetDefaults: os.toolsetDefaults.handler(({ context: { ctx } }) => run(async () => catalogRows(await runningSidecar(ctx).call('toolsets.defaults', { profile_home: home(ctx) })))),
  // The sidecar applies the one toggle to the saved list with the Agent's own saver; holding the per-file lock makes that
  // read-modify-write atomic against every other config.yaml write, so two toggles never overwrite each other.
  toolsetDefaultsSet: os.toolsetDefaultsSet.handler(({ input, context: { ctx } }) => run(async () => {
    const profileHome = home(ctx)
    let saved: ToolsetsCatalog | undefined
    await ctx.deps.agentConfig.update(profileHome, async () => {
      saved = await runningSidecar(ctx).call('toolsets.set_default', { profile_home: profileHome, name: input.name, enabled: input.enabled }).catch(inputFailure)
      return false
    })
    return catalogRows(saved!)
  })),
  skills: {
    revisions: os.skills.revisions.handler(({ input, context: { ctx } }) => run(async () => {
      const history = await ctx.deps.skills.revisions(home(ctx), input)
      const redact = (text: string) => redactString(text, ctx.deps.sessions.deps.redactEnabled())
      return { ...history, revisions: history.revisions.map((row) => ({ ...row, actor: row.actor === null ? null : redact(row.actor) })),
        selected: history.selected && { ...history.selected, content: redact(history.selected.content) },
        comparison: history.comparison && { ...history.comparison, diff: redact(history.comparison.diff) } }
    })),
    replayPlan: os.skills.replayPlan.handler(({ input, context: { ctx } }) => run(() => ctx.deps.skillReplays.plan(home(ctx), input, replayRedact(ctx)))),
    replays: os.skills.replays.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.skillReplays.list(await replayScope(ctx), input.name, replayRedact(ctx)))),
    replayStart: os.skills.replayStart.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.skillReplays.start(await replayScope(ctx), home(ctx), input, replayRedact(ctx)))),
    replayCancel: os.skills.replayCancel.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.skillReplays.cancel(await replayScope(ctx), input.id, replayRedact(ctx)))),
    list: os.skills.list.handler(({ input, context: { ctx } }) => run(async () => ({ ...skillListing(await ctx.deps.skills.list(home(ctx)), input.q, str(input.category).trim()), profile: activeProfileName(ctx) }))),
    usage: os.skills.usage.handler(({ context: { ctx } }) => run(() => ctx.deps.skills.usage(home(ctx)) as Promise<never>)),
    content: os.skills.content.handler(({ input, context: { ctx } }) => run(async () => {
      const name = str(input.name)
      if (!name) throw new HttpError(400, 'name required')
      const file = str(input.file)
      if (file) return ctx.deps.skills.linkedFile(home(ctx), name, file)
      // TAL-1649: naming a conversation makes a successful view one load in it; a library preview names none.
      const sid = str(input.session_id).trim()
      const fence = sid ? await ctx.deps.sessions.skillUseFence(sid) : null
      const data = await ctx.deps.skills.view(home(ctx), name)
      if (fence !== null && data.success === true) await ctx.deps.sessions.recordSkillUse(sid, [data.name], { generation: fence })
      return data
    })),
    save: os.skills.save.handler(({ input, context: { ctx } }) => run(() => {
      requireFields(input, 'name', 'content')
      return ctx.deps.skills.save(activeHome(ctx, input.profile), str(input.name), str(input.content), str(input.category))
    })),
    delete: os.skills.delete.handler(({ input, context: { ctx } }) => run(() => {
      if (input.name === undefined) throw new HttpError(400, 'Missing required field(s): name')
      return ctx.deps.skills.delete(activeHome(ctx, input.profile), str(input.name))
    })),
    toggle: os.skills.toggle.handler(({ input, context: { ctx } }) => run(() => {
      if (input.name === undefined || input.enabled === undefined) throw new HttpError(400, 'Missing required field(s): name, enabled')
      return ctx.deps.skills.toggle(activeHome(ctx, input.profile), str(input.name).trim(), pyBool(input.enabled))
    })),
    lock: os.skills.lock.handler(({ input, context: { ctx } }) => run(() => ctx.deps.skills.setLocked(activeHome(ctx, input.profile), input.name, input.locked))),
  },
  memory: {
    compactionPreview: os.memory.compactionPreview.handler(({ input, context: { ctx } }) => run(async () => {
      const profileHome = home(ctx)
      return previewMemoryCompaction(profileHome, await ctx.deps.agentConfig.read(profileHome), input.section, input.revision, {
        ...memoryWriteDeps(ctx, profileHome), now: ctx.deps.nowSeconds,
        complete: (messages) => runningSidecar(ctx).call('aux.complete', { profile_home: profileHome, task: 'compression', messages, main_fallback: false, max_tokens: 4096, temperature: 0.2 }, { timeoutMs: 60_000 }),
      })
    })),
    compactionApply: os.memory.compactionApply.handler(({ input, context: { ctx } }) => run(async () => {
      const profileHome = home(ctx)
      return applyMemoryCompaction(profileHome, await ctx.deps.agentConfig.read(profileHome), input.receipt, { ...memoryWriteDeps(ctx, profileHome), now: ctx.deps.nowSeconds })
    })),
    get: os.memory.get.handler(({ input, context: { ctx } }) => run(async () => {
      const config = await ctx.deps.agentConfig.read(home(ctx))
      return { ...await readMemory(home(ctx), config, (await memoryWorkspace(ctx, str(input.session_id), str(input.workspace))), ctx.deps.config.env, ctx.deps.sessions.deps.redactEnabled(), ctx.deps.auth.signingKey(), ctx.deps.git), profile: activeProfileName(ctx) } as never
    })),
    write: os.memory.write.handler(({ input, context: { ctx } }) => run(async () => {
      const section = input.section ?? input.target
      if (section === undefined || input.content === undefined) throw new HttpError(400, 'Missing required field(s): section, content')
      const profileHome = activeHome(ctx, input.profile)
      const saved = await writeMemory(profileHome, await ctx.deps.agentConfig.read(profileHome), str(section), str(input.content), input.revision, memoryWriteDeps(ctx, profileHome))
      // Only SOUL.md: a session's MEMORY.md and USER.md snapshot is frozen by design.
      if (saved.section === 'soul') await requestPromptRefresh(ctx.deps.sidecar(), profileHome, ctx.deps.log)
      return saved
    })),
  },
  pendingWrites: {
    list: os.pendingWrites.list.handler(({ input, context: { ctx } }) => run(async () => {
      // Without the Agent nothing can be reviewed, so the page shows no panel (the Agent's own status reports it down).
      const sidecar = ctx.deps.sidecar()
      const { enabled, items } = sidecar ? await sidecar.call('write_approval.pending', { profile_home: home(ctx), kind: input.kind }) : { enabled: false, items: [] }
      const redact = (text: string): string => redactString(text, ctx.deps.sessions.deps.redactEnabled())
      // Display text is redacted like the memory page; `revision` stays the sidecar's hash of the raw diff it rechecks.
      return { kind: input.kind, visible: items.length > 0, enabled, items: items.map((item) => ({ ...item, summary: redact(item.summary), diff: redact(item.diff) })) }
    })),
    approve: os.pendingWrites.approve.handler(({ input, context: { ctx } }) => run(() => reviewPendingWrites(ctx, 'approve', input))),
    reject: os.pendingWrites.reject.handler(({ input, context: { ctx } }) => run(() => reviewPendingWrites(ctx, 'reject', input))),
  },
  prompts: {
    list: os.prompts.list.handler(({ context: { ctx } }) => run(() => ({ prompts: loadPrompts(home(ctx)) }))),
    create: os.prompts.create.handler(({ input, context: { ctx } }) => run(() => ({ ok: true as const, prompt: createPrompt(home(ctx), str(input.text), str(input.label), ctx.deps.nowSeconds()) }))),
    delete: os.prompts.delete.handler(({ input, context: { ctx } }) => run(() => { deletePrompt(home(ctx), str(input.id).trim()); return { ok: true as const } })),
  },
  commands: {
    list: os.commands.list.handler(({ input, context: { ctx } }) => run(async () => {
      const commands = commandCatalog((await sessionAgentCommands(ctx, input.session_id)) ?? [], await sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx)))
      return { commands: input.prefix === undefined && input.client === undefined ? commands : suggestCommands(commands, input.prefix ?? '', input.client) }
    })),
    // TAL-1927: plain text needs neither the registry nor the owner check; the request guard already checked `session_id`.
    classify: os.commands.classify.handler(({ input, context: { ctx } }) => run(async () => {
      if (!commandToken(input.text)) return { kind: 'text' as const }
      const owner = await sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx))
      const decision = classifyCommand(input.text, await sessionAgentCommands(ctx, input.session_id), { owner, client: 'web' })
      if (!decision) throw new HttpError(503, COMMAND_REGISTRY_UNAVAILABLE)
      return decision
    })),
    exec: os.commands.exec.handler(({ input, signal, context: { ctx } }) => run(async () => {
      const typed = str(input.command).trim()
      if (!typed) throw new HttpError(400, 'command is required')
      // TAL-1577: a catalog's generated `_`/`-` alias runs as the command it names; only a name with a separator can be one.
      const sessionId = str(input.session_id).trim()
      const command = /^\/?[^\s_-]*[_-]/.test(typed) ? canonicalExecCommand(typed, (await sessionAgentCommands(ctx, sessionId)) ?? []) : typed
      const [, name = '', args = ''] = /^\/?(\S*)\s*([\s\S]*)$/.exec(command) ?? []
      // TAL-1274: an /autoprune answer typed in the composer withdraws the profile's open auto-prune question.
      const settled = async (output: string) => {
        if (name.toLowerCase() === 'autoprune') {
          const profile = activeProfileName(ctx)
          await ctx.deps.pruneAdvice.check(ctx.deps.isRootProfile(profile) ? 'default' : profile, home(ctx))
        }
        return { output }
      }
      // TAL-1338: a chat its native owner holds runs every command there, `/refine` included, under the owner's policy and
      // workspace. Nothing runs it here, and an outcome the owner did not confirm is never run again.
      const owner = ctx.deps.sessions.owner
      if (sessionId && owner && /^[A-Za-z][\w-]{0,63}$/.test(name)) {
        const release = claimCommandSlots(ctx)
        if (!release) throw new HttpError(429, 'Too many running commands; wait for one to finish.')
        let native: string | null
        try { native = await owner.command(sessionId, name, args.trim(), { serverOwner: await sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx)) }) } finally { release() }
        if (native !== null) return settled(native)
      }
      if (sessionId) (await ctx.deps.sessions.assertWritable(sessionId))
      // TAL-902: a session command runs on the chat's own agent (the request guard already checked the chat's profile).
      if (SESSION_EXEC_COMMANDS.has(name.toLowerCase())) {
        return { output: await ctx.deps.turns.refine(sessionId ? (await ctx.deps.sessionStore.get(sessionId)) : null, args.trim()) }
      }
      // TAL-904: a chat's command runs under that chat's session and the workspace its next turn would use. An unknown
      // chat (404) or a workspace that turn would refuse (400) refuses the command rather than run it half-bound.
      const chat = sessionId ? { session_id: sessionId, workspace: (await ctx.deps.sessions.turnWorkspace((await ctx.deps.sessionStore.get(sessionId, { metadataOnly: true })))) } : {}
      // Workspace resolution can yield to native adoption; recheck at the local execution boundary.
      if (sessionId) await ctx.deps.sessions.assertWritable(sessionId)
      const releaseSlots = claimCommandSlots(ctx)
      if (!releaseSlots) throw new HttpError(429, 'Too many running commands; wait for one to finish.')
      let output: string
      const controller = new AbortController()
      const prompts = new Set<string>()
      const cancel = () => {
        controller.abort()
        for (const id of prompts) ctx.deps.pending.resolveClarify(sessionId, id)
        prompts.clear()
      }
      signal?.addEventListener('abort', cancel, { once: true })
      ctx.res.once('close', cancel)
      if (signal?.aborted || ctx.res.destroyed) cancel()
      try {
        output = (await runningSidecar(ctx).call('commands.exec', { profile_home: home(ctx), command, ...chat }, {
          timeoutMs: 120_000,
          signal: controller.signal,
          onStream: (frame) => {
            if (!sessionId || controller.signal.aborted || !frame.data || typeof frame.data !== 'object') return
            const data = frame.data as Record<string, unknown>
            const id = str(data.clarify_id)
            if (!id || data.session_id !== sessionId) return
            if (frame.event === 'clarify') {
              prompts.add(id)
              ctx.deps.pending.submitClarify(sessionId, data, 'command')
              void ctx.deps.turns.announceClarifyHead(sessionId).catch((error: unknown) => { ctx.deps.log(`[commands] clarify announce failed: ${str((error as Error).message)}`) })
            } else if (frame.event === 'clarify_resolved' && prompts.delete(id)) ctx.deps.pending.resolveClarify(sessionId, id)
          },
        })).output
      } catch (error) {
        return commandFailure(error, 'command_not_found', 'Plugin command not found')
      } finally {
        releaseSlots()
        signal?.removeEventListener('abort', cancel)
        ctx.res.off('close', cancel)
        for (const id of prompts) ctx.deps.pending.resolveClarify(sessionId, id)
      }
      return settled(output)
    })),
    bundles: os.commands.bundles.handler(({ context: { ctx } }) => run(async () => {
      const sidecar = ctx.deps.sidecar()
      try {
        return { bundles: sidecar ? (await sidecar.call('commands.bundles', { profile_home: home(ctx) })).bundles : [] }
      } catch {
        return { bundles: [] }
      }
    })),
    resolveBundle: os.commands.resolveBundle.handler(({ input, context: { ctx } }) => run(async () => {
      const command = str(input.command).trim()
      if (!command) throw new HttpError(400, 'command is required')
      try {
        // TAL-1649: the skills a bundle loaded count in the conversation it names, under the generation captured first.
        const sid = str(input.session_id).trim()
        const fence = sid ? await ctx.deps.sessions.skillUseFence(sid) : null
        const result = await runningSidecar(ctx).call('commands.bundle_resolve', { profile_home: home(ctx), command }, { timeoutMs: 120_000 })
        if (fence !== null) await ctx.deps.sessions.recordSkillUse(sid, result.loaded_skills, { generation: fence })
        return result
      } catch (error) {
        return commandFailure(error, 'bundle_not_found', 'Bundle command not found')
      }
    })),
    resolveMoa: os.commands.resolveMoa.handler(({ input, context: { ctx } }) => run(async () => {
      try {
        return (await runningSidecar(ctx).call('commands.moa_preset', { profile_home: home(ctx), preset: str(input.preset).trim() || null })).moa
      } catch (error) {
        if (error instanceof SidecarError && error.condition === 'moa_unavailable') throw new HttpError(503, error.message)
        throw error
      }
    })),
  },
  notes: {
    sources: os.notes.sources.handler(({ context: { ctx } }) => run(async () => {
      const config = await ctx.deps.agentConfig.read(home(ctx))
      return notesSources(config, externalNotesEnabled(ctx.deps.config.env, config), notesDeps(ctx)) as never
    })),
    search: os.notes.search.handler(({ input, context: { ctx } }) => run(async () => {
      const source = await notesSource(ctx, input.source, { results: [] })
      const query = str(input.q).trim()
      return { source: source.id, query, results: await notesCall(source, { query, results: [] }, () => untilClosed(ctx, (signal) => source.search(query, notesLimit(input.limit), signal))) }
    })),
    item: os.notes.item.handler(({ input, context: { ctx } }) => run(async () => {
      const source = await notesSource(ctx, input.source, {})
      return { source: source.id, note: await notesCall(source, {}, () => source.item(str(input.id))) }
    })),
  },
  wiki: {
    status: os.wiki.status.handler(({ context: { ctx } }) => run(async () => wikiPages.status(await wikiLocation(ctx)))),
    browse: os.wiki.browse.handler(({ context: { ctx } }) => run(async () => wikiPages.browse(await wikiLocation(ctx)))),
    page: os.wiki.page.handler(({ input, context: { ctx } }) => run(async () => wikiPages.page(await wikiLocation(ctx), str(input.path)))),
  },
  insights: os.insights.handler(({ input, context: { ctx } }) => run(async () => {
    let entries: Dict[] = []
    try { entries = (await ctx.deps.sessionStore.readIndexEntries()) } catch { entries = [] }
    // TAL-48: insights cover only the sessions this request may see; Agent rows of other sessions are unowned.
    const sessions = ctx.deps.sessions
    entries = entries.filter((entry) => sessions.personMaySee(entry.owner_person_id))
    const visible = new Set(entries.map((entry) => str(entry.session_id)))
    const stateRows = async (cutoff: number) => filterAsync(await stateDbSessionReadAsync([], 'insightsSessionRows', join(home(ctx), 'state.db'), cutoff), async (row) => visible.has(str(row.session_id)) || await sessions.personMaySeeForeign(str(row.session_id)))
    return buildInsights(entries, input, ctx.deps.nowSeconds(), stateRows) as never
  })),
  logs: os.logs.handler(({ input, signal, context: { ctx } }) => run(async () => {
    // TAL-2139: this server's own logs cover every person and profile, so only the server owner reads them.
    const { env, stateDir, port } = ctx.deps.config
    const owner = await sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx))
    return readLogTail(logCatalog(home(ctx), owner ? { env, stateDir, port } : null), input, signal) as Promise<never>
  })),
  ops: {
    agent: os.ops.agent.handler(({ context: { ctx } }) => run(async () => { const [gateway, chat, lifecycle] = await Promise.all([health(ctx), currentChatReadiness(ctx.deps.sidecar(), ctx.deps.nowSeconds), ctx.deps.gatewayLifecycle(home(ctx))]); return { ...gateway, chat, gateway_lifecycle: lifecycle } })),
    system: os.ops.system.handler(({ context: { ctx } }) => run(() => systemHealth(ctx.deps.config.stateDir, ctx.deps.runtimeDiagnostics()) as never)),
    restart: os.ops.restart.handler(({ context: { ctx } }) => run(() => controlledGateway(ctx, 'restart', async () => {
      const sidecar = ctx.deps.sidecar()
      if (!sidecar) throw new HttpError(500, 'Hermes Agent sidecar is not running')
      const outcome = await restartGateway(sidecar, home(ctx), true).finally(forgetGatewayProbes)
      if (outcome.status === 'completed') return { ok: true as const, message: 'Gateway service restarted successfully' }
      if (outcome.status === 'busy') throw new HttpError(429, outcome.message || 'Restart already in progress. Please wait a moment and try again.')
      throw new HttpError(500, outcome.message || 'Internal error running restart')
    }))),
    dashboard: os.ops.dashboard.handler(({ context: { ctx } }) => run(async () => { const config: Dict = await ctx.deps.agentConfig.read(home(ctx)).catch(() => ({})); return dashboardStatus(config, ctx.deps.config.env, ctx.deps.fetch) as Promise<never> })),
    dashboardConfig: os.ops.dashboardConfig.handler(({ context: { ctx } }) => run(async () => dashboardConfig(await ctx.deps.agentConfig.read(home(ctx)).catch(() => ({}))))),
    saveDashboardConfig: os.ops.saveDashboardConfig.handler(({ input, context: { ctx } }) => run(async () => {
      const next = parseDashboardConfig(input)
      await ctx.deps.agentConfig.update(home(ctx), (config) => { applyDashboardConfig(config, next) })
      return next
    })),
    projectOs: os.ops.projectOs.handler(({ input, context: { ctx } }) => run(async () => {
      const profile = activeProfileName(ctx)
      return projectOsDashboard(str(input.board), {
        localIo: ctx.deps.workspaces.profileSupportsLocalIo(profile),
        lastWorkspace: (await ctx.deps.workspaces.lastWorkspace(profile)),
        boards: async () => (await kanbanCall(ctx, 'kanban.boards', { profile_home: home(ctx), include_archived: true })).boards,
        git: async (repoRoot) => gitBadge(await ctx.deps.git.status(repoRoot, { useCache: true })),
        cwd: process.cwd(),
      })
    })),
    shutdown: os.ops.shutdown.handler(({ context: { ctx } }) => run(() => {
      ctx.deps.log(`[shutdown-request] remote=${ctx.peer || 'unknown'} method=${ctx.method} path=${ctx.path.slice(0, 240)} ua=${(ctx.header('user-agent') ?? 'no-ua').replace(/[\x00-\x1f\x7f]+/g, '?').slice(0, 240)}`)
      ctx.deps.requestShutdown()
      return { status: 'shutting_down' as const }
    })),
  },
  gateway: {
    status: os.gateway.status.handler(({ context: { ctx } }) => run(() => currentGatewayStatus(ctx))),
    start: os.gateway.start.handler(({ context: { ctx } }) => run(() => gatewayAction(ctx, 'start'))),
    stop: os.gateway.stop.handler(({ context: { ctx } }) => run(() => gatewayAction(ctx, 'stop'))),
    restart: os.gateway.restart.handler(({ context: { ctx } }) => run(() => gatewayAction(ctx, 'restart'))),
  },
  agentBackup: {
    status: os.agentBackup.status.handler(({ context: { ctx } }) => run(() => agentBackupStatus(ctx))),
    create: os.agentBackup.create.handler(({ context: { ctx } }) => run(() => {
      const reason = agentBackupRefusal(ctx)
      if (reason) throw new HttpError(403, 'Only the root profile can back up the whole Agent home.', { code: 'agent_backup_unavailable', unavailable_reason: reason })
      try { ctx.deps.agentBackups.start(ctx.deps.profileHome('default')) } catch (error) {
        if (error instanceof AgentBackupRunning) throw new HttpError(409, error.message, { code: 'agent_backup_running' })
        throw error
      }
      return agentBackupStatus(ctx)
    })),
    restoreStatus: os.agentBackup.restoreStatus.handler(({ context: { ctx } }) => run(() => {
      assertAgentRestoreScope(ctx)
      return ctx.deps.agentRestores.status()
    })),
    restoreConfirm: os.agentBackup.restoreConfirm.handler(({ input, context: { ctx } }) => run(() => {
      assertAgentRestoreScope(ctx)
      return ctx.deps.agentRestores.confirm(input.id, ctx.deps.profileHome('default'))
    })),
    discard: os.agentBackup.discard.handler(({ input, context: { ctx } }) => run(() => {
      const reason = agentBackupRefusal(ctx)
      if (reason === 'named_profile' || reason === 'isolated_profile') throw new HttpError(403, 'Only the root profile can manage the Agent-home backup.', { code: 'agent_backup_unavailable', unavailable_reason: reason })
      ctx.deps.agentBackups.discard(input.id)
      return agentBackupStatus(ctx)
    })),
  },
  mcp: {
    servers: os.mcp.servers.handler(({ context: { ctx } }) => run(async () => ctx.deps.mcp.servers(home(ctx), await sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx))) as Promise<never>)),
    tools: os.mcp.tools.handler(({ input, context: { ctx } }) => run(() => ctx.deps.mcp.tools(home(ctx), input.q) as Promise<never>)),
    action: os.mcp.action.handler(({ input, context: { ctx } }) => run(async () => {
      const { name, ...body } = input
      const target = decodeURIComponent(name)
      if (body.delete === true) return ctx.deps.mcp.delete(home(ctx), target)
      if ('enabled' in body && !('url' in body) && !('command' in body)) return ctx.deps.mcp.toggle(home(ctx), target, body.enabled)
      return ctx.deps.mcp.update(home(ctx), target, body)
    })),
    toggle: os.mcp.toggle.handler(({ input, context: { ctx } }) => run(() => ctx.deps.mcp.toggle(home(ctx), decodeURIComponent(input.name), input.enabled))),
    update: os.mcp.update.handler(({ input, context: { ctx } }) => run(() => { const { name, ...body } = input; return ctx.deps.mcp.update(home(ctx), decodeURIComponent(name), body) as Promise<never> })),
    delete: os.mcp.delete.handler(({ input, context: { ctx } }) => run(() => ctx.deps.mcp.delete(home(ctx), decodeURIComponent(input.name)))),
  },
  connectors: {
    // Fails closed: no sidecar, or one that cannot answer, hides the page.
    available: os.connectors.available.handler(({ context: { ctx } }) => run(async () => ({ available: ctx.deps.sidecar() ? await connectorCall(ctx, 'connectors.available', {}).then((r) => r.available, () => false) : false }))),
    page: os.connectors.page.handler(({ context: { ctx } }) => run(async () => {
      if (!ctx.deps.sidecar() || !(await connectorCall(ctx, 'connectors.available', {})).available) return { available: false, connectors: [], policy_revision: null, rules_error: null, sign_in_required: false }
      const [catalog, accounts, policy] = await Promise.all([
        connectorRead(ctx, 'connectors.catalog'), connectorRead(ctx, 'connectors.accounts'), connectorRead(ctx, 'connectors.policy.get'),
      ])
      rememberCatalogNames(home(ctx), catalog.value?.connectors ?? [])
      // TAL-2199: the page waits briefly for the logos it shows inline; one still loading shows the connector icon.
      await Promise.race([rememberConnectorLogos(catalog.value?.connectors ?? [], ctx.deps.fetch), new Promise((resolve) => setTimeout(resolve, 2000).unref())])
      const page = connectorsPage(catalog.value?.connectors ?? [], accounts.value?.accounts ?? [], policy.value, policy.error,
        catalog.signInRequired || accounts.signInRequired || policy.signInRequired)
      // Accounts has already recorded native sightings, including connections made outside Web.
      return { ...page, sign_in_offer: await ctx.deps.connectorOffers.view(home(ctx), runningSidecar(ctx)) }
    })),
    dismissOffer: os.connectors.dismissOffer.handler(({ input, context: { ctx } }) => run(() => ctx.deps.connectorOffers.view(home(ctx), runningSidecar(ctx), input.offer_id))),
    tools: os.connectors.tools.handler(({ input, context: { ctx } }) => run(async () => {
      const [listing, policy] = await Promise.all([connectorCall(ctx, 'connectors.tools', { connector: input.connector }), connectorRead(ctx, 'connectors.policy.get')])
      return connectorTools(listing, policy.value, input.q)
    })),
    setPolicy: os.connectors.setPolicy.handler(({ input, context: { ctx } }) => run(async () => {
      const change = input.tool === undefined ? (typeof input.enabled === 'boolean' ? { enabled: input.enabled } : null)
        : typeof input.tool_enabled === 'boolean' && input.enabled === undefined ? { tool: input.tool, tool_enabled: input.tool_enabled } : null
      if (!change) throw new HttpError(400, 'Send `enabled`, or `tool` with `tool_enabled`.', { code: 'policy_invalid' })
      const { revision } = await connectorCall(ctx, 'connectors.policy.set', { connector: input.connector, expected_revision: input.revision, ...change })
      return { ok: true as const, revision }
    })),
    connect: os.connectors.connect.handler(({ input, context: { ctx } }) => run(async () => operationView(ctx, await connectorCall(ctx, 'connectors.connect', { connector: input.connector, ...(input.nous_account_id ? { nous_account_id: input.nous_account_id } : {}) })))),
    removeAccount: os.connectors.removeAccount.handler(({ input, context: { ctx } }) => run(async () => {
      await connectorCall(ctx, 'connectors.remove', { connection_id: input.connection_id })
      return { ok: true as const }
    })),
    operation: os.connectors.operation.handler(({ input, context: { ctx } }) => run(async () => {
      const owner = connectionOwner(ctx, input)
      return owner ? owner.gateway.connection(owner.session_id, owner.authority_epoch, input.op_id) : operationView(ctx, await connectorCall(ctx, 'connectors.operation', { op_id: input.op_id }))
    })),
    respond: os.connectors.respond.handler(({ input, context: { ctx } }) => run(async () => {
      const owner = connectionOwner(ctx, input)
      if (owner) return owner.gateway.connectionMove(owner.session_id, owner.authority_epoch, input.op_id, input)
      // Only a move the operation offers now reaches the Agent: the view decides, the sidecar applies.
      const move = offeredMove(connectorOperation(await connectorCall(ctx, 'connectors.operation', { op_id: input.op_id })), input)
      if (!move || move.action === 'wake') throw new HttpError(409, 'That move is not open on this connection.', { code: 'operation_refused' })
      return operationView(ctx, await connectorCall(ctx, 'connectors.respond', { op_id: input.op_id, action: move.action, ...(move.target ? { target: move.target } : {}), ...(move.env ? { env: move.env } : {}) }))
    })),
  },
  plugins: os.plugins.handler(({ input, context: { ctx } }) => run(async () => {
    const sidecar = ctx.deps.sidecar()
    const hooks = ['pre_tool_call', 'post_tool_call', 'pre_llm_call', 'post_llm_call']
    const editable = await sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx))
    if (!sidecar) return { plugins: [], total: 0, empty: true, supported_hooks: hooks, read_only: true, unavailable: true }
    try {
      const config: Dict = await ctx.deps.agentConfig.read(home(ctx)).catch(() => ({}))
      const selected: Record<string, string> = {}
      for (const [k, v] of Object.entries(config)) if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Dict).provider === 'string') selected[k] = str((v as Dict).provider).trim().toLowerCase()
      // Independent reads, and each failure but the list's own leaves the list readable.
      const [result, declared, oauth, advisory, autoUpdate, idle] = await Promise.all([
        sidecar.call('plugins.list', { profile_home: home(ctx), selected_providers: selected }),
        pluginSettingsList(ctx).catch((error: unknown) => { ctx.deps.log(`[plugins] settings fields failed: ${str((error as Error).message)}`); return [] }),
        pluginOAuthClients(ctx).catch((error: unknown) => { ctx.deps.log(`[plugins] oauth status failed: ${str((error as Error).message)}`); return new Map<string, PluginOAuthClientView[]>() }),
        pluginIsolationAdvisory(ctx).catch((error: unknown) => { ctx.deps.log(`[plugins] isolation advisory failed: ${str((error as Error).message)}`); return false }),
        // Only hides the switch and Update all.
        sidecar.call('plugins.auto_update', { profile_home: home(ctx) }).catch((error: unknown) => { ctx.deps.log(`[plugins] auto-update state failed: ${str((error as Error).message)}`); return null }),
        pluginIdleTasks(ctx, editable).catch((error: unknown) => { ctx.deps.log(`[plugins] idle tasks failed: ${str((error as Error).message)}`); return null }),
      ])
      const settings = new Map(declared.map((entry) => [entry.key, entry.fields]))
      const plugins = result.plugins.map(({ update_available, latest_revision, disabled_reason, ...plugin }) => ({
        ...plugin,
        // TAL-2133: only a session that may manage the server gets the switch.
        can_toggle: editable && plugin.can_toggle === true,
        ...(disabled_reason ? { disabled_reason: { ...disabled_reason, reason: pluginDisabledReason(disabled_reason.reason) } } : {}),
        ...(update_available === undefined ? {} : { update: { available: update_available, ...(latest_revision ? { latest_revision } : {}) } }),
        ...(settings.has(plugin.key) ? { settings: settings.get(plugin.key) } : {}),
        ...(oauth.has(plugin.key) ? { oauth_clients: oauth.get(plugin.key) } : {}),
        ...(idle?.byKey.has(plugin.key) ? { idle_tasks: idle.byKey.get(plugin.key) } : {}),
      }))
      return { ...pluginListing(plugins, input.q), supported_hooks: result.supported_hooks, read_only: !editable, plugin_isolation_advisory: advisory, ...(autoUpdate?.supported ? { auto_update: await pluginAutoUpdateView(ctx, autoUpdate) } : {}), ...(idle ? { idle_task_runner: idle.runner } : {}) }
    } catch (error) {
      ctx.deps.log(`[plugins] visibility payload failed: ${str((error as Error).message)}`)
      return { plugins: [], total: 0, empty: true, supported_hooks: hooks, read_only: true, unavailable: true }
    }
  })),
  pluginCatalog: os.pluginCatalog.handler(({ input, context: { ctx } }) => run(async () => {
    const result = await runningSidecar(ctx).call('plugins.catalog', { profile_home: home(ctx), ...input })
    const readOnly = !await sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx))
    return { ...result, read_only: readOnly, entries: result.entries.map((entry) => ({ ...entry, can_install: !readOnly && entry.can_install, can_update: !readOnly && entry.can_update })) }
  })),
  pluginInstall: os.pluginInstall.handler(({ input, context: { ctx } }) => run(async () => {
    try {
      return await runningSidecar(ctx).call('plugins.install', { profile_home: home(ctx), ...input }, { timeoutMs: 0 })
    } catch (error) {
      if (error instanceof SidecarError && error.condition === 'plugin_install_consent_changed') throw new HttpError(409, error.message, { condition: error.condition })
      if (error instanceof SidecarError && error.condition === 'plugin_install_refused') throw new HttpError(409, error.message, { condition: error.condition })
      if (error instanceof SidecarError && error.condition === 'plugin_catalog_unsupported') throw new HttpError(503, error.message, { condition: error.condition })
      if (!definitiveRefusal(error)) throw new HttpError(503, 'Install outcome is unknown. Refresh Plugins to check the installed identity before trying again.', { condition: 'plugin_install_unconfirmed' })
      throw error
    }
  })),
  pluginUpdate: os.pluginUpdate.handler(({ input, context: { ctx } }) => run(async () => {
    try {
      return await runningSidecar(ctx).call('plugins.update', { profile_home: home(ctx), key: input.key, accept_caution: input.accept_caution, ...(input.consent_token ? { consent_token: input.consent_token } : {}) }, { timeoutMs: 0 })
    } catch (error) {
      throwPluginUpdateError(error)
    }
  })),
  pluginUpdateAll: os.pluginUpdateAll.handler(({ context: { ctx } }) => run(() => runningSidecar(ctx).call('plugins.update_all', { profile_home: home(ctx) }, { timeoutMs: 0 }).catch(throwPluginUpdateError))),
  pluginAutoUpdate: os.pluginAutoUpdate.handler(({ input, context: { ctx } }) => run(async () => pluginAutoUpdateView(ctx, await runningSidecar(ctx).call('plugins.auto_update_set', { profile_home: home(ctx), enabled: input.enabled }).catch(throwPluginUpdateError)))),
  pluginEnabled: os.pluginEnabled.handler(({ input, context: { ctx } }) => run(async () => {
    let result
    try {
      result = await runningSidecar(ctx).call('plugins.set_enabled', { profile_home: home(ctx), key: input.key, enabled: input.enabled }, { timeoutMs: 0 })
    } catch (error) {
      if (error instanceof SidecarError && error.condition === 'plugin_enable_managed') throw new HttpError(403, error.message, { condition: error.condition })
      throw error
    }
    if (!result.supported) throw new HttpError(503, 'This Hermes Agent cannot turn plugins on or off from Web', { condition: 'plugin_enable_unsupported' })
    if (!result.ok) throw new HttpError(409, result.error ?? `Plugin '${input.key}' could not be changed`, { condition: 'plugin_enable_refused' })
    return { key: result.name ?? input.key, enabled: input.enabled, restart_required: result.restart_required === true }
  })),
  pluginSettings: os.pluginSettings.handler(({ input, context: { ctx } }) => run(() => serializePluginSettingsSave(async () => {
    const sidecar = runningSidecar(ctx)
    const fields = (await pluginSettingsList(ctx)).find((entry) => entry.key === input.key)?.fields
    if (!fields) throw new HttpError(404, `Plugin '${input.key}' declares no settings`)
    let plan
    try {
      plan = planPluginSettings(fields, input.values ?? {}, input.secrets ?? {})
    } catch (error) {
      if (error instanceof PluginSettingsInvalid) throw new HttpError(400, error.message)
      throw error
    }
    const secretFields = fields.filter((field) => field.env && field.env in plan.secrets)
    // Secrets never reach config.yaml: each goes to the profile `.env` under the name the manifest field declares. They are
    // written first and restored if a later write fails, so a refused save changes neither file. The save call always runs:
    // it resolves the plugin again and refuses (before writing) when a secret's `.env` name no longer matches its manifest.
    const credential = (envVar: string, value: string | null) => writeRuntimeCredential({ env: ctx.deps.config.env, sidecar: ctx.deps.sidecar, log: ctx.deps.log }, ctx.deps.isRootProfile(activeProfileName(ctx)), home(ctx), envVar, value)
    const previous = loadEnvFile(join(home(ctx), '.env'))
    const applied: string[] = []
    let result
    try {
      for (const [envVar, value] of Object.entries(plan.secrets)) {
        await credential(envVar, value)
        applied.push(envVar)
      }
      result = await sidecar.call('plugins.settings_save', { profile_home: home(ctx), key: input.key, values: plan.values, secret_envs: Object.fromEntries(secretFields.map((field) => [field.key, field.env!])) })
    } catch (error) {
      if (!definitiveRefusal(error)) {
        throw new HttpError(503, 'The Agent sidecar stopped before confirming the save, so it may be partly applied; reload Settings to see what was saved', { condition: 'plugin_settings_unconfirmed' })
      }
      for (const envVar of applied.reverse()) {
        await credential(envVar, previous[envVar] ?? null).catch((restore: unknown) => { ctx.deps.log(`[plugins] could not restore ${envVar} after a failed settings save: ${str((restore as Error).message)}`) })
      }
      if (error instanceof SidecarError && error.condition === 'plugin_settings_managed') throw new HttpError(403, error.message, { condition: error.condition })
      if (error instanceof SidecarError && error.condition === 'plugin_settings_changed') throw new HttpError(409, `${error.message}; reload and try again`, { condition: error.condition })
      if (error instanceof SidecarError && error.condition === 'plugin_not_found') throw new HttpError(404, error.message)
      if (error instanceof SidecarError && error.code === -32602) throw new HttpError(400, error.message)
      if (error instanceof RuntimeCredentialError) throw new HttpError(503, error.message)
      if (error instanceof EnvWriteError) throw new HttpError(error.status, `Failed to save a secret: ${error.message}`, { condition: error.condition })
      throw error
    }
    return { ok: true as const, key: result.key, runtime_application: result.runtime_application ?? 'restart_required', written: [...result.written, ...secretFields.map((field) => field.key)], settings: pluginSettingsFieldsView(ctx, result.fields) }
  }))),
  pluginOAuthRedirect: os.pluginOAuthRedirect.handler(({ input, context: { ctx } }) => run(async () => {
    // Only this flow's own answer reaches the sidecar: its loopback address and its `state`.
    const verdict = checkPastedRedirect(input.flow_id, home(ctx), input.url)
    if (verdict === 'unknown') throw new HttpError(404, 'Unknown or expired sign-in.', { condition: 'oauth_flow_not_found' })
    if (verdict === 'invalid') throw new HttpError(400, 'That is not the address this sign-in sends the browser back to.', { condition: 'oauth_redirect_invalid' })
    return oauthView(await oauthCall(ctx, 'oauth.submit_redirect', { profile_home: home(ctx), flow_id: input.flow_id, url: input.url }))
  })),
  pluginIdleTask: os.pluginIdleTask.handler(({ input, context: { ctx } }) => run(async () => {
    try {
      return pluginIdleTaskView(await runningSidecar(ctx).call('plugins.idle_task_set_paused', { profile_home: home(ctx), key: input.key, task: input.task, paused: input.paused }), true)
    } catch (error) {
      const status = error instanceof SidecarError ? IDLE_TASK_STATUS[error.condition] : undefined
      throw status ? new HttpError(status, (error as Error).message, { condition: (error as SidecarError).condition }) : error
    }
  })),
  pluginOAuthLogout: os.pluginOAuthLogout.handler(({ input, context: { ctx } }) => run(async () => {
    try {
      const result = await runningSidecar(ctx).call('plugins.oauth_logout', { profile_home: home(ctx), key: input.key, id: input.id })
      return { ok: true as const, removed: result.removed }
    } catch (error) {
      if (error instanceof SidecarError && error.condition === 'oauth_unsupported') throw new HttpError(409, error.message, { condition: error.condition })
      return failure(error)
    }
  })),
  updates: {
    check: os.updates.check.handler(({ context: { ctx } }) => run(async () => {
      const [settings, down] = await Promise.all([ctx.deps.settings.load(), gatewayDown(ctx)])
      return updatesCheckView(cachedUpdateCheck(ctx.deps.updates, settings), down) as never
    })),
    checkNow: os.updates.checkNow.handler(({ input, context: { ctx } }) => run(async () => {
      const down = gatewayDown(ctx)
      const settings = (await ctx.deps.settings.load())
      const force = pyBool(input.force)
      if (settings.check_for_updates === false && !force) return updatesCheckView({ disabled: true }, await down) as never
      // An explicit body channel wins over a debounced, not-yet-saved setting.
      const channel = isWebChannel(input.channel) ? input.channel : normalizeWebChannel(settings.update_channel)
      ctx.deps.log(`[updates] checking for updates (force=${String(force)}, channel=${channel})`)
      return updatesCheckView(await ctx.deps.updates.check(force, !pyBool(settings.ignore_agent_updates), channel, input.agent_channel), await down) as never
    })),
    apply: os.updates.apply.handler(({ input, context: { ctx } }) => run(() => applyWithNotification(ctx, input, 'apply'))),
    force: os.updates.force.handler(({ input, context: { ctx } }) => run(() => applyWithNotification(ctx, input, 'force'))),
    clearLock: os.updates.clearLock.handler(({ input, context: { ctx } }) => run(() => applyWithNotification(ctx, input, 'clearLock'))),
    summary: os.updates.summary.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.updates.summarize(input.target, (await ctx.deps.settings.load()).check_for_updates === false) as never)),
  },
  updateNotifications: {
    list: os.updateNotifications.list.handler(({ input, context: { ctx } }) => run(async () => {
      const scope = await inboxScope(ctx, input.tab_id, input.cron_completions === '1')
      const frontendBuild = (await ctx.deps.updateNotifications.syncTabBuild(scope, input.loaded_build ?? null, ctx.deps.spa.buildId()))
      return { ...(await ctx.deps.updateNotifications.list(scope, frontendBuild.refresh_required)), frontend_build: frontendBuild } as never
    })),
    read: os.updateNotifications.read.handler(({ input, context: { ctx } }) => run(async () => {
      const notification = (await ctx.deps.updateNotifications.read(await inboxScope(ctx, input.tab_id, ctx.deps.updateNotifications.isCronCompletion(input.id)), input.id))
      if (!notification) throw new HttpError(404, 'Update notification not found')
      return notification as never
    })),
    dismiss: os.updateNotifications.dismiss.handler(({ input, context: { ctx } }) => run(async () => {
      const result = (await ctx.deps.updateNotifications.dismiss(await inboxScope(ctx, input.tab_id, ctx.deps.updateNotifications.isCronCompletion(input.id)), input.id))
      if (result === 'acknowledgement_required') throw new HttpError(409, 'This notification requires acknowledgement before it can be dismissed')
      return { ok: true as const }
    })),
    clear: os.updateNotifications.clear.handler(({ input, context: { ctx } }) => run(async () => {
      const scope = await inboxScope(ctx, input.tab_id, input.cron_completions === '1')
      const frontendBuild = (await ctx.deps.updateNotifications.syncTabBuild(scope, input.loaded_build ?? null, ctx.deps.spa.buildId()))
      return { ...(await ctx.deps.updateNotifications.clear(scope, frontendBuild.refresh_required)), frontend_build: frontendBuild } as never
    })),
    cancel: os.updateNotifications.cancel.handler(({ input, context: { ctx } }) => run(async () => {
      const notification = (await ctx.deps.updateNotifications.cancelUpdate(await updateNotificationScope(ctx), input.id))
      if (!notification) throw new HttpError(404, 'Awaiting update notification not found')
      return notification as never
    })),
    action: os.updateNotifications.action.handler(({ input, context: { ctx } }) => run(async () => {
      const scope = await updateNotificationScope(ctx, input.tab_id)
      // TAL-1274: an auto-prune answer runs the Agent's /autoprune for the profile before the question records it.
      const answer = await ctx.deps.pruneAdvice.answer(scope, input.id, input.action_id, home(ctx))
      if (answer && 'refused' in answer) throw new HttpError(409, answer.refused)
      if (answer) return answer.notification as never
      const notification = (await ctx.deps.updateNotifications.action(scope, input.id, input.action_id))
      if (!notification) throw new HttpError(404, 'Notification action not found')
      // TAL-2625: a Restart now shown for another gateway or less running work restarts nothing; the record offers a fresh one.
      if (isGatewayRestartNow(input.action_id) && (await ctx.deps.gatewayRestarts.restartNow(notification.id, input.action_id)) === 'stale') throw new HttpError(409, 'The gateway or its running work changed since Restart now was shown. Check the waiting restart and try again.')
      return notification as never
    })),
  },
  screen: {
    view: os.screen.view.handler(({ input, context: { ctx } }) => run(async () => {
      const screen = await ctx.deps.screens.viewerView(home(ctx), input.view_id)
      if (screen === 'not_open') throw new HttpError(404, 'That screen viewer is not open')
      return screen
    })),
    lease: os.screen.lease.handler(({ input, context: { ctx } }) => run(async () => {
      const screen = await ctx.deps.screens.lease(home(ctx), input.view_id, input.action)
      if (screen === 'not_open') throw new HttpError(404, 'That screen viewer is not open')
      if (screen === 'not_ready') throw new HttpError(409, 'The screen viewer is still connecting')
      return screen
    })),
  },
  transcribeCapability: os.transcribeCapability.handler(({ context: { ctx } }) => run(async () => {
    const unavailable = { ok: true as const, available: false, provider: 'none', streaming: false, warm_supported: false }
    const sidecar = ctx.deps.sidecar()
    if (!sidecar) return unavailable
    try {
      const cap = await sidecar.call('stt.capability', { profile_home: home(ctx) })
      return { ok: true as const, available: cap.available, provider: cap.provider || 'none', streaming: cap.available && cap.streaming, warm_supported: cap.available && cap.warm_supported }
    } catch {
      return unavailable
    }
  })),
  speech: {
    prepare: os.speech.prepare.handler(({ input, context: { ctx } }) => run(async () => ({ spoken_text: await spokenText(ctx, input.text.trim()) }))),
    voice: os.speech.voice.handler(({ context: { ctx } }) => run(() => speechVoice(ctx))),
    setVoice: os.speech.setVoice.handler(({ input, context: { ctx } }) => run(() => setSpeechVoice(ctx, input))),
    setKey: os.speech.setKey.handler(({ input, context: { ctx } }) => run(() => setSpeechKey(ctx, input.api_key))),
    voices: os.speech.voices.handler(({ input, context: { ctx } }) => run(() => searchSpeechVoices(ctx, input))),
  },
  transcribeWarm: os.transcribeWarm.handler(({ context: { ctx } }) => run(() => {
    const sidecar = ctx.deps.sidecar()
    const profileHome = home(ctx)
    // One load per profile at a time: a record start during a running load joins it rather than holding another sidecar slot.
    if (sidecar && !warmingHomes.has(profileHome)) {
      warmingHomes.add(profileHome)
      // The load outlives this request's write lease: it is the profile's activity until it settles, so the profile
      // cannot be deleted under it. Taken while the request's lease still refuses a deletion in progress.
      const release = ctx.deps.profileActivity(activeProfileName(ctx))
      // A first use downloads the model, and the Agent's load cannot be cancelled, so the call has no deadline: the entry
      // lives exactly as long as the sidecar worker (a sidecar exit rejects it). Nobody waits on it.
      void sidecar.call('stt.warm', { profile_home: profileHome }, { timeoutMs: 0 })
        .then((result) => { if (result.action === 'error') ctx.deps.log(`[stt] warm-up failed (${result.provider}): ${str(result.error)}`) })
        .catch((error: unknown) => { ctx.deps.log(`[stt] warm-up failed: ${str((error as Error).message)}`) })
        .finally(() => { warmingHomes.delete(profileHome); release() })
    }
    return { ok: true as const }
  })),
  meshy: {
    overview: os.meshy.overview.handler(({ context: { ctx } }) => meshy(ctx, (signal) => ctx.deps.meshy.overview(dashboardScope(ctx), signal))),
    card: os.meshy.card.handler(({ input, context: { ctx } }) => meshy(ctx, async (signal) => {
      // The transcript read admits only a session visible to the active profile, whose scope then owns the asset.
      const directive = await ctx.deps.sessions.meshyDirective(input.session_id, input.ref)
      return ctx.deps.meshy.card(dashboardScope(ctx), directive, signal)
    })),
    task: os.meshy.task.handler(({ input, context: { ctx } }) => meshy(ctx, (signal) => ctx.deps.meshy.task(dashboardScope(ctx), input.task_id, signal))),
    details: os.meshy.details.handler(({ input, context: { ctx } }) => meshy(ctx, (signal) => ctx.deps.meshy.details(dashboardScope(ctx), input.task_id, input.beside, signal))),
    // Downloads run to completion once started: a closed tab does not cancel the native write.
    save: os.meshy.save.handler(({ input, context: { ctx } }) => meshy(ctx, () => ctx.deps.meshy.save(dashboardScope(ctx), input))),
    saveImages: os.meshy.saveImages.handler(({ input, context: { ctx } }) => meshy(ctx, () => ctx.deps.meshy.saveImages(dashboardScope(ctx), input.task_id))),
  },
  clientEvents: os.clientEvents.handler(({ input, context: { ctx } }) => run(() => {
    if (ctx.deps.clientEventLimiter.limited(ctx.peer || 'unknown')) throw new HttpError(429, 'rate_limited', { ok: false })
    const payload = sanitizeClientEvent(input)
    ctx.deps.log(`[client-event] from ${ctx.peer || 'unknown'}: ${JSON.stringify(payload)}`)
    return { ok: true as const, event: str(payload.event) || null }
  })),
})

function updateTarget(raw: unknown): 'webui' | 'agent' {
  if (raw !== 'webui' && raw !== 'agent') throw new HttpError(400, 'target must be "webui" or "agent"')
  return raw
}

const bodyChannel = (raw: unknown): WebChannel | null => (isWebChannel(raw) ? raw : null)
