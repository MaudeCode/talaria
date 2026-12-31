/**
 * Owns every chat EventSource. One live connection per session; the reducer
 * owns the projected state. Side effects that cross module boundaries (Query
 * cache, toasts) are applied here from typed events only.
 */
import { useSyncExternalStore } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type { z } from 'zod'
import * as api from '../api/endpoints'
import { openChatStream, SSE_CLOSED, type SseHandle } from '../api/sse'
import { keys } from '../api/queryKeys'
import { fetchTranscriptWindow, invalidateSessionQueries } from '../api/sessionQueries'
import type { ChatEvent } from '@maudecode/talaria-web-contracts'
import type { ChatStartRequest, ChatStartResponse, QueuedMessage, Session, Attachment } from '@maudecode/talaria-web-contracts'
import { forgetOwnSteer, resetComposerReturns, returnStoppedSteer, returnToComposer } from '../features/composer/composerReturn'
import { resetStagedFiles } from '../features/composer/useDraft'
import { RELAY_CLOSE_EVENTS } from '@maudecode/talaria-web-contracts'
import { clearTurnIntents, dispatch, getStreamState, getTurnIntent, setTurnIntent, type TurnIntent } from './store'
import { isReplayedFrame, isTerminal } from './reducer'
import { showErrorToast } from '../features/toast/errorToast'
import { m } from '../paraglide/messages.js'
import type { PendingFile } from '../features/composer/Attachments'
import { endFirstSend, getFirstSend } from '../features/chat/firstSend'
import { isApiError, isDefiniteRefusal } from '../schemas/common'
import { KeptSendSchema, type KeptSend } from '../schemas/persisted'
import { randomUuid } from '../lib/randomHex'
import { persistedKeys, readPersistedJson, removePersisted, removePersistedByPrefix, writePersistedJson } from '../lib/persisted'

interface Replay { afterSeq: number; afterEventId: string }

interface Live {
  sessionId: string
  streamId: string
  handle: SseHandle
  reconnectTimer: number | null
  reconnectAttempts: number
  owner: object
}

let context = {}
const contextListeners = new Set<() => void>()
export const subscribeStreamContext = (listener: () => void): (() => void) => { contextListeners.add(listener); return () => { contextListeners.delete(listener) } }
/** Changes whenever auth, profile or server context is discarded. */
export const getStreamContext = (): object => context
/** The stream context for render: re-renders on change, where a render-time `getStreamContext()` read would go stale under the React Compiler. */
export const useStreamContext = (): object => useSyncExternalStore(subscribeStreamContext, getStreamContext, getStreamContext)
const starts = new Map<string, { owner: object; promise: Promise<ChatStartResponse> }>()
const stops = new Map<string, { owner: object; promise: Promise<boolean> }>()

const live = new Map<string, Live>()
const owners = new Map<string, object>()
const attaching = new Map<string, { streamId: string; promise: Promise<void> }>()
// Inactive turns are one display/cursor unit, evicted oldest first within the boot snapshot's size budget.
const retained = new Map<string, number>()
const MAX_RETAINED_TURNS = 20
const MAX_RETAINED_SIZE = 2_000_000
let queryClient: QueryClient | null = null
const hooks: { onCompressed?: (sessionId: string, newSessionId: string) => void } = {}

export function configureStream(opts: { queryClient: QueryClient; onCompressed?: (sessionId: string, newSessionId: string) => void }): void {
  if (queryClient && queryClient !== opts.queryClient) teardownAll()
  queryClient = opts.queryClient
  if (opts.onCompressed) hooks.onCompressed = opts.onCompressed
}

function invalidateSession(sessionId: string, mode: 'all' | 'settled' | 'started' = 'all'): void {
  if (!queryClient) return
  if (mode === 'started') {
    void queryClient.invalidateQueries({ queryKey: ['sessions', 'list'] })
    void queryClient.invalidateQueries({ queryKey: keys.sessions.status(sessionId) })
    return
  }
  void invalidateSessionQueries(queryClient, sessionId, { detail: mode !== 'settled' })
}

/**
 * Applies a live frame's fields to the cached session detail. TAL-1121: a detail read already in flight would answer
 * later with the older values, so it is cancelled and the detail reread.
 */
function patchDetail(sessionId: string, fields: Partial<Session>): void {
  if (!queryClient) return
  const qc = queryClient, filter = { queryKey: keys.sessions.detail(sessionId), exact: true }
  if (qc.isFetching(filter)) void qc.cancelQueries(filter).then(() => qc.invalidateQueries(filter))
  qc.setQueryData<{ session: Session }>(filter.queryKey, (old) => old ? { ...old, session: { ...old.session, ...fields } } : old)
}

function applySideEffects(sessionId: string, event: ChatEvent): void {
  switch (event.event) {
    case 'session_snapshot':
      queryClient?.setQueryData(keys.sessions.detail(sessionId), { session: event.data.session })
      break
    case 'todo_state':
      patchDetail(sessionId, { todo_state: event.data })
      break
    // TAL-425: a Stop gives a pending steer's text back to the tab that sent it.
    case 'steer_withdrawn':
      if (event.data.reason === 'stopped') returnStoppedSteer(sessionId, event.data.steer_id, event.data.text)
      else if (event.data.steer_id) forgetOwnSteer(event.data.steer_id)
      break
    case 'steer_consumed':
      if (event.data.steer_id) forgetOwnSteer(event.data.steer_id)
      break
    case 'done':
    case 'apperror':
    case 'error':
    case 'cancel': {
      // Every terminal frame carries the settled session; its scenes replace the live turn at once.
      const session = 'session' in event.data ? event.data.session : undefined
      const settled = !!session && typeof session === 'object' && 'session_id' in session && session.session_id === sessionId && 'messages' in session && Array.isArray(session.messages)
      if (queryClient && settled) {
        // A read started before settlement must not replace this authoritative snapshot when it answers later.
        void queryClient.cancelQueries({ queryKey: keys.sessions.detail(sessionId) })
        queryClient.setQueryData(keys.sessions.detail(sessionId), { session: session as Session })
      }
      invalidateSession(sessionId, settled ? 'settled' : 'all')
      break
    }
    // TAL-803: the session's notice list changed; the cached session shows the new one until its next load.
    case 'notices':
      patchDetail(sessionId, { notices: event.data.notices })
      break
    // TAL-808: the standing goal changed; the cached session shows the new one until its next load.
    case 'session_goal':
      patchDetail(sessionId, { goal: event.data.goal })
      break
    case 'title': {
      const title = event.data.title
      if (title && queryClient) {
        patchDetail(sessionId, { title })
        void invalidateSessionQueries(queryClient, sessionId, { detail: false })
      }
      break
    }
    case 'bg_task_complete':
      // TAL-372: the finished work is a server record; the background card and the chat show it, never a toast.
      if (queryClient) void queryClient.invalidateQueries({ queryKey: keys.background(sessionId) })
      break
    case 'compressed': {
      const next = event.data.new_session_id ?? event.data.continuation_session_id
      if (next && hooks.onCompressed) hooks.onCompressed(sessionId, next)
      invalidateSession(sessionId)
      break
    }
    default:
      break
  }
}

function closeLive(sessionId: string): void {
  const entry = live.get(sessionId)
  if (!entry) return
  if (entry.reconnectTimer) window.clearTimeout(entry.reconnectTimer)
  live.delete(sessionId)
  entry.handle.close()
}

function open(sessionId: string, streamId: string, replay: Replay | 'tail' | null, owner: object): void {
  closeLive(sessionId)
  const entry: Live = { sessionId, streamId, handle: { close: () => undefined, readyState: () => SSE_CLOSED }, reconnectTimer: null, reconnectAttempts: 0, owner }
  live.set(sessionId, entry)
  entry.handle = openChatStream(streamId, replay, {
    onOpen: () => {
      if (live.get(sessionId) !== entry) return
      entry.reconnectAttempts = 0
      dispatch({ type: 'connection', sessionId, streamId, status: 'open' })
      // A live-tail attach skipped the run's buffered output: reread the persisted rows the server saved since the detail it attached from.
      if (replay === 'tail') void queryClient?.invalidateQueries({ queryKey: keys.sessions.detail(sessionId), exact: true })
    },
    onEvent: (event, lastEventId) => {
      if (live.get(sessionId) !== entry) return
      const before = getStreamState().turns[sessionId]
      dispatch({ type: 'event', sessionId, streamId, event, lastEventId, now: Date.now() })
      if (!before || !isReplayedFrame(before, event, lastEventId)) applySideEffects(sessionId, event)
      if (RELAY_CLOSE_EVENTS.has(event.event)) {
        const turn = getStreamState().turns[sessionId]
        closeLive(sessionId)
        if (event.event === 'stream_end' && turn && !isTerminal(turn.status)) void settleFromServer(sessionId, streamId, entry.owner)
      }
    },
    onError: (readyState) => {
      if (live.get(sessionId) !== entry) return
      const turn = getStreamState().turns[sessionId]
      if (!turn || isTerminal(turn.status)) { closeLive(sessionId); return }
      dispatch({ type: 'connection', sessionId, streamId, status: 'error' })
      if (readyState === SSE_CLOSED) scheduleReconnect(entry)
      // The browser would reopen a live-tail URL at the tail again and skip what this turn missed: resume after the last
      // journaled frame it received, or attach anew.
      else if (replay === 'tail') {
        const resume = resumeFrom(sessionId, streamId, null)
        if (resume) open(sessionId, streamId, resume, entry.owner)
        else { entry.handle.close(); scheduleReconnect(entry) }
      }
    },
  })
}

/**
 * Where to resume `streamId`: this page's own cursor while its live turn holds that stream, else the session detail's
 * `transcript_seq` for that stream (its transcript holds nothing the journal delivers after it), else null — attach an
 * active run at its live tail, since the persisted rows already hold what it buffered (TAL-2644). A cursor for another
 * stream is never used, and a turn that attached at the tail and received no journaled frame has none: a fresh detail
 * says whether its transcript or the journal holds the output now (TAL-3607).
 */
function resumeFrom(sessionId: string, streamId: string, transcriptSeq: Session['transcript_seq']): Replay | null {
  const turn = getStreamState().turns[sessionId]
  if (turn?.streamId === streamId && !isTerminal(turn.status) && (turn.lastEventId || turn.claimsPersistedRows)) return { afterSeq: turn.lastSeq, afterEventId: turn.lastEventId }
  if (transcriptSeq?.stream_id === streamId) return { afterSeq: transcriptSeq.seq, afterEventId: '' }
  return null
}

/** How long to wait before retry number `attempts` (from 0) of anything a dropped connection interrupted. */
export const reconnectDelay = (attempts: number): number => Math.min(15_000, 500 * 2 ** Math.min(attempts, 5))

function scheduleReconnect(entry: Live): void {
  if (entry.reconnectTimer) return
  const delay = reconnectDelay(entry.reconnectAttempts)
  entry.reconnectAttempts += 1
  entry.reconnectTimer = window.setTimeout(() => {
    entry.reconnectTimer = null
    if (live.get(entry.sessionId) !== entry) return
    void (async () => {
      try {
        const st = await api.fetchStreamStatus(entry.streamId)
        if (live.get(entry.sessionId) !== entry) return
        if (st.active || st.replay_available) {
          const replay = resumeFrom(entry.sessionId, entry.streamId, null)
          if (replay || !st.active) {
            dispatch({ type: 'attach', sessionId: entry.sessionId, streamId: entry.streamId, now: Date.now(), replay: replay !== null })
            open(entry.sessionId, entry.streamId, replay, entry.owner)
            return
          }
        }
        await settleFromServer(entry.sessionId, entry.streamId, entry.owner)
      } catch (error) {
        if (live.get(entry.sessionId) !== entry) return
        if (isApiError(error) && error.kind === 'unauthorized') { closeLive(entry.sessionId); return }
        if (live.get(entry.sessionId) === entry) scheduleReconnect(entry)
      }
    })()
  }, delay)
}

/** `stream_end` without `done`, a stream that is gone, or a running one this turn has no cursor for: converge on the persisted session. */
async function settleFromServer(sessionId: string, streamId: string, owner: object): Promise<void> {
  if (owners.get(sessionId) !== owner) return
  closeLive(sessionId)
  try {
    const { session } = await fetchTranscriptWindow(sessionId)
    if (owners.get(sessionId) !== owner) return
    if (session.active_stream_id && session.active_stream_id === streamId) {
      // Server still reports the run as active; try again shortly.
      const st = await api.fetchStreamStatus(streamId).catch(() => null)
      if (owners.get(sessionId) !== owner) return
      if (st?.active) {
        const replay = resumeFrom(sessionId, streamId, session.transcript_seq)
        // Its cursor continues this transcript, not an older one.
        queryClient?.setQueryData(keys.sessions.detail(sessionId), { session })
        dispatch({ type: 'attach', sessionId, streamId, now: Date.now(), replay: replay !== null, serverStartedAt: session.pending_started_at, serverCompressionStartedAt: session.compression_started_at, serverRunStatus: session.run_status })
        open(sessionId, streamId, replay ?? 'tail', owner)
        return
      }
    }
    if (queryClient) queryClient.setQueryData(keys.sessions.detail(sessionId), { session })
    dispatch({ type: 'settle', sessionId, streamId, session })
    invalidateSession(sessionId)
  } catch (error) {
    if (owners.get(sessionId) !== owner) return
    dispatch({ type: 'settle', sessionId, streamId, session: null })
    if (!(isApiError(error) && error.kind === 'aborted')) invalidateSession(sessionId)
  } finally {
    if (owners.get(sessionId) === owner && live.get(sessionId)?.owner !== owner) owners.delete(sessionId)
  }
}

type SendIntent = NonNullable<TurnIntent['send']>
/** TAL-3095: checking an unknown send outcome waits this long, not a second full request timeout. */
const RECONCILE_TIMEOUT_MS = 15_000

export interface StartTurnInput { sessionId: string; message: string; request: Omit<ChatStartRequest, 'session_id' | 'message'> & { attachments?: Attachment[] | undefined; request_id?: string | undefined }; files?: PendingFile[]; recover?: boolean }

const KEPT_SEND = 'hermes-send:'
/** One stored copy per message, so tabs on the same session never overwrite or settle each other's. */
const keptSendKey = (sessionId: string, requestId: string): string => `${KEPT_SEND}${sessionId}:${requestId}`
/** The server confirmed or refused this send, so its stored copy goes. */
const dropKeptSend = (sessionId: string, requestId: string): void => { removePersisted(keptSendKey(sessionId, requestId)) }
let person: string | null = null
/** The signed-in person a stored send belongs to, as the bootstrap names them. */
export function setSendPerson(id: string | null): void { person = id }
/** An explicit sign-out: whoever signs in next in this browser must not see another person's unsent messages. */
export const dropKeptSends = (): void => { removePersistedByPrefix(KEPT_SEND) }
/** The kept messages this tab is adding to the server's queue now (TAL-3609). */
const queuing = new Set<string>()
let queuedAt = 0
/** Keeps a message being added to the server's queue. The returned function ends that, and `keep` leaves it for the chat's next opening. */
export function keepQueuedSend(sessionId: string, { request_id, text, attachments, interrupt }: QueuedMessage): (keep?: boolean) => void {
  queuing.add(request_id)
  queuedAt = Math.max(queuedAt + 1, Date.now())
  writePersistedJson(keptSendKey(sessionId, request_id), { person, text, request: { request_id, attachments }, queued: { interrupt, at: queuedAt } } satisfies z.input<typeof KeptSendSchema>)
  return (keep = false) => { queuing.delete(request_id); if (!keep) dropKeptSend(sessionId, request_id) }
}
const keptSends = (sessionId: string): KeptSend[] => persistedKeys(keptSendKey(sessionId, '')).flatMap((key) => readPersistedJson(key, KeptSendSchema) ?? []).filter((kept) => kept.person === person)
/** The messages an earlier page never saw reach the server's queue, oldest first. */
export function keptQueuedSends(sessionId: string): QueuedMessage[] {
  return keptSends(sessionId).flatMap(({ text, request, queued }) => (queued && !queuing.has(request.request_id) ? [{ text, request, queued }] : [])).toSorted((a, b) => a.queued.at - b.queued.at)
    .map(({ text, request, queued }) => ({ id: request.request_id, request_id: request.request_id, text, attachments: request.attachments ?? [], interrupt: queued.interrupt }))
}
const setSend = (sessionId: string, send: SendIntent | undefined): void => { setTurnIntent(sessionId, { ...getTurnIntent(sessionId), send }) }

// Another tab settled the send this one restored from the shared copy.
window.addEventListener('storage', (ev) => {
  if (!ev.key?.startsWith(KEPT_SEND) || ev.newValue !== null) return
  const sessionId = ev.key.slice(KEPT_SEND.length, ev.key.lastIndexOf(':'))
  const send = getTurnIntent(sessionId).send
  if (send?.uncertain && !starts.has(sessionId) && ev.key === keptSendKey(sessionId, send.request.request_id)) setSend(sessionId, undefined)
})

/**
 * TAL-3608: the session holds the message this `request_id` started, as a row or as the running turn it was admitted into.
 * A row older than the newest window reads as not held; the resend that offers is safe, since the server answers a
 * repeated `request_id` with the turn it already ran.
 */
const holdsSend = (session: Session, requestId: string): boolean =>
  (!!session.active_stream_id && session.active_submission_id === requestId) || !!session.messages?.some((row) => row.request_id === requestId)

/** An unconfirmed send that `session` shows as delivered is done: its row or turn takes over. */
export function confirmSend(sessionId: string, session: Session): boolean {
  const send = getTurnIntent(sessionId).send
  if (!send?.uncertain || !holdsSend(session, send.request.request_id)) return false
  dropKeptSend(sessionId, send.request.request_id)
  setSend(sessionId, undefined)
  return true
}

/**
 * Whether the server may have admitted a start or steer whose request failed with `error`: any failure but its refusal, a response
 * cut off while it was read included. A signed-out answer keeps the message for after sign-in.
 */
export const outcomeUnknown = (error: unknown): boolean => !isApiError(error) || !isDefiniteRefusal(error) || error.kind === 'unauthorized'
  || Boolean(error.body && typeof error.body === 'object' && 'outcome_unknown' in error.body && error.body.outcome_unknown === true)

/**
 * Asks the server what became of a send whose outcome is unknown. Resolves with the session when it holds the message, else
 * null with the send kept for a resend; a failed read keeps it unconfirmed and rejects.
 */
async function reconcileSend(sessionId: string, shown: () => boolean = () => true): Promise<Session | null> {
  const send = getTurnIntent(sessionId).send
  if (!send) return null
  const scope = context
  // TAL-3095: the composer leaves "Sending" while the server is asked.
  const checking: SendIntent = { ...send, uncertain: true, reconciling: true, undelivered: false }
  setSend(sessionId, checking)
  const ours = () => scope === context && getTurnIntent(sessionId).send === checking
  let session: Session
  try { session = (await fetchTranscriptWindow(sessionId, AbortSignal.timeout(RECONCILE_TIMEOUT_MS))).session } catch (error) {
    if (ours()) setSend(sessionId, { ...checking, reconciling: false })
    throw error
  }
  const delivered = holdsSend(session, send.request.request_id)
  if (delivered) dropKeptSend(sessionId, send.request.request_id)
  if (ours()) {
    setSend(sessionId, delivered ? undefined : { ...checking, reconciling: false, undelivered: true })
    queryClient?.setQueryData(keys.sessions.detail(sessionId), { session })
    // The shown transcript retries a failed attach itself.
    if (session.active_stream_id && shown()) await attachToStream(sessionId, session.active_stream_id, session).catch(() => undefined)
  }
  return delivered ? session : null
}

/** One admission per session; all callers share the same pending row and request. */
export function startTurn(input: StartTurnInput): Promise<ChatStartResponse> {
  const pending = starts.get(input.sessionId)
  if (pending) return pending.promise
  // TAL-3596: the server runs one `request_id` once, so a resend after a lost response reuses it.
  const request = { ...input.request, request_id: input.request.request_id ?? randomUuid() }
  const unconfirmed = getTurnIntent(input.sessionId).send
  if (unconfirmed?.uncertain && unconfirmed.request.request_id !== request.request_id) return Promise.reject(new Error(m.composer_send_uncertain()))
  const owner = owners.get(input.sessionId) ?? {}
  const scope = context
  const client = queryClient
  const first = getFirstSend()
  owners.set(input.sessionId, owner)
  const send: SendIntent = { text: input.message, attachments: request.attachments ?? [], request, ...(input.files ? { files: input.files } : {}), recover: input.recover ?? !!input.files }
  setSend(input.sessionId, send)
  // Kept until the server confirms or refuses it, so a reload meanwhile loses nothing.
  writePersistedJson(keptSendKey(input.sessionId, request.request_id), { person, text: input.message, request, recover: input.recover } satisfies z.input<typeof KeptSendSchema>)
  const current = () => scope === context && getTurnIntent(input.sessionId).send === send
  const shown = () => owners.get(input.sessionId) === owner
  let refused = false
  const promise = (async () => {
    try {
      const res = await api.startChat({ session_id: input.sessionId, message: input.message, ...request })
      refused = res.ok === false
      if (refused) throw new Error(res.reason ?? m.composer_send_refused())
      dropKeptSend(input.sessionId, request.request_id)
      if (!current()) return res
      if (res.owner_attachment && res.session && res.stream_id) {
        client?.setQueryData(keys.sessions.detail(input.sessionId), { session: res.session })
        invalidateSession(input.sessionId, 'started')
        // Admitted whether or not this attach works; the shown transcript retries it.
        await attachToStream(input.sessionId, res.stream_id, res.session).catch(() => undefined)
        return res
      }
      if (res.stream_id && shown()) {
        const turn = getStreamState().turns[input.sessionId]
        // A session relay may already have delivered this turn's terminal snapshot before the POST returned.
        if (!(turn?.streamId === res.stream_id && isTerminal(turn.status))) adoptTurn(input.sessionId, input.message, res, input.request.request_id, input.request.attachments)
      }
      // Suppressed/no-stream admissions have no live row to take over the pending slot.
      if (!res.stream_id) {
        const result = res.session ? { session: res.session } : await fetchTranscriptWindow(input.sessionId).catch(() => null)
        if (current()) {
          // FirstSend must retire while TurnIntent still owns the row; otherwise its fallback revives it after settlement.
          if (first?.sessionId === input.sessionId && getFirstSend() === first) endFirstSend()
          if (result) client?.setQueryData(keys.sessions.detail(input.sessionId), result)
          invalidateSession(input.sessionId, result ? 'settled' : 'all')
        }
      }
      return res
    } catch (error) {
      const uncertain = !refused && outcomeUnknown(error)
      if (!uncertain) dropKeptSend(input.sessionId, request.request_id)
      if (!current()) throw error
      const message = error instanceof Error ? error.message : String(error)
      if (uncertain) {
        setSend(input.sessionId, { ...send, error: message })
        const session = await reconcileSend(input.sessionId, shown).catch(() => null)
        if (session) {
          const running = session.active_submission_id === request.request_id ? session.active_stream_id : null
          return { ok: true, session_id: input.sessionId, ...(running ? { stream_id: running } : {}), pending_started_at: session.pending_started_at ?? null, session }
        }
      } else if (input.files || input.recover) setSend(input.sessionId, { ...send, error: message })
      throw error
    } finally {
      if (scope === context && starts.get(input.sessionId)?.owner === send) {
        starts.delete(input.sessionId)
        if (!getTurnIntent(input.sessionId).send?.error) setSend(input.sessionId, undefined)
        if (owners.get(input.sessionId) === owner && !live.has(input.sessionId) && !attaching.has(input.sessionId)) owners.delete(input.sessionId)
      }
    }
  })()
  starts.set(input.sessionId, { owner: send, promise })
  return promise
}

/** Reload on an unconfirmed send (TAL-3095): asks the server again. The message stays until the server is seen to hold it (TAL-3608). */
export async function reloadUncertainSend(sessionId: string): Promise<void> {
  const send = getTurnIntent(sessionId).send
  if (send?.uncertain && !send.reconciling) await reconcileSend(sessionId)
}

/** A send this browser kept across a reload shows again and is checked against the server (TAL-3608). Of several, one per opening. */
export function restoreSend(sessionId: string): void {
  if (getTurnIntent(sessionId).send) return
  const kept = keptSends(sessionId).find((copy) => !copy.queued)
  if (!kept) return
  setSend(sessionId, { text: kept.text, attachments: kept.request.attachments ?? [], request: kept.request, ...(kept.recover ? { recover: true } : {}), error: m.composer_send_unconfirmed(), uncertain: true })
  void reloadUncertainSend(sessionId).catch(() => undefined)
}

/**
 * Sends a refused or undelivered message again as the same request, using its authoritative prompt/files without cutting
 * history again. A refusal the caller of the first send no longer waits for returns the text to the composer.
 */
export function retryPendingTurn(sessionId: string): Promise<ChatStartResponse> | undefined {
  const send = getTurnIntent(sessionId).send
  if (!send?.error || (send.uncertain && !send.undelivered)) return
  const recover = !send.files && send.recover
  const scope = context
  return startTurn({ sessionId, message: send.text, request: send.request, ...(send.files ? { files: send.files } : {}), ...(recover ? { recover } : {}) }).catch((error: unknown) => {
    if (scope === context && !getTurnIntent(sessionId).send) returnToComposer(sessionId, send.text, 'return', send.attachments)
    throw error
  })
}

/** Follow a turn the server admitted for this message: from `chat.start`, or a steer it started as a turn (TAL-460). */
export function adoptTurn(sessionId: string, message: string, res: ChatStartResponse, requestId?: string, attachments: Attachment[] = []): void {
  // A silent control message is admitted without a turn (`status: suppressed`).
  if (!res.stream_id) { invalidateSession(sessionId); return }
  teardown(sessionId)
  retained.delete(sessionId)
  const owner = {}
  owners.set(sessionId, owner)
  dispatch({ type: 'start', sessionId, streamId: res.stream_id, turnId: res.turn_id ?? null, userMessageId: res.user_message_id === undefined || res.user_message_id === null ? null : String(res.user_message_id), requestId, userText: message, userAttachments: attachments, now: Date.now(), serverStartedAt: res.pending_started_at })
  open(sessionId, res.stream_id, null, owner)
  invalidateSession(sessionId, 'started')
}

/** Re-attach to a run the server reports as active (hard refresh, tab restore, sidebar switch). */
export function attachToStream(sessionId: string, streamId: string, run: Pick<Session, 'transcript_seq' | 'pending_steers' | 'pending_started_at' | 'compression_started_at' | 'run_status'> = {}): Promise<void> {
  const existing = live.get(sessionId)
  if (existing?.streamId === streamId && existing.handle.readyState() !== SSE_CLOSED) return Promise.resolve()
  const pending = attaching.get(sessionId)
  if (pending?.streamId === streamId) return pending.promise
  if (getStreamState().turns[sessionId]?.streamId !== streamId) discardSession(sessionId, true)
  else teardown(sessionId)
  retained.delete(sessionId)
  const owner = {}
  owners.set(sessionId, owner)
  const promise = (async () => {
    const st = await api.fetchStreamStatus(streamId)
    if (owners.get(sessionId) !== owner) return
    if (!st.active && !st.replay_available) {
      await settleFromServer(sessionId, streamId, owner)
      return
    }
    const replay = resumeFrom(sessionId, streamId, run.transcript_seq ?? null)
    dispatch({ type: 'attach', sessionId, streamId, now: Date.now(), replay: replay !== null, serverStartedAt: run.pending_started_at, serverCompressionStartedAt: run.compression_started_at, serverRunStatus: run.run_status })
    dispatch({ type: 'pending_steers', sessionId, streamId, steers: run.pending_steers ?? [] })
    open(sessionId, streamId, replay ?? (st.active ? 'tail' : null), owner)
  })().finally(() => {
    if (attaching.get(sessionId)?.promise === promise) attaching.delete(sessionId)
    if (owners.get(sessionId) === owner && !live.has(sessionId)) owners.delete(sessionId)
  })
  attaching.set(sessionId, { streamId, promise })
  return promise
}

/** Explicit user stop: show intent immediately, then wait for authoritative worker release. */
export function cancelTurn(sessionId: string, expectedStreamId?: string): Promise<boolean> {
  if (expectedStreamId && getStreamState().turns[sessionId]?.streamId !== expectedStreamId) return Promise.resolve(false)
  const pending = stops.get(sessionId)
  if (pending) return pending.promise
  const turn = getStreamState().turns[sessionId]
  const streamId = getTurnIntent(sessionId).stop?.streamId ?? (turn && !isTerminal(turn.status) ? turn.streamId : null)
  if (!streamId) return Promise.resolve(false)
  const scope = context
  const owner = owners.get(sessionId)
  const stop = { streamId, failed: false }
  setTurnIntent(sessionId, { ...getTurnIntent(sessionId), stop })
  const current = () => scope === context && getTurnIntent(sessionId).stop === stop
  const promise = (async () => {
    try {
      const response = await api.cancelChat(streamId)
      if (!response.ok) throw new Error(response.error ?? m.composer_stop_failed())
      if (!current() || (getStreamState().turns[sessionId] && getStreamState().turns[sessionId]?.streamId !== streamId)) return false
      // A terminal event or cancel acknowledgement is not worker-release proof.
      for (let attempt = 0; attempt < 360; attempt++) {
        if (!current()) return false
        const status = await api.fetchStreamStatus(streamId)
        if (!current() || (getStreamState().turns[sessionId] && getStreamState().turns[sessionId]?.streamId !== streamId)) return false
        if (!status.active && status.blocking_stream_id === null) {
          await settleFromServer(sessionId, streamId, owner ?? {})
          if (current()) { setTurnIntent(sessionId, { ...getTurnIntent(sessionId), stop: undefined }); invalidateSession(sessionId) }
          return true
        }
        await new Promise((resolve) => window.setTimeout(resolve, 500))
      }
      throw new Error(m.composer_stop_failed())
    } catch (error) {
      if (current()) {
        setTurnIntent(sessionId, { ...getTurnIntent(sessionId), stop: { streamId, failed: true } })
        showErrorToast(error)
      }
      return false
    } finally {
      if (scope === context && stops.get(sessionId)?.owner === stop) {
        stops.delete(sessionId)
        if (getStreamState().turns[sessionId] && getStreamState().turns[sessionId]?.streamId !== streamId && getTurnIntent(sessionId).stop?.streamId === streamId) setTurnIntent(sessionId, { ...getTurnIntent(sessionId), stop: undefined })
      }
    }
  })()
  stops.set(sessionId, { owner: stop, promise })
  return promise
}

function suspend(sessionId: string): void {
  owners.delete(sessionId)
  attaching.delete(sessionId)
  closeLive(sessionId)
}

/** Passive navigation closes transport and invalidates pending work while retaining display and cursor together. */
export function teardown(sessionId: string): void {
  suspend(sessionId)
  retained.delete(sessionId)
  const turn = getStreamState().turns[sessionId]
  if (turn && !isTerminal(turn.status)) retained.set(sessionId, JSON.stringify(turn).length)
  else dispatch({ type: 'teardown', sessionId })
  let size = [...retained.values()].reduce((sum, n) => sum + n, 0)
  for (const [sid, bytes] of retained) {
    if (retained.size <= MAX_RETAINED_TURNS && size <= MAX_RETAINED_SIZE) break
    retained.delete(sid)
    dispatch({ type: 'teardown', sessionId: sid })
    size -= bytes
  }
}

/** Destructive lifecycle exit: a deleted session, which takes its intents with it, or an authoritative run replacement. */
export function discardSession(sessionId: string, preserveIntent = false): void {
  if (!preserveIntent) { starts.delete(sessionId); stops.delete(sessionId); setTurnIntent(sessionId, {}); removePersistedByPrefix(keptSendKey(sessionId, '')) }
  suspend(sessionId)
  retained.delete(sessionId)
  dispatch({ type: 'teardown', sessionId })
}

export function teardownAll(): void {
  context = {}
  for (const listener of contextListeners) listener()
  starts.clear()
  stops.clear()
  clearTurnIntents()
  queuing.clear()
  endFirstSend()
  resetComposerReturns()
  resetStagedFiles()
  for (const sid of new Set([...owners.keys(), ...live.keys(), ...Object.keys(getStreamState().turns)])) discardSession(sid, true)
}

/** Apply a fresh detail only to the run that existed when its request began. */
export function reconcileSession(sessionId: string, session: Session, expectedStreamId: string | undefined): void {
  const turn = getStreamState().turns[sessionId]
  if (turn && !isTerminal(turn.status) && turn.streamId === expectedStreamId && session.active_stream_id !== turn.streamId) discardSession(sessionId, true)
}

export function hasLiveConnection(sessionId: string): boolean {
  const entry = live.get(sessionId)
  return !!entry && entry.handle.readyState() !== SSE_CLOSED
}

export function resetConnectionsForTests(): void {
  teardownAll()
  queryClient = null
  delete hooks.onCompressed
  person = null
}
