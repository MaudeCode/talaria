/** TAL-3596: a send repeated with its `request_id`, or a steer with its `steer_id`, is the same submission. */
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { SessionSchema } from '@maudecode/talaria-web-contracts'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer, chatResult, json, post, type TestServer } from '../test/harness.js'
import { runTurn, settler } from '../test/turns.js'
import { str } from '../util.js'
import { Session } from './session.js'

type Row = Record<string, unknown>

describe('repeated submissions', () => {
  const sidecar = new FakeSidecar()
  let s: TestServer
  let prompts: string[] = []
  let release: (() => void) | null = null
  let pendingSteer = ''
  let settle: () => Promise<void>
  beforeAll(async () => {
    s = await bootTestServer({ sidecar })
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('process.mark_consumed', () => ({ ok: true }))
    // Each turn answers in its own words. A prompt that says "hold" streams one token and waits for `release`; any other ends at once.
    sidecar.respond('chat.start', (params, emit, opts) => {
      const prompt = str(params.user_message)
      prompts.push(prompt)
      const reply = chatResult([{ role: 'user', content: prompt }, { role: 'assistant', content: `answer ${String(prompts.length)}` }])
      if (!prompt.includes('hold')) return reply
      return new Promise((resolve) => {
        emit({ event: 'token', data: { text: 'working' } })
        release = () => { resolve({ ...reply, pending_steer: pendingSteer }) }
        opts.signal?.addEventListener('abort', () => { resolve(chatResult([{ role: 'user', content: prompt }], { status: 'cancelled' })) })
      })
    })
  })
  afterEach(() => { vi.restoreAllMocks() })
  afterAll(() => s.close())

  const chat = async (): Promise<string> => {
    prompts = []
    pendingSteer = ''
    settle = settler(s)
    return str(((await json(await post(s, '/api/session/new'))).session as Row).session_id)
  }
  const start = (sid: string, message: string, request_id: string, server = s) => post(server, '/api/chat/start', { session_id: sid, message, request_id })
  /** The user rows a client reads; the reply satisfies the contract. */
  const asked = async (sid: string, query = '', server = s): Promise<Row[]> => {
    const session = (await json(await server.get(`/api/session?session_id=${sid}${query}`))).session as Row
    expect(SessionSchema.safeParse(session).error).toBeUndefined()
    return (session.messages as Row[]).filter((m) => m.role === 'user')
  }
  const until = (streamId: unknown, event: string) => s.sse(`/api/chat/stream?stream_id=${str(streamId)}&replay=1`, (f) => f.event === event)
  const finish = async (streamId: unknown) => {
    release!()
    const frames = await until(streamId, 'stream_end')
    await s.deps.turns.finished(str(streamId))
    return frames
  }
  const restarted = () => bootTestServer({ sidecar, env: { HERMES_HOME: s.state, TALARIA_WEB_STATE_DIR: s.state, TALARIA_WEB_DEFAULT_WORKSPACE: s.workspace } })

  it.each(['deferred', 'eager'] as const)('answers a repeat with the running turn, then with its saved row, across a restart (%s save)', async (mode) => {
    vi.spyOn((s.deps.turns as unknown as { deps: { saveMode: () => string } }).deps, 'saveMode').mockReturnValue(mode)
    const sid = await chat()
    const id = randomUUID()
    const first = await json(await start(sid, 'hold this', id))
    await until(first.stream_id, 'token')
    expect(await json(await start(sid, 'hold this', id))).toMatchObject({ stream_id: first.stream_id, turn_id: first.turn_id, session_id: sid })
    const pending = await asked(sid)
    expect(pending).toMatchObject([{ request_id: id, message_id: expect.any(String) as string }])
    expect(await asked(sid, '&msg_limit=50')).toMatchObject([{ request_id: id, message_id: pending[0]!.message_id }])

    const done = (await finish(first.stream_id)).find((f) => f.event === 'done')?.data as { session: { messages: Row[] } }
    expect(done.session.messages.filter((m) => m.role === 'user')).toMatchObject([{ request_id: id, message_id: pending[0]!.message_id }])
    const settled = { status: 'settled', session_id: sid, user_message_id: pending[0]!.message_id }
    const repeat = await json(await start(sid, 'hold this', id))
    expect(repeat).toMatchObject(settled)
    expect(repeat).not.toHaveProperty('stream_id')
    // A later turn replaces the session's own admission record; the saved row still answers.
    await runTurn(s, sid, 'next', { body: { request_id: randomUUID() } })
    const after = await restarted()
    try {
      expect(await json(await start(sid, 'hold this', id, after))).toMatchObject(settled)
      for (const query of ['', '&msg_limit=50']) expect((await asked(sid, query, after))[0]).toMatchObject({ request_id: id, message_id: pending[0]!.message_id })
    } finally { await after.close() }
    expect(prompts).toEqual(['hold this', 'next'])
  })

  it('settles a turn its server never finished under the request that started it', async () => {
    const sid = await chat()
    const id = randomUUID()
    const stream = 'a'.repeat(32)
    await s.deps.sessionStore.save(new Session({
      session_id: sid, active_stream_id: stream, pending_user_message: 'lost with the server', pending_started_at: Date.now() / 1000 - 60, pending_user_source: 'webui',
      admission_submission: { stream_id: stream, submission_id: id, request_id: id },
    }, { workspace: s.workspace, model: null }))
    const after = await restarted()
    try {
      const repeat = await json(await start(sid, 'lost with the server', id, after))
      const rows = await asked(sid, '', after)
      expect(rows).toMatchObject([{ content: 'lost with the server', request_id: id }])
      expect(repeat).toMatchObject({ status: 'settled', user_message_id: rows[0]!.message_id })
    } finally { await after.close() }
    expect(prompts).toEqual([])
  })

  it('admits one of two concurrent starts with one request_id', async () => {
    const sid = await chat()
    const id = randomUUID()
    const replies = await Promise.all((await Promise.all([start(sid, 'hold once', id), start(sid, 'hold once', id)])).map(json))
    expect(replies[0]!.stream_id).toEqual(expect.any(String))
    expect(replies[1]!.stream_id).toBe(replies[0]!.stream_id)
    await until(replies[0]!.stream_id, 'token')
    await finish(replies[0]!.stream_id)
    expect(prompts).toEqual(['hold once'])
    expect(await asked(sid)).toHaveLength(1)
  })

  it.each(['deferred', 'eager'] as const)('runs a repeat whose first start could not be saved (%s save)', async (mode) => {
    vi.spyOn((s.deps.turns as unknown as { deps: { saveMode: () => string } }).deps, 'saveMode').mockReturnValue(mode)
    const sid = await chat()
    const body = { request_id: randomUUID() }
    vi.spyOn(s.deps.sessionStore, 'save').mockRejectedValueOnce(new Error('synthetic full disk'))
    expect((await start(sid, 'try to save this', body.request_id)).status).toBe(500)
    await runTurn(s, sid, 'try to save this', { body })
    expect(prompts).toEqual(['try to save this'])
    expect(await asked(sid)).toMatchObject([body])
  })

  it('runs a turn for each request_id, whatever the text', async () => {
    const sid = await chat()
    const ids = [randomUUID(), randomUUID()]
    for (const request_id of ids) await runTurn(s, sid, 'same words', { body: { request_id } })
    expect(prompts).toEqual(['same words', 'same words'])
    expect((await asked(sid)).map((m) => m.request_id)).toEqual(ids)
    // Undo takes the row away, not the fact that its request ran, also once another turn has run.
    await post(s, '/api/session/undo', { session_id: sid })
    await runTurn(s, sid, 'other words')
    expect(await json(await start(sid, 'same words', ids[1]!))).toMatchObject({ status: 'settled', user_message_id: null })
    expect(prompts).toHaveLength(3)
  })

  it('answers a repeated Retry, sent at once or later, although its held prompt is spent', async () => {
    const sid = await chat()
    await runTurn(s, sid, 'try this')
    const { retry_token } = await json(await post(s, '/api/session/retry', { session_id: sid }))
    const body = { request_id: randomUUID(), retry_token }
    const send = () => post(s, '/api/chat/start', { session_id: sid, message: 'try this', ...body })
    // The first start has spent the prompt and is not admitted yet when the second arrives.
    let admit!: (cwd: string) => void
    const preparing = vi.spyOn(s.deps.sessions, 'turnWorkspace').mockReturnValueOnce(new Promise((resolve) => { admit = resolve }))
    const first = send()
    await vi.waitFor(() => { expect(preparing).toHaveBeenCalled() })
    const second = send()
    await s.get('/api/sessions')
    admit(s.workspace)
    const replies = await Promise.all((await Promise.all([first, second])).map(json))
    await s.deps.turns.finished(str(replies.find((r) => r.stream_id)!.stream_id))
    expect(replies.filter((r) => r.error)).toEqual([])
    const repeat = await send()
    expect(repeat.status).toBe(200)
    expect(await json(repeat)).toMatchObject({ status: 'settled', user_message_id: (await asked(sid))[0]!.message_id })
    expect(prompts).toHaveLength(2)
  })

  const steer = async (sid: string, text: string, steer_id: string, server = s) => json(await post(server, '/api/chat/steer', { session_id: sid, text, steer_id }))
  const delivered = (text: string) => sidecar.calls.filter((c) => c.method === 'chat.steer' && (c.params as { text: string }).text === text)

  it('delivers a repeated steer once and answers as it did the first time', async () => {
    const sid = await chat()
    const { stream_id } = await json(await start(sid, 'hold for a steer', randomUUID()))
    await until(stream_id, 'token')
    const accepted = { accepted: true, fallback: null, stream_id, steer_id: 'steer-once' }
    expect(await Promise.all([steer(sid, 'go left', 'steer-once'), steer(sid, 'go left', 'steer-once')])).toEqual([accepted, accepted])
    await finish(stream_id)
    expect(await steer(sid, 'go left', 'steer-once')).toEqual(accepted)
    const after = await restarted()
    try { expect(await steer(sid, 'go left', 'steer-once', after)).toMatchObject({ accepted: true, stream_id, steer_id: 'steer-once' }) } finally { await after.close() }
    expect(delivered('go left')).toHaveLength(1)
  })

  it('delivers a steer once although its turn ended before taking it', async () => {
    const sid = await chat()
    const { stream_id } = await json(await start(sid, 'hold and ignore', randomUUID()))
    await until(stream_id, 'token')
    for (const id of ['steer-left-1', 'steer-left-2']) await steer(sid, `${id} text`, id)
    pendingSteer = 'steer-left-1 text\nsteer-left-2 text'
    await finish(stream_id)
    await vi.waitFor(() => { expect(prompts).toEqual(['hold and ignore', 'steer-left-1 text\nsteer-left-2 text']) })
    await settle()
    const after = await restarted()
    try {
      for (const id of ['steer-left-1', 'steer-left-2']) expect(await steer(sid, `${id} text`, id, after)).toMatchObject({ accepted: true, steer_id: id })
    } finally { await after.close() }
  })

  it('tries a refused steer again', async () => {
    const sid = await chat()
    expect(await steer(sid, 'too early', 'steer-early')).toMatchObject({ accepted: false, fallback: 'not_running' })
    const { stream_id } = await json(await start(sid, 'hold for a retry', randomUUID()))
    await until(stream_id, 'token')
    expect(await steer(sid, 'too early', 'steer-early')).toMatchObject({ accepted: true, stream_id })
    await finish(stream_id)
    expect(delivered('too early')).toHaveLength(1)
  })

  it('starts one turn for a steer repeated after it took over a background turn', async () => {
    const sid = await chat()
    await s.deps.completions.processOne({ process_id: 'proc_hold', session_id: 'proc_hold', type: 'completion', command: 'hold', exit_code: 0, output: 'ok', origin_ui_session_id: sid, consumed: false })
    await until((await s.deps.sessionStore.get(sid)).active_stream_id, 'token')
    const first = await steer(sid, 'my question', 'steer-takeover')
    expect(first.started_turn).toBeTruthy()
    await until(first.stream_id, 'stream_end')
    await s.deps.turns.finished(str(first.stream_id))
    expect(await steer(sid, 'my question', 'steer-takeover')).toEqual(first)
    const after = await restarted()
    try {
      const { message_id } = (await asked(sid, '', after)).at(-1)!
      expect(await steer(sid, 'my question', 'steer-takeover', after)).toEqual({ ...first, started_turn: { ok: true, status: 'settled', session_id: sid, user_message_id: message_id } })
    } finally { await after.close() }
    expect(prompts.filter((p) => p === 'my question')).toHaveLength(1)
    expect((await asked(sid)).at(-1)).toMatchObject({ content: 'my question', request_id: 'steer-takeover' })
  })
})
