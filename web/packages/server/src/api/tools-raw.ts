/** Binary and public raw handlers: `/api/transcribe`, `/api/tts`, `/api/csp-report` (Python `handle_transcribe`, `_handle_tts`, `_handle_csp_report`). */
import { PERMANENT_TTS_FAILURES, RPC_ERROR_CODES, type TtsFailure, type TtsFailureCondition } from '@maudecode/talaria-web-contracts'
import type { RequestContext } from '../http/context.js'
import { activeProfileName } from '../auth/gate.js'
import { sanitizeUploadName } from '../workspace/upload.js'
import { dict } from '../config/agent-config.js'
import { SidecarError, type SidecarLike } from '../sidecar/client.js'
import { str } from '../util.js'
import { rateLimitClientIp } from './router.js'
import { readUploadForm, uploadFile } from './raw-routes.js'
import { transcriptionResult } from './transcription-result.js'
import { speechSupportsAudioTags } from '../tools/speech-voice.js'
import { stripAudioTags } from '../sessions/audio-tags.js'

const CSP_MAX_BODY = 64 * 1024
const TTS_TIMEOUT_MS = 30_000
const TTS_MAX_AUDIO_BYTES = 8 * 1024 * 1024
const TTS_CONTENT_TYPES = new Map([['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['flac', 'audio/flac']])
const SPOKEN_TEXT_TIMEOUT_MS = 10_000
/** The Agent's `prepare_spoken_text` default `max_chars`. */
const SPOKEN_TEXT_MAX_CHARS = 4000

export async function handleTranscribe(ctx: RequestContext): Promise<void> {
  const form = await readUploadForm(ctx)
  if (!form) return
  const file = (await uploadFile(ctx, form))
  if (!file) return
  let suffix = '.webm'
  try {
    const safe = sanitizeUploadName(file.filename)
    const dot = safe.lastIndexOf('.')
    if (dot > 0) suffix = safe.slice(dot)
  } catch (error) {
    await ctx.json({ error: str((error as Error).message) }, { status: 400 })
    return
  }
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) { (await ctx.json({ error: 'Speech-to-text is unavailable on this server' }, { status: 503 })); return }
  try {
    const result = await sidecar.call('stt.transcribe', { profile_home: ctx.deps.profileHome(activeProfileName(ctx)), audio_b64: file.body.toString('base64'), suffix }, { timeoutMs: 120_000 })
    await ctx.json({ ok: true, ...transcriptionResult(result), no_speech: result.no_speech === true })
  } catch (error) {
    if (error instanceof SidecarError) {
      const message = error.message || 'Transcription failed'
      const status = error.condition === 'sidecar_unavailable' || /unavailable|not configured/i.test(message) ? 503 : 400
      await ctx.json({ error: message }, { status })
      return
    }
    ctx.deps.log(`[webui] transcribe error: ${str((error as Error).stack ?? (error as Error).message)}`)
    await ctx.json({ error: 'Transcription failed' }, { status: 500 })
  }
}

function prosody(value: unknown, unit: string): string | null {
  if (value === null || value === undefined || value === '') return ''
  const text = str(value).trim()
  const m = /^([+-]?\d+(?:\.\d+)?)(%|Hz)?$/.exec(text)
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || Math.abs(n) > 200) return null
  const sign = n >= 0 ? '+' : ''
  return `${sign}${String(n)}${unit}`
}

/**
 * TAL-906: the Agent's read-aloud script for `text`, which every engine and client speaks; the text as written when the
 * sidecar cannot prepare it. Either way it keeps the Agent's spoken-text cap. TAL-2903: ElevenLabs audio tags stay only
 * when the profile's speech with `engine` (default: its configured one) performs them; no other voice reads them aloud.
 */
export async function spokenText(ctx: RequestContext, text: string, opts: { engine?: string; signal?: AbortSignal; config?: Record<string, unknown> } = {}): Promise<string> {
  const { signal } = opts
  const sidecar = ctx.deps.sidecar()
  // TAL-3139: a speech stream passes the config it read once, so its segments read none.
  const config = opts.config ?? await ctx.deps.agentConfig.read(ctx.deps.profileHome(activeProfileName(ctx))).catch(() => ({}))
  let spoken = speechSupportsAudioTags(config, opts.engine) ? text : stripAudioTags(text)
  if (sidecar) {
    try {
      spoken = (await sidecar.call('text.spoken', { text: spoken }, { timeoutMs: SPOKEN_TEXT_TIMEOUT_MS, ...(signal ? { signal } : {}) })).spoken_text
    } catch (error) {
      if (signal?.aborted) throw error
      ctx.deps.log(`[tts] spoken text unavailable: ${str((error as Error).message)}`)
    }
  }
  return spoken.slice(0, SPOKEN_TEXT_MAX_CHARS).trimEnd()
}

/**
 * The profile home and Agent engine a synthesis uses: `requested`, else the profile's configured `tts.provider`. Answers
 * the refusal itself and returns null when the config is unreadable or names no engine.
 */
export async function ttsEngine(ctx: RequestContext, requested = ''): Promise<{ home: string; engine: string; config: Record<string, unknown> } | null> {
  const home = ctx.deps.profileHome(activeProfileName(ctx))
  // An unreadable config must not degrade to the public defaults: the operator's endpoint, model, and voice are unknown.
  let config: Record<string, unknown>
  try { config = await ctx.deps.agentConfig.read(home) } catch (error) {
    ctx.deps.log(`[tts] config.yaml unavailable: ${str((error as Error).message)}`)
    await ctx.json({ error: 'Agent configuration is unavailable; retry shortly' }, { status: 503 }); return null
  }
  const engine = (requested.trim() || str(dict(config.tts).provider).trim()).toLowerCase()
  if (!engine) { (await ctx.json({ error: 'No text-to-speech engine is configured', code: 'tts_unconfigured' }, { status: 503 })); return null }
  return { home, engine, config }
}

/** One `tts.synthesize` call's audio, refused when its format is not one clients play or its size is out of bounds. */
export async function synthesizeAudio(sidecar: SidecarLike, params: { profile_home: string; text: string; provider: string; speed?: number }, signal?: AbortSignal): Promise<{ format: string; contentType: string; audio: Buffer }> {
  const result = await sidecar.call('tts.synthesize', params, { timeoutMs: TTS_TIMEOUT_MS, ...(signal ? { signal } : {}) })
  const contentType = TTS_CONTENT_TYPES.get(result.format)
  if (!contentType || result.audio_b64.length > Math.ceil(TTS_MAX_AUDIO_BYTES / 3) * 4) throw new Error('unsupported or oversized audio')
  const audio = Buffer.from(result.audio_b64, 'base64')
  if (!audio.length || audio.length > TTS_MAX_AUDIO_BYTES) throw new Error('empty or oversized audio')
  return { format: result.format, contentType, audio }
}

export async function handleTts(ctx: RequestContext): Promise<void> {
  let body: Record<string, unknown>
  try { body = await ctx.readJsonBody(64 * 1024) } catch { (await ctx.json({ error: 'invalid request body' }, { status: 400 })); return }
  const raw = str(body.text).trim()
  const rate = prosody(body.rate, '%')
  const pitch = prosody(body.pitch, 'Hz')
  if (rate === null) { (await ctx.json({ error: 'invalid rate' }, { status: 400 })); return }
  if (pitch === null) { (await ctx.json({ error: 'invalid pitch' }, { status: 400 })); return }
  if (!raw) { (await ctx.json({ error: 'text is required' }, { status: 400 })); return }
  if (raw.length > 5000) { (await ctx.json({ error: 'text too long (max 5000 characters)' }, { status: 400 })); return }
  // Python `_client_ip_for_rate_limit`: the peer address, or the forwarded client only behind an opted-in trusted proxy.
  if (ctx.deps.ttsLimiter.limited(rateLimitClientIp(ctx) || 'unknown')) { (await ctx.json({ error: 'rate limit exceeded — please wait' }, { status: 429 })); return }
  const target = await ttsEngine(ctx, str(body.engine))
  if (!target) return
  const { home, engine } = target
  const text = await spokenText(ctx, raw, { engine })
  if (!text) { (await ctx.json({ error: 'text has nothing to speak' }, { status: 400 })); return }
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) {
    await ctx.json({ error: 'Speech synthesis is unavailable on this server', condition: 'sidecar_unavailable' }, { status: 503 }); return
  }
  try {
    const { contentType, audio } = await synthesizeAudio(sidecar, {
      profile_home: home, text, provider: engine,
      ...(rate ? { speed: Math.max(0.5, Math.min(2, 1 + Number.parseFloat(rate) / 100)) } : {}),
    })
    await ctx.send({ status: 200, headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store' }, body: audio, security: true })
  } catch (error) {
    await ttsFailure(ctx, error)
  }
}

/** TAL-3085: a failed synthesis's condition: the provider's permanent refusal the sidecar named, else `tts_failed`. */
export function ttsFailureCondition(error: unknown): TtsFailureCondition {
  const condition = error instanceof SidecarError ? error.condition : ''
  return PERMANENT_TTS_FAILURES.has(condition as TtsFailureCondition) ? condition as TtsFailureCondition : 'tts_failed'
}

const TTS_FAILURE_MESSAGES: Record<TtsFailureCondition, string> = {
  tts_quota_exceeded: 'The speech provider\'s quota is used up',
  tts_auth_failed: 'The speech provider refused its credentials',
  tts_failed: 'Text-to-speech generation failed',
}

/**
 * Log a failed synthesis privately and answer it; a provider's own failure is never disclosed. TAL-3085: a permanent
 * refusal answers 503 with its condition, any other synthesis failure 502 `tts_failed`.
 */
export async function ttsFailure(ctx: RequestContext, error: unknown): Promise<void> {
  ctx.deps.log(`[tts] synthesis failed: ${str((error as Error).message)}`)
  const condition = ttsFailureCondition(error)
  if (error instanceof SidecarError && condition === 'tts_failed') {
    // The sidecar names the refused engine: unknown, or not the profile's configured `tts.provider`.
    if (error.code === RPC_ERROR_CODES.invalidParams) {
      await ctx.json({ error: error.message }, { status: 400 }); return
    }
    if (error.condition !== 'tts_failed') {
      await ctx.json({ error: 'Speech synthesis is unavailable on this server', condition: error.condition }, { status: 503 }); return
    }
  }
  const body: TtsFailure = { error: TTS_FAILURE_MESSAGES[condition], condition }
  await ctx.json(body, { status: condition === 'tts_failed' ? 502 : 503 })
}

/** Public sink: always 204, rate limited per client, payload logged. */
export async function handleCspReport(ctx: RequestContext): Promise<void> {
  const peer = ctx.peer || 'unknown'
  if (ctx.deps.cspLimiter.limited(peer, () => { ctx.deps.log(`[csp-report] dropped reports from ${peer}: rate limit exceeded`) })) {
    await ctx.send({ status: 204, body: '' })
    return
  }
  let payload: unknown
  try {
    const raw = await ctx.readRawBody(CSP_MAX_BODY)
    payload = raw.length ? JSON.parse(raw.toString('utf8')) : {}
  } catch (error) {
    payload = error instanceof Error && /too large/i.test(error.message) ? { discarded: 'body_too_large' } : { invalid: true }
  }
  ctx.deps.log(`[csp-report] from ${peer}: ${JSON.stringify(payload).slice(0, 4096)}`)
  await ctx.send({ status: 204, body: '' })
}
