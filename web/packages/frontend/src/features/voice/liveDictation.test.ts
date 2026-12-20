import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../../api/endpoints'
import { exchange, FakeAudioContext, FakeRecorder, FakeSocket } from '../../test/dictationFakes'
import { dictateLive, liveDictationErrorKind, toPcm16, type PcmCapture } from './liveDictation'

vi.mock(import('../../api/endpoints'), async (importOriginal) => ({ ...(await importOriginal()), transcribeRecording: vi.fn() }))

const track = { stop: vi.fn() }
const getUserMedia = vi.fn(() => Promise.resolve({ getTracks: () => [track] }))

class FakeTap {
  static last: FakeTap | undefined
  port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    postMessage: (data: unknown) => queueMicrotask(() => this.processor.port.onmessage?.({ data })),
    close: vi.fn(),
  }
  connect = vi.fn()
  disconnect = vi.fn()
  private readonly processor = new PcmProcessor()

  constructor() {
    FakeTap.last = this
    this.processor.port.postMessage = (data) => queueMicrotask(() => this.port.onmessage?.({ data }))
  }

  feed(samples: Float32Array) { this.processor.process([[samples]]) }
}

class WorkletProcessorStub {
  readonly port = { onmessage: null as ((event: { data: unknown }) => void) | null, postMessage: (_data: unknown): void => undefined }
}

let PcmProcessor: new () => WorkletProcessorStub & { process(inputs: Float32Array[][]): boolean }

const flush = () => new Promise((r) => setTimeout(r, 0))

/** Start a dictation and wait until its socket exists (the microphone and worklet resolve first). */
async function start({ connect = true } = {}) {
  const texts: string[] = []
  const timings: (number | undefined)[] = []
  const ends: unknown[] = []
  let lost = 0
  const handle = dictateLive((text, endOfSpeechMs) => { texts.push(text); timings.push(endOfSpeechMs) }, (error) => ends.push(error), undefined, () => { lost += 1 })
  await vi.waitFor(() => { expect(FakeTap.last).toBeDefined() })
  const ws = FakeSocket.last
  if (connect) ws.open()
  return { handle, texts, timings, ends, ws, lost: () => lost }
}

describe('live dictation (TAL-802)', () => {
  beforeAll(async () => {
    // Execute the real processor. Only the worklet globals and message delivery are simulated.
    vi.stubGlobal('AudioWorkletProcessor', WorkletProcessorStub)
    vi.stubGlobal('registerProcessor', (_name: string, processor: typeof PcmProcessor) => { PcmProcessor = processor })
    await import('./pcmTap.worklet')
    vi.unstubAllGlobals()
  })
  beforeEach(() => {
    FakeTap.last = undefined
    FakeSocket.last = undefined as never
    getUserMedia.mockReset().mockResolvedValue({ getTracks: () => [track] })
    vi.mocked(api.transcribeRecording).mockReset().mockResolvedValue({ ok: true, transcript: 'from the recording', filtered: false, no_speech: false, has_usable_transcript: true })
    track.stop.mockReset()
    FakeRecorder.deferStop = false
    FakeRecorder.pending = []
    FakeAudioContext.closes = 0
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.stubGlobal('MediaRecorder', FakeRecorder)
    vi.stubGlobal('AudioWorkletNode', FakeTap)
    vi.stubGlobal('AudioContext', FakeAudioContext)
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('streams PCM, shows partials while recording, and ends on the final without uploading', async () => {
    const { handle, texts, timings, ends, ws, lost } = await start()
    FakeTap.last?.port.onmessage?.({ data: new Float32Array(4096).fill(0.5) })
    expect(ws.url.pathname).toBe('/api/transcribe/stream')
    expect(ws.url.protocol).toBe('ws:')
    expect(ws.text()).toEqual([exchange.start])
    expect(ws.audioBytes()).toBe(8192)
    const [first, second, final] = exchange.events
    ws.receive(first)
    ws.receive(second)
    expect(texts).toEqual([first?.text, second?.text])
    // TAL-3138: each partial's end of speech reaches Talk mode with its text.
    expect(timings).toEqual([first?.end_of_speech_ms, second?.end_of_speech_ms])
    handle.stop()
    await flush()
    expect(ws.text()).toEqual([exchange.start, { eos: true }])
    ws.receive(final)
    await vi.waitFor(() => { expect(ends).toEqual([null]) })
    expect(lost()).toBe(0)
    expect(texts.at(-1)).toBe(final?.transcript)
    expect(api.transcribeRecording).not.toHaveBeenCalled()
    expect(track.stop).toHaveBeenCalled()
  })

  it("starts the stream with an adopted tap's pre-roll, ahead of the words that follow (TAL-2856)", async () => {
    const audio = new FakeAudioContext()
    const capture = { audio, tap: new FakeTap(), source: audio.createMediaStreamSource(), preroll: vi.fn(() => [Float32Array.of(0.25, 0.25)]), recorder: null }
    const handle = dictateLive(() => undefined, () => undefined, { getTracks: () => [track] } as unknown as MediaStream, undefined, capture as unknown as PcmCapture)
    await vi.waitFor(() => { expect(FakeSocket.last).toBeDefined() })
    capture.tap.port.onmessage?.({ data: Float32Array.of(0.5, 0.5) })
    FakeSocket.last.open()
    expect(getUserMedia).not.toHaveBeenCalled()
    expect(audio.audioWorklet.addModule).not.toHaveBeenCalled()
    expect(capture.preroll).toHaveBeenCalledOnce()
    expect(FakeSocket.last.sent.map((frame) => typeof frame === 'string' ? JSON.parse(frame) : Array.from(new Int16Array(frame))))
      .toEqual([exchange.start, [8191, 8191], [16383, 16383]])
    handle.cancel()
  })

  it("uploads an adopted tap's recording, begun before the interruption, when the stream fails (TAL-2856)", async () => {
    const audio = new FakeAudioContext()
    const recorder = new FakeRecorder()
    recorder.mimeType = 'audio/ogg'
    recorder.start()
    const capture = { audio, tap: new FakeTap(), source: audio.createMediaStreamSource(), preroll: () => [], recorder }
    const texts: string[] = []
    const handle = dictateLive((text) => texts.push(text), () => undefined, { getTracks: () => [track] } as unknown as MediaStream, undefined, capture as unknown as PcmCapture)
    await vi.waitFor(() => { expect(FakeSocket.last).toBeDefined() })
    FakeSocket.last.close()
    handle.stop()
    await vi.waitFor(() => { expect(texts).toEqual(['from the recording']) })
    expect(vi.mocked(api.transcribeRecording).mock.calls.map((call) => call[1])).toEqual(['dictation.ogg'])
  })

  it.each([
    { frames: 4096, blocks: [4096] },
    { frames: 4608, blocks: [4096, 512] },
    { frames: 512, blocks: [512] },
  ])('sends all $frames microphone samples exactly once before EOS', async ({ frames, blocks }) => {
    const { handle, ends, ws } = await start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    FakeTap.last!.feed(Float32Array.from({ length: frames }, (_, index) => -index / 32768))
    await vi.advanceTimersByTimeAsync(0)
    handle.stop()
    handle.stop()
    await vi.advanceTimersByTimeAsync(0)
    ws.receive(exchange.events[2])
    await vi.advanceTimersByTimeAsync(0)
    expect(ends).toEqual([null])
    expect(ws.sent.map((frame) => typeof frame === 'string' ? JSON.parse(frame) : frame.byteLength / 2))
      .toEqual([exchange.start, ...blocks, { eos: true }])
    const samples = ws.sent.flatMap((frame) => typeof frame === 'string' ? [] : Array.from(new Int16Array(frame)))
    expect(samples).toEqual(Array.from({ length: frames }, (_, index) => 0 - index))
  })

  it('falls back and releases capture if the worklet cannot acknowledge Stop', async () => {
    const { handle, texts, ends, ws } = await start()
    vi.spyOn(FakeTap.last!.port, 'postMessage').mockImplementation(() => undefined)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    handle.stop()
    await vi.runOnlyPendingTimersAsync()
    expect(ws.text()).toEqual([exchange.start])
    expect(ends).toEqual([null])
    expect(texts).toEqual(['from the recording'])
    expect(track.stop).toHaveBeenCalledTimes(1)
  })

  it('falls back to transcribing the recording when the server reports an error', async () => {
    const { handle, texts, ends, ws, lost } = await start()
    ws.receive(exchange.unavailable)
    // TAL-2855: Talk mode hears that only the recording remains, so its own silence can end the turn.
    expect(lost()).toBe(1)
    FakeTap.last?.port.onmessage?.({ data: new Float32Array(4096) })
    expect(ws.audioBytes()).toBe(0)
    handle.stop()
    await vi.waitFor(() => { expect(ends).toEqual([null]) })
    expect(texts).toEqual(['from the recording'])
    expect(api.transcribeRecording).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.transcribeRecording).mock.calls[0]?.[1]).toBe('dictation.webm')
    expect(ws.text()).toEqual([exchange.start])
  })

  it('falls back when the stream closes mid-recording, ignoring late partials', async () => {
    const { handle, texts, ends, ws } = await start()
    ws.receive(exchange.events[0])
    ws.close()
    ws.receive(exchange.events[1])
    handle.stop()
    await vi.waitFor(() => { expect(ends).toEqual([null]) })
    expect(texts).toEqual([exchange.events[0]?.text, 'from the recording'])
  })

  it.each([
    { state: 'connecting', connect: false },
    { state: 'open', connect: true },
  ])('caps queued PCM on a $state socket and transcribes the recording once', async ({ connect }) => {
    const { handle, texts, ends, ws } = await start({ connect })
    const budget = 256 * 1024
    const samples = new Float32Array(4096)
    const pcmBytes = samples.length * Int16Array.BYTES_PER_ELEMENT
    const emitPcm = () => FakeTap.last!.port.onmessage?.({ data: samples })
    try {
      if (connect) ws.bufferedAmount = budget - pcmBytes
      else for (let bytes = 0; bytes < budget - pcmBytes; bytes += pcmBytes) emitPcm()
      emitPcm()
      expect(ws.readyState).toBe(connect ? FakeSocket.OPEN : FakeSocket.CONNECTING)
      emitPcm()
      expect(ws.readyState).toBe(FakeSocket.CLOSED)
      expect(ws.audioBytes()).toBe(connect ? pcmBytes : 0)
      expect(ws.bufferedAmount).toBe(connect ? budget : 0)
      expect(api.transcribeRecording).not.toHaveBeenCalled()
      ws.receive(exchange.events[2])
      handle.stop()
      handle.stop()
      await vi.waitFor(() => { expect(ends).toEqual([null]) })
      expect(texts).toEqual(['from the recording'])
      expect(api.transcribeRecording).toHaveBeenCalledTimes(1)
    } finally {
      handle.cancel()
    }
  })

  it('falls back when opening would move a full PCM queue over budget', async () => {
    const { handle, texts, ends, ws } = await start({ connect: false })
    const samples = new Float32Array(4096)
    const budget = 256 * 1024
    try {
      for (let bytes = 0; bytes < budget; bytes += samples.length * Int16Array.BYTES_PER_ELEMENT) {
        FakeTap.last!.port.onmessage?.({ data: samples })
      }
      ws.open()
      expect(ws.bufferedAmount).toBeLessThanOrEqual(budget)
      expect(ws.readyState).toBe(FakeSocket.CLOSED)
      handle.stop()
      await vi.waitFor(() => { expect(ends).toEqual([null]) })
      expect(texts).toEqual(['from the recording'])
      expect(api.transcribeRecording).toHaveBeenCalledTimes(1)
    } finally {
      handle.cancel()
    }
  })

  it('discards the recording when cancelled after the stream exceeds its budget', async () => {
    const { handle, texts, ends, ws } = await start()
    try {
      ws.bufferedAmount = 256 * 1024
      FakeTap.last!.port.onmessage?.({ data: new Float32Array(4096) })
      expect(ws.readyState).toBe(FakeSocket.CLOSED)
      handle.cancel()
      handle.stop()
      await vi.waitFor(() => { expect(track.stop).toHaveBeenCalledTimes(1) })
      expect(texts).toEqual([])
      expect(ends).toEqual([])
      expect(api.transcribeRecording).not.toHaveBeenCalled()
    } finally {
      handle.cancel()
    }
  })

  it('reports the error when the fallback upload fails too', async () => {
    vi.mocked(api.transcribeRecording).mockRejectedValue(new Error('Speech-to-text is unavailable on this server'))
    const { handle, ends, ws } = await start()
    ws.close()
    handle.stop()
    await vi.waitFor(() => { expect(ends).toHaveLength(1) })
    expect((ends[0] as Error).message).toBe('Speech-to-text is unavailable on this server')
  })

  it('reports no speech when the server marks the live final unusable', async () => {
    const { handle, texts, ends, ws } = await start()
    const first = exchange.events[0]
    ws.receive(first)
    handle.stop()
    ws.receive({ type: 'final', transcript: '', filtered: true, provider: 'openai', has_usable_transcript: false })
    await vi.waitFor(() => { expect(ends).toHaveLength(1) })
    expect(liveDictationErrorKind(ends[0])).toBe('no_speech')
    expect(texts).toEqual([first?.text])
    expect(api.transcribeRecording).not.toHaveBeenCalled()
  })

  it.each([
    { scenario: 'marks the transcript unusable', filtered: true, no_speech: false, has_usable_transcript: false },
    { scenario: 'is an older server reporting explicit no speech', filtered: false, no_speech: true },
  ])('reports no speech when the recorded fallback $scenario', async ({ scenario: _scenario, ...status }) => {
    vi.mocked(api.transcribeRecording).mockResolvedValue({ ok: true, transcript: '', ...status })
    const { handle, texts, ends, ws } = await start()
    ws.receive(exchange.events[0])
    ws.close()
    handle.stop()
    await vi.waitFor(() => { expect(ends).toHaveLength(1) })
    expect(liveDictationErrorKind(ends[0])).toBe('no_speech')
    // The partial already shown is the last text: no empty transcript replaces it.
    expect(texts).toEqual([exchange.events[0]?.text])
    expect(api.transcribeRecording).toHaveBeenCalledTimes(1)
  })

  it('cancel closes the stream and releases the microphone without any callback', async () => {
    const { handle, texts, ends, ws } = await start()
    handle.cancel()
    ws.receive(exchange.events[0])
    await flush()
    expect(ws.readyState).toBe(FakeSocket.CLOSED)
    expect(track.stop).toHaveBeenCalled()
    expect(texts).toEqual([])
    expect(ends).toEqual([])
    expect(api.transcribeRecording).not.toHaveBeenCalled()
  })

  it('a stream final clears the final-wait timer (TAL-1298)', async () => {
    const { handle, ends, ws } = await start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    handle.stop()
    await vi.advanceTimersByTimeAsync(0)
    ws.receive(exchange.events[2])
    await vi.waitFor(() => { expect(ends).toEqual([null]) })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancel after Stop, before the final, uploads nothing and calls back nothing (TAL-1298)', async () => {
    const { handle, texts, ends, ws } = await start()
    handle.stop()
    await flush()
    handle.cancel()
    await flush()
    await flush()
    expect(api.transcribeRecording).not.toHaveBeenCalled()
    expect(ws.readyState).toBe(FakeSocket.CLOSED)
    expect(texts).toEqual([])
    expect(ends).toEqual([])
  })

  it('cancel while the recorder is still finalizing ignores its late data (TAL-1298)', async () => {
    FakeRecorder.deferStop = true
    const { handle, texts, ends, ws } = await start()
    ws.close()
    handle.stop()
    await flush()
    handle.cancel()
    FakeRecorder.finish()
    await flush()
    await flush()
    expect(api.transcribeRecording).not.toHaveBeenCalled()
    expect(texts).toEqual([])
    expect(ends).toEqual([])
  })

  it.each([
    ['a transcript', { ok: true as const, transcript: 'too late', filtered: false, no_speech: false }],
    ['no speech (TAL-1608)', { ok: true as const, transcript: '', filtered: false, no_speech: true }],
  ])('cancel aborts a fallback upload already in flight and ignores its late answer: %s (TAL-1298)', async (_answer, late) => {
    let answer: (value: { ok: true; transcript: string; filtered: boolean; no_speech: boolean }) => void = () => undefined
    vi.mocked(api.transcribeRecording).mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const { handle, texts, ends, ws } = await start()
    ws.close()
    handle.stop()
    await vi.waitFor(() => { expect(api.transcribeRecording).toHaveBeenCalledTimes(1) })
    const signal = vi.mocked(api.transcribeRecording).mock.calls[0]?.[2]
    expect(signal?.aborted).toBe(false)
    handle.cancel()
    expect(signal?.aborted).toBe(true)
    answer(late)
    await flush()
    expect(texts).toEqual([])
    expect(ends).toEqual([])
  })

  it.each([
    ['cancel, stop, cancel', (handle: { stop: () => void; cancel: () => void }) => { handle.cancel(); handle.stop(); handle.cancel() }],
    ['stop, cancel, cancel', (handle: { stop: () => void; cancel: () => void }) => { handle.stop(); handle.cancel(); handle.cancel() }],
  ])('releases the microphone, audio graph and socket once (%s, TAL-1298)', async (_order, run) => {
    const { handle, texts, ends, ws } = await start()
    const tap = FakeTap.last
    tap?.feed(new Float32Array(512).fill(0.5))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    run(handle)
    await vi.advanceTimersByTimeAsync(0)
    expect(track.stop).toHaveBeenCalledTimes(1)
    expect(tap?.disconnect).toHaveBeenCalledTimes(1)
    expect(FakeAudioContext.closes).toBe(1)
    expect(ws.readyState).toBe(FakeSocket.CLOSED)
    expect(ws.sent).toEqual([JSON.stringify(exchange.start)])
    expect(api.transcribeRecording).not.toHaveBeenCalled()
    expect(texts).toEqual([])
    expect(ends).toEqual([])
  })

  it.each(['MediaRecorder', 'AudioContext'])('releases the microphone when %s setup throws after it is acquired', async (failing) => {
    const broken = new Error(`${failing} failed`)
    vi.stubGlobal(failing, vi.fn(function construct() { throw broken }))
    const ends: unknown[] = []
    dictateLive(() => undefined, (error) => ends.push(error))
    await vi.waitFor(() => { expect(ends).toEqual([broken]) })
    expect(track.stop).toHaveBeenCalled()
    expect(FakeSocket.last?.readyState ?? FakeSocket.CLOSED).toBe(FakeSocket.CLOSED)
  })

  it('finishes the take once every microphone track ends under it (TAL-3214)', async () => {
    const tracks = [0, 1].map(() => ({ readyState: 'live', onended: null as (() => void) | null, stop: vi.fn() }))
    const end = (index: number) => { const ended = tracks[index]!; ended.readyState = 'ended'; ended.onended?.() }
    getUserMedia.mockResolvedValue({ getTracks: () => tracks })
    const { handle, texts, ends, ws } = await start()
    end(0)
    await flush()
    expect(ws.text()).toEqual([exchange.start])
    end(1)
    await vi.waitFor(() => { expect(ws.text()).toEqual([exchange.start, { eos: true }]) })
    ws.close()
    await vi.waitFor(() => { expect(ends).toEqual([null]) })
    expect(texts).toEqual(['from the recording'])
    handle.stop()
    await flush()
    expect(api.transcribeRecording).toHaveBeenCalledOnce()
    expect(ends).toEqual([null])
  })

  it('reports a refused microphone as denied', async () => {
    const refused = new DOMException('Permission denied', 'NotAllowedError')
    getUserMedia.mockRejectedValue(refused)
    const ends: unknown[] = []
    dictateLive(() => undefined, (error) => ends.push(error))
    await vi.waitFor(() => { expect(ends).toEqual([refused]) })
    expect(liveDictationErrorKind(refused)).toBe('denied')
    expect(liveDictationErrorKind(new Error('x'))).toBe('other')
  })

  it('encodes float samples as clamped s16le', () => {
    expect(Array.from(new Int16Array(toPcm16(new Float32Array([0, 1, -1, 2, -2, 0.5]))))).toEqual([0, 32767, -32768, 32767, -32768, 16383])
  })
})
