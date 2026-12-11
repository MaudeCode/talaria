/**
 * TAL-2853: `GET /api/sessions/{session_id}/speech`, one MP3 stream of a turn's reply, spoken while it is written.
 *
 * The turn's visible reply prose (its `token` and `interim_assistant` text, never reasoning or tool frames) is cut at
 * sentence ends; each segment goes through `spokenText()` and `tts.synthesize`, at most two at a time, and the parts are
 * written in text order. Only MP3 parts concatenate into one playable stream.
 *
 * TAL-2907: an ElevenLabs v3 or v4 voice speaks the reply over one sidecar `tts.dialogue_stream` instead (ElevenLabs'
 * Text to Dialogue websocket): every sentence is pushed as it ends, and audio is written as ElevenLabs produces it.
 * TAL-3139: Flash or Turbo v2.5 speaks over ElevenLabs' Text to Speech websocket, its words pushed as they are written.
 * The sidecar prepares each pushed text's read-aloud script itself, and a voice turn's socket opens at its admission
 * (`prewarmSessionSpeech`), so its speech request finds it open.
 *
 * TAL-3085: a final answer the provider never streamed arrives as `done`'s `speech_text` and is spoken then. A synthesis
 * failure before any audio answers with its condition; one after it aborts the response and tells Talk mode why.
 *
 * TAL-3141: `format=pcm` asks a websocket voice for raw 24 kHz PCM (`audio/pcm`), which clients play without decoding
 * MP3 frames; per-segment synthesis still answers MP3, and the client plays whichever `Content-Type` names.
 */
import type { RequestContext } from '../http/context.js'
import { activeProfileName } from '../auth/gate.js'
import { stripAudioTags } from '../sessions/audio-tags.js'
import { parseRunJournalEventId, validateId, TERMINAL_SSE_EVENTS } from '../sessions/journal.js'
import { nextItem } from '../sessions/streams.js'
import type { SidecarLike } from '../sidecar/client.js'
import { speechSocket, speechSupportsAudioTags } from '../tools/speech-voice.js'
import { str } from '../util.js'
import { clientStreamKey } from './sse-routes.js'
import { PERMANENT_TTS_FAILURES, type SpeechFailed, type SpeechFormat } from '@maudecode/talaria-web-contracts'
import { spokenText, synthesizeAudio, ttsEngine, ttsFailure, ttsFailureCondition } from './tools-raw.js'

/** Later segments group whole sentences up to this many characters, so synthesis requests stay few. */
export const SPEECH_GROUP_CHARS = 250
/** A run with no sentence end is cut at a space once it is this long (or 8x inside a code fence, which speech drops). */
const SPEECH_RUN_CAP = 500
/** Segments synthesizing (or synthesized and waiting for an earlier part) at once. */
export const SPEECH_IN_FLIGHT = 2
const LIVE_POLL_MS = 1000
/** TAL-3141: the rate of the raw PCM a websocket voice streams. */
const PCM_SAMPLE_RATE = 24_000
/** The ElevenLabs output each stream format asks the sidecar for. */
const OUTPUT_FORMATS = { mp3: 'mp3_44100_128', pcm: `pcm_${PCM_SAMPLE_RATE}` } as const satisfies Record<SpeechFormat, string>
/** `audio/pcm`'s headers: 16-bit signed little-endian mono samples at `PCM_SAMPLE_RATE`. */
const PCM_HEADERS = { 'Content-Type': 'audio/pcm', 'X-Audio-Sample-Rate': String(PCM_SAMPLE_RATE), 'X-Audio-Channels': '1' }
/** A sentence end: terminal punctuation (with closing quotes, brackets or emphasis) before whitespace, or a line break. */
const SENTENCE_END = /[.!?…。！？]+["'”’)\]*_]*(?=\s)|\n+/g
/** A clause end: a comma, semicolon, colon or dash before whitespace. */
const CLAUSE_END = /[,;:—–、，；：](?=\s)/g
/** TAL-2921: the first segment, the one the listener waits on, may end at a clause once it is this long. */
export const FIRST_CLAUSE_MIN_CHARS = 24

/**
 * Cuts streamed prose into speech segments: the first at its first sentence end, later ones grouping sentences up to
 * `groupChars` (0: every sentence alone). `seal()` ends the current text (a tool call or the turn's end), so nothing
 * waits past it. TAL-3139: with `words`, every complete word is a segment as soon as it is written, and a seal after any
 * segment is emitted with `flush`, even with no text of its own.
 */
export class SpeechSegmenter {
  private buffer = ''
  private group = ''
  private first = true
  /** Words emitted since the last seal: a seal must flush them. */
  private unflushed = false

  constructor(private readonly emit: (text: string, flush: boolean) => void, private readonly groupChars = SPEECH_GROUP_CHARS, private readonly words = false) {}

  push(text: string): void {
    this.buffer += text
    const words = this.words ? wordsEnd(this.buffer) : 0
    if (words > 0) {
      this.group += this.buffer.slice(0, words)
      this.buffer = this.buffer.slice(words)
      this.flush()
    }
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
    this.flush(true)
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

  private flush(seal = false): void {
    const text = this.group.trim()
    this.group = ''
    const flush = seal && this.words && (this.unflushed || !!text)
    if (!text && !flush) return
    if (text) this.first = false
    this.unflushed = !flush && (this.unflushed || !!text)
    this.emit(text, flush)
  }
}

function fences(text: string): number {
  return text.split('```').length - 1
}

/**
 * TAL-3139: where `text`'s last whole word ends that the Agent's read-aloud script can prepare alone: outside code,
 * emphasis, strikethrough and brackets (links, audio tags), and never after a line's first word, which may be a heading,
 * list or quote marker. 0 when there is none.
 */
export function wordsEnd(text: string): number {
  let end = 0
  let code = false
  let bold = false
  let italic = false
  let strike = false
  let brackets = 0
  let lineWords = 0
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!
    if (char === '`') { code = !code; continue }
    if (code) continue
    if (char === '*' || char === '~') {
      let run = 1
      while (text[i + run] === char) run += 1
      const bullet = char === '*' && run === 1 && /\s/.test(text[i + 1] ?? '') && /(?:^|\n)[ \t]*$/.test(text.slice(0, i))
      if (char === '~' && run >= 2) strike = !strike
      if (char === '*' && !bullet) {
        if (run >= 2) bold = !bold
        if (run % 2) italic = !italic
      }
      i += run - 1
    } else if (char === '[') brackets += 1
    else if (char === ']') brackets = Math.max(0, brackets - 1)
    else if (/\s/.test(char)) {
      if (i > 0 && !/\s/.test(text[i - 1]!)) lineWords += 1
      if (lineWords >= 2 && !bold && !italic && !strike && !brackets) end = i + 1
      if (char === '\n') lineWords = 0
    }
  }
  return end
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
interface SpeechSink { add(text: string, flush: boolean): void; end(): void; run(write: (part: Part) => Promise<void>): Promise<void> }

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
 * TAL-2907: one sidecar `tts.dialogue_stream` call. `ready` resolves with its stream id, or rejects when the call settles
 * first; audio chunks go to the listener, held until there is one. Aborting `controller` cancels the call.
 */
interface DialogueCall { format: SpeechFormat; stream: Promise<unknown>; ready: Promise<string>; controller: AbortController; listen(listener: (audio: Buffer) => void): void }

function openDialogue(sidecar: SidecarLike, home: string, format: SpeechFormat): DialogueCall {
  const controller = new AbortController()
  let opened!: (streamId: string) => void
  let refused!: (error: unknown) => void
  const ready = new Promise<string>((resolve, reject) => { opened = resolve; refused = reject })
  const held: Buffer[] = []
  let listener: ((audio: Buffer) => void) | null = null
  const stream = sidecar.call('tts.dialogue_stream', { profile_home: home, output_format: OUTPUT_FORMATS[format] }, {
    signal: controller.signal,
    // The turn bounds it: its end pushes `end`, and a Stop, disconnect or replacement aborts it.
    timeoutMs: 0,
    onStream: (frame) => {
      const data = frame.data as { stream_id?: unknown; audio_b64?: unknown }
      if (frame.event === 'ready' && typeof data.stream_id === 'string') opened(data.stream_id)
      if (frame.event !== 'audio' || typeof data.audio_b64 !== 'string') return
      const audio = Buffer.from(data.audio_b64, 'base64')
      if (!audio.length) return
      if (listener) listener(audio)
      else held.push(audio)
    },
  })
  // A stream that settles before `ready` was refused or failed to open. Nobody may be waiting on it yet.
  stream.then(() => { refused(new Error('the dialogue stream ended before it opened')) }, refused)
  ready.catch(() => undefined)
  return { format, stream, ready, controller, listen: (next) => { listener = next; for (const audio of held.splice(0)) next(audio) } }
}

/**
 * TAL-2907: the reply over one sidecar `tts.dialogue_stream`. Each text goes to `tts.dialogue_push` as written (the
 * sidecar prepares its read-aloud script; TAL-3139), audio tags kept only when `tags`, one at a time in text order; `end()`
 * pushes `end` once every text is pushed. Audio chunks are written as they arrive. `run` returns once the stream
 * finishes, or quietly when the attempt is aborted from outside; any failure aborts it.
 */
class DialogueSpeech implements SpeechSink {
  private readonly texts: { text: string; flush: boolean }[] = []
  private ended = false
  private wake: (() => void) | null = null
  /** The sidecar call settled, so nothing more can be pushed. */
  private closed = false
  /** Whether any audio arrived: before it, a failure can still fall back to per-segment synthesis. */
  started = false

  constructor(private readonly sidecar: SidecarLike, private readonly call: DialogueCall, private readonly tags: boolean, private readonly attempt: AbortController) {
    const cancel = (): void => { call.controller.abort() }
    if (attempt.signal.aborted) cancel()
    attempt.signal.addEventListener('abort', () => { cancel(); this.notify() }, { once: true })
  }

  add(text: string, flush: boolean): void { this.texts.push({ text, flush }); this.notify() }
  end(): void { this.ended = true; this.notify() }

  async run(write: (part: Part) => Promise<void>): Promise<void> {
    const { signal } = this.attempt
    const { stream, ready } = this.call
    let writing = Promise.resolve()
    this.call.listen((audio) => {
      this.started = true
      writing = writing.then(() => signal.aborted ? undefined : write({ format: this.call.format, audio }))
    })
    // A stream that settles stops the pushes.
    void stream.catch(() => undefined).finally(() => { this.closed = true; this.notify() })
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
      const next = this.texts.shift()
      if (next !== undefined) {
        const text = this.tags ? next.text : stripAudioTags(next.text)
        if (text.trim() || next.flush) await this.sidecar.call('tts.dialogue_push', { stream_id: streamId, text, ...(next.flush ? { flush: true } : {}) }, { signal })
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

/**
 * Speech streams one principal may hold across its sessions, so its syntheses cannot fill the sidecar's shared call slots.
 * TAL-3139: a socket opened ahead of its speech request holds a slot too.
 */
export const SPEECH_STREAMS_PER_PRINCIPAL = 2
/** TAL-3139: how long a socket opened at a voice turn's admission waits for that turn's speech request. */
export const WARM_SPEECH_TTL_MS = 15_000
/** TAL-3141: the format a voice turn's socket opens in: the one Talk mode on the App and Web asks for. */
const WARM_SPEECH_FORMAT: SpeechFormat = 'pcm'

/** TAL-3139: a voice turn's socket, opening or open, until its speech request adopts it or it is dropped. */
interface WarmSpeech { streamId: string; home: string; call: Promise<DialogueCall | null>; adopt(): Promise<DialogueCall | null>; drop(): void }
/**
 * One principal's open speech streams by session, and its sockets opened ahead of their requests. A newer request for a
 * session supersedes the older one and takes over its slot; a request for another session past the budget first drops
 * other sessions' unclaimed sockets, and is refused only when open streams fill it.
 */
interface PrincipalSpeech { streams: Map<string, AbortController>; warm: Map<string, WarmSpeech> }
/** Each principal's speech, per server; an entry is removed once it holds nothing. */
const principalsByServer = new WeakMap<object, Map<string, PrincipalSpeech>>()

/**
 * The request's principal's speech. `tidy` forgets it once it holds nothing; a superseded or adopted socket tidies, so
 * whatever then holds a slot goes through `hold`, which registers it again in the same synchronous step.
 */
function principalSpeech(ctx: RequestContext): { speech: PrincipalSpeech; tidy: () => void; hold: () => void } {
  let principals = principalsByServer.get(ctx.deps)
  if (!principals) principalsByServer.set(ctx.deps, principals = new Map<string, PrincipalSpeech>())
  const principal = clientStreamKey(ctx)
  let speech = principals.get(principal)
  if (!speech) principals.set(principal, speech = { streams: new Map(), warm: new Map() })
  const held = speech
  const map = principals
  return {
    speech,
    tidy: () => { if (!held.streams.size && !held.warm.size && map.get(principal) === held) map.delete(principal) },
    hold: () => { map.set(principal, held) },
  }
}

/** The slots a principal's other sessions hold. */
function otherSlots(speech: PrincipalSpeech, sessionId: string): number {
  return new Set([...speech.streams.keys(), ...speech.warm.keys()].filter((sid) => sid !== sessionId)).size
}

/**
 * TAL-3139: at a voice turn's admission, open the profile's ElevenLabs socket for its speech request to adopt, when the
 * profile speaks over one and the principal has a slot. The socket closes unclaimed when the turn ends (a Stop or a
 * failure), another turn or speech request for the session supersedes it, or after `WARM_SPEECH_TTL_MS`.
 */
export function prewarmSessionSpeech(ctx: RequestContext, sessionId: string, streamId: string): void {
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) return
  const { speech, tidy, hold } = principalSpeech(ctx)
  speech.warm.get(sessionId)?.drop()
  if (otherSlots(speech, sessionId) >= SPEECH_STREAMS_PER_PRINCIPAL) { tidy(); return }
  const home = ctx.deps.profileHome(activeProfileName(ctx))
  // Claimed by its speech request, which then owns the socket, or dropped and closed.
  let claimed = false
  let dropped = false
  let opened: DialogueCall | null = null
  const release = (): void => {
    clearTimeout(timer)
    if (speech.warm.get(sessionId) === warm) speech.warm.delete(sessionId)
    tidy()
  }
  const drop = (): void => {
    if (claimed || dropped) return
    dropped = true
    opened?.controller.abort()
    release()
  }
  const call = ctx.deps.agentConfig.read(home).then((config) => {
    if (dropped || !speechSocket(config)) { drop(); return null }
    opened = openDialogue(sidecar, home, WARM_SPEECH_FORMAT)
    // A socket that fails before its request arrives frees its slot; the request opens its own.
    void opened.stream.catch(() => undefined).finally(drop)
    return opened
  }, () => { drop(); return null })
  const timer = setTimeout(drop, WARM_SPEECH_TTL_MS)
  timer.unref()
  const warm: WarmSpeech = {
    streamId, home, call, drop,
    adopt: () => { claimed = true; release(); return call },
  }
  speech.warm.set(sessionId, warm)
  hold()
  void ctx.deps.turns.finished(streamId).then(drop)
}

export async function handleSessionSpeech(ctx: RequestContext, sessionId: string): Promise<void> {
  if (!(await ctx.deps.sessions.sessionIdVisible(sessionId))) { (await ctx.json({ error: 'Session not found' }, { status: 404 })); return }
  try { await ctx.deps.sessionStore.get(sessionId, { metadataOnly: true }) } catch { (await ctx.json({ error: 'Session not found' }, { status: 404 })); return }
  const turn = (ctx.query.get('turn') ?? '').trim()
  if (turn) { try { validateId(turn, 'turn') } catch { (await ctx.json({ error: 'invalid turn' }, { status: 400 })); return } }
  const format = ctx.query.get('format') ?? 'mp3'
  if (format !== 'mp3' && format !== 'pcm') { (await ctx.json({ error: 'format must be mp3 or pcm' }, { status: 400 })); return }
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

  const { speech, tidy, hold } = principalSpeech(ctx)
  const { streams } = speech
  const socket = speechSocket(target.config, target.engine)
  // TAL-3139: this turn's socket, opened at its admission; any other the session holds is superseded, as is one opened
  // in another format (TAL-3141).
  const warm = speech.warm.get(sessionId)
  let adopted = warm && socket && warm.streamId === streamId && warm.home === target.home && format === WARM_SPEECH_FORMAT ? warm.adopt() : null
  if (!adopted) warm?.drop()
  for (const [sid, other] of speech.warm) {
    if (otherSlots(speech, sessionId) < SPEECH_STREAMS_PER_PRINCIPAL) break
    if (!streams.has(sid)) other.drop()
  }
  if (otherSlots(speech, sessionId) >= SPEECH_STREAMS_PER_PRINCIPAL) {
    tidy()
    if (adopted) void adopted.then((call) => { call?.controller.abort() })
    await ctx.json({ error: 'Too many speech streams for this client; end one first', code: 'speech_stream_limit' }, { status: 429 }); return
  }
  streams.get(sessionId)?.abort()
  const controller = new AbortController()
  const { signal } = controller
  streams.set(sessionId, controller)
  hold()
  const { res } = ctx
  const onClose = (): void => { controller.abort() }
  res.on('close', onClose)

  let found = Boolean(channel)
  /** The format the response's headers named, once its first part is written. */
  let streamFormat: string | null = null
  /** One pass over the turn into a sink, `dialogue` or per segment; resolves with how its playback settled. */
  const play = async (dialogue: boolean): Promise<{ played: PromiseSettledResult<void>; started: boolean }> => {
    // A failed attempt ends only itself; the request's own abort (Stop, disconnect, replacement) ends every attempt.
    const attempt = new AbortController()
    const endAttempt = (): void => { attempt.abort() }
    signal.addEventListener('abort', endAttempt, { once: true })
    // Only the first attempt may adopt the turn's warm socket.
    const warmCall = dialogue ? await adopted : null
    adopted = null
    const sink: SpeechSink & { started?: boolean } = dialogue
      ? new DialogueSpeech(sidecar, warmCall ?? openDialogue(sidecar, target.home, format), speechSupportsAudioTags(target.config, target.engine), attempt)
      : new SpeechQueue(async (text) => {
        const spoken = await spokenText(ctx, text, { engine: target.engine, signal: attempt.signal, config: target.config })
        attempt.signal.throwIfAborted()
        if (!spoken) return null
        const { format, audio } = await synthesizeAudio(sidecar, { profile_home: target.home, text: spoken, provider: target.engine }, attempt.signal)
        return { format, audio }
      }, attempt.signal)
    const segmenter = new SpeechSegmenter((text, flush) => { sink.add(text, flush) }, dialogue ? 0 : SPEECH_GROUP_CHARS, dialogue && socket === 'words')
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
        // Only a websocket asked for PCM writes it; per-segment synthesis answers MP3 or a format that cannot stream.
        if (part.format !== 'mp3' && part.format !== 'pcm') {
          controller.abort()
          await ctx.json({ error: 'This speech provider cannot stream; synthesize the finished reply instead', code: 'speech_stream_unsupported' }, { status: 409 })
          return
        }
        res.writeHead(200, { ...ctx.securityHeaders(), ...(part.format === 'pcm' ? PCM_HEADERS : { 'Content-Type': 'audio/mpeg' }), 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
        ctx.markFinished(200)
        streamFormat = part.format
      } else if (part.format !== streamFormat) throw new Error(`a ${part.format} part cannot join a ${streamFormat} stream`)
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
    const dialogue = socket !== null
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
    tidy()
    controller.abort()
    if (res.headersSent && !res.writableEnded && !res.destroyed) res.end()
  }
}
