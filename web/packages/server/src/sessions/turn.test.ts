import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SidecarParams, SidecarResultInput } from '@maudecode/talaria-web-contracts'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer } from '../test/harness.js'
import { rememberConnectorLogos } from './tool-display.js'
import { LOGO_DATA_URL, withGlobalFetch } from '../test/logo-host.js'
import { walkSkillFiles } from '../tools/skills.js'
import { classifyProviderError } from './turn.js'
import { mergeDisplayMessagesAfterAgentResult } from './merge.js'
import { persistentStateSnapshot } from './state-saved.js'
import { ReasoningTitleTracker } from './reasoning-titles.js'
import { sessionPath, useJsonStorage } from '../test/storage.js'

useJsonStorage()

vi.mock('node:fs', { spy: true })
vi.mock('../tools/skills.js', { spy: true })
vi.mock('./state-saved.js', { spy: true })
vi.mock('./merge.js', { spy: true })

function completed(params: SidecarParams<'chat.start'>): SidecarResultInput<'chat.start'> {
  return {
    status: 'completed', messages: [...params.conversation_history, { role: 'user', content: params.user_message }, { role: 'assistant', content: 'answer' }], final_response: 'answer', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '',
    usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: 0 }, context: { context_length: 200000 }, model: 'test-model', provider: 'test', compressed: false,
    agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [],
  }
}

describe('final answer settlement (TAL-1030)', () => {
  it.each(['failed', 'partial', 'error', 'exception', 'cancelled', 'tool-progress', 'interim-progress', 'reasoning-only', 'empty'] as const)('does not recover a successful answer from %s', async (ending) => {
    const sidecar = new FakeSidecar()
    sidecar.respond('chat.start', (params, emit) => {
      if (ending !== 'empty') emit({ event: 'token', data: { text: ending === 'reasoning-only' ? '<think>private reasoning</think>' : 'Unfinished progress' } })
      if (ending === 'exception') throw new Error('Response interrupted')
      if (ending === 'tool-progress') emit({ event: 'tool', data: { name: 'terminal', tid: 't', args: {} } })
      if (ending === 'interim-progress') emit({ event: 'interim_assistant', data: { text: 'Unfinished progress', already_streamed: true } })
      return { ...completed(params), messages: [...params.conversation_history, { role: 'user', content: params.user_message }],
        final_response: ['failed', 'partial', 'error', 'cancelled'].includes(ending) ? 'Unfinished progress' : '',
        status: ending === 'cancelled' ? 'cancelled' : ending === 'error' ? 'error' : 'completed',
        failed: ending === 'failed', partial: ending === 'partial', error: ['failed', 'partial', 'error'].includes(ending) ? 'Response interrupted' : null }
    })
    const server = await bootTestServer({ sidecar })
    try {
      const session = await server.deps.sessionStore.newSession()
      session.messages = [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'Old answer' }]
      session.context_messages = structuredClone(session.messages)
      await server.deps.sessionStore.save(session)
      const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
      const { stream_id: streamId } = await start.json() as { stream_id: string }
      const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
      const terminal = frames.find((f) => ['done', 'cancel', 'apperror'].includes(f.event))?.data as { terminal_state: string }
      expect(terminal.terminal_state).toBe(ending === 'cancelled' ? 'cancelled' : ['tool-progress', 'interim-progress', 'reasoning-only', 'empty'].includes(ending) ? 'no_response' : 'interrupted')
      const saved = await server.deps.sessionStore.get(session.session_id)
      expect(saved.messages.filter((m) => m._turn_id === streamId && m.role === 'assistant' && !m._error && !m._partial)).toEqual([])
    } finally { await server.close() }
  })

  it.each(['omitted', 'empty', 'stream-only', 'tool-tail', 'authoritative', 'rewritten', 'segments', 'compressed', 'compressed-rewrite'] as const)('preserves %s answers through done, replay, reload, export and model history', async (shape) => {
    const answer = 'Unique final answer'
    const expected = ['rewritten', 'compressed-rewrite'].includes(shape) ? 'Authoritative rewrite' : answer
    const sidecar = new FakeSidecar()
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'token', data: { text: 'Earlier progress' } })
      emit({ event: 'tool', data: { name: 'terminal', tid: 't', args: {} } })
      emit({ event: 'tool_complete', data: { name: 'terminal', tid: 't', result: 'ok' } })
      emit({ event: 'reasoning', data: { text: 'Final reasoning' } })
      emit({ event: 'token', data: { text: answer } })
      const user = { role: 'user', content: params.user_message }
      const tools = [{ role: 'assistant', content: 'Earlier progress', tool_calls: [{ id: 't', type: 'function', function: { name: 'terminal', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 't', content: 'ok' }]
      const rows = shape === 'empty' ? [] : [...params.conversation_history, user,
        ...(['tool-tail', 'segments'].includes(shape) ? tools : []),
        ...(['authoritative', 'rewritten', 'segments', 'compressed-rewrite'].includes(shape) ? [{ role: 'assistant', content: expected }] : [])]
      return { ...completed(params), messages: rows, final_response: shape === 'stream-only' ? '' : answer,
        ...(shape.startsWith('compressed') ? { compressed: true, context_messages: [{ role: 'user', content: '[Context compaction: summary]' }, user] } : {}) }
    })
    const server = await bootTestServer({ sidecar })
    try {
      const session = await server.deps.sessionStore.newSession()
      // Equal prose from an older turn must neither satisfy this turn nor suppress its recovered answer.
      session.messages = [{ role: 'user', content: 'old prompt' }, { role: 'assistant', content: answer }]
      session.context_messages = structuredClone(session.messages)
      await server.deps.sessionStore.save(session)
      const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
      expect(start.status).toBe(200)
      const { stream_id: streamId } = await start.json() as { stream_id: string }
      const url = `/api/chat/stream?stream_id=${streamId}&after_seq=0`
      const frames = await server.sse(url, (f) => f.event === 'stream_end')
      expect(frames.some((f) => f.event === 'token' && (f.data as { text: string }).text === answer)).toBe(true)
      const done = frames.find((f) => f.event === 'done')?.data as { terminal_state: string; session: { messages: Record<string, unknown>[] } }
      expect(done?.session.messages.at(-1)).toMatchObject({ role: 'assistant', content: expected, _turn_id: streamId })
      expect(done.terminal_state).toBe('completed')
      expect(done.session.messages.filter((m) => m.role === 'assistant' && m.content === expected && m._turn_id === streamId)).toHaveLength(1)
      const replay = await server.sse(url, (f) => f.event === 'stream_end')
      expect(replay.find((f) => f.event === 'done')?.data).toEqual(done)
      server.deps.sessionStore.sessions.delete(session.session_id)
      const detail = await (await server.get(`/api/session?session_id=${session.session_id}`)).json() as { session: { messages: unknown[] } }
      expect(detail.session.messages.at(-1)).toMatchObject({ role: 'assistant', content: expected, _turn_id: streamId })
      const exported = await server.get(`/api/session/export?session_id=${session.session_id}&format=json`)
      expect(exported.status).toBe(200)
      expect(await exported.text()).toContain(expected)
      let history: Record<string, unknown>[] = []
      sidecar.respond('chat.start', (params) => { history = params.conversation_history; return completed(params) })
      const next = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'next' }), headers: { 'content-type': 'application/json' } })
      const nextId = (await next.json() as { stream_id: string }).stream_id
      await server.sse(`/api/chat/stream?stream_id=${nextId}`, (f) => f.event === 'stream_end')
      expect(history.at(-1)).toMatchObject({ role: 'assistant', content: expected })
      expect(history[0]).toMatchObject({ role: 'user', content: shape.startsWith('compressed') ? '[Context compaction: summary]' : 'old prompt' })
    } finally { await server.close() }
  })
})

it('sends the complete 120-row transcript window in done', async () => {
  const sidecar = new FakeSidecar()
  sidecar.respond('chat.start', completed)
  const server = await bootTestServer({ sidecar })
  try {
    const session = await server.deps.sessionStore.newSession()
    session.messages = Array.from({ length: 130 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Message ${i}` }))
    await server.deps.sessionStore.save(session)
    const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
    const { stream_id: streamId } = await start.json() as { stream_id: string }
    const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}&after_seq=0`, (f) => f.event === 'done')
    const done = frames.find((f) => f.event === 'done')!.data as { session: { messages: unknown[]; _messages_offset: number; message_count: number } }
    expect(done.session.messages).toHaveLength(120)
    expect(done.session._messages_offset).toBe(12)
    expect(done.session.message_count).toBe(132)
  } finally { await server.close() }
})

it('walks 500 skills once without synchronous skill IO during an unchanged turn', async () => {
  const sidecar = new FakeSidecar()
  sidecar.respond('chat.start', completed)
  const server = await bootTestServer({ sidecar })
  try {
    const root = join(server.state, 'skills')
    for (let i = 0; i < 500; i += 1) {
      const dir = join(root, 'custom', `skill-${String(i)}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), `# Skill ${String(i)}\n`)
    }
    const session = await server.deps.sessionStore.newSession()
    vi.mocked(readdirSync).mockClear()
    vi.mocked(statSync).mockClear()
    vi.mocked(walkSkillFiles).mockClear()
    const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
    expect(start.status).toBe(200)
    const { stream_id: streamId } = await start.json() as { stream_id: string }
    const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'done')
    expect(frames.map((f) => f.event), JSON.stringify(frames)).toContain('done')
    expect(frames.filter((f) => f.event === 'state_saved')).toEqual([])
    expect.soft(vi.mocked(readdirSync).mock.calls.filter(([path]) => String(path).startsWith(root))).toHaveLength(0)
    expect.soft(vi.mocked(statSync).mock.calls.filter(([path]) => String(path).startsWith(root))).toHaveLength(0)
    expect(walkSkillFiles).toHaveBeenCalledTimes(1)
    expect(await vi.mocked(walkSkillFiles).mock.results[0]?.value).toHaveLength(500)
  } finally { vi.clearAllMocks(); await server.close() }
})

it('sends done once the session document is written, without waiting for the index flush', async () => {
  const sidecar = new FakeSidecar()
  let releaseTurn!: () => void
  const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve })
  sidecar.respond('chat.start', async (params) => { await turnGate; return completed(params) })
  const server = await bootTestServer({ sidecar })
  let releaseIndex!: () => void
  const indexGate = new Promise<void>((resolve) => { releaseIndex = resolve })
  try {
    const store = server.deps.sessionStore
    const backend = store.deps.storage.sessions
    const writeIndex = backend.writeIndex.bind(backend)
    let indexSettled = false
    const session = await store.newSession()
    const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
    const { stream_id: streamId } = await start.json() as { stream_id: string }
    await store.readIndexEntries()
    vi.spyOn(backend, 'writeIndex').mockImplementation(async (rows) => { await indexGate; await writeIndex(rows); indexSettled = true })
    releaseTurn()
    const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'done', { timeoutMs: 3000 })
    expect(frames.map((f) => f.event)).toContain('done')
    expect(indexSettled).toBe(false)
    releaseIndex()
    expect((await store.readIndexEntries()).find((row) => row.session_id === session.session_id)?.message_count).toBe(2)
  } finally { releaseIndex(); vi.restoreAllMocks(); await server.close() }
})

it('keeps Stop during the post-turn snapshot consistent with the saved terminal state', async () => {
  const actual = await vi.importActual<typeof import('./state-saved.js')>('./state-saved.js')
  let entered!: () => void
  const scanning = new Promise<void>((resolve) => { entered = resolve })
  let release!: () => void
  const scanGate = new Promise<void>((resolve) => { release = resolve })
  let scans = 0
  vi.mocked(persistentStateSnapshot).mockImplementation(async (profile) => {
    if (++scans === 2) { entered(); await scanGate }
    return actual.persistentStateSnapshot(profile)
  })
  const sidecar = new FakeSidecar()
  sidecar.respond('chat.start', completed)
  sidecar.respond('chat.interrupt', () => ({ ok: true, pending_steer: '' }))
  const server = await bootTestServer({ sidecar })
  try {
    const session = await server.deps.sessionStore.newSession()
    const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
    const { stream_id: streamId } = await start.json() as { stream_id: string }
    await scanning
    const stopped = await server.get(`/api/chat/cancel?stream_id=${streamId}`)
    expect(await stopped.json()).toMatchObject({ cancelled: true })
    release()
    const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'cancel')
    await expect.poll(() => server.deps.registry.activeRuns.has(streamId)).toBe(false)
    expect(frames.filter((f) => f.event === 'cancel')).toHaveLength(1)
    expect(frames.filter((f) => f.event === 'done')).toEqual([])
    const saved = await server.deps.sessionStore.get(session.session_id)
    expect(saved.messages.at(-1)?._terminal_state).toBe('cancelled')
    expect(saved.active_stream_id).toBeNull()
    const durable = JSON.parse(readFileSync(sessionPath(server.deps.sessionStore, session.session_id), 'utf8')) as { messages: { _terminal_state?: string }[]; active_stream_id: string | null }
    expect(durable.messages.at(-1)?._terminal_state).toBe('cancelled')
    expect(durable.active_stream_id).toBeNull()
  } finally { release(); vi.mocked(persistentStateSnapshot).mockReset(); await server.close() }
})


describe('classifyProviderError quota phrases', () => {
  it.each([
    'This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 1234.',
    'Error code: 402 - requires more credits',
    'You can only afford 512 tokens',
    'Try fewer max_tokens',
    'Your credit balance is too low to access the API',
    'You exceeded your current quota, please check your plan',
    'usage_limit_exceeded',
    'You have reached the limit of messages for this period',
    'You have used up your usage for this window',
  ])('classifies %j as out of credits', (message) => {
    expect(classifyProviderError(message).type).toBe('quota_exhausted')
  })
})


it('keeps a newer run working when an earlier turn builds its terminal session (TAL-1520)', async () => {
  const server = await bootTestServer()
  try {
    const session = await server.deps.sessionStore.newSession()
    session.messages = [
      { role: 'user', content: 'First', _turn_id: 'old', timestamp: 100 },
      { role: 'assistant', content: 'Answer', _turn_id: 'old', timestamp: 101 },
      { role: 'user', content: 'Next', _turn_id: 'new', timestamp: 200 },
    ]
    session.active_stream_id = 'new'
    await server.deps.sessionStore.save(session)
    server.deps.registry.liveIds.add('new')
    server.deps.registry.activeRuns.set('new', { stream_id: 'new', session_id: session.session_id, started_at: 200, phase: 'running', workspace: server.state, model: null, provider: null, ephemeral: false })
    expect(await server.deps.turns.publicTerminalSession(session, 'old')).toMatchObject({ activity_phase: 'running', active_stream_id: 'new' })
  } finally { server.deps.registry.activeRuns.delete('new'); server.deps.registry.liveIds.delete('new'); await server.close() }
})


it('carries the continuing session phase in the completed foreground frame and background snapshots (TAL-1520)', async () => {
  const sidecar = new FakeSidecar()
  sidecar.respond('chat.start', completed)
  const server = await bootTestServer({ sidecar })
  try {
    const session = await server.deps.sessionStore.newSession()
    await server.deps.background.trackCommand(session.session_id, 'command', 'Synthetic')
    server.deps.registry.liveIds.add('background')
    await server.deps.background.setCommandStream(session.session_id, 'command', 'background')
    const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
    const { stream_id: streamId } = await start.json() as { stream_id: string }
    const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (frame) => frame.event === 'done')
    expect(frames.find((frame) => frame.event === 'done')?.data).toMatchObject({ terminal_state: 'completed', session: { activity_phase: 'running' } })
    const read = async () => (await server.get(`/api/background/tasks?session_id=${session.session_id}`)).json()
    expect(await read()).toMatchObject({ activity_phase: 'running' })
    await server.deps.background.settleCommand(session.session_id, 'command', 'completed', 'Done')
    expect(await read()).toMatchObject({ activity_phase: 'completed' })
  } finally { server.deps.registry.liveIds.delete('background'); await server.close() }
})


describe('streamed reasoning titles (TAL-1215)', () => {
  // `stableSnapshot` is the only caller that runs `normalizeReasoningTitles` over the whole reasoning so far.
  const streamTurn = async (segments: { reasoning: number; tokens: number }[]) => {
    const sidecar = new FakeSidecar()
    let step = 0
    sidecar.respond('chat.start', (params, emit) => {
      for (const segment of segments) {
        for (let i = 0; i < segment.reasoning; i += 1) emit({ event: 'reasoning', data: { text: `**Step ${String(++step)}**\n` } })
        for (let i = 0; i < segment.tokens; i += 1) emit({ event: 'token', data: { text: 'word ' } })
      }
      return completed(params)
    })
    const server = await bootTestServer({ sidecar })
    const snapshot = vi.spyOn(ReasoningTitleTracker.prototype, 'stableSnapshot')
    try {
      const session = await server.deps.sessionStore.newSession()
      const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
      const { stream_id: streamId } = await start.json() as { stream_id: string }
      const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
      const reasoning = frames.filter((f) => f.event === 'reasoning').map((f) => f.data as { text: string; titles?: string[]; disclosure_key?: string })
      return { scans: snapshot.mock.calls.length, stable: reasoning.filter((f) => f.text === ''), deltas: reasoning.filter((f) => f.text !== '').length, tokens: frames.filter((f) => f.event === 'token').length }
    } finally { snapshot.mockRestore(); await server.close() }
  }

  it('never rescans reasoning for a turn that streams only text', async () => {
    const turn = await streamTurn([{ reasoning: 0, tokens: 500 }])
    expect(turn.tokens).toBe(500)
    expect(turn.scans).toBe(0)
  })

  it('rescans only after reasoning changed and keeps the stable title snapshots', async () => {
    const turn = await streamTurn([{ reasoning: 25, tokens: 250 }, { reasoning: 25, tokens: 250 }])
    expect(turn.deltas).toBe(50)
    const firstEight = Array.from({ length: 8 }, (_, i) => `Step ${String(i + 1)}`)
    expect(turn.stable.map(({ disclosure_key: key, ...frame }) => [frame, key?.split(':').at(-1)])).toEqual([[{ text: '', titles: firstEight }, '0'], [{ text: '', titles: firstEight }, '1']])
    expect(turn.scans).toBeLessThanOrEqual(50)
  })
})

describe('reasoning disclosure keys (TAL-1175)', () => {
  it('gives each live reasoning segment the key its settled scene row carries, distinct per segment', async () => {
    const sidecar = new FakeSidecar()
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'reasoning', data: { text: 'Plan ' } })
      emit({ event: 'reasoning', data: { text: 'the read.' } })
      emit({ event: 'tool', data: { name: 'read_file', tid: 't', args: { path: 'a.txt' } } })
      emit({ event: 'tool_complete', data: { name: 'read_file', tid: 't', result: 'A' } })
      emit({ event: 'reasoning', data: { text: 'Check the result.' } })
      emit({ event: 'token', data: { text: 'Answer' } })
      return { ...completed(params), final_response: 'Answer', messages: [...params.conversation_history, { role: 'user', content: params.user_message },
        { role: 'assistant', content: '', reasoning: 'Plan the read.', tool_calls: [{ id: 't', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] },
        { role: 'tool', tool_call_id: 't', content: 'A' },
        { role: 'assistant', content: 'Answer', reasoning: 'Check the result.' }] }
    })
    const server = await bootTestServer({ sidecar })
    try {
      const session = await server.deps.sessionStore.newSession()
      const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
      const { stream_id: streamId } = await start.json() as { stream_id: string }
      const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
      const live = frames.filter((f) => f.event === 'reasoning').map((f) => (f.data as { disclosure_key?: string }).disclosure_key)
      const keys = [`${streamId}:reasoning:0`, `${streamId}:reasoning:1`]
      // The last frame is the stable title snapshot the answer's first token closes segment 1 with.
      expect(live).toEqual([keys[0], keys[0], keys[1], keys[1]])
      const sceneKeys = (messages: Record<string, unknown>[]) => ((messages.at(-1)?._anchor_activity_scene as { activity_rows: { role: string; disclosure_key?: string }[] }).activity_rows)
        .filter((row) => row.role === 'reasoning').map((row) => row.disclosure_key)
      const done = frames.find((f) => f.event === 'done')?.data as { session: { messages: Record<string, unknown>[] } }
      expect(sceneKeys(done.session.messages)).toEqual(keys)
      const detail = await (await server.get(`/api/session?session_id=${session.session_id}`)).json() as { session: { messages: Record<string, unknown>[] } }
      expect(sceneKeys(detail.session.messages)).toEqual(keys)
    } finally { await server.close() }
  })

  it('keeps settled inline thinking out of the segment count, so the next live segment keeps its key', async () => {
    const sidecar = new FakeSidecar()
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'token', data: { text: '<think>Inline plan.</think>Reading.' } })
      emit({ event: 'tool', data: { name: 'read_file', tid: 't', args: { path: 'a.txt' } } })
      emit({ event: 'tool_complete', data: { name: 'read_file', tid: 't', result: 'A' } })
      emit({ event: 'reasoning', data: { text: 'Check the result.' } })
      emit({ event: 'token', data: { text: 'Answer' } })
      return { ...completed(params), final_response: 'Answer', messages: [...params.conversation_history, { role: 'user', content: params.user_message },
        { role: 'assistant', content: '<think>Inline plan.</think>Reading.', tool_calls: [{ id: 't', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] },
        { role: 'tool', tool_call_id: 't', content: 'A' },
        { role: 'assistant', content: 'Answer', reasoning: 'Check the result.' }] }
    })
    const server = await bootTestServer({ sidecar })
    try {
      const session = await server.deps.sessionStore.newSession()
      const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
      const { stream_id: streamId } = await start.json() as { stream_id: string }
      const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
      expect(new Set(frames.filter((f) => f.event === 'reasoning').map((f) => (f.data as { disclosure_key?: string }).disclosure_key))).toEqual(new Set([`${streamId}:reasoning:0`]))
      const detail = await (await server.get(`/api/session?session_id=${session.session_id}`)).json() as { session: { messages: Record<string, unknown>[] } }
      const rows = (detail.session.messages.at(-1)?._anchor_activity_scene as { activity_rows: { role: string; text?: string; disclosure_key?: string }[] }).activity_rows
      expect(rows.filter((row) => row.role === 'reasoning').map((row) => [row.text, row.disclosure_key])).toEqual([['Inline plan.', undefined], ['Check the result.', `${streamId}:reasoning:0`]])
      expect(detail.session.messages.some((m) => '_inline_thinking' in m)).toBe(false)
    } finally { await server.close() }
  })
})

describe('transcript settlement cost (TAL-1688)', () => {
  it('merges once when the merged transcript decides whether the turn answered', async () => {
    const sidecar = new FakeSidecar()
    // No row of its own, so the turn counts only because the merged transcript ends on an answer.
    sidecar.respond('chat.start', (params) => ({ ...completed(params), messages: params.conversation_history, final_response: '' }))
    const server = await bootTestServer({ sidecar })
    try {
      const session = await server.deps.sessionStore.newSession()
      session.messages = [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'Old answer' }]
      session.context_messages = structuredClone(session.messages)
      await server.deps.sessionStore.save(session)
      vi.mocked(mergeDisplayMessagesAfterAgentResult).mockClear()
      const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'hello' }), headers: { 'content-type': 'application/json' } })
      const { stream_id: streamId } = await start.json() as { stream_id: string }
      const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
      expect(frames.find((f) => f.event === 'done')?.event).toBe('done')
      expect(mergeDisplayMessagesAfterAgentResult).toHaveBeenCalledTimes(1)
    } finally { await server.close() }
  })
})

describe('connector call logos (TAL-2330)', () => {
  it('reads the catalog once for a connector call\'s app, so its call shows the app\'s logo after the turn', async () => {
    const sidecar = new FakeSidecar()
    sidecar.respond('connectors.catalog', () => ({ connectors: [{ slug: 'gmail', name: 'Gmail', description: '', category: '', logo_url: 'https://logos.example/gmail.svg' }] }))
    const args = { to: 'a@example.com', connector_alias: 'work' }
    sidecar.respond('chat.start', (params, emit) => {
      for (const tid of ['g1', 'g2']) {
        emit({ event: 'tool', data: { name: 'connectors__gmail__GMAIL_SEND_EMAIL', tid, args } })
        emit({ event: 'tool_complete', data: { name: 'connectors__gmail__GMAIL_SEND_EMAIL', tid, result: '{"ok": true}' } })
      }
      return { ...completed(params), messages: [...params.conversation_history, { role: 'user', content: params.user_message },
        { role: 'assistant', content: '', tool_calls: ['g1', 'g2'].map((id) => ({ id, type: 'function', function: { name: 'connectors__gmail__GMAIL_SEND_EMAIL', arguments: JSON.stringify(args) } })) },
        { role: 'tool', tool_call_id: 'g1', content: '{"ok": true}' }, { role: 'tool', tool_call_id: 'g2', content: '{"ok": true}' },
        { role: 'assistant', content: 'answer' }] }
    })
    // TAL-2199: the logo host is fake; inlining caches by URL, so the turn's catalog read reuses this fetch.
    await withGlobalFetch(() => rememberConnectorLogos([{ slug: 'logo-seed', logo_url: 'https://logos.example/gmail.svg' }]))
    const server = await bootTestServer({ sidecar })
    try {
      const session = await server.deps.sessionStore.newSession()
      const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'mail it' }), headers: { 'content-type': 'application/json' } })
      const { stream_id: streamId } = await start.json() as { stream_id: string }
      const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
      expect(frames.find((f) => f.event === 'tool')?.data).toMatchObject({ kind: 'connector', target: 'Send email (work)', app: { name: 'Gmail' } })
      expect(sidecar.calls.filter((c) => c.method === 'connectors.catalog')).toHaveLength(1)
      const detail = await (await server.get(`/api/session?session_id=${session.session_id}`)).json() as { session: { messages: { tool_calls?: Record<string, unknown>[] }[] } }
      const calls = detail.session.messages.flatMap((m) => m.tool_calls ?? [])
      expect(calls.map((c) => [c.kind, c.target, c.app])).toEqual(Array(2).fill(['connector', 'Send email (work)', { name: 'Gmail', logo_url: LOGO_DATA_URL }]))
    } finally { await server.close() }
  })
})

describe('running and background tool rows (TAL-2340)', () => {
  const started = JSON.stringify({ output: 'Background process started', session_id: 'proc_0123456789ab', pid: 7, exit_code: 0, notify_on_complete: true })
  interface Detail { session: { messages: { _anchor_activity_scene?: { activity_rows: { tool?: Record<string, unknown> }[] } }[] } }
  const sceneTools = (detail: Detail) => detail.session.messages.flatMap((m) => m._anchor_activity_scene?.activity_rows ?? []).flatMap((r) => (r.tool ? [r.tool] : []))

  it('stamps a start on running frames and the started process on the row, live and after a reload', async () => {
    const poll = JSON.stringify({ session_id: 'proc_0123456789ab', status: 'running', output: '' })
    const sidecar = new FakeSidecar()
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'tool', data: { name: 'terminal', tid: 'bg', args: { command: 'npm run dev', background: true } } })
      emit({ event: 'tool_complete', data: { name: 'terminal', tid: 'bg', result: started, raw_result: started } })
      emit({ event: 'tool', data: { name: 'process_manage', tid: 'poll', args: { action: 'poll', session_id: 'proc_0123456789ab' } } })
      emit({ event: 'tool_complete', data: { name: 'process_manage', tid: 'poll', result: poll, raw_result: poll } })
      const user = { role: 'user', content: params.user_message }
      const calls = [{ id: 'bg', type: 'function', function: { name: 'terminal', arguments: '{"command":"npm run dev","background":true}' } }, { id: 'poll', type: 'function', function: { name: 'process_manage', arguments: '{"action":"poll"}' } }]
      return { ...completed(params), messages: [...params.conversation_history, user, { role: 'assistant', content: '', tool_calls: calls }, { role: 'tool', tool_call_id: 'bg', content: started }, { role: 'tool', tool_call_id: 'poll', content: poll }, { role: 'assistant', content: 'answer' }] }
    })
    const server = await bootTestServer({ sidecar })
    try {
      const session = await server.deps.sessionStore.newSession()
      const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'serve it' }), headers: { 'content-type': 'application/json' } })
      const { stream_id: streamId } = await start.json() as { stream_id: string }
      const frames = await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
      const tool = (event: string, id: string) => frames.find((f) => f.event === event && (f.data as { id: string }).id === id)?.data as Record<string, unknown>
      expect(tool('tool', 'bg').started_at).toEqual(expect.any(Number))
      expect(tool('tool_complete', 'bg').process_id).toBe('proc_0123456789ab')
      // Only the call that started the process names it; a poll of it does not.
      expect(tool('tool_complete', 'poll')).not.toHaveProperty('process_id')
      const rows = sceneTools(await (await server.get(`/api/session?session_id=${session.session_id}`)).json() as Detail)
      expect(rows.find((t) => t.id === 'bg')?.process_id).toBe('proc_0123456789ab')
      expect(rows.find((t) => t.id === 'poll')).not.toHaveProperty('process_id')
    } finally { await server.close() }
  })

  it('keeps the process a call started on the row of a stopped turn, whose results were never stored', async () => {
    const sidecar = new FakeSidecar()
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'token', data: { text: 'Starting the server' } })
      emit({ event: 'tool', data: { name: 'terminal', tid: 'bg', args: { command: 'npm run dev', background: true } } })
      emit({ event: 'tool_complete', data: { name: 'terminal', tid: 'bg', preview: 'Background process started', raw_result: started } })
      return { ...completed(params), status: 'cancelled', messages: [...params.conversation_history, { role: 'user', content: params.user_message }], final_response: '' }
    })
    const server = await bootTestServer({ sidecar })
    try {
      const session = await server.deps.sessionStore.newSession()
      const start = await server.get('/api/chat/start', { method: 'POST', body: JSON.stringify({ session_id: session.session_id, message: 'serve it' }), headers: { 'content-type': 'application/json' } })
      const { stream_id: streamId } = await start.json() as { stream_id: string }
      await server.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
      const rows = sceneTools(await (await server.get(`/api/session?session_id=${session.session_id}`)).json() as Detail)
      expect(rows.find((t) => t.id === 'bg')).toMatchObject({ done: true, process_id: 'proc_0123456789ab' })
    } finally { await server.close() }
  })
})
