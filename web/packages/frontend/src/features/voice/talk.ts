/**
 * TAL-2855: Talk mode, a hands-free voice conversation in a chat. `TalkSession` is the loop (listen, send after
 * `end_of_speech_ms` of silence, think, speak the reply, listen again) over injected media, so every transition runs
 * against fakes in tests. One session lives at a time in this module, outside React, because a new chat's first spoken
 * send remounts the composer for the session it creates (see `claimTalk`).
 */
import { useSyncExternalStore } from 'react'
import { PERMANENT_TTS_FAILURES, TtsFailureSchema, type SpeechFailed, type TalkCheckin, type TtsFailureCondition } from '@maudecode/talaria-web-contracts'
import { isApiError } from '../../schemas/common'
import { readPersisted, writePersisted } from '../../lib/persisted'
import { getFirstSend } from '../chat/firstSend'
import type { PcmCapture } from './liveDictation'

export type TalkPhase = 'listening' | 'thinking' | 'speaking'
export type TalkSize = 'full' | 'strip'
/** What the views draw: Muted shows only while the mic would otherwise listen. */
export type TalkState = TalkPhase | 'muted'

export interface TalkSnapshot {
  phase: TalkPhase
  muted: boolean
  size: TalkSize
  /** Live recognized text while listening. */
  heard: string
  /** The sent question while thinking and speaking. */
  question: string
  replyText: string
  /** An approval or clarification waits: the chat shows it and the mic stays closed. */
  paused: boolean
  sessionId: string | null
}

export const talkState = (s: Pick<TalkSnapshot, 'phase' | 'muted'>): TalkState => s.muted && s.phase === 'listening' ? 'muted' : s.phase

export interface Listening {
  /** End the recording; `onEnd` follows with the final text. */
  stop: () => void
  /** Drop the recording; no callback follows. */
  cancel: () => void
}

/**
 * TAL-2856: the microphone a barge-in hands to the next listen, still open, with what it heard from the interruption on
 * (live dictation only: browser recognition opens its own microphone).
 */
export interface Heard { stream: MediaStream; capture: PcmCapture | null; discard: () => void }

/** TAL-3163: one listen's voice activity, from the level meter read every `LISTEN_SAMPLE_MS`. */
export interface VoiceActivity {
  /** How long the microphone has been quiet since it last heard a voice in this listen; null until it has. */
  quietMs: () => number | null
}

/** TAL-2856: the microphone held open while a reply is prepared and played, so speaking can interrupt it. */
export interface BargeInMic {
  /** The input's normalized 0 to 1 level, null until the microphone has opened. */
  level: () => number | null
  /** Hands the open microphone, and what it heard since `since` (a `now()` time), to the next listen. */
  take: (since: number) => Heard
  close: () => void
}

/** The reply turn this session is waiting on, as the chat's live stream reports it. */
export interface TalkTurn { streamId: string; text: string; done: boolean; failed: boolean; turnId?: string; voiceTurn?: boolean; startedAt?: number | null | undefined }
export type SpeechPlaybackEvent = 'ready' | 'playing' | 'waiting'

export interface TalkDeps {
  /**
   * `onText` gets each partial, with the silence the server says ends the turn after it when it sent one (TAL-3138);
   * `onEnd` the final text ('' when none was heard), or `failed` when listening cannot go on. `activity` is this listen's
   * voice activity, which the recording fallback ends on too.
   */
  listen: (onText: (text: string, endOfSpeechMs?: number) => void, onEnd: (text: string, failed?: boolean) => void, heard: Heard | undefined, activity: VoiceActivity) => Listening
  /** The composer's send with `voice_turn: true`; `stopped` when the server took it as a stop phrase. */
  send: (text: string) => Promise<{ streamId: string; turnId?: string | undefined; startedAt?: number | null | undefined } | 'stopped'>
  /** The session's speech stream through the one `<audio>` element; settles when it ends, rejects when it cannot play. */
  playStream: (sessionId: string, turnId?: string, onActivity?: (event: SpeechPlaybackEvent) => void) => Promise<void>
  /** `POST /api/tts` of the finished reply. */
  playTts: (text: string, ready?: () => boolean, checkin?: AbortSignal) => Promise<void>
  speakBrowser: (text: string, ready?: () => boolean, checkin?: AbortSignal) => Promise<void>
  /** The short spoken "Needs you" beside the reply's audio: the speech provider, else the browser voice. */
  notice: () => void
  /** TAL-3086: shows why the browser voice now speaks instead of the server's; Talk mode calls it once per condition. */
  voiceNotice: (condition: TtsFailureCondition) => void
  stopAudio: () => void
  tone: (on: boolean) => void
  wakeLock: (on: boolean) => void
  warm: () => void
  /** Releases the microphone, the audio graph and the wake lock for good. */
  release: () => void
  timer: (run: () => void, ms: number) => () => void
  /** The normalized 0 to 1 level of what is heard now: the microphone while listening, the reply while it plays. */
  level: () => number
  /** Opens the microphone with echo cancellation, noise suppression and gain control for barge-in. */
  bargeInMic: () => BargeInMic
  /** The composer's Stop for the session's running turn. */
  stopTurn: (sessionId: string, streamId: string) => void
  now: () => number
}

/** `talk.barge_in_grace_ms` and `talk.barge_in_threshold_multiplier`; null when `talk.barge_in` is off. */
export interface BargeInTiming { graceMs: number; multiplier: number }
export interface TalkTiming { endOfSpeechMs: number; thinkingSound: boolean; bargeIn?: BargeInTiming | null }

type Audio = 'idle' | 'stream' | 'failed' | 'fallback' | 'ended'
/** `cutOff`: the server's voice failed after the stream's first audio, so the browser voice finishes the reply (TAL-3086). */
/** `started`: the reply's text shows; `playing`: its audio has started, which starts the barge-in grace (TAL-3164). */
/** `turnId`: the server turn its speech is asked for (TAL-3166); `wakeup`: a spoken server turn, not the user's send. */
interface Reply { streamId: string; sessionId: string | null; text: string; started: boolean; playing?: boolean; done: boolean; audio: Audio; streamGap?: boolean; turnId?: string | undefined; wakeup?: boolean; startedAt?: number | null | undefined; cutOff?: TtsFailureCondition }

/** TAL-3085: the condition a failed `POST /api/tts` names, or null from a server that names none. */
const ttsFailure = (error: unknown): TtsFailureCondition | null => {
  const parsed = TtsFailureSchema.safeParse(isApiError(error) ? error.body : null)
  return parsed.success ? parsed.data.condition : null
}

/** Empty recognition listens again after this pause, so a recognizer that ends at once never spins. */
const RELISTEN_MS = 250
/** The level above which the microphone hears a voice. */
export const VOICED = 0.06
/** How often a listen reads the microphone's level, so a turn ends within this of the pause (TAL-3138, TAL-3163). */
export const LISTEN_SAMPLE_MS = 25

/** The quiet-room floor is the mean input level over this long before a reply starts playing. */
export const CALIBRATE_MS = 300
/** Input must stay above the threshold this long: clicks and echo spikes are shorter. */
export const HOLD_MS = 200
/** How often the barge-in microphone's level is read. */
export const SAMPLE_MS = 20

/**
 * TAL-2856: the Agent's barge-in rule over level readings. Readings before `start` calibrate the floor; after the grace
 * window, input above floor × multiplier (and at least a voice's level) for `HOLD_MS` triggers once. Playback that starts
 * before any reading, a fast reply's or one whose microphone opens late, takes its floor from the first `CALIBRATE_MS`
 * of readings instead (TAL-3164), as the App's `TalkBargeInDetector` does.
 */
export class BargeInDetector {
  private calibration: { at: number; level: number }[] = []
  private threshold: number | null = null
  private onset: number | null = null
  /** The first reading after a `start` that had none: the floor is measured from here. */
  private opening: number | null = null
  private above: number | null = null
  private fired = false

  constructor(private readonly timing: BargeInTiming) {}

  /** One reading; returns when the triggering input began, once it has held long enough. */
  sample(at: number, level: number | null): number | null {
    if (level === null || this.fired) return null
    this.calibration.push({ at, level })
    while (this.calibration[0] && this.calibration[0].at < at - CALIBRATE_MS) this.calibration.shift()
    if (this.onset === null) return null
    if (this.threshold === null) {
      this.opening ??= at
      if (at - this.opening < CALIBRATE_MS) return null
      this.threshold = this.floor(this.opening)
    }
    if (at < this.onset + this.timing.graceMs || level <= (this.threshold ?? Infinity)) { this.above = null; return null }
    this.above ??= at
    if (at - this.above < HOLD_MS) return null
    this.fired = true
    return this.above
  }

  /** Playback starts: the floor is the readings of the last `CALIBRATE_MS`, else the first `CALIBRATE_MS` to come. */
  start(at: number): void {
    this.threshold = this.floor(at - CALIBRATE_MS)
    this.onset = at
    this.opening = null
    this.above = null
  }

  private floor(since: number): number | null {
    const recent = this.calibration.filter((s) => s.at >= since)
    return recent.length ? Math.max(VOICED, recent.reduce((sum, s) => sum + s.level, 0) / recent.length * this.timing.multiplier) : null
  }
}

interface Armed { mic: BargeInMic; detector: BargeInDetector; stopSampling: () => void }
interface CheckinPlayback { resume: TalkPhase; started: boolean; abort: AbortController }

export class TalkSession {
  state: TalkSnapshot
  active = true
  private generation = 0
  private listening: Listening | null = null
  private silence: (() => void) | null = null
  /** The open listen's level reading (TAL-3163). */
  private sampling: (() => void) | null = null
  private relisten: (() => void) | null = null
  private reply: Reply | null = null
  private checkin: CheckinPlayback | null = null
  private lastTurn: TalkTurn | null = null
  private readonly wakeups = new Map<string, TalkTurn>()
  private readonly seenWakeups = new Set<string>()
  private resumeSize: TalkSize = 'full'
  private barge: Armed | null = null
  /** The provider refused the server's voice for good, so `POST /api/tts` is not tried again (TAL-3086). */
  private voiceRefused = false
  private readonly noticed = new Set<TtsFailureCondition>()

  constructor(private readonly deps: TalkDeps, private readonly timing: TalkTiming, size: TalkSize, sessionId: string | null, private readonly emit: () => void) {
    this.state = { phase: 'listening', muted: false, size, heard: '', question: '', replyText: '', paused: false, sessionId }
    deps.wakeLock(true)
    deps.warm()
    this.listen()
  }

  private set(next: Partial<TalkSnapshot>): void {
    this.state = { ...this.state, ...next }
    this.emit()
  }

  private live(generation: number): boolean { return this.active && generation === this.generation }

  private listen(heard?: Heard): void {
    const { phase, muted, paused } = this.state
    if (!this.active || this.listening || phase !== 'listening' || paused) { heard?.discard(); return }
    this.relisten?.()
    this.relisten = null
    // Mute only closes the microphone: a muted session still speaks a waiting wakeup (TAL-3136).
    if (muted) { heard?.discard(); this.playWakeup(); return }
    if (!heard && this.playWakeup()) return
    const generation = this.generation
    let handle: Listening | null = null
    const own = () => this.live(generation) && this.listening === handle
    // TAL-3163: the server's pause counts from the later of the latest partial and the last voiced reading, so a
    // recognizer that lags the speaker cannot end the turn mid-sentence.
    let lastVoiced: number | null = null
    let stopping = false
    const activity: VoiceActivity = { quietMs: () => lastVoiced === null ? null : this.deps.now() - lastVoiced }
    const sample = () => {
      if (!own()) return
      if (this.deps.level() >= VOICED) lastVoiced = this.deps.now()
      this.sampling = this.deps.timer(sample, LISTEN_SAMPLE_MS)
    }
    const settle = (pauseMs: number) => {
      if (!own()) return
      this.silence = null
      const quiet = activity.quietMs() ?? Infinity
      if (quiet < pauseMs) { this.silence = this.deps.timer(() => { settle(pauseMs) }, pauseMs - quiet); return }
      stopping = true
      handle?.stop()
    }
    handle = this.deps.listen((text, endOfSpeechMs) => {
      if (!own()) return
      this.set({ heard: text })
      if (stopping) return
      this.silence?.()
      const pauseMs = endOfSpeechMs ?? this.timing.endOfSpeechMs
      this.silence = text.trim() ? this.deps.timer(() => { settle(pauseMs) }, pauseMs) : null
    }, (text, failed) => {
      if (!own()) return
      this.listening = null
      this.stopWatching()
      if (failed) { this.end(); return }
      const said = text.trim()
      if (said) { void this.sendTurn(said); return }
      this.set({ heard: '' })
      this.relisten = this.deps.timer(() => { if (this.live(generation)) { this.relisten = null; this.listen() } }, RELISTEN_MS)
    }, heard, activity)
    this.listening = handle
    sample()
  }

  private stopWatching(): void {
    this.silence?.()
    this.silence = null
    this.sampling?.()
    this.sampling = null
  }

  /** TAL-2856: from the send until the reply has played, the microphone calibrates and then listens for an interruption. */
  private armBargeIn(): void {
    const timing = this.timing.bargeIn
    if (!timing || this.barge || this.state.muted) return
    const barge: Armed = { mic: this.deps.bargeInMic(), detector: new BargeInDetector(timing), stopSampling: () => undefined }
    const sample = () => {
      if (this.barge !== barge) return
      const since = barge.detector.sample(this.deps.now(), barge.mic.level())
      if (since !== null) { this.interrupt(since); return }
      barge.stopSampling = this.deps.timer(sample, SAMPLE_MS)
    }
    this.barge = barge
    sample()
  }

  /**
   * The microphone may open again: listen, or while a reply is prepared or played, watch for an interruption. Mid-reply,
   * the floor is the next `CALIBRATE_MS` of playback.
   */
  private resume(): void {
    const { phase } = this.state
    if (phase === 'listening') { this.listen(); return }
    this.armBargeIn()
    const barge = this.barge
    if (phase === 'speaking' && barge) this.deps.timer(() => { if (this.barge === barge) barge.detector.start(this.deps.now()) }, CALIBRATE_MS)
  }

  private disarmBargeIn(): void {
    const barge = this.barge
    this.barge = null
    barge?.stopSampling()
    barge?.mic.close()
  }

  /** Speaking cut the reply off: its audio stops, a turn still running stops, and the next turn starts with those words. */
  private interrupt(since: number): void {
    const reply = this.reply
    const barge = this.barge
    if ((!reply && !this.checkin?.started) || !barge) return
    this.barge = null
    // The interrupted reply's pending fallback speech must not start.
    this.generation += 1
    const heard = barge.mic.take(since)
    this.stopCheckin(false)
    this.deps.stopAudio()
    const sessionId = reply?.sessionId ?? this.state.sessionId
    if (reply && !reply.done && sessionId) this.deps.stopTurn(sessionId, reply.streamId)
    this.reply = null
    this.lastTurn = null
    this.set({ phase: 'listening', question: '', replyText: '' })
    this.listen(heard)
  }

  private closeMic(): void {
    const handle = this.listening
    this.listening = null
    handle?.cancel()
    this.stopWatching()
    this.relisten?.()
    this.relisten = null
  }

  private async sendTurn(text: string): Promise<void> {
    this.stopCheckin()
    const generation = this.generation
    this.set({ phase: 'thinking', heard: '', question: text, replyText: '' })
    if (this.timing.thinkingSound) this.deps.tone(true)
    this.armBargeIn()
    let sent: Awaited<ReturnType<TalkDeps['send']>>
    try { sent = await this.deps.send(text) } catch { if (this.live(generation)) this.end(); return }
    if (!this.live(generation)) return
    if (sent === 'stopped') { this.end(); return }
    const reply: Reply = { streamId: sent.streamId, turnId: sent.turnId, startedAt: sent.startedAt, sessionId: this.state.sessionId, text: '', started: false, done: false, audio: 'idle' }
    this.reply = reply
    this.releaseReplyBeforeWakeup()
    // The stream may have reported the turn before the send answered.
    if (this.reply === reply && this.lastTurn) this.turn(this.lastTurn)
  }

  /** The chat's live turn changed. */
  turn(update: TalkTurn): void {
    if (update.voiceTurn && update.turnId) {
      if (!this.active || this.seenWakeups.has(update.turnId)) return
      if (!this.reply) this.stopCheckin()
      this.seenWakeups.add(update.turnId)
      this.wakeups.set(update.streamId, update)
      this.releaseReplyBeforeWakeup(update)
      this.playWakeup()
      return
    }
    const queued = this.wakeups.get(update.streamId)
    if (queued) { this.wakeups.set(update.streamId, { ...queued, ...update }); return }
    this.lastTurn = update
    const reply = this.reply
    if (!this.active || !reply || update.streamId !== reply.streamId) return
    if (update.failed) { this.end(); return }
    if ((update.text !== reply.text && update.text.trim()) || update.done) this.stopCheckin()
    if (reply.text !== update.text) {
      reply.text = update.text
      this.set({ replyText: update.text })
    }
    if (!reply.started && update.text.trim()) {
      this.beginSpeaking(reply)
      if (!reply.wakeup) this.playStream(reply)
    }
    if (update.done && !reply.done) {
      reply.done = true
      this.deps.tone(false)
      this.afterReply(reply)
    }
  }

  private releaseReplyBeforeWakeup(announcement?: TalkTurn): void {
    const reply = this.reply
    if (!reply || reply.done) return
    const followsReply = (wakeup: TalkTurn) => {
      if (wakeup.streamId === reply.streamId) return false
      if (wakeup.startedAt != null && reply.startedAt != null) return wakeup.startedAt > reply.startedAt
      return wakeup === announcement
    }
    // Admission can arrive before the previous turn's final frame or even before its send response.
    if (!(announcement ? followsReply(announcement) : [...this.wakeups.values()].some(followsReply))) return
    reply.done = true
    this.deps.tone(false)
    this.afterReply(reply)
  }

  /** The exact settled reply still exists if the next run replaced the live stream before this one played. */
  settledWakeup(turnId: string, text: string): void {
    const streamId = this.reply?.wakeup && this.reply.turnId === turnId ? this.reply.streamId : [...this.wakeups.values()].find((wakeup) => wakeup.turnId === turnId)?.streamId
    if (streamId) this.turn({ streamId, text, done: true, failed: false })
  }

  private playWakeup(): boolean {
    const next = this.wakeups.values().next().value
    const { sessionId, phase, heard, paused } = this.state
    if (!next?.turnId || !sessionId || phase !== 'listening' || heard.trim() || paused) return false
    // A live microphone can hear the user's first words before the recognizer produces a partial.
    if (this.listening && this.deps.level() >= VOICED) {
      this.relisten ??= this.deps.timer(() => { this.relisten = null; this.playWakeup() }, this.timing.endOfSpeechMs)
      return false
    }
    this.wakeups.delete(next.streamId)
    if (next.failed) return this.playWakeup()
    this.closeMic()
    const reply: Reply = { streamId: next.streamId, turnId: next.turnId, wakeup: true, startedAt: next.startedAt, sessionId, text: next.text, started: false, done: next.done, audio: 'idle' }
    this.reply = reply
    this.set({ phase: 'thinking', question: '', replyText: reply.text })
    this.armBargeIn()
    this.playStream(reply)
    return true
  }

  private beginSpeaking(reply: Reply): void {
    if (reply.started) return
    reply.started = true
    this.deps.tone(false)
    this.set({ phase: 'speaking' })
  }

  /** The reply's audio started: barge-in's floor and grace count from here, not from its first text (TAL-3164). */
  private beginPlayback(reply: Reply): void {
    this.beginSpeaking(reply)
    if (reply.playing) return
    reply.playing = true
    this.barge?.detector.start(this.deps.now())
  }

  /** TAL-3085: the server cut a turn's speech stream off mid-reply; the stream's own end finishes it in the browser voice. */
  speechFailed({ session_id: sessionId, turn_id: turnId, condition }: SpeechFailed): void {
    if (!this.active || sessionId !== this.state.sessionId) return
    if (PERMANENT_TTS_FAILURES.has(condition)) this.voiceRefused = true
    const reply = this.reply
    if (reply?.audio === 'stream' && (reply.turnId ?? reply.streamId) === turnId) reply.cutOff = condition
  }

  /** Remembers a permanent refusal and shows each condition's notice once a session (TAL-3086). */
  private noteVoiceFailure(condition: TtsFailureCondition): void {
    if (PERMANENT_TTS_FAILURES.has(condition)) this.voiceRefused = true
    if (this.noticed.has(condition)) return
    this.noticed.add(condition)
    this.deps.voiceNotice(condition)
  }

  /** A check-in is a disposable clip. A reply, the user's speech or a newer Talk session can take over. */
  receiveCheckin({ session_id: sessionId, text }: TalkCheckin): void {
    const { phase, paused } = this.state
    const streamGap = this.reply?.audio === 'stream' && this.reply.streamGap === true && !this.reply.done
    const replyOwnsAudio = !streamGap && (phase === 'speaking' || this.reply?.audio === 'stream')
    if (!this.active || sessionId !== this.state.sessionId || this.checkin || paused || replyOwnsAudio || this.userIsSpeaking()) return
    const checkin: CheckinPlayback = { resume: phase, started: false, abort: new AbortController() }
    this.checkin = checkin
    const owns = () => this.checkin === checkin
    const ready = () => {
      if (!owns() || this.userIsSpeaking()) return false
      if (!checkin.started) {
        checkin.started = true
        const roomLevel = checkin.resume === 'listening' ? this.deps.level() : null
        this.closeMic()
        this.armBargeIn()
        this.deps.tone(false)
        this.barge?.detector.sample(this.deps.now(), roomLevel)
        this.barge?.detector.start(this.deps.now())
        this.set({ phase: 'speaking', replyText: text })
      }
      return true
    }
    void this.readAloud(text, owns, ready, checkin.abort.signal).finally(() => {
      if (!owns()) return
      this.restoreAfterCheckin(checkin)
      if (checkin.started && checkin.resume === 'listening') { this.disarmBargeIn(); this.listen() }
    })
  }

  private userIsSpeaking(): boolean {
    const level = this.barge?.mic.level() ?? (this.state.phase === 'listening' ? this.deps.level() : 0)
    return Boolean(this.state.heard.trim()) || level >= VOICED
  }

  private restoreAfterCheckin(checkin: CheckinPlayback): void {
    this.checkin = null
    if (checkin.started) {
      this.set({ phase: checkin.resume, replyText: this.reply?.text ?? '' })
      if (checkin.resume === 'thinking' && this.timing.thinkingSound) this.deps.tone(true)
    }
  }

  private stopCheckin(restore = true): void {
    if (!this.checkin) return
    this.checkin.abort.abort()
    if (restore) this.restoreAfterCheckin(this.checkin)
    else this.checkin = null
  }

  /** `/api/tts`, else the browser voice; `serverVoice` false, or a provider that refused for good, skips `/api/tts`. */
  private async readAloud(text: string, owns: () => boolean, ready?: () => boolean, checkin?: AbortSignal, serverVoice = true): Promise<void> {
    if (serverVoice && !this.voiceRefused) {
      try { await this.deps.playTts(text, ready, checkin); return } catch (error) {
        const condition = ttsFailure(error)
        if (condition && owns()) this.noteVoiceFailure(condition)
      }
    }
    if (owns() && !checkin?.aborted) { try { await this.deps.speakBrowser(text, ready, checkin) } catch { /* Audio can be unavailable. */ } }
  }

  private playStream(reply: Reply): void {
    const generation = this.generation
    reply.audio = 'stream'
    const sessionId = reply.sessionId ?? this.state.sessionId
    const ownsReply = () => this.live(generation) && this.reply === reply
    let heardAudio = false
    const activity = (event: SpeechPlaybackEvent) => {
      if (!ownsReply()) return
      if (event === 'waiting') { reply.streamGap = heardAudio; return }
      reply.streamGap = false
      this.stopCheckin()
      if (event === 'playing') { heardAudio = true; this.beginPlayback(reply) }
    }
    const playing = sessionId ? this.deps.playStream(sessionId, reply.turnId, activity) : Promise.reject(new Error('no session'))
    // A stream that fails after its first audio was cut off mid-reply, with `speech_failed`'s condition when it came.
    // Only a stream that played whole says a wakeup's turn is done; a cut-off one waits for the turn's own end.
    playing.then(() => { if (ownsReply()) { this.stopCheckin(); reply.audio = reply.cutOff ? 'failed' : 'ended'; if (reply.wakeup && !reply.cutOff) reply.done = true; this.afterReply(reply) } },
      () => { if (ownsReply()) { this.stopCheckin(); if (heardAudio) reply.cutOff ??= 'tts_failed'; reply.audio = 'failed'; this.afterReply(reply) } })
  }

  /**
   * Once the turn is done and its audio has finished: a failed stream speaks the finished reply, else listen again. A
   * stream cut off mid-reply speaks it in the browser voice: the whole reply, since nothing says what its audio covered.
   */
  private afterReply(reply: Reply): void {
    if (!reply.done || reply.audio === 'stream' || reply.audio === 'fallback') return
    const generation = this.generation
    if (reply.audio === 'failed') {
      const text = reply.text
      if (reply.cutOff) this.noteVoiceFailure(reply.cutOff)
      if (text.trim()) {
        reply.audio = 'fallback'
        this.beginSpeaking(reply)
        const owns = () => this.live(generation) && this.reply === reply
        const finished = () => { if (owns()) { reply.audio = 'ended'; this.afterReply(reply) } }
        const ready = () => { if (owns()) this.beginPlayback(reply); return true }
        void this.readAloud(text, () => this.live(generation), ready, undefined, !reply.cutOff).then(finished)
        return
      }
    }
    this.disarmBargeIn()
    this.reply = null
    this.lastTurn = null
    this.set({ phase: 'listening', question: '', replyText: '' })
    this.listen()
  }

  /** An approval or clarification is waiting (true) or was answered (false). */
  pause(paused: boolean): void {
    if (!this.active || paused === this.state.paused) return
    if (paused) {
      this.stopCheckin()
      this.resumeSize = this.state.size
      this.closeMic()
      this.disarmBargeIn()
      this.set({ paused: true, size: 'strip', heard: '' })
      this.deps.notice()
      return
    }
    this.set({ paused: false, size: this.resumeSize })
    this.resume()
  }

  toggleMute(): void {
    if (!this.active) return
    if (this.state.muted) { this.set({ muted: false }); this.resume(); return }
    this.mute()
  }

  /**
   * Mute, also when the microphone track ended or the browser suspended audio: never restarts by itself. Only the
   * microphone closes; a playing check-in or reply keeps playing (TAL-3136).
   */
  mute(): void {
    if (!this.active) return
    this.closeMic()
    this.disarmBargeIn()
    this.set({ muted: true, heard: '' })
  }

  level(): number { return this.active ? this.deps.level() : 0 }

  setSize(size: TalkSize): void {
    if (this.active && size !== this.state.size) this.set({ size })
  }

  /** The new chat's first send created this session. */
  bind(sessionId: string): void {
    if (this.state.sessionId !== sessionId) this.set({ sessionId })
  }

  end(): void {
    if (!this.active) return
    this.generation += 1
    this.closeMic()
    this.disarmBargeIn()
    this.active = false
    this.stopCheckin(false)
    this.reply = null
    this.wakeups.clear()
    this.seenWakeups.clear()
    this.deps.tone(false)
    this.deps.stopAudio()
    this.deps.wakeLock(false)
    this.deps.release()
    this.emit()
  }
}

// ── the one session ─────────────────────────────────────────────────────────

const SIZE_KEY = 'talaria-talk-size'
let current: TalkSession | null = null
let snapshot: TalkSnapshot | null = null
const listeners = new Set<() => void>()
const publish = () => {
  snapshot = current?.active ? current.state : null
  if (!current?.active) current = null
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const read = () => snapshot

/** The running Talk mode, or null. */
export const useTalk = (): TalkSnapshot | null => useSyncExternalStore(subscribe, read, read)
const readSessionId = () => snapshot?.sessionId ?? null
export const useTalkSessionId = (): string | null => useSyncExternalStore(subscribe, readSessionId, readSessionId)
export const getTalkSession = (): TalkSession | null => current

/** The size used last in this browser; full screen the first time. */
export function lastTalkSize(): TalkSize {
  return readPersisted(SIZE_KEY) === 'strip' ? 'strip' : 'full'
}

export function startTalk(deps: TalkDeps, timing: TalkTiming, sessionId: string | null): TalkSession {
  current?.end()
  const session = new TalkSession(deps, timing, lastTalkSize(), sessionId, () => { if (current === session || !session.active) publish() })
  current = session
  publish()
  return session
}

export function setTalkSize(size: TalkSize): void {
  current?.setSize(size)
  writePersisted(SIZE_KEY, size)
}

export function endTalk(): void { current?.end() }

/** The owning composer's spoken send; a new chat's first send hands it to the composer of the session it creates. */
export const talkSender: { send: TalkDeps['send'] | null } = { send: null }
export const sendThroughOwner: TalkDeps['send'] = (text) => talkSender.send ? talkSender.send(text) : Promise.reject(new Error('Talk mode has no composer'))

/**
 * A composer for `sessionId` mounted: it keeps the running session when that session belongs to it, including the
 * session a new chat's first spoken send created. The returned release ends Talk mode unless another composer claims it:
 * leaving the chat ends it, the new chat's remount to its session does not.
 */
export function claimTalk(sessionId: string | null): () => void {
  const session = current
  if (session && sessionId && session.state.sessionId === null && getFirstSend()?.sessionId === sessionId) session.bind(sessionId)
  const owner = {}
  if (session?.state.sessionId === sessionId) owners.set(session, owner)
  return () => {
    if (!session || owners.get(session) !== owner) return
    // A pending first send is navigating to its session's composer, which claims it on mount; wait for it.
    const check = () => {
      if (owners.get(session) !== owner) return
      const pending = getFirstSend()
      if (pending && !pending.failed) { setTimeout(check, CLAIM_GRACE_MS); return }
      session.end()
    }
    setTimeout(check, CLAIM_GRACE_MS)
  }
}
const owners = new WeakMap<TalkSession, object>()
/** How long a released session waits for the next composer's claim: a route change within the same render settles sooner. */
const CLAIM_GRACE_MS = 500
