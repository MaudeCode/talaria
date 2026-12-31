import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionEnvelopeSchema, ChatEventSchema, type GatewaySnapshot, type GatewaySessionResult } from '@maudecode/talaria-web-contracts'
import type { StreamFrame } from '../sidecar/client.js'
import { type SseFrame, type TestServer, openStateDb } from '../test/harness.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { admission, attached, bootOwnerAttachment, fixture, ownerHelpers, sid, snapshot } from '../test/gateway-owner.js'
import { GatewaySessions } from './gateway-sessions.js'
import { CANONICAL_READ_ONLY_REASON } from './state-db.js'
import type { DocumentBackend, StoredDocument } from './storage/backend.js'

const cronRefusal = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/native-cron-refusal.json', import.meta.url), 'utf8')) as { completion: Record<string, unknown>; event: { event: string; data: Record<string, unknown> } }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((release) => { resolve = release })
  return { promise, resolve }
}

describe('canonical owner attachment', () => {
  let s: TestServer
  let db: DatabaseSync
  let sidecar: FakeSidecar
  beforeEach(async () => { ({ s, db, sidecar } = await bootOwnerAttachment()) })
  afterEach(async () => { db.close(); await s.close() })
  const { post, observeOwner, holdOwnerReceipt } = ownerHelpers(() => ({ s, sidecar }))
  /** Opens the session list's event stream; `body` is the notification text of the first completion it carries. */
  const completionNotice = async (): Promise<{ body: Promise<string | undefined> }> => {
    let subscribed!: () => void
    const ready = new Promise<void>((resolve) => { subscribed = resolve })
    const audio = (frame: SseFrame) => (frame.data as { web_audio?: { notification?: { body: string } }[] }).web_audio ?? []
    const frames = s.sse('/api/sessions/events', (frame) => {
      if (frame.event === 'initial') subscribed()
      return frame.event === 'sessions_changed' && audio(frame).length > 0
    })
    await ready
    return { body: frames.then((read) => audio(read.at(-1)!)[0]?.notification?.body) }
  }

  it('classifies an elapsed native cache deadline as cold in the public snapshot', async () => {
    sidecar.respond('gateway.session', () => attached(snapshot({ prompt_cache_warm_until: 1 })))
    const response = await s.get(`/api/session?session_id=${sid}`)
    expect(SessionEnvelopeSchema.parse(await response.json()).session.prompt_cache).toEqual({ state: 'cold' })
  })

  it('refreshes an idle native cache from the attached owner and excludes stale frames', async () => {
    const first = 1_800_000_001
    const renewed = 1_800_000_301
    let snap = snapshot({ prompt_cache_warm_until: first })
    let emit!: (frame: Omit<StreamFrame, 'seq'>) => void
    const controller = new AbortController()
    sidecar.respond('gateway.session', (params, send, opts) => {
      if (params.action !== 'watch') return attached(snap)
      emit = send
      send({ event: 'snapshot', data: attached(snap) })
      send({ event: 'replay_complete', data: {} })
      return new Promise((resolve) => { opts.signal!.addEventListener('abort', () => { resolve(attached(snap)) }, { once: true }) })
    })
    const cache = async () => SessionEnvelopeSchema.parse(await (await s.get(`/api/session?session_id=${sid}`)).json()).session.prompt_cache
    const changes = vi.spyOn(s.deps.channels, 'emit')
    const usage = (seq: number, deadline: number, generation?: number) => {
      emit({ event: 'event', data: { type: 'session.usage', session_id: sid, replay_epoch: snap.replay_epoch, seq, execution_generation: generation, payload: { prompt_cache_warm_until: deadline } } })
    }
    const observation = await s.deps.sessions.owner!.observe(sid, 'default', controller.signal)
    try {
      expect(await cache()).toMatchObject({ state: 'live', warm_until: first })
      changes.mockClear()
      snap = snapshot({ prompt_cache_warm_until: renewed, last_sequence: 5 })
      usage(5, renewed)
      expect(changes).toHaveBeenCalledWith(sid, 'session-updated', expect.objectContaining({ session_id: sid }), 'default')
      expect(await cache()).toMatchObject({ state: 'live', warm_until: renewed })
      changes.mockClear()
      usage(6, first, 0)
      usage(5, first)
      expect(changes).not.toHaveBeenCalled()
      snap = snapshot({ last_sequence: 7 })
      usage(7, 0)
      expect(await cache()).toEqual({ state: 'cold' })
    } finally { controller.abort(); await observation!.ended }
  })

  it('withholds native transcript projection until an in-flight Talaria admission has its receipt', async () => {
    let stored: StoredDocument | null = null, revision = 0
    const documents: DocumentBackend = {
      get: () => Promise.resolve(structuredClone(stored)),
      put: (_namespace, _key, value) => { stored = { value: structuredClone(value), revision: String(++revision) }; return Promise.resolve(stored.revision) },
      delete: () => { stored = null; return Promise.resolve(true) },
      list: () => Promise.resolve([]),
    }
    const owner = new GatewaySessions({ service: s.deps.sessions, sidecar: () => sidecar, registry: s.deps.registry, journal: s.deps.journal,
      events: s.deps.events, channels: s.deps.channels, activityDocuments: documents, profileHome: s.deps.profileHome, activeProfile: s.deps.activeProfile,
      showReasoning: () => Promise.resolve(true), redactEnabled: () => true, now: () => 1000, log: () => undefined })
    s.deps.sessions.owner = owner
    vi.spyOn(s.deps.sessions, 'workspaceNames').mockResolvedValue(() => null)
    const begun = deferred<undefined>(), read = deferred<undefined>(), ack = deferred<GatewaySessionResult>()
    let snap = snapshot(), submitted = false
    sidecar.respond('gateway.session', (params) => {
      if (params.action === 'submit') {
        submitted = true
        snap = snapshot({ messages: [{ role: 'user', content: 'Private native instruction', message_id: 'native-input' }] })
        begun.resolve(undefined)
        return ack.promise
      }
      if (submitted && params.action === 'snapshot') read.resolve(undefined)
      return attached(snap)
    })
    const activity = { version: 1 as const, origin: 'talaria' as const, id: 'in-flight', kind: 'future', summary: 'Safe native activity' }
    const sending = owner.submit(sid, { message: 'Private native instruction', submission_id: 'in-flight-input' }, undefined, undefined, activity)
    await begun.promise
    let projected = false
    const viewing = owner.project({ session_id: sid, profile: 'default', read_only_reason: CANONICAL_READ_ONLY_REASON }).then((value) => { projected = true; return value })
    try {
      await read.promise
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(projected).toBe(false)
    } finally { ack.resolve({ ...attached(snap), receipt: { ...admission('terminal'), input_id: undefined, outcome: 'completed' } }) }
    await sending
    expect((await viewing).messages).toContainEqual(expect.objectContaining({ _talaria_activity: activity }))
  })

  it('binds activity to the canonical input receipt before projection, and keeps owner-authored lookalikes ordinary', async () => {
    const activity = { version: 1 as const, origin: 'talaria' as const, id: 'issued-event', kind: 'future_kind', summary: 'A safe native activity' }
    let snap = snapshot()
    let instruction = ''
    sidecar.respond('gateway.session', (params) => {
      if (params.action !== 'submit') return attached(snap)
      instruction = params.text ?? ''
      const receipt = { ...admission('terminal'), input_id: undefined, outcome: 'completed' }
      snap = snapshot({ messages: [
        { role: 'user', content: instruction, message_id: receipt.admission_id },
        { role: 'assistant', content: 'An ordinary native answer', message_id: 'answer' },
        { role: 'user', content: instruction, message_id: 'quoted', _talaria_activity: activity },
      ], pending: [receipt], message_count: 3 })
      return { ...attached(snap), receipt }
    })
    await s.deps.sessions.owner!.submit(sid, { message: 'Complete private instruction', submission_id: 'issued-input' }, undefined, undefined, activity)
    expect(instruction).toBe('Complete private instruction')
    for (const query of ['', '&limit=1', '&limit=10']) {
      const shown = SessionEnvelopeSchema.parse(await (await s.get(`/api/session?session_id=${sid}${query}`)).json()).session
      const rows = shown.messages ?? []
      const issued = rows.find((row) => row.message_id === 'native-input')
      if (query !== '&limit=1') expect(issued?._talaria_activity).toEqual(activity)
      expect(rows.find((row) => row.message_id === 'quoted')?._talaria_activity).toBeUndefined()
      expect(rows.find((row) => row.message_id === 'answer')?._talaria_activity).toBeUndefined()
    }
  })

  it('reports a confirmed native refusal without presenting it as a submitted notification', async () => {
    const activity = { version: 1 as const, origin: 'talaria' as const, id: 'refused-event', kind: 'decision_submitted', summary: 'Decision review submitted' }
    let snap = snapshot()
    sidecar.respond('gateway.session', (params) => {
      if (params.action !== 'submit') return attached(snap)
      const receipt = { ...admission('terminal'), input_id: params.request_id, outcome: 'failed' }
      snap = snapshot({ messages: [{ role: 'user', content: 'Private instruction', message_id: receipt.admission_id }], pending: [receipt] })
      return { ...attached(snap), receipt }
    })
    await expect(s.deps.sessions.owner!.submit(sid, { message: 'Private instruction', submission_id: 'refused-input' }, undefined, undefined, activity)).rejects.toMatchObject({ status: 409 })
    const detail = SessionEnvelopeSchema.parse(await (await s.get(`/api/session?session_id=${sid}`)).json()).session
    expect(detail.messages?.[0]?._talaria_activity?.summary).toBe('Message delivery refused')
  })

  it('does not assign provenance to a native receipt for another input', async () => {
    let snap = snapshot()
    sidecar.respond('gateway.session', (params) => {
      if (params.action !== 'submit') return attached(snap)
      const receipt = { ...admission('terminal'), input_id: 'another-input', outcome: 'completed' }
      snap = snapshot({ messages: [{ role: 'user', content: 'A different user message', message_id: receipt.admission_id }] })
      return { ...attached(snap), receipt }
    })
    const activity = { version: 1 as const, origin: 'talaria' as const, id: 'issued', kind: 'future', summary: 'A Talaria message' }
    await expect(s.deps.sessions.owner!.submit(sid, { message: 'Private instruction', submission_id: 'issued-input' }, undefined, undefined, activity)).rejects.toMatchObject({ extra: { outcome_unknown: true } })
    const detail = SessionEnvelopeSchema.parse(await (await s.get(`/api/session?session_id=${sid}`)).json()).session
    expect(detail.messages?.[0]?._talaria_activity).toBeUndefined()
    expect(detail.messages?.[0]?.content).toBe('A different user message')
  })

  describe('native todo state (TAL-1314)', () => {
    const todoFixture = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/web-native-todos.json', import.meta.url), 'utf8')) as { owner: Record<string, unknown>; public: Record<string, unknown> }
    const raw = todoFixture.owner
    const display = todoFixture.public
    const withTodo = (todo: unknown, extra: Partial<GatewaySnapshot> = {}) => snapshot({ ...extra, todo_state: todo } as Partial<GatewaySnapshot>)
    const detail = async () => SessionEnvelopeSchema.parse(await (await s.get(`/api/session?session_id=${sid}`)).json()).session

    it('restores owner todos on attach before a new tool call and clears explicit null or empty state', async () => {
      let snap = withTodo(raw)
      sidecar.respond('gateway.session', () => attached(snap))
      expect((await detail()).todo_state).toMatchObject(display)
      for (const clear of [null, { todos: [], revision: 4 }]) {
        snap = withTodo(clear, { last_sequence: 5 })
        expect((await detail()).todo_state).toMatchObject({ todos: [], display_items: [], total_count: 0 })
      }
      snap = snapshot({ messages: [{ role: 'tool', content: JSON.stringify(raw) }] })
      expect((await detail()).todo_state).toMatchObject(display)
      expect(sidecar.calls.some((call) => call.method === 'chat.start')).toBe(false)
    })

    it('streams a full normalized update from another viewer and rejects duplicate or stale owner events', async () => {
      const watch = await observeOwner(withTodo(null, { running: true, pending: [admission()] }))
      watch.event('todo.updated', raw, 1, { seq: 5 })
      for (const stamps of [{ seq: 5 }, { seq: 4 }, { seq: 6, session_id: 'other' }, { seq: 6, replay_epoch: 'obsolete' }, { seq: 6, authority_epoch: 9 }, { seq: 6, execution_generation: 0 }])
        watch.event('todo.updated', { todos: [{ content: 'Stale task' }], revision: 99 }, 1, stamps)
      await vi.waitFor(async () => { expect((await detail()).todo_state).toMatchObject(display) })
      watch.finish()
      const frames = await watch.read
      expect(frames.filter((frame) => frame.event === 'todo_state').map((frame) => frame.data)).toEqual([expect.objectContaining(display)])
    })

    // TAL-1422: an owner chat's plan reaches its activity row through the run it streams, like a direct run's.
    it('records the owner plan on its run for the Live Activity rows, ignoring rejected events', async () => {
      const watch = await observeOwner(withTodo(null, { running: true, pending: [admission()] }))
      try {
        const plan = () => [...s.deps.registry.activeRuns.values()].find((run) => run.session_id === sid)?.plan
        watch.event('todo.updated', raw, 1, { seq: 5 })
        watch.event('todo.updated', { todos: [{ content: 'Stale task' }], revision: 99 }, 1, { seq: 4 })
        await vi.waitFor(() => { expect(plan()).toEqual({ completed: 1, total: 2 }) })
        // Every item done: nothing left to track.
        watch.event('todo.updated', { todos: [{ content: 'Owner task', status: 'completed' }, { content: 'Finished task', completed: true }], revision: 4 }, 1, { seq: 6 })
        await vi.waitFor(() => { expect(plan()).toEqual({ completed: 0, total: 0 }) })
      } finally { watch.finish(); await watch.read }
    })

    it('takes the owner plan from the snapshot it attaches to and from each replacement snapshot', async () => {
      const watch = await observeOwner(withTodo(raw, { running: true, pending: [admission()] }))
      try {
        const plan = () => [...s.deps.registry.activeRuns.values()].find((run) => run.session_id === sid)?.plan
        // Attached mid-plan: the plan shows before the owner writes it again.
        expect(plan()).toEqual({ completed: 1, total: 2 })
        // A replay gap's snapshot carries the owner's current list.
        watch.snapshot({ todo_state: { todos: [{ content: 'One', status: 'completed' }, { content: 'Two' }, { content: 'Three' }], revision: 5 }, last_sequence: 9 }, true)
        await vi.waitFor(() => { expect(plan()).toEqual({ completed: 1, total: 3 }) })
      } finally { watch.finish(); await watch.read }
    })

    it('keeps snapshot precedence across replay and replaces todos on a new execution or owner epoch', async () => {
      const watch = await observeOwner(withTodo(raw, { running: true, pending: [admission()], last_sequence: 8 }))
      watch.event('todo.updated', { todos: [{ content: 'Old replay' }], revision: 2 }, 1, { seq: 7 })
      expect((await detail()).todo_state).toMatchObject(display)
      watch.snapshot({ todo_state: null, execution_generation: 2, last_sequence: 10 }, true)
      watch.event('todo.updated', raw, 1, { seq: 11 })
      await vi.waitFor(async () => { expect((await detail()).todo_state).toMatchObject({ display_items: [], total_count: 0 }) })
      watch.snapshot({ todo_state: { todos: [{ content: 'Replacement' }], revision: 1 }, authority_epoch: 2, replay_epoch: 'new-owner', execution_generation: 1, last_sequence: 1 }, true)
      watch.event('todo.updated', raw, 2, { seq: 100, authority_epoch: 1, replay_epoch: 'owner-epoch' })
      await vi.waitFor(async () => { expect((await detail()).todo_state).toMatchObject({ display_items: [{ text: 'Replacement', state: 'pending' }], total_count: 1 }) })
      watch.finish()
      await watch.read
    })

    it('restores a newer todo revision from replay when the transcript snapshot trails it', async () => {
      const watch = await observeOwner(withTodo({ todos: [], revision: 2 }, { running: true, pending: [admission()], last_sequence: 8 }))
      try {
        watch.event('todo.updated', raw, 1, { seq: 7 })
        await vi.waitFor(async () => { expect((await detail()).todo_state).toMatchObject(display) })
      } finally { watch.finish(); await watch.read }
    })

    it('accepts a new generation todo revision after session.info without restoring old events', async () => {
      const watch = await observeOwner(withTodo(raw, { running: true, pending: [admission()] }))
      const next = { todos: [{ content: 'New generation' }], revision: 1 }
      try {
        watch.event('session.info', { authority_epoch: 1, execution_generation: 2, running: true, pending: [{ ...admission(), execution_generation: 2 }] })
        watch.event('todo.updated', next, 2, { seq: 8 })
        watch.event('todo.updated', raw, 1, { seq: 9 })
        await vi.waitFor(async () => { expect((await detail()).todo_state).toMatchObject({ display_items: [{ text: 'New generation' }] }) })
      } finally {
        watch.snapshot({ execution_generation: 2, todo_state: next, last_sequence: 8 }, false, false)
        watch.finish()
        await watch.read
      }
    })

    it('isolates same-ID idle plans by profile and invalidates both viewers without an active run', async () => {
      const otherHome = join(s.state, 'profiles', 'work')
      mkdirSync(otherHome, { recursive: true })
      const other = openStateDb(join(otherHome, 'state.db'))
      other.exec(fixture.schema.join('\n'))
      for (const sql of fixture.inserts) other.exec(sql)
      const controllers = [new AbortController(), new AbortController(), new AbortController()]
      const emitters = new Map<string, (frame: Omit<StreamFrame, 'seq'>) => void>()
      sidecar.respond('gateway.session', (params, send, opts) => {
        const snap = withTodo(null)
        if (params.action !== 'watch') return attached(snap)
        emitters.set(params.profile_home, send)
        send({ event: 'snapshot', data: attached(snap) })
        return new Promise((resolve) => { opts.signal!.addEventListener('abort', () => { resolve(attached(snap)) }, { once: true }) })
      })
      const changes = vi.spyOn(s.deps.channels, 'emit')
      try {
        for (const [i, profile] of ['default', 'default', 'work'].entries()) await s.deps.sessions.owner!.observe(sid, profile, controllers[i]!.signal)
        expect(emitters.size).toBe(2)
        for (const [home, send] of emitters) send({ event: 'event', data: { type: 'todo.updated', session_id: sid, authority_epoch: 1, replay_epoch: 'owner-epoch', execution_generation: 1, seq: 5, payload: { todos: [{ content: home === otherHome ? 'Work plan' : 'Default plan' }], revision: 1 } } })
        for (const [profile, text] of [['default', 'Default plan'], ['work', 'Work plan']]) {
          const response = await s.get(`/api/session?session_id=${sid}`, { headers: { cookie: `hermes_profile=${profile}` } })
          expect(SessionEnvelopeSchema.parse(await response.json()).session.todo_state).toMatchObject({ display_items: [{ text }] })
          expect(changes.mock.calls.some(([id, event, , scope]) => id === sid && event === 'session-updated' && scope === profile)).toBe(true)
        }
        expect(s.deps.registry.activeRunStreamForSession(sid)).toBeNull()
      } finally { for (const controller of controllers) controller.abort(); other.close() }
    })
  })

  it('lights the sidebar row while a native watch runs and announces its start (TAL-1564)', async () => {
    const changes = vi.spyOn(s.deps.events, 'publish')
    const row = async () => ((await (await s.get('/api/sessions')).json() as { sessions: Record<string, unknown>[] }).sessions).find((r) => r.session_id === sid)
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    expect(changes.mock.calls.some(([, opts]) => opts?.sessionId === sid)).toBe(true)
    expect(await row()).toMatchObject({ is_streaming: true, active_stream_id: watch.stream })
    watch.finish()
    await watch.read
    await vi.waitFor(async () => { expect(await row()).toMatchObject({ is_streaming: false, active_stream_id: null }) })
  })

  it('publishes a generic completion for a live owner-confirmed turn with no answer', async () => {
    const notice = await completionNotice()
    const prompt = admission()
    const watch = await observeOwner(snapshot({ running: true, pending: [prompt], messages: [
      { role: 'user', content: 'Previous prompt', message_id: 'previous' },
      { role: 'assistant', content: 'Previous answer', message_id: 'previous-answer' },
      { role: 'user', content: 'Current prompt', message_id: prompt.admission_id },
    ], message_count: 3 }))
    watch.finish()
    await watch.read
    expect(await notice.body).toBe('Completed')
  })

  it('quotes the native final answer when the completion frame windows out its prompt', async () => {
    const notice = await completionNotice()
    const prompt = admission()
    const user = { role: 'user', content: 'Run the checks', message_id: prompt.admission_id }
    const watch = await observeOwner(snapshot({ running: true, pending: [prompt], messages: [user], message_count: 1 }))
    const messages = [
      user,
      ...Array.from({ length: 119 }, (_, i) => ({ role: 'assistant', content: `Check ${String(i + 1)} passed`, message_id: `check-${String(i + 1)}` })),
      { role: 'assistant', content: '**All checks passed**', message_id: 'final-answer' },
    ]
    watch.snapshot({ messages, message_count: messages.length }, false, false)
    watch.finish()
    const frames = await watch.read
    expect(frames.find(({ event }) => event === 'done')?.data).toMatchObject({ session: { _messages_offset: 1, _messages_truncated: true } })
    expect(await notice.body).toBe('All checks passed')
  })

  it('quotes the final answer of a chat whose rows come from its stored read (TAL-2817)', async () => {
    const notice = await completionNotice()
    const prompt = admission()
    const rows = [{ row_kind: 'message', role: 'user', text: prompt.text, row_id: 1 }, { row_kind: 'message', role: 'assistant', text: 'Stored answer', row_id: 2 }]
    const watch = await observeOwner(snapshot({ running: true, pending: [prompt], messages: rows, message_count: 2, stored_rows: true }))
    watch.finish()
    await watch.read
    expect(await notice.body).toBe('Stored answer')
  })

  it('quotes the finished turn when the next prompt in the stored read has the same text (TAL-3604)', async () => {
    const notice = await completionNotice()
    const prompt = admission()
    const row = (row_id: number, role: string, text: string | null | undefined) => ({ row_kind: 'message', role, text, row_id })
    const messages = [row(1, 'user', prompt.text), row(2, 'assistant', 'Current answer')]
    const watch = await observeOwner(snapshot({ running: true, pending: [prompt], messages, message_count: 2, stored_rows: true }))
    const receipt = holdOwnerReceipt()
    watch.finish()
    watch.snapshot({ execution_generation: 2, running: true, messages: [...messages, row(3, 'user', prompt.text), row(4, 'assistant', 'Newer answer')],
      message_count: 4 }, false, false)
    try { await vi.waitFor(() => { expect(receipt.requested).toBe(true) }) } finally { receipt.release() }
    await watch.read
    expect(await notice.body).toBe('Current answer')
  })

  it('keeps the native completion answer when the read already sees the next execution', async () => {
    const notice = await completionNotice()
    const prompt = admission()
    const messages = [
      { role: 'user', content: 'Current prompt', message_id: prompt.admission_id },
      { role: 'assistant', content: '**Current answer** with ghp_abcdefghij0123456789', message_id: 'current-answer' },
    ]
    const watch = await observeOwner(snapshot({ running: true, pending: [prompt], messages, message_count: messages.length }))
    const receipt = holdOwnerReceipt()
    watch.finish()
    watch.snapshot({ execution_generation: 2, running: true, messages: [...messages,
      { role: 'user', content: 'Newer prompt', message_id: 'newer' },
      { role: 'assistant', content: 'Newer answer', message_id: 'newer-answer' },
    ], message_count: 4 }, false, false)
    try { await vi.waitFor(() => { expect(receipt.requested).toBe(true) }) } finally { receipt.release() }
    await watch.read
    expect(await notice.body).toBe('Current answer with ghp_ab...6789')
  })

  it.each(['failed', 'cancelled'])('keeps native %s completions quiet', async (outcome) => {
    const changes = vi.spyOn(s.deps.events, 'publish')
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.finish(1, outcome)
    await watch.read
    expect(changes.mock.calls.some(([reason]) => reason === 'web_completion')).toBe(false)
  })

  it('keeps a native completion received during replay quiet', async () => {
    const changes = vi.spyOn(s.deps.events, 'publish')
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.replaySnapshot()
    watch.finish()
    watch.replayComplete('completed')
    await watch.read
    expect(changes.mock.calls.some(([reason]) => reason === 'web_completion')).toBe(false)
  })

  it('keeps reaction readback from settling before queued native completion events', async () => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    await vi.waitFor(() => { expect(watch.attached).toBe(true) })
    watch.reactionSnapshot()
    watch.event('message.complete', cronRefusal.completion)
    watch.finish(1, 'failed')
    const frames = await watch.read
    expect(frames.some((frame) => frame.event === 'done')).toBe(false)
    expect(frames.find((frame) => frame.event === 'apperror')?.data).toMatchObject({ type: 'cron_session_read_only', retryable: false })
  })

  it.each([false, true])('replays a cron refusal that settled before the submit acknowledgement, viewed=%s', async (viewed) => {
    const snap = snapshot()
    sidecar.respond('gateway.session', (params, send, opts) => {
      if (params.action === 'watch') {
        send({ event: 'snapshot', data: { ...attached(snap), replaying: true } })
        send({ event: 'event', data: { type: 'message.complete', payload: cronRefusal.completion, session_id: sid, authority_epoch: 1, replay_epoch: 'owner-epoch', execution_generation: 1 } })
        send({ event: 'replay_complete', data: {} })
        return new Promise((resolve) => { opts.signal!.addEventListener('abort', () => { resolve(attached(snap)) }, { once: true }) })
      }
      return { ...attached(snap), receipt: ['submit', 'receipt'].includes(params.action) ? { ...admission('terminal'), outcome: 'failed' } : null }
    })
    const controller = new AbortController()
    const observer = viewed ? await s.deps.sessions.owner!.observe(sid, 'default', controller.signal) : null
    try {
      const response = await post('/api/chat/start', { session_id: sid, submission_id: 'fast-refusal', message: 'ordinary input' })
      const body = await response.json() as { stream_id?: string }
      expect(body.stream_id).toBeTruthy()
      const frames = await s.sse(`/api/chat/stream?stream_id=${body.stream_id}&replay=1`, (f) => f.event === 'apperror')
      expect(frames.find((f) => f.event === 'apperror')?.data).toMatchObject(cronRefusal.event.data)
    } finally { controller.abort(); observer?.release(); await observer?.ended }
  })

  it('preserves the real cron refusal through public SSE and journal replay exactly once', async () => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.event('message.complete', cronRefusal.completion)
    watch.event('message.complete', cronRefusal.completion)
    watch.finish(1, 'failed')
    watch.finish(1, 'failed')
    const frames = await watch.read
    const errors = frames.filter((f) => f.event === 'apperror')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.data).toMatchObject(cronRefusal.event.data)
    expect(ChatEventSchema.safeParse(errors[0]).success).toBe(true)
    const replay = await s.sse(`/api/chat/stream?stream_id=${watch.stream}&replay=1`, (f) => f.event === 'apperror')
    expect(replay.find((f) => f.event === 'apperror')?.data).toEqual(errors[0]?.data)
    expect(sidecar.calls.some((c) => c.method === 'chat.start' || c.method === 'cron.run')).toBe(false)
  })

  it('waits for retained owner events before settling an idle reconnect snapshot', async () => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.snapshot({ running: false, pending: [] }, false, false)
    // The owner became idle between attachment and the watch's initial snapshot.
    // The sidecar marks that snapshot until its retained events have drained.
    watch.replaySnapshot()
    watch.event('message.complete', cronRefusal.completion)
    watch.replayComplete('failed')
    expect((await watch.read).find((f) => f.event === 'apperror')?.data).toMatchObject(cronRefusal.event.data)
  })

  it.each(['generation', 'authority', 'replay', 'gap'] as const)('discards a cron descriptor on %s replacement', async (replacement) => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.event('message.complete', cronRefusal.completion)
    watch.snapshot(replacement === 'generation' ? { execution_generation: 2 } : replacement === 'authority' ? { authority_epoch: 2 } : replacement === 'replay' ? { replay_epoch: 'next' } : {}, replacement === 'gap')
    watch.finish(replacement === 'generation' ? 2 : 1, 'failed')
    expect((await watch.read).find((f) => f.event === 'apperror')?.data).toMatchObject({ type: 'owner_turn_failed', message: 'The owning Agent could not complete this turn' })
  })

  it.each([{ session_id: 'another' }, { authority_epoch: 99 }, { replay_epoch: 'stale' }, { execution_generation: 99 }])('ignores a stale cron completion %j', async (stamps) => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.event('message.complete', cronRefusal.completion, 1, stamps)
    watch.finish(1, 'failed')
    expect((await watch.read).find((f) => f.event === 'apperror')?.data).toMatchObject({ type: 'owner_turn_failed' })
  })

  it.each([
    {},
    { ...cronRefusal.completion, error_surface: { layer: 'gateway', code: 'provider_failure', retryable: false }, text: 'private diagnostic' },
    { ...cronRefusal.completion, error_surface: { layer: 'gateway', code: 'cron_session_read_only', retryable: true } },
    { ...cronRefusal.completion, error_surface: { layer: 'gateway', code: 'cron_session_read_only' } },
    { ...cronRefusal.completion, error_surface: { code: 'cron_session_read_only', retryable: false } },
    { ...cronRefusal.completion, text: '' },
    { ...cronRefusal.completion, admission_id: 'another-input' },
    { ...cronRefusal.completion, error_surface: { layer: 'provider', code: 'cron_session_read_only', retryable: false }, text: 'private diagnostic' },
  ])('keeps an old or unrelated owner failure generic %j', async (payload) => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.event('message.complete', payload)
    watch.finish(1, 'failed')
    const error = (await watch.read).find((f) => f.event === 'apperror')?.data
    expect(error).toMatchObject({ type: 'owner_turn_failed', message: 'The owning Agent could not complete this turn' })
    expect(error).not.toHaveProperty('retryable')
  })

  it('redacts cron refusal text and never forwards private descriptor fields', async () => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456'
    watch.event('message.complete', { ...cronRefusal.completion, text: `${String(cronRefusal.completion.text)} ${secret}`, error_surface: { layer: 'gateway', code: 'cron_session_read_only', retryable: false, provider: 'private-provider', details: secret } })
    watch.finish(1, 'failed')
    const serialized = JSON.stringify(await watch.read)
    expect(serialized).toContain('Start a new chat to send it.')
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('private-provider')
  })

  it.each([
    ['failed', 'apperror'],
    ['completed', 'done'],
    ['cancelled', 'cancel'],
  ] as const)('surfaces redacted pending_steer from a %s terminal receipt before %s without auto-replaying (TAL-3123)', async (outcome, terminalEvent) => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    const secret = 'ghp_abcdefghij0123456789'
    watch.finish(1, outcome, { pending_steer: `check ${secret} next` })
    const frames = await watch.read
    const names = frames.map((frame) => frame.event)
    const noticesFrames = frames.filter((frame) => frame.event === 'notices')
    expect(noticesFrames).toHaveLength(1)
    expect(names.indexOf('notices')).toBeLessThan(names.indexOf(terminalEvent))
    expect(ChatEventSchema.safeParse(noticesFrames[0]).success).toBe(true)
    const expectedNotice: unknown = expect.objectContaining({ level: 'warn', text: 'Unapplied steer: check ghp_ab...6789 next' })
    expect((noticesFrames[0]?.data as { notices?: unknown[] }).notices).toContainEqual(expectedNotice)
    const withdrawn = frames.filter((frame) => frame.event === 'steer_withdrawn')
    expect(withdrawn).toHaveLength(1)
    expect(names.indexOf('steer_withdrawn')).toBeLessThan(names.indexOf(terminalEvent))
    expect(withdrawn[0]?.data).toEqual({ steer_id: null, reason: 'stopped', text: 'check ghp_ab...6789 next' })
    expect(ChatEventSchema.safeParse(withdrawn[0]).success).toBe(true)
    const settled = frames.find((frame) => frame.event === terminalEvent)?.data as { session?: { notices?: unknown[] } } | undefined
    expect(settled?.session?.notices).toContainEqual(expectedNotice)
    // Reloading the session—even after a replay-epoch rotation on compression reset—preserves the notice for recovery.
    watch.snapshot({ running: false, pending: [], replay_epoch: 'post-reset-epoch' }, false, false)
    const reloaded = SessionEnvelopeSchema.parse(await (await s.get(`/api/session?session_id=${sid}`)).json()).session
    expect(reloaded.notices).toContainEqual(expectedNotice)
    const replay = await s.sse(`/api/chat/stream?stream_id=${watch.stream}&replay=1`, (frame) => frame.event === terminalEvent)
    expect(replay.filter((frame) => frame.event === 'steer_withdrawn').map((frame) => frame.data)).toEqual([withdrawn[0]?.data])
    expect(sidecar.calls.some((call) => call.method === 'chat.start' || (call.method === 'gateway.session' && (call.params as { action?: string }).action === 'submit'))).toBe(false)
  })

  it.each([
    ['older owner without pending_steer', {}],
    ['blank pending_steer', { pending_steer: '   \n  ' }],
    ['mismatched admission_id', { admission_id: 'other-input', pending_steer: 'stale' }],
    ['mismatched authority_epoch', { authority_epoch: 99, pending_steer: 'stale' }],
    ['mismatched execution_generation', { execution_generation: 99, pending_steer: 'stale' }],
  ] as const)('omits steer_withdrawn for %s (TAL-3123)', async (_label, extra) => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.finish(1, 'failed', extra)
    const frames = await watch.read
    expect(frames.some((frame) => frame.event === 'steer_withdrawn')).toBe(false)
    expect(frames.some((frame) => frame.event === 'notices')).toBe(false)
    expect(frames.some((frame) => frame.event === 'apperror')).toBe(true)
    const reloaded = SessionEnvelopeSchema.parse(await (await s.get(`/api/session?session_id=${sid}`)).json()).session
    expect(reloaded.notices ?? []).toEqual([])
  })


  it('keeps a new native turn observable while the previous projection is settling', async () => {
    const first = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    const controller = new AbortController()
    const viewer = await s.deps.sessions.owner!.observe(sid, 'default', controller.signal)
    const receipt = holdOwnerReceipt()
    try {
      first.finish()
      await vi.waitFor(() => { expect(receipt.requested).toBe(true) })
      first.snapshot({ running: true, execution_generation: 2, pending: [{ ...admission(), admission_id: 'successor-input', input_id: 'successor-request', execution_generation: 2 }] })
      await vi.waitFor(() => {
        expect(s.deps.registry.activeRunStreamForSession(sid)).not.toBe(first.stream)
        expect(s.deps.registry.activeRunStreamForSession(sid)).not.toBeNull()
      })
      const next = s.deps.registry.activeRunStreamForSession(sid)!
      receipt.release()
      const previous = await first.read
      expect(previous.find((frame) => frame.event === 'done')?.data).not.toHaveProperty('session')
      const read = s.sse(`/api/chat/stream?stream_id=${next}&replay=1&after_seq=0`, (frame) => frame.event === 'stream_end')
      first.event('message.delta', { text: 'Next turn output' }, 2)
      first.finish(2)
      expect((await read).filter((frame) => frame.event === 'token').map((frame) => frame.data)).toEqual([{ text: 'Next turn output' }])
      expect(sidecar.calls.filter((call) => call.method === 'gateway.session' && (call.params as { action: string }).action === 'watch')).toHaveLength(1)
    } finally {
      receipt.release()
      first.finish(2)
      controller.abort(); viewer?.release()
      await first.read
    }
  })

  it('waits for a settling run projection during server shutdown', async () => {
    const first = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    const controller = new AbortController()
    const viewer = await s.deps.sessions.owner!.observe(sid, 'default', controller.signal)
    const receipt = holdOwnerReceipt()
    first.finish()
    await vi.waitFor(() => { expect(receipt.requested).toBe(true) })
    const closing = s.deps.sessions.owner!.close()
    try {
      await viewer?.ended
      const state = await Promise.race([closing.then(() => 'closed'), new Promise<string>((resolve) => { setImmediate(() => { resolve('waiting') }) })])
      expect(state).toBe('waiting')
    } finally {
      receipt.release()
      controller.abort(); viewer?.release()
      await closing
      await first.read
    }
  })

  it('stamps a live tool start with when it arrived, and leaves a replayed one unstamped (TAL-2340)', async () => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.replaySnapshot()
    watch.event('tool.start', { tool_id: 'earlier', name: 'terminal', args: { command: 'npm test' } })
    watch.replayComplete('completed')
    watch.event('tool.start', { tool_id: 'live', name: 'terminal', args: { command: 'npm run lint' } })
    watch.finish()
    const frames = await watch.read
    const start = (id: string) => frames.find((frame) => frame.event === 'tool' && (frame.data as { id: string }).id === id)?.data
    // The owner's retained events carry no time of their own: attaching late must not restart a running call's clock.
    expect(start('earlier')).not.toHaveProperty('started_at')
    expect(start('live')).toMatchObject({ started_at: expect.any(Number) as unknown })
  })

  it('groups native tool frames as an owned turn does: prose ends a group, a subagent row keeps its own (TAL-2481)', async () => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.event('tool.start', { tool_id: 'a', name: 'terminal', args: { command: 'npm test' } })
    watch.event('tool.complete', { tool_id: 'a', name: 'terminal' })
    watch.event('tool.start', { tool_id: 'b', name: 'write_file', args: { path: 'notes.md' } })
    watch.event('message.delta', { text: 'Tests pass.' })
    watch.event('tool.start', { tool_id: 'c', name: 'terminal', args: { command: 'npm run lint' } })
    watch.event('subagent.progress', { subagent_id: 'child', goal: 'Review', summary: 'reading' })
    watch.event('subagent.progress', { subagent_id: 'child', goal: 'Review', summary: 'writing' })
    watch.event('tool.complete', { tool_id: 'c', name: 'terminal', is_error: true })
    watch.event('subagent.complete', { subagent_id: 'child', goal: 'Review', status: 'completed' })
    watch.finish()
    const frames = (await watch.read).filter((frame) => frame.event === 'tool' || frame.event === 'tool_complete').map((frame) => frame.data as { id: string; group_id?: string; group?: unknown })
    expect(frames.map((frame) => [frame.id, frame.group_id])).toEqual([
      ['a', 'group:0'], ['a', 'group:0'], ['b', 'group:0'],
      ['c', 'group:1'], ['owner-subagent-child', 'group:1'], ['owner-subagent-child', undefined], ['c', 'group:1'], ['owner-subagent-child', 'group:1'],
    ])
    expect(frames.at(-2)?.group).toMatchObject({ group_id: 'group:1', failed: 1, running: true })
    expect(frames.at(-1)?.group).toMatchObject({ group_id: 'group:1', failed: 1, running: false })
  })

  it('shows a held native interim answer live once, as the transcript keeps it (TAL-3265)', async () => {
    const prompt = admission()
    const user = { role: 'user', content: prompt.text, message_id: prompt.admission_id }
    const watch = await observeOwner(snapshot({ running: true, pending: [prompt], messages: [user], message_count: 1 }))
    watch.event('tool.start', { tool_id: 'a', name: 'terminal', args: { command: 'npm test' } })
    watch.event('message.interim', { text: 'held', already_streamed: false })
    watch.event('tool.start', { tool_id: 'b', name: 'terminal', args: { command: 'npm run lint' } })
    watch.event('message.delta', { text: 'streamed' })
    watch.event('message.interim', { text: 'streamed', already_streamed: true })
    watch.event('message.interim', { text: '  ', already_streamed: false })
    watch.snapshot({ messages: [user, { role: 'assistant', content: 'held', message_id: 'held-answer' }, { role: 'assistant', content: 'streamed', message_id: 'final' }], message_count: 3 }, false, false)
    watch.finish()
    const frames = await watch.read
    const interim = frames.filter((frame) => frame.event === 'interim_assistant').map((frame) => (frame.data as { text: string }).text)
    expect(interim).toEqual(['held'])
    expect(frames.filter((frame) => frame.event === 'token').map((frame) => (frame.data as { text: string }).text)).toEqual(['streamed'])
    // The held answer is prose: it ends the open tool group as an owned turn's interim does.
    expect(frames.filter((frame) => frame.event === 'tool').map((frame) => (frame.data as { group_id?: string }).group_id)).toEqual(['group:0', 'group:1'])
    // The turn's closing snapshot replaces the live rows: the held answer is the same single transcript row.
    const transcript = (frames.find((frame) => frame.event === 'done')?.data as { session: { messages: { role: string; content: string }[] } }).session.messages
    expect(transcript.filter((message) => message.role === 'assistant').map((message) => message.content)).toEqual([...interim, 'streamed'])
  })

  it('carries native MCP progress on one tool row through completion', async () => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.event('tool.start', { tool_id: 'index-a', name: 'mcp__index', args: {} })
    watch.event('tool.progress', { tool_id: 'index-a', progress: 10, total: 50, message: 'starting' })
    watch.event('tool.progress', { tool_id: 'index-a', progress: 21, total: 50, message: 'indexing files' })
    watch.event('tool.complete', { tool_id: 'index-a', name: 'mcp__index', preview: 'done' })
    watch.event('tool.progress', { tool_id: 'index-a', percent: 80, message: 'late' })
    watch.finish()
    const frames = await watch.read
    expect(frames.filter((frame) => frame.event === 'tool')).toHaveLength(1)
    const progress = frames.filter((frame) => frame.event === 'tool_progress')
    expect(progress.map((frame) => frame.data)).toEqual([
      { id: 'index-a', progress: { percent: 20, message: 'starting' } },
      { id: 'index-a', progress: { percent: 42, message: 'indexing files' } },
    ])
    for (const frame of progress) expect(ChatEventSchema.safeParse(frame).success).toBe(true)
    expect(frames.find((frame) => frame.event === 'tool_complete')?.data).toMatchObject({ id: 'index-a', progress: null })
  })

  it('reloads only the latest active native progress, redacted before bounding and never journaled', async () => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    try {
      for (const id of ['a', 'b']) watch.event('tool.start', { tool_id: id, name: 'mcp__index', args: {} })
      watch.event('tool.progress', { tool_id: 'a', percent: 10, message: 'old progress' })
      watch.event('tool.progress', { tool_id: 'b', progress: 21, total: 50, message: 'indexing files' })
      const secret = 'sk-synthetic-native-progress-123456789012345'
      watch.event('tool.progress', { tool_id: 'a', percent: 200, message: `OPENAI_API_KEY=${secret} ${'x'.repeat(1200)}` })
      await vi.waitFor(() => { expect(s.deps.sessions.deps.runtime.liveToolProgress?.(watch.stream)).toHaveLength(2) })
      const detail = SessionEnvelopeSchema.parse(await (await s.get(`/api/session?session_id=${sid}`)).json()).session
      expect(detail.tool_calls).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'a', progress: { percent: 100, message: expect.any(String) as unknown } }),
        expect.objectContaining({ id: 'b', progress: { percent: 42, message: 'indexing files' } }),
      ]))
      expect(JSON.stringify(detail.tool_calls)).not.toContain(secret)
      const replay = await s.sse(`/api/chat/stream?stream_id=${watch.stream}&replay=1`, (f) => f.event === 'tool_progress' && (f.data as { id: string }).id === 'b')
      expect(replay.filter((f) => f.event === 'tool_progress')).toHaveLength(2)
      expect(JSON.stringify(replay)).not.toContain('old progress')
      const journal = await s.deps.journal.readRunEvents(detail.composer_state_key!, watch.stream)
      expect(JSON.stringify(journal)).not.toMatch(/indexing files|tool_progress|old progress/)
      watch.event('tool.complete', { tool_id: 'a', name: 'mcp__index' })
      await vi.waitFor(() => { expect(s.deps.sessions.deps.runtime.liveToolProgress?.(watch.stream).map((call) => call.id)).toEqual(['b']) })
    } finally { watch.finish(); await watch.read }
  })

  it.each(['generation', 'authority', 'replay', 'gap'] as const)('clears native progress on %s replacement and rejects stale identities', async (replacement) => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    try {
      watch.event('tool.start', { tool_id: 'reused', name: 'mcp__index' })
      watch.event('tool.progress', { tool_id: 'reused', percent: 42, message: 'obsolete' })
      await vi.waitFor(() => { expect(s.deps.sessions.deps.runtime.liveToolProgress?.(watch.stream)).toHaveLength(1) })
      const changed = replacement === 'generation' ? { execution_generation: 2 } : replacement === 'authority' ? { authority_epoch: 2 } : replacement === 'replay' ? { replay_epoch: 'replacement' } : {}
      if (replacement !== 'gap') {
        // HTTP can discover a successor before the watch receives its replacement snapshot.
        watch.snapshot(changed, false, false)
        const detail = SessionEnvelopeSchema.parse(await (await s.get(`/api/session?session_id=${sid}`)).json()).session
        expect(detail.tool_calls).toEqual([])
      }
      watch.snapshot(changed, replacement === 'gap')
      watch.event('tool.progress', { tool_id: 'reused', percent: 99, message: 'no new start' })
      await vi.waitFor(() => { expect(s.deps.sessions.deps.runtime.liveToolProgress?.(watch.stream)).toEqual([]) })
      watch.event('tool.start', { tool_id: 'reused', name: 'mcp__index' })
      watch.event('tool.progress', { tool_id: 'reused', percent: 50, message: 'current' })
      for (const stamps of [{ session_id: 'another-session' }, { authority_epoch: 99 }, { replay_epoch: 'stale' }, { execution_generation: 99 }]) {
        watch.event('tool.progress', { tool_id: 'reused', percent: 99, message: 'stale' }, undefined, stamps)
      }
      await vi.waitFor(() => { expect(s.deps.sessions.deps.runtime.liveToolProgress?.(watch.stream)[0]?.progress).toEqual({ percent: 50, message: 'current' }) })
    } finally { watch.finish(); }
    const frames = await watch.read
    expect(frames.filter((f) => f.event === 'tool_progress').map((f) => (f.data as { progress: unknown }).progress)).toEqual([
      { percent: 42, message: 'obsolete' }, null, { percent: 50, message: 'current' }, null,
    ])
  })

  it('ignores duplicate native starts/completions and old-owner omission', async () => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    for (let i = 0; i < 2; i++) watch.event('tool.start', { tool_id: 'a', name: 'mcp__index' })
    for (let i = 0; i < 2; i++) watch.event('tool.complete', { tool_id: 'a', name: 'mcp__index' })
    watch.event('tool.start', { tool_id: 'a', name: 'mcp__index' })
    watch.event('tool.progress', { tool_id: 'a', percent: 50, message: 'late duplicate' })
    watch.finish()
    const frames = await watch.read
    expect(frames.filter((f) => f.event === 'tool')).toHaveLength(1)
    expect(frames.filter((f) => f.event === 'tool_complete')).toHaveLength(1)
    expect(frames.filter((f) => f.event === 'tool_progress')).toEqual([])
  })

  it('clears unfinished native progress on interruption and releases the running projection', async () => {
    const watch = await observeOwner(snapshot({ running: true, pending: [admission()] }))
    watch.event('tool.start', { tool_id: 'a', name: 'mcp__index' })
    watch.event('tool.progress', { tool_id: 'a', percent: 42, message: 'unfinished' })
    watch.finish(undefined, 'interrupted')
    const frames = await watch.read
    expect(frames.find((f) => f.event === 'cancel')?.data).toMatchObject({ terminal_state: 'cancelled', session: { tool_calls: [] } })
    expect(frames.findLast((f) => f.event === 'tool_progress')?.data).toEqual({ id: 'a', progress: null })
    await vi.waitFor(() => { expect(s.deps.registry.liveToolCalls.has(watch.stream)).toBe(false) })
  })

  it('isolates native progress for concurrent calls in separate sessions and profile homes', async () => {
    const otherHome = join(s.state, 'profiles', 'work')
    mkdirSync(otherHome, { recursive: true })
    const other = openStateDb(join(otherHome, 'state.db'))
    other.exec(fixture.schema.join('\n'))
    for (const sql of fixture.inserts) other.exec(sql)
    const watches: Awaited<ReturnType<typeof observeOwner>>[] = []
    try {
      for (const [session, profile] of [[sid, 'default'], [fixture.sessions.tui!, 'default'], [sid, 'work']] as const) {
        const watch = await observeOwner(snapshot({ session_id: session, stored_session_id: session, running: true, pending: [admission()] }), profile)
        watches.push(watch)
        watch.event('tool.start', { tool_id: 'same-id', name: 'mcp__index' })
        watch.event('tool.progress', { tool_id: 'same-id', percent: watches.length * 10, message: `${profile}/${session}` })
      }
      for (const [index, watch] of watches.entries()) await vi.waitFor(() => {
        expect(s.deps.sessions.deps.runtime.liveToolProgress?.(watch.stream)[0]?.progress).toMatchObject({ percent: (index + 1) * 10 })
      })
    } finally {
      for (const watch of watches) watch.finish()
      await Promise.all(watches.map((watch) => watch.read))
      other.close()
    }
  })
})
