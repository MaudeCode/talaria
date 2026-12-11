/**
 * TAL-3141: Talk mode's reply as raw PCM. A `format=pcm` speech request answered `audio/pcm` streams straight into a
 * `pcm-player` worklet, so playback starts on the first chunk, without `<audio>` buffering or MP3 frames; an MP3 answer
 * goes back to the caller's `<audio>` element.
 */
import pcmPlayerUrl from './pcmPlayer.worklet.ts?worker&url'
import { contractFetch } from '../../api/client'
import type { SpeechPlaybackEvent } from './talk'

/** 16-bit signed little-endian bytes to float samples; a chunk that ends inside a sample finishes it with the next. */
class Pcm16Decoder {
  private carry: number | null = null

  decode(bytes: Uint8Array): Float32Array<ArrayBuffer> {
    const samples = new Float32Array((bytes.length + (this.carry === null ? 0 : 1)) >> 1)
    let at = 0
    let offset = 0
    if (this.carry !== null && bytes.length) {
      samples[at++] = sample(this.carry, bytes[0] ?? 0)
      this.carry = null
      offset = 1
    }
    for (; offset + 1 < bytes.length; offset += 2) samples[at++] = sample(bytes[offset] ?? 0, bytes[offset + 1] ?? 0)
    if (offset < bytes.length) this.carry = bytes[offset] ?? 0
    return samples
  }
}

function sample(low: number, high: number): number {
  return (((high << 8) | low) << 16 >> 16) / 32768
}

const loaded = new WeakMap<AudioContext, Promise<void>>()

/** The player's module, added once per context. */
function loadPlayer(audio: AudioContext): Promise<void> {
  let module = loaded.get(audio)
  if (!module) loaded.set(audio, module = audio.audioWorklet.addModule(pcmPlayerUrl))
  return module
}

/**
 * Plays the `format=pcm` speech request `url` through a new `pcm-player` node, which `route` meters while it plays (and
 * hears `null` after). Resolves true once the reply has played, there was nothing to speak, or `signal` stopped it; false,
 * having played nothing, when the server answered MP3 or the player cannot load. A body cut off mid-reply plays what
 * arrived, then rejects, as does a refused request.
 */
export async function playPcmSpeech(audio: AudioContext, url: URL, signal: AbortSignal, onActivity: (event: SpeechPlaybackEvent) => void, route: (node: AudioNode | null) => void): Promise<boolean> {
  try { await loadPlayer(audio) } catch { return false }
  let response: Response
  try {
    response = await contractFetch(new Request(url, { signal }), false)
  } catch (error) {
    if (signal.aborted) return true
    throw error
  }
  const sampleRate = Number(response.headers.get('X-Audio-Sample-Rate'))
  const pcm = (response.headers.get('Content-Type') ?? '').startsWith('audio/pcm') && response.headers.get('X-Audio-Channels') === '1' && sampleRate > 0
  if (signal.aborted || response.status === 204 || !pcm) {
    void response.body?.cancel().catch(() => undefined)
    return signal.aborted || response.status === 204
  }
  const node = new AudioWorkletNode(audio, 'pcm-player', { outputChannelCount: [1], processorOptions: { sampleRate } })
  const reader = response.body?.getReader()
  const stop = (): void => { void reader?.cancel().catch(() => undefined) }
  let ended!: () => void
  const finished = new Promise<void>((resolve) => { ended = resolve })
  signal.addEventListener('abort', () => { stop(); ended() }, { once: true })
  let started = false
  node.port.onmessage = (event: MessageEvent<string>) => {
    if (event.data === 'drained') ended()
    if (event.data === 'waiting') onActivity('waiting')
    if (event.data !== 'playing') return
    if (!started) { started = true; onActivity('ready') }
    onActivity('playing')
  }
  node.connect(audio.destination)
  route(node)
  try {
    const decoder = new Pcm16Decoder()
    let failure: unknown = null
    try {
      for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader?.read()) {
        const samples = decoder.decode(chunk.value)
        if (samples.length) node.port.postMessage(samples, [samples.buffer])
      }
    } catch (error) {
      failure = error
    }
    if (signal.aborted) return true
    node.port.postMessage('end')
    await finished
    if (failure !== null && !signal.aborted) throw failure instanceof Error ? failure : new Error('the speech stream was cut off')
    return true
  } finally {
    node.port.onmessage = null
    node.port.postMessage('stop')
    node.disconnect()
    route(null)
  }
}
