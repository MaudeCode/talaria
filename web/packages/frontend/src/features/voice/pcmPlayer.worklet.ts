/**
 * TAL-3141: plays Talk mode's PCM reply as it arrives. Float samples at the stream's own rate (`processorOptions.sampleRate`)
 * queue in a ring buffer that grows as needed, read out at the context's rate by linear interpolation. The port answers
 * `playing` when output starts or resumes, `waiting` when the buffer runs dry before `end`, and `drained` once it has
 * played everything after `end`, when the processor stops. `stop` ends it at once, queued samples unplayed. Its globals are not in the DOM library, so they are declared here.
 */
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: new (options: { processorOptions: { sampleRate: number } }) => AudioWorkletProcessor): void
declare const sampleRate: number

/** About 2.7 s at 24 kHz; a reply that arrives faster than it plays doubles it. */
const INITIAL_CAPACITY = 1 << 16

class PcmPlayer extends AudioWorkletProcessor {
  private ring = new Float32Array(INITIAL_CAPACITY)
  /** Samples written and read so far; their difference is what waits. */
  private written = 0
  private read = 0
  /** How far between `read` and the next sample the output is. */
  private fraction = 0
  private readonly step: number
  private ended = false
  private stopped = false
  private playing = false

  constructor(options: { processorOptions: { sampleRate: number } }) {
    super()
    this.step = options.processorOptions.sampleRate / sampleRate
    this.port.onmessage = (event: MessageEvent<Float32Array | 'end' | 'stop'>) => {
      if (event.data === 'end') this.ended = true
      else if (event.data === 'stop') this.stopped = true
      else this.queue(event.data)
    }
  }

  private queue(samples: Float32Array) {
    if (this.written - this.read + samples.length > this.ring.length) {
      let capacity = this.ring.length * 2
      while (this.written - this.read + samples.length > capacity) capacity *= 2
      const grown = new Float32Array(capacity)
      for (let i = this.read; i < this.written; i += 1) grown[i % capacity] = this.ring[i % this.ring.length] ?? 0
      this.ring = grown
    }
    for (const sample of samples) this.ring[this.written++ % this.ring.length] = sample
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    // A processor that returns true lives on after its node is disconnected, ring buffer and all.
    if (this.stopped) return false
    const output = outputs[0]?.[0]
    if (!output) return true
    let played = false
    let starved = false
    for (let frame = 0; frame < output.length; frame += 1) {
      const waiting = this.written - this.read
      // Interpolation reads the next sample too; the last one of an ended reply is held instead.
      if (waiting >= 2 || (this.ended && waiting >= 1)) {
        const size = this.ring.length
        const current = this.ring[this.read % size] ?? 0
        const next = waiting >= 2 ? this.ring[(this.read + 1) % size] ?? 0 : current
        output[frame] = current + (next - current) * this.fraction
        this.fraction += this.step
        const whole = Math.floor(this.fraction)
        this.fraction -= whole
        this.read = Math.min(this.written, this.read + whole)
        played = true
      } else {
        output[frame] = 0
        starved = true
      }
    }
    for (const channel of outputs[0]?.slice(1) ?? []) channel.set(output)
    if (played && !this.playing) { this.playing = true; this.port.postMessage('playing') }
    if (this.ended && this.written === this.read) { this.port.postMessage('drained'); return false }
    if (starved && this.playing) { this.playing = false; this.port.postMessage('waiting') }
    return true
  }
}

registerProcessor('pcm-player', PcmPlayer)

export {}
