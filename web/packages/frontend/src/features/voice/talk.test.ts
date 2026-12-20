import { afterEach, describe, expect, it, vi } from 'vitest'
import { beginFirstSend, bindFirstSend, endFirstSend } from '../chat/firstSend'
import { ApiError } from '../../schemas/common'
import { BargeInDetector, claimTalk, endTalk, getTalkSession, LISTEN_SAMPLE_MS, SAMPLE_MS, startTalk, TalkSession, type Heard, type SpeechPlaybackEvent, type TalkDeps, type TalkTiming, type TalkTurn, type VoiceActivity } from './talk'

/** Settles a promise the test resolves or rejects by hand. */
function held<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

interface Settle { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void }

/** Every dependency a fake that records its calls; timers fire only when the test fires them. */
function harness(timing: Partial<TalkTiming> = {}) {
  const calls: string[] = []
  const listens: { onText: (text: string, endOfSpeechMs?: number) => void; onEnd: (text: string, failed?: boolean) => void; heard: Heard | undefined; activity: VoiceActivity; stop: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> }[] = []
  /** The barge-in microphones, one per reply; the test sets what each hears and the clock. */
  const mics: { input: number | null; heard: Heard; take: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }[] = []
  const clock = { now: 0, level: 0 }
  const timers: { run: () => void; ms: number; at: number; cleared: boolean }[] = []
  const sends: { text: string; reply: ReturnType<typeof held<{ streamId: string; turnId?: string; startedAt?: number } | 'stopped'>> }[] = []
  const streams: Settle[] = []
  const playback: ((event: SpeechPlaybackEvent) => void)[] = []
  const tts: (Settle & { signal?: AbortSignal | undefined })[] = []
  const browser: Settle[] = []
  const deps: TalkDeps = {
    listen: (onText, onEnd, heard, activity) => { const l = { onText, onEnd, heard, activity, stop: vi.fn(), cancel: vi.fn() }; listens.push(l); calls.push('listen'); return l },
    send: (text) => { const reply = held<{ streamId: string; turnId?: string; startedAt?: number } | 'stopped'>(); sends.push({ text, reply }); return reply.promise },
    playStream: (sessionId, turnId, onActivity) => {
      calls.push(turnId ? `stream:${sessionId}:${turnId}` : `stream:${sessionId}`)
      const h = held()
      streams.push(h)
      playback.push(onActivity ?? (() => undefined))
      return h.promise
    },
    playTts: (text, ready, signal) => { if (ready?.() === false) return Promise.resolve(); calls.push(`tts:${text}`); const h = held(); tts.push({ ...h, signal }); return h.promise },
    speakBrowser: (text) => { calls.push(`browser:${text}`); const h = held(); browser.push(h); return h.promise },
    notice: () => calls.push('notice'),
    voiceNotice: (condition) => calls.push(`voiceNotice:${condition}`),
    stopAudio: () => calls.push('stopAudio'),
    tone: (on) => calls.push(`tone:${String(on)}`),
    wakeLock: (on) => calls.push(`wakeLock:${String(on)}`),
    warm: () => calls.push('warm'),
    release: () => calls.push('release'),
    timer: (run, ms) => { const t = { run, ms, at: clock.now + ms, cleared: false }; timers.push(t); return () => { t.cleared = true } },
    level: () => clock.level,
    bargeInMic: () => {
      const heard: Heard = { stream: {} as MediaStream, capture: null, discard: vi.fn() }
      const mic = { input: null as number | null, heard, take: vi.fn(() => heard), close: vi.fn() }
      mics.push(mic)
      calls.push('bargeInMic')
      return { level: () => mic.input, take: mic.take, close: mic.close }
    },
    stopTurn: (sessionId, streamId) => calls.push(`stopTurn:${sessionId}:${streamId}`),
    now: () => clock.now,
  }
  const session = new TalkSession(deps, { endOfSpeechMs: 3000, thinkingSound: true, ...timing }, 'full', 's1', () => undefined)
  const fire = (ms: number) => { const t = timers.filter((x) => !x.cleared && x.ms === ms).at(-1); if (!t) throw new Error(`no ${String(ms)} ms timer`); t.cleared = true; t.run() }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  const turn = (patch: Partial<TalkTurn> = {}) => session.turn({ streamId: 'run-1', text: '', done: false, failed: false, ...patch })
  /** Speak `text`, let the silence pass, and have the server admit the turn: by default as stream `run-1`, turn `turn-1`. */
  const ask = async (text: string, accepted: { streamId: string; turnId?: string } = { streamId: 'run-1', turnId: 'turn-1' }) => {
    const l = listens.at(-1)!
    l.onText(text)
    fire(3000)
    expect(l.stop).toHaveBeenCalled()
    l.onEnd(text)
    sends.at(-1)!.reply.resolve(accepted)
    await flush()
  }
  /** The current barge-in microphone hears `input` for `ms`, one reading every SAMPLE_MS. */
  const hear = (input: number | null, ms: number) => {
    for (let t = 0; t < ms; t += SAMPLE_MS) {
      const mic = mics.at(-1)
      if (mic) mic.input = input
      clock.now += SAMPLE_MS
      if (!timers.some((x) => !x.cleared && x.ms === SAMPLE_MS)) return
      fire(SAMPLE_MS)
    }
  }
  /** Each silence timer's length and whether it was replaced, without the listen's level readings. */
  const silences = () => timers.filter((t) => t.ms !== LISTEN_SAMPLE_MS).map((t) => [t.ms, t.cleared])
  /** `ms` pass while the microphone stays at `level`: every timer due by then fires at its own time, in order. */
  const elapse = (ms: number, level: number) => {
    clock.level = level
    const end = clock.now + ms
    for (;;) {
      const due = timers.filter((t) => !t.cleared && t.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      clock.now = due.at
      due.cleared = true
      due.run()
    }
    clock.now = end
  }
  return { session, calls, listens, timers, sends, streams, tts, browser, mics, clock, fire, flush, turn, ask, hear, elapse, silences, playback }
}

describe('Talk mode loop (TAL-2855)', () => {
  it('speaks a check-in in the silent gap after a heads-up and keeps the reply stream', async () => {
    const { session, calls, streams, tts, turn, ask, flush, playback } = harness()
    await ask('Check the timetable')
    turn({ text: 'I’ll look it up.' })
    const audio = playback[0]!
    audio('playing')
    session.receiveCheckin({ session_id: 's1', work_id: 'run-1', text: 'Drop while the heads-up plays.' })
    audio('waiting')
    session.receiveCheckin({ session_id: 's1', work_id: 'run-1', text: 'Still checking the timetable.' })
    expect(calls.filter((call) => call.startsWith('tts:'))).toEqual(['tts:Still checking the timetable.'])
    expect(session.state.replyText).toBe('Still checking the timetable.')

    audio('ready')
    expect(tts[0]?.signal?.aborted).toBe(true)
    expect(session.state.replyText).toBe('I’ll look it up.')
    expect(calls).not.toContain('stopAudio')
    turn({ text: 'The station opens at nine.', done: true })
    audio('playing')
    expect(session.state).toMatchObject({ phase: 'speaking', replyText: 'The station opens at nine.' })
    expect(streams).toHaveLength(1)
    streams[0]!.resolve()
    await flush()
    expect(session.state.phase).toBe('listening')
  })

  it('starts listening with the wake lock held and the speech engine warmed', () => {
    const { session, calls } = harness()
    expect(session.state).toMatchObject({ phase: 'listening', size: 'full', muted: false })
    expect(calls).toEqual(['wakeLock:true', 'warm', 'listen'])
  })

  it('sends only after end_of_speech_ms of silence; a shorter pause keeps listening', () => {
    const { session, listens, sends, silences, fire } = harness({ endOfSpeechMs: 1200 })
    const l = listens[0]!
    l.onText("What's on")
    expect(session.state.heard).toBe("What's on")
    l.onText("What's on my calendar")
    // The pause after the first words was shorter than the silence window: its timer was replaced, nothing was sent.
    expect(silences()).toEqual([[1200, true], [1200, false]])
    expect(l.stop).not.toHaveBeenCalled()
    fire(1200)
    expect(l.stop).toHaveBeenCalledOnce()
    l.onEnd("What's on my calendar tomorrow?")
    expect(sends.map((s) => s.text)).toEqual(["What's on my calendar tomorrow?"])
    expect(session.state).toMatchObject({ phase: 'thinking', question: "What's on my calendar tomorrow?", heard: '' })
  })

  it('waits the end_of_speech_ms the server sent with the latest partial, else the session timing (TAL-3138)', () => {
    const { listens, sends, silences, fire } = harness({ endOfSpeechMs: 1200 })
    const l = listens[0]!
    l.onText('Book a table for the', 1200)
    l.onText('Book a table for two', 500)
    // Words that read as finished end the turn after the server's shorter pause.
    expect(silences()).toEqual([[1200, true], [500, false]])
    l.onText('Book a table for two at')
    // A partial without the server's timing (an older server) waits the session's own end_of_speech_ms.
    expect(silences()).toEqual([[1200, true], [500, true], [1200, false]])
    l.onText('Book a table for two at eight', 500)
    fire(500)
    expect(l.stop).toHaveBeenCalledOnce()
    l.onEnd('Book a table for two at eight.')
    expect(sends.map((s) => s.text)).toEqual(['Book a table for two at eight.'])
  })

  it('keeps recording while the microphone still hears a voice, then stops once after the latest partial’s pause (TAL-3163)', () => {
    const { listens, sends, elapse } = harness({ endOfSpeechMs: 3000 })
    const l = listens[0]!
    l.onText('Book a table for the', 1200)
    elapse(300, 0.8)
    l.onText('Book a table for two', 500)
    // Still speaking, with no new partial, well past the server's 500 ms pause.
    elapse(800, 0.8)
    expect(l.stop).not.toHaveBeenCalled()
    elapse(499, 0)
    expect(l.stop).not.toHaveBeenCalled()
    elapse(30, 0)
    expect(l.stop).toHaveBeenCalledOnce()
    l.onEnd('Book a table for two at eight.')
    elapse(5000, 0)
    expect(l.stop).toHaveBeenCalledOnce()
    expect(sends.map((s) => s.text)).toEqual(['Book a table for two at eight.'])
  })

  it('hands each listen the time since its microphone last heard a voice (TAL-3163)', () => {
    const { listens, elapse } = harness()
    const { activity } = listens[0]!
    elapse(200, 0)
    expect(activity.quietMs()).toBeNull()
    elapse(300, 0.8)
    elapse(400, 0)
    expect(activity.quietMs()).toBe(400)
  })

  it('never lets a muted or empty listen’s silence watch stop the listen that replaced it (TAL-3163)', () => {
    const { session, listens, sends, elapse } = harness()
    listens[0]!.onText('Remind me', 500)
    elapse(100, 0.8)
    session.mute()
    session.toggleMute()
    const second = listens[1]!
    second.onText('Remind me tomorrow', 1200)
    elapse(1199, 0)
    expect(second.stop).not.toHaveBeenCalled()
    elapse(1, 0)
    expect(second.stop).toHaveBeenCalledOnce()
    second.onEnd('')
    elapse(5000, 0.8)
    expect(listens).toHaveLength(3)
    expect([listens[0]!.stop, second.stop, listens[2]!.stop].map((stop) => stop.mock.calls.length)).toEqual([0, 1, 0])
    expect(sends).toHaveLength(0)
  })

  it('listens again after empty recognition without sending', () => {
    const { session, listens, sends, fire } = harness()
    listens[0]!.onEnd('  ')
    expect(session.state.phase).toBe('listening')
    fire(250)
    expect(listens).toHaveLength(2)
    expect(sends).toHaveLength(0)
  })

  it('plays the thinking tone only while waiting, and only with thinking_sound', async () => {
    const on = harness()
    await on.ask('Hi')
    expect(on.calls.filter((c) => c.startsWith('tone'))).toEqual(['tone:true'])
    on.turn({ text: 'Hello.' })
    expect(on.calls.filter((c) => c.startsWith('tone'))).toEqual(['tone:true', 'tone:false'])
    const off = harness({ thinkingSound: false })
    await off.ask('Hi')
    expect(off.calls.some((c) => c === 'tone:true')).toBe(false)
  })

  it('speaks the reply from the stream and listens again when playback and the turn have ended', async () => {
    const { session, calls, listens, streams, turn, flush, ask } = harness()
    await ask('Hi')
    turn({ text: 'Hello' })
    expect(session.state.phase).toBe('speaking')
    expect(calls).toContain('stream:s1:turn-1')
    turn({ text: 'Hello there.', done: true })
    expect(session.state.phase).toBe('speaking')
    streams[0]!.resolve()
    await flush()
    expect(session.state).toMatchObject({ phase: 'listening', question: '' })
    expect(listens).toHaveLength(2)
  })

  /** TAL-3166: the stream id stays the live events' and Stop's; only the speech request names the accepted turn. */
  it('asks for the accepted turn’s speech once, even when the turn finished first and a newer run is live', async () => {
    const { session, calls, listens, streams, turn, flush, ask } = harness()
    await ask('Hi')
    turn({ streamId: 'run-2', text: 'A newer run’s answer.' })
    expect(session.state).toMatchObject({ phase: 'thinking', replyText: '' })
    turn({ text: 'Hello there.', done: true })
    expect(calls.filter((call) => call.startsWith('stream:'))).toEqual(['stream:s1:turn-1'])
    expect(session.state).toMatchObject({ phase: 'speaking', replyText: 'Hello there.' })
    streams[0]!.resolve()
    await flush()
    expect(session.state.phase).toBe('listening')
    expect(listens).toHaveLength(2)
  })

  it('keeps an ordinary reply speaking until its turn ends, even when its audio drained first (TAL-3166)', async () => {
    const { session, listens, streams, turn, flush, ask } = harness()
    await ask('Hi')
    turn({ text: 'Hello' })
    streams[0]!.resolve()
    await flush()
    expect(session.state.phase).toBe('speaking')
    expect(listens).toHaveLength(1)
    turn({ text: 'Hello there.', done: true })
    await flush()
    expect(session.state.phase).toBe('listening')
    expect(listens).toHaveLength(2)
  })

  it('plays the session’s live turn when an older server accepted the send without a turn id', async () => {
    const { calls, turn, ask } = harness()
    await ask('Hi', { streamId: 'run-1' })
    turn({ text: 'Hello' })
    expect(calls.filter((call) => call.startsWith('stream:'))).toEqual(['stream:s1'])
  })

  it('plays a spoken server turn once and returns to listening', async () => {
    const { session, turn, calls, listens, streams, flush } = harness()
    const wakeup = { streamId: 'wake-1', turnId: 'wake-1', voiceTurn: true }
    turn(wakeup)
    turn(wakeup)
    expect(listens[0]!.cancel).toHaveBeenCalledOnce()
    expect(calls.filter((call) => call.startsWith('stream:'))).toEqual(['stream:s1:wake-1'])
    streams[0]!.resolve()
    await flush()
    expect(session.state.phase).toBe('listening')
    expect(listens).toHaveLength(2)
  })

  it('plays a spoken server turn after the active reply releases the audio player', async () => {
    const { ask, turn, calls, streams, flush } = harness()
    await ask('Hi')
    turn({ text: 'I am on it.', done: true })
    turn({ streamId: 'wake-1', turnId: 'wake-1', voiceTurn: true })
    expect(calls.filter((call) => call.startsWith('stream:'))).toEqual(['stream:s1:turn-1'])
    streams[0]!.resolve()
    await flush()
    expect(calls.filter((call) => call.startsWith('stream:'))).toEqual(['stream:s1:turn-1', 'stream:s1:wake-1'])
  })

  it.each([false, true])('plays a fast spoken wakeup without waiting for lost foreground events (wakeup before admission reply: %s)', async (earlyWakeup) => {
    const { turn, sends, listens, calls, streams, session, flush } = harness()
    const wakeup = { streamId: 'wake-1', turnId: 'wake-1', voiceTurn: true, startedAt: 2 }
    listens[0]!.onEnd('Find it')
    if (earlyWakeup) turn(wakeup)
    sends[0]!.reply.resolve({ streamId: 'run-1', startedAt: 1 })
    await flush()
    if (!earlyWakeup) turn(wakeup)
    expect(calls).toContain('stream:s1:wake-1')
    expect(calls.filter((call) => call.startsWith('tone:')).at(-1)).toBe('tone:false')
    streams[0]!.resolve()
    await flush()
    expect(session.state.phase).toBe('listening')
  })

  it('keeps the newer foreground reply when an earlier spoken wakeup arrives late', async () => {
    const { turn, calls, sends, listens, streams, flush } = harness()
    listens[0]!.onEnd('One more thing')
    sends[0]!.reply.resolve({ streamId: 'run-1', startedAt: 2 })
    await flush()
    turn({ text: 'Of course.' })
    const older = { streamId: 'wake-1', turnId: 'wake-1', voiceTurn: true, startedAt: 1 }
    turn(older)
    streams[0]!.resolve()
    await flush()
    expect(calls.filter((call) => call.startsWith('stream:'))).toEqual(['stream:s1'])
    turn({ text: 'Of course.', done: true })
    expect(calls.filter((call) => call.startsWith('stream:'))).toEqual(['stream:s1', 'stream:s1:wake-1'])
  })

  it('lets speech already heard by the microphone finish before a spoken server turn plays', () => {
    const { turn, calls, listens, sends, clock } = harness()
    clock.level = 0.5
    turn({ streamId: 'wake-1', turnId: 'wake-1', voiceTurn: true })
    expect(listens[0]!.cancel).not.toHaveBeenCalled()
    expect(calls).not.toContain('stream:s1:wake-1')
    listens[0]!.onEnd('Another question')
    expect(sends.map(({ text }) => text)).toEqual(['Another question'])
  })

  it('falls back to /api/tts after the turn when the stream cannot play, then to the browser voice', async () => {
    const { session, calls, streams, tts, browser, turn, flush, ask } = harness()
    await ask('Hi')
    turn({ text: 'Hello' })
    streams[0]!.reject(new Error('409 speech_stream_unsupported'))
    await flush()
    expect(calls.some((c) => c.startsWith('tts:'))).toBe(false)
    turn({ text: 'Hello there.', done: true })
    expect(calls).toContain('tts:Hello there.')
    tts[0]!.reject(new Error('503 tts_unconfigured'))
    await flush()
    expect(calls).toContain('browser:Hello there.')
    expect(session.state.phase).toBe('speaking')
    browser[0]!.resolve()
    await flush()
    expect(session.state.phase).toBe('listening')
  })

  /** TAL-3086: a provider that refused for good is not asked again through /api/tts this session. */
  it('speaks in the browser voice without /api/tts once the provider refuses for good, noticing the condition once', async () => {
    const { session, calls, streams, tts, browser, turn, flush, ask } = harness()
    const refused = new ApiError({ kind: 'http', status: 503, path: 'api/tts', message: 'refused', body: { error: 'The speech provider\'s quota is used up', condition: 'tts_quota_exceeded' } })
    await ask('Hi')
    turn({ text: 'Hello' })
    streams[0]!.reject(new Error('stream refused'))
    turn({ text: 'Hello there.', done: true })
    await flush()
    tts[0]!.reject(refused)
    await flush()
    browser[0]!.resolve()
    await flush()
    await ask('Again')
    turn({ text: 'Sure.' })
    streams[1]!.reject(new Error('stream refused'))
    turn({ text: 'Sure.', done: true })
    await flush()

    expect(calls.filter((c) => c.startsWith('tts:'))).toEqual(['tts:Hello there.'])
    expect(calls).toContain('browser:Sure.')
    expect(calls.filter((c) => c.startsWith('voiceNotice:'))).toEqual(['voiceNotice:tts_quota_exceeded'])
    expect(session.active).toBe(true)
  })

  /** TAL-3086: `speech_failed` cut the reply off after its first audio; the browser voice finishes it. */
  it('finishes a reply the server cut off mid-stream in the browser voice and listens again', async () => {
    const { session, calls, streams, browser, turn, flush, ask, playback } = harness()
    await ask('Hi')
    turn({ text: 'Hello' })
    playback[0]!('playing')
    session.speechFailed({ session_id: 's1', turn_id: 'turn-1', condition: 'tts_failed' })
    turn({ text: 'Hello there.', done: true })
    streams[0]!.resolve()
    await flush()

    expect(calls).toContain('browser:Hello there.')
    expect(calls.some((c) => c.startsWith('tts:'))).toBe(false)
    expect(calls).toContain('voiceNotice:tts_failed')
    expect(session.state.phase).toBe('speaking')
    browser[0]!.resolve()
    await flush()
    expect(session.state.phase).toBe('listening')
  })

  it('finishes a spoken wakeup the server cut off only once its turn ends, with the whole reply', async () => {
    const { session, calls, streams, turn, flush, playback } = harness()
    turn({ streamId: 'wake-1', turnId: 'wake-1', voiceTurn: true })
    playback[0]!('playing')
    session.speechFailed({ session_id: 's1', turn_id: 'wake-1', condition: 'tts_failed' })
    turn({ streamId: 'wake-1', text: 'Your build' })
    streams[0]!.resolve()
    await flush()
    expect(calls.some((c) => c.startsWith('browser:'))).toBe(false)

    turn({ streamId: 'wake-1', text: 'Your build finished.', done: true })
    await flush()
    expect(calls).toContain('browser:Your build finished.')
    expect(session.state.phase).toBe('speaking')
  })

  it('finishes a reply whose stream dropped after its first audio in the browser voice', async () => {
    const { session, calls, streams, turn, flush, ask, playback } = harness()
    await ask('Hi')
    turn({ text: 'Hello' })
    playback[0]!('playing')
    streams[0]!.reject(new Error('network'))
    turn({ text: 'Hello there.', done: true })
    await flush()

    expect(calls).toContain('browser:Hello there.')
    expect(calls.some((c) => c.startsWith('tts:'))).toBe(false)
    expect(calls).toContain('voiceNotice:tts_failed')
    expect(session.active).toBe(true)
  })

  it('ends on voice_stopped and releases everything', async () => {
    const { session, calls, listens, sends, fire, flush } = harness()
    listens[0]!.onText('stop')
    fire(3000)
    listens[0]!.onEnd('stop')
    sends[0]!.reply.resolve('stopped')
    await flush()
    expect(session.active).toBe(false)
    expect(calls.slice(-4)).toEqual(['tone:false', 'stopAudio', 'wakeLock:false', 'release'])
  })

  it('ignores recognition and playback callbacks that arrive after End', async () => {
    const { session, calls, listens, sends, streams, turn, flush, ask } = harness()
    await ask('Hi')
    turn({ text: 'Hello' })
    session.end()
    const after = calls.length
    streams[0]!.resolve()
    turn({ text: 'Hello there.', done: true })
    listens[0]!.onEnd('late words')
    await flush()
    expect(calls.length).toBe(after)
    expect(sends).toHaveLength(1)
    expect(listens).toHaveLength(1)
  })

  it('cancels the open recognition on End', () => {
    const { session, listens } = harness()
    session.end()
    expect(listens[0]!.cancel).toHaveBeenCalledOnce()
  })

  it('ends when the send or the turn fails', async () => {
    const refused = harness()
    refused.listens[0]!.onEnd('Hi')
    refused.sends[0]!.reply.reject(new Error('refused'))
    await refused.flush()
    expect(refused.session.active).toBe(false)
    const failed = harness()
    await failed.ask('Hi')
    failed.turn({ failed: true })
    expect(failed.session.active).toBe(false)
  })

  it('blocks capture while muted, also when the microphone is lost, until unmuted', () => {
    const { session, listens } = harness()
    session.mute()
    expect(listens[0]!.cancel).toHaveBeenCalledOnce()
    expect(session.state).toMatchObject({ phase: 'listening', muted: true })
    listens[0]!.onEnd('cancelled words')
    expect(listens).toHaveLength(1)
    session.toggleMute()
    expect(session.state.muted).toBe(false)
    expect(listens).toHaveLength(2)
  })

  it('switches to the chat with a spoken notice for an approval and resumes listening in its size after the answer', () => {
    const { session, calls, listens } = harness()
    session.pause(true)
    expect(session.state).toMatchObject({ paused: true, size: 'strip' })
    expect(listens[0]!.cancel).toHaveBeenCalledOnce()
    expect(calls).toContain('notice')
    session.pause(false)
    expect(session.state).toMatchObject({ paused: false, size: 'full', phase: 'listening' })
    expect(listens).toHaveLength(2)
  })

  it('keeps listening, thinking and speaking across size changes', async () => {
    const { session, listens, ask, turn } = harness()
    session.setSize('strip')
    expect(listens[0]!.cancel).not.toHaveBeenCalled()
    await ask('Hi')
    turn({ text: 'Hello' })
    session.setSize('full')
    expect(session.state).toMatchObject({ phase: 'speaking', size: 'full' })
  })
})

describe('barge-in detection (TAL-2856)', () => {
  /** Readings of `level` every 20 ms from `from` until `to`; returns the times each fired with what it returned. */
  const feed = (detector: BargeInDetector, from: number, to: number, level: number) => {
    const fired: [number, number][] = []
    for (let at = from; at < to; at += 20) { const since = detector.sample(at, level); if (since !== null) fired.push([at, since]) }
    return fired
  }
  const calibrated = (room: number) => {
    const detector = new BargeInDetector({ graceMs: 500, multiplier: 3 })
    feed(detector, 0, 1000, room)
    detector.start(1000)
    return detector
  }

  it('never triggers inside the grace window', () => {
    const detector = calibrated(0.05)
    expect(feed(detector, 1000, 1500, 0.9)).toEqual([])
    // The hold counts from the window's end.
    expect(feed(detector, 1500, 1720, 0.9)).toEqual([[1700, 1500]])
  })

  it('ignores a spike shorter than the 200 ms hold', () => {
    const detector = calibrated(0.05)
    expect(feed(detector, 1500, 1680, 0.9)).toEqual([])
    expect(feed(detector, 1680, 3000, 0.05)).toEqual([])
    expect(feed(detector, 3000, 3180, 0.9)).toEqual([])
  })

  it('triggers once on sustained input above floor × multiplier, and not on input at it', () => {
    expect(feed(calibrated(0.05), 1500, 3000, 0.15)).toEqual([])
    expect(feed(calibrated(0.05), 1500, 3000, 0.16)).toEqual([[1700, 1500]])
  })

  it('measures the floor over the 300 ms before playback only', () => {
    const detector = new BargeInDetector({ graceMs: 0, multiplier: 3 })
    feed(detector, 0, 700, 0.4)
    feed(detector, 700, 1000, 0.05)
    detector.start(1000)
    expect(feed(detector, 1000, 1300, 0.2)).toEqual([[1200, 1000]])
  })

  it('calibrates from the first 300 ms of readings when playback started before any (TAL-3164)', () => {
    const detector = new BargeInDetector({ graceMs: 500, multiplier: 3 })
    detector.start(1000)
    // The microphone opens 400 ms into playback: its first 300 ms set the floor, 0.05 × 3.
    expect(feed(detector, 1400, 1720, 0.05)).toEqual([])
    expect(feed(detector, 1720, 3000, 0.15)).toEqual([])
    expect(feed(detector, 3000, 3220, 0.16)).toEqual([[3200, 3000]])
  })

  it('neither calibrates nor triggers on missing readings', () => {
    const detector = new BargeInDetector({ graceMs: 0, multiplier: 3 })
    detector.start(0)
    expect(feed(detector, 0, 2000, null as unknown as number)).toEqual([])
    expect(feed(detector, 2000, 2300, 0.9)).toEqual([])
  })
})

describe('barge-in (TAL-2856)', () => {
  const bargeIn = { graceMs: 500, multiplier: 3 }
  /** A spoken question whose reply has started playing, after 400 ms of a quiet room. */
  const speaking = async (timing: Partial<TalkTiming> = { bargeIn }, play = true) => {
    const h = harness(timing)
    await h.ask('Plan my week')
    h.hear(0.02, 400)
    h.turn({ text: 'Monday you' })
    if (play) h.playback[0]!('playing')
    expect(h.session.state.phase).toBe('speaking')
    return h
  }

  it('stops the running turn once and its speech, then hears the next turn from where the interruption began', async () => {
    const { session, calls, listens, mics, clock, hear } = await speaking()
    const playback = clock.now
    hear(0.02, 600)
    hear(0.5, 260)
    expect(calls.filter((c) => c.startsWith('stopTurn') || c === 'stopAudio')).toEqual(['stopAudio', 'stopTurn:s1:run-1'])
    expect(session.state).toMatchObject({ phase: 'listening', question: '' })
    // The microphone that heard the interruption is the next turn's, with its audio from the first loud reading.
    expect(mics[0]!.take).toHaveBeenCalledExactlyOnceWith(playback + 620)
    expect(listens.at(-1)!.heard).toBe(mics[0]!.heard)
    expect(mics[0]!.close).not.toHaveBeenCalled()
  })

  it('only stops playback when the turn has already finished', async () => {
    const { calls, turn, hear } = await speaking()
    turn({ text: 'Monday you have standup.', done: true })
    hear(0.5, 800)
    expect(calls.filter((c) => c.startsWith('stopTurn') || c === 'stopAudio')).toEqual(['stopAudio'])
  })

  it('takes the interrupting words into the next turn when the user talks over a background check-in', () => {
    const { session, calls, listens, mics, hear, sends } = harness({ bargeIn })
    session.receiveCheckin({ session_id: 's1', work_id: 'task-1', text: 'Still checking the logs.' })
    expect(session.state.phase).toBe('speaking')
    hear(0.02, 600)
    hear(0.5, 260)
    expect(calls.filter((c) => c.startsWith('stopTurn') || c === 'stopAudio')).toEqual(['stopAudio'])
    const current = listens.at(-1)!
    expect(current.heard).toBe(mics[0]!.heard)
    current.onEnd('Check this file too')
    expect(sends.map(({ text }) => text)).toEqual(['Check this file too'])
  })

  it('drops a check-in while the microphone has the user’s words', () => {
    const { session, listens, calls } = harness()
    listens[0]!.onText('I have a new question')
    session.receiveCheckin({ session_id: 's1', work_id: 'task-1', text: 'Still checking the logs.' })
    expect(session.state.heard).toBe('I have a new question')
    expect(calls.some((call) => call.startsWith('tts:'))).toBe(false)
  })

  it('calibrates a new floor for each reply', async () => {
    const { mics, turn, streams, flush, ask, hear, playback } = await speaking()
    turn({ text: 'Monday you have standup.', done: true })
    streams[0]!.resolve()
    await flush()
    expect(mics[0]!.close).toHaveBeenCalledOnce()
    await ask('And Tuesday?')
    // A louder room before the second reply: input that would have cut off the first does not cut off this one.
    hear(0.15, 400)
    turn({ streamId: 'run-1', text: 'Tuesday is' })
    playback[1]!('playing')
    hear(0.3, 1000)
    expect(mics).toHaveLength(2)
    expect(mics[1]!.take).not.toHaveBeenCalled()
  })

  it('closes the microphone while muted and opens it again on unmute while the reply is prepared', async () => {
    const { session, mics, ask } = harness({ bargeIn })
    await ask('Plan my week')
    session.toggleMute()
    expect(mics[0]!.close).toHaveBeenCalledOnce()
    session.toggleMute()
    expect(mics).toHaveLength(2)
  })

  it('muted while a check-in plays, lets it finish with the microphone closed and listens again only on unmute', async () => {
    const { session, mics, listens, tts, flush } = harness({ bargeIn })
    session.receiveCheckin({ session_id: 's1', work_id: 'task-1', text: 'Still checking the logs.' })
    session.mute()
    expect(mics[0]!.close).toHaveBeenCalledOnce()
    expect(tts[0]!.signal?.aborted).toBe(false)
    expect(session.state).toMatchObject({ phase: 'speaking', replyText: 'Still checking the logs.' })
    tts[0]!.resolve()
    await flush()
    expect(session.state).toMatchObject({ phase: 'listening', muted: true })
    expect([mics.length, listens.length]).toEqual([1, 1])
    session.toggleMute()
    expect(listens).toHaveLength(2)
  })

  it('plays a check-in that arrives while muted without opening the microphone', async () => {
    const { session, calls, mics, listens, tts, flush } = harness({ bargeIn })
    session.mute()
    session.receiveCheckin({ session_id: 's1', work_id: 'task-1', text: 'Still checking the logs.' })
    expect(calls).toContain('tts:Still checking the logs.')
    expect(session.state.phase).toBe('speaking')
    tts[0]!.resolve()
    await flush()
    expect(session.state).toMatchObject({ phase: 'listening', muted: true })
    expect([mics.length, listens.length]).toEqual([0, 1])
  })

  it('plays spoken wakeups while muted, also one queued behind a reply, without opening the microphone', async () => {
    const { session, calls, mics, listens, streams, turn, ask, flush } = harness({ bargeIn })
    await ask('Plan my week')
    session.mute()
    turn({ text: 'On it.', done: true })
    turn({ streamId: 'wake-1', turnId: 'wake-1', voiceTurn: true })
    streams[0]!.resolve()
    await flush()
    expect(calls).toContain('stream:s1:wake-1')
    streams[1]!.resolve()
    await flush()
    turn({ streamId: 'wake-2', turnId: 'wake-2', voiceTurn: true })
    expect(calls).toContain('stream:s1:wake-2')
    streams[2]!.resolve()
    await flush()
    expect(session.state).toMatchObject({ phase: 'listening', muted: true })
    expect([mics.length, listens.length]).toEqual([1, 1])
    session.toggleMute()
    expect(listens).toHaveLength(2)
  })

  it('unmuted mid-reply, measures the floor over the next 300 ms of playback and can interrupt again', async () => {
    const { session, calls, mics, fire, hear } = await speaking()
    session.toggleMute()
    session.toggleMute()
    expect(mics).toHaveLength(2)
    hear(0.02, 300)
    fire(300)
    hear(0.5, 800)
    expect(calls).toContain('stopTurn:s1:run-1')
    expect(mics[1]!.take).toHaveBeenCalledOnce()
  })

  it('drops the fallback speech of a reply it interrupted', async () => {
    const { calls, streams, tts, turn, flush, hear } = await speaking({ bargeIn }, false)
    streams[0]!.reject(new Error('409 speech_stream_unsupported'))
    await flush()
    turn({ text: 'Monday you have standup.', done: true })
    expect(calls).toContain('tts:Monday you have standup.')
    hear(0.5, 800)
    tts[0]!.reject(new Error('503 tts_unconfigured'))
    await flush()
    expect(calls.some((c) => c.startsWith('browser:'))).toBe(false)
  })

  /** A reply whose text arrives before its audio, while the barge-in microphone has not opened yet (TAL-3164). */
  const lateMic = async () => {
    const h = harness({ bargeIn })
    await h.ask('Plan my week')
    h.turn({ text: 'Monday you' })
    h.hear(null, 1000)
    expect(h.session.state.phase).toBe('speaking')
    return h
  }

  it('interrupts a streamed reply once after calibration, grace and hold when the microphone opens after playback starts', async () => {
    const { calls, listens, mics, clock, hear, playback } = await lateMic()
    playback[0]!('playing')
    const onset = clock.now
    hear(null, 100)
    hear(0.02, 320)
    hear(0.5, 1200)
    // Grace runs from the audio's start, not the text's: the interruption begins where it ends.
    expect(mics[0]!.take).toHaveBeenCalledExactlyOnceWith(onset + 500)
    expect(calls.filter((c) => c.startsWith('stopTurn') || c === 'stopAudio')).toEqual(['stopAudio', 'stopTurn:s1:run-1'])
    expect(listens.at(-1)!.heard).toBe(mics[0]!.heard)
  })

  it('interrupts fallback speech that starts before the microphone opens', async () => {
    const { calls, mics, clock, hear, streams, turn, flush } = await lateMic()
    streams[0]!.reject(new Error('409 speech_stream_unsupported'))
    await flush()
    turn({ text: 'Monday you have standup.', done: true })
    expect(calls).toContain('tts:Monday you have standup.')
    const onset = clock.now
    hear(0.02, 300)
    hear(0.5, 800)
    expect(mics[0]!.take).toHaveBeenCalledExactlyOnceWith(onset + 500)
    // The turn already finished: only its speech stops.
    expect(calls.filter((c) => c.startsWith('stopTurn') || c === 'stopAudio')).toEqual(['stopAudio'])
  })

  it('never interrupts when the microphone never opens, and listens again after the reply', async () => {
    const { session, mics, listens, streams, turn, flush, hear, playback } = await lateMic()
    playback[0]!('playing')
    hear(null, 2000)
    turn({ text: 'Monday you have standup.', done: true })
    streams[0]!.resolve()
    await flush()
    expect(mics[0]!.take).not.toHaveBeenCalled()
    expect(mics[0]!.close).toHaveBeenCalledOnce()
    expect(session.state.phase).toBe('listening')
    expect(listens).toHaveLength(2)
  })

  it('releases a calibrating detector on mute and on End', async () => {
    const { session, calls, mics, timers, hear, playback } = await lateMic()
    playback[0]!('playing')
    hear(0.02, 100)
    session.mute()
    expect(mics[0]!.close).toHaveBeenCalledOnce()
    expect(timers.some((t) => !t.cleared && t.ms === SAMPLE_MS)).toBe(false)
    session.toggleMute()
    hear(0.02, 100)
    session.end()
    expect(mics[1]!.close).toHaveBeenCalledOnce()
    expect(timers.some((t) => !t.cleared && t.ms === SAMPLE_MS)).toBe(false)
    expect(calls).toContain('release')
  })

  it('never opens the microphone while speaking when talk.barge_in is off', async () => {
    const { calls, listens, timers, hear } = await speaking({ bargeIn: null })
    hear(0.9, 1000)
    expect(calls).not.toContain('bargeInMic')
    expect(timers.some((t) => t.ms === SAMPLE_MS)).toBe(false)
    expect(listens).toHaveLength(1)
  })
})

describe('Talk mode ownership (TAL-2855)', () => {
  afterEach(() => { endTalk(); endFirstSend(); vi.useRealTimers() })

  const quiet = (): TalkDeps => ({
    listen: () => ({ stop: () => undefined, cancel: () => undefined }), send: () => new Promise(() => undefined),
    playStream: () => Promise.resolve(), playTts: () => Promise.resolve(), speakBrowser: () => Promise.resolve(), notice: () => undefined, voiceNotice: () => undefined,
    stopAudio: () => undefined, tone: () => undefined, wakeLock: () => undefined, warm: () => undefined, release: vi.fn(),
    timer: () => () => undefined, level: () => 0, bargeInMic: () => { throw new Error('barge-in is off') }, stopTurn: () => undefined, now: () => 0,
  })

  it('ends when its chat unmounts and nothing claims it', () => {
    vi.useFakeTimers()
    const deps = quiet()
    startTalk(deps, { endOfSpeechMs: 3000, thinkingSound: true }, 's1')
    const release = claimTalk('s1')
    release()
    vi.runAllTimers()
    expect(getTalkSession()).toBeNull()
    expect(deps.release).toHaveBeenCalledOnce()
  })

  it('moves into the session that the first spoken send of a new chat created, however long the route change takes', () => {
    vi.useFakeTimers()
    const deps = quiet()
    const session = startTalk(deps, { endOfSpeechMs: 3000, thinkingSound: true }, null)
    const releaseEmpty = claimTalk(null)
    beginFirstSend('Hi')
    bindFirstSend('new-chat')
    releaseEmpty()
    // The session view has not mounted yet: the pending send keeps Talk mode for it.
    vi.advanceTimersByTime(5000)
    expect(getTalkSession()).toBe(session)
    claimTalk('new-chat')
    endFirstSend()
    vi.runAllTimers()
    expect(getTalkSession()).toBe(session)
    expect(session.state.sessionId).toBe('new-chat')
    expect(deps.release).not.toHaveBeenCalled()
  })
})
