import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SidecarParams, SidecarResultInput } from '@maudecode/talaria-web-contracts'
import { RequestContext } from '../http/context.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer, chatResult, type TestServer } from '../test/harness.js'

// TAL-3094: a client that gives up on `POST /api/chat/start` while admission waits must not get a ghost turn.

let sidecar: FakeSidecar
let server: TestServer
let release: () => void
let held: Promise<void>
let contexts: RequestContext[]

beforeEach(async () => {
  sidecar = new FakeSidecar()
  sidecar.respond('chat.start', (params: SidecarParams<'chat.start'>): SidecarResultInput<'chat.start'> =>
    chatResult([...params.conversation_history, { role: 'user', content: params.user_message }, { role: 'assistant', content: 'answer' }]))
  server = await bootTestServer({ sidecar })
  held = new Promise<void>((r) => { release = r })
  contexts = []
  // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with the captured receiver below
  const enter = RequestContext.prototype.enterChatStart
  vi.spyOn(RequestContext.prototype, 'enterChatStart').mockImplementation(function (this: RequestContext) { contexts.push(this); enter.call(this) })
})
afterEach(async () => { release(); vi.restoreAllMocks(); await server.close() })

/** A session with one answered turn and the retry token for it. */
async function retried(): Promise<{ sid: string; token: string }> {
  const session = await server.deps.sessionStore.newSession()
  session.messages = [{ role: 'user', content: 'question', timestamp: 1 }, { role: 'assistant', content: 'done', timestamp: 2 }]
  await server.deps.sessionStore.save(session)
  const body = await (await server.get('/api/session/retry', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: session.session_id }) })).json() as { retry_token: string }
  return { sid: session.session_id, token: body.retry_token }
}

const start = (body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> =>
  server.get('/api/chat/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(signal ? { signal } : {}) })

/** Holds the request in owner routing, where the reported start waited two minutes, until `release`. */
function holdOwnerRouting(): Promise<void> {
  const owner = server.deps.sessions.owner!
  const isOwned = owner.isOwned.bind(owner)
  let reached!: () => void
  const entered = new Promise<void>((r) => { reached = r })
  vi.spyOn(owner, 'isOwned').mockImplementation(async (...args) => { reached(); await held; return isOwned(...args) })
  return entered
}

const terminal = (): string[] => server.logs.filter((l) => l.includes('"event":"chat_start_timing"') && l.includes('"stage":"terminal"'))

it('admits nothing and releases the retry token when the client disconnects before admission', async () => {
  const { sid, token } = await retried()
  const entered = holdOwnerRouting()
  const client = new AbortController()
  const response = start({ session_id: sid, message: 'question', retry_token: token }, client.signal)
  await entered
  client.abort()
  await expect(response).rejects.toThrow()
  await vi.waitFor(() => { expect(contexts[0]!.res.destroyed).toBe(true) })
  release()
  await vi.waitFor(() => { expect(terminal()).toHaveLength(1) })
  expect(sidecar.calls.filter((c) => c.method === 'chat.start')).toEqual([])
  expect(terminal()[0]).toContain('"outcome":"cancelled"')
  // Retry took the answered exchange off; nothing came back in its place.
  const session = await server.deps.sessionStore.get(sid)
  expect({ active: session.active_stream_id, pending: session.pending_user_message, messages: session.messages }).toEqual({ active: null, pending: null, messages: [] })
  expect(server.deps.registry.activeRunStreamForSession(sid)).toBeFalsy()
  // The released token still starts the turn the user retried.
  vi.restoreAllMocks()
  const retry = await start({ session_id: sid, message: 'question', retry_token: token })
  expect(retry.status).toBe(200)
  await server.deps.turns.finished((await retry.json() as { stream_id: string }).stream_id)
  expect(sidecar.calls.filter((c) => c.method === 'chat.start')).toHaveLength(1)
})

it('admits a start whose request body has been read in full', async () => {
  const session = await server.deps.sessionStore.newSession()
  const entered = holdOwnerRouting()
  const response = start({ session_id: session.session_id, message: 'hello' })
  await entered
  // Node closes the request stream once the body is read; the response is still open, so the client is still there.
  await vi.waitFor(() => { expect(contexts[0]!.req.closed).toBe(true) })
  release()
  const res = await response
  expect(res.status).toBe(200)
  await server.deps.turns.finished((await res.json() as { stream_id: string }).stream_id)
  expect(contexts[0]!.disconnectSignal.aborted).toBe(false)
  expect(sidecar.calls.filter((c) => c.method === 'chat.start')).toHaveLength(1)
})

it('runs a turn whose admission was already being saved when the client disconnected', async () => {
  const session = await server.deps.sessionStore.newSession()
  const store = server.deps.sessionStore
  const save = store.save.bind(store)
  let reached!: () => void
  const saving = new Promise<void>((r) => { reached = r })
  vi.spyOn(store, 'save').mockImplementation(async (s, ...rest) => { if (s.active_stream_id) { reached(); await held } return save(s, ...rest) })
  const client = new AbortController()
  const response = start({ session_id: session.session_id, message: 'hello' }, client.signal)
  await saving
  client.abort()
  await expect(response).rejects.toThrow()
  await vi.waitFor(() => { expect(contexts[0]!.res.destroyed).toBe(true) })
  release()
  await vi.waitFor(() => { expect(sidecar.calls.filter((c) => c.method === 'chat.start')).toHaveLength(1) })
  const streamId = (sidecar.calls.find((c) => c.method === 'chat.start')!.params as { stream_id: string }).stream_id
  await server.deps.turns.finished(streamId)
  expect((await store.get(session.session_id)).messages.map((m) => m.content)).toEqual(['hello', 'answer'])
})
