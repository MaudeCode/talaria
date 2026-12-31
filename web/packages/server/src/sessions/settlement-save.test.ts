/** TAL-3600: a turn's settlement survives an overlapping write and a store that refuses it. */
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { FakeSidecar } from '../sidecar/fake.js'
import { deferred } from '../test/deferred.js'
import { bootTestServer, chatResult, json, post, type TestServer } from '../test/harness.js'
import { sessionRunReferences } from '../tools/hygiene.js'
import { clearPendingTurn, type Message, type Session } from './session.js'

const OUTCOMES = ['completed', 'errored', 'cancelled'] as const
type Outcome = typeof OUTCOMES[number]
/** The rows each outcome leaves after the prompt: content and recorded outcome. */
const ROWS: Record<Outcome, [string, string | null][]> = {
  completed: [['Full answer', null]],
  errored: [['Partial answer', null], ['**Error:** synthetic failure', 'error']],
  cancelled: [['Partial answer', null], ['', 'cancelled']],
}

describe('saving a settled turn', () => {
  let s: TestServer
  const sidecar = new FakeSidecar()
  beforeAll(async () => { s = await bootTestServer({ sidecar }) })
  afterAll(() => s.close())

  /** Runs one turn on a new chat to `outcome`; `arm` runs once the chat exists, before the turn starts. */
  async function runTo(outcome: Outcome, arm: (sid: string) => void): Promise<{ sid: string; streamId: string; terminal: string }> {
    const started = deferred()
    sidecar.respond('chat.start', async (params, emit, opts) => {
      const rows = (answer: string) => [...params.conversation_history, { role: 'user', content: params.user_message }, { role: 'assistant', content: answer }]
      if (outcome === 'completed') return chatResult(rows('Full answer'))
      emit({ event: 'token', data: { text: 'Partial answer' } })
      if (outcome === 'errored') return chatResult([], { status: 'error', failed: true, error: 'synthetic failure' })
      await new Promise<void>((resolve) => { opts.signal?.addEventListener('abort', () => { resolve() }); started.resolve() })
      return chatResult([], { status: 'cancelled' })
    })
    const session = await s.deps.sessionStore.newSession()
    Object.assign(session, { title: 'Before', manual_title: true, messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }] })
    await s.deps.sessionStore.save(session)
    const sid = session.session_id
    arm(sid)
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'question' }))).stream_id)
    if (outcome === 'cancelled') { await started.promise; await s.get(`/api/chat/cancel?stream_id=${streamId}`) }
    await s.deps.turns.finished(streamId)
    const terminal = (await s.deps.journal.readRunEvents(sid, streamId)).find((e) => e.terminal)!.event
    return { sid, streamId, terminal }
  }
  /** Calls `intercept` in place of each save of `sid`'s record after its turn was settled on it. */
  function onSettledSave(sid: string, intercept: (save: () => Promise<void>) => Promise<void>): () => void {
    const store = s.deps.sessionStore
    const save = store.save.bind(store)
    const spy = vi.spyOn(store, 'save').mockImplementation((session, opts) => session.session_id === sid && !session.active_stream_id ? intercept(() => save(session, opts)) : save(session, opts))
    onTestFinished(() => { spy.mockRestore() })
    return () => { spy.mockRestore() }
  }
  const shown = (rows: Message[]) => rows.map((m) => [m.content, m._terminal_state ?? null])
  const turnRows = (outcome: Outcome) => [['question', null], ...ROWS[outcome]]
  const settled = (outcome: Outcome) => [['earlier', null], ['reply', null], ...turnRows(outcome)]
  const persisted = async (sid: string): Promise<Session> => (await s.deps.sessionStore.load(sid))!
  const TERMINAL: Record<Outcome, string> = { completed: 'done', errored: 'apperror', cancelled: 'cancel' }

  it.each(OUTCOMES)('a rename that holds the chat while its %s turn settles keeps its title and the turn', async (outcome) => {
    const store = s.deps.sessionStore
    let rename: Promise<unknown> = Promise.reject(new Error('the turn never settled'))
    rename.catch(() => undefined)
    const { sid } = await runTo(outcome, (id) => {
      const read = s.deps.sessions.settlementRead.bind(s.deps.sessions)
      let settling = false
      onSettledSave(id, (save) => { settling = true; return save() })
      const spy = vi.spyOn(s.deps.sessions, 'settlementRead').mockImplementationOnce(async (session) => {
        const copied = deferred()
        rename = store.withLock(id, async () => {
          const copy = await store.load(id)
          const lock = vi.spyOn(store, 'withLock')
          onTestFinished(() => { lock.mockRestore() })
          copied.resolve()
          await vi.waitFor(() => { expect(settling || lock.mock.calls.length > 0).toBe(true) })
          copy!.title = 'Renamed'
          await store.save(copy!)
          store.sessions.set(id, copy!)
        })
        rename.catch(() => undefined)
        await copied.promise
        return read(session)
      })
      onTestFinished(() => { spy.mockRestore() })
    })
    await rename
    const saved = await persisted(sid)
    expect([saved.title, saved.active_stream_id, shown(saved.messages)]).toEqual(['Renamed', null, settled(outcome)])
  })

  it.each(OUTCOMES)('a %s turn whose save another server overtook settles on what that server wrote', async (outcome) => {
    const { sid, terminal } = await runTo(outcome, (id) => {
      let overtaken = false
      onSettledSave(id, async (save) => {
        if (!overtaken) {
          overtaken = true
          const copy = await persisted(id)
          copy.title = 'Renamed'
          copy.messages.push({ role: 'assistant', content: 'late reply', message_id: 'late', _turn_id: 'earlier-turn' })
          await s.deps.sessionStore.save(copy)
        }
        await save()
      })
    })
    const saved = await persisted(sid)
    expect(terminal).toBe(TERMINAL[outcome])
    expect([saved.title, saved.active_stream_id, shown(saved.messages)]).toEqual(['Renamed', null, [['earlier', null], ['reply', null], ['late reply', null], ...turnRows(outcome)]])
  })

  it('a completed turn whose chat another server cleared before the save stays out of it and ends interrupted', async () => {
    const { sid, terminal } = await runTo('completed', (id) => {
      let cleared = false
      onSettledSave(id, async (save) => {
        if (!cleared) {
          cleared = true
          const copy = await persisted(id)
          clearPendingTurn(copy)
          Object.assign(copy, { messages: [], clear_generation: 'elsewhere' })
          await s.deps.sessionStore.save(copy)
        }
        await save()
      })
    })
    expect(terminal).toBe('apperror')
    expect((await persisted(sid)).messages).toEqual([])
  })

  it.each(OUTCOMES)('a %s turn whose save failed once is saved by the next read', async (outcome) => {
    const { sid, terminal } = await runTo(outcome, (id) => {
      let failed = false
      onSettledSave(id, (save) => { if (failed) return save(); failed = true; return Promise.reject(new Error('synthetic full disk')) })
    })
    await s.get(`/api/session?session_id=${sid}`)
    const saved = await persisted(sid)
    expect(terminal).toBe(TERMINAL[outcome])
    expect([saved.active_stream_id, shown(saved.messages)]).toEqual([null, settled(outcome)])
  })

  it.each(OUTCOMES)('a %s turn the store keeps refusing stays readable, resident and journaled until a save succeeds', async (outcome) => {
    const store = s.deps.sessionStore
    let recover = (): void => undefined
    const { sid, streamId, terminal } = await runTo(outcome, (id) => { recover = onSettledSave(id, () => Promise.reject(new Error('synthetic full disk'))) })
    expect(terminal).toBe(TERMINAL[outcome])
    const read = async () => ((await json(await s.get(`/api/session?session_id=${sid}`))).session as { messages: Message[] }).messages.map((m) => m.content)
    const before = await read()
    expect(before).toContain(ROWS[outcome][0]![0])
    expect((await persisted(sid)).active_stream_id).toBe(streamId)
    expect(await store.isEvictable(store.sessions.get(sid))).toBe(false)
    await s.deps.journal.pruneSettled({ now: Date.now() / 1000 + 365 * 86400, retentionSeconds: 0, maxRuns: 1, protectedRuns: sessionRunReferences(store.backend) })
    expect((await s.deps.journal.readRunEvents(sid, streamId)).length).toBeGreaterThan(0)
    recover()
    expect(await read()).toEqual(before)
    const saved = await persisted(sid)
    expect([saved.active_stream_id, shown(saved.messages)]).toEqual([null, settled(outcome)])
    expect(await store.isEvictable(store.sessions.get(sid))).toBe(true)
  })

  it('an in-place edit whose save failed stays resident under eviction pressure until the next save writes it (TAL-3601)', async () => {
    const store = s.deps.sessionStore
    const session = await store.newSession()
    session.messages = [{ role: 'user', content: 'first wording' }]
    await store.save(session)
    session.messages[0]!.content = 'edited wording'
    const write = vi.spyOn(store.backend, 'write').mockRejectedValueOnce(new Error('synthetic full disk'))
    onTestFinished(() => { write.mockRestore() })
    await expect(store.save(session)).rejects.toThrow('synthetic full disk')
    await store.newSession()
    await store.evictOverCap(1)
    await post(s, '/api/session/rename', { session_id: session.session_id, title: 'Renamed' })
    const saved = await persisted(session.session_id)
    expect([saved.title, shown(saved.messages)]).toEqual(['Renamed', [['edited wording', null]]])
    expect(await store.isEvictable(session)).toBe(true)
  })
})
