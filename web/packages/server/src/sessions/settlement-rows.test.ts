/** TAL-3597: a settled, stopped or repeated turn keeps every row of its own, however much the rows look alike. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { SidecarParams } from '@maudecode/talaria-web-contracts'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer, chatResult, json, post, type TestServer } from '../test/harness.js'
import { runTurn } from '../test/turns.js'
import { str } from '../util.js'

type Row = Record<string, unknown>
type Reply = Partial<ReturnType<typeof chatResult>>

describe('settling a turn by row id', () => {
  const sidecar = new FakeSidecar()
  let s: TestServer
  beforeAll(async () => {
    s = await bootTestServer({ sidecar })
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
  })
  afterEach(() => { vi.restoreAllMocks() })
  afterAll(() => s.close())

  const saveMode = (mode: 'deferred' | 'eager') => vi.spyOn((s.deps.turns as unknown as { deps: { saveMode: () => string } }).deps, 'saveMode').mockReturnValue(mode)
  const chat = async (messages: Row[] = []): Promise<string> => {
    const session = await s.deps.sessionStore.newSession()
    session.messages = messages.map((m) => ({ ...m }))
    session.context_messages = messages.map((m) => ({ ...m }))
    await s.deps.sessionStore.save(session)
    return session.session_id
  }
  /** Each turn's rows as the Agent returns them: the history it was sent, the prompt, then `rows`. */
  const answers = (rows: Row[], reply: (params: SidecarParams<'chat.start'>, messages: Row[]) => Reply = () => ({})) => {
    sidecar.respond('chat.start', (params) => {
      const messages = [...params.conversation_history, { role: 'user', content: params.user_message }, ...rows]
      return chatResult(messages, reply(params, messages))
    })
  }
  const shown = (rows: Row[]) => rows.map((m) => `${str(m.role)}:${str(m.content)}`)
  /** The chat as storage holds it, dropped from memory first; no two rows may share an id. */
  const saved = async (sid: string): Promise<{ messages: Row[]; context: string[] }> => {
    s.deps.sessionStore.sessions.delete(sid)
    const { messages, context_messages } = await s.deps.sessionStore.get(sid)
    expect(new Set(messages.map((m) => m.message_id)).size).toBe(messages.length)
    return { messages, context: shown(context_messages) }
  }

  it.each(['deferred', 'eager'] as const)('keeps an identical exchange sent twice (%s save)', async (mode) => {
    saveMode(mode)
    const sid = await chat()
    answers([{ role: 'assistant', content: 'Sure.' }])
    for (let turn = 0; turn < 2; turn += 1) await runTurn(s, sid, 'ok')
    const { messages, context } = await saved(sid)
    const rows = ['user:ok', 'assistant:Sure.', 'user:ok', 'assistant:Sure.']
    expect(shown(messages)).toEqual(rows)
    expect(context).toEqual(rows)
  })

  it('keeps two replies that differ only after their first 500 characters', async () => {
    const [first, second] = ['a', 'b'].map((end) => `${'x'.repeat(599)}${end}`)
    const sid = await chat()
    answers([{ role: 'assistant', content: first }, { role: 'assistant', content: second }])
    await runTurn(s, sid, 'go')
    const { messages, context } = await saved(sid)
    expect(shown(messages)).toEqual(['user:go', `assistant:${first!}`, `assistant:${second!}`])
    expect(context).toEqual(shown(messages))
  })

  it('gives an eager prompt equal to the trailing user row a row of its own', async () => {
    saveMode('eager')
    const sid = await chat([{ role: 'user', content: 'go' }])
    answers([{ role: 'assistant', content: 'Done.' }])
    const { streamId } = await runTurn(s, sid, 'go')
    const { messages, context } = await saved(sid)
    expect(shown(messages)).toEqual(['user:go', 'user:go', 'assistant:Done.'])
    expect(messages.map((m) => m._turn_id)).toEqual([undefined, streamId, streamId])
    expect(context).toEqual(shown(messages))
  })

  it('gives each eager attachment-only prompt its own row and files', async () => {
    saveMode('eager')
    const file = (name: string) => ({ name, path: `${s.workspace}/${name}`, mime: 'text/plain', size: 1, is_image: false })
    const sid = await chat([{ role: 'user', content: '', attachments: [file('one.txt')] }])
    answers([{ role: 'assistant', content: 'Read it.' }])
    await runTurn(s, sid, '', { body: { attachments: [file('two.txt')] } })
    const { messages, context } = await saved(sid)
    expect(messages.map((m) => [m.role, (m.attachments as Row[] | undefined)?.map((a) => a.name)])).toEqual([['user', ['one.txt']], ['user', ['two.txt']], ['assistant', undefined]])
    expect(context).toEqual(['user:', expect.stringMatching(/^user:.*two\.txt/s), 'assistant:Read it.'])
  })

  const stopTurn = async (sid: string, message: string, partial: string): Promise<void> => {
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      opts.signal?.addEventListener('abort', () => { resolve(chatResult([...params.conversation_history, { role: 'user', content: params.user_message }], { status: 'cancelled' })) })
      emit({ event: 'token', data: { text: partial } })
    }))
    const { stream_id: streamId } = await json(await post(s, '/api/chat/start', { session_id: sid, message }))
    await s.sse(`/api/chat/stream?stream_id=${str(streamId)}&replay=1`, (f) => f.event === 'token')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${str(streamId)}`))).cancelled).toBe(true)
    await s.deps.turns.finished(str(streamId))
  }

  it('keeps the partial of each of two turns stopped at the same text, through a later completed turn', async () => {
    const sid = await chat()
    await stopTurn(sid, 'explain', 'The cause is')
    await stopTurn(sid, 'explain', 'The cause is')
    const stopped = await saved(sid)
    const partials = stopped.messages.filter((m) => m._partial)
    expect(shown(partials)).toEqual(['assistant:The cause is', 'assistant:The cause is'])
    expect(new Set(partials.map((m) => m._turn_id)).size).toBe(2)
    expect(stopped.context).toEqual(['user:explain', 'assistant:The cause is', 'user:explain', 'assistant:The cause is'])
    answers([{ role: 'assistant', content: 'Finished.' }])
    await runTurn(s, sid, 'continue')
    const { messages, context } = await saved(sid)
    expect(messages.slice(0, stopped.messages.length)).toEqual(stopped.messages)
    expect(shown(messages.slice(stopped.messages.length))).toEqual(['user:continue', 'assistant:Finished.'])
    expect(context).toEqual([...stopped.context, 'user:continue', 'assistant:Finished.'])
  })
})
