/** Shared admission for interactive sends and explicitly started serial queues. */
import { MAX_CHAT_ATTACHMENTS, RPC_ERROR_CODES, type SidecarResult, type PromptQueueCard, type SidecarServerResultInput, type SteerResponse, type SteerWithdrawn, type SessionActivityPhase } from '@maudecode/talaria-web-contracts'
import { randomUUID } from 'node:crypto'
import type { AppDeps } from '../http/context.js'
import type { StartupTiming } from '../startup-timing.js'
import { ensureAgentRuntimeCurrent, HttpFailure, refuseClosedClient } from './service.js'
import type { Session } from './session.js'
import type { SessionOwnership } from './store.js'
import { compressionRecoveryPayload } from './session.js'
import { isGenericContinuationIntent, type StartTurnOptions, type TurnRunner } from './turn.js'
import { str } from '../util.js'
import { SidecarError } from '../sidecar/client.js'
import { classifyCommand, COMMAND_REGISTRY_UNAVAILABLE, commandToken, unsupportedPromptMessage } from '../tools/commands.js'
import type { TalariaActivity } from '@maudecode/talaria-web-contracts'
import { talariaActivity } from './talaria-activities.js'
import { isVoiceStopPhrase, voiceStopPhrases } from '../config/agent-config.js'
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** `check`: the queue's own last look at the session, in the step that admits the turn. `archived`: an archived chat may still take it. */
export type QueueAdmissionFence = Pick<PromptQueueCard, 'project_id' | 'backend' | 'authority_epoch'> & { profile: string; archived?: boolean; check?: (target: Session) => void }

/** Python `_normalize_chat_attachments`. */
export function normalizeChatAttachments(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return []
  const out: Record<string, unknown>[] = []
  for (const item of raw) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const row = item as Record<string, unknown>
      const name = str(row.name || row.filename).trim()
      const path = str(row.path).trim()
      const att: Record<string, unknown> = { name: name || path, path, mime: str(row.mime).trim() }
      if (typeof row.size === 'number' && Number.isInteger(row.size)) att.size = row.size
      if (typeof row.is_image === 'boolean') att.is_image = row.is_image
      out.push(att)
    } else {
      const value = str(item).trim()
      if (value) out.push({ name: value, path: '', mime: '' })
    }
  }
  return out
}

export function startPayload(response: Awaited<ReturnType<TurnRunner['start']>>): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...response }
  Reflect.deleteProperty(payload, '_status')
  Reflect.deleteProperty(payload, 'error')
  Reflect.deleteProperty(payload, 'active_stream_id')
  return payload
}

export function requireField(body: Record<string, unknown>, ...fields: string[]): void {
  const missing = fields.filter((f) => body[f] === undefined || body[f] === null || body[f] === '')
  if (missing.length) throw new HttpFailure(400, `Missing required field(s): ${missing.join(', ')}`)
}

/** Whether the request reaches this owner directly, or only if the session is an empty placeholder it may retag; 404 otherwise. */
function chatAccess(deps: AppDeps, owner: SessionOwnership, requestedProfile: string): 'visible' | 'placeholder' {
  // TAL-48: another person's session is not found and is never retagged.
  if (!deps.sessions.personMaySee(owner.owner_person_id)) throw new HttpFailure(404, 'Session not found')
  const active = deps.activeProfile()
  if (deps.profilesMatch(owner.profile, active)) return 'visible'
  if (requestedProfile && deps.profilesMatch(requestedProfile, active)) return 'placeholder'
  throw new HttpFailure(404, 'Session not found')
}

const hasTurns = (s: Session): boolean => s.messages.length > 0 || s.context_messages.length > 0 || s.hasPendingPrompt

function visibleOrRetag(deps: AppDeps, s: Session, requestedProfile: string): void {
  if (chatAccess(deps, s, requestedProfile) === 'visible') return
  if (hasTurns(s)) throw new HttpFailure(404, 'Session not found')
  s.profile = requestedProfile
}

/** TAL-1948: `visibleOrRetag`'s refusals, answered before `get` can repair or cache the session. */
async function refuseChatBeforeLoad(deps: AppDeps, sid: string, requestedProfile: string): Promise<void> {
  const access = (await deps.sessionStore.inspectOwnership(sid)).map((owner) => chatAccess(deps, owner, requestedProfile))
  if (!access.includes('placeholder')) return
  const session = await deps.sessionStore.inspectFull(sid).catch(() => null)
  if (session && hasTurns(session)) throw new HttpFailure(404, 'Session not found')
}

/** Check the server catalog even when a client's catalog is missing or stale, before either backend receives text. */
async function requireSupportedChatCommand(deps: AppDeps, msg: string): Promise<void> {
  if (!commandToken(msg)) return
  const sidecar = deps.sidecar()
  if (!sidecar) throw new HttpFailure(503, COMMAND_REGISTRY_UNAVAILABLE)
  let registry: SidecarResult<'commands.registry'>
  try {
    registry = await sidecar.call('commands.registry', { profile_home: deps.profileHome(deps.activeProfile()) })
  } catch {
    throw new HttpFailure(503, COMMAND_REGISTRY_UNAVAILABLE)
  }
  const decision = classifyCommand(msg, registry.commands)
  if (decision?.kind === 'unsupported') throw new HttpFailure(400, decision.message)
}

/**
 * TAL-817: what the model gets for a typed Agent prompt built-in (`/plan`, `/initiate-setup`, …): the Agent's own expansion
 * of it for this session's profile, workspace and toolsets, while the transcript keeps the typed text; null when `msg` is
 * not one. One the Agent cannot expand is
 * refused with the catalog's message instead of reaching the model raw. Without a sidecar the turn reports that itself.
 */
export async function expandPromptBuiltin(deps: AppDeps, s: Session, msg: string, workspace: unknown, serverOwner = true): Promise<string | null> {
  const sidecar = deps.sidecar()
  if (!msg.startsWith('/') || !sidecar) return null
  // Only `/init` reads the workspace, and the sidecar refuses it without one; the turn reports a bad workspace itself.
  let cwd = ''
  try { cwd = (await deps.sessions.turnWorkspace(s, workspace, serverOwner)) } catch { cwd = '' }
  let expanded: SidecarResult<'commands.expand_prompt'>
  try {
    expanded = await sidecar.call('commands.expand_prompt', {
      profile_home: deps.profileHome(s.profile ?? deps.activeProfile()), command: msg, session_id: s.session_id, workspace: cwd,
      enabled_toolsets: s.enabled_toolsets,
    }, { timeoutMs: 120_000 })
  } catch (error) {
    if (!(error instanceof SidecarError)) throw error
    const invalid = error.condition === 'invalid_params' || error.code === RPC_ERROR_CODES.invalidParams
    throw new HttpFailure(invalid ? 400 : error.condition === 'sidecar_unavailable' ? 503 : 502, error.message)
  }
  if (expanded.name !== null && expanded.message === null) throw new HttpFailure(400, unsupportedPromptMessage(expanded.name))
  return expanded.message
}

/**
 * TAL-3596: the answer for a start whose `request_id` this chat already admitted, before anything can refuse the repeat or
 * act on it; null sends the start through admission, which checks again.
 */
export async function repeatedSessionStart(deps: AppDeps, body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const sid = str(body.session_id), requestId = str(body.request_id)
  if (!sid || !requestId || !(await deps.sessions.sessionIdVisible(sid))) return null
  let s: Session
  try { s = await deps.sessionStore.get(sid) } catch { return null }
  const repeat = await deps.turns.repeatedStart(await deps.sessions.clearStaleStreamState(s), requestId)
  return repeat && startPayload(repeat)
}

export async function startSessionChat(deps: AppDeps, body: Record<string, unknown>, settle: Pick<StartTurnOptions, 'onDone' | 'onFailed' | 'talariaActivity' | 'signal'> = {}, timing?: StartupTiming, fence?: QueueAdmissionFence, serverOwner = true): Promise<Record<string, unknown>> {
  const measure = <T>(name: Parameters<NonNullable<typeof timing>['measure']>[0], fn: () => Promise<T> | T): Promise<T> => timing ? timing.measure(name, fn) : Promise.resolve(fn())
  requireField(body, 'session_id')
  timing?.identify(str(body.session_id))
  if (str(body.message).trim() === '[SILENT]') return { status: 'suppressed', reason: 'silent_control_message' }
  if (body.regenerate === true) throw new HttpFailure(409, 'Regeneration is not supported by this backend.', { code: 'unsupported_regeneration_backend' })
  const sid = str(body.session_id)
  // Python `_agent_runtime_barrier_response`: a stale local Agent checkout is refused with a typed 409 before any
  // session state is materialised, claimed, or mutated.
  await measure('runtime_barrier', () => ensureAgentRuntimeCurrent(deps.sidecar()))
  await requireSupportedChatCommand(deps, str(body.message).trim())
  const owner = deps.sessions.owner
  // TAL-3092: one ownership read answers routing and every admission check; the turn rechecks it fresh before dispatch.
  const reads = deps.sessions.sessionGateReads(sid)
  // TAL-3094: routing can wait long past the client's timeout; a client gone by then gets no turn.
  const owned = owner && (await measure('owner_routing', () => owner.isOwned(sid, reads)))
  refuseClosedClient(settle.signal)
  if (owner && owned) {
    if (!(await deps.sessions.sessionIdVisible(sid))) throw new HttpFailure(404, 'Session not found')
    if (fence?.backend === 'direct') throw new HttpFailure(409, 'Queue target authority changed')
    const response = (await owner.submit(sid, settle.talariaActivity ? { ...body, submission_id: `talaria-${settle.talariaActivity.id}` } : body, timing, fence, settle.talariaActivity, settle.signal))!
    timing?.finish('ok')
    return response
  }
  if (fence?.backend === 'owner') throw new HttpFailure(409, 'Queue target authority changed')
  // Admission reads the cached catalog snapshot; it never waits for a refresh.
  timing?.begin('catalog_wait')
  timing?.end('catalog_wait', 'noop')
  const closeLoad = timing?.begin('session_load')
  const requestedProfile = str(body.profile).trim()
  await refuseChatBeforeLoad(deps, sid, requestedProfile)
  let s: Session
  try {
    s = (await deps.sessionStore.get(sid))
  } catch {
    // Python `_claim_or_synthesize_cli_session` on the POST path: a claimable foreign (CLI/TUI/Desktop) session is
    // materialised as a WebUI sidecar before its first turn; an owned foreign store answers 403, nothing → 404.
    refuseClosedClient(settle.signal)
    const synth = (await deps.sessions.claimOrSynthesizeCliSession(sid))
    if (!synth.session) throw new HttpFailure(404, 'Session not found')
    if (synth.reason === 'not_claimable') throw new HttpFailure(403, 'session is read-only in its foreign store; cannot be claimed writeable in WebUI')
    await deps.sessionStore.save(synth.session)
    s = (await deps.sessionStore.get(sid))
  }
  closeLoad?.()
  const closeOwnership = timing?.begin('ownership_checks')
  // Python `_get_or_materialize_session` raised PermissionError for both: a read-only import and a delegated
  // subagent child (by sidecar tag or state.db row), which chat start answered with the same 403.
  if ((await deps.sessions.isReadOnly(s, reads)) || s.branchSourceReadonly || (await deps.sessions.isSubagentViewOnly(sid, reads))) throw new HttpFailure(403, 'Read-only imported sessions cannot be continued from WebUI')
  if (requestedProfile && requestedProfile !== 'default' && !PROFILE_ID_RE.test(requestedProfile)) throw new HttpFailure(400, 'invalid profile')
  visibleOrRetag(deps, s, requestedProfile)
  closeOwnership?.()
  const msg = str(body.message).trim()
  const attachments = normalizeChatAttachments(body.attachments).slice(0, MAX_CHAT_ATTACHMENTS)
  // TAL-276: an attached file alone makes a turn; one with neither text nor a file path is refused.
  if (!msg && !attachments.some((att) => str(att.path))) throw new HttpFailure(400, 'message is required')
  // TAL-2852: a spoken turn that is only one of the profile's `voice.stop_phrases` ends Talk mode and reaches no model, as
  // in the Agent's own voice loop (a native owner applies the phrases itself). An unreadable config keeps the Agent default.
  if (body.voice_turn === true && !attachments.length) {
    const config = await deps.agentConfig.read(deps.profileHome(s.profile ?? deps.activeProfile())).catch(() => ({}))
    if (isVoiceStopPhrase(msg, voiceStopPhrases(config))) return { ok: true, status: 'suppressed', reason: 'voice_stopped', session_id: sid }
  }
  const prompt = await measure('prompt_preparation', () => expandPromptBuiltin(deps, s, msg, body.workspace, serverOwner))
  // TAL-460: a new user message gets its own turn. Spoken results survive a question the user was already saying.
  refuseClosedClient(settle.signal)
  const yielded = fence ? false : await measure('background_yield', () => deps.turns.yieldBackgroundTurn(sid, body.voice_turn === true))
  if (prompt !== null || yielded) {
    s = (await deps.sessionStore.get(sid))
    visibleOrRetag(deps, s, requestedProfile)
  }
  // Python `compression_recovery_payload_for_session` + `is_generic_continuation_intent`.
  if (compressionRecoveryPayload(s) && !attachments.length && isGenericContinuationIntent(msg)) {
    throw new HttpFailure(409, 'This session exhausted context compression. Start a focused continuation, then describe the next narrow task.', { type: 'compression_recovery_required', compression_recovery: s.compression_recovery, session_id: s.session_id })
  }
  const workspace = await measure('workspace_preparation', () => deps.sessions.turnWorkspace(s, body.workspace, serverOwner))
  const [model, provider, normalized] = deps.sessions.turnModel(s, body)
  if (body.moa_config) throw new HttpFailure(503, 'MoA overrides need the Agent command registry (checkpoint 7).')
  const admissionCheck = fence ? (target: Session) => {
    if (!deps.profilesMatch(target.profile, fence.profile) || target.project_id !== fence.project_id || (target.archived && !fence.archived)) throw new HttpFailure(409, 'Queue target profile or project changed')
    fence.check?.(target)
  } : undefined
  const response = (await deps.turns.start(s, { timing, admissionCheck, gateReads: reads, msg, ...(prompt === null ? {} : { prompt }), attachments, workspace, workspaceServerOwner: serverOwner, model, modelProvider: provider, normalizedModel: normalized, source: 'webui', voiceTurn: body.voice_turn === true, connectCard: body.connect_card === true, skillSecret: body.skill_secret === true, submissionId: str(body.request_id || body.submission_id) || undefined, requestId: str(body.request_id) || undefined, ...settle }))
  if (response._status !== undefined && response._status >= 400) throw new HttpFailure(response._status, response.error ?? 'chat start failed', response.active_stream_id ? { active_stream_id: response.active_stream_id } : {})
  return startPayload(response)
}

/**
 * `chat.steer` for a visible session: queue `text` as a pending steer on its running turn (TAL-424). A steer sent while
 * a background turn runs starts the user's turn through `start` instead (TAL-460).
 */
export function steerSessionChat(...args: Parameters<typeof deliverSteer>): Promise<SteerResponse> {
  const [deps, sid, , , steerId] = args
  return deps.turns.steerOnce(sid, steerId, () => deliverSteer(...args))
}

async function deliverSteer(deps: AppDeps, sid: string, text: string, displayText: string, steerId: string, start: (body: Record<string, unknown>) => Promise<Record<string, unknown>>, activity?: TalariaActivity): Promise<SteerResponse> {
  await requireSupportedChatCommand(deps, text.trim())
  const active = deps.registry.activeRunStreamForSession(sid)
  if (active && deps.registry.activeRuns.get(active)?.origin === 'background') {
    const started = await start({ session_id: sid, message: text, request_id: steerId })
    return { accepted: true, fallback: null, stream_id: started.stream_id ? str(started.stream_id) : null, steer_id: steerId, started_turn: started }
  }
  // TAL-817: a prompt built-in steers with its expansion; the steer still shows as typed. A missing session is the steer's to report.
  let target: Session | null = null
  try { target = (await deps.sessionStore.get(sid, { metadataOnly: true })) } catch { target = null }
  const prompt = target ? await expandPromptBuiltin(deps, target, text, undefined) : null
  return (await deps.turns.steer(sid, prompt ?? text, displayText || (prompt === null ? '' : text), steerId, activity)) as SteerResponse
}

/** `chat.cancel` for a visible stream: Stop its turn and answer with the steers it withdrew and the session's phase. */
export async function cancelSessionStream(deps: AppDeps, streamId: string, sid: string | null): Promise<{ ok: true; cancelled: boolean; stream_id: string; withdrawn_steers: SteerWithdrawn[]; activity_phase?: SessionActivityPhase }> {
  const { cancelled, withdrawn } = await deps.turns.cancel(streamId)
  const activity_phase = sid ? await deps.background.activityPhase(sid, deps.activeProfile(), cancelled ? { excludeStreamId: streamId, terminalPhase: 'cancelled' } : {}) : undefined
  return { ok: true, cancelled, stream_id: streamId, withdrawn_steers: withdrawn, ...(activity_phase ? { activity_phase } : {}) }
}

/**
 * TAL-1165: the agent tool `session_send`. A running target gets `message` as a pending steer, the composer's queue; an
 * idle one starts a turn. A running turn that refuses the steer is the tool's error, never a second turn.
 */
export async function sendSessionMessage(deps: AppDeps, sid: string, message: string, activity?: TalariaActivity, serverOwner = true): Promise<SidecarServerResultInput<'server.session_send'>> {
  if (activity && await deps.sessions.owner?.isOwned(sid)) {
    const started = await startSessionChat(deps, { session_id: sid, message }, { talariaActivity: activity }, undefined, undefined, serverOwner)
    return { outcome: 'started', stream_id: started.stream_id ? str(started.stream_id) : null, steer_id: null }
  }
  if (deps.registry.activeRunStreamForSession(sid)) {
    const steered = await steerSessionChat(deps, sid, message, '', `steer-${randomUUID()}`, (body) => startSessionChat(deps, body, { talariaActivity: activity }, undefined, undefined, serverOwner), activity)
    if (steered.started_turn) return { outcome: 'started', stream_id: steered.stream_id ?? null, steer_id: null }
    if (steered.accepted) return { outcome: 'queued', stream_id: steered.stream_id ?? null, steer_id: steered.steer_id ?? null }
    if (steered.outcome_unknown === true) throw new HttpFailure(409, 'The message may have reached the agent. Reconcile the session before sending it again.', { code: 'send_unconfirmed', outcome_unknown: true })
    if (deps.registry.activeRunStreamForSession(sid)) throw new HttpFailure(409, `the session's running turn did not take the message (${steered.fallback ?? 'refused'})`, { code: 'steer_refused' })
  }
  const started = await startSessionChat(deps, { session_id: sid, message }, { talariaActivity: activity }, undefined, undefined, serverOwner)
  return { outcome: 'started', stream_id: started.stream_id ? str(started.stream_id) : null, steer_id: null }
}

/** Talaria producers enter here; peer-agent session_send deliberately uses sendSessionMessage. */
export function sendTalariaMessage(deps: AppDeps, sid: string, instruction: string, kind: string, summary: string, target?: TalariaActivity['target']): Promise<SidecarServerResultInput<'server.session_send'>> {
  return sendSessionMessage(deps, sid, instruction, talariaActivity(kind, summary, target))
}
