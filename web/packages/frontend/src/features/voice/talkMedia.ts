/**
 * TAL-2855: the browser side of Talk mode: the microphone and its level, recognition, the reply's `<audio>` element and
 * its level, the thinking tone, the browser voice and the screen wake lock. `TalkSession` (talk.ts) drives it. TAL-3141:
 * a reply the server streams as PCM plays through an audio worklet instead of the `<audio>` element.
 */
import { resolveApiUrl } from '../../api/client'
import { synthesizeSpeech, warmTranscribe } from '../../api/endpoints'
import { browserUtterance, speechRate, spokenText } from './tts'
import { classifyDictationError, createRecognition, type DictationErrorKind } from './dictation'
import { dictateLive, liveDictationErrorKind, openMicrophone, openPcmTap, type PcmCapture, type PcmTap } from './liveDictation'
import { playPcmSpeech } from './speechPcm'
import { VOICED, type BargeInMic, type SpeechPlaybackEvent, type TalkDeps } from './talk'

export interface TalkMediaOptions {
  /** Live dictation over the server stream; browser recognition otherwise. */
  live: boolean
  warm: boolean
  lang: string
  /** `talk.end_of_speech_ms`: the silence that ends a turn when the dictation stream is lost and no words arrive. */
  endOfSpeechMs: number
  /** TAL-3141: `talk.speech_format` is `pcm`: the reply is asked for as raw PCM, which a worklet plays as it arrives. */
  pcm: boolean
  /** The spoken notice for a waiting approval or clarification, in the interface language. */
  notice: string
  /** The microphone track ended or the browser suspended audio. */
  onLost: () => void
  /** A recognition error the composer shows as it does for dictation. */
  onError: (kind: DictationErrorKind, detail: string) => void
}

export type TalkMedia = Omit<TalkDeps, 'send' | 'timer' | 'stopTurn' | 'now' | 'voiceNotice'>

/** How much of the barge-in microphone's PCM is kept for the next turn's pre-roll. */
const PREROLL_KEEP_MS = 1000
/** Pre-roll from this long before the interrupting input crossed the threshold, so its first sound is kept. */
const PREROLL_LEAD_MS = 100
/** How often a lost stream's silence watch reads the microphone, so the turn ends within this of the pause (TAL-3138). */
const SILENCE_TICK_MS = 25
/** The recording fallback's pre-roll restarts while the room is quiet once it is this old, as the Agent's desktop does. */
const RECORDING_RESTART_MS = 5000

/** An analyser's loudness, 0–1. */
function loudness(analyser: AnalyserNode, samples: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(samples)
  let sum = 0
  for (const sample of samples) { const v = (sample - 128) / 128; sum += v * v }
  return Math.min(1, Math.sqrt(sum / samples.length) * 4)
}

interface WakeLockSentinel { release: () => Promise<void> }
type WakeLockNavigator = Navigator & { wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinel> } }

/** Created on the Talk button's press: the audio context and the `<audio>` element start inside that gesture. */
export function createTalkMedia(options: TalkMediaOptions): TalkMedia {
  const AudioCtor = typeof AudioContext === 'undefined' ? null : AudioContext
  const audio = AudioCtor ? new AudioCtor() : null
  void audio?.resume().catch(() => undefined)
  const element = new Audio()
  element.preload = 'auto'
  const checkinElement = new Audio()
  const analyser = audio?.createAnalyser() ?? null
  if (analyser) analyser.fftSize = 512
  const samples = analyser ? new Uint8Array(analyser.fftSize) : null
  const connectPlayback = (media: HTMLAudioElement): MediaElementAudioSourceNode | null => {
    if (!audio || !analyser) return null
    try {
      const source = audio.createMediaElementSource(media)
      source.connect(audio.destination)
      return source
    } catch { return null }
  }
  const elementSource = connectPlayback(element)
  const checkinSource = connectPlayback(checkinElement)
  let microphone: MediaStream | null = null
  let micSource: MediaStreamAudioSourceNode | null = null
  let metering: 'mic' | 'reply' | 'checkin' | null = null
  /** TAL-3141: the PCM reply's player while it plays, metered as the reply. */
  let pcmNode: AudioNode | null = null
  let released = false

  const meter = (next: typeof metering) => {
    if (!analyser || metering === next) return
    micSource?.disconnect()
    try { elementSource?.disconnect(analyser) } catch { /* not connected */ }
    try { checkinSource?.disconnect(analyser) } catch { /* not connected */ }
    try { pcmNode?.disconnect(analyser) } catch { /* not connected */ }
    metering = next
    if (next === 'mic' && micSource) micSource.connect(analyser)
    if (next === 'reply') { elementSource?.connect(analyser); pcmNode?.connect(analyser) }
    if (next === 'checkin') checkinSource?.connect(analyser)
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
  const adoptMicrophone = (stream: MediaStream) => {
    microphone = stream
    for (const track of stream.getTracks()) track.onended = lost
    if (audio) { micSource = audio.createMediaStreamSource(stream); meter('mic') }
  }
  /** `abandoned`: the listen that asked for it ended meanwhile, so a late stream is stopped, never kept. */
  const openMeteredMicrophone = async (abandoned: () => boolean): Promise<MediaStream> => {
    const stream = await openMicrophone()
    if (released || abandoned()) { for (const track of stream.getTracks()) track.stop(); throw new DOMException('Talk mode ended', 'AbortError') }
    adoptMicrophone(stream)
    return stream
  }

  /** After an interruption (a call) the context stays suspended until it is resumed; listening and playing resume it. */
  const wake = () => { if (audio?.state !== 'running') void audio?.resume().catch(() => undefined) }

  /** The metered source's loudness, 0–1. */
  const level = () => analyser && samples && metering ? loudness(analyser, samples) : 0

  /**
   * TAL-2856: the microphone while a reply is prepared and played, with its own level. With live dictation its PCM tap
   * runs too, keeping the last second, so the turn that interrupts the reply starts with its first words.
   */
  let bargeMic: BargeInMic | null = null
  const bargeInMic = (): BargeInMic => {
    bargeMic?.close()
    const meterNode = audio?.createAnalyser() ?? null
    if (meterNode) meterNode.fftSize = 512
    const readings = meterNode ? new Uint8Array(meterNode.fftSize) : null
    let stream: MediaStream | null = null
    let source: MediaStreamAudioSourceNode | null = null
    let capture: PcmTap | null = null
    // The recording that the next turn's fallback uploads, begun before the interruption so it holds its first words.
    let recorder: MediaRecorder | null = null
    let recordingSince = 0
    const record = (opened: MediaStream) => {
      if (recorder?.state === 'recording') recorder.stop()
      recorder = typeof MediaRecorder === 'undefined' ? null : new MediaRecorder(opened)
      recorder?.start()
      recordingSince = performance.now()
    }
    let blocks: { at: number; samples: Float32Array }[] = []
    let closed = false
    const detach = () => {
      closed = true
      source?.disconnect()
      source = null
      if (bargeMic === mic) bargeMic = null
    }
    const startTap = (opened: MediaStream) => {
      void openPcmTap(opened).then((graph) => {
        if (closed) { void graph.audio.close(); return }
        capture = graph
        graph.tap.port.onmessage = (event: MessageEvent<Float32Array | 'flushed'>) => {
          if (event.data === 'flushed') return
          const at = performance.now()
          blocks.push({ at, samples: event.data })
          while (blocks[0] && blocks[0].at < at - PREROLL_KEEP_MS) blocks.shift()
        }
        graph.source.connect(graph.tap)
        graph.tap.connect(graph.audio.destination)
      }, () => undefined)
    }
    const mic: BargeInMic = {
      level: () => {
        if (!stream || !meterNode || !readings) return null
        const heard = loudness(meterNode, readings)
        if (recorder && heard < VOICED && performance.now() - recordingSince >= RECORDING_RESTART_MS) record(stream)
        return heard
      },
      take: (since) => {
        const taken = stream
        const graph = capture
        const recording = recorder
        recorder = null
        detach()
        if (!taken) { void graph?.audio.close(); return { stream: new MediaStream(), capture: null, discard: () => undefined } }
        // Blocks are stamped as they arrive, at their end: keep each one that ends after the input began.
        const preroll = () => blocks.filter((block) => block.at >= since - PREROLL_LEAD_MS).map((block) => block.samples)
        return {
          stream: taken,
          capture: graph ? { ...graph, preroll, recorder: recording } : null,
          discard: () => { if (recording?.state === 'recording') recording.stop(); void graph?.audio.close(); for (const track of taken.getTracks()) track.stop() },
        }
      },
      close: () => {
        detach()
        blocks = []
        void capture?.audio.close()
        capture = null
        if (recorder?.state === 'recording') recorder.stop()
        recorder = null
        for (const track of stream?.getTracks() ?? []) { track.onended = null; track.stop() }
        stream = null
      },
    }
    bargeMic = mic
    void openMicrophone(true).then((opened) => {
      if (closed || released) { for (const track of opened.getTracks()) track.stop(); return }
      stream = opened
      for (const track of opened.getTracks()) track.onended = lost
      if (audio && meterNode) { source = audio.createMediaStreamSource(opened); source.connect(meterNode) }
      if (options.live) { record(opened); startTap(opened) }
    }, () => undefined)
    return mic
  }

  const listen: TalkDeps['listen'] = (onText, onEnd, handoff) => {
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
        }, SILENCE_TICK_MS)
      }
      const dictate = (stream: MediaStream, capture?: PcmCapture) => {
        handle = dictateLive((text, endOfSpeechMs) => { heard = text; if (!over) onText(text, endOfSpeechMs) }, (error) => {
          if (!error) { finish(heard); return }
          failWith(liveDictationErrorKind(error), error instanceof Error ? error.message : '')
        }, stream, endOnSilence, capture)
      }
      if (handoff) { adoptMicrophone(handoff.stream); dictate(handoff.stream, handoff.capture ?? undefined) } else {
        void openMeteredMicrophone(() => cancelled || over).then((stream) => dictate(stream),
          (error: unknown) => { if (!cancelled && !over) failWith(liveDictationErrorKind(error), error instanceof Error ? error.message : '') })
      }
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
    if (handoff) { handoff.capture?.audio.close().catch(() => undefined); adoptMicrophone(handoff.stream) } else void openMeteredMicrophone(() => over).catch(() => undefined)
    recognition.start()
    return {
      stop: () => recognition.stop(),
      cancel: () => { over = true; recognition.onresult = null; recognition.onerror = null; recognition.onend = null; recognition.stop(); closeMicrophone() },
    }
  }

  const playing = new Map<HTMLAudioElement, () => void>()
  /** A short clip uses its own element, so cancelling it cannot close the live reply. */
  const play = (media: HTMLAudioElement, src: string, activity?: (event: SpeechPlaybackEvent) => void, signal?: AbortSignal): Promise<void> => new Promise<void>((resolve, reject) => {
    if (released) { reject(new Error('Talk mode ended')); return }
    if (signal?.aborted) { resolve(); return }
    playing.get(media)?.()
    wake()
    const slot = media === element ? 'reply' : 'checkin'
    const clear = () => {
      media.onended = media.onerror = media.oncanplay = media.onplaying = media.onwaiting = null
      signal?.removeEventListener('abort', stop)
      playing.delete(media)
      if (metering === slot) meter(null)
    }
    const stop = () => {
      clear()
      media.pause()
      media.removeAttribute('src')
      media.load()
      resolve()
    }
    playing.set(media, stop)
    signal?.addEventListener('abort', stop, { once: true })
    media.onended = () => { clear(); resolve() }
    media.onerror = () => { clear(); reject(new Error('playback failed')) }
    const replyReady = (event: 'ready' | 'playing') => {
      activity?.(event)
      if (media === element) media.muted = false
    }
    media.oncanplay = () => { replyReady('ready') }
    media.onplaying = () => { replyReady('playing'); meter(slot) }
    media.onwaiting = () => { activity?.('waiting') }
    media.src = src
    void media.play().catch((error: unknown) => { if (playing.get(media) === stop) { clear(); reject(error instanceof Error ? error : new Error(String(error))) } })
  })
  /** TAL-3141: the reply's PCM stream, in the reply element's `playing` slot so a newer reply or `stopAudio` stops it. */
  const playPcm = (url: URL, activity?: (event: SpeechPlaybackEvent) => void): Promise<boolean> => {
    if (released || !audio) return Promise.reject(new Error('Talk mode ended'))
    playing.get(element)?.()
    wake()
    const controller = new AbortController()
    const stop = () => { controller.abort() }
    playing.set(element, stop)
    // A stopped reply's cleanup may land after a newer one's player is metered: it clears only its own.
    let mine: AudioNode | null = null
    const route = (node: AudioNode | null) => {
      if (node) { mine = pcmNode = node; return }
      if (pcmNode !== mine) return
      if (metering === 'reply') meter(null)
      pcmNode = null
    }
    return playPcmSpeech(audio, url, controller.signal, (event) => { activity?.(event); if (event === 'playing') meter('reply') }, route)
      .finally(() => { if (playing.get(element) === stop) playing.delete(element) })
  }
  let noticeClip: HTMLAudioElement | null = null
  /** Counts `stopAudio` calls: speech prepared before one is dropped, not played. */
  let stops = 0
  const stopAudio = () => {
    stops += 1
    noticeClip?.pause()
    noticeClip = null
    for (const stop of playing.values()) stop()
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
  const say = (text: string, signal?: AbortSignal) => new Promise<void>((resolve) => {
    if (released || signal?.aborted || !('speechSynthesis' in window) || !text.trim()) { resolve(); return }
    const utterance = browserUtterance(text)
    const done = () => { signal?.removeEventListener('abort', cancel); resolve() }
    const cancel = () => { window.speechSynthesis.cancel(); done() }
    signal?.addEventListener('abort', cancel, { once: true })
    utterance.onend = utterance.onerror = done
    window.speechSynthesis.speak(utterance)
  })

  const speak = async (utter: () => Promise<void>, checkin?: AbortSignal): Promise<void> => {
    if (!checkin) return utter()
    // Reply bytes may reach the player before its canplay handler runs. Keep the reply quiet until that handler stops the clip.
    element.muted = true
    try { await utter() } finally { element.muted = false }
  }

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
    playStream: async (sessionId, turnId, onActivity) => {
      const url = resolveApiUrl(`api/sessions/${encodeURIComponent(sessionId)}/speech`)
      if (turnId) url.searchParams.set('turn', turnId)
      if (options.pcm && audio?.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        const pcm = new URL(url)
        pcm.searchParams.set('format', 'pcm')
        // An MP3 answer (the websocket failed before its audio, or the voice changed) is asked for again by `<audio>`.
        if (await playPcm(pcm, onActivity)) return
      }
      return play(element, url.href, onActivity)
    },
    playTts: async (text, ready, checkin) => {
      const stop = stops
      const blob = await synthesizeSpeech(await spoken(text), speechRate(), checkin)
      if (released || checkin?.aborted || stop !== stops || ready?.() === false) return
      const url = URL.createObjectURL(blob)
      try { await speak(() => play(checkin ? checkinElement : element, url, undefined, checkin), checkin) }
      finally { URL.revokeObjectURL(url) }
    },
    speakBrowser: async (text, ready, checkin) => {
      const stop = stops
      const words = await spoken(text)
      if (!checkin?.aborted && stop === stops && ready?.() !== false) await speak(() => say(words, checkin), checkin)
    },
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
      bargeMic?.close()
      setWakeLock(false)
      if (audio) audio.onstatechange = null
      void audio?.close().catch(() => undefined)
    },
    level,
    bargeInMic,
  }
}
