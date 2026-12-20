/** The browser transports live dictation runs over, faked for its tests and Talk mode's (TAL-802, TAL-3165). */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { vi } from 'vitest'

/** The shared live dictation exchange (contracts/fixtures/transcribe-stream.json). */
export const exchange = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../contracts/fixtures/transcribe-stream.json'), 'utf8')) as {
  start: { sample_rate: number }
  events: { type: string; text?: string; end_of_speech_ms?: number; transcript?: string }[]
  unavailable: { type: string; message: string }
}

export class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 3
  static last: FakeSocket
  readonly sent: (string | ArrayBuffer)[] = []
  readyState = FakeSocket.CONNECTING
  bufferedAmount = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  constructor(readonly url: URL) { FakeSocket.last = this }
  send(data: string | ArrayBuffer) {
    this.sent.push(data)
    this.bufferedAmount += typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength
  }
  close() {
    if (this.readyState === FakeSocket.CLOSED) return
    this.readyState = FakeSocket.CLOSED
    this.onclose?.()
  }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.() }
  receive(event: unknown) { this.onmessage?.({ data: JSON.stringify(event) }) }
  text() { return this.sent.filter((frame): frame is string => typeof frame === 'string').map((frame) => JSON.parse(frame) as unknown) }
  audioBytes() { return this.sent.filter((frame): frame is ArrayBuffer => frame instanceof ArrayBuffer).reduce((total, frame) => total + frame.byteLength, 0) }
}

export class FakeRecorder {
  /** Hold `stop` until `finish()`, as a browser does while it encodes the last chunk. */
  static deferStop = false
  static pending: (() => void)[] = []
  static finish() { for (const fire of FakeRecorder.pending.splice(0)) fire() }
  state = 'inactive'
  mimeType = 'audio/webm;codecs=opus'
  private listeners: Record<string, ((event: { data: Blob }) => void)[]> = {}
  addEventListener(name: string, listener: (event: { data: Blob }) => void) { (this.listeners[name] ??= []).push(listener) }
  start() { this.state = 'recording' }
  stop() {
    const fire = () => {
      this.state = 'inactive'
      for (const listener of this.listeners.dataavailable ?? []) listener({ data: new Blob(['opus-bytes']) })
      for (const listener of this.listeners.stop ?? []) listener({ data: new Blob() })
    }
    if (FakeRecorder.deferStop) FakeRecorder.pending.push(fire)
    else fire()
  }
}

export class FakeAudioContext {
  static closes = 0
  sampleRate = exchange.start.sample_rate
  destination = {}
  audioWorklet = { addModule: vi.fn(() => Promise.resolve()) }
  createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() } }
  close() { FakeAudioContext.closes += 1; return Promise.resolve() }
}
