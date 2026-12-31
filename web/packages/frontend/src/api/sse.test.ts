import { afterEach, expect, it, vi } from 'vitest'
import { openChatStream, openGroupStream, openKanbanEventStream, openSessionListStream, openSessionStream, SSE_CLOSED, type SseHandle } from './sse'

vi.unmock('./sse')

afterEach(() => vi.unstubAllGlobals())

it('sends the revision of the cached transcript, and asks for the current one when nothing is cached', () => {
  const urls: URL[] = []
  vi.stubGlobal('EventSource', class extends EventTarget {
    constructor(url: string) { super(); urls.push(new URL(url)) }
    close = vi.fn()
  })
  const cb = { onEvent: vi.fn() }
  openSessionStream('cached', cb, 'r1').close()
  openSessionStream('uncached', cb).close()
  expect(urls.map((url) => url.searchParams.get('known_revision'))).toEqual(['r1', 'none'])
})

it('gives a chat frame that came without an id none, though the browser repeats the previous one (TAL-3607)', () => {
  vi.stubGlobal('EventSource', RotatingSource)
  const ids: string[] = []
  openChatStream('run', null, { onEvent: (_event, id) => ids.push(id) })
  for (const lastEventId of ['', 'run:1', 'run:1', 'run:1', 'run:2']) RotatingSource.last.dispatchEvent(new MessageEvent('token', { data: '{"text":"a"}', lastEventId }))
  expect(ids).toEqual(['', 'run:1', '', '', 'run:2'])
})

it('sends tail=1 only for a live-tail attach, never beside a resume cursor (TAL-2644)', () => {
  const urls: URL[] = []
  vi.stubGlobal('EventSource', class extends EventTarget {
    constructor(url: string) { super(); urls.push(new URL(url)) }
    close = vi.fn()
  })
  const cb = { onEvent: vi.fn() }
  openChatStream('run', 'tail', cb).close()
  openChatStream('run', { afterSeq: 3, afterEventId: 'run:3' }, cb).close()
  openChatStream('run', null, cb).close()
  expect(urls.map((url) => [url.searchParams.get('tail'), url.searchParams.get('after_seq')])).toEqual([['1', null], [null, '3'], [null, null]])
})

/** What a browser does when a response ends cleanly: it fires a plain `error` event, stays connecting, and reopens by itself. */
class RotatingSource extends EventTarget {
  static last: RotatingSource
  readyState = 1
  closed = false
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor() { super(); RotatingSource.last = this }
  close() { this.closed = true; this.readyState = 2 }
  rotate() { this.readyState = 0; this.dispatchEvent(new Event('error')); this.onerror?.(); this.readyState = 1; this.onopen?.() }
  frame(name: string, data: unknown) { this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) })) }
}

const emptyGroup = { available: false, reason: null, room: null, rows: [], paused: [], cursor: 0, has_more: false, next_before_seq: null }

it.each<{ feed: string; open: (onFrame: () => void) => SseHandle; name: string; data: unknown }>([
  { feed: 'chat', open: (onEvent) => openChatStream('run', null, { onEvent }), name: 'token', data: { text: 'Hi' } },
  { feed: 'session channel', open: (onEvent) => openSessionStream('s', { onEvent }), name: 'session-updated', data: { session_id: 's' } },
  { feed: 'merged sidebar', open: (onEvent) => openSessionListStream({ onEvent }), name: 'initial', data: {} },
  { feed: 'groups', open: (onView) => openGroupStream('room', onView), name: 'snapshot', data: emptyGroup },
  { feed: 'kanban', open: (onEvents) => openKanbanEventStream(undefined, 0, onEvents), name: 'events', data: { events: [{ id: 1 }] } },
])('the $feed feed keeps its source through a clean server end and delivers the next frame', ({ open, name, data }) => {
  vi.stubGlobal('EventSource', RotatingSource)
  const onFrame = vi.fn()
  const handle = open(onFrame)
  const source = RotatingSource.last
  source.rotate()
  expect(source.closed).toBe(false)
  expect(handle.readyState()).not.toBe(SSE_CLOSED)
  source.frame(name, data)
  expect(onFrame).toHaveBeenCalledOnce()
  handle.close()
})
