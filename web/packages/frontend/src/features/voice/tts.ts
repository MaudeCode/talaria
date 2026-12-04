/**
 * Text-to-speech: the assistant voice (`POST /api/tts`, the Agent's configured
 * speech provider, TAL-2854), an extension engine when one is registered,
 * otherwise the browser's speechSynthesis. Engine, voice, rate and pitch are
 * device-local preferences on the legacy localStorage keys (Settings > Speech).
 * What is spoken is the server's `spoken_text` (TAL-906), played as is.
 */
import { readPersisted } from '../../lib/persisted'
import { ttsEngine } from '../../extensions/registry'
import { prepareSpeech, synthesizeSpeech } from '../../api/endpoints'
import { claimAutoRead } from './autoReadClaim'

/** TAL-2854: the device engine that plays the profile's own voice through `POST /api/tts`. */
export const ASSISTANT_ENGINE = 'assistant'
export const TTS_PREF = { engine: 'hermes-tts-engine', voice: 'hermes-tts-voice', rate: 'hermes-tts-rate', pitch: 'hermes-tts-pitch' } as const

/** The playing synthesized clip (assistant voice or extension); `release` pauses it and frees its Blob URL once, whichever exit comes first. */
let current: { release: () => void } | null = null
/** Bumped by every stop, so a reply still being prepared never starts after a later stop or speak. */
let generation = 0

/** A Stop or manual read while storage is pending also cancels this automatic attempt. */
export async function claimAutomaticSpeech(identity: string): Promise<boolean> {
  const turn = generation
  return await claimAutoRead(identity) && turn === generation
}

export function stopSpeaking(): void {
  generation += 1
  current?.release()
  if ('speechSynthesis' in window && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) window.speechSynthesis.cancel()
}

/** Plays one synthesized clip unless a later stop or speak came first; `release` pauses it and frees its URL once. */
async function play(audioBuf: BlobPart, turn: number, onEnd?: () => void): Promise<void> {
  if (turn !== generation) return onEnd?.()
  const url = URL.createObjectURL(new Blob([audioBuf]))
  const audio = new Audio(url)
  let released = false
  const playback = { release: () => {
    if (released) return
    released = true
    audio.pause()
    URL.revokeObjectURL(url)
    if (current === playback) current = null
    onEnd?.()
  } }
  current = playback
  audio.onended = audio.onerror = playback.release
  // A Stop or newer read during play() rejects it with AbortError; that is the requested silence, not a failure.
  try { await audio.play() } catch (err) { playback.release(); if (turn === generation) throw err }
}

/**
 * `onEnd` (TAL-2146) runs when this text stops sounding: it finished, a later stop or speak cut it, or nothing played. A rejection
 * may skip it, so a caller also ends on one. `engine` replaces this device's engine for one sample (TAL-2854).
 */
export async function speak(text: string, onEnd?: () => void, engineOverride?: string): Promise<void> {
  stopSpeaking()
  const turn = generation
  const spoken = await spokenText(text)
  if (turn !== generation || !spoken) return onEnd?.()
  const engine = engineOverride ?? readPersisted(TTS_PREF.engine) ?? 'browser'
  const rate = speechRate()
  const pitch = parseFloat(readPersisted(TTS_PREF.pitch) ?? '')
  // TAL-2854: the profile's own voice from the server; it applies the rate, and the Agent owns the voice.
  if (engine === ASSISTANT_ENGINE) return play(await synthesizeSpeech(spoken, rate), turn, onEnd)
  const ext = ttsEngine(engine)
  if (ext) return play(await ext.synthesize(spoken, { voice: readPersisted(TTS_PREF.voice), rate, pitch: Number.isNaN(pitch) ? null : pitch }), turn, onEnd)
  if (!('speechSynthesis' in window)) return onEnd?.()
  const utter = browserUtterance(spoken)
  if (onEnd) utter.onend = utter.onerror = () => { onEnd() }
  window.speechSynthesis.speak(utter)
}

/** What is spoken for `text`: the server's `spoken_text`; a server without `speech.prepare` (a Stable channel switch) or a dropped request speaks it as written. */
export const spokenText = (text: string): Promise<string> => prepareSpeech(text).then((r) => r.spoken_text, () => text.trim().slice(0, 4000))

/** This device's speech rate (Settings > Speech), or null for the voice's own. */
export function speechRate(): number | null {
  const rate = parseFloat(readPersisted(TTS_PREF.rate) ?? '')
  return Number.isNaN(rate) ? null : rate
}

/** `spoken` as the browser voice says it with this device's voice, rate and pitch (Settings > Speech). */
export function browserUtterance(spoken: string): SpeechSynthesisUtterance {
  const utter = new SpeechSynthesisUtterance(spoken)
  const voiceName = readPersisted(TTS_PREF.voice)
  if (voiceName) {
    const v = window.speechSynthesis.getVoices().find((x) => x.name === voiceName || x.voiceURI === voiceName)
    if (v) utter.voice = v
  }
  const rate = speechRate()
  const pitch = parseFloat(readPersisted(TTS_PREF.pitch) ?? '')
  if (rate !== null) utter.rate = rate
  if (!Number.isNaN(pitch)) utter.pitch = pitch
  utter.lang = document.documentElement.lang || 'en-US'
  return utter
}
