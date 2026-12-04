import { afterEach, describe, expect, it, vi } from 'vitest'
import { beginFirstSend, bindFirstSend, endFirstSend } from '../chat/firstSend'
import { claimTalk, endTalk, getTalkSession, startTalk, TalkSession, type TalkDeps, type TalkTiming, type TalkTurn } from './talk'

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
  const listens: { onText: (text: string) => void; onEnd: (text: string, failed?: boolean) => void; stop: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> }[] = []
  const timers: { run: () => void; ms: number; cleared: boolean }[] = []
  const sends: { text: string; reply: ReturnType<typeof held<{ streamId: string } | 'stopped'>> }[] = []
  const streams: Settle[] = []
  const tts: Settle[] = []
  const browser: Settle[] = []
  const deps: TalkDeps = {
    listen: (onText, onEnd) => { const l = { onText, onEnd, stop: vi.fn(), cancel: vi.fn() }; listens.push(l); calls.push('listen'); return l },
    send: (text) => { const reply = held<{ streamId: string } | 'stopped'>(); sends.push({ text, reply }); return reply.promise },
    playStream: (sessionId) => { calls.push(`stream:${sessionId}`); const h = held(); streams.push(h); return h.promise },
    playTts: (text) => { calls.push(`tts:${text}`); const h = held(); tts.push(h); return h.promise },
    speakBrowser: (text) => { calls.push(`browser:${text}`); const h = held(); browser.push(h); return h.promise },
    notice: () => calls.push('notice'),
    stopAudio: () => calls.push('stopAudio'),
    tone: (on) => calls.push(`tone:${String(on)}`),
    wakeLock: (on) => calls.push(`wakeLock:${String(on)}`),
    warm: () => calls.push('warm'),
    release: () => calls.push('release'),
    timer: (run, ms) => { const t = { run, ms, cleared: false }; timers.push(t); return () => { t.cleared = true } },
    level: () => 0.5,
  }
  const session = new TalkSession(deps, { endOfSpeechMs: 3000, thinkingSound: true, ...timing }, 'full', 's1', () => undefined)
  const fire = (ms: number) => { const t = timers.filter((x) => !x.cleared && x.ms === ms).at(-1); if (!t) throw new Error(`no ${String(ms)} ms timer`); t.cleared = true; t.run() }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  const turn = (patch: Partial<TalkTurn> = {}) => session.turn({ streamId: 'run-1', text: '', done: false, failed: false, ...patch })
  /** Speak `text`, let the silence pass, and have the server admit the turn. */
  const ask = async (text: string) => {
    const l = listens.at(-1)!
    l.onText(text)
    fire(3000)
    expect(l.stop).toHaveBeenCalled()
    l.onEnd(text)
    sends.at(-1)!.reply.resolve({ streamId: 'run-1' })
    await flush()
  }
  return { session, calls, listens, timers, sends, streams, tts, browser, fire, flush, turn, ask }
}

describe('Talk mode loop (TAL-2855)', () => {
  it('starts listening with the wake lock held and the speech engine warmed', () => {
    const { session, calls } = harness()
    expect(session.state).toMatchObject({ phase: 'listening', size: 'full', muted: false })
    expect(calls).toEqual(['wakeLock:true', 'warm', 'listen'])
  })

  it('sends only after end_of_speech_ms of silence; a shorter pause keeps listening', () => {
    const { session, listens, sends, timers, fire } = harness({ endOfSpeechMs: 1200 })
    const l = listens[0]!
    l.onText("What's on")
    expect(session.state.heard).toBe("What's on")
    l.onText("What's on my calendar")
    // The pause after the first words was shorter than the silence window: its timer was replaced, nothing was sent.
    expect(timers.map((t) => [t.ms, t.cleared])).toEqual([[1200, true], [1200, false]])
    expect(l.stop).not.toHaveBeenCalled()
    fire(1200)
    expect(l.stop).toHaveBeenCalledOnce()
    l.onEnd("What's on my calendar tomorrow?")
    expect(sends.map((s) => s.text)).toEqual(["What's on my calendar tomorrow?"])
    expect(session.state).toMatchObject({ phase: 'thinking', question: "What's on my calendar tomorrow?", heard: '' })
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
    expect(calls).toContain('stream:s1')
    turn({ text: 'Hello there.', done: true })
    expect(session.state.phase).toBe('speaking')
    streams[0]!.resolve()
    await flush()
    expect(session.state).toMatchObject({ phase: 'listening', question: '' })
    expect(listens).toHaveLength(2)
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

describe('Talk mode ownership (TAL-2855)', () => {
  afterEach(() => { endTalk(); endFirstSend(); vi.useRealTimers() })

  const quiet = (): TalkDeps => ({
    listen: () => ({ stop: () => undefined, cancel: () => undefined }), send: () => new Promise(() => undefined),
    playStream: () => Promise.resolve(), playTts: () => Promise.resolve(), speakBrowser: () => Promise.resolve(), notice: () => undefined,
    stopAudio: () => undefined, tone: () => undefined, wakeLock: () => undefined, warm: () => undefined, release: vi.fn(),
    timer: () => () => undefined, level: () => 0,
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
