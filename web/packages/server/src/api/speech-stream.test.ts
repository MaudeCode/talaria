/** TAL-2853: `GET /api/sessions/{session_id}/speech` speaks a turn's reply sentence by sentence while it is written. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionStreamEventSchema } from '@maudecode/talaria-web-contracts'
import { SidecarError } from '../sidecar/client.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer, chatResult, json, post, type TestServer } from '../test/harness.js'
import { runTurn } from '../test/turns.js'
import { str } from '../util.js'
import type { StreamChannel } from '../sessions/streams.js'
import { AudioTagStream } from '../sessions/audio-tags.js'
import { SpeechSegmenter, WARM_SPEECH_TTL_MS } from './speech-stream.js'

type Json = Record<string, unknown>
const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/speech-stream.json'), 'utf8')) as Record<'speech_stream_unsupported' | 'no_live_turn' | 'speech_stream_limit' | 'tts_quota_exceeded' | 'tts_auth_failed' | 'tts_failed', Json>

/** One `tts.synthesize` call the test answers when it chooses: its text, its cancellation, and how to settle it. */
interface HeldSynthesis { text: string; signal: AbortSignal | undefined; answer: (format?: string) => void; fail: (error: Error) => void }
/**
 * TAL-2907: one `tts.dialogue_stream` call, as the sidecar relays ElevenLabs: the texts pushed to it, how many were pushed
 * at each flush (TAL-3139), whether `end` came, its cancellation, `audio` to emit a chunk, and `fail` to end it with an error.
 */
interface FakeDialogue { outputFormat: unknown; pushed: string[]; flushed: number[]; ended: boolean; signal: AbortSignal | undefined; audio: (text: string) => void; fail: (error: Error) => void; finish: () => void }
const V4_TURBO = { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_v4_turbo', voice_id: 'voice-a' } }
const FLASH = { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_flash_v2_5', voice_id: 'voice-a' } }

let server: TestServer | undefined
afterEach(async () => { await server?.close(); server = undefined })

async function boot(options: { autoAnswer?: boolean; tts?: Json; dialogue?: 'echo' | 'hold' | 'refuse' } = {}) {
  const sidecar = new FakeSidecar()
  sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: { tts: options.tts ?? { provider: 'edge' } } }))
  const held: HeldSynthesis[] = []
  let running = 0
  let maxRunning = 0
  sidecar.respond('tts.synthesize', (params, _emit, opts) => new Promise<{ provider: string; format: string; audio_b64: string }>((resolve, reject) => {
    running += 1
    maxRunning = Math.max(maxRunning, running)
    const settle = (): void => { running -= 1 }
    const answer = (format = 'mp3'): void => { settle(); resolve({ provider: 'edge', format, audio_b64: Buffer.from(`<${params.text}>`).toString('base64') }) }
    const fail = (error: Error): void => { settle(); reject(error) }
    opts.signal?.addEventListener('abort', () => { fail(new SidecarError('cancelled', { condition: 'cancelled' })) }, { once: true })
    held.push({ text: params.text, signal: opts.signal, answer, fail })
    if (options.autoAnswer) answer()
  }))
  // The sidecar's dialogue stream: `echo` answers each pushed sentence with its audio at once, `hold` waits for the test.
  const dialogues: FakeDialogue[] = []
  sidecar.respond('tts.dialogue_stream', (params, emit, opts) => new Promise<{ audio_chunks: number }>((resolve, reject) => {
    if (options.dialogue === 'refuse') { reject(new SidecarError('private provider detail', { condition: 'tts_dialogue_unavailable' })); return }
    let chunks = 0
    const dialogue: FakeDialogue = {
      outputFormat: params.output_format, pushed: [], flushed: [], ended: false, signal: opts.signal,
      audio: (text) => { chunks += 1; emit({ event: 'audio', data: { audio_b64: Buffer.from(`{${text}}`).toString('base64') } }) },
      fail: reject,
      finish: () => { resolve({ audio_chunks: chunks }) },
    }
    opts.signal?.addEventListener('abort', () => { reject(new SidecarError('cancelled', { condition: 'cancelled' })) }, { once: true })
    emit({ event: 'ready', data: { stream_id: String(dialogues.push(dialogue) - 1) } })
  }))
  sidecar.respond('tts.dialogue_push', (params) => {
    const dialogue = dialogues[Number(params.stream_id)]!
    if (params.text) { dialogue.pushed.push(params.text); if (options.dialogue === 'echo') dialogue.audio(params.text) }
    if (params.flush) dialogue.flushed.push(dialogue.pushed.length)
    if (params.end) { dialogue.ended = true; dialogue.finish() }
    return { ok: true as const }
  })
  const s = server = await bootTestServer({ sidecar })
  writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
  const sid = (await s.deps.sessionStore.newSession()).session_id
  const spoken = (): string[] => [...held.map((call) => call.text), ...dialogues.flatMap((dialogue) => dialogue.pushed)]
  return { s, sidecar, sid, held, dialogues, spoken, maxRunning: () => maxRunning }
}

/** A running turn: each frame is journaled, then published on the run's channel, as the turn runner does. */
async function liveRun(s: TestServer, sid: string, streamId = 'live') {
  const channel = s.deps.registry.create(streamId, sid)
  s.deps.registry.registerActiveRun({ stream_id: streamId, session_id: sid, started_at: 1, phase: 'running', workspace: '', model: null, provider: null, ephemeral: false })
  const writer = await s.deps.journal.writer(sid, streamId)
  const emit = async (event: string, payload: Json): Promise<void> => {
    const row = await writer.appendSseEvent(event, payload)
    channel.put([event, row.payload, row.event_id])
  }
  return { channel, emit, close: () => writer.close() }
}

/** TAL-2903: a run's frames as the turn runner publishes them, display text beside the spoken text. */
function proseRun(run: Awaited<ReturnType<typeof liveRun>>) {
  const tags = new AudioTagStream()
  return async (event: string, payload: Json): Promise<void> => { for (const [name, frame] of tags.frames(event, payload)) await run.emit(name, frame) }
}

/** Reads a streamed body part by part, so a test sees what arrived before the turn ends. */
function audioReader(res: Response) {
  const reader = res.body!.getReader()
  let text = ''
  return {
    async until(expected: string): Promise<string> {
      while (!text.includes(expected)) {
        const chunk = await reader.read()
        if (chunk.done) break
        text += Buffer.from(chunk.value).toString()
      }
      return text
    },
    async rest(): Promise<string> {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += Buffer.from(chunk.value).toString()
      return text
    },
    /** What arrived so far. */
    get text(): string { return text },
  }
}

/** TAL-3085: the events a Talk mode connection (`talk=1`) to the session's feed receives, and a plain connection's. */
function sessionFeeds(s: TestServer, sid: string) {
  const subscribers = { talk: s.deps.channels.subscribe(sid, 'default', null, true), plain: s.deps.channels.subscribe(sid, 'default') }
  const events = (which: keyof typeof subscribers) => subscribers[which].queue.map(([event, data]) => SessionStreamEventSchema.parse({ event, data }))
  return { talk: () => events('talk'), plain: () => events('plain') }
}

const subscribed = async (channel: StreamChannel, count: number): Promise<void> => { await vi.waitFor(() => { expect(channel.subscriberCount).toBe(count) }) }

it('restarts the Talk silence window when the reply stream writes audio', async () => {
  const { s, sid, sidecar } = await boot({ autoAnswer: true })
  const run = await liveRun(s, sid)
  const checkin = vi.fn(() => ({ model: 'test-voice', text: 'I’m still checking the logs.', usage: null }))
  sidecar.respond('aux.complete', checkin)
  vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const leave = s.deps.talkCheckins.join(sid, 'default')
  try {
    s.deps.talkCheckins.start(sid, 'default', 'background', 'Inspect logs')
    await vi.advanceTimersByTimeAsync(4_000)
    await run.emit('interim_assistant', { text: 'I’ll look into it.' })
    await run.emit('done', { session: {} })
    const response = await s.get(`/api/sessions/${sid}/speech`)
    expect(await response.text()).toBe('<I’ll look into it.>')
    await vi.advanceTimersByTimeAsync(4_999)
    expect(checkin).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await vi.waitFor(() => { expect(checkin).toHaveBeenCalledOnce() })
  } finally {
    s.deps.talkCheckins.stop(sid, 'default', 'background', true)
    leave()
    vi.useRealTimers()
    await run.close()
  }
})

it('speaks the first sentence before the turn ends, then the reply in text order, two syntheses at a time', async () => {
  const { s, sid, held, spoken, maxRunning } = await boot()
  const run = await liveRun(s, sid)
  await run.emit('reasoning', { text: 'Private reasoning. Never spoken. ' })
  await run.emit('token', { text: 'Hello there. Still writing' })
  const response = s.get(`/api/sessions/${sid}/speech`)
  // The journal backfill finds the first sentence end and speaks it alone.
  await vi.waitFor(() => { expect(spoken()).toEqual(['Hello there.']) })
  await run.emit('token', { text: ' the second sentence. ' })
  await run.emit('tool', { id: 'call-1', name: 'terminal', args: { command: 'echo ARGUMENT TEXT.' } })
  await run.emit('tool_complete', { id: 'call-1', name: 'terminal', output: 'TOOL OUTPUT. ', result: 'TOOL RESULT. ' })
  await run.emit('interim_assistant', { text: 'Still writing the second sentence.', already_streamed: true })
  await run.emit('token', { text: 'After the tool. ' })
  await run.emit('interim_assistant', { text: 'Reasoning echo.', reasoning_echo: true })
  await vi.waitFor(() => { expect(spoken()).toEqual(['Hello there.', 'Still writing the second sentence.']) })
  await run.emit('done', { session: {} })
  // A later synthesis finishing first waits for the earlier part; the third segment waits for a free slot.
  held[1]!.answer()
  held[0]!.answer()
  const res = await response
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe('audio/mpeg')
  const body = audioReader(res)
  expect(await body.until('<Hello there.>')).toMatch(/^<Hello there\.>/)
  await vi.waitFor(() => { expect(spoken()).toHaveLength(3) })
  held[2]!.answer()
  expect(await body.rest()).toBe('<Hello there.><Still writing the second sentence.><After the tool.>')
  expect(maxRunning()).toBe(2)
  await run.close()
})

it.each([
  ['performs the audio tags clients never see with a v4 ElevenLabs voice', { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_v4' } }, ['[laughs] Hello there.', '[whispers] Goodbye.']],
  ['drops them for a voice that would read them aloud', { provider: 'edge' }, ['Hello there.', 'Goodbye.']],
])('%s (TAL-2903)', async (_case, tts, expected) => {
  const { s, sid, spoken } = await boot({ autoAnswer: true, tts, dialogue: 'echo' })
  const run = await liveRun(s, sid)
  const emit = proseRun(run)
  const response = s.get(`/api/sessions/${sid}/speech`)
  for (const text of ['[la', 'ughs] Hello there. [whis', 'pers] Goodbye.']) await emit('token', { text })
  await emit('done', { session: {} })
  expect((await response).status).toBe(200)
  await vi.waitFor(() => { expect(spoken()).toEqual(expected) })
  await run.close()
})

it('writes the first part while the turn is still running', async () => {
  const { s, sid, held } = await boot()
  const run = await liveRun(s, sid)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'First sentence. ' })
  await vi.waitFor(() => { expect(held).toHaveLength(1) })
  held[0]!.answer()
  const body = audioReader(await response)
  expect(await body.until('<First sentence.>')).toBe('<First sentence.>')
  expect(s.deps.registry.activeRunStreamForSession(sid)).toBe('live')
  await run.emit('token', { text: 'Second one.' })
  await run.emit('done', { session: {} })
  await vi.waitFor(() => { expect(held).toHaveLength(2) })
  held[1]!.answer()
  expect(await body.rest()).toBe('<First sentence.><Second one.>')
  await run.close()
})

it('a client disconnect cancels in-flight and pending synthesis', async () => {
  const { s, sid, held, sidecar } = await boot()
  const run = await liveRun(s, sid)
  const client = new AbortController()
  const response = s.get(`/api/sessions/${sid}/speech`, { signal: client.signal }).catch(() => null)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'One. ' })
  await vi.waitFor(() => { expect(held).toHaveLength(1) })
  await run.emit('token', { text: `${'Two is long. '.repeat(20)}Three. ${'Four is long. '.repeat(20)}` })
  await vi.waitFor(() => { expect(held).toHaveLength(2) })
  client.abort()
  await response
  await subscribed(run.channel, 0)
  await vi.waitFor(() => { expect(held.every((call) => call.signal?.aborted)).toBe(true) })
  expect(sidecar.calls.filter((call) => call.method === 'tts.synthesize')).toHaveLength(2)
  await run.close()
})

it.each(['cancel', 'apperror'])('a turn stop ending in %s cancels pending synthesis and ends the stream after the parts already written', async (terminal) => {
  const { s, sid, held, sidecar } = await boot()
  const run = await liveRun(s, sid)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'Before the stop. ' })
  await vi.waitFor(() => { expect(held).toHaveLength(1) })
  held[0]!.answer()
  const body = audioReader(await response)
  await body.until('<Before the stop.>')
  await run.emit('token', { text: `${'Long enough to send. '.repeat(15)}Pending. ${'Also long enough to wait. '.repeat(15)}` })
  await vi.waitFor(() => { expect(held).toHaveLength(3) })
  s.deps.registry.cancelled.add('live')
  await run.emit(terminal, { type: 'cancelled', terminal_state: 'cancelled' })
  expect(await body.rest()).toBe('<Before the stop.>')
  expect(held.slice(1).every((call) => call.signal?.aborted)).toBe(true)
  expect(sidecar.calls.filter((call) => call.method === 'tts.synthesize')).toHaveLength(3)
  await run.close()
})

it('a second request for the session closes the first', async () => {
  const { s, sid, held } = await boot()
  const run = await liveRun(s, sid)
  const first = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'Heard once. ' })
  await vi.waitFor(() => { expect(held).toHaveLength(1) })
  held[0]!.answer()
  const older = audioReader(await first)
  await older.until('<Heard once.>')
  await run.emit('token', { text: 'In flight for the old stream. ' })
  await run.emit('tool', { id: 'call-1', name: 'search' })
  await vi.waitFor(() => { expect(held).toHaveLength(2) })
  const second = s.get(`/api/sessions/${sid}/speech`)
  expect(await older.rest()).toBe('<Heard once.>')
  expect(held[1]!.signal?.aborted).toBe(true)
  await run.emit('done', { session: {} })
  // The newer stream starts from the run's journal: the whole reply so far.
  await vi.waitFor(() => { expect(held.map((call) => call.text).slice(2)).toEqual(['Heard once.', 'In flight for the old stream.']) })
  held[2]!.answer()
  held[3]!.answer()
  expect(await audioReader(await second).rest()).toBe('<Heard once.><In flight for the old stream.>')
  await run.close()
})

it.each(['done', 'cancel'])('?turn= streams the whole reply of a turn that ended in %s, not the newer run the session has active (TAL-3166)', async (terminal) => {
  const { s, sid } = await boot({ autoAnswer: true })
  const writer = await s.deps.journal.writer(sid, 'past-turn')
  for (const [event, payload] of [
    ['token', { text: 'Looking it up. ' }], ['tool', { id: 'c1', name: 'search' }], ['tool_complete', { id: 'c1', output: 'RESULT.' }],
    ['token', { text: 'Found it. It is ' }], ['token', { text: 'here' }], [terminal, {}],
  ] as const) await writer.appendSseEvent(event, payload)
  await writer.close()
  const newer = await liveRun(s, sid, 'newer-turn')
  await newer.emit('token', { text: 'The newer answer. ' })
  await newer.emit('done', { session: {} })
  const res = await s.get(`/api/sessions/${sid}/speech?turn=past-turn`)
  expect(res.status).toBe(200)
  expect(await audioReader(res).rest()).toBe('<Looking it up.><Found it. It is here>')
  await newer.close()
})

it('answers 409 speech_stream_unsupported with no audio when the provider returns WAV', async () => {
  const { s, sid, held } = await boot()
  const run = await liveRun(s, sid)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'Not streamable. ' })
  await vi.waitFor(() => { expect(held).toHaveLength(1) })
  held[0]!.answer('wav')
  const res = await response
  expect(res.status).toBe(409)
  expect(res.headers.get('content-type')).toContain('application/json')
  expect(await res.json()).toEqual(fixture.speech_stream_unsupported)
  await run.close()
})

it('a synthesis failure while the turn runs cuts the stream off at once, cancelling the other synthesis, and tells Talk why without the provider error', async () => {
  const { s, sid, held } = await boot()
  const run = await liveRun(s, sid)
  const feeds = sessionFeeds(s, sid)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'Spoken. ' })
  await vi.waitFor(() => { expect(held).toHaveLength(1) })
  held[0]!.answer()
  const body = audioReader(await response)
  await body.until('<Spoken.>')
  await run.emit('token', { text: 'Fails. ' })
  await run.emit('tool', { id: 'call-1', name: 'search' })
  await run.emit('token', { text: 'Still in flight. ' })
  await run.emit('tool', { id: 'call-2', name: 'search' })
  await vi.waitFor(() => { expect(held).toHaveLength(3) })
  held[1]!.fail(new SidecarError('private provider detail', { condition: 'tts_failed' }))
  // The turn has not ended: the stream stops following it and cancels the other synthesis.
  await vi.waitFor(() => { expect(held[2]!.signal?.aborted).toBe(true) })
  await subscribed(run.channel, 0)
  // TAL-3085: the response is aborted, never ended cleanly, so no client takes the first sentence for the whole reply.
  await expect(body.rest()).rejects.toThrow()
  expect(body.text).toBe('<Spoken.>')
  expect(feeds.talk()).toEqual([{ event: 'speech_failed', data: { session_id: sid, turn_id: 'live', condition: 'tts_failed' } }])
  expect(feeds.plain()).toEqual([])
  expect(s.logs.some((line) => line.includes('private provider detail'))).toBe(true)
  await run.close()
})

it('a synthesis failure before any audio answers at once like /api/tts, without the provider error', async () => {
  const { s, sid, held } = await boot()
  const run = await liveRun(s, sid)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'Fails first. ' })
  await vi.waitFor(() => { expect(held).toHaveLength(1) })
  held[0]!.fail(new SidecarError('private provider detail', { condition: 'tts_failed' }))
  await subscribed(run.channel, 0)
  const res = await response
  expect(res.status).toBe(502)
  expect(await res.json()).toEqual(fixture.tts_failed)
  expect(s.deps.registry.activeRunStreamForSession(sid)).toBe('live')
  await run.close()
})

it.each(['tts_quota_exceeded', 'tts_auth_failed'] as const)('a %s refusal before any audio answers 503 with its condition, without the provider error (TAL-3085)', async (condition) => {
  const { s, sid, held } = await boot()
  const run = await liveRun(s, sid)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'Refused. ' })
  await vi.waitFor(() => { expect(held).toHaveLength(1) })
  held[0]!.fail(new SidecarError('private provider detail', { condition }))
  const res = await response
  expect(res.status).toBe(503)
  expect(await res.json()).toEqual(fixture[condition])
  await run.close()
})

it('does not consult the /api/tts limiter', async () => {
  const { s, sid } = await boot({ autoAnswer: true })
  const limited = vi.spyOn(s.deps.ttsLimiter, 'limited').mockReturnValue(true)
  const run = await liveRun(s, sid)
  await run.emit('token', { text: 'Unlimited.' })
  await run.emit('done', { session: {} })
  const res = await s.get(`/api/sessions/${sid}/speech?turn=live`)
  expect(await audioReader(res).rest()).toBe('<Unlimited.>')
  expect(limited).not.toHaveBeenCalled()
  await run.close()
})

it('answers 404 no_live_turn for a session with no running turn', async () => {
  const { s, sid } = await boot()
  const res = await s.get(`/api/sessions/${sid}/speech`)
  expect(res.status).toBe(404)
  expect(await res.json()).toEqual(fixture.no_live_turn)
})

it('bounds each client to two speech streams across its sessions; a newer request for a session keeps its slot', async () => {
  const { s, held, sidecar } = await boot()
  const sessions = await Promise.all([0, 1, 2].map(async () => (await s.deps.sessionStore.newSession()).session_id))
  const runs = await Promise.all(sessions.map((sid, index) => liveRun(s, sid, `live-${String(index)}`)))
  const open = sessions.slice(0, 2).map((sid) => s.get(`/api/sessions/${sid}/speech`))
  await Promise.all(runs.slice(0, 2).map((run) => subscribed(run.channel, 1)))
  // The third session's turn has nothing to say, so an admitted stream would answer 204 at once.
  await runs[2]!.emit('done', { session: {} })
  const refused = await s.get(`/api/sessions/${sessions[2]!}/speech`)
  expect(refused.status).toBe(429)
  expect(await refused.json()).toEqual(fixture.speech_stream_limit)
  expect(runs[2]!.channel.subscriberCount).toBe(0)
  // Superseding the first session's stream is not a third stream.
  const newer = s.get(`/api/sessions/${sessions[0]!}/speech`)
  // The older stream unsubscribes before it answers, so a single subscriber after it ends is the newer one.
  expect((await open[0]!).status).toBe(204)
  await subscribed(runs[0]!.channel, 1)
  await runs[0]!.emit('token', { text: 'Newer stream.' })
  await runs[0]!.emit('done', { session: {} })
  await vi.waitFor(() => { expect(held.map((call) => call.text)).toEqual(['Newer stream.']) })
  held[0]!.answer()
  expect(await audioReader(await newer).rest()).toBe('<Newer stream.>')
  expect(sidecar.calls.filter((call) => call.method === 'tts.synthesize')).toHaveLength(1)
  await runs[1]!.emit('done', { session: {} })
  expect((await open[1]!).status).toBe(204)
  await Promise.all(runs.map((run) => run.close()))
})

it('streams an ElevenLabs v4 Turbo reply over one dialogue stream, each sentence pushed once in text order, audio written as it arrives (TAL-2907)', async () => {
  const { s, sid, dialogues, sidecar } = await boot({ tts: V4_TURBO, dialogue: 'hold' })
  const run = await liveRun(s, sid)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'First sentence. Still writ' })
  await vi.waitFor(() => { expect(dialogues[0]?.pushed).toEqual(['First sentence.']) })
  dialogues[0]!.audio('First sentence.')
  // The first audio is written before the reply's second sentence exists.
  const body = audioReader(await response)
  expect(await body.until('{First sentence.}')).toBe('{First sentence.}')
  const long = 'A sentence long enough to group. '.repeat(4).trim()
  await run.emit('token', { text: `ing the second. ${long} Before the tool` })
  await run.emit('tool', { id: 'call-1', name: 'search' })
  await run.emit('tool_complete', { id: 'call-1', output: 'TOOL OUTPUT.' })
  await run.emit('token', { text: 'After the tool. ' })
  await run.emit('done', { session: {} })
  await vi.waitFor(() => { expect(dialogues[0]!.ended).toBe(true) })
  // No 250-character grouping: every sentence alone, the cut before the tool call included.
  expect(dialogues[0]!.pushed).toEqual(['First sentence.', 'Still writing the second.', ...long.split(/(?<=\.) /), 'Before the tool', 'After the tool.'])
  expect(await body.rest()).toBe('{First sentence.}')
  expect(dialogues).toHaveLength(1)
  expect(dialogues[0]!.outputFormat).toBe('mp3_44100_128')
  expect((await response).headers.get('content-type')).toBe('audio/mpeg')
  expect(sidecar.calls.filter((call) => call.method === 'tts.synthesize')).toEqual([])
  await run.close()
})

it('format=pcm streams a websocket voice as raw 24 kHz mono PCM (TAL-3141)', async () => {
  const { s, sid, dialogues } = await boot({ tts: FLASH, dialogue: 'echo' })
  const run = await liveRun(s, sid)
  await run.emit('token', { text: 'Raw samples. ' })
  await run.emit('done', { session: {} })
  const res = await s.get(`/api/sessions/${sid}/speech?turn=live&format=pcm`)
  expect([res.headers.get('content-type'), res.headers.get('x-audio-sample-rate'), res.headers.get('x-audio-channels')]).toEqual(['audio/pcm', '24000', '1'])
  expect(await audioReader(res).rest()).toBe('{Raw samples.}')
  expect(dialogues.map((dialogue) => dialogue.outputFormat)).toEqual(['pcm_24000'])
  await run.close()
})

it.each([
  ['a voice that speaks per segment', { provider: 'edge' }, 'echo'],
  ['a websocket refused before it opens', V4_TURBO, 'refuse'],
] as const)('format=pcm answers MP3 from %s (TAL-3141)', async (_case, tts, dialogue) => {
  const { s, sid } = await boot({ autoAnswer: true, tts, dialogue })
  const run = await liveRun(s, sid)
  await run.emit('token', { text: 'Still MP3. ' })
  await run.emit('done', { session: {} })
  const res = await s.get(`/api/sessions/${sid}/speech?turn=live&format=pcm`)
  expect([res.headers.get('content-type'), res.headers.get('x-audio-sample-rate')]).toEqual(['audio/mpeg', null])
  expect(await audioReader(res).rest()).toBe('<Still MP3.>')
  await run.close()
})

it('refuses a format other than mp3 or pcm (TAL-3141)', async () => {
  const { s, sid } = await boot({ tts: V4_TURBO, dialogue: 'echo' })
  const res = await s.get(`/api/sessions/${sid}/speech?format=wav`)
  expect([res.status, await res.json()]).toEqual([400, { error: 'format must be mp3 or pcm' }])
})

// Edge, the default here, is every other test's path.
it.each([
  ['OpenAI', { provider: 'openai' }],
  ['ElevenLabs Multilingual v2', { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_multilingual_v2' } }],
])('%s speaks per segment, never over a dialogue stream (TAL-2907)', async (_engine, tts) => {
  const { s, sid, sidecar } = await boot({ autoAnswer: true, tts, dialogue: 'echo' })
  const run = await liveRun(s, sid)
  await run.emit('token', { text: 'Per segment.' })
  await run.emit('done', { session: {} })
  expect(await audioReader(await s.get(`/api/sessions/${sid}/speech?turn=live`)).rest()).toBe('<Per segment.>')
  expect(sidecar.calls.filter((call) => call.method === 'tts.dialogue_stream')).toEqual([])
  await run.close()
})

it('?turn= replays a finished turn over the dialogue stream for ElevenLabs v3 (TAL-2907)', async () => {
  const { s, sid } = await boot({ tts: { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_v3' } }, dialogue: 'echo' })
  const writer = await s.deps.journal.writer(sid, 'past-turn')
  for (const [event, payload] of [['token', { text: 'Looking it up. ' }], ['tool', { id: 'c1', name: 'search' }], ['token', { text: 'Found it.' }], ['done', {}]] as const) await writer.appendSseEvent(event, payload)
  await writer.close()
  const res = await s.get(`/api/sessions/${sid}/speech?turn=past-turn`)
  expect(await audioReader(res).rest()).toBe('{Looking it up.}{Found it.}')
})

it.each([
  ['refused before it opens', 'refuse'],
  ['failing before its first audio', 'hold'],
] as const)('a dialogue stream %s falls back to per-segment synthesis for the same turn (TAL-2907)', async (_case, dialogue) => {
  const { s, sid, dialogues, held } = await boot({ tts: V4_TURBO, dialogue })
  const run = await liveRun(s, sid)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'Said once. ' })
  if (dialogue === 'hold') {
    await vi.waitFor(() => { expect(dialogues[0]?.pushed).toEqual(['Said once.']) })
    dialogues[0]!.fail(new SidecarError('private provider detail', { condition: 'tts_failed' }))
  }
  // The per-segment path reads the turn again from its journal.
  await vi.waitFor(() => { expect(held.map((call) => call.text)).toEqual(['Said once.']) })
  held[0]!.answer()
  const body = audioReader(await response)
  expect(await body.until('<Said once.>')).toBe('<Said once.>')
  await run.emit('token', { text: 'Then per segment.' })
  await run.emit('done', { session: {} })
  await vi.waitFor(() => { expect(held).toHaveLength(2) })
  held[1]!.answer()
  expect(await body.rest()).toBe('<Said once.><Then per segment.>')
  expect(s.logs.some((line) => line.includes('private provider detail'))).toBe(true)
  await run.close()
})

it('a dialogue stream the provider refuses for good does not start again per segment (TAL-3085)', async () => {
  const { s, sid, dialogues, held } = await boot({ tts: V4_TURBO, dialogue: 'hold', autoAnswer: true })
  const run = await liveRun(s, sid)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'Never spoken. ' })
  await vi.waitFor(() => { expect(dialogues[0]?.pushed).toEqual(['Never spoken.']) })
  dialogues[0]!.fail(new SidecarError('private provider detail', { condition: 'tts_quota_exceeded' }))
  const res = await response
  expect(res.status).toBe(503)
  expect(await res.json()).toEqual(fixture.tts_quota_exceeded)
  expect(held).toEqual([])
  await run.close()
})

it('a dialogue stream failure after audio cuts the response off and tells Talk the condition, without the provider error (TAL-2907, TAL-3085)', async () => {
  const { s, sid, dialogues, held } = await boot({ tts: V4_TURBO, dialogue: 'echo' })
  const run = await liveRun(s, sid)
  const feeds = sessionFeeds(s, sid)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'Spoken. ' })
  const body = audioReader(await response)
  await body.until('{Spoken.}')
  dialogues[0]!.fail(new SidecarError('private provider detail', { condition: 'tts_quota_exceeded' }))
  await expect(body.rest()).rejects.toThrow()
  expect(body.text).toBe('{Spoken.}')
  expect(feeds.talk()).toEqual([{ event: 'speech_failed', data: { session_id: sid, turn_id: 'live', condition: 'tts_quota_exceeded' } }])
  await subscribed(run.channel, 0)
  expect(held).toEqual([])
  expect(s.logs.some((line) => line.includes('private provider detail'))).toBe(true)
  await run.close()
})

it.each(['disconnect', 'stop', 'replace'])('a %s cancels the dialogue stream (TAL-2907)', async (exit) => {
  const { s, sid, dialogues } = await boot({ tts: V4_TURBO, dialogue: 'echo' })
  const run = await liveRun(s, sid)
  const client = new AbortController()
  const response = s.get(`/api/sessions/${sid}/speech`, { signal: client.signal })
  await subscribed(run.channel, 1)
  await run.emit('token', { text: 'Before the exit. ' })
  const body = audioReader(await response)
  await body.until('{Before the exit.}')
  if (exit === 'disconnect') client.abort()
  else if (exit === 'stop') { s.deps.registry.cancelled.add('live'); await run.emit('cancel', { type: 'cancelled', terminal_state: 'cancelled' }) }
  else void s.get(`/api/sessions/${sid}/speech`).catch(() => null)
  await vi.waitFor(() => { expect(dialogues[0]!.signal?.aborted).toBe(true) })
  expect(dialogues[0]!.ended).toBe(false)
  if (exit !== 'disconnect') expect(await body.rest()).toBe('{Before the exit.}')
  await run.close()
})

it('a request past the two-stream limit opens no dialogue stream (TAL-2907)', async () => {
  const { s, sidecar } = await boot({ tts: V4_TURBO, dialogue: 'hold' })
  const sessions = await Promise.all([0, 1, 2].map(async () => (await s.deps.sessionStore.newSession()).session_id))
  const runs = await Promise.all(sessions.map((sid, index) => liveRun(s, sid, `live-${String(index)}`)))
  const open = sessions.slice(0, 2).map((sid) => s.get(`/api/sessions/${sid}/speech`))
  await Promise.all(runs.slice(0, 2).map((run) => subscribed(run.channel, 1)))
  await vi.waitFor(() => { expect(sidecar.calls.filter((call) => call.method === 'tts.dialogue_stream')).toHaveLength(2) })
  expect((await s.get(`/api/sessions/${sessions[2]!}/speech`)).status).toBe(429)
  expect(sidecar.calls.filter((call) => call.method === 'tts.dialogue_stream')).toHaveLength(2)
  for (const run of runs.slice(0, 2)) await run.emit('done', { session: {} })
  expect((await Promise.all(open)).map((res) => res.status)).toEqual([204, 204])
  await Promise.all(runs.map((run) => run.close()))
})

it('streams an ElevenLabs Flash v2.5 reply word by word, audio tags dropped, what waits flushed at a tool call (TAL-3139)', async () => {
  const { s, sid, dialogues, sidecar } = await boot({ tts: FLASH, dialogue: 'hold' })
  const run = await liveRun(s, sid)
  const emit = proseRun(run)
  const response = s.get(`/api/sessions/${sid}/speech`)
  await subscribed(run.channel, 1)
  await emit('token', { text: '[laughs] Sure, I can' })
  await vi.waitFor(() => { expect(dialogues[0]?.pushed).toEqual(['Sure, I']) })
  dialogues[0]!.audio('Sure, I')
  const body = audioReader(await response)
  expect(await body.until('{Sure, I}')).toBe('{Sure, I}')
  // Emphasis is never cut open, and a line's first word waits for its second.
  for (const text of [' check **the logs', '** now.\n- One', ' item']) await emit('token', { text })
  await run.emit('tool', { id: 'call-1', name: 'search' })
  await emit('token', { text: 'After the tool.' })
  await run.emit('done', { session: {} })
  await vi.waitFor(() => { expect(dialogues[0]!.ended).toBe(true) })
  expect(dialogues[0]!.pushed).toEqual(['Sure, I', 'can check', '**the logs** now.', '- One', 'item', 'After the', 'tool.'])
  expect(dialogues[0]!.flushed).toEqual([5, 7])
  expect(await body.rest()).toBe('{Sure, I}')
  expect(sidecar.calls.filter((call) => call.method === 'tts.synthesize' || call.method === 'text.spoken')).toEqual([])
  await run.close()
})

/**
 * A voice turn through `POST /api/chat/start` whose Agent writes `reply` as one token, then waits for `finish`, which
 * fails the turn when given an error.
 */
async function voiceTurn(s: TestServer, sidecar: FakeSidecar, sid: string) {
  let written!: () => void
  const writing = new Promise<void>((resolve) => { written = resolve })
  let finish!: (error?: Error) => void
  const finished = new Promise<Error | undefined>((resolve) => { finish = resolve })
  let reply = (_text: string): void => undefined
  sidecar.respond('chat.start', async (params, emitFrame, opts) => {
    reply = (text) => { emitFrame({ event: 'token', data: { text } }) }
    written()
    const error = await Promise.race([finished, new Promise<undefined>((resolve) => { opts.signal?.addEventListener('abort', () => { resolve(undefined) }, { once: true }) })])
    if (error) throw error
    return chatResult([...params.conversation_history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Warm already.' }])
  })
  sidecar.respond('chat.interrupt', () => ({ ok: true, pending_steer: '' }))
  const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Hello?', voice_turn: true }))
  await writing
  return { streamId: String(start.stream_id), reply: (text: string) => { reply(text) }, finish }
}

it('opens a voice turn\'s socket at its admission, and the turn\'s speech request speaks over it (TAL-3139)', async () => {
  const { s, sid, sidecar, dialogues } = await boot({ tts: V4_TURBO, dialogue: 'echo' })
  const turn = await voiceTurn(s, sidecar, sid)
  // Open before the client asks for the reply's audio, in the PCM Talk mode asks for (TAL-3141).
  await vi.waitFor(() => { expect(dialogues).toHaveLength(1) })
  expect(dialogues[0]!.outputFormat).toBe('pcm_24000')
  const response = s.get(`/api/sessions/${sid}/speech?turn=${turn.streamId}&format=pcm`)
  turn.reply('Warm already. ')
  const body = audioReader(await response)
  expect(await body.until('{Warm already.}')).toBe('{Warm already.}')
  turn.finish()
  expect(await body.rest()).toBe('{Warm already.}')
  expect(dialogues).toHaveLength(1)
  expect(dialogues[0]!.ended).toBe(true)
  expect(sidecar.calls.filter((call) => call.method === 'text.spoken')).toEqual([])
})

it('an MP3 speech request closes the voice turn\'s PCM socket and opens its own (TAL-3141)', async () => {
  const { s, sid, sidecar, dialogues } = await boot({ tts: V4_TURBO, dialogue: 'echo' })
  const turn = await voiceTurn(s, sidecar, sid)
  await vi.waitFor(() => { expect(dialogues).toHaveLength(1) })
  const response = s.get(`/api/sessions/${sid}/speech?turn=${turn.streamId}`)
  await vi.waitFor(() => { expect(dialogues).toHaveLength(2) })
  expect([dialogues[0]!.signal?.aborted, dialogues[1]!.outputFormat]).toEqual([true, 'mp3_44100_128'])
  turn.reply('Own socket. ')
  turn.finish()
  const res = await response
  expect(res.headers.get('content-type')).toBe('audio/mpeg')
  expect(await audioReader(res).rest()).toBe('{Own socket.}')
})

it('a newer speech request for the session still supersedes one that adopted the turn\'s socket (TAL-3139)', async () => {
  const { s, sid, sidecar, dialogues } = await boot({ tts: V4_TURBO, dialogue: 'echo' })
  const turn = await voiceTurn(s, sidecar, sid)
  await vi.waitFor(() => { expect(dialogues).toHaveLength(1) })
  const first = s.get(`/api/sessions/${sid}/speech?turn=${turn.streamId}&format=pcm`)
  turn.reply('Adopted. ')
  const older = audioReader(await first)
  await older.until('{Adopted.}')
  const newer = s.get(`/api/sessions/${sid}/speech?turn=${turn.streamId}&format=pcm`)
  // The newer request ends the older stream before it opens its own socket.
  await vi.waitFor(() => { expect(dialogues).toHaveLength(2) })
  expect(dialogues[0]!.signal?.aborted).toBe(true)
  expect(await older.rest()).toBe('{Adopted.}')
  turn.finish()
  expect(await audioReader(await newer).rest()).toBe('{Adopted.}')
})

it.each(['a Stop', 'a failure', 'an end before its request'])('closes a voice turn\'s unclaimed socket on %s (TAL-3139)', async (exit) => {
  const { s, sid, sidecar, dialogues } = await boot({ tts: V4_TURBO, dialogue: 'echo' })
  const turn = await voiceTurn(s, sidecar, sid)
  await vi.waitFor(() => { expect(dialogues).toHaveLength(1) })
  if (exit === 'a Stop') expect(await json(await s.get(`/api/chat/cancel?stream_id=${turn.streamId}`))).toMatchObject({ cancelled: true })
  else turn.finish(exit === 'a failure' ? new SidecarError('the provider failed', { condition: 'agent_failed' }) : undefined)
  await s.deps.turns.finished(turn.streamId)
  await vi.waitFor(() => { expect(dialogues[0]!.signal?.aborted).toBe(true) })
  expect(dialogues[0]!.ended).toBe(false)
})

it('closes a voice turn\'s socket its speech request never claims after 15 seconds, freeing its slot (TAL-3139)', async () => {
  const { s, sidecar, dialogues } = await boot({ tts: V4_TURBO, dialogue: 'hold' })
  const sessions = await Promise.all([0, 1, 2, 3].map(async () => (await s.deps.sessionStore.newSession()).session_id))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const turns = [await voiceTurn(s, sidecar, sessions[0]!), await voiceTurn(s, sidecar, sessions[1]!)]
    // `vi.waitFor` would move the faked clock.
    while (dialogues.length < 2) await new Promise((resolve) => setImmediate(resolve))
    // Both slots are held, so a third voice turn opens nothing ahead of its request.
    turns.push(await voiceTurn(s, sidecar, sessions[2]!))
    expect(sidecar.calls.filter((call) => call.method === 'tts.dialogue_stream')).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(WARM_SPEECH_TTL_MS - 1)
    expect(dialogues.map((dialogue) => dialogue.signal?.aborted)).toEqual([false, false])
    await vi.advanceTimersByTimeAsync(1)
    expect(dialogues.map((dialogue) => dialogue.signal?.aborted)).toEqual([true, true])
    turns.push(await voiceTurn(s, sidecar, sessions[3]!))
    while (dialogues.length < 3) await new Promise((resolve) => setImmediate(resolve))
    for (const turn of turns) turn.finish()
    await Promise.all(turns.map((turn) => s.deps.turns.finished(turn.streamId)))
  } finally {
    vi.useRealTimers()
  }
})

it('a speech request for another session takes an unclaimed socket\'s slot instead of being refused (TAL-3139)', async () => {
  const { s, sidecar, dialogues } = await boot({ tts: V4_TURBO, dialogue: 'hold' })
  const sessions = await Promise.all([0, 1, 2].map(async () => (await s.deps.sessionStore.newSession()).session_id))
  const turns = [await voiceTurn(s, sidecar, sessions[0]!), await voiceTurn(s, sidecar, sessions[1]!)]
  await vi.waitFor(() => { expect(dialogues).toHaveLength(2) })
  const run = await liveRun(s, sessions[2]!, 'other')
  const response = s.get(`/api/sessions/${sessions[2]!}/speech`)
  await subscribed(run.channel, 1)
  expect(dialogues.slice(0, 2).filter((dialogue) => dialogue.signal?.aborted)).toHaveLength(1)
  expect(dialogues).toHaveLength(3)
  await run.emit('done', { session: {} })
  expect((await response).status).toBe(204)
  for (const turn of turns) turn.finish()
  await Promise.all(turns.map((turn) => s.deps.turns.finished(turn.streamId)))
  await run.close()
})

const TOOL_CALL = { id: 'look', type: 'function', function: { name: 'skill_view', arguments: '{}' } }
it.each([
  ['a reply the provider never streamed, with no tool call', [], [{ role: 'assistant', content: 'I hear you loud and clear. What are we working on?' }], '<I hear you loud and clear.><What are we working on?>'],
  ['a reply never streamed after an interim update and a tool call, each said once', [['interim_assistant', { text: 'Let me check.' }], ['tool', { name: 'skill_view', args: {}, tid: 'look' }]], [
    { role: 'assistant', content: 'Let me check.', tool_calls: [TOOL_CALL] }, { role: 'tool', tool_call_id: 'look', content: 'A skill.' },
    { role: 'assistant', content: 'Found it. You have three meetings.' },
  ], '<Let me check.><Found it. You have three meetings.>'],
  ['a streamed reply, said once', [['token', { text: 'Streamed ' }], ['token', { text: 'once.' }]], [{ role: 'assistant', content: 'Streamed once.' }], '<Streamed once.>'],
] as const)('speaks %s when the turn ends (TAL-3085)', async (_case, frames, reply, spoken) => {
  const { s, sid, sidecar } = await boot({ autoAnswer: true })
  sidecar.respond('chat.start', (params, emit) => {
    for (const [event, data] of frames) emit({ event, data })
    return chatResult([...params.conversation_history, { role: 'user', content: str(params.user_message) }, ...reply])
  })
  const { streamId } = await runTurn(s, sid, 'Hello?')
  const res = await s.get(`/api/sessions/${sid}/speech?turn=${streamId}`)
  expect(res.status).toBe(200)
  expect(await audioReader(res).rest()).toBe(spoken)
})

it('leaves a background wakeup that answers with its silence marker unsaid (TAL-3085)', async () => {
  const { s, sid, sidecar, held } = await boot({ autoAnswer: true })
  sidecar.respond('chat.start', (params, emit) => {
    emit({ event: 'token', data: { text: '[SILENT]' } })
    return chatResult([...params.conversation_history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: '[SILENT]' }])
  })
  const wakeup = await s.deps.turns.startServerTurn(await s.deps.sessionStore.get(sid), { msg: 'A task finished.', source: 'process_wakeup', voiceTurn: true })
  const streamId = String(wakeup.stream_id)
  await s.deps.turns.finished(streamId)
  expect((await s.get(`/api/sessions/${sid}/speech?turn=${streamId}`)).status).toBe(204)
  expect(held).toEqual([])
})

it('speaks a never-streamed reply with its audio tags, which no client sees (TAL-2903, TAL-3085)', async () => {
  const { s, sid, sidecar } = await boot({ tts: { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_v3' } }, dialogue: 'echo' })
  sidecar.respond('chat.start', (params) => chatResult([...params.conversation_history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: '[laughs] Got it.' }]))
  const { streamId, frames } = await runTurn(s, sid, 'Joke?', { body: { voice_turn: true } })
  expect(frames.find((frame) => frame.event === 'done')?.data).not.toHaveProperty('speech_text')
  const res = await s.get(`/api/sessions/${sid}/speech?turn=${streamId}`)
  expect(res.status).toBe(200)
  expect(await audioReader(res).rest()).toBe('{[laughs] Got it.}')
})

it('starts speaking at the first long enough clause, outside code, then keeps whole sentences (TAL-2921)', () => {
  const said: string[] = []
  const segmenter = new SpeechSegmenter((text) => said.push(text))
  segmenter.push('Sure, ')
  expect(said).toEqual([])
  segmenter.push('tomorrow you have three things, standup at nine, lunch at noon. Then the dentist.')
  segmenter.seal()
  expect(said).toEqual(['Sure, tomorrow you have three things,', 'standup at nine, lunch at noon. Then the dentist.'])

  const code: string[] = []
  const fenced = new SpeechSegmenter((text) => code.push(text))
  fenced.push('```\nconst values = [first, second, third, fourth] ')
  expect(code).toEqual([])
})
