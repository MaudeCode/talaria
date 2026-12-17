/**
 * TAL-802: live dictation, `GET /api/transcribe/stream` upgraded to a WebSocket (protocol in the contracts'
 * `transcribe-stream.ts`). Each socket owns one sidecar `stt.stream` call: PCM frames are fed to it in order through
 * `stt.stream_audio`, its partials and final are relayed back, and every other exit (hang-up, error, shutdown) aborts the
 * call, which cancels the provider session. Provider keys never leave the sidecar.
 */
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { TranscribeStreamEndSchema, TranscribeStreamStartSchema, type TranscribeStreamEvent } from '@maudecode/talaria-web-contracts'
import { activeProfileName } from '../auth/gate.js'
import type { RequestContext } from '../http/context.js'
import { acceptUpgrade, pendingUpgrade } from '../http/websocket.js'
import { SidecarError, type SidecarLike } from '../sidecar/client.js'
import { TALK_END_OF_SPEECH_MS, isVoiceStopPhrase, voiceStopPhrases } from '../config/agent-config.js'
import { transcriptionResult } from './transcription-result.js'

/** One PCM frame; a browser sends a few hundred milliseconds at a time. */
const MAX_FRAME_BYTES = 1024 * 1024
/** Audio waiting for the sidecar; more means the session fell behind and the client should fall back. */
const MAX_BACKLOG_BYTES = 8 * 1024 * 1024
const START_TIMEOUT_MS = 10_000
/** The longest dictation, after which the session is cancelled and the client uses its recording. */
const MAX_STREAM_MS = 15 * 60_000
/** Each dictation holds a sidecar call slot for its whole length; the cap keeps the rest of the sidecar's slots free. */
export const MAX_TRANSCRIBE_STREAMS = 8

/** TAL-3138: the pause that ends a turn whose words already read as finished. */
const COMPLETE_END_OF_SPEECH_MS = 500
/** TAL-3185: the pause after a bare stop phrase, so "Stop. Actually, …" joins one take instead of ending Talk (Agent `a94ad92d32`). */
const STOP_PHRASE_END_OF_SPEECH_MS = 1500
const TERMINAL = /[.?!…。？！]$/u
const CONTINUING = /[,;:\-—–]$/u
/** A last word that leaves the thought open: a pause after it is the speaker thinking, not done. */
const OPEN_WORDS = new Set(['and', 'or', 'but', 'so', 'because', 'that', 'if', 'when', 'while', 'with', 'for', 'to', 'of', 'in', 'on', 'the', 'a', 'an', 'um', 'uh', 'er', 'like'])

/**
 * TAL-3138: how long Talk mode waits in silence after this partial before it ends the turn. Finished-sounding words end
 * sooner; nothing heard, trailing continuation punctuation or an open last word keep the full `baseMs`. TAL-3185: a
 * partial that is only one of the profile's `stopPhrases` waits longer, so only a stop phrase followed by silence ends Talk.
 */
export function endOfSpeechMsForPartial(text: string, stopPhrases: readonly string[] = voiceStopPhrases({}), baseMs = TALK_END_OF_SPEECH_MS): number {
  const said = text.trim()
  if (isVoiceStopPhrase(said, stopPhrases)) return Math.max(baseMs, STOP_PHRASE_END_OF_SPEECH_MS)
  if (!said || CONTINUING.test(said)) return baseMs
  if (TERMINAL.test(said)) return Math.min(COMPLETE_END_OF_SPEECH_MS, baseMs)
  const last = said.split(/\s+/u).at(-1)?.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase() ?? ''
  return !last || OPEN_WORDS.has(last) ? baseMs : Math.min(COMPLETE_END_OF_SPEECH_MS, baseMs)
}

const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES })

/** Close every open dictation at shutdown; each close cancels its session. */
export function closeTranscribeStreams(): void {
  for (const ws of sockets.clients) ws.terminate()
}

export async function handleTranscribeStream(ctx: RequestContext): Promise<void> {
  const upgrade = await pendingUpgrade(ctx)
  if (!upgrade) return
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) {
    await ctx.json({ error: 'Speech-to-text is unavailable on this server' }, { status: 503 })
    return
  }
  const profileHome = ctx.deps.profileHome(activeProfileName(ctx))
  // The same phrases admission ends Talk on; an unreadable config keeps the Agent default. Read before the cap check, so
  // no await sits between the check and the accept.
  const stopPhrases = voiceStopPhrases(await ctx.deps.agentConfig.read(profileHome).catch(() => ({})))
  if (sockets.clients.size >= MAX_TRANSCRIBE_STREAMS) {
    await ctx.json({ error: 'Too many live dictations are open' }, { status: 503 })
    return
  }
  const log = ctx.deps.log
  acceptUpgrade(ctx, upgrade, sockets, (ws) => { relay(ws, sidecar, profileHome, stopPhrases, log) })
}

function relay(ws: WebSocket, sidecar: SidecarLike, profileHome: string, stopPhrases: readonly string[], log: (line: string) => void): void {
  const abort = new AbortController()
  const queued: Buffer[] = []
  let backlog = 0
  let streamId: string | null = null
  let started = false
  let ending = false
  let pumping = false
  let done = false

  const send = (event: TranscribeStreamEvent) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event)) }
  const finish = (event: TranscribeStreamEvent | null) => {
    if (done) return
    done = true
    clearTimeout(startTimer)
    // Every exit but the final cancels the session (and any audio call in flight).
    if (event?.type !== 'final') abort.abort()
    if (event) send(event)
    ws.close(1000)
  }
  const fail = (message: string) => { finish({ type: 'error', message }) }
  const startTimer = setTimeout(() => { fail('No start frame') }, START_TIMEOUT_MS)

  // Feed queued audio in order, one `stt.stream_audio` at a time; the batch taken after the end frame carries `end`.
  const pump = async () => {
    if (pumping || streamId === null) return
    pumping = true
    try {
      while (!done && (queued.length || ending)) {
        const end = ending
        const audio = Buffer.concat(queued.splice(0))
        backlog = 0
        await sidecar.call('stt.stream_audio', { stream_id: streamId, ...(audio.length ? { audio_b64: audio.toString('base64') } : {}), ...(end ? { end: true } : {}) }, { signal: abort.signal })
        if (end) return
      }
    } catch (error) {
      fail(message(error))
    } finally {
      pumping = false
    }
  }

  const start = (sampleRate: number) => {
    started = true
    clearTimeout(startTimer)
    sidecar.call('stt.stream', { profile_home: profileHome, sample_rate: sampleRate }, {
      signal: abort.signal,
      timeoutMs: MAX_STREAM_MS,
      onStream: (frame) => {
        if (done) return
        const data = frame.data as { stream_id?: string; text?: string }
        if (frame.event === 'ready' && typeof data.stream_id === 'string') {
          streamId = data.stream_id
          void pump()
        } else if (frame.event === 'partial' && typeof data.text === 'string') {
          send({ type: 'partial', text: data.text, end_of_speech_ms: endOfSpeechMsForPartial(data.text, stopPhrases) })
        }
      },
    }).then((result) => { finish({ type: 'final', ...transcriptionResult(result), provider: result.provider }) }, (error: unknown) => {
      if (!done) log(`[webui] live transcription ended: ${message(error)}`)
      fail(message(error))
    })
  }

  ws.on('message', (data: RawData, isBinary: boolean) => {
    if (done) return
    const chunk = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)])
    if (isBinary) {
      if (!started || ending) { fail('Audio outside a recording'); return }
      backlog += chunk.length
      if (backlog > MAX_BACKLOG_BYTES) { fail('Live transcription fell behind'); return }
      queued.push(chunk)
      void pump()
      return
    }
    let frame: unknown
    try {
      frame = JSON.parse(chunk.toString('utf8'))
    } catch {
      fail('Frames must be JSON or binary audio')
      return
    }
    if (!started) {
      const parsed = TranscribeStreamStartSchema.safeParse(frame)
      if (!parsed.success) { fail('The first frame must name a sample_rate from 8000 to 48000'); return }
      start(parsed.data.sample_rate)
    } else if (TranscribeStreamEndSchema.safeParse(frame).success && !ending) {
      ending = true
      void pump()
    }
  })
  // A hang-up or socket error before the final cancels the session.
  ws.on('close', () => { finish(null) })
  ws.on('error', () => { finish(null) })
}

function message(error: unknown): string {
  if (error instanceof SidecarError) return error.message || 'Live transcription failed'
  return 'Live transcription failed'
}
