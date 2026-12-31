/**
 * TAL-3609: a chat's queued messages. They live in its session record, so the step that admits a message's turn also takes
 * it out of the queue; `MessageQueues` changes them for every client and sends the next one when a turn settles.
 * Detached cross-chat runs are `PromptQueues`, a different feature with its own documents.
 */
import { isDeepStrictEqual } from 'node:util'
import type { MessageQueueAddRequest, MessageQueueEditRequest, MessageQueueMoveRequest, MessageQueueRemoveRequest, MessageQueueResponse } from '@maudecode/talaria-web-contracts'
import { personIsolationActive } from '../auth/person.js'
import type { AppDeps } from '../http/context.js'
import { inOrder } from '../util.js'
import { startSessionChat } from './admission.js'
import { HttpFailure } from './service.js'
import { admittedStart, messageQueue, messageQueueView, removedMessage, setMessageQueue, type Session, type StoredQueuedMessage } from './session.js'
import type { DocumentBackend } from './storage/backend.js'
import { updateDocument } from './storage/document.js'
import { SessionNotFound } from './store.js'

/** One marker per chat with messages waiting, so a restarted server finds them without reading every chat. */
const MARKERS = 'message-queues'
/** What one chat's waiting messages may add to its record, as stored; every save of the chat writes them. */
const MAX_QUEUE_SIZE = 1_048_576
/** A server closing down waits this long for a send under way; one still being prepared is refused by then and stays queued. */
const CLOSE_WAIT_MS = 1_000

export class MessageQueues {
  private readonly drains = new Map<string, Promise<void>>()
  private stopped = false
  constructor(private readonly documents: DocumentBackend, private readonly deps: () => AppDeps) {}

  async read(sid: string): Promise<MessageQueueResponse> {
    // An owner chat has no record here; its messages wait in the owner's own queue.
    const s = await this.deps().sessionStore.get(sid, { metadataOnly: true }).catch(() => null)
    return this.response(sid, s)
  }

  /** `serverOwner`: whether the sender manages this server, for the workspace the message's turn may use. */
  async add(input: MessageQueueAddRequest, serverOwner: boolean): Promise<MessageQueueResponse> {
    const deps = this.deps()
    const { session_id: sid, request_id, connect_card = false, skill_secret = false, interrupt = false } = input
    const text = input.text.trim()
    const attachments = input.attachments ?? []
    if (!text && !attachments.some((file) => file.path)) throw new HttpFailure(400, 'message is required')
    if (await deps.sessions.owner?.isOwned(sid)) {
      await startSessionChat(deps, { session_id: sid, message: text, attachments, request_id, connect_card, skill_secret }, {}, undefined, undefined, serverOwner)
      return this.response(sid, null)
    }
    const entry: StoredQueuedMessage = { id: request_id, request_id, text, attachments, interrupt, connect_card, skill_secret, ...this.sender(serverOwner) }
    const s = await deps.sessions.changeMessageQueue(sid, (s) => {
      const { entries } = messageQueue(s)
      // The same message again: waiting, already sent, or removed.
      if (admittedStart(s, request_id) || removedMessage(s, entry.id) || entries.some((e) => e.id === entry.id)) return
      const at = interrupt ? entries.findIndex((e) => !e.interrupt) : -1
      setMessageQueue(s, fitting(entries.toSpliced(at < 0 ? entries.length : at, 0, entry)))
    }, () => updateDocument(this.documents, MARKERS, sid, () => ({ value: {}, result: undefined })))
    void this.drain(sid, false)
    return this.publish(s)
  }

  /** The words are the editor's, so the message runs as them, unless they manage this server: an edit never adds rights. */
  async edit({ session_id: sid, id, text }: MessageQueueEditRequest, serverOwner: boolean): Promise<MessageQueueResponse> {
    const next = text.trim()
    const editor = serverOwner ? {} : this.sender(false)
    return this.change(sid, id, (entries, entry) => {
      if (!next && !entry.attachments.length) throw new HttpFailure(400, 'message is required')
      return fitting(entries.map((e) => (e === entry ? { ...e, text: next, ...editor } : e)))
    })
  }

  async move({ session_id: sid, id, before_id }: MessageQueueMoveRequest): Promise<MessageQueueResponse> {
    return this.change(sid, id, (entries, entry) => {
      const rest = entries.filter((e) => e !== entry)
      const at = before_id === null ? rest.length : rest.findIndex((e) => e.id === before_id)
      if (at < 0) throw taken()
      return rest.toSpliced(at, 0, entry)
    })
  }

  /** Removing a message that is no longer there succeeds, unless it was sent. */
  async remove({ session_id: sid, id }: MessageQueueRemoveRequest): Promise<MessageQueueResponse> {
    const deps = this.deps()
    let removed: StoredQueuedMessage | undefined
    const s = await deps.sessions.changeMessageQueue(sid, (s) => {
      const { entries } = messageQueue(s)
      removed = entries.find((e) => e.id === id)
      if (removed) setMessageQueue(s, entries.filter((e) => e !== removed), null, id)
      else if (admittedStart(s, id)) throw taken()
    })
    const tokens = removed?.attachments.flatMap((file) => file.rollback_token ?? []) ?? []
    if (tokens.length) await deps.uploads.rollback(sid, tokens).catch((error: unknown) => { deps.log(`[webui] files of a removed message in ${sid} not deleted: ${(error as Error).message}`) })
    void this.drain(sid, false)
    return this.publish(s)
  }

  /** Answers once the message is sent or refused again. */
  async retry(sid: string): Promise<MessageQueueResponse> {
    await this.drain(sid)
    return this.read(sid)
  }

  private async change(sid: string, id: string, change: (entries: StoredQueuedMessage[], entry: StoredQueuedMessage) => StoredQueuedMessage[]): Promise<MessageQueueResponse> {
    const s = await this.deps().sessions.changeMessageQueue(sid, (s) => {
      const { entries } = messageQueue(s)
      const entry = entries.find((e) => e.id === id)
      if (!entry) throw taken()
      setMessageQueue(s, change(entries, entry))
    })
    void this.drain(sid, false)
    return this.publish(s)
  }

  /** Who this request's message runs as. */
  private sender(serverOwner: boolean): Pick<StoredQueuedMessage, 'server_owner' | 'person' | 'notification_owner'> {
    const request = this.deps().requestScope.getStore()
    return { server_owner: serverOwner, person: request?.personAccess ?? null, notification_owner: request?.notificationOwner ?? null }
  }

  private response(sid: string, s: Session | null): MessageQueueResponse {
    return { session_id: sid, queue: (s && messageQueueView(s)) ?? { revision: 0, entries: [], refused: null } }
  }

  /** Tells every viewer of the chat about its queue, and answers with it. */
  private publish(s: Session): MessageQueueResponse {
    const response = this.response(s.session_id, s)
    this.deps().channels.emit(s.session_id, 'message_queue', response, s.profile ?? 'default')
    return response
  }

  // ── sending ──────────────────────────────────────────────────────────────

  /** Sends what earlier servers left waiting. An interrupted turn's continuation goes first. */
  async start(): Promise<void> {
    for (const { key } of await this.documents.list(MARKERS)) await this.drain(key)
  }

  /**
   * Sends the chat's next message if no turn runs, and resolves once that turn is admitted or refused; it never rejects.
   * `retry` false leaves a refused message waiting: only a settled turn, a restart or the user tries it again.
   */
  drain(sid: string, retry = true): Promise<void> {
    return inOrder(this.drains, sid, () => this.sendNext(sid, retry)).catch((error: unknown) => {
      this.deps().log(`[webui] WARNING: queued messages of ${sid} not sent: ${(error as Error).message}`)
    })
  }

  private async sendNext(sid: string, retry: boolean): Promise<void> {
    const deps = this.deps()
    // A server shutting down keeps the queue for the next one.
    const closing = (): boolean => this.stopped || deps.turns.draining
    while (!closing()) {
      let s: Session
      try { s = await deps.sessionStore.get(sid) } catch (error) {
        if (error instanceof SessionNotFound) await this.documents.delete(MARKERS, sid)
        return
      }
      if (!messageQueueView(s)) return
      const { entries: [next], refused } = messageQueue(s)
      // The running turn sends it when it settles, and may still give back the message it took.
      if ((refused && !retry) || deps.registry.activeRunStreamForSession(sid)) return
      if (!next) { await this.unmark(sid); return }
      const target = { profile: s.profile ?? 'default', project_id: s.project_id }
      try {
        const started = await this.startTurn(s, next)
        // A control message starts no turn, and leaves the queue all the same.
        if (!started.stream_id && started.status !== 'settled') await this.edited(sid, next, (entries) => entries.slice(1), null)
        this.publish(await deps.sessionStore.get(sid))
      } catch (error) {
        if ((error instanceof HttpFailure && error.extra.active_stream_id) || closing()) return
        const now = await deps.sessionStore.get(sid)
        // It changed after it was read, so what it is now goes.
        if (target.profile !== (now.profile ?? 'default') || target.project_id !== now.project_id) continue
        deps.log(`[webui] queued message of ${sid} not sent: ${(error as Error).message}`)
        const reason = error instanceof HttpFailure ? error.message : 'The message could not be sent.'
        if (await this.edited(sid, next, (entries) => entries, reason)) { this.publish(await deps.sessionStore.get(sid)); return }
      }
    }
  }

  /** The turn `requestId` started was withdrawn: records why on the message it came from. A turn sent another way says nothing about the next message. */
  async refuse(sid: string, requestId: string | undefined, reason: string): Promise<void> {
    const s = await this.deps().sessionStore.get(sid).catch(() => null)
    const next = s && messageQueue(s).entries[0]
    if (next?.request_id !== requestId) return this.drain(sid)
    if (next && await this.edited(sid, next, (entries) => entries, reason)) this.publish(await this.deps().sessionStore.get(sid))
  }

  /** Changes the queue while `next` is still its next message, unchanged; false when it is not. */
  private edited(sid: string, next: StoredQueuedMessage, change: (entries: StoredQueuedMessage[]) => StoredQueuedMessage[], refusal: string | null): Promise<boolean> {
    const { sessionStore } = this.deps()
    return sessionStore.withLock(sid, async () => {
      const s = await sessionStore.get(sid)
      const { entries } = messageQueue(s)
      if (!isDeepStrictEqual(entries[0], next)) return false
      setMessageQueue(s, change(entries), refusal === null ? null : { entry_id: next.id, reason: refusal })
      // Unsaved, it still shows to this server's viewers; the next save of the chat writes it.
      await sessionStore.save(s, { touchUpdatedAt: false }).catch((error: unknown) => { this.deps().log(`[webui] WARNING: queue of ${sid} not saved: ${(error as Error).message}`) })
      return true
    })
  }

  /** Starts `next` as the person who queued it, on the chat's own model and workspace. */
  private async startTurn(s: Session, next: StoredQueuedMessage): Promise<Record<string, unknown>> {
    const deps = this.deps()
    const profile = s.profile ?? 'default'
    // TAL-48: a message queued before person isolation was on reaches no person's chat.
    const personAccess = await personIsolationActive(deps.config.env, deps.auth) ? next.person ?? { personId: null, serverOwner: false } : undefined
    return deps.requestScope.run({ requestProfile: profile, ...(next.notification_owner ? { notificationOwner: next.notification_owner } : {}), ...(personAccess ? { personAccess } : {}) }, async () => {
      const lease = await deps.profiles.beginWrite(deps.isRootProfile(profile) ? 'default' : profile)
      if (typeof lease !== 'function') throw new HttpFailure(409, `Profile '${profile}' is unavailable`)
      try {
        return await startSessionChat(deps, {
          session_id: s.session_id, message: next.text, attachments: next.attachments, request_id: next.request_id, connect_card: next.connect_card, skill_secret: next.skill_secret,
        }, {}, undefined, {
          profile, project_id: s.project_id, backend: 'direct', authority_epoch: null, archived: s.archived,
          check: (target) => { if (!isDeepStrictEqual(messageQueue(target).entries[0], next)) throw taken() },
        }, next.server_owner)
      } finally { lease() }
    })
  }

  /** Under the chat's lock, so a message added meanwhile keeps its marker. */
  private async unmark(sid: string): Promise<void> {
    const { sessionStore } = this.deps()
    await sessionStore.withLock(sid, async () => {
      if (!messageQueue(await sessionStore.get(sid)).entries.length) await this.documents.delete(MARKERS, sid)
    })
  }

  /** Resolves once no send is under way. */
  async settled(): Promise<void> { while (this.drains.size) await Promise.all(this.drains.values()) }
  async close(): Promise<void> {
    this.stopped = true
    let timer: NodeJS.Timeout | undefined
    await Promise.race([this.settled(), new Promise<void>((resolve) => { timer = setTimeout(resolve, CLOSE_WAIT_MS) })])
    clearTimeout(timer)
  }
}

const fitting = (entries: StoredQueuedMessage[]): StoredQueuedMessage[] => {
  if (JSON.stringify(entries).length > MAX_QUEUE_SIZE) throw new HttpFailure(413, 'Too much is queued in this chat. Wait for a message to be sent, or remove one.', { code: 'message_queue_full' })
  return entries
}

const taken = (): HttpFailure => new HttpFailure(409, 'This message was already sent or removed', { code: 'queued_message_taken' })
