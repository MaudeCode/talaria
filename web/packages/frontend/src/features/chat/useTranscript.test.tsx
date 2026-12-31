import { deferred, sessionFixture, testQueryClient } from '../../test/fixtures'
import type { ReactNode } from 'react'
import { useLayoutEffect, useRef } from 'react'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { focusManager, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Session } from '@maudecode/talaria-web-contracts'
import type { ChatEvent } from '@maudecode/talaria-web-contracts'
import { parseChatEvent } from '@maudecode/talaria-web-contracts'
import { keys } from '../../api/queryKeys'
import { TRANSCRIPT_WINDOW } from '@maudecode/talaria-web-contracts'
import { ApiError } from '../../schemas/common'

const streams: { event: (event: ChatEvent, id: string) => void; replay: unknown; close: ReturnType<typeof vi.fn> }[] = []
vi.mock(import('../../api/endpoints'), () => ({
  fetchSettings: vi.fn(() => Promise.resolve({ sound_enabled: false })), fetchSession: vi.fn(), fetchStreamStatus: vi.fn(), startChat: vi.fn() }))
vi.mock('../../api/sse', () => ({
  SSE_CLOSED: 2,
  SSE_OPEN: 1,
  openSessionStream: vi.fn(() => ({ close: vi.fn(), readyState: () => 1 })),
  openSessionListStream: vi.fn(() => ({ close: vi.fn(), readyState: () => 1 })),
  openChatStream: (_id: string, replay: unknown, cb: { onEvent: (event: ChatEvent, id: string) => void }) => {
    const close = vi.fn()
    streams.push({ event: cb.onEvent, replay, close })
    return { close, readyState: () => close.mock.calls.length ? 2 : 1 }
  },
}))
const api = await import('../../api/endpoints')
const { projectMessages, useTranscript } = await import('./useTranscript')
const { liveText } = await import('../../stream/reducer')
const { resetStreamStoreForTests } = await import('../../stream/store')
const { resetConnectionsForTests, configureStream, attachToStream, startTurn, teardown, teardownAll } = await import('../../stream/connection')
const { useSessionListStream } = await import('../sessions/useSessionListStream')

it.each(['before', 'after'] as const)('keeps the terminal window without a detail fetch when its own sidebar event arrives %s done, and reads any other change at once (TAL-3606)', async (order) => {
  const feeds = await import('../../api/sse')
  const qc = testQueryClient()
  const session = sessionFixture({ session_id: 'terminal', messages: [] })
  qc.setQueryData(keys.sessions.detail('terminal'), { session })
  qc.setQueryData(keys.sessions.detail('other'), { session: sessionFixture({ session_id: 'other' }) })
  qc.setQueryData(keys.sessions.list({}), { sessions: [] })
  configureStream({ queryClient: qc })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  vi.mocked(api.fetchStreamStatus).mockResolvedValue({ active: true, replay_available: true, stream_id: 'terminal-run', blocking_stream_id: null })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => { useSessionListStream(); return useTranscript('terminal') }, { wrapper })
  await act(async () => { await attachToStream('terminal', 'terminal-run') })
  expect(TRANSCRIPT_WINDOW).toBe(120)
  const settled = sessionFixture({ session_id: 'terminal', messages: Array.from({ length: 120 }, (_, i) => ({ message_id: String(i), role: i % 2 ? 'assistant' : 'user', content: `Message ${i}` })) })
  const staleRead = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
  vi.mocked(api.fetchSession).mockReturnValueOnce(staleRead.promise)
  let reading!: Promise<void>
  act(() => { reading = qc.refetchQueries({ queryKey: keys.sessions.detail('terminal') }) })
  vi.mocked(api.fetchSession).mockClear()
  const changed = (data: { reason: string; stream_id?: string }) => vi.mocked(feeds.openSessionListStream).mock.calls[0]![0].onEvent({ event: 'sessions_changed', data: { session_id: 'terminal', ...data } })
  const sidebar = () => changed({ reason: 'session_done', stream_id: 'terminal-run' })
  await act(async () => {
    streams[0]!.event(parseChatEvent('token', JSON.stringify({ text: 'Final answer' }))!, 'terminal-run:1')
    if (order === 'before') sidebar()
    streams[0]!.event(parseChatEvent('done', JSON.stringify({ session: settled }))!, 'terminal-run:2')
    if (order === 'after') sidebar()
    streams[0]!.event(parseChatEvent('title', JSON.stringify({ title: 'Settled title' }))!, 'terminal-run:3')
    staleRead.resolve({ session })
    await reading
  })
  expect(api.fetchSession).not.toHaveBeenCalled()
  expect(result.current.session?.messages).toHaveLength(120)
  expect(result.current.session?.title).toBe('Settled title')
  expect(qc.getQueryState(keys.sessions.list({}))?.isInvalidated).toBe(true)
  expect(qc.getQueryState(keys.sessions.detail('other'))?.isInvalidated).toBe(false)
  await act(() => Promise.resolve(changed({ reason: 'session_rename' })))
  expect(api.fetchSession).toHaveBeenCalledTimes(1)
  await act(async () => { await attachToStream('terminal', 'next-run'); teardown('terminal') })
  vi.mocked(api.fetchSession).mockClear()
  await act(() => Promise.resolve(sidebar()))
  expect(api.fetchSession).toHaveBeenCalledTimes(1)
})

beforeEach(() => { vi.resetAllMocks(); streams.length = 0; resetStreamStoreForTests() })
afterEach(() => { cleanup(); vi.useRealTimers(); resetConnectionsForTests(); focusManager.setFocused(undefined) })

function historyHook(loadOnMount = false, revision?: string) {
  const session = sessionFixture({ session_id: 'history', message_count: 241, revision, messages: [{ message_id: '241', role: 'user', content: 'latest' }], _messages_offset: 240, _messages_truncated: true })
  const qc = testQueryClient({ staleTime: Infinity })
  qc.setQueryData(keys.sessions.detail('history'), { session })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const hook = renderHook(({ sid }) => {
    const transcript = useTranscript(sid)
    const { loadOlder } = transcript
    const started = useRef(false)
    useLayoutEffect(() => {
      if (loadOnMount && !started.current) { started.current = true; void loadOlder() }
    }, [loadOlder])
    return transcript
  }, { initialProps: { sid: 'history' }, wrapper })
  return { ...hook, qc }
}

/** A server that pages `ids` by row id, `size` positions at a time; a page leaves out the rows it hides. A read without a limit gets every row. */
function pagedServer(ids: string[], { size = 4, hidden = [] as string[] } = {}) {
  const server = { ids }
  vi.mocked(api.fetchSession).mockImplementation((sid, options) => {
    const end = options?.before_id === undefined ? server.ids.length : server.ids.indexOf(options.before_id)
    if (end < 0) return Promise.reject(staleCursor())
    const start = options?.msg_limit === undefined ? 0 : Math.max(0, end - size)
    const messages = server.ids.slice(start, end).filter((id) => !hidden.includes(id)).map((id) => ({ message_id: id, role: 'user', content: `Row ${id}` }))
    return Promise.resolve({ session: sessionFixture({ session_id: sid, messages, _messages_offset: start, revision: server.ids.join() }) })
  })
  return server
}
const staleCursor = () => new ApiError({ kind: 'http', status: 409, code: 'stale_cursor', path: '/api/session', message: 'This chat changed.' })
const cursors = () => vi.mocked(api.fetchSession).mock.calls.flatMap(([, options]) => options?.before_id ?? [])
const numbered = (count: number) => Array.from({ length: count }, (_, i) => String(i))
/** A reader of a paged transcript who has loaded `pages` older pages. */
async function pagedReader(pages: number) {
  const qc = testQueryClient({ staleTime: Infinity })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTranscript('paged'), { wrapper })
  await waitFor(() => expect(result.current.session).not.toBeNull())
  for (let page = 0; page < pages; page++) await act(() => result.current.loadOlder())
  return { qc, result, shown: () => result.current.rows.map((row) => row.key), reread: () => act(() => qc.invalidateQueries({ queryKey: keys.sessions.detail('paged') })) }
}

it('asks for the rows before the oldest one loaded, so pages that leave rows out show every row once (TAL-3606)', async () => {
  pagedServer(numbered(20), { hidden: ['15', '11', '10'] })
  const { result, shown } = await pagedReader(3)
  expect(shown()).toEqual(numbered(20).slice(4).filter((id) => !['15', '11', '10'].includes(id)))
  expect(cursors()).toEqual(['16', '12', '8'])
  expect(result.current.truncated).toBe(true)
  await act(() => result.current.loadOlder())
  expect(shown().slice(0, 4)).toEqual(['0', '1', '2', '3'])
  expect(result.current.truncated).toBe(false)
})

it('reloads the window without an error when the oldest loaded row is gone, and pages on from it (TAL-3606)', async () => {
  const server = pagedServer(numbered(20))
  const { result, shown } = await pagedReader(1)
  server.ids = numbered(10)
  await act(() => result.current.loadOlder())
  expect(shown()).toEqual(['6', '7', '8', '9'])
  expect(result.current).toMatchObject({ olderError: false, loadingOlder: false })
  await act(() => result.current.loadOlder())
  expect(shown()).toEqual(numbered(10).slice(2))
})

it('asks once and offers a retry when the server refuses the row its own window starts with (TAL-3606)', async () => {
  pagedServer(numbered(20))
  const { result } = await pagedReader(0)
  const read = vi.mocked(api.fetchSession).getMockImplementation()!
  vi.mocked(api.fetchSession).mockImplementation((sid, options, signal) => options?.before_id ? Promise.reject(staleCursor()) : read(sid, options, signal))
  await act(() => result.current.loadOlder())
  await act(() => result.current.loadOlder())
  expect(result.current).toMatchObject({ olderError: true, loadingOlder: false })
  expect(cursors()).toEqual(['16'])
})

it('rereads the window when an older page shows the transcript changed after it was read (TAL-3606)', async () => {
  const server = pagedServer(numbered(20))
  const { result, shown } = await pagedReader(0)
  server.ids = [...numbered(20), 'later']
  await act(() => result.current.loadOlder())
  await waitFor(() => expect(shown()).toEqual([...numbered(20).slice(12), 'later']))
})

it.each<[string, () => Promise<unknown>]>([
  ['a stream that ends without its settled session', async () => { await attachToStream('paged', 'run'); streams.at(-1)!.event(parseChatEvent('stream_end', '{}')!, 'run:1') }],
  ['a send with an unknown outcome', () => { vi.mocked(api.startChat).mockRejectedValue(new ApiError({ kind: 'network', path: '/api/chat/start', message: 'Connection lost' })); return startTurn({ sessionId: 'paged', message: 'Sent', request: {} }).catch(() => undefined) }],
  ['a send that starts no turn', () => { vi.mocked(api.startChat).mockResolvedValue({ status: 'suppressed' }); return startTurn({ sessionId: 'paged', message: 'Sent', request: {} }) }],
])('%s leaves one window in the cache and the loaded page as it is (TAL-3606)', async (_name, happens) => {
  const server = pagedServer(numbered(20))
  vi.mocked(api.fetchStreamStatus).mockResolvedValue({ active: true, replay_available: true, stream_id: 'run', blocking_stream_id: null })
  const { qc, shown } = await pagedReader(1)
  configureStream({ queryClient: qc })
  server.ids = numbered(21)
  await act(happens)
  await waitFor(() => expect(shown()).toEqual(numbered(21).slice(12)))
  expect(qc.getQueryData<{ session: Session }>(keys.sessions.detail('paged'))?.session.messages?.map((row) => row.message_id)).toEqual(['17', '18', '19', '20'])
  expect(cursors()).toEqual(['16'])
})

const inserted = (ids: string[], at: number, ...rows: string[]) => [...ids.slice(0, at), ...rows, ...ids.slice(at)]
it.each<[string, string[]]>([
  ['an edit that shortens the transcript', [...numbered(14), 'edited']],
  ['an edit whose new turn pushes the window right past the old one', [...numbered(14), ...['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']]],
  ['a turn that adds more rows than the window', numbered(30)],
  ['rows inserted among the loaded pages', inserted(numbered(20), 10, 'x', 'y')],
  ['rows inserted in the window', inserted(numbered(20), 18, 'x', 'y')],
  ['a row removed from the loaded pages', numbered(20).filter((id) => id !== '10')],
])('%s keeps the rows a reader loaded, each once and none that is gone (TAL-3606)', async (_name, ids) => {
  const server = pagedServer(numbered(20))
  const { result, shown, reread } = await pagedReader(2)
  expect(shown()).toEqual(numbered(20).slice(8))
  server.ids = ids
  await reread()
  await waitFor(() => expect(shown()).toEqual(ids.slice(8)))
  expect(result.current.rows.map((row) => row.index)).toEqual(ids.slice(8).map((_, i) => i + 8))
  await act(() => result.current.loadOlder())
  expect(shown()).toEqual(ids.slice(4))
})

it('shows the window alone when the rows between it and the loaded pages cannot be read, and pages on from it (TAL-3606)', async () => {
  const server = pagedServer(numbered(20))
  const { result, shown, reread } = await pagedReader(1)
  const read = vi.mocked(api.fetchSession).getMockImplementation()!
  vi.mocked(api.fetchSession).mockImplementation((sid, options, signal) => options?.before_id ? Promise.reject(new Error('Synthetic failure')) : read(sid, options, signal))
  server.ids = numbered(30)
  await reread()
  await waitFor(() => expect(shown()).toEqual(['26', '27', '28', '29']))
  vi.mocked(api.fetchSession).mockImplementation(read)
  await act(() => result.current.loadOlder())
  expect(shown()).toEqual(numbered(30).slice(22))
})

const childRows = (from: number, count = 4) => Array.from({ length: count }, (_, i) => ({ message_id: String(from + i), role: i % 2 ? 'assistant' : 'user', content: `Row ${from + i}` }))
const childDetail = (offset: number, messages = childRows(offset), extra: Partial<Session> = {}) => ({ session: sessionFixture({ session_id: 'child', read_only: true, refresh_after: 5, message_count: offset + messages.length, messages, _messages_offset: offset, _messages_truncated: true, ...extra }) })

/** A reader of a running child's window at 100 who already paged in rows 96 to 99. */
async function childReader(extra: Partial<Session> = {}) {
  vi.useFakeTimers()
  const qc = testQueryClient({ staleTime: Infinity })
  qc.setQueryData(keys.sessions.detail('child'), childDetail(100, childRows(100), extra))
  qc.setQueryData(keys.sessions.detail('other'), { session: sessionFixture({ session_id: 'other', messages: [] }) })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const hook = renderHook(({ sid }) => useTranscript(sid), { initialProps: { sid: 'child' }, wrapper })
  vi.mocked(api.fetchSession).mockResolvedValueOnce(childDetail(96, childRows(96), extra))
  await act(async () => { await hook.result.current.loadOlder() })
  expect(loaded(hook.result.current.rows)).toEqual(indexes(96, 8))
  return { ...hook, qc, wrapper }
}
const indexes = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i)
/** The rows' absolute indexes, after proving each one still holds the row at that index. */
const loaded = (rows: { index: number; message: { content?: unknown } }[]) => {
  for (const row of rows) expect(row.message.content).toBe(`Row ${row.index}`)
  return rows.map((row) => row.index)
}
/** The next timer-driven reread of the child returns this detail. */
const reread = async (detail: ReturnType<typeof childDetail>) => {
  vi.mocked(api.fetchSession).mockResolvedValueOnce(detail)
  await act(async () => { await vi.advanceTimersByTimeAsync(5_010) })
}

it('keeps a reader\'s loaded rows while a running child\'s window advances, and pages on from them (TAL-1925)', async () => {
  const { result } = await childReader()
  await reread(childDetail(102))
  expect(loaded(result.current.rows)).toEqual(indexes(96, 10))
  expect(result.current.base).toBe(96)
  await reread(childDetail(105))
  expect(loaded(result.current.rows)).toEqual(indexes(96, 13))
  vi.mocked(api.fetchSession).mockResolvedValueOnce(childDetail(92))
  await act(async () => { await result.current.loadOlder() })
  expect(cursors()).toEqual(['100', '96'])
  expect(loaded(result.current.rows)).toEqual(indexes(92, 17))
})

it.each<[string, (hook: Awaited<ReturnType<typeof childReader>>) => Promise<void> | void, number[]]>([
  ['a session change', ({ rerender }) => { rerender({ sid: 'other' }); rerender({ sid: 'child' }) }, indexes(102, 4)],
  ['a stream context change', () => act(() => teardownAll()), indexes(102, 4)],
])('%s retires loaded rows, even after an advance kept them (TAL-1925)', async (_name, move, remaining) => {
  const hook = await childReader()
  await reread(childDetail(102))
  expect(loaded(hook.result.current.rows)).toEqual(indexes(96, 10))
  vi.mocked(api.fetchSession).mockResolvedValue(childDetail(102))
  await move(hook)
  expect(loaded(hook.result.current.rows)).toEqual(remaining)
})

it('a history cut does not carry its rows across the next advance (TAL-1925)', async () => {
  const { result } = await childReader()
  vi.mocked(api.fetchSession).mockResolvedValueOnce(childDetail(102))
  await act(async () => { await result.current.refresh(undefined, true); await vi.advanceTimersByTimeAsync(10) })
  expect(loaded(result.current.rows)).toEqual(indexes(102, 4))
})

it('an older page still loading when the window advances lands in place (TAL-1925)', async () => {
  const { result } = await childReader()
  const page = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
  vi.mocked(api.fetchSession).mockReturnValueOnce(page.promise)
  let loading!: Promise<void>
  act(() => { loading = result.current.loadOlder() })
  await reread(childDetail(102))
  expect(result.current.loadingOlder).toBe(true)
  await act(async () => { page.resolve(childDetail(92)); await loading })
  expect(result.current.loadingOlder).toBe(false)
  expect(loaded(result.current.rows)).toEqual(indexes(92, 14))
})

it('an advance does not reread owner history, and its refreshed rows stay on top of the carried ones (TAL-1925)', async () => {
  const refreshed = (row: ReturnType<typeof childRows>[number]) => ({ ...row, reasoning: 'refreshed' })
  const history = childDetail(96, childRows(96).map(refreshed), { show_reasoning: true })
  vi.mocked(api.fetchSession).mockResolvedValue(history)
  const { result } = await childReader({ show_reasoning: true })
  await act(async () => { await vi.advanceTimersByTimeAsync(10) })
  expect(result.current.rows[0]?.message.reasoning).toBe('refreshed')
  vi.mocked(api.fetchSession).mockClear()
  await reread(childDetail(102, childRows(102), { show_reasoning: true }))
  expect(api.fetchSession).toHaveBeenCalledTimes(1)
  expect(loaded(result.current.rows)).toEqual(indexes(96, 10))
  expect(result.current.rows[0]?.message.reasoning).toBe('refreshed')
  expect(result.current.rows[4]?.message.reasoning).toBeUndefined()
})

it('a remount never overlays owner history the previous reader cached (TAL-1925)', async () => {
  const reasoning = { show_reasoning: true }
  vi.mocked(api.fetchSession).mockResolvedValue(childDetail(96, childRows(96), reasoning))
  const { qc, wrapper, unmount } = await childReader(reasoning)
  await act(async () => { await vi.advanceTimersByTimeAsync(10) })
  unmount()
  // The transcript shrank between visits: the same base now holds fewer loaded rows than that cached read.
  qc.setQueryData(keys.sessions.detail('child'), childDetail(98, childRows(98), reasoning))
  vi.mocked(api.fetchSession).mockResolvedValueOnce(childDetail(96, childRows(96, 2), reasoning))
  const { result } = renderHook(() => useTranscript('child'), { wrapper })
  await act(async () => { await result.current.loadOlder() })
  expect(loaded(result.current.rows)).toEqual(indexes(96, 6))
})

it('keeps a cached entry page requested during layout when mount effects run', async () => {
  const page = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
  vi.mocked(api.fetchSession).mockImplementation(() => page.promise)
  const { result } = historyHook(true)
  await act(async () => { page.resolve({ session: sessionFixture({ session_id: 'history', messages: [{ message_id: '121', role: 'user', content: 'cached entry history' }] }) }); await page.promise })
  await waitFor(() => expect(result.current.rows[0]?.message.content).toBe('cached entry history'))
  expect(result.current.loadingOlder).toBe(false)
})

it('admits only one older page before React renders the loading state', async () => {
  const page = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
  vi.mocked(api.fetchSession).mockImplementation(() => page.promise)
  const { result } = historyHook()
  let first!: Promise<unknown>
  let second!: Promise<unknown>
  act(() => { first = result.current.loadOlder(); second = result.current.loadOlder() })
  expect(api.fetchSession).toHaveBeenCalledTimes(1)
  await act(async () => { page.resolve({ session: sessionFixture({ session_id: 'history', messages: [{ message_id: '121', role: 'user', content: 'older' }] }) }); await Promise.all([first, second]) })
  expect(result.current.rows.map((r) => r.message.content)).toEqual(['older', 'latest'])
})

it('contains page failures and blocks automatic requests until explicit retry', async () => {
  vi.mocked(api.fetchSession).mockRejectedValue(new Error('synthetic failure'))
  const { result } = historyHook()
  let failure: unknown
  await act(async () => { try { await result.current.loadOlder() } catch (error) { failure = error } })
  expect(failure).toBeUndefined()
  expect(result.current).toMatchObject({ olderError: true, loadingOlder: false })
  await act(async () => { await result.current.loadOlder() })
  expect(api.fetchSession).toHaveBeenCalledTimes(1)
  vi.mocked(api.fetchSession).mockResolvedValue({ session: sessionFixture({ session_id: 'history', messages: [{ message_id: '121', role: 'user', content: 'retried' }] }) })
  await act(async () => { await result.current.loadOlder(true) })
  expect(result.current).toMatchObject({ olderError: false, loadingOlder: false })
  expect(result.current.rows[0]?.message.content).toBe('retried')
  expect(api.fetchSession).toHaveBeenCalledTimes(2)
})

it('discards a page that finishes after the reader changes sessions', async () => {
  const page = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
  vi.mocked(api.fetchSession).mockImplementation((sid) => sid === 'history' ? page.promise : Promise.resolve({ session: sessionFixture({ session_id: sid, messages: [] }) }))
  const { result, rerender } = historyHook()
  let pending!: Promise<unknown>
  act(() => { pending = result.current.loadOlder() })
  rerender({ sid: 'other' })
  await act(async () => { page.resolve({ session: sessionFixture({ session_id: 'history', messages: [{ message_id: '121', role: 'user', content: 'wrong session' }] }) }); await pending })
  await waitFor(() => expect(result.current.query.isSuccess).toBe(true))
  expect(result.current.rows).toEqual([])
})

it('paints retained output before delayed detail/status and reconnects once on A -> B -> A', async () => {
  const session = sessionFixture({ session_id: 'a', active_stream_id: 'run-a', transcript_seq: { stream_id: 'run-a', seq: 0 }, messages: [] })
  const detail = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
  const status = deferred<Awaited<ReturnType<typeof api.fetchStreamStatus>>>()
  vi.mocked(api.fetchSession).mockImplementation(() => detail.promise)
  vi.mocked(api.fetchStreamStatus).mockResolvedValue({ active: true, replay_available: true, stream_id: 'run-a', blocking_stream_id: null })
  const qc = testQueryClient()
  qc.setQueryData(keys.sessions.detail('a'), { session })
  qc.setQueryData(keys.sessions.detail('b'), { session: { session_id: 'b', messages: [] } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result, rerender } = renderHook(({ sid }) => useTranscript(sid), { initialProps: { sid: 'a' }, wrapper })
  await waitFor(() => expect(streams).toHaveLength(1))
  act(() => streams[0]!.event(parseChatEvent('token', JSON.stringify({ text: 'Already visible.' }))!, 'run-a:7'))
  await waitFor(() => expect(result.current.live && liveText(result.current.live)).toBe('Already visible.'))
  rerender({ sid: 'b' })
  expect(streams[0]!.close).toHaveBeenCalledOnce()
  await qc.invalidateQueries({ queryKey: keys.sessions.detail('a'), refetchType: 'none' })
  vi.mocked(api.fetchStreamStatus).mockImplementation(() => status.promise)
  rerender({ sid: 'a' })
  expect(result.current.live && liveText(result.current.live)).toBe('Already visible.')
  expect(streams).toHaveLength(1)
  await waitFor(() => expect(api.fetchSession).toHaveBeenCalled())
  await act(async () => { status.resolve({ active: true, replay_available: true, stream_id: 'run-a', blocking_stream_id: null }); await Promise.resolve() })
  await waitFor(() => expect(streams).toHaveLength(2))
  expect(streams[1]!.replay).toEqual({ afterSeq: 7, afterEventId: 'run-a:7' })
  await act(async () => { detail.resolve({ session }); await Promise.resolve() })
  expect(streams).toHaveLength(2)
  act(() => {
    streams[1]!.event(parseChatEvent('token', JSON.stringify({ text: 'Already visible.' }))!, 'run-a:7')
    streams[1]!.event(parseChatEvent('token', JSON.stringify({ text: ' Unseen.' }))!, 'run-a:8')
  })
  await waitFor(() => expect(result.current.live && liveText(result.current.live)).toBe('Already visible. Unseen.'))
})


it('a reload of a run without a transcript cursor shows its persisted rows once, then only frames from the live tail (TAL-2644)', async () => {
  const session = sessionFixture({ session_id: 'a', active_stream_id: 'run-a', transcript_seq: null, messages: [{ message_id: '1', role: 'user', content: 'Question' }, { message_id: '2', role: 'assistant', content: 'Persisted partial.' }] })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  vi.mocked(api.fetchStreamStatus).mockResolvedValue({ active: true, replay_available: false, stream_id: 'run-a', blocking_stream_id: null })
  const qc = testQueryClient()
  qc.setQueryData(keys.sessions.detail('a'), { session })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTranscript('a'), { wrapper })
  await waitFor(() => expect(streams).toHaveLength(1))
  expect(streams[0]!.replay).toBe('tail')
  act(() => streams[0]!.event(parseChatEvent('token', JSON.stringify({ text: ' Live.' }))!, ''))
  await waitFor(() => expect(result.current.live && liveText(result.current.live)).toBe(' Live.'))
  expect(result.current.rows.map((row) => row.message.content)).toEqual(['Question', 'Persisted partial.'])
  expect(result.current.live?.claimsPersistedRows).toBe(false)
})

it('attaches to the running turn on a retry when the first status request fails, and shows its new frames (TAL-3608)', async () => {
  const session = sessionFixture({ session_id: 'a', active_stream_id: 'run-a', transcript_seq: null, messages: [{ message_id: '1', role: 'user', content: 'Question' }] })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  vi.mocked(api.fetchStreamStatus).mockReset().mockRejectedValueOnce(new Error('Connection lost')).mockResolvedValue({ active: true, replay_available: false, stream_id: 'run-a', blocking_stream_id: null })
  const qc = testQueryClient()
  qc.setQueryData(keys.sessions.detail('a'), { session })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTranscript('a'), { wrapper })
  await waitFor(() => expect(streams).toHaveLength(1))
  act(() => streams[0]!.event(parseChatEvent('token', JSON.stringify({ text: 'Live.' }))!, 'run-a:1'))
  await waitFor(() => expect(result.current.live && liveText(result.current.live)).toBe('Live.'))
  expect(api.fetchStreamStatus).toHaveBeenCalledTimes(2)
})

it('an accepted history cut fences an older page that was already loading', async () => {
  const prior = sessionFixture({ session_id: 'cut', messages: [{ role: 'user', message_id: '5', content: 'Current' }], _messages_offset: 4, _messages_truncated: true })
  const page = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
  vi.mocked(api.fetchSession).mockReturnValue(page.promise)
  const qc = testQueryClient()
  qc.setQueryData(keys.sessions.detail('cut'), { session: prior })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTranscript('cut'), { wrapper })
  let loading!: Promise<void>
  act(() => { loading = result.current.loadOlder() })
  await act(async () => { await result.current.refresh(sessionFixture({ session_id: 'cut', messages: [] })) })
  expect(result.current.rows).toEqual([])
  await act(async () => { page.resolve({ session: sessionFixture({ session_id: 'cut', messages: [{ role: 'user', message_id: '1', content: 'Removed' }] }) }); await loading })
  expect(result.current.rows).toEqual([])
})

for (const outcome of ['resolve', 'reject'] as const) {
  it(`retiring a history page admits its replacement and ignores a late ${outcome}`, async () => {
    const oldPage = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
    const newPage = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
    vi.mocked(api.fetchSession).mockReturnValueOnce(oldPage.promise).mockReturnValueOnce(newPage.promise)
    const { result } = historyHook()
    const captureOld = vi.fn()
    let oldLoad!: Promise<void>
    act(() => { oldLoad = result.current.loadOlder(false, captureOld) })
    await act(async () => { await result.current.refresh(sessionFixture({ session_id: 'history', messages: [{ message_id: '241', role: 'user', content: 'replacement latest' }], _messages_offset: 240, _messages_truncated: true })) })
    expect(result.current).toMatchObject({ loadingOlder: false, olderError: false })
    let newLoad!: Promise<void>
    act(() => { newLoad = result.current.loadOlder() })
    expect(api.fetchSession).toHaveBeenCalledTimes(2)
    expect(result.current.loadingOlder).toBe(true)
    await act(async () => {
      if (outcome === 'resolve') oldPage.resolve({ session: sessionFixture({ session_id: 'history', messages: [{ message_id: '121', role: 'user', content: 'obsolete' }] }) })
      else oldPage.reject(new Error('obsolete page failed'))
      await oldLoad
    })
    expect(captureOld).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ loadingOlder: true, olderError: false })
    expect(result.current.rows.map((row) => row.message.content)).toEqual(['replacement latest'])
    await act(async () => { newPage.resolve({ session: sessionFixture({ session_id: 'history', messages: [{ message_id: '121', role: 'user', content: 'replacement older' }] }) }); await newLoad })
    expect(result.current).toMatchObject({ loadingOlder: false, olderError: false })
    expect(result.current.rows.map((row) => row.message.content)).toEqual(['replacement older', 'replacement latest'])
  })
}


it('refreshes idle notice detail and retires the viewed-session feed on session and context changes', async () => {
  const feeds = await import('../../api/sse')
  const { teardownAll } = await import('../../stream/connection')
  vi.mocked(api.fetchSession).mockImplementation((sid) => Promise.resolve({ session: sessionFixture({ session_id: sid, notices: [{ key: 'plugin', level: 'info', text: 'Plugin finished', expires_at: null }] }) }))
  const { result, rerender, unmount } = historyHook(false, 'r1')
  const open = vi.mocked(feeds.openSessionStream)
  expect(open).toHaveBeenCalledWith('history', expect.any(Object), 'r1', false)
  const first = open.mock.calls[0]![1]
  const closed = open.mock.results[0]!.value.close
  act(() => { first.onEvent({ event: 'session-updated', data: { session_id: 'history' } }) })
  await waitFor(() => { expect(result.current.session?.notices?.[0]?.text).toBe('Plugin finished') })
  rerender({ sid: 'other' })
  expect(closed).toHaveBeenCalledTimes(1)
  await waitFor(() => { expect(result.current.session?.session_id).toBe('other') })
  vi.mocked(api.fetchSession).mockClear()
  act(() => { first.onEvent({ event: 'session-updated', data: { session_id: 'history' } }) })
  expect(api.fetchSession).not.toHaveBeenCalled()
  const previous = open.mock.results.at(-1)!.value.close
  act(() => { teardownAll() })
  expect(previous).toHaveBeenCalledTimes(1)
  expect(open.mock.calls.at(-1)![0]).toBe('other')
  unmount()
  expect(open.mock.results.at(-1)!.value.close).toHaveBeenCalledTimes(1)
})


it('skips the first initial on fresh cached detail and resyncs once per reconnect', async () => {
  const feeds = await import('../../api/sse')
  vi.mocked(api.fetchSession).mockResolvedValue({ session: sessionFixture({ session_id: 'history', messages: [] }) })
  historyHook()
  const feed = vi.mocked(feeds.openSessionStream).mock.calls[0]![1]
  await act(async () => { feed.onEvent({ event: 'initial', data: { session_id: 'history' } }); await Promise.resolve() })
  expect(api.fetchSession).not.toHaveBeenCalled()
  await act(async () => { feed.onEvent({ event: 'initial', data: { session_id: 'history' } }); await Promise.resolve() })
  expect(api.fetchSession).toHaveBeenCalledTimes(1)
})

it('rereads the transcript for a reported revision it does not show, and not for its own (TAL-3607)', async () => {
  const feeds = await import('../../api/sse')
  vi.mocked(api.fetchSession).mockResolvedValue({ session: sessionFixture({ session_id: 'history', revision: 'r2', messages: [] }) })
  historyHook(false, 'r1')
  const feed = vi.mocked(feeds.openSessionStream).mock.calls[0]![1]
  const report = (revision: string) => act(async () => { feed.onEvent({ event: 'session-updated', data: { session_id: 'history', revision } }); await Promise.resolve() })
  await report('r1')
  expect(api.fetchSession).not.toHaveBeenCalled()
  await report('r2')
  await waitFor(() => { expect(api.fetchSession).toHaveBeenCalledTimes(1) })
  await report('r2')
  expect(api.fetchSession).toHaveBeenCalledTimes(1)
})

it.each([['the reported revision', 'r2', 1], ['an older one', 'r1', 2]] as const)('lets a first read under way answer: with %s it is shown after %s and %d read(s) (TAL-3607)', async (_name, first, reads) => {
  const feeds = await import('../../api/sse')
  const reading = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
  const detail = (revision: string) => ({ session: sessionFixture({ session_id: 'first-read', revision, messages: [] }) })
  vi.mocked(api.fetchSession).mockReturnValueOnce(reading.promise).mockResolvedValue(detail('r2'))
  const qc = testQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTranscript('first-read'), { wrapper })
  await waitFor(() => { expect(api.fetchSession).toHaveBeenCalledTimes(1) })
  await act(async () => {
    vi.mocked(feeds.openSessionStream).mock.calls[0]![1].onEvent({ event: 'session-updated', data: { session_id: 'first-read', revision: 'r2' } })
    reading.resolve(detail(first))
    await Promise.resolve()
  })
  await waitFor(() => { expect(result.current.session?.revision).toBe('r2') })
  expect(api.fetchSession).toHaveBeenCalledTimes(reads)
})

it('does not refetch stale transcript detail on window focus with its feed open', async () => {
  const qc = testQueryClient({ refetchOnWindowFocus: true })
  const key = keys.sessions.detail('focus')
  const data = { session: sessionFixture({ session_id: 'focus', messages: [] }) }
  qc.setQueryData(key, data)
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  renderHook(() => useTranscript('focus'), { wrapper })
  await act(async () => {
    qc.setQueryData(key, data, { updatedAt: 0 })
    focusManager.setFocused(false)
    focusManager.setFocused(true)
    await Promise.resolve()
  })
  expect(api.fetchSession).not.toHaveBeenCalled()
  focusManager.setFocused(undefined)
})

it('aborts an in-flight transcript fetch when invalidation replaces it', async () => {
  const qc = testQueryClient()
  const key = keys.sessions.detail('abort')
  qc.setQueryData(key, { session: sessionFixture({ session_id: 'abort', messages: [] }) })
  const aborted = vi.fn()
  vi.mocked(api.fetchSession).mockImplementation((_sid, _params, signal) => {
    signal?.addEventListener('abort', aborted)
    return new Promise(() => undefined)
  })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  renderHook(() => useTranscript('abort'), { wrapper })
  act(() => { void qc.invalidateQueries({ queryKey: key }) })
  await waitFor(() => expect(api.fetchSession).toHaveBeenCalledTimes(1))
  act(() => { void qc.invalidateQueries({ queryKey: key }) })
  await waitFor(() => expect(api.fetchSession).toHaveBeenCalledTimes(2))
  expect(aborted).toHaveBeenCalledTimes(1)
})

it('reconciles owner metadata invalidation before the first detail read finishes', async () => {
  const feeds = await import('../../api/sse')
  const stale = deferred<Awaited<ReturnType<typeof api.fetchSession>>>()
  const session = sessionFixture({ session_id: 'initial-owner', notices: [], messages: [{
    message_id: '42', role: 'assistant', content: 'Owner answer',
    reaction_view: { row_id: 42, state: { selected: '👍', items: [{ emoji: '👍', count: 1, mine: true }] }, actions: [] },
  }] })
  const current = sessionFixture({ ...session, notices: [{ key: 'plugin', level: 'info', text: 'Plugin finished', expires_at: null }], messages: [{
    ...session.messages![0]!, reaction_view: { row_id: 42, state: { selected: '🎉', items: [{ emoji: '🎉', count: 1, mine: true }] }, actions: [] },
  }] })
  vi.mocked(api.fetchSession).mockReturnValueOnce(stale.promise).mockResolvedValue({ session: current })
  const qc = testQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTranscript(session.session_id), { wrapper })
  await waitFor(() => expect(api.fetchSession).toHaveBeenCalledTimes(1))
  const feed = vi.mocked(feeds.openSessionStream).mock.calls[0]![1]
  act(() => {
    feed.onEvent({ event: 'session-updated', data: { session_id: session.session_id } })
    stale.resolve({ session })
  })
  await waitFor(() => expect(result.current.rows[0]?.message.reaction_view?.state.selected).toBe('🎉'))
  expect(result.current.session?.notices?.[0]?.text).toBe('Plugin finished')
})

it('fetches once for a background completion and its legacy twin, then refreshes later updates', async () => {
  const feeds = await import('../../api/sse')
  vi.mocked(api.fetchSession).mockResolvedValue({ session: sessionFixture({ session_id: 'history' }) })
  historyHook()
  const feed = vi.mocked(feeds.openSessionStream).mock.calls[0]![1]
  const data = { session_id: 'history', task_id: 'task-1', summary: 'Finished' }
  await act(() => Promise.resolve(feed.onEvent({ event: 'bg_task_complete', data })))
  await act(() => Promise.resolve(feed.onEvent({ event: 'process_complete', data })))
  expect(api.fetchSession).toHaveBeenCalledTimes(1)
  await act(() => Promise.resolve(feed.onEvent({ event: 'process_complete', data: { ...data, task_id: 'legacy-only' } })))
  expect(api.fetchSession).toHaveBeenCalledTimes(2)
  await act(() => Promise.resolve(feed.onEvent({ event: 'session-updated', data: { session_id: 'history' } })))
  expect(api.fetchSession).toHaveBeenCalledTimes(3)
})

it('refreshes reactions on already loaded owner history when another viewer changes them', async () => {
  const owner = { state: 'attached' as const, reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 2, execution_generation: 1, admissions: [], queued_input_count: 0 }
  const tail = sessionFixture({ session_id: 'older-reactions', owner_attachment: owner, messages: [{ message_id: '241', role: 'user', content: 'latest' }], message_count: 241, _messages_offset: 240, _messages_truncated: true })
  let selected: '👍' | '🎉' = '👍'
  vi.mocked(api.fetchSession).mockImplementation((_sid, options) => Promise.resolve({ session: options?.before_id
    ? sessionFixture({ ...tail, _messages_offset: 239, messages: [{ message_id: '240', role: 'assistant', content: 'older answer', reaction_view: { row_id: 42, state: { selected, items: [{ emoji: selected, count: 1, mine: true }] }, actions: [] } }] }) : tail }))
  const qc = testQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTranscript('older-reactions'), { wrapper })
  await waitFor(() => expect(result.current.session).not.toBeNull())
  await act(() => result.current.loadOlder())
  expect(result.current.rows[0]?.message.reaction_view?.state.selected).toBe('👍')
  selected = '🎉'
  await act(() => qc.invalidateQueries({ queryKey: keys.sessions.detail('older-reactions') }))
  await waitFor(() => expect(result.current.rows[0]?.message.reaction_view?.state.selected).toBe('🎉'))
})

it('keeps all loaded owner history when reaction readback crosses the server window cap', async () => {
  const owner = { state: 'attached' as const, reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 2, execution_generation: 1, admissions: [], queued_input_count: 0 }
  const tail = sessionFixture({ session_id: 'bounded-reactions', owner_attachment: owner, messages: [{ message_id: '840', role: 'user', content: 'latest' }], message_count: 841, _messages_offset: 840, _messages_truncated: true })
  let selected: '👍' | '🎉' = '👍'
  vi.mocked(api.fetchSession).mockImplementation((_sid, options) => {
    if (!options?.before_id) return Promise.resolve({ session: tail })
    const end = Number(options.before_id)
    const offset = Math.max(0, end - Math.min(options.msg_limit ?? 120, 500))
    const messages = Array.from({ length: end - offset }, (_, i) => ({ message_id: String(offset + i), role: 'user', content: `Older ${offset + i}`, reaction_view: { row_id: offset + i + 1, state: { selected, items: [{ emoji: selected, count: 1, mine: true }] }, actions: [] } }))
    return Promise.resolve({ session: sessionFixture({ ...tail, messages, _messages_offset: offset }) })
  })
  const qc = testQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTranscript('bounded-reactions'), { wrapper })
  await waitFor(() => expect(result.current.session).not.toBeNull())
  for (let page = 0; page < 6; page++) await act(() => result.current.loadOlder())
  await waitFor(() => expect(result.current.rows).toHaveLength(721))
  selected = '🎉'
  await act(() => qc.invalidateQueries({ queryKey: keys.sessions.detail('bounded-reactions') }))
  await waitFor(() => expect(result.current.rows[0]?.message.reaction_view?.state.selected).toBe('🎉'))
  expect(result.current.rows).toHaveLength(721)
  expect(result.current.rows[0]?.index).toBe(120)
  expect(result.current.rows[0]?.message.message_id).toBe('120')
})

it('refreshes already-loaded direct history when reasoning is shown again (TAL-996)', async () => {
  let show = false
  const tail = () => sessionFixture({ session_id: 'reasoning-history', show_reasoning: show, messages: [{ message_id: '241', role: 'user', content: 'latest' }], message_count: 241, _messages_offset: 240, _messages_truncated: true })
  vi.mocked(api.fetchSession).mockImplementation((_sid, opts) => Promise.resolve({ session: opts?.before_id !== undefined
    ? sessionFixture({ ...tail(), _messages_offset: 239, messages: [{ message_id: '240', role: 'assistant', content: 'older answer', reasoning: show ? 'Restored older reasoning' : '' }] }) : tail() }))
  const qc = testQueryClient({ staleTime: Infinity })
  qc.setQueryData(keys.sessions.detail('reasoning-history'), { session: tail() })
  configureStream({ queryClient: qc })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTranscript('reasoning-history'), { wrapper })
  await act(async () => { await result.current.loadOlder() })
  expect(result.current.rows[0]?.message).toMatchObject({ content: 'older answer', reasoning: '' })
  show = true
  await act(async () => { await qc.invalidateQueries({ queryKey: keys.sessions.detail('reasoning-history') }) })
  await waitFor(() => expect(result.current.rows[0]?.message.reasoning).toBe('Restored older reasoning'))
  expect(result.current.rows.map((row) => row.message.content)).toEqual(['older answer', 'latest'])
  qc.clear()
})

it('keeps an assistant row whose only content is its server scene', () => {
  const scene = { version: 'activity_scene_v1' as const, activity_rows: [], final_answer: '', terminal_state: 'no_response', expanded_by_default: false }
  const rows = projectMessages([{ role: 'user', message_id: 'm1', content: 'Go' }, { role: 'assistant', message_id: 'm2', content: '', _anchor_activity_scene: scene }])
  expect(rows.map((row) => row.message.role)).toEqual(['user', 'assistant'])
})
