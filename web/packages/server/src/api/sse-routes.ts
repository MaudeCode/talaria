import { checkSameOriginBrowserRequest } from '../http/origin.js'
import { showReasoning, type Config } from '../config/agent-config.js'
import { reasoningProjection } from '../sessions/reasoning-display.js'
/**
 * Server-sent event endpoints: the chat relay with journal replay, the
 * persistent per-session channel, the global session-list feed, the
 * per-session journal relay, and the approval/clarify prompt feeds
 * (Python `_handle_sse_stream`, `_handle_session_sse_stream`,
 * `_handle_session_events_stream`, `_handle_session_run_journal_stream_for_session`).
 */
import type { RequestContext } from '../http/context.js'
import { parseRunJournalEventId, PromptReplayFilter, runRowsAfter, type JournalEvent, type RunSummary } from '../sessions/journal.js'
import type { SessionJournalReplay } from '../sessions/storage/backend.js'
import { nextItem, type StreamSubscriber } from '../sessions/streams.js'
import { pendingForViewer } from '../sessions/pending.js'
import { ensureTrustedAuthSession, sessionCanManageServer } from '../auth/gate.js'
import type { Session } from '../sessions/session.js'
import { withSessionWireFlags } from '../sessions/list.js'
import type { GatewayWatcher } from '../sessions/gateway-watcher.js'
import type { SessionsChangedEvent } from '../sessions/events.js'
import { RELAY_CLOSE_EVENTS, type WebAudioCompletion } from '@maudecode/talaria-web-contracts'
import { filterAsync, str } from '../util.js'
import { outsideSourcesShown, resolveSidebarSourceDisplay } from '../settings.js'
import { notificationRequester } from './sessions-router.js'
import { resolveStreamOwner, streamRunSummary, streamVisibleToRequest } from './session-visibility.js'
import { publicToolFrame, redactedRunStatus, withDisplaySettings } from '../redact.js'
import { truthy } from '../config.js'

export const SSE_HEARTBEAT_INTERVAL_MS = 5_000
/** A proxy can keep acknowledging a stream after its browser left, so a feed with no natural end stops here; a live client reconnects. */
export const SSE_STREAM_LEASE_MS = 300_000
const SESSION_SSE_SENT_EVENT_ID_LIMIT = 4096

/** Shared keyed concurrency budget; SSE uses it for Python `promote_request_to_stream`. */
export class StreamSlots {
  private readonly held = new Map<string, number>()

  constructor(private readonly limit: () => number) {}

  /** One budget per client identity (authenticated session, else the client address), as Python keyed `_client_stream_key`. */
  claim(key = ''): (() => void) | null {
    const current = this.held.get(key) ?? 0
    if (current >= this.limit()) return null
    this.held.set(key, current + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const now = (this.held.get(key) ?? 1) - 1
      if (now <= 0) this.held.delete(key)
      else this.held.set(key, now)
    }
  }

  get active(): number { let total = 0; for (const n of this.held.values()) total += n; return total }
}

/** Python `_stream_client_key`: the reconciled trusted-auth username (case-folded) when present, else the peer address. */
export function clientStreamKey(ctx: RequestContext): string {
  const username = str(ctx.trusted.reconciled?.username ?? ctx.trusted.info?.username).trim()
  if (username) return `identity:${username.toLowerCase()}`
  return `address:${ctx.peer || 'unknown'}`
}

/** TAL-2903: a prose frame's spoken text (audio tags included) is for the server's speech stream, never a client. */
function withoutSpeechText(data: unknown): unknown {
  if (!data || typeof data !== 'object' || !('speech_text' in data)) return data
  const { speech_text: _spoken, ...shown } = data as Record<string, unknown>
  return shown
}

/**
 * Python served SSE on blocking sockets, so a slow reader stalled its own producer. Writes here are buffered by Node, and
 * every streaming loop awaits `ready()` before pulling its next frame, which restores that stall instead of disconnecting.
 */
export class SseWriter {
  private open = false
  private closed = false
  private show = false
  private policyConfig: Config | null = null
  private policyCheckedAt = -Infinity
  private readonly leaseEndsAt: number

  /** `leaseMs` null: the stream ends with its run, so it has no lease. */
  constructor(private readonly ctx: RequestContext, private readonly release: () => void, private readonly connectionClose: boolean, leaseMs: number | null = null) {
    this.leaseEndsAt = leaseMs === null ? Infinity : performance.now() + leaseMs
    ctx.res.on('close', () => { this.closed = true; release() })
  }

  get isClosed(): boolean { return this.closed || this.ctx.res.destroyed }

  private get leaseRemaining(): number { return this.leaseEndsAt - performance.now() }

  /** How long a feed may wait before its next frame or heartbeat: `ms`, cut short at the lease. */
  waitMs(ms: number = SSE_HEARTBEAT_INTERVAL_MS): number { return Math.max(0, Math.min(ms, this.leaseRemaining)) }

  start(): void {
    if (this.open) return
    this.open = true
    this.refreshPolicy()
    const headers: Record<string, string | string[]> = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no', ...this.ctx.securityHeaders() }
    if (this.connectionClose) headers.Connection = 'close'
    if (this.ctx.pendingCookies.length) { headers['Set-Cookie'] = [...this.ctx.pendingCookies]; this.ctx.pendingCookies = [] }
    this.ctx.res.writeHead(200, headers)
    this.ctx.res.flushHeaders()
    this.ctx.markFinished(200)
  }

  event(event: string, data: unknown, eventId?: string | null): void {
    this.refreshPolicy()
    // TAL-3604: `turn_rows` is the server's record of the turn's state.db rows, never a client's.
    if (event === 'turn_rows' || (event === 'reasoning' && !this.show)) return
    const body = JSON.stringify(reasoningProjection(withoutSpeechText(data ?? {}), this.show))
    this.write(`${eventId ? `id: ${eventId}\n` : ''}event: ${event}\ndata: ${body}\n\n`)
  }

  comment(text: string): void {
    this.refreshPolicy()
    this.write(`: ${text}\n\n`)
  }

  private refreshPolicy(): void {
    if (this.isClosed) return
    const now = Date.now()
    const home = this.ctx.deps.profileHome(this.ctx.deps.activeProfile())
    if (now - this.policyCheckedAt < SSE_HEARTBEAT_INTERVAL_MS) {
      const cached = this.ctx.deps.agentConfig.peek(home, { cacheOnly: true })
      if (cached !== null && cached !== this.policyConfig) this.applyPolicy(cached)
      return
    }
    this.policyCheckedAt = now
    const config = this.ctx.deps.agentConfig.peek(home, { refresh: false })
    if (config === null) this.policyConfig = this.ctx.deps.agentConfig.peek(home, { cacheOnly: true })
    this.applyPolicy(config)
    if (config === null) {
      // Fail closed while the changed file is read, including on continuously busy streams.
      void this.ctx.deps.agentConfig.read(home).then((fresh) => {
        if (!this.isClosed && this.policyCheckedAt === now) this.applyPolicy(fresh)
      }).catch(() => undefined)
    }
  }

  private applyPolicy(config: Config | null): void {
    this.show = config !== null && showReasoning(config)
    // Keep the rejected snapshot's identity so a cache-only lookup cannot revive stale visibility.
    if (config !== null) this.policyConfig = config
  }

  private write(chunk: string): void {
    if (this.isClosed) return
    this.ctx.res.write(chunk)
  }

  /**
   * Resolves once the socket has taken what was written, the client left, or the lease ended: true while the stream may
   * go on, which every feed loop checks before each wait.
   * Replays await it per frame and page the journal (`iterRunEvents`), so a slow reader holds one page plus data near
   * the socket's high-water mark; frames the subscriber's bounded queue drops while this waits are backfilled from the
   * journal (`recoverDropped`).
   */
  async ready(): Promise<boolean> {
    const { res } = this.ctx
    const lease = this.leaseRemaining
    if (!this.isClosed && lease > 0 && res.writableNeedDrain) {
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(timer); res.off('drain', done); res.off('close', done); resolve() }
        const timer = Number.isFinite(lease) ? setTimeout(done, lease) : undefined
        res.on('drain', done)
        res.on('close', done)
      })
    }
    return !this.isClosed && this.leaseRemaining > 0
  }

  end(): void {
    const { res } = this.ctx
    // An undrained reader at the lease could never finish the response, and its open socket would outlive its budget slot.
    if (!this.isClosed) { if (this.leaseRemaining <= 0 && res.writableNeedDrain) res.destroy(); else res.end() }
    this.closed = true
    this.release()
  }
}

/** A new feed is leased by default; only a stream that ends with its run passes `leaseMs: null`. */
export async function claimOrReject(ctx: RequestContext, connectionClose: boolean, leaseMs: number | null = ctx.deps.streamLeaseMs): Promise<SseWriter | null> {
  const release = ctx.deps.streamSlots.claim(clientStreamKey(ctx))
  if (!release) {
    await ctx.json({ error: 'Client SSE stream limit reached', condition: 'client_stream_limit' }, { status: 503, headers: { Connection: 'close' } })
    return null
  }
  const writer = new SseWriter(ctx, release, connectionClose, leaseMs)
  await ctx.deps.agentConfig.read(ctx.deps.profileHome(ctx.deps.activeProfile())).catch(() => undefined)
  return writer
}

function sameRunSeq(eventId: string | null | undefined, streamId: string): number | null {
  const [runId, seq] = parseRunJournalEventId(eventId)
  return runId === streamId ? seq : null
}

/** Python `_chat_stream_resume_cursor` (journal cursors only; the runner adapter is not part of this backend). */
function resumeCursor(ctx: RequestContext, streamId: string): { afterSeq: number | null; requested: boolean; explicit: boolean } {
  const q = ctx.query
  const afterSeqRaw = q.get('after_seq')
  const afterEventId = (q.get('after_event_id') ?? '').trim()
  const explicit = (afterSeqRaw !== null && afterSeqRaw !== '') || Boolean(afterEventId) || Boolean(q.get('replay'))
  if (explicit) {
    const [runId, seq] = parseRunJournalEventId(afterEventId)
    if (runId) return { afterSeq: runId === streamId ? seq : null, requested: true, explicit }
    if (afterSeqRaw === null || afterSeqRaw === '') return { afterSeq: null, requested: true, explicit }
    const parsed = Number.parseInt(afterSeqRaw, 10)
    return { afterSeq: Number.isFinite(parsed) ? Math.max(0, parsed) : 0, requested: true, explicit }
  }
  const header = (ctx.header('last-event-id') ?? '').trim()
  if (!header) return { afterSeq: null, requested: false, explicit }
  const [runId, seq] = parseRunJournalEventId(header)
  if (runId && seq !== null) return { afterSeq: runId === streamId ? seq : null, requested: true, explicit }
  return { afterSeq: null, requested: true, explicit }
}

/** TAL-1969: whether each streaming request is the server owner, settled before its first frame; unknown reads as not. */
const serverOwners = new WeakMap<RequestContext, boolean>()
async function settleServerOwner(ctx: RequestContext): Promise<void> {
  serverOwners.set(ctx, await sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx)))
}

/**
 * A frame's payload as it may cross the SSE boundary: a tool frame produced unredacted (before this server redacted them,
 * or while redaction was off, then journaled or buffered for a late subscriber) is redacted under the current policy and
 * stamped on the way out.
 */
function publicFramePayload(ctx: RequestContext, event: string, payload: unknown, redacted: boolean | undefined): unknown {
  if (event === 'clarify') return pendingForViewer(payload, serverOwners.get(ctx) === true)
  // TAL-2337: a status's running call takes the redaction policy (TAL-2341: and the status switch) in force now, live, buffered or replayed.
  if (event === 'run_status' && payload && typeof payload === 'object' && !Array.isArray(payload)) return { ...payload, status: redactedRunStatus((payload as Record<string, unknown>).status, ctx.deps.sessions.deps.redactEnabled()) }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || (event !== 'tool' && event !== 'tool_complete' && event !== 'tool_progress')) return payload
  const frame = payload as Record<string, unknown>
  if (redacted !== true) return publicToolFrame(frame, ctx.deps.sessions.deps.redactEnabled())
  // TAL-2331, TAL-2341: a frame redacted when written still takes what the Tool calls switches decide now.
  return event === 'tool_progress' ? frame : withDisplaySettings(frame, frame.name, frame.is_error === true)
}

/**
 * `summary` is the run's journal summary, resolved once by the caller. A missing range ends the replay with the
 * interrupted recovery frame (TAL-3607): rows a failed write or a crash lost would otherwise be skipped in silence.
 */
async function replayRunJournal(ctx: RequestContext, sse: SseWriter, streamId: string, summary: RunSummary | null, afterSeq: number | null, opts: { maxSeq?: number | null; includeStale?: boolean } = {}): Promise<{ found: boolean; terminal: boolean; lastSeq: number | null }> {
  if (!summary) return { found: false, terminal: false, lastSeq: null }
  let terminal = false
  let lastSeq: number | null = null
  const maxSeq = opts.maxSeq ?? null
  let next = (afterSeq ?? 0) + 1
  const lost = (dropped: number): { found: true; terminal: true; lastSeq: number | null } => {
    sse.event('apperror', interruptedFrame(summary.session_id, streamId, dropped, 'The run journal lost part of this reply.'))
    return { found: true, terminal: true, lastSeq }
  }
  // The client received frames live that were never stored, so the journal's end is not where it left off.
  if (maxSeq === null && next > (summary.last_seq || 0) + 1) return lost(next - 1 - (summary.last_seq || 0))
  const prompts = new PromptReplayFilter((prompt) => ctx.deps.journal.iterRunEvents(summary.session_id, streamId, { afterSeq: prompt.seq, maxSeq }), summary.terminal ? null : streamId)
  try {
    for await (const entry of ctx.deps.journal.iterRunEvents(summary.session_id, streamId, { afterSeq, maxSeq })) {
      if (!(await sse.ready())) return { found: true, terminal, lastSeq }
      if (entry.seq > next) return lost(entry.seq - next)
      next = entry.seq + 1
      lastSeq = entry.seq
      if (!(await prompts.visible(entry))) continue
      sse.event(entry.event || 'message', publicFramePayload(ctx, entry.event, entry.payload, entry.redacted), entry.event_id)
      if (RELAY_CLOSE_EVENTS.has(entry.event)) terminal = true
    }
  } finally {
    await prompts.close()
  }
  if (maxSeq === null && next <= (summary.last_seq || 0)) return lost((summary.last_seq || 0) + 1 - next)
  if ((opts.includeStale ?? true) && !summary.terminal) {
    const stale = (await ctx.deps.journal.staleInterruptedEvent(summary.session_id, streamId, afterSeq, ctx.deps.auth.now()))
    if (stale) sse.event(stale.event, stale.payload, stale.event_id)
  }
  return { found: true, terminal, lastSeq }
}

async function journalCoversGap(ctx: RequestContext, streamId: string, summary: RunSummary | null, afterSeq: number | null, cutoff: number | null): Promise<boolean> {
  if (cutoff === null) return false
  const floor = afterSeq === null ? 0 : Math.max(0, afterSeq)
  if (floor >= cutoff) return true
  if (!summary) return false
  const seqs = new Set<number>()
  for await (const e of ctx.deps.journal.iterRunEvents(summary.session_id, streamId, { afterSeq: floor, maxSeq: cutoff })) if (e.seq > floor && e.seq <= cutoff) seqs.add(e.seq)
  return seqs.size === cutoff - floor
}

/** The recovery frame for live frames that are gone: the client restores the last saved transcript. */
function interruptedFrame(sessionId: string, streamId: string, dropped: number, message: string): Record<string, unknown> {
  return { type: 'interrupted', terminal_state: 'interrupted', recovery_control: true, message, hint: 'The transcript was restored to the last saved state.', session_id: sessionId, stream_id: streamId, offline_dropped_events: dropped }
}

/**
 * Before sending the live frame `seq`, send what `sub`'s bounded queue dropped while its writer waited for a slow reader, or
 * what it missed before it resumed:
 * `backfill` gets the journal range (rows at or below `floor` were already sent), then the newest copy of each dropped
 * refetch signal follows. When the journal cannot cover the run frames, the interrupted recovery frame is sent instead and
 * this returns false, ending the stream.
 */
async function recoverDropped(ctx: RequestContext, sse: SseWriter, sub: StreamSubscriber, streamId: string, sessionId: string, seq: number | null, floor: number | null, backfill: (range: { afterSeq: number; maxSeq: number }, summary: RunSummary | null) => Promise<void>): Promise<boolean> {
  const gap = sub.gap
  if (!gap) return true
  const journaled = gap.firstEventId !== null
  const from = sameRunSeq(gap.firstEventId, streamId)
  // Journaled drops are bounded by the next journaled frame after them; a frame dequeued before the drops leaves them open.
  if (!gap.unjournaled && journaled && (seq === null || (from !== null && seq < from))) return true
  sub.gap = null
  if (journaled || gap.unjournaled) {
    const afterSeq = Math.max((from ?? 1) - 1, floor ?? 0)
    // One summary read serves the coverage check and the backfill.
    const summary = gap.unjournaled || from === null || seq === null ? null : await ctx.deps.journal.findRunSummary(streamId)
    if (gap.unjournaled || from === null || seq === null || !(await journalCoversGap(ctx, streamId, summary, afterSeq, seq - 1))) {
      sse.event('apperror', interruptedFrame(sessionId, streamId, gap.dropped, 'The live stream lost frames that the run journal cannot backfill.'))
      return false
    }
    await backfill({ afterSeq, maxSeq: seq - 1 }, summary)
  }
  for (const [event, data] of gap.signals) sse.event(event, data)
  return true
}

/**
 * The prompt policy for frames a subscriber starts with: a live channel buffers frames while no tab is attached, and a new
 * subscriber receives them (every journaled frame at or below the subscribe snapshot), so they are a replay too.
 */
function bufferedPrompts(ctx: RequestContext, sessionId: string, streamId: string, snapshotSeq: number | null): { visible: (event: string, payload: unknown, seq: number | null) => Promise<boolean>; close: () => Promise<void> } {
  const prompts = new PromptReplayFilter((prompt) => ctx.deps.journal.iterRunEvents(sessionId, streamId, { afterSeq: prompt.seq, maxSeq: snapshotSeq }))
  return {
    visible: async (event, payload, seq) => snapshotSeq === null || seq === null || seq > snapshotSeq || prompts.visible({ event, payload, seq, run_id: streamId }),
    close: () => prompts.close(),
  }
}

async function drainStream(ctx: RequestContext, sse: SseWriter, sub: StreamSubscriber, streamId: string, replayCutoffSeq: number | null, sessionId: string, snapshotSeq: number | null): Promise<void> {
  const buffered = bufferedPrompts(ctx, sessionId, streamId, snapshotSeq)
  try {
    for (;;) {
      if (!(await sse.ready())) return
      const item = await nextItem(sub, SSE_HEARTBEAT_INTERVAL_MS)
      if (sse.isClosed) return
      if (!item) { sse.comment('heartbeat'); continue }
      const [event, data, eventId, redacted] = item
      const seq = sameRunSeq(eventId, streamId)
      if (!(await recoverDropped(ctx, sse, sub, streamId, sessionId, seq, replayCutoffSeq, async (gap, summary) => { await replayRunJournal(ctx, sse, streamId, summary, gap.afterSeq, { maxSeq: gap.maxSeq, includeStale: false }) }))) return
      if (replayCutoffSeq !== null && seq !== null && seq <= replayCutoffSeq) {
        if (RELAY_CLOSE_EVENTS.has(event)) return
        continue
      }
      if (!(await buffered.visible(event, data, seq))) continue
      sse.event(event, publicFramePayload(ctx, event, data, redacted), eventId)
      if (RELAY_CLOSE_EVENTS.has(event)) return
    }
  } finally {
    await buffered.close()
  }
}

export async function handleChatStream(ctx: RequestContext): Promise<void> {
  const streamId = ctx.query.get('stream_id') ?? ''
  const sessionHint = ctx.query.get('session_id') || undefined
  const cursor = resumeCursor(ctx, streamId)
  const tail = ctx.query.get('tail') === '1'
  if (tail && cursor.explicit) { (await ctx.json({ error: 'tail cannot be combined with a resume cursor' }, { status: 400 })); return }
  const resolved = await resolveStreamOwner(ctx, streamId, sessionHint)
  const { owner } = resolved
  if (!(await streamVisibleToRequest(ctx, streamId, resolved))) { (await ctx.json({ error: 'Session not found' }, { status: 404 })); return }
  await settleServerOwner(ctx)
  const channel = ctx.deps.registry.peek(streamId)
  if (!channel) {
    const summary = await streamRunSummary(ctx, streamId, resolved, sessionHint)
    if (!summary) { (await ctx.json({ error: 'stream not found' }, { status: 404 })); return }
    const sse = (await claimOrReject(ctx, true, null))
    if (!sse) return
    sse.start()
    try { await replayRunJournal(ctx, sse, streamId, summary, cursor.afterSeq) } finally { sse.end() }
    return
  }
  // Claimed before subscribing, so a refused client never counts as a viewer that received the run's frames.
  const sse = (await claimOrReject(ctx, true, null))
  if (!sse) return
  // A `Last-Event-ID` resume (EventSource's own reconnect) outranks `tail`: the client has seen frames up to that id.
  const [sub, snapshot] = channel.subscribeWithSnapshot({ tail: tail && !cursor.requested })
  // Other viewers got frames without an id that this cursor cannot cover: recovered before the next journaled frame.
  if (cursor.requested && snapshot.missed_events) sub.gap = { firstEventId: `${streamId}:${String((sameRunSeq(snapshot.last_event_id, streamId) ?? 0) + 1)}`, unjournaled: false, dropped: snapshot.missed_events, signals: new Map() }
  sse.start()
  try {
    let replayCutoffSeq: number | null = null
    if (cursor.requested) {
      let afterSeq = cursor.afterSeq ?? 0
      const snapshotCutoff = sameRunSeq(snapshot.last_event_id, streamId)
      const effectiveCutoff = snapshotCutoff ?? 0
      if (afterSeq > effectiveCutoff) afterSeq = 0
      let replayMaxSeq = snapshotCutoff
      const firstBuffered = sameRunSeq(snapshot.offline_first_event_id, streamId)
      if (firstBuffered !== null) replayMaxSeq = snapshotCutoff === null ? firstBuffered - 1 : Math.min(firstBuffered - 1, snapshotCutoff)
      const cursorCoversSnapshot = snapshotCutoff !== null && afterSeq >= snapshotCutoff
      const droppedGapRequired = snapshot.offline_dropped_events > 0 && !cursorCoversSnapshot && (firstBuffered === null || afterSeq < firstBuffered - 1)
      const gapRequired = droppedGapRequired || (replayMaxSeq !== null && replayMaxSeq > afterSeq)
      const summary = await streamRunSummary(ctx, streamId, resolved, sessionHint)
      const covered = !gapRequired || (await journalCoversGap(ctx, streamId, summary, afterSeq, replayMaxSeq))
      let replayed = false
      let terminalReplayed = false
      if (covered) {
        const result = await replayRunJournal(ctx, sse, streamId, summary, afterSeq, { maxSeq: replayMaxSeq, includeStale: false })
        replayed = result.found
        terminalReplayed = result.terminal
        // With no journaled frame at subscribe, the replay is unbounded: frames it read may also arrive live.
        if (replayed) replayCutoffSeq = replayMaxSeq ?? result.lastSeq
      }
      if (gapRequired && (!covered || !replayed)) {
        sse.event('apperror', interruptedFrame(owner ?? '', streamId, snapshot.offline_dropped_events || Math.max(0, (replayMaxSeq ?? 0) - afterSeq), "The live stream's replay buffer overflowed while no tab was attached and the run journal cannot backfill the dropped frames."))
        return
      }
      if (terminalReplayed) return
      if (afterSeq > 0 && (snapshotCutoff === null || afterSeq <= snapshotCutoff)) replayCutoffSeq = replayCutoffSeq === null ? afterSeq : Math.max(replayCutoffSeq, afterSeq)
    }
    await drainStream(ctx, sse, sub, streamId, replayCutoffSeq, owner ?? '', sameRunSeq(snapshot.last_event_id, streamId))
  } finally {
    channel.unsubscribe(sub)
    sse.end()
  }
}

/** `/api/session/stream`: the persistent per-session channel. */
export async function handleSessionStream(ctx: RequestContext): Promise<void> {
  const sid = ctx.query.get('session_id') ?? ''
  if (!sid) { (await ctx.json({ error: 'session_id is required' }, { status: 400 })); return }
  if (!(await ctx.deps.sessions.sessionIdVisible(sid))) { (await ctx.json({ error: 'Session not found' }, { status: 404 })); return }
  const knownRaw = ctx.query.get('known_count') ?? ''
  const knownCount = knownRaw !== '' && /^-?\d+$/.test(knownRaw) ? Number.parseInt(knownRaw, 10) : null
  // TAL-3607: the transcript this viewer shows. A client that names none is taken to hold what the first look finds.
  let shown = ctx.query.get('known_revision') || null
  let looked: Awaited<ReturnType<typeof ctx.deps.sessions.viewedRevision>> = null
  const sse = (await claimOrReject(ctx, false))
  if (!sse) return
  const profile = ctx.deps.activeProfile()
  const talk = ctx.query.get('talk') === '1'
  const sub = ctx.deps.channels.subscribe(sid, profile, ctx.header('last-event-id'), talk)
  const leaveTalk = talk ? ctx.deps.talkCheckins.join(sid, profile) : null
  const controller = new AbortController()
  const abort = () => { if (!controller.signal.aborted) leaveTalk?.(); controller.abort(); sub.wake?.() }
  ctx.res.once('close', abort)
  let releaseObservation: () => void = () => undefined
  let nativeEnded = false
  const observationEnded = () => { nativeEnded = true; sub.wake?.() }
  let looking = false
  /** Reports the transcript once its revision differs from the one this viewer shows. The feed goes on while a look waits for state.db. */
  const look = async (): Promise<void> => {
    if (looking) return
    looking = true
    // A chat that cannot be read now is looked at again on the next idle tick.
    const next = await ctx.deps.sessions.viewedRevision(sid, looked).catch(() => null)
    looking = false
    if (!next) return
    looked = next
    if (shown !== null && shown !== next.revision) sse.event('session-updated', { session_id: sid, revision: next.revision, source: 'transcript' })
    shown = next.revision
  }
  try {
    sse.start()
    const openProvenance = checkSameOriginBrowserRequest({
      origin: ctx.header('origin'), referer: ctx.header('referer'), host: ctx.header('host'),
      secFetchSite: ctx.header('sec-fetch-site'), forwardedHost: ctx.header('x-forwarded-host'), realHost: ctx.header('x-real-host'),
    }, ctx.deps.config.env)
    if (!openProvenance) ctx.deps.sessions.openLocalSession(sid, 'resume')
    sse.event('initial', { session_id: sid }, sub.initialCursor)
    // Attachment can wait on a native RPC; the HTTP owner must keep draining and heartbeating meanwhile.
    void ctx.deps.sessions.owner?.observe(sid, profile, controller.signal).then((acquired) => {
      if (controller.signal.aborted) { acquired?.release(); return }
      if (!acquired) return
      releaseObservation = acquired.release
      void acquired.ended.then(observationEnded, observationEnded)
    }).catch(observationEnded)
    // TAL-3609: a queue changed between this viewer's read of the chat and this connection is in no frame it receives.
    const waiting = await ctx.deps.messageQueues.read(sid)
    if (waiting.queue.revision) sse.event('message_queue', waiting)
    if (sse.isClosed) return
    const recover = ctx.deps.registry.attachableRunForSession(sid)
    if (recover) {
      let pendingStartedAt: number | null = null
      try { pendingStartedAt = (await ctx.deps.sessionStore.get(sid, { metadataOnly: true })).pending_started_at } catch { pendingStartedAt = null }
      const run = ctx.deps.registry.activeRuns.get(recover)
      sse.event('server_turn_started', { session_id: sid, stream_id: recover, turn_id: recover, pending_started_at: pendingStartedAt, source: 'subscribe_recovery', recovered: true, ...(run?.origin === 'background' && run.voiceTurn ? { voice_turn: true } : {}) })
    } else if (shown === null && knownCount !== null) {
      let persisted: number | null = null
      try {
        const s = (await ctx.deps.sessionStore.get(sid, { metadataOnly: true }))
        persisted = s.metadataMessageCount ?? (s.messages.length || null)
      } catch { persisted = null }
      if (persisted !== null && persisted > knownCount) sse.event('session-updated', { session_id: sid, message_count: persisted, known_count: knownCount, source: 'subscribe_recovery' })
    }
    void look()
    for (;;) {
      if (!(await sse.ready())) return
      if (nativeEnded) return
      const item = await nextItem(sub, sse.waitMs(ctx.deps.sessionCheckMs))
      if (sse.isClosed || nativeEnded || controller.signal.aborted) return
      if (!item) { void look(); sse.comment('keepalive'); continue }
      sse.event(item[0], item[1], item[2])
    }
  } finally {
    ctx.res.removeListener('close', abort)
    abort()
    releaseObservation()
    ctx.deps.channels.unsubscribe(sid, sub)
    sse.end()
  }
}

/** Python `_gateway_sse_probe_payload`: status of the optional gateway stream only, never of `/api/session/stream`. */
export async function gatewayProbePayload(ctx: RequestContext, watcher: GatewayWatcher | null): Promise<[Record<string, unknown>, number]> {
  const [settings, sourceCounts] = await Promise.all([
    ctx.deps.settings.load(),
    ctx.deps.sessions.sidebarSourceCounts(ctx.deps.activeProfile()).catch(() => ({ builtins: {}, custom: [] })),
  ])
  const enabled = outsideSourcesShown(settings, sourceCounts.custom)
  const alive = watcher?.isAlive() ?? false
  const payload: Record<string, unknown> = { enabled, fallback_poll_ms: 30000, ok: enabled && alive, watcher_running: alive, scope: 'gateway_sessions', session_stream_available: true, session_stream_path: '/api/session/stream' }
  if (!enabled) { payload.error = 'agent sessions not enabled'; return [payload, 404] }
  if (!alive) { payload.error = 'watcher not started'; return [payload, 503] }
  return [payload, 200]
}

const MERGED_SIDEBAR_DRAIN_MS = 250

async function initialGatewaySessions(ctx: RequestContext): Promise<Record<string, unknown>[]> {
  const settings = await ctx.deps.settings.load()
  return visibleGatewayRows(ctx, (await ctx.deps.cliSessions.readForDisplay(ctx.deps.activeProfile(), resolveSidebarSourceDisplay(settings))).rows)
}

/** TAL-48: the gateway feeds name only sessions the request's person may see, like `/api/sessions`. */
async function visibleGatewayRows(ctx: RequestContext, rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
  if (!ctx.personAccess) return rows
  return filterAsync(rows, (row) => ctx.deps.sessions.personMaySeeSessionId(str(row.session_id)))
}

/** Wait for the next session event, or null after `waitMs` / request abort. */
async function nextWithin<T>(next: (signal: AbortSignal) => Promise<T | null>, waitMs: number, abort: AbortSignal): Promise<T | null> {
  const timer = new AbortController()
  const timeout = setTimeout(() => { timer.abort() }, waitMs)
  const onAbort = (): void => { timer.abort() }
  abort.addEventListener('abort', onAbort, { once: true })
  try {
    return await next(timer.signal)
  } finally {
    clearTimeout(timeout)
    abort.removeEventListener('abort', onAbort)
  }
}

/**
 * TAL-48: under person isolation an event names its session, and plays its completion, only for a session the person
 * may see; a coalesced event that no longer names its session cannot prove whose completion it carries.
 */
async function personMaySee(ctx: RequestContext, event: SessionsChangedEvent): Promise<boolean> {
  return !ctx.personAccess || Boolean(event.session_id && await ctx.deps.sessions.personMaySeeSessionId(event.session_id))
}

/**
 * A global invalidation may span profiles; playback instructions never cross the bound request profile. TAL-2478: each
 * says whether Web Push delivers it to the browser that opened the stream (`pushDelivers`).
 */
async function profileAudio(ctx: RequestContext, event: SessionsChangedEvent, pushDelivers: () => Promise<boolean>): Promise<WebAudioCompletion[] | undefined> {
  const audio = event.web_audio?.filter((completion) => ctx.deps.profilesMatch(completion.profile, ctx.deps.activeProfile()))
  if (!audio?.length) return audio
  const push_delivers = await pushDelivers()
  return audio.map((completion) => ({ ...completion, push_delivers }))
}

/** TAL-2478: whether Web Push sends completions to the `push_endpoint` the stream was opened with, read at each event. */
function streamPushDelivers(ctx: RequestContext): () => Promise<boolean> {
  const endpoint = ctx.query.get('push_endpoint')?.trim()
  return async () => Boolean(endpoint) && await ctx.deps.webPush.deliversCompletions(endpoint, (await notificationRequester(ctx)).profile).catch(() => false)
}

/**
 * TAL-1954: completions published after the client's `Last-Event-ID` and before this connection subscribed, under the
 * live rules. No cursor or a malformed one replays nothing, and neither does one past `through` (another server process).
 */
async function missedCompletions(ctx: RequestContext, resumeFrom: string, through: number, pushDelivers: () => Promise<boolean>): Promise<WebAudioCompletion[]> {
  if (!/^\d+$/.test(resumeFrom)) return []
  const missed: WebAudioCompletion[] = []
  for (const event of ctx.deps.events.completionsSince(Number(resumeFrom), through)) {
    if (await personMaySee(ctx, event)) missed.push(...await profileAudio(ctx, event, pushDelivers) ?? [])
  }
  return missed
}

/** `/api/sessions/events`: global session-list invalidation; `?gateway=1` merges the watcher feed with a `stream` discriminator. */
export async function handleSessionEvents(ctx: RequestContext): Promise<void> {
  const wantGateway = truthy(ctx.query.get('gateway'))
  let watcher: GatewayWatcher | null = null
  let gatewayStatus: Record<string, unknown> | null = null
  if (wantGateway) {
    watcher = ctx.deps.gatewayWatchers.get(ctx.deps.activeProfile())
    gatewayStatus = (await gatewayProbePayload(ctx, watcher))[0]
  }
  const sub = ctx.deps.events.subscribe()
  const sse = (await claimOrReject(ctx, false))
  if (!sse) { sub.close(); return }
  const abort = new AbortController()
  ctx.res.on('close', () => { abort.abort() })
  const gatewaySub = wantGateway && gatewayStatus?.ok === true && watcher ? watcher.subscribe() : null
  try {
    const cursor = String(sub.version)
    const resumeFrom = (ctx.header('last-event-id') ?? '').trim()
    const pushDelivers = streamPushDelivers(ctx)
    const missed = await missedCompletions(ctx, resumeFrom, sub.version, pushDelivers)
    sse.start()
    // While a replay is pending, `initial` keeps the client's cursor: only the frame carrying the sounds advances it.
    sse.event('initial', { stream: 'sessions' }, missed.length ? resumeFrom : cursor)
    if (missed.length) sse.event('sessions_changed', { type: 'sessions_changed', version: sub.version, reason: 'web_completion', web_audio: missed, stream: 'sessions' }, cursor)
    if (wantGateway && gatewayStatus) sse.event('gateway_status', gatewayStatus)
    let lastWrite = Date.now()
    for (;;) {
      if (!(await sse.ready())) return
      // ponytail: 250 ms alternating drain instead of a fan-in; the watcher polls on a multi-second cadence.
      if (gatewaySub) {
        for (;;) {
          const pending = await nextWithin((signal) => gatewaySub.next(signal), 0, abort.signal)
          if (pending === null) {
            // The watcher stopped (a profile switch swapped it) or dropped this slow subscriber: end the response so
            // EventSource reconnects both halves.
            if (gatewaySub.ended || !watcher?.isAlive() || abort.signal.aborted) return
            break
          }
          sse.event(pending.type, { ...pending, sessions: await visibleGatewayRows(ctx, pending.sessions), stream: 'gateway' })
          lastWrite = Date.now()
        }
      }
      const event = await nextWithin((signal) => sub.next(signal), sse.waitMs(gatewaySub ? MERGED_SIDEBAR_DRAIN_MS : SSE_HEARTBEAT_INTERVAL_MS), abort.signal)
      if (sse.isClosed) return
      if (!event) {
        if (Date.now() - lastWrite < SSE_HEARTBEAT_INTERVAL_MS) continue
        sse.comment('keepalive')
        lastWrite = Date.now()
        continue
      }
      const named = await personMaySee(ctx, event)
      const payload: Record<string, unknown> = { ...event, stream: 'sessions' }
      if (!named) { Reflect.deleteProperty(payload, 'session_id'); Reflect.deleteProperty(payload, 'stream_id') }
      sse.event(event.type, { ...payload, web_audio: named ? await profileAudio(ctx, event, pushDelivers) : undefined }, String(event.version))
      lastWrite = Date.now()
    }
  } finally {
    sub.close()
    gatewaySub?.close()
    sse.end()
  }
}

/**
 * `/api/sessions/gateway/stream`: the gateway feed alone (`?probe=1` answers its status as JSON). Long-lived, so no
 * `Connection: close`: browsers treat it as the end of the EventSource and reconnect in a tight loop (#3103).
 */
export async function handleGatewayStream(ctx: RequestContext): Promise<void> {
  const watcher = ctx.deps.gatewayWatchers.get(ctx.deps.activeProfile())
  const [probe, status] = (await gatewayProbePayload(ctx, watcher))
  if (truthy(ctx.query.get('probe'))) { (await ctx.json(probe, { status })); return }
  if (status !== 200 || !watcher) { (await ctx.json({ error: probe.error }, { status })); return }
  const sse = (await claimOrReject(ctx, false))
  if (!sse) return
  const sub = watcher.subscribe()
  const abort = new AbortController()
  ctx.res.on('close', () => { abort.abort() })
  try {
    sse.start()
    sse.event('sessions_changed', { sessions: await initialGatewaySessions(ctx) })
    for (;;) {
      if (!(await sse.ready())) return
      const event = await nextWithin((signal) => sub.next(signal), sse.waitMs(), abort.signal)
      if (sse.isClosed) return
      if (event) { sse.event(event.type, { ...event, sessions: await visibleGatewayRows(ctx, event.sessions) }); continue }
      // The watcher stopped (a profile switch swapped it) or dropped this slow subscriber: end the response so
      // EventSource reconnects.
      if (sub.ended || !watcher.isAlive()) return
      sse.comment('keepalive')
    }
  } finally {
    sub.close()
    sse.end()
  }
}

/** `/api/sessions/{sid}/events`: per-session journal relay with snapshot fallback. */
export async function handleSessionJournalStream(ctx: RequestContext, sessionId: string): Promise<void> {
  if (!(await ctx.deps.sessions.sessionIdVisible(sessionId))) { (await ctx.json({ error: 'Session not found' }, { status: 404 })); return }
  await settleServerOwner(ctx)
  let session: Session
  try { session = (await ctx.deps.sessionStore.get(sessionId, { metadataOnly: true })) } catch { (await ctx.json({ error: 'Session not found' }, { status: 404 })); return }
  const resumeEventId = (ctx.header('last-event-id') ?? '').trim() || (ctx.query.get('after_event_id') ?? '').trim() || null
  let idleFingerprint = (await ctx.deps.journal.sessionJournalFingerprint(sessionId))
  const sse = (await claimOrReject(ctx, false))
  if (!sse) return
  sse.start()
  const sent = new Set<string>()
  const sentOrder: string[] = []
  const note = (id: string): void => { sent.add(id); sentOrder.push(id); while (sentOrder.length > SESSION_SSE_SENT_EVENT_ID_LIMIT) sent.delete(sentOrder.shift()!) }
  const emitReplay = async (events: Iterable<JournalEvent> | AsyncIterable<JournalEvent>, streamId: string | null, cutoff: number | null, prompts: PromptReplayFilter): Promise<void> => {
    try {
      for await (const entry of events) {
        if (!(await sse.ready())) return
        const seq = streamId ? sameRunSeq(entry.event_id, streamId) : null
        if (cutoff !== null && seq !== null && seq > cutoff) continue
        if (entry.event_id && sent.has(entry.event_id)) continue
        if (!(await prompts.visible(entry))) continue
        sse.event(entry.event || 'message', publicFramePayload(ctx, entry.event, entry.payload, entry.redacted), entry.event_id)
        if (entry.event_id) note(entry.event_id)
      }
    } finally {
      await prompts.close()
    }
  }
  const snapshot = async (activeStreamId: string | null): Promise<void> => {
    let fresh = session
    try { fresh = (await ctx.deps.sessionStore.get(sessionId, { metadataOnly: true })) } catch { fresh = session }
    const row = { activity_phase: await ctx.deps.sessions.activityPhase(fresh), ...fresh.compact({ contextLengthFor: ctx.deps.sessions.deps.contextLengthFor, contextWindowSourceFor: ctx.deps.sessions.deps.contextWindowSourceFor, modelOptionFor: ctx.deps.sessions.deps.modelOptionFor }), run_status: ctx.deps.sessions.currentRunStatus(sessionId, activeStreamId), read_only: (await ctx.deps.sessions.isReadOnly(fresh)) }
    sse.event('session_snapshot', { session: withSessionWireFlags(row, new Set(activeStreamId ? [activeStreamId] : []), ctx.deps.sessions.showsRecovering(row)) })
  }
  const attach = (): { sub: StreamSubscriber | null; streamId: string | null; snapshot: { last_event_id: string | null } } => {
    const streamId = ctx.deps.registry.activeRunStreamForSession(sessionId)
    const channel = streamId ? ctx.deps.registry.peek(streamId) : undefined
    if (!streamId || !channel) return { sub: null, streamId, snapshot: { last_event_id: null } }
    const [sub, snap] = channel.subscribeWithSnapshot()
    return { sub, streamId, snapshot: snap }
  }
  let attached = attach()
  let buffered: ReturnType<typeof bufferedPrompts> | null = null
  try {
    let replay: SessionJournalReplay | null = null
    if (resumeEventId) {
      replay = (await ctx.deps.journal.readSessionRunEvents(sessionId, resumeEventId))
      if (replay.status !== 'ok') (await snapshot(attached.streamId))
    }
    if (!attached.sub) {
      if (replay?.status === 'ok') { const { events } = replay; await emitReplay(events, attached.streamId, null, new PromptReplayFilter((prompt) => runRowsAfter(prompt, events))) }
      for (;;) {
        if (!(await sse.ready())) return
        attached = attach()
        if (attached.sub) break
        const fp = (await ctx.deps.journal.sessionJournalFingerprint(sessionId))
        if (fp !== idleFingerprint) { idleFingerprint = fp; (await snapshot(attached.streamId)) }
        sse.comment('keepalive')
        await new Promise((r) => setTimeout(r, sse.waitMs()))
      }
    }
    const sub = attached.sub
    const streamId = attached.streamId!
    let cutoff: number | null = null
    if (replay?.status === 'ok') {
      cutoff = sameRunSeq(attached.snapshot.last_event_id, streamId)
      const tail = await replay.readActiveTail?.(streamId)
      if (tail?.status === 'ok') {
        // Settlement evidence comes from the rows this replay already holds, never another journal read.
        const { events } = replay
        await emitReplay(events, streamId, cutoff, new PromptReplayFilter((prompt) => runRowsAfter(prompt, events, tail.events)))
        await emitReplay(tail.events, streamId, cutoff, new PromptReplayFilter((prompt) => runRowsAfter(prompt, tail.events)))
      }
      else (await snapshot(streamId))
    }
    replay = null
    buffered = bufferedPrompts(ctx, sessionId, streamId, sameRunSeq(attached.snapshot.last_event_id, streamId))
    for (;;) {
      if (!(await sse.ready())) return
      const item = await nextItem(sub, sse.waitMs())
      if (sse.isClosed) return
      if (!item) { sse.comment('keepalive'); continue }
      const [event, data, eventId, redacted] = item
      const seq = sameRunSeq(eventId, streamId)
      if (!(await recoverDropped(ctx, sse, sub, streamId, sessionId, seq, cutoff, async (gap) => { await emitReplay(ctx.deps.journal.iterRunEvents(sessionId, streamId, gap), streamId, null, new PromptReplayFilter((prompt) => ctx.deps.journal.iterRunEvents(sessionId, streamId, { afterSeq: prompt.seq, maxSeq: gap.maxSeq }), streamId)); }))) return
      // A lease that cut the backfill short must not send this later frame: its id would skip what the backfill left out.
      if (!(await sse.ready())) return
      const terminal = RELAY_CLOSE_EVENTS.has(event)
      const alreadySent = (cutoff !== null && seq !== null && seq <= cutoff) || (eventId !== null && sent.has(eventId))
      if (alreadySent) { if (terminal) return; continue }
      if (!(await buffered.visible(event, data, seq))) continue
      sse.event(event, publicFramePayload(ctx, event, data, redacted), eventId)
      if (eventId) note(eventId)
      if (terminal) return
    }
  } finally {
    await buffered?.close()
    if (attached.sub && attached.streamId) ctx.deps.registry.peek(attached.streamId)?.unsubscribe(attached.sub)
    sse.end()
  }
}

async function promptStream(ctx: RequestContext, kind: 'approval' | 'clarify'): Promise<void> {
  const sid = ctx.query.get('session_id') ?? ''
  if (!sid) { (await ctx.json({ error: 'session_id is required' }, { status: 400 })); return }
  const owner = kind === 'clarify' && await sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx))
  const view = <T,>(item: T): T => kind === 'clarify' ? viewEnvelope(item, owner) : item
  const [sub, initial] = kind === 'approval' ? ctx.deps.pending.subscribeApprovals(sid) : ctx.deps.pending.subscribeClarifies(sid)
  const release = (): void => { if (kind === 'approval') ctx.deps.pending.unsubscribeApprovals(sid, sub); else ctx.deps.pending.unsubscribeClarifies(sid, sub) }
  const sse = (await claimOrReject(ctx, true, null))
  if (!sse) { release(); return }
  try {
    sse.start()
    sse.event('initial', view(initial))
    for (;;) {
      if (!(await sse.ready())) return
      const item = await nextItem(sub, SSE_HEARTBEAT_INTERVAL_MS)
      if (sse.isClosed) return
      if (!item) { sse.comment('keepalive'); continue }
      sse.event(kind, view(item))
    }
  } finally {
    release()
    sse.end()
  }
}

/** A prompt feed's `{pending, pending_count}` envelope as one viewer sees it. */
function viewEnvelope<T>(envelope: T, owner: boolean): T {
  const { pending } = envelope as { pending?: unknown }
  return pending ? { ...envelope, pending: pendingForViewer(pending, owner) } : envelope
}

export const handleApprovalStream = async (ctx: RequestContext): Promise<void> => { await promptStream(ctx, 'approval'); }
export const handleClarifyStream = async (ctx: RequestContext): Promise<void> => { await promptStream(ctx, 'clarify'); }

/** The session of a `/api/sessions/{session_id}/<leaf>` path. */
export function sessionPathSessionId(path: string, leaf: 'events' | 'speech'): string | null {
  const parts = path.replace(/^\/+|\/+$/g, '').split('/')
  if (parts.length !== 4 || parts[0] !== 'api' || parts[1] !== 'sessions' || parts[3] !== leaf) return null
  const sid = str(parts[2]).trim()
  return sid || null
}
