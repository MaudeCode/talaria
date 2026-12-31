/**
 * Live stream fan-out (Python `api/config.py::StreamChannel`, `STREAMS`,
 * `ACTIVE_RUNS`, `STREAM_SESSION_OWNERS`) and the per-session channel used by
 * `/api/session/stream` (`api/background_process.py::SessionChannel`).
 */
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { TALK_SESSION_STREAM_EVENTS } from '@maudecode/talaria-web-contracts'
import type { TurnOrigin } from './background-updates.js'
import { parseRunJournalEventId } from './journal.js'
import type { PlanProgress } from './todo.js'
import { str } from '../util.js'

/** A live frame; `redacted` records whether a tool frame was redacted when produced, so delivery can apply the current policy. */
export type StreamItem = [event: string, data: unknown, eventId: string | null, redacted?: boolean | undefined]

export interface StreamSubscriber {
  /** Bounded queue; on overflow the oldest frame is dropped (older frames stay recoverable through the journal). */
  queue: StreamItem[]
  wake: (() => void) | null
  closed: boolean
  /**
   * Frames the queue dropped since the writer last caught up: the first journaled id lost, whether a run frame without one
   * was lost, how many, and the newest copy of each dropped refetch signal (resent once the gap is recovered).
   */
  gap: { firstEventId: string | null; unjournaled: boolean; dropped: number; signals: Map<string, unknown> } | null
}

/** Unjournaled notifications that only ask the client to refetch a server record; the newest copy supersedes the rest. */
const REFETCH_SIGNALS = new Set(['bg_task_complete', 'process_complete'])

export interface SubscribeSnapshot {
  offline_buffered_events: number
  offline_dropped_events: number
  offline_first_event_id: string | null
  last_event_id: string | null
  /** Run frames after `last_event_id` that went live without an id, because the journal failed, and that this subscriber does not get. */
  missed_events: number
}

/**
 * The Agent's content frames: the run's output, which the session's persisted rows hold. They end a rate-limit wait
 * (TAL-821) and a compression span (TAL-1006), and a live-tail attach skips the buffered ones (TAL-2644).
 */
export const CONTENT_EVENTS = new Set(['token', 'reasoning', 'interim_assistant', 'tool', 'tool_complete'])

/** Frames after which the session's persisted rows hold the run's output so far: the outcome, and the end of the stream. */
const SETTLED_EVENTS = new Set(['done', 'cancel', 'apperror', 'error', 'stream_end'])

const OFFLINE_BUFFER_MAXLEN = 8192
const SUBSCRIBER_QUEUE_MAXSIZE = OFFLINE_BUFFER_MAXLEN

/** A frame's journal sequence, or null for a frame without an id. */
const frameSeq = ([, , eventId]: StreamItem): number | null => parseRunJournalEventId(eventId)[1]

/** Whether a frame has no id because the journal could not store it: every other frame without one is progress, a refetch signal or an outcome. */
const lostId = ([event, , eventId]: StreamItem): boolean => eventId === null && event !== 'tool_progress' && !REFETCH_SIGNALS.has(event) && !SETTLED_EVENTS.has(event)

export class StreamChannel {
  private readonly toolProgress = new Map<string, StreamItem>()
  private readonly subscribers = new Set<StreamSubscriber>()
  /**
   * The run's newest frames, which every attach starts from. A frame without a journal id stays only until an attached
   * viewer got it live: a client that reconnects cannot name it, so keeping it would send it twice (TAL-3607).
   */
  private readonly offline: StreamItem[] = []
  private offlineDropped = 0
  /** Whether `offline` holds frames without an id that no viewer got live. */
  private offlineUnnamed = false
  /** A journaled frame followed the newest `inFlight` run: the next delta starts another, so no run's id covers a frame sent after it. */
  private inFlightEnded = false
  /** Run frames without an id since `lastEventId`: each took one sequence of the journal. */
  private unnamed = 0
  /**
   * TAL-2694: the streamed output the persisted rows may not hold yet, each run of reasoning or token deltas merged into
   * one frame. The Agent saves an assistant row before its tools run, so a tool frame starts a new segment; a reasoning or
   * interim boundary does not, because a continuation's row can be saved later (a repeat is preferable to a loss).
   */
  private inFlight: StreamItem[] = []
  lastEventId: string | null = null

  /**
   * `tail` (TAL-2644): start at the live tail. The subscriber skips the buffered output, except what the persisted rows
   * may not hold yet (TAL-2694), and receives the prompts, status and outcome. Attaching never changes the buffer, so
   * every viewer starts from the same frames (TAL-3607).
   */
  subscribeWithSnapshot(opts: { tail?: boolean } = {}): [StreamSubscriber, SubscribeSnapshot] {
    const offline = opts.tail ? this.offline.filter(([event]) => !CONTENT_EVENTS.has(event)) : this.offline
    const queue = [...offline]
    // Each merged run goes after the frames journaled before its last delta, so ids ascend and a client's cursor skips nothing.
    let at = 0
    for (const run of opts.tail ? this.inFlight : []) {
      if (!(run[1] as { text: string }).text) continue
      const seq = frameSeq(run)
      at = Math.max(at, queue.findLastIndex((frame) => (frameSeq(frame) ?? Infinity) <= (seq ?? 0)) + 1)
      queue.splice(at++, 0, run)
    }
    const sub: StreamSubscriber = { queue: [...queue, ...this.toolProgress.values()], wake: null, closed: false, gap: null }
    // A resume takes the frames before this one from the journal. A frame that went live without an id leaves a hole here.
    let first: StreamItem | null = null
    let missed = this.unnamed
    for (const frame of offline.toReversed()) {
      const seq = frameSeq(frame)
      if (seq === null) { if (!first && lostId(frame)) missed -= 1; continue }
      if (first && seq !== frameSeq(first)! - 1) break
      first = frame
    }
    const snapshot: SubscribeSnapshot = { offline_buffered_events: offline.length, offline_dropped_events: opts.tail ? 0 : this.offlineDropped, offline_first_event_id: first?.[2] ?? null, last_event_id: this.lastEventId, missed_events: missed }
    this.subscribers.add(sub)
    return [sub, snapshot]
  }

  unsubscribe(sub: StreamSubscriber): void {
    sub.closed = true
    this.subscribers.delete(sub)
  }

  get subscriberCount(): number {
    return this.subscribers.size
  }

  private trackInFlight([event, data, eventId]: StreamItem): void {
    const frame = (data ?? {}) as Record<string, unknown>
    if (event === 'tool' || SETTLED_EVENTS.has(event)) { this.inFlight = []; return }
    if ((event !== 'token' && event !== 'reasoning') || frame.already_streamed) { this.inFlightEnded ||= eventId !== null; return }
    const last = this.inFlightEnded ? undefined : this.inFlight.at(-1)
    this.inFlightEnded = false
    const run = last?.[0] === event ? last[1] as Record<string, unknown> : null
    const text = str(run?.text) + str(frame.text)
    // A reasoning delta's titles, disclosure key and group supersede the earlier ones; a frame without titles keeps them.
    // A new tuple each time: a subscriber's queue may hold the previous one.
    const merged: StreamItem = [event, event === 'reasoning' ? { ...run, ...frame, text } : { text }, eventId]
    if (run) this.inFlight[this.inFlight.length - 1] = merged
    else this.inFlight.push(merged)
  }

  /** A complete snapshot supersedes every queued frame, including a stalled reader's gap. */
  replace(item: StreamItem): void {
    this.inFlight = []
    this.offline.length = 0
    this.offlineDropped = 0
    this.toolProgress.clear()
    this.lastEventId = item[2]
    this.unnamed = 0
    for (const sub of this.subscribers) { sub.queue.length = 0; sub.gap = null }
    this.put(item)
    // An attached viewer has it, and the next snapshot replaces it, so a later attach waits for that one.
    if (this.subscribers.size) this.offline.length = 0
  }

  /** Keep a frame for later attaches. `sent`: an attached viewer got it live. */
  private retain(item: StreamItem, sent: boolean): void {
    // A frame a client can recognise when it comes again: by its id, or because a run ends once.
    const named = ([event, , eventId]: StreamItem): boolean => eventId !== null || SETTLED_EVENTS.has(event)
    if (sent && this.offlineUnnamed) {
      this.offline.splice(0, this.offline.length, ...this.offline.filter(named))
      this.offlineUnnamed = false
      if (!this.offline.length) this.offlineDropped = 0
    }
    if (item[0] === 'tool_progress' || (sent && !named(item))) return
    if (!named(item)) this.offlineUnnamed = true
    if (this.offline.length >= OFFLINE_BUFFER_MAXLEN) {
      this.offline.shift()
      this.offlineDropped += 1
    }
    this.offline.push(item)
  }

  put(item: StreamItem): void {
    const data = item[1] as { id?: string; progress?: unknown } | null
    if (item[0] === 'tool_progress' && data?.id) {
      if (data.progress === null) this.toolProgress.delete(data.id)
      else this.toolProgress.set(data.id, item)
    }
    else if (item[0] === 'tool_complete' && data?.id) this.toolProgress.delete(data.id)
    else if (SETTLED_EVENTS.has(item[0])) this.toolProgress.clear()
    this.trackInFlight(item)
    if (item[2]) { this.lastEventId = item[2]; this.unnamed = 0 }
    else if (lostId(item)) this.unnamed += 1
    this.retain(item, this.subscribers.size > 0)
    for (const sub of this.subscribers) {
      if (sub.queue.length >= SUBSCRIBER_QUEUE_MAXSIZE) {
        const lost = sub.queue.shift()!
        sub.gap ??= { firstEventId: null, unjournaled: false, dropped: 0, signals: new Map() }
        sub.gap.dropped += 1
        if (lost[2]) sub.gap.firstEventId ??= lost[2]
        else if (REFETCH_SIGNALS.has(lost[0])) sub.gap.signals.set(lost[0], lost[1])
        else if (lost[0] !== 'tool_progress') sub.gap.unjournaled = true
        this.subscriberDropped += 1
      }
      sub.queue.push(item)
      sub.wake?.()
    }
  }

  /** Frames a slow subscriber lost to its bounded queue (Python `subscriber_dropped_events`). */
  subscriberDropped = 0

  diagnosticSnapshot(): Record<string, number> {
    return { subscriber_count: this.subscribers.size, offline_buffered_events: this.offline.length, offline_dropped_events: this.offlineDropped, subscriber_dropped_events: this.subscriberDropped }
  }
}

/** Wait for a subscriber's next queued item or a timeout; resolves `null` on timeout. */
export function nextItem<T>(sub: { queue: T[]; wake: (() => void) | null }, timeoutMs: number): Promise<T | null> {
  const ready = sub.queue.shift()
  if (ready) return Promise.resolve(ready)
  return new Promise((resolve) => {
    const timer = setTimeout(() => { sub.wake = null; resolve(null) }, timeoutMs)
    sub.wake = () => {
      clearTimeout(timer)
      sub.wake = null
      resolve(sub.queue.shift() ?? null)
    }
  })
}

export interface ActiveRun {
  stream_id: string
  session_id: string
  started_at: number
  phase: string
  workspace: string
  workspaceServerOwner?: boolean | undefined
  model: string | null
  provider: string | null
  ephemeral: boolean
  /** The hidden worker's activity belongs to its parent, while its turn persists and settles normally. */
  activity_parent_session_id?: string
  /** Admission owns the session while its pending snapshot is being committed; no channel exists yet. */
  admitting?: boolean
  /** TAL-460: `background` for a wakeup turn, which a user's message replaces instead of joining. */
  origin?: TurnOrigin
  voiceTurn?: boolean
  cancelled_at?: number
  /** TAL-874: tool calls the run started, and when its latest tool call started or finished. */
  tool_count?: number
  tool_at?: number
  /** TAL-2336: the live record of the run's latest running call, else its last finished one; Live Activities show it. */
  current_call?: Record<string, unknown>
  /** TAL-1422: the plan this run last wrote (`planProgress`); a new run starts without one. */
  plan?: PlanProgress
}

/** Process-wide stream registry: live channels, owners, active runs, cancel flags, partial buffers. */
/** How long a cancelling worker may hold its session before a new turn is admitted anyway. */
export const CANCEL_UNWIND_CEILING_S = 180

export class StreamRegistry {
  constructor(readonly visible: (streamId: string) => boolean = () => true) {}
  readonly streams = new Map<string, StreamChannel>()
  readonly owners = new Map<string, string>()
  readonly activeRuns = new Map<string, ActiveRun>()
  readonly cancelled = new Set<string>()
  /** The run's streamed text and reasoning so far, appended per delta. */
  readonly liveText = new Map<string, { text: string; reasoning: string }>()
  readonly liveToolCalls = new Map<string, Record<string, unknown>[]>()
  /** TAL-3604: the state.db message uids the run's Agent reported as its own. */
  readonly turnRowUids = new Map<string, Set<string>>()
  readonly goalRelated = new Set<string>()
  /** Runs whose journal missed a frame (an append failed), so it cannot replay the run's whole output. */
  readonly degradedJournals = new Set<string>()
  readonly writebackOwners = new Map<string, string>()
  lastRunFinishedAt: number | null = null
  /** Live view used by the session service overlay (`STREAMS` keys). */
  readonly liveIds = new Set<string>()

  create(streamId: string, sessionId: string): StreamChannel {
    const channel = new StreamChannel()
    this.streams.set(streamId, channel)
    this.liveIds.add(streamId)
    this.owners.set(streamId, sessionId)
    this.liveText.set(streamId, { text: '', reasoning: '' })
    this.liveToolCalls.set(streamId, [])
    this.turnRowUids.set(streamId, new Set())
    return channel
  }

  peek(streamId: string): StreamChannel | undefined {
    return this.streams.get(streamId)
  }

  ownerSessionId(streamId: string): string | null {
    if (!this.visible(streamId)) return null
    return this.owners.get(streamId) ?? null
  }

  /** The session a stream belongs to: its visible owner, else its active run's. */
  sessionOf(streamId: string): string | null {
    return this.ownerSessionId(streamId) ?? this.activeRuns.get(streamId)?.session_id ?? null
  }

  registerActiveRun(run: ActiveRun): void {
    this.activeRuns.set(run.stream_id, run)
  }

  /** TAL-874, TAL-1422: wakes the notification channels after tool or plan activity, which changes no session and so publishes no event. */
  onToolActivity: (() => void) | null = null
  /** How long tool activity batches before that wake; the Relay throttles a Live Activity's updates further. */
  toolWakeMs = 5_000
  private toolWake: NodeJS.Timeout | null = null

  /**
   * TAL-874: a tool call of the run started or finished at `at`; the activity rows count the starts and show the latest.
   * TAL-2336: `call` is the live record of the call, called once it shows the change: the run's current call is its latest
   * running one, else the call that finished last.
   */
  noteToolEvent(streamId: string, at: number, started: boolean, call?: Record<string, unknown>): void {
    const run = this.activeRuns.get(streamId)
    if (!run) return
    if (started) run.tool_count = (run.tool_count ?? 0) + 1
    run.tool_at = at
    const current = (this.liveToolCalls.get(streamId) ?? []).findLast((live) => !live.done) ?? call
    if (current) run.current_call = current
    this.wakeActivity()
  }

  /** TAL-1422: the run wrote its plan; the activity rows show its progress, and an unchanged one wakes nothing. */
  notePlan(streamId: string, plan: PlanProgress): void {
    const run = this.activeRuns.get(streamId)
    if (!run || (run.plan?.completed === plan.completed && run.plan.total === plan.total)) return
    run.plan = plan
    this.wakeActivity()
  }

  private wakeActivity(): void {
    // ponytail: one batch for every run; per-run batching only matters if one run's burst should not delay another's.
    if (this.onToolActivity && !this.toolWake) this.toolWake = setTimeout(() => { this.toolWake = null; this.onToolActivity?.() }, this.toolWakeMs).unref()
  }

  /**
   * Python `_active_run_stream_for_session`: the live worker for a session, if any. A run that has been cancelling for
   * longer than `CANCEL_UNWIND_CEILING_S` with no live channel no longer blocks the session (Python's 180 s escape hatch
   * for an Agent thread that never returns from `interrupt()`).
   */
  activeRunStreamForSession(sessionId: string, now = Date.now() / 1000): string | null {
    for (const run of this.activeRuns.values()) {
      if (!this.visible(run.stream_id)) continue
      if (run.session_id !== sessionId) continue
      if (run.cancelled_at && !this.liveIds.has(run.stream_id) && now - run.cancelled_at >= CANCEL_UNWIND_CEILING_S) continue
      return run.stream_id
    }
    return null
  }

  /** Attachable run only (a cancelling worker no longer counts). */
  attachableRunForSession(sessionId: string): string | null {
    for (const run of this.activeRuns.values()) if (this.visible(run.stream_id) && run.session_id === sessionId && !run.admitting && run.phase !== 'cancelling' && !run.cancelled_at) return run.stream_id
    return null
  }

  retire(streamId: string, now = Date.now() / 1000): ActiveRun | undefined {
    const run = this.activeRuns.get(streamId)
    this.activeRuns.delete(streamId)
    this.lastRunFinishedAt = now
    this.streams.delete(streamId)
    this.liveIds.delete(streamId)
    this.cancelled.delete(streamId)
    this.liveText.delete(streamId)
    this.liveToolCalls.delete(streamId)
    this.turnRowUids.delete(streamId)
    this.goalRelated.delete(streamId)
    this.degradedJournals.delete(streamId)
    return run
  }

  forgetOwner(streamId: string): void {
    this.owners.delete(streamId)
  }

  clearWritebackOwnerIfOwned(sessionId: string, streamId: string): void {
    if (this.writebackOwners.get(sessionId) === streamId) this.writebackOwners.delete(sessionId)
  }
}

/** A channel frame; `cursor` is its SSE `id:`, which also names its replay position. */
export type SessionChannelItem = [event: string, data: unknown, cursor?: string]

export interface SessionChannelSubscriber {
  queue: SessionChannelItem[]
  wake: (() => void) | null
  closed: boolean
  talk: boolean
  channelKey: string
  /** The `initial` frame's cursor: the resume position when replay frames follow it, else the channel's head. */
  initialCursor: string
}

interface SessionChannel {
  /** Names this incarnation, so a cursor from an earlier one (or an earlier server) cannot match. */
  token: string
  seq: number
  /** The newest frames, with consecutive sequences ending at `seq`. */
  history: SessionChannelItem[]
  subscribers: Set<SessionChannelSubscriber>
  reap: NodeJS.Timeout | null
  cacheExpiry: number | null
  cacheTimer: NodeJS.Timeout | null
}

const SESSION_CHANNEL_HISTORY_MAX = 32
const SESSION_CHANNEL_QUEUE_MAX = 64
const SESSION_CHANNEL_GRACE_MS = 60_000
const SESSION_CHANNEL_CURSOR = /^session-channel:([0-9a-f]+)@(\d+)$/

const cursorAt = (channel: SessionChannel, seq: number): string => `session-channel:${channel.token}@${String(seq)}`

/** The sequence `cursor` resumes after, or null for a malformed, foreign, future or evicted one, which replays nothing. */
function resumeSeq(channel: SessionChannel, cursor: string | null | undefined): number | null {
  const match = SESSION_CHANNEL_CURSOR.exec((cursor ?? '').trim())
  if (match?.[1] !== channel.token) return null
  const seq = Number(match[2])
  return Number.isSafeInteger(seq) && seq <= channel.seq && seq >= channel.seq - channel.history.length ? seq : null
}

/** Long-lived per-session channel that survives across turns, and across a client's reconnect for a bounded grace. */
export class SessionChannels {
  private readonly channels = new Map<string, SessionChannel>()

  constructor(private readonly activeProfile: () => string = () => 'default', private readonly profileIdentity: (profile: string) => string = (profile) => profile) {}

  private key(sessionId: string, profile = this.activeProfile()): string { return JSON.stringify([this.profileIdentity(profile), sessionId]) }

  private channel(channelKey: string): SessionChannel {
    let channel = this.channels.get(channelKey)
    if (!channel) {
      channel = { token: randomBytes(8).toString('hex'), seq: 0, history: [], subscribers: new Set(), reap: null, cacheExpiry: null, cacheTimer: null }
      this.channels.set(channelKey, channel)
    }
    return channel
  }

  private reap(channelKey: string, channel: SessionChannel): void {
    if (channel.reap || channel.subscribers.size) return
    channel.reap = setTimeout(() => { this.channels.delete(channelKey) }, SESSION_CHANNEL_GRACE_MS)
    channel.reap.unref()
  }

  private armCacheExpiry(channel: SessionChannel, sessionId: string, profile: string): void {
    clearTimeout(channel.cacheTimer ?? undefined)
    channel.cacheTimer = null
    if (!channel.subscribers.size || channel.cacheExpiry === null) return
    const delay = channel.cacheExpiry - Date.now()
    channel.cacheTimer = setTimeout(() => {
      // Node's timers cap at 2^31-1 ms. A long-lived estimate keeps one timer until its real expiry.
      if (delay > 2_147_483_647) { this.armCacheExpiry(channel, sessionId, profile); return }
      channel.cacheTimer = null
      channel.cacheExpiry = null
      this.emit(sessionId, 'session-updated', { session_id: sessionId, source: 'prompt_cache_expired' }, profile)
    }, Math.max(1, Math.min(Math.ceil(delay), 2_147_483_647)))
    channel.cacheTimer.unref()
  }

  /** Keep the earliest deadline a viewer may still display. Expiry reconciles through a fresh owner read. */
  schedulePromptCacheExpiry(sessionId: string, profile: string, remainingSeconds: number): void {
    const key = this.key(sessionId, profile)
    const channel = this.channel(key)
    const expiry = Date.now() + remainingSeconds * 1000
    if (channel.cacheExpiry !== null && channel.cacheExpiry <= expiry) return
    channel.cacheExpiry = expiry
    this.armCacheExpiry(channel, sessionId, profile)
    // The detail may arrive before its session stream connects.
    this.reap(key, channel)
  }

  subscribe(sessionId: string, profile = this.activeProfile(), lastEventId?: string | null, talk = false): SessionChannelSubscriber {
    const channelKey = this.key(sessionId, profile)
    const channel = this.channel(channelKey)
    if (channel.reap) { clearTimeout(channel.reap); channel.reap = null }
    const resumed = resumeSeq(channel, lastEventId)
    const queue = resumed === null ? [] : channel.history.slice(channel.history.length - (channel.seq - resumed))
    const sub: SessionChannelSubscriber = { queue, wake: null, closed: false, talk, channelKey, initialCursor: cursorAt(channel, resumed ?? channel.seq) }
    channel.subscribers.add(sub)
    if (!channel.cacheTimer) this.armCacheExpiry(channel, sessionId, profile)
    return sub
  }

  unsubscribe(sessionId: string, sub: SessionChannelSubscriber): void {
    sub.closed = true
    const channel = this.channels.get(sub.channelKey)
    sub.wake?.()
    if (!channel) return
    channel.subscribers.delete(sub)
    if (channel.subscribers.size) return
    clearTimeout(channel.cacheTimer ?? undefined)
    channel.cacheTimer = null
    this.reap(sub.channelKey, channel)
  }

  /** History append and subscriber enqueue are one synchronous step, so delivery order cannot differ from history order. */
  emit(sessionId: string, event: string, data: unknown, profile = this.activeProfile()): number {
    const channel = this.channels.get(this.key(sessionId, profile))
    if (!channel) return 0
    const talk = TALK_SESSION_STREAM_EVENTS.has(event)
    const item: SessionChannelItem = [event, data]
    if (!talk) {
      item[2] = cursorAt(channel, ++channel.seq)
      channel.history.push(item)
      if (channel.history.length > SESSION_CHANNEL_HISTORY_MAX) channel.history.shift()
    }
    let delivered = 0
    for (const sub of channel.subscribers) {
      if (talk && !sub.talk) continue
      // These are refetch signals for server records: a stalled subscriber keeps the newest 64, never refusing the latest.
      const newest = sub.queue.at(-1)
      if (event === 'session-updated' && newest?.[0] === event && isDeepStrictEqual(newest[1], data)) {
        sub.queue[sub.queue.length - 1] = item
      } else {
        if (sub.queue.length >= SESSION_CHANNEL_QUEUE_MAX) sub.queue.shift()
        sub.queue.push(item)
      }
      sub.wake?.()
      delivered += 1
    }
    return delivered
  }

  subscriberCount(sessionId: string): number {
    return this.channels.get(this.key(sessionId))?.subscribers.size ?? 0
  }
}
