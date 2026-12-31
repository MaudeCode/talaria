import { afterEach, describe, expect, it, vi } from 'vitest'
import { CANCEL_UNWIND_CEILING_S, SessionChannels, StreamChannel, StreamRegistry, nextItem } from './streams.js'

afterEach(() => { vi.useRealTimers() })

it('keeps more than 32 fresh subscribes from evicting a retained frame', () => {
  const channels = new SessionChannels()
  const first = channels.subscribe('chat')
  channels.emit('chat', 'bg_task_complete', { session_id: 'chat' })
  channels.unsubscribe('chat', first)
  for (let i = 0; i < 40; i++) channels.unsubscribe('chat', channels.subscribe('chat'))
  const resumed = channels.subscribe('chat', undefined, first.initialCursor)
  expect(resumed.queue.map(([event]) => event)).toEqual(['bg_task_complete'])
  channels.unsubscribe('chat', resumed)
})

it('holds a channel for the reconnect grace after its last subscriber, then starts a new incarnation', () => {
  vi.useFakeTimers()
  const channels = new SessionChannels()
  const first = channels.subscribe('chat')
  const held = first.initialCursor
  channels.unsubscribe('chat', first)
  vi.advanceTimersByTime(59_000)
  channels.emit('chat', 'bg_task_complete', { session_id: 'chat' })
  const resumed = channels.subscribe('chat', undefined, held)
  expect(resumed.queue.map(([event]) => event)).toEqual(['bg_task_complete'])
  channels.unsubscribe('chat', resumed)
  vi.advanceTimersByTime(60_000)
  expect(channels.emit('chat', 'bg_task_complete', { session_id: 'chat' })).toBe(0)
  const fresh = channels.subscribe('chat', undefined, held)
  expect(fresh.queue).toEqual([])
  expect(fresh.initialCursor).not.toBe(held)
  channels.unsubscribe('chat', fresh)
})

it('a reconnect in one profile cannot read another profile\'s channel', () => {
  const channels = new SessionChannels()
  const work = channels.subscribe('chat', 'work')
  channels.emit('chat', 'bg_task_complete', { session_id: 'chat' }, 'work')
  const other = channels.subscribe('chat', 'default', work.initialCursor)
  expect(other.queue).toEqual([])
  channels.unsubscribe('chat', work)
  channels.unsubscribe('chat', other)
})

it('delivers a check-in only to current Talk listeners without adding it to resume history', () => {
  const channels = new SessionChannels()
  const ordinary = channels.subscribe('chat')
  const listening = channels.subscribe('chat', 'default', null, true)
  const checkin = { session_id: 'chat', text: 'Still checking the logs.', work_id: 'task' }
  channels.emit('chat', 'talk_checkin', checkin)
  channels.emit('chat', 'session-updated', { session_id: 'chat' })
  expect(ordinary.queue.map(([event]) => event)).toEqual(['session-updated'])
  expect(listening.queue[0]).toEqual(['talk_checkin', checkin])
  channels.unsubscribe('chat', listening)
  const resumed = channels.subscribe('chat', 'default', listening.initialCursor, true)
  expect(resumed.queue.map(([event]) => event)).toEqual(['session-updated'])
  channels.unsubscribe('chat', resumed)
  channels.unsubscribe('chat', ordinary)
})

it('announces cache expiry once to the profile that saw the live deadline before subscribing', () => {
  vi.useFakeTimers()
  const channels = new SessionChannels()
  channels.schedulePromptCacheExpiry('chat', 'work', 1)
  const other = channels.subscribe('chat', 'default')
  const viewer = channels.subscribe('chat', 'work')
  channels.schedulePromptCacheExpiry('chat', 'work', 90)
  vi.advanceTimersByTime(999)
  expect(viewer.queue).toEqual([])
  vi.advanceTimersByTime(1)
  expect(viewer.queue.map(([event, data]) => [event, data])).toEqual([['session-updated', { session_id: 'chat', source: 'prompt_cache_expired' }]])
  expect(other.queue).toEqual([])
  channels.unsubscribe('chat', viewer)
  channels.unsubscribe('chat', other)
})

it('coalesces ten identical session updates for a stalled subscriber', async () => {
  const channels = new SessionChannels()
  const sub = channels.subscribe('chat')
  for (let i = 0; i < 10; i++) expect(channels.emit('chat', 'session-updated', { session_id: 'chat' })).toBe(1)
  expect(sub.queue).toHaveLength(1)
  expect((await nextItem(sub, 100))?.slice(0, 2)).toEqual(['session-updated', { session_id: 'chat' }])
  channels.unsubscribe('chat', sub)
})

it('preserves distinct payloads, intervening events, profile isolation and the queue bound', () => {
  const channels = new SessionChannels()
  const sub = channels.subscribe('chat')
  const emit = (count: number) => channels.emit('chat', 'session-updated', { session_id: 'chat', message_count: count })
  emit(1)
  emit(2)
  channels.emit('chat', 'process_complete', { session_id: 'chat' })
  emit(2)
  expect(sub.queue.map(([event]) => event)).toEqual(['session-updated', 'session-updated', 'process_complete', 'session-updated'])
  channels.emit('chat', 'session-updated', { session_id: 'chat' }, 'other-profile')
  expect(sub.queue).toHaveLength(4)
  for (let i = 3; i < 100; i++) emit(i)
  expect(sub.queue).toHaveLength(64)
  expect(sub.queue.at(-1)?.slice(0, 2)).toEqual(['session-updated', { session_id: 'chat', message_count: 99 }])
  channels.unsubscribe('chat', sub)
})

// TAL-2644: a reload's persisted rows hold the run's output, never its pending prompts or its outcome.
it('a live-tail attach skips the buffered output without taking it from a later attach (TAL-3607)', () => {
  const channel = new StreamChannel()
  const frames = [['token', { text: 'before' }], ['tool', { id: 't' }], ['approval', { approval_id: 'a1' }], ['tool_complete', { id: 't' }], ['clarify', { clarify_id: 'q1' }], ['done', {}]] as const
  for (const [event, data] of frames) channel.put([event, data, null])
  for (const tail of [true, true, false]) {
    const [next] = channel.subscribeWithSnapshot({ tail })
    expect(next.queue.map(([event]) => event)).toEqual(tail ? ['approval', 'clarify', 'done'] : frames.map(([event]) => event))
    channel.unsubscribe(next)
  }
})

// TAL-3607: a viewer that is already attached takes no journaled frame from the next one. A frame without an id cannot be
// named by a client that reconnects, so once sent live it is not kept; the outcome is, or a late attach would wait forever.
it('a second viewer starts with the journaled frames the first one already received', () => {
  const channel = new StreamChannel()
  channel.put(['token', { text: 'unnamed' }, null])
  const [first] = channel.subscribeWithSnapshot()
  channel.put(['tool', { id: 't' }, 'run:1'])
  channel.put(['token', { text: 'Hel' }, 'run:2'])
  channel.put(['approval', { approval_id: 'a1' }, 'run:3'])
  channel.put(['token', { text: 'lo' }, 'run:4'])
  channel.put(['bg_task_complete', {}, null])
  channel.put(['run_status', {}, 'run:5'])
  expect(channel.subscribeWithSnapshot()[0].queue.map(([, , id]) => id)).toEqual(['run:1', 'run:2', 'run:3', 'run:4', 'run:5'])
  // A merged run carries its last delta's id and ends at a journaled frame, so a cursor covers only what was sent before it.
  channel.put(['token', { text: ' wor' }, 'run:6'])
  channel.put(['token', { text: 'ld' }, 'run:7'])
  expect(channel.subscribeWithSnapshot({ tail: true })[0].queue).toEqual([['token', { text: 'Hel' }, 'run:2'], ['approval', { approval_id: 'a1' }, 'run:3'], ['token', { text: 'lo' }, 'run:4'], ['run_status', {}, 'run:5'], ['token', { text: ' world' }, 'run:7']])
  channel.put(['stream_end', {}, null])
  expect(channel.subscribeWithSnapshot()[0].queue.at(-1)?.[0]).toBe('stream_end')
  expect(first.queue).toHaveLength(10)
})

// TAL-2694: the unsaved row's output and the live frames come from one synchronous snapshot, so a delta put right after
// the attach arrives once, after the prefix. The merged reasoning frame keeps the newest titles, disclosure key and group.
it('a live-tail attach starts with the unsaved row\'s output, merged, ahead of the live frames', () => {
  const channel = new StreamChannel()
  channel.put(['reasoning', { text: '**Plan**', titles: ['Plan'], disclosure_key: 'k0', group_id: 'g1' }, null])
  channel.put(['reasoning', { text: ' more', disclosure_key: 'k0', group_id: 'g1' }, null])
  channel.put(['reasoning', { text: '', titles: ['Plan', 'Next'], disclosure_key: 'k0' }, null])
  channel.put(['token', { text: 'Hel' }, null])
  const [sub] = channel.subscribeWithSnapshot({ tail: true })
  channel.put(['token', { text: 'lo' }, null])
  expect(sub.queue).toEqual([
    ['reasoning', { text: '**Plan** more', titles: ['Plan', 'Next'], disclosure_key: 'k0', group_id: 'g1' }, null],
    ['token', { text: 'Hel' }, null],
    ['token', { text: 'lo' }, null],
  ])
})

describe('ephemeral MCP progress snapshots', () => {
  it('broadcasts a cleared progress value without retaining it for the next attach', () => {
    const channel = new StreamChannel()
    const [live] = channel.subscribeWithSnapshot()
    channel.put(['tool_progress', { id: 'a', progress: { percent: 42, message: 'obsolete' } }, null])
    channel.put(['tool_progress', { id: 'a', progress: null }, null])
    expect(live.queue.at(-1)?.[1]).toEqual({ id: 'a', progress: null })
    const [reloaded] = channel.subscribeWithSnapshot()
    expect(reloaded.queue).toEqual([])
  })

  it('keeps only the latest update and drops it on completion and every terminal event', () => {
    for (const event of ['tool_complete', 'done', 'cancel', 'apperror', 'error', 'stream_end']) {
      const channel = new StreamChannel()
      channel.put(['tool', { id: 'a' }, 'run:1'])
      channel.put(['tool_progress', { id: 'a', progress: { percent: 10, message: 'old' } }, null])
      channel.put(['tool_progress', { id: 'a', progress: { percent: 42, message: 'latest' } }, null])
      const [first] = channel.subscribeWithSnapshot()
      expect(first.queue.map((row) => row[0])).toEqual(['tool', 'tool_progress'])
      expect(first.queue[1]?.[1]).toMatchObject({ progress: { percent: 42 } })
      channel.unsubscribe(first)
      channel.put([event, { id: 'a' }, 'run:2'])
      const [next] = channel.subscribeWithSnapshot()
      expect(next.queue.some((row) => row[0] === 'tool_progress')).toBe(false)
    }
  })
})

it('a run that has been cancelling past the unwind ceiling with no live channel no longer blocks the session', () => {
  const registry = new StreamRegistry()
  registry.registerActiveRun({ stream_id: 'stuck-run', session_id: 'stuck-session', phase: 'cancelling', cancelled_at: 1_000, started_at: 900 } as never)
  expect(registry.activeRunStreamForSession('stuck-session', 1_000 + 60)).toBe('stuck-run')
  expect(registry.activeRunStreamForSession('stuck-session', 1_000 + CANCEL_UNWIND_CEILING_S)).toBeNull()
})
