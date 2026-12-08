/**
 * Per-profile session activity shared by every notification channel: one row per session with a live or
 * recently finished run, its phase, and whether a browser tab for the profile mutes alerts. Channels add their
 * own transport fields (the Relay adds revisions and event IDs) on top of these rows.
 */
import { randomBytes } from 'node:crypto'
import type { ActivitySummary, ActivityTool, AgentNotifyLevel, DecisionReviewRef, SessionActivityPhase } from '@maudecode/talaria-web-contracts'
import { settledActivityPhase, type BackgroundActivity } from '../background-tasks.js'
import { promptHeadId, type PendingPrompts } from '../pending.js'
import type { SessionPrefixIndex } from '../prefix-index.js'
import type { PresenceLeases } from '../relay.js'
import type { Session } from '../session.js'
import type { SessionStore } from '../store.js'
import type { ActiveRun, StreamRegistry } from '../streams.js'
import type { TurnOrigin } from '../background-updates.js'
import { str } from '../../util.js'
import { activityTool, heldActivityTool, isApprovalTool, redactString } from '../../redact.js'
import { displaySetting } from '../display-settings.js'

const TERMINAL_RETENTION_S = 15 * 60
// ponytail: bounds the terminal ledger when no channel ever reads it; the oldest finished run goes first.
const TERMINAL_MAX = 1024
export const TERMINAL_PHASES = ['completed', 'failed', 'cancelled'] as const
// TAL-1970: per session, at most NOTICE_LIMIT notices per NOTICE_WINDOW_S and one `attention` notice per ATTENTION_GAP_S.
const NOTICE_LIMIT = 5
const NOTICE_WINDOW_S = 10 * 60
const ATTENTION_GAP_S = 60
// The rate limit allows at most 10 notices in a finished run's retention; a row never carries more.
const NOTICES_SHOWN = 10

/** TAL-1970: what the agent's `notify` asked to tell the user; a row carries the session's recent unmuted ones. */
export interface AgentNotice { id: string; title: string; body: string; level: AgentNotifyLevel }

export interface ActivityDeps {
  registry: StreamRegistry
  pending: PendingPrompts
  store: SessionStore
  presence: PresenceLeases
  personIsolation?: () => boolean
  background?: BackgroundActivity
  activitySummary?: (session: Session) => ReturnType<SessionPrefixIndex['activitySummary']>
  profilesMatch: (row: string | null | undefined, active: string | null | undefined) => boolean
  /** TAL-1966: the session's newest decision review by creation, which alerts once when a row first holds it. */
  decisionReview?: (sid: string) => Pick<DecisionReviewRef, 'review_id' | 'title'> | null
  /** TAL-2336: the `api_redact_enabled` policy, which a row's current call is redacted under as its transcript row is. */
  redactEnabled?: () => boolean
  /** TAL-2336: the `activity_call_details` setting; off, a row's call carries no text it named. */
  callDetails?: () => boolean
  now: () => number
}

export interface ActivityState {
  sessionId: string
  streamId: string | null
  title: string
  phase: string
  activityPhase?: SessionActivityPhase
  startedAt: number
  updatedAt: number
  /** TAL-874: tool calls the run started, and its last phase change or tool event (epoch ms); absent without a tracked run. */
  toolCount?: number
  activityAt?: number
  /** TAL-2336: the call a live row's run shows: its latest running call, else its last finished one, or the one an approval holds. */
  currentTool?: ActivityTool
  /**
   * TAL-1422: the run's plan (`planProgress`) and the session's running workers (`runningWorkers`), sent on every row whose
   * background work could be read: 0 of 0 once the plan has nothing open or the run finished, 0 workers when none runs.
   */
  planCompleted?: number
  planTotal?: number
  workerCount?: number
  deepLink: string
  alertEligible: boolean
  /** TAL-873: who started the row's turn; the Relay mutes a `background` completion unless the device opts in. */
  origin: TurnOrigin
  /** The approval at the head of the queue while the session waits for one, as an opaque digest (TAL-59). */
  approvalHeadId?: string
  /** TAL-2232: that approval's own id, which only an authenticated Web client receives; the Relay gets the digest. */
  approvalId?: string
  /** TAL-1469: the question at the head of the queue while the session waits for input, as the same kind of digest. */
  inputHeadId?: string
  /** TAL-1966: the session's newest decision review by creation and its title; its alert opens the review. */
  decisionReviewId?: string
  decisionReviewTitle?: string
  /** TAL-1970: the session's unmuted agent notices, oldest first, until they expire; each one a channel has not seen alerts once. */
  agentNotices?: AgentNotice[]
  /** TAL-48: the session's person under person isolation; channels never send it, they filter by it. */
  ownerPersonId: string | null
}

/** The fields of a row every channel shows. The Relay adds its transport fields; the activity summary renames a few. */
export function activityRowFields(row: ActivityState) {
  return { sessionId: row.sessionId, streamId: row.streamId, ...(row.activityPhase ? { activityPhase: row.activityPhase } : {}), title: row.title, phase: row.phase, startedAt: row.startedAt, updatedAt: row.updatedAt, ...(row.activityAt === undefined ? {} : { toolCount: row.toolCount, activityAt: row.activityAt }), ...(row.currentTool ? { currentTool: row.currentTool } : {}), ...(row.workerCount === undefined ? {} : { planCompleted: row.planCompleted, planTotal: row.planTotal, workerCount: row.workerCount }), deepLink: row.deepLink, origin: row.origin, ...(row.approvalHeadId ? { approvalHeadId: row.approvalHeadId } : {}), ...(row.inputHeadId ? { inputHeadId: row.inputHeadId } : {}), ...(row.decisionReviewId ? { decisionReviewId: row.decisionReviewId, decisionReviewTitle: row.decisionReviewTitle ?? '' } : {}), ...(row.agentNotices ? { agentNotices: row.agentNotices } : {}) }
}

/** TAL-2232: the summary's phases by display rank: waiting for an approval, then for input, then running or starting. */
const SUMMARY_RANK = new Map<string, number>([['waiting_for_approval', 0], ['waiting_for_input', 1], ['running', 2], ['starting', 2]])

/**
 * TAL-2232: `GET /api/activity/summary`: the live rows `visible` lets the requester see, waiting first, then newest start,
 * with titles masked under the `api_redact_enabled` policy (`redact`) as the session list masks them.
 */
export function activitySummary(rows: readonly ActivityState[], visible: (owner: string | null) => boolean, redact: boolean): ActivitySummary {
  const shown = rows.filter((row) => SUMMARY_RANK.has(row.phase) && visible(row.ownerPersonId))
    .sort((a, b) => SUMMARY_RANK.get(a.phase)! - SUMMARY_RANK.get(b.phase)! || b.startedAt - a.startedAt)
  const listed = shown.map((row) => {
    const fields = activityRowFields(row)
    return { session_id: fields.sessionId, title: redactString(fields.title, redact), phase: fields.phase as ActivitySummary['rows'][number]['phase'], started_at: fields.startedAt / 1000, updated_at: fields.updatedAt / 1000, deep_link: fields.deepLink, ...(row.approvalId ? { approval_id: row.approvalId } : {}) }
  })
  // TAL-2233: the groups clients list as they come; an approval without its id cannot be answered by it.
  const waiting = listed.filter((row) => SUMMARY_RANK.get(row.phase)! < 2)
  return {
    running_count: listed.length - waiting.length,
    waiting_count: waiting.length,
    rows: listed,
    waiting,
    running: listed.filter((row) => SUMMARY_RANK.get(row.phase) === 2),
    approvals: waiting.filter((row) => row.phase === 'waiting_for_approval' && row.approval_id),
  }
}

/** `seen_phase`: TAL-874: the row phase the run last showed and when it changed, kept across rebuilds of the rows. */
type TrackedRun = ActiveRun & { relay_phase?: string; terminal_at?: number; seen_phase?: { phase: string; at: number } }

/** A staged deletion cannot clear a session that survived a failed removal or a restart before removal. */
export async function hasSessionData(store: SessionStore, sid: string): Promise<boolean> {
  if (store.sessions.has(sid)) return true
  return (await store.backend.exists(sid))
}


/** Python `build_states` without the Relay's revision numbering. */
export class ActivityStates {
  private readonly terminal = new Map<string, TrackedRun & { relay_phase: string; terminal_at: number }>()
  /** TAL-1970: per session, when each notice of the window was accepted, and the unmuted ones the rows carry, with their time. */
  private readonly notices = new Map<string, { sent: { at: number; level: AgentNotifyLevel }[]; shown: { notice: AgentNotice; at: number }[] }>()
  /** TAL-1722: per profile, the rows built for the latest hub change, shared by every channel passing for it. */
  private readonly built = new Map<string, { rows: Promise<ActivityState[]>; retries: Set<() => void>; change: number }>()
  /** TAL-1722: profiles whose latest rows left out a session whose metadata could not be read. */
  private readonly incompleteProfiles = new Set<string>()

  constructor(private readonly deps: ActivityDeps) {}

  /** Whether a session of profile `row` shows under the `active` profile, as the rows decide it. */
  profileMatches(row: string | null | undefined, active: string): boolean { return this.deps.profilesMatch(row, active) }

  /** Whether a Talaria tab in this session's audience mutes alerts now. */
  muted(profile: string, personId: string | null = null): boolean {
    return this.deps.presence.has(profile, this.deps.personIsolation?.() ? personId : undefined)
  }

  /**
   * TAL-1970: count an agent notice against the session's limits. A refusal records nothing and says how many seconds
   * until the next call can go through; an accepted muted notice counts but never reaches a row.
   */
  noteAgentNotice(sid: string, input: Omit<AgentNotice, 'id'>, muted: boolean): { notice: AgentNotice } | { retryAfter: number } {
    const now = this.deps.now()
    this.pruneNotices(now)
    const entry = this.notices.get(sid) ?? { sent: [], shown: [] }
    let retryAt = entry.sent.length >= NOTICE_LIMIT ? entry.sent[entry.sent.length - NOTICE_LIMIT]!.at + NOTICE_WINDOW_S : 0
    const attention = entry.sent.findLast((sent) => sent.level === 'attention')
    if (input.level === 'attention' && attention) retryAt = Math.max(retryAt, attention.at + ATTENTION_GAP_S)
    if (retryAt > now) return { retryAfter: Math.max(1, Math.ceil(retryAt - now)) }
    const notice: AgentNotice = { id: `an_${randomBytes(8).toString('hex')}`, ...input }
    entry.sent.push({ at: now, level: input.level })
    if (!muted) entry.shown = [...entry.shown, { notice, at: now }].slice(-NOTICES_SHOWN)
    this.notices.delete(sid)
    if (this.notices.size >= TERMINAL_MAX) this.notices.delete(this.notices.keys().next().value!)
    this.notices.set(sid, entry)
    return { notice }
  }

  /**
   * TAL-1970: the session whose activity row carries a notice from `sid`: its own, or the parent's for a child run shown on
   * its parent (which then opens), or null while no row shows it, so nothing could alert.
   */
  async noticeRow(sid: string): Promise<string | null> {
    const runs = [...this.deps.registry.activeRuns.values()].filter((run) => run.session_id.trim() === sid && !(run as { health_only?: boolean }).health_only)
    const run = runs[0] ?? this.terminal.get(sid)
    if (run) return run.activity_parent_session_id || sid
    return (await this.deps.background?.sessionIds(this.deps.now() - TERMINAL_RETENTION_S))?.includes(sid) ? sid : null
  }

  /**
   * A notice stays on its row as long as a finished run's row lasts, beside the later ones, so a channel that passes or
   * publishes late still sees every notice it has not alerted for.
   */
  private pruneNotices(now: number): void {
    for (const [sid, entry] of this.notices) {
      entry.sent = entry.sent.filter((sent) => sent.at > now - NOTICE_WINDOW_S)
      entry.shown = entry.shown.filter((shown) => shown.at >= now - TERMINAL_RETENTION_S)
      if (!entry.sent.length && !entry.shown.length) this.notices.delete(sid)
    }
  }

  /** Record a finished run before its registry entry is torn down; false when the stream is unknown. */
  noteTerminal(streamId: string, phase: string): boolean {
    const run = this.deps.registry.activeRuns.get(streamId)
    const sid = str(run?.session_id).trim()
    if (!run || !sid) return false
    this.terminal.delete(sid)
    if (this.terminal.size >= TERMINAL_MAX) this.terminal.delete(this.terminal.keys().next().value!)
    this.terminal.set(sid, { ...run, relay_phase: phase, terminal_at: this.deps.now() })
    return true
  }

  /** Carry another tracker's finished runs (a replacement publisher built without the shared tracker). */
  inherit(previous: ActivityStates): void {
    if (previous === this) return
    for (const [sid, run] of previous.terminal) this.terminal.set(sid, run)
  }

  /**
   * The profile's rows. Channels passing for the same hub `change` share one build; without one the rows are built
   * fresh. `retry` runs when a newer run for a session appeared mid-build, so the caller builds again.
   */
  states(profile: string, retry: () => void, change?: number): Promise<ActivityState[]> {
    if (change === undefined) return this.build(profile, retry)
    let entry = this.built.get(profile)
    if (entry?.change !== change) {
      const created = { rows: Promise.resolve<ActivityState[]>([]), retries: new Set<() => void>(), change }
      const drop = (): void => { if (this.built.get(profile) === created) this.built.delete(profile) }
      created.rows = this.build(profile, () => { drop(); for (const caller of created.retries) caller() })
      created.rows.catch(drop)
      this.built.set(profile, created)
      entry = created
    }
    entry.retries.add(retry)
    return entry.rows
  }

  /** Whether the profile's latest rows left out a session that could not be read, which may still be live. */
  incomplete(profile: string): boolean { return this.incompleteProfiles.has(profile) }

  private async build(profile: string, retry: () => void): Promise<ActivityState[]> {
    let incomplete = false
    const cutoff = this.deps.now() - TERMINAL_RETENTION_S
    const backgroundIds = new Set(await this.deps.background?.sessionIds(cutoff) ?? [])
    for (const [sid, run] of this.terminal) if (run.terminal_at < cutoff && !backgroundIds.has(sid)) this.terminal.delete(sid)
    this.pruneNotices(this.deps.now())
    const bySession = new Map<string, TrackedRun>()
    for (const run of this.deps.registry.activeRuns.values()) {
      if ((run as { health_only?: boolean }).health_only) continue
      const sid = run.session_id.trim()
      if (!sid) continue
      const current = bySession.get(sid)
      if (!current || run.started_at > current.started_at) bySession.set(sid, run)
    }
    for (const [sid, run] of this.terminal) if (!bySession.has(sid)) bySession.set(sid, run)
    for (const sid of backgroundIds) {
      if (bySession.has(sid) || !await hasSessionData(this.deps.store, sid)) continue
      const session = await this.deps.store.get(sid)
      const latest = this.deps.activitySummary?.(session)
      const terminal = latest?.terminalState ?? null
      const relay_phase = terminal === null ? undefined : settledActivityPhase(terminal)
      bySession.set(sid, { session_id: sid, stream_id: latest?.turnId ?? '', started_at: latest?.timestamp ?? 0, phase: 'settled', workspace: session.workspace, model: session.model, provider: session.model_provider, ephemeral: false,
        ...(relay_phase ? { relay_phase, terminal_at: Number(latest?.timestamp) || session.updated_at } : {}) })
    }
    const scoped = this.deps.personIsolation?.() === true
    const profileAlertEligible = !scoped && !this.deps.presence.has(profile)
    const states: ActivityState[] = []
    for (const [sid, run] of bySession) {
      if (run.activity_parent_session_id) continue
      let session
      try { session = (await this.deps.store.get(sid, { metadataOnly: true })) } catch { incomplete = true; continue }
      if (!this.deps.profilesMatch(session.profile, profile)) continue
      const alertEligible = scoped ? !this.deps.presence.has(profile, session.owner_person_id) : profileAlertEligible
      let phase = run.relay_phase ?? 'running'
      const approval = this.deps.pending.approvalPending(sid).pending
      if (!(TERMINAL_PHASES as readonly string[]).includes(phase) && approval) phase = 'waiting_for_approval'
      const clarify = this.deps.pending.clarifyPending(sid).pending
      if (phase === 'running' && clarify) phase = 'waiting_for_input'
      if (phase === 'running' && run.phase.endsWith('starting')) phase = 'starting'
      const snapshot = await this.deps.background?.snapshot(sid, session.profile, { ...(run.relay_phase ? { excludeStreamId: run.stream_id, terminalPhase: run.relay_phase as SessionActivityPhase } : {}) })
      if ([...this.deps.registry.activeRuns.values()].some((current) => current.session_id === sid && current.stream_id !== run.stream_id && current.started_at >= run.started_at)) { retry(); continue }
      try {
        if (!this.deps.profilesMatch((await this.deps.store.get(sid, { metadataOnly: true })).profile, profile)) continue
      } catch { incomplete = true; continue }
      if (run.phase === 'settled' && !run.stream_id) phase = snapshot?.activity_phase ?? 'stale'
      // A finished run keeps the instant it ended, so a viewer who saw that turn covers it whenever the snapshot is built.
      const updatedAt = Math.floor((run.terminal_at ?? this.deps.now()) * 1000)
      const approvalId = phase === 'waiting_for_approval' ? str(approval?.approval_id) : ''
      const clarifyId = phase === 'waiting_for_input' ? str(clarify?.clarify_id) : ''
      // TAL-874: a run's first phase dates from its start, a later one from when a build first saw it (a finished run's
      // from its end); a rebuild of an unchanged run keeps it. A row with no tracked run reports neither field.
      let activity: Pick<ActivityState, 'toolCount' | 'activityAt' | 'currentTool'> = {}
      if (run.phase !== 'settled') {
        if (run.seen_phase?.phase !== phase) run.seen_phase = { phase, at: run.seen_phase ? run.terminal_at ?? this.deps.now() : run.started_at }
        activity = { toolCount: run.tool_count ?? 0, activityAt: Math.floor(Math.max(run.seen_phase.at, run.tool_at ?? 0) * 1000) }
        // TAL-2336: a live row names its call: the one an approval holds, else the run's current one; a finished row none.
        // TAL-2341: with `live_activity_current_tool` off it names none, so the activity and its alerts keep their plain wording.
        const held = phase === 'waiting_for_approval' && isApprovalTool(approval?.tool) ? approval.tool : undefined
        const details = this.deps.callDetails?.() ?? true
        const current = !displaySetting('live_activity_current_tool') ? undefined : held ? heldActivityTool(held, details) : run.current_call && !run.relay_phase ? activityTool(run.current_call, this.deps.redactEnabled?.() ?? true, session.workspace ?? null, details) : undefined
        if (current) activity.currentTool = current
      }
      // TAL-1422: only a live run has a plan; a finished, replaced or restarted one clears it.
      const plan = run.relay_phase || run.phase === 'settled' ? undefined : run.plan
      const work: Pick<ActivityState, 'planCompleted' | 'planTotal' | 'workerCount'> = snapshot ? { planCompleted: plan?.completed ?? 0, planTotal: plan?.total ?? 0, workerCount: snapshot.worker_count } : {}
      const review = this.deps.decisionReview?.(sid)
      const notices = this.notices.get(sid)?.shown.map((shown) => shown.notice) ?? []
      states.push({ sessionId: sid, streamId: run.stream_id || null, ...(snapshot ? { activityPhase: snapshot.activity_phase } : {}), title: (session.title || 'Untitled').slice(0, 120), phase, startedAt: Math.floor((run.started_at || this.deps.now()) * 1000), updatedAt, ...activity, ...work, deepLink: `/sessions/${encodeURIComponent(sid)}`, alertEligible, origin: run.origin ?? 'user', ...(approvalId ? { approvalHeadId: promptHeadId(sid, approvalId), approvalId } : {}), ...(clarifyId ? { inputHeadId: promptHeadId(sid, clarifyId) } : {}), ...(review ? { decisionReviewId: review.review_id, decisionReviewTitle: review.title } : {}), ...(notices.length ? { agentNotices: notices } : {}), ownerPersonId: session.owner_person_id })
    }
    if (incomplete) this.incompleteProfiles.add(profile)
    else this.incompleteProfiles.delete(profile)
    return states
  }
}
