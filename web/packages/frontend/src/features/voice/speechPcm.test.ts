/** TAL-3141: Talk mode's PCM reply, from the speech response through the `pcm-player` worklet. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { configureClient, resetClientForTests, type TransportRequest } from '../../api/client'
import { playPcmSpeech } from './speechPcm'
import type { SpeechPlaybackEvent } from './talk'

class WorkletProcessorStub {
  readonly port = { onmessage: null as ((event: { data: unknown }) => void) | null, postMessage: vi.fn() }
}
type Processor = WorkletProcessorStub & { process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean }
let PlayerProcessor: new (options: { processorOptions: { sampleRate: number } }) => Processor

/** The main thread's player node: what it was posted, and `say` for what the processor answers. */
class FakePlayer {
  static last: FakePlayer | undefined
  readonly posted: (Float32Array | string)[] = []
  readonly port = { onmessage: null as ((event: { data: string }) => void) | null, postMessage: (message: Float32Array | string) => { this.posted.push(message) } }
  connect = vi.fn()
  disconnect = vi.fn()
  constructor(_audio: unknown, readonly name: string, readonly options: { processorOptions: { sampleRate: number } }) { FakePlayer.last = this }
  say(message: string) { this.port.onmessage?.({ data: message }) }
  samples() { return this.posted.filter((message) => typeof message !== 'string').map((samples) => Array.from(samples)) }
}

/** A speech response whose body the test writes and ends. */
function speechResponse(headers: Record<string, string>, status = 200) {
  let body!: ReadableStreamDefaultController<Uint8Array>
  const cancelled = vi.fn()
  const stream = new ReadableStream<Uint8Array>({ start: (controller) => { body = controller }, cancel: cancelled })
  return { response: new Response(status === 204 ? null : stream, { status, headers }), write: (...bytes: number[]) => { body.enqueue(Uint8Array.from(bytes)) }, end: () => { body.close() }, cut: () => { body.error(new TypeError('network error')) }, cancelled }
}
const PCM = { 'Content-Type': 'audio/pcm', 'X-Audio-Sample-Rate': '24000', 'X-Audio-Channels': '1' }

describe('PCM speech playback (TAL-3141)', () => {
  const requests: TransportRequest[] = []
  let answer: Response
  const audio = { audioWorklet: { addModule: vi.fn(() => Promise.resolve()) }, destination: {} } as unknown as AudioContext
  const url = new URL('http://talaria.test/api/sessions/s1/speech?turn=t1&format=pcm')

  beforeEach(() => {
    resetClientForTests()
    requests.length = 0
    FakePlayer.last = undefined
    configureClient({ transport: (req) => { requests.push(req); return Promise.resolve(answer) } })
    vi.stubGlobal('AudioWorkletNode', FakePlayer)
  })
  afterEach(() => { vi.unstubAllGlobals() })

  function play(signal = new AbortController().signal) {
    const events: SpeechPlaybackEvent[] = []
    const routed: (AudioNode | null)[] = []
    const played = playPcmSpeech(audio, url, signal, (event) => events.push(event), (node) => routed.push(node))
    return { played, events, routed }
  }

  it('plays samples as they arrive, a sample split across chunks included, metered until the player drains', async () => {
    const reply = speechResponse(PCM)
    answer = reply.response
    const { played, events, routed } = play()
    await vi.waitFor(() => { expect(FakePlayer.last).toBeDefined() })
    const player = FakePlayer.last!
    expect([requests[0]?.url.href, player.name, player.options.processorOptions.sampleRate]).toEqual([url.href, 'pcm-player', 24000])
    expect(routed).toEqual([player])
    reply.write(0x00, 0x40, 0xff)
    await vi.waitFor(() => { expect(player.samples()).toEqual([[0.5]]) })
    player.say('playing')
    reply.write(0x7f, 0x00, 0x80)
    reply.end()
    await vi.waitFor(() => { expect(player.posted.at(-1)).toBe('end') })
    expect(player.samples()).toEqual([[0.5], [32767 / 32768, -1]])
    player.say('waiting')
    player.say('playing')
    player.say('drained')
    await expect(played).resolves.toBe(true)
    expect(events).toEqual(['ready', 'playing', 'waiting', 'playing'])
    expect(routed).toEqual([player, null])
    expect(player.disconnect).toHaveBeenCalled()
  })

  it.each([
    ['an MP3 answer plays nothing and hands the reply back to <audio>', { 'Content-Type': 'audio/mpeg' }, 200, false],
    ['nothing to speak settles at once', {}, 204, true],
  ])('%s', async (_case, headers, status, played) => {
    answer = speechResponse(headers, status).response
    await expect(play().played).resolves.toBe(played)
    expect(FakePlayer.last).toBeUndefined()
  })

  it('a refused request rejects, as the <audio> element does', async () => {
    answer = new Response(JSON.stringify({ error: 'failed', condition: 'tts_failed' }), { status: 502, headers: { 'Content-Type': 'application/json' } })
    await expect(play().played).rejects.toMatchObject({ status: 502 })
  })

  it('Stop ends playback at once and cancels the response', async () => {
    const reply = speechResponse(PCM)
    answer = reply.response
    const stop = new AbortController()
    const { played, routed } = play(stop.signal)
    await vi.waitFor(() => { expect(FakePlayer.last).toBeDefined() })
    reply.write(0x00, 0x40)
    stop.abort()
    await expect(played).resolves.toBe(true)
    expect(reply.cancelled).toHaveBeenCalled()
    expect(FakePlayer.last!.posted.filter((message) => typeof message === 'string')).toEqual(['stop'])
    expect(routed.at(-1)).toBeNull()
  })

  it('a reply cut off mid-stream plays what arrived, then rejects', async () => {
    const reply = speechResponse(PCM)
    answer = reply.response
    const { played } = play()
    await vi.waitFor(() => { expect(FakePlayer.last).toBeDefined() })
    const player = FakePlayer.last!
    reply.write(0x00, 0x40)
    reply.cut()
    await vi.waitFor(() => { expect(player.posted).toEqual([Float32Array.of(0.5), 'end']) })
    player.say('drained')
    await expect(played).rejects.toThrow('network error')
  })
})

describe('pcm-player worklet (TAL-3141)', () => {
  beforeAll(async () => {
    // Execute the real processor. Only the worklet globals are simulated.
    vi.stubGlobal('AudioWorkletProcessor', WorkletProcessorStub)
    vi.stubGlobal('registerProcessor', (_name: string, processor: typeof PlayerProcessor) => { PlayerProcessor = processor })
    await import('./pcmPlayer.worklet')
    vi.unstubAllGlobals()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  /** A player at `rate` Hz in a context at `contextRate` Hz, and `render(frames)` for its next output. */
  function player(rate: number, contextRate: number) {
    vi.stubGlobal('sampleRate', contextRate)
    const processor = new PlayerProcessor({ processorOptions: { sampleRate: rate } })
    const send = (data: Float32Array | 'end' | 'stop') => { processor.port.onmessage?.({ data }) }
    const render = (frames: number) => {
      const output = new Float32Array(frames)
      const running = processor.process([], [[output]])
      return { output: Array.from(output), running }
    }
    return { send, render, said: () => processor.port.postMessage.mock.calls.map(([message]) => message as unknown) }
  }

  it('plays 24 kHz at the context rate, says when it plays, starves and drains', () => {
    const { send, render, said } = player(24000, 48000)
    send(Float32Array.of(0, 1))
    expect(render(4)).toEqual({ output: [0, 0.5, 0, 0], running: true })
    expect(said()).toEqual(['playing', 'waiting'])
    send(Float32Array.of(0.5))
    send('end')
    expect(render(6)).toEqual({ output: [1, 0.75, 0.5, 0.5, 0, 0], running: false })
    expect(said()).toEqual(['playing', 'waiting', 'playing', 'drained'])
  })

  it('stops at once on stop, samples still queued', () => {
    const { send, render, said } = player(24000, 24000)
    send(Float32Array.of(0.5, 0.5, 0.5))
    send('stop')
    expect(render(2)).toEqual({ output: [0, 0], running: false })
    expect(said()).toEqual([])
  })

  it('keeps every sample in order when a reply arrives faster than it plays', () => {
    const { send, render } = player(24000, 24000)
    const ramp = (from: number, count: number) => Float32Array.from({ length: count }, (_, i) => (from + i) / 2 ** 17)
    send(ramp(0, 60_000))
    expect(render(50_000).output).toEqual(Array.from(ramp(0, 50_000)))
    // 70,000 samples wait: more than the first ring holds, wrapped around its end.
    send(ramp(60_000, 60_000))
    send('end')
    expect(render(70_000)).toEqual({ output: Array.from(ramp(50_000, 70_000)), running: false })
  })
})
