/**
 * Session transcript state: the settled session (TanStack Query, windowed
 * loading with msg_limit/before_id), plus reattachment to a run the server
 * reports as active. Teardown on session change releases the transport only.
 */
import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { fetchTranscriptWindow, invalidateSessionQueries } from '../../api/sessionQueries'
import { TRANSCRIPT_WINDOW } from '@maudecode/talaria-web-contracts'
import { SessionSchema, type Message, type Session } from '@maudecode/talaria-web-contracts'
import { isApiError } from '../../schemas/common'
import { attachToStream, confirmSend, hasLiveConnection, reconcileSession, reconnectDelay, restoreSend, discardSession, getStreamContext, teardown, useStreamContext } from '../../stream/connection'
import { receiveQueue } from '../composer/queue'
import { discardStagedFiles } from '../composer/useDraft'
import { getStreamState, useLiveTurn } from '../../stream/store'
import type { LiveTurn } from '../../stream/reducer'
import { openSessionStream } from '../../api/sse'
import { writePersisted } from '../../lib/persisted'
import { getTalkSession, useTalkSessionId } from '../voice/talk'

export { TRANSCRIPT_WINDOW } from '@maudecode/talaria-web-contracts'

export interface VisibleMessage {
  author?: string
  scheduled?: boolean
  thread_id?: string | null
  index: number
  message: Message
  key: string
  assistantRows?: VisibleMessage[]
  turnKey?: string
}

/**
 * Project raw messages into the rows the server marks `_display: 'row'` (TAL-600); a row without the mark shows. A
 * settled turn's tools, results and steers arrive in its server scene.
 * `base` is the absolute index of `messages[0]` in the session (non-zero when only a window is loaded), so
 * `row.index` is always the row's position in the whole session, which an optimistic cut hides from.
 */
export const projectMessages = (messages: Message[], base = 0): VisibleMessage[] => projectRows(pageRows(messages, base))
const projectRows = (rows: HeldRow[]): VisibleMessage[] =>
  rows.flatMap(({ index, message }) => (message._display ?? 'row') === 'row' ? [{ index, message, key: message.message_id }] : [])

/** A loaded row at the position its page gave it. */
interface HeldRow { index: number; message: Message }
/** The rows of one reply at their positions in the transcript. */
const pageRows = (messages: Message[] = [], offset = 0): HeldRow[] => messages.map((message, i) => ({ index: offset + i, message }))

/**
 * The subscribed window and the rows loaded above it. `epoch` names the scope those rows and their requests belong to.
 * `hasOlder` is the server's `has_older` of the page that starts at the oldest of `items`. `gap`: `items` do not reach
 * the window yet (TAL-3606), so the rows between them are read.
 */
interface OlderPages { sessionId: string | null; streamContext: object; offset: number; tail: Message[] | undefined; epoch: number; items: HeldRow[]; hasOlder: boolean; cut: boolean; gap: boolean }

/**
 * A read's effect on the loaded pages. Rows are the same by `message_id`: a window whose first row is loaded at the
 * position the server gives it now joins the rows above it, and nothing loaded from there on survives (an edit). A first
 * row that is new or moved means rows came or went above the window, so the rows a reader loaded wait for a read of what
 * lies between; a reader who loaded none just takes the window.
 */
function settlePages(pages: OlderPages, sessionId: string | null, streamContext: object, session: Session | null): OlderPages {
  const offset = session?._messages_offset ?? 0, tail = session?.messages
  const sameSource = pages.sessionId === sessionId && pages.streamContext === streamContext
  if (sameSource && pages.tail === tail && pages.offset === offset) return pages
  const next = { sessionId, streamContext, offset, tail, cut: false }
  const held = sameSource && !pages.cut ? [...pages.items, ...pageRows(pages.tail, pages.offset)] : []
  const shown = new Set(tail?.map((row) => row.message_id))
  const above = held.filter(({ index, message }) => index < offset && !shown.has(message.message_id))
  const joined = !pages.gap && !!tail?.[0] && held.find(({ index }) => index === offset)?.message.message_id === tail[0].message_id
  const gap = !joined && !!tail?.[0] && above.length > 0 && pages.items.length > 0
  const items = joined || gap ? above : []
  return { ...next, epoch: joined ? pages.epoch : pages.epoch + 1, items, gap, hasOlder: items.length ? pages.hasOlder : session?.has_older ?? false }
}

/** The page of rows before the row `beforeId`. */
async function fetchOlderPage(sessionId: string, beforeId: string, signal?: AbortSignal): Promise<{ rows: HeldRow[]; hasOlder: boolean; revision: string | undefined }> {
  const { session } = await api.fetchSession(sessionId, { messages: true, msg_limit: TRANSCRIPT_WINDOW, before_id: beforeId, resolve_model: false }, signal)
  return { rows: pageRows(session.messages, session._messages_offset), hasOlder: session.has_older ?? false, revision: session.revision }
}

/** Reads back from the row `beforeId`, page by page, until a page `reaches` far enough or starts the transcript. */
async function readBack(sessionId: string, beforeId: string, reaches: (page: HeldRow[]) => boolean, signal: AbortSignal): Promise<{ rows: HeldRow[]; hasOlder: boolean }> {
  let rows: HeldRow[] = []
  for (let cursor = beforeId; ;) {
    const page = await fetchOlderPage(sessionId, cursor, signal)
    rows = [...page.rows, ...rows]
    const first = page.rows[0]
    if (!first || !page.hasOlder || reaches(page.rows)) return { rows, hasOlder: page.hasOlder }
    cursor = first.message.message_id
  }
}

/** The row a page was asked for by is gone (an undo, edit or clear), so the tail is read again. */
const isStaleCursor = (error: unknown): boolean => isApiError(error) && error.code === 'stale_cursor'

/** Numbers each mounted reader: the query cache outlives a reader, and its page epochs restart with it. */
let lastPageReader = 0
const nextPageReader = () => ++lastPageReader

export function useTranscript(sessionId: string | null, equalLive?: (previous: LiveTurn | null, next: LiveTurn | null) => boolean) {
  const qc = useQueryClient()
  const streamContext = useStreamContext()
  const talkSessionId = useTalkSessionId()
  const talkPresent = Boolean(sessionId && sessionId === talkSessionId)
  const query = useQuery({
    queryKey: keys.sessions.detail(sessionId ?? ''),
    queryFn: async ({ signal }) => {
      const sid = sessionId ?? ''
      const expectedStreamId = getStreamState().turns[sid]?.streamId
      try {
        const result = await fetchTranscriptWindow(sid, signal)
        if (!signal.aborted) reconcileSession(sid, result.session, expectedStreamId)
        return result
      } catch (error) {
        if (!signal.aborted && error && typeof error === 'object' && 'status' in error && error.status === 404) { discardSession(sid); discardStagedFiles(sid) }
        throw error
      }
    },
    enabled: !!sessionId,
    staleTime: 5_000,
    refetchOnWindowFocus: false,
    // TAL-1760: a transcript another process is still writing has no stream; the server says when to read it again.
    refetchInterval: (q) => { const after = q.state.data?.session.refresh_after; return after ? after * 1000 : false },
    retry: (count, error) => !(error instanceof Error && 'status' in error && (error as { status: number }).status === 404) && count < 1,
  })
  const session: Session | null = query.data?.session ?? null
  const [pages, setPages] = useState<OlderPages>({ sessionId, streamContext, offset: session?._messages_offset ?? 0, tail: session?.messages, epoch: 0, items: [], hasOlder: session?.has_older ?? false, cut: false, gap: false })
  const settledPages = settlePages(pages, sessionId, streamContext, session)
  if (settledPages !== pages) setPages(settledPages)
  const { epoch: pageEpoch, items: older, tail, gap, offset: windowOffset } = settledPages
  const truncated = older.length ? settledPages.hasOlder : session?.has_older === true
  const base = older[0]?.index ?? windowOffset
  /** The cursor of the next older page: the oldest loaded row. */
  const oldestId = (older[0]?.message ?? tail?.[0])?.message_id
  const windowId = tail?.[0]?.message_id
  const [pageReader] = useState(nextPageReader)
  const pageScope = ({ sessionId, pageEpoch, streamContext })
  // A replaced history retires its pages, and the window it replaces can't feed the next advance.
  const retirePages = () => setPages((s) => ({ ...s, epoch: s.epoch + 1, items: [], cut: true, gap: false }))
  const [pageState, setPageState] = useState({ scope: pageScope, loading: false, error: false })
  if (pageState.scope !== pageScope) setPageState({ scope: pageScope, loading: false, error: false })
  const retiredPages = useRef(new WeakSet<object>())
  const paging = useRef<{ scope: typeof pageScope; loading: boolean; error: boolean; before?: string }>({ scope: pageScope, loading: false, error: false })
  useEffect(() => {
    const retired = retiredPages.current
    retired.delete(pageScope)
    return () => { retired.add(pageScope) }
  }, [pageScope])
  const loadingOlder = pageState.scope === pageScope && pageState.loading
  const olderError = pageState.scope === pageScope && pageState.error
  /** The stream this view attached to, and how often attaching has failed; a new session starts over. */
  const attachment = useRef<{ streamId: string | null; failures: number }>({ streamId: null, failures: 0 })
  // Owners can change row metadata; reasoning visibility changes direct history too. Keep every loaded
  // page in the tail's invalidation family without dropping scroll history. An advance keeps `base`, so it
  // rereads nothing: rows it carried over are newer than this read and follow it.
  const olderHistory = useQuery({
    queryKey: [...keys.sessions.detail(sessionId ?? ''), 'owner-history', pageReader, pageEpoch, base, session?.show_reasoning],
    queryFn: async ({ signal }) => {
      const { rows } = await readBack(sessionId ?? '', windowId ?? '', (page) => page.some(({ index, message }) => message.message_id === oldestId || index <= base), signal)
      return new Map(rows.map(({ message }) => [message.message_id, message]))
    },
    enabled: !!sessionId && (!!session?.owner_attachment || session?.show_reasoning !== undefined) && older.length > 0 && !gap,
    retry: false, refetchOnWindowFocus: false,
  })
  // TAL-3606: rows came or went above the window, or it moved past the loaded rows: read what lies between, back to a
  // loaded row the server still has where it was. Without the read only the window is known to be current.
  useEffect(() => {
    if (!sessionId || !gap || !windowId) return
    const controller = new AbortController()
    const held = new Map(older.map(({ index, message }) => [message.message_id, index]))
    const kept = ({ index, message }: HeldRow) => held.get(message.message_id) === index
    const settle = (rows: HeldRow[], hasOlder: boolean) => setPages((s) => {
      if (controller.signal.aborted || s.tail !== tail || !s.gap) return s
      const link = rows.find(kept)
      return { ...s, gap: false, items: link ? [...s.items.filter(({ index }) => index < link.index), ...rows.filter(({ index }) => index >= link.index)] : rows, hasOlder: link ? s.hasOlder : hasOlder }
    })
    void readBack(sessionId, windowId, (page) => page.some((row) => kept(row) || row.index <= base), controller.signal).then(({ rows, hasOlder }) => settle(rows, hasOlder), (error: unknown) => {
      settle([], true)
      if (!controller.signal.aborted && isStaleCursor(error)) void qc.invalidateQueries({ queryKey: keys.sessions.detail(sessionId), exact: true })
    })
    return () => { controller.abort() }
  }, [qc, sessionId, gap, windowId, older, tail, base])
  const live = useLiveTurn(sessionId, equalLive)

  // Remember the last visible session (validated id) for the next boot.
  useEffect(() => {
    if (sessionId) writePersisted('hermes-webui-session', sessionId)
  }, [sessionId])

  useEffect(() => { attachment.current = { streamId: null, failures: 0 } }, [sessionId])

  // TAL-3608: a send this browser never saw confirmed shows again, until the session is seen to hold it.
  useEffect(() => { if (sessionId) restoreSend(sessionId) }, [sessionId, streamContext])
  useEffect(() => { if (sessionId && session) confirmSend(sessionId, session) }, [sessionId, session])

  useEffect(() => {
    const talk = getTalkSession()
    if (!talk || talk.state.sessionId !== sessionId) return
    for (const row of session?.messages ?? []) {
      if (row._turn_id && row._spoken_reply) talk.settledWakeup(row._turn_id, row._spoken_reply)
    }
  }, [sessionId, session])

  // Reattach to an active run the server reports (hard refresh, sidebar switch, restored tab).
  useEffect(() => {
    if (!sessionId || !session) return
    const streamId = session.active_stream_id
    if (!streamId) return
    if (live?.streamId === streamId && hasLiveConnection(sessionId)) return
    const attached = attachment.current
    if (attached.streamId === streamId) return
    let retired = false
    let retry: number | undefined
    // TAL-3608: only an attach that worked marks the stream, and a failed one runs again after the reconnect backoff.
    const attach = () => {
      void attachToStream(sessionId, streamId, session).then(() => {
        attached.streamId = streamId
        attached.failures = 0
      }, (error: unknown) => {
        if (retired || (isApiError(error) && error.kind === 'unauthorized')) return
        retry = window.setTimeout(attach, reconnectDelay(attached.failures++))
      })
    }
    attach()
    return () => { retired = true; window.clearTimeout(retry) }
  }, [sessionId, session, live])

  useEffect(() => {
    if (!sessionId) return
    let retired = false
    let backgroundCompletion: string | null = null
    const scope = streamContext
    let initialized = false
    const cached = () => qc.getQueryData<{ session: Session }>(keys.sessions.detail(sessionId))?.session
    const stream = openSessionStream(sessionId, { onEvent: ({ event, data }) => {
      if (retired || scope !== getStreamContext() || data.session_id !== sessionId) return
      if (event === 'message_queue') { receiveQueue(qc, sessionId, data.queue); return }
      if (event === 'talk_checkin') { if (talkPresent) getTalkSession()?.receiveCheckin(data); return }
      if (event === 'speech_failed') { if (talkPresent) getTalkSession()?.speechFailed(data); return }
      if (event === 'initial') {
        const reconnect = initialized
        initialized = true
        if (!reconnect) return
      }
      if (event === 'server_turn_started' && data.voice_turn && data.turn_id && data.stream_id) {
        const talk = getTalkSession()
        if (talk?.state.sessionId === sessionId) talk.turn({ streamId: data.stream_id, turnId: data.turn_id, startedAt: typeof data.pending_started_at === 'number' ? data.pending_started_at : undefined, voiceTurn: true, text: '', done: false, failed: false })
      }
      // TAL-1964: the review's transcript card follows its progress and status.
      if (event === 'decision_review' && typeof data.review_id === 'string') void qc.invalidateQueries({ queryKey: keys.decisionReview(data.review_id) })
      // TAL-1967: a proposal's card follows its status and outcome.
      if (event === 'proposal' && typeof data.proposal_id === 'string') void qc.invalidateQueries({ queryKey: keys.proposal(data.proposal_id) })
      // This tab's own write, or the turn it followed, already brought these rows.
      if (event === 'session-updated' && data.revision && data.revision === cached()?.revision) return
      const filter = { queryKey: keys.sessions.detail(sessionId) }
      const reread = () => void qc.cancelQueries(filter).then(() => {
        if (!retired && scope === getStreamContext()) return qc.invalidateQueries(filter)
      })
      // The first read is still under way: it may answer with this revision, or with an older one.
      const reading = cached() ? undefined : qc.getQueryCache().find({ ...filter, exact: true })?.promise
      if (event === 'session-updated' && data.revision && reading) {
        const compare = () => { if (!retired && data.revision !== cached()?.revision) reread() }
        void reading.then(compare, compare)
        return
      }
      const completion = JSON.stringify(data)
      const twin = event === 'process_complete' && completion === backgroundCompletion
      // The server emits the same completion under the current and legacy names, in that order.
      backgroundCompletion = event === 'bg_task_complete' ? completion : null
      if (!twin) {
        // Query invalidation alone reuses an in-flight first read when no data is cached.
        // Retire that pre-event snapshot before reading current owner metadata, including reactions.
        reread()
      }
    } }, cached()?.revision, talkPresent)
    return () => { retired = true; stream.close() }
  }, [qc, sessionId, streamContext, talkPresent])

  // Passive exit: leaving the session releases the EventSource, never cancels the backend run.
  useEffect(() => {
    if (!sessionId) return
    return () => { teardown(sessionId) }
  }, [sessionId])

  const refreshed = olderHistory.data
  const rows = [
    ...projectRows(refreshed ? older.map(({ index, message }) => ({ index, message: refreshed.get(message.message_id) ?? message })) : older),
    ...projectMessages(tail ?? [], windowOffset),
  ]
  const loadOlder = async (retry = false, beforePrepend?: () => void) => {
    if (retiredPages.current.has(pageScope)) return
    if (paging.current.scope !== pageScope) paging.current = { scope: pageScope, loading: false, error: false }
    const request = paging.current
    if (!sessionId || !session || !oldestId || !truncated || gap || request.loading || (request.error && !retry)) return
    if (request.before === oldestId && !request.error) return
    request.before = oldestId
    request.loading = true
    request.error = false
    setPageState({ scope: pageScope, loading: true, error: false })
    const scope = getStreamContext()
    const current = () => !retiredPages.current.has(pageScope) && paging.current === request && scope === getStreamContext()
    try {
      const page = await fetchOlderPage(sessionId, oldestId)
      if (current() && !page.rows.length) request.error = true
      else if (current()) {
        beforePrepend?.()
        setPages((s) => {
          if (s.epoch !== pageEpoch) return s
          const held = new Set([...s.items.map(({ message }) => message.message_id), ...(s.tail ?? []).map((row) => row.message_id)])
          return { ...s, items: [...page.rows.filter(({ message }) => !held.has(message.message_id)), ...s.items], hasOlder: page.hasOlder }
        })
        // The transcript changed after the window was read, so the window is read again and settles against this page.
        if (page.revision !== session.revision) void qc.invalidateQueries({ queryKey: keys.sessions.detail(sessionId), exact: true })
      }
    } catch (error) {
      if (current() && isStaleCursor(error)) {
        // The loaded rows no longer meet the transcript: the window is read again and pages start over from it. A window
        // that still starts at the refused row would only be refused again, so that waits for a retry.
        const key = keys.sessions.detail(sessionId)
        await qc.invalidateQueries({ queryKey: key, exact: true })
        if (qc.getQueryData<{ session: Session }>(key)?.session.messages?.[0]?.message_id === oldestId) request.error = true
        else if (current()) retirePages()
      } else if (current()) request.error = true
    }
    request.loading = false
    if (current()) setPageState({ scope: pageScope, loading: false, error: request.error })
  }

  const refresh = async (accepted?: unknown, historyCut = false) => {
    if (accepted !== undefined || historyCut) {
      // Retire both the response and its admission/error state when history is replaced.
      paging.current = { scope: pageScope, loading: false, error: false }
      setPageState({ scope: pageScope, loading: false, error: false })
    }
    const scope = getStreamContext()
    const parsed = SessionSchema.safeParse(accepted)
    if (sessionId && parsed.success && parsed.data.session_id === sessionId && parsed.data.messages) {
      await qc.cancelQueries({ queryKey: keys.sessions.detail(sessionId) })
      if (scope !== getStreamContext()) return
      retirePages()
      discardSession(sessionId, true)
      qc.setQueryData(keys.sessions.detail(sessionId), { session: parsed.data })
      void invalidateSessionQueries(qc, sessionId, { detail: false })
      readOutline()
      return
    }
    // Older/mutation row-only responses need a fresh authoritative transcript.
    if (accepted !== undefined || historyCut) retirePages()
    await qc.invalidateQueries({ queryKey: keys.sessions.detail(sessionId ?? '') })
    if (accepted !== undefined || historyCut) readOutline()
  }
  // TAL-2152: a replaced history (edit, undo, retry, clear, an owner action) reads the outline again; a send never does.
  const readOutline = () => { if (sessionId) void qc.invalidateQueries({ queryKey: keys.sessionOutline(sessionId) }) }

  return { query, session, rows, base, live, truncated, loadOlder, loadingOlder, olderError, refresh }
}
