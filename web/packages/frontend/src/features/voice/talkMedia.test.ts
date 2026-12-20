import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../../api/endpoints'
import { exchange, FakeAudioContext, FakeRecorder, FakeSocket } from '../../test/dictationFakes'
import { TalkSession } from './talk'
import { createTalkMedia } from './talkMedia'

vi.mock(import('../../api/endpoints'), async (importOriginal) => ({ ...(await importOriginal()), transcribeRecording: vi.fn(), synthesizeSpeech: vi.fn() }))

/** `talk.end_of_speech_ms`: the silence that ends a turn whose stream was lost before any words. */
const END_OF_SPEECH_MS = 1000
const SPOKEN = 0.8

/** The room's loudness, 0–1, as every analyser reads it. */
const room = { level: 0 }
const node = () => ({ connect: vi.fn(), disconnect: vi.fn() })
class TalkAudioContext extends FakeAudioContext {
  state = 'running'
  onstatechange: (() => void) | null = null
  resume() { return Promise.resolve() }
  createMediaElementSource() { return node() }
  // A constant offset from the 128 midpoint reads back as exactly `room.level` through `loudness`.
  createAnalyser() { return { fftSize: 0, getByteTimeDomainData: (out: Uint8Array) => out.fill(128 + room.level * 32) } }
}
class FakeTap {
  port = { onmessage: null, postMessage: () => undefined, close: () => undefined }
  connect = vi.fn()
  disconnect = vi.fn()
}

const tracks: { stop: ReturnType<typeof vi.fn>; onended: unknown; readyState: string }[] = []
const getUserMedia = () => {
  const track = { stop: vi.fn(), onended: null, readyState: 'live' }
  tracks.push(track)
  return Promise.resolve({ getTracks: () => [track] })
}

/** Talk mode with its real media and live dictation; only the browser's transports and the clock are fake. */
async function talk() {
  const sends: string[] = []
  const deps = {
    ...createTalkMedia({ live: true, warm: false, lang: 'en-US', endOfSpeechMs: END_OF_SPEECH_MS, pcm: false, notice: 'Talaria needs you', onLost: () => undefined, onError: () => undefined }),
    send: (text: string) => { sends.push(text); return Promise.resolve({ streamId: 'run-1' }) },
    voiceNotice: () => undefined,
    stopTurn: () => undefined,
    now: () => Date.now(),
    timer: (run: () => void, ms: number) => { const id = setTimeout(run, ms); return () => { clearTimeout(id) } },
  }
  const session = new TalkSession(deps, { endOfSpeechMs: END_OF_SPEECH_MS, thinkingSound: false }, 'full', 's1', () => undefined)
  const socket = await opened()
  return { session, sends, socket }
}

/** The next listen's stream socket, once its microphone and capture have opened, connected. */
async function opened() {
  const previous = FakeSocket.last
  await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(0); expect(FakeSocket.last).not.toBe(previous) })
  const socket = FakeSocket.last
  socket.open()
  return socket
}

/** `ms` pass while the room is at `level`. */
async function hear(level: number, ms: number) {
  room.level = level
  await vi.advanceTimersByTimeAsync(ms)
}

const uploads = () => vi.mocked(api.transcribeRecording).mock.calls.length

describe('Talk mode after its live dictation stream is lost (TAL-3165)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    room.level = 0
    tracks.length = 0
    FakeSocket.last = undefined as never
    vi.mocked(api.transcribeRecording).mockReset().mockResolvedValue({ ok: true, transcript: 'from the recording', filtered: false, no_speech: false, has_usable_transcript: true })
    vi.mocked(api.synthesizeSpeech).mockReset().mockReturnValue(new Promise(() => undefined))
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.stubGlobal('MediaRecorder', FakeRecorder)
    vi.stubGlobal('AudioWorkletNode', FakeTap)
    vi.stubGlobal('AudioContext', TalkAudioContext)
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each([
    { quietBeforeLoss: 400, endsAfterLoss: 600 },
    { quietBeforeLoss: 1500, endsAfterLoss: 25 },
  ])('submits the recording once when the stream fails $quietBeforeLoss ms into the pause, without more speech', async ({ quietBeforeLoss, endsAfterLoss }) => {
    const { sends, socket } = await talk()
    await hear(SPOKEN, 600)
    await hear(0, quietBeforeLoss)
    socket.close()
    await hear(0, endsAfterLoss - 25)
    expect(uploads()).toBe(0)
    await hear(0, 25)
    expect(sends).toEqual(['from the recording'])
    expect(uploads()).toBe(1)
  })

  it('keeps recording while the user goes on speaking after the stream is lost', async () => {
    const { sends, socket } = await talk()
    await hear(SPOKEN, 300)
    socket.close()
    await hear(SPOKEN, 3 * END_OF_SPEECH_MS)
    await hear(0, END_OF_SPEECH_MS - 25)
    expect(uploads()).toBe(0)
    await hear(0, 25)
    expect(sends).toEqual(['from the recording'])
  })

  it('ends on the partial’s pause when the stream is lost after a partial', async () => {
    const { sends, socket } = await talk()
    await hear(SPOKEN, 300)
    socket.receive(exchange.events[1])
    socket.close()
    await hear(0, exchange.events[1]!.end_of_speech_ms!)
    expect(sends).toEqual(['from the recording'])
    expect(uploads()).toBe(1)
  })

  it('submits nothing while a listen whose stream was lost has heard no voice', async () => {
    const { session, sends, socket } = await talk()
    socket.close()
    await hear(0, 5 * END_OF_SPEECH_MS)
    expect(uploads()).toBe(0)
    expect(sends).toEqual([])
    expect(session.state.phase).toBe('listening')
  })

  describe.each([
    { action: 'Mute', close: (session: TalkSession) => { session.mute() }, reopen: async (session: TalkSession) => { session.toggleMute(); return { session, socket: await opened() } } },
    { action: 'an approval', close: (session: TalkSession) => { session.pause(true) }, reopen: async (session: TalkSession) => { session.pause(false); return { session, socket: await opened() } } },
    { action: 'End', close: (session: TalkSession) => { session.end() }, reopen: async () => talk() },
  ])('$action', ({ close, reopen }) => {
    it('drops an upload in flight, releases the microphone and timers, and leaves the next listen its own', async () => {
      let answer!: (value: Awaited<ReturnType<typeof api.transcribeRecording>>) => void
      vi.mocked(api.transcribeRecording).mockReturnValueOnce(new Promise((done) => { answer = done }))
      const first = await talk()
      await hear(SPOKEN, 300)
      first.socket.close()
      await hear(0, END_OF_SPEECH_MS)
      expect(uploads()).toBe(1)
      const signal = vi.mocked(api.transcribeRecording).mock.calls[0]![2]!
      close(first.session)
      expect(signal.aborted).toBe(true)
      expect(tracks.map((track) => track.stop.mock.calls.length > 0)).toEqual([true])
      expect(vi.getTimerCount()).toBe(0)
      answer({ ok: true, transcript: 'late', filtered: false, no_speech: false, has_usable_transcript: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(first.sends).toEqual([])
      // The next listen hears no voice of the closed one: its own lost stream waits for speech before ending.
      const next = await reopen(first.session)
      next.socket.close()
      await hear(0, 2 * END_OF_SPEECH_MS)
      expect(uploads()).toBe(1)
      await hear(SPOKEN, 300)
      await hear(0, END_OF_SPEECH_MS)
      expect(uploads()).toBe(2)
    })

    it('releases the silence watch of a lost stream still waiting for the pause', async () => {
      const { session, socket } = await talk()
      await hear(SPOKEN, 300)
      socket.close()
      await hear(0, END_OF_SPEECH_MS / 2)
      close(session)
      expect(vi.getTimerCount()).toBe(0)
      await hear(0, 2 * END_OF_SPEECH_MS)
      expect(uploads()).toBe(0)
    })
  })
})
