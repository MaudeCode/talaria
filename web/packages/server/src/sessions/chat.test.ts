import { filterAsync } from '../util.js'
import { sessionPath, sessionDirectory, useJsonStorage } from '../test/storage.js'
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { FakeSidecar } from '../sidecar/fake.js'
import { SidecarError } from '../sidecar/client.js'
import { bootTestServer, type SseFrame, type TestServer, openStateDb, post, json, chatResult } from '../test/harness.js'
import type { SidecarResult } from '@maudecode/talaria-web-contracts'
import { str } from '../util.js'
import { sanitizeMessagesForApi } from './merge.js'
import { UNSETTLED_TODO_KEY } from './todo.js'
import { clearPendingTurn, Session } from './session.js'
import { promptMessageId } from './transcript-row.js'
import { SessionService } from './service.js'
import { JsonJournalWriter } from './storage/json-journal.js'
import { StreamChannel } from './streams.js'
import { settler, runTurn } from '../test/turns.js'
import { tempDir } from '../test/temp-dir.js'
import { deferred } from '../test/deferred.js'

useJsonStorage()

type ChatResult = SidecarResult<'chat.start'>

type Json = Record<string, unknown>

async function newSession(s: TestServer): Promise<string> {
  const res = await post(s, '/api/session/new', {})
  expect(res.status).toBe(200)
  return String(((await json(res)).session as Json).session_id)
}

const completed = (messages: Json[], extra: Partial<ChatResult> = {}): ChatResult => chatResult(messages, { usage: { prompt_tokens: 120, completion_tokens: 30, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: 0.001 }, ...extra })

const eventNames = (frames: SseFrame[]): string[] => frames.map((f) => f.event)
/** A promise the test resolves from a fake or spy, so a wait ends on the event itself under the suite's own timeout. */
/** Opens a stream and resolves once its `initial` frame arrived; the route subscribes before sending it, so nothing the test does next is missed. */
async function subscribe(s: TestServer, path: string, until: (f: SseFrame) => boolean): Promise<{ frames: Promise<SseFrame[]> }> {
  let opened: () => void = () => undefined
  const open = new Promise<void>((resolve) => { opened = resolve })
  const frames = s.sse(path, (f) => { if (f.event === 'initial') opened(); return until(f) })
  await Promise.race([open, frames])
  return { frames }
}
/** A `/background` task's shared record and its full result, as every client reads them. */
async function backgroundTask(s: TestServer, sid: string, taskId: unknown): Promise<{ record: Json | undefined; result: unknown }> {
  const tasks = (await json(await s.get(`/api/background/tasks?session_id=${sid}`))).tasks as Json[]
  return { record: tasks.find((t) => t.task_id === taskId), result: (await json(await s.get(`/api/background/result?session_id=${sid}&task_id=${String(taskId)}`))).text }
}
const messageKind = (m: Json): string => (m._background_update ? 'background' : str(m.content))

describe('chat turns through the sidecar', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
  })
  afterAll(() => s.close())

  it.each(['top-level', 'persisted'])('keeps %s connector data-use requirements in the next turn history', async (source) => {
    const sid = await newSession(s)
    const tool = { role: 'tool', tool_call_id: 'connector', content: 'private result',
      ...(source === 'top-level' ? { data_use: ['no_training'] } : {}),
      display_metadata: { ...(source === 'persisted' ? { data_use: ['no_training'] } : {}), diff: 'display only' } }
    const histories: Json[][] = []
    sidecar.respond('chat.start', (params) => {
      histories.push(params.conversation_history)
      return completed([...params.conversation_history, { role: 'user', content: str(params.user_message) },
        ...(histories.length === 1 ? [{ role: 'assistant', content: '', tool_calls: [{ id: 'connector', type: 'function', function: { name: 'connector', arguments: '{}' } }] }, tool] : []),
        { role: 'assistant', content: 'done' }])
    })
    for (const message of ['read connector', 'follow up']) {
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message }))
      expect(start.stream_id).toBeTypeOf('string')
      await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'stream_end')
    }
    expect(histories).toHaveLength(2)
    expect(histories[1]?.find((m) => m.role === 'tool')).toMatchObject({ role: 'tool', tool_call_id: 'connector', content: 'private result', data_use: ['no_training'] })
    expect(histories[1]?.every((m) => !('display_metadata' in m))).toBe(true)
  })

  it('a turn after a key left the default profile .env outside Web starts once the sidecar dropped it (TAL-3045)', async () => {
    const env = s.deps.config.env
    const dotenv = join(s.state, '.env')
    const previous = existsSync(dotenv) ? readFileSync(dotenv, 'utf8') : null
    // `loadStartupEnv` copied the key into the process (and so the sidecar) at launch.
    writeFileSync(dotenv, 'OPENAI_API_KEY=sk-from-home-dotenv-1234\n', { mode: 0o600 })
    env.OPENAI_API_KEY = 'sk-from-home-dotenv-1234'
    env.TALARIA_WEB_HOME_DOTENV_KEYS = 'OPENAI_API_KEY'
    try {
      const sid = await newSession(s)
      // A warm catalog answers the turn's model lookups without another credential read.
      await s.deps.catalog.warmModelOptions(s.state)
      sidecar.respond('runtime.env', () => ({ ok: true as const }))
      sidecar.respond('chat.start', (params) => completed([...params.conversation_history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }]))
      // `hermes config unset OPENAI_API_KEY`: an atomic rewrite without the key.
      writeFileSync(`${dotenv}.tmp`, '# rewritten outside Web\n', { mode: 0o600 })
      renameSync(`${dotenv}.tmp`, dotenv)
      const before = sidecar.calls.length
      await runTurn(s, sid, 'hi')
      const calls = sidecar.calls.slice(before)
      const unset = calls.findIndex((c) => c.method === 'runtime.env')
      expect(calls[unset]?.params).toEqual({ set: {}, unset: ['OPENAI_API_KEY'] })
      expect(unset).toBeLessThan(calls.findIndex((c) => c.method === 'chat.start'))
      expect(env.OPENAI_API_KEY).toBeUndefined()
    } finally {
      for (const key of ['OPENAI_API_KEY', 'TALARIA_WEB_HOME_DOTENV_KEYS']) Reflect.deleteProperty(env, key)
      if (previous === null) rmSync(dotenv, { force: true })
      else writeFileSync(dotenv, previous, { mode: 0o600 })
    }
  })

  it('settles a reply of only the new rows exactly like the whole transcript (TAL-1690)', async () => {
    const settle = async (shape: 'whole' | 'new rows'): Promise<unknown> => {
      const sid = await newSession(s)
      const tool = [{ role: 'assistant', content: '', tool_calls: [{ id: 'read', type: 'function', function: { name: 'read', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'read', content: 'body' }]
      sidecar.respond('chat.start', (params) => {
        const fresh = [{ role: 'user', content: str(params.user_message) }, ...tool, { role: 'assistant', content: `answer to ${str(params.user_message)}` }]
        return shape === 'whole' ? completed([...params.conversation_history, ...fresh]) : completed(fresh, { history_prefix_len: params.conversation_history.length })
      })
      for (const message of ['first', 'second']) {
        await runTurn(s, sid, message)
      }
      const { messages, context_messages } = await s.deps.sessionStore.get(sid)
      // Each turn stamps its own stream id, row ids and clock on the rows it settled.
      return JSON.parse(JSON.stringify({ messages, context_messages }, (key, value: unknown) => (['_turn_id', 'message_id', 'timestamp', '_turnDuration', '_turnTps'].includes(key) ? undefined : value))) as unknown
    }
    const whole = await settle('whole') as { messages: Json[] }
    expect(whole.messages.map((m) => m.content).filter(Boolean)).toEqual(['first', 'body', 'answer to first', 'second', 'body', 'answer to second'])
    expect(await settle('new rows')).toEqual(whole)
  })

  it.each(['complete', 'cancel', 'error'] as const)('keeps MCP progress live across reload and clears it on %s (TAL-1268)', async (ending) => {
    const sid = await newSession(s)
    let emitLive!: (frame: { event: string; data: Json }) => void
    let finish!: (result: ChatResult) => void
    let fail!: (error: Error) => void
    sidecar.respond('chat.start', (_params, emit) => new Promise((resolve, reject) => {
      emitLive = emit
      finish = resolve
      fail = reject
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'mcp__index', tid: 'index-a', args: {} } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'mcp__index', tid: 'index-b', args: {} } })
      emit({ event: 'tool_progress', data: { tool_call_id: 'index-b', progress: 21, total: 50, message: 'indexing files' } })
      emit({ event: 'token', data: { text: 'waiting' } })
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'index files' }))
    const streamId = String(start.stream_id)
    const published = vi.spyOn(s.deps.events, 'publish')
    try {
      await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'token')
      const detail = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json)
      expect(detail.tool_calls).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'index-b', progress: { percent: 42, message: 'indexing files' } })]))
      expect(JSON.stringify(detail.tool_calls)).not.toContain('index-a')
      const reloaded = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'tool_progress')
      expect(reloaded.find((f) => f.event === 'tool_progress')?.data).toMatchObject({ id: 'index-b', progress: { percent: 42, message: 'indexing files' } })
      const journal = await s.deps.journal.readRunEvents(sid, streamId)
      expect(JSON.stringify(journal)).not.toContain('indexing files')
      if (ending === 'complete') {
        emitLive({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'mcp__index', tid: 'index-b', preview: 'ok' } })
        await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'tool_complete')
        emitLive({ event: 'tool_progress', data: { tool_call_id: 'index-b', percent: 70, message: 'late' } })
        emitLive({ event: 'token', data: { text: 'done' } })
        await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'token' && (f.data as Json).text === 'done')
        expect(JSON.stringify((await json(await s.get(`/api/session?session_id=${sid}`))).session)).not.toContain('indexing files')
        finish(completed([{ role: 'user', content: 'index files' }, { role: 'assistant', content: 'done' }]))
      } else if (ending === 'cancel') {
        sidecar.respond('chat.interrupt', () => ({ ok: true, pending_steer: '' }))
        await post(s, `/api/chat/cancel?stream_id=${streamId}`, {})
        finish(completed([], { status: 'cancelled' }))
      } else fail(new Error('synthetic failure'))
      await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end' || f.event === 'cancel' || f.event === 'apperror')
      expect(JSON.stringify((await json(await s.get(`/api/session?session_id=${sid}`))).session)).not.toContain('indexing files')
      expect(JSON.stringify(await s.deps.sessionStore.get(sid))).not.toContain('indexing files')
      // TAL-3606: the settlement names its run, so the tab that followed it does not read the chat again.
      expect(published).toHaveBeenCalledWith({ complete: 'session_done', cancel: 'session_cancel', error: 'session_error' }[ending], expect.objectContaining({ sessionId: sid, streamId }))
    } finally { published.mockRestore(); finish(completed([])) }
  })

  it('refuses new chat admission during a Web update without recording a pending turn', async () => {
    const sid = await newSession(s)
    const guard = vi.spyOn(s.deps.updates, 'blocksNewWork').mockReturnValue(true)
    try {
      const res = await post(s, '/api/chat/start', { session_id: sid, message: 'wait for update' })
      expect(res.status).toBe(503)
      const session = (await s.deps.sessionStore.get(sid))
      expect(session.pending_user_message).toBeNull()
      expect(session.active_stream_id).toBeNull()
    } finally { guard.mockRestore() }
  })

  it('routes startup warnings to persistent profile notifications across chats (TAL-1018)', async () => {
    const first = await newSession(s)
    const second = await newSession(s)
    const warning = { key: 'startup-warning.1a2b3c4d', level: 'warn', kind: 'sticky', text: 'Home Assistant plugin is not installed.', lapses_with_agent: false }
    const turn = async (sid: string, frames: Json[]): Promise<void> => {
      sidecar.respond('chat.start', (_params, emit) => {
        for (const frame of frames) emit(frame as never)
        return completed([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ok' }])
      })
      const { frames: events } = await runTurn(s, sid, 'go')
      expect(((events.find((f) => f.event === 'done')?.data as Json).session as Json).notices).toEqual([])
      expect(events.filter((f) => f.event === 'notices')).toEqual([])
      expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).notices).toEqual([])
    }
    const rows = async (): Promise<Json[]> => (await json(await s.get('/api/update-notifications'))).notifications as Json[]
    await turn(first, [{ event: 'notice', data: warning }])
    expect(await rows()).toHaveLength(1)
    const row = (await rows())[0]!
    expect(row).toMatchObject({ kind: 'agent_warning', target: 'agent', phase: 'active', severity: 'warning', title: 'Agent warning', message: warning.text, persistent: true, requires_acknowledgement: false, actions: [], destination: null, unread: true, can_dismiss: true })
    expect(row).not.toHaveProperty('notice_key')
    await turn(second, [{ event: 'notice', data: warning }])
    expect((await rows()).map((r) => r.id)).toEqual([row.id])
    await post(s, `/api/update-notifications/${String(row.id)}/dismiss`, { dismiss: true })
    await s.deps.updateNotifications.initialize()
    await turn(first, [{ event: 'notices_reset', data: {} }, { event: 'notice', data: warning }])
    expect(await rows()).toEqual([])
    await turn(second, [{ event: 'notice', data: { ...warning, text: 'Home Assistant plugin could not load.', level: 'error' } }])
    expect(await rows()).toMatchObject([{ id: row.id, severity: 'critical', unread: true, message: 'Home Assistant plugin could not load.' }])
    await turn(first, [{ event: 'notices_reset', data: {} }])
    expect(await rows()).toHaveLength(1)
    await turn(second, [{ event: 'notice_clear', data: { key: warning.key } }])
    expect(await rows()).toEqual([])
  })

  it.each(['capacity', 'notice write', 'notice_clear write'])('keeps successful chat turns successful after startup-warning %s failure (TAL-1018)', async (failure) => {
    const fake = new FakeSidecar()
    const server = await bootTestServer({ sidecar: fake })
    try {
      const scope = { owner: 'local-owner', profile: 'default' }
      if (failure === 'capacity') {
        for (let i = 0; i < 50; i++) await server.deps.updateNotifications.create(scope, { kind: 'system', phase: 'attention', title: 'Protected fixture', message: String(i), requiresAcknowledgement: true, actions: [{ id: 'ack', label: 'Acknowledge', style: 'primary', acknowledges: true }] })
      } else vi.spyOn(server.deps.updateNotifications, 'agentWarning').mockRejectedValue(new Error('synthetic notification write failed'))
      const sid = await newSession(server)
      fake.respond('chat.start', (_params, emit) => {
        emit({ event: failure === 'notice_clear write' ? 'notice_clear' : 'notice', data: { key: 'startup-warning.full', text: 'Synthetic warning.', level: 'warn' } })
        emit({ event: 'notice', data: { key: 'credits.usage_band', text: 'Usage at 90%', level: 'info' } })
        emit({ event: 'token', data: { text: 'Successful reply.' } })
        return completed([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'Successful reply.' }])
      })
      for (let i = 0; i < 2; i++) {
        const start = await json(await post(server, '/api/chat/start', { session_id: sid, message: 'go' }))
        const frames = await server.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'stream_end' || f.event === 'apperror')
        const terminal = frames.find((f) => f.event === 'done' || f.event === 'apperror')
        expect(terminal?.event).toBe('done')
        expect(((terminal!.data as Json).session as Json).notices).toMatchObject([{ key: 'credits.usage_band' }])
        expect(frames.some((f) => f.event === 'token')).toBe(true)
      }
      expect(server.logs.filter((line) => line.includes('startup warning persistence failed'))).toHaveLength(2)
      expect((await server.deps.updateNotifications.list(scope)).notifications.some((row) => row.kind === 'agent_warning')).toBe(false)
    } finally { await server.close() }
  })

  it('retains the authenticated warning owner for server-initiated turns (TAL-1018)', async () => {
    const ownedSidecar = new FakeSidecar()
    const owned = await bootTestServer({ sidecar: ownedSidecar, env: { TALARIA_WEB_PASSWORD: 'synthetic-password' } })
    try {
      const cookie = (username: string): string => `${owned.deps.auth.cookieName()}=${owned.deps.auth.createSession({ authType: 'password', username })}`
      const alice = { cookie: cookie('alice') }
      const bob = { cookie: cookie('bob') }
      const created = await owned.get('/api/session/new', { method: 'POST', headers: { ...alice, 'content-type': 'application/json' }, body: '{}' })
      const sid = String(((await json(created)).session as Json).session_id)
      ownedSidecar.respond('chat.start', (_params, emit) => {
        emit({ event: 'notice', data: { key: 'startup-warning.owner', text: 'Synthetic owner warning.', level: 'warn' } })
        return completed([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ok' }])
      })
      const start = await json(await owned.get('/api/chat/start', { method: 'POST', headers: { ...alice, 'content-type': 'application/json' }, body: JSON.stringify({ session_id: sid, message: 'go' }) }))
      await owned.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'stream_end', { headers: alice })
      const rows = async (headers: { cookie: string }): Promise<Json[]> => (await json(await owned.get('/api/update-notifications', { headers }))).notifications as Json[]
      expect(await rows(alice)).toMatchObject([{ kind: 'agent_warning', message: 'Synthetic owner warning.' }])
      expect(await rows(bob)).toEqual([])
      const row = (await rows(alice))[0]!
      await owned.get(`/api/update-notifications/${String(row.id)}/dismiss`, { method: 'POST', headers: { ...alice, 'content-type': 'application/json' }, body: '{"dismiss":true}' })
      const session = await owned.deps.sessionStore.get(sid)
      expect(session.extra.notification_owner).toBe('password:alice')
      const background = await owned.deps.turns.startServerTurn(session, { msg: 'background', source: 'process_wakeup' })
      await owned.sse(`/api/chat/stream?stream_id=${String(background.stream_id)}`, (f) => f.event === 'stream_end', { headers: alice })
      expect(await rows(alice)).toEqual([])
      expect(await rows(bob)).toEqual([])
    } finally { await owned.close() }
  })

  it('keeps the Agent\'s notices on the session, one per key across turns, until the Agent clears them (TAL-803)', async () => {
    const sid = await newSession(s)
    const warning = { id: 'memory-provider.session', key: 'memory-provider.session', level: 'warn', kind: 'sticky', ttl_ms: null, text: "⚠ Memory provider 'honcho' could not be loaded; memory is off." }
    const turn = async (message: string, frames: Json[]): Promise<SseFrame[]> => {
      sidecar.respond('chat.start', (_params, emit) => {
        for (const frame of frames) emit(frame as never)
        return completed([{ role: 'user', content: message }, { role: 'assistant', content: 'ok' }])
      })
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message }))
      return s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'stream_end')
    }
    const detailNotices = async (): Promise<unknown> => ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).notices
    const shown = [{ key: warning.key, level: 'warn', text: warning.text, expires_at: null }]
    // A session warning: every client gets the session's list live, then on the settled and loaded session.
    let frames = await turn('first', [{ event: 'notice', data: warning }])
    expect(frames.filter((f) => f.event === 'notices').map((f) => f.data)).toEqual([{ session_id: sid, notices: shown }])
    expect(((frames.find((f) => f.event === 'done')?.data as Json).session as Json).notices).toEqual(shown)
    expect(await detailNotices()).toEqual(shown)
    // Same shape as the shared contract example every client is tested against.
    const example = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { notices_session: { notices: Json[] } }).notices_session.notices[0]!
    expect(Object.keys((await detailNotices() as Json[])[0]!).sort()).toEqual(Object.keys(example).sort())
    // A cached agent's next turn raises nothing; a rebuilt agent raises the same key again: still one notice.
    await turn('second', [])
    frames = await turn('third', [{ event: 'notices_reset', data: {} }, { event: 'notice', data: warning }])
    expect(await detailNotices()).toEqual(shown)
    // The Agent's clear removes it everywhere.
    frames = await turn('fourth', [{ event: 'notice_clear', data: { key: warning.key } }])
    expect(frames.filter((f) => f.event === 'notices').map((f) => f.data)).toEqual([{ session_id: sid, notices: [] }])
    expect(await detailNotices()).toEqual([])
    // Agent replacement lapses credit notices while preserving notices explicitly marked as non-lapsing.
    const credits = { id: 'credits.usage_band', key: 'credits.usage_band', level: 'info', kind: 'sticky', ttl_ms: null, text: 'Usage at 90%', lapses_with_agent: true }
    await turn('fifth', [{ event: 'notice', data: { ...warning, lapses_with_agent: false } }, { event: 'notice', data: credits }])
    frames = await turn('sixth', [{ event: 'notices_reset', data: {} }])
    expect(frames.filter((f) => f.event === 'notices').map((f) => f.data)).toEqual([{ session_id: sid, notices: shown }])
    expect(await detailNotices()).toEqual(shown)
  })

  it.each(['live', 'late'])('eventually clears a TTL notice for a %s subscriber after an early timer (TAL-992)', async (subscription) => {
    let now = 1000
    const clockSidecar = new FakeSidecar()
    const clockServer = await bootTestServer({ sidecar: clockSidecar, now: () => now })
    let release: (() => void) | undefined
    let started!: () => void
    const turnStarted = new Promise<void>((resolve) => { started = resolve })
    try {
      const sid = await newSession(clockServer)
      clockSidecar.respond('chat.start', (_params, emit) => new Promise((resolve) => {
        // Control the timer independently of the server clock: the first callback is deliberately early.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        emit({ event: 'notice', data: { key: 'band', kind: 'ttl', ttl_ms: 200, text: 'Usage at 90%' } })
        release = () => { resolve(completed([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ok' }])) }
        started()
      }))
      const start = await json(await post(clockServer, '/api/chat/start', { session_id: sid, message: 'go' }))
      await turnStarted
      const channel = clockServer.deps.registry.peek(String(start.stream_id))!
      const live = subscription === 'live' ? channel.subscribeWithSnapshot()[0] : null
      now = 1000.199
      await vi.advanceTimersByTimeAsync(201)
      expect(clockServer.deps.turns.sessionNotices(sid).map((n) => n.key)).toEqual(['band'])
      now = 1000.201
      await vi.advanceTimersByTimeAsync(5)
      const subscriber = live ?? channel.subscribeWithSnapshot()[0]
      const notices = subscriber.queue.filter(([event]) => event === 'notices').map(([, data]) => ((data as Json).notices as Json[]).map((n) => n.key))
      expect(notices.at(-1)).toEqual([])
      channel.unsubscribe(subscriber)
    } finally {
      vi.useRealTimers()
      release?.()
      await clockServer.close()
    }
  })

  it('normalizes prompt-reading progress and journals its clear before content or completion (TAL-1058)', async () => {
    const sid = await newSession(s)
    for (const end of ['token', 'reasoning', 'done', 'clear']) {
      sidecar.respond('chat.start', (_params, emit) => {
        for (const progress_percent of [0, 42, 100, -2, 140, 'bad']) emit({ event: 'provider_phase', data: { phase: { phase: 'prompt_reading', progress_percent } } })
        if (end === 'clear') emit({ event: 'provider_phase', data: { phase: null } })
        if (end === 'token' || end === 'reasoning') emit({ event: end, data: { text: 'ok' } })
        return completed([{ role: 'assistant', content: 'ok' }])
      })
      const { frames } = await runTurn(s, sid, end)
      const statuses = frames.filter((f) => f.event === 'run_status').map((f) => (f.data as Json).status as Json | null)
      expect(statuses.filter((v) => v?.phase === 'prompt_reading').map((v) => v?.progress_percent)).toEqual([0, 42, 100, 0, 100, null])
      expect(statuses.at(-1)).toBeNull()
      const lastProgress = statuses.findLastIndex((v) => v?.phase === 'prompt_reading')
      expect(statuses[lastProgress + 1]).toEqual(end === 'done' ? null : { phase: 'working' })
      const terminal = frames.findIndex((f) => f.event === 'done')
      expect(frames.findLastIndex((f) => f.event === 'run_status')).toBeLessThan(terminal)
      expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).run_status).toBeNull()
    }
  })

  it.each([
    { phase: 'prompt_reading', progress_percent: 42 },
    { phase: 'network_wait', host: 'api.example.test', port: 443, limit_minutes: 360 },
  ])('keeps $phase isolated and current across replay, precedence, Stop, error, and replacement (TAL-1058, TAL-3287)', async (progress) => {
    const sid = await newSession(s)
    const other = await newSession(s)
    let send!: (event: string, data: Json) => void
    let finish!: (result: ChatResult) => void
    sidecar.respond('chat.start', (_params, emit) => new Promise((resolve) => {
      send = (event, data) => { emit({ event, data }) }
      finish = resolve
      send('provider_phase', { phase: progress })
    }))
    sidecar.respond('chat.interrupt', () => ({ ok: true, pending_steer: '' }))
    const status = async (session = sid) => ((await json(await s.get(`/api/session?session_id=${session}`))).session as Json).run_status
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'go' }))).stream_id)
    try {
      await vi.waitFor(async () => { expect(await status()).toEqual(progress) })
      expect(await status(other)).toBeNull()
      const snapshot = await s.sse(`/api/sessions/${sid}/events?after_event_id=missing:1`, (f) => f.event === 'session_snapshot')
      expect(((snapshot.find((f) => f.event === 'session_snapshot')?.data as Json).session as Json).run_status).toEqual(progress)
      const replay = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'run_status' && ((f.data as Json).status as Json)?.phase === progress.phase)
      expect(replay.at(-1)?.data).toEqual({ session_id: sid, status: progress })
      send('provider_phase', { phase: null })
      await vi.waitFor(async () => { expect(await status()).toEqual({ phase: 'working' }) })
      send('provider_phase', { phase: progress })
      send('rate_limit_wait', { provider: 'test', until: 1_800_000_600 })
      await vi.waitFor(async () => { expect(await status()).toMatchObject({ phase: 'rate_limit_wait' }) })
      send('compressing', {})
      await vi.waitFor(async () => { expect(await status()).toEqual({ phase: 'compressing' }) })
      send('compression_finished', {})
      await vi.waitFor(async () => { expect(await status()).toMatchObject({ phase: 'rate_limit_wait' }) })
      send('rate_limit_wait', { provider: null, until: null })
      await vi.waitFor(async () => { expect(await status()).toEqual(progress) })
      await s.get(`/api/chat/cancel?stream_id=${streamId}`)
      expect(await status()).toBeNull()
      const stoppedSnapshot = await s.sse(`/api/sessions/${sid}/events?after_event_id=missing:1`, (f) => f.event === 'session_snapshot')
      expect(((stoppedSnapshot.find((f) => f.event === 'session_snapshot')?.data as Json).session as Json).run_status).toBeNull()
      send('provider_phase', { phase: progress })
      finish(completed([], { status: 'cancelled' }))
      await vi.waitFor(async () => { expect((await s.deps.sessionStore.get(sid)).active_stream_id).toBeNull() })
      expect(await status()).toBeNull()
      for (const fail of [true, false]) {
        sidecar.respond('chat.start', (_params, emit) => {
          if (fail) {
            emit({ event: 'provider_phase', data: { phase: progress } })
            throw new Error('synthetic failure')
          }
          return completed([{ role: 'assistant', content: 'replacement' }])
        })
        const next = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'next' }))).stream_id)
        const frames = await s.sse(`/api/chat/stream?stream_id=${next}`, (f) => f.event === 'stream_end')
        if (!fail) expect(frames.some((f) => f.event === 'run_status' && ((f.data as Json).status as Json)?.phase === progress.phase)).toBe(false)
        expect(await status()).toBeNull()
      }
    } finally { finish(completed([], { status: 'cancelled' })) }
  })

  it('ships a rate-limit wait as a run-status frame, cleared by the next token, ended with the turn (TAL-821)', async () => {
    const sid = await newSession(s)
    const until = 1_800_000_600
    const turn = async (message: string, frames: Json[]): Promise<Json[]> => {
      sidecar.respond('chat.start', (_params, emit) => {
        for (const frame of frames) emit(frame as never)
        return completed([{ role: 'user', content: message }, { role: 'assistant', content: 'ok' }])
      })
      const { frames: sse } = await runTurn(s, sid, message)
      return sse.filter((f) => ['rate_limit_wait', 'token', 'done'].includes(f.event)).map((f) => ({ event: f.event, ...(f.event === 'rate_limit_wait' ? { data: f.data } : {}) }))
    }
    const wait = { event: 'rate_limit_wait', data: { session_id: sid, wait: { provider: 'openrouter', provider_label: 'OpenRouter', until, until_kind: 'reset' } } }
    // Same shape as the shared contract example every client is tested against.
    const example = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/rate-limit-wait.json'), 'utf8')) as { wait: { data: { wait: Json } } }).wait.data
    expect({ ...example, session_id: sid }).toEqual(wait.data)
    const cleared = { event: 'rate_limit_wait', data: { session_id: sid, wait: null } }
    // The first token after the wait clears it, even when the Agent's retry line never reached the sidecar.
    expect(await turn('token', [{ event: 'rate_limit_wait', data: { provider: 'openrouter', until, until_kind: 'reset' } }, { event: 'token', data: { text: 'ok' } }]))
      .toEqual([wait, cleared, { event: 'token' }, { event: 'done' }])
    // The sidecar's own clear (the Agent retried) is forwarded once.
    expect(await turn('retry', [{ event: 'rate_limit_wait', data: { provider: 'openrouter', until, until_kind: 'reset' } }, { event: 'rate_limit_wait', data: { provider: null, until: null } }, { event: 'token', data: { text: 'ok' } }]))
      .toEqual([wait, cleared, { event: 'token' }, { event: 'done' }])
    // A turn that ends during the wait ends it with its terminal frame; an unnamed provider has no label, and a wait with
    // no reset names the Agent's retry.
    expect(await turn('end', [{ event: 'rate_limit_wait', data: { provider: null, until, until_kind: 'retry' } }]))
      .toEqual([{ event: 'rate_limit_wait', data: { session_id: sid, wait: { provider: null, provider_label: null, until, until_kind: 'retry' } } }, { event: 'done' }])
  })

  it('stops a turn during a rate-limit wait (TAL-821)', async () => {
    const sid = await newSession(s)
    let interrupted!: () => void
    sidecar.respond('chat.start', (_params, emit) => new Promise((resolve) => {
      emit({ event: 'rate_limit_wait', data: { provider: 'openrouter', until: 1_800_000_600 } })
      interrupted = () => { resolve(completed([{ role: 'user', content: 'go' }], { status: 'cancelled' })) }
    }))
    sidecar.respond('chat.interrupt', () => { interrupted(); return { ok: true, pending_steer: '' } })
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'go' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'rate_limit_wait')
    expect((await s.get(`/api/chat/cancel?stream_id=${streamId}`)).status).toBe(200)
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'cancel')
    expect(frames.find((f) => f.event === 'cancel')?.data).toMatchObject({ terminal_state: 'cancelled' })
    await vi.waitFor(async () => { expect((await s.deps.sessionStore.get(sid)).active_stream_id).toBeNull() })
  })

  it('marks only a voice turn for the Agent\'s voice route (TAL-801)', async () => {
    const sid = await newSession(s)
    const marks: unknown[] = []
    sidecar.respond('chat.start', (params) => {
      marks.push(params.voice_turn)
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }])
    })
    for (const body of [{ message: 'spoken', voice_turn: true }, { message: 'typed' }]) {
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, ...body }))
      await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'done')
    }
    expect(marks).toEqual([true, undefined])
  })

  it('reports the running turn\'s start identity, and none once a start without one takes over (TAL-3095)', async () => {
    const sid = await newSession(s)
    const releases: (() => void)[] = []
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      releases.push(() => { resolve(completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }])) })
      emit({ event: 'token', data: { text: 'working' } })
    }))
    const detail = async () => (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    for (const [body, reported] of [[{ submission_id: 'tab-a' }, 'tab-a'], [{}, null]] as const) {
      const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Same', ...body }))).stream_id)
      await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
      expect(await detail()).toMatchObject({ active_stream_id: streamId, active_submission_id: reported })
      releases.at(-1)!()
      await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
      expect(await detail()).toMatchObject({ active_stream_id: null, active_submission_id: null })
    }
  })

  // TAL-3087: fast tools finish between model steps; the turn's check-in stays armed until its reply streams.
  it('publishes a live talk check-in five seconds into a spoken multi-tool turn and stops it once the reply streams', async () => {
    const sid = await newSession(s)
    const session = await s.deps.sessionStore.get(sid)
    session.model = 'chat-model'
    session.model_provider = 'openrouter'
    await s.deps.sessionStore.save(session)
    const finished = deferred()
    const originalAux = sidecar.responderFor('aux.complete')
    const checkin = vi.fn((_params: { task: string; messages: Json[] }) => ({ model: 'test-voice', text: 'I’m still checking the sample logs.', usage: null }))
    sidecar.respond('aux.complete', (params, emit, opts) => params.task === 'voice_chat' ? checkin(params) : originalAux!(params, emit, opts))
    let emitLive!: (frame: { event: string; data: Json }) => void
    sidecar.respond('chat.start', async (params, emit) => {
      emitLive = emit
      for (const [name, tid] of [['search_files', 'search-tool'], ['read_file', 'sample-tool']]) {
        emit({ event: 'tool', data: { name, args: {}, tid } })
        emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name, preview: 'ok', args: {}, tid, is_error: false } })
      }
      await finished.promise
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'The logs are ready.' }])
    })
    const controller = new AbortController()
    let streamId = ''
    try {
      const channel = await s.get(`/api/session/stream?session_id=${sid}&talk=1`, { signal: controller.signal })
      const reader = channel.body!.getReader()
      const first = await reader.read()
      expect(new TextDecoder().decode(first.value as Uint8Array)).toContain('event: initial')
      vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      streamId = str((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Check my sample logs', voice_turn: true }))).stream_id)
      let completions = 0
      await s.sse(`/api/chat/stream?stream_id=${streamId}`, (frame) => frame.event === 'tool_complete' && ++completions === 2)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(checkin).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await vi.waitFor(() => { expect(checkin).toHaveBeenCalledOnce() })
      const prompt = checkin.mock.calls[0]![0]
      // TAL-3132: the voice_chat route falls back to the chat's own model, as title generation and approvals do.
      expect(prompt).toMatchObject({ task: 'voice_chat', max_tokens: 128, main_runtime: { model: 'chat-model', provider: 'openrouter' }, main_fallback: true })
      expect(JSON.parse(str(prompt.messages[1]?.content))).toMatchObject({ title: 'read_file', elapsed_seconds: 5, last_user_message: 'Check my sample logs', earlier_checkins: [] })
      const decoder = new TextDecoder()
      let received = ''
      while (!received.includes('I’m still checking the sample logs.')) {
        const frame = await reader.read()
        if (frame.done) break
        received += decoder.decode(frame.value as Uint8Array, { stream: true })
      }
      expect(received).toContain('event: talk_checkin')
      expect(received).toContain(`"work_id":"${streamId}"`)
      emitLive({ event: 'token', data: { text: 'The logs are ready.' } })
      await s.sse(`/api/chat/stream?stream_id=${streamId}`, (frame) => frame.event === 'token')
      await vi.advanceTimersByTimeAsync(15_000)
      expect(checkin).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      controller.abort()
      finished.resolve()
      if (streamId) await s.deps.turns.finished(streamId)
      sidecar.respond('aux.complete', originalAux)
    }
  })

  it.each([{ voice: true, expected: 1 }, { voice: false, expected: 0 }])('uses the originating turn’s voice flag for background check-ins ($voice)', async ({ voice, expected }) => {
    const sid = await newSession(s)
    const foreground = deferred()
    const background = deferred()
    const originalAux = sidecar.responderFor('aux.complete')
    const checkin = vi.fn(() => ({ model: 'test-voice', text: 'I’m still comparing the schedules.', usage: null }))
    sidecar.respond('aux.complete', (params, emit, opts) => params.task === 'voice_chat' ? checkin() : originalAux!(params, emit, opts))
    sidecar.respond('chat.start', async (params) => {
      const message = str(params.user_message)
      if (message === 'Compare both schedules') await foreground.promise
      if (message === 'Read both timetables') await background.promise
      return completed([{ role: 'user', content: message }, { role: 'assistant', content: 'The schedules are ready.' }])
    })
    const controller = new AbortController()
    let foregroundID = ''
    let backgroundID = ''
    try {
      const feed = await s.get(`/api/session/stream?session_id=${sid}&talk=1`, { signal: controller.signal })
      expect(feed.status).toBe(200)
      vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      foregroundID = str((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Compare both schedules', voice_turn: voice }))).stream_id)
      const launch = await sidecar.serverRequest('server.background_start', { caller_session_id: sid, prompt: 'Read both timetables' })
      if (!('result' in launch)) throw new Error('Background task refused')
      const task = launch.result as Json
      backgroundID = str(task.stream_id)
      expect(backgroundID).not.toBe('')
      await vi.advanceTimersByTimeAsync(5_000)
      if (voice) await vi.waitFor(() => { expect(checkin).toHaveBeenCalledOnce() })
      expect(checkin).toHaveBeenCalledTimes(expected)

      background.resolve()
      await s.deps.turns.finished(backgroundID)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(checkin).toHaveBeenCalledTimes(expected)
      const reply = await json(await s.get(`/api/session?session_id=${sid}`))
      expect(JSON.stringify(reply)).not.toContain('I’m still comparing the schedules.')
    } finally {
      vi.useRealTimers()
      controller.abort()
      foreground.resolve()
      background.resolve()
      await Promise.all([foregroundID, backgroundID].filter(Boolean).map((id) => s.deps.turns.finished(id)))
      sidecar.respond('aux.complete', originalAux)
    }
  })

  // TAL-3132: most tools never send tool_progress, so a background task's check-in names the tool it started.
  it('tells a Talk background task’s check-in which tool its turn started', async () => {
    const sid = await newSession(s)
    const foreground = deferred()
    const background = deferred()
    const originalAux = sidecar.responderFor('aux.complete')
    const checkin = vi.fn((_params: { messages: Json[] }) => ({ model: 'test-voice', text: 'I’m still searching the timetables.', usage: null }))
    sidecar.respond('aux.complete', (params, emit, opts) => params.task === 'voice_chat' ? checkin(params) : originalAux!(params, emit, opts))
    sidecar.respond('chat.start', async (params, emit) => {
      const message = str(params.user_message)
      if (message === 'Compare both schedules') await foreground.promise
      if (message === 'Read both timetables') {
        emit({ event: 'tool', data: { name: 'search_files', args: {}, tid: 'search-tool' } })
        await background.promise
      }
      return completed([{ role: 'user', content: message }, { role: 'assistant', content: 'The schedules are ready.' }])
    })
    const controller = new AbortController()
    let talkFeed: ReadableStreamDefaultReader<Uint8Array> | undefined
    let foregroundID = ''
    let backgroundID = ''
    try {
      // The test holds the Talk stream: a dropped response is collected and its close ends Talk presence.
      talkFeed = (await s.get(`/api/session/stream?session_id=${sid}&talk=1`, { signal: controller.signal })).body!.getReader()
      expect(new TextDecoder().decode((await talkFeed.read()).value)).toContain('event: initial')
      vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      foregroundID = str((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Compare both schedules', voice_turn: true }))).stream_id)
      const launch = await sidecar.serverRequest('server.background_start', { caller_session_id: sid, prompt: 'Read both timetables' })
      if (!('result' in launch)) throw new Error('Background task refused')
      backgroundID = str((launch.result as Json).stream_id)
      await vi.waitFor(() => { expect(s.deps.registry.liveToolCalls.get(backgroundID)).toHaveLength(1) })
      await vi.advanceTimersByTimeAsync(5_000)
      await vi.waitFor(() => { expect(checkin).toHaveBeenCalledOnce() })
      expect(JSON.parse(str(checkin.mock.calls[0]![0].messages[1]?.content))).toMatchObject({ title: 'Read both timetables', progress: 'search_files' })
    } finally {
      vi.useRealTimers()
      await talkFeed?.cancel().catch(() => undefined)
      controller.abort()
      foreground.resolve()
      background.resolve()
      await Promise.all([foregroundID, backgroundID].filter(Boolean).map((id) => s.deps.turns.finished(id)))
      sidecar.respond('aux.complete', originalAux)
    }
  })

  // TAL-3132: Agent-native work a spoken turn starts outlives the turn; its check-ins and spoken origin follow the work.
  it.each([{ voice: true, checkins: 1 }, { voice: false, checkins: 0 }])('keeps checking in on a delegation and a process a spoken turn started (voice $voice)', async ({ voice, checkins }) => {
    const sid = await newSession(s)
    const unit: Json = { delegation_id: 'call_d', origin_ui_session_id: sid, state: 'running', dispatched_at: 10, completed_at: null, updated_at: 11, goals: ['Check logs'], child_statuses: [], has_result: false, live_status: 'running' }
    const proc: Json = { process_id: 'proc_0123456789ab', session_key: sid, command: 'make watch', started_at: 12, exited: false, exited_at: null, exit_code: null, completion_reason: '', watched: false }
    const originalAux = sidecar.responderFor('aux.complete')
    const originalList = sidecar.responderFor('process.background_list')
    const checkin = vi.fn((_params: { messages: Json[] }) => ({ model: 'test-voice', text: 'I’m still checking the logs.', usage: null }))
    sidecar.respond('aux.complete', (params, emit, opts) => params.task === 'voice_chat' ? checkin(params) : originalAux!(params, emit, opts))
    sidecar.respond('process.background_list', () => ({ delegations: [unit], processes: [proc] }) as never)
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'tool', data: { name: 'delegate_task', args: { goal: 'Check logs' }, tid: 'call_d' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'delegate_task', preview: 'dispatched', raw_result: { status: 'dispatched', delegation_id: 'call_d' }, tid: 'call_d', is_error: false } })
      emit({ event: 'tool', data: { name: 'terminal', args: { command: 'make watch', background: 'True' }, tid: 'call_p' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'Background process started', raw_result: { output: 'Background process started', session_id: 'proc_0123456789ab', exit_code: 0, error: null }, tid: 'call_p', is_error: false } })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Both are running.' }])
    })
    const controller = new AbortController()
    let talkFeed: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      // The test holds the Talk stream: a dropped response is collected and its close ends Talk presence.
      talkFeed = (await s.get(`/api/session/stream?session_id=${sid}&talk=1`, { signal: controller.signal })).body!.getReader()
      expect(new TextDecoder().decode((await talkFeed.read()).value)).toContain('event: initial')
      vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Check the logs and start the watcher', voice_turn: voice }))
      await s.deps.turns.finished(str(start.stream_id))
      await vi.waitFor(async () => { expect((await s.deps.background.receipts(sid)).map((r) => r.task_id).sort()).toEqual(['call_d', 'proc_0123456789ab']) })
      const spoken = async () => Object.fromEntries((await s.deps.background.receipts(sid)).map((r) => [r.task_id, r.spoken_origin ?? false]))
      if (voice) await vi.waitFor(async () => { expect(await spoken()).toEqual({ call_d: true, proc_0123456789ab: true }) })
      await vi.advanceTimersByTimeAsync(5_000)
      if (voice) await vi.waitFor(() => { expect(checkin).toHaveBeenCalled() })
      expect(checkin).toHaveBeenCalledTimes(checkins)
      if (voice) expect(JSON.parse(str(checkin.mock.calls[0]![0].messages[1]?.content))).toMatchObject({ title: expect.stringMatching(/^(Check logs|make watch)$/) as unknown })
      else expect(await spoken()).toEqual({ call_d: false, proc_0123456789ab: false })
    } finally {
      vi.useRealTimers()
      await talkFeed?.cancel().catch(() => undefined)
      controller.abort()
      sidecar.respond('aux.complete', originalAux)
      sidecar.respond('process.background_list', originalList)
    }
  })

  it.each(['completed', 'failed'] as const)('relays a %s Talk background task as a spoken turn after the active turn', async (outcome) => {
    const sid = await newSession(s)
    const parent = await s.deps.sessionStore.get(sid)
    parent.model = 'chat-model'
    parent.model_provider = 'openrouter'
    parent.reasoning_effort = 'high'
    parent.service_tier = 'priority'
    await s.deps.sessionStore.save(parent)
    const foreground = deferred()
    const admitted = deferred()
    const prompt = 'Compare the two sample schedules'
    const wakeups: Json[] = []
    sidecar.respond('chat.start', async (params) => {
      const message = str(params.user_message)
      if (message === 'Research this') {
        admitted.resolve()
        await foreground.promise
      } else if (message === prompt) {
        expect(params).toMatchObject({ model: 'chat-model', model_provider: 'openrouter', reasoning_config: { enabled: true, effort: 'high' }, service_tier: 'priority', conversation_history: [] })
        expect(params.voice_turn).toBeUndefined()
        if (outcome === 'failed') throw new Error('Synthetic background failure')
      } else {
        wakeups.push(params)
      }
      return completed([...params.conversation_history, { role: 'user', content: message }, { role: 'assistant', content: 'Here is the result.' }])
    })
    const first = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Research this', voice_turn: true }))
    const firstId = str(first.stream_id)
    await admitted.promise
    try {
      const launch = await sidecar.serverRequest('server.background_start', { caller_session_id: sid, prompt })
      expect(launch).toMatchObject({ result: { ok: true, task_id: expect.any(String) as unknown, stream_id: expect.any(String) as unknown } })
      if (!('result' in launch)) throw new Error('Background task refused')
      const task = launch.result as Json
      await s.deps.turns.finished(str(task.stream_id))
      expect(await s.deps.background.receipts(sid)).toMatchObject([{ task_id: task.task_id, status: outcome, spoken_origin: true }])
      expect(wakeups).toEqual([])

      const spokenWakeup = (frame: SseFrame) => frame.event === 'server_turn_started' && (frame.data as Json).source === 'process_wakeup'
      const { frames } = await subscribe(s, `/api/session/stream?session_id=${sid}`, spokenWakeup)
      foreground.resolve()
      const start = (await frames).find(spokenWakeup)?.data as Json
      expect(start).toMatchObject({ session_id: sid, voice_turn: true, source: 'process_wakeup' })
      await s.deps.turns.finished(str(start.stream_id))
      expect(wakeups).toMatchObject([{ session_id: sid, voice_turn: true, enabled_toolsets: [] }])
      const rows = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
      expect(rows.find((row) => row._turn_id === start.turn_id && row.role === 'user')).toMatchObject({
        _source: 'process_wakeup', _background_update: { lines: [{ kind: 'command', status: outcome, label: prompt }] },
      })
      expect(rows.find((row) => row._turn_id === start.turn_id && row.role === 'assistant')).toMatchObject({ _spoken_reply: 'Here is the result.' })
    } finally {
      foreground.resolve()
      await s.deps.turns.finished(firstId)
    }
  })

  it('holds a finished Talk background task after Stop until the next user turn ends', async () => {
    const sid = await newSession(s)
    const admitted = deferred()
    const voice = deferred()
    const task = deferred()
    const wakeups: string[] = []
    sidecar.respond('chat.interrupt', () => { voice.resolve(); return { ok: true, pending_steer: '' } })
    sidecar.respond('chat.start', async (params) => {
      const message = str(params.user_message)
      if (message === 'Find it') { admitted.resolve(); await voice.promise }
      else if (message === 'Find the schedule') await task.promise
      else if (params.voice_turn) wakeups.push(message)
      return completed([...params.conversation_history, { role: 'user', content: message }, { role: 'assistant', content: 'Here it is.' }])
    })
    const first = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Find it', voice_turn: true }))
    await admitted.promise
    try {
      const launch = await sidecar.serverRequest('server.background_start', { caller_session_id: sid, prompt: 'Find the schedule' })
      expect(launch).toMatchObject({ result: { stream_id: expect.any(String) as unknown } })
      if (!('result' in launch)) throw new Error('Background task refused')
      expect(await json(await s.get(`/api/chat/cancel?stream_id=${str(first.stream_id)}`))).toMatchObject({ cancelled: true })
      await s.deps.turns.finished(str(first.stream_id))
      task.resolve()
      await s.deps.turns.finished(str((launch.result as Json).stream_id))
      expect(await s.deps.completions.drainDeferred(sid)).toBe(0)
      expect(wakeups).toEqual([])
      const { frames } = await subscribe(s, `/api/session/stream?session_id=${sid}`, (frame) => frame.event === 'server_turn_started')
      const next = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Resume' }))
      expect(next.stream_id).toBeTypeOf('string')
      const wakeup = (await frames).find((frame) => frame.event === 'server_turn_started')?.data as Json
      await s.deps.turns.finished(str(wakeup.stream_id))
      expect(wakeups).toEqual([expect.stringContaining('Find the schedule')])
    } finally {
      voice.resolve()
      task.resolve()
    }
  })

  it('publishes the settled spoken reply for its turn on done and reload (TAL-2898)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([
      ...params.conversation_history,
      { role: 'user', content: str(params.user_message) },
      ...(params.voice_turn ? [
        { role: 'assistant', content: '<think>Do not speak this.</think>The first part.', tool_calls: [{ id: 'read', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'read', content: 'A tool result.' },
        { role: 'assistant', content: 'The second part.' },
      ] : [{ role: 'assistant', content: 'An unrelated reply.' }]),
    ]))

    const { start: spoken, frames } = await runTurn(s, sid, 'voice question', { body: { voice_turn: true } })
    const done = ((frames.find((f) => f.event === 'done')?.data as Json).session as Json).messages as Json[]

    await runTurn(s, sid, 'typed follow-up')
    const detail = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]

    for (const messages of [done, detail]) {
      expect(messages.filter((m) => m._spoken_reply !== undefined)).toMatchObject([
        { _turn_id: spoken.turn_id, content: 'The second part.', _spoken_reply: 'The first part.\n\nThe second part.' },
      ])
    }
  })

  it('streams and shows a spoken reply without its audio tags, which the stored transcript keeps (TAL-2903)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params, emit) => {
      for (const text of ['[an', 'gry] How dare', ' you! [la', 'ughs]']) emit({ event: 'token', data: { text } })
      return completed([...params.conversation_history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: '[angry] How dare you! [laughs]' }])
    })
    const { frames } = await runTurn(s, sid, 'say it', { body: { voice_turn: true } })
    const tokens = frames.filter((f) => f.event === 'token').map((f) => f.data as Json)
    expect(tokens.map((t) => t.text).join('')).toBe('How dare you!')
    expect(tokens.filter((t) => 'speech_text' in t)).toEqual([])
    const done = ((frames.find((f) => f.event === 'done')?.data as Json).session as Json).messages as Json[]
    const detail = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    for (const messages of [done, detail]) expect(messages.at(-1)).toMatchObject({ content: 'How dare you!', _spoken_reply: 'How dare you!' })
    expect((await s.deps.sessionStore.get(sid)).messages.at(-1)?.content).toBe('[angry] How dare you! [laughs]')
  })

  it('ends Talk mode on a spoken stop phrase without starting a turn, and admits anything else (TAL-2852)', async () => {
    const sid = await newSession(s)
    const sent: string[] = []
    sidecar.respond('chat.start', (params) => {
      sent.push(str(params.persist_user_message || params.user_message))
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }])
    })
    const configPath = join(s.state, 'config.yaml')
    const withPhrases = async (stop_phrases: string[], run: () => Promise<void>): Promise<void> => {
      const prior = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null
      writeFileSync(configPath, `voice:\n  stop_phrases: ${JSON.stringify(stop_phrases)}\n`)
      sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config: { voice: { stop_phrases } } }))
      s.deps.agentConfig.invalidate()
      try { await run() } finally {
        if (prior === null) rmSync(configPath)
        else writeFileSync(configPath, prior)
        sidecar.respond('config.get', undefined)
        s.deps.agentConfig.invalidate()
      }
    }
    const send = async (body: Json): Promise<Json> => {
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, ...body }))
      if (start.stream_id) await s.sse(`/api/chat/stream?stream_id=${str(start.stream_id)}`, (f) => f.event === 'done')
      return start
    }
    await withPhrases(['stop'], async () => {
      for (const message of ['Stop.', ' STOP ', 'stop!']) {
        expect(await send({ message, voice_turn: true })).toEqual({ ok: true, status: 'suppressed', reason: 'voice_stopped', session_id: sid })
      }
      expect(sent).toEqual([])
      await send({ message: 'stop the build', voice_turn: true })
      await send({ message: 'stop' })
    })
    await withPhrases([], async () => { await send({ message: 'stop', voice_turn: true }) })
    expect(sent).toEqual(['stop the build', 'stop', 'stop'])
  })

  it('tells the Agent whether the workspace is a host path, so a remote backend\'s path never anchors host context (TAL-903)', async () => {
    const sid = await newSession(s)
    const marks: unknown[] = []
    sidecar.respond('chat.start', (params) => {
      marks.push(params.workspace_local)
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }])
    })
    const turn = async (body: Json): Promise<void> => {
      const res = await post(s, '/api/chat/start', { session_id: sid, ...body })
      expect(res.status).toBe(200)
      await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}`, (f) => f.event === 'done')
    }
    await turn({ message: 'local' })
    // An SSH backend: the workspace is a target-side path under `terminal.cwd`, never statted on the host.
    const configPath = join(s.state, 'config.yaml')
    const prior = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null
    writeFileSync(configPath, 'terminal:\n  backend: ssh\n  cwd: /srv/project\n')
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config: { terminal: { backend: 'ssh', cwd: '/srv/project' } } }))
    s.deps.agentConfig.invalidate()
    await s.deps.agentConfig.read(s.state)
    try {
      await turn({ message: 'remote', workspace: '/srv/project/app' })
    } finally {
      if (prior === null) rmSync(configPath)
      else writeFileSync(configPath, prior)
      sidecar.respond('config.get', undefined)
      s.deps.agentConfig.invalidate()
    }
    expect(marks).toEqual([true, false])
  })

  it('sends a chat back its own saved terminal directory until its workspace moves or it is cleared (TAL-2303)', async () => {
    const sid = await newSession(s)
    const other = await newSession(s)
    const sent: [string, unknown][] = []
    let reported: string | null = null
    sidecar.respond('chat.start', (params) => {
      sent.push([str(params.session_id), params.terminal_cwd])
      // The Agent's record after the turn, whatever its outcome.
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }], { status: sent.length === 2 ? 'cancelled' : 'completed', terminal_cwd: reported })
    })
    const turn = async (session: string): Promise<void> => {
      const res = await post(s, '/api/chat/start', { session_id: session, message: 'go' })
      expect(res.status).toBe(200)
      await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}`, (f) => f.event === 'done' || f.event === 'cancel')
    }
    reported = '/work/one'
    await turn(sid)
    reported = '/work/two'
    await turn(sid)
    reported = '/work/elsewhere'
    await turn(other)
    // The restarted Agent only has what the server saved: the cancelled turn's directory, after a reload from disk too.
    s.deps.sessionStore.sessions.delete(sid)
    reported = '/work/two'
    await turn(sid)
    const session = await s.deps.sessionStore.get(sid)
    const moved = join(session.workspace, 'terminal-cwd-moved')
    mkdirSync(moved, { recursive: true })
    try {
      session.workspace = moved
      await s.deps.sessionStore.save(session)
      await turn(sid)
      expect((await post(s, '/api/session/clear', { session_id: sid })).status).toBe(200)
      await turn(sid)
    } finally {
      rmSync(moved, { recursive: true })
    }
    expect(sent).toEqual([[sid, null], [sid, '/work/one'], [other, null], [sid, '/work/two'], [sid, null], [sid, null]])
  })

  it('persists a native plan gauge through done and reload, then clears an omitted complete snapshot (TAL-1508)', async () => {
    const sid = await newSession(s)
    const gauge = { id: 'day', label: 'Today', used_bp: 8000, resets_at_ms: null }
    let onPlan = true
    sidecar.respond('chat.start', (params) => {
      const result = completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Plan answer' }])
      return { ...result, usage: { ...result.usage, ...(onPlan ? { plan_gauge: gauge } : {}) } }
    })
    for (const expected of [gauge, null]) {
      const { start, frames } = await runTurn(s, sid, 'synthetic plan request')
      expect((frames.find((f) => f.event === 'done')?.data as Json).usage).toMatchObject({ plan_gauge: expected })
      s.deps.sessionStore.sessions.delete(sid)
      const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
      expect(detail.plan_gauge).toEqual(expected)
      const replay = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'stream_end')
      expect((replay.find((f) => f.event === 'done')?.data as Json).usage).toMatchObject({ plan_gauge: expected })
      onPlan = false
    }
  })

  it('falls back to cached account plan gauge on idle direct chats, prefers live turn headers, and returns null on older agents (TAL-3119)', async () => {
    const cached = { id: 'day', label: 'Today', used_bp: 4200, resets_at_ms: null }
    const live = { id: 'day', label: 'Today', used_bp: 8100, resets_at_ms: null }
    let fallback: typeof cached | null = cached
    sidecar.respond('chat.plan_gauge', () => ({ plan_gauge: fallback }))

    const created = (await json(await post(s, '/api/session/new', {}))).session as Json
    const sid = str(created.session_id)
    expect(created.plan_gauge).toEqual(cached)
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).plan_gauge).toEqual(cached)
    expect(await json(await s.get(`/api/session/usage?session_id=${sid}`))).toMatchObject({ plan_gauge: cached })

    // Live turn headers take precedence over the cached fallback and avoid re-querying chat.plan_gauge.
    let turnGauge: typeof live | null = live
    sidecar.respond('chat.start', (params) => {
      const result = completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Plan answer' }])
      return { ...result, usage: { ...result.usage, ...(turnGauge ? { plan_gauge: turnGauge } : {}) } }
    })
    const { frames: liveFrames } = await runTurn(s, sid, 'live plan turn')
    const liveDone = liveFrames.find((f) => f.event === 'done')?.data as Json
    expect(liveDone.usage).toMatchObject({ plan_gauge: live })
    expect((liveDone.session as Json).plan_gauge).toEqual(live)

    const callsBeforeLiveRead = sidecar.calls.filter((c) => c.method === 'chat.plan_gauge').length
    s.deps.sessionStore.sessions.delete(sid)
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).plan_gauge).toEqual(live)
    expect(await json(await s.get(`/api/session/usage?session_id=${sid}`))).toMatchObject({ plan_gauge: live })
    expect(sidecar.calls.filter((c) => c.method === 'chat.plan_gauge')).toHaveLength(callsBeforeLiveRead)

    // A non-window turn clears the gauge on done and suppresses account fallback across reload and workspace changes.
    turnGauge = null
    const { frames: nonWindowFrames } = await runTurn(s, sid, 'non-window turn')
    const nonWindowDone = nonWindowFrames.find((f) => f.event === 'done')?.data as Json
    expect(nonWindowDone.usage).toMatchObject({ plan_gauge: null })
    expect((nonWindowDone.session as Json).plan_gauge).toBeNull()
    s.deps.sessionStore.sessions.delete(sid)
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).plan_gauge).toBeNull()
    expect(await json(await s.get(`/api/session/usage?session_id=${sid}`))).toMatchObject({ plan_gauge: null })
    const movedWorkspace = join(s.workspace, 'plan-gauge-ws-moved')
    mkdirSync(movedWorkspace, { recursive: true })
    try {
      const workspaceUpdated = (await json(await post(s, '/api/session/update', { session_id: sid, workspace: movedWorkspace }))).session as Json
      expect(workspaceUpdated.plan_gauge).toBeNull()
      // Switching model/provider clears the non-window suppression so the cached fallback can return.
      sidecar.respond('models.selection_warnings', () => ({ warnings: [], context_tokens: null, provider: 'nous', base_url: '' }))
      const modelUpdated = (await json(await post(s, '/api/session/update', { session_id: sid, model: 'nous-window-model' }))).session as Json
      expect(modelUpdated.plan_gauge).toEqual(cached)
    } finally {
      rmSync(movedWorkspace, { recursive: true, force: true })
    }

    // Older Agents without account_plan_gauge answer null cleanly on fresh/idle chats.
    fallback = null
    const olderSid = await newSession(s)
    expect(((await json(await s.get(`/api/session?session_id=${olderSid}`))).session as Json).plan_gauge).toBeNull()
    expect(await json(await s.get(`/api/session/usage?session_id=${olderSid}`))).toMatchObject({ plan_gauge: null })
  })

  describe('per-turn usage on the reply (TAL-1076)', () => {
    type Counters = [prompt: number, completion: number, cacheRead: number, cacheWrite: number, cost: number | null, costStatus?: string]
    const counters = ([prompt, completion, cacheRead, cacheWrite, cost, costStatus = 'estimated']: Counters): ChatResult['usage'] => ({ prompt_tokens: prompt, completion_tokens: completion, cache_read_tokens: cacheRead, cache_write_tokens: cacheWrite, estimated_cost_usd: cost, cost_status: costStatus })
    /** One turn whose agent read `start` when the turn bound it and `end` when it finished; `start: null` is an older sidecar. */
    async function usageTurn(sid: string, message: string, start: Counters | null, end: Counters, extra: Partial<ChatResult> = {}): Promise<{ frames: SseFrame[]; streamId: string }> {
      sidecar.respond('chat.start', (params) => completed([...params.conversation_history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: `answer to ${message}` }],
        { usage: counters(end), ...(start ? { usage_start: counters(start) } : {}), ...extra }))
      const begun = await json(await post(s, '/api/chat/start', { session_id: sid, message }))
      const streamId = String(begun.stream_id)
      return { frames: await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end' || f.event === 'apperror' || f.event === 'cancel'), streamId }
    }
    const replies = (messages: unknown): Json[] => (messages as Json[]).filter((m) => m.role === 'assistant')
    const detailReplies = async (sid: string, query = ''): Promise<Json[]> => replies(((await json(await s.get(`/api/session?session_id=${sid}${query}`))).session as Json).messages)
    const doneReplies = (frames: SseFrame[]): Json[] => replies(((frames.find((f) => f.event === 'done')?.data as Json).session as Json).messages)
    const FIRST = { input_tokens: 100, output_tokens: 20, cache_read_tokens: 40, cache_write_tokens: 10, estimated_cost: 0.002, cache_hit_percent: 40 }

    it('stamps each reply with its own turn deltas, the same live, on reload, cold, paged and replayed', async () => {
      const sid = await newSession(s)
      await usageTurn(sid, 'one', [0, 0, 0, 0, 0], [100, 20, 40, 10, 0.002])
      // The cached agent's counters carry the first turn: the second reply shows only what the second turn added.
      const { frames, streamId } = await usageTurn(sid, 'two', [100, 20, 40, 10, 0.002], [250, 50, 140, 10, 0.005])
      const second = { input_tokens: 150, output_tokens: 30, cache_read_tokens: 100, cache_write_tokens: 0, estimated_cost: 0.003, cache_hit_percent: 67 }
      const expected = [FIRST, second]
      expect(doneReplies(frames).map((m) => m._turnUsage)).toEqual(expected)
      // The session counters keep their meaning: the totals, not the turn.
      expect((frames.find((f) => f.event === 'done')?.data as Json).usage).toMatchObject({ input_tokens: 250, output_tokens: 50 })
      expect((await detailReplies(sid)).map((m) => m._turnUsage)).toEqual(expected)
      s.deps.sessionStore.sessions.delete(sid)
      expect((await detailReplies(sid)).map((m) => m._turnUsage)).toEqual(expected)
      expect((await detailReplies(sid, '&msg_limit=1')).map((m) => m._turnUsage)).toEqual([second])
      expect((await detailReplies(sid, '&msg_limit=2&msg_before=2')).map((m) => m._turnUsage)).toEqual([FIRST])
      // A second client attaching after the run replays the same settled record.
      const replay = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
      expect(doneReplies(replay).map((m) => m._turnUsage)).toEqual(expected)
      // Copies keep each reply's own record.
      const duplicate = String(((await json(await post(s, '/api/session/duplicate', { session_id: sid }))).session as Json).session_id)
      expect((await detailReplies(duplicate)).map((m) => m._turnUsage)).toEqual(expected)
      const branch = String((await json(await post(s, '/api/session/branch', { session_id: sid, keep_count: 2 }))).session_id)
      expect((await detailReplies(branch)).map((m) => m._turnUsage)).toEqual([FIRST])
      // Editing the second prompt cuts the transcript back to the first exchange, whose reply keeps its record.
      expect((await post(s, '/api/session/truncate', { session_id: duplicate, keep_count: 2 })).status).toBe(200)
      expect((await detailReplies(duplicate)).map((m) => m._turnUsage)).toEqual([FIRST])
    })

    it.each([
      ['a restarted agent counts from its own start', [0, 0, 0, 0, 0], [80, 12, 0, 0, 0.001], { input_tokens: 80, output_tokens: 12, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost: 0.001, cache_hit_percent: null }],
      ['cache-only consumption', [100, 20, 40, 10, 0.002], [100, 20, 90, 10, 0.002], { input_tokens: 0, output_tokens: 0, cache_read_tokens: 50, cache_write_tokens: 0, estimated_cost: 0, cache_hit_percent: null }],
      ['an unpriced provider', [100, 20, 40, 10, 0.002], [160, 30, 40, 10, 0.002, 'unknown'], { input_tokens: 60, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost: null, cache_hit_percent: null }],
      ['an Agent with no cost figure', [100, 20, 40, 10, null], [160, 30, 40, 10, null], { input_tokens: 60, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost: null, cache_hit_percent: null }],
      ['a turn that compressed mid-run', [100, 20, 40, 10, 0.002], [400, 60, 40, 10, 0.004], { input_tokens: 300, output_tokens: 40, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost: 0.002, cache_hit_percent: null }],
    ] as [string, Counters, Counters, Json][])('records %s', async (name, start, end, expected) => {
      const sid = await newSession(s)
      await usageTurn(sid, 'one', [0, 0, 0, 0, 0], [100, 20, 40, 10, 0.002])
      const compressed = name.includes('compressed')
      const { frames } = await usageTurn(sid, 'two', start, end, compressed ? { compressed: true, context_messages: [{ role: 'user', content: 'two' }, { role: 'assistant', content: 'answer to two' }], post_compression_context_tokens_estimate: 50 } : {})
      expect(doneReplies(frames).map((m) => m._turnUsage)).toEqual([FIRST, expected])
      s.deps.sessionStore.sessions.delete(sid)
      expect((await detailReplies(sid)).map((m) => m._turnUsage)).toEqual([FIRST, expected])
    })

    it.each([
      ['a turn that consumed nothing', [100, 20, 40, 10, 0.002], [100, 20, 40, 10, 0.002], {}],
      ['a turn with no answer', [100, 20, 40, 10, 0.002], [160, 30, 40, 10, 0.003], { messages: [], final_response: '', token_sent: false }],
      ['an older sidecar with no baseline', null, [160, 30, 40, 10, 0.003], {}],
      ['a failed turn', [100, 20, 40, 10, 0.002], [160, 30, 40, 10, 0.003], { status: 'error', failed: true, error: 'synthetic failure' }],
      ['a partial turn with an error', [100, 20, 40, 10, 0.002], [160, 30, 40, 10, 0.003], { partial: true, error: 'synthetic cut off' }],
      ['a cancelled turn', [100, 20, 40, 10, 0.002], [160, 30, 40, 10, 0.003], { status: 'cancelled' }],
    ] as [string, Counters | null, Counters, Partial<ChatResult>][])('stamps no reply for %s and leaves the previous one alone', async (_name, start, end, extra) => {
      const sid = await newSession(s)
      await usageTurn(sid, 'one', [0, 0, 0, 0, 0], [100, 20, 40, 10, 0.002])
      await usageTurn(sid, 'two', start, end, extra)
      s.deps.sessionStore.sessions.delete(sid)
      const rows = await detailReplies(sid)
      expect(rows[0]?._turnUsage).toEqual(FIRST)
      expect(rows.slice(1).every((m) => !('_turnUsage' in m))).toBe(true)
      // The next turn's baseline is its agent's counters when it began: it never absorbs the unstamped turn's tokens.
      const { frames } = await usageTurn(sid, 'three', [160, 30, 40, 10, 0.003], [200, 35, 40, 10, 0.004])
      expect(doneReplies(frames).at(-1)?._turnUsage).toEqual({ input_tokens: 40, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost: 0.001, cache_hit_percent: null })
      expect(doneReplies(frames)[0]?._turnUsage).toEqual(FIRST)
    })
  })

  it('streams a turn, settles the transcript, journals every frame, and replays it after the run', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params, emit) => {
      expect(params.session_id).toBe(sid)
      // TAL-710: the model gets the typed text; the workspace rides in the ephemeral turn context, never in the message.
      expect(params.user_message).toBe('hello there')
      expect(params.persist_user_message).toBe('hello there')
      expect(params.conversation_history).toEqual([])
      emit({ event: 'reasoning', data: { text: 'thinking' } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', preview: null, args: { path: 'a' }, tid: 'call_1' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', preview: 'contents', args: { path: 'a' }, tid: 'call_1', is_error: false } })
      emit({ event: 'token', data: { text: 'Hi ' } })
      emit({ event: 'token', data: { text: 'back' } })
      const history = [{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] }, { role: 'tool', tool_call_id: 'call_1', content: 'contents' }, { role: 'assistant', content: 'Hi back' }]
      return completed(history)
    })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Greeting exchange"', usage: null }))
    let res = await post(s, '/api/chat/start', { session_id: sid, message: 'hello there' })
    expect(res.status).toBe(200)
    const start = await json(res)
    const streamId = String(start.stream_id)
    expect(streamId).toMatch(/^[0-9a-f]{32}$/)
    expect(start.session_id).toBe(sid)
    expect(typeof start.pending_started_at).toBe('number')
    expect(start.title).toBe('hello there')

    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
    const names = eventNames(frames)
    // Python closed the reasoning segment with a stable `{text:'', titles:[...]}` snapshot before the first visible token.
    // Python emits the prefill `context_status` frame before the agent runs; the recall hook is dropped, so it is always not_configured.
    // The live meter (TAL-397) interleaves its own frames, and the on-send title job (TAL-3130) runs beside the Agent's call;
    // the Agent's content order is pinned without either.
    const content = frames.filter((f) => !['metering', 'run_status', 'title_status', 'title'].includes(f.event))
    expect(eventNames(content).slice(0, 7)).toEqual(['context_status', 'reasoning', 'tool', 'tool_complete', 'reasoning', 'token', 'token'])
    expect(content[0]?.data).toEqual({ session_id: sid, prefill: { status: 'not_configured', source: 'none', label: '', message_count: 0 } })
    // TAL-1175: the snapshot names the segment it closes, which the tool already ended.
    expect(content[4]?.data).toEqual({ text: '', titles: ['thinking'], disclosure_key: `${streamId}:reasoning:0` })
    expect(names).toContain('done')
    expect(names).toContain('title')
    expect(names[names.length - 1]).toBe('stream_end')
    expect(frames.every((f) => f.id?.startsWith(`${streamId}:`))).toBe(true)
    expect(frames.map((f) => Number(f.id?.split(':')[1]))).toEqual(frames.map((_, i) => i + 1))
    const done = frames.find((f) => f.event === 'done')?.data as Json
    const doneSession = done.session as Json
    expect((doneSession.messages as Json[]).map((m) => [m.role, m.content])).toEqual([['user', 'hello there'], ['assistant', ''], ['tool', 'contents'], ['assistant', 'Hi back']])
    // TAL-303: the settled session names its workspace like the list and detail do (the default workspace is Home).
    expect(doneSession.workspace_name).toBe('Home')
    // Every row the turn wrote carries its stream id as the turn identity, matching the start response.
    expect(start.turn_id).toBe(streamId)
    expect((doneSession.messages as Json[]).map((m) => m._turn_id)).toEqual([streamId, streamId, streamId, streamId])
    expect((done.usage as Json).input_tokens).toBe(120)
    // Python usage payload: per-turn timing/cache-hit fields the iOS TPS label and the web meter read.
    const usage = done.usage as Json
    expect(usage).toMatchObject({ output_tokens: 30, used_model: 'test-model', cache_hit_percent: null, turn_cache_hit_percent: null })
    expect(typeof usage.duration_seconds).toBe('number')
    expect(typeof usage.tps).toBe('number')
    expect(typeof usage.ttft_ms).toBe('number')
    expect((frames.find((f) => f.event === 'title')?.data as Json).title).toBe('Greeting exchange')

    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect(detail.title).toBe('Greeting exchange')
    expect(detail.active_stream_id).toBeNull()
    expect(detail.pending_user_message).toBeNull()
    expect((detail.messages as Json[])[0]?.content).toBe('hello there')
    expect((detail.messages as Json[]).map((m) => m._turn_id)).toEqual([streamId, streamId, streamId, streamId])
    // Reasoning streamed before the first tool call belongs to that first assistant row (Python per-segment attribution).
    expect((detail.messages as Json[])[1]).toMatchObject({ role: 'assistant', reasoning: 'thinking' })
    expect((detail.messages as Json[])[3]).toMatchObject({ content: 'Hi back', _usedModel: 'test-model' })
    expect(detail.tool_calls).toEqual([{ name: 'read_file', snippet: 'contents', tid: 'call_1', assistant_msg_idx: 1, args: { path: 'a' }, args_fields: [{ key: 'path', value: 'a', multiline: false }], kind: 'read', target: 'a', focus_path: 'a', is_error: false, duration: expect.any(Number) as number }])
    expect(detail.input_tokens).toBe(120)
    expect(detail.output_tokens).toBe(30)
    expect(detail.context_length).toBe(200000)
    const journalPath = join(realpathSync(s.state), 'sessions', '_run_journal', sid, `${streamId}.jsonl`)
    expect(existsSync(journalPath)).toBe(true)
    const rows = readFileSync(journalPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Json)
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1))
    expect(rows[rows.length - 1]).toMatchObject({ event: 'stream_end', terminal: true, terminal_state: 'completed', version: 1, run_id: streamId, session_id: sid })

    res = await s.get(`/api/chat/stream/status?stream_id=${streamId}`)
    expect(await json(res)).toEqual({ active: false, activity_phase: 'completed', stream_id: streamId, replay_available: true, blocking_stream_id: null, journal: { session_id: sid, run_id: streamId, last_seq: rows.length, last_event_id: `${streamId}:${String(rows.length)}`, last_event: 'stream_end', terminal: true, terminal_state: 'completed' } })
    // A late reconnect replays the journal from the cursor and closes at the terminal fence.
    const replay = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:5`, (f) => f.event === 'stream_end')
    expect(replay.map((f) => Number(f.id?.split(':')[1]))[0]).toBe(6)
    expect(eventNames(replay)[eventNames(replay).length - 1]).toBe('stream_end')
    expect((await s.get('/api/chat/stream?stream_id=unknownstream')).status).toBe(404)
    const list = await json(await s.get('/api/sessions'))
    expect((list.sessions as Json[]).find((r) => r.session_id === sid)).toMatchObject({ title: 'Greeting exchange', message_count: 4 })
  })

  it('groups live reasoning and tool frames as the settled scene groups their rows (TAL-2332)', async () => {
    const call = (id: string, name: string, args: Json) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'reasoning', data: { text: 'look' } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', args: { path: 'a' }, tid: 'r1' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', preview: 'a', args: { path: 'a' }, tid: 'r1', is_error: false } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', args: { path: 'b' }, tid: 'r2' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', preview: 'b', args: { path: 'b' }, tid: 'r2', is_error: false } })
      emit({ event: 'token', data: { text: 'Read both. ' } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', args: { command: 'false' }, tid: 't1' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'failed', args: { command: 'false' }, tid: 't1', raw_result: { output: '', exit_code: 1, error: 'failed' } } })
      emit({ event: 'token', data: { text: 'Done.' } })
      return completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: '', tool_calls: [call('r1', 'read_file', { path: 'a' }), call('r2', 'read_file', { path: 'b' })] },
        { role: 'tool', tool_call_id: 'r1', content: 'a' },
        { role: 'tool', tool_call_id: 'r2', content: 'b' },
        { role: 'assistant', content: 'Read both. ', tool_calls: [call('t1', 'terminal', { command: 'false' })] },
        { role: 'tool', tool_call_id: 't1', content: JSON.stringify({ output: '', exit_code: 1, error: 'failed' }) },
        { role: 'assistant', content: 'Done.' },
      ])
    })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Group"', usage: null }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'read' }))).stream_id)
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
    const delta = frames.find((f) => f.event === 'reasoning' && (f.data as Json).text === 'look')?.data as Json
    const tools = frames.filter((f) => f.event === 'tool' || f.event === 'tool_complete').map((f) => f.data as Json)
    expect(delta.group_id).toBe('group:0')
    expect(tools.map((frame) => [frame.id, frame.group_id])).toEqual([['r1', 'group:0'], ['r1', 'group:0'], ['r2', 'group:0'], ['r2', 'group:0'], ['t1', 'group:1'], ['t1', 'group:1']])
    // The header updates as calls arrive: running while a call runs, then settled with its failures.
    expect(tools[2]?.group).toEqual({ group_id: 'group:0', parts: [{ kind: 'read', count: 2, failed: 0 }], failed: 0, running: true })
    const liveGroups = [tools[3]?.group, tools[5]?.group]
    expect(liveGroups).toEqual([
      { group_id: 'group:0', parts: [{ kind: 'read', count: 2, failed: 0 }], failed: 0, running: false },
      { group_id: 'group:1', parts: [{ kind: 'shell', count: 1, failed: 1 }], failed: 1, running: false },
    ])
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    const scene = messages.at(-1)?._anchor_activity_scene as Json
    expect((scene.activity_rows as Json[]).map((row) => [row.row_id, row.group_id ?? null])).toEqual([[expect.stringMatching(/:reasoning$/) as string, 'group:0'], ['tool:r1', 'group:0'], ['tool:r2', 'group:0'], [expect.stringMatching(/:prose$/) as string, null], ['tool:t1', 'group:1']])
    expect(scene.activity_groups).toEqual(liveGroups)
  })

  it('names a read call\'s absolute path inside the session workspace as its focus path on live frames and the session (TAL-1537)', async () => {
    const sid = await newSession(s)
    const workspace = str(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).workspace)
    expect(workspace.startsWith('/')).toBe(true)
    const args = { path: `${workspace}/README.md` }
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', preview: null, args, tid: 'call_1' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', preview: 'contents', args, tid: 'call_1', is_error: false } })
      return completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify(args) } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'contents' },
        { role: 'assistant', content: 'Two lines.' },
      ])
    })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "README summary"', usage: null }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Summarize the README' }))).stream_id)
    const frames = (await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')).filter((f) => f.event === 'tool' || f.event === 'tool_complete')
    expect(frames.map((f) => [f.event, (f.data as Json).focus_path])).toEqual([['tool', 'README.md'], ['tool_complete', 'README.md']])
    const detail = (await json(await s.get(`/api/session?session_id=${sid}&messages=1&msg_limit=50`))).session as Json
    expect(detail.focus_path).toBe('README.md')
    expect((detail.tool_calls as Json[]).map((c) => c.focus_path)).toEqual(['README.md'])
  })

  it('saves a completed turn\'s tool screenshots as text in both histories and keeps user images (TAL-544)', async () => {
    const sid = await newSession(s)
    const screenshot = `data:image/png;base64,${'A'.repeat(64)}`
    const attached = 'data:image/png;base64,USERIMAGE'
    sidecar.respond('chat.start', (params) => completed([
      { role: 'user', content: [{ type: 'text', text: str(params.user_message) }, { type: 'image_url', image_url: { url: attached } }] },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'browser_vision', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'Image loaded.' }, { type: 'image_url', image_url: { url: screenshot } }, { type: 'input_image', image_url: { url: screenshot } }] },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'browser_vision', arguments: '{}' } }] },
      // An Anthropic-style result: a user row of `tool_result` blocks.
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_2', content: [{ type: 'text', text: 'Again.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: screenshot } }] }] },
      { role: 'assistant', content: 'Looks fine.' },
    ]))
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Shot"', usage: null }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'look' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
    const saved = JSON.parse(readFileSync(sessionPath(s.deps.sessionStore, sid), 'utf8')) as Json
    for (const rows of [saved.messages, saved.context_messages] as Json[][]) {
      const tool = rows.find((m) => m.role === 'tool')!
      expect(tool.content).toEqual([{ type: 'text', text: 'Image loaded.' }, { type: 'text', text: '[screenshot]' }, { type: 'text', text: '[screenshot]' }])
      const result = rows.find((m) => Array.isArray(m.content) && (m.content as Json[])[0]?.type === 'tool_result')!
      expect(result.content).toEqual([{ type: 'tool_result', tool_use_id: 'call_2', content: [{ type: 'text', text: 'Again.' }, { type: 'text', text: '[screenshot]' }] }])
    }
    expect(JSON.stringify(saved)).not.toContain(screenshot)
    const user = (saved.context_messages as Json[]).find((m) => m.role === 'user')!
    expect(user.content).toContainEqual({ type: 'image_url', image_url: { url: attached } })
  })

  it('ships one server-computed context ring on the done usage, the terminal session, a reload, and list and search rows (TAL-299)', async () => {
    const sid = await newSession(s)
    // The provider's cumulative prompt total (900K) is never the ring's numerator.
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Half full' }], {
      usage: { prompt_tokens: 900_000, completion_tokens: 30, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null },
      context: { context_length: 128_000, context_window_source: 'fallback', last_prompt_tokens: 64_000, threshold_tokens: 100_000 },
    }))
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Ring"', usage: null }))
    const { frames } = await runTurn(s, sid, 'fill the ring')
    const done = frames.find((f) => f.event === 'done')?.data as Json
    // The shared fixture's populated example is this session: every consumer decodes the same figures.
    const example = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { context_usage_sessions: { populated: Json } }).context_usage_sessions.populated
    const ring = { context_used_tokens: 64_000, context_window_tokens: 128_000, context_usage_percent: 50, context_threshold_percent: 78, context_window_source: 'fallback' }
    expect(example).toMatchObject({ ...ring, input_tokens: 900_000, context_length: 128_000, last_prompt_tokens: 64_000, threshold_tokens: 100_000 })
    expect(done.usage).toMatchObject(ring)
    expect(done.session).toMatchObject(ring)
    expect((await json(await s.get(`/api/session?session_id=${sid}`))).session).toMatchObject(ring)
    const row = ((await json(await s.get('/api/sessions'))).sessions as Json[]).find((r) => r.session_id === sid)
    expect(row).toMatchObject(ring)
    expect(row).not.toHaveProperty('window_usage_percent')
    expect(((await json(await s.get('/api/sessions/search?q=fill'))).sessions as Json[]).find((r) => r.session_id === sid)).toMatchObject(ring)
  })

  it('takes a switched model\'s window label from its lookup, and carries a chat\'s label to a duplicate (TAL-1908)', async () => {
    const sid = await newSession(s)
    const session = await s.deps.sessionStore.get(sid)
    session.messages = [{ role: 'user', content: 'hi' }]
    session.context_length = 128_000
    session.context_window_source = 'pinned'
    await s.deps.sessionStore.save(session)
    sidecar.respond('models.selection_warnings', () => ({ warnings: [], context_tokens: null, provider: 'custom', base_url: '' }))
    sidecar.respond('models.context_length', (params) => ({ model: str(params.model), context_length: 256_000, context_window_source: 'fallback' }))
    const update = await post(s, '/api/session/update', { session_id: sid, model: 'synthetic-switched-model' })
    expect(update.status).toBe(200)
    expect((await json(update)).session).toMatchObject({ context_window_tokens: 256_000, context_window_source: 'fallback' })
    const copy = await post(s, '/api/session/duplicate', { session_id: sid })
    expect(copy.status).toBe(200)
    expect((await json(copy)).session).toMatchObject({ context_window_tokens: 256_000, context_window_source: 'fallback' })
  })

  it('redacts live, journaled and replayed tool frames and ships one kind and target live, after replay and after reload', async () => {
    const bearer = 'synthetic-bearer-0123456789abcdef'
    const pg = 'pgSyntheticSecret42'
    const gh = 'syntheticGithubToken0123456789'
    const command = `curl -H "Authorization: Bearer ${bearer}" https://x && psql postgres://u:${pg}@h/db && GITHUB_TOKEN=${gh} gh api user`
    const secrets = [bearer, pg, gh]
    const leaks = (value: unknown) => secrets.filter((secret) => JSON.stringify(value).includes(secret))
    // TAL-2337: a status names the running call with its target cut to a Live Activity's length, so it shows the bearer's start.
    const callStatuses = (frames: { event: string; data: unknown }[]) => frames.filter((f) => f.event === 'run_status' && ((f.data as Json).status as Json | null)?.current_tool).map((f) => ((f.data as Json).status as Json).current_tool as Json)
    const run = async () => {
      const sid = await newSession(s)
      sidecar.respond('chat.start', (params, emit) => {
        emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: command, args: { command }, tid: 'call_1' } })
        emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: command, args: { command }, tid: 'call_1', is_error: false } })
        return completed([
          { role: 'user', content: str(params.user_message) },
          { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'terminal', arguments: JSON.stringify({ command }) } }] },
          { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
          { role: 'assistant', content: 'Done.' },
        ])
      })
      sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Tool run"', usage: null }))
      const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'run it' }))).stream_id)
      const all = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
      const frames = all.filter((f) => f.event === 'tool' || f.event === 'tool_complete')
      const journalPath = join(realpathSync(s.state), 'sessions', '_run_journal', sid, `${streamId}.jsonl`)
      const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
      return { sid, streamId, frames, statuses: callStatuses(all), journalPath, detail }
    }

    const { streamId, frames, journalPath, detail } = await run()
    expect(frames.map((f) => f.event)).toEqual(['tool', 'tool_complete'])
    expect(leaks(frames.map((f) => f.data))).toEqual([])
    expect(leaks(readFileSync(journalPath, 'utf8'))).toEqual([])
    const live = frames.map((f) => f.data as Json)
    expect(live.map((d) => d.kind)).toEqual(['shell', 'shell'])
    const target = String(live[0]?.target)
    expect(target).toMatch(/^curl -H "Authorization: Bearer /)
    expect(live[1]?.target).toBe(target)

    // A journal written before redaction existed is redacted and stamped on read, including the id it replays with.
    const legacyTid = 'ghp_0123456789abcdefghijABCDEFGHIJ012345'
    const legacy = readFileSync(journalPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Json).map((row) => {
      if (row.event !== 'tool' && row.event !== 'tool_complete') return row
      // New rows record that the server redacted them; a legacy row has no such flag and carries the raw args.
      expect(row.redacted).toBe(true)
      const legacyRow: Json = { ...row, payload: { event_type: 'tool.started', name: 'terminal', preview: command, args: { command }, tid: legacyTid } }
      delete legacyRow.redacted
      return legacyRow
    })
    writeFileSync(journalPath, `${legacy.map((row) => JSON.stringify(row)).join('\n')}\n`)
    const replayed = (await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end')).filter((f) => f.event === 'tool' || f.event === 'tool_complete')
    expect(replayed).toHaveLength(2)
    expect(leaks(replayed.map((f) => f.data))).toEqual([])
    expect(JSON.stringify(replayed.map((f) => f.data))).not.toContain(legacyTid)
    expect(replayed.map((f) => [(f.data as Json).kind, (f.data as Json).target])).toEqual([['shell', target], ['shell', target]])

    // After reload: the persisted call, the session-level call, and the scene row carry the same kind and target.
    expect(leaks(detail)).toEqual([])
    const messages = detail.messages as Json[]
    expect((messages[1]?.tool_calls as Json[])[0]).toMatchObject({ kind: 'shell', target })
    expect((detail.tool_calls as Json[])[0]).toMatchObject({ kind: 'shell', target })
    const sceneTool = ((messages[3]?._anchor_activity_scene as Json).activity_rows as Json[]).find((row) => row.role === 'tool')?.tool as Json
    expect(sceneTool).toMatchObject({ kind: 'shell', target })

    // With redaction off, live frames match session detail: both show the command as written.
    await s.deps.settings.save({ api_redact_enabled: false })
    let offStream = ''
    let offSid = ''
    try {
      const off = await run()
      offStream = off.streamId
      offSid = off.sid
      expect(off.frames.map((f) => (f.data as Json).target)).toEqual([command, command].map((c) => c.slice(0, 200)))
      expect((off.detail.tool_calls as Json[])[0]).toMatchObject({ kind: 'shell', target: command.slice(0, 200) })
      expect(off.statuses).toHaveLength(1)
      expect(JSON.stringify(off.statuses)).toContain('synthetic-bearer')
    } finally {
      await s.deps.settings.save({ api_redact_enabled: true })
    }
    // Frames journaled while redaction was off are redacted when replayed after it is turned back on.
    const reopenedAll = await s.sse(`/api/chat/stream?stream_id=${offStream}&after_event_id=${offStream}:0`, (f) => f.event === 'stream_end')
    const reopened = reopenedAll.filter((f) => f.event === 'tool' || f.event === 'tool_complete')
    expect(reopened).toHaveLength(2)
    expect(leaks(reopened.map((f) => f.data))).toEqual([])
    expect(callStatuses(reopenedAll)).toHaveLength(1)
    expect(JSON.stringify(callStatuses(reopenedAll))).not.toContain('synthetic-bearer')
    // The per-session journal relay replays the same rows through the same projection.
    const perSession = (await s.sse(`/api/sessions/${offSid}/events?after_event_id=${offStream}:1`, (f) => f.event === 'tool_complete', { timeoutMs: 3000 })).filter((f) => f.event === 'tool' || f.event === 'tool_complete')
    expect(perSession).toHaveLength(2)
    expect(leaks(perSession.map((f) => f.data))).toEqual([])
    expect(perSession.map((f) => (f.data as Json).kind)).toEqual(['shell', 'shell'])

    // Frames buffered for a late subscriber while redaction was off are redacted on delivery once it is back on.
    const bufferedSid = await newSession(s)
    let release: () => void = () => undefined
    let bufferedStream = ''
    // Resolves once the run journal holds both `tool` rows, written while redaction is off.
    const journaled = deferred()
    type Append = (this: JsonJournalWriter, ...args: Parameters<JsonJournalWriter['appendSseEvent']>) => ReturnType<JsonJournalWriter['appendSseEvent']>
    const appendSseEvent: Append = Reflect.get(JsonJournalWriter.prototype, 'appendSseEvent')
    let tools = 0
    const append = vi.spyOn(JsonJournalWriter.prototype, 'appendSseEvent').mockImplementation(async function (this: JsonJournalWriter, ...args) {
      const row = await appendSseEvent.apply(this, args)
      if (args[0] === 'tool' && ++tools === 2) journaled.resolve()
      return row
    })
    await s.deps.settings.save({ api_redact_enabled: false })
    try {
      sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
        emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: command, args: { command }, tid: 'call_1' } })
        emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: command, args: { command }, tid: 'call_1', is_error: false } })
        // TAL-2337: a second call still runs, so the session's current status names it.
        emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: command, args: { command }, tid: 'call_2' } })
        release = () => { resolve(completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Done.' }])) }
      }))
      bufferedStream = String((await json(await post(s, '/api/chat/start', { session_id: bufferedSid, message: 'run it' }))).stream_id)
      await journaled.promise
    } finally {
      append.mockRestore()
      await s.deps.settings.save({ api_redact_enabled: true })
    }
    try {
      let started = 0
      const deliveredAll = await s.sse(`/api/chat/stream?stream_id=${bufferedStream}`, (f) => f.event === 'tool' && ++started === 2)
      const delivered = deliveredAll.filter((f) => f.event === 'tool' || f.event === 'tool_complete')
      expect(delivered).toHaveLength(3)
      expect(leaks(delivered.map((f) => f.data))).toEqual([])
      expect(delivered.map((f) => (f.data as Json).kind)).toEqual(['shell', 'shell', 'shell'])
      // TAL-2337: the statuses built while redaction was off name their call redacted on delivery, and so does the session's.
      expect(callStatuses(deliveredAll)).toHaveLength(2)
      expect(JSON.stringify(callStatuses(deliveredAll))).not.toContain('synthetic-bearer')
      const current = ((await json(await s.get(`/api/session?session_id=${bufferedSid}`))).session as Json).run_status as Json
      expect(current).toMatchObject({ phase: 'working', current_tool: { kind: 'shell' } })
      expect(JSON.stringify(current)).not.toContain('synthetic-bearer')
      const rows = (await json(await s.get('/api/sessions'))).sessions as Json[]
      expect(rows.find((row) => row.session_id === bufferedSid)?.run_status).toEqual(current)
    } finally {
      release()
    }
  })

  it('ships a file edit\'s redacted, capped diff with whole-diff counts live and after reload (TAL-448)', async () => {
    const secret = 'ghp_0123456789abcdefghijABCDEFGHIJ012345'
    const added = Array.from({ length: 450 }, (_, i) => `+line ${String(i)}`)
    const diff = ['--- a/app.env', '+++ b/app.env', '@@ -1,2 +1,2 @@', ' KEEP=1', '-OLD=1', `+GITHUB_TOKEN=${secret}`,
      '--- a/notes.md', '+++ b/notes.md', '@@ -1,1 +1,451 @@', '--- dashes', ...added].join('\n') + '\n'
    const patchResult = JSON.stringify({ success: true, diff, files_modified: ['app.env', 'notes.md'] })
    const writeResult = JSON.stringify({ bytes_written: 3 })
    const run = async () => {
      const sid = await newSession(s)
      sidecar.respond('chat.start', (params, emit) => {
        emit({ event: 'tool', data: { event_type: 'tool.started', name: 'patch', args: { path: 'app.env' }, tid: 'call_patch' } })
        // The sidecar's `raw_result` caps the diff; its whole text rides as `result_diff`.
        emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'patch', preview: 'ok', args: { path: 'app.env' }, tid: 'call_patch', raw_result: { success: true, diff: diff.slice(0, 4000) }, result_diff: diff } })
        emit({ event: 'tool', data: { event_type: 'tool.started', name: 'write_file', args: { path: 'b.txt' }, tid: 'call_write' } })
        emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'write_file', preview: writeResult, args: { path: 'b.txt' }, tid: 'call_write', raw_result: { bytes_written: 3 } } })
        return completed([
          { role: 'user', content: str(params.user_message) },
          { role: 'assistant', content: '', tool_calls: [
            { id: 'call_patch', type: 'function', function: { name: 'patch', arguments: JSON.stringify({ path: 'app.env' }) } },
            { id: 'call_write', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'b.txt' }) } },
          ] },
          { role: 'tool', tool_call_id: 'call_patch', content: patchResult },
          { role: 'tool', tool_call_id: 'call_write', content: writeResult },
          { role: 'assistant', content: 'Edited.' },
        ])
      })
      sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Edit"', usage: null }))
      const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'edit it' }))).stream_id)
      const frames = (await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')).filter((f) => f.event === 'tool_complete').map((f) => f.data as Json)
      const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
      const messages = detail.messages as Json[]
      const scene = ((messages.at(-1)?._anchor_activity_scene as Json).activity_rows as Json[]).filter((row) => row.role === 'tool').map((row) => row.tool as Json)
      return { frames, calls: messages[1]?.tool_calls as Json[], scene }
    }

    const { frames, calls, scene } = await run()
    const live = frames[0]?.edit_diff as Json
    expect(live).toMatchObject({ added: 451, removed: 2, truncated: true })
    expect(String(live.diff).split('\n')).toHaveLength(400)
    expect(String(live.diff)).toContain('+GITHUB_TOKEN=')
    expect(String(live.diff)).not.toContain(secret)
    expect(JSON.stringify(frames)).not.toContain('result_diff')
    // After reload the persisted call and its scene row carry the same change; a write without a diff carries none.
    for (const shown of [frames, calls, scene]) {
      expect(shown.map((call) => call.edit_diff)).toEqual([live, undefined])
    }
    // With redaction off the diff shows as written, like the rest of the call.
    await s.deps.settings.save({ api_redact_enabled: false })
    try {
      const off = await run()
      for (const shown of [off.frames, off.calls, off.scene]) expect(String(shown[0]?.edit_diff && (shown[0].edit_diff as Json).diff)).toContain(secret)
    } finally {
      await s.deps.settings.save({ api_redact_enabled: true })
    }
  })

  it('ships a write_file edit\'s diff from its display_metadata live and after reload, redacted, never the metadata (TAL-909)', async () => {
    const secret = 'ghp_0123456789abcdefghijABCDEFGHIJ012345'
    const diff = `--- a/app.env\n+++ b/app.env\n@@ -1,2 +1,2 @@\n KEEP=1\n-OLD=1\n+GITHUB_TOKEN=${secret}\n`
    const metadata = { diff }
    const writeResult = JSON.stringify({ bytes_written: 30 })
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'write_file', args: { path: 'app.env' }, tid: 'call_write' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'write_file', preview: writeResult, args: { path: 'app.env' }, tid: 'call_write', raw_result: { bytes_written: 30 }, display_metadata: metadata } })
      return completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_write', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'app.env' }) } }] },
        { role: 'tool', tool_call_id: 'call_write', content: writeResult, display_metadata: metadata },
        { role: 'assistant', content: 'Written.' },
      ])
    })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Write"', usage: null }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'write it' }))).stream_id)
    const frames = (await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')).filter((f) => f.event === 'tool_complete').map((f) => f.data as Json)
    const detail = (await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json
    const messages = detail.messages as Json[]
    const scene = ((messages.at(-1)?._anchor_activity_scene as Json).activity_rows as Json[]).filter((row) => row.role === 'tool').map((row) => row.tool as Json)
    const live = frames[0]?.edit_diff as Json
    expect(live).toMatchObject({ added: 1, removed: 1, truncated: false })
    expect(String(live.diff)).toContain('+GITHUB_TOKEN=')
    for (const shown of [frames, messages[1]?.tool_calls as Json[], scene]) expect(shown.map((call) => call.edit_diff)).toEqual([live])
    for (const shown of [frames, detail]) {
      expect(JSON.stringify(shown)).not.toContain(secret)
      expect(JSON.stringify(shown)).not.toContain('display_metadata')
    }
  })

  it('ships one canonical tool-call id on live and replayed tool frames', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params, emit) => {
      // Two same-name calls that finish in reverse order.
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'a' }, tid: 'call_a' } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'b' }, tid: 'call_b' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'B', tid: 'call_b', is_error: false } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'A', tid: 'call_a', is_error: true } })
      // Agent callbacks without a call id: the server mints one, and a completion settles the newest unfinished same-name call.
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', preview: null, args: { path: 'c' }, tid: '' } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', preview: null, args: { path: 'd' } } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', preview: 'D', is_error: false } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', preview: 'C', is_error: false } })
      // A completion naming its call settles that call even when a newer same-name call has no id.
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'e' }, tid: 'call_e' } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'f' } } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'E', tid: 'call_e', is_error: false } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'F', is_error: false } })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Done.' }])
    })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Tool ids"', usage: null }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'run both' }))).stream_id)
    const tools = (frames: SseFrame[]) => frames.filter((f) => f.event === 'tool' || f.event === 'tool_complete').map((f) => f.data as Json)
    const pairs = (frames: Json[]) => frames.map((d) => [d.id, d.preview])

    const live = tools(await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end'))
    const [c, d] = [live[4]?.id, live[5]?.id]
    expect(c).toMatch(new RegExp(`^tool-${streamId}-\\d+$`))
    expect(d).toMatch(new RegExp(`^tool-${streamId}-\\d+$`))
    expect(c).not.toBe(d)
    const f = live[9]?.id
    expect(f).toMatch(new RegExp(`^tool-${streamId}-\\d+$`))
    const expected = [['call_a', null], ['call_b', null], ['call_b', 'B'], ['call_a', 'A'], [c, null], [d, null], [d, 'D'], [c, 'C'], ['call_e', null], [f, null], ['call_e', 'E'], [f, 'F']]
    expect(pairs(live)).toEqual(expected)
    expect(live.filter((frame) => 'tid' in frame)).toEqual([])

    // The journal stores the public frame, so a reconnect from the start replays the same pairing.
    const journalPath = join(realpathSync(s.state), 'sessions', '_run_journal', sid, `${streamId}.jsonl`)
    expect(readFileSync(journalPath, 'utf8')).not.toContain('"tid"')
    const replayed = tools(await s.sse(`/api/chat/stream?stream_id=${streamId}&after_seq=0`, (f) => f.event === 'stream_end'))
    expect(pairs(replayed)).toEqual(expected)
  })

  it('names a tool\'s minted id as the causal place of a steer the Agent took after it', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    let release: () => void = () => undefined
    let emitLive: ((frame: { event: string; data: Json }) => void) | null = null
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      emitLive = emit
      release = () => { resolve(completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Done.' }])) }
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', args: {} } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', preview: 'A' } })
    }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'read' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'tool_complete')
    await post(s, '/api/chat/steer', { session_id: sid, text: 'then stop', steer_id: 'steer-m' })
    emitLive!({ event: 'steer_pending', data: { text: '' } })
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'steer_consumed')
    const toolId = (frames.find((f) => f.event === 'tool_complete')?.data as Json).id
    expect(toolId).toMatch(new RegExp(`^tool-${streamId}-\\d+$`))
    expect((frames.find((f) => f.event === 'steer_consumed')?.data as Json).after_tool_call_id).toBe(toolId)
    release()
  })

  it('builds the settled turn\'s scene with Codex commentary as prose under Worked, leaving the stored rows as the Agent wrote them', async () => {
    const sid = await newSession(s)
    const commentary = (text: string) => ({ type: 'message', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text }] })
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'interim_assistant', data: { text: 'Reading both config files.', already_streamed: false } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', preview: null, args: { path: 'a' }, tid: 'call_1' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', preview: 'port = 8080', args: { path: 'a' }, tid: 'call_1', is_error: false } })
      // The Agent routes phase=commentary text into `reasoning` and leaves `content` empty on the tool-call row.
      return completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: '', reasoning: 'Plan the lookup.\n\nReading both config files.', codex_message_items: [commentary('Reading both config files.')], tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'port = 8080' },
        { role: 'assistant', content: 'The service uses port 8080.', codex_message_items: [{ ...commentary('The service uses port 8080.'), phase: 'final_answer' }] },
      ])
    })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Port check"', usage: null }))
    const { frames } = await runTurn(s, sid, 'which port?')
    const settled = ((frames.find((f) => f.event === 'done')?.data as Json).session as Json).messages as Json[]
    const detail = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    for (const messages of [settled, detail]) {
      expect(messages[1]).toMatchObject({ role: 'assistant', content: '' })
      expect(messages[3]?._anchor_activity_scene).toMatchObject({
        version: 'activity_scene_v1', final_answer: 'The service uses port 8080.', terminal_state: 'completed', expanded_by_default: false,
        activity_rows: [
          { role: 'reasoning', text: 'Plan the lookup.' },
          { role: 'prose', text: 'Reading both config files.' },
          { role: 'tool', row_id: 'tool:call_1', tool: { id: 'call_1', name: 'read_file', args: { path: 'a' }, result: 'port = 8080', done: true, is_error: false } },
        ],
      })
      expect((messages[3]?._anchor_activity_scene as Json).activity_rows).toHaveLength(3)
      expect(messages[1]?._anchor_activity_scene).toBeUndefined()
    }
  })

  it('settles inline thinking and leaked tool-call XML into one display shape on the done frame and every reload (TAL-302)', async () => {
    const sid = await newSession(s)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'earlier', timestamp: 1000 }, { role: 'assistant', content: '<thinking>old plan</thinking>Old answer', timestamp: 1001 }]
    await s.deps.sessionStore.save(session)
    const raw = '<|channel|>thought\nplan<channel|>Answer <｜DSML｜function_calls><｜DSML｜invoke name="x">'
    sidecar.respond('chat.start', (params) => completed([
      { role: 'user', content: 'earlier' }, { role: 'assistant', content: '<thinking>old plan</thinking>Old answer' },
      { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: raw, reasoning_content: 'rc', reasoning: 'rc' },
    ]))
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Thinking"', usage: null }))
    const { frames } = await runTurn(s, sid, 'think')
    const done = ((frames.find((f) => f.event === 'done')?.data as Json).session as Json).messages as Json[]
    const shape = (messages: Json[]) => messages.filter((m) => m.role === 'assistant').map((m) => ({ content: m.content, reasoning: m.reasoning, rc: m.reasoning_content, answer: (m._anchor_activity_scene as Json).final_answer }))
    const expected = [{ content: 'Old answer', reasoning: 'old plan', rc: undefined, answer: 'Old answer' }, { content: 'Answer', reasoning: 'rc\n\nplan', rc: undefined, answer: 'Answer' }]
    expect(shape(done)).toEqual(expected)
    for (const query of ['', '&msg_limit=120', '&msg_limit=1']) {
      const detail = ((await json(await s.get(`/api/session?session_id=${sid}&messages=1${query}`))).session as Json).messages as Json[]
      expect(shape(detail)).toEqual(expected.slice(-shape(detail).length))
    }
    // Only the settling turn's prose is rewritten in the file; its own fields and the model history stay as the Agent wrote them.
    const stored = (await s.deps.sessionStore.get(sid))
    expect(stored.messages.filter((m) => m.role === 'assistant').map((m) => [m.content, m.reasoning, m.reasoning_content])).toEqual([['<thinking>old plan</thinking>Old answer', undefined, undefined], ['Answer', 'rc\n\nplan', 'rc']])
    expect(stored.context_messages.at(-1)).toMatchObject({ content: raw, reasoning_content: 'rc' })
  })

  it('persists the tool-limit outcome so the settled scene matches the live done frame after reload', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([
      { role: 'user', content: str(params.user_message) },
      { role: 'assistant', content: 'Working', tool_calls: [{ id: 'l1', name: 'read_file' }] },
      { role: 'tool', tool_call_id: 'l1', content: 'x' },
    ], { tool_limit_reached: true, final_response: 'Tool budget exhausted; here is the saved explanation.' }))
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Limited"', usage: null }))
    const { frames } = await runTurn(s, sid, 'loop')
    const done = frames.find((f) => f.event === 'done')?.data as Json
    expect(done.terminal_state).toBe('tool_limit_reached')
    const detail = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    for (const messages of [(done.session as Json).messages as Json[], detail]) {
      expect(messages.at(-1)?._anchor_activity_scene).toMatchObject({ terminal_state: 'tool_limit_reached', expanded_by_default: true, final_answer: 'Tool budget exhausted; here is the saved explanation.' })
    }
  })

  it('ships served media references rewritten for display on the done frame and every detail window, keeping content (TAL-186)', async () => {
    const sid = await newSession(s)
    const ws = realpathSync(s.workspace)
    writeFileSync(join(ws, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    const denied = join(s.state, 'sessions', 'leak.png')
    const reply = `**Here MEDIA:${join(ws, 'shot.png')} done**\n\n- ![song](${join(ws, 'song.mp3')})\n\n> ![outside](/etc/outside.png) MEDIA:${denied}\n\n\`open MEDIA:${join(ws, 'shot.png')}\``
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: reply }]))
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Media"', usage: null }))
    const { frames } = await runTurn(s, sid, 'show me')
    const url = (path: string): string => `./api/media?${new URLSearchParams({ path, session_id: sid }).toString()}`
    const display = `**Here ![shot.png](${url(join(ws, 'shot.png'))}) done**\n\n- [song](${url(join(ws, 'song.mp3'))})\n\n> ![outside](/etc/outside.png) MEDIA:${denied}\n\n\`open MEDIA:${join(ws, 'shot.png')}\``
    const media = [
      { url: url(join(ws, 'shot.png')), name: 'shot.png', mime: 'image/png', kind: 'image', preview: 'image', preview_too_large: false },
      { url: url(join(ws, 'song.mp3')), name: 'song.mp3', mime: 'audio/mpeg', kind: 'audio', preview: 'audio', preview_too_large: false },
    ]
    const doneMessages = ((frames.find((f) => f.event === 'done')?.data as Json).session as Json).messages as Json[]
    const full = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    const windowed = ((await json(await s.get(`/api/session?session_id=${sid}&msg_limit=1`))).session as Json).messages as Json[]
    for (const messages of [doneMessages, full, windowed]) {
      const settled = messages.find((m) => m.role === 'assistant')
      expect(settled?.content).toBe(reply)
      expect(settled?._display_content).toBe(display)
      expect(settled?._media).toEqual(media)
      expect(settled?._anchor_activity_scene).toMatchObject({ final_answer: reply, final_answer_display: display, final_answer_media: media })
    }
    expect(full.find((m) => m.role === 'user')).not.toHaveProperty('_display_content')
    const served = await s.get(`/${url(join(ws, 'shot.png')).slice(2)}`)
    expect(served.status).toBe(200)
    expect(served.headers.get('content-type')).toBe('image/png')
  })

  it.each([
    ['live', 'plan.docx', 26_214_401, 'document', true],
    ['retained', 'slides.key', 26_214_400, 'document', false],
    ['replayed', 'budget.xlsx', 26_214_401, 'document', true],
    ['final answer', 'report.pdf', 26_214_401, 'pdf', true],
  ] as const)('ships native preview metadata on the %s transcript (TAL-2680)', async (path, name, size, preview, tooLarge) => {
    const sid = await newSession(s)
    const target = join(realpathSync(s.workspace), name)
    writeFileSync(target, '')
    truncateSync(target, size)
    sidecar.respond('chat.start', (params) => completed([
      { role: 'user', content: str(params.user_message) },
      { role: 'assistant', content: `MEDIA:${target}` },
    ]))
    const { frames, streamId } = await runTurn(s, sid, 'send the file')
    const stream = path === 'replayed'
      ? await s.sse(`/api/chat/stream?stream_id=${streamId}&after_seq=0`, (f) => f.event === 'stream_end')
      : frames
    const response = path === 'retained'
      ? await json(await s.get(`/api/session?session_id=${sid}`))
      : stream.find((f) => f.event === 'done')?.data as Json
    const reply = ((response.session as Json).messages as Json[]).find((m) => m.role === 'assistant')
    const media = path === 'final answer' ? (reply?._anchor_activity_scene as Json).final_answer_media : reply?._media
    expect(media).toMatchObject([{ name, preview, preview_too_large: tooLarge }])
  })

  it('ships diagram preview capabilities on settled replies without rewriting their fences', async () => {
    const sid = await newSession(s)
    const fixture = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/transcript-diagrams.json', import.meta.url), 'utf8')) as Json
    const reply = str(fixture.content)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: reply }]))
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Diagrams"', usage: null }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: reply }))
    const frames = await s.sse('/api/chat/stream?stream_id=' + String(start.stream_id), (f) => f.event === 'stream_end')
    const doneMessages = ((frames.find((f) => f.event === 'done')?.data as Json).session as Json).messages as Json[]
    const full = ((await json(await s.get('/api/session?session_id=' + sid))).session as Json).messages as Json[]
    for (const messages of [doneMessages, full]) {
      const settled = messages.find((m) => m.role === 'assistant')
      expect(settled).toMatchObject({ ...fixture, message_id: expect.any(String) as string })
      expect(messages.find((m) => m.role === 'user')).not.toHaveProperty('_diagram_previews')
    }
  })

  it('projects a folder-authorized delivered HTML report as a sandboxed preview', async () => {
    const sid = await newSession(s)
    const workspace = realpathSync(s.workspace)
    const folder = join(workspace, 'delivered-reports')
    mkdirSync(folder)
    const report = join(folder, 'chat-report.htm')
    const large = join(folder, 'large.html')
    writeFileSync(report, '<!doctype html><p>Report</p>')
    writeFileSync(large, '')
    truncateSync(large, 5 * 1024 * 1024 + 1)
    writeFileSync(join(workspace, 'other-report.html'), '<p>Different folder</p>')
    const reply = `MEDIA:${report} MEDIA:${large}`
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: reply }]))
    const { frames } = await runTurn(s, sid, 'Render a report')
    const messages = ((frames.find((f) => f.event === 'done')?.data as Json).session as Json).messages as Json[]
    const media = messages.find((message) => message.role === 'assistant')?._media as Json[]
    expect(media[0]).toMatchObject({ name: 'chat-report.htm', kind: 'html', preview_url: expect.any(String) as unknown })
    const page = new URL(String(media[0]?.preview_url), `${s.base}/`)
    const preview = await s.get(page.pathname)
    expect(preview.status).toBe(200)
    expect(preview.headers.get('content-security-policy')).toContain("connect-src 'none'")
    expect(await preview.text()).toContain('<p>Report</p>')
    expect((await s.get(page.pathname.replace(/[^/]+$/, '..%2Fother-report.html'))).status).toBe(404)
    expect(media[1]).toMatchObject({ name: 'large.html', kind: 'file' })
    expect(media[1]).not.toHaveProperty('preview_url')
  })

  it('keeps the report chip for a viewer without workspace authority', async () => {
    const folder = join(realpathSync(s.workspace), '..', 'owner-only-reports')
    mkdirSync(folder)
    const report = join(folder, 'restricted.html')
    writeFileSync(report, '<p>Report</p>')
    const session = new Session({ session_id: 'restricted-report', workspace: folder, messages: [{ role: 'assistant', content: `MEDIA:${report}` }] }, { workspace: folder, model: null })
    const service = new SessionService({
      ...s.deps.sessions.deps,
      media: {
        access: { ...s.deps.mediaAccess, extraRoots: folder },
        localIo: () => true,
        serverOwner: () => Promise.resolve(false),
        signingKey: () => s.deps.auth.signingKey(),
      },
    })
    const project = await service.mediaProjector(session)
    const media = project(`MEDIA:${report}`)?.media[0]
    expect(media).toMatchObject({ name: 'restricted.html', kind: 'file' })
    expect(media).not.toHaveProperty('preview_url')
  })

  it.each([{ name: 'short', answer: 'short answer B' }, { name: 'long', answer: 'b'.repeat(6000) }, { name: 'no response', answer: '' }, { name: 'cancelled', answer: '', error: 'Task cancelled by user' }, { name: 'failed', answer: '', error: 'boom' }])('transfers the expanded reply only at terminal settlement (TAL-1114, $name)', async ({ answer: nextReply, error }) => {
    const sid = await newSession(s), replyA = 'a'.repeat(6500)
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Lifecycle"', usage: null }))
    sidecar.respond('chat.start', () => completed([{ role: 'user', content: 'A' }, { role: 'assistant', content: replyA }]))
    await runTurn(s, sid, 'A')
    const session = await s.deps.sessionStore.get(sid), prior = structuredClone(session.messages)
    const check = (messages: Json[], settled = false) => {
      const a = messages.find((m) => m.content === replyA)
      if (!a) return // An old page may exclude A; it must not exempt an older reply instead.
      expect(a._display_truncated).toBe(settled && nextReply ? true : undefined)
      expect((a._anchor_activity_scene as Json).final_answer_excerpt).toBe(settled && nextReply ? 'a'.repeat(3000) : undefined)
      expect(a.content).toBe(replyA)
      const b = messages.find((m) => m.content === nextReply && m.role === 'assistant')
      if (b) { expect(b).not.toHaveProperty('_display_excerpt'); expect(b._anchor_activity_scene).not.toHaveProperty('final_answer_excerpt') }
    }
    const refresh = async (settled = false) => {
      for (const query of ['', '&msg_limit=1', '&msg_limit=2', '&msg_limit=2&msg_before=2']) {
        const response = await json(await s.get(`/api/session?session_id=${sid}${query}`))
        check((response.session as Json).messages as Json[], settled)
      }
    }
    await refresh()
    let emitStage: (frame: { event: string; data: Json }) => void = () => undefined
    let release: () => void = () => undefined, started = false
    sidecar.respond('chat.start', (_params, emit) => new Promise((resolve, reject) => {
      emitStage = emit
      release = () => { if (error) reject(new Error(error)); else resolve(completed([...prior, { role: 'user', content: 'B' }, ...(nextReply ? [{ role: 'assistant', content: nextReply }] : [])])) }
      started = true
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'B' }))
    try {
      await vi.waitFor(() => { expect(started).toBe(true) })
      await refresh()
      for (const frame of [
        { event: 'token', data: { text: 'working' } },
        { event: 'reasoning', data: { text: 'thinking' } },
        { event: 'interim_assistant', data: { text: 'checking', already_streamed: false } },
        { event: 'tool_start', data: { tool: 'terminal', args: { command: 'true' }, tool_call_id: 'test-call' } },
      ]) { emitStage(frame); await refresh() }
      // The same durable checkpoint boundary used by eager saves, while B is still active.
      session.messages.push({ role: 'user', content: 'B', _turn_id: String(start.stream_id) }, { role: 'assistant', content: 'checkpoint prose', _turn_id: String(start.stream_id) })
      await s.deps.sessionStore.save(session)
      await refresh()
      const reconnect = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'token')
      expect(reconnect.some((f) => f.event === 'token')).toBe(true)
    } finally { release() }
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'stream_end')
    const terminal = frames.find((f) => f.event === 'done' || f.event === 'apperror')
    check(((terminal?.data as Json).session as Json).messages as Json[], true)
    await refresh(true)
    s.deps.sessionStore.sessions.delete(sid)
    await refresh(true)
  })

  it('stamps one terminal_state on every terminal frame and the persisted turn, and keeps the journal vocabulary', async () => {
    const cases: [string, (params: Json, emit: (frame: { event: string; data: Json }) => void) => ChatResult, string, string, string, string][] = [
      ['completed', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Answer' }]), 'done', 'completed', 'completed', 'completed'],
      ['no_response', (params, emit) => {
        emit({ event: 'token', data: { text: ' ' } })
        return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: '', tool_calls: [{ id: 'nr1', name: 'read_file' }] }, { role: 'tool', tool_call_id: 'nr1', content: 'x' }])
      }, 'done', 'no_response', 'errored', 'failed'],
      ['cancelled', () => { throw new Error('Task cancelled by user') }, 'apperror', 'cancelled', 'interrupted-by-user', 'cancelled'],
      ['interrupted', () => { throw new Error('Response interrupted') }, 'apperror', 'interrupted', 'interrupted-by-crash', 'failed'],
      ['compression_exhausted', () => { throw new Error('compression_exhausted: context length exceeded and cannot compress further') }, 'apperror', 'compression_exhausted', 'errored', 'failed'],
      ['error', () => { throw new Error('boom') }, 'apperror', 'error', 'errored', 'failed'],
    ]
    const relayPhase = vi.spyOn(s.deps.relay, 'noteTerminal')
    for (const [label, respond, event, state, journalState, phase] of cases) {
      relayPhase.mockClear()
      const sid = await newSession(s)
      sidecar.respond('chat.start', (params, emit) => respond(params as Json, emit as never))
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: label }))
      const streamId = String(start.stream_id)
      const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end' || f.event === 'apperror')
      expect((frames.find((f) => f.event === event)?.data as Json).terminal_state, label).toBe(state)
      // The scene rides on the turn's last assistant row, in the full transcript and in each window that holds it.
      const total = (await s.deps.sessionStore.get(sid)).messages.length
      for (const query of ['', '&msg_limit=2', `&msg_limit=2&msg_before=${String(total)}`]) {
        const messages = ((await json(await s.get(`/api/session?session_id=${sid}${query}`))).session as Json).messages as Json[]
        expect(messages.findLast((m) => m.role === 'assistant')?._anchor_activity_scene, `${label}${query}`).toMatchObject({ terminal_state: state })
      }
      if (event === 'apperror') expect((await s.deps.sessionStore.get(sid)).messages.at(-1)?._terminal_state, label).toBe(state)
      const status = await json(await s.get(`/api/chat/stream/status?stream_id=${streamId}`))
      expect((status.journal as Json).terminal_state, label).toBe(journalState)
      // Relay publishes the same outcome the app shows: only a completed turn is `completed`.
      expect(relayPhase.mock.calls.map(([, p]) => p), label).toEqual([phase])
    }
    relayPhase.mockRestore()
  })

  it('relays approval and clarify prompts and resolves them through the sidecar', async () => {
    const sid = await newSession(s)
    let releaseApproval: (choice: string) => void = () => undefined
    let releaseClarify: (answer: string) => void = () => undefined
    sidecar.respond('approval.respond', (params) => { releaseApproval(params.choice); return { ok: true, resolved: 1, choice: params.choice } })
    sidecar.respond('clarify.respond', (params) => { releaseClarify(params.response); return { ok: true, clarify_id: String(params.clarify_id) } })
    sidecar.respond('chat.start', async (params, emit) => {
      emit({ event: 'approval', data: { request_id: 'req-1', command: 'rm -rf build', pattern_key: 'rm', session_id: sid } })
      const choice = await new Promise<string>((resolve) => { releaseApproval = resolve })
      emit({ event: 'clarify', data: { question: 'Which env?', choices_offered: ['dev', 'prod'], session_id: sid } })
      const answer = await new Promise<string>((resolve) => { releaseClarify = resolve })
      emit({ event: 'clarify_resolved', data: { clarify_id: 'ignored' } })
      emit({ event: 'token', data: { text: `ran with ${choice} on ${answer}` } })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: `ran with ${choice} on ${answer}` }])
    })
    sidecar.respond('aux.complete', () => { throw new SidecarError('no aux model', { condition: 'aux_unconfigured' }) })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'clean up' }))
    const streamId = String(start.stream_id)
    const untilApproval = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'approval')
    const approval = untilApproval[untilApproval.length - 1]?.data as Json
    expect(approval).toMatchObject({ approval_id: 'req-1', command: 'rm -rf build', pending_count: 1 })
    let pending = await json(await s.get(`/api/approval/pending?session_id=${sid}`))
    expect((pending.pending as Json).approval_id).toBe('req-1')
    expect(pending.pending_count).toBe(1)
    const sidebar = await json(await s.get('/api/sessions'))
    expect((sidebar.sessions as Json[]).find((r) => r.session_id === sid)?.attention).toEqual({ kind: 'approval', count: 1, severity: 'critical' })
    let res = await post(s, '/api/approval/respond', { session_id: sid, choice: 'bogus' })
    expect(res.status).toBe(400)
    res = await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'req-1' })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, choice: 'once' })
    pending = await json(await s.get(`/api/approval/pending?session_id=${sid}`))
    expect(pending).toEqual({ pending: null, pending_count: 0, withdrawn: null })

    const untilClarify = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'clarify')
    const clarify = untilClarify[untilClarify.length - 1]?.data as Json
    // A frame without `timeout_seconds` (older sidecar) falls back to the Agent's default of 90 s (TAL-2053); a real sidecar stamps the resolved Agent timeout.
    expect(clarify).toMatchObject({ question: 'Which env?', choices_offered: ['dev', 'prod'], timeout_seconds: 90 })
    expect(String(clarify.clarify_id)).toMatch(/^[0-9a-f]{32}$/)
    const clarifyPending = await json(await s.get(`/api/clarify/pending?session_id=${sid}`))
    expect((clarifyPending.pending as Json).clarify_id).toBe(clarify.clarify_id)
    res = await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'stale', response: 'prod' })
    expect(res.status).toBe(409)
    res = await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: clarify.clarify_id, response: 'prod' })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, response: 'prod' })
    const rest = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:${String(untilClarify.length)}`, (f) => f.event === 'stream_end')
    expect(eventNames(rest)).toContain('done')
    expect((rest.find((f) => f.event === 'title_status')?.data as Json)).toMatchObject({ status: 'fallback', reason: 'local_summary:llm_error_aux' })
    expect((rest.find((f) => f.event === 'title')?.data as Json).title).toBe('clean')
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect((detail.messages as Json[]).map((m) => m.content)).toEqual(['clean up', 'ran with once on prod'])
    expect(await json(await s.get(`/api/clarify/pending?session_id=${sid}`))).toEqual({ pending: null, pending_count: 0, withdrawn: null })
    // Stale approval clicks after everything settled are benign.
    expect(await json(await post(s, '/api/approval/respond', { session_id: sid, choice: 'deny', approval_id: 'old' }))).toEqual({ ok: true, choice: 'deny', stale_cleared: true })
  })

  it('publishes malformed approval choices as none and refuses an unoffered answer before the sidecar (TAL-1414)', async () => {
    const sid = await newSession(s)
    sidecar.respond('approval.respond', () => ({ ok: true, resolved: 1, choice: 'once' }))
    const jobs = [{ index: 1, name: 'Pay rent', summary: 'monthly' }, { index: 2, name: 'Water plants', summary: 'daily' }]
    sidecar.respond('chat.start', async (params, emit, opts) => {
      emit({ event: 'approval', data: { request_id: 'req-null', command: 'rm -rf build', session_id: sid, allowed_choices: null } })
      emit({ event: 'approval', data: { request_id: 'req-deny', command: 'rm -rf dist', session_id: sid, allowed_choices: ['deny', 'view'] } })
      emit({ event: 'approval', data: { request_id: 'req-single-use', command: 'fill card', session_id: sid, allowed_choices: ['once', 'deny'], allow_session: false, allow_permanent: false } })
      for (const id of ['req-jobs', 'req-all-jobs']) emit({ event: 'approval', data: { request_id: id, kind: 'schedule', jobs, pattern_key: 'cron_create', command: '<cronjob_manage>', session_id: sid } })
      await new Promise((resolve) => { opts.signal?.addEventListener('abort', resolve) })
      return { ...completed([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' as const }
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'clean up' }))
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'approval' && (f.data as Json).pending_count === 5)
    expect(frames.find((f) => f.event === 'approval')?.data).toMatchObject({ approval_id: 'req-null', allowed_choices: [], can_enable_yolo: false })
    const pending = await json(await s.get(`/api/approval/pending?session_id=${sid}`))
    expect(pending.pending).toMatchObject({ approval_id: 'req-null', allowed_choices: [], can_enable_yolo: false })
    expect((await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'req-null' })).status).toBe(409)
    expect((await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'req-deny' })).status).toBe(409)
    // TAL-1807: the sidecar narrows a single-use approval to these two; a wider scope never reaches the Agent.
    for (const choice of ['session', 'always']) expect((await post(s, '/api/approval/respond', { session_id: sid, choice, approval_id: 'req-single-use' })).status).toBe(409)
    const relayed = () => sidecar.calls.filter((c) => c.method === 'approval.respond' && (c.params as Json).session_id === sid).map((c) => c.params)
    expect(relayed()).toEqual([])
    expect((await post(s, '/api/approval/respond', { session_id: sid, choice: 'deny', approval_id: 'req-deny' })).status).toBe(200)
    expect(relayed()).toEqual([expect.objectContaining({ choice: 'deny', request_id: 'req-deny' })])
    // TAL-3324: a batched schedule card's answer names the jobs it keeps, every one when the client names none.
    expect((await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'req-jobs', include: [2] })).status).toBe(200)
    expect((await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'req-all-jobs' })).status).toBe(200)
    expect(relayed().slice(1)).toEqual([expect.objectContaining({ request_id: 'req-jobs', include: [2] }), expect.objectContaining({ request_id: 'req-all-jobs', include: [1, 2] })])
    // The held turn ends with the test, so the shared server's later tests start with no active run.
    await s.get(`/api/chat/cancel?stream_id=${String(start.stream_id)}`)
    await s.deps.turns.finished(String(start.stream_id))
  })

  it('relays the Agent\'s password-manager prompts and hands their answers only to the Agent (TAL-887)', async () => {
    const sid = await newSession(s)
    // Track the submitted answers; the vault-code prompt below is declined.
    const secrets = { master: 'correct horse battery', password: 's3cret-pass' }
    const replies: string[] = []
    let release: (response: string) => void = () => undefined
    sidecar.respond('clarify.respond', (params) => { replies.push(params.response); release(params.response); return { ok: true, clarify_id: String(params.clarify_id) } })
    const ask = async (emit: (frame: { event: string; data: Json }) => void, clarifyId: string, data: Json): Promise<string> => {
      emit({ event: 'clarify', data: { clarify_id: clarifyId, session_id: sid, requested_at: 1800000000, ...data } })
      const answer = await new Promise<string>((resolve) => { release = resolve })
      emit({ event: 'clarify_resolved', data: { clarify_id: clarifyId, session_id: sid } })
      return answer
    }
    sidecar.respond('chat.start', async (params, emit) => {
      await ask(emit, 'v-unlock', { kind: 'vault_unlock', backend: 'bitwarden', display_name: 'Bitwarden', timeout_seconds: 120 })
      await ask(emit, 'v-login', { kind: 'vault_save_login', origin: 'https://login.example.com', site: 'login.example.com', timeout_seconds: 180 })
      await ask(emit, 'v-skill', { kind: 'skill_secret', env_var: 'EXAMPLE_API_KEY', skill_name: 'example', prompt: 'Enter the test key', help: 'https://example.com/keys', required_for: 'setup', timeout_seconds: 120 })
      await ask(emit, 'v-code', { kind: 'vault_code', site: 'login.example.com', hint: '', timeout_seconds: 180 })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Signed in.' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'log in to example', skill_secret: true }))
    const streamId = String(start.stream_id)
    const respond = async (seen: number, body: Json): Promise<[Json, Response, number]> => {
      const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:${String(seen)}`, (f) => f.event === 'clarify')
      const pending = (await json(await s.get(`/api/clarify/pending?session_id=${sid}`))).pending as Json
      return [pending, await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: pending.clarify_id, ...body }), seen + frames.length]
    }

    // The server owns the prompt: its kind, display fields, inputs, and deadline.
    let [pending, res, seen] = await respond(0, { response: secrets.master })
    expect(pending).toMatchObject({ clarify_id: 'v-unlock', kind: 'vault_unlock', steps: [], vault: { kind: 'vault_unlock', backend: 'bitwarden', display_name: 'Bitwarden', origin: null, site: null, hint: null, fields: [{ key: 'master_password', secure: true }], timeout_at: 1800000120 } })
    expect(pending).not.toHaveProperty('backend')
    // A vault prompt takes keyed answers only; a raw reply is refused and never reaches the Agent.
    expect(res.status).toBe(400)
    res = await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'v-unlock', answers: { master_password: secrets.master } })
    expect(res.status).toBe(200)
    // The answer is never echoed back.
    expect(await json(res)).toEqual({ ok: true })

    ;[pending, res, seen] = await respond(seen, { answers: { identifier: ' me@example.com ', password: secrets.password } })
    expect(pending.vault).toEqual({ kind: 'vault_save_login', backend: null, display_name: null, origin: 'https://login.example.com', site: 'login.example.com', hint: null, fields: [{ key: 'identifier', secure: false }, { key: 'password', secure: true }], can_answer: true, timeout_at: 1800000180 })
    expect(await json(res)).toEqual({ ok: true })

    const secret = 'unique-skill-setup-secret'
    ;[pending, res, seen] = await respond(seen, { response: secret })
    expect(res.status).toBe(400)
    expect(pending).toMatchObject({ kind: 'skill_secret', steps: [], vault: { kind: 'skill_secret', hint: 'Enter the test key', skill: { env_var: 'EXAMPLE_API_KEY', skill_name: 'example', help: 'https://example.com/keys', required_for: 'setup' }, fields: [{ key: 'secret', secure: true }] } })
    expect(pending).not.toHaveProperty('env_var')
    res = await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'v-skill', answers: { secret } })
    expect(await json(res)).toEqual({ ok: true })
    const stale = await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'v-skill', answers: { secret } })
    expect(stale.status).toBe(409)

    ;[pending, res] = await respond(seen, { decline: true })
    expect(pending.vault).toMatchObject({ kind: 'vault_code', site: 'login.example.com', fields: [{ key: 'code', secure: false }] })
    expect(await json(res)).toEqual({ ok: true })
    expect(replies).toEqual([secrets.master, JSON.stringify({ identifier: 'me@example.com', password: secrets.password }), secret, ''])

    const replay = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    expect(eventNames(replay)).toContain('done')
    expect(await json(await s.get(`/api/clarify/pending?session_id=${sid}`))).toEqual({ pending: null, pending_count: 0, withdrawn: null })
    // No answer survives anywhere the server keeps or serves the session.
    const exports = await Promise.all(([
      ['json', 'application/json'], ['markdown', 'text/markdown'], ['html', 'text/html'],
    ] as const).map(async ([format, contentType]) => {
      const response = await s.get(`/api/session/export?session_id=${sid}&format=${format}`)
      expect(response.status, format).toBe(200)
      expect(response.headers.get('content-type'), format).toBe(`${contentType}; charset=utf-8`)
      return response.text()
    }))
    const disk = readdirSync(s.state, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join('\n')
    const kept = [disk, JSON.stringify(replay), JSON.stringify((await s.deps.sessionStore.get(sid))), JSON.stringify(await json(await s.get(`/api/session?session_id=${sid}`))), ...exports, s.logs.join('\n')].join('\n')
    expect(exports.every((text) => text.includes('Signed in.'))).toBe(true)
    for (const value of [...Object.values(secrets), secret, 'me@example.com']) expect(kept).not.toContain(value)
  })

  it.each([undefined, false, true])('gates skill setup on the requesting client capability %s', async (capability) => {
    const sid = await newSession(s)
    let advertised: boolean | undefined
    sidecar.respond('chat.start', (params) => {
      advertised = params.skill_secret
      return completed([{ role: 'assistant', content: 'Setup checked.' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'Set up the skill', ...(capability === undefined ? {} : { skill_secret: capability }) }))
    await s.sse(`/api/chat/stream?stream_id=${str(start.stream_id)}`, (frame) => frame.event === 'stream_end')
    expect(advertised).toBe(capability === true ? true : undefined)
  })

  it('does not echo a secure answer from a sidecar failure and retains the prompt for retry', async () => {
    const sid = await newSession(s)
    const secret = 'unique-error-body-secret'
    s.deps.pending.submitClarify(sid, { clarify_id: 'failed-secret', kind: 'skill_secret', env_var: 'EXAMPLE_API_KEY' })
    sidecar.respond('clarify.respond', () => { throw new SidecarError(secret, { condition: 'sidecar_unavailable' }) })
    const response = await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'failed-secret', answers: { secret } })
    expect(response.status).toBe(503)
    expect(await response.text()).not.toContain(secret)
    expect(s.logs.join('\n')).not.toContain(secret)
    expect((await json(await s.get(`/api/clarify/pending?session_id=${sid}`))).pending).toMatchObject({ clarify_id: 'failed-secret' })
    sidecar.respond('clarify.respond', () => ({ ok: true, clarify_id: 'failed-secret' }))
    expect(await json(await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'failed-secret', decline: true }))).toEqual({ ok: true })
  })

  it.each(['first title', 'adaptive refresh', 'explicit regenerate'])('routes %s through the session model with main fallback (TAL-1013)', async (route) => {
    const turns = s.deps.turns as unknown as { deps: { titleRefreshEvery: (() => number) | undefined } }
    const original = turns.deps.titleRefreshEvery
    const sid = await newSession(s)
    const session = (await s.deps.sessionStore.get(sid))
    session.model = 'session-model'
    session.model_provider = 'session-provider'
    await s.deps.sessionStore.save(session)
    sidecar.respond('chat.start', (params) => completed([
      ...(params.conversation_history as Json[]),
      { role: 'user', content: str(params.user_message) },
      { role: 'assistant', content: 'Use the session model for title generation.' },
    ], { model: 'session-model', provider: 'session-provider' }))
    sidecar.respond('aux.complete', () => ({ model: 'session-model', text: 'Session model title routing', usage: null }))
    const turn = async (message: string): Promise<SseFrame[]> => {
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message }))
      return s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'stream_end')
    }
    turns.deps.titleRefreshEvery = () => 2
    try {
      const before = sidecar.calls.length
      await turn('repair session title routing')
      if (route === 'adaptive refresh') await turn('verify the repaired title routing')
      if (route === 'explicit regenerate') {
        const result = await post(s, '/api/session/title/regenerate', { session_id: sid })
        expect(result.status).toBe(200)
        expect((await json(result)).title).toBe('Session model title routing')
      }
      const calls = sidecar.calls.slice(before).filter((c) => c.method === 'aux.complete')
      // The default names the chat when sent, then refines it after the reply: both first-title calls route the same way (TAL-3130).
      expect(calls).toHaveLength(route === 'first title' ? 2 : 3)
      for (const call of calls) expect(call.params).toMatchObject({
        task: 'title_generation', main_runtime: { model: 'session-model', provider: 'session-provider' }, main_fallback: true,
      })
      expect((await s.deps.sessionStore.get(sid)).title).toBe('Session model title routing')
    } finally {
      turns.deps.titleRefreshEvery = original
    }
  })

  const savedTitle = 'Maybe Docker permissions'
  it.each([
    { route: 'first title', title: 'fix docker volume permissions', frames: [{ event: 'title_status', status: 'fallback', reason: 'local_summary:llm_invalid_aux', title: 'fix docker volume permissions' }, { event: 'title', title: 'fix docker volume permissions' }] },
    { route: 'adaptive refresh', title: savedTitle, frames: [{ event: 'title_status', status: 'refresh_skipped', reason: 'llm_invalid_aux', title: savedTitle }] },
    { route: 'explicit regenerate', title: 'fix docker volume permissions', frames: [] },
  ])('keeps a hedged reasoning reply out of the $route saved and streamed titles (TAL-2550)', async ({ route, title, frames: expected }) => {
    const turns = s.deps.turns as unknown as { deps: { titleRefreshEvery: (() => number) | undefined } }
    const original = turns.deps.titleRefreshEvery
    const sid = await newSession(s)
    if (route !== 'first title') {
      // The fresh-reply rules judge only new replies: a saved generated title they would reject is not retitled.
      const session = await s.deps.sessionStore.get(sid)
      session.title = savedTitle
      session.llm_title_generated = true
      await s.deps.sessionStore.save(session)
    }
    sidecar.respond('chat.start', (params) => completed([...(params.conversation_history as Json[]), { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Run chown on the volume.' }]))
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'I think Docker Permissions is a good title', usage: null }))
    const titleFrames: Json[] = []
    const turn = async (message: string): Promise<void> => {
      const { frames } = await runTurn(s, sid, message)
      for (const f of frames) if (f.event === 'title' || f.event === 'title_status') titleFrames.push({ event: f.event, ...(f.data as Json) })
    }
    turns.deps.titleRefreshEvery = () => 2
    try {
      await turn('fix the docker volume permissions')
      if (route === 'adaptive refresh') await turn('check the docker volume owner')
      if (route === 'explicit regenerate') expect(await json(await post(s, '/api/session/title/regenerate', { session_id: sid, prefer_latest: true }))).toMatchObject({ title, status: 'local_summary:llm_invalid_aux' })
      expect(titleFrames).toMatchObject(expected)
      expect((await s.deps.sessionStore.get(sid)).title).toBe(title)
    } finally {
      turns.deps.titleRefreshEvery = original
    }
  })

  it.each([
    ['empty_user_message', [], null, 'There is no message to title yet.'],
    ['empty_assistant_message', [{ role: 'user', content: 'ok' }], null, 'There is no reply to title yet.'],
    ['llm_error_aux', [{ role: 'user', content: 'ok' }, { role: 'assistant', content: 'sure' }], 'throw', 'The title model could not be reached.'],
    ['llm_empty_aux', [{ role: 'user', content: 'ok' }, { role: 'assistant', content: 'sure' }], '', 'The title model returned no title.'],
    ['llm_invalid_aux', [{ role: 'user', content: 'ok' }, { role: 'assistant', content: 'sure' }], 'Let me think about it', 'The title model did not return a usable title.'],
    ['llm_language_mismatch_aux', [{ role: 'user', content: 'Привет мир' }, { role: 'assistant', content: 'Здравствуйте' }], 'Greeting the world politely', 'The generated title was not in the conversation’s language.'],
  ] as const)('explains a failed %s regenerate in readable words and keeps the title (TAL-1024)', async (status, messages, aux, reason) => {
    const sid = await newSession(s)
    const session = await s.deps.sessionStore.get(sid)
    session.title = 'Kept title'
    session.manual_title = true
    session.messages = messages.map((m) => ({ ...m }))
    await s.deps.sessionStore.save(session)
    sidecar.respond('aux.complete', () => { if (aux === 'throw') throw new SidecarError('aux upstream body with secret-prompt', { condition: 'aux_unconfigured' }); return { model: 'aux', text: aux ?? '', usage: null } })
    const logged = s.logs.length
    const res = await post(s, '/api/session/title/regenerate', { session_id: sid })
    expect(res.status).toBe(422)
    expect((await json(res)).error).toBe(reason)
    expect(s.logs.slice(logged).join('\n')).toContain(`status=${status}`)
    expect(s.logs.slice(logged).join('\n')).not.toContain('secret-prompt')
    const after = await s.deps.sessionStore.get(sid)
    expect([after.title, after.manual_title, after.llm_title_generated]).toEqual(['Kept title', true, session.llm_title_generated])
  })

  it('answers an unknown title-generation status with a safe readable failure (TAL-1024)', async () => {
    const sid = await newSession(s)
    const generate = vi.spyOn(s.deps.turns, 'generateTitle').mockResolvedValue({ title: null, status: 'llm_some_new_code', rawPreview: 'raw model text' })
    try {
      const res = await post(s, '/api/session/title/regenerate', { session_id: sid })
      expect(res.status).toBe(422)
      const body = await json(res)
      expect(body.error).toBe('No better title could be generated.')
      expect(JSON.stringify(body)).not.toMatch(/llm_some_new_code|raw model text/)
    } finally { generate.mockRestore() }
  })

  it.each(['top-level', 'persisted', 'state.db'])('carries %s session privacy requirements into a derived title prompt', async (source) => {
    const sid = await newSession(s)
    const session = await s.deps.sessionStore.get(sid)
    session.messages = [
      { role: 'user', content: 'summarize my mail' },
      { role: 'tool', content: 'private mail', tool_call_id: 'mail', ...(source === 'top-level' ? { data_use: ['no_training'] } : { display_metadata: { data_use: ['no_training'], diff: 'display only' } }) },
      { role: 'tool', content: 'private calendar', tool_call_id: 'calendar', data_use: ['zero_retention'] },
      { role: 'assistant', content: 'Private meeting details from the mail and calendar.' },
    ]
    // The model context may already be compacted; the transcript still owns the requirements.
    session.context_messages = [{ role: 'user', content: '[CONTEXT COMPACTION] private meeting details' }]
    const stateRows = source === 'state.db' ? session.messages.filter((m) => m.role === 'tool') : null
    if (stateRows) session.messages = session.messages.filter((m) => m.role !== 'tool')
    const stateRead = stateRows ? vi.spyOn(s.deps.sessions, 'stateDbRows').mockResolvedValue(stateRows) : null
    await s.deps.sessionStore.save(session)
    let sent: Json[] = []
    sidecar.respond('aux.complete', (params) => { sent = params.messages; return { model: 'test-model', text: 'Private meeting details', usage: null } })
    try {
      expect((await post(s, '/api/session/title/regenerate', { session_id: sid })).status).toBe(200)
      expect(sent.find((m) => m.role === 'user')).toMatchObject({ data_use: ['no_training', 'zero_retention'] })
      expect(JSON.stringify(sent)).not.toContain('display_metadata')
    } finally { stateRead?.mockRestore() }
  })

  describe('titles from a long paste (TAL-2364)', () => {
    // 999 two-byte letters and one four-byte emoji: the 1,000-character slice ends on a whole surrogate pair.
    const opening = `${'é'.repeat(999)}😀`
    let sent = ''
    const upload = async (sid: string, name: string, body: string): Promise<Json> => {
      const up = await s.deps.uploads.store(sid, name, Buffer.from(body))
      return { path: up.path, mime: up.mime, name: up.filename }
    }
    const open = async (message: string, files: [string, string][]): Promise<Json> => {
      const sid = await newSession(s)
      const attachments = await Promise.all(files.map(([name, body]) => upload(sid, name, body)))
      const res = await post(s, '/api/chat/start', { session_id: sid, message, attachments })
      expect(res.status).toBe(200)
      await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}`, (f) => f.event === 'stream_end')
      return (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    }
    beforeEach(() => {
      sent = ''
      sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Looked at it.' }]))
      sidecar.respond('aux.complete', (params) => { sent = str((params.messages as Json[]).find((m) => m.role === 'user')?.content); return { model: 'aux', text: 'Title: "Accented paste review"', usage: null } })
    })

    it('titles a paste-only opener from the paste opening, whole characters and at most 1,000', async () => {
      const session = await open('', [['pasted-1.txt', `${opening}BEYOND`]])
      expect(sent).toContain(`User request:\n${opening}\n\nAssistant context`)
      expect(sent).not.toContain('BEYOND')
      expect(session.title).toBe('Accented paste review')
    })

    it('puts the typed line before the paste opening and adds nothing from a non-text file', async () => {
      await open('why does this fail?', [['shot.pdf', 'PDF BODY'], ['pasted-2.txt', opening]])
      expect(sent).toContain(`User request:\nwhy does this fail?\n\n${opening}\n\nAssistant context`)
      expect(sent).not.toMatch(/PDF BODY|Attached files/)
    })

    it('resolves the paste from a state.db opener that carries only the attached-files line', async () => {
      const sid = await newSession(s)
      const { path } = await upload(sid, 'pasted-3.txt', opening)
      const session = await s.deps.sessionStore.get(sid)
      session.messages = [{ role: 'user', content: `\n\n[Attached files: ${str(path)}]` }, { role: 'assistant', content: 'Looked at it.' }]
      await s.deps.sessionStore.save(session)
      expect((await post(s, '/api/session/title/regenerate', { session_id: sid })).status).toBe(200)
      expect(sent).toContain(`User request:\n${opening}\n\nAssistant context`)
    })
  })

  it('skips background titling when the profile turns auxiliary.title_generation.enabled off; manual regenerate still titles (TAL-531)', async () => {
    const turns = s.deps.turns as unknown as { deps: { profileConfig: ((profile: string | null) => Promise<Record<string, unknown> | null>) | undefined } }
    const original = turns.deps.profileConfig
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Use a feature flag and roll it out per tenant.' }]))
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Tenant rollout"', usage: null }))
    // The Agent's `is_truthy_value(default=True)` allowlist: only 1/true/yes/on enable, so an empty string disables too;
    // other values follow Python truthiness, where empty containers are false. An unreadable config (null) fails closed.
    const cases: [Record<string, unknown> | null, string][] = [
      ...[false, 'off', '', [], {}].map((enabled): [Record<string, unknown>, string] => [{ auxiliary: { title_generation: { enabled } } }, 'title_generation_disabled']),
      [null, 'config_unavailable'],
    ]
    for (const [config, reason] of cases) {
      turns.deps.profileConfig = () => Promise.resolve(config)
      try {
        const sid = await newSession(s)
        const before = sidecar.calls.filter((c) => c.method === 'aux.complete').length
        const { frames } = await runTurn(s, sid, 'how should we roll out the tenant migration')
        expect(sidecar.calls.filter((c) => c.method === 'aux.complete').length, `config=${JSON.stringify(config)}`).toBe(before)
        expect(frames.find((f) => f.event === 'title_status')?.data as Json).toMatchObject({ status: 'skipped', reason })
        expect(eventNames(frames)).not.toContain('title')
        const regenerated = await post(s, '/api/session/title/regenerate', { session_id: sid })
        expect(regenerated.status, await regenerated.clone().text()).toBe(200)
        expect((await json(regenerated)).title).toBe('Tenant rollout')
      } finally {
        turns.deps.profileConfig = original
      }
    }
  })

  it('refreshes a generated title from the latest exchange every N exchanges, never a manual title (TAL-589)', async () => {
    const turns = s.deps.turns as unknown as { deps: { titleRefreshEvery: (() => number) | undefined } }
    const original = turns.deps.titleRefreshEvery
    sidecar.respond('chat.start', (params) => completed([...(params.conversation_history as Json[]), { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Here is the plan for that step.' }]))
    sidecar.respond('aux.complete', (params) => ({ model: 'aux', text: `Title: "Rollout step ${/step (\w+)/.exec(str((params.messages as Json[])[1]?.content))?.[1] ?? ''}"`, usage: null }))
    const sid = await newSession(s)
    const turn = async (word: string): Promise<{ frames: SseFrame[]; auxCalls: number }> => {
      const before = sidecar.calls.filter((c) => c.method === 'aux.complete').length
      const { frames } = await runTurn(s, sid, `plan the rollout step ${word}`)
      return { frames, auxCalls: sidecar.calls.filter((c) => c.method === 'aux.complete').length - before }
    }
    const title = async (): Promise<unknown> => ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).title
    turns.deps.titleRefreshEvery = () => 2
    try {
      await turn('one')
      expect(await title()).toBe('Rollout step one')
      const second = await turn('two')
      expect(second.frames.find((f) => f.event === 'title_status')?.data as Json).toMatchObject({ status: 'refreshed', title: 'Rollout step two' })
      expect((second.frames.find((f) => f.event === 'title')?.data as Json).title).toBe('Rollout step two')
      expect(await title()).toBe('Rollout step two')
      expect((await turn('three')).auxCalls).toBe(0)
      expect(await title()).toBe('Rollout step two')
      await turn('four')
      expect(await title()).toBe('Rollout step four')
      expect((await post(s, '/api/session/rename', { session_id: sid, title: 'My rollout' })).status).toBe(200)
      await turn('five')
      const sixth = await turn('six')
      expect(sixth.auxCalls).toBe(0)
      expect(eventNames(sixth.frames)).not.toContain('title')
      expect(await title()).toBe('My rollout')
    } finally {
      turns.deps.titleRefreshEvery = original
    }
    // The runtime reads the interval from the Conversation setting.
    expect((await post(s, '/api/settings', { auto_title_refresh_every: '5' })).status).toBe(200)
    expect(turns.deps.titleRefreshEvery?.()).toBe(5)
    expect((await post(s, '/api/settings', { auto_title_refresh_every: '0' })).status).toBe(200)
    expect(turns.deps.titleRefreshEvery?.()).toBe(0)
  })

  it('applies overlapping adaptive title refreshes in turn order, so the newest exchange names the session (TAL-589)', async () => {
    const turns = s.deps.turns as unknown as { deps: { titleRefreshEvery: (() => number) | undefined } }
    const original = turns.deps.titleRefreshEvery
    sidecar.respond('chat.start', (params) => completed([...(params.conversation_history as Json[]), { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Here is the plan for that step.' }]))
    const held = new Map<string, () => void>()
    const asked = new Map([['two', deferred()], ['four', deferred()]])
    const stepOf = (params: Json): string => /step (\w+)/.exec(str((params.messages as Json[])[1]?.content))?.[1] ?? ''
    sidecar.respond('aux.complete', (params) => {
      const step = stepOf(params)
      const answer = { model: 'aux', text: `Title: "Rollout step ${step}"`, usage: null }
      // The refresh prompts for exchanges 2 and 4 answer only when the test releases them.
      if (step !== 'two' && step !== 'four') return answer
      return new Promise((resolve) => { held.set(step, () => { resolve(answer) }); asked.get(step)?.resolve() })
    })
    const sid = await newSession(s)
    // TAL-1840: `done` released admission, so each next message is admitted at once while the held title work runs.
    const start = async (word: string): Promise<string> => {
      const res = await post(s, '/api/chat/start', { session_id: sid, message: `plan the rollout step ${word}` })
      expect(res.status).toBe(200)
      return String((await json(res)).stream_id)
    }
    const until = async (step: string): Promise<void> => { await asked.get(step)?.promise }
    turns.deps.titleRefreshEvery = () => 2
    try {
      await s.sse(`/api/chat/stream?stream_id=${await start('one')}`, (f) => f.event === 'stream_end')
      const second = await start('two')
      await s.sse(`/api/chat/stream?stream_id=${second}`, (f) => f.event === 'done')
      await s.sse(`/api/chat/stream?stream_id=${await start('three')}`, (f) => f.event === 'stream_end')
      const fourth = await start('four')
      await s.sse(`/api/chat/stream?stream_id=${fourth}`, (f) => f.event === 'done')
      await until('two')
      held.get('two')?.()
      await until('four')
      held.get('four')?.()
      await s.sse(`/api/chat/stream?stream_id=${fourth}`, (f) => f.event === 'stream_end')
      const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
      expect(detail.title).toBe('Rollout step four')
      expect(detail.manual_title).toBe(false)
    } finally {
      for (const release of held.values()) release()
      turns.deps.titleRefreshEvery = original
      sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Greeting exchange"', usage: null }))
    }
  })

  it('cancels a running turn, persists the partial, and refuses a second concurrent start', async () => {
    const sid = await newSession(s)
    let interrupted = false
    sidecar.respond('chat.interrupt', () => { interrupted = true; return { ok: true } })
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      emit({ event: 'token', data: { text: 'partial answer' } })
      opts.signal?.addEventListener('abort', () => { resolve({ ...completed([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' }) })
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'long task' }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    let res = await post(s, '/api/chat/start', { session_id: sid, message: 'again' })
    expect(res.status).toBe(409)
    expect(await json(res)).toEqual({ error: 'session already has an active stream', active_stream_id: streamId })
    expect(await json(await s.get(`/api/chat/stream/status?stream_id=${streamId}`))).toMatchObject({ active: true, replay_available: true })
    res = await s.get(`/api/chat/cancel?stream_id=${streamId}`)
    expect(await json(res)).toEqual({ ok: true, cancelled: true, activity_phase: 'cancelled', stream_id: streamId, withdrawn_steers: [] })
    expect(interrupted).toBe(true)
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'cancel')
    expect(eventNames(frames)).toContain('cancel')
    // TAL-364: the terminal frame names the outcome only; clients show their one localized status for it.
    const cancel = frames.find((f) => f.event === 'cancel')?.data as Json
    expect(cancel).toMatchObject({ type: 'cancelled', status: 'cancelled', terminal_state: 'cancelled' })
    expect(cancel).not.toHaveProperty('message')
    expect(cancel).not.toHaveProperty('hint')
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    const messages = detail.messages as Json[]
    expect(messages[0]).toMatchObject({ role: 'user', content: 'long task', _recovered: true })
    expect(messages[1]).toMatchObject({ role: 'assistant', content: 'partial answer', _partial: true })
    expect(messages[2]).toMatchObject({ role: 'assistant', content: '', _error: true, _terminal_state: 'cancelled', _anchor_activity_scene: { terminal_state: 'cancelled', final_answer: '' } })
    expect(messages.map((m) => m._turn_id)).toEqual([streamId, streamId, streamId])
    expect(((frames.find((f) => f.event === 'cancel')?.data as Json).session as Json | undefined)?.messages).toSatisfy((rows: Json[] | undefined) => !rows || rows.every((m) => m._turn_id === streamId))
    expect(detail.active_stream_id).toBeNull()
    const after = await post(s, '/api/chat/start', { session_id: sid, message: 'after cancel' })
    expect(after.status).toBe(200)
    expect(await json(await s.get('/api/chat/cancel?stream_id=nope'))).toEqual({ ok: true, cancelled: false, stream_id: 'nope', withdrawn_steers: [] })
    // The admitted turn ends with the test, so the shared server's later tests start with no active run.
    const afterStream = String((await json(after)).stream_id)
    await s.get(`/api/chat/cancel?stream_id=${afterStream}`)
    await s.deps.turns.finished(afterStream)
  })

  it('announces every started turn on the session-list stream so an open chat elsewhere can attach (TAL-434)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'answer' }]))
    const first = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'first' }))
    await s.sse(`/api/chat/stream?stream_id=${String(first.stream_id)}`, (f) => f.event === 'done')

    const started = await subscribe(s, '/api/sessions/events', (f) => f.event === 'sessions_changed' && (f.data as Json).reason === 'turn_started')
    const second = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'second' }))
    const frames = await started.frames
    expect(frames.find((f) => (f.data as Json).reason === 'turn_started')?.data).toMatchObject({ type: 'sessions_changed', reason: 'turn_started', session_id: sid })
    await s.sse(`/api/chat/stream?stream_id=${String(second.stream_id)}`, (f) => f.event === 'done')
  })

  it('announces background work the Agent starts mid-turn while the turn still runs, and only that work (TAL-1305)', async () => {
    const sid = await newSession(s)
    const unit: Json = { delegation_id: 'call_d', origin_ui_session_id: sid, state: 'running', dispatched_at: 10, completed_at: null, updated_at: 11, goals: ['Check logs'], child_statuses: [], has_result: false, live_status: 'running' }
    const proc: Json = { process_id: 'proc_0123456789ab', session_key: sid, command: 'make watch', started_at: 12, exited: false, exited_at: null, exit_code: null, completion_reason: '', watched: false }
    let agent: Json = { delegations: [], processes: [] }
    sidecar.respond('process.background_list', () => agent as never)
    const lists = () => sidecar.calls.filter((c) => c.method === 'process.background_list' && ((c.params as Json).session_ids as string[] | undefined)?.includes(sid)).length
    const announced: string[] = []
    const publish = s.deps.events.publish.bind(s.deps.events)
    const spy = vi.spyOn(s.deps.events, 'publish').mockImplementation((reason, opts) => { if (opts?.sessionId === sid) announced.push(String(reason)); publish(reason, opts) })
    // The fake Agent runs one tool per step and holds the turn open until the test lets it go on. Frames carry the
    // sidecar's shapes: display-text args, and the tool's own result object as `raw_result`.
    const gates: (() => void)[] = []
    const gate = () => new Promise<void>((resolve) => { gates.push(resolve) })
    const go = async () => { await expect.poll(() => gates.length).toBeGreaterThan(0); gates.shift()!() }
    sidecar.respond('chat.start', async (params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'ls' }, tid: 'call_r' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'a b', raw_result: { output: 'a b', exit_code: 0, error: null }, tid: 'call_r', is_error: false } })
      await gate()
      agent = { delegations: [unit], processes: [] }
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'delegate_task', preview: null, args: { goal: 'Check logs' }, tid: 'call_d' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'delegate_task', preview: 'dispatched', raw_result: { status: 'dispatched', delegation_id: 'call_d' }, tid: 'call_d', is_error: false } })
      await gate()
      agent = { delegations: [unit], processes: [proc] }
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'make watch', background: 'True', notify: 'True' }, tid: 'call_p' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'Background process started', raw_result: { output: 'Background process started', session_id: 'proc_0123456789ab', pid: 4242, exit_code: 0, error: null, notify_on_complete: true }, tid: 'call_p', is_error: false } })
      await gate()
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'started' }])
    })
    try {
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'go' }))
      await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'tool_complete')
      // A tool that starts nothing in the background asks the Agent for nothing.
      expect(lists()).toBe(0)
      await go()
      // The delegation is announced while the turn still runs (the Agent holds it at the next step).
      await expect.poll(() => announced.filter((r) => r === 'background_task')).toHaveLength(1)
      expect(lists()).toBe(1)
      await go()
      await expect.poll(() => announced.filter((r) => r === 'background_task')).toHaveLength(2)
      expect(lists()).toBe(2)
      // Still running: the Agent waits at its last step.
      expect(gates).toHaveLength(1)
      const tasks = Object.fromEntries(((await json(await s.get(`/api/background/tasks?session_id=${sid}`))).tasks as Json[]).map((t) => [str(t.task_id), t]))
      expect(tasks.call_d).toMatchObject({ kind: 'delegation', status: 'running', pinned: true })
      expect(tasks.proc_0123456789ab).toMatchObject({ kind: 'process', status: 'running', pinned: true })
      await go()
      await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'done')
    } finally { spy.mockRestore() }
  })

  describe('naming a new chat at its auto_title_timing (TAL-3130)', () => {
    const SENT = 'Rollout plan'
    const REFINED = 'Canary rollout plan'
    let gate = deferred()
    // The title prompt carries the reply only after the turn: the on-send pass gets SENT, the post-reply pass REFINED.
    const titleFor = (params: Json): string => (str((params.messages as Json[])[1]?.content).includes('Assistant context') ? REFINED : SENT)
    const auxCalls = (): number => sidecar.calls.filter((c) => c.method === 'aux.complete').length
    const titles = (frames: SseFrame[]): unknown[] => frames.filter((f) => f.event === 'title').map((f) => (f.data as Json).title)
    const start = async (mode: string): Promise<{ sid: string; stream: string }> => {
      expect((await post(s, '/api/settings', { auto_title_timing: mode })).status).toBe(200)
      const sid = await newSession(s)
      const res = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'plan the rollout' }))
      return { sid, stream: `/api/chat/stream?stream_id=${String(res.stream_id)}&replay=1` }
    }
    beforeEach(() => {
      gate = deferred()
      sidecar.respond('chat.prompt_policy', () => ({ pre_llm_call: false }))
      // The Agent's turn answers only when the test opens the gate.
      sidecar.respond('chat.start', async (params) => { await gate.promise; return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Start with a canary.' }]) })
      sidecar.respond('aux.complete', (params) => ({ model: 'aux', text: titleFor(params), usage: null }))
    })
    afterEach(async () => {
      gate.resolve()
      sidecar.respond('chat.prompt_policy', undefined)
      sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Greeting exchange"', usage: null }))
      expect((await post(s, '/api/settings', { auto_title_timing: 'both' })).status).toBe(200)
    })

    it.each([
      ['off', [], 0, false],
      ['on_send', [SENT], 1, true],
      ['after_reply', [REFINED], 1, true],
      ['both', [SENT, REFINED], 2, true],
    ] as const)('%s streams titles %j', async (mode, expected, prompts, generated) => {
      const before = auxCalls()
      const { sid, stream } = await start(mode)
      // On send, the title reaches the live stream while the Agent's turn is still held.
      if (expected[0] === SENT) await s.sse(stream, (f) => f.event === 'title')
      gate.resolve()
      const frames = await s.sse(stream, (f) => f.event === 'stream_end')
      expect(titles(frames)).toEqual(expected)
      // The on-send title comes before `done`, the refined one after it.
      const done = eventNames(frames).indexOf('done')
      const at = (title: string): number => frames.findIndex((f) => f.event === 'title' && (f.data as Json).title === title)
      expect(expected.map((title) => at(title) > done)).toEqual(expected.map((title) => title === REFINED))
      expect(auxCalls() - before).toBe(prompts)
      const saved = await s.deps.sessionStore.get(sid)
      expect([saved.title, saved.llm_title_generated]).toEqual([expected.at(-1) ?? 'plan the rollout', generated])
    })

    it('keeps a rename made while the on-send title is generated', async () => {
      const asked = deferred()
      let answer: () => void = () => undefined
      sidecar.respond('aux.complete', (params) => titleFor(params) === REFINED ? { model: 'aux', text: REFINED, usage: null }
        : new Promise((resolve) => { answer = () => { resolve({ model: 'aux', text: SENT, usage: null }) }; asked.resolve() }))
      const { sid, stream } = await start('both')
      await asked.promise
      expect((await post(s, '/api/session/rename', { session_id: sid, title: 'My rollout' })).status).toBe(200)
      answer()
      gate.resolve()
      const frames = await s.sse(stream, (f) => f.event === 'stream_end')
      expect(titles(frames)).toEqual([])
      expect((await s.deps.sessionStore.get(sid)).title).toBe('My rollout')
    })

    it('waits for a rename that holds the chat when the on-send title arrives (TAL-3600)', async () => {
      const store = s.deps.sessionStore
      const asked = deferred()
      let answer: () => void = () => undefined
      sidecar.respond('aux.complete', () => new Promise((resolve) => { answer = () => { resolve({ model: 'aux', text: SENT, usage: null }) }; asked.resolve() }))
      const { sid, stream } = await start('on_send')
      await asked.promise
      await store.withLock(sid, async () => {
        const copy = (await store.load(sid))!
        const lock = vi.spyOn(store, 'withLock')
        onTestFinished(() => { lock.mockRestore() })
        answer()
        await vi.waitFor(async () => { expect(lock.mock.calls.length > 0 || (await store.load(sid))!.title === SENT).toBe(true) })
        Object.assign(copy, { title: 'My rollout', manual_title: true })
        await store.save(copy)
        store.sessions.set(sid, copy)
      })
      gate.resolve()
      expect(titles(await s.sse(stream, (f) => f.event === 'stream_end'))).toEqual([])
      expect((await store.load(sid))!.title).toBe('My rollout')
    })

    it('refines after an on-send title that answers only once the reply is done', async () => {
      let answer: () => void = () => undefined
      sidecar.respond('aux.complete', (params) => titleFor(params) === REFINED ? { model: 'aux', text: REFINED, usage: null }
        : new Promise((resolve) => { answer = () => { resolve({ model: 'aux', text: SENT, usage: null }) } }))
      const { sid, stream } = await start('both')
      gate.resolve()
      await s.sse(stream, (f) => f.event === 'done')
      answer()
      const frames = await s.sse(stream, (f) => f.event === 'stream_end')
      expect(titles(frames)).toEqual([SENT, REFINED])
      const saved = await s.deps.sessionStore.get(sid)
      expect([saved.title, saved.llm_title_generated]).toEqual([REFINED, true])
    })

    it('refines an on-send title on the next turn when the first turn failed', async () => {
      gate.resolve()
      sidecar.respond('chat.start', () => { throw new SidecarError('provider down', { condition: 'sidecar_error' }) })
      const { sid, stream } = await start('both')
      expect(titles(await s.sse(stream, (f) => f.event === 'apperror'))).toEqual([SENT])
      sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Start with a canary.' }]))
      const next = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'try again' }))
      const frames = await s.sse(`/api/chat/stream?stream_id=${String(next.stream_id)}&replay=1`, (f) => f.event === 'stream_end')
      expect(titles(frames)).toEqual([REFINED])
      const saved = await s.deps.sessionStore.get(sid)
      expect([saved.title, saved.llm_title_generated]).toEqual([REFINED, true])
    })

    it.each([
      ['a pre_llm_call hook can withhold it', () => ({ pre_llm_call: true })],
      ['the sidecar cannot say', () => { throw new SidecarError('no policy', { condition: 'sidecar_error' }) }],
    ] as const)('titles only after the reply when %s', async (_, policy) => {
      sidecar.respond('chat.prompt_policy', policy)
      const before = auxCalls()
      const { stream } = await start('both')
      gate.resolve()
      const frames = await s.sse(stream, (f) => f.event === 'stream_end')
      expect([auxCalls() - before, titles(frames)]).toEqual([1, [REFINED]])
    })
  })

  it('a follow-up message is admitted as soon as the turn is done, while title generation is still running', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'first answer' }]))
    let releaseTitle: (() => void) | null = null
    sidecar.respond('aux.complete', () => new Promise((resolve) => { releaseTitle = () => { resolve({ model: 'aux', text: 'Title: "Slow title"', usage: null }) } }))
    try {
      const first = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'first' }))
      await s.sse(`/api/chat/stream?stream_id=${String(first.stream_id)}`, (f) => f.event === 'done')
      // The title prompt has not answered; the next turn must not be refused with 409 meanwhile.
      const res = await post(s, '/api/chat/start', { session_id: sid, message: 'second' })
      expect(res.status).toBe(200)
      await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}`, (f) => f.event === 'done')
    } finally {
      (releaseTitle as (() => void) | null)?.()
      sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Greeting exchange"', usage: null }))
    }
  })

  it('a cancel that lands after done (title work still running) is reported as not cancelled and journals no cancel frame', async () => {
    const sid = await newSession(s)
    let releaseTitle: () => void = () => undefined
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'finished' }]))
    sidecar.respond('aux.complete', () => new Promise((resolve) => { releaseTitle = () => { resolve({ model: 'aux', text: 'Late title', usage: null }) } }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'quick' }))
    await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'done')
    // Python `cancel_stream` returned False once the worker had popped the run, before the daemon title thread.
    const cancel = await json(await s.get(`/api/chat/cancel?stream_id=${String(start.stream_id)}`))
    expect(cancel).toMatchObject({ ok: true, cancelled: false })
    releaseTitle()
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'stream_end')
    expect(frames.some((f) => f.event === 'cancel')).toBe(false)
    expect(frames.some((f) => f.event === 'title')).toBe(true)
    const status = await json(await s.get(`/api/chat/stream/status?stream_id=${String(start.stream_id)}`))
    expect(status.terminal_state).not.toBe('interrupted-by-user')
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Greeting exchange"', usage: null }))
  })

  it('a compression-exhausted turn stamps recovery state so a bare "continue" is refused with 409 (Python compression_recovery)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', () => { throw new SidecarError('compression_exhausted: context length exceeded and cannot compress further', { condition: 'sidecar_error' }) })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'huge task' }))
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'apperror')
    const err = frames.find((f) => f.event === 'apperror')?.data as Json
    expect(err.type).toBe('compression_exhausted')
    expect(err.compression_recovery).toMatchObject({ terminal_state: 'compression_exhausted', recommended_action: 'start_focused_continuation', source_session_id: sid, action_label: 'Start focused continuation' })
    expect(err.recommended_recovery_action).toBe('start_focused_continuation')
    const persisted = (await s.deps.sessionStore.get(sid))
    expect(persisted.compression_recovery).toMatchObject({ terminal_state: 'compression_exhausted' })
    expect(persisted.messages.at(-1)?._compressionRecovery).toMatchObject({ terminal_state: 'compression_exhausted' })
    for (const prompt of ['continue', 'Carry on!', '继续', 'continue please']) {
      const res = await post(s, '/api/chat/start', { session_id: sid, message: prompt })
      expect(res.status, prompt).toBe(409)
      expect((await json(res)).type).toBe('compression_recovery_required')
    }
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'narrow answer' }]))
    expect((await post(s, '/api/chat/start', { session_id: sid, message: 'continue by summarizing file X' })).status).toBe(200)
  })

  it('preserves a provider conflict through the failed turn and uses a local title for a refused auxiliary route', async () => {
    const message = 'Provider name conflict: providers.openai and providers[\'custom:openai\'] both claim "openai". Rename or remove one.'
    const sid = await newSession(s)
    sidecar.respond('chat.start', () => { throw new SidecarError(message, { condition: 'provider_name_ambiguous' }) })
    sidecar.respond('aux.complete', () => { throw new SidecarError(message, { condition: 'provider_name_ambiguous' }) })
    const { frames } = await runTurn(s, sid, 'clean up', { query: '&replay=1' })
    expect(frames.find((f) => f.event === 'apperror')?.data).toMatchObject({
      type: 'provider_name_ambiguous', message, terminal_state: 'error',
    })
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect((detail.messages as Json[]).find((m) => m._error)?.content).toContain(`**Request refused:** ${message}`)
    expect(detail.active_stream_id).toBeNull()
    // The title lifecycle owns fallback; the sidecar refusal must not become a generated title.
    const session = await s.deps.sessionStore.get(sid)
    session.messages = [{ role: 'user', content: 'clean up' }, { role: 'assistant', content: 'Cleaned the workspace' }]
    await s.deps.sessionStore.save(session)
    const title = await s.deps.turns.generateTitle(session)
    expect(title).toMatchObject({ title: 'clean', status: 'local_summary:llm_error_aux' })
  })

  it('turns sidecar failures into apperror frames and a persisted error bubble', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', () => { throw new SidecarError('No credentials found for provider openai', { condition: 'credential_missing' }) })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'broken' }))
    const streamId = String(start.stream_id)
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'apperror')
    const error = frames.find((f) => f.event === 'apperror')?.data as Json
    expect(error).toMatchObject({ type: 'auth_mismatch', session_id: sid })
    expect(String(error.message)).toContain('No credentials')
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    const messages = detail.messages as Json[]
    expect(messages[0]).toMatchObject({ role: 'user', content: 'broken', _recovered: true })
    expect(messages[1]).toMatchObject({ role: 'assistant', _error: true })
    expect(String(messages[1]?.content)).toContain('**Authentication failed:**')
    expect(messages.map((m) => m._turn_id)).toEqual([streamId, streamId])
    expect(((error.session as Json).messages as Json[]).map((m) => m._turn_id)).toEqual([streamId, streamId])
    expect(detail.active_stream_id).toBeNull()
    // A silent success (no assistant reply, no tokens) is classified as no_response.
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }], { token_sent: false, final_response: '' }))
    const start2 = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'silent' }))
    const frames2 = await s.sse(`/api/chat/stream?stream_id=${String(start2.stream_id)}&replay=1`, (f) => f.event === 'apperror')
    expect((frames2.find((f) => f.event === 'apperror')?.data as Json).type).toBe('no_response')
    // The persisted error row keeps that classification, so the settled scene says the same after a reload.
    const reloaded = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    expect(reloaded.at(-1)?._anchor_activity_scene).toMatchObject({ terminal_state: 'no_response' })
  })

  it('a CLI provider sign-in refusal shows the Agent sentence without API-key advice (TAL-3211)', async () => {
    const sid = await newSession(s)
    const sentence = "Every login in this profile's 'claude-code' credential pool is signed out or out of rotation. Sign one in again (see `hermes auth list claude-code`), then `hermes auth reset claude-code`."
    sidecar.respond('chat.start', () => { throw new SidecarError(sentence, { condition: 'cli_login_required' }) })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'hi' }))
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'apperror')
    const error = frames.find((f) => f.event === 'apperror')?.data as Json
    expect(error).toMatchObject({ type: 'cli_login_required', message: sentence, details: sentence })
    expect(error).not.toHaveProperty('hint')
    const bubble = String((((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]).find((m) => m._error)?.content)
    expect(bubble).toContain(`**Sign-in required:** ${sentence}`)
    expect(bubble).not.toMatch(/API key|restart the WebUI/)
  })

  it('refuses non-dispatchable registry commands before chat or steer reaches the Agent (TAL-1759)', async () => {
    const sid = await newSession(s)
    sidecar.respond('commands.registry', () => ({ commands: [{ name: 'agents', description: 'List agents', category: 'Session', aliases: ['agent-list'], args_hint: '', subcommands: [], cli_only: false, gateway_only: false, exec: false, prompt: null }] }))
    sidecar.respond('commands.expand_prompt', () => ({ name: null, message: null }))
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }]))
    const before = sidecar.calls.filter((c) => c.method === 'chat.start' || c.method === 'chat.steer').length
    try {
      for (const message of ['/agents list', '/AGENT-LIST', '/agents\nlist']) {
        for (const [path, body] of [
          ['/api/chat/start', { session_id: sid, message }],
          ['/api/chat/steer', { session_id: sid, text: message }],
        ] as const) {
          const response = await post(s, path, body)
          expect(response.status, `${path}: ${message}`).toBe(400)
          expect((await json(response)).error).toBe('/agents runs only in the Hermes CLI.')
        }
      }
      expect(sidecar.calls.filter((c) => c.method === 'chat.start' || c.method === 'chat.steer')).toHaveLength(before)
      expect((await s.deps.sessionStore.get(sid)).messages).toEqual([])
      const registry = sidecar.responderFor('commands.registry')!
      sidecar.respond('commands.registry', () => { throw new SidecarError('registry unavailable', { condition: 'sidecar_unavailable' }) })
      const unavailable = await post(s, '/api/chat/start', { session_id: sid, message: '/unknownword' })
      expect(unavailable.status).toBe(503)
      expect(sidecar.calls.filter((c) => c.method === 'chat.start' || c.method === 'chat.steer')).toHaveLength(before)
      sidecar.respond('commands.registry', registry)
      const owner = s.deps.sessions.owner!
      const owned = vi.spyOn(owner, 'isOwned').mockResolvedValue(true)
      const submit = vi.spyOn(owner, 'submit')
      try {
        const response = await post(s, '/api/chat/start', { session_id: sid, message: '/agents' })
        expect(response.status).toBe(400)
        expect(submit).not.toHaveBeenCalled()
      } finally { owned.mockRestore(); submit.mockRestore() }
      for (const message of ['ordinary text', '/unknownword', '/agents/notes.md summarize', '/tmp/example.js explain']) {
        const response = await post(s, '/api/chat/start', { session_id: sid, message })
        expect(response.status).toBe(200)
        const started = await json(response)
        await s.sse(`/api/chat/stream?stream_id=${String(started.stream_id)}&replay=1`, (f) => f.event === 'stream_end')
        expect((await s.deps.sessionStore.get(sid)).messages.filter((m) => m.role === 'user').at(-1)?.content).toBe(message)
      }
    } finally {
      for (const method of ['commands.registry', 'commands.expand_prompt', 'chat.start'] as const) sidecar.respond(method, undefined)
    }
  })

  it('starts a typed Agent prompt built-in with the Agent\'s expansion and refuses one it cannot expand (TAL-817)', async () => {
    const sid = await newSession(s)
    const asked: Json[] = []
    sidecar.respond('commands.expand_prompt', (params) => {
      asked.push(params)
      const name = params.command.slice(1).split(' ')[0]
      if (name === 'initiate-setup' || name === 'initiate_setup') return { name: 'initiate-setup', message: '[/initiate-setup]\n\nSETUP SKILL' }
      if (name === 'plan') return { name: 'plan', message: `[/plan — plan mode]\n\nTask to plan:\n${params.command.slice(6)}` }
      if (name === 'blueprint') return { name: 'blueprint', message: null }
      return { name: null, message: null }
    })
    const prompts: string[] = []
    const persisted: string[] = []
    const steered: string[] = []
    let release: () => void = () => undefined
    sidecar.respond('chat.steer', (params) => { steered.push(params.text); return { accepted: true, fallback: null } })
    sidecar.respond('chat.start', (params) => {
      prompts.push(str(params.user_message))
      persisted.push(str(params.persist_user_message))
      // The Agent writes `persist_user_message` as the row and what the model got as its `api_content`.
      const done = completed([{ role: 'user', content: str(params.persist_user_message), api_content: str(params.user_message) }, { role: 'assistant', content: 'ok' }])
      return prompts.length < 3 ? done : new Promise((resolve) => { release = () => { resolve(done) } })
    })
    const titles: unknown[] = []
    const turn = async (message: string, settle = true): Promise<string> => {
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message }))
      titles.push(start.title)
      if (settle) await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'stream_end')
      return String(start.stream_id)
    }
    try {
      // The model gets the Agent-built prompt, asked for by alias with the session's workspace and toolsets.
      await turn('/initiate_setup')
      expect(prompts).toEqual(['[/initiate-setup]\n\nSETUP SKILL'])
      // The transcript, its title and the Agent's stored row keep what the user typed.
      expect(persisted).toEqual(['/initiate_setup'])
      expect(titles).toEqual(['/initiate_setup'])
      expect((await s.deps.sessionStore.get(sid)).messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['/initiate_setup'])
      // TAL-1279: with the chat's session, so the Agent's pre_command observers see it.
      expect(asked[0]).toMatchObject({ command: '/initiate_setup', workspace: (await s.deps.sessionStore.get(sid)).workspace, enabled_toolsets: null, session_id: sid })
      // Other slash text is still the user's own message.
      await turn('/etc/hosts looks wrong')
      expect(prompts[1]).toBe('/etc/hosts looks wrong')
      // A prompt built-in the Agent cannot expand never reaches the model.
      const refused = await post(s, '/api/chat/start', { session_id: sid, message: '/blueprint daily digest' })
      expect(refused.status).toBe(400)
      expect((await json(refused)).error).toBe('/blueprint is not available in Talaria yet.')
      expect(prompts).toHaveLength(2)
      // Typed during a running turn, the Agent gets the expansion and the steer shows as typed.
      const streamId = await turn('task', false)
      await vi.waitFor(() => { expect(prompts).toHaveLength(3) })
      const res = await json(await post(s, '/api/chat/steer', { session_id: sid, text: '/plan ship it', steer_id: 'steer-plan' }))
      expect(res).toMatchObject({ accepted: true, steer_id: 'steer-plan' })
      expect(steered).toEqual(['[/plan — plan mode]\n\nTask to plan:\nship it'])
      expect(asked.at(-1)).toMatchObject({ command: '/plan ship it', session_id: sid })
      expect(s.deps.turns.pendingSteers(streamId).map((r) => r.text)).toEqual(['/plan ship it'])
      release()
      await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    } finally {
      release()
      for (const method of ['commands.expand_prompt', 'chat.start', 'chat.steer'] as const) sidecar.respond(method, undefined)
    }
  })

  it('steers the live agent and reports fallbacks when nothing is running', async () => {
    const sid = await newSession(s)
    expect(await json(await post(s, '/api/chat/steer', { session_id: sid, text: 'focus' }))).toEqual({ accepted: false, fallback: 'not_running', stream_id: null })
    let steered: string | null = null
    sidecar.respond('chat.steer', (params) => { steered = params.text; return { accepted: true, fallback: null } })
    let release: () => void = () => undefined
    let emitLive: ((frame: { event: 'steer_pending' | 'token'; data: { text: string } }) => void) | null = null
    const prompts: string[] = []
    sidecar.respond('chat.start', (params, emit) => {
      prompts.push(str(params.user_message))
      if (prompts.length > 1) return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'follow-up done' }])
      return new Promise((resolve) => {
        emit({ event: 'token', data: { text: 'working' } })
        emitLive = emit
        release = () => { resolve(completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'working done' }], { pending_steer: 'second' })) }
      })
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'task' }))
    await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'token')
    const res = await post(s, '/api/chat/steer', { session_id: sid, text: 'prefer tests', display_text: 'Prefer tests', steer_id: 'steer-1' })
    expect(await json(res)).toEqual({ accepted: true, fallback: null, stream_id: start.stream_id, steer_id: 'steer-1' })
    expect(steered).toBe('prefer tests')
    expect((await post(s, '/api/chat/steer', { session_id: sid, text: 'x', steer_id: 'bad id!' })).status).toBe(400)
    await post(s, '/api/chat/steer', { session_id: sid, text: 'second', steer_id: 'steer-2' })
    // Python emitted `steer_consumed` live, before the next content frame, once the Agent had applied the first steer
    // (its pending text shrank to the tail); the second steer stays pending and is reported as a leftover at `done`.
    emitLive!({ event: 'steer_pending', data: { text: 'second' } })
    emitLive!({ event: 'token', data: { text: ' more' } })
    // Released as soon as the live read returns, so a failed assertion below never leaves the turn held.
    const live = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'token' && String((f.data as Json).text) === ' more')
      .finally(() => { release() })
    const consumedIdx = live.findIndex((f) => f.event === 'steer_consumed')
    expect(consumedIdx).toBeGreaterThan(-1)
    expect(live[consumedIdx]?.data).toMatchObject({ steer_id: 'steer-1', text: 'Prefer tests', agent_text: 'prefer tests' })
    expect(live.slice(consumedIdx + 1).some((f) => f.event === 'token' && String((f.data as Json).text) === ' more')).toBe(true)
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'stream_end')
    expect(frames.filter((f) => f.event === 'steer_consumed')).toHaveLength(1)
    // TAL-424: the server, not each client, sends the steer the turn ended without taking: one follow-up turn.
    expect(frames.find((f) => f.event === 'steer_withdrawn')?.data).toEqual({ steer_id: 'steer-2', reason: 'followup', text: 'second' })
    await vi.waitFor(() => { expect(prompts).toHaveLength(2) })
    expect(prompts[1]).toBe('second')
    await vi.waitFor(async () => { expect((await s.deps.sessionStore.get(sid)).active_stream_id).toBeNull() })
    expect(prompts).toHaveLength(2)
  })

  it.each([true, false])('admits a leftover steer after workspace deletion (TAL-729, fallback available: %s)', async (recoverable) => {
    const sid = await newSession(s)
    const session = (await s.deps.sessionStore.get(sid))
    const fallback = session.workspace
    const worktree = join(fallback, 'steer-worktree')
    mkdirSync(worktree, { recursive: true })
    session.workspace = worktree
    await s.deps.sessionStore.save(session)
    const starts: Json[] = []
    let release = (): void => undefined
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    sidecar.respond('chat.start', (params, emit) => {
      starts.push(params)
      const result = completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }])
      if (starts.length > 1) return result
      return new Promise((resolve) => {
        release = () => { resolve({ ...result, pending_steer: 'follow up' }) }
        emit({ event: 'token', data: { text: 'working' } })
      })
    })
    try {
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'task' }))
      const stream = str(start.stream_id)
      await s.sse(`/api/chat/stream?stream_id=${stream}`, (f) => f.event === 'token')
      expect(starts[0]?.workspace).toBe(worktree)
      expect(await json(await post(s, '/api/chat/steer', { session_id: sid, text: 'follow up' }))).toMatchObject({ accepted: true })
      rmSync(recoverable ? worktree : fallback, { recursive: true })
      release()
      await s.deps.turns.finished(stream)
      if (recoverable) {
        await vi.waitFor(() => { expect(starts).toHaveLength(2) })
        await s.deps.turns.finished(str(starts[1]?.stream_id))
        expect(starts[1]).toMatchObject({ user_message: 'follow up', workspace: fallback })
        expect((await s.deps.sessionStore.get(sid)).workspace).toBe(fallback)
      } else {
        expect(starts).toHaveLength(1)
        // TAL-3603: refused, so its text goes back to the composer.
        const frames = await s.sse(`/api/chat/stream?stream_id=${stream}&replay=1`, (f) => f.event === 'stream_end')
        expect(frames.filter((f) => f.event === 'steer_withdrawn').map((f) => f.data)).toMatchObject([{ reason: 'stopped', text: 'follow up' }])
        expect((await s.deps.sessionStore.get(sid)).active_stream_id).toBeNull()
      }
      expect(s.logs.some((line) => line.includes(`ERROR turn ${stream} crashed`))).toBe(false)
    } finally {
      release()
      mkdirSync(fallback, { recursive: true })
    }
  })

  it.each(['completed', 'error'] as const)('gives back both untaken steers when their follow-up turn is refused (TAL-3603, run %s)', async (outcome) => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    let release: () => void = () => undefined
    let starts = 0
    sidecar.respond('chat.start', (params, emit) => {
      starts += 1
      return new Promise((resolve) => {
        const pending_steer = 'first left\nsecond left'
        const prompt = { role: 'user', content: str(params.user_message) }
        release = () => { resolve(outcome === 'error' ? completed([prompt], { status: 'error', error: 'provider failed', pending_steer }) : completed([prompt, { role: 'assistant', content: 'done' }], { pending_steer })) }
        emit({ event: 'token', data: { text: 'working' } })
      })
    })
    const streamId = str((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'task' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    await post(s, '/api/chat/steer', { session_id: sid, text: 'first left', display_text: 'First left', steer_id: 'steer-a' })
    await post(s, '/api/chat/steer', { session_id: sid, text: 'second left', steer_id: 'steer-b' })
    const refusal = vi.spyOn(s.deps.turns, 'startServerTurn')
    if (outcome === 'error') refusal.mockRejectedValue(new Error('synthetic admission failure'))
    else refusal.mockResolvedValue({ _status: 503, error: 'synthetic refusal' })
    try {
      release()
      const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === (outcome === 'error' ? 'apperror' : 'stream_end'))
      expect(refusal).toHaveBeenCalledTimes(1)
      // `stopped` is what every client answers by putting the text back in the composer that sent it.
      expect(frames.filter((f) => f.event === 'steer_withdrawn').map((f) => f.data)).toEqual([
        { steer_id: 'steer-a', reason: 'stopped', text: 'First left' },
        { steer_id: 'steer-b', reason: 'stopped', text: 'second left' },
      ])
      await s.deps.turns.finished(streamId)
      expect(starts).toBe(1)
    } finally { refusal.mockRestore() }
  })

  it('neither gives back nor sends again a steer that may have reached the turn it was forwarded to (TAL-3603)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    let release: () => void = () => undefined
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      release = () => { resolve(completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }], { pending_steer: 'left' })) }
      emit({ event: 'token', data: { text: 'working' } })
    }))
    const streamId = str((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'task' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    await post(s, '/api/chat/steer', { session_id: sid, text: 'left', steer_id: 'steer-a' })
    const start = vi.spyOn(s.deps.turns, 'startServerTurn').mockResolvedValue({ _status: 409, active_stream_id: 'another-turn' })
    const forward = vi.spyOn(s.deps.turns, 'steer').mockResolvedValue({ accepted: false, fallback: 'steer_error', outcome_unknown: true })
    try {
      release()
      const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
      expect(frames.filter((f) => f.event === 'steer_withdrawn').map((f) => f.data)).toEqual([{ steer_id: 'steer-a', reason: 'followup', text: 'left' }])
      await s.deps.turns.finished(streamId)
      expect(forward).toHaveBeenCalledTimes(1)
    } finally { start.mockRestore(); forward.mockRestore() }
  })

  it('a message sent during a background turn starts its own turn; the background turn stops without a trace (TAL-460)', async () => {
    const sid = await newSession(s)
    sidecar.respond('process.mark_consumed', () => ({ ok: true }))
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    let steered = false
    sidecar.respond('chat.steer', () => { steered = true; return { accepted: true, fallback: null } })
    const histories: Json[][] = []
    sidecar.respond('chat.start', (params, emit, opts) => {
      histories.push(params.conversation_history)
      if (!str(params.user_message).includes('Background process')) return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Here is your answer.' }])
      return new Promise((resolve) => {
        emit({ event: 'token', data: { text: 'Looking at the backup' } })
        opts.signal?.addEventListener('abort', () => { resolve({ ...completed([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' }) })
      })
    })
    await s.deps.completions.processOne({ process_id: 'proc_bg', session_id: 'proc_bg', type: 'completion', command: 'backup', exit_code: 0, output: 'ok', origin_ui_session_id: sid, consumed: false })
    const background = str((await s.deps.sessionStore.get(sid)).active_stream_id)
    expect(background).not.toBe('')
    await s.sse(`/api/chat/stream?stream_id=${background}`, (f) => f.event === 'token')
    const res = await json(await post(s, '/api/chat/steer', { session_id: sid, text: 'what about my question?', steer_id: 'steer-bg' }))
    expect(steered, 'the message never joins the background turn').toBe(false)
    expect(res).toMatchObject({ accepted: true, fallback: null, steer_id: 'steer-bg' })
    const turn = res.started_turn as Json
    expect(turn.stream_id).toBe(res.stream_id)
    expect(res.stream_id).not.toBe(background)
    await s.sse(`/api/chat/stream?stream_id=${String(res.stream_id)}&replay=1`, (f) => f.event === 'stream_end')
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    expect(messages.map((m) => [m.role, messageKind(m)])).toEqual([['user', 'background'], ['user', 'what about my question?'], ['assistant', 'Here is your answer.']])
    expect(messages.some((m) => m._error || m._partial), 'no cancelled or partial artifact').toBe(false)
    // The Agent answers the user with the background result in context.
    expect(JSON.stringify(histories.at(-1))).toContain('Background process')
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).active_turn_origin).toBeNull()
  })

  it('a message sent to a user turn still steers it, and starting during a background turn starts at once (TAL-460)', async () => {
    const sid = await newSession(s)
    sidecar.respond('process.mark_consumed', () => ({ ok: true }))
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    let release: () => void = () => undefined
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      emit({ event: 'token', data: { text: 'working' } })
      const done = () => { resolve(completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }])) }
      if (str(params.user_message).includes('Background process')) opts.signal?.addEventListener('abort', () => { resolve({ ...completed([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' }) })
      else release = done
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'task' }))
    await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'token')
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).active_turn_origin).toBe('user')
    expect(await json(await post(s, '/api/chat/steer', { session_id: sid, text: 'prefer tests', steer_id: 'steer-u' }))).toEqual({ accepted: true, fallback: null, stream_id: start.stream_id, steer_id: 'steer-u' })
    release()
    await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'stream_end')
    await s.deps.completions.processOne({ process_id: 'proc_bg2', session_id: 'proc_bg2', type: 'completion', command: 'backup', exit_code: 0, output: 'ok', origin_ui_session_id: sid, consumed: false })
    // `processOne` returns once the wakeup turn is admitted.
    const background = str((await s.deps.sessionStore.get(sid)).active_stream_id)
    expect(background).not.toBe('')
    await s.sse(`/api/chat/stream?stream_id=${background}`, (f) => f.event === 'token')
    expect(((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).active_turn_origin).toBe('background')
    expect(await json(await s.get(`/api/session/status?session_id=${sid}`))).toMatchObject({ active_turn_origin: 'background' })
    const res = await post(s, '/api/chat/start', { session_id: sid, message: 'new question' })
    expect(res.status).toBe(200)
    const next = await json(res)
    expect(next.stream_id).not.toBe(background)
    await s.sse(`/api/chat/stream?stream_id=${String(next.stream_id)}`, (f) => f.event === 'token')
    release()
    await s.sse(`/api/chat/stream?stream_id=${String(next.stream_id)}&replay=1`, (f) => f.event === 'stream_end')
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    expect(messages.some((m) => m._error || m._partial)).toBe(false)
    expect(messages.at(-2)).toMatchObject({ role: 'user', content: 'new question' })
  })

  it('persists consumed steers at their causal place, in the settled scene, and out of model history (TAL-300)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    let step: (() => void)[] = []
    let emitLive: ((frame: { event: string; data: Json }) => void) | null = null
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      emitLive = emit
      const call = (id: string) => ({ id, type: 'function', function: { name: 'read_file', arguments: '{}' } })
      step = [() => { resolve(completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: 'Reading a.', tool_calls: [call('ta')] }, { role: 'tool', tool_call_id: 'ta', content: 'A' },
        { role: 'assistant', content: 'Reading b.', tool_calls: [call('tb')] }, { role: 'tool', tool_call_id: 'tb', content: 'B' },
        { role: 'assistant', content: 'All read.' },
      ])); }]
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', args: {}, tid: 'ta' } })
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'read files' }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'tool')
    emitLive!({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', tid: 'ta', preview: 'A' } })
    await post(s, '/api/chat/steer', { session_id: sid, text: 'check b too', display_text: 'Check b too', steer_id: 'steer-a' })
    emitLive!({ event: 'steer_pending', data: { text: '' } })
    emitLive!({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', tid: 'tb', preview: 'B' } })
    await post(s, '/api/chat/steer', { session_id: sid, text: 'then stop', steer_id: 'steer-b' })
    emitLive!({ event: 'steer_pending', data: { text: '' } })
    const live = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'steer_consumed' && (f.data as Json).steer_id === 'steer-b')
    expect(live.filter((f) => f.event === 'steer_consumed').map((f) => [(f.data as Json).steer_id, (f.data as Json).after_tool_call_id])).toEqual([['steer-a', 'ta'], ['steer-b', 'tb']])
    // Saved as they enter the stream, before the turn settles: a mid-turn reload already has them.
    const midTurn = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect((midTurn.messages as Json[]).filter((m) => m._steer).map((m) => [m.content, m._turn_id, (m._steer as Json).steer_id])).toEqual([
      ['Check b too', streamId, 'steer-a'], ['then stop', streamId, 'steer-b'],
    ])
    step[0]!()
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    const done = frames.find((f) => f.event === 'done')?.data as Json
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    for (const messages of [(done.session as Json).messages as Json[], detail.messages as Json[]]) {
      expect(messages.map((m) => (m._steer ? `steer:${String((m._steer as Json).steer_id)}` : `${String(m.role)}:${String(m.content)}`))).toEqual([
        'user:read files', 'assistant:Reading a.', 'tool:A', 'steer:steer-a', 'assistant:Reading b.', 'tool:B', 'steer:steer-b', 'assistant:All read.',
      ])
      const steer = messages.find((m) => m._steer)!
      expect(steer).toMatchObject({ role: 'user', content: 'Check b too', _turn_id: streamId, _steer: { steer_id: 'steer-a', phase_duration: expect.any(Number) as unknown } })
      const scene = messages.at(-1)?._anchor_activity_scene as Json
      expect((scene.activity_rows as Json[]).map((r) => r.row_id)).toEqual(['i1:prose', 'tool:ta', 'steering:steer-a', 'i4:prose', 'tool:tb', 'steering:steer-b'].map((id) => (id.startsWith('i') ? expect.stringMatching(/:prose$/) as unknown : id)))
      expect(((scene.activity_rows as Json[])[2]?.steering as Json)).toMatchObject({ steer_id: 'steer-a', consumed: true, phase_duration: expect.any(Number) as unknown })
      expect(scene).toMatchObject({ final_answer: 'All read.', final_phase_duration: expect.any(Number) as unknown })
    }
    const stored = (await s.deps.sessionStore.get(sid))
    expect(sanitizeMessagesForApi(stored.messages).some((m) => m.content === 'Check b too' || m.content === 'then stop')).toBe(false)
    expect(stored.title).not.toContain('Check b too')
  })

  it('keeps a steer consumed before a Stop in the cancelled turn (TAL-300)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    sidecar.respond('chat.interrupt', () => ({ ok: true, pending_steer: '' }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      emit({ event: 'token', data: { text: 'partial' } })
      opts.signal?.addEventListener('abort', () => { resolve({ ...completed([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' }) })
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'long job' }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    await post(s, '/api/chat/steer', { session_id: sid, text: 'wrap up', steer_id: 'steer-c' })
    await s.get(`/api/chat/cancel?stream_id=${streamId}`)
    await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'cancel')
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    const steerIndex = messages.findIndex((m) => m._steer)
    expect(messages.slice(0, 3).map((m) => m.content)).toEqual(['long job', 'partial', 'wrap up'])
    expect(messages[steerIndex]).toMatchObject({ content: 'wrap up', _turn_id: streamId })
    const scene = messages.at(-1)?._anchor_activity_scene as Json
    expect((scene.activity_rows as Json[]).some((r) => r.role === 'steering' && (r.steering as Json).steer_id === 'steer-c')).toBe(true)
  })

  it('places a steer after the result it followed when one message made several calls (TAL-300)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    let release: () => void = () => undefined
    let emitLive: ((frame: { event: string; data: Json }) => void) | null = null
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      emitLive = emit
      const call = (id: string) => ({ id, type: 'function', function: { name: 'read_file', arguments: '{}' } })
      release = () => { resolve(completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: '', tool_calls: [call('ta'), call('tb')] }, { role: 'tool', tool_call_id: 'ta', content: 'A' }, { role: 'tool', tool_call_id: 'tb', content: 'B' },
        { role: 'assistant', content: 'Done.' },
      ])) }
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', args: {}, tid: 'ta' } })
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'read both' }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'tool')
    emitLive!({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', tid: 'ta', preview: 'A' } })
    await post(s, '/api/chat/steer', { session_id: sid, text: 'skip b', steer_id: 'steer-m' })
    emitLive!({ event: 'steer_pending', data: { text: '' } })
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'steer_consumed')
    release()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    expect(messages.map((m) => (m._steer ? 'steer' : m.role === 'tool' ? `tool:${String(m.content)}` : String(m.role)))).toEqual(['user', 'assistant', 'tool:A', 'steer', 'tool:B', 'assistant'])
  })

  it('places a steer after the Anthropic-style tool_use call it followed (TAL-300)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    let release: () => void = () => undefined
    let emitLive: ((frame: { event: string; data: Json }) => void) | null = null
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      emitLive = emit
      release = () => { resolve(completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: [{ type: 'text', text: 'Reading a.' }, { type: 'tool_use', id: 'ua', name: 'read_file', input: {} }] }, { role: 'tool', tool_use_id: 'ua', content: 'A' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'ub', name: 'read_file', input: {} }] }, { role: 'tool', tool_use_id: 'ub', content: 'B' },
        { role: 'assistant', content: 'Done.' },
      ])) }
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', args: {}, tid: 'ua' } })
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'read' }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'tool')
    emitLive!({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'read_file', tid: 'ua', preview: 'A' } })
    await post(s, '/api/chat/steer', { session_id: sid, text: 'check b', steer_id: 'steer-u' })
    emitLive!({ event: 'steer_pending', data: { text: '' } })
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'steer_consumed')
    release()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    expect(messages.map((m) => (m._steer ? 'steer' : String(m.role)))).toEqual(['user', 'assistant', 'tool', 'steer', 'assistant', 'tool', 'assistant'])
  })

  it('makes the Agent\'s own record of a delivered steer the persisted steer, not a second copy (TAL-300)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    let markStarted: () => void = () => undefined
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    let release: () => void = () => undefined
    let emitLive: ((frame: { event: string; data: Json }) => void) | null = null
    const oob = '[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]\nmention the weekday\n[/OUT-OF-BAND USER MESSAGE]'
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      emitLive = emit
      const call = (id: string) => ({ id, type: 'function', function: { name: 'terminal', arguments: '{}' } })
      release = () => { resolve(completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: '', tool_calls: [call('t1')] }, { role: 'tool', tool_call_id: 't1', content: 'Thu' },
        { role: 'user', content: oob, display_kind: 'steer' },
        { role: 'assistant', content: '', tool_calls: [call('t2')] }, { role: 'tool', tool_call_id: 't2', content: 'up' },
        { role: 'assistant', content: 'On Thursday, all good.' },
      ])) }
      emit({ event: 'token', data: { text: '' } })
      markStarted()
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'date then uptime' }))
    const streamId = String(start.stream_id)
    await started
    await post(s, '/api/chat/steer', { session_id: sid, text: 'mention the weekday', display_text: 'Mention the weekday', steer_id: 'steer-w' })
    emitLive!({ event: 'steer_pending', data: { text: '' } })
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'steer_consumed')
    release()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    expect(messages.map((m) => (m._steer ? `steer:${String((m._steer as Json).steer_id)}:${String(m.content)}` : String(m.role)))).toEqual([
      'user', 'assistant', 'tool', 'steer:steer-w:Mention the weekday', 'assistant', 'tool', 'assistant',
    ])
    const scene = messages.at(-1)?._anchor_activity_scene as Json
    expect((scene.activity_rows as Json[]).filter((r) => r.role === 'steering').map((r) => r.text)).toEqual(['Mention the weekday'])
  })

  it('sends a steer the Agent still held as one follow-up turn when the run returns an error (TAL-300, TAL-424)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    let release: () => void = () => undefined
    const prompts: string[] = []
    sidecar.respond('chat.start', (params, emit) => {
      prompts.push(str(params.user_message))
      if (prompts.length > 1) return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'follow-up done' }])
      return new Promise((resolve) => {
        emit({ event: 'token', data: { text: 'partial' } })
        release = () => { resolve(completed([{ role: 'user', content: str(params.user_message) }], { status: 'error', error: 'provider failed', pending_steer: 'not applied' })) }
      })
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'job' }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
    await post(s, '/api/chat/steer', { session_id: sid, text: 'not applied', steer_id: 'steer-held' })
    release()
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'apperror')
    expect(frames.some((f) => f.event === 'steer_consumed')).toBe(false)
    await vi.waitFor(() => { expect(prompts).toHaveLength(2) })
    expect(prompts[1]).toBe('not applied')
    await vi.waitFor(async () => { expect((await s.deps.sessionStore.get(sid)).active_stream_id).toBeNull() })
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    expect(messages.some((m) => m._steer)).toBe(false)
    expect(messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['job', 'not applied'])
  })

  it('a Stop withdraws a queued steer with its text before the single cancel row, and starts nothing (TAL-424)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    // The sidecar drains the Agent's unapplied steer text on interrupt (Python `_finalize_webui_steers`); the text ahead
    // of this run's steers is another surface's.
    sidecar.respond('chat.interrupt', () => ({ ok: true, pending_steer: 'from elsewhere\nnever applied\nalso held' }))
    let starts = 0
    let running!: () => void
    const agentRunning = new Promise<void>((resolve) => { running = resolve })
    sidecar.respond('chat.start', (params, _emit, opts) => new Promise((resolve) => {
      starts += 1
      opts.signal?.addEventListener('abort', () => { resolve({ ...completed([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' }) })
      running()
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'long task' }))
    const streamId = String(start.stream_id)
    // The steers and the Stop reach a running Agent turn; a Stop before it starts never starts it.
    await agentRunning
    expect((await json(await post(s, '/api/chat/steer', { session_id: sid, text: 'never applied', display_text: 'Never applied', steer_id: 'steer-x' }))).accepted).toBe(true)
    expect((await json(await post(s, '/api/chat/steer', { session_id: sid, text: 'also held', steer_id: 'steer-y' }))).accepted).toBe(true)
    const withdrawn = [
      { steer_id: 'steer-x', reason: 'stopped', text: 'Never applied' },
      { steer_id: 'steer-y', reason: 'stopped', text: 'also held' },
      { steer_id: null, reason: 'stopped', text: 'from elsewhere' },
    ]
    // TAL-426: the Stop's answer carries them too, for a client that stops reading the stream once it answers.
    expect(await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).toEqual({ ok: true, cancelled: true, activity_phase: 'cancelled', stream_id: streamId, withdrawn_steers: withdrawn })
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'cancel')
    const names = frames.map((f) => f.event)
    expect(names.lastIndexOf('steer_withdrawn')).toBeLessThan(names.indexOf('cancel'))
    expect(frames.filter((f) => f.event === 'steer_withdrawn').map((f) => f.data)).toEqual(withdrawn)
    expect(names).not.toContain('pending_steer_leftover')
    expect(starts).toBe(1)
    // The worker's unwind adds nothing after the terminal row: replay from the start still ends on that one cancel.
    await s.deps.turns.finished(streamId)
    const replay = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, () => false, { timeoutMs: 300 })
    expect(replay.filter((f) => f.event === 'cancel')).toHaveLength(1)
    expect(replay.filter((f) => f.event === 'steer_withdrawn')).toHaveLength(3)
    expect(starts).toBe(1)
  })

  it('keeps the Stop\'s cancel row in the journal when the worker unwinds before the Agent starts (TAL-2189)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
    sidecar.respond('chat.interrupt', () => ({ ok: true, pending_steer: 'never applied' }))
    let starts = 0
    sidecar.respond('chat.start', () => { starts += 1; return completed([]) })
    let parked!: () => void
    let releaseYolo!: () => void
    const atYolo = new Promise<void>((resolve) => { parked = resolve })
    const yolo = new Promise<void>((resolve) => { releaseYolo = resolve })
    sidecar.respond('approval.set_yolo', async () => { parked(); await yolo; return { yolo_enabled: false, released: 0 } })
    // The Stop is between its withdrawn row and its terminal row when the parked worker sees the Stop and unwinds.
    const turns = s.deps.turns as unknown as { stopFrame: (...args: unknown[]) => Promise<unknown>; teardown: (...args: unknown[]) => Promise<void> }
    let enteredTeardown!: () => void
    const tornDown = new Promise<void>((resolve) => { enteredTeardown = resolve })
    const originalTeardown = turns.teardown
    const teardownSpy = vi.spyOn(turns, 'teardown').mockImplementation(function (this: unknown, ...args) { enteredTeardown(); return originalTeardown.apply(this, args) })
    const originalStopFrame = turns.stopFrame
    let stopFrames = 0
    const stopFrameSpy = vi.spyOn(turns, 'stopFrame').mockImplementation(async function (this: unknown, ...args) {
      if (++stopFrames === 1) { releaseYolo(); await tornDown }
      return originalStopFrame.apply(this, args)
    })
    try {
      const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'long task' }))).stream_id)
      await atYolo
      expect((await json(await post(s, '/api/chat/steer', { session_id: sid, text: 'never applied', steer_id: 'steer-z' }))).accepted).toBe(true)
      expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
      const replay = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, () => false, { timeoutMs: 300 })
      const names = replay.map((f) => f.event)
      expect(names.filter((name) => name === 'steer_withdrawn')).toHaveLength(1)
      expect(names.filter((name) => name === 'cancel')).toHaveLength(1)
      expect(names.indexOf('steer_withdrawn')).toBeLessThan(names.indexOf('cancel'))
      expect(starts).toBe(0)
    } finally {
      releaseYolo()
      stopFrameSpy.mockRestore()
      teardownSpy.mockRestore()
      sidecar.respond('approval.set_yolo', undefined)
    }
  })

  describe('server-owned pending steers (TAL-424)', () => {
    const detailSteers = async (sid: string): Promise<Json[]> => (((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).pending_steers as Json[] | undefined) ?? []
    const running = async (sid: string, finish: Json[] = []) => {
      let emitLive!: (frame: { event: string; data: Json }) => void
      let release: (extra?: Partial<ChatResult>) => void = () => undefined
      sidecar.respond('chat.steer', () => ({ accepted: true, fallback: null }))
      sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
        emitLive = emit
        emit({ event: 'token', data: { text: 'working' } })
        release = (extra = {}) => { resolve(completed([{ role: 'user', content: str(params.user_message) }, ...finish, { role: 'assistant', content: 'done' }], extra)) }
      }))
      const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'task' }))).stream_id)
      await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'token')
      return { streamId, emit: (event: string, data: Json) => { emitLive({ event, data }) }, release: (extra?: Partial<ChatResult>) => { release(extra) } }
    }
    const frames = (streamId: string, until: (f: SseFrame) => boolean) => s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, until)

    it('shows a pending steer to every client in the stream and the session, until the Agent takes it', async () => {
      const sid = await newSession(s)
      const run = await running(sid)
      await post(s, '/api/chat/steer', { session_id: sid, text: 'check b', display_text: 'Check b', steer_id: 'steer-p1' })
      const pending = { steer_id: 'steer-p1', text: 'Check b', state: 'pending', actions: { edit: true, cancel: true, send_now: true } }
      expect((await frames(run.streamId, (f) => f.event === 'steer_pending')).find((f) => f.event === 'steer_pending')?.data).toMatchObject(pending)
      expect(await detailSteers(sid)).toMatchObject([pending])
      // Same shape as the shared contract example every client is tested against.
      const example = (JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { pending_steers_session: { pending_steers: Json[] } }).pending_steers_session.pending_steers[0]!
      expect(Object.keys((await detailSteers(sid))[0]!).sort()).toEqual(Object.keys(example).sort())
      run.emit('steer_pending', { text: '' })
      run.emit('token', { text: ' more' })
      await frames(run.streamId, (f) => f.event === 'steer_consumed')
      expect(await detailSteers(sid)).toEqual([])
      run.release()
      await frames(run.streamId, (f) => f.event === 'stream_end')
    })

    it('withdraws a pending steer for Edit or Cancel with its text, keeping the others in order', async () => {
      const sid = await newSession(s)
      const run = await running(sid)
      const calls: Json[] = []
      sidecar.respond('chat.steer_withdraw', (params) => { calls.push(params); return { withdrawn: true } })
      await post(s, '/api/chat/steer', { session_id: sid, text: 'first', display_text: 'First', steer_id: 'steer-w1' })
      await post(s, '/api/chat/steer', { session_id: sid, text: 'second', steer_id: 'steer-w2' })
      expect(await json(await post(s, '/api/chat/steer/withdraw', { session_id: sid, steer_id: 'steer-w1', reason: 'edit' }))).toEqual({ withdrawn: true, text: 'First' })
      expect(calls).toEqual([{ stream_id: run.streamId, pending: ['first', 'second'], index: 0 }])
      const withdrawn = (await frames(run.streamId, (f) => f.event === 'steer_withdrawn')).find((f) => f.event === 'steer_withdrawn')
      expect(withdrawn?.data).toEqual({ steer_id: 'steer-w1', reason: 'edit', text: 'First' })
      expect((await detailSteers(sid)).map((p) => p.steer_id)).toEqual(['steer-w2'])
      // Already withdrawn, or never known: never a silent success.
      expect(await json(await post(s, '/api/chat/steer/withdraw', { session_id: sid, steer_id: 'steer-w1', reason: 'cancel' }))).toEqual({ withdrawn: false })
      expect(await json(await post(s, '/api/chat/steer/withdraw', { session_id: sid, steer_id: 'nope', reason: 'cancel' }))).toEqual({ withdrawn: false })
      expect((await post(s, '/api/chat/steer/withdraw', { session_id: sid, steer_id: 'steer-w2', reason: 'later' })).status).toBe(400)
      // The remaining steer is still delivered.
      run.emit('steer_pending', { text: '' })
      run.emit('token', { text: ' more' })
      const consumed = await frames(run.streamId, (f) => f.event === 'steer_consumed')
      expect(consumed.filter((f) => f.event === 'steer_consumed').map((f) => (f.data as Json).steer_id)).toEqual(['steer-w2'])
      run.release()
      await frames(run.streamId, (f) => f.event === 'stream_end')
    })

    it('reports a steer the Agent already took as not withdrawn, and settles it as consumed', async () => {
      const sid = await newSession(s)
      const run = await running(sid)
      sidecar.respond('chat.steer_withdraw', () => ({ withdrawn: false }))
      await post(s, '/api/chat/steer', { session_id: sid, text: 'taken', steer_id: 'steer-r1' })
      expect(await json(await post(s, '/api/chat/steer/withdraw', { session_id: sid, steer_id: 'steer-r1', reason: 'cancel' }))).toEqual({ withdrawn: false })
      expect((await detailSteers(sid)).map((p) => p.steer_id)).toEqual(['steer-r1'])
      run.emit('steer_pending', { text: '' })
      run.emit('token', { text: ' more' })
      const after = await frames(run.streamId, (f) => f.event === 'steer_consumed')
      expect(after.some((f) => f.event === 'steer_withdrawn')).toBe(false)
      run.release()
      await frames(run.streamId, (f) => f.event === 'stream_end')
    })

    it('sends a pending steer now: a redirect lands it as the turn\'s own steer row, once', async () => {
      const sid = await newSession(s)
      // The Agent records a redirect as a plain user row in the turn.
      const run = await running(sid, [{ role: 'assistant', content: '' , display_kind: 'hidden' }, { role: 'user', content: 'go now', api_content: '[Context from the interrupted assistant response]\ngo now' }])
      const calls: Json[] = []
      sidecar.respond('chat.steer_now', (params) => { calls.push(params); return { redirected: true, withdrawn: true, delivery: 'redirect' } })
      await post(s, '/api/chat/steer', { session_id: sid, text: 'go now', display_text: 'Go now', steer_id: 'steer-n1' })
      expect(await json(await post(s, '/api/chat/steer/send-now', { session_id: sid, steer_id: 'steer-n1' }))).toEqual({ redirected: true, outcome: 'delivered' })
      expect(calls).toEqual([{ stream_id: run.streamId, pending: ['go now'], index: 0 }])
      expect((await frames(run.streamId, (f) => f.event === 'steer_consumed')).find((f) => f.event === 'steer_consumed')?.data).toMatchObject({ steer_id: 'steer-n1', text: 'Go now' })
      expect(await detailSteers(sid)).toEqual([])
      run.release()
      await frames(run.streamId, (f) => f.event === 'stream_end')
      const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
      const rows = messages.filter((m) => m.role === 'user' && ['go now', 'Go now'].includes(str(m.content)))
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ content: 'Go now', _steer: { steer_id: 'steer-n1' } })
    })

    it('a Send now during tools keeps the steer pending, last and sending; with nothing live it stays as it was', async () => {
      const sid = await newSession(s)
      const run = await running(sid)
      await post(s, '/api/chat/steer', { session_id: sid, text: 'one', steer_id: 'steer-t1' })
      await post(s, '/api/chat/steer', { session_id: sid, text: 'two', steer_id: 'steer-t2' })
      sidecar.respond('chat.steer_now', () => ({ redirected: false, withdrawn: true, requeued: 'kept' }))
      expect(await json(await post(s, '/api/chat/steer/send-now', { session_id: sid, steer_id: 'steer-t1' }))).toEqual({ redirected: false, outcome: 'next_step' })
      expect((await detailSteers(sid)).map((p) => [p.steer_id, p.state])).toEqual([['steer-t1', 'pending'], ['steer-t2', 'pending']])
      // The Agent's queue changed meanwhile: it went back last, and clients follow the new order.
      sidecar.respond('chat.steer_now', () => ({ redirected: false, withdrawn: true, requeued: 'last' }))
      expect(await json(await post(s, '/api/chat/steer/send-now', { session_id: sid, steer_id: 'steer-t1' }))).toEqual({ redirected: false, outcome: 'next_step' })
      expect((await detailSteers(sid)).map((p) => p.steer_id)).toEqual(['steer-t2', 'steer-t1'])
      sidecar.respond('chat.steer_now', () => ({ redirected: true, withdrawn: true, delivery: 'steer' }))
      expect(await json(await post(s, '/api/chat/steer/send-now', { session_id: sid, steer_id: 'steer-t1' }))).toEqual({ redirected: true, outcome: 'delivered' })
      expect(await detailSteers(sid)).toMatchObject([
        { steer_id: 'steer-t2', state: 'pending' },
        { steer_id: 'steer-t1', state: 'sending_now', actions: { edit: false, cancel: false, send_now: false } },
      ])
      const sending = (await frames(run.streamId, (f) => f.event === 'steer_pending' && (f.data as Json).state === 'sending_now')).findLast((f) => f.event === 'steer_pending')
      expect(sending?.data).toMatchObject({ steer_id: 'steer-t1', state: 'sending_now' })
      // An unknown id is not sent.
      expect(await json(await post(s, '/api/chat/steer/send-now', { session_id: sid, steer_id: 'nope' }))).toEqual({ redirected: false, outcome: 'taken' })
      run.release({ pending_steer: '' })
      await frames(run.streamId, (f) => f.event === 'stream_end')
    })

    it('reports Send now outcomes for absent runs, taken steers and failures (TAL-1000)', async () => {
      const sid = await newSession(s)
      const send = () => post(s, '/api/chat/steer/send-now', { session_id: sid, steer_id: 'outcome-steer' }).then(json)
      expect(await send()).toEqual({ redirected: false, outcome: 'not_running' })
      const run = await running(sid)
      await post(s, '/api/chat/steer', { session_id: sid, text: 'check', steer_id: 'outcome-steer' })
      const unavailable = vi.spyOn(s.deps.turns.deps, 'sidecar').mockReturnValue(null)
      try { expect(await send()).toEqual({ redirected: false, outcome: 'not_running' }) } finally { unavailable.mockRestore() }
      sidecar.respond('chat.steer_now', () => ({ redirected: false, withdrawn: false, reason: 'not_running' }))
      expect(await send()).toEqual({ redirected: false, outcome: 'not_running' })
      sidecar.respond('chat.steer_now', () => ({ redirected: false, withdrawn: false }))
      expect(await send()).toEqual({ redirected: false, outcome: 'taken' })
      sidecar.respond('chat.steer_now', () => { throw new Error('synthetic redirect failure') })
      expect(await send()).toEqual({ redirected: false, outcome: 'failed' })
      expect(await detailSteers(sid)).toMatchObject([{ steer_id: 'outcome-steer', state: 'pending' }])
      sidecar.respond('chat.steer_now', () => ({ redirected: true, withdrawn: true, delivery: 'steer' }))
      expect(await send()).toEqual({ redirected: true, outcome: 'delivered' })
      expect(await send()).toEqual({ redirected: false, outcome: 'taken' })
      run.release({ pending_steer: '' })
      await frames(run.streamId, (f) => f.event === 'stream_end')
    })

    it('does not misread the Agent\'s pending text while a withdraw rewrites its queue', async () => {
      const sid = await newSession(s)
      const run = await running(sid)
      await post(s, '/api/chat/steer', { session_id: sid, text: 'aa', steer_id: 'steer-d1' })
      await post(s, '/api/chat/steer', { session_id: sid, text: 'bb', steer_id: 'steer-d2' })
      // Mid-rewrite the Agent reports its queue without the steer being withdrawn: read against the old list, that
      // would wrongly mark it consumed.
      sidecar.respond('chat.steer_withdraw', () => { run.emit('steer_pending', { text: 'bb' }); run.emit('token', { text: ' x' }); return { withdrawn: true } })
      expect(await json(await post(s, '/api/chat/steer/withdraw', { session_id: sid, steer_id: 'steer-d1', reason: 'cancel' }))).toEqual({ withdrawn: true, text: 'aa' })
      expect((await detailSteers(sid)).map((p) => p.steer_id)).toEqual(['steer-d2'])
      const seen = await frames(run.streamId, (f) => f.event === 'steer_withdrawn')
      expect(seen.some((f) => f.event === 'steer_consumed')).toBe(false)
      run.release({ pending_steer: '' })
      await frames(run.streamId, (f) => f.event === 'stream_end')
    })

    it('finishes a withdraw that is in flight before the turn ends, so the steer is neither sent nor recorded', async () => {
      const sid = await newSession(s)
      const run = await running(sid)
      let reply: (v: { withdrawn: boolean }) => void = () => undefined
      let asked: () => void = () => undefined
      const inFlight = new Promise<void>((resolve) => { asked = resolve })
      sidecar.respond('chat.steer_withdraw', () => new Promise((resolve) => { reply = resolve; asked() }))
      await post(s, '/api/chat/steer', { session_id: sid, text: 'drop me', steer_id: 'steer-x1' })
      const withdraw = post(s, '/api/chat/steer/withdraw', { session_id: sid, steer_id: 'steer-x1', reason: 'cancel' })
      await inFlight
      // The Agent's queue no longer holds it when the turn ends; the server must not call that a consumed steer.
      run.release({ pending_steer: '' })
      reply({ withdrawn: true })
      expect(await json(await withdraw)).toEqual({ withdrawn: true, text: 'drop me' })
      const all = await frames(run.streamId, (f) => f.event === 'stream_end')
      expect(all.filter((f) => f.event === 'steer_consumed')).toEqual([])
      expect(all.filter((f) => f.event === 'steer_withdrawn').map((f) => (f.data as Json).reason)).toEqual(['cancel'])
      const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
      expect(messages.some((m) => m._steer)).toBe(false)
    })

  })

  it('runs background tasks and side questions in hidden sessions', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: `answer to ${str(params.user_message).split('\n').pop() ?? ''}` }]))
    let res = await post(s, '/api/background', { session_id: sid, prompt: 'summarize repo' })
    expect(res.status).toBe(200)
    const bg = await json(res)
    expect(bg.session_id).not.toBe(sid)
    await s.sse(`/api/chat/stream?stream_id=${String(bg.stream_id)}&replay=1`, (f) => f.event === 'stream_end')
    await s.deps.turns.finished(String(bg.stream_id))
    expect(await backgroundTask(s, sid, bg.task_id)).toMatchObject({ record: { kind: 'background_command', status: 'completed', title: 'summarize repo' }, result: 'answer to summarize repo' })
    expect(String(bg.task_id)).toMatch(/^[0-9a-f]{8}$/)
    // The hidden bg session file is removed once the task completes; a failed run still completes the task.
    expect(existsSync(sessionPath(s.deps.sessionStore, String(bg.session_id)))).toBe(false)
    sidecar.respond('chat.start', () => { throw new SidecarError('provider exploded', { condition: 'sidecar_error' }) })
    const failed = await json(await post(s, '/api/background', { session_id: sid, prompt: 'doomed' }))
    await s.sse(`/api/chat/stream?stream_id=${String(failed.stream_id)}&replay=1`, (f) => f.event === 'stream_end' || f.event === 'apperror')
    await s.deps.turns.finished(String(failed.stream_id))
    expect(await backgroundTask(s, sid, failed.task_id)).toMatchObject({ record: { status: 'failed', title: 'doomed' }, result: '(background task failed)' })
    // The failure cleanup runs after the error writeback, so the hidden session does not get re-saved into the sidebar.
    expect(existsSync(sessionPath(s.deps.sessionStore, String(failed.session_id)))).toBe(false)
    expect((await json(await s.get('/api/sessions'))).sessions as Json[]).not.toContainEqual(expect.objectContaining({ session_id: failed.session_id }))
    // An Agent-reported error (no throw) completes and cleans up the same way.
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }], { status: 'error', error: 'model refused', final_response: '', token_sent: false }))
    const inBand = await json(await post(s, '/api/background', { session_id: sid, prompt: 'doomed too' }))
    await s.sse(`/api/chat/stream?stream_id=${String(inBand.stream_id)}&replay=1`, (f) => f.event === 'apperror')
    await s.deps.turns.finished(String(inBand.stream_id))
    expect(await backgroundTask(s, sid, inBand.task_id)).toMatchObject({ record: { status: 'failed', title: 'doomed too' }, result: '(background task failed)' })
    expect(existsSync(sessionPath(s.deps.sessionStore, String(inBand.session_id)))).toBe(false)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: `answer to ${str(params.user_message).split('\n').pop() ?? ''}` }]))

    res = await post(s, '/api/btw', { session_id: sid, question: 'what time is it' })
    expect(res.status).toBe(200)
    const btw = await json(res)
    expect(btw.parent_session_id).toBe(sid)
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(btw.stream_id)}&replay=1`, (f) => f.event === 'done')
    expect(frames.find((f) => f.event === 'done')?.data).toMatchObject({ ephemeral: true, answer: 'answer to what time is it' })
    await s.deps.turns.finished(String(btw.stream_id))
    expect((await s.get(`/api/session?session_id=${String(btw.session_id)}`)).status).toBe(404)
    expect(await json(await post(s, '/api/bg-task-complete-ack', { session_id: sid, task_id: 't1' }))).toEqual({ ok: true, session_id: sid, task_id: 't1', noop: true })
  })

  // TAL-1841: the record write outlasts a subscriber's read, so a frame published ahead of it reads a live status.
  it.each<[string, string, Json, { arrange?: () => void; stop?: boolean }]>([
    ['a completed turn', 'stream_end', { status: 'completed', result: 'slow store answer' }, {}],
    ['a failed turn', 'apperror', { status: 'failed', result: '(background task failed)' }, { arrange: () => { sidecar.respond('chat.start', () => { throw new SidecarError('provider exploded', { condition: 'sidecar_error' }) }) } }],
    // TAL-2313: housekeeping after `done` cannot fail the completed turn.
    ['a turn whose goal judge failed', 'stream_end', { status: 'completed', result: 'slow store answer' }, { arrange: () => { vi.spyOn(s.deps.turns as unknown as { continueGoal: () => Promise<void> }, 'continueGoal').mockRejectedValueOnce(new Error('goal judge failed')) } }],
    ['a stopped turn', 'cancel', { status: 'failed', result: '(background task failed)' }, { stop: true }],
  ])('settles the /background record before %s publishes %s', async (_name, terminal, expected, { arrange, stop }) => {
    const sid = await newSession(s)
    const answer = (params: { user_message: unknown }): ChatResult => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'slow store answer' }])
    let unwind: (result: ChatResult) => void = () => undefined
    let reached: () => void = () => undefined
    const dispatched = new Promise<void>((resolve) => { reached = resolve })
    sidecar.respond('chat.start', stop ? () => new Promise<ChatResult>((resolve) => { unwind = resolve; reached() }) : answer)
    arrange?.()
    const settle = s.deps.background.settleCommand.bind(s.deps.background)
    vi.spyOn(s.deps.background, 'settleCommand').mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 150))
      await settle(...args)
    })
    try {
      const task = await json(await post(s, '/api/background', { session_id: sid, prompt: 'slow store' }))
      if (stop) {
        await dispatched
        await s.get(`/api/chat/cancel?stream_id=${String(task.stream_id)}`)
      }
      await s.sse(`/api/chat/stream?stream_id=${String(task.stream_id)}&replay=1`, (f) => f.event === terminal)
      const { record, result } = await backgroundTask(s, sid, task.task_id)
      expect({ status: record?.status, result }).toEqual(expected)
      unwind(completed([], { status: 'cancelled' }))
      await s.deps.turns.finished(String(task.stream_id))
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('still ends the completed stream and logs the error when a /background settle rejects (TAL-1841, TAL-2313)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'answer' }]))
    vi.spyOn(s.deps.background, 'settleCommand').mockRejectedValueOnce(new Error('record store down'))
    const log = vi.spyOn(s.deps.turns.deps, 'log')
    try {
      const task = await json(await post(s, '/api/background', { session_id: sid, prompt: 'doomed settle' }))
      await s.sse(`/api/chat/stream?stream_id=${String(task.stream_id)}&replay=1`, (f) => f.event === 'stream_end')
      await s.deps.turns.finished(String(task.stream_id))
      const journal = await s.deps.journal.readRunEvents(String(task.session_id), String(task.stream_id))
      expect(journal.filter((e) => e.terminal).map((e) => [e.event, e.terminal_state])).toEqual([['done', 'completed'], ['stream_end', 'completed']])
      expect(log.mock.calls.some(([line]) => line.includes('record store down'))).toBe(true)
      expect(existsSync(sessionPath(s.deps.sessionStore, String(task.session_id)))).toBe(false)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('stops only owned running background work and preserves sidecar outcomes (TAL-1172)', async () => {
    const sid = await newSession(s)
    const other = await newSession(s)
    sidecar.respond('process.background_list', (params) => ({ delegations: [], processes: [
      { process_id: 'proc_stop', session_key: String(params.session_ids[0]), command: 'make test', started_at: 12, exited: false, exited_at: null, exit_code: null, completion_reason: '', watched: false },
    ] }))
    const listed = await json(await s.get(`/api/background/tasks?session_id=${sid}`))
    expect((listed.tasks as Json[])[0]).toMatchObject({ task_id: 'proc_stop', can_stop: true })
    for (const outcome of ['stopped', 'not_running', 'not_found'] as const) {
      sidecar.respond('process.stop', (params) => {
        expect(params).toMatchObject({ session_id: sid, process_id: 'proc_stop', profile_home: s.deps.profileHome('default') })
        return { outcome }
      })
      expect(await json(await post(s, '/api/background/stop', { session_id: sid, task_id: 'proc_stop' }))).toEqual({ outcome })
    }
    const readonly = await s.deps.sessionStore.get(sid)
    readonly.read_only = true
    await s.deps.sessionStore.save(readonly)
    expect(((await json(await s.get(`/api/background/tasks?session_id=${sid}`))).tasks as Json[])[0]).toMatchObject({ can_stop: false })
    expect((await post(s, '/api/background/stop', { session_id: sid, task_id: 'proc_stop' })).status).toBe(403)
    readonly.read_only = false
    await s.deps.sessionStore.save(readonly)
    const before = sidecar.calls.filter((c) => c.method === 'process.stop').length
    expect(await json(await post(s, '/api/background/stop', { session_id: other, task_id: 'missing' }))).toEqual({ outcome: 'not_found' })
    expect(sidecar.calls.filter((c) => c.method === 'process.stop')).toHaveLength(before)
    expect((await s.deps.background.snapshot(sid, null)).tasks[0]).toMatchObject({ status: 'running' })
    sidecar.respond('process.background_list', () => ({ delegations: [], processes: [] }))
    expect((await s.deps.background.snapshot(sid, null)).tasks[0]).toMatchObject({ status: 'unknown', can_stop: false })
    sidecar.respond('process.background_list', () => { throw new SidecarError('offline', { condition: 'sidecar_unavailable' }) })
    expect((await post(s, '/api/background/stop', { session_id: sid, task_id: 'proc_stop' })).status).toBe(503)
    sidecar.respond('process.background_list', () => ({ delegations: [], processes: [] }))
  })

  it('summarizes running delegations apart from finished ones awaiting delivery (TAL-1579)', async () => {
    const sid = await newSession(s)
    const unit: Json = { delegation_id: 'd-done', origin_ui_session_id: sid, state: 'completed', dispatched_at: 10, completed_at: 20, updated_at: 20, goals: ['Check logs'], child_statuses: ['completed'], has_result: true, live_status: null }
    sidecar.respond('process.background_list', () => ({ delegations: [unit], processes: [] }) as never)
    let ledger: SidecarResult<'process.delegation_status'> = { ledger: 'available', running_count: 0, awaiting_delivery_count: 1, memory_live: false }
    sidecar.respond('process.delegation_status', (params) => { expect(params).toEqual({ profile_home: s.deps.profileHome('default'), session_id: sid }); return ledger })
    const read = async (query = ''): Promise<Json> => json(await s.get(`/api/background/tasks?session_id=${sid}${query}`))
    const summary = (fields: Json): Json => ({ availability: 'available', running_count: 0, awaiting_delivery_count: 0, memory_live: false, visible: true, refresh: false, ...fields })
    const unknown = summary({ availability: 'unknown', running_count: null, awaiting_delivery_count: null, memory_live: null })

    const pending = await read()
    expect(pending.delegation_status).toEqual(summary({ awaiting_delivery_count: 1, refresh: true }))
    ledger = { ...ledger, awaiting_delivery_count: 0 }
    const delivered = await read()
    // The same task record either way: only the summary tells a waiting completion from a delivered one.
    expect(delivered.tasks).toEqual(pending.tasks)
    expect(delivered.delegation_status).toEqual(summary({ visible: false }))
    // The Agents page narrows the list to delegations; the summary still counts the session.
    expect((await read('&kind=delegation')).delegation_status).toEqual(summary({ visible: false }))
    ledger = { ledger: 'available', running_count: 2, awaiting_delivery_count: 0, memory_live: true }
    expect((await read()).delegation_status).toEqual(summary({ running_count: 2, memory_live: true, refresh: true }))
    // A dispatch the live registry holds before its ledger row: refreshed, never added to the durable count.
    ledger = { ledger: 'available', running_count: 0, awaiting_delivery_count: 0, memory_live: true }
    expect((await read()).delegation_status).toEqual(summary({ memory_live: true, refresh: true }))

    ledger = { ledger: 'unknown', running_count: null, awaiting_delivery_count: null, memory_live: null }
    expect((await read()).delegation_status).toEqual(unknown)
    sidecar.respond('process.delegation_status', () => { throw new SidecarError('offline', { condition: 'sidecar_unavailable' }) })
    const offline = await read()
    expect(offline.delegation_status).toEqual(unknown)
    expect(offline.tasks).toEqual(pending.tasks)

    // A native-owner session: its owner does not report delivery, so the summary never reads this process's ledger or registry.
    const asked = sidecar.calls.filter((c) => c.method === 'process.delegation_status').length
    const unsupported = summary({ availability: 'unsupported', running_count: null, awaiting_delivery_count: null, memory_live: null })
    const sources = vi.spyOn(s.deps.sessions, 'stateDbSources')
    try {
      // Canonical, whether this server may use it or not.
      for (const owner of [{ source: 'tui', canonical: true as const }, { source: 'tui', canonical: true as const, reason: 'read only' }]) {
        sources.mockImplementation((ids) => Promise.resolve(new Map(ids.map((id) => [id, id === sid ? owner : 'webui']))))
        expect((await read()).delegation_status).toEqual(unsupported)
      }
      expect(sidecar.calls.filter((c) => c.method === 'process.delegation_status')).toHaveLength(asked)
      // Ownership that cannot be read (the state database read failed) is unknown, and the tasks still list.
      sources.mockResolvedValue(null)
      const lookupFailed = await read()
      expect(lookupFailed.delegation_status).toEqual(unknown)
      expect(lookupFailed.tasks).toEqual(pending.tasks)
      expect(sidecar.calls.filter((c) => c.method === 'process.delegation_status')).toHaveLength(asked)
    } finally { sources.mockRestore() }

    // No delegation record and nothing counted: nothing to show.
    const quiet = await newSession(s)
    sidecar.respond('process.background_list', () => ({ delegations: [], processes: [] }))
    sidecar.respond('process.delegation_status', () => ({ ledger: 'available', running_count: 0, awaiting_delivery_count: 0, memory_live: false }))
    expect((await json(await s.get(`/api/background/tasks?session_id=${quiet}`))).delegation_status).toEqual(summary({ visible: false }))
    // TAL-1531: nothing pinned counts zero, explicitly.
    expect((await json(await s.get(`/api/background/tasks?session_id=${quiet}`))).pinned_count).toBe(0)
    sidecar.respond('process.delegation_status', () => ({ ledger: 'unknown', running_count: null, awaiting_delivery_count: null, memory_live: null }))
    expect((await json(await s.get(`/api/background/tasks?session_id=${quiet}`))).delegation_status).toEqual({ ...unknown, visible: false })
    sidecar.respond('process.delegation_status', undefined)
    sidecar.respond('process.background_list', undefined)
  })

  it('keeps every piece of background work as one durable record that every client reads (TAL-372)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'answer to it' }]))
    const bg = await json(await post(s, '/api/background', { session_id: sid, prompt: 'summarize repo\nin detail' }))
    await s.deps.turns.finished(String(bg.stream_id))
    // The Agent's view: two concurrent delegations (one stalled), the two units of one split call, and a notified process.
    const unit = (id: string, goals: string[], extra: Json = {}): Json => ({ delegation_id: id, origin_ui_session_id: sid, state: 'running', dispatched_at: 10, completed_at: null, updated_at: 11, goals, child_statuses: [], has_result: false, live_status: 'running', ...extra })
    let agent: Json = {
      delegations: [unit('d-a', ['Check logs']), unit('d-b', ['Fix CI'], { live_status: 'stalled' }), unit('call-1-1', ['Write docs']), unit('call-1-2', ['Write tests', 'Run tests']),
        // Still `running` in the ledger, but gone from the live registry: lost in an Agent restart.
        unit('d-lost', ['Lost one'], { live_status: null })],
      processes: [{ process_id: 'proc_1', session_key: sid, command: 'make test', started_at: 12, exited: false, exited_at: null, exit_code: null, completion_reason: '', watched: false }],
    }
    sidecar.respond('process.background_list', (params) => { expect(params.session_ids).toEqual([sid]); return agent as never })
    const read = async (): Promise<Json> => json(await s.get(`/api/background/tasks?session_id=${sid}`))
    const tasks = async (): Promise<Record<string, Json>> => Object.fromEntries(((await read()).tasks as Json[]).map((t) => [str(t.task_id), t]))
    const first = await read()
    expect(first.agent_available).toBe(true)
    // TAL-373: the side panel opens on Agents while a delegation runs or needs attention; the server says so.
    expect(first.agents_working).toBe(true)
    // TAL-1531: the server counts what it pins, so no client recounts the records.
    expect(first.pinned_count).toBe(7)
    let byId = await tasks()
    expect(Object.keys(byId).sort()).toEqual([String(bg.task_id), 'call-1-1', 'call-1-2', 'd-a', 'd-b', 'd-lost', 'proc_1'].sort())
    expect(byId['d-lost']).toMatchObject({ status: 'unknown', pinned: true, dismissible: true, active: true })
    expect(byId['d-a']).toMatchObject({ status: 'running', active: true, dismissible: false })
    expect(byId[String(bg.task_id)]).toMatchObject({ kind: 'background_command', status: 'completed', title: 'summarize repo', result_available: true, pinned: true, dismissible: true, active: false })
    expect(byId['d-b']).toMatchObject({ kind: 'delegation', status: 'attention', title: 'Fix CI', pinned: true })
    expect(byId['call-1-2']).toMatchObject({ title: '2 subagents: Write tests; Run tests', agents: { total: 2, completed: 0, failed: 0, running: 2 } })
    expect(byId.proc_1).toMatchObject({ kind: 'process', status: 'running', title: 'make test', pinned: true })
    // TAL-373: the Agents page asks for delegations only; the server narrows the same records, in the same order.
    const agents = (await json(await s.get(`/api/background/tasks?session_id=${sid}&kind=delegation`))).tasks as Json[]
    expect(agents.map((t) => t.task_id)).toEqual(((await read()).tasks as Json[]).filter((t) => t.kind === 'delegation').map((t) => t.task_id))
    expect(new Set(agents.map((t) => t.kind))).toEqual(new Set(['delegation']))
    // The count covers the narrowed selection it answers with.
    expect((await json(await s.get(`/api/background/tasks?session_id=${sid}&kind=delegation`))).pinned_count).toBe(5)
    expect((await s.get(`/api/background/tasks?session_id=${sid}&kind=nope`)).status).toBe(400)

    // Reading never consumes: every later read still sees the result.
    expect((await tasks())[String(bg.task_id)]).toMatchObject({ status: 'completed', result_available: true })
    expect(await json(await s.get(`/api/background/result?session_id=${sid}&task_id=${String(bg.task_id)}`))).toEqual({ task_id: bg.task_id, text: 'answer to it' })

    // Completions settle each record once; a later report saying otherwise changes nothing. Each one wakes the session.
    const settled = settler(s)
    sidecar.respond('process.format_notification', () => ({ text: '[IMPORTANT: delegation d-a finished]\nall fine' }))
    sidecar.respond('process.claim_delivery', () => ({ claim_id: '' }))
    await s.deps.completions.processOne({ process_id: 'd-a', delegation_id: 'd-a', type: 'async_delegation', origin_ui_session_id: sid, status: 'completed', goal: 'Check logs', consumed: false })
    await s.deps.completions.processOne({ process_id: 'proc_1', session_id: 'proc_1', type: 'completion', command: 'make test', exit_code: 2, output: 'boom', origin_ui_session_id: sid, consumed: false })
    agent = { ...agent, delegations: [unit('d-a', ['Check logs'], { state: 'error', child_statuses: ['error'], has_result: true }), ...(agent.delegations as Json[]).slice(1)], processes: [] }
    byId = await tasks()
    expect(byId['d-a']).toMatchObject({ status: 'completed', result_available: true, pinned: false })
    expect(byId.proc_1).toMatchObject({ status: 'failed', exit_code: 2, result_available: true })
    expect(Object.keys(byId)).toHaveLength(7)
    // Settled work leaves the pinned count; the finished `/background` result stays until dismissed.
    expect((await read()).pinned_count).toBe(5)
    expect(str((await json(await s.get(`/api/background/result?session_id=${sid}&task_id=d-a`))).text)).toContain('all fine')

    // Dismissing is read state: the finished `/background` task leaves the tray and stays in the history.
    expect((await json(await post(s, '/api/background/dismiss', { session_id: sid, task_id: bg.task_id }))).task).toMatchObject({ status: 'completed', pinned: false, dismissible: false })
    expect((await tasks())[String(bg.task_id)]).toMatchObject({ status: 'completed', pinned: false })
    expect((await read()).pinned_count).toBe(4)

    // The Agent cannot be asked: its running work shows unknown, settled records stay as they are.
    sidecar.respond('process.background_list', () => { throw new SidecarError('agent down', { condition: 'sidecar_error' }) })
    const offline = await read()
    expect(offline.agent_available).toBe(false)
    expect(offline.agents_working).toBe(false)
    expect(Object.fromEntries((offline.tasks as Json[]).map((t) => [str(t.task_id), t.status]))).toMatchObject({ 'd-a': 'completed', 'd-b': 'unknown', 'call-1-1': 'unknown', proc_1: 'failed', [String(bg.task_id)]: 'completed' })
    // Unknown work stays active, so clients keep refreshing until the Agent answers again.
    expect((offline.tasks as Json[]).find((t) => t.task_id === 'd-b')).toMatchObject({ active: true, dismissible: true })
    expect((await s.get('/api/background/tasks?session_id=nope')).status).toBe(404)
    // Deleting the session removes its background records with it.
    const records = join(sessionDirectory(s.deps.sessionStore), '_background', `${sid}.json`)
    expect(existsSync(records)).toBe(true)
    // The wakeups the completions started end before the session is deleted; a running one refuses the delete.
    await settled()
    expect((await post(s, '/api/session/delete', { session_id: sid })).status).toBe(200)
    expect(existsSync(records)).toBe(false)
    expect((await s.deps.background.receipts(sid))).toEqual([])
  })

  it('names a persisted delegate_task call by its goals on the message and its activity row (TAL-1758)', async () => {
    const sid = await newSession(s)
    const session = await s.deps.sessionStore.get(sid)
    session.messages = [
      { role: 'user', content: 'split it up', timestamp: 100 },
      { role: 'assistant', content: '', timestamp: 101, tool_calls: [{ id: 'call_b', type: 'function', function: { name: 'delegate_task', arguments: '{"tasks":[{"goal":"Write docs"},{"goal":"Run tests"}]}' } }] },
      { role: 'tool', tool_call_id: 'call_b', timestamp: 102, content: JSON.stringify({ status: 'dispatched' }) },
    ]
    await s.deps.sessionStore.save(session)
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    const messages = detail.messages as Json[]
    const named = { kind: 'delegate', target: 'Write docs · Run tests' }
    expect((messages[1]?.tool_calls as Json[])[0]).toMatchObject(named)
    const rows = messages.flatMap((m) => ((m._anchor_activity_scene as Json | undefined)?.activity_rows as Json[] | undefined) ?? [])
    expect(rows.find((r) => (r.tool as Json | undefined)?.name === 'delegate_task')?.tool).toMatchObject(named)
  })

  it('shows the work a delegation row started on that row, updated in place (TAL-372)', async () => {
    const sid = await newSession(s)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [
      { role: 'user', content: 'split it up', timestamp: 100 },
      { role: 'assistant', content: '', timestamp: 101, tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'delegate_task', arguments: '{"tasks":[]}' } }] },
      { role: 'tool', tool_call_id: 'call_x', timestamp: 102, content: JSON.stringify({ status: 'dispatched', mode: 'background', count: 3, delegation_id: 'call-1', goals: ['Write docs', 'Write tests', 'Run tests'] }) },
      { role: 'assistant', content: 'Started three subagents.', timestamp: 103 },
    ]
    await s.deps.sessionStore.save(session)
    const unit = (id: string, goals: string[], extra: Json = {}): Json => ({ delegation_id: id, origin_ui_session_id: sid, state: 'running', dispatched_at: 101, completed_at: null, updated_at: 101, goals, child_statuses: [], has_result: false, live_status: 'running', ...extra })
    let delegations = [unit('call-1-1', ['Write docs']), unit('call-1-2', ['Write tests', 'Run tests'])]
    sidecar.respond('process.background_list', () => ({ delegations, processes: [] }) as never)
    const link = async (): Promise<unknown> => {
      await json(await s.get(`/api/background/tasks?session_id=${sid}`))
      const detail = await json(await s.get(`/api/session?session_id=${sid}`))
      const rows = ((detail.session as Json).messages as Json[]).flatMap((m) => ((m._anchor_activity_scene as Json | undefined)?.activity_rows as Json[] | undefined) ?? [])
      return (rows.find((r) => (r.tool as Json | undefined)?.name === 'delegate_task')?.tool as Json | undefined)?.background
    }
    const detail = (status: string, ...rest: Json[]) => [{ task_id: 'call-1-1', goal: 'Write docs', status }, { task_id: 'call-1-2', goal: 'Write tests', status }, { task_id: 'call-1-2', goal: 'Run tests', status }].map((a, i) => ({ ...a, ...rest[i] }))
    expect(await link()).toEqual({ task_ids: ['call-1-1', 'call-1-2'], status: 'running', agents: { total: 3, completed: 0, failed: 0, running: 3 }, agents_detail: detail('running') })
    // TAL-494: the sidecar names each unit's subagent sessions; the record links each one to its read-only transcript.
    delegations = [unit('call-1-1', ['Write docs'], { children: [{ goal: 'Write docs', session_id: 'child-docs' }] }), unit('call-1-2', ['Write tests', 'Run tests'])]
    const linked = ((await json(await s.get(`/api/background/tasks?session_id=${sid}&kind=delegation`))).tasks as Json[]).map((t) => [t.task_id, t.child_sessions])
    expect(linked).toEqual(expect.arrayContaining([['call-1-1', [{ goal: 'Write docs', session_id: 'child-docs' }]], ['call-1-2', []]]))
    // The Agent cannot be asked: the running unit's row says unknown, like the card.
    sidecar.respond('process.background_list', () => { throw new SidecarError('agent down', { condition: 'sidecar_error' }) })
    // TAL-2333: its subagents read unknown with it, never the running status their unit last reported.
    expect(await link()).toMatchObject({ status: 'unknown', agents_detail: detail('unknown') })
    sidecar.respond('process.background_list', () => ({ delegations, processes: [] }) as never)
    expect(await link()).toMatchObject({ status: 'running' })
    // An Agent restart lost one unit: the row says what the card says.
    delegations = [unit('call-1-1', ['Write docs'], { state: 'completed', child_statuses: ['completed'] }), unit('call-1-2', ['Write tests', 'Run tests'], { live_status: null })]
    expect(await link()).toMatchObject({ status: 'unknown' })
    expect(((await json(await s.get(`/api/background/tasks?session_id=${sid}`))).tasks as Json[]).find((t) => t.task_id === 'call-1-2')).toMatchObject({ status: 'unknown' })
    delegations = [unit('call-1-1', ['Write docs'], { state: 'completed', child_statuses: ['completed'] }), unit('call-1-2', ['Write tests', 'Run tests'], { state: 'completed', child_statuses: ['completed', 'error'] })]
    expect(await link()).toEqual({ task_ids: ['call-1-1', 'call-1-2'], status: 'completed', agents: { total: 3, completed: 2, failed: 1, running: 0 }, agents_detail: [
      { task_id: 'call-1-1', goal: 'Write docs', status: 'completed' }, { task_id: 'call-1-2', goal: 'Write tests', status: 'completed' }, { task_id: 'call-1-2', goal: 'Run tests', status: 'failed' },
    ] })
  })

  it('keeps a turn behind its pending session-open hook and proceeds when the hook fails', async () => {
    const entered = deferred()
    const release = deferred()
    let hookFinished = false
    sidecar.respond('chat.session_open', async () => {
      entered.resolve()
      await release.promise
      hookFinished = true
      throw new Error('synthetic plugin failure')
    })
    // The hook ends only when the turn awaits it, so a dispatch that skipped the wait reaches `chat.start` with it open.
    const wait = s.deps.sessions.waitForSessionOpen.bind(s.deps.sessions)
    const barrier = vi.spyOn(s.deps.sessions, 'waitForSessionOpen').mockImplementation((sid) => {
      const pending = wait(sid)
      return { then: (resolved: () => unknown, rejected: (error: unknown) => unknown) => { release.resolve(); return pending.then(resolved, rejected) } } as Promise<void>
    })
    const previous = sidecar.responderFor('chat.start')
    const hookFinishedAtDispatch: boolean[] = []
    sidecar.respond('chat.start', () => {
      hookFinishedAtDispatch.push(hookFinished)
      return completed([{ role: 'assistant', content: 'done' }])
    })
    let turn: Promise<SseFrame[]> | undefined
    try {
      const sid = await newSession(s)
      await entered.promise
      const admission = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'hello' }))
      expect(admission.stream_id).toBeTypeOf('string')
      turn = s.sse(`/api/chat/stream?stream_id=${String(admission.stream_id)}`, (f) => f.event === 'stream_end')
      await turn
      expect(hookFinishedAtDispatch).toEqual([true])
    } finally {
      release.resolve()
      await turn
      barrier.mockRestore()
      sidecar.respond('chat.start', previous)
      sidecar.respond('chat.session_open', undefined)
    }
  })

  it('opens local sessions on creation and once per detail stream', async () => {
    const sid = await newSession(s)
    const opens = () => sidecar.calls.filter(({ method, params }) =>
      method === 'chat.session_open' && (params as Json).session_id === sid)
    expect(opens().map(({ params }) => (params as Json).reason)).toEqual(['create'])

    const stream = await subscribe(s, `/api/session/stream?session_id=${sid}`, (f) =>
      f.event === 'session-updated')
    try {
      await vi.waitFor(() => { expect(opens()).toHaveLength(2) })
      expect((await s.get(`/api/session?session_id=${sid}`)).status).toBe(200)
      expect(opens().map(({ params }) => (params as Json).reason)).toEqual(['create', 'resume'])
    } finally {
      s.deps.channels.emit(sid, 'session-updated', {})
      await stream.frames
    }
  })

  it('serves the session-list, per-session, and prompt streams with initial frames', async () => {
    const sid = await newSession(s)
    const events = await subscribe(s, '/api/sessions/events', (f) => f.event === 'sessions_changed' && (f.data as Json).reason === 'session_rename')
    await post(s, '/api/session/rename', { session_id: sid, title: 'Renamed' })
    const frames = await events.frames
    expect(frames.some((f) => f.event === 'sessions_changed' && (f.data as Json).stream === 'sessions')).toBe(true)
    const gateway = await s.sse('/api/sessions/events?gateway=1', (f) => f.event === 'gateway_status')
    expect(gateway[0]).toMatchObject({ event: 'initial', data: { stream: 'sessions' } })
    expect(gateway[1]?.data).toMatchObject({ ok: true, watcher_running: true, scope: 'gateway_sessions', session_stream_path: '/api/session/stream' })
    const session = await s.sse(`/api/session/stream?session_id=${sid}`, (f) => f.event === 'initial')
    expect(session[0]).toMatchObject({ event: 'initial', data: { session_id: sid } })
    const approvals = await s.sse(`/api/approval/stream?session_id=${sid}`, (f) => f.event === 'initial')
    expect(approvals[0]?.data).toEqual({ pending: null, pending_count: 0, withdrawn: null })
    const clarifies = await s.sse(`/api/clarify/stream?session_id=${sid}`, (f) => f.event === 'initial')
    expect(clarifies[0]?.data).toEqual({ pending: null, pending_count: 0, withdrawn: null })
    // Python starts the pending-prompt streams with `Connection: close`; the long-lived session/chat streams do not (#3103).
    for (const path of [`/api/approval/stream?session_id=${sid}`, `/api/clarify/stream?session_id=${sid}`]) {
      const ac = new AbortController()
      const res = await s.get(path, { signal: ac.signal })
      expect(res.headers.get('connection')).toBe('close')
      ac.abort()
    }
    const perSession = await s.sse(`/api/sessions/${sid}/events`, () => false, { timeoutMs: 300 })
    expect(perSession).toEqual([])
    expect((await s.get('/api/session/stream')).status).toBe(400)
  })

  it('answers the goal route through the sidecar goals namespace', async () => {
    const sid = await newSession(s)
    sidecar.respond('goals.snapshot', () => ({ goal: null, snapshot: null }))
    sidecar.respond('goals.command', (params) => ({ ok: true, action: 'status', message: `goal for ${params.session_id}: ${params.args}`, goal: null }))
    const res = await post(s, '/api/goal', { session_id: sid, args: 'status' })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ ok: true, message: `goal for ${sid}: status` })
    expect((await post(s, '/api/goal', { session_id: sid, args: '[SILENT]' })).status).toBe(200)
    // TAL-882: a refused command answers with the Agent's reason, which clients show from `error`.
    sidecar.respond('goals.command', () => ({ ok: false, action: 'gate', error: 'invalid_command', message: '/goal gate add: no active goal', goal: null }))
    const refused = await post(s, '/api/goal', { session_id: sid, args: 'gate add true' })
    expect(refused.status).toBe(400)
    expect(await json(refused)).toMatchObject({ ok: false, error: '/goal gate add: no active goal', message: '/goal gate add: no active goal' })
    // TAL-2198: with auth off every request has owner authority, so the route authorizes the gate.
    expect(sidecar.calls.filter((c) => c.method === 'goals.command').at(-1)?.params).toMatchObject({ args: 'gate add true', authorize_gate: true })
  })

  it('sends a /goal turn budget only when goals.max_turns is configured, leaving the default to the Agent (TAL-3207)', async () => {
    const own = new FakeSidecar()
    const server = await bootTestServer({ sidecar: own })
    try {
      const sid = await newSession(server)
      own.respond('goals.snapshot', () => ({ goal: null, snapshot: null }))
      own.respond('goals.command', () => ({ ok: true, action: 'status', message: '', goal: null }))
      const budgets = async (): Promise<unknown[]> => {
        const from = own.calls.length
        expect((await post(server, '/api/goal', { session_id: sid, args: 'status' })).status).toBe(200)
        return own.calls.slice(from).filter((c) => c.method === 'goals.snapshot' || c.method === 'goals.command').map((c) => { const params = c.params as Json; return 'default_max_turns' in params ? params.default_max_turns : 'absent' })
      }
      expect(await budgets()).toEqual(['absent', 'absent'])
      own.respond('config.get', (params) => ({ path: params.config_path, exists: true, config: { goals: { max_turns: 7 } } }))
      writeFileSync(join(server.state, 'config.yaml'), 'goals:\n  max_turns: 7\n')
      server.deps.agentConfig.invalidate()
      expect(await budgets()).toEqual([7, 7])
    } finally {
      await server.close()
    }
  })

  it.each([
    { name: 'single', questions: [{ qid: 'q0', question: 'Which env?', choices: ['dev', 'prod'] }], response: ' dev ', answers: { q0: 'dev' } },
    { name: 'multi-select', questions: [{ qid: 'q0', question: 'Which envs?', choices: ['dev', 'prod'], multi_select: true }], response: '["dev", "prod"]', answers: { q0: ['dev', 'prod'] } },
    { name: 'batch', questions: [{ qid: 'q0', question: 'Env?' }, { qid: 'q1', question: 'Task?' }], response: '{"answers":{"q0":"dev","q1":"test"}}', answers: { q0: 'dev', q1: 'test' } },
  ])('validates and keys a legacy $name response for the one-shape Agent callback (TAL-775)', async ({ questions, response, answers }) => {
    const sid = await newSession(s)
    const entry = s.deps.pending.submitClarify(sid, { clarify_id: 'one-shape', questions })
    const relayed: string[] = []
    sidecar.respond('clarify.respond', (params) => { relayed.push(params.response); return { ok: true, clarify_id: 'one-shape' } })
    const res = await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: entry.clarify_id, response })
    expect(res.status).toBe(200)
    expect(relayed).toEqual([JSON.stringify({ answers })])
    expect(s.deps.pending.clarifyPending(sid).pending).toBeNull()
  })

  it.each(['raw batch answer', '{"answers":{"q0":"dev"}}', '{"answers":{"q0":"dev","q1":42}}', '{"answers":null}', '{"answers":{"q0":"dev","q1":"test","q9":"extra"}}'])('retains a one-shape prompt when a legacy reply is invalid: %s', async (response) => {
    const sid = await newSession(s)
    s.deps.pending.submitClarify(sid, { clarify_id: 'invalid-reply', questions: [{ qid: 'q0', question: 'Env?' }, { qid: 'q1', question: 'Task?' }] })
    let relayed = false
    sidecar.respond('clarify.respond', () => { relayed = true; return { ok: true } })
    expect((await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'invalid-reply', response })).status).toBe(400)
    expect(relayed).toBe(false)
    expect(s.deps.pending.clarifyPending(sid).pending?.clarify_id).toBe('invalid-reply')
  })

  it('exposes a questions-only clarify batch as ordered steps and relays keyed answers as the Agent envelope (TAL-362)', async () => {
    const sid = await newSession(s)
    const relayed: string[] = []
    let release: () => void = () => undefined
    sidecar.respond('clarify.respond', (params) => { relayed.push(params.response); release(); return { ok: true, clarify_id: String(params.clarify_id) } })
    sidecar.respond('chat.start', async (params, emit) => {
      // The Agent's batch callback frame: no top-level question, the questions already Agent-normalized.
      emit({ event: 'clarify', data: { clarify_id: 'batch-1', question: '', choices_offered: [], session_id: sid, questions: [
        { qid: 'q0', id: null, question: 'What sounds best for a quiet evening?', choices: ['A book (Recommended)', 'A movie'], choices_offered: ['A book', 'A movie'], multi_select: false },
        { qid: 'q1', id: 'snacks', question: 'Which snacks?', choices: ['Popcorn (Recommended)', 'Tea', 'Chips'], choices_offered: ['Popcorn', 'Tea', 'Chips'], multi_select: true },
      ] } })
      await new Promise<void>((resolve) => { release = resolve })
      emit({ event: 'clarify', data: { clarify_id: 'single-1', question: 'Which env?', choices_offered: ['dev', 'prod'], session_id: sid } })
      await new Promise<void>((resolve) => { release = resolve })
      emit({ event: 'clarify', data: { clarify_id: 'batch-6', question: '', choices_offered: [], session_id: sid, questions: Array.from({ length: 6 }, (_, i) => ({ qid: `q${String(i)}`, question: `Question ${String(i)}?`, choices: null, choices_offered: null, multi_select: false })) } })
      await new Promise<void>((resolve) => { release = resolve })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'plan my evening' }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'clarify')
    const initial = await s.sse(`/api/clarify/stream?session_id=${sid}`, (f) => f.event === 'initial')
    const pending = (initial[initial.length - 1]?.data as Json).pending as Json
    expect(pending.steps).toEqual([
      { qid: 'q0', question: 'What sounds best for a quiet evening?', choices: ['A book (Recommended)', 'A movie'], multi_select: false },
      { qid: 'q1', question: 'Which snacks?', choices: ['Popcorn (Recommended)', 'Tea', 'Chips'], multi_select: true },
    ])
    // Every step needs an answer and only known question ids are accepted; nothing reaches the Agent otherwise.
    expect((await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'batch-1', answers: { q0: 'A movie' } })).status).toBe(400)
    expect((await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'batch-1', answers: { q0: 'A movie', q1: ['Tea'], q9: 'x' } })).status).toBe(400)
    expect(relayed).toEqual([])
    const res = await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'batch-1', answers: { q0: 'A movie', q1: ['Popcorn (Recommended)', 'Tea'] } })
    expect(res.status).toBe(200)
    expect(JSON.parse(relayed[0] ?? '')).toEqual({ answers: { q0: 'A movie', q1: ['Popcorn (Recommended)', 'Tea'] } })

    // A single-question prompt is one step and its keyed answer reaches the Agent as plain text.
    const single = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'clarify' && (f.data as Json).clarify_id === 'single-1')
    expect((single[single.length - 1]?.data as Json).steps).toEqual([{ qid: 'q0', question: 'Which env?', choices: ['dev', 'prod'], multi_select: false }])
    expect((await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'single-1', answers: { q0: 'prod' } })).status).toBe(200)
    expect(relayed[1]).toBe('prod')

    // A batch longer than today's Agent limit stays a batch: every question is a step and the reply is the envelope.
    const six = Array.from({ length: 6 }, (_, i) => ({ qid: `q${String(i)}`, question: `Question ${String(i)}?`, choices: null, choices_offered: null, multi_select: false }))
    const long = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'clarify' && (f.data as Json).clarify_id === 'batch-6')
    expect(((long[long.length - 1]?.data as Json).steps as Json[]).map((step) => step.question)).toEqual(six.map((q) => q.question))
    expect((await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'batch-6', answers: Object.fromEntries(six.map((q) => [q.qid, 'yes'])) })).status).toBe(200)
    expect(JSON.parse(relayed[2] ?? '')).toEqual({ answers: Object.fromEntries(six.map((q) => [q.qid, 'yes'])) })
    await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end')
  })

  it('carries the queue head on clarify/approval frames, re-emits the new head on resolution, and toasts persisted memory/skills', async () => {
    const sid = await newSession(s)
    let releaseAll: () => void = () => undefined
    sidecar.respond('clarify.respond', (params) => ({ ok: true, clarify_id: String(params.clarify_id) }))
    sidecar.respond('chat.start', async (params, emit) => {
      emit({ event: 'clarify', data: { clarify_id: 'c1', question: 'First?', session_id: sid } })
      emit({ event: 'clarify', data: { clarify_id: 'c2', question: 'Second?', session_id: sid } })
      await new Promise<void>((resolve) => { releaseAll = resolve })
      // The agent wrote memory during the turn: the post-run scan toasts it.
      mkdirSync(join(s.state, 'memories'), { recursive: true })
      writeFileSync(join(s.state, 'memories', 'MEMORY.md'), '- remembered\n')
      mkdirSync(join(s.state, 'skills', 'deploy'), { recursive: true })
      writeFileSync(join(s.state, 'skills', 'deploy', 'SKILL.md'), '# deploy\n')
      emit({ event: 'token', data: { text: 'ok' } })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'ask me things' }))
    const streamId = String(start.stream_id)
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'clarify' && (f.data as Json).pending_count === 2)
    const clarifies = frames.filter((f) => f.event === 'clarify').map((f) => f.data as Json)
    // Python `_callback_head_payload_locked`: the second arrival re-sends the head (c1) with the new depth, not c2.
    expect(clarifies.map((c) => [c.clarify_id, c.pending_count])).toEqual([['c1', 1], ['c1', 2]])
    // Resolving the head promotes c2 and re-emits it as the live head.
    expect((await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'c1', response: 'a' })).status).toBe(200)
    const promoted = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:${String(frames.length)}`, (f) => f.event === 'clarify')
    expect(promoted.filter((f) => f.event === 'clarify').map((f) => f.data as Json)).toMatchObject([{ clarify_id: 'c2', pending_count: 1 }])
    // Resolving a non-head entry does not re-emit (nothing changed at the head).
    expect((await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'c2', response: 'b' })).status).toBe(200)
    releaseAll()
    const rest = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:${String(frames.length + promoted.length)}`, (f) => f.event === 'stream_end')
    expect(rest.filter((f) => f.event === 'clarify')).toEqual([])
    expect(rest.filter((f) => f.event === 'state_saved').map((f) => f.data)).toEqual([
      { session_id: sid, kind: 'memory', action: 'saved' },
      { session_id: sid, kind: 'skill', action: 'created', name: 'deploy' },
    ])
  })

  it('refuses to commit YOLO from a stale approval card while another approval is parked', async () => {
    const sid = await newSession(s)
    let release: () => void = () => undefined
    sidecar.respond('chat.start', async (params, emit) => {
      emit({ event: 'approval', data: { request_id: 'live-1', command: 'rm -rf build', session_id: sid } })
      await new Promise<void>((resolve) => { release = resolve })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'clean' }))
    await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'approval')
    const res = await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'stale-0', yolo: true })
    expect(res.status).toBe(409)
    expect(await json(res)).toEqual({ ok: false, choice: 'once', relayed: false, code: 'gateway_run_unavailable', error: expect.stringContaining('could not be relayed') as string, yolo_enabled: false })
    expect(await json(await s.get(`/api/session/yolo?session_id=${sid}`))).toEqual({ yolo_enabled: false })
    // The exact-owner relay fields are never satisfiable here either.
    const relay = await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'live-1', run_id: 'r', mirror_token: 't' })
    expect(relay.status).toBe(409)
    expect(await json(relay)).toMatchObject({ ok: false, choice: 'once', relayed: false, code: 'gateway_run_unavailable' })
    sidecar.respond('approval.respond', (params) => ({ ok: true, resolved: 1, choice: params.choice }))
    expect(await json(await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'live-1' }))).toEqual({ ok: true, choice: 'once' })
    release()
    await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&after_event_id=${String(start.stream_id)}:0`, (f) => f.event === 'stream_end')
  })

  it('a cancel that lands while the profile config loads never starts the Agent turn', async () => {
    const sid = await newSession(s)
    let starts = 0
    sidecar.respond('chat.start', (params) => { starts += 1; return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'late' }]) })
    const turns = s.deps.turns as unknown as { deps: { profileConfig: ((profile: string | null) => Promise<Record<string, unknown> | null>) | undefined } }
    const original = turns.deps.profileConfig
    let releaseConfig: () => void = () => undefined
    let loading: () => void = () => undefined
    const configLoading = new Promise<void>((resolve) => { loading = resolve })
    turns.deps.profileConfig = () => new Promise((resolve) => { releaseConfig = () => { resolve({}); }; loading() })
    try {
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'slow config' }))
      const streamId = String(start.stream_id)
      await configLoading
      expect(await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).toMatchObject({ ok: true, cancelled: true })
      releaseConfig()
      const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'cancel')
      // Exactly one terminal row: the cancel route wrote it, the worker's "before start" unwind adds no second one.
      await s.deps.turns.finished(streamId)
      const replay = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, () => false, { timeoutMs: 300 })
      expect([...frames, ...replay].filter((f) => f.event === 'cancel').map((f) => (f.data as Json).type)).toEqual(['cancelled', 'cancelled'])
      expect(starts).toBe(0)
    } finally {
      turns.deps.profileConfig = original
    }
  })

  it('an old turn finishing its title work does not clear the successor turn\'s pending prompts', async () => {
    const sid = await newSession(s)
    let releaseTitle: () => void = () => undefined
    // One gate parks every title call: the sent-message title and the refinement after the reply (TAL-3130).
    const titleGate = new Promise<void>((resolve) => { releaseTitle = resolve })
    sidecar.respond('aux.complete', async () => { await titleGate; return { model: 'aux', text: 'Titled', usage: null } })
    let releaseSecond: () => void = () => undefined
    let turn = 0
    sidecar.respond('chat.start', async (params, emit) => {
      turn += 1
      if (turn === 1) return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'first done' }])
      emit({ event: 'approval', data: { request_id: 'succ-1', command: 'deploy', session_id: sid } })
      emit({ event: 'clarify', data: { clarify_id: 'succ-c1', question: 'A?', session_id: sid } })
      emit({ event: 'clarify', data: { clarify_id: 'succ-c2', question: 'B?', session_id: sid } })
      await new Promise<void>((resolve) => { releaseSecond = resolve })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'second done' }])
    })
    const first = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'one' }))
    await s.sse(`/api/chat/stream?stream_id=${String(first.stream_id)}`, (f) => f.event === 'done')
    // Admission was released at `done`; the title prompt is still parked on the aux call. Start the successor.
    const second = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'two' }))
    expect(second.stream_id).toBeDefined()
    await s.sse(`/api/chat/stream?stream_id=${String(second.stream_id)}`, (f) => f.event === 'approval')
    releaseTitle()
    await s.sse(`/api/chat/stream?stream_id=${String(first.stream_id)}&after_event_id=${String(first.stream_id)}:0`, (f) => f.event === 'stream_end')
    // The old turn tore down after its title work, but the successor's approval is still answerable.
    expect(await json(await s.get(`/api/approval/pending?session_id=${sid}`))).toMatchObject({ pending: { approval_id: 'succ-1' }, pending_count: 1 })
    sidecar.respond('approval.respond', (params) => ({ ok: true, resolved: 1, choice: params.choice }))
    expect(await json(await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'succ-1' }))).toEqual({ ok: true, choice: 'once' })
    // ...and the successor's live emitter survived too: resolving the clarify head re-emits the next head on its stream.
    sidecar.respond('clarify.respond', (params) => ({ ok: true, clarify_id: String(params.clarify_id) }))
    const seen = await s.sse(`/api/chat/stream?stream_id=${String(second.stream_id)}&after_event_id=${String(second.stream_id)}:0`, (f) => f.event === 'clarify' && (f.data as Json).pending_count === 2)
    expect((await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'succ-c1', response: 'a' })).status).toBe(200)
    const promoted = await s.sse(`/api/chat/stream?stream_id=${String(second.stream_id)}&after_event_id=${String(second.stream_id)}:${String(seen.length)}`, (f) => f.event === 'clarify')
    expect(promoted.filter((f) => f.event === 'clarify').map((f) => f.data)).toMatchObject([{ clarify_id: 'succ-c2', pending_count: 1 }])
    expect((await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'succ-c2', response: 'b' })).status).toBe(200)
    releaseSecond()
    await s.sse(`/api/chat/stream?stream_id=${String(second.stream_id)}&after_event_id=${String(second.stream_id)}:0`, (f) => f.event === 'stream_end')
    sidecar.respond('aux.complete', () => { throw new SidecarError('no aux model', { condition: 'aux_unconfigured' }) })
  })

  it('keeps a prompt queued until the sidecar acknowledges the answer', async () => {
    const sid = await newSession(s)
    let release: () => void = () => undefined
    sidecar.respond('chat.start', async (params, emit) => {
      emit({ event: 'approval', data: { request_id: 'ack-1', command: 'rm -rf build', session_id: sid } })
      emit({ event: 'clarify', data: { clarify_id: 'ack-c1', question: 'Sure?', session_id: sid } })
      await new Promise<void>((resolve) => { release = resolve })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'clean' }))
    await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'clarify')
    // The relay fails: the card must stay answerable rather than vanish while the Agent is still blocked on it.
    sidecar.respond('approval.respond', () => { throw new SidecarError('sidecar busy', { condition: 'sidecar_unavailable' }) })
    sidecar.respond('clarify.respond', () => { throw new SidecarError('sidecar busy', { condition: 'sidecar_unavailable' }) })
    let res = await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'ack-1' })
    expect(res.status).toBe(503)
    expect(await json(res)).toMatchObject({ ok: false, choice: 'once' })
    expect((await json(await s.get(`/api/approval/pending?session_id=${sid}`))).pending_count).toBe(1)
    res = await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'ack-c1', response: 'yes' })
    expect(res.status).toBe(503)
    expect((await json(await s.get(`/api/clarify/pending?session_id=${sid}`))).pending_count).toBe(1)
    // A rejected (not thrown) approval answer keeps the mirror as well.
    sidecar.respond('approval.respond', () => ({ ok: false, resolved: 0, choice: 'once' }))
    expect(await json(await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'ack-1' }))).toEqual({ ok: false, choice: 'once' })
    expect((await json(await s.get(`/api/approval/pending?session_id=${sid}`))).pending_count).toBe(1)
    // Once the sidecar acknowledges, the prompts are removed.
    sidecar.respond('approval.respond', (params) => ({ ok: true, resolved: 1, choice: params.choice }))
    sidecar.respond('clarify.respond', (params) => ({ ok: true, clarify_id: String(params.clarify_id) }))
    expect(await json(await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'ack-1' }))).toEqual({ ok: true, choice: 'once' })
    expect((await json(await post(s, '/api/clarify/respond', { session_id: sid, clarify_id: 'ack-c1', response: 'yes' }))).ok).toBe(true)
    expect((await json(await s.get(`/api/approval/pending?session_id=${sid}`))).pending_count).toBe(0)
    expect((await json(await s.get(`/api/clarify/pending?session_id=${sid}`))).pending_count).toBe(0)
    release()
    await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&after_event_id=${String(start.stream_id)}:0`, (f) => f.event === 'stream_end')
  })

  it.each([
    ['terminal', { command: 'git push' }, { name: 'terminal', kind: 'shell', target: 'git push' }],
    ['write_file', { path: '/etc/hosts', content: '127.0.0.1 example' }, { name: 'write_file', kind: 'write', target: '/etc/hosts', args_fields: [{ key: 'path', value: '/etc/hosts', multiline: false }, { key: 'content', value: '127.0.0.1 example', multiline: false }] }],
    ['mcp__linear__create_issue', { title: 'Ship it' }, { name: 'mcp__linear__create_issue', kind: 'mcp', app: { name: 'Linear', logo_url: null }, args_fields: [{ key: 'title', value: 'Ship it', multiline: false }] }],
  ])('shows the call an approval holds as its tool row does: %s (TAL-2333)', async (name, args, tool) => {
    const sid = await newSession(s)
    let release: () => void = () => undefined
    sidecar.respond('chat.start', async (params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name, preview: null, args, tid: 'call-held' } })
      emit({ event: 'approval', data: { request_id: 'held', command: 'held call', reason: 'Protected', tool_call_id: 'call-held', session_id: sid } })
      await new Promise<void>((resolve) => { release = resolve })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'go' }))
    const streamId = String(start.stream_id)
    const asked = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'approval')
    const row = asked.find((f) => f.event === 'tool')?.data as Record<string, unknown>
    const frame = asked.find((f) => f.event === 'approval')?.data as Record<string, unknown>
    const { pending } = await json(await s.get(`/api/approval/pending?session_id=${sid}`)) as { pending: Record<string, unknown> }
    // The stream and the pending route carry the same call, with the row's own label fields.
    expect(frame.tool).toMatchObject(tool)
    expect(pending.tool).toEqual(frame.tool)
    expect(pending.tool).toMatchObject({ kind: row.kind, target: row.target, ...(row.app ? { app: row.app } : {}) })
    // A shell call shows its command, not argument rows.
    expect('args_fields' in (pending.tool as object)).toBe(name !== 'terminal')
    expect(pending.description).toBe('Protected')
    release()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end')
  })

  it('names the running call in the working status, the held one as waiting for approval, and none between calls (TAL-2337)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'token', data: { text: 'Testing. ' } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'npm test' }, tid: 'call-test' } })
      emit({ event: 'approval', data: { request_id: 'held', command: 'npm test', tool_call_id: 'call-test', session_id: sid } })
      emit({ event: 'approval_resolved', data: { approval_id: 'held' } })
      emit({ event: 'tool_complete', data: { name: 'terminal', preview: 'ok', tid: 'call-test' } })
      emit({ event: 'token', data: { text: 'Done.' } })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Testing. Done.' }])
    })
    const { start, frames } = await runTurn(s, sid, 'test')
    const running = { kind: 'shell', target: 'npm test', done: false }
    expect(frames.filter((f) => f.event === 'run_status').map((f) => (f.data as Json).status)).toEqual([
      { phase: 'working' },
      { phase: 'working', current_tool: running },
      { phase: 'working', current_tool: { ...running, outcome: { key: 'pending_approval', tone: 'attention' } } },
      { phase: 'working', current_tool: running },
      { phase: 'working' },
      null,
    ])
    // TAL-2341: with the status switch off a replay names no call.
    await post(s, '/api/settings', { status_chip_current_action: false })
    const replayed = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&after_seq=0`, (f) => f.event === 'stream_end')
    await post(s, '/api/settings', { status_chip_current_action: true })
    expect(replayed.filter((f) => f.event === 'run_status').map((f) => (f.data as Json).status)).toEqual([...Array<Json>(5).fill({ phase: 'working' }), null])
  })

  it.each([['once', 'allowed'], ['session', 'allowed'], ['always', 'allowed'], ['deny', 'denied']])('tells the turn which tool row an approval answered with %s unlocked: %s (TAL-1783)', async (choice, outcome) => {
    const sid = await newSession(s)
    let release: () => void = () => undefined
    sidecar.respond('chat.start', async (params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'git push' }, tid: 'call-push' } })
      emit({ event: 'approval', data: { request_id: 'held', command: 'git push', tool_call_id: 'call-push', session_id: sid, allow_session: true, allow_permanent: true } })
      await new Promise<void>((resolve) => { release = resolve })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'push' }))
    const streamId = String(start.stream_id)
    const asked = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'approval')
    expect(asked.find((f) => f.event === 'approval')?.data).toMatchObject({ approval_id: 'held', tool_call_id: 'call-push' })
    sidecar.respond('approval.respond', () => ({ ok: true, resolved: 1, choice }))
    expect(await json(await post(s, '/api/approval/respond', { session_id: sid, choice, approval_id: 'held' }))).toEqual({ ok: true, choice })
    const after = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:${String(asked.length)}`, (f) => f.event === 'tool_approval')
    expect(after.find((f) => f.event === 'tool_approval')?.data).toEqual({ id: 'call-push', outcome })
    release()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end')
  })

  it('reports no tool row for an approval the Agent did not tie to a call (TAL-1783)', async () => {
    const sid = await newSession(s)
    let release: () => void = () => undefined
    sidecar.respond('chat.start', async (params, emit) => {
      emit({ event: 'approval', data: { request_id: 'unlinked', command: 'git push', session_id: sid } })
      await new Promise<void>((resolve) => { release = resolve })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'push' }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'approval')
    sidecar.respond('approval.respond', () => ({ ok: true, resolved: 1, choice: 'once' }))
    await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'unlinked' })
    release()
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end')
    expect(frames.map((f) => f.event)).not.toContain('tool_approval')
  })

  it('withdraws an approval the Agent timed out and shows the one queued behind it (TAL-514)', async () => {
    const sid = await newSession(s)
    let release: () => void = () => undefined
    let emitFrame: (frame: { event: string; data: Json }) => void = () => undefined
    sidecar.respond('chat.start', async (params, emit) => {
      emitFrame = emit
      emit({ event: 'approval', data: { request_id: 'to-1', command: 'rm -rf build', session_id: sid } })
      emit({ event: 'approval', data: { request_id: 'to-2', command: 'rm -rf dist', session_id: sid } })
      await new Promise<void>((resolve) => { release = resolve })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'clean' }))
    const streamId = String(start.stream_id)
    const queued = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'approval' && (f.data as Json).pending_count === 2)
    const head = (data: Json): unknown => (data.pending as Json | null)?.approval_id ?? null
    const settled = (approvalId: string | null, count: number) => (f: SseFrame): boolean => f.event === 'approval' && head(f.data as Json) === approvalId && (f.data as Json).pending_count === count
    // The Agent's approvals.timeout expires on the head: the approval stream, GET pending, and the chat card all move on.
    const timedOut = await subscribe(s, `/api/approval/stream?session_id=${sid}`, settled('to-2', 1))
    emitFrame({ event: 'approval_resolved', data: { approval_id: 'to-1', session_id: sid, reason: 'timeout' } })
    expect((await timedOut.frames).filter((f) => f.event === 'approval').map((f) => f.data)).toMatchObject([{ pending: { approval_id: 'to-2' }, pending_count: 1 }])
    expect(await json(await s.get(`/api/approval/pending?session_id=${sid}`))).toMatchObject({ pending: { approval_id: 'to-2' }, pending_count: 1 })
    const promoted = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:${String(queued.length)}`, (f) => f.event === 'approval')
    expect(promoted.filter((f) => f.event === 'approval').map((f) => f.data)).toMatchObject([{ approval_id: 'to-2', pending_count: 1 }])
    // The second approval is answerable; the Agent's settle frame for it clears the chat card.
    const watcher = await subscribe(s, `/api/approval/stream?session_id=${sid}`, settled('to-3', 1))
    sidecar.respond('approval.respond', (params) => ({ ok: params.request_id === 'to-2', resolved: params.request_id === 'to-2' ? 1 : 0, choice: params.choice }))
    expect(await json(await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'to-2' }))).toEqual({ ok: true, choice: 'once' })
    emitFrame({ event: 'approval_resolved', data: { approval_id: 'to-2', session_id: sid, reason: 'resolved' } })
    const cleared = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:${String(queued.length + promoted.length)}`, (f) => f.event === 'approval_cleared')
    expect(cleared.filter((f) => f.event.startsWith('approval')).map((f) => [f.event, f.data])).toEqual([['approval_cleared', { session_id: sid, pending_count: 0, withdrawn: null }]])
    // An approval stream that watched the queue empty still hears the next prompt.
    emitFrame({ event: 'approval', data: { request_id: 'to-3', command: 'rm -rf out', session_id: sid } })
    expect((await watcher.frames).filter((f) => f.event === 'approval').map((f) => f.data)).toMatchObject([{ pending: null, pending_count: 0 }, { pending: { approval_id: 'to-3' }, pending_count: 1 }])
    release()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end')
  })

  it('drops approvals the Agent no longer holds when it rejects an answer (TAL-514)', async () => {
    const sid = await newSession(s)
    let release: () => void = () => undefined
    let emitFrame: (frame: { event: string; data: Json }) => void = () => undefined
    sidecar.respond('chat.start', async (params, emit) => {
      emitFrame = emit
      emit({ event: 'approval', data: { request_id: 'dead-1', command: 'rm -rf build', session_id: sid } })
      emit({ event: 'approval', data: { request_id: 'live-2', command: 'rm -rf dist', session_id: sid } })
      await new Promise<void>((resolve) => { release = resolve })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'clean' }))
    const streamId = String(start.stream_id)
    const queued = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'approval' && (f.data as Json).pending_count === 2)
    // The Agent stopped waiting on dead-1 without the server hearing; it still holds live-2. live-3 parks while the
    // snapshot is in flight, so the snapshot cannot list it and it must survive the reconcile.
    sidecar.respond('approval.respond', () => ({ ok: false, resolved: 0, choice: 'once' }))
    sidecar.respond('approval.pending', () => {
      const snapshot = { pending: [{ request_id: 'live-2', command: 'rm -rf dist' }] }
      emitFrame({ event: 'approval', data: { request_id: 'live-3', command: 'rm -rf out', session_id: sid } })
      return snapshot
    })
    expect(await json(await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'dead-1' }))).toEqual({ ok: true, choice: 'once', stale_cleared: true, pending_count: 2 })
    expect(await json(await s.get(`/api/approval/pending?session_id=${sid}`))).toMatchObject({ pending: { approval_id: 'live-2' }, pending_count: 2 })
    const promoted = await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:${String(queued.length)}`, (f) => f.event === 'approval' && (f.data as Json).approval_id === 'live-2')
    expect(promoted.filter((f) => f.event === 'approval').map((f) => f.data)).toMatchObject([{ approval_id: 'dead-1', pending_count: 3 }, { approval_id: 'live-2', pending_count: 2 }])
    // A dead card answered with YOLO reports YOLO on once it is set.
    sidecar.respond('approval.pending', () => ({ pending: [] }))
    sidecar.respond('approval.set_yolo', (params) => ({ yolo_enabled: params.enabled, released: 0 }))
    expect(await json(await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'live-2', yolo: true }))).toEqual({ ok: true, choice: 'once', stale_cleared: true, pending_count: 0, yolo_enabled: true })
    expect((await json(await s.get(`/api/approval/pending?session_id=${sid}`))).pending_count).toBe(0)
    release()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end')
  })

  it('a steer accepted as the turn completes is still reported by that turn', async () => {
    const sid = await newSession(s)
    let finishTurn: () => void = () => undefined
    let replySteer: () => void = () => undefined
    let dispatched: () => void = () => undefined
    let steered: () => void = () => undefined
    const running = new Promise<void>((resolve) => { dispatched = resolve })
    const steering = new Promise<void>((resolve) => { steered = resolve })
    sidecar.respond('chat.start', (params) => new Promise((resolve) => { finishTurn = () => { resolve(completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'done' }], { pending_steer: '' })) }; dispatched() }))
    // The steer reply is held until after the turn result: the Agent applied it, then finished, then replied.
    sidecar.respond('chat.steer', () => new Promise((resolve) => { replySteer = () => { resolve({ accepted: true, fallback: null }) }; steered() }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'go' }))
    const streamId = String(start.stream_id)
    await running
    const steer = post(s, '/api/chat/steer', { session_id: sid, text: 'late steer', steer_id: 'late-1' })
    await steering
    finishTurn()
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'stream_end')
    replySteer()
    expect((await json(await steer)).accepted).toBe(true)
    expect(frames.find((f) => f.event === 'steer_consumed')?.data).toMatchObject({ steer_id: 'late-1', text: 'late steer' })
  })

  it('YOLO toggles reach the sidecar both ways and the local flag follows its acknowledgement', async () => {
    const sid = await newSession(s)
    const pushes: boolean[] = []
    sidecar.respond('approval.set_yolo', (params) => { pushes.push(params.enabled); return { yolo_enabled: params.enabled, released: 0 } })
    expect(await json(await post(s, '/api/session/yolo', { session_id: sid, enabled: true }))).toEqual({ ok: true, yolo_enabled: true })
    expect(pushes).toEqual([true])
    // A sidecar that cannot drop its state keeps the UI honest: the flag stays on and the toggle reports 503.
    sidecar.respond('approval.set_yolo', () => { throw new SidecarError('sidecar busy', { condition: 'sidecar_unavailable' }) })
    const failed = await post(s, '/api/session/yolo', { session_id: sid, enabled: false })
    expect(failed.status).toBe(503)
    expect(await json(await s.get(`/api/session/yolo?session_id=${sid}`))).toEqual({ yolo_enabled: true })
    sidecar.respond('approval.set_yolo', (params) => { pushes.push(params.enabled); return { yolo_enabled: params.enabled, released: 0 } })
    expect(await json(await post(s, '/api/session/yolo', { session_id: sid, enabled: false }))).toEqual({ ok: true, yolo_enabled: false })
    expect(pushes).toEqual([true, false])
    // TAL-3140: a turn pushes the local flag only when the running sidecar process has not confirmed it; the toggle did.
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }]))
    await runTurn(s, sid, 'go')
    expect(pushes).toEqual([true, false])
    // A restarted sidecar (a new handshake) holds no session flags, so its first turn pushes and the next does not.
    sidecar.describe = { ...sidecar.describe! }
    await runTurn(s, sid, 'after restart')
    await runTurn(s, sid, 'again')
    expect(pushes).toEqual([true, false, false])
    // Clearing the chat ends the session in the sidecar, which drops its flag there.
    expect((await post(s, '/api/session/clear', { session_id: sid })).status).toBe(200)
    await runTurn(s, sid, 'after clear')
    expect(pushes).toEqual([true, false, false, false])
  })

  it('turning YOLO on answers the parked command and leaves a job card waiting for its own answer (TAL-3355)', async () => {
    const sid = await newSession(s)
    const jobs = [{ index: 1, name: 'Pay rent', summary: 'monthly' }, { index: 2, name: 'Water plants', summary: 'daily' }]
    sidecar.respond('approval.respond', (params) => ({ ok: true, resolved: 1, choice: params.choice }))
    sidecar.respond('approval.set_yolo', (params) => ({ yolo_enabled: params.enabled, released: 1 }))
    sidecar.respond('chat.start', async (params, emit, opts) => {
      emit({ event: 'approval', data: { request_id: 'req-jobs', kind: 'schedule', jobs, pattern_key: 'cron_create', command: '<cronjob_manage>', session_id: sid } })
      emit({ event: 'approval', data: { request_id: 'req-edit', kind: 'schedule_edit', pattern_key: 'cron_edit', command: '<cronjob_manage>', session_id: sid } })
      for (const id of ['req-command', 'req-second']) emit({ event: 'approval', data: { request_id: id, command: `rm -rf ${id}`, pattern_key: 'rm', session_id: sid } })
      await new Promise((resolve) => { opts.signal?.addEventListener('abort', resolve) })
      return { ...completed([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' as const }
    })
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'plan my week' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'approval' && (f.data as Json).pending_count === 4)
    const answers = () => sidecar.calls.filter((c) => c.method === 'approval.respond' && (c.params as Json).session_id === sid).map(({ params }) => { const { request_id, choice, include } = params as Json; return { request_id, choice, include } })
    const pending = async () => json(await s.get(`/api/approval/pending?session_id=${sid}`))

    expect(await json(await post(s, '/api/session/yolo', { session_id: sid, enabled: true }))).toEqual({ ok: true, yolo_enabled: true })
    expect(answers()).toEqual([{ request_id: 'req-command', choice: 'once' }])
    expect(await pending()).toMatchObject({ pending: { approval_id: 'req-jobs', approval_kind: 'schedule' }, pending_count: 2 })

    // With only job cards left, turning it on again answers none of them.
    expect(await json(await post(s, '/api/session/yolo', { session_id: sid, enabled: true }))).toEqual({ ok: true, yolo_enabled: true })
    expect(answers()).toHaveLength(1)
    expect((await post(s, '/api/approval/respond', { session_id: sid, choice: 'once', approval_id: 'req-jobs', include: [2] })).status).toBe(200)
    expect(await pending()).toMatchObject({ pending: { approval_id: 'req-edit', approval_kind: 'schedule_edit' }, pending_count: 1 })
    expect((await post(s, '/api/approval/respond', { session_id: sid, choice: 'deny', approval_id: 'req-edit' })).status).toBe(200)
    expect(answers().slice(1)).toEqual([{ request_id: 'req-jobs', choice: 'once', include: [2] }, { request_id: 'req-edit', choice: 'deny' }])
    await s.get(`/api/chat/cancel?stream_id=${streamId}`)
    await s.deps.turns.finished(streamId)
  })

  it('opposing YOLO toggles are serialized per session so the sidecar and the local flag agree', async () => {
    const sid = await newSession(s)
    const pushes: boolean[] = []
    const gates: (() => void)[] = []
    const mutations = [deferred(), deferred()]
    sidecar.respond('approval.set_yolo', (params) => new Promise((resolve) => { gates.push(() => { pushes.push(params.enabled); resolve({ yolo_enabled: params.enabled, released: 0 }) }); mutations[gates.length - 1]?.resolve() }))
    const turns = s.deps.turns as unknown as { withYoloLock: (...args: unknown[]) => Promise<unknown> }
    const withYoloLock = turns.withYoloLock
    const queued = deferred()
    let lockCalls = 0
    const locks = vi.spyOn(turns, 'withYoloLock').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (++lockCalls === 2) queued.resolve()
      return withYoloLock.apply(this, args)
    })
    const enable = post(s, '/api/session/yolo', { session_id: sid, enabled: true })
    await mutations[0]!.promise
    // The enable's sidecar mutation is in flight; an opposing toggle arrives now and queues on the session's lock.
    const disable = post(s, '/api/session/yolo', { session_id: sid, enabled: false })
    await queued.promise
    locks.mockRestore()
    // The disable's RPC waits for the enable's mutation + commit to settle.
    expect(gates).toHaveLength(1)
    gates[0]!()
    expect(await json(await enable)).toEqual({ ok: true, yolo_enabled: true })
    await mutations[1]!.promise
    gates[1]!()
    expect(await json(await disable)).toEqual({ ok: true, yolo_enabled: false })
    expect(pushes).toEqual([true, false])
    expect(await json(await s.get(`/api/session/yolo?session_id=${sid}`))).toEqual({ yolo_enabled: false })
    sidecar.respond('approval.set_yolo', (params) => ({ yolo_enabled: params.enabled, released: 0 }))
  })

  it('a cancel that lands while the YOLO state syncs never starts the Agent turn', async () => {
    const sid = await newSession(s)
    let starts = 0
    sidecar.respond('chat.start', (params) => { starts += 1; return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'late' }]) })
    let releaseSync: () => void = () => undefined
    let syncing: () => void = () => undefined
    const yoloSyncing = new Promise<void>((resolve) => { syncing = resolve })
    sidecar.respond('approval.set_yolo', (params) => new Promise((resolve) => { releaseSync = () => { resolve({ yolo_enabled: params.enabled, released: 0 }) }; syncing() }))
    try {
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'slow sync' }))
      const streamId = String(start.stream_id)
      await yoloSyncing
      expect(await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).toMatchObject({ ok: true, cancelled: true })
      releaseSync()
      await s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, (f) => f.event === 'cancel')
      await s.deps.turns.finished(streamId)
      expect(starts).toBe(0)
    } finally {
      sidecar.respond('approval.set_yolo', (params) => ({ yolo_enabled: params.enabled, released: 0 }))
    }
  })

  it('deleting a session removes its state.db rows through the sidecar and reports the real outcome, except for messaging sessions', async () => {
    const sid = await newSession(s)
    const deletes: string[] = []
    sidecar.respond('state_db.delete_cli_session', (params) => { deletes.push(params.session_id); return { ok: true, committed: true } })
    expect(await json(await post(s, '/api/session/delete', { session_id: sid }))).toEqual({ ok: true, state_db_cleanup_failed: false })
    expect(deletes).toEqual([sid])
    // A committed delete whose transcript file cleanup is pending is reported, not hidden behind a hardcoded false.
    const sid2 = await newSession(s)
    sidecar.respond('state_db.delete_cli_session', () => ({ ok: false, committed: true, deleted_ids: [sid2] }))
    expect(await json(await post(s, '/api/session/delete', { session_id: sid2 }))).toEqual({ ok: true, state_db_cleanup_failed: true })
    // A messaging channel's memory is never erased from the WebUI: no sidecar call, nothing reported as failed.
    const sid3 = await newSession(s)
    const tg = (await s.deps.sessionStore.get(sid3))
    tg.source_tag = 'telegram'
    await s.deps.sessionStore.save(tg)
    sidecar.respond('state_db.delete_cli_session', (params) => { deletes.push(params.session_id); return { ok: true, committed: true } })
    expect(await json(await post(s, '/api/session/delete', { session_id: sid3 }))).toEqual({ ok: true, state_db_cleanup_failed: false })
    expect(deletes).toEqual([sid])
  })

  // TAL-2673: a state.db delete that did not commit refuses like a guard does; Talaria keeps its copy for a retry.
  it.each([
    { outcome: 'an active_turn refusal', status: 409, error: 'In use by another Agent process. Try again later.', refused: 'active_turn' as const },
    { outcome: 'an uncommitted Agent delete', status: 503, error: 'The Agent could not delete this conversation. Try again.', refused: undefined },
  ])('keeps every cleanup side effect behind $outcome, including bulk delete', async ({ status, error, refused }) => {
    const persisted = async (): Promise<string> => {
      const sid = await newSession(s)
      const stored = (await s.deps.sessionStore.get(sid))
      stored.messages = [{ role: 'user', content: 'guarded' }]
      await s.deps.sessionStore.save(stored)
      return sid
    }
    const [guarded, free] = [await persisted(), await persisted()]
    const file = (sid: string): string => join(s.state, 'sessions', `${sid}.json`)
    sidecar.respond('state_db.delete_cli_session', (params) => (params.session_id === guarded ? { ok: false, committed: false, ...(refused ? { refused } : {}) } : { ok: true, committed: true, deleted_ids: [params.session_id] }))
    const before = readFileSync(file(guarded), 'utf8')
    const attachmentDir = s.deps.sessions.deps.attachmentDir(guarded)
    mkdirSync(attachmentDir, { recursive: true })
    const attachment = join(attachmentDir, 'synthetic.txt')
    writeFileSync(attachment, 'retained attachment')
    const revoke = vi.spyOn(s.deps.sessions.deps.shares, 'revoke')
    const evict = vi.spyOn(s.deps.sessions.deps.runtime, 'evictAgent')
    const terminal = vi.spyOn(s.deps.sessions.deps.runtime, 'closeTerminal')
    const journal = vi.spyOn(s.deps.journal, 'deleteSession')
    const relay = vi.spyOn(s.deps.sessions.deps, 'clearRelayCompletions')
    try {
      const res = await post(s, '/api/session/delete', { session_id: guarded })
      expect(res.status).toBe(status)
      expect(await json(res)).toEqual({ error, ...(refused ? { refused } : {}) })
      expect(existsSync(file(guarded))).toBe(true)
      expect((await s.get(`/api/session?session_id=${guarded}`)).status).toBe(200)
      expect(((await json(await s.get('/api/sessions'))).sessions as Json[]).some((row) => row.session_id === guarded)).toBe(true)

      const bulk = await json(await post(s, '/api/sessions/bulk', { action: 'delete', session_ids: [guarded, free] }))
      expect(bulk.results).toEqual([
        { session_id: guarded, ok: false, status, error, ...(refused ? { refused } : {}) },
        { session_id: free, ok: true, state_db_cleanup_failed: false },
      ])
      expect([existsSync(file(guarded)), existsSync(file(free))]).toEqual([true, false])
      expect(readFileSync(file(guarded), 'utf8')).toBe(before)
      expect(readFileSync(attachment, 'utf8')).toBe('retained attachment')
      expect(revoke.mock.calls.every(([session]) => session.session_id !== guarded)).toBe(true)
      for (const spy of [evict, terminal, journal, relay]) expect(spy.mock.calls.every(([sid]) => sid !== guarded)).toBe(true)
    } finally {
      for (const spy of [revoke, evict, terminal, journal, relay]) spy.mockRestore()
      sidecar.respond('state_db.delete_cli_session', (params) => ({ ok: true, committed: true, deleted_ids: [params.session_id] }))
    }
  })

  it('a delegated subagent child is view-only: no goal, side question, or turn can run on it', async () => {
    const sid = await newSession(s)
    const child = (await s.deps.sessionStore.get(sid))
    child.source_tag = 'subagent'
    child.messages = [{ role: 'user', content: 'delegated work' }, { role: 'assistant', content: 'done by the child' }]
    await s.deps.sessionStore.save(child)
    let starts = 0
    sidecar.respond('chat.start', (params) => { starts += 1; return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'nope' }]) })
    let res = await post(s, '/api/goal', { session_id: sid, args: 'set finish the migration' })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Subagent sessions are view-only and cannot run /goal from WebUI')
    res = await post(s, '/api/btw', { session_id: sid, question: 'what did you do?' })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Subagent sessions are view-only and cannot be used for /btw from WebUI')
    // Python `_get_or_materialize_session` refused the child with PermissionError, which chat start answered as 403.
    res = await post(s, '/api/chat/start', { session_id: sid, message: 'keep going' })
    expect(res.status).toBe(403)
    expect((await json(res)).error).toBe('Read-only imported sessions cannot be continued from WebUI')
    res = await post(s, '/api/background', { session_id: sid, prompt: 'summarize' })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Subagent sessions are view-only and cannot run background tasks from WebUI')
    expect((await s.deps.sessionStore.get(sid)).messages).toHaveLength(2)
    let auxCalls = 0
    sidecar.respond('aux.complete', () => { auxCalls += 1; return { model: 'aux', text: 'Nope', usage: null } })
    res = await post(s, '/api/session/title/regenerate', { session_id: sid })
    expect(res.status).toBe(403)
    expect(auxCalls).toBe(0)
    sidecar.respond('aux.complete', () => { throw new SidecarError('no aux model', { condition: 'aux_unconfigured' }) })
    expect(starts).toBe(0)
  })

  it('a background task whose admission is refused leaves no tracked task or hidden session behind', async () => {
    const sid = await newSession(s)
    const turns = s.deps.turns as unknown as { deps: { profileDeleting: ((profile: string | null) => boolean) | undefined } }
    const original = turns.deps.profileDeleting
    turns.deps.profileDeleting = () => true
    try {
      const res = await post(s, '/api/background', { session_id: sid, prompt: 'doomed by deletion' })
      expect(res.status).toBe(409)
      expect(String((await json(res)).error)).toContain('being deleted')
    } finally {
      turns.deps.profileDeleting = original
    }
    expect((await json(await s.get(`/api/background/tasks?session_id=${sid}&kind=background_command`))).tasks).toEqual([])
    const leftover = (await filterAsync([...(await s.deps.sessionStore.backend.ids())], async (id) => { try { return str((await s.deps.sessionStore.get(id, { metadataOnly: true })).title).startsWith('bg: doomed') } catch { return false } }))
    expect(leftover).toEqual([])
  })

  it('a cancelled background task settles as failed and leaves no hidden session behind', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      emit({ event: 'token', data: { text: 'working' } })
      opts.signal?.addEventListener('abort', () => { resolve({ ...completed([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' }) })
    }))
    const bg = await json(await post(s, '/api/background', { session_id: sid, prompt: 'stop me' }))
    await s.sse(`/api/chat/stream?stream_id=${String(bg.stream_id)}`, (f) => f.event === 'token')
    expect(await json(await s.get(`/api/chat/cancel?stream_id=${String(bg.stream_id)}`))).toMatchObject({ cancelled: true })
    await s.deps.turns.finished(String(bg.stream_id))
    expect(await backgroundTask(s, sid, bg.task_id)).toMatchObject({ record: { status: 'failed', title: 'stop me' }, result: '(background task failed)' })
    expect(existsSync(sessionPath(s.deps.sessionStore, String(bg.session_id)))).toBe(false)
  })

  it('the next model history includes the Agent state.db turns appended after the WebUI transcript', async () => {
    const sid = await newSession(s)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'from web', timestamp: 5000 }, { role: 'assistant', content: 'web reply', timestamp: 5001 }]
    session.context_messages = [{ role: 'user', content: 'from web', timestamp: 5000 }, { role: 'assistant', content: 'web reply', timestamp: 5001 }]
    await s.deps.sessionStore.save(session)
    // A CLI continuation of the same session landed in the profile's state.db.
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, title TEXT, model TEXT, parent_session_id TEXT, ended_at REAL, end_reason TEXT, model_config TEXT, user_id TEXT, chat_id TEXT); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, tool_calls TEXT, tool_call_id TEXT, tool_name TEXT, reasoning TEXT)")
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', 5000)
    for (const [role, content, ts] of [['user', 'from web', 5000], ['assistant', 'web reply', 5001], ['user', 'asked in the CLI', 5100], ['assistant', 'answered in the CLI', 5101]] as [string, string, number][]) db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, role, content, ts)
    db.close()
    let history: { role: string; content: string }[] = []
    sidecar.respond('chat.start', (params) => { history = params.conversation_history as { role: string; content: string }[]; return completed([...history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }]) })
    await runTurn(s, sid, 'and now?')
    expect(history.map((m) => m.content)).toEqual(['from web', 'web reply', 'asked in the CLI', 'answered in the CLI'])
  })

  it('replays the api_content the Agent stamped on a user row so later turns keep its recall context (TAL-541)', async () => {
    const sid = await newSession(s)
    const recall = 'what did we decide?\n\n<memory-context>use postgres</memory-context>'
    let history: Json[] = []
    sidecar.respond('chat.start', (params) => {
      history = params.conversation_history
      const user = history.length ? { role: 'user', content: str(params.user_message) } : { role: 'user', content: str(params.user_message), api_content: recall }
      // A reasoning-only clean stop: the Agent keeps `content` empty and replays the answer from `api_content`.
      return completed([...history, user, { role: 'assistant', content: 'ok', api_content: '' }, { role: 'user', content: 'and?' }, { role: 'assistant', content: '', reasoning: 'use postgres', api_content: 'use postgres' }])
    })
    for (const message of ['what did we decide?', 'and then?']) {
      await runTurn(s, sid, message)
    }
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(history[0]?.api_content).toBe(recall)
    expect(history[1]).not.toHaveProperty('api_content')
    expect(history[3]).toMatchObject({ content: '', api_content: 'use postgres' })
  })

  it('sends each history row its stored timestamp so an Agent prune re-inserts it under the same identity (TAL-681)', async () => {
    const sid = await newSession(s)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'checking in', timestamp: 6000.25 }, { role: 'assistant', content: 'all good', timestamp: 6001.5 }]
    session.context_messages = structuredClone(session.messages)
    await s.deps.sessionStore.save(session)
    let history: Json[] = []
    sidecar.respond('chat.start', (params) => { history = params.conversation_history; return completed([...history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }]) })
    await runTurn(s, sid, 'and the cron?')
    expect(history.map((m) => [m.content, m.timestamp])).toEqual([['checking in', 6000.25], ['all good', 6001.5]])
  })

  it('a persisted read-only session (an inherited messaging/Claude Code import) is never continued', async () => {
    const sid = await newSession(s)
    const imported = (await s.deps.sessionStore.get(sid))
    imported.read_only = true
    imported.messages = [{ role: 'user', content: 'imported' }, { role: 'assistant', content: 'from elsewhere' }]
    await s.deps.sessionStore.save(imported)
    let starts = 0
    sidecar.respond('chat.start', (params) => { starts += 1; return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'nope' }]) })
    const res = await post(s, '/api/chat/start', { session_id: sid, message: 'continue' })
    expect(res.status).toBe(403)
    expect((await json(res)).error).toBe('Read-only imported sessions cannot be continued from WebUI')
    expect(starts).toBe(0)
    expect((await s.deps.sessionStore.get(sid)).messages).toHaveLength(2)
    // ...nor run through the auxiliary entry points.
    for (const [path, body] of [['/api/goal', { session_id: sid, args: 'set finish it' }], ['/api/background', { session_id: sid, prompt: 'summarize' }], ['/api/btw', { session_id: sid, question: 'what?' }]] as [string, Json][]) {
      const refused = await post(s, path, body)
      expect(refused.status, path).toBe(403)
      expect((await json(refused)).error).toBe('Read-only imported sessions cannot be continued from WebUI')
    }
    expect(starts).toBe(0)
    // ...nor deleted: its owner's transcript is not the WebUI's to erase.
    const deleted = await post(s, '/api/session/delete', { session_id: sid })
    expect(deleted.status).toBe(400)
    expect((await json(deleted)).error).toBe('Read-only imported sessions cannot be deleted from WebUI')
    expect((await s.deps.sessionStore.get(sid)).messages).toHaveLength(2)
  })

  it('a failed follow-up that replays history is an error turn, not a silent success', async () => {
    const sid = await newSession(s)
    const seeded = (await s.deps.sessionStore.get(sid))
    seeded.messages = [{ role: 'user', content: 'first question', timestamp: 100 }, { role: 'assistant', content: 'first answer', timestamp: 101 }]
    seeded.context_messages = [{ role: 'user', content: 'first question', timestamp: 100 }, { role: 'assistant', content: 'first answer', timestamp: 101 }]
    await s.deps.sessionStore.save(seeded)
    // The Agent's failed result still carries messages: history plus the unanswered prompt.
    sidecar.respond('chat.start', (params) => ({
      ...completed([{ role: 'user', content: 'first question', timestamp: 100 }, { role: 'assistant', content: 'first answer', timestamp: 101 }, { role: 'user', content: str(params.user_message), timestamp: 200 }]),
      status: 'error', final_response: '', error: '401 invalid api key', failed: true, token_sent: false,
    }))
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'second question' }))
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'apperror' || f.event === 'done')
    const apperror = frames.find((f) => f.event === 'apperror')?.data as Json | undefined
    expect(apperror, JSON.stringify(frames.map((f) => f.event))).toBeDefined()
    expect(str(apperror?.message)).toContain('401 invalid api key')
    const messages = (await s.deps.sessionStore.get(sid)).messages
    expect(messages.some((m) => m._error)).toBe(true)
  })

  it('answers /btw while the chat\'s own turn runs, leaving that turn untouched (TAL-518)', async () => {
    const sid = await newSession(s)
    let release: () => void = () => undefined
    sidecar.respond('chat.start', (params) => {
      const msg = str(params.user_message)
      if (msg.endsWith('side question')) return completed([{ role: 'user', content: msg }, { role: 'assistant', content: 'side answer' }])
      return new Promise((resolve) => { release = () => { resolve(completed([{ role: 'user', content: msg }, { role: 'assistant', content: 'Done.' }])) } })
    })
    const run = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'long task' }))).stream_id)
    const res = await post(s, '/api/btw', { session_id: sid, question: 'side question' })
    expect(res.status).toBe(200)
    const side = await json(res)
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(side.stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
    expect(frames.find((f) => f.event === 'done')?.data).toMatchObject({ ephemeral: true, answer: 'side answer' })
    expect((await s.deps.sessionStore.get(sid)).active_stream_id).toBe(run)
    // The side question sees the running turn's prompt, which deferred save keeps out of the stored history until settlement.
    const asked = sidecar.calls.find((c) => c.method === 'chat.start' && str((c.params as Json).user_message).endsWith('side question'))
    expect(((asked?.params as Json).conversation_history as Json[]).map((m) => [m.role, m.content])).toEqual([['user', 'long task']])
    // TAL-529: the side question's throwaway session stays out of state.db; the chat's own turn does not.
    expect((asked?.params as Json).ephemeral).toBe(true)
    expect(sidecar.calls.find((c) => c.method === 'chat.start' && str((c.params as Json).user_message).endsWith('long task'))?.params).not.toHaveProperty('ephemeral')
    release()
    await s.deps.turns.finished(run)
    expect((await s.deps.sessionStore.get(sid)).messages.map((m) => [m.role, m.content])).toEqual([['user', 'long task'], ['assistant', 'Done.']])
  })

  it('a failed /btw is an error, never the parent\'s previous answer, and leaves no clone behind (TAL-512)', async () => {
    const sid = await newSession(s)
    const seeded = (await s.deps.sessionStore.get(sid))
    seeded.messages = [{ role: 'user', content: 'first question', timestamp: 100 }, { role: 'assistant', content: 'first answer', timestamp: 101 }]
    seeded.context_messages = [{ role: 'user', content: 'first question', timestamp: 100 }, { role: 'assistant', content: 'first answer', timestamp: 101 }]
    await s.deps.sessionStore.save(seeded)
    // The clone is deleted after the turn publishes its error frame, so each check waits for that cleanup.
    const leftovers = async (): Promise<string[]> => (await filterAsync([...(await s.deps.sessionStore.backend.ids())], async (id) => { try { return str((await s.deps.sessionStore.get(id, { metadataOnly: true })).title).startsWith('btw: ') } catch { return false } }))
    // A provider error: the Agent's failed result replays history plus the unanswered question, and the sidecar says `completed`.
    sidecar.respond('chat.start', (params) => ({
      ...completed([{ role: 'user', content: 'first question', timestamp: 100 }, { role: 'assistant', content: 'first answer', timestamp: 101 }, { role: 'user', content: str(params.user_message), timestamp: 200 }]),
      final_response: '', error: '401 invalid api key', failed: true, token_sent: false,
    }))
    const failed = await json(await post(s, '/api/btw', { session_id: sid, question: 'side question' }))
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(failed.stream_id)}&replay=1`, (f) => f.event === 'apperror' || f.event === 'done')
    expect(frames.find((f) => f.event === 'done')?.data).toBeUndefined()
    expect(str((frames.find((f) => f.event === 'apperror')?.data as Json | undefined)?.message)).toContain('401 invalid api key')
    await expect.poll(leftovers, { timeout: 2000 }).toEqual([])
    // The run journal keeps the error for a late subscriber, but no copy of the parent conversation.
    const journaled = JSON.stringify((await s.deps.journal.readRunEvents(String(failed.session_id), String(failed.stream_id))))
    expect(journaled).toContain('apperror')
    expect(journaled).not.toContain('first answer')
    // Text streamed but the result added no reply: the replayed history is still the parent's, not this answer.
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'token', data: { text: 'half an' } })
      return completed([{ role: 'user', content: 'first question', timestamp: 100 }, { role: 'assistant', content: 'first answer', timestamp: 101 }, { role: 'user', content: str(params.user_message), timestamp: 200 }])
    })
    const streamed = await json(await post(s, '/api/btw', { session_id: sid, question: 'side question' }))
    const streamedFrames = await s.sse(`/api/chat/stream?stream_id=${String(streamed.stream_id)}&replay=1`, (f) => f.event === 'apperror' || f.event === 'done')
    expect(streamedFrames.find((f) => f.event === 'done')?.data).toBeUndefined()
    expect(streamedFrames.some((f) => f.event === 'apperror')).toBe(true)
    await expect.poll(leftovers, { timeout: 2000 }).toEqual([])
    // A sidecar that throws mid-turn.
    sidecar.respond('chat.start', () => { throw new SidecarError('provider exploded', { condition: 'sidecar_error' }) })
    const thrown = await json(await post(s, '/api/btw', { session_id: sid, question: 'side question' }))
    await s.sse(`/api/chat/stream?stream_id=${String(thrown.stream_id)}&replay=1`, (f) => f.event === 'apperror')
    await expect.poll(leftovers, { timeout: 2000 }).toEqual([])
    // Admission refused.
    const turns = s.deps.turns as unknown as { deps: { profileDeleting: ((profile: string | null) => boolean) | undefined } }
    const original = turns.deps.profileDeleting
    turns.deps.profileDeleting = () => true
    try {
      expect((await post(s, '/api/btw', { session_id: sid, question: 'side question' })).status).toBe(409)
    } finally {
      turns.deps.profileDeleting = original
    }
    expect((await leftovers())).toEqual([])
    // The parent is untouched.
    expect((await s.deps.sessionStore.get(sid)).messages).toHaveLength(2)
  })

  it('drops the Agent\'s max-iterations summary request and keeps its closure text (TAL-537)', async () => {
    const sid = await newSession(s)
    const request = 'You have reached the maximum number of tool-calling iterations allowed.'
    const closure = "I reached the iteration limit and couldn't generate a summary."
    // The summary came back empty: the Agent's request row ends the transcript and its closure text is only in `final_response`.
    sidecar.respond('chat.start', (params) => completed([
      { role: 'user', content: str(params.user_message) },
      { role: 'assistant', content: '', tool_calls: [{ id: 'm1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'm1', content: 'x' },
      { role: 'user', content: request },
    ], { tool_limit_reached: true, final_response: closure, max_iterations_summary_request: request }))
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Limited"', usage: null }))
    const { frames } = await runTurn(s, sid, 'loop forever')
    const done = frames.find((f) => f.event === 'done')?.data as Json
    expect(done.terminal_reason).toBe('max_iterations')
    expect(done.terminal_state).toBe('tool_limit_reached')
    const stored = (await s.deps.sessionStore.get(sid))
    const detail = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    for (const messages of [(done.session as Json).messages as Json[], detail, stored.messages, stored.context_messages]) {
      expect(messages.filter((m) => m.role === 'user').map((m) => str(m.content).endsWith('loop forever'))).toEqual([true])
      expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: closure })
    }
    // A /btw turn that runs out the same way answers with the closure text and carries no request row either.
    const btw = await json(await post(s, '/api/btw', { session_id: sid, question: 'quick one' }))
    const btwDone = (await s.sse(`/api/chat/stream?stream_id=${String(btw.stream_id)}&replay=1`, (f) => f.event === 'done')).find((f) => f.event === 'done')?.data as Json
    expect(btwDone).toMatchObject({ ephemeral: true, answer: closure })
    expect(((btwDone.session as Json).messages as Json[]).map((m) => m.content)).not.toContain(request)
  })

  it('keeps a user row that only repeats the summary-request text (TAL-537)', async () => {
    const sid = await newSession(s)
    const request = 'Please summarize what you found.'
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Typed"', usage: null }))
    const send = async (message: string): Promise<void> => {
      await runTurn(s, sid, message)
    }
    // The user's own row carries exactly the Agent's text (as one from a CLI continuation does, without the workspace prefix).
    sidecar.respond('chat.start', (params) => completed([...params.conversation_history, { role: 'user', content: request }, { role: 'assistant', content: 'Sure.' }], { max_iterations_summary_request: request }))
    await send(request)
    // The next turn runs out its budget: only the Agent's own trailing request row goes.
    sidecar.respond('chat.start', (params) => completed([...params.conversation_history, { role: 'user', content: str(params.user_message) }, { role: 'user', content: request }, { role: 'assistant', content: 'Summary.' }], { tool_limit_reached: true, max_iterations_summary_request: request }))
    await send('dig deeper')
    const stored = (await s.deps.sessionStore.get(sid))
    for (const messages of [stored.messages, stored.context_messages]) {
      expect(messages.filter((m) => m.role === 'user').map((m) => str(m.content).split('\n').pop())).toEqual([request, 'dig deeper'])
    }
  })

  it('stores the pruned context and its estimate after a mid-turn auto-compression (TAL-539)', async () => {
    const sid = await newSession(s)
    const raw = 'line of tool output\n'.repeat(20000)
    const pruned = '[read_file] 20000 lines (pruned)'
    const request = 'You have reached the maximum number of tool-calling iterations allowed.'
    sidecar.respond('chat.start', (params) => {
      const rows = (content: string): Json[] => [
        { role: 'user', content: '[CONTEXT COMPACTION] earlier work' },
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content },
        { role: 'user', content: request },
      ]
      return completed(rows(raw), { compressed: true, current_turn_index: 1, context_messages: rows(pruned), post_compression_context_tokens_estimate: 1234, context: { context_length: 200000, last_prompt_tokens: 150000 }, tool_limit_reached: true, final_response: 'Read it.', max_iterations_summary_request: request })
    })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Read"', usage: null }))
    // A stand-in estimator: one token per content character.
    sidecar.respond('models.estimate_tokens', (params) => ({ tokens: (params.messages as Json[]).reduce((n, m) => n + str(m.content).length, 0) }))
    const { frames } = await runTurn(s, sid, 'read the log')
    expect(eventNames(frames)).toContain('compressed')
    const stored = (await s.deps.sessionStore.get(sid))
    // The model context holds the pruned tool output, with the same tool-limit settlement as the transcript.
    expect(stored.context_messages.find((m) => m.role === 'tool')?.content).toBe(pruned)
    expect(stored.context_messages.map((m) => m.content)).not.toContain(request)
    expect(stored.context_messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Read it.' })
    expect(stored.messages.find((m) => m.role === 'tool')?.content).toBe(raw)
    // The sidecar estimated its rows; the settlement dropped the summary request and added the closing answer.
    const settled = 1234 - request.length + 'Read it.'.length
    expect(stored.post_compression_context_tokens_estimate).toBe(settled)
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect(detail.context_used_tokens).toBe(settled)
  })

  it('re-estimates a compressed context after its tool screenshots become text (TAL-544)', async () => {
    const sid = await newSession(s)
    const screenshot = `data:image/png;base64,${'A'.repeat(4000)}`
    const tool = (content: unknown): Json => ({ role: 'tool', tool_call_id: 'c1', content })
    sidecar.respond('chat.start', (params) => {
      const rows = (shot: unknown): Json[] => [
        { role: 'user', content: '[CONTEXT COMPACTION] earlier work' },
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'browser_vision', arguments: '{}' } }] },
        tool([{ type: 'text', text: 'Shot.' }, shot]),
        { role: 'assistant', content: 'Looks fine.' },
      ]
      const image = { type: 'image_url', image_url: { url: screenshot } }
      return completed(rows(image), { compressed: true, current_turn_index: 1, context_messages: rows(image), post_compression_context_tokens_estimate: 5000, context: { context_length: 200000, last_prompt_tokens: 150000 } })
    })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Shot"', usage: null }))
    // A stand-in estimator: one token per serialized character, so the image's bytes count.
    sidecar.respond('models.estimate_tokens', (params) => ({ tokens: JSON.stringify(params.messages).length }))
    await runTurn(s, sid, 'look')
    const stored = (await s.deps.sessionStore.get(sid))
    const stripped = JSON.stringify({ type: 'image_url', image_url: { url: screenshot } }).length - JSON.stringify({ type: 'text', text: '[screenshot]' }).length
    expect(stored.post_compression_context_tokens_estimate).toBe(5000 - stripped)
  })

  it.each(['deferred', 'eager'] as const)('stores the anchor key and summary and sends live usage after an auto-compression (TAL-540, %s save)', async (mode) => {
    const turns = s.deps.turns as unknown as { deps: { saveMode: () => 'deferred' | 'eager' } }
    const original = turns.deps.saveMode
    turns.deps.saveMode = () => mode
    try {
      const sid = await newSession(s)
      sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Plan"', usage: null }))
      sidecar.respond('chat.start', (params) => completed([...params.conversation_history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Here is the plan.' }]))
      await runTurn(s, sid, 'make a plan')
      // The next turn compresses the earlier exchange into the Agent's summary marker.
      sidecar.respond('chat.start', (params) => {
        const rows: Json[] = [
          { role: 'user', content: '[CONTEXT COMPACTION]   Earlier we\n made a plan.' },
          { role: 'user', content: str(params.user_message) },
          { role: 'assistant', content: 'Continuing.' },
        ]
        return completed(rows, { compressed: true, current_turn_index: 1, context_messages: rows, post_compression_context_tokens_estimate: 1234, context: { context_length: 200000, threshold_tokens: 100000, last_prompt_tokens: 150000 } })
      })
      const { frames } = await runTurn(s, sid, 'continue')
      const stored = (await s.deps.sessionStore.get(sid))
      // The anchor is the last visible row before this turn: the earlier answer.
      expect(stored.compression_anchor_visible_idx).toBe(1)
      expect(stored.compression_anchor_message_key).toMatchObject({ role: 'assistant', text: 'Here is the plan.' })
      expect(stored.compression_anchor_summary).toBe('[CONTEXT COMPACTION] Earlier we made a plan.')
      // TAL-1566: the terminal session shows the compaction's own row after that answer, before this turn.
      const done = frames.find((f) => f.event === 'done')?.data as Json
      const shown = (rows: unknown): unknown[] => (rows as Json[]).map((m) => [m.role, m.content])
      const compaction = ['marker', '[CONTEXT COMPACTION] Earlier we made a plan.']
      expect(shown((done.session as Json).messages)).toEqual([['user', 'make a plan'], ['assistant', 'Here is the plan.'], compaction, ['user', 'continue'], ['assistant', 'Continuing.']])
      expect((done.session as Json)).not.toHaveProperty('compression_reference')
      // The frame carries the ring's post-compression figures, so the client updates it before `done`.
      expect(frames.find((f) => f.event === 'compressed')?.data).toMatchObject({ usage: { context_used_tokens: 1234, context_window_tokens: 200000, context_usage_percent: 1, context_threshold_percent: 50 } })
      // The row stays in place through the next turn, and the model never receives it.
      let history: Json[] = []
      sidecar.respond('chat.start', (params) => { history = params.conversation_history; return completed([...params.conversation_history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Done.' }]) })
      await runTurn(s, sid, 'finish')
      expect(history.some((m) => m.role === 'marker')).toBe(false)
      const detail = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages
      expect(shown(detail)).toEqual([['user', 'make a plan'], ['assistant', 'Here is the plan.'], compaction, ['user', 'continue'], ['assistant', 'Continuing.'], ['user', 'finish'], ['assistant', 'Done.']])
    } finally {
      turns.deps.saveMode = original
    }
  })

  it('reports no_cached_agent for a steer against an unknown session', async () => {
    expect(await json(await post(s, '/api/chat/steer', { session_id: 'deadbeef0000', text: 'focus' }))).toEqual({ accepted: false, fallback: 'no_cached_agent', stream_id: null })
  })
})

describe('opportunistic model repair at admission (TAL-1196)', () => {
  const admitWhileHeld = async (method: 'usage.pool_providers' | 'providers.local_models', path = '/api/chat/start'): Promise<void> => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar })
    let release!: () => void
    let markEntered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    let admitted = false
    let released = false
    let request: Promise<Response> | undefined
    try {
      const sid = await newSession(s)
      const session = await s.deps.sessionStore.get(sid)
      session.model = 'vendor/selected-model'
      session.model_provider = 'custom:synthetic'
      await s.deps.sessionStore.save(session)
      s.deps.catalog.invalidate()
      sidecar.respond(method, async () => {
        markEntered()
        await gate
        return method === 'usage.pool_providers' ? { providers: [], keys: {} } : { provider_id: 'llama-cpp', models: [], current_endpoint: null }
      })
      sidecar.respond('chat.start', (params) => {
        expect(released, 'admission must precede discovery release').toBe(false)
        expect(params).toMatchObject({ model: 'vendor/selected-model', model_provider: 'custom:synthetic' })
        admitted = true
        return completed([{ role: 'assistant', content: 'ok' }])
      })
      sidecar.respond('goals.snapshot', () => ({ goal: null, snapshot: null }))
      sidecar.respond('goals.command', () => ({ ok: true, action: 'set', message: 'Goal set', goal: null, kickoff_prompt: 'continue' }))
      request = path === 'automatic'
        ? s.deps.turns.startServerTurn(session, { msg: 'continue', source: 'process_wakeup' }).then((result) => new Response(JSON.stringify(result), { status: result._status ?? 200 }))
        : post(s, path, { session_id: sid, message: 'continue', prompt: 'continue', question: 'continue', args: 'ship it' })
      await entered
      // The gate stays closed until admission is observed; no release timer competes with the request.
      await vi.waitFor(() => { expect(admitted, 'chat admission must not await catalog discovery').toBe(true) })
      expect((await request).status).toBe(200)
      expect(await s.deps.sessionStore.get(sid)).toMatchObject({ model: 'vendor/selected-model', model_provider: 'custom:synthetic' })
    } finally {
      released = true
      release()
      await request
      await s.deps.catalog.warmSessionModelRepair(s.state)
      await s.close()
    }
  }
  it.each(['usage.pool_providers', 'providers.local_models'] as const)('admits an existing selected pair while %s is held', async (method) => { await admitWhileHeld(method) })
  it.each(['/api/goal', '/api/background', '/api/btw', 'automatic'])('admits %s while pool discovery is held', async (path) => { await admitWhileHeld('usage.pool_providers', path) })
})

describe('stale cross-provider session models at chat start (TAL-542)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  let seen: Json
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
    sidecar.respond('chat.start', (params, emit) => { seen = params; emit({ event: 'token', data: { text: 'ok' } }); return completed([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }]) })
    sidecar.respond('providers.auth_status', (p) => ({ status: { logged_in: false, provider: p.provider ?? '' } }))
    sidecar.respond('plugins.providers', () => ({ providers: [] }))
    sidecar.respond('providers.model_ids', (p) => ({ provider: p.provider, model_ids: [] }))
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
  })
  afterAll(() => s.close())

  /** The profile's config.yaml: its provider, holding a key, and default model, and each configured provider's model list. */
  const useConfig = (provider: string, defaultModel: string, providers: Record<string, string[]> = {}): void => {
    const config = { model: { provider, default: defaultModel, api_key: 'sk-test-key-123456' }, providers: Object.fromEntries(Object.entries(providers).map(([pid, models]) => [pid, { base_url: `http://${pid}.test/v1`, models }])) }
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config }))
    s.deps.agentConfig.invalidate()
    s.deps.catalog.invalidate()
  }
  const sessionWith = async (model: string, provider: string | null): Promise<string> => {
    const sid = await newSession(s)
    const session = (await s.deps.sessionStore.get(sid))
    session.model = model
    session.model_provider = provider
    await s.deps.sessionStore.save(session)
    return sid
  }
  const start = async (body: Json): Promise<Json> => {
    await s.deps.catalog.warmSessionModelRepair(s.state)
    const res = await post(s, '/api/chat/start', { message: 'continue', ...body })
    expect(res.status).toBe(200)
    const started = await json(res)
    await s.sse(`/api/chat/stream?stream_id=${String(started.stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
    return started
  }

  it('names a rate-limited custom provider as the model catalog does (TAL-821)', async () => {
    const config = { model: { provider: 'custom:acme-gateway', default: 'acme-1' }, custom_providers: [{ name: 'Acme Gateway', base_url: 'http://acme.test/v1', model: 'acme-1' }] }
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config }))
    s.deps.agentConfig.invalidate()
    s.deps.catalog.invalidate()
    expect((await s.get('/api/models')).status).toBe(200)
    sidecar.respond('chat.start', (_params, emit) => {
      emit({ event: 'rate_limit_wait', data: { provider: 'custom:acme-gateway', until: 1_800_000_600, until_kind: 'retry' } })
      return completed([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }])
    })
    try {
      const { frames } = await runTurn(s, await newSession(s), 'hi')
      expect(frames.find((f) => f.event === 'rate_limit_wait')?.data).toMatchObject({ wait: { provider: 'custom:acme-gateway', provider_label: 'Acme Gateway' } })
    } finally {
      sidecar.respond('chat.start', (params, emit) => { seen = params; emit({ event: 'token', data: { text: 'ok' } }); return completed([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }]) })
    }
  })

  it.each([
    ['a Chinese answer beyond the display cap', '请解释云存储故障', '请参考这个回答', '云'.repeat(50) + '，这是同步故障的解决方案。', null, 'llm_invalid_aux'],
    ['a decomposed Korean answer', '동기화 오류를 설명해 주세요', '해결 방법입니다', '동기화 설정을 확인하고 연결을 다시 시작해 보세요！'.normalize('NFD'), null, 'llm_invalid_aux'],
    ['a long Japanese noun title', 'クラウドストレージの同期エラー', '同期エラーの調査', 'クラウドストレージの同期エラーとネットワーク接続設定', 'クラウドストレージの同期エラーとネットワーク接続設定', 'llm_aux'],
    ['a byte-spelled accent', 'Écris une salutation', 'Une salutation à Hugo', 'Salutation amicale Ă\u00a0 Hugo', 'Salutation amicale à Hugo', 'llm_aux'],
    ['proven byte damage with residue', 'check this salutation à Hugo', 'Une salutation à Hugo', 'Salutation Ă\u00a0 μƒ Hugo', 'check salutation Hugo', 'local_summary:llm_invalid_aux'],
    ['clean Romanian', 'Întrebare despre limba română', 'Gramatică și vocabular', 'Gramatică și vocabular român', 'Gramatică și vocabular român', 'llm_aux'],
    ['clean Turkish', 'İş ve arkadaşlık hakkında konuşalım', 'İş arkadaşlığı', 'İş arkadaşlığı', 'İş arkadaşlığı', 'llm_aux'],
    ['clean Greek', 'Ελληνική γραμματική και λέξεις', 'Ελληνική γραμματική', 'Ελληνική γραμματική', 'Ελληνική γραμματική', 'llm_aux'],
  ])('sanitizes generated title output for %s (TAL-2300)', async (_case, user, assistant, text, title, status) => {
    const sid = await sessionWith('llama3.2', 'ollama')
    const session = await s.deps.sessionStore.get(sid)
    session.messages = [{ role: 'user', content: user }, { role: 'assistant', content: assistant }]
    const original = sidecar.responderFor('aux.complete')
    sidecar.respond('aux.complete', () => ({ model: 'aux', text, usage: null }))
    try {
      expect(await s.deps.turns.generateTitle(session)).toMatchObject({ title, status })
    } finally {
      sidecar.respond('aux.complete', original)
    }
  })

  it.each(['explicit regenerate', 'claimed session'])('repairs the title runtime on a cold catalog for %s (TAL-1013)', async (route) => {
    useConfig('kilocode', 'kilo/auto', { ollama: ['llama3.2'], kilocode: ['kilo/auto', 'kilo/minimax/minimax-m3'] })
    const sid = await sessionWith('kilo/minimax/minimax-m3', 'ollama')
    const session = (await s.deps.sessionStore.get(sid))
    session.title = 'CLI Session'
    session.messages = [{ role: 'user', content: 'repair session title routing' }, { role: 'assistant', content: 'Use the session model.' }]
    await s.deps.sessionStore.save(session)
    s.deps.catalog.invalidate()
    sidecar.respond('aux.complete', () => ({ model: 'kilo/minimax/minimax-m3', text: 'Repaired session title routing', usage: null }))
    const before = sidecar.calls.length
    if (route === 'explicit regenerate') {
      const res = await post(s, '/api/session/title/regenerate', { session_id: sid })
      expect(res.status).toBe(200)
      expect((await json(res)).title).toBe('Repaired session title routing')
    } else {
      await s.deps.turns.titleClaimed(session)
      expect((await s.deps.sessionStore.get(sid)).title).toBe('Repaired session title routing')
    }
    const calls = sidecar.calls.slice(before)
    expect(calls.filter((c) => c.method === 'chat.start')).toHaveLength(0)
    expect(calls.filter((c) => c.method === 'aux.complete')).toMatchObject([{ params: {
      task: 'title_generation', main_runtime: { model: 'kilo/minimax/minimax-m3', provider: 'kilocode' }, main_fallback: true,
    } }])
  })

  it('moves a poisoned pair to the one provider whose catalog lists the model, and persists it (#5731)', async () => {
    useConfig('kilocode', 'kilo/auto', { ollama: ['llama3.2'], kilocode: ['kilo/auto', 'kilo/minimax/minimax-m3'] })
    const sid = await sessionWith('kilo/minimax/minimax-m3', 'ollama')
    const started = await start({ session_id: sid })
    expect(started).toMatchObject({ effective_model: 'kilo/minimax/minimax-m3', effective_model_provider: 'kilocode' })
    expect(seen).toMatchObject({ model: 'kilo/minimax/minimax-m3', model_provider: 'kilocode' })
    expect((await s.deps.sessionStore.get(sid))).toMatchObject({ model: 'kilo/minimax/minimax-m3', model_provider: 'kilocode' })
  })

  it('switches a providerless model from another vendor to the profile default, and persists it (#1734)', async () => {
    useConfig('openai-codex', 'gpt-5.5', { 'openai-codex': ['gpt-5.5', 'gpt-5.4-mini'] })
    // Codex lists `gpt-5.4-mini` under its own bare id, so the stale `openai/` id starts on that one rather than the default.
    for (const [stale, effective] of [['gemini-3.1-pro-preview', 'gpt-5.5'], ['google/gemini-3.1-pro-preview', 'gpt-5.5'], ['openai/gpt-5.4-mini', 'gpt-5.4-mini']]) {
      const sid = await sessionWith(stale!, null)
      const started = await start({ session_id: sid })
      expect(started).toMatchObject({ effective_model: effective, effective_model_provider: 'openai-codex' })
      expect(seen).toMatchObject({ model: effective, model_provider: 'openai-codex' })
      expect((await s.deps.sessionStore.get(sid))).toMatchObject({ model: effective, model_provider: 'openai-codex' })
    }
  })

  it('keeps an explicit cross-vendor pick and normalizes the same model on a plain send (#5924)', async () => {
    useConfig('anthropic', 'claude-sonnet-4')
    let sid = await sessionWith('claude-sonnet-4', 'anthropic')
    let started = await start({ session_id: sid, model: 'gpt-5.4-mini', model_provider: null, explicit_model_pick: true })
    expect(started.effective_model).toBeUndefined()
    expect(seen.model).toBe('gpt-5.4-mini')
    sid = await sessionWith('gpt-5.4-mini', null)
    started = await start({ session_id: sid })
    expect(started).toMatchObject({ effective_model: 'claude-sonnet-4', effective_model_provider: 'anthropic' })
    expect(seen).toMatchObject({ model: 'claude-sonnet-4', model_provider: 'anthropic' })
  })

  it('replaces a persisted removed named-custom model, bare or qualified, with its pinned default and persists it (TAL-1132)', async () => {
    const config = { model: { provider: 'anthropic', default: 'claude-sonnet-4', api_key: 'sk-test-key-123456' }, custom_providers: [{ name: 'Lab', base_url: 'http://lab.test/v1', api_key: 'sk-lab-12345678', model: 'lab-b', models: ['lab-a', 'lab-b'] }] }
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config }))
    s.deps.agentConfig.invalidate()
    s.deps.catalog.invalidate()
    for (const stale of ['lab-gone', '@custom:lab:lab-gone']) {
      const sid = await sessionWith(stale, 'custom:lab')
      expect(await start({ session_id: sid })).toMatchObject({ effective_model: 'lab-b', effective_model_provider: 'custom:lab' })
      expect(seen).toMatchObject({ model: 'lab-b', model_provider: 'custom:lab' })
      expect((await s.deps.sessionStore.get(sid))).toMatchObject({ model: 'lab-b', model_provider: 'custom:lab' })
    }
  })

  it('keeps a pinned model and a fresh explicit pick of a removed one (TAL-1132)', async () => {
    const config = { model: { provider: 'anthropic', default: 'claude-sonnet-4', api_key: 'sk-test-key-123456' }, custom_providers: [{ name: 'Lab', base_url: 'http://lab.test/v1', api_key: 'sk-lab-12345678', model: 'lab-b', models: ['lab-a', 'lab-b'] }] }
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config }))
    s.deps.agentConfig.invalidate()
    s.deps.catalog.invalidate()
    const kept = await sessionWith('lab-a', 'custom:lab')
    expect((await start({ session_id: kept })).effective_model).toBeUndefined()
    expect(seen).toMatchObject({ model: 'lab-a', model_provider: 'custom:lab' })
    const picked = await sessionWith('lab-a', 'custom:lab')
    expect((await start({ session_id: picked, model: 'lab-gone', model_provider: 'custom:lab', explicit_model_pick: true })).effective_model).toBeUndefined()
    expect(seen).toMatchObject({ model: 'lab-gone', model_provider: 'custom:lab' })
  })

  it('keeps a qualified pick on its own provider when only catalog absence says it is stale (TAL-1132)', async () => {
    useConfig('kilocode', 'kilo/auto', { ollama: ['llama3.2'], kilocode: ['kilo/auto', 'kilo/minimax/minimax-m3'] })
    const sid = await sessionWith('@ollama:kilo/minimax/minimax-m3', 'ollama')
    await start({ session_id: sid })
    expect(seen).toMatchObject({ model: 'kilo/minimax/minimax-m3', model_provider: 'ollama' })
  })

  it('keeps a goal kickoff on its existing pair while a cold catalog refreshes', async () => {
    useConfig('openai-codex', 'gpt-5.5')
    sidecar.respond('goals.snapshot', () => ({ goal: null, snapshot: null }))
    sidecar.respond('goals.command', (params) => ({ ok: true, action: 'set', message: `Goal set: ${params.args}`, goal: null, kickoff_prompt: params.args }))
    const sid = await sessionWith('gemini-3.1-pro-preview', null)
    s.deps.catalog.invalidate()
    const res = await post(s, '/api/goal', { session_id: sid, args: 'ship it' })
    expect(res.status).toBe(200)
    const started = await json(res)
    expect(started.effective_model).toBeUndefined()
    await s.sse(`/api/chat/stream?stream_id=${String(started.stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
    expect((await s.deps.sessionStore.get(sid))).toMatchObject({ model: 'gemini-3.1-pro-preview', model_provider: null })
  })

  it('repairs against config.yaml as it is now, after an edit outside Web', async () => {
    useConfig('anthropic', 'claude-sonnet-4')
    await start({ session_id: await sessionWith('claude-sonnet-4', 'anthropic') })
    // Edited outside Web: nothing invalidates the catalog, only the file changes.
    const config = { model: { provider: 'openai-codex', default: 'gpt-5.5', api_key: 'sk-test-key-123456' } }
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config }))
    writeFileSync(join(s.state, 'config.yaml'), '# edited outside Web\n')
    const started = await start({ session_id: await sessionWith('gemini-3.1-pro-preview', null) })
    expect(started).toMatchObject({ effective_model: 'gpt-5.5', effective_model_provider: 'openai-codex' })
  })

  it('re-reads live model ids after config.yaml or .env changes outside Web', async () => {
    let ids = ['ds-old']
    sidecar.respond('providers.model_ids', (p) => ({ provider: p.provider, model_ids: p.provider === 'deepseek' ? ids : [] }))
    const configFor = (url: string): Json => ({ model: { provider: 'anthropic', default: 'claude-sonnet-4' }, providers: { ollama: { base_url: 'http://ollama.test/v1', models: ['llama3.2'] }, deepseek: { base_url: url, api_key: 'sk-deepseek-12345' } } })
    let config = configFor('https://one.test/v1')
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config }))
    s.deps.agentConfig.invalidate()
    s.deps.catalog.invalidate()
    try {
      await start({ session_id: await sessionWith('claude-sonnet-4', 'anthropic') })
      // The provider moves to another endpoint in config.yaml; its cached ids describe the old one.
      ids = ['ds-new']
      config = configFor('https://two.test/v1')
      writeFileSync(join(s.state, 'config.yaml'), '# deepseek moved\n')
      expect(await start({ session_id: await sessionWith('ds-new', 'ollama') })).toMatchObject({ effective_model: 'ds-new', effective_model_provider: 'deepseek' })
      // A credential edit in .env alone does the same.
      ids = ['ds-newer']
      writeFileSync(join(s.state, '.env'), 'TALARIA_TEST_EDIT=1\n')
      expect(await start({ session_id: await sessionWith('ds-newer', 'ollama') })).toMatchObject({ effective_model: 'ds-newer', effective_model_provider: 'deepseek' })
    } finally {
      sidecar.respond('providers.model_ids', (p) => ({ provider: p.provider, model_ids: [] }))
    }
  })

  it('repairs a retagged goal kickoff against the new profile catalog, never the old one', async () => {
    const otherHome = join(s.state, 'profiles', 'other')
    mkdirSync(otherHome, { recursive: true })
    writeFileSync(join(otherHome, 'config.yaml'), '# other\n')
    const configOf = (provider: string, model: string): Json => ({ model: { provider, default: model, api_key: 'sk-test-key-123456' }, providers: {} })
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config: p.profile_home === otherHome ? configOf('anthropic', 'claude-sonnet-4') : configOf('openai-codex', 'gpt-5.5') }))
    s.deps.agentConfig.invalidate()
    s.deps.catalog.invalidate()
    sidecar.respond('goals.snapshot', () => ({ goal: null, snapshot: null }))
    sidecar.respond('goals.command', (params) => ({ ok: true, action: 'set', message: `Goal set: ${params.args}`, goal: null, kickoff_prompt: params.args }))
    const sid = await sessionWith('gemini-3.1-pro-preview', null)
    await s.deps.catalog.warmSessionModelRepair(s.state)
    await s.deps.catalog.warmSessionModelRepair(otherHome)
    const started = await json(await post(s, '/api/goal', { session_id: sid, args: 'ship it', profile: 'other' }))
    expect(started).toMatchObject({ effective_model: 'claude-sonnet-4', effective_model_provider: 'anthropic' })
    await vi.waitFor(() => { expect(s.deps.registry.liveIds.has(String(started.stream_id))).toBe(false) })
    expect(seen).toMatchObject({ model: 'claude-sonnet-4', model_provider: 'anthropic' })
  })

  it('trusts a provider again once config.yaml lists its models after a failed live lookup', async () => {
    sidecar.respond('providers.model_ids', (p) => { if (p.provider === 'deepseek') throw new SidecarError('lookup failed', { condition: 'sidecar_error' }); return { provider: p.provider, model_ids: [] } })
    const configWith = (deepseek: Json): Json => ({ model: { provider: 'anthropic', default: 'claude-sonnet-4' }, providers: { ollama: { base_url: 'http://ollama.test/v1', models: ['llama3.2'] }, deepseek: { api_key: 'sk-deepseek-12345', ...deepseek } } })
    let config = configWith({})
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config }))
    s.deps.agentConfig.invalidate()
    s.deps.catalog.invalidate()
    try {
      await start({ session_id: await sessionWith('claude-sonnet-4', 'anthropic') })
      config = configWith({ models: ['ds-listed'] })
      writeFileSync(join(s.state, 'config.yaml'), '# deepseek models listed\n')
      expect(await start({ session_id: await sessionWith('ds-listed', 'ollama') })).toMatchObject({ effective_model: 'ds-listed', effective_model_provider: 'deepseek' })
    } finally {
      sidecar.respond('providers.model_ids', (p) => ({ provider: p.provider, model_ids: [] }))
    }
  })

  it('does not repair from a catalog invalidated during the goal command', async () => {
    let config: Json = { model: { provider: 'anthropic', default: 'claude-sonnet-4' } }
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config }))
    s.deps.agentConfig.invalidate()
    s.deps.catalog.invalidate()
    await s.deps.catalog.warmSessionModelRepair(s.state)
    sidecar.respond('goals.snapshot', () => ({ goal: null, snapshot: null }))
    sidecar.respond('goals.command', async (params) => {
      config = { model: { provider: 'openai-codex', default: 'gpt-5.5', api_key: 'sk-test-key-123456' } }
      writeFileSync(join(s.state, 'config.yaml'), '# moved to codex during the goal command\n')
      // Workspace resolution reads the new file too; only the catalog is left behind.
      await s.deps.agentConfig.read(s.state)
      return { ok: true, action: 'set', message: `Goal set: ${params.args}`, goal: null, kickoff_prompt: params.args }
    })
    const sid = await sessionWith('gemini-3.1-pro-preview', null)
    const started = await json(await post(s, '/api/goal', { session_id: sid, args: 'ship it' }))
    expect(started.effective_model).toBeUndefined()
    await s.sse(`/api/chat/stream?stream_id=${String(started.stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
  })

  it('starts background tasks and side questions on the repaired pair', async () => {
    useConfig('openai-codex', 'gpt-5.5')
    for (const [path, field] of [['/api/background', 'prompt'], ['/api/btw', 'question']] as const) {
      const sid = await sessionWith('gemini-3.1-pro-preview', null)
      seen = {}
      const res = await post(s, path, { session_id: sid, [field]: 'side work' })
      expect(res.status, path).toBe(200)
      const started = await json(res)
      await vi.waitFor(() => { expect(seen.session_id, path).toBe(started.session_id) })
      expect(seen, path).toMatchObject({ model: 'gpt-5.5', model_provider: 'openai-codex' })
      await vi.waitFor(() => { expect(s.deps.registry.liveIds.has(String(started.stream_id))).toBe(false) })
    }
  })

  it('starts a background-process wakeup on the repaired pair from the cached catalog', async () => {
    useConfig('openai-codex', 'gpt-5.5')
    await s.deps.catalog.warmSessionModelRepair(s.state)
    sidecar.respond('process.mark_consumed', () => ({ ok: true }))
    const sid = await sessionWith('gemini-3.1-pro-preview', null)
    seen = {}
    expect(await s.deps.completions.processOne({ process_id: 'proc_542', session_id: 'proc_542', type: 'completion', command: 'make', exit_code: 0, output: 'ok', origin_ui_session_id: sid, consumed: false })).toBe(true)
    await vi.waitFor(() => { expect(seen.session_id).toBe(sid) })
    expect(seen).toMatchObject({ model: 'gpt-5.5', model_provider: 'openai-codex' })
    await vi.waitFor(() => { expect(s.deps.registry.activeRunStreamForSession(sid)).toBeFalsy() })
    expect((await s.deps.sessionStore.get(sid))).toMatchObject({ model: 'gpt-5.5', model_provider: 'openai-codex' })
  })

  it('keeps a pair the catalog lists, an unknown vendor, and a `@provider:` pick', async () => {
    useConfig('openai-codex', 'gpt-5.5', { ollama: ['llama3.2'] })
    for (const [model, provider] of [['llama3.2', 'ollama'], ['lmstudio-community/Qwen2.5-Coder-7B-Instruct-GGUF', null], ['custom/my-local-llm', null]] as const) {
      const started = await start({ session_id: await sessionWith(model, provider) })
      expect(started.effective_model).toBeUndefined()
      expect(seen.model).toBe(model)
    }
    const started = await start({ session_id: await sessionWith('gpt-5.5', 'openai-codex'), model: '@gemini:gemini-3.1-pro-preview' })
    expect(started).toMatchObject({ effective_model: 'gemini-3.1-pro-preview', effective_model_provider: 'gemini' })
  })
})

describe('the compression span (TAL-1006)', () => {
  it('stamps every heartbeat with the span\'s start and closes it on the Agent\'s end, else the next content frame, also on replay', async () => {
    let clock = 1_800_000_000
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar, now: () => clock })
    try {
      const sid = await newSession(s)
      // A number advances the server's clock between the sidecar's frames.
      const turn = async (message: string, frames: (Json | number)[]): Promise<{ live: Json[]; replay: Json[] }> => {
        sidecar.respond('chat.start', (_params, emit) => {
          for (const frame of frames) { if (typeof frame === 'number') clock += frame; else emit(frame as never) }
          return completed([{ role: 'user', content: message }, { role: 'assistant', content: 'ok' }])
        })
        const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message }))).stream_id)
        const shown = (frames: SseFrame[]): Json[] => frames.filter((f) => ['compressing', 'compressed', 'token', 'tool', 'done'].includes(f.event)).map((f) => ({ event: f.event, ...(f.event.startsWith('compress') ? { data: f.data } : {}) }))
        const live = shown(await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end'))
        return { live, replay: shown(await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end')) }
      }
      const agentStart = { event: 'compressing', data: { session_id: sid, message: 'Compressing context' } }
      const span = (startedAt: number): Json => ({ event: 'compressing', data: { session_id: sid, message: 'Compressing context', started_at: startedAt } })
      const closed = { event: 'compressed', data: { session_id: sid, message: 'Compression finished' } }
      // Same shapes as the shared contract example every client is tested against.
      const example = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/compression.json'), 'utf8')) as Record<string, { event: string; data: Json }>
      expect(['compressing', 'heartbeat', 'compressed'].map((k) => ({ event: example[k]!.event, data: { ...example[k]!.data, session_id: sid } }))).toEqual([span(1_800_000_000), span(1_800_000_000), closed])
      // The Agent's end closes the span before the turn's next tool; the heartbeat 60 s in repeats the first start.
      const start = clock
      const finished = await turn('finished', [agentStart, 60, agentStart, 5, { event: 'compression_finished', data: { session_id: sid } }, { event: 'tool', data: { name: 'terminal', tid: 't1', args: {} } }, { event: 'token', data: { text: 'ok' } }])
      expect(finished.live).toEqual([span(start), span(start), closed, { event: 'tool' }, { event: 'token' }, { event: 'done' }])
      expect(finished.replay).toEqual(finished.live)
      // Without the Agent's end, the next token closes it; a later span starts afresh.
      const second = clock
      const backstop = await turn('backstop', [agentStart, 30, { event: 'token', data: { text: 'ok' } }, 10, agentStart, { event: 'compression_finished', data: { session_id: sid } }])
      expect(backstop.live).toEqual([span(second), closed, { event: 'token' }, span(second + 40), closed, { event: 'done' }])
      // A stray end with no span open sends nothing.
      expect((await turn('stray', [{ event: 'compression_finished', data: { session_id: sid } }, { event: 'token', data: { text: 'ok' } }])).live).toEqual([{ event: 'token' }, { event: 'done' }])
    } finally { await s.close() }
  })
})

describe('the compression span on the session (TAL-1006)', () => {
  it('names the live run\'s open span on the session detail until it closes', async () => {
    let clock = 1_800_000_000
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar, now: () => clock })
    try {
      const sid = await newSession(s)
      let emitFrame!: (frame: Json) => void
      let finish!: () => void
      sidecar.respond('chat.start', (_params, emit) => new Promise((resolve) => {
        emitFrame = (frame) => { emit(frame as never) }
        finish = () => { resolve(completed([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ok' }])) }
        emitFrame({ event: 'compressing', data: { session_id: sid, message: 'Compressing context' } })
      }))
      const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'go' }))).stream_id)
      await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'compressing')
      const shownStart = async (): Promise<unknown> => ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).compression_started_at
      clock += 30
      expect(await shownStart()).toBe(1_800_000_000)
      emitFrame({ event: 'compression_finished', data: { session_id: sid } })
      await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'compressed')
      expect(await shownStart()).toBeNull()
      finish()
      await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end')
    } finally { await s.close() }
  })
})

describe('pinned-list model repair for a root session under another active profile (TAL-1132)', () => {
  it.each([null, 'default'])('repairs a %s-profile session from the root config, never the active profile\'s', async (profile) => {
    const base = realpathSync(tempDir('talaria-pinned-root-'))
    writeFileSync(join(base, 'active_profile'), 'work\n')
    writeFileSync(join(base, 'config.yaml'), '# root\n')
    const workHome = join(base, 'profiles', 'work')
    mkdirSync(workHome, { recursive: true })
    writeFileSync(join(workHome, 'config.yaml'), '# work\n')
    const lab = (models: string[]): Json => ({ model: { provider: 'anthropic', default: 'claude-sonnet-4' }, custom_providers: [{ name: 'Lab', base_url: 'http://lab.test/v1', api_key: 'sk-lab-12345678', model: models[0], models }] })
    const sidecar = new FakeSidecar()
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config: p.profile_home === workHome ? lab(['lab-gone']) : lab(['lab-root']) }))
    sidecar.respond('providers.auth_status', (p) => ({ status: { logged_in: false, provider: p.provider ?? '' } }))
    sidecar.respond('plugins.providers', () => ({ providers: [] }))
    sidecar.respond('providers.model_ids', (p) => ({ provider: p.provider, model_ids: [] }))
    const server = await bootTestServer({ sidecar, env: { HERMES_BASE_HOME: base } })
    try {
      const sid = String(((await json(await post(server, '/api/session/new', {}))).session as Json).session_id)
      const session = await server.deps.sessionStore.get(sid)
      Object.assign(session, { profile, model: 'lab-gone', model_provider: 'custom:lab' })
      await server.deps.catalog.warmSessionModelRepair(base)
      await server.deps.catalog.warmSessionModelRepair(workHome)
      expect(server.deps.sessions.turnModel(session)).toEqual(['lab-root', 'custom:lab', true])
    } finally {
      await server.close()
    }
  })
})

describe('stale session models after an Agent sign-in change (TAL-542)', () => {
  it('re-reads a catalog older than the providers listing before repairing', async () => {
    let clock = 1_800_000_000
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar, now: () => clock })
    try {
      let signedIn = false
      const config = { model: { provider: 'anthropic', default: 'claude-sonnet-4' }, providers: { ollama: { base_url: 'http://ollama.test/v1', models: ['llama3.2'] } } }
      sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config }))
      sidecar.respond('providers.auth_status', (p) => ({ status: { logged_in: signedIn && p.provider === 'xai-oauth', provider: p.provider ?? '' } }))
      sidecar.respond('plugins.providers', () => ({ providers: [] }))
      sidecar.respond('providers.model_ids', (p) => ({ provider: p.provider, model_ids: p.provider === 'xai-oauth' ? ['cp-model'] : [] }))
      sidecar.respond('chat.start', (_params, emit) => { emit({ event: 'token', data: { text: 'ok' } }); return completed([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }]) })
      writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
      const startWith = async (model: string, provider: string | null): Promise<Json> => {
        const sid = await newSession(s)
        const session = (await s.deps.sessionStore.get(sid))
        session.model = model
        session.model_provider = provider
        await s.deps.sessionStore.save(session)
        const started = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'continue' }))
        await s.sse(`/api/chat/stream?stream_id=${String(started.stream_id)}&replay=1`, (f) => f.event === 'stream_end')
        return started
      }
      await startWith('claude-sonnet-4', 'anthropic')
      // Signed in to xAI outside Web: no config.yaml or .env change, only the Agent's auth state.
      signedIn = true
      clock += 31
      expect((await startWith('cp-model', 'ollama')).effective_model).toBeUndefined()
      await s.deps.catalog.warmSessionModelRepair(s.state)
      expect(await startWith('cp-model', 'ollama')).toMatchObject({ effective_model: 'cp-model', effective_model_provider: 'xai-oauth' })
    } finally {
      await s.close()
    }
  })
})

describe('chat without a sidecar', () => {
  it('fails closed with a sidecar_unavailable apperror and 503 goal controls', async () => {
    const s = await bootTestServer()
    try {
      const sid = await newSession(s)
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'hi' }))
      const frames = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'apperror')
      expect(frames.find((f) => f.event === 'apperror')?.data).toMatchObject({ type: 'sidecar_unavailable', condition: 'sidecar_unavailable' })
      expect((await post(s, '/api/goal', { session_id: sid, args: 'status' })).status).toBe(503)
      expect((await post(s, '/api/chat/start', { session_id: 'deadbeef0000', message: 'hi' })).status).toBe(404)
      expect((await post(s, '/api/chat/start', { session_id: sid, message: '' })).status).toBe(400)
      expect(await json(await post(s, '/api/chat/start', { session_id: sid, message: '[SILENT]' }))).toEqual({ status: 'suppressed', reason: 'silent_control_message' })
    } finally {
      await s.close()
    }
  })
})

describe('turn context from config.yaml (Python streaming worker)', () => {
  it('TAL-901: a selected personality the Agent cannot resolve fails the turn instead of starting it without the prompt', async () => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar })
    try {
      const sid = await newSession(s)
      const session = (await s.deps.sessionStore.get(sid))
      session.personality = 'reviewer'
      await s.deps.sessionStore.save(session)
      sidecar.respond('personalities.list', () => { throw new SidecarError('Agent busy', { condition: 'sidecar_error' }) })
      let started = false
      sidecar.respond('chat.start', () => { started = true; return completed([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }]) })
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'hi' }))
      const frames = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'apperror' || f.event === 'done')
      expect(frames.map((f) => f.event)).not.toContain('done')
      expect(String((frames.find((f) => f.event === 'apperror')?.data as Json).message)).toContain('personality "reviewer" could not be resolved')
      expect(started).toBe(false)
    } finally {
      await s.close()
    }
  })

  it('sends the workspace system message, personality + surface + delivery ephemeral prompt, budgets, and reasoning config', async () => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar })
    try {
      sidecar.respond('config.get', (params) => ({ path: params.config_path, exists: true, config: { agent: { max_turns: 7, reasoning_effort: 'high' }, personalities: { Reviewer: 'You review code tersely.' }, max_tokens: 4096, platforms: { telegram: { home_channel: { name: 'ops' } } } } }))
      writeFileSync(join(s.state, 'config.yaml'), '# cfg\n')
      s.deps.agentConfig.invalidate()
      const sid = await newSession(s)
      const session = (await s.deps.sessionStore.get(sid))
      // TAL-901: a top-level block entry, resolved by the Agent (the recorded `personalities.list` fixture).
      session.personality = 'reviewer'
      await s.deps.sessionStore.save(session)
      let seen: Record<string, unknown> = {}
      sidecar.respond('chat.start', (params, emit) => { seen = params; emit({ event: 'token', data: { text: 'arr' } }); return completed([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'arr' }]) })
      const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'hi' }))
      await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
      const ws = realpathSync(s.workspace)
      expect(seen.system_message).toContain(`Active workspace at session start: ${ws}`)
      expect(seen.system_message).not.toContain('prefixed')
      expect(seen.user_message).toBe('hi')
      const ephemeral = String(seen.ephemeral_system_prompt)
      expect(ephemeral).toContain(`- Workspace: ${ws}`)
      expect(ephemeral.split('\n\nWebUI session context:')[0]).toBe('You review code tersely.')
      expect(ephemeral).not.toContain('Session ID')
      expect(ephemeral).toContain('WebUI progress guidance:')
      expect(ephemeral).toContain('**Connected Platforms:** local (files on this machine)')
      expect(ephemeral).toContain('  - telegram: ops')
      expect(ephemeral).toContain('- `"telegram"` → Home channel (ops)')
      expect(seen).toMatchObject({ max_iterations: 7, max_tokens: 4096, reasoning_config: { enabled: true, effort: 'high' } })
      // TAL-710: switching workspace mid-session changes the turn's Workspace line; the session-start line stays.
      const other = join(ws, 'other')
      mkdirSync(other, { recursive: true })
      const next = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'there', workspace: other }))
      await s.sse(`/api/chat/stream?stream_id=${String(next.stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
      expect(seen.user_message).toBe('there')
      expect(String(seen.ephemeral_system_prompt)).toContain(`- Workspace: ${other}`)
      expect(seen.system_message).toContain(`Active workspace at session start: ${ws}`)
    } finally {
      await s.close()
    }
  })
})
describe('reasoning replay across turns (TAL-927)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
  })
  afterAll(() => s.close())

  it("the next turn's history carries the reasoning carriers the Agent persisted in state.db, until the provider changes", async () => {
    const sid = await newSession(s)
    const details = [{ type: 'reasoning.encrypted', data: 'opaque-signature' }]
    const items = [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'enc-blob' }]
    const now = (): number => Date.now() / 1000
    const db = openStateDb(join(s.state, 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, title TEXT, model TEXT, parent_session_id TEXT, ended_at REAL, end_reason TEXT, model_config TEXT, user_id TEXT, chat_id TEXT); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, tool_calls TEXT, tool_call_id TEXT, tool_name TEXT, reasoning TEXT, reasoning_content TEXT, reasoning_details TEXT, codex_reasoning_items TEXT, codex_message_items TEXT, message_uid TEXT)')
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run(sid, 'webui', now())
    db.close()
    const histories: Json[][] = []
    sidecar.respond('chat.start', (params, emit) => {
      histories.push(params.conversation_history)
      const user = { role: 'user', content: str(params.user_message), timestamp: now(), message_uid: `u${String(histories.length)}` }
      const assistant = { role: 'assistant', content: `answer ${String(histories.length)}`, timestamp: now(), message_uid: `a${String(histories.length)}` }
      // The Agent persists its turn, reasoning carriers included, before it returns.
      const agentDb = openStateDb(join(s.state, 'state.db'))
      agentDb.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)').run(sid, user.role, user.content, user.timestamp, user.message_uid)
      agentDb.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid, reasoning, reasoning_details, codex_reasoning_items) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(sid, assistant.role, assistant.content, assistant.timestamp, assistant.message_uid, 'thought', JSON.stringify(details), JSON.stringify(items))
      agentDb.close()
      emit({ event: 'turn_rows', data: { message_uids: [user.message_uid, assistant.message_uid] } })
      return completed([...params.conversation_history, user, { ...assistant, reasoning: 'thought', reasoning_details: details, codex_reasoning_items: items }])
    })
    const turn = async (message: string): Promise<void> => {
      await runTurn(s, sid, message)
    }
    await turn('first')
    // A CLI turn lands only in state.db.
    const cliDetails = [{ type: 'reasoning.encrypted', data: 'cli-signature' }]
    const cliDb = openStateDb(join(s.state, 'state.db'))
    cliDb.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, 'user', 'from the CLI', now())
    cliDb.prepare('INSERT INTO messages (session_id, role, content, timestamp, reasoning_details, codex_message_items) VALUES (?, ?, ?, ?, ?, ?)').run(sid, 'assistant', 'CLI answer', now(), JSON.stringify(cliDetails), JSON.stringify([{ type: 'message', id: 'msg_cli' }]))
    cliDb.close()
    await turn('second')
    expect(histories[1]?.map((m) => m.content)).toEqual(['first', 'answer 1', 'from the CLI', 'CLI answer'])
    expect(histories[1]?.[1]).toMatchObject({ role: 'assistant', reasoning: 'thought', reasoning_details: details, codex_reasoning_items: items })
    expect(histories[1]?.[3]).toMatchObject({ role: 'assistant', reasoning_details: cliDetails, codex_message_items: [{ type: 'message', id: 'msg_cli' }] })
    // The earlier turns ran on another provider: what it issued never reaches this one (hermes-agent#122831).
    const session = (await s.deps.sessionStore.get(sid))
    session.reasoning_replay_provider = 'openrouter'
    await s.deps.sessionStore.save(session)
    await turn('third')
    const switched = histories[2]?.filter((m) => m.role === 'assistant') ?? []
    expect(switched.map((m) => m.content)).toEqual(['answer 1', 'CLI answer', 'answer 2'])
    expect(switched.every((m) => !('reasoning_details' in m) && !('codex_reasoning_items' in m) && !('codex_message_items' in m))).toBe(true)
    expect(switched[0]).toMatchObject({ reasoning: 'thought' })
    await turn('fourth')
    expect(histories[3]?.at(-1)).toMatchObject({ content: 'answer 3', reasoning_details: details, codex_reasoning_items: items })
    expect(histories[3]?.filter((m) => 'reasoning_details' in m).map((m) => m.content)).toEqual(['answer 3'])
  })

  it("replays a held turn's stored text to the Agent while the session payload withholds it (TAL-1945)", async () => {
    const sid = await newSession(s)
    const commentary = (text: string) => ({ type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text }] })
    const histories: Json[][] = []
    sidecar.respond('chat.start', (params) => {
      histories.push(params.conversation_history)
      const now = Date.now() / 1000
      return completed([
        ...params.conversation_history,
        { role: 'user', content: str(params.user_message), timestamp: now },
        { role: 'assistant', content: 'HIDDEN-CONTENT', codex_message_items: [commentary('HIDDEN-COMMENTARY')], display_kind: 'hidden', tool_calls: [{ id: 'call_held', type: 'function', function: { name: 'read_file', arguments: '{}' } }], timestamp: now },
        { role: 'tool', tool_call_id: 'call_held', content: 'tool result', timestamp: now },
        { role: 'assistant', content: 'Rewritten.', reasoning: 'Plan.\n\nWITHHELD-COMMENTARY', codex_message_items: [commentary('WITHHELD-COMMENTARY')], display_metadata: { commentary_withheld: true }, timestamp: now },
      ])
    })
    const turn = async (message: string): Promise<void> => {
      await runTurn(s, sid, message)
    }
    await turn('first')
    await turn('second')
    const assistants = histories[1]?.filter((m) => m.role === 'assistant') ?? []
    expect(assistants[0]).toMatchObject({ content: 'HIDDEN-CONTENT', codex_message_items: [commentary('HIDDEN-COMMENTARY')] })
    expect(assistants[1]).toMatchObject({ content: 'Rewritten.', reasoning: 'Plan.\n\nWITHHELD-COMMENTARY', codex_message_items: [commentary('WITHHELD-COMMENTARY')] })
    const detail = await json(await s.get(`/api/session?session_id=${sid}`))
    expect(JSON.stringify(detail)).not.toMatch(/HIDDEN|WITHHELD/)
    expect(((detail.session as Json).messages as Json[]).find((m) => m.content === 'Rewritten.')).toMatchObject({ reasoning: 'Plan.' })
  })
})

describe('live tool outcomes (TAL-313)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  let clock = 1_800_000_000
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar, now: () => clock })
  })
  afterAll(() => s.close())

  it('decides failure from the raw result, measures each duration, ships it only as the redacted raw view, and reloads the same values', async () => {
    const sid = await newSession(s)
    const marker = 'raw-result-marker'
    const bearer = 'synthetic-bearer-0123456789abcdef'
    const tools: [string, number, unknown, string][] = [
      ['call-ok', 1.25, { exit_code: 0, output: `fine ${marker}` }, `{"exit_code": 0, "output": "Authorization: Bearer ${bearer}"}`],
      ['call-exit', 0.5, { exit_code: 2, output: `1 failed ${marker}` }, '{"exit_code": 2, "output": "1 failed"}'],
      ['call-error', 2, `{"error": "boom ${marker}"}`, '{"error": "boom"}'],
    ]
    sidecar.respond('chat.start', (params, emit) => {
      for (const [tid, seconds, raw] of tools) {
        emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', args: { command: tid }, tid } })
        clock += seconds
        emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'out', args: { command: tid }, tid, raw_result: raw } })
      }
      return completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: '', tool_calls: tools.map(([tid]) => ({ id: tid, type: 'function', function: { name: 'terminal', arguments: JSON.stringify({ command: tid }) } })) },
        ...tools.map(([tid, , , content]) => ({ role: 'tool', tool_call_id: tid, content })),
        { role: 'assistant', content: 'Done.' },
      ])
    })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Tools"', usage: null }))
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'run them' }))).stream_id)
    const completes = (frames: SseFrame[]) => frames.filter((f) => f.event === 'tool_complete').map((f) => f.data as Json)
    const expected = [['call-ok', false, 1.25], ['call-exit', true, 0.5], ['call-error', true, 2]]
    const live = completes(await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end'))
    expect(live.map((d) => [d.id, d.is_error, d.duration])).toEqual(expected)
    // TAL-2338: the raw result reaches a client only as the row's raw view: indented JSON, nested JSON text read whole.
    const rawViews = [JSON.stringify({ exit_code: 0, output: `fine ${marker}` }, null, 2), JSON.stringify({ exit_code: 2, output: `1 failed ${marker}` }, null, 2), JSON.stringify({ error: `boom ${marker}` }, null, 2)]
    expect(live.map((d) => d.raw_result)).toEqual(rawViews)
    const replayed = completes(await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end'))
    expect(replayed.map((d) => [d.id, d.is_error, d.duration, d.raw_result])).toEqual(expected.map((row, i) => [...row, rawViews[i]]))

    // A later turn keeps the durations the first one recorded.
    sidecar.respond('chat.start', async (params) => completed([...(await s.deps.sessionStore.get(sid)).context_messages, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Again.' }]))
    const next = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'again' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${next}`, (f) => f.event === 'stream_end')

    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect((detail.tool_calls as Json[]).map((c) => [c.tid, c.is_error, c.duration])).toEqual(expected)
    const calls = (detail.messages as Json[]).find((m) => Array.isArray(m.tool_calls))?.tool_calls as Json[]
    expect(calls.map((c) => [c.id, c.is_error, c.duration])).toEqual(expected)
    // The resolved result is redacted like the transcript it comes from.
    expect(String(calls[0]?.result)).toContain('Authorization: Bearer')
    expect(JSON.stringify(detail)).not.toContain(bearer)
    const scene = (detail.messages as Json[]).find((m) => m.content === 'Done.')?._anchor_activity_scene as Json
    expect((scene.activity_rows as Json[]).filter((r) => r.role === 'tool').map((r) => { const t = r.tool as Json; return [t.id, t.is_error, t.duration] })).toEqual(expected)
  })

  it('ships each result view live, on replay and after reload, keeping stderr, the exit code (TAL-315) and the masked approval note (TAL-1910)', async () => {
    const sid = await newSession(s)
    const bearer = 'synthetic-bearer-0123456789abcdef'
    const approval = 'Command was flagged (recursive delete) and auto-approved by the command_allowlist entry'
    const raw = { output: 'built\\nok', stderr: `warning: deprecated\nAuthorization: Bearer ${bearer}`, exit_code: 2, error: null, approval: `${approval} Authorization: Bearer ${bearer}` }
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', args: { command: 'make' }, tid: 'call-make' } })
      // The sidecar's flat preview keeps only the output.
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'built\\nok', args: { command: 'make' }, tid: 'call-make', raw_result: raw } })
      return completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call-make', type: 'function', function: { name: 'terminal', arguments: '{"command":"make"}' } }] },
        { role: 'tool', tool_call_id: 'call-make', content: JSON.stringify(raw) },
        { role: 'assistant', content: 'Built with a warning.' },
      ])
    })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Make"', usage: null }))
    const response = await post(s, '/api/chat/start', { session_id: sid, message: 'build' })
    const start = await json(response)
    expect(response.status, JSON.stringify(start)).toBe(200)
    expect(start.stream_id).toBeTypeOf('string')
    const streamId = String(start.stream_id)
    // Redacted like every string that leaves the server.
    const view = { stdout: 'built\nok', stderr: 'warning: deprecated\nAuthorization: Bearer synthe...cdef', exit_code: 2, approval_note: `${approval} Authorization: Bearer synthe...cdef`, outcome: { key: 'exit', tone: 'error', count: 2 } }
    const completes = (frames: SseFrame[]) => frames.filter((f) => f.event === 'tool_complete').map((f) => (f.data as Json).result_view)
    const live = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
    expect(completes(live)).toEqual([view])
    expect(JSON.stringify(live)).not.toContain(bearer)
    expect(completes(await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end'))).toEqual([view])
    const journal = readFileSync(join(realpathSync(s.state), 'sessions', '_run_journal', sid, `${streamId}.jsonl`), 'utf8')
    expect(journal).toContain('"result_view"')
    expect(journal).not.toContain(bearer)
    // TAL-2338: the raw view of the result, redacted by key like its sections, the same live and after reload.
    const rawView = JSON.stringify({ ...raw, stderr: 'warning: deprecated\nAuthorization: Bearer synthe...cdef', approval: `${approval} Authorization: Bearer synthe...cdef` }, null, 2)
    expect(live.filter((f) => f.event === 'tool_complete').map((f) => (f.data as Json).raw_result)).toEqual([rawView])

    for (const query of ['', '&messages=1&msg_limit=50']) {
      const detail = (await json(await s.get(`/api/session?session_id=${sid}${query}`))).session as Json
      const calls = (detail.messages as Json[]).find((m) => Array.isArray(m.tool_calls))?.tool_calls as Json[]
      expect(calls.map((c) => c.result_view), query).toEqual([view])
      expect(JSON.stringify(detail), query).not.toContain(bearer)
      const scene = (detail.messages as Json[]).find((m) => m.content === 'Built with a warning.')?._anchor_activity_scene as Json
      expect((scene.activity_rows as Json[]).filter((r) => r.role === 'tool').map((r) => (r.tool as Json).result_view), query).toEqual([view])
      expect((scene.activity_rows as Json[]).filter((r) => r.role === 'tool').map((r) => [(r.tool as Json).raw_args, (r.tool as Json).raw_result]), query).toEqual([[JSON.stringify({ command: 'make' }, null, 2), rawView]])
    }
  })

  it('keeps a failed turn\'s completed tools with their outcomes after reload', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (_params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', args: { command: 'make' }, tid: 'call-make' } })
      clock += 4
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'failed', args: { command: 'make' }, tid: 'call-make', raw_result: { exit_code: 2, stderr: 'boom' } } })
      throw new SidecarError('provider exploded', { condition: 'sidecar_error' })
    })
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'build it' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'apperror')
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    const partial = (detail.messages as Json[]).find((m) => m._partial === true)
    // TAL-315: the sections shown live (stderr, the exit code) survive the failed turn's reload.
    const view = { stderr: 'boom', exit_code: 2, outcome: { key: 'exit', tone: 'error', count: 2 } }
    expect((partial?.tool_calls as Json[]).map((c) => [c.id, c.done, c.is_error, c.duration, c.result, c.result_view])).toEqual([['call-make', true, true, 4, 'failed', view]])
    const scene = (detail.messages as Json[]).at(-1)?._anchor_activity_scene as Json
    expect((scene.activity_rows as Json[]).filter((r) => r.role === 'tool').map((r) => { const t = r.tool as Json; return [t.id, t.is_error, t.duration, t.result_view] })).toEqual([['call-make', true, 4, view]])
  })

  it('decides a live batch memory write\'s outcome from the whole arguments the sidecar forwards, shipping them only as the raw view (TAL-2335, TAL-2338)', async () => {
    const sid = await newSession(s)
    // The display snapshot holds `operations` as capped text; `raw_args` keeps it as the JSON text the server reads whole.
    const operations = [{ action: 'add', content: 'Prefers Postgres' }, { action: 'add', content: 'Works in UTC' }]
    const snapshot = { target: 'user', operations: JSON.stringify(operations).slice(0, 40) + '...' }
    sidecar.respond('chat.start', (_params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'memory', args: snapshot, tid: 'call-memory' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'memory', preview: 'Applied 2 operation(s).', args: snapshot, tid: 'call-memory', raw_args: { target: 'user', operations: JSON.stringify(operations) }, raw_result: { success: true, target: 'user', message: 'Applied 2 operation(s).' } } })
      return completed([{ role: 'assistant', content: 'Saved.' }])
    })
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'remember these' }))).stream_id)
    const live = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
    const complete = live.find((f) => f.event === 'tool_complete')?.data as Json
    expect((complete.result_view as Json).outcome).toEqual({ key: 'memory_added', tone: 'neutral', count: 2 })
    // TAL-2338: the whole arguments, nested JSON text read whole, as the row's raw view; the display snapshot stays the start frame's.
    expect(complete.raw_args).toBe(JSON.stringify({ target: 'user', operations }, null, 2))
    expect(complete.args).toEqual(snapshot)
  })

  it('judges live tool results by the Agent v0.22.3 shape and neutral rules, through a failed turn\'s reload (TAL-1261)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (_params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'delegate_task', args: {}, tid: 'call-fan' } })
      // The sidecar's bounded `raw_result` keeps a `results` batch as a list of items.
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'delegate_task', preview: 'interrupted', args: {}, tid: 'call-fan', raw_result: { results: [{ task_index: 0, error: 'interrupted' }, { task_index: 1, error: 'interrupted' }] } } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'skill_manage', args: {}, tid: 'call-skill' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'skill_manage', preview: 'refused', args: {}, tid: 'call-skill', raw_result: { success: false, error: 'Skill body exceeds the 20000 character limit.' } } })
      throw new SidecarError('provider exploded', { condition: 'sidecar_error' })
    })
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'fan out' }))).stream_id)
    const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'apperror')
    expect(frames.filter((f) => f.event === 'tool_complete').map((f) => [(f.data as Json).name, (f.data as Json).is_error])).toEqual([['delegate_task', true], ['skill_manage', false]])
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    const partial = (detail.messages as Json[]).find((m) => m._partial === true)
    expect((partial?.tool_calls as Json[]).map((c) => [c.id, c.is_error])).toEqual([['call-fan', true], ['call-skill', false]])
  })

  it('keeps an Anthropic tool_result call\'s live duration after reload', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'search_files', args: { pattern: 'TODO' }, tid: 'toolu-1' } })
      clock += 2.5
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'search_files', preview: 'denied', args: { pattern: 'TODO' }, tid: 'toolu-1', raw_result: { error: 'denied' } } })
      return completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu-1', name: 'search_files', input: { pattern: 'TODO' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu-1', content: '{"error": "denied"}' }] },
        { role: 'assistant', content: 'The search failed.' },
      ])
    })
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'search' }))).stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect((detail.tool_calls as Json[]).map((c) => [c.tid, c.is_error, c.duration])).toEqual([['toolu-1', true, 2.5]])
    const calls = (detail.messages as Json[]).find((m) => Array.isArray(m.tool_calls))?.tool_calls as Json[]
    expect(calls.map((c) => [c.id, c.done, c.is_error, c.duration])).toEqual([['toolu-1', true, true, 2.5]])
  })
})

describe('live metering and todo_state (TAL-397)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  let clock = 1_800_000_000
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar, now: () => clock })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Plan"', usage: null }))
  })
  afterAll(() => s.close())

  const turn = async (sid: string, message: string): Promise<SseFrame[]> => {
    const response = await post(s, '/api/chat/start', { session_id: sid, message })
    const body = await json(response)
    const admission = JSON.stringify({ body, logs: s.logs.slice(-20), methods: sidecar.calls.filter((call) => (call.params as Json).session_id === sid).map((call) => call.method) })
    expect(response.status, admission).toBe(200)
    expect(body.stream_id, admission).toEqual(expect.stringMatching(/\S/))
    const streamId = String(body.stream_id)
    return s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'stream_end')
  }
  const meterings = (frames: SseFrame[]): Json[] => frames.slice(0, frames.findIndex((f) => f.event === 'done')).filter((f) => f.event === 'metering').map((f) => f.data as Json)

  it('streams server-computed metering and todo_state during the turn and ends on the persisted values', async () => {
    const sid = await newSession(s)
    const todos = [{ id: '1', content: 'Write the test', status: 'completed' }, { id: '2', content: 'Fix the server', status: 'in_progress' }]
    const todoResult = JSON.stringify({ todos, summary: { total: 2, pending: 0, in_progress: 1, completed: 1, cancelled: 0 } })
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'token', data: { text: 'Planning ' } })
      clock += 0.5
      emit({ event: 'token', data: { text: 'now.' } })
      // The Agent's session counters after its first API call.
      emit({ event: 'usage', data: { prompt_tokens: 100, completion_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: 0.0005 } })
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'todo', args: {}, tid: 'call_todo' } })
      // `raw_result` caps nested values; the todo tool's full result rides as `todo_result`.
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'todo', preview: todoResult.slice(0, 20), args: {}, tid: 'call_todo', raw_result: { todos: todoResult.slice(9, 30), summary: '{}' }, todo_result: todoResult } })
      clock += 2
      emit({ event: 'token', data: { text: 'Done.' } })
      return completed([
        { role: 'user', content: str(params.user_message) },
        { role: 'assistant', content: 'Planning now.', tool_calls: [{ id: 'call_todo', type: 'function', function: { name: 'todo', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_todo', content: todoResult },
        { role: 'assistant', content: 'Done.' },
      ])
    })
    const frames = await turn(sid, 'plan it')
    const names = eventNames(frames)
    const done = frames.find((f) => f.event === 'done')?.data as Json
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json

    // Live metering: the first delta reports at once, a usage change reports before the next content frame.
    const live = meterings(frames)
    expect(live[0]).toMatchObject({ session_id: sid, usage: { input_tokens: 0, output_tokens: 0 }, tps: null, tps_available: false, estimated: false })
    const usageIdx = frames.findIndex((f) => f.event === 'metering' && ((f.data as Json).usage as Json).input_tokens === 100)
    expect(usageIdx).toBeGreaterThan(0)
    expect(usageIdx).toBeLessThan(names.indexOf('tool'))
    expect((frames[usageIdx]?.data as Json).usage).toEqual({ plan_gauge: null, input_tokens: 100, output_tokens: 10, estimated_cost: 0.0005, cache_read_tokens: 0, cache_write_tokens: 0 })

    // Live todo_state: the full list, before the turn settles, equal to the settled and reloaded snapshot.
    const todoFrame = frames.find((f) => f.event === 'todo_state')?.data as Json
    expect(names.indexOf('todo_state')).toBeGreaterThan(names.indexOf('tool_complete'))
    expect(names.indexOf('todo_state')).toBeLessThan(names.indexOf('done'))
    expect(todoFrame).toMatchObject({ session_id: sid, source: 'live', todos, summary: { total: 2, in_progress: 1 }, version: 1 })
    expect((done.session as Json).todo_state).toMatchObject({ todos: todoFrame.todos, summary: todoFrame.summary, version: todoFrame.version })
    expect(detail.todo_state).toMatchObject({ todos: todoFrame.todos, summary: todoFrame.summary, version: todoFrame.version })

    // The last metering frame before `done` carries the persisted counters and the persisted turn rate.
    const last = live[live.length - 1]!
    expect(last.usage).toEqual({ plan_gauge: null, input_tokens: detail.input_tokens, output_tokens: detail.output_tokens, estimated_cost: detail.estimated_cost, cache_read_tokens: detail.cache_read_tokens, cache_write_tokens: detail.cache_write_tokens })
    expect(last.usage).toMatchObject({ input_tokens: 120, output_tokens: 30, estimated_cost: 0.001 })
    const settledRow = (detail.messages as Json[]).filter((m) => m.role === 'assistant').at(-1)!
    expect(last).toMatchObject({ tps: settledRow._turnTps, tps_available: true, estimated: false })
    expect(last.tps).toBe((done.usage as Json).tps)
    // The todo tool's full result is server-only, like `raw_result`.
    expect(JSON.stringify(frames)).not.toContain('todo_result')
  })

  // Codex review on #329: a turn that errors or is cancelled after the Agent spent tokens and wrote todos must not roll back.
  const spent = { prompt_tokens: 300, completion_tokens: 40, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: 0.02 }
  it.each([
    ['an error', 'apperror', (): ChatResult => { throw new SidecarError('provider exploded', { condition: 'sidecar_error' }) }],
    ['a cancel', 'cancel', (): ChatResult => completed([], { status: 'cancelled', final_response: '', usage: spent })],
  ] as const)('keeps the live counters and todo list when the turn ends in %s', async (_label, terminal, end) => {
    const sid = await newSession(s)
    const todos = [{ id: '1', content: 'Survive the exit', status: 'in_progress' }]
    const todoResult = JSON.stringify({ todos, summary: { total: 1, in_progress: 1 } })
    sidecar.respond('chat.start', (_params, emit) => {
      emit({ event: 'usage', data: spent })
      // TAL-889: the Agent reports its canonical `todo_list`; the sidecar decides it is the todo tool by attaching `todo_result`.
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'todo_list', args: {}, tid: 'call_todo' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'todo_list', preview: 'x', args: {}, tid: 'call_todo', raw_result: {}, todo_result: todoResult } })
      clock += 1
      return end()
    })
    const frames = await turn(sid, 'then fail')
    const last = meterings(frames.concat({ event: 'done', data: {}, id: null, raw: '' })).at(-1)!
    expect(last.usage).toMatchObject({ input_tokens: 300, output_tokens: 40, estimated_cost: 0.02 })
    const terminalSession = (frames.find((f) => f.event === terminal)?.data as Json).session as Json
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    for (const session of [terminalSession, detail]) {
      expect(session).toMatchObject({ input_tokens: 300, output_tokens: 40, estimated_cost: 0.02 })
      expect(session.todo_state).toMatchObject({ todos })
    }
    // TAL-1121: the kept list names its turn, and the turn's terminal row carries the same id for a later cut to find.
    const stored = (await s.deps.sessionStore.load(sid))!
    const turnId = str((stored.extra[UNSETTLED_TODO_KEY] as Json).turn_id)
    expect(turnId).toMatch(/\S/)
    expect(stored.messages.some((m) => m._turn_id === turnId && m._error === true)).toBe(true)
  })

  // TAL-1121: a history cut that removes the turn which wrote the kept list ends that list; an older kept turn survives.
  it.each([
    ['clear', 5, (sid: string) => s.deps.sessions.clear(sid), undefined, 20],
    ['undo of the failed turn', 3, (sid: string) => s.deps.sessions.undo(sid), undefined, 20],
    ['undo of a later turn', 5, (sid: string) => s.deps.sessions.undo(sid), 'kept', 20],
    ['truncate before the write', 5, (sid: string) => s.deps.sessions.truncate(sid, 2), undefined, 20],
    ['truncate after the write', 5, (sid: string) => s.deps.sessions.truncate(sid, 4), 'kept', 20],
    ['truncate of an undated list', 5, (sid: string) => s.deps.sessions.truncate(sid, 4), undefined, 0],
  ] as const)('drops a kept todo list on %s only when the cut removes its turn', async (label, rows, cut, expected, keptAt) => {
    const sid = `kept-todo-${label.replace(/\W/g, '-')}`
    await s.deps.sessionStore.save(new Session({ session_id: sid, messages: [
      { role: 'user', content: 'plan', timestamp: 10 }, { role: 'assistant', content: 'ok', timestamp: 11 },
      { role: 'user', content: 'then fail', timestamp: 12 }, { role: 'assistant', content: 'later', timestamp: 30 },
      { role: 'user', content: 'again', timestamp: 31 },
    ].slice(0, rows), [UNSETTLED_TODO_KEY]: { todos: [{ id: '1', content: 'kept', status: 'in_progress' }], summary: {}, version: 1, ts: keptAt } }, { workspace: s.state, model: null }))
    await cut(sid)
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect(((detail.todo_state as Json | undefined)?.todos as Json[] | undefined)?.[0]?.content).toBe(expected)
  })

  // Codex review on #1189: a failed turn's terminal row is stamped in whole seconds; its fractional todo write still belongs to it.
  it.each([['its turn id', { turn_id: 'turn-a' }], ['a whole-second terminal row', {}]] as const)('keeps a retained failed turn\'s list across an undo by %s', async (label, identity) => {
    const sid = `kept-todo-retained-${label.replace(/\W/g, '-')}`
    await s.deps.sessionStore.save(new Session({ session_id: sid, messages: [
      { role: 'user', content: 'then fail', timestamp: 12 }, { role: 'assistant', content: '', _error: true, timestamp: 12, _turn_id: 'turn-a' },
      { role: 'user', content: 'again', timestamp: 31 }, { role: 'assistant', content: 'later', timestamp: 32 },
    ], [UNSETTLED_TODO_KEY]: { todos: [{ id: '1', content: 'kept', status: 'in_progress' }], summary: {}, version: 1, ts: 12.4, ...identity } }, { workspace: s.state, model: null }))
    await s.deps.sessions.undo(sid)
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    expect(((detail.todo_state as Json | undefined)?.todos as Json[] | undefined)?.[0]?.content).toBe('kept')
    expect(detail.todo_state).not.toHaveProperty('turn_id')
  })

  it('serves the running turn\'s live todo list in session detail before it settles', async () => {
    const sid = await newSession(s)
    const todos = [{ id: '1', content: 'Live task', status: 'in_progress' }]
    let release: () => void = () => undefined
    sidecar.respond('chat.start', async (params, emit) => {
      emit({ event: 'tool', data: { event_type: 'tool.started', name: 'todo', args: {}, tid: 'call_todo' } })
      emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name: 'todo', preview: 'x', args: {}, tid: 'call_todo', raw_result: {}, todo_result: JSON.stringify({ todos }) } })
      await new Promise<void>((resolve) => { release = resolve })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Done.' }])
    })
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'plan it' }))
    const streamId = String(start.stream_id)
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'todo_state')
    const detail = (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
    release()
    await s.sse(`/api/chat/stream?stream_id=${streamId}&after_event_id=${streamId}:0`, (f) => f.event === 'stream_end')
    expect(detail.active_stream_id).toBe(streamId)
    expect(detail.todo_state).toMatchObject({ todos, display_items: [{ id: '1', text: 'Live task', state: 'in_progress' }] })
  })

  it('throttles delta metering to once a second and reports the delta rate', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params, emit) => {
      for (let i = 0; i < 20; i += 1) emit({ event: 'token', data: { text: `t${String(i)} ` } })
      clock += 0.4
      emit({ event: 'reasoning', data: { text: 'still inside the window' } })
      clock += 0.6
      emit({ event: 'token', data: { text: 'end' } })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'end' }])
    })
    const live = meterings(await turn(sid, 'stream a lot'))
    // 22 deltas: the first reports at once, the rest of the window is throttled, the delta a second later reports 22/s.
    expect(live.slice(0, -1).map((m) => [m.tps, m.tps_available])).toEqual([[null, false], [22, true]])
  })
})

describe('the model that answered after a provider fallback (TAL-978)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Fallback"', usage: null }))
  })
  afterAll(() => s.close())

  const turn = async (sid: string, body: Json = {}): Promise<Json> => {
    const start = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'hello', ...body }))
    expect(start.stream_id).toBeTypeOf('string')
    const frames = await s.sse(`/api/chat/stream?stream_id=${String(start.stream_id)}`, (f) => f.event === 'stream_end')
    return (frames.find((f) => f.event === 'done')?.data as Json).session as Json
  }
  const detail = async (sid: string): Promise<Json> => (await json(await s.get(`/api/session?session_id=${sid}`))).session as Json
  const reply = (params: Json): Json[] => [{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'hi' }]
  /** The Agent's result after its fallback chain served the turn: the served route plus the primary model it requested. */
  const fallback = (): void => { sidecar.respond('chat.start', (params) => completed(reply(params), { model: 'fallback-model', provider: 'fallback-provider', requested_model: 'test-model' })) }

  it('records the served model and provider and ships them on the session payload', async () => {
    const sid = await newSession(s)
    fallback()
    const done = await turn(sid)
    expect(done).toMatchObject({ served_model: 'fallback-model', served_model_provider: 'fallback-provider' })
    expect(await detail(sid)).toMatchObject({ served_model: 'fallback-model', served_model_provider: 'fallback-provider' })
    // The conversation's own model is unchanged: the next turn asks for it again.
    expect((await detail(sid)).model).toBe(done.model)
  })

  it('clears both when the requested model answers the next turn', async () => {
    const sid = await newSession(s)
    fallback()
    await turn(sid)
    sidecar.respond('chat.start', (params) => completed(reply(params), { model: 'test-model', requested_model: 'test-model' }))
    expect(await turn(sid)).toMatchObject({ served_model: null, served_model_provider: null })
  })

  it('records nothing when a turn ends on a model the user picked mid-turn', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', async (params) => {
      expect((await json(await post(s, '/api/session/update', { session_id: sid, model: 'picked-mid-turn' }))).session).toMatchObject({ model: 'picked-mid-turn' })
      return completed(reply(params), { model: 'fallback-model', provider: 'fallback-provider', requested_model: 'test-model' })
    })
    expect(await turn(sid)).toMatchObject({ model: 'picked-mid-turn', served_model: null, served_model_provider: null })
  })

  it('leaves the recorded route alone on a voice turn, which runs on its own model', async () => {
    const sid = await newSession(s)
    fallback()
    await turn(sid)
    sidecar.respond('chat.start', (params) => completed(reply(params), { model: 'voice-model', requested_model: 'test-model' }))
    expect(await turn(sid, { voice_turn: true })).toMatchObject({ served_model: 'fallback-model', served_model_provider: 'fallback-provider' })
  })

  it('clears both when the session changes its model', async () => {
    const sid = await newSession(s)
    fallback()
    await turn(sid)
    const updated = (await json(await post(s, '/api/session/update', { session_id: sid, model: 'another-model' }))).session as Json
    expect(updated).toMatchObject({ model: 'another-model', served_model: null, served_model_provider: null })
    expect(await detail(sid)).toMatchObject({ served_model: null, served_model_provider: null })
  })
})

describe('chat streams, cancel, and error settlement', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => { sidecar = new FakeSidecar(); s = await bootTestServer({ sidecar }) })
  afterAll(() => s.close())
  const detail = async (sid: string): Promise<Json> => (await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json
  const messagesOf = async (sid: string): Promise<Json[]> => (await detail(sid)).messages as Json[]
  const start = async (sid: string, message: string): Promise<string> => {
    const res = await post(s, '/api/chat/start', { session_id: sid, message })
    expect(res.status, await res.clone().text()).toBe(200)
    return String((await json(res)).stream_id)
  }
  const frames = (streamId: string, until: (f: SseFrame) => boolean): Promise<SseFrame[]> => s.sse(`/api/chat/stream?stream_id=${streamId}&replay=1`, until)
  const terminal = (f: SseFrame): boolean => ['done', 'apperror', 'cancel'].includes(f.event)
  /** A turn that streams the given frames and then waits to be cancelled. */
  /** The events the Agent turn emits before the Stop; `cancelTurn` stops it only once the stream has carried each. */
  let emitted: string[] = []
  const cancellable = (emits: { event: string; data: Json }[]): void => {
    emitted = emits.map((e) => e.event)
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      for (const e of emits) emit(e)
      opts.signal?.addEventListener('abort', () => { resolve({ ...completed([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' }) })
    }))
  }
  const cancelTurn = async (sid: string, message = 'go'): Promise<{ streamId: string; frames: SseFrame[] }> => {
    const streamId = await start(sid, message)
    const pending = [...emitted]
    await frames(streamId, (f) => { const at = pending.indexOf(f.event); if (at >= 0) pending.splice(at, 1); return pending.length === 0 })
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    const out = await frames(streamId, (f) => f.event === 'cancel')
    return { streamId, frames: out }
  }

  it('two subscribers to one stream receive the identical token sequence', async () => {
    const sid = await newSession(s)
    let release: () => void = () => undefined
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      emit({ event: 'token', data: { text: 'one ' } })
      release = () => { emit({ event: 'token', data: { text: 'two' } }); resolve(completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'one two' }])) }
    }))
    const streamId = await start(sid, 'tabs')
    // Each tab holds the first token before the second is emitted.
    let subscribed = 0
    let bothSubscribed!: () => void
    const both = new Promise<void>((resolve) => { bothSubscribed = resolve })
    const tab = (): Promise<SseFrame[]> => {
      let counted = false
      return frames(streamId, (f) => {
        if (!counted && f.event === 'token') { counted = true; subscribed += 1; if (subscribed === 2) bothSubscribed() }
        return f.event === 'stream_end' || f.event === 'done'
      })
    }
    const tabs = Promise.all([tab(), tab()])
    await both
    release()
    const [a, b] = await tabs
    const tokens = (fs: SseFrame[]): string[] => fs.filter((f) => f.event === 'token').map((f) => String((f.data as Json).text))
    expect(tokens(a)).toEqual(['one ', 'two'])
    expect(tokens(b)).toEqual(tokens(a))
  })

  it('a stale approval id while another approval is live answers ok:false and leaves it pending', async () => {
    const sid = await newSession(s)
    sidecar.respond('approval.respond', () => ({ ok: true, resolved: 1, choice: 'once' }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      emit({ event: 'approval', data: { request_id: 'live-approval', pattern_key: 'rm', command: 'rm -rf x', tool_name: 'terminal', cwd: '' } })
      opts.signal?.addEventListener('abort', () => { resolve({ ...completed([{ role: 'user', content: str(params.user_message) }]), status: 'cancelled' }) })
    }))
    const streamId = await start(sid, 'dangerous')
    await s.sse(`/api/approval/stream?session_id=${sid}`, (f) => Boolean((f.data as Json).pending))
    const pendingBefore = await json(await s.get(`/api/approval/pending?session_id=${sid}`))
    expect(pendingBefore.pending_count).toBe(1)
    const res = await json(await post(s, '/api/approval/respond', { session_id: sid, choice: 'deny', approval_id: 'stale-other' }))
    expect(res.ok).toBe(false)
    expect(res).not.toHaveProperty('stale_cleared')
    expect((await json(await s.get(`/api/approval/pending?session_id=${sid}`))).pending_count).toBe(1)
    await s.get(`/api/chat/cancel?stream_id=${streamId}`)
    await frames(streamId, (f) => f.event === 'cancel')
  })

  it('cancel after reasoning only persists a partial carrying the reasoning', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'reasoning', data: { text: 'deep thought' } }])
    await cancelTurn(sid)
    const partial = (await messagesOf(sid)).find((m) => m._partial)
    expect(partial).toBeDefined()
    expect(String(partial?.reasoning)).toContain('deep thought')
  })

  it('reasoning and visible tokens both survive on the partial', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'reasoning', data: { text: 'why' } }, { event: 'token', data: { text: 'visible part' } }])
    await cancelTurn(sid)
    const partial = (await messagesOf(sid)).find((m) => m._partial)
    expect(partial).toMatchObject({ content: 'visible part' })
    expect(String(partial?.reasoning)).toContain('why')
  })

  it('live tool calls survive on the partial', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'ls' }, tid: 'call-1' } }, { event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'a b', args: { command: 'ls' }, tid: 'call-1', is_error: false } }])
    await cancelTurn(sid)
    const partial = (await messagesOf(sid)).find((m) => m._partial)
    expect(partial, JSON.stringify(await messagesOf(sid))).toBeDefined()
    expect(JSON.stringify(partial)).toContain('terminal')
  })

  it('tools with no text still yield a partial', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'tool', data: { event_type: 'tool.started', name: 'read_file', preview: null, args: { path: 'x' }, tid: 'call-2' } }])
    await cancelTurn(sid)
    expect((await messagesOf(sid)).some((m) => m._partial)).toBe(true)
  })

  it('cancel with nothing streamed leaves one cancel marker and no partial', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'status', data: { text: 'starting' } }])
    await cancelTurn(sid)
    const messages = await messagesOf(sid)
    expect(messages.some((m) => m._partial)).toBe(false)
    // TAL-364: one neutral Stop row — its outcome is the status, with no copy for clients to repeat.
    const stops = messages.filter((m) => m._error && m._terminal_state === 'cancelled')
    expect(stops).toHaveLength(1)
    expect(stops[0]?.content).toBe('')
    expect(stops[0]?._anchor_activity_scene).toMatchObject({ terminal_state: 'cancelled', final_answer: '' })
    expect(messages.at(-1)).toBe(stops[0])
  })

  it('a closed think block is stripped from the persisted partial', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'token', data: { text: '<think>hidden</think>shown' } }])
    await cancelTurn(sid)
    const partial = (await messagesOf(sid)).find((m) => m._partial)
    expect(String(partial?.content)).toBe('shown')
    expect(String(partial?.content)).not.toContain('hidden')
  })

  it('an unclosed think block leaves nothing visible, so no partial is saved', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'token', data: { text: '<think>still thinking' } }])
    await cancelTurn(sid)
    const messages = await messagesOf(sid)
    expect(messages.some((m) => m._partial && String(m.content).trim())).toBe(false)
    expect(messages.at(-1)).toMatchObject({ _error: true })
  })

  it('the terminal cancel frame carries the settled session snapshot', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'reasoning', data: { text: 'r' } }, { event: 'token', data: { text: 'partial text' } }])
    const { frames: out } = await cancelTurn(sid)
    const cancel = out.find((f) => f.event === 'cancel')?.data as Json
    expect(cancel).toMatchObject({ type: 'cancelled', status: 'cancelled', session_id: sid })
    const last = ((cancel.session as Json).messages as Json[]).find((m) => m._partial)
    expect(last).toMatchObject({ content: 'partial text' })
    expect(String(last?.reasoning)).toContain('r')
  })

  it('a second cancel does not add a second marker', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'token', data: { text: 'p' } }])
    const { streamId } = await cancelTurn(sid)
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).ok).toBe(true)
    const messages = await messagesOf(sid)
    expect(messages.filter((m) => m._error && m._terminal_state === 'cancelled')).toHaveLength(1)
    expect(messages.findIndex((m) => m._partial)).toBeLessThan(messages.findIndex((m) => m._error))
  })

  it('cancelling a finished turn changes nothing', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'finished' }]))
    const streamId = await start(sid, 'quick')
    await frames(streamId, terminal)
    const before = await messagesOf(sid)
    expect(await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).toMatchObject({ ok: true, cancelled: false })
    expect(await messagesOf(sid)).toEqual(before)
  })

  it('keeps a published completion final when the usage sync after it rejects (TAL-2313)', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'finished' }]))
    vi.spyOn(s.deps.turns.deps, 'syncUsage').mockRejectedValueOnce(new Error('usage store down'))
    const relay = vi.spyOn(s.deps.turns.deps, 'onTerminal')
    const log = vi.spyOn(s.deps.turns.deps, 'log')
    try {
      const streamId = await start(sid, 'quick')
      await s.deps.turns.finished(streamId)
      const replay = await frames(streamId, (f) => f.event === 'stream_end' || f.event === 'apperror')
      expect(eventNames(replay).filter((e) => ['done', 'apperror', 'cancel', 'stream_end'].includes(e))).toEqual(['done', 'stream_end'])
      expect(await json(await s.get(`/api/chat/stream/status?stream_id=${streamId}`))).toMatchObject({ active: false, activity_phase: 'completed', journal: { last_event: 'stream_end', terminal: true, terminal_state: 'completed' } })
      expect(relay.mock.calls.filter(([id]) => id === streamId).map(([, phase]) => phase)).toEqual(['completed'])
      expect((await messagesOf(sid)).filter((m) => m._error)).toEqual([])
      expect(log.mock.calls.some(([line]) => line.includes('usage store down'))).toBe(true)
    } finally { vi.restoreAllMocks() }
  })

  /** Runs one turn to an answer; `takeOver` changes the chat while the worker holds that answer, before its settlement. */
  const answerAfter = async (takeOver: (sid: string, turnId: string) => Promise<void>): Promise<{ saved: Session; terminals: unknown[] }> => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'the answer' }]))
    const service = s.deps.sessions
    const read = service.settlementRead.bind(service)
    const spy = vi.spyOn(service, 'settlementRead').mockImplementation(async (session) => {
      const rows = await read(session)
      spy.mockRestore()
      await takeOver(sid, session.active_stream_id!)
      return rows
    })
    onTestFinished(() => { spy.mockRestore() })
    const streamId = await start(sid, 'first')
    await s.deps.turns.finished(streamId)
    const replay = await frames(streamId, terminal)
    return { saved: (await s.deps.sessionStore.load(sid))!, terminals: replay.filter(terminal).map((f) => [f.event, (f.data as Json).terminal_state]) }
  }
  const change = async (sid: string, apply: (session: Session) => void): Promise<void> => {
    const stored = await s.deps.sessionStore.get(sid)
    apply(stored)
    await s.deps.sessionStore.save(stored)
  }

  it('a reply that finishes after a later turn took its chat is saved before that turn, which keeps its state (TAL-3600)', async () => {
    const owner = 'successor-stream'
    onTestFinished(() => { s.deps.registry.activeRuns.delete(owner); s.deps.registry.liveIds.delete(owner) })
    const { saved, terminals } = await answerAfter((sid) => change(sid, (stored) => {
      s.deps.registry.liveIds.add(owner)
      s.deps.registry.activeRuns.set(owner, { stream_id: owner, session_id: sid, started_at: Date.now() / 1000, phase: 'running', workspace: s.state, model: null, provider: null, ephemeral: false })
      Object.assign(stored, { active_stream_id: owner, title: 'Renamed elsewhere', pending_user_message: 'next', context_messages: [{ role: 'user', content: 'its context' }] })
      stored.messages.push({ role: 'user', content: 'next', message_id: 'next', _turn_id: owner })
    }))
    expect(terminals).toEqual([['done', 'completed']])
    expect(saved).toMatchObject({ active_stream_id: owner, title: 'Renamed elsewhere', pending_user_message: 'next', context_messages: [{ content: 'its context' }] })
    expect(saved.messages.map((m) => m.content)).toEqual(['first', 'the answer', 'next'])
  })

  it('a reply that finishes after another settlement recorded its turn as interrupted replaces that record (TAL-3600)', async () => {
    const { saved, terminals } = await answerAfter((sid, turnId) => change(sid, (stored) => {
      clearPendingTurn(stored)
      stored.messages.push({ role: 'user', content: 'first', message_id: promptMessageId(turnId), _turn_id: turnId }, { role: 'assistant', content: '**Interrupted:** gone.', _error: true, _terminal_state: 'interrupted', _turn_id: turnId })
    }))
    expect(terminals).toEqual([['done', 'completed']])
    expect(saved.messages.map((m) => [m.content, m._error ?? false])).toEqual([['first', false], ['the answer', false]])
    expect(saved.context_messages.map((m) => m.content)).toEqual(['first', 'the answer'])
  })

  it('a reply that finishes after its chat was cleared is not saved, and its stream ends interrupted (TAL-2313)', async () => {
    const { saved, terminals } = await answerAfter(async (sid) => {
      await change(sid, clearPendingTurn)
      await s.deps.sessions.clear(sid)
    })
    expect(terminals).toEqual([['apperror', 'interrupted']])
    expect(saved.messages).toEqual([])
  })

  it('a follow-up started once a turn\'s terminal frame is journaled is admitted (TAL-1840)', async () => {
    // A replaying subscriber reads the terminal frame from the journal while its append still settles (a terminal row
    // waits for its fsync); the hook starts the follow-up there, before the worker resumes.
    let armed: string | null = null
    const admitted: Record<string, number> = {}
    const followUps: string[] = []
    const journal = s.deps.journal
    const writer = journal.writer.bind(journal)
    const spy = vi.spyOn(journal, 'writer').mockImplementation(async (sid, streamId) => {
      const w = await writer(sid, streamId)
      const append = w.appendSseEvent.bind(w)
      w.appendSseEvent = async (event, payload, meta) => {
        const row = append(event, payload, meta)
        if (sid === armed && ['done', 'cancel', 'apperror'].includes(event)) {
          armed = null
          const res = await post(s, '/api/chat/start', { session_id: sid, message: 'follow-up' })
          admitted[event] = res.status
          if (res.status === 200) followUps.push(String((await json(res)).stream_id))
        }
        return row
      }
      return w
    })
    try {
      const outcomes: [string, Partial<ChatResult>][] = [['done', {}], ['cancel', { status: 'cancelled' }], ['apperror', { status: 'error', failed: true, error: 'provider exploded' }]]
      for (const [event, extra] of outcomes) {
        const sid = await newSession(s)
        sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'answer' }], str(params.user_message) === 'follow-up' ? {} : extra))
        armed = sid
        const streamId = await start(sid, 'first')
        await s.deps.turns.finished(streamId)
        expect(admitted[event], event).toBe(200)
      }
      for (const streamId of followUps) await s.deps.turns.finished(streamId)
    } finally { spy.mockRestore() }
  })

  it('/api/chat/start answers without waiting for the last-workspace write (TAL-3140)', async () => {
    const sid = await newSession(s)
    const write = deferred()
    let writing = false
    const setLastWorkspace = s.deps.workspaces.setLastWorkspace.bind(s.deps.workspaces)
    const spy = vi.spyOn(s.deps.workspaces, 'setLastWorkspace').mockImplementation(async (...args) => { writing = true; await write.promise; return setLastWorkspace(...args) })
    try {
      sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'ok' }]))
      let answer: Json | null = null
      void post(s, '/api/chat/start', { session_id: sid, message: 'hi' }).then(async (res) => { answer = await json(res) })
      await vi.waitFor(() => { expect(answer).toMatchObject({ stream_id: expect.any(String) as unknown }) })
      expect(writing).toBe(true)
      write.resolve()
      await s.deps.turns.finished(String(answer!.stream_id))
    } finally { write.resolve(); spy.mockRestore() }
  })

  it('a token reaches the live stream before its journal row is written, and later frames wait for it (TAL-3140)', async () => {
    const sid = await newSession(s)
    const tokenRows = deferred()
    let released = false
    // Resolves once a frame journaled after a token has its own row written.
    let afterToken: (() => void) | null = null
    const nextWritten = new Promise<void>((resolve) => { afterToken = resolve })
    const journal = s.deps.journal
    const writer = journal.writer.bind(journal)
    const spy = vi.spyOn(journal, 'writer').mockImplementation(async (sessionId, streamId) => {
      const w = await writer(sessionId, streamId)
      // Every token row's write is held, whichever writer call journals it.
      type Stage = (this: typeof w, ...args: Parameters<typeof w.stageSseEvent>) => ReturnType<typeof w.stageSseEvent>
      const stage: Stage = Reflect.get(w, 'stageSseEvent')
      let tokens = false
      w.stageSseEvent = (event, payload, meta) => {
        const row = stage.call(w, event, payload, meta)
        tokens = true
        return { event: row.event, written: tokenRows.promise.then(() => row.written) }
      }
      const append = w.appendSseEvent.bind(w)
      w.appendSseEvent = async (event, payload, meta) => {
        if (event === 'token') { tokens = true; await tokenRows.promise }
        const row = await append(event, payload, meta)
        if (tokens && event !== 'token') afterToken?.()
        return row
      }
      return w
    })
    // Each frame the live stream sends, and whether the token rows were written when it went.
    const sent: { event: string; data: unknown; id: string | null; released: boolean }[] = []
    // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with the captured receiver below
    const put = StreamChannel.prototype.put
    const puts = vi.spyOn(StreamChannel.prototype, 'put').mockImplementation(function (this: StreamChannel, item) {
      sent.push({ event: item[0], data: item[1], id: item[2], released })
      put.call(this, item)
    })
    try {
      sidecar.respond('chat.start', (params, emit) => {
        emit({ event: 'token', data: { text: 'Hel' } })
        emit({ event: 'token', data: { text: 'lo' } })
        return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Hello' }])
      })
      const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'hi' }))).stream_id)
      const ours = () => sent.filter((frame) => frame.id?.startsWith(`${streamId}:`))
      // The token goes out with its row's id while that row is unwritten.
      await vi.waitFor(() => { expect(ours().filter((frame) => frame.event === 'token')).toEqual([{ event: 'token', data: { text: 'Hel' }, id: expect.any(String) as unknown, released: false }]) })
      await nextWritten
      released = true
      tokenRows.resolve()
      await s.deps.turns.finished(streamId)
      // Every later journaled frame, the outcome included, went out only once the token rows were written.
      const after = ours().slice(ours().findIndex((frame) => frame.event === 'token') + 1)
      expect(after.filter((frame) => frame.event !== 'token' && !frame.released)).toEqual([])
      // Live order is journal order, ids included.
      const journaled = (await journal.readRunEvents(sid, streamId)).map((row) => [row.event, row.event_id])
      expect(ours().map((frame) => [frame.event, frame.id])).toEqual(journaled)
      expect(journaled.filter(([event]) => event === 'token')).toHaveLength(2)
      expect(journaled.map(([event]) => event)).toContain('done')
      expect(journaled.at(-1)?.[0]).toBe('stream_end')
    } finally { puts.mockRestore(); spy.mockRestore() }
  })

  /** Resolves once the next settling worker has read its settlement: it holds its Agent result and next waits on any Stop's interrupt. */
  const settlementReached = (): { reached: Promise<void> } => {
    const service = s.deps.sessions
    const read = service.settlementRead.bind(service)
    let reach!: () => void
    const reached = new Promise<void>((resolve) => { reach = resolve })
    const spy = vi.spyOn(service, 'settlementRead').mockImplementation(async (session) => { const rows = await read(session); spy.mockRestore(); reach(); return rows })
    return { reached }
  }
  /** TAL-364: a completed first turn, so the stopped turn has earlier context to keep. Returns that context. */
  const earlierTurn = async (sid: string): Promise<Json[]> => {
    let sent = ''
    sidecar.respond('chat.start', (params) => { sent = str(params.user_message); return completed([{ role: 'user', content: sent }, { role: 'assistant', content: 'I will inspect it.' }]) })
    await frames(await start(sid, 'Inspect the deployment'), terminal)
    return [{ role: 'user', content: sent }, { role: 'assistant', content: 'I will inspect it.' }]
  }
  /** TAL-364: the `conversation_history` the follow-up turn's actual `chat.start` request carries. */
  const nextHistory = async (sid: string): Promise<Json[]> => {
    let history: Json[] = []
    sidecar.respond('chat.start', (params) => { history = params.conversation_history; return completed([...history, { role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'next answer' }]) })
    await frames(await start(sid, 'What next?'), terminal)
    return history
  }
  /** TAL-364: a turn that streams `emits`, then blocks until it is aborted; resolves with the prompt the Agent received. */
  const blockingTurn = (emits: { event: string; data: Json }[]): Promise<string> => new Promise((started) => {
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      for (const e of emits) emit(e)
      started(str(params.user_message))
      opts.signal?.addEventListener('abort', () => { resolve({ ...completed([]), status: 'cancelled' }) })
    }))
  })
  const toolCall: Json = { role: 'assistant', content: '', tool_calls: [{ id: 'call-rollout', type: 'function', function: { name: 'terminal', arguments: '{"command":"kubectl get pods"}' } }] }
  const toolResult: Json = { role: 'tool', name: 'terminal', tool_call_id: 'call-rollout', content: 'api-7d9f Ready; worker-2 CrashLoopBackOff' }
  const toolFrames = [
    { event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'kubectl get pods' }, tid: 'call-rollout' } },
    { event: 'tool_complete', data: { event_type: 'tool.completed', name: 'terminal', preview: 'worker-2 CrashLoopBackOff', args: { command: 'kubectl get pods' }, tid: 'call-rollout', is_error: false } },
  ]

  it('Stop keeps the completed tool work and unfinished prose in the next model request (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, toolCall, toolResult] }))
    const started = blockingTurn([{ event: 'reasoning', data: { text: 'private chain of thought' } }, ...toolFrames, { event: 'token', data: { text: 'The rollout issue is worker-2, and I was preparing the fix.' } }])
    const streamId = await start(sid, 'Check the rollout and fix what you find')
    prompt = await started
    await frames(streamId, (f) => f.event === 'token')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    const cancel = (await frames(streamId, (f) => f.event === 'cancel')).find((f) => f.event === 'cancel')?.data as Json
    // The terminal snapshot and a reload keep the visible work.
    for (const rows of [(cancel.session as Json).messages as Json[], await messagesOf(sid)]) {
      expect(rows.findLast((m) => m._partial)).toMatchObject({ content: 'The rollout issue is worker-2, and I was preparing the fix.' })
    }
    const history = await nextHistory(sid)
    expect(history).toEqual([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'assistant', content: 'The rollout issue is worker-2, and I was preparing the fix.' }])
    expect(JSON.stringify(history)).not.toMatch(/Task cancelled|Stopped|private chain of thought/)
  })

  it('Stop during streamed prose keeps the prompt and the prose when the Agent has no checkpoint yet (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    const started = blockingTurn([{ event: 'reasoning', data: { text: 'hidden reasoning' } }, { event: 'token', data: { text: 'Half of the ' } }, { event: 'token', data: { text: 'answer' } }])
    const streamId = await start(sid, 'Explain the outage')
    const prompt = await started
    await frames(streamId, (f) => f.event === 'token')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    const history = await nextHistory(sid)
    expect(history).toEqual([...earlier, { role: 'user', content: prompt }, { role: 'assistant', content: 'Half of the answer' }])
    // A second follow-up and a process restart (the session reloaded from disk) keep the same context.
    s.deps.sessionStore.sessions.delete(sid)
    expect((await nextHistory(sid)).slice(0, history.length)).toEqual(history)
  })

  it('Stop with no stream subscriber still checkpoints the Agent\'s canonical work (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, { role: 'assistant', content: 'The detached worker completed its audit.' }] }))
    const started = blockingTurn([])
    const streamId = await start(sid, 'Inspect the detached worker')
    prompt = await started
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    // Admission stays busy until the cancelled worker unwinds, even without a stream subscriber.
    await s.deps.turns.finished(streamId)
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, { role: 'assistant', content: 'The detached worker completed its audit.' }])
  })

  it('Stop before any output or during reasoning keeps the earlier context without replaying the prompt or the reasoning (TAL-364)', async () => {
    for (const emits of [[], [{ event: 'reasoning', data: { text: 'private reasoning only' } }]]) {
      const sid = await newSession(s)
      const earlier = await earlierTurn(sid)
      sidecar.respond('chat.interrupt', () => ({ ok: true }))
      const started = blockingTurn(emits)
      const streamId = await start(sid, 'Never mind')
      await started
      expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
      await frames(streamId, (f) => f.event === 'cancel')
      expect(await nextHistory(sid)).toEqual(earlier)
    }
  })

  it('Stop during a tool call keeps completed results and never invents a result for the interrupted call (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    const pending: Json = { role: 'assistant', content: '', tool_calls: [{ id: 'call-pending', type: 'function', function: { name: 'terminal', arguments: '{"command":"sleep 600"}' } }] }
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, toolCall, toolResult, pending] }))
    const started = blockingTurn([...toolFrames, { event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'sleep 600' }, tid: 'call-pending' } }])
    const streamId = await start(sid, 'Check the rollout')
    prompt = await started
    await frames(streamId, (f) => f.event === 'tool' && (f.data as Json).tid === 'call-pending')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    // The completed result ends on the Agent's own closing boundary, so the next prompt never follows a tool row.
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'assistant', content: 'Operation interrupted.' }])
  })

  it('Stop keeps a native image prompt when the Agent has no checkpoint yet (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    sidecar.respond('text.image_mode', () => ({ mode: 'native', reason: 'test', supports_vision: true }))
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    const path = join(s.workspace, 'stop-shot.png')
    writeFileSync(path, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]))
    const started = new Promise<unknown>((received) => {
      sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
        emit({ event: 'token', data: { text: 'The chart shows' } })
        received(params.user_message)
        opts.signal?.addEventListener('abort', () => { resolve({ ...completed([]), status: 'cancelled' }) })
      }))
    })
    const res = await post(s, '/api/chat/start', { session_id: sid, message: 'Describe this', attachments: [{ path, mime: 'image/png', name: 'stop-shot.png' }] })
    const streamId = String((await json(res)).stream_id)
    const prompt = await started
    expect(prompt).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image_url' })]))
    await frames(streamId, (f) => f.event === 'token')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, { role: 'assistant', content: 'The chart shows' }])
  })

  it('Stop keeps a tool_use call and its tool_use_id result as a pair in the next request (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    const useCall: Json = { role: 'assistant', content: [{ type: 'text', text: 'Checking pods.' }, { type: 'tool_use', id: 'use-1', name: 'terminal', input: { command: 'kubectl get pods' } }] }
    const useResult: Json = { role: 'tool', tool_use_id: 'use-1', content: 'worker-2 CrashLoopBackOff' }
    const pendingUse: Json = { role: 'assistant', content: [{ type: 'tool_use', id: 'use-2', name: 'terminal', input: { command: 'sleep 600' } }] }
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, useCall, useResult, pendingUse] }))
    const started = blockingTurn(toolFrames)
    const streamId = await start(sid, 'Check the rollout')
    prompt = await started
    await frames(streamId, (f) => f.event === 'tool_complete')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    // The completed call keeps its result; the unanswered one is dropped; the turn closes before the next prompt.
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, useCall, useResult, { role: 'assistant', content: 'Operation interrupted.' }])
  })

  it('Stop closes a checkpoint that ends on a user-form tool_result (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    const useCall: Json = { role: 'assistant', content: [{ type: 'tool_use', id: 'use-u', name: 'terminal', input: { command: 'kubectl get pods' } }] }
    const useResult: Json = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'use-u', content: 'worker-2 CrashLoopBackOff' }] }
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, useCall, useResult] }))
    const started = blockingTurn(toolFrames)
    const streamId = await start(sid, 'Check the rollout')
    prompt = await started
    await frames(streamId, (f) => f.event === 'tool_complete')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, useCall, useResult, { role: 'assistant', content: 'Operation interrupted.' }])
  })

  /** TAL-739: the Agent's max-iterations summary request, the user row it appends before its summary call. */
  const REQUEST = 'You have reached the maximum number of tool-calling iterations. Summarize what you did without calling tools.'
  const hasRequest = (rows: Json[]): boolean => rows.some((m) => JSON.stringify(m.content ?? '').includes(REQUEST))

  it('Stop during the max-iterations summary keeps the tool work and drops the summary request (TAL-739)', async () => {
    for (const prose of ['', 'Pods checked; worker-2 is crash looping.']) {
      const sid = await newSession(s)
      const earlier = await earlierTurn(sid)
      let prompt = ''
      sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'user', content: REQUEST }], max_iterations_summary_request: REQUEST }))
      const started = blockingTurn([...toolFrames, ...(prose ? [{ event: 'token', data: { text: prose } }] : [])])
      const streamId = await start(sid, 'Check the rollout')
      prompt = await started
      await frames(streamId, (f) => f.event === (prose ? 'token' : 'tool_complete'))
      expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
      const cancel = (await frames(streamId, (f) => f.event === 'cancel')).find((f) => f.event === 'cancel')?.data as Json
      for (const rows of [(cancel.session as Json).messages as Json[], await messagesOf(sid)]) expect(hasRequest(rows)).toBe(false)
      expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'assistant', content: prose || 'Operation interrupted.' }])
    }
  })

  it('Stop keeps a prompt whose own text equals the summary request (TAL-739)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, toolCall, toolResult], max_iterations_summary_request: REQUEST }))
    const started = blockingTurn(toolFrames)
    const streamId = await start(sid, REQUEST)
    prompt = await started
    await frames(streamId, (f) => f.event === 'tool_complete')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    expect((await messagesOf(sid)).filter((m) => m.role === 'user' && m.content === REQUEST)).toHaveLength(1)
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'assistant', content: 'Operation interrupted.' }])
  })

  it('a cancelled result without an interrupt checkpoint drops the summary request too (TAL-739)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    const started = new Promise<string>((received) => {
      sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
        for (const e of toolFrames) emit(e)
        const prompt = str(params.user_message)
        received(prompt)
        opts.signal?.addEventListener('abort', () => { resolve({ ...completed([...params.conversation_history, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'user', content: REQUEST }]), status: 'cancelled', max_iterations_summary_request: REQUEST }) })
      }))
    })
    const streamId = await start(sid, 'Check the rollout')
    const prompt = await started
    await frames(streamId, (f) => f.event === 'tool_complete')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await s.deps.turns.finished(streamId)
    expect(hasRequest(await messagesOf(sid))).toBe(false)
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'assistant', content: 'Operation interrupted.' }])
  })

  it('Stop keeps a checkpoint that ends on a steer the Agent applied (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    const steer: Json = { role: 'user', content: 'Prefer the staging cluster', display_kind: 'steer' }
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, toolCall, toolResult, steer] }))
    const started = blockingTurn(toolFrames)
    const streamId = await start(sid, 'Check the rollout')
    prompt = await started
    await frames(streamId, (f) => f.event === 'tool_complete')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'user', content: 'Prefer the staging cluster' }, { role: 'assistant', content: 'Operation interrupted.' }])
  })

  it('Stop during a tool_use call keeps no reasoning left behind by the unanswered call (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    const thinkingCall: Json = { role: 'assistant', content: [{ type: 'thinking', thinking: 'private plan' }, { type: 'tool_use', id: 'use-open', name: 'terminal', input: { command: 'sleep 600' } }] }
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, thinkingCall] }))
    const started = blockingTurn([{ event: 'tool', data: { event_type: 'tool.started', name: 'terminal', preview: null, args: { command: 'sleep 600' }, tid: 'use-open' } }])
    const streamId = await start(sid, 'Wait for it')
    prompt = await started
    await frames(streamId, (f) => f.event === 'tool')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    // Nothing usable was captured: the earlier context stays, the prompt is not replayed, and the reasoning never enters.
    expect(await nextHistory(sid)).toEqual(earlier)
  })

  it('a repeated prompt never matches the earlier turn in a stale Agent result (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    // The Agent stops before it publishes this turn: its result holds only the earlier transcript, whose prompt has the same text.
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      prompt = str(params.user_message)
      emit({ event: 'token', data: { text: 'Looking again now' } })
      opts.signal?.addEventListener('abort', () => { resolve({ ...completed(earlier), status: 'cancelled' }) })
    }))
    const streamId = await start(sid, 'Inspect the deployment')
    await frames(streamId, (f) => f.event === 'token')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    await s.deps.turns.finished(streamId)
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, { role: 'assistant', content: 'Looking again now' }])
  })

  it('a worker result that settles the cancel before the interrupt reply writes one marker and keeps the pre-Stop checkpoint (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    let finish: () => void = () => undefined
    // The worker's result lands first and carries a tool the Agent finished while unwinding; the interrupt's snapshot
    // (taken before the Stop was signalled) arrives after it and is still the boundary.
    const lateCall: Json = { role: 'assistant', content: '', tool_calls: [{ id: 'call-unwind', type: 'function', function: { name: 'terminal', arguments: '{}' } }] }
    const lateResult: Json = { role: 'tool', name: 'terminal', tool_call_id: 'call-unwind', content: 'finished while unwinding' }
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      prompt = str(params.user_message)
      for (const e of toolFrames) emit(e)
      finish = () => { resolve({ ...completed([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, lateCall, lateResult, { role: 'assistant', content: 'Operation interrupted.' }]), status: 'cancelled' }) }
    }))
    const settling = settlementReached()
    let interrupts = 0
    sidecar.respond('chat.interrupt', async () => {
      interrupts += 1
      finish()
      await settling.reached
      return { ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, toolCall, toolResult] }
    })
    const streamId = await start(sid, 'Check the rollout')
    await frames(streamId, (f) => f.event === 'tool_complete')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))
    expect(interrupts).toBeGreaterThanOrEqual(1)
    expect((await messagesOf(sid)).filter((m) => m._error)).toHaveLength(1)
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'assistant', content: 'Operation interrupted.' }])
  })

  it('a second Stop while the first interrupt is in flight keeps the first Stop\'s checkpoint (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    let finish: () => void = () => undefined
    const lateCall: Json = { role: 'assistant', content: '', tool_calls: [{ id: 'call-unwind-2', type: 'function', function: { name: 'terminal', arguments: '{}' } }] }
    const lateResult: Json = { role: 'tool', name: 'terminal', tool_call_id: 'call-unwind-2', content: 'finished while unwinding' }
    sidecar.respond('chat.start', (params, emit) => new Promise((resolve) => {
      prompt = str(params.user_message)
      for (const e of toolFrames) emit(e)
      finish = () => { resolve({ ...completed([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, lateCall, lateResult, { role: 'assistant', content: 'Operation interrupted.' }]), status: 'cancelled' }) }
    }))
    let interrupts = 0
    let firstReply: (reply: SidecarResult<'chat.interrupt'>) => void = () => undefined
    let interrupted!: () => void
    const firstInterrupt = new Promise<void>((resolve) => { interrupted = resolve })
    // The first Stop's snapshot is slow to arrive; a duplicate Stop's interrupt finds the run unwinding and has none.
    sidecar.respond('chat.interrupt', () => {
      interrupts += 1
      if (interrupts === 1) return new Promise((resolve) => { firstReply = resolve; interrupted() })
      return { ok: false, reason: 'not_running' }
    })
    // A Stop reaches its interrupt synchronously once it enters `stop`, so the second entry has joined (or issued) one.
    const turns = s.deps.turns as unknown as { stop: (...args: unknown[]) => Promise<unknown> }
    const stop = turns.stop.bind(turns)
    let stops = 0
    let secondStop!: () => void
    const secondJoined = new Promise<void>((resolve) => { secondStop = resolve })
    const stopSpy = vi.spyOn(turns, 'stop').mockImplementation((...args: unknown[]) => { const out = stop(...args); stops += 1; if (stops === 2) secondStop(); return out })
    const settling = settlementReached()
    try {
      const streamId = await start(sid, 'Check the rollout')
      await frames(streamId, (f) => f.event === 'tool_complete')
      const first = s.get(`/api/chat/cancel?stream_id=${streamId}`)
      await firstInterrupt
      const second = s.get(`/api/chat/cancel?stream_id=${streamId}`)
      await secondJoined
      finish()
      await settling.reached
      firstReply({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, toolCall, toolResult] })
      await Promise.all([first, second])
      await s.deps.turns.finished(streamId)
    } finally { stopSpy.mockRestore() }
    expect((await messagesOf(sid)).filter((m) => m._error)).toHaveLength(1)
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'assistant', content: 'Operation interrupted.' }])
  })

  it('the worker\'s canonical result replaces the fallback context when the interrupt reply failed (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    sidecar.respond('chat.interrupt', () => { throw new SidecarError('interrupt timed out', { condition: 'sidecar_error' }) })
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      prompt = str(params.user_message)
      for (const e of toolFrames) emit(e)
      opts.signal?.addEventListener('abort', () => { resolve({ ...completed([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'assistant', content: 'Operation interrupted.' }]), status: 'cancelled' }) })
    }))
    const streamId = await start(sid, 'Check the rollout')
    await frames(streamId, (f) => f.event === 'tool_complete')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    await s.deps.turns.finished(streamId)
    expect((await messagesOf(sid)).filter((m) => m._error)).toHaveLength(1)
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'assistant', content: 'Operation interrupted.' }])
  })

  it('work the Agent finishes after a checkpointed Stop stays out of the next request (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let prompt = ''
    const lateCall: Json = { role: 'assistant', content: '', tool_calls: [{ id: 'call-late', type: 'function', function: { name: 'terminal', arguments: '{"command":"kubectl rollout restart"}' } }] }
    const lateResult: Json = { role: 'tool', name: 'terminal', tool_call_id: 'call-late', content: 'restarted after the Stop' }
    sidecar.respond('chat.interrupt', () => ({ ok: true, checkpoint: [...earlier, { role: 'user', content: prompt }, toolCall, toolResult] }))
    sidecar.respond('chat.start', (params, emit, opts) => new Promise((resolve) => {
      prompt = str(params.user_message)
      for (const e of toolFrames) emit(e)
      opts.signal?.addEventListener('abort', () => { resolve({ ...completed([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, lateCall, lateResult, { role: 'assistant', content: 'Operation interrupted.' }]), status: 'cancelled' }) })
    }))
    const streamId = await start(sid, 'Check the rollout')
    await frames(streamId, (f) => f.event === 'tool_complete')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
    await frames(streamId, (f) => f.event === 'cancel')
    await s.deps.turns.finished(streamId)
    expect(await nextHistory(sid)).toEqual([...earlier, { role: 'user', content: prompt }, toolCall, toolResult, { role: 'assistant', content: 'Operation interrupted.' }])
  })

  it('an eager-saved prompt is not repeated in a stopped turn\'s context (TAL-364)', async () => {
    const turns = s.deps.turns as unknown as { deps: { saveMode: () => 'deferred' | 'eager' } }
    const original = turns.deps.saveMode
    turns.deps.saveMode = () => 'eager'
    try {
      const sid = await newSession(s)
      sidecar.respond('chat.interrupt', () => ({ ok: true }))
      const started = blockingTurn([{ event: 'token', data: { text: 'Half of the answer' } }])
      const streamId = await start(sid, 'Explain the outage')
      const prompt = await started
      await frames(streamId, (f) => f.event === 'token')
      expect((await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).cancelled).toBe(true)
      await frames(streamId, (f) => f.event === 'cancel')
      expect((await messagesOf(sid)).filter((m) => m.role === 'user')).toHaveLength(1)
      expect(await nextHistory(sid)).toEqual([{ role: 'user', content: prompt }, { role: 'assistant', content: 'Half of the answer' }])
    } finally {
      turns.deps.saveMode = original
    }
  })

  it('an eager-saved prompt is not repeated in the first turn\'s history (TAL-578)', async () => {
    const turns = s.deps.turns as unknown as { deps: { saveMode: () => 'deferred' | 'eager' } }
    const original = turns.deps.saveMode
    turns.deps.saveMode = () => 'eager'
    try {
      const sid = await newSession(s)
      let history: Json[] | null = null
      sidecar.respond('chat.start', (params) => { history = params.conversation_history; return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'first answer' }]) })
      await frames(await start(sid, 'Explain the outage'), terminal)
      expect(history).toEqual([])
      expect((await messagesOf(sid)).filter((m) => m.role === 'user')).toHaveLength(1)
      expect((await s.deps.sessionStore.get(sid)).context_messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    } finally {
      turns.deps.saveMode = original
    }
  })

  it('a stopped worker that unwinds after a successor was admitted cannot overwrite the successor (TAL-364)', async () => {
    const sid = await newSession(s)
    const earlier = await earlierTurn(sid)
    let release: (result: ChatResult) => void = () => undefined
    let prompt = ''
    sidecar.respond('chat.interrupt', () => ({ ok: true, reason: 'still unwinding' }))
    sidecar.respond('chat.start', (params) => new Promise((resolve) => { prompt = str(params.user_message); release = resolve }))
    const oldStream = await start(sid, 'Slow task')
    await frames(oldStream, (f) => f.event === 'context_status')
    expect((await json(await s.get(`/api/chat/cancel?stream_id=${oldStream}`))).cancelled).toBe(true)
    // The old worker ignores the interrupt past the unwind ceiling, so a successor is admitted meanwhile.
    s.deps.registry.activeRuns.get(oldStream)!.cancelled_at = Date.now() / 1000 - 3600
    const successorHistory = await nextHistory(sid)
    const settled = (await s.deps.sessionStore.get(sid)).context_messages
    release({ ...completed([...earlier, { role: 'user', content: prompt }, { role: 'assistant', content: 'late cancelled output' }]), status: 'cancelled' })
    await s.deps.turns.finished(oldStream)
    expect(successorHistory).toEqual(earlier)
    expect((await s.deps.sessionStore.get(sid)).context_messages).toEqual(settled)
    expect((await messagesOf(sid)).filter((m) => m._error)).toHaveLength(1)
  })

  it('cancel without a pending prompt adds no phantom user turn', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'token', data: { text: 'p' } }])
    await cancelTurn(sid, 'only prompt')
    const users = (await messagesOf(sid)).filter((m) => m.role === 'user')
    expect(users).toHaveLength(1)
    expect(users[0]).toMatchObject({ content: 'only prompt' })
  })

  it('an older substring turn does not suppress the new user turn', async () => {
    const sid = await newSession(s)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'ok', timestamp: 1 }, { role: 'assistant', content: 'sure', timestamp: 2 }]
    await s.deps.sessionStore.save(session)
    cancellable([{ event: 'token', data: { text: 'p' } }])
    await cancelTurn(sid, 'ok then do it')
    expect((await messagesOf(sid)).filter((m) => m.role === 'user')).toHaveLength(2)
  })

  it('the synthesized user turn carries the pending attachments', async () => {
    const sid = await newSession(s)
    cancellable([{ event: 'token', data: { text: 'p' } }])
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    const res = await post(s, '/api/chat/start', { session_id: sid, message: 'with file', attachments: [{ name: 'notes.txt', type: 'text/plain', content: 'aGVsbG8=' }] })
    expect(res.status, await res.clone().text()).toBe(200)
    const streamId = String((await json(res)).stream_id)
    await frames(streamId, (f) => f.event === 'token')
    await s.get(`/api/chat/cancel?stream_id=${streamId}`)
    await frames(streamId, (f) => f.event === 'cancel')
    const user = (await messagesOf(sid)).find((m) => m.role === 'user')
    expect(JSON.stringify(user?.attachments)).toContain('notes.txt')
  })

  it('a failed start materialises the pending prompt with its timestamp before the error row', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', () => { throw new SidecarError('boom', { condition: 'sidecar_error' }) })
    const streamId = await start(sid, 'will fail')
    await frames(streamId, (f) => f.event === 'apperror')
    const messages = await messagesOf(sid)
    expect(messages[0]).toMatchObject({ role: 'user', content: 'will fail', _recovered: true })
    expect(typeof messages[0]?.timestamp).toBe('number')
    expect(messages[1]).toMatchObject({ role: 'assistant', _error: true })
    expect((await detail(sid)).active_stream_id).toBeNull()
  })

  it('loading a session with a dead stream repairs it: user turn plus an error row', async () => {
    const sid = await newSession(s)
    const session = (await s.deps.sessionStore.get(sid))
    session.active_stream_id = 'dead-stream'
    session.pending_user_message = 'lost prompt'
    session.pending_started_at = 1700000000
    session.pending_attachments = [{ name: 'a.txt' }]
    await s.deps.sessionStore.save(session)
    const loaded = await detail(sid)
    expect(loaded.active_stream_id).toBeNull()
    expect(loaded.pending_user_message ?? null).toBeNull()
    const messages = loaded.messages as Json[]
    expect(messages[0]).toMatchObject({ role: 'user', content: 'lost prompt', timestamp: 1700000000 })
    expect(JSON.stringify(messages[0]?.attachments)).toContain('a.txt')
    expect(messages[1]).toMatchObject({ role: 'assistant', _error: true })
  })

  // ── provider error settlement matrix (test_issue5121) ──
  const seeded = async (): Promise<string> => {
    const sid = await newSession(s)
    const session = (await s.deps.sessionStore.get(sid))
    session.messages = [{ role: 'user', content: 'earlier', timestamp: 1 }, { role: 'assistant', content: 'earlier answer', timestamp: 2 }]
    await s.deps.sessionStore.save(session)
    return sid
  }
  const failing = (error: string, opts: { partial?: string; replay?: string; status?: ChatResult['status'] } = {}): void => {
    sidecar.respond('chat.start', (params, emit) => {
      if (opts.partial) emit({ event: 'token', data: { text: opts.partial } })
      const messages: Json[] = [{ role: 'user', content: str(params.user_message) }]
      if (opts.replay) messages.push({ role: 'assistant', content: opts.replay })
      return completed(messages, { status: opts.status ?? 'error', error, final_response: '', token_sent: Boolean(opts.partial) })
    })
  }
  const settle = async (sid: string, message = 'go'): Promise<{ frames: SseFrame[]; apperror: Json | undefined; messages: Json[] }> => {
    const streamId = await start(sid, message)
    const out = await frames(streamId, terminal)
    return { frames: out, apperror: out.find((f) => f.event === 'apperror')?.data as Json | undefined, messages: await messagesOf(sid) }
  }

  it('a 401 after streamed text keeps the partial before the error row', async () => {
    const sid = await newSession(s)
    failing('401 authentication_error: invalid api key', { partial: 'Partial auth text' })
    const { frames: out, apperror, messages } = await settle(sid)
    expect(apperror?.type).toBe('auth_mismatch')
    expect(out.some((f) => f.event === 'done')).toBe(false)
    const partialIdx = messages.findIndex((m) => m._partial && m.content === 'Partial auth text')
    const errorIdx = messages.findIndex((m) => m._error)
    expect(partialIdx).toBeGreaterThanOrEqual(0)
    expect(partialIdx).toBeLessThan(errorIdx)
  })

  it('with a prior turn the earlier answer, the partial, the user row, and the error all persist', async () => {
    const sid = await seeded()
    failing('401 authentication_error', { partial: 'partial two' })
    const { frames: out, apperror, messages } = await settle(sid, 'second question')
    expect(apperror?.type).toBe('auth_mismatch')
    expect(out.some((f) => f.event === 'done')).toBe(false)
    expect(messages.some((m) => m.content === 'earlier answer')).toBe(true)
    expect(messages.some((m) => m._partial && m.content === 'partial two')).toBe(true)
    expect(messages.some((m) => m.role === 'user' && m.content === 'second question')).toBe(true)
    expect(messages.at(-1)).toMatchObject({ _error: true })
  })

  it('a replayed prior answer next to a 401 does not count as this turn', async () => {
    const sid = await seeded()
    failing('401 authentication_error', { replay: 'earlier answer' })
    const { frames: out, apperror, messages } = await settle(sid, 'new question')
    expect(apperror?.type).toBe('auth_mismatch')
    expect(out.some((f) => f.event === 'done')).toBe(false)
    expect(messages.some((m) => m.role === 'user' && m.content === 'new question')).toBe(true)
    expect(messages.at(-1)).toMatchObject({ _error: true })
  })

  it('a captured non-retryable HTTP 400 wins over a structured final answer', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'status', data: { kind: 'terminal_error', message: 'Non-retryable error (HTTP 400): invalid model format or no credentials' } })
      emit({ event: 'token', data: { text: 'partial' } })
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'structured answer' }], { status: 'error', error: null, final_response: 'structured answer' })
    })
    const { frames: out, apperror, messages } = await settle(sid)
    expect(apperror?.type).toBe('model_not_found')
    expect(out.some((f) => f.event === 'done')).toBe(false)
    expect(messages.at(-1)).toMatchObject({ _error: true })
  })

  it('an answer identical to the previous one is still a success', async () => {
    const sid = await seeded()
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'earlier answer' }]))
    const { frames: out, apperror, messages } = await settle(sid, 'again?')
    expect(apperror).toBeUndefined()
    expect(out.some((f) => f.event === 'done')).toBe(true)
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: 'earlier answer' })
    expect(messages.some((m) => m._error)).toBe(false)
  })

  it('a hard failure persists exactly the error text with no empty emphasis', async () => {
    const sid = await newSession(s)
    failing('synthetic hard failure')
    const { apperror, messages } = await settle(sid)
    expect(apperror?.type).toBe('error')
    expect(apperror?.hint === undefined || apperror.hint === null || apperror.hint === '').toBe(true)
    expect(messages.at(-1)?.content).toBe('**Error:** synthetic hard failure')
  })

  it('a partial with no error text and a complete answer still settles as done', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'complete answer' }], { partial: true, final_response: '' }))
    const { frames: out, apperror, messages } = await settle(sid)
    expect(apperror).toBeUndefined()
    expect(out.some((f) => f.event === 'done')).toBe(true)
    expect(messages.at(-1)).toMatchObject({ content: 'complete answer' })
  })

  it('an unfinished tool call with no answer is no_response', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] }], { partial: true, final_response: '', token_sent: false }))
    const { frames: out, apperror, messages } = await settle(sid)
    expect(apperror?.type).toBe('no_response')
    expect(out.some((f) => f.event === 'done')).toBe(false)
    expect(messages.at(-1)).toMatchObject({ _error: true })
  })

  it('a partial that only replays the prompt is no_response', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params, emit) => { emit({ event: 'token', data: { text: 'echo' } }); return completed([{ role: 'user', content: str(params.user_message) }], { partial: true, final_response: '', token_sent: false }) })
    const { frames: out, apperror, messages } = await settle(sid)
    expect(apperror?.type).toBe('no_response')
    expect(out.some((f) => f.event === 'done')).toBe(false)
    expect(messages.at(-1)).toMatchObject({ _error: true })
  })

  // TAL-506: the Agent's own failure flags end the turn even after text streamed and with the turn's messages present.
  const agentFailure = (extra: Partial<ChatResult>): void => {
    sidecar.respond('chat.start', (params, emit) => {
      emit({ event: 'token', data: { text: 'Partial answer' } })
      const call = { id: 'c1', type: 'function', function: { name: 'terminal', arguments: '{}' } }
      return completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'Partial answer', tool_calls: [call] }, { role: 'tool', tool_call_id: 'c1', content: 'interrupted' }], { final_response: str(extra.error), ...extra })
    })
  }
  const expectFailedTurn = (out: SseFrame[], messages: Json[], apperror: Json | undefined, message: string): void => {
    expect(out.some((f) => f.event === 'done'), JSON.stringify(out.map((f) => f.event))).toBe(false)
    expect(str(apperror?.message)).toContain(message)
    const partialIdx = messages.findIndex((m) => m._partial && m.content === 'Partial answer')
    expect(partialIdx).toBeGreaterThanOrEqual(0)
    expect(partialIdx).toBeLessThan(messages.findIndex((m) => m._error))
    expect(messages.at(-1)).toMatchObject({ _error: true })
  }

  it('a partial Agent result after streamed text is a terminal failure with the Agent error', async () => {
    const sid = await newSession(s)
    agentFailure({ partial: true, error: 'Stopped after repeated invalid tool calls.' })
    const { frames: out, apperror, messages } = await settle(sid)
    expectFailedTurn(out, messages, apperror, 'Stopped after repeated invalid tool calls.')
    expect(apperror?.terminal_state).toBe('error')
  })

  it('a failed Agent result after streamed text is a terminal failure with the Agent error', async () => {
    const sid = await newSession(s)
    agentFailure({ status: 'error', failed: true, error: 'HTTP 402: insufficient credits' })
    const { frames: out, apperror, messages } = await settle(sid)
    expectFailedTurn(out, messages, apperror, 'HTTP 402: insufficient credits')
    expect(apperror?.type).toBe('quota_exhausted')
  })

  it('an Agent result with compression_exhausted shows the compression recovery card whatever its text', async () => {
    const sid = await newSession(s)
    agentFailure({ status: 'error', failed: true, partial: true, compression_exhausted: true, error: 'The conversation no longer fits in the model context window.' })
    const { frames: out, apperror, messages } = await settle(sid)
    expectFailedTurn(out, messages, apperror, 'The conversation no longer fits in the model context window.')
    expect(apperror).toMatchObject({ type: 'compression_exhausted', terminal_state: 'compression_exhausted', recommended_recovery_action: 'start_focused_continuation' })
    expect(apperror?.compression_recovery).toMatchObject({ terminal_state: 'compression_exhausted', source_session_id: sid })
    expect(messages.at(-1)?._compressionRecovery).toMatchObject({ terminal_state: 'compression_exhausted' })
  })

  it('a failed status with an empty error and a complete answer is no_response', async () => {
    const sid = await newSession(s)
    sidecar.respond('chat.start', (params) => completed([{ role: 'user', content: str(params.user_message) }, { role: 'assistant', content: 'looks complete' }], { status: 'error', error: '', token_sent: false }))
    const { frames: out, apperror, messages } = await settle(sid)
    expect(apperror?.type).toBe('no_response')
    expect(out.some((f) => f.event === 'done')).toBe(false)
    expect(messages.at(-1)).toMatchObject({ _error: true })
  })

  it('a silent failure after streamed text keeps the partial and appends the error row', async () => {
    const sid = await newSession(s)
    failing('', { partial: 'Partial text before failure' })
    const { apperror, messages } = await settle(sid)
    expect(apperror?.type).toBe('no_response')
    expect(messages.some((m) => m._partial && m.content === 'Partial text before failure')).toBe(true)
    expect(messages.at(-1)).toMatchObject({ _error: true })
  })

  it('with a seeded prior turn the earlier answer and the partial both survive', async () => {
    const sid = await seeded()
    failing('', { partial: 'partial later' })
    const { frames: out, apperror, messages } = await settle(sid, 'next')
    expect(apperror?.type).toBe('no_response')
    expect(out.some((f) => f.event === 'done')).toBe(false)
    expect(messages.some((m) => m.content === 'earlier answer')).toBe(true)
    expect(messages.some((m) => m._partial && m.content === 'partial later')).toBe(true)
    expect(messages.at(-1)).toMatchObject({ _error: true })
  })

  it('a replayed prior answer with an empty error is no_response', async () => {
    const sid = await seeded()
    failing('', { replay: 'earlier answer' })
    const { frames: out, apperror, messages } = await settle(sid, 'fresh')
    expect(apperror?.type).toBe('no_response')
    expect(out.some((f) => f.event === 'done')).toBe(false)
    expect(messages.at(-1)).toMatchObject({ _error: true })
  })
})

describe('image attachments in user messages (review round 14)', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  let mode: 'native' | 'text' = 'native'
  let sent: unknown = null
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    sidecar.respond('text.image_mode', () => ({ mode, reason: 'test', supports_vision: mode === 'native' }))
    sidecar.respond('chat.start', (params) => { sent = params.user_message; return { status: 'completed', messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'ok' }], final_response: 'ok', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {}, model: 'm', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] } })
    s = await bootTestServer({ sidecar })
  })
  afterAll(() => s.close())
  // TAL-276 tests swap the Agent's answer; every later test gets the default one back.
  const agentAnswer = (params: Record<string, unknown>) => { sent = params.user_message; return { status: 'completed' as const, messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'ok' }], final_response: 'ok', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {}, model: 'm', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] } }
  afterEach(() => { sidecar.respond('chat.start', agentAnswer) })
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)])
  const turn = async (attachments: Json[]): Promise<unknown> => {
    sent = null
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const started = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'look', attachments }))
    await s.sse(`/api/chat/stream?stream_id=${String(started.stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
    return sent
  }
  const ws = (): string => s.workspace

  it('embeds a real image from the workspace as a native part when the Agent resolves native mode', async () => {
    mode = 'native'
    writeFileSync(join(ws(), 'shot.png'), png)
    const message = (await turn([{ path: join(ws(), 'shot.png'), mime: 'image/png', name: 'shot.png' }])) as Json[]
    expect(Array.isArray(message)).toBe(true)
    expect(message[1]).toMatchObject({ type: 'image_url' })
    expect(String((message[1]!.image_url as Json).url)).toMatch(/^data:image\/png;base64,/)
  })

  /** One settled turn whose Agent transcript echoes the prompt it was given, as the real Agent persists it. */
  const echoTurn = async (message: string, attachments: Json[]): Promise<{ sid: string; prompt: unknown; users: Json[] }> => {
    sent = null
    sidecar.respond('chat.start', (params) => { sent = params.user_message; return { status: 'completed', messages: [{ role: 'user', content: params.user_message }, { role: 'assistant', content: 'ok' }], final_response: 'ok', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {}, model: 'm', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] } })
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const res = await post(s, '/api/chat/start', { session_id: sid, message, attachments })
    expect(res.status).toBe(200)
    await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
    const users = (((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]).filter((m) => m.role === 'user')
    return { sid, prompt: sent, users }
  }

  it('admits an image-only turn as one empty user row carrying the image, and still refuses an empty turn (TAL-276)', async () => {
    mode = 'native'
    writeFileSync(join(ws(), 'only.png'), png)
    const { sid, prompt, users } = await echoTurn('  ', [{ path: join(ws(), 'only.png'), mime: 'image/png', name: 'only.png' }])
    // The image rides natively, and the text part names it too.
    expect((prompt as Json[])[1]).toMatchObject({ type: 'image_url' })
    expect((prompt as Json[])[0]!.text).toBe(`\n\n[Attached files: ${join(ws(), 'only.png')}]`)
    expect(users).toHaveLength(1)
    expect(users[0]!.content).toBe('')
    expect((users[0]!.attachments as Json[]).map((a) => a.name)).toEqual(['only.png'])
    const empty = await post(s, '/api/chat/start', { session_id: sid, message: ' ', attachments: [] })
    expect(empty.status).toBe(400)
    expect(JSON.stringify(await json(empty))).toContain('message is required')
    // An attachment with no file behind it is no content either.
    expect((await post(s, '/api/chat/start', { session_id: sid, message: '', attachments: [{}, 'name-only'] })).status).toBe(400)
  })

  it('names attached files in the model prompt, and shows only the typed text (TAL-276)', async () => {
    mode = 'native'
    const doc = join(ws(), 'notes.pdf')
    const only = await echoTurn('', [{ path: doc, mime: 'application/pdf', name: 'notes.pdf' }])
    expect(only.prompt).toBe(`\n\n[Attached files: ${doc}]`)
    expect(only.users).toHaveLength(1)
    expect(only.users[0]!.content).toBe('')
    expect((only.users[0]!.attachments as Json[]).map((a) => a.name)).toEqual(['notes.pdf'])
    const typed = await echoTurn('summarise this', [{ path: doc, mime: 'application/pdf', name: 'notes.pdf' }])
    expect(typed.prompt).toBe(`summarise this\n\n[Attached files: ${doc}]`)
    expect(typed.users).toHaveLength(1)
    expect(typed.users[0]!.content).toBe('summarise this')
    // A text-mode model gets the image's path the same way.
    mode = 'text'
    writeFileSync(join(ws(), 'textmode.png'), png)
    const image = await echoTurn('', [{ path: join(ws(), 'textmode.png'), mime: 'image/png', name: 'textmode.png' }])
    expect(image.prompt).toBe(`\n\n[Attached files: ${join(ws(), 'textmode.png')}]`)
    expect(image.users[0]!.content).toBe('')
    mode = 'native'
  })

  it('keeps two attachment-only turns apart when the Agent answers both the same (TAL-276)', async () => {
    mode = 'native'
    const reply = (params: Record<string, unknown>) => ({ status: 'completed' as const, messages: [...(params.conversation_history as Json[]), { role: 'user', content: params.user_message }, { role: 'assistant', content: 'ok' }], final_response: 'ok', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {}, model: 'm', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] })
    sidecar.respond('chat.start', reply)
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    for (const name of ['a.pdf', 'b.pdf']) {
      const res = await post(s, '/api/chat/start', { session_id: sid, message: '', attachments: [{ path: join(ws(), name), mime: 'application/pdf', name }] })
      await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
    }
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(messages.filter((m) => m.role === 'user').map((m) => (m.attachments as Json[]).map((a) => a.name))).toEqual([['a.pdf'], ['b.pdf']])
  })

  it('keeps each attachment-only prompt when the Agent returns only its answer (TAL-276)', async () => {
    mode = 'native'
    sidecar.respond('chat.start', (params) => ({ status: 'completed' as const, messages: [...(params.conversation_history as Json[]), { role: 'assistant', content: 'ok' }], final_response: 'ok', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {}, model: 'm', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] }))
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    for (const name of ['c.pdf', 'd.pdf']) {
      const res = await post(s, '/api/chat/start', { session_id: sid, message: '', attachments: [{ path: join(ws(), name), mime: 'application/pdf', name }] })
      await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
    }
    const messages = ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(messages.filter((m) => m.role === 'user').map((m) => (m.attachments as Json[]).map((a) => a.name))).toEqual([['c.pdf'], ['d.pdf']])
  })

  it('keeps attachment-only rows exact for bracketed paths and long shared file lists (TAL-276)', async () => {
    mode = 'native'
    sidecar.respond('chat.start', (params) => ({ status: 'completed' as const, messages: [...(params.conversation_history as Json[]), { role: 'user', content: params.user_message }, { role: 'assistant', content: 'ok' }], final_response: 'ok', error: null, failed: false, partial: false, compression_exhausted: false, tool_limit_reached: false, max_iterations_summary_request: '', usage: { prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, estimated_cost_usd: null }, context: {}, model: 'm', provider: 'p', compressed: false, agent_session_id: 'x', token_sent: true, pending_steer: '', live_tool_calls: [] }))
    const settle = async (sid: string, attachments: Json[]) => {
      const res = await post(s, '/api/chat/start', { session_id: sid, message: '', attachments })
      await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
      return ((await json(await s.get(`/api/session?session_id=${sid}`))).session as Json).messages as Json[]
    }
    const pdf = (path: string) => ({ path, mime: 'application/pdf', name: path.split('/').pop() })
    // A `]` in a path stays inside the attached-files line: one empty user row, no path in the transcript.
    const bracket = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const rows = await settle(bracket, [pdf(join(ws(), 'draft]v2.pdf'))])
    expect(rows.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(rows[0]!.content).toBe('')
    // Two lists sharing a long prefix are two turns, even with identical replies.
    const long = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const shared = Array.from({ length: 8 }, (_, i) => pdf(join(ws(), `${'nested-folder-name/'.repeat(4)}common-${i}.pdf`)))
    await settle(long, [...shared, pdf(join(ws(), 'first.pdf'))])
    const both = await settle(long, [...shared, pdf(join(ws(), 'second.pdf'))])
    expect(both.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(both.filter((m) => m.role === 'user').map((m) => (m.attachments as Json[]).at(-1)!.name)).toEqual(['first.pdf', 'second.pdf'])
  })

  it('keeps an attachment-only prompt when its turn fails or its stream goes stale (TAL-276)', async () => {
    mode = 'native'
    const doc = { path: join(ws(), 'kept.pdf'), mime: 'application/pdf', name: 'kept.pdf' }
    sidecar.respond('chat.start', () => { throw new SidecarError('provider down', { condition: 'provider_error' }) })
    const failed = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const res = await post(s, '/api/chat/start', { session_id: failed, message: '', attachments: [doc] })
    await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
    const afterError = ((await json(await s.get(`/api/session?session_id=${failed}`))).session as Json).messages as Json[]
    expect(afterError.filter((m) => m.role === 'user').map((m) => (m.attachments as Json[]).map((a) => a.name))).toEqual([['kept.pdf']])
    // A stream that died with the server: recovery turns the in-flight prompt into a durable row.
    const stale = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const session = (await s.deps.sessionStore.get(stale))
    Object.assign(session, { active_stream_id: 'dead-stream', pending_user_message: '', pending_attachments: [doc], pending_started_at: Date.now() / 1000 - 120 })
    await s.deps.sessionStore.save(session)
    expect((await s.deps.sessions.clearStaleStreamState((await s.deps.sessionStore.get(stale)))).active_stream_id).toBeNull()
    const recovered = (await s.deps.sessionStore.get(stale)).messages
    expect(recovered.filter((m) => m.role === 'user').map((m) => (m.attachments as Json[]).map((a) => a.name))).toEqual([['kept.pdf']])
  })

  it('strips historical native images from the history when the turn resolves text mode (TAL-545)', async () => {
    let history: Json[] = []
    const lookups: Json[] = []
    sidecar.respond('text.image_mode', (params) => { lookups.push(params); return { mode, reason: 'test', supports_vision: mode === 'native' } })
    let status: 'completed' | 'cancelled' = 'completed'
    // The Agent hands back the history it was sent, as the real one does, ahead of this turn's rows.
    let newRowsOnly = false
    sidecar.respond('chat.start', (params) => {
      history = params.conversation_history
      const fresh = [{ role: 'user', content: params.user_message }, { role: 'assistant', content: 'ok' }]
      return { ...agentAnswer(params), status, ...(newRowsOnly ? { messages: fresh, history_prefix_len: history.length } : { messages: [...history, ...fresh] }) }
    })
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    const turnAfter = async (messages: Json[]): Promise<string> => {
      const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
      const session = (await s.deps.sessionStore.get(sid))
      Object.assign(session, { messages, model: 'text-model', model_provider: 'custom:lab' })
      await s.deps.sessionStore.save(session)
      const res = await post(s, '/api/chat/start', { session_id: sid, message: 'and now?' })
      await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror' || f.event === 'cancel')
      return sid
    }
    const imageTurns = [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, image] }, { role: 'assistant', content: 'a cat' }]
    try {
      mode = 'text'
      const sid = await turnAfter([{ role: 'user', content: [{ type: 'text', text: 'what is this' }, image] }, { role: 'assistant', content: 'a cat' }, { role: 'user', content: [image] }, { role: 'assistant', content: 'a dog' }])
      expect(JSON.stringify(history)).not.toContain('image_url')
      expect(history.map((m) => m.content)).toEqual(['what is this', 'a cat', '', 'a dog'])
      // The lookup resolves the session's own provider identity against its profile config.
      expect(lookups.at(-1)).toMatchObject({ provider: 'custom:lab', model: 'text-model', requested_provider: 'custom:lab' })
      expect(String(lookups.at(-1)!.profile_home)).not.toBe('')
      // The image-free history is that request's projection only: the settled model context keeps the images.
      expect((await s.deps.sessionStore.get(sid)).context_messages.slice(0, 4).map((m) => m.content)).toEqual([[{ type: 'text', text: 'what is this' }, image], 'a cat', [image], 'a dog'])
      // TAL-1690: a reply of only the new rows restores the same images.
      newRowsOnly = true
      expect((await s.deps.sessionStore.get(await turnAfter(imageTurns))).context_messages[0]!.content).toEqual([{ type: 'text', text: 'what is this' }, image])
      newRowsOnly = false
      status = 'cancelled'
      const stopped = await turnAfter(imageTurns)
      expect(JSON.stringify(history)).not.toContain('image_url')
      expect((await s.deps.sessionStore.get(stopped)).context_messages[0]!.content).toEqual([{ type: 'text', text: 'what is this' }, image])
      status = 'completed'
      mode = 'native'
      await turnAfter(imageTurns)
      expect(history[0]!.content).toEqual([{ type: 'text', text: 'what is this' }, image])
      // A history without native images needs no lookup.
      const before = lookups.length
      await turnAfter([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }])
      expect(lookups).toHaveLength(before)
    } finally {
      mode = 'native'
      sidecar.respond('text.image_mode', () => ({ mode, reason: 'test', supports_vision: mode === 'native' }))
    }
  })

  it('an unknown vision capability forwards natively, and BMP/SVG attachments are accepted', async () => {
    // Canonical "text" with `supports_vision: null` and no explicit text signal → native (the Agent retries on rejection).
    sidecar.respond('text.image_mode', () => ({ mode: 'text', reason: 'unknown model', supports_vision: null }))
    writeFileSync(join(ws(), 'unknown.png'), png)
    let message = await turn([{ path: join(ws(), 'unknown.png'), mime: 'image/png', name: 'unknown.png' }])
    expect(Array.isArray(message)).toBe(true)
    writeFileSync(join(ws(), 'pic.bmp'), Buffer.from('BM' + '\u0000'.repeat(40), 'latin1'))
    writeFileSync(join(ws(), 'pic.svg'), '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>')
    message = await turn([{ path: join(ws(), 'pic.bmp'), mime: 'image/bmp', name: 'pic.bmp' }, { path: join(ws(), 'pic.svg'), mime: 'image/svg+xml', name: 'pic.svg' }])
    const urls = (message as { type: string; image_url?: { url: string } }[]).filter((p) => p.type === 'image_url').map((p) => p.image_url?.url.split(';')[0])
    expect(urls).toEqual(['data:image/bmp', 'data:image/svg+xml'])
    sidecar.respond('text.image_mode', () => ({ mode, reason: 'test', supports_vision: mode === 'native' }))
  })

  it('a cancel during a hung image-mode lookup releases the session promptly instead of waiting for the sidecar', async () => {
    mode = 'native'
    writeFileSync(join(ws(), 'slow.png'), png)
    let release: (() => void) | null = null
    sidecar.respond('text.image_mode', () => new Promise((resolve) => { release = () => { resolve({ mode: 'native', reason: 'late', supports_vision: true }) } }))
    try {
      const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
      const started = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'look', attachments: [{ path: join(ws(), 'slow.png'), mime: 'image/png', name: 'slow.png' }] }))
      const streamId = String(started.stream_id)
      expect((await post(s, '/api/chat/start', { session_id: sid, message: 'again' })).status).toBe(409)
      expect(await json(await s.get(`/api/chat/cancel?stream_id=${streamId}`))).toMatchObject({ ok: true, cancelled: true })
      // The turn reaches teardown without the lookup ever answering, so a new turn is admitted.
      let res!: Response
      await vi.waitFor(async () => { res = await post(s, '/api/chat/start', { session_id: sid, message: 'after cancel' }); expect(res.status).toBe(200) }, { timeout: 15_000 })
      await s.sse(`/api/chat/stream?stream_id=${String((await json(res)).stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
    } finally {
      (release as (() => void) | null)?.()
      sidecar.respond('text.image_mode', () => ({ mode, reason: 'test', supports_vision: mode === 'native' }))
    }
  })

  it('never embeds a symlink or hard link out of the workspace or a non-image labelled as an image', async () => {
    mode = 'native'
    writeFileSync(join(s.state, 'secret.env'), 'TOKEN=leak\n')
    symlinkSync(join(s.state, 'secret.env'), join(ws(), 'looks-like.png'))
    writeFileSync(join(ws(), 'notes.png'), 'just text, not an image')
    writeFileSync(join(s.state, 'private.png'), png)
    linkSync(join(s.state, 'private.png'), join(ws(), 'hard-link.png'))
    const message = await turn([{ path: join(ws(), 'looks-like.png'), mime: 'image/png', name: 'looks-like.png' }, { path: join(ws(), 'notes.png'), mime: 'image/png', name: 'notes.png' }, { path: join(ws(), 'hard-link.png'), mime: 'image/png', name: 'hard-link.png' }])
    expect(typeof message).toBe('string')
    expect(String(message)).not.toContain('leak')
  })

  it.each([
    ['photo.heic', Buffer.from('AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAXxtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABoAABAAAAAAAAADMAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA/GlwcnAAAADcaXBjbwAAAHVodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQApQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbqrprm4CGgwIAAAAyAAAADAIRiAAEABkQBwXPBiQAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAABAAAAAQAAAAChjbGFwAAAAAgAAAAEAAAACAAAAAf///8IAAAAC////wgAAAAIAAAAQcGl4aQAAAAADCAgIAAAAGGlwbWEAAAAAAAAAAQABBYECAwWEAAAAO21kYXQAAAAvKAGvEyFkY0D4EPdn/9/8l/15/P6fsenOyEdAwNIggJtASJNdUAsWEICHdqVW3Pg=', 'base64')],
    ['photo.heif', Buffer.from('AAAAHGZ0eXBtaWYxAAAAAG1pZjFoZWljbWlhZgAAAXxtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABoAABAAAAAAAAADMAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA/GlwcnAAAADcaXBjbwAAAHVodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQApQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbqrprm4CGgwIAAAAyAAAADAIRiAAEABkQBwXPBiQAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAABAAAAAQAAAAChjbGFwAAAAAgAAAAEAAAACAAAAAf///8IAAAAC////wgAAAAIAAAAQcGl4aQAAAAADCAgIAAAAGGlwbWEAAAAAAAAAAQABBYECAwWEAAAAO21kYXQAAAAvKAGvEyFkY0D4EPdn/9/8l/15/P6fsenOyEdAwNIggJtASJNdUAsWEICHdqVW3Pg=', 'base64')],
    ['photo.avif', Buffer.from('AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAKQAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAAgAAAAIAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAMW1kYXQSAAoIGAA2iAhoNCAyGxTHh4ZlAgggnlAAAABIWtlc1jIL0ApdGXa3gA==', 'base64')],
  ])('transcodes uploaded %s to PNG so native vision turns include it as image_url (TAL-3113)', async (filename, bytes) => {
    mode = 'native'
    sent = null
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const boundary = 'heiftest'
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="session_id"\r\n\r\n${sid}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    const uploadRes = await s.get('/api/upload', { method: 'POST', body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } })
    expect(uploadRes.status).toBe(200)
    const uploaded = await json(uploadRes)
    expect(uploaded.is_image).toBe(true)

    const started = await json(await post(s, '/api/chat/start', {
      session_id: sid,
      message: 'look',
      attachments: [{ path: uploaded.path, mime: uploaded.mime, name: uploaded.filename }],
    }))
    await s.sse(`/api/chat/stream?stream_id=${String(started.stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')

    const imageUrls = Array.isArray(sent)
      ? (sent as { type?: string; image_url?: { url?: string } }[]).filter((part) => part.type === 'image_url').map((part) => part.image_url?.url ?? '')
      : []
    expect(imageUrls).toHaveLength(1)
    expect(imageUrls[0]).toMatch(/^data:image\/png;base64,/)
    expect(uploaded).toMatchObject({ filename: 'photo.png', mime: 'image/png', is_image: true })
  })

  it('passes PNG/JPEG/GIF/WebP/BMP uploads straight through without transcoding and transcodes HEIC bytes behind image.png (TAL-3113)', async () => {
    mode = 'native'
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const upload = async (filename: string, bytes: Buffer) => {
      const boundary = 'imgpass'
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="session_id"\r\n\r\n${sid}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ])
      return s.get('/api/upload', { method: 'POST', body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } })
    }
    const beforeCalls = sidecar.calls.filter((c) => c.method === 'text.transcode_heif').length
    const directCases: [string, Buffer, string][] = [
      ['shot.png', png, 'image/png'],
      ['photo.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), 'image/jpeg'],
      ['loop.gif', Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'), 'image/gif'],
      ['still.webp', Buffer.from('RIFF\x12\x00\x00\x00WEBPVP8L', 'latin1'), 'image/webp'],
      ['scan.bmp', Buffer.from('BM\x00\x00\x00\x00', 'latin1'), 'image/bmp'],
    ]
    const attachments: Json[] = []
    for (const [name, bytes, expectedMime] of directCases) {
      const res = await upload(name, bytes)
      expect(res.status, name).toBe(200)
      const up = await json(res)
      expect(up).toMatchObject({ filename: name, mime: expectedMime, is_image: true })
      attachments.push({ path: up.path, mime: up.mime, name: up.filename })
    }
    expect(sidecar.calls.filter((c) => c.method === 'text.transcode_heif')).toHaveLength(beforeCalls)
    sent = null
    const started = await json(await post(s, '/api/chat/start', { session_id: sid, message: 'look', attachments }))
    await s.sse(`/api/chat/stream?stream_id=${String(started.stream_id)}&replay=1`, (f) => f.event === 'done' || f.event === 'apperror')
    const directUrls = (sent as { type?: string; image_url?: { url?: string } }[]).filter((p) => p.type === 'image_url').map((p) => p.image_url?.url?.split(';')[0])
    expect(directUrls).toEqual(['data:image/png', 'data:image/jpeg', 'data:image/gif', 'data:image/webp', 'data:image/bmp'])

    // macOS clipboard paste: HEIC bytes arriving behind `image.png` still transcode to PNG.
    const pastedHeic = Buffer.from('AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAXxtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABoAABAAAAAAAAADMAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA/GlwcnAAAADcaXBjbwAAAHVodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQApQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbqrprm4CGgwIAAAAyAAAADAIRiAAEABkQBwXPBiQAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAABAAAAAQAAAAChjbGFwAAAAAgAAAAEAAAACAAAAAf///8IAAAAC////wgAAAAIAAAAQcGl4aQAAAAADCAgIAAAAGGlwbWEAAAAAAAAAAQABBYECAwWEAAAAO21kYXQAAAAvKAGvEyFkY0D4EPdn/9/8l/15/P6fsenOyEdAwNIggJtASJNdUAsWEICHdqVW3Pg=', 'base64')
    const pasteRes = await upload('image.png', pastedHeic)
    expect(pasteRes.status).toBe(200)
    expect(await json(pasteRes)).toMatchObject({ filename: 'image.png', mime: 'image/png', is_image: true })
    expect(sidecar.calls.filter((c) => c.method === 'text.transcode_heif')).toHaveLength(beforeCalls + 1)
  })

  it('refuses HEIC/AVIF uploads with HTTP 400 when the codec is missing, the file is corrupt, or transcoding fails (TAL-3113)', async () => {
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    const upload = async (filename: string, bytes: Buffer) => {
      const boundary = 'heiferr'
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="session_id"\r\n\r\n${sid}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ])
      return s.get('/api/upload', { method: 'POST', body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } })
    }
    const heicHeader = Buffer.from('\x00\x00\x00\x1cftypheic\x00\x00\x00\x00mif1heicmiaf-corrupt', 'latin1')
    const prior = sidecar.responderFor('text.transcode_heif')
    try {
      // Corrupt .heic without a valid ISO-BMFF header fails closed with 400 before touching the inbox.
      const nonFtyp = await upload('broken.heic', Buffer.from('not a heic file'))
      expect(nonFtyp.status).toBe(400)
      expect(String((await json(nonFtyp)).error)).toMatch(/convert image\/heic/i)

      // Missing codec returns actionable 400.
      sidecar.respond('text.transcode_heif', () => ({ ok: false, png_base64: null, reason: 'codec_unavailable', error: 'Could not convert image/heic image because the required image codec is unavailable; save it as PNG or JPEG first.' }))
      const noCodec = await upload('photo.heic', heicHeader)
      expect(noCodec.status).toBe(400)
      expect(String((await json(noCodec)).error)).toMatch(/codec is unavailable/i)

      // Corrupt HEIC bytes with valid ftyp header returns actionable 400.
      sidecar.respond('text.transcode_heif', () => ({ ok: false, png_base64: null, reason: 'invalid_image', error: 'Could not convert image/heic image because the file is corrupt or unsupported; save it as PNG or JPEG first.' }))
      const corrupt = await upload('corrupt.heic', heicHeader)
      expect(corrupt.status).toBe(400)
      expect(String((await json(corrupt)).error)).toMatch(/corrupt or unsupported/i)

      // Sidecar transport/runtime error fails closed with 400 instead of storing an unusable attachment.
      sidecar.respond('text.transcode_heif', () => { throw new SidecarError('sidecar offline', { condition: 'sidecar_unavailable' }) })
      const offline = await upload('offline.heic', heicHeader)
      expect(offline.status).toBe(400)
      expect(String((await json(offline)).error)).toMatch(/conversion is unavailable/i)

      // Saturated decode queue answers 503 heif_transcode_busy without storing anything.
      sidecar.respond('text.transcode_heif', () => { throw new SidecarError('busy', { condition: 'heif_transcode_busy' }) })
      const busy = await upload('busy.heic', heicHeader)
      expect(busy.status).toBe(503)
      expect(await json(busy)).toMatchObject({ code: 'heif_transcode_busy' })

      expect(existsSync(join(s.state, 'attachments', sid))).toBe(false)
    } finally {
      sidecar.respond('text.transcode_heif', prior)
    }
  })
})
