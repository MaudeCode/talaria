import { expect, vi } from 'vitest'
import { json, post, type SseFrame, type TestServer } from './harness.js'

/**
 * Settles every turn on `s`, the teardown drains they fire and any turn those drains start, such as the wakeup a
 * completion starts. It awaits those workers and drains, so a negative check after it covers a turn that would have
 * started, without waiting on a clock.
 */
export function settler(s: TestServer): () => Promise<void> {
  const drains = vi.spyOn(s.deps.completions, 'drainDeferred')
  const settle = async (): Promise<void> => {
    // An add can return while its send is still preparing, before the turn appears in activeRuns.
    await s.deps.messageQueues.settled()
    const runs = [...s.deps.registry.activeRuns.keys()]
    const fired = drains.mock.results.length
    await Promise.all(runs.map((stream) => s.deps.turns.finished(stream)))
    await Promise.allSettled(drains.mock.results.map((result) => result.value as Promise<number>))
    expect(runs.filter((stream) => s.deps.registry.activeRuns.has(stream)), 'a finished run left the registry').toEqual([])
    if (runs.length || drains.mock.results.length > fired) await settle()
  }
  return settle
}

/**
 * Runs one chat turn on `s` to its end: starts it with `message` (plus `body`), reads its stream (with `query`) until
 * `stream_end`, and returns once the run has left the turn registry, with the start reply, stream id and frames read.
 */
export async function runTurn(s: TestServer, sid: string, message: string, opts: { body?: Record<string, unknown>; query?: string } = {}): Promise<{ start: Record<string, unknown>; streamId: string; frames: SseFrame[] }> {
  const start = await json(await post(s, '/api/chat/start', { session_id: sid, message, ...opts.body }))
  const streamId = String(start.stream_id)
  const frames = await s.sse(`/api/chat/stream?stream_id=${streamId}${opts.query ?? ''}`, (f) => f.event === 'stream_end')
  await s.deps.turns.finished(streamId)
  return { start, streamId, frames }
}
