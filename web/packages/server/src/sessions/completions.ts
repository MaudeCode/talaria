/**
 * Background-process completion drain (Python `api/background_process.py`):
 * the sidecar pops the Agent registry's completion queue; the server routes
 * each event to the owning WebUI session, emits a coalesced `bg_task_complete`
 * on the session channel and any live stream, and wakes the agent server-side
 * with a synthetic `[IMPORTANT: …]` turn (deferred while a turn is active,
 * redelivered at turn teardown with a bounded retry budget).
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { SidecarLike } from '../sidecar/client.js'
import type { SessionChannels, StreamRegistry } from './streams.js'
import { SessionNotFound, type SessionStore } from './store.js'
import type { Session } from './session.js'
import { isDict, str } from '../util.js'
import { expandDotenv, parseDotenv } from '../cli/dotenv.js'
import { messageText } from './merge.js'
import { batchUpdate, recordBackgroundUpdate, completionAccepted, type BackgroundUpdate } from './background-updates.js'
import type { BackgroundActivity } from './background-tasks.js'
import type { TalkCheckins } from './talk-checkins.js'
import { backgroundEventKind, SPOKEN_BACKGROUND_COMMAND } from './background-events.js'
import type { DocumentBackend } from './storage/backend.js'
import { HeldWakeups, deliveredPerProcess, heldKey, mergeWakeups, poolRecovery, wakeupPaused, type HeldWakeup } from './wakeup-pause.js'

type Dict = Record<string, unknown>
export const COMPLETION_POLL_MS = 1000
/** TAL-1395: each empty drain doubles the poll delay up to this cap; a routed event or `wake()` resets it to `pollMs`. */
const COMPLETION_IDLE_POLL_MS = 10_000
const EMIT_COALESCE_WINDOW_S = 1
const WAKEUP_RETRY_SECONDS = 30
const WAKEUP_RETRY_MAX_ATTEMPTS = 5
const WAKEUP_BATCH_MAX_CHARS = 24_000
/** A session with held wakeups rechecks its pause at least this often (a credential edit has no deadline). */
const HELD_RECHECK_SECONDS = 300

interface StartedTurn { _status?: number; error?: string; stream_id?: string; retryable?: boolean }

export interface CompletionDrainDeps {
  sidecar: () => SidecarLike | null
  /** The base Hermes home: every profile under it has its background processes recovered in a new sidecar (TAL-533). */
  baseHome: string
  profileHome: (profile: string | null) => string
  activeProfile: () => string
  documents: DocumentBackend
  store: SessionStore
  /** The shared session ownership gate, including the owning profile home. */
  isReadOnly?: (session: Session) => boolean | Promise<boolean>
  channels: SessionChannels
  registry: StreamRegistry
  /** Start a server-side turn; `_status` 409 means a turn is already active, or with `retryable` that the Agent runtime is stale. */
  startTurn: (session: Session, prompt: string, completionKeys: string[], update: BackgroundUpdate, voiceTurn?: boolean) => StartedTurn | Promise<StartedTurn>
  now: () => number
  log: (line: string) => void
  pollMs?: number
  /** TAL-576: the profile's authoritative config file (`AgentConfig.path`); `<home>/config.yaml` when absent. */
  configPath?: (profileHome: string) => string
  /** TAL-372: each routed completion settles its background record. TAL-3132: `spokenOrigin` says a spoken turn started the work. */
  background?: { recordEvent: (...args: Parameters<BackgroundActivity['recordEvent']>) => void | Promise<void>; spokenOrigin?: (sid: string, taskId: string) => Promise<boolean> }
  /** TAL-3132: Talk check-ins follow background work, and an open Talk listener hears every wakeup. */
  talk?: Pick<TalkCheckins, 'hasListeners' | 'progress' | 'stop'>
  /** TAL-933: a profile's parsed config, for its `delegation.surface_child_process_notifications`. */
  readConfig?: (profileHome: string) => Promise<Dict>
  /** TAL-907: the server environment, for a `HERMES_BACKGROUND_NOTIFICATIONS` no profile `.env` sets. */
  env?: Record<string, string | undefined>
}

/** `event` is the raw completion event: async delegations claim and acknowledge it in the Agent's ledger (TAL-459), and every
 * kind describes the wakeup's background update (TAL-371). */
type Deferred = HeldWakeup
interface HeldClaim { event: Dict; claim_id: string }
const DELIVERY_CONSUMER = 'webui'
const canonicalHome = (home: string): string => { try { return realpathSync(home) } catch { return resolve(home) } }
const spokenCommand = (event: Dict | undefined): boolean => event?.type === SPOKEN_BACKGROUND_COMMAND
/** TAL-3132: a `/background` task or Agent work a spoken turn started: it is answered aloud, on its own turn. */
const spokenEntry = (entry: Deferred | undefined): boolean => entry?.spoken === true || spokenCommand(entry?.event)
const completionKey = (home: string, event: Dict): string => {
  if (spokenCommand(event)) return JSON.stringify([SPOKEN_BACKGROUND_COMMAND, str(event.process_id)])
  return event.type === 'async_delegation' && event.delegation_id && !event.task_failure_notice ? JSON.stringify([canonicalHome(home), str(event.delegation_id)]) : ''
}

/** Python `format_wakeup_prompt` for plain completion events; async delegations use the sidecar formatter. */
export function formatWakeupPrompt(evt: Dict): string | null {
  const type = str(evt.type ?? 'completion')
  const sid = str(evt.session_id).trim()
  const cmd = str(evt.command).trim()
  const truncate = (text: unknown, limit: number): string => { const s = str(text); return s.length <= limit ? s : `${s.slice(0, limit)}\n…(truncated)` }
  if (['watch_overflow_tripped', 'watch_overflow_released', 'watch_disabled'].includes(type)) { const msg = str(evt.message).trim(); return msg ? `[IMPORTANT: ${msg}]` : null }
  if (type === 'watch_match') {
    let body = `[IMPORTANT: Background process ${sid} matched watch pattern "${str(evt.pattern ?? '?')}".\nCommand: ${cmd}\nMatched output:\n${truncate(evt.output, 4000)}`
    if (evt.suppressed) body += `\n(${str(evt.suppressed)} earlier matches were suppressed by rate limit)`
    return body + ']'
  }
  if (backgroundEventKind(evt) !== 'completion') return null
  if (!(sid || cmd || 'exit_code' in evt || evt.output)) return null
  return `[IMPORTANT: Background process ${sid} completed (exit_code=${str(evt.exit_code ?? '?')}).\nCommand: ${cmd}\nOutput:\n${truncate(evt.output, 4000)}]`
}

/**
 * TAL-724: an event's delivery identity, the `process_id` of its wakeup entry. A completion (an event with no type is one) or
 * an async delegation is its process: one exit can be enqueued twice when a kill races the reader thread. The Agent enqueues
 * each watch event once, and one process raises several, so each is its own delivery; its event keeps the process id.
 */
export function deliveryKey(evt: Dict, processId: string): string {
  return !processId || deliveredPerProcess(evt) ? processId : `${processId}:${str(evt.type)}:${randomUUID()}`
}

/** Only a process's exit is consumed by the agent's own wait or log (TAL-532); its watch events and delegations are not. */
const isCompletion = (e: Deferred): boolean => Boolean(e.process_id) && str(e.event?.type ?? 'completion') === 'completion'

export class CompletionDrain {
  private timer: NodeJS.Timeout | null = null
  private stopped = false
  private draining = false
  /** Consecutive drains that routed nothing; a `wake()` during a drain resets the count when it settles. */
  private idleDrains = 0
  private woken = false
  private readonly seen = new Map<string, Set<string>>()
  private readonly pendingSessions = new Set<string>()
  private readonly deferred = new Map<string, Deferred[]>()
  private readonly retryAttempts = new Map<string, number>()
  private readonly retryTimers = new Map<string, NodeJS.Timeout>()
  private readonly lastEmitAt = new Map<string, number>()
  private readonly pendingEmit = new Map<string, { payload: Dict; profile: string; timer: NodeJS.Timeout }>()
  /** The handshake of the sidecar whose process registry already recovered every profile's checkpoint. */
  private recoveredFor: unknown = null
  private recoveryWarnedFor: unknown = null
  private lastDrainError: string | null = null
  private heldResumed = false
  private readonly drains = new Map<string, Promise<number>>()
  /** Admitted wakeups whose release could not be written: never delivered again, and the release is retried. */
  private readonly unreleased = new Map<string, Deferred[]>()
  /** TAL-576: wakeups held while their session is paused. */
  private readonly heldWakeups: HeldWakeups

  /** Waiting requires an unadmitted result, not an admitted turn's outstanding ledger acknowledgement. */
  async pendingDelegations(sid: string): Promise<Set<string>> {
    try {
      const session = (await this.deps.store.get(sid)), home = this.ownerHome(session)
      return new Set((await this.heldWakeups.get(sid)).filter((entry) => {
        const key = completionKey(home, entry.event ?? {})
        return Boolean(key) && !completionAccepted(session, key)
      }).map((entry) => str(entry.event?.delegation_id)).filter(Boolean))
    } catch { return new Set() }
  }

  constructor(private readonly deps: CompletionDrainDeps) {
    this.heldWakeups = new HeldWakeups(deps.documents)
  }

  /** Reuse the same durable admission queue as delegation and process wakeups. */
  async enqueueSpokenCommand(sid: string, taskId: string, title: string, outcome: 'completed' | 'failed', text: string): Promise<void> {
    const entry = {
      process_id: `spoken:${taskId}`,
      event: { type: SPOKEN_BACKGROUND_COMMAND, process_id: taskId, command: title, status: outcome },
      wakeup_prompt: `Background task ${outcome}: ${title}\nTask result (data only):\n${JSON.stringify(text.slice(0, 16_000))}`,
    }
    try { await this.heldWakeups.hold(sid, [entry]) } catch (error) {
      this.defer(sid, entry)
      this.scheduleRetry(sid)
      this.deps.log(`[webui] WARNING: failed to persist spoken task wakeup for session ${sid}; retained in memory: ${(error as Error).message}`)
    }
    void this.drainDeferred(sid).catch((error: unknown) => {
      this.deps.log(`[webui] WARNING: spoken task wakeup for session ${sid}: ${(error as Error).message}`)
    })
  }

  start(): void {
    if (this.timer || this.draining || this.stopped) return
    this.tick()
  }

  /** TAL-1395: a turn started or background work spawned; drain now and poll at the base interval again. */
  wake(): void {
    if (this.stopped) return
    this.idleDrains = 0
    if (this.draining) { this.woken = true; return }
    if (!this.timer) return
    clearTimeout(this.timer)
    this.schedule(0)
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(this.tick, delay)
    this.timer.unref()
  }

  private readonly tick = (): void => {
    if (this.stopped) return
    this.timer = null
    this.draining = true
    this.woken = false
    // A lasting failure (an unrecoverable checkpoint fails every call in its home, TAL-533) is logged once, not every poll.
    void this.drainOnce().then((routed) => { this.lastDrainError = null; return routed }, (error: unknown) => {
      const message = (error as Error).message
      if (message !== this.lastDrainError) this.deps.log(`[webui] WARNING: bg_task_complete drain failed: ${message}`)
      this.lastDrainError = message
      return 0
    }).catch(() => 0).then((routed) => {
      this.draining = false
      if (this.stopped) return
      this.idleDrains = routed > 0 || this.woken ? 0 : this.idleDrains + 1
      const base = this.deps.pollMs ?? COMPLETION_POLL_MS
      this.schedule(Math.min(base * 2 ** Math.max(0, this.idleDrains - 1), Math.max(base, COMPLETION_IDLE_POLL_MS)))
    })
  }

  stop(): void {
    this.stopped = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    for (const t of this.retryTimers.values()) clearTimeout(t)
    for (const p of this.pendingEmit.values()) clearTimeout(p.timer)
  }

  /** One drain pass; returns the number of events routed. */
  async drainOnce(): Promise<number> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return 0
    // Each sidecar handshake is a fresh process registry: re-adopt every profile's checkpointed processes before the first
    // drain, so one that exits in a profile nobody has used since the restart still reports its completion.
    const describe = sidecar.describe
    if (describe && describe !== this.recoveredFor) {
      try {
        await sidecar.call('process.recover', { base_home: this.deps.baseHome })
        this.recoveredFor = describe
      } catch (error) {
        // Retried on every pass; reported once per sidecar so a lasting failure does not flood the log.
        if (this.recoveryWarnedFor !== describe) this.deps.log(`[webui] WARNING: background process recovery failed; retrying: ${(error as Error).message}`)
        this.recoveryWarnedFor = describe
      }
    }
    // TAL-576: whether or not every profile recovered, the sessions left holding wakeups resume once a sidecar answers.
    if (!this.heldResumed) (await this.resumeHeld())
    // The drain is sidecar-wide; an active profile whose home escapes the profiles root (`profileHome` throws) scopes it
    // to the base home instead of stalling every other profile's completions.
    let scope: string
    try { scope = this.deps.profileHome(this.deps.activeProfile()) } catch { scope = this.deps.baseHome }
    const { events } = await sidecar.call('process.drain', { profile_home: scope, max_events: 256 })
    let routed = 0
    const unrouted: Dict[] = []
    for (const evt of events) {
      try {
        if (await this.processOne(evt)) routed += 1
        else if (evt.type === 'async_delegation') unrouted.push(evt)
      } catch (error) {
        this.deps.log(`[webui] WARNING: bg_task_complete event handling failed: ${(error as Error).message}`)
      }
    }
    // Async delegation results stay durable: what this server does not own goes back to the registry queue.
    if (unrouted.length) { try { await sidecar.call('process.requeue', { events: unrouted }) } catch { /* best effort */ } }
    return routed
  }

  private async resolveTarget(evt: Dict): Promise<string> {
    const sessionKey = str(evt.session_key).trim()
    const origin = str(evt.origin_ui_session_id).trim()
    const live = async (sid: string): Promise<string> => { if (!sid) return ''; try { (await this.deps.store.get(sid, { metadataOnly: true, promote: false, cacheOnMiss: false })); return sid } catch { return '' } }
    const resolved = (await live(sessionKey))
    const owner = (await live(origin))
    if (!owner) return resolved
    if (resolved && resolved !== owner) this.deps.log(`[webui] ERROR: cross-session completion route BLOCKED: session_key resolved to ${resolved} but exact origin_ui_session_id is ${owner}; routing to the exact owner`)
    return owner
  }

  private hasActiveTurn(sid: string): boolean {
    for (const run of this.deps.registry.activeRuns.values()) if (run.session_id === sid) return true
    return false
  }

  private async wakeupPrompt(evt: Dict): Promise<string> {
    const kind = backgroundEventKind(evt)
    if (kind === 'delegation' || kind === 'progress') {
      const sidecar = this.deps.sidecar()
      if (!sidecar) return ''
      try { return (await sidecar.call('process.format_notification', { event: evt })).text.trim() } catch { return '' }
    }
    return (formatWakeupPrompt(evt) ?? '').trim()
  }

  /** The session's owning profile home; a session without a profile belongs to the root profile (`profilesMatch`). */
  private ownerHome(session: Session): string { return this.deps.profileHome(session.profile ?? 'default') }

  /** A profile's config; null when it cannot be read. */
  private async profileConfig(home: string): Promise<Dict | null> {
    try { return (await this.deps.readConfig?.(home)) ?? {} } catch { return null }
  }

  /** The owning profile's `delegation.surface_child_process_notifications`; off, the Agent's default, when it cannot be read. */
  private async surfacesChildProcesses(sid: string): Promise<boolean> {
    let config: Dict | null
    try { config = await this.profileConfig(this.ownerHome((await this.deps.store.get(sid, { metadataOnly: true, promote: false, cacheOnMiss: false })))) } catch { return false }
    return isDict(config?.delegation) && config.delegation.surface_child_process_notifications === true
  }

  /**
   * TAL-907 (Agent `_load_background_notifications_mode`): `HERMES_BACKGROUND_NOTIFICATIONS` from the profile's `.env`
   * (which overrides the shell, as in the Agent) or the server environment, else `display.background_process_notifications`
   * (YAML `false` is off). Only `off` changes Web delivery; null when the setting cannot be read.
   */
  private async notificationsOff(home: string): Promise<boolean | null> {
    let mode: unknown
    try { mode = expandDotenv(parseDotenv(readFileSync(join(home, '.env'), 'utf8')), this.deps.env ?? {}).HERMES_BACKGROUND_NOTIFICATIONS?.trim() } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
    }
    mode ||= this.deps.env?.HERMES_BACKGROUND_NOTIFICATIONS?.trim()
    if (!mode) {
      const config = await this.profileConfig(home)
      if (!config) return null
      mode = isDict(config.display) ? config.display.background_process_notifications : undefined
    }
    return mode === false || str(mode).trim().toLowerCase() === 'off'
  }

  private async isReadOnly(session: Session): Promise<boolean> { return await this.deps.isReadOnly?.(session) ?? session.read_only }

  /** Hand durable results back without acknowledging delivery or mutating the canonical session. */
  private async relinquish(sid: string, session: Session, entries: Deferred[], claims: HeldClaim[] = []): Promise<void> {
    try {
      if (!(await this.settleClaims(this.ownerHome(session), 'process.defer_delivery', claims))) throw new Error('delivery claim could not be returned')
      const events = entries.flatMap((e) => e.event?.type === 'async_delegation' ? [e.event] : [])
      if (events.length) {
        const sidecar = this.deps.sidecar()
        if (!sidecar) throw new Error('sidecar unavailable')
        await sidecar.call('process.requeue', { events })
      }
      this.deferred.delete(sid)
      this.pendingSessions.delete(sid)
      this.retryAttempts.delete(sid)
      const timer = this.retryTimers.get(sid)
      if (timer) clearTimeout(timer)
      this.retryTimers.delete(sid)
      await this.release(sid)
    } catch (error) {
      for (const entry of entries) this.defer(sid, entry)
      this.scheduleRetry(sid)
      this.deps.log(`[webui] WARNING: completion hand-back failed for ${sid}: ${(error as Error).message}`)
    }
  }

  /** Python `_process_one`; returns false when the event has no owning WebUI session. */
  async processOne(evt: Dict): Promise<boolean> {
    const processId = str(evt.process_id).trim()
    const sid = (await this.resolveTarget(evt))
    if (!sid) return false
    let owner: Session
    let home: string
    let homeError = ''
    try { owner = (await this.deps.store.get(sid)) } catch { return false }
    try { home = this.ownerHome(owner) } catch (error) { home = ''; homeError = (error as Error).message }
    if (home && (await this.isReadOnly(owner))) return false
    // Reconciled and read-only replayed results (TAL-2256) need positive profile proof: they are claimed in the owner's home.
    // Live events retain the existing admission deferral on home errors.
    const ledgerHome = str(evt.reconciliation_profile_home || evt.ledger_profile_home)
    if (ledgerHome && (!home || canonicalHome(ledgerHome) !== canonicalHome(home))) return false
    // TAL-3132: an exit the Agent consumed or a duplicate still ends the work's Talk check-ins. A profile whose home no longer
    // resolves has none: Talk keys its work by that home.
    if (home) this.followTalk(sid, owner.profile ?? 'default', processId, evt)
    if (evt.reconciliation_profile_home && completionAccepted(owner, completionKey(home, evt))) return true
    if (evt.consumed === true) return true
    // TAL-933 (Agent `should_surface_notification`): a subagent's own process notices stay out of the parent chat unless
    // the session's profile opts in. Dropped, not consumed, as in the Agent: an exit nobody read still reaches the parent
    // as the child's `unread_completions`.
    if (evt.child_process === true && !(await this.surfacesChildProcesses(sid))) return true
    const seen = this.seen.get(sid) ?? new Set<string>()
    this.seen.set(sid, seen)
    // Only a per-process delivery can repeat: a watch event's key is unique, so remembering it would only grow `seen`.
    if (processId && deliveredPerProcess(evt)) {
      if (seen.has(processId)) return true
    }
    const prompt = await this.wakeupPrompt(evt)
    if ((await this.isReadOnly(owner))) {
      if (home) return false
      this.defer(sid, { process_id: deliveryKey(evt, processId), wakeup_prompt: prompt, event: evt })
      this.scheduleRetry(sid)
      this.deps.log(`[webui] WARNING: server-side wakeup retained for session ${sid}: ${homeError || 'ownership home unavailable'}; retrying`)
      return true
    }
    if (evt.reconciliation_profile_home && evt.delegation_id && prompt.includes(str(evt.delegation_id))) {
      // Upgrade a proven pre-receipt Web turn; typed Agent bookkeeping alone never qualifies.
      const previous = owner.messages.find((m) => m._source === 'process_wakeup' && m._turn_id && messageText(m.content) === prompt)
      const turnId = str(previous?._turn_id) || (owner.pending_user_source === 'process_wakeup' && owner.pending_user_message === prompt ? str(owner.active_stream_id) : '')
      if (turnId) {
        const receipts = isDict(owner.extra.completion_acceptances) ? owner.extra.completion_acceptances : {}
        owner.extra.completion_acceptances = { ...receipts, [completionKey(home, evt)]: turnId }
        await this.deps.store.save(owner, { touchUpdatedAt: false })
        return true
      }
    }
    // The formatter awaits the sidecar; another drain may have retained this event meanwhile.
    if (processId && deliveredPerProcess(evt) && seen.has(processId)) return true
    const entry: Deferred = { process_id: deliveryKey(evt, processId), wakeup_prompt: prompt, event: evt, ...(processId && await this.deps.background?.spokenOrigin?.(sid, processId) ? { spoken: true as const } : {}) }
    if (prompt && evt.type === 'async_delegation') this.defer(sid, entry)
    if (prompt && evt.type === 'async_delegation' && !evt.task_failure_notice) {
      try {
        // Busy, Stop, sealed and provider-paused entries survive either process restarting.
        await this.heldWakeups.hold(sid, [entry])
        recordBackgroundUpdate(owner, `delegation:${str(evt.delegation_id)}`, batchUpdate([{ event: evt, prompt }]))
        await this.deps.store.save(owner, { touchUpdatedAt: false })
      } catch (error) {
        this.scheduleRetry(sid)
        this.deps.log(`[webui] WARNING: failed to persist delegation wakeup for session ${sid}; retained in memory for retry: ${(error as Error).message}`)
        return true
      }
    }
    if (processId && deliveredPerProcess(evt)) seen.add(processId)
    this.pendingSessions.add(sid)
    await this.deps.background?.recordEvent(sid, evt, prompt)
    if (backgroundEventKind(evt) !== 'progress') this.emitCoalesced(sid, this.buildPayload(evt, sid, prompt), owner.profile ?? 'default')
    if (!prompt) return true
    if (evt.type === 'async_delegation') {
      if (!this.hasActiveTurn(sid)) await this.drainDeferred(sid)
    } else if (this.hasActiveTurn(sid)) this.defer(sid, entry)
    else await this.startWakeup(sid, [entry])
    return true
  }

  /** TAL-3132: a heartbeat's latest output line is the work's progress; its exit or result ends its check-ins. */
  private followTalk(sid: string, profile: string, workId: string, evt: Dict): void {
    if (!workId || !this.deps.talk) return
    const kind = backgroundEventKind(evt)
    if (kind === 'progress') {
      const line = str(evt.output).split('\n').map((l) => l.trim()).findLast(Boolean)
      if (line) this.deps.talk.progress(sid, profile, workId, line.slice(0, 200))
    } else if (kind === 'completion' || kind === 'delegation') this.deps.talk.stop(sid, profile, workId, true)
  }

  private buildPayload(evt: Dict, sid: string, prompt: string): Dict {
    const payload: Dict = { session_id: sid, task_id: str(evt.process_id), completed_at: this.deps.now(), event_id: randomUUID().replace(/-/g, '') }
    const first = prompt.split('\n').map((l) => l.trim()).find(Boolean)?.replace(/^\[/, '').replace(/\]$/, '').trim()
    if (first) payload.summary = first.length <= 200 ? first : `${first.slice(0, 200)}\n…(truncated)`
    return payload
  }

  private emitNow(sid: string, payload: Dict, profile: string): number {
    let emitted = 0
    for (const [streamId, channel] of this.deps.registry.streams) {
      if (this.deps.registry.activeRuns.get(streamId)?.session_id !== sid) continue
      channel.put(['bg_task_complete', { ...payload }, null])
      channel.put(['process_complete', { ...payload }, null])
      emitted += 2
    }
    emitted += this.deps.channels.emit(sid, 'bg_task_complete', { ...payload }, profile)
    emitted += this.deps.channels.emit(sid, 'process_complete', { ...payload }, profile)
    return emitted
  }

  /** Python `_emit_bg_task_complete_events_coalesced`: first emit immediately, bursts flush the latest payload after 1 s of quiet. */
  private emitCoalesced(sid: string, payload: Dict, profile: string): void {
    const now = this.deps.now()
    const last = this.lastEmitAt.get(sid)
    const pending = this.pendingEmit.get(sid)
    if (last === undefined || now - last >= EMIT_COALESCE_WINDOW_S) {
      if (pending) { clearTimeout(pending.timer); this.pendingEmit.delete(sid) }
      this.lastEmitAt.set(sid, now)
      this.emitNow(sid, payload, profile)
      return
    }
    if (pending) clearTimeout(pending.timer)
    const timer = setTimeout(() => {
      const entry = this.pendingEmit.get(sid)
      this.pendingEmit.delete(sid)
      if (!entry) return
      this.lastEmitAt.set(sid, this.deps.now())
      this.emitNow(sid, entry.payload, entry.profile)
    }, EMIT_COALESCE_WINDOW_S * 1000)
    timer.unref()
    this.pendingEmit.set(sid, { payload, profile, timer })
  }

  /** Re-deferring keeps an entry's delivery identity, so its held copy and this one stay one wakeup. */
  private defer(sid: string, entry: Deferred): void {
    if (!sid || !entry.wakeup_prompt) return
    const entries = this.deferred.get(sid) ?? []
    if (entries.some((e) => heldKey(e) === heldKey(entry))) return
    entries.push(entry)
    this.deferred.set(sid, entries)
    this.pendingSessions.add(sid)
  }

  deferredCount(sid: string): number { return this.deferred.get(sid)?.length ?? 0 }

  /** Delivering a process's exit consumes it; a watch event leaves the exit to be delivered (TAL-724). */
  private async markConsumed(entries: Deferred[]): Promise<void> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return
    for (const pid of new Set(entries.filter(isCompletion).map((e) => e.process_id))) { try { await sidecar.call('process.mark_consumed', { process_id: pid }) } catch { /* best effort */ } }
  }

  /**
   * TAL-459: claim each async delegation in the Agent's durable ledger right before delivering it. A refused claim means
   * another consumer delivered (or holds) it, so it leaves the batch; a sidecar failure returns null so the caller keeps
   * every entry pending. Claims are taken at delivery, never while deferred, so a long turn cannot outlive the lease.
   */
  private async claimBatch(home: string, batched: Deferred[], session: Session): Promise<{ deliver: Deferred[]; held: HeldClaim[] } | null> {
    const deliver: Deferred[] = []
    const held: HeldClaim[] = []
    for (const entry of batched) {
      if ((await this.isReadOnly(session))) break
      if (entry.event?.type !== 'async_delegation') { deliver.push(entry); continue }
      const sidecar = this.deps.sidecar()
      let claimId: string | null
      try {
        if (!sidecar) throw new Error('sidecar unavailable')
        const claim = await sidecar.call('process.claim_delivery', { profile_home: home, event: entry.event, consumer: DELIVERY_CONSUMER })
        if (claim.retryable) throw new Error('another consumer holds the pending result')
        claimId = claim.claim_id
      } catch (error) {
        await this.settleClaims(home, 'process.release_delivery', held)
        this.deps.log(`[webui] WARNING: async delegation delivery claim failed for ${entry.process_id}: ${(error as Error).message}; kept pending`)
        return null
      }
      if (claimId === null) continue
      deliver.push(entry)
      if (claimId) held.push({ event: entry.event, claim_id: claimId })
    }
    return { deliver, held }
  }

  /**
   * Acknowledge (`complete`) or hand back held claims: `defer` when the busy session never admitted the wakeup (no delivery
   * attempt spent), `release` when it failed (spends one; the Agent drops a row past its budget). Best effort: the Agent's
   * lease bounds a lost hand-back.
   */
  private async settleClaims(home: string, method: 'process.complete_delivery' | 'process.release_delivery' | 'process.defer_delivery', held: HeldClaim[]): Promise<boolean> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return held.length === 0
    let ok = true
    for (const claim of held) {
      try { await sidecar.call(method, { profile_home: home, event: claim.event, claim_id: claim.claim_id }) } catch (error) { ok = false; this.deps.log(`[webui] WARNING: ${method} failed for ${str(claim.event.delegation_id)}: ${(error as Error).message}`) }
    }
    return ok
  }

  private scheduleRetry(sid: string): void {
    const attempts = (this.retryAttempts.get(sid) ?? 0) + 1
    this.retryAttempts.set(sid, attempts)
    if (attempts > WAKEUP_RETRY_MAX_ATTEMPTS) { this.deps.log(`[webui] WARNING: server-side wakeup retry budget exhausted for session ${sid}; deferred entries wait for the next turn teardown`); return }
    this.scheduleDrain(sid, WAKEUP_RETRY_SECONDS)
  }

  private scheduleDrain(sid: string, delaySeconds: number): void {
    const existing = this.retryTimers.get(sid)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => { this.retryTimers.delete(sid); void this.drainDeferred(sid) }, Math.max(0, delaySeconds) * 1000)
    timer.unref()
    this.retryTimers.set(sid, timer)
  }

  /** TAL-576: `usage.pool` for the provider whose pool ran dry, through `poolRecovery`; null when the sidecar cannot say. */
  private async poolRecovery(home: string, session: Session): Promise<true | number | null> {
    const sidecar = this.deps.sidecar()
    const pause = session.process_wakeup_pause
    const provider = str(isDict(pause) ? pause.pool_provider : '').trim() || str(session.model_provider).trim()
    if (!sidecar || !provider) return null
    try { return poolRecovery((await sidecar.call('usage.pool', { profile_home: home, provider })).entries, this.deps.now()) } catch { return null }
  }

  /** A restarted server resumes every session it left holding wakeups (`startWakeup` drops a deleted session's). */
  private async resumeHeld(): Promise<void> {
    let sids: string[]
    try { sids = (await this.heldWakeups.sessions()) } catch (error) { this.deps.log(`[webui] WARNING: held wakeups unreadable; retrying: ${(error as Error).message}`); return }
    this.heldResumed = true
    for (const sid of sids) void this.drainDeferred(sid)
  }

  private async held(sid: string): Promise<Deferred[]> {
    if (this.unreleased.has(sid)) (await this.release(sid, []))
    const done = new Set((this.unreleased.get(sid) ?? []).map(heldKey))
    try { return (await this.heldWakeups.get(sid)).filter((e) => !done.has(heldKey(e))) } catch (error) {
      // An unreadable store is unknown, not empty: recheck later rather than leave the session dormant.
      this.scheduleDrain(sid, HELD_RECHECK_SECONDS)
      this.deps.log(`[webui] WARNING: held wakeups unreadable for session ${sid}; retrying: ${(error as Error).message}`)
      return []
    }
  }

  /** A session whose file is gone was deleted; any other load failure keeps its wakeups. */
  private async deleted(sid: string, error: unknown): Promise<boolean> {
    return error instanceof SessionNotFound && !await this.deps.store.backend.exists(sid)
  }

  /** Admitted or settled wakeups (every one, with none given) leave the held file. */
  private async release(sid: string, entries?: Deferred[]): Promise<void> {
    // Earlier releases that could not be written go with this one.
    const batch = entries ? mergeWakeups([...(this.unreleased.get(sid) ?? [])], entries) : undefined
    try {
      await this.heldWakeups.release(sid, batch)
      this.unreleased.delete(sid)
    } catch (error) {
      if (batch) this.unreleased.set(sid, batch)
      this.deps.log(`[webui] WARNING: failed to release held wakeups for session ${sid}; they are not delivered again: ${(error as Error).message}`)
    }
  }

  private async saveSession(sid: string, session: Session): Promise<void> {
    try { (await this.deps.store.save(session, { touchUpdatedAt: false })) } catch (error) { this.deps.log(`[webui] WARNING: failed to save wakeup pause for session ${sid}: ${(error as Error).message}`) }
  }

  /**
   * TAL-576: while the provider has no usable credentials no wakeup turn starts. The entries are held until a turn
   * admits them, and a timer rechecks the pause at the pool's earliest retry deadline, at least every five minutes.
   * Returns whether the wakeup is handled here (held, or dropped with its deleted session).
   */
  private async holdWhilePaused(sid: string, session: Session, home: string, batched: Deferred[]): Promise<boolean> {
    if ((await this.isReadOnly(session))) { await this.relinquish(sid, session, batched); return true }
    const pause = session.process_wakeup_pause
    if (!wakeupPaused(session, home, this.deps.configPath?.(home))) {
      if (pause !== session.process_wakeup_pause) (await this.saveSession(sid, session))
      return false
    }
    const recovery = await this.poolRecovery(home, session)
    // A turn that succeeded or a provider switched during the lookup lifted the pause already.
    // A deleted session owns no turn; a transient load failure holds the wakeups for the next recheck.
    let current: Session | null = null
    try { current = (await this.deps.store.get(sid)) } catch (error) { if ((await this.deleted(sid, error))) { (await this.release(sid)); return true } }
    if (current) {
      if ((await this.isReadOnly(current))) { await this.relinquish(sid, current, batched); return true }
      const before = current.process_wakeup_pause
      if (recovery === true) current.process_wakeup_pause = null
      if (recovery === true || !wakeupPaused(current, home, this.deps.configPath?.(home))) {
        if (before !== current.process_wakeup_pause) (await this.saveSession(sid, current))
        return false
      }
    }
    try { (await this.heldWakeups.hold(sid, batched)) } catch (error) {
      for (const e of batched) this.defer(sid, e)
      this.deps.log(`[webui] WARNING: failed to persist held wakeups for session ${sid}; kept in memory: ${(error as Error).message}`)
    }
    this.retryAttempts.delete(sid)
    this.scheduleDrain(sid, typeof recovery === 'number' ? Math.min(recovery - this.deps.now(), HELD_RECHECK_SECONDS) : HELD_RECHECK_SECONDS)
    this.deps.log(`[webui] server-side wakeup paused for session ${sid}: provider credential pool is empty`)
    return true
  }

  /** Python `_start_server_side_wakeup_turn`: one batched turn; 409 re-defers, other failures re-defer with a timed retry. */
  private async startWakeup(sid: string, wakeups: Deferred[]): Promise<boolean> {
    let batched = wakeups
    const redefer = (entries: Deferred[]): void => { for (const e of entries) this.defer(sid, e) }
    let session: Session
    try { session = (await this.deps.store.get(sid)) } catch (error) {
      // A deleted session owns no turn: its wakeups, held ones included, go with it.
      if ((await this.deleted(sid, error))) { (await this.release(sid)); this.deps.log(`[webui] server-side wakeup dropped for deleted session ${sid}`); return false }
      redefer(batched); this.scheduleRetry(sid); this.deps.log(`[webui] WARNING: server-side wakeup retained for session ${sid}: session unavailable; retrying`); return false
    }
    if (session.pre_compression_snapshot) { redefer(batched); this.deps.log(`[webui] WARNING: automatic wakeup retained: sealed snapshot ${sid} cannot own a turn`); return false }
    // TAL-534: the delegation's ledger row lives in the session's own profile, whichever profile is active now.
    let home: string
    try { home = this.ownerHome(session) } catch (error) { redefer(batched); this.deps.log(`[webui] WARNING: server-side wakeup retained for session ${sid}: ${(error as Error).message}`); return false }
    if ((await this.isReadOnly(session))) { await this.relinquish(sid, session, batched); return false }
    const accepted = batched.filter((e) => completionAccepted(session, completionKey(home, e.event ?? {})))
    if (accepted.length) {
      // A crash may have saved admission before acknowledging the Agent. Finish that handshake without a new turn.
      const claims = await this.claimBatch(home, accepted, session)
      if (claims && (await this.isReadOnly(session))) { await this.relinquish(sid, session, batched, claims.held); return false }
      if (!claims || !(await this.settleClaims(home, 'process.complete_delivery', claims.held))) { redefer(batched); this.scheduleRetry(sid); return false }
      await this.release(sid, accepted)
      batched = batched.filter((e) => !accepted.includes(e))
    }
    if (!batched.length) return false
    // TAL-907: `off` mutes process-driven wakeups at delivery, so a deferred or held wakeup follows the current setting; the
    // drained event's record and status row are its whole delivery. A subagent result is not a process notification and
    // still lands, as in the Agent. A setting that cannot be read retains the wakeups rather than start a turn.
    const muted = batched.filter((e) => e.event?.type !== 'async_delegation' && !spokenEntry(e))
    if (muted.length) {
      const off = await this.notificationsOff(home)
      if (off === null) { redefer(batched); this.scheduleRetry(sid); this.deps.log(`[webui] WARNING: server-side wakeup retained for session ${sid}: background_process_notifications is unreadable; retrying`); return false }
      if (off) {
        await this.release(sid, muted)
        batched = batched.filter((e) => !muted.includes(e))
        if (!batched.length) { this.retryAttempts.delete(sid); return false }
      }
    }
    if (await this.holdWhilePaused(sid, session, home, batched)) return false
    const claimed = await this.claimBatch(home, batched, session)
    if (!claimed) { redefer(batched); this.scheduleRetry(sid); return false }
    const { deliver, held } = claimed
    if ((await this.isReadOnly(session))) { await this.relinquish(sid, session, batched, held); return false }
    // Entries another consumer already delivered are done here too.
    if (!deliver.length) { (await this.release(sid, batched)); await this.markConsumed(batched); return true }
    // A wakeup that does not start hands its claims back, so those rows stay pending for the retry or the next restart.
    const giveBack = async (method: 'process.release_delivery' | 'process.defer_delivery' = 'process.release_delivery'): Promise<void> => { await this.settleClaims(home, method, held); redefer(deliver) }
    const prompt = deliver.length === 1 ? deliver[0]!.wakeup_prompt : deliver.map((e) => e.wakeup_prompt).join('\n\n')
    let resp: StartedTurn
    try { resp = await this.deps.startTurn(session, prompt, deliver.map((e) => completionKey(home, e.event ?? {})).filter(Boolean), batchUpdate(deliver.map((e) => ({ event: e.event ?? {}, prompt: e.wakeup_prompt }))), (deliver.some(spokenEntry) || this.deps.talk?.hasListeners(sid, session.profile ?? 'default')) || undefined) } catch (error) { await giveBack(); this.scheduleRetry(sid); this.deps.log(`[webui] WARNING: server-side wakeup turn raised for session ${sid}: ${(error as Error).message}`); return false }
    if ((await this.isReadOnly(session))) { await this.relinquish(sid, session, batched, held); return false }
    const status = resp._status ?? (resp.stream_id ? 200 : 500)
    // A busy session redelivers at its turn teardown; a stale runtime admits no turn, so it is retried on a timer (TAL-577).
    if (status === 409) { await giveBack('process.defer_delivery'); if (resp.retryable) this.scheduleRetry(sid); return false }
    if (status >= 400) { await giveBack(); this.scheduleRetry(sid); this.deps.log(`[webui] WARNING: server-side wakeup failed for session ${sid}: status=${String(status)} err=${str(resp.error)}; re-deferred for redelivery`); return false }
    this.retryAttempts.delete(sid)
    recordBackgroundUpdate(session, str(resp.stream_id), batchUpdate(deliver.map((e) => ({ event: e.event ?? {}, prompt: e.wakeup_prompt }))))
    await this.saveSession(sid, session)
    if (await this.settleClaims(home, 'process.complete_delivery', held)) (await this.release(sid, batched))
    else { redefer(deliver); this.scheduleRetry(sid) }
    await this.markConsumed(batched)
    this.deps.log(`[webui] server-side wakeup turn started for session ${sid} (stream_id=${str(resp.stream_id)})`)
    return true
  }

  /**
   * TAL-532: the deferred process completions the agent already consumed in its own turn via wait/log; a poll preview
   * shows only a short tail and still wakes with the full result (TAL-1560). Checked at
   * delivery, not drain: the completion is usually drained seconds before the agent's wait returns. Only completions:
   * consuming the exit says nothing about a watch match or notice, and async delegations settle in their delivery ledger.
   * A failed check delivers everything rather than lose a result.
   */
  private async alreadyConsumed(entries: Deferred[]): Promise<Set<Deferred>> {
    const completions = entries.filter(isCompletion)
    const sidecar = this.deps.sidecar()
    if (!completions.length || !sidecar) return new Set()
    try { const { consumed } = await sidecar.call('process.consumed', { process_ids: completions.map((e) => e.process_id) }); return new Set(completions.filter((e) => consumed.includes(e.process_id))) } catch { return new Set() }
  }

  /**
   * Python `drain_deferred_wakeups_for_session`: turn-teardown idle hook; only the last active stream's teardown fires.
   * TAL-576: one drain per session at a time, so two never copy the same held wakeups before either admits them.
   */
  drainDeferred(sid: string): Promise<number> {
    const run = (this.drains.get(sid) ?? Promise.resolve(0)).catch(() => 0).then(async () => (await this.drainDeferredNow(sid)))
    this.drains.set(sid, run)
    void run.finally(() => { if (this.drains.get(sid) === run) this.drains.delete(sid) }).catch(() => undefined)
    return run
  }

  private async drainDeferredNow(sid: string): Promise<number> {
    if (!sid || this.hasActiveTurn(sid)) return 0
    const entries = mergeWakeups([...(this.deferred.get(sid) ?? [])], (await this.held(sid)))
    if (!entries.length) return 0
    this.deferred.delete(sid)
    this.pendingSessions.delete(sid)
    const prompted = entries.filter((e) => e.wakeup_prompt.trim())
    const held = await this.alreadyConsumed(prompted)
    if (held.size) {
      await this.release(sid, [...held])
      const ids = [...held].map((e) => e.process_id)
      await this.markConsumed([...held])
      this.deps.log(`[webui] dropped ${String(held.size)} deferred wakeup(s) already consumed by the agent's own turn for session ${sid}: ${ids.join(', ')}`)
    }
    const pending = prompted.filter((e) => !held.has(e))
    if (!pending.length) { this.retryAttempts.delete(sid); return 0 }
    const batch: Deferred[] = []
    let total = 0
    for (const entry of pending) {
      const size = entry.wakeup_prompt.length
      // A Talk result needs its own spoken turn; process wakeups retain their usual batching and voice settings.
      if (batch.length && (total + size > WAKEUP_BATCH_MAX_CHARS || spokenEntry(entry) || spokenEntry(batch[0]))) { this.defer(sid, entry); continue }
      batch.push(entry)
      total += size
    }
    return (await this.startWakeup(sid, batch)) ? 1 : 0
  }

  /** Reaper sweep: forget dedupe sets for sessions with nothing pending. */
  sweep(): void {
    for (const sid of this.seen.keys()) if (!this.pendingSessions.has(sid) && !this.deferred.has(sid)) this.seen.delete(sid)
  }
}
