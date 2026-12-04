/**
 * TAL-2855: the browser side of Talk mode: the microphone and its level, recognition, the reply's `<audio>` element and
 * its level, the thinking tone, the browser voice and the screen wake lock. `TalkSession` (talk.ts) drives it.
 */
import { resolveApiUrl } from '../../api/client'
import { synthesizeSpeech, warmTranscribe } from '../../api/endpoints'
import { browserUtterance, speechRate, spokenText } from './tts'
import { classifyDictationError, createRecognition, type DictationErrorKind } from './dictation'
import { dictateLive, liveDictationErrorKind, openMicrophone } from './liveDictation'
import { VOICED, type TalkDeps } from './talk'

export interface TalkMediaOptions {
  /** Live dictation over the server stream; browser recognition otherwise. */
  live: boolean
  warm: boolean
  lang: string
  /** `talk.end_of_speech_ms`: the silence that ends a turn when the dictation stream is lost and no words arrive. */
  endOfSpeechMs: number
  /** The spoken notice for a waiting approval or clarification, in the interface language. */
  notice: string
  /** The microphone track ended or the browser suspended audio. */
  onLost: () => void
  /** A recognition error the composer shows as it does for dictation. */
  onError: (kind: DictationErrorKind, detail: string) => void
}

export type TalkMedia = Omit<TalkDeps, 'send' | 'timer'>

interface WakeLockSentinel { release: () => Promise<void> }
type WakeLockNavigator = Navigator & { wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinel> } }

/** Created on the Talk button's press: the audio context and the `<audio>` element start inside that gesture. */
export function createTalkMedia(options: TalkMediaOptions): TalkMedia {
  const AudioCtor = typeof AudioContext === 'undefined' ? null : AudioContext
  const audio = AudioCtor ? new AudioCtor() : null
  void audio?.resume().catch(() => undefined)
  const element = new Audio()
  element.preload = 'auto'
  const analyser = audio?.createAnalyser() ?? null
  if (analyser) analyser.fftSize = 512
  const samples = analyser ? new Uint8Array(analyser.fftSize) : null
  let elementSource: MediaElementAudioSourceNode | null = null
  try {
    if (audio && analyser) {
      elementSource = audio.createMediaElementSource(element)
      elementSource.connect(audio.destination)
    }
  } catch { elementSource = null }
  let microphone: MediaStream | null = null
  let micSource: MediaStreamAudioSourceNode | null = null
  let metering: 'mic' | 'reply' | null = null
  let released = false
  let objectUrl: string | null = null

  const meter = (next: 'mic' | 'reply' | null) => {
    if (!analyser || metering === next) return
    micSource?.disconnect()
    try { elementSource?.disconnect(analyser) } catch { /* not connected */ }
    metering = next
    if (next === 'mic' && micSource) micSource.connect(analyser)
    if (next === 'reply') elementSource?.connect(analyser)
  }
  const lost = () => { if (!released) options.onLost() }
  if (audio) audio.onstatechange = () => { if ((audio.state as string) === 'interrupted' || audio.state === 'suspended') lost() }

  const closeMicrophone = () => {
    if (metering === 'mic') meter(null)
    micSource?.disconnect()
    micSource = null
    for (const track of microphone?.getTracks() ?? []) { track.onended = null; track.stop() }
    microphone = null
  }
  /** `abandoned`: the listen that asked for it ended meanwhile, so a late stream is stopped, never kept. */
  const openMeteredMicrophone = async (abandoned: () => boolean): Promise<MediaStream> => {
    const stream = await openMicrophone()
    if (released || abandoned()) { for (const track of stream.getTracks()) track.stop(); throw new DOMException('Talk mode ended', 'AbortError') }
    microphone = stream
    for (const track of stream.getTracks()) track.onended = lost
    if (audio) { micSource = audio.createMediaStreamSource(stream); meter('mic') }
    return stream
  }

  /** After an interruption (a call) the context stays suspended until it is resumed; listening and playing resume it. */
  const wake = () => { if (audio?.state !== 'running') void audio?.resume().catch(() => undefined) }

  /** The metered source's loudness, 0–1. */
  const level = () => {
    if (!analyser || !samples || !metering) return 0
    analyser.getByteTimeDomainData(samples)
    let sum = 0
    for (const sample of samples) { const v = (sample - 128) / 128; sum += v * v }
    return Math.min(1, Math.sqrt(sum / samples.length) * 4)
  }

  const listen: TalkDeps['listen'] = (onText, onEnd) => {
    wake()
    let heard = ''
    let over = false
    const finish = (text: string, failed?: boolean) => { if (over) return; over = true; closeMicrophone(); onEnd(text, failed) }
    const failWith = (kind: DictationErrorKind, detail: string) => {
      if (kind === 'no_speech') { finish(''); return }
      options.onError(kind, detail)
      finish('', true)
    }
    if (options.live) {
      let handle: ReturnType<typeof dictateLive> | null = null
      let cancelled = false
      // A stream lost before any words leaves only the recording: the microphone's own silence then ends the turn.
      const endOnSilence = () => {
        if (heard) return
        let voiced = false
        let quiet = Date.now()
        const watch = setInterval(() => {
          if (over) { clearInterval(watch); return }
          if (level() > VOICED) { voiced = true; quiet = Date.now() } else if (voiced && Date.now() - quiet >= options.endOfSpeechMs) { clearInterval(watch); handle?.stop() }
        }, 100)
      }
      void openMeteredMicrophone(() => cancelled || over).then((stream) => {
        handle = dictateLive((text) => { heard = text; if (!over) onText(text) }, (error) => {
          if (!error) { finish(heard); return }
          failWith(liveDictationErrorKind(error), error instanceof Error ? error.message : '')
        }, stream, endOnSilence)
      }, (error: unknown) => { if (!cancelled && !over) failWith(liveDictationErrorKind(error), error instanceof Error ? error.message : '') })
      return {
        stop: () => { if (handle) handle.stop(); else finish(heard) },
        cancel: () => { cancelled = true; over = true; handle?.cancel(); closeMicrophone() },
      }
    }
    const recognition = createRecognition(options.lang)
    if (!recognition) { queueMicrotask(() => failWith('other', '')); return { stop: () => undefined, cancel: () => { over = true } } }
    recognition.continuous = true
    recognition.onresult = (event) => {
      let text = ''
      for (const result of Array.from(event.results)) text += result[0]?.transcript ?? ''
      heard = text
      if (!over) onText(text)
    }
    recognition.onerror = (event) => { if (event.error !== 'aborted') failWith(classifyDictationError(event.error), event.error) }
    recognition.onend = () => finish(heard)
    // The meter has its own stream; the recognizer opens the microphone itself.
    void openMeteredMicrophone(() => over).catch(() => undefined)
    recognition.start()
    return {
      stop: () => recognition.stop(),
      cancel: () => { over = true; recognition.onresult = null; recognition.onerror = null; recognition.onend = null; recognition.stop(); closeMicrophone() },
    }
  }

  /** Plays `src` through the one element; settles when it ends, rejects when it cannot play. */
  const play = (src: string): Promise<void> => new Promise<void>((resolve, reject) => {
    if (released) { reject(new Error('Talk mode ended')); return }
    wake()
    element.onended = () => { element.onended = element.onerror = null; meter(null); resolve() }
    element.onerror = () => { element.onended = element.onerror = null; meter(null); reject(new Error('playback failed')) }
    element.src = src
    meter('reply')
    element.play().catch((error: unknown) => { element.onended = element.onerror = null; meter(null); reject(error instanceof Error ? error : new Error(String(error))) })
  })
  const revoke = () => { if (objectUrl) URL.revokeObjectURL(objectUrl); objectUrl = null }
  let noticeClip: HTMLAudioElement | null = null
  const stopAudio = () => {
    noticeClip?.pause()
    noticeClip = null
    element.onended = element.onerror = null
    element.pause()
    element.removeAttribute('src')
    element.load()
    revoke()
    meter(null)
    if ('speechSynthesis' in window) window.speechSynthesis.cancel()
  }

  // The fallbacks speak the server's prepared text (`spoken_text`), prepared once per reply.
  let prepared: { text: string; spoken: Promise<string> } | null = null
  const spoken = (text: string) => {
    if (prepared?.text !== text) prepared = { text, spoken: spokenText(text) }
    return prepared.spoken
  }
  /** The browser voice with this device's Speech settings; settles when it ends or cannot speak. */
  const say = (text: string) => new Promise<void>((resolve) => {
    if (released || !('speechSynthesis' in window) || !text.trim()) { resolve(); return }
    const utterance = browserUtterance(text)
    utterance.onend = utterance.onerror = () => resolve()
    window.speechSynthesis.speak(utterance)
  })

  let tone: { stop: () => void } | null = null
  const setTone = (on: boolean) => {
    if (!on) { tone?.stop(); tone = null; return }
    if (tone || !audio || released) return
    // A quiet 440 Hz pulse, one swell every 1.6 s.
    const oscillator = audio.createOscillator()
    const gain = audio.createGain()
    const pulse = audio.createOscillator()
    const depth = audio.createGain()
    oscillator.frequency.value = 440
    gain.gain.value = 0.015
    pulse.frequency.value = 0.625
    depth.gain.value = 0.015
    pulse.connect(depth).connect(gain.gain)
    oscillator.connect(gain).connect(audio.destination)
    oscillator.start()
    pulse.start()
    tone = { stop: () => { oscillator.stop(); pulse.stop(); gain.disconnect() } }
  }

  let lock: WakeLockSentinel | null = null
  let wantLock = false
  let requesting = false
  const acquire = () => {
    const wakeLock = (navigator as WakeLockNavigator).wakeLock
    if (!wantLock || lock || requesting || !wakeLock || document.visibilityState !== 'visible') return
    requesting = true
    void wakeLock.request('screen').then((sentinel) => { requesting = false; if (wantLock) lock = sentinel; else void sentinel.release() }, () => { requesting = false })
  }
  const onVisible = () => { if (document.visibilityState === 'visible') { lock = null; acquire() } }
  const setWakeLock = (on: boolean) => {
    wantLock = on
    if (on) { document.addEventListener('visibilitychange', onVisible); acquire(); return }
    document.removeEventListener('visibilitychange', onVisible)
    void lock?.release().catch(() => undefined)
    lock = null
  }

  return {
    listen,
    playStream: (sessionId) => play(resolveApiUrl(`api/sessions/${encodeURIComponent(sessionId)}/speech`).href),
    playTts: async (text) => {
      const blob = await synthesizeSpeech(await spoken(text), speechRate())
      if (released) return
      revoke()
      objectUrl = URL.createObjectURL(blob)
      await play(objectUrl)
    },
    speakBrowser: async (text) => { await say(await spoken(text)) },
    notice: () => {
      // Beside the reply's element, so a reply still playing is not cut; End and release stop it.
      void synthesizeSpeech(options.notice, speechRate()).then((blob) => {
        if (released) return
        const url = URL.createObjectURL(blob)
        const clip = new Audio(url)
        noticeClip = clip
        const done = () => { URL.revokeObjectURL(url); if (noticeClip === clip) noticeClip = null }
        clip.onended = clip.onerror = done
        return clip.play().catch(() => { done(); return say(options.notice) })
      }, () => say(options.notice))
    },
    stopAudio,
    tone: setTone,
    wakeLock: setWakeLock,
    warm: () => { if (options.warm) void warmTranscribe().catch(() => undefined) },
    release: () => {
      if (released) return
      released = true
      setTone(false)
      stopAudio()
      closeMicrophone()
      setWakeLock(false)
      if (audio) audio.onstatechange = null
      void audio?.close().catch(() => undefined)
    },
    level,
  }
}
