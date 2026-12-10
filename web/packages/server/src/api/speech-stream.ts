/**
 * TAL-2853: `GET /api/sessions/{session_id}/speech`, one MP3 stream of a turn's reply, spoken while it is written.
 *
 * The turn's visible reply prose (its `token` and `interim_assistant` text, never reasoning or tool frames) is cut at
 * sentence ends; each segment goes through `spokenText()` and `tts.synthesize`, at most two at a time, and the parts are
 * written in text order. Only MP3 parts concatenate into one playable stream.
 *
 * TAL-2907: an ElevenLabs v3 or v4 voice speaks the reply over one sidecar `tts.dialogue_stream` instead (ElevenLabs'
 * Text to Dialogue websocket): every sentence is pushed as it ends, and audio is written as ElevenLabs produces it.
 *
 * TAL-3085: a final answer the provider never streamed arrives as `done`'s `speech_text` and is spoken then. A synthesis
 * failure before any audio answers with its condition; one after it aborts the response and tells Talk mode why.
 */
import type { RequestContext } from '../http/context.js'
import { parseRunJournalEventId, validateId, TERMINAL_SSE_EVENTS } from '../sessions/journal.js'
import { nextItem } from '../sessions/streams.js'
import type { SidecarLike } from '../sidecar/client.js'
import { speechStreamsDialogue } from '../tools/speech-voice.js'
import { str } from '../util.js'
import { clientStreamKey } from './sse-routes.js'
import { PERMANENT_TTS_FAILURES, type SpeechFailed } from '@maudecode/talaria-web-contracts'
import { spokenText, synthesizeAudio, ttsEngine, ttsFailure, ttsFailureCondition } from './tools-raw.js'

/** Later segments group whole sentences up to this many characters, so synthesis requests stay few. */
export const SPEECH_GROUP_CHARS = 250
/** A run with no sentence end is cut at a space once it is this long (or 8x inside a code fence, which speech drops). */
const SPEECH_RUN_CAP = 500
/** Segments synthesizing (or synthesized and waiting for an earlier part) at once. */
export const SPEECH_IN_FLIGHT = 2
const LIVE_POLL_MS = 1000
/** A sentence end: terminal punctuation (with closing quotes, brackets or emphasis) before whitespace, or a line break. */
const SENTENCE_END = /[.!?…。！？]+["'”’)\]*_]*(?=\s)|\n+/g
/** A clause end: a comma, semicolon, colon or dash before whitespace. */
const CLAUSE_END = /[,;:—–、，；：](?=\s)/g
/** TAL-2921: the first segment, the one the listener waits on, may end at a clause once it is this long. */
export const FIRST_CLAUSE_MIN_CHARS = 24

/**
 * Cuts streamed prose into speech segments: the first at its first sentence end, later ones grouping sentences up to
 * `groupChars` (0: every sentence alone). `seal()` ends the current text (a tool call or the turn's end), so nothing
 * waits past it.
 */
export class SpeechSegmenter {
  private buffer = ''
  private group = ''
  private first = true

  constructor(private readonly emit: (text: string) => void, private readonly groupChars = SPEECH_GROUP_CHARS) {}

  push(text: string): void {
    this.buffer += text
    for (let end = this.cut(); end > 0; end = this.cut()) {
      const sentence = this.buffer.slice(0, end)
      this.buffer = this.buffer.slice(end)
      if (this.group.trim() && (this.group + sentence).trim().length > this.groupChars) this.flush()
      this.group += sentence
      if (this.first || this.group.trim().length >= this.groupChars) this.flush()
    }
  }

  seal(): void {
    this.group += this.buffer
    this.buffer = ''
    this.flush()
  }

  /**
   * Where the buffer's first complete sentence ends, outside a code fence; for the first segment, its first clause
   * once that is long enough, if sooner. 0 when none is complete yet.
   */
  private cut(): number {
    const ends = [this.firstEnd(SENTENCE_END, 0), this.first ? this.firstEnd(CLAUSE_END, FIRST_CLAUSE_MIN_CHARS) : 0]
      .filter((end) => end > 0)
    if (ends.length) return Math.min(...ends)
    const cap = fences(this.buffer) % 2 ? SPEECH_RUN_CAP * 8 : SPEECH_RUN_CAP
    if (this.buffer.length <= cap) return 0
    const space = this.buffer.lastIndexOf(' ', cap)
    return space > 0 ? space + 1 : cap
  }

  private firstEnd(pattern: RegExp, min: number): number {
    for (const match of this.buffer.matchAll(pattern)) {
      const end = match.index + match[0].length
      if (end >= min && fences(this.buffer.slice(0, end)) % 2 === 0) return end
    }
    return 0
  }

  private flush(): void {
    const text = this.group.trim()
    this.group = ''
    if (!text) return
    this.first = false
    this.emit(text)
  }
}

function fences(text: string): number {
  return text.split('```').length - 1
}

/** TAL-3085: whether reply text streamed as tokens since the last tool call or interim update. */
export interface SpeechReply { streamed: boolean }

/**
 * What one run frame contributes to the spoken reply: the transcript's reply text, a boundary, or the run's end. TAL-3085:
 * `done` carries the final answer as `speech_text`, spoken only when no token since the last boundary already said it.
 */
export function speechFrame(event: string, data: unknown, segmenter: SpeechSegmenter, reply: SpeechReply): 'more' | 'done' | 'stop' {
  const frame = data && typeof data === 'object' ? data as Record<string, unknown> : {}
  // TAL-2903: the reply as written, audio tags included, which clients see without them.
  const written = str(frame.speech_text ?? frame.text)
  if (event === 'token') {
    if (written.trim()) reply.streamed = true
    if (!frame.already_streamed) segmenter.push(written)
    return 'more'
  }
  if (event === 'interim_assistant') {
    reply.streamed = false
    const text = written.trim()
    if (text && !frame.already_streamed && !frame.reasoning_echo) { segmenter.seal(); segmenter.push(text); segmenter.seal() }
    return 'more'
  }
  // Prose written before a tool call is spoken before the prose after it.
  if (event === 'tool') { reply.streamed = false; segmenter.seal(); return 'more' }
  if (event === 'cancel') return 'stop'
  if (event === 'done' && !reply.streamed) { segmenter.seal(); segmenter.push(str(frame.speech_text)) }
  if (TERMINAL_SSE_EVENTS.has(event)) { segmenter.seal(); return 'done' }
  return 'more'
}

interface Part { format: string; audio: Buffer }
type Settled = { part: Part | null } | { error: unknown }
/** Where the segmenter's text goes: `run` speaks it and hands the audio to `write` in text order. */
interface SpeechSink { add(text: string): void; end(): void; run(write: (part: Part) => Promise<void>): Promise<void> }

/** Synthesizes queued segments `SPEECH_IN_FLIGHT` at a time and hands each part to `write` in queue order. */
class SpeechQueue implements SpeechSink {
  private readonly texts: string[] = []
  private ended = false
  private wake: (() => void) | null = null

  constructor(private readonly synth: (text: string) => Promise<Part | null>, private readonly signal: AbortSignal) {
    signal.addEventListener('abort', () => { this.notify() }, { once: true })
  }

  add(text: string): void { this.texts.push(text); this.notify() }
  end(): void { this.ended = true; this.notify() }

  /** Resolves when every part is written, the stream is aborted, or a synthesis fails (rejecting with its error). */
  async run(write: (part: Part) => Promise<void>): Promise<void> {
    const inFlight: { done: Promise<void>; settled: Settled | null }[] = []
    for (;;) {
      if (this.signal.aborted) return
      while (inFlight.length < SPEECH_IN_FLIGHT && this.texts.length) {
        const entry: { done: Promise<void>; settled: Settled | null } = { done: Promise.resolve(), settled: null }
        entry.done = this.synth(this.texts.shift()!).then((part) => { entry.settled = { part } }, (error: unknown) => { entry.settled = { error } })
        inFlight.push(entry)
      }
      const head = inFlight[0]
      if (head?.settled) {
        inFlight.shift()
        if ('error' in head.settled) throw head.settled.error
        if (head.settled.part) await write(head.settled.part)
        continue
      }
      if (!head && this.ended) return
      // Wait for the oldest part, or for a new segment that may take a free slot meanwhile.
      const woken = new Promise<void>((resolve) => { this.wake = resolve })
      await (head ? Promise.race([head.done, woken]) : woken)
      this.wake = null
    }
  }

  private notify(): void {
    const wake = this.wake
    this.wake = null
    wake?.()
  }
}

/**
 * TAL-2907: the reply over one sidecar `tts.dialogue_stream`. Each text goes through `spoken` then `tts.dialogue_push`,
 * one at a time in text order; `end()` pushes `end` once every text is pushed. Audio chunks are written as they arrive.
 * `run` returns once the stream finishes, or quietly when the attempt is aborted from outside; any failure aborts it.
 */
class DialogueSpeech implements SpeechSink {
  private readonly texts: string[] = []
  private ended = false
  private wake: (() => void) | null = null
  /** The sidecar call settled, so nothing more can be pushed. */
  private closed = false
  /** Whether any audio arrived: before it, a failure can still fall back to per-segment synthesis. */
  started = false

  constructor(private readonly sidecar: SidecarLike, private readonly home: string, private readonly spoken: (text: string) => Promise<string>, private readonly attempt: AbortController) {
    attempt.signal.addEventListener('abort', () => { this.notify() }, { once: true })
  }

  add(text: string): void { this.texts.push(text); this.notify() }
  end(): void { this.ended = true; this.notify() }

  async run(write: (part: Part) => Promise<void>): Promise<void> {
    const { signal } = this.attempt
    let writing = Promise.resolve()
    let opened!: (streamId: string) => void
    let refused!: (error: unknown) => void
    const ready = new Promise<string>((resolve, reject) => { opened = resolve; refused = reject })
    const stream = this.sidecar.call('tts.dialogue_stream', { profile_home: this.home }, {
      signal,
      // The turn bounds it: its end pushes `end`, and a Stop, disconnect or replacement aborts it.
      timeoutMs: 0,
      onStream: (frame) => {
        const data = frame.data as { stream_id?: unknown; audio_b64?: unknown }
        if (frame.event === 'ready' && typeof data.stream_id === 'string') opened(data.stream_id)
        if (frame.event !== 'audio' || typeof data.audio_b64 !== 'string') return
        const audio = Buffer.from(data.audio_b64, 'base64')
        if (!audio.length) return
        this.started = true
        writing = writing.then(() => signal.aborted ? undefined : write({ format: 'mp3', audio }))
      },
    })
    // A stream that settles before `ready` was refused or failed to open; one that settles later stops the pushes.
    void stream.then(() => { refused(new Error('the dialogue stream ended before it opened')) }, refused).finally(() => { this.closed = true; this.notify() })
    try {
      await Promise.all([stream, ready.then((streamId) => this.push(streamId))])
    } catch (error) {
      if (signal.aborted) return
      this.attempt.abort()
      throw error
    } finally {
      await writing
    }
  }

  private async push(streamId: string): Promise<void> {
    const { signal } = this.attempt
    for (;;) {
      signal.throwIfAborted()
      if (this.closed) throw new Error('the dialogue stream ended before the reply did')
      const text = this.texts.shift()
      if (text !== undefined) {
        const spoken = await this.spoken(text)
        if (spoken) await this.sidecar.call('tts.dialogue_push', { stream_id: streamId, text: spoken }, { signal })
      } else if (this.ended) {
        await this.sidecar.call('tts.dialogue_push', { stream_id: streamId, end: true }, { signal })
        return
      } else {
        await new Promise<void>((resolve) => { this.wake = resolve })
        this.wake = null
      }
    }
  }

  private notify(): void {
    const wake = this.wake
    this.wake = null
    wake?.()
  }
}

/** Speech streams one principal may hold across its sessions, so its syntheses cannot fill the sidecar's shared call slots. */
export const SPEECH_STREAMS_PER_PRINCIPAL = 2
/**
 * Each principal's open speech streams by session, per server. A newer request for a session supersedes the older one
 * and takes over its slot; a request for another session past the budget is refused.
 */
const openStreams = new WeakMap<object, Map<string, Map<string, AbortController>>>()

export async function handleSessionSpeech(ctx: RequestContext, sessionId: string): Promise<void> {
  if (!(await ctx.deps.sessions.sessionIdVisible(sessionId))) { (await ctx.json({ error: 'Session not found' }, { status: 404 })); return }
  try { await ctx.deps.sessionStore.get(sessionId, { metadataOnly: true }) } catch { (await ctx.json({ error: 'Session not found' }, { status: 404 })); return }
  const turn = (ctx.query.get('turn') ?? '').trim()
  if (turn) { try { validateId(turn, 'turn') } catch { (await ctx.json({ error: 'invalid turn' }, { status: 400 })); return } }
  const { registry, journal } = ctx.deps
  const profile = ctx.deps.activeProfile()
  const active = registry.activeRunStreamForSession(sessionId)
  const streamId = turn || active
  if (!streamId) { (await ctx.json({ error: 'The session has no live turn', code: 'no_live_turn' }, { status: 404 })); return }
  const channel = streamId === active ? registry.peek(streamId) : undefined
  const target = await ttsEngine(ctx)
  if (!target) return
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) { (await ctx.json({ error: 'Speech synthesis is unavailable on this server', condition: 'sidecar_unavailable' }, { status: 503 })); return }

  let principals = openStreams.get(ctx.deps)
  if (!principals) openStreams.set(ctx.deps, principals = new Map<string, Map<string, AbortController>>())
  const principal = clientStreamKey(ctx)
  let streams = principals.get(principal)
  if (!streams) principals.set(principal, streams = new Map<string, AbortController>())
  const older = streams.get(sessionId)
  if (!older && streams.size >= SPEECH_STREAMS_PER_PRINCIPAL) {
    await ctx.json({ error: 'Too many speech streams for this client; end one first', code: 'speech_stream_limit' }, { status: 429 }); return
  }
  older?.abort()
  const controller = new AbortController()
  const { signal } = controller
  streams.set(sessionId, controller)
  const { res } = ctx
  const onClose = (): void => { controller.abort() }
  res.on('close', onClose)

  let found = Boolean(channel)
  /** One pass over the turn into a sink, `dialogue` or per segment; resolves with how its playback settled. */
  const play = async (dialogue: boolean): Promise<{ played: PromiseSettledResult<void>; started: boolean }> => {
    // A failed attempt ends only itself; the request's own abort (Stop, disconnect, replacement) ends every attempt.
    const attempt = new AbortController()
    const endAttempt = (): void => { attempt.abort() }
    signal.addEventListener('abort', endAttempt, { once: true })
    const speak = (text: string): Promise<string> => spokenText(ctx, text, { engine: target.engine, signal: attempt.signal })
    const sink: SpeechSink & { started?: boolean } = dialogue
      ? new DialogueSpeech(sidecar, target.home, speak, attempt)
      : new SpeechQueue(async (text) => {
        const spoken = await speak(text)
        attempt.signal.throwIfAborted()
        if (!spoken) return null
        const { format, audio } = await synthesizeAudio(sidecar, { profile_home: target.home, text: spoken, provider: target.engine }, attempt.signal)
        return { format, audio }
      }, attempt.signal)
    const segmenter = new SpeechSegmenter((text) => { sink.add(text) }, dialogue ? 0 : SPEECH_GROUP_CHARS)
    const reply: SpeechReply = { streamed: false }
    // A fallback after the run ended reads its whole reply from the journal.
    const live = channel && registry.peek(streamId) === channel ? channel : undefined
    /**
     * Feeds one frame; true once the run has ended (its remaining text queued) or, live, stopped (everything cancelled).
     * A finished turn's journal is its whole record, so a stopped one speaks the reply it wrote before the Stop.
     */
    const feed = (event: string, data: unknown): boolean => {
      found = true
      // A Stop marks the run cancelled before its terminal frame is published.
      if (live && registry.cancelled.has(streamId)) { controller.abort(); return true }
      const outcome = speechFrame(event, data, segmenter, reply)
      if (outcome === 'stop' && live) controller.abort()
      else if (outcome !== 'more') { segmenter.seal(); sink.end() }
      return outcome !== 'more'
    }
    const source = async (): Promise<void> => {
      try {
        if (!live) {
          for await (const entry of journal.iterRunEvents(sessionId, streamId)) {
            if (attempt.signal.aborted || feed(entry.event, entry.payload)) return
          }
          segmenter.seal()
          return
        }
        // The live run: what it wrote before this request, from its journal, then its frames as they are published.
        const [sub, snapshot] = live.subscribeWithSnapshot()
        const wake = (): void => { sub.wake?.() }
        attempt.signal.addEventListener('abort', wake, { once: true })
        try {
          let lastSeq = 0
          const seqOf = (eventId: string | null | undefined): number | null => { const [run, seq] = parseRunJournalEventId(eventId); return run === streamId ? seq : null }
          const cutoff = seqOf(snapshot.last_event_id)
          const backfill = async (maxSeq: number): Promise<boolean> => {
            for await (const entry of journal.iterRunEvents(sessionId, streamId, { afterSeq: lastSeq, maxSeq })) {
              lastSeq = entry.seq
              if (attempt.signal.aborted || feed(entry.event, entry.payload)) return true
            }
            return false
          }
          if (cutoff !== null && (await backfill(cutoff))) return
          for (;;) {
            if (attempt.signal.aborted) return
            if (registry.cancelled.has(streamId)) { controller.abort(); return }
            const item = await nextItem(sub, LIVE_POLL_MS)
            if (!item) {
              if (!registry.peek(streamId)) { controller.abort(); return }
              continue
            }
            const [event, data, eventId] = item
            const seq = seqOf(eventId)
            // The offline buffer repeats frames the journal backfill already fed.
            if (seq !== null && seq <= lastSeq) continue
            if (sub.gap) {
              sub.gap = null
              if (seq !== null && (await backfill(seq - 1))) return
            }
            if (seq !== null) lastSeq = seq
            if (feed(event, data)) return
          }
        } finally {
          attempt.signal.removeEventListener('abort', wake)
          live.unsubscribe(sub)
        }
      } finally {
        sink.end()
      }
    }
    const write = async (part: Part): Promise<void> => {
      if (!res.headersSent) {
        if (part.format !== 'mp3') {
          controller.abort()
          await ctx.json({ error: 'This speech provider cannot stream; synthesize the finished reply instead', code: 'speech_stream_unsupported' }, { status: 409 })
          return
        }
        res.writeHead(200, { ...ctx.securityHeaders(), 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
        ctx.markFinished(200)
      } else if (part.format !== 'mp3') throw new Error(`a ${part.format} part cannot join an MP3 stream`)
      const ready = res.write(part.audio)
      ctx.deps.talkCheckins.reset(sessionId, profile)
      if (ready || attempt.signal.aborted) return
      await new Promise<void>((resolve) => {
        const done = (): void => { res.off('drain', done); attempt.signal.removeEventListener('abort', done); resolve() }
        res.on('drain', done)
        attempt.signal.addEventListener('abort', done, { once: true })
      })
    }

    try {
      // A failed synthesis ends the attempt now: the source stops following the turn and the other synthesis is cancelled.
      const playing = sink.run(write).catch((error: unknown) => { attempt.abort(); throw error })
      const [read, played] = await Promise.allSettled([source(), playing])
      if (read.status === 'rejected') ctx.deps.log(`[tts] speech stream lost its turn: ${str((read.reason as Error).message)}`)
      return { played, started: sink.started ?? true }
    } finally {
      signal.removeEventListener('abort', endAttempt)
      attempt.abort()
    }
  }

  try {
    const dialogue = speechStreamsDialogue(target.config, target.engine)
    let { played, started } = await play(dialogue)
    // A dialogue stream that failed before any audio: the same turn, per segment, from its start. TAL-3085: not after a
    // permanent refusal (used-up quota, rejected key), which per-segment synthesis meets again.
    if (dialogue && played.status === 'rejected' && !started && !signal.aborted && !res.headersSent && !ctx.isFinished
      && !PERMANENT_TTS_FAILURES.has(ttsFailureCondition(played.reason))) {
      ctx.deps.log(`[tts] dialogue stream unavailable, speaking per segment: ${str((played.reason as Error).message)}`);
      ({ played, started } = await play(false))
    }
    if (played.status === 'rejected') {
      if (!res.headersSent && !ctx.isFinished) { await ttsFailure(ctx, played.reason); return }
      const condition = ttsFailureCondition(played.reason)
      ctx.deps.log(`[tts] speech stream ended early (${condition}): ${str((played.reason as Error).message)}`)
      // TAL-3085: the audio stopped mid-reply. Aborting the response (no clean end) tells the client so; Talk mode hears why.
      if (!signal.aborted) {
        const failed: SpeechFailed = { session_id: sessionId, turn_id: streamId, condition }
        ctx.deps.channels.emit(sessionId, 'speech_failed', failed, profile)
      }
      res.destroy()
      return
    }
    if (res.headersSent || ctx.isFinished) return
    if (!found) { (await ctx.json({ error: 'Turn not found', code: 'turn_not_found' }, { status: 404 })); return }
    // The turn spoke nothing, or it was stopped, superseded or left before its first part.
    if (!res.destroyed) await ctx.send({ status: 204, body: '' })
  } finally {
    res.off('close', onClose)
    if (streams.get(sessionId) === controller) streams.delete(sessionId)
    if (!streams.size && principals.get(principal) === streams) principals.delete(principal)
    controller.abort()
    if (res.headersSent && !res.writableEnded && !res.destroyed) res.end()
  }
}
