import { useEffect } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { MessageQueue, QueuedMessage, Session } from '@maudecode/talaria-web-contracts'
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { readPersistedJson, removePersisted } from '../../lib/persisted'
import { randomUuid } from '../../lib/randomHex'
import { LegacyQueueSchema } from '../../schemas/persisted'
import { getStreamContext, keepQueuedSend, keptQueuedSends, outcomeUnknown, reconnectDelay, useStreamContext } from '../../stream/connection'
import { showErrorToast } from '../toast/errorToast'
import { composerMounted, returnToComposer } from './composerReturn'

/** What a queue row shows. */
export type QueueRow = Pick<QueuedMessage, 'id' | 'text' | 'attachments'>
/** One user change to a list of queue rows; `before_id` null moves the row to the end. */
export type QueueChange = { kind: 'edit'; id: string; text: string } | { kind: 'move'; id: string; before_id: string | null } | { kind: 'remove'; id: string }

/** `rows` after `change`; a row that is gone changes nothing. */
export function changeQueue<R extends QueueRow>(rows: readonly R[], change: QueueChange): R[] {
  const row = rows.find((r) => r.id === change.id)
  if (!row) return [...rows]
  if (change.kind === 'edit') return rows.map((r) => (r === row ? { ...r, text: change.text } : r))
  const rest = rows.filter((r) => r !== row)
  if (change.kind === 'remove') return rest
  const at = change.before_id === null ? rest.length : rest.findIndex((r) => r.id === change.before_id)
  return at < 0 ? [...rows] : rest.toSpliced(at, 0, row)
}

type QueueWrite = { kind: 'add'; entry: QueuedMessage } | QueueChange
/** A chat's queue as the server last told it, and this tab's changes the server has not answered yet. */
interface ChatQueue { server: MessageQueue | null; writes: readonly QueueWrite[] }
const none: ChatQueue = { server: null, writes: [] }
const noEntries: QueuedMessage[] = []

/** An interrupt goes after the interrupts already waiting, as the server places it. */
const shown = (entries: QueuedMessage[], write: QueueWrite): QueuedMessage[] => {
  if (write.kind !== 'add') return changeQueue(entries, write)
  if (entries.some((e) => e.id === write.entry.id)) return entries
  const at = write.entry.interrupt ? entries.findIndex((e) => !e.interrupt) : -1
  return entries.toSpliced(at < 0 ? entries.length : at, 0, write.entry)
}
const newer = (a: MessageQueue | null | undefined, b: MessageQueue | null): MessageQueue | null => (a && (!b || a.revision >= b.revision) ? a : b)

const update = (qc: QueryClient, sid: string, change: (queue: ChatQueue) => ChatQueue): void => {
  qc.setQueryDefaults(keys.messageQueue(sid), { gcTime: Infinity, structuralSharing: false })
  qc.setQueryData(keys.messageQueue(sid), (queue: ChatQueue = none) => change(queue))
}
/** The chat's queue as the server just told it. A copy older than the one already known changes nothing. */
export function receiveQueue(qc: QueryClient, sid: string, queue: MessageQueue): void {
  update(qc, sid, (known) => ({ ...known, server: newer(queue, known.server) }))
}

/** What this browser last heard the server holds, from the chat's read or its queue. */
const heldQueue = (qc: QueryClient, sid: string): MessageQueue | null =>
  newer(qc.getQueryData<{ session: Session }>(keys.sessions.detail(sid))?.session.message_queue, qc.getQueryData<ChatQueue>(keys.messageQueue(sid))?.server ?? null)

const post = (session_id: string, write: QueueWrite) => {
  switch (write.kind) {
    case 'add': return api.queueMessage({ session_id, request_id: write.entry.request_id, text: write.entry.text, attachments: write.entry.attachments, interrupt: write.entry.interrupt })
    case 'edit': return api.editQueuedMessage({ session_id, id: write.id, text: write.text })
    case 'move': return api.moveQueuedMessage({ session_id, id: write.id, before_id: write.before_id })
    case 'remove': return api.removeQueuedMessage({ session_id, id: write.id })
  }
}

/**
 * Changes a chat's queue: the change shows at once, and the server's answer replaces it. One chat's changes reach the
 * server in order. A change whose answer was lost is sent again. An edit or a move is asked about first: it goes again
 * only when the queue has not changed since, and is undone when the queue changed without it, so another client's newer
 * change stays. Resolves with whether the server took it; a refused change is undone, and a refused message returns to
 * the composer, or waits for the chat's next opening when no composer shows it.
 */
export async function writeQueue(qc: QueryClient, sid: string, write: QueueWrite): Promise<boolean> {
  const scope = getStreamContext()
  const current = () => scope === getStreamContext()
  const added = write.kind === 'add' ? write.entry : null
  // Until the server answers, a reload adds the message again.
  const answered = added && keepQueuedSend(sid, added)
  update(qc, sid, (queue) => ({ ...queue, writes: [...queue.writes, write] }))
  const settle = (server: MessageQueue | null) => { update(qc, sid, (queue) => ({ server: newer(server, queue.server), writes: queue.writes.filter((w) => w !== write) })) }
  const touched = (entries: QueuedMessage[]) => (write.kind === 'edit' ? entries.find((e) => e.id === write.id)?.text : entries.map((e) => e.id).join())
  let first: { before: MessageQueue | null; lost?: unknown } | undefined
  let overtaken = false
  const send = async () => {
    if (first && (write.kind === 'edit' || write.kind === 'move')) {
      const read = await api.fetchMessageQueue(sid)
      if (read.queue.revision !== first.before?.revision) {
        if (touched(read.queue.entries) === touched(shown(first.before?.entries ?? noEntries, write))) return read
        overtaken = true
        throw first.lost
      }
    }
    first ??= { before: heldQueue(qc, sid) }
    try { return await post(sid, write) } catch (error) { first.lost = error; throw error }
  }
  try {
    const { queue } = await qc.getMutationCache().build(qc, {
      mutationFn: send, scope: { id: `message-queue:${sid}` }, networkMode: 'always',
      retry: (_count: number, error: unknown) => current() && !overtaken && outcomeUnknown(error), retryDelay: (attempt: number) => reconnectDelay(attempt),
    }).execute(undefined)
    if (!current()) { settle(null); return false }
    answered?.()
    // Already sent, or waiting in the Agent that owns the chat: the chat's next read shows it.
    if (added && !queue.entries.some((e) => e.id === added.id)) await qc.invalidateQueries({ queryKey: keys.sessions.detail(sid), exact: true }).catch(() => undefined)
    if (current()) settle(queue)
    return true
  } catch (error) {
    settle(null)
    if (!current()) return false
    const composer = composerMounted(sid)
    answered?.(!composer)
    if (added && composer) returnToComposer(sid, added.text, 'return', added.attachments)
    showErrorToast(error)
    void api.fetchMessageQueue(sid).then(({ queue }) => { if (current()) receiveQueue(qc, sid, queue) }).catch(() => undefined)
    return false
  }
}

/** Web 1.27 and older kept the queue in this browser: its messages move to the server, once. */
function moveLegacyQueue(qc: QueryClient, sid: string, legacyId: string): void {
  const key = `hermes-queue:${legacyId}`
  const legacy = readPersistedJson(key, LegacyQueueSchema)
  if (!legacy) return
  removePersisted(key)
  for (const { text, attachments, interrupt = false, request } of legacy) {
    const request_id = request.request_id ?? randomUuid()
    void writeQueue(qc, sid, { kind: 'add', entry: { id: request_id, request_id, text, attachments, interrupt } })
  }
}

/** Keep native local state on the server's complete owner identity; wait for identity before loading it. */
export function composerStateId(session: Pick<Session, 'session_id' | 'composer_state_key' | 'owner_attachment'> | null): string | null {
  return session?.composer_state_key ?? (session && !session.owner_attachment ? session.session_id : null)
}

/** The chat's messages waiting on the server, with this tab's own changes shown, and why the first one could not be sent. */
export function useMessageQueue(session: Pick<Session, 'session_id' | 'composer_state_key' | 'owner_attachment' | 'message_queue'> | null): { queued: QueuedMessage[]; refused: string | null } {
  const qc = useQueryClient()
  const sid = session?.session_id ?? ''
  const { data } = useQuery({ queryKey: keys.messageQueue(sid), queryFn: () => none, initialData: none, enabled: false, gcTime: Infinity, structuralSharing: false })
  const legacyId = composerStateId(session)
  const context = useStreamContext()
  useEffect(() => {
    if (!sid || !legacyId) return
    for (const entry of keptQueuedSends(sid)) void writeQueue(qc, sid, { kind: 'add', entry })
    moveLegacyQueue(qc, sid, legacyId)
  }, [qc, sid, legacyId, context])
  const server = newer(session?.message_queue, data.server)
  const queued = data.writes.reduce(shown, server?.entries ?? noEntries)
  return { queued, refused: server?.refused && server.refused.entry_id === queued[0]?.id ? server.refused.reason : null }
}
