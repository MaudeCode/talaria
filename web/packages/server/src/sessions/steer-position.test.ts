/** TAL-3603: the server places a consumed steer once; the live stream, the saved turn and a reload agree on its neighbours. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer, chatResult, json, post, type TestServer } from '../test/harness.js'
import { str } from '../util.js'

type Json = Record<string, unknown>
type Finish = (rows: Json[], extra?: Json) => void

describe('the place of a consumed steer', () => {
  const sidecar = new FakeSidecar()
  let s: TestServer
  let emit: (event: string, data: Json) => void
  let finish: Finish
  /** Whether the Agent takes a second correction with the first, as one row. */
  let joins = false
  beforeAll(async () => {
    s = await bootTestServer({ sidecar })
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    sidecar.respond('chat.steer_now', ({ pending }) => ({ redirected: true, withdrawn: true, delivery: 'redirect', ...(joins && pending[0] === 'use b' ? { joined: true } : {}) }))
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.start', (params, send, opts) => new Promise((resolve) => {
      emit = (event, data) => { send({ event, data }) }
      const prompt = { role: 'user', content: str(params.user_message) }
      finish = (rows, extra = {}) => { resolve(chatResult([prompt, ...rows], extra)) }
      opts.signal?.addEventListener('abort', () => { finish([], { status: 'cancelled' }) })
      emit('token', { text: 'Part one.' })
    }))
  })
  afterAll(() => s.close())

  const frames = (stream: string, until: string) => s.sse(`/api/chat/stream?stream_id=${stream}&replay=1`, (f) => f.event === until)
  const steer = (sid: string, steer_id: string) => post(s, '/api/chat/steer', { session_id: sid, text: `use ${steer_id}`, steer_id })
  const start = async (): Promise<{ sid: string; stream: string }> => {
    const sid = str(((await json(await post(s, '/api/session/new'))).session as Json).session_id)
    const stream = str((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'job' }))).stream_id)
    await frames(stream, 'token')
    return { sid, stream }
  }
  /** A turn that streamed "Part one.", took two steers sent now, then streamed "Part two.". No call ran. */
  const steered = async () => {
    const run = await start()
    for (const id of ['a', 'b']) {
      await steer(run.sid, id)
      expect(await json(await post(s, '/api/chat/steer/send-now', { session_id: run.sid, steer_id: id }))).toMatchObject({ outcome: 'delivered' })
    }
    emit('token', { text: 'Part two.' })
    return run
  }
  const saved = async (sid: string, server = s) => (((await json(await server.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[])
  const shown = (messages: Json[]) => messages.filter((m) => m._terminal_state === undefined || m.content === 'Part two.').map((m) => str(m.content))
  /** The Agent's row of an applied Send now: the user's words, replayed with the answer they interrupted. */
  const correction = (text: string): Json => ({ role: 'user', content: text, api_content: `[Context from the interrupted assistant response]\nPart one.\n\n${text}` })
  const PLACED = ['job', 'Part one.', 'use a', 'use b', 'Part two.']

  it.each([
    ['the Agent recorded each correction', () => { finish([{ role: 'assistant', content: 'Part one.' }, correction('use a'), correction('use b'), { role: 'assistant', content: 'Part two.' }]) }, 'stream_end'],
    ['the Agent recorded both as one correction', () => { finish([{ role: 'assistant', content: 'Part one.' }, correction('use a\n\nuse b'), { role: 'assistant', content: 'Part two.' }]) }, 'stream_end'],
    ['the Agent recorded no correction', () => { finish([{ role: 'assistant', content: 'Part one.' }, { role: 'assistant', content: 'Part two.' }]) }, 'stream_end'],
    ['the run failed', () => { finish([], { status: 'error', error: 'provider failed' }) }, 'apperror'],
  ] as const)('keeps a steer taken before any call after the prose it followed when %s', async (outcome, end, last) => {
    joins = outcome === 'the Agent recorded both as one correction'
    const { sid, stream } = await steered()
    joins = false
    end()
    const live = await frames(stream, last)
    const order = live.flatMap((f) => (f.event === 'token' ? [str((f.data as Json).text)] : f.event === 'steer_consumed' ? [str((f.data as Json).text)] : []))
    expect(order).toEqual(PLACED.slice(1))
    expect(live.filter((f) => f.event === 'steer_consumed').map((f) => (f.data as Json).after_message_id)).toEqual([`output:${stream}:0`, 'steer:a'])
    await s.deps.turns.finished(stream)
    expect(shown(await saved(sid))).toEqual(PLACED)
  })

  it('gives the row a compaction kept to the later of two corrections (TAL-3610)', async () => {
    const { sid, stream } = await steered()
    finish([{ role: 'assistant', content: 'Part one.' }, { role: 'assistant', content: 'After a.' }, correction('use b'), { role: 'assistant', content: 'Part two.' }])
    await s.deps.turns.finished(stream)
    expect(shown(await saved(sid))).toEqual(['job', 'Part one.', 'use a', 'After a.', 'use b', 'Part two.'])
  })

  it('keeps it there when the turn is stopped', async () => {
    const { sid, stream } = await steered()
    await s.get(`/api/chat/cancel?stream_id=${stream}`)
    await s.deps.turns.finished(stream)
    const messages = await saved(sid)
    expect(shown(messages)).toEqual(PLACED)
    // The row the event named is the row that was saved.
    expect(messages[1]?.message_id).toBe(`output:${stream}:0`)
  })

  it('keeps it there when the server restarts mid-turn', async () => {
    const { sid, stream } = await steered()
    await s.sse(`/api/chat/stream?stream_id=${stream}&replay=1`, (f) => f.event === 'token' && (f.data as Json).text === 'Part two.')
    // A minute on, so the lost run is past its start guard.
    const after = await bootTestServer({ sidecar, now: () => Date.now() / 1000 + 60, env: { HERMES_HOME: s.state, TALARIA_WEB_STATE_DIR: s.state, TALARIA_WEB_DEFAULT_WORKSPACE: s.workspace } })
    try { expect(shown(await saved(sid, after))).toEqual(PLACED) } finally {
      await after.close()
      finish([])
      await s.deps.turns.finished(stream)
    }
  })

  it('follows a whole batch of calls, whichever finished last', async () => {
    const { sid, stream } = await start()
    const tool = (tid: string, done = false) => { emit(done ? 'tool_complete' : 'tool', { event_type: done ? 'tool.completed' : 'tool.started', name: 'read_file', tid, ...(done ? { preview: tid } : { args: {} }) }) }
    tool('slow'); tool('fast'); tool('fast', true); tool('slow', true)
    await steer(sid, 'c')
    emit('steer_pending', { text: '' })
    const placed = (await frames(stream, 'steer_consumed')).find((f) => f.event === 'steer_consumed')?.data as Json
    expect(placed).toMatchObject({ after_message_id: 'tool:fast', after_tool_call_id: 'fast' })
    const call = (id: string) => ({ id, type: 'function', function: { name: 'read_file', arguments: '{}' } })
    finish([{ role: 'assistant', content: 'Part one.', tool_calls: [call('slow'), call('fast')] }, { role: 'tool', tool_call_id: 'slow', content: 'S' }, { role: 'tool', tool_call_id: 'fast', content: 'F' }, { role: 'assistant', content: 'Read.' }])
    await s.deps.turns.finished(stream)
    expect((await saved(sid)).map((m) => str(m.content))).toEqual(['job', 'Part one.', 'S', 'F', 'use c', 'Read.'])
  })
})
