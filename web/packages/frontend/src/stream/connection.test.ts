import { deferred, sessionFixture, testQueryClient } from '../test/fixtures'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { type QueryClient, QueryObserver } from '@tanstack/react-query'
import ownerFixture from '../../../../../contracts/fixtures/gateway-owner.json'
import { ChatStartResponseSchema } from '@maudecode/talaria-web-contracts'
import { keys } from '../api/queryKeys'
import { ApiError } from '../schemas/common'
import { readPersisted } from '../lib/persisted'
import type { ChatEvent } from '@maudecode/talaria-web-contracts'
import { parseChatEvent } from '@maudecode/talaria-web-contracts'

let readyState = 1
const opened: { streamId: string; replay: { afterSeq: number; afterEventId: string } | 'tail' | null; onEvent: (event: ChatEvent, lastEventId: string) => void; onOpen: () => void; onError: (readyState: number) => void; close: ReturnType<typeof vi.fn> }[] = []

vi.mock(import('../api/endpoints'), () => ({
  fetchStreamStatus: vi.fn(() => Promise.resolve({ active: true, replay_available: true, stream_id: 'run-a', blocking_stream_id: null })),
  fetchSession: vi.fn(),
  startChat: vi.fn(),
  cancelChat: vi.fn(),
  ackBackgroundTask: vi.fn(() => Promise.resolve({})),
}))
vi.mock('../features/toast/toast', () => ({ showToast: vi.fn() }))
vi.mock('../api/sse', () => ({
  SSE_CLOSED: 2,
  openChatStream: (streamId: string, replay: { afterSeq: number; afterEventId: string } | 'tail' | null, cb: { onEvent: (event: ChatEvent, lastEventId: string) => void; onOpen: () => void; onError: (readyState: number) => void }) => {
    const close = vi.fn()
    opened.push({ streamId, replay, onEvent: cb.onEvent, onOpen: cb.onOpen, onError: cb.onError, close })
    return { close, readyState: () => close.mock.calls.length ? 2 : readyState }
  },
}))

const { attachToStream, resetConnectionsForTests, teardown, teardownAll, discardSession, configureStream, hasLiveConnection, reconcileSession, startTurn, cancelTurn, retryPendingTurn, reloadUncertainSend, restoreSend } = await import('./connection')
const { onReturnToComposer, rememberOwnSteer, returnToComposer } = await import('../features/composer/composerReturn')
const withdrawn = (steer_id: string | null, reason: string, text: string) => parseChatEvent('steer_withdrawn', JSON.stringify({ steer_id, reason, text }))!
const { getStreamState, resetStreamStoreForTests, getTurnIntent } = await import('./store')
const { beginFirstSend, bindFirstSend, getFirstSend } = await import('../features/chat/firstSend')
const { liveText } = await import('./reducer')

const api = await import('../api/endpoints')
const { showToast } = await import('../features/toast/toast')

const SID = 'sess-1'
const token = (text: string): ChatEvent => parseChatEvent('token', JSON.stringify({ text }))!

describe('turn boundary cache invalidation (TAL-1210)', () => {
  let qc: QueryClient
  const cachedKeys = [keys.sessions.detail(SID), keys.sessions.detail('other'), keys.sessions.list({}), keys.sessions.status(SID), keys.sessions.status('other'), keys.sessions.usage(SID), keys.sessions.usage('other'), keys.background(SID)]
  beforeEach(() => {
    opened.length = 0
    readyState = 1
    resetStreamStoreForTests()
    qc = testQueryClient()
    configureStream({ queryClient: qc })
    for (const key of cachedKeys) qc.setQueryData(key, {})
  })
  afterEach(() => { resetConnectionsForTests(); qc.clear() })

  it('uses one session cache for live todos and authoritative reconnect clears', async () => {
    const initial = sessionFixture({ session_id: SID })
    qc.setQueryData(keys.sessions.detail(SID), { session: initial })
    await attachToStream(SID, 'run-a')
    const plan = { display_items: [{ text: 'Owner task', state: 'pending' }], total_count: 1 }
    opened[0]!.onEvent(parseChatEvent('todo_state', JSON.stringify(plan))!, 'run-a:1')
    expect(qc.getQueryData<{ session: typeof initial }>(keys.sessions.detail(SID))?.session.todo_state).toEqual(plan)
    opened[0]!.onEvent(parseChatEvent('session_snapshot', JSON.stringify({ session: { ...initial, todo_state: { display_items: [], total_count: 0 } } }))!, 'run-a:2')
    expect(qc.getQueryData<{ session: typeof initial }>(keys.sessions.detail(SID))?.session.todo_state).toEqual({ display_items: [], total_count: 0 })
    expect(qc.getQueryData<{ session: typeof initial }>(keys.sessions.detail('other'))?.session).toBeUndefined()
  })

  it('ignores a replayed frame older than the last one applied, in the cache as in the live turn (TAL-3606)', async () => {
    const current = sessionFixture({ session_id: SID, messages: [{ role: 'user', message_id: '2', content: 'Current' }] })
    const older = sessionFixture({ session_id: SID, messages: [{ role: 'user', message_id: '1', content: 'Older' }] })
    const cached = () => qc.getQueryData<{ session: typeof current }>(keys.sessions.detail(SID))?.session
    await attachToStream(SID, 'run-a')
    opened[0]!.onEvent(parseChatEvent('session_snapshot', JSON.stringify({ session: current }))!, 'run-a:7')
    expect(cached()).toEqual(current)
    opened[0]!.onEvent(parseChatEvent('session_snapshot', JSON.stringify({ session: older }))!, 'run-a:5')
    expect(cached()).toEqual(current)
    opened[0]!.onEvent(parseChatEvent('todo_state', JSON.stringify({ display_items: [], total_count: 0 }))!, '')
    expect(cached()?.todo_state).toEqual({ display_items: [], total_count: 0 })
  })

  // TAL-2644: a live-tail attach rereads the detail, so a live write regularly lands while that read is in flight.
  const plan = { display_items: [{ text: 'Owner task', state: 'pending' }], total_count: 1 }
  const goal = { text: 'Ship it', status: 'parked', turns_used: 4, max_turns: 20, reason: 'CI running', parked_until: null }
  const notices = [{ key: 'n1', level: 'info', text: 'Live notice', expires_at: null }]
  it.each([
    ['todo_state', plan, 'todo_state', { display_items: [{ text: 'Old task', state: 'pending' }], total_count: 1 }, plan],
    ['session_goal', { session_id: SID, goal }, 'goal', { ...goal, status: 'active', reason: null }, goal],
    ['notices', { session_id: SID, notices }, 'notices', [], notices],
    ['title', { session_id: SID, title: 'Live title' }, 'title', 'Old title', 'Live title'],
  ] as const)('keeps a live %s when a detail read started before it answers later, then rereads', async (event, data, field, before, after) => {
    const stale = sessionFixture({ session_id: SID, [field]: before })
    qc.setQueryData(keys.sessions.detail(SID), { session: stale })
    const late = deferred<{ session: typeof stale }>()
    const reads = [late.promise, Promise.resolve({ session: sessionFixture({ session_id: SID, [field]: after }) })]
    const observer = new QueryObserver(qc, { queryKey: keys.sessions.detail(SID), queryFn: () => reads.shift()!, staleTime: Infinity })
    const unsubscribe = observer.subscribe(() => undefined)
    void observer.refetch()
    await attachToStream(SID, 'run-a')
    opened[0]!.onEvent(parseChatEvent(event, JSON.stringify(data))!, 'run-a:1')
    late.resolve({ session: stale })
    const settled = async () => {
      await vi.waitFor(() => expect(qc.isFetching({ queryKey: keys.sessions.detail(SID) })).toBe(0))
      expect((qc.getQueryData<{ session: typeof stale }>(keys.sessions.detail(SID))?.session as Record<string, unknown>)[field]).toEqual(after)
    }
    await settled()
    // The cancelled read's other fields converge on a reread the server answers after the live write.
    await vi.waitFor(() => expect(reads).toHaveLength(0))
    await settled()
    unsubscribe()
  })

  it.each(['done', 'apperror', 'error', 'cancel'] as const)('%s keeps the embedded session fresh and refreshes only its metadata and lists', async (event) => {
    await attachToStream(SID, 'run-a')
    const session = sessionFixture({ session_id: SID, messages: [{ role: 'assistant', message_id: '2', content: 'Settled reply' }] })
    const write = vi.spyOn(qc, 'setQueryData')
    opened[0]!.onEvent(parseChatEvent(event, JSON.stringify({ session, error: 'Synthetic error' }))!, 'run-a:1')
    expect(write).toHaveBeenCalledExactlyOnceWith(keys.sessions.detail(SID), { session })
    expect(qc.getQueryState(keys.sessions.detail(SID))?.isInvalidated).toBe(false)
    expect(qc.getQueryState(keys.sessions.detail('other'))?.isInvalidated).toBe(false)
    for (const key of [keys.sessions.list({}), keys.sessions.status(SID), keys.sessions.usage(SID), keys.background(SID)]) expect(qc.getQueryState(key)?.isInvalidated).toBe(true)
    for (const key of [keys.sessions.status('other'), keys.sessions.usage('other')]) expect(qc.getQueryState(key)?.isInvalidated).toBe(false)
  })

  it('still refreshes detail when an older server omits the settled session', async () => {
    await attachToStream(SID, 'run-a')
    const write = vi.spyOn(qc, 'setQueryData')
    opened[0]!.onEvent(parseChatEvent('done', '{}')!, 'run-a:1')
    expect(write).not.toHaveBeenCalled()
    expect(qc.getQueryState(keys.sessions.detail(SID))?.isInvalidated).toBe(true)
  })

  it.each([false, true])('turn start refreshes only lists and the admitted session status, native owner=%s', async (native) => {
    vi.mocked(api.startChat).mockResolvedValueOnce({ stream_id: 'run-a', ...(native ? { session: sessionFixture({ session_id: SID }), owner_attachment: ChatStartResponseSchema.parse(ownerFixture.voice_stop_response).owner_attachment } : {}) })
    await startTurn({ sessionId: SID, message: 'Next turn', request: {} })
    for (const key of cachedKeys) expect(qc.getQueryState(key)?.isInvalidated).toBe(key[1] === 'list' || (key[1] === 'status' && key[2] === SID))
  })
})

describe('terminal cache handoff', () => {
  beforeEach(() => { opened.length = 0; readyState = 1; resetStreamStoreForTests() })
  afterEach(() => resetConnectionsForTests())

  it.each(['done', 'cancel', 'apperror', 'error'])('installs %s without refetching, but reloads an incomplete terminal snapshot', async (event) => {
    const qc = testQueryClient()
    configureStream({ queryClient: qc })
    const settled = sessionFixture({ session_id: SID, messages: [{ role: 'assistant', message_id: 'm1', content: 'Settled' }] })
    const fetch = vi.fn(() => Promise.resolve({ session: settled }))
    const observer = new QueryObserver(qc, { queryKey: keys.sessions.detail(SID), initialData: { session: sessionFixture({ session_id: SID, messages: [] }) }, staleTime: Infinity, queryFn: fetch })
    const release = observer.subscribe(() => undefined)
    try {
      await attachToStream(SID, 'cache-run')
      opened[0]!.onEvent(parseChatEvent(event, JSON.stringify({ session: settled }))!, '')
      expect(qc.getQueryData(keys.sessions.detail(SID))).toEqual({ session: settled })
      expect(fetch).not.toHaveBeenCalled()
      await attachToStream(SID, 'incomplete-run')
      opened[1]!.onEvent(parseChatEvent(event, JSON.stringify({ session: { session_id: SID } }))!, '')
      await qc.refetchQueries({ queryKey: keys.sessions.detail(SID), type: 'active' }, { cancelRefetch: false })
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally { release(); qc.clear() }
  })
})

describe('stream attach cursor (TAL-316)', () => {
  it('retains the complete live turn through A -> B -> A and resumes only unseen frames (TAL-1050)', async () => {
    await attachToStream(SID, 'run-a', { transcript_seq: { stream_id: 'run-a', seq: 0 } })
    const original = opened[0]!
    original.onEvent(token('Hello'), 'run-a:1')
    original.onEvent(parseChatEvent('reasoning', JSON.stringify({ text: 'Checking.' }))!, 'run-a:2')
    original.onEvent(parseChatEvent('tool', JSON.stringify({ id: 'tool-a', name: 'read_file' }))!, 'run-a:3')
    original.onEvent(token(' world'), 'run-a:4')
    const before = getStreamState().turns[SID]!
    teardown(SID)
    expect(getStreamState().turns[SID]?.segments).toEqual(before.segments)
    expect(getStreamState().turns[SID]?.lastEventId).toBe('run-a:4')
    await attachToStream('session-b', 'run-b')
    teardown('session-b')
    await attachToStream(SID, 'run-a', { transcript_seq: { stream_id: 'run-a', seq: 0 } })
    const resumed = opened[2]!
    expect(resumed.replay).toEqual({ afterSeq: 4, afterEventId: 'run-a:4' })
    original.onEvent(token('STALE'), 'run-a:5')
    resumed.onEvent(token(' world'), 'run-a:4')
    resumed.onEvent(token('!'), 'run-a:5')
    expect(liveText(getStreamState().turns[SID]!)).toBe('Hello world!')
    expect(getStreamState().turns[SID]?.toolOrder).toEqual(['tool-a'])
    expect(getStreamState().turns[SID]?.reasoningText).toBe('Checking.')
  })

  beforeEach(() => { opened.length = 0; readyState = 1; resetStreamStoreForTests() })
  afterEach(() => { resetConnectionsForTests() })

  it('resumes a reloaded session from the detail transcript cursor for that stream', async () => {
    await attachToStream(SID, 'run-a', { transcript_seq: { stream_id: 'run-a', seq: 0 } })
    expect(opened.map((o) => [o.streamId, o.replay])).toEqual([['run-a', { afterSeq: 0, afterEventId: '' }]])
  })

  // TAL-2644: the detail's persisted rows already hold what the run buffered before this attach.
  it('attaches an active run at its live tail when the detail states no cursor, or a cursor for another stream', async () => {
    await attachToStream(SID, 'run-a')
    teardown(SID)
    await attachToStream(SID, 'run-b', { transcript_seq: { stream_id: 'run-a', seq: 7 } })
    expect(opened.map((o) => [o.streamId, o.replay])).toEqual([['run-a', 'tail'], ['run-b', 'tail']])
    expect(getStreamState().turns[SID]?.claimsPersistedRows).toBe(false)
  })

  // Rows the server saved between the detail read and the subscription are not in the cached detail.
  it.each([[undefined, true], [{ stream_id: 'run-a', seq: 0 }, false]] as const)('with transcript_seq %j, an opened attach rereads the session detail: %s', async (transcriptSeq, reread) => {
    const qc = testQueryClient()
    configureStream({ queryClient: qc })
    qc.setQueryData(keys.sessions.detail(SID), { session: sessionFixture({ session_id: SID }) })
    await attachToStream(SID, 'run-a', transcriptSeq ? { transcript_seq: transcriptSeq } : {})
    opened[0]!.onOpen()
    expect(qc.getQueryState(keys.sessions.detail(SID))?.isInvalidated).toBe(reread)
    qc.clear()
  })

  it('replays a finished run\'s journal without a cursor, never at its tail', async () => {
    vi.mocked(api.fetchStreamStatus).mockResolvedValueOnce({ active: false, replay_available: true, stream_id: 'run-a', blocking_stream_id: null })
    await attachToStream(SID, 'run-a')
    expect(opened.map((o) => o.replay)).toEqual([null])
  })

  // The browser would reopen the same `tail=1` URL and skip what the run buffered while the connection was down. Without a
  // journaled id the server cannot tell what the turn shows, so its output starts over from where a fresh detail says the
  // transcript ends (TAL-3607).
  it.each([
    ['', undefined, 'tail', 'Live on'],
    ['', { stream_id: 'run-a', seq: 2 }, { afterSeq: 2, afterEventId: '' }, 'Live on'],
    ['run-a:4', undefined, { afterSeq: 4, afterEventId: 'run-a:4' }, 'LiveLive on'],
  ] as const)('a dropped live-tail attach that received "%s", with transcript_seq %j now, reopens from %j', async (lastEventId, transcriptSeq, replay, shown) => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    if (!lastEventId) vi.mocked(api.fetchSession).mockResolvedValueOnce({ session: sessionFixture({ session_id: SID, active_stream_id: 'run-a', ...(transcriptSeq ? { transcript_seq: transcriptSeq } : {}) }) })
    await attachToStream(SID, 'run-a', { pending_steers: [{ steer_id: 's1', text: 's1', submitted_at: 1, state: 'pending', actions: { edit: true, cancel: true, send_now: true } }] })
    opened[0]!.onEvent(token('Live'), lastEventId)
    opened[0]!.onError(0)
    expect(opened[0]!.close).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(500)
    expect(opened.map((o) => o.replay)).toEqual(['tail', replay])
    opened[1]!.onEvent(token('Live on'), '')
    expect(liveText(getStreamState().turns[SID]!)).toBe(shown)
    expect(getStreamState().turns[SID]!.pendingSteers.map((p) => p.steerId)).toEqual(['s1'])
  })

  it('an in-page reconnect keeps its own same-stream cursor, and replayed events render once', async () => {
    await attachToStream(SID, 'run-a', { transcript_seq: { stream_id: 'run-a', seq: 0 } })
    opened[0]!.onEvent(token('Hello'), 'run-a:1')
    opened[0]!.onEvent(token(' world'), 'run-a:2')
    // The first connection drops; the page reattaches to the same stream with its own cursor, not the detail's.
    readyState = 2
    await attachToStream(SID, 'run-a', { transcript_seq: { stream_id: 'run-a', seq: 0 } })
    expect(opened[1]?.replay).toEqual({ afterSeq: 2, afterEventId: 'run-a:2' })
    // An overlapping frame the server still delivers is dropped by its sequence, never by its text.
    opened[1]!.onEvent(token(' world'), 'run-a:2')
    opened[1]!.onEvent(token('!'), 'run-a:3')
    expect(liveText(getStreamState().turns[SID]!)).toBe('Hello world!')
  })
})

describe('server pending steers on attach and Stop (TAL-425)', () => {
  beforeEach(() => { opened.length = 0; readyState = 1; resetStreamStoreForTests() })
  afterEach(() => { resetConnectionsForTests() })
  const steer = (steer_id: string) => ({ steer_id, text: steer_id, submitted_at: 1, state: 'pending' as const, actions: { edit: true, cancel: true, send_now: true } })

  it('a reloaded tab shows the run\'s pending steers from the session detail', async () => {
    await attachToStream(SID, 'run-a', { pending_steers: [steer('s1'), steer('s2')] })
    expect(getStreamState().turns[SID]!.pendingSteers.map((p) => p.steerId)).toEqual(['s1', 's2'])
  })

  it('a Stop puts a withdrawn steer back in the composer of the tab that sent it, and nowhere else', async () => {
    await attachToStream(SID, 'run-a', { pending_steers: [steer('mine'), steer('theirs')] })
    const returned: string[] = []
    const stop = onReturnToComposer(SID, (text) => { returned.push(text) })
    rememberOwnSteer('mine')
    for (const id of ['mine', 'theirs', 'mine']) opened[0]!.onEvent(parseChatEvent('steer_withdrawn', JSON.stringify({ steer_id: id, reason: 'stopped', text: `${id} text` }))!, '')
    opened[0]!.onEvent(parseChatEvent('steer_withdrawn', JSON.stringify({ steer_id: null, reason: 'stopped', text: 'another surface' }))!, '')
    expect(returned).toEqual(['mine text'])
    expect(getStreamState().turns[SID]!.pendingSteers).toEqual([])
    stop()
  })

  it('remembers this tab\'s steers across a reload, forgets them once closed, and holds text until the composer is there', async () => {
    rememberOwnSteer('kept')
    rememberOwnSteer('taken')
    // The ids live in this tab's sessionStorage, so a reloaded page still knows what it sent.
    expect(JSON.parse(sessionStorage.getItem('talaria-own-steers') ?? '[]')).toEqual(expect.arrayContaining(['kept', 'taken']))
    await attachToStream(SID, 'run-a', { pending_steers: [steer('kept'), steer('taken')] })
    opened[0]!.onEvent(parseChatEvent('steer_consumed', JSON.stringify({ steer_id: 'taken', text: 'taken' }))!, '')
    expect(JSON.parse(sessionStorage.getItem('talaria-own-steers') ?? '[]')).not.toContain('taken')
    // No composer is mounted for the session yet: the stopped text waits for it instead of being dropped.
    opened[0]!.onEvent(withdrawn('kept', 'stopped', 'kept text'), '')
    const returned: string[] = []
    const stop = onReturnToComposer(SID, (text) => { returned.push(text) })
    expect(returned).toEqual(['kept text'])
    stop()
  })
})

describe('finished background work (TAL-372)', () => {
  beforeEach(() => { opened.length = 0; readyState = 1; resetStreamStoreForTests(); vi.mocked(showToast).mockClear() })
  afterEach(() => { resetConnectionsForTests() })

  it('is the server\'s record in the background card, never a toast or a per-tab acknowledgement', async () => {
    await attachToStream(SID, 'run-a')
    opened[0]!.onEvent(parseChatEvent('bg_task_complete', JSON.stringify({ session_id: SID, task_id: 'proc_1', summary: 'Background process proc_1 completed (exit_code=2).' }))!, '')
    expect(showToast).not.toHaveBeenCalled()
    expect((api as Record<string, unknown>).ackBackgroundTask).not.toHaveBeenCalled()
  })
})



describe('navigation ownership and retention (TAL-1050)', () => {
  beforeEach(() => {
    opened.length = 0
    readyState = 1
    resetStreamStoreForTests()
    vi.mocked(api.fetchStreamStatus).mockReset().mockResolvedValue({ active: true, replay_available: true, stream_id: 'run-a', blocking_stream_id: null })
    vi.mocked(api.fetchSession).mockReset()
  })
  afterEach(() => resetConnectionsForTests())

  it('coalesces pending attaches and ignores a status response after suspension', async () => {
    const status = deferred<Awaited<ReturnType<typeof api.fetchStreamStatus>>>()
    vi.mocked(api.fetchStreamStatus).mockReturnValueOnce(status.promise)
    const first = attachToStream(SID, 'run-a')
    const second = attachToStream(SID, 'run-a')
    expect(first).toBe(second)
    teardown(SID)
    await attachToStream('b', 'run-b')
    status.resolve({ active: true, replay_available: true, stream_id: 'run-a', blocking_stream_id: null })
    await first
    expect(opened.map((entry) => entry.streamId)).toEqual(['run-b'])
    expect(getStreamState().turns[SID]).toBeUndefined()
  })

  it('a superseded attach and late open/frame cannot replace the new stream', async () => {
    await attachToStream(SID, 'run-old')
    const old = opened[0]!
    old.onEvent(token('Old text'), 'run-old:8')
    const status = deferred<Awaited<ReturnType<typeof api.fetchStreamStatus>>>()
    vi.mocked(api.fetchStreamStatus).mockReturnValueOnce(status.promise)
    readyState = 2
    const stale = attachToStream(SID, 'run-old')
    await attachToStream(SID, 'run-new', { transcript_seq: { stream_id: 'run-new', seq: 0 } })
    status.resolve({ active: true, replay_available: true, stream_id: 'run-a', blocking_stream_id: null })
    await stale
    old.onOpen()
    old.onEvent(token('STALE'), 'run-old:9')
    expect(opened).toHaveLength(2)
    expect(opened[1]!.replay).toEqual({ afterSeq: 0, afterEventId: '' })
    expect(getStreamState().turns[SID]?.streamId).toBe('run-new')
    expect(liveText(getStreamState().turns[SID]!)).toBe('')
  })

  it.each(['done', 'cancel', 'apperror'] as const)('replays a hidden %s outcome into its authoritative transcript', async (event) => {
    await attachToStream(SID, 'run-a')
    opened[0]!.onEvent(token('Partial'), 'run-a:1')
    teardown(SID)
    vi.mocked(api.fetchStreamStatus).mockResolvedValueOnce({ active: false, replay_available: true, stream_id: 'run-a', blocking_stream_id: null })
    await attachToStream(SID, 'run-a')
    const session = { session_id: SID, messages: [{ role: 'assistant' as const, message_id: 'm2', content: 'Settled' }] }
    opened[1]!.onEvent(parseChatEvent(event, JSON.stringify({ session, terminal_state: event === 'done' ? 'completed' : event === 'cancel' ? 'cancelled' : 'error', type: 'error', message: 'Failed' }))!, 'run-a:2')
    expect(getStreamState().turns[SID]?.doneSession).toEqual(session)
    teardown(SID)
    expect(getStreamState().turns[SID]).toBeUndefined()
  })

  it('converges a pruned stream on fresh detail and cannot settle or close its replacement', async () => {
    const qc = testQueryClient()
    configureStream({ queryClient: qc })
    await attachToStream(SID, 'run-a')
    opened[0]!.onEvent(token('Partial'), 'run-a:1')
    teardown(SID)
    vi.mocked(api.fetchStreamStatus).mockResolvedValueOnce({ active: false, replay_available: false, stream_id: 'run-a', blocking_stream_id: null })
    vi.mocked(api.fetchSession).mockResolvedValueOnce({ session: sessionFixture({ session_id: SID, messages: [] }) })
    await attachToStream(SID, 'run-a')
    expect(getStreamState().turns[SID]?.doneSession?.messages).toEqual([])
    expect(qc.getQueryData(keys.sessions.detail(SID))).toEqual({ session: sessionFixture({ session_id: SID, messages: [] }) })

    const detail = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
    vi.mocked(api.fetchSession).mockReturnValueOnce(detail.promise)
    vi.mocked(api.fetchStreamStatus).mockResolvedValueOnce({ active: false, replay_available: false, stream_id: 'run-a', blocking_stream_id: null })
    const stale = attachToStream(SID, 'run-a')
    await Promise.resolve()
    await attachToStream(SID, 'run-new')
    detail.resolve({ session: sessionFixture({ session_id: SID, messages: [{ role: 'assistant', message_id: 'm3', content: 'STALE' }] }) })
    await stale
    expect(hasLiveConnection(SID)).toBe(true)
    expect(getStreamState().turns[SID]?.streamId).toBe('run-new')
    expect(qc.getQueryData(keys.sessions.detail(SID))).not.toEqual({ session: sessionFixture({ session_id: SID, messages: [{ role: 'assistant', message_id: 'm4', content: 'STALE' }] }) })
  })

  it('a bare stream_end cannot reopen a hidden session after its detail request resolves', async () => {
    await attachToStream(SID, 'run-a')
    const detail = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
    vi.mocked(api.fetchSession).mockReturnValueOnce(detail.promise)
    opened[0]!.onEvent(parseChatEvent('stream_end', '{}')!, 'run-a:1')
    teardown(SID)
    detail.resolve({ session: sessionFixture({ session_id: SID, active_stream_id: 'run-a' }) })
    await detail.promise
    await Promise.resolve()
    expect(opened).toHaveLength(1)
    expect(hasLiveConnection(SID)).toBe(false)
  })

  it('evicts whole inactive turns oldest first; an evicted turn cold-attaches', async () => {
    for (let index = 0; index < 21; index++) {
      await attachToStream(`session-${index}`, `run-${index}`)
      opened.at(-1)!.onEvent(token('Retained'), `run-${index}:3`)
      teardown(`session-${index}`)
    }
    expect(Object.keys(getStreamState().turns)).toHaveLength(20)
    expect(getStreamState().turns['session-0']).toBeUndefined()
    await attachToStream('session-0', 'run-0', { transcript_seq: { stream_id: 'run-0', seq: 0 } })
    expect(opened.at(-1)!.replay).toEqual({ afterSeq: 0, afterEventId: '' })
    opened.at(-1)!.onEvent(token('x'.repeat(2_000_000)), 'run-0:1')
    teardown('session-0')
    expect(Object.keys(getStreamState().turns)).toHaveLength(0)
  })

  it('deletion and context reset clear retained and pending work before identical ids can be reused', async () => {
    await attachToStream(SID, 'run-a')
    opened[0]!.onEvent(token('Private'), 'run-a:9')
    teardown(SID)
    discardSession(SID)
    expect(getStreamState().turns[SID]).toBeUndefined()
    await attachToStream(SID, 'run-a')
    opened[1]!.onEvent(token('Another context'), 'run-a:9')
    teardown(SID)
    const status = deferred<Awaited<ReturnType<typeof api.fetchStreamStatus>>>()
    vi.mocked(api.fetchStreamStatus).mockReturnValueOnce(status.promise)
    const pending = attachToStream('b', 'run-b')
    teardownAll()
    status.resolve({ active: true, replay_available: true, stream_id: 'run-a', blocking_stream_id: null })
    await pending
    expect(getStreamState().turns).toEqual({})
    await attachToStream(SID, 'run-a', { transcript_seq: { stream_id: 'run-a', seq: 0 } })
    expect(opened.at(-1)!.replay).toEqual({ afterSeq: 0, afterEventId: '' })
    expect(liveText(getStreamState().turns[SID]!)).toBe('')
  })

  it('a suppressed control message keeps the existing live transport and scene', async () => {
    await attachToStream(SID, 'run-a')
    opened[0]!.onEvent(token('Working'), 'run-a:1')
    vi.mocked(api.startChat).mockResolvedValueOnce({ status: 'suppressed' })
    vi.mocked(api.fetchSession).mockResolvedValueOnce({ session: sessionFixture({ session_id: SID }) })
    await startTurn({ sessionId: SID, message: '/control', request: {} })
    expect(opened[0]!.close).not.toHaveBeenCalled()
    expect(hasLiveConnection(SID)).toBe(true)
    opened[0]!.onEvent(token(' still'), 'run-a:2')
    expect(liveText(getStreamState().turns[SID]!)).toBe('Working still')
  })

  it('a delayed send response cannot reopen a session after navigation or context reset', async () => {
    const response = deferred<Awaited<ReturnType<typeof api.startChat>>>()
    vi.mocked(api.startChat).mockReturnValueOnce(response.promise)
    const sending = startTurn({ sessionId: SID, message: 'Go', request: {} })
    teardown(SID)
    response.resolve({ session_id: SID, stream_id: 'run-a' })
    await sending
    expect(opened).toHaveLength(0)
  })

  it('a delayed cancel acknowledgement cannot close a newer run', async () => {
    await attachToStream(SID, 'run-a')
    const response = deferred<Awaited<ReturnType<typeof api.cancelChat>>>()
    vi.mocked(api.cancelChat).mockReturnValueOnce(response.promise)
    const cancelling = cancelTurn(SID)
    await attachToStream(SID, 'run-b')
    response.resolve({ ok: true, cancelled: false })
    await cancelling
    expect(hasLiveConnection(SID)).toBe(true)
    expect(getStreamState().turns[SID]?.streamId).toBe('run-b')
  })

  it.each(['apperror', 'error'] as const)('fresh detail preserves the %s continuation link until navigation', async (event) => {
    await attachToStream(SID, 'run-a')
    const session = sessionFixture({ session_id: SID, messages: [] })
    opened[0]!.onEvent(parseChatEvent(event, JSON.stringify({ session, type: 'context_limit', message: 'Continue in another chat', continuation_session_id: 'continuation-a' }))!, 'run-a:1')
    reconcileSession(SID, session, 'run-a')
    expect(getStreamState().turns[SID]?.error?.continuationSessionId).toBe('continuation-a')
    expect(getStreamState().turns[SID]?.doneSession).toEqual(session)
    teardown(SID)
    expect(getStreamState().turns[SID]).toBeUndefined()
  })

  it('fresh detail retires only its original run when that run ended or was replaced', async () => {
    await attachToStream(SID, 'run-a')
    teardown(SID)
    reconcileSession(SID, sessionFixture({ session_id: SID, messages: [] }), 'run-a')
    expect(getStreamState().turns[SID]).toBeUndefined()
    await attachToStream(SID, 'run-b')
    reconcileSession(SID, sessionFixture({ session_id: SID, messages: [] }), 'run-a')
    expect(getStreamState().turns[SID]?.streamId).toBe('run-b')
  })
})


describe('pending admission and cancellation intent (TAL-1079)', () => {
  beforeEach(() => {
    opened.length = 0
    readyState = 1
    resetConnectionsForTests()
    resetStreamStoreForTests()
    vi.mocked(api.startChat).mockReset()
    vi.mocked(api.fetchStreamStatus).mockReset().mockResolvedValue({ active: true, stream_id: 'run-a', blocking_stream_id: 'run-a' })
    vi.mocked(api.fetchSession).mockReset().mockResolvedValue({ session: sessionFixture({ session_id: SID, messages: [] }) })
  })
  afterEach(() => { vi.useRealTimers(); resetConnectionsForTests(); localStorage.clear() })

  it('deduplicates unresolved sends and does not let an old auth response settle a new identical session', async () => {
    const old = deferred<Awaited<ReturnType<typeof api.startChat>>>()
    const fresh = deferred<Awaited<ReturnType<typeof api.startChat>>>()
    vi.mocked(api.startChat).mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    const first = startTurn({ sessionId: SID, message: 'Same', request: {} })
    expect(startTurn({ sessionId: SID, message: 'Same', request: {} })).toBe(first)
    expect(api.startChat).toHaveBeenCalledOnce()
    teardownAll()
    const next = startTurn({ sessionId: SID, message: 'Same', request: {} })
    old.resolve({ stream_id: 'old' })
    await first
    expect(getTurnIntent(SID).send?.text).toBe('Same')
    expect(opened).toHaveLength(0)
    fresh.resolve({ stream_id: 'new' })
    await next
    expect(opened.map((s) => s.streamId)).toEqual(['new'])
    expect(getTurnIntent(SID).send).toBeUndefined()
  })

  it.each([false, true])('settles no-stream ownership with embedded session=%s without an eager detail refresh', async (embedded) => {
    const session = sessionFixture({ session_id: SID, messages: [{ role: 'user', message_id: '1', content: 'First occurrence' }] })
    const detail = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
    const qc = testQueryClient()
    configureStream({ queryClient: qc })
    qc.setQueryData(keys.sessions.list({}), { sessions: [] })
    const observer = new QueryObserver(qc, { queryKey: keys.sessions.detail(SID), queryFn: () => api.fetchSession(SID, { messages: true, msg_limit: 120 }), initialData: { session: sessionFixture({ session_id: SID, messages: [] }) }, staleTime: Infinity })
    const off = observer.subscribe(() => undefined)
    beginFirstSend('First occurrence')
    bindFirstSend(SID)
    vi.mocked(api.startChat).mockResolvedValue({ status: 'suppressed', ...(embedded ? { session } : {}) })
    vi.mocked(api.fetchSession).mockReturnValue(detail.promise)
    const sending = startTurn({ sessionId: SID, message: 'First occurrence', request: {} })
    await Promise.resolve()
    expect(api.fetchSession).toHaveBeenCalledTimes(embedded ? 0 : 1)
    if (!embedded) {
      expect(getTurnIntent(SID).send?.text).toBe('First occurrence')
      expect(getFirstSend()?.text).toBe('First occurrence')
      expect(qc.getQueryData<{ session: typeof session }>(keys.sessions.detail(SID))?.session.messages).toEqual([])
      detail.resolve({ session })
    }
    await sending
    expect(getTurnIntent(SID).send).toBeUndefined()
    expect(getFirstSend()).toBeNull()
    expect(qc.getQueryData<{ session: typeof session }>(keys.sessions.detail(SID))?.session.messages).toEqual(session.messages)
    expect(qc.getQueryState(keys.sessions.detail(SID))?.isInvalidated).toBe(false)
    expect(qc.getQueryState(keys.sessions.list({}))?.isInvalidated).toBe(true)
    expect(opened).toHaveLength(0)
    off()
    qc.clear()
  })

  it.each([false, true])('settles an owner voice stop without a new stream or retry, running=%s', async (running) => {
    const response = ChatStartResponseSchema.parse(ownerFixture.voice_stop_response)
    const sessionId = response.session_id!
    const qc = testQueryClient()
    configureStream({ queryClient: qc })
    if (running) {
      await attachToStream(sessionId, 'run-a')
      opened[0]!.onEvent(token('Existing answer'), 'run-a:1')
    }
    beginFirstSend('stop')
    bindFirstSend(sessionId)
    vi.mocked(api.startChat).mockResolvedValue(response)
    await startTurn({ sessionId, message: 'stop', request: {} })
    expect(getTurnIntent(sessionId).send).toBeUndefined()
    expect(getFirstSend()).toBeNull()
    expect(api.startChat).toHaveBeenCalledOnce()
    expect(api.fetchSession).not.toHaveBeenCalled()
    expect(opened).toHaveLength(running ? 1 : 0)
    if (running) {
      expect(opened[0]!.close).not.toHaveBeenCalled()
      expect(liveText(getStreamState().turns[sessionId]!)).toBe('Existing answer')
    }
    expect(showToast).not.toHaveBeenCalled()
    qc.clear()
  })

  it('does not restart a turn whose terminal event arrived before its start response', async () => {
    const response = deferred<Awaited<ReturnType<typeof api.startChat>>>()
    vi.mocked(api.startChat).mockReturnValue(response.promise)
    const sending = startTurn({ sessionId: SID, message: 'Go', request: {} })
    await attachToStream(SID, 'run-a')
    opened[0]!.onEvent(parseChatEvent('done', JSON.stringify({ session: sessionFixture({ session_id: SID }), terminal_state: 'completed' }))!, 'run-a:2')
    response.resolve({ stream_id: 'run-a' })
    await sending
    expect(opened).toHaveLength(1)
    expect(getStreamState().turns[SID]?.status).toBe('done')
  })

  it('reconciles an uncertain transport outcome without replaying or declaring it accepted', async () => {
    vi.mocked(api.startChat).mockRejectedValue(new ApiError({ kind: 'timeout', path: '/api/chat/start', message: 'Timed out' }))
    await expect(startTurn({ sessionId: SID, message: 'Same', request: {}, recover: true })).rejects.toThrow('Timed out')
    expect(api.fetchSession).toHaveBeenCalledOnce()
    expect(getTurnIntent(SID).send).toMatchObject({ text: 'Same', uncertain: true })
    await expect(startTurn({ sessionId: SID, message: 'Same', request: {} })).rejects.toThrow('Send could not be confirmed')
    expect(api.startChat).toHaveBeenCalledOnce()
  })

  it('leaves Sending at once and bounds the check of an uncertain send (TAL-3095)', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    try {
      const detail = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
      vi.mocked(api.fetchSession).mockReturnValue(detail.promise)
      vi.mocked(api.startChat).mockRejectedValue(new ApiError({ kind: 'timeout', path: '/api/chat/start', message: 'Timed out' }))
      const sending = startTurn({ sessionId: SID, message: 'Same', request: {} })
      await vi.waitFor(() => expect(api.fetchSession).toHaveBeenCalledOnce())
      expect(getTurnIntent(SID).send).toMatchObject({ text: 'Same', reconciling: true })
      expect(timeout).toHaveBeenCalledWith(15_000)
      expect(vi.mocked(api.fetchSession).mock.calls[0]![2]).toBe(timeout.mock.results.at(-1)!.value)
      detail.resolve({ session: sessionFixture({ session_id: SID, messages: [] }) })
      await expect(sending).rejects.toThrow('Timed out')
      expect(getTurnIntent(SID).send).toMatchObject({ uncertain: true })
      expect(getTurnIntent(SID).send?.reconciling).toBeFalsy()
    } finally { timeout.mockRestore() }
  })

  it('follows the turn without a lock when the session reports this start admitted it (TAL-3095)', async () => {
    vi.mocked(api.startChat).mockRejectedValue(new ApiError({ kind: 'timeout', path: '/api/chat/start', message: 'Timed out' }))
    vi.mocked(api.fetchSession).mockImplementation(() => Promise.resolve({ session: sessionFixture({ session_id: SID, messages: [], active_stream_id: 'run-new', pending_user_message: 'Same', active_submission_id: vi.mocked(api.startChat).mock.calls[0]![0].request_id }) }))
    vi.mocked(api.fetchStreamStatus).mockResolvedValue({ active: true, stream_id: 'run-new', blocking_stream_id: 'run-new' })
    await expect(startTurn({ sessionId: SID, message: 'Same', request: {} })).resolves.toMatchObject({ stream_id: 'run-new' })
    expect(getTurnIntent(SID).send).toBeUndefined()
    expect(opened.map((s) => s.streamId)).toEqual(['run-new'])
    expect(api.startChat).toHaveBeenCalledOnce()
  })

  it('keeps the lock but follows a stream another start admitted with the same text (TAL-3095)', async () => {
    vi.mocked(api.startChat).mockRejectedValue(new ApiError({ kind: 'network', path: '/api/chat/start', message: 'Connection lost' }))
    vi.mocked(api.fetchSession).mockResolvedValue({ session: sessionFixture({ session_id: SID, messages: [], active_stream_id: 'run-a', pending_user_message: 'Same', active_submission_id: 'another-tab' }) })
    await expect(startTurn({ sessionId: SID, message: 'Same', request: {} })).rejects.toThrow('Connection lost')
    expect(getTurnIntent(SID).send).toMatchObject({ text: 'Same', uncertain: true })
    expect(opened.map((s) => s.streamId)).toEqual(['run-a'])
  })

  // TAL-3608: the response never arrives; what the session holds decides what became of the message.
  const lost = (over: Partial<ConstructorParameters<typeof ApiError>[0]> = {}) => new ApiError({ kind: 'network', path: '/api/chat/start', message: 'Connection lost', ...over })
  const sentId = () => vi.mocked(api.startChat).mock.calls[0]![0].request_id!
  const kept = () => readPersisted(`hermes-send:${SID}:${sentId()}`)

  it('settles a send with a lost response once the session holds its row, without a second start', async () => {
    const qc = testQueryClient()
    configureStream({ queryClient: qc })
    vi.mocked(api.startChat).mockRejectedValue(lost())
    const held = () => sessionFixture({ session_id: SID, messages: [{ role: 'user', message_id: '1', content: 'Same', request_id: sentId() }, { role: 'assistant', message_id: '2', content: 'Done' }] })
    vi.mocked(api.fetchSession).mockImplementation(() => Promise.resolve({ session: held() }))
    await expect(startTurn({ sessionId: SID, message: 'Same', request: {} })).resolves.toMatchObject({ ok: true, session: { session_id: SID } })
    expect(getTurnIntent(SID).send).toBeUndefined()
    expect(kept()).toBeNull()
    expect(qc.getQueryData(keys.sessions.detail(SID))).toEqual({ session: held() })
    expect(api.startChat).toHaveBeenCalledOnce()
    qc.clear()
  })

  // Each answer leaves the outcome open, whatever its transport shape.
  it.each([
    ['a dropped connection', () => lost()],
    ['a server error', () => lost({ kind: 'http', status: 502 })],
    ['a stated unknown outcome', () => lost({ kind: 'http', status: 409, body: { outcome_unknown: true } })],
    ['a response cut off mid-read', () => new TypeError('Failed to read body')],
  ])('keeps a send the server never received after %s and resends it as the same request', async (_name, error) => {
    vi.mocked(api.startChat).mockRejectedValueOnce(error()).mockResolvedValueOnce({ stream_id: 'run-a' })
    await expect(startTurn({ sessionId: SID, message: 'Same', request: { profile: 'default' } })).rejects.toThrow()
    expect(getTurnIntent(SID).send).toMatchObject({ text: 'Same', uncertain: true })
    // Asking again proves nothing new, so the message stays.
    await reloadUncertainSend(SID)
    expect(getTurnIntent(SID).send).toMatchObject({ text: 'Same', uncertain: true })
    expect(kept()).toContain('Same')
    await retryPendingTurn(SID)
    expect(vi.mocked(api.startChat).mock.calls.map(([body]) => body)).toEqual(Array(2).fill({ session_id: SID, message: 'Same', profile: 'default', request_id: sentId() }))
    expect(opened.map((s) => s.streamId)).toEqual(['run-a'])
    expect(getTurnIntent(SID).send).toBeUndefined()
    expect(kept()).toBeNull()
  })

  it('restores an unconfirmed send after a reload and settles it when the session turns out to hold it', async () => {
    vi.mocked(api.startChat).mockRejectedValue(lost())
    vi.mocked(api.fetchSession).mockRejectedValue(lost())
    const attachments = [{ path: '/synthetic/notes.txt', filename: 'notes.txt' }]
    await expect(startTurn({ sessionId: SID, message: 'Same', request: { attachments } })).rejects.toThrow('Connection lost')
    // A reload drops the page's memory, not the browser's storage.
    resetConnectionsForTests()
    expect(getTurnIntent(SID).send).toBeUndefined()
    const detail = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
    vi.mocked(api.fetchSession).mockReturnValue(detail.promise)
    restoreSend(SID)
    expect(getTurnIntent(SID).send).toMatchObject({ text: 'Same', attachments, request: { request_id: sentId() }, uncertain: true, reconciling: true })
    detail.resolve({ session: sessionFixture({ session_id: SID, messages: [{ role: 'user', message_id: '1', content: 'Same', request_id: sentId() }] }) })
    await vi.waitFor(() => expect(getTurnIntent(SID).send).toBeUndefined())
    expect(kept()).toBeNull()
    expect(api.startChat).toHaveBeenCalledOnce()
  })

  it('returns an undelivered message to the composer once its resend is refused', async () => {
    const returned = vi.fn()
    const off = onReturnToComposer(SID, returned)
    const attachments = [{ path: '/synthetic/notes.txt', filename: 'notes.txt' }]
    vi.mocked(api.startChat).mockRejectedValueOnce(lost()).mockRejectedValueOnce(lost({ kind: 'http', status: 409, message: 'Busy' }))
    await expect(startTurn({ sessionId: SID, message: 'Same', request: { attachments } })).rejects.toThrow('Connection lost')
    expect(returned).not.toHaveBeenCalled()
    await expect(retryPendingTurn(SID)).rejects.toThrow('Busy')
    expect(returned).toHaveBeenCalledExactlyOnceWith('Same', 'return', attachments)
    expect(getTurnIntent(SID).send).toBeUndefined()
    expect(kept()).toBeNull()
    off()
  })

  it('drops an unconfirmed send another tab settled, never for another message of that tab', async () => {
    vi.mocked(api.startChat).mockRejectedValue(lost())
    await expect(startTurn({ sessionId: SID, message: 'Same', request: {} })).rejects.toThrow('Connection lost')
    const settledElsewhere = (requestId: string) => window.dispatchEvent(new StorageEvent('storage', { key: `hermes-send:${SID}:${requestId}`, newValue: null }))
    settledElsewhere('00000000-0000-4000-8000-000000000001')
    expect(getTurnIntent(SID).send).toMatchObject({ text: 'Same', uncertain: true })
    settledElsewhere(sentId())
    expect(getTurnIntent(SID).send).toBeUndefined()
  })

  it('Reload keeps the lock when the session cannot be read (TAL-3095)', async () => {
    vi.mocked(api.startChat).mockRejectedValue(new ApiError({ kind: 'timeout', path: '/api/chat/start', message: 'Timed out' }))
    await expect(startTurn({ sessionId: SID, message: 'Same', request: {} })).rejects.toThrow('Timed out')
    vi.mocked(api.fetchSession).mockRejectedValue(new ApiError({ kind: 'network', path: '/api/session', message: 'Offline' }))
    await expect(reloadUncertainSend(SID)).rejects.toThrow('Offline')
    expect(getTurnIntent(SID).send).toMatchObject({ text: 'Same', uncertain: true })
    expect(getTurnIntent(SID).send?.reconciling).toBeFalsy()
  })

  it('retries a refused resend with the exact prompt and attachment payload without another history cut', async () => {
    const request = { profile: 'default', attachments: [{ path: '/synthetic/notes.txt', filename: 'notes.txt' }] }
    vi.mocked(api.startChat).mockResolvedValueOnce({ ok: false, reason: 'Refused' }).mockResolvedValueOnce({ status: 'suppressed' })
    await expect(startTurn({ sessionId: SID, message: 'Original prompt', request, recover: true })).rejects.toThrow('Refused')
    await retryPendingTurn(SID)
    // The exact retry keeps the refused start's identity (TAL-3095).
    const first = vi.mocked(api.startChat).mock.calls[0]![0]
    expect(first.request_id).toEqual(expect.any(String))
    expect(api.startChat).toHaveBeenNthCalledWith(2, { session_id: SID, message: 'Original prompt', ...request, request_id: first.request_id })
    expect(getTurnIntent(SID).send).toBeUndefined()
  })

  it('context reset drops buffered composer returns before the same session id is reused', () => {
    returnToComposer(SID, 'Previous identity')
    teardownAll()
    const returned = vi.fn()
    const off = onReturnToComposer(SID, returned)
    expect(returned).not.toHaveBeenCalled()
    off()
  })

  it('a deleted resource cannot be repopulated by its delayed admission', async () => {
    const response = deferred<Awaited<ReturnType<typeof api.startChat>>>()
    vi.mocked(api.startChat).mockReturnValue(response.promise)
    const sending = startTurn({ sessionId: SID, message: 'Private', request: {}, recover: true })
    discardSession(SID)
    response.resolve({ stream_id: 'deleted-run' })
    await sending
    expect(getTurnIntent(SID).send).toBeUndefined()
    expect(opened).toHaveLength(0)
  })

  it('holds queued delivery until the server reports worker release, including across navigation', async () => {
    vi.useFakeTimers()
    await attachToStream(SID, 'run-a')
    vi.mocked(api.cancelChat).mockResolvedValue({ ok: true, cancelled: true })
    const status = deferred<Awaited<ReturnType<typeof api.fetchStreamStatus>>>()
    vi.mocked(api.fetchStreamStatus).mockReturnValueOnce(status.promise).mockResolvedValue({ active: false, stream_id: 'run-a', blocking_stream_id: null })
    const stopping = cancelTurn(SID)
    expect(cancelTurn(SID)).toBe(stopping)
    await Promise.resolve()
    opened[0]!.onEvent(parseChatEvent('cancel', '{}')!, 'run-a:2')
    teardown(SID)
    status.resolve({ active: false, stream_id: 'run-a', blocking_stream_id: 'run-a' })
    await Promise.resolve()
    expect(getTurnIntent(SID).stop).toBeDefined()
    await vi.advanceTimersByTimeAsync(500)
    await stopping
    expect(getTurnIntent(SID).stop).toBeUndefined()
    expect(api.cancelChat).toHaveBeenCalledOnce()
  })
})
