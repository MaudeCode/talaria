/**
 * TAL-3286: Agent v1.0.8 dropped its 30-minute idle lock, so the server locks the password managers a chat unlocked
 * once that chat sat 30 minutes after its last turn settled. A new turn restarts the wait, and only the idle session's
 * unlocks are released.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FakeSidecar } from '../sidecar/fake.js'
import { SidecarError } from '../sidecar/client.js'
import { bootTestServer, chatResult, type TestServer } from '../test/harness.js'

const MINUTE = 60_000
let server: TestServer
let sidecar: FakeSidecar

beforeEach(async () => {
  sidecar = new FakeSidecar()
  sidecar.respond('chat.start', (params) => chatResult([...params.conversation_history, { role: 'user', content: params.user_message }, { role: 'assistant', content: 'done' }]))
  server = await bootTestServer({ sidecar })
})
afterEach(async () => {
  vi.useRealTimers()
  await server.close()
})

const releases = () => sidecar.calls.filter((call) => call.method === 'chat.release_vault').map((call) => call.params)

async function settledTurn(sid: string): Promise<void> {
  const session = await server.deps.sessionStore.get(sid)
  const started = await server.deps.turns.start(session, { msg: 'log in', workspace: server.workspace, model: null, modelProvider: null })
  await server.deps.turns.finished(started.stream_id!)
}

it('releases a session\'s unlocks 30 minutes after its last turn settles, restarted by each new turn', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const [a, b] = [(await server.deps.sessionStore.newSession()).session_id, (await server.deps.sessionStore.newSession()).session_id]
  await settledTurn(a)
  await settledTurn(b)
  await vi.advanceTimersByTimeAsync(20 * MINUTE)
  await settledTurn(a)
  await vi.advanceTimersByTimeAsync(10 * MINUTE - 1)
  expect(releases()).toEqual([])

  await vi.advanceTimersByTimeAsync(1)
  expect(releases()).toEqual([{ session_id: b }])

  await vi.advanceTimersByTimeAsync(20 * MINUTE)
  expect(releases()).toEqual([{ session_id: b }, { session_id: a }])
})

it('retries a release the sidecar refused while busy, until it lands', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let busy = 2
  sidecar.respond('chat.release_vault', () => {
    if (busy-- > 0) throw new SidecarError('sidecar is at its concurrent call limit', { condition: 'sidecar_busy' })
    return { released: true }
  })
  const sid = (await server.deps.sessionStore.newSession()).session_id
  await settledTurn(sid)
  await vi.advanceTimersByTimeAsync(30 * MINUTE)
  expect(releases()).toHaveLength(1)

  await vi.advanceTimersByTimeAsync(2 * MINUTE)
  expect(releases()).toHaveLength(3)
  await vi.advanceTimersByTimeAsync(30 * MINUTE)
  expect(releases()).toHaveLength(3)
})
