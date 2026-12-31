import { expect, it } from 'vitest'
import { SessionEventBus } from './events.js'

it('retains bounded playback instructions when invalidations coalesce across sessions and profiles', async () => {
  const bus = new SessionEventBus()
  const sub = bus.subscribe()
  for (let i = 0; i < 40; i++) bus.publish('web_completion', { profile: `profile-${i}`, sessionId: `session-${i}`, webAudio: { identity: `run-${i}`, scope: `scope-${i}`, profile: `profile-${i}`, eligible: true, expires_at: 1000 } })
  bus.publish('rename', { profile: 'other', sessionId: 'other' })
  const event = await sub.next()
  expect(event?.web_audio).toHaveLength(32)
  expect(event?.web_audio?.map((item) => item.identity)).toEqual(Array.from({ length: 32 }, (_, i) => `run-${i + 8}`))
  expect(event?.session_id).toBeUndefined()
  sub.close()
  const reconnected = bus.subscribe()
  expect(await reconnected.next(AbortSignal.timeout(5))).toBeNull()
  reconnected.close()
})

it.each([
  { name: 'the same run settled and completed', next: { sessionId: 'a', streamId: 'run' }, kept: 'run' },
  { name: 'the chat also changed some other way', next: { sessionId: 'a' }, kept: undefined },
  { name: 'another run settled', next: { sessionId: 'a', streamId: 'later' }, kept: undefined },
  { name: 'another chat changed', next: { sessionId: 'b', streamId: 'run' }, kept: undefined },
])('names the settled run only while it is the whole change: $name (TAL-3606)', async ({ next, kept }) => {
  for (const order of [[{ sessionId: 'a', streamId: 'run' }, next], [next, { sessionId: 'a', streamId: 'run' }]]) {
    const bus = new SessionEventBus()
    const sub = bus.subscribe()
    for (const opts of order) bus.publish('session_done', opts)
    expect((await sub.next())?.stream_id).toBe(kept)
    sub.close()
  }
})
