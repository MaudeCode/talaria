import { createHash } from 'node:crypto'
import { markedStateDbGeneration } from './state-db-identity.js'
import { inOrder, isDict, str } from '../util.js'
import { sanitizeSessionRow } from './list.js'
import { ensureMessageIds } from './transcript-row.js'
import { nameSceneRecords } from './anchor.js'
import type { DraftStore } from './drafts.js'
import type { SessionEventBus } from './events.js'
import { withBackgroundDisplayKinds } from './background-updates.js'
import { withTalariaActivities } from './talaria-activities.js'
import { anchorSceneIndexFromRecords, collapseAdjacentDuplicatePartials, isSafeSessionId, Session, VIEWED_POSITIONS_KEY, type SessionDefaults, type SessionInit, type Message } from './session.js'
import { RevisionConflict, type StorageBackend, type StorageIssue, type StoredSession, type SessionChange, type MessageMatch } from './storage/backend.js'
import { sessionSearchEntry, sessionSearchMatches, sessionSearchMessageText } from './storage/search-text.js'
import type { PersonAccess } from '../auth/person.js'
import { readDocument, updateDocument } from './storage/document.js'
export class SessionNotFound extends Error {
  constructor(readonly sid: string) {
    super(`Session not found: ${sid}`)
    this.name = 'SessionNotFound'
  }
}

/**
 * TAL-3595: gives a document saved before rows had ids (last written by v1.27.0) its `message_id`s; returns whether it
 * needed any. They derive from the stored revision and position, so a load that could not save them and the next one
 * agree. A last-viewed position recorded under that release's row key (the row's `id`, else its position and role)
 * follows its row.
 */
function migrateMessageIds(session: Session, revision: string | null): boolean {
  const oldKeys = session.messages.map((m, index) => str(m.message_id ?? m.id) || `${String(index)}-${str(m.role)}`)
  const mint = (index: number): string => `stored:${createHash('sha256').update(JSON.stringify([session.session_id, revision, index])).digest('hex').slice(0, 32)}`
  if (!ensureMessageIds(session.messages, { mint })) return false
  const positions = session.extra[VIEWED_POSITIONS_KEY]
  for (const viewed of isDict(positions) ? Object.values(positions) : []) {
    if (!isDict(viewed)) continue
    const at = oldKeys.findLastIndex((key, index) => key === viewed.message_id && session.messages[index]!.timestamp === viewed.timestamp)
    if (at >= 0) viewed.message_id = session.messages[at]!.message_id
  }
  return true
}

export interface SessionStoreDeps {
  storage: StorageBackend
  drafts: DraftStore
  events: SessionEventBus
  /** Defaults for a brand-new session (last workspace of the profile, effective default model). */
  defaults: (profile: string | null) => SessionDefaults | Promise<SessionDefaults>
  /** TAL-1647: the profile's reasoning effort a new chat keeps as its own; `null` when unreadable (the chat inherits). */
  reasoningDefault?: (profile: string | null) => Promise<string | null>
  activeStreamIds: () => Set<string>
  now: () => number
  log: (line: string) => void
  cacheMax: () => number
  /** TAL-372: a deleted session's other in-memory state goes with it. */
  onDeleted?: (sid: string) => void | Promise<void>
  /** TAL-48: the current request's session authority; absent or undefined while person isolation is off. */
  personAccess?: () => PersonAccess | undefined
}


/** The fields of a session that decide who may reach it, read as `Session` reads them from its document. */
export interface SessionOwnership { profile: string | null; owner_person_id: string | null }

/** Puts a settled turn on the chat's current record; false when the turn no longer owns it. The save can need it twice. */
export type ApplySettlement = (session: Session) => boolean
interface UnsavedSettlement { session: Session; apply: ApplySettlement; onSaved?: (() => void) | undefined; saving?: Promise<void> | undefined; refused?: boolean }

const UNSAVED_SHELL_GRACE_S = 1800
export class SessionStore {
  readonly sessions = new Map<string, Session>()
  private readonly locks = new Map<string, Promise<void>>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly resolutions = new Map<string, Promise<void>>()
  // ponytail: one counter per id deleted in this process, never pruned.
  private readonly deletions = new Map<string, number>()
  private readonly persistedMessages = new WeakMap<Session, { rows: Message[] } | { serialized: string[] }>()
  /** Sessions with a change no save has written, each with a token for its newest save: an older one does not clear it. */
  private readonly dirty = new WeakMap<Session, object>()
  private indexWriter: Promise<void> = Promise.resolve()
  /** TAL-3600: settled turns the store has not taken yet, by session. */
  private readonly unsaved = new Map<string, UnsavedSettlement>()
  private readonly indexPending = new Map<string, Record<string, unknown>>()
  private indexFlush: Promise<void> | null = null
  private indexFailure: Error | null = null
  constructor(readonly deps: SessionStoreDeps) {}
  /** The storage adapter: existence, revisions, message ranges, the index probe, ids and deletion tombstones. */
  get backend() { return this.deps.storage.sessions }
  /** Readers retry rows a failed batch left queued; a still-failing index reads as unreadable, never as current. */
  async index() {
    await this.queueIndexUpdate([])
    // The joined flush may itself have failed; retry what it left queued once.
    if (this.indexPending.size) await this.queueIndexUpdate([])
    if (this.indexFailure && this.indexPending.size) throw this.indexFailure
    return this.backend.index()
  }
  private async waitForIndexWrites(): Promise<void> {
    await this.indexFlush
    await this.indexWriter
  }
  async diagnose(): Promise<StorageIssue[]> {
    // Observe completed publication without retrying failed writes or repairing the raw index.
    await this.waitForIndexWrites()
    return this.backend.diagnose()
  }
  async repair(issue: StorageIssue): Promise<boolean> {
    const repaired = await this.backend.repair(issue)
    if (repaired) this.sessions.delete(issue.session_id)
    return repaired
  }
  async close(): Promise<void> {
    try {
      await Promise.allSettled([...this.unsaved.keys()].map((sid) => this.saveSettlement(sid)))
      await Promise.allSettled(this.resolutions.values())
      await Promise.allSettled(this.writes.values())
      await this.waitForIndexWrites()
    } finally { await this.deps.storage.close() }
  }
  // ── locks ────────────────────────────────────────────────────────────────

  /** Serialize one session's read-modify-write sequences (Python `_get_session_agent_lock`). */
  async withLock<T>(sid: string, fn: () => Promise<T> | T, opts: { timeoutMs?: number } = {}): Promise<T> {
    const previous = this.locks.get(sid) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const chained = previous.then(() => current)
    this.locks.set(sid, chained)
    // A caller that gave up stays in the chain until the holder ends, so later callers still wait for that holder.
    void chained.then(() => { if (this.locks.get(sid) === chained) this.locks.delete(sid) })
    if (opts.timeoutMs !== undefined) {
      let timer: NodeJS.Timeout | undefined
      const timedOut = new Promise<boolean>((resolve) => { timer = setTimeout(() => { resolve(false) }, opts.timeoutMs) })
      const acquired = await Promise.race([previous.then(() => true), timedOut])
      clearTimeout(timer)
      if (!acquired) {
        release()
        throw new SessionBusy(sid)
      }
    } else {
      await previous
    }
    try {
      return await fn()
    } finally {
      release()
    }
  }

  // ── turn settlement ──────────────────────────────────────────────────────

  /**
   * TAL-3600: `apply` settles a turn on the chat's current record under its lock. Returns that record, or null when the
   * chat is gone or `apply` refused it. A save the store refuses fails nothing: the settled record stays resident, is
   * never evicted, and is saved by the chat's next read or write. `onSaved` runs once it is durable.
   */
  settle(session: Session, apply: ApplySettlement, opts: { touchUpdatedAt?: boolean; onSaved?: () => void } = {}): Promise<Session | null> {
    const sid = session.session_id
    return this.withLock(sid, async () => {
      let current = session
      // A record the store cannot read now is the turn's own.
      try { current = await this.get(sid) } catch (error) { if (error instanceof SessionNotFound) return null }
      if (!apply(current)) return null
      const held: UnsavedSettlement = { session: current, apply, onSaved: opts.onSaved }
      this.unsaved.set(sid, held)
      await this.saveSettlement(sid, opts)
      return held.refused || !this.sessions.has(sid) ? null : held.session
    })
  }

  hasUnsavedSettlement(sid: string): boolean { return this.unsaved.has(sid) }

  /** Saves `sid`'s unsaved settlement, if any. Never rejects. */
  private saveSettlement(sid: string, opts: { touchUpdatedAt?: boolean } = { touchUpdatedAt: false }): Promise<void> {
    const held = this.unsaved.get(sid)
    if (!held) return Promise.resolve()
    return held.saving ??= this.trySettlement(sid, held, opts).finally(() => { held.saving = undefined })
  }

  private async trySettlement(sid: string, held: UnsavedSettlement, opts: { touchUpdatedAt?: boolean }): Promise<void> {
    for (let retried = false; ; retried = true) {
      let failure: unknown
      try { await this.save(held.session, opts); return } catch (error) { failure = error }
      // A delete, or another record's settlement, took its place meanwhile.
      if (this.unsaved.get(sid) !== held) return
      if (failure instanceof RevisionConflict && !retried) {
        // The failed save left the other writer's record resident, or none when the chat is deleted or could not be read.
        const fresh = this.sessions.get(sid)
        if (fresh ? !held.apply(fresh) : !await this.backend.exists(sid).catch(() => true)) { held.refused = true; this.unsaved.delete(sid); return }
        if (fresh) { held.session = fresh; continue }
      }
      this.sessions.set(sid, held.session)
      this.deps.log(`[webui] WARNING: settled turn of ${sid} is not saved yet: ${(failure as Error).message}`)
      return
    }
  }

  // ── creation / resolution ────────────────────────────────────────────────

  /** TAL-48: the request's session authority (undefined: isolation off, or no request in scope). */
  personAccess(): PersonAccess | undefined {
    return this.deps.personAccess?.()
  }

  /** The owner every session a request creates is bound to: the request's person, never a client-supplied value. */
  newSessionOwner(): string | null {
    return this.personAccess()?.personId ?? null
  }

  private foreignOwnerTable: Promise<Map<string, string>> | null = null

  /** TAL-48: the person who created each session the Agent owner holds (a diagnostic chat has no Web document). */
  foreignOwners(): Promise<Map<string, string>> {
    this.foreignOwnerTable ??= readDocument(this.deps.storage.documents, 'session-owners', 'owners', { replaceInvalid: true })
      .then((record) => new Map(Object.entries(isDict(record?.value) ? record.value : {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '')))
      // An unreadable table reads as no owners, which only server owners can see past; the next read retries.
      .catch(() => { this.foreignOwnerTable = null; return new Map<string, string>() })
    return this.foreignOwnerTable
  }

  /**
   * Records `owner` for an Agent-owned session this request created or retried; durable before the session is exposed.
   * False when the session already belongs to someone else: ownership is never reassigned.
   */
  async recordForeignOwner(sid: string, owner: string | null): Promise<boolean> {
    if (!owner) return !(await this.foreignOwners()).has(sid)
    const recorded = await updateDocument(this.deps.storage.documents, 'session-owners', 'owners', (raw) => {
      const table = isDict(raw) ? raw : {}
      const existing = table[sid]
      if (typeof existing === 'string' && existing) return { value: table, result: existing === owner, skip: true }
      return { value: { ...table, [sid]: owner }, result: true }
    }, { replaceInvalid: true })
    if (recorded) (await this.foreignOwners()).set(sid, owner)
    return recorded
  }

  private async construct(init: SessionInit, profile: string | null): Promise<Session> {
    const session = new Session(init, (await this.deps.defaults(profile)))
    // New-session defaults must not replace the title supplied by the read projection.
    if (typeof init.title === 'string') session.title = init.title
    return session
  }

  /** In-memory only until the first message is persisted (Python `new_session`). */
  async newSession(opts: { sessionId?: string; workspace?: string | null; model?: string | null; modelProvider?: string | null; profile?: string | null; projectId?: string | null; worktree?: { path: string; branch: string; repo_root: string; created_at: number } | null; enabledToolsets?: string[] | null; reasoningEffort?: string | null; serviceTier?: Session['service_tier'] } = {}): Promise<Session> {
    const profile = opts.profile ?? null
    const defaults = (await this.deps.defaults(profile))
    const wt = opts.worktree ?? null
    const s = new Session(
      {
        ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
        workspace: (wt ? wt.path : opts.workspace) || defaults.workspace,
        model: opts.model ?? defaults.model,
        model_provider: opts.model ? opts.modelProvider ?? null : opts.modelProvider ?? defaults.modelProvider ?? null,
        profile,
        project_id: opts.projectId ?? null,
        personality: null,
        reasoning_effort: opts.reasoningEffort !== undefined ? opts.reasoningEffort : (await this.deps.reasoningDefault?.(profile)) ?? null,
        service_tier: opts.serviceTier ?? null,
        worktree_path: wt?.path ?? null,
        worktree_branch: wt?.branch ?? null,
        worktree_repo_root: wt?.repo_root ?? null,
        worktree_created_at: wt?.created_at ?? null,
        enabled_toolsets: opts.enabledToolsets ?? null,
        owner_person_id: this.newSessionOwner(),
      },
      defaults,
    )
    await this.backend.tombstones.remove(s.session_id)
    await this.touch(s)
    if (wt) (await this.save(s))
    return s
  }

  /** Insert or refresh a session in the LRU and evict over the cap. */
  async touch(session: Session): Promise<void> {
    this.sessions.delete(session.session_id)
    this.sessions.set(session.session_id, session)
    await this.evictOverCap()
  }

  async load(sid: string, opts: { drafts?: boolean; saveRepairs?: boolean } = {}): Promise<Session | null> {
    if (!isSafeSessionId(sid)) return null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const stored = await this.backend.readDocument(sid)
      if (!stored) return null
      const data = sanitizeSessionRow(stored.doc, this, sid)
      if (data?.session_id !== sid) return null
      const messages = stored.messages
      if (stored.revision === null || stored.revision !== await this.backend.revision(sid)) continue
      const [rows, collapsed] = collapseAdjacentDuplicatePartials(messages)
      // Keep the parsed baseline independent of in-place edits to the resident session.
      data.messages = structuredClone(rows)
      const session = (await this.construct(data, (data.profile as string | null | undefined) ?? null))
      session.sidecarLoadedSignature = stored.revision
      this.persistedMessages.set(session, { rows: messages })
      const migrated = migrateMessageIds(session, stored.revision)
      const named = nameSceneRecords(session.messages, session.anchor_activity_scenes)
      if ((collapsed || migrated || named) && (opts.saveRepairs ?? true)) { try { await this.save(session, { touchUpdatedAt: false, skipIndex: true }) } catch { this.dirty.delete(session) /* best effort: the next load repairs it again */ } }
      try { if (opts.drafts ?? true) session.composer_draft = (await this.deps.drafts.read(sid, session.composer_draft)) } catch { /* ignore */ }
      return session
    }
    throw new RevisionConflict(sid)
  }

  async loadMetadataOnly(sid: string, opts: { indexMessageCounts?: Map<string, number> } = {}): Promise<Session | null> {
    if (!isSafeSessionId(sid)) return null
    try {
      const stored = await this.backend.readDocument(sid, { metadataOnly: true })
      if (!stored) return null
      if (!stored.metadataOnly) return (await this.load(sid))
      const parsed = sanitizeSessionRow(stored.doc, this, sid)
      if (parsed?.session_id !== sid) return null
      parsed.messages = []
      parsed.tool_calls = []
      const session = (await this.construct(parsed, (parsed.profile as string | null | undefined) ?? null))
      session.metadataMessageCount = stored.messageCount ?? (opts.indexMessageCounts ?? await this.indexMessageCounts()).get(sid) ?? null
      session.loadedMetadataOnly = true
      session.sidecarLoadedSignature = stored.revision
      return session
    } catch { return (await this.load(sid)) }
  }

  /** Whether `sid` is deleted from here on: a read that a delete overtook must not put its copy back in the cache. */
  private watchDeletion(sid: string): () => boolean {
    const generation = this.deletions.get(sid)
    return () => this.deletions.get(sid) !== generation
  }

  get(sid: string, opts: { metadataOnly?: boolean; promote?: boolean; cacheOnMiss?: boolean } = {}): Promise<Session> {
    return this.serializeSession(sid, () => this.getNow(sid, opts), this.resolutions)
  }

  private async getNow(sid: string, opts: { metadataOnly?: boolean; promote?: boolean; cacheOnMiss?: boolean }): Promise<Session> {
    // A local commit updates the resident revision before a reader can mistake it for an external edit.
    await this.writes.get(sid)?.catch(() => { /* reload the committed value after a failed save */ })
    await this.saveSettlement(sid)
    const cached = this.sessions.get(sid)
    if (cached) {
      if (cached.session_id !== sid) {
        this.deps.log(`[webui] WARNING: evicting mismatched cached session: requested ${sid} but cached object is ${cached.session_id}`)
        this.sessions.delete(sid)
      } else {
        if (opts.promote ?? true) { this.sessions.delete(sid); this.sessions.set(sid, cached) }
        const lags = await this.cachedLagsStorage(cached)
        if (lags && !await this.backend.exists(sid)) { this.sessions.delete(sid); throw new SessionNotFound(sid) }
        if (!opts.metadataOnly && (cached.loadedMetadataOnly || lags)) {
          const deleted = this.watchDeletion(sid)
          const fresh = await this.load(sid)
          if (deleted()) throw new SessionNotFound(sid)
          if (fresh) { this.sessions.set(sid, fresh); return fresh }
        }
        return cached
      }
    }
    const deleted = this.watchDeletion(sid)
    const loaded = opts.metadataOnly ? await this.loadMetadataOnly(sid) : await this.load(sid)
    if (!loaded || deleted()) throw new SessionNotFound(sid)
    if (opts.cacheOnMiss ?? true) await this.touch(loaded)
    return loaded
  }

  /**
   * TAL-1948: whose session `sid` is, so a request can be refused before anything loads it. Reads only: nothing is
   * repaired, cached, promoted or evicted. It answers for what `get` in the same mode serves. A metadata read of a
   * resident that lags storage serves the resident, but the full read a handler makes next serves the document, so both
   * are returned and a request must pass every one. Empty: no readable Web document, which stays the resolver's to report.
   */
  async inspectOwnership(sid: string, opts: { metadataOnly?: boolean } = {}): Promise<SessionOwnership[]> {
    const metadataOnly = opts.metadataOnly ?? false
    try {
      return await this.serializeSession(sid, async () => {
        const { cached, lags, gone } = await this.resident(sid)
        if (gone) return []
        if (cached && !lags && (metadataOnly || !cached.loadedMetadataOnly)) return [cached]
        const stored = await this.storedOwnership(sid).catch((error: unknown) => { if (metadataOnly && cached) return null; throw error })
        if (!cached) return stored ? [stored] : []
        if (!stored) return [cached]
        return metadataOnly ? [cached, stored] : [stored]
      }, this.resolutions)
    } catch { return [] }
  }

  /** The session a full `get` serves, for a decision that needs its transcript, built without repairing or caching it. */
  inspectFull(sid: string): Promise<Session | null> {
    return this.serializeSession(sid, async () => {
      const { cached, lags, gone } = await this.resident(sid)
      if (gone) return null
      if (cached && !lags && !cached.loadedMetadataOnly) return cached
      return (await this.load(sid, { drafts: false, saveRepairs: false })) ?? cached ?? null
    }, this.resolutions)
  }

  /** `getNow`'s view of the resident session, leaving the cache as it found it. */
  private async resident(sid: string): Promise<{ cached?: Session; lags: boolean; gone: boolean }> {
    await this.writes.get(sid)?.catch(() => { /* the committed value is read below */ })
    const cached = this.sessions.get(sid)
    if (cached?.session_id !== sid) return { lags: false, gone: false }
    const lags = await this.cachedLagsStorage(cached)
    return { cached, lags, gone: lags && !await this.backend.exists(sid) }
  }

  private async storedOwnership(sid: string): Promise<SessionOwnership | null> {
    if (!isSafeSessionId(sid)) return null
    let stored: StoredSession | null
    try { stored = await this.backend.readDocument(sid, { metadataOnly: true }) } catch { stored = await this.backend.readDocument(sid) }
    // A JSON header stops at the transcript. A legacy document can keep its profile where only the full read after this one sees it.
    if (stored?.metadataOnly && !('profile' in stored.doc)) stored = await this.backend.readDocument(sid)
    const data = stored && sanitizeSessionRow(stored.doc, this, sid)
    if (data?.session_id !== sid) return null
    const owner = data.owner_person_id
    return { profile: (data.profile as string | null | undefined) ?? null, owner_person_id: typeof owner === 'string' && owner ? owner : null }
  }

  async ensureFull(sid: string, session: Session): Promise<Session> {
    if (!session.loadedMetadataOnly) return session
    const deleted = this.watchDeletion(sid)
    const full = await this.load(sid)
    if (!full || deleted()) throw new SessionNotFound(sid)
    await this.touch(full)
    return full
  }

  /** A turn is running, or its settlement is not saved yet. */
  private inTurn(s: Session): boolean {
    return Boolean(s.active_stream_id || s.pending_user_message || s.pending_started_at || this.unsaved.has(s.session_id))
  }
  /** The only copy of something: a turn, or a change its last save did not write. */
  private held(s: Session): boolean { return this.inTurn(s) || this.dirty.has(s) }
  private async cachedLagsStorage(cached: Session): Promise<boolean> {
    if (this.inTurn(cached)) return false
    return await this.backend.revision(cached.session_id) !== cached.sidecarLoadedSignature
  }

  save(session: Session, opts: { touchUpdatedAt?: boolean; skipIndex?: boolean } = {}): Promise<void> {
    this.dirty.set(session, {})
    return this.serializeSession(session.session_id, () => this.saveNow(session, opts))
  }

  private serializeSession<T>(sid: string, fn: () => Promise<T>, queue = this.writes): Promise<T> {
    return inOrder(queue, sid, fn)
  }

  private async saveNow(session: Session, opts: { touchUpdatedAt?: boolean; skipIndex?: boolean }): Promise<void> {
    const sid = session.session_id
    if (!isSafeSessionId(sid)) throw new Error(`Unsafe session_id ${JSON.stringify(sid)}; refusing to write outside session store`)
    if (session.loadedMetadataOnly) throw new Error(`Refusing to save metadata-only session ${JSON.stringify(sid)}: would overwrite messages with []. Reload before mutating state.`)
    const markerCurrent = session.state_db_seen_stamp === session.updated_at
    const cutCurrent = session.truncation_cut_stamp === session.updated_at
    if (opts.touchUpdatedAt ?? true) session.updated_at = this.deps.now()
    if (markerCurrent) session.state_db_seen_stamp = session.updated_at
    if (cutCurrent) session.truncation_cut_stamp = session.updated_at
    session.messages = withTalariaActivities(withBackgroundDisplayKinds(session.messages, session), session)
    ensureMessageIds(session.messages)
    if (!session.messages.length && (session.active_stream_id || session.pending_user_message)) {
      const stored = await this.backend.readDocument(sid, { metadataOnly: true })
      if ((stored?.messageCount ?? 0) > 0) {
        this.deps.log(`[webui] WARNING: refusing to overwrite session ${sid} messages with empty active/pending snapshot`)
        return
      }
    }
    const liveRows = session.messages, liveCalls = session.tool_calls, callCount = liveCalls.length
    const prefix = session.prefixIndex
    let appendOnly = Boolean(prefix && session.messages.length >= prefix.length && prefix.generation === markedStateDbGeneration(session) && prefix.matchesToolCalls(session.tool_calls))
    // TAL-1739: no clone. From here to `backend.write` nothing awaits, and every backend serializes `doc` and the rows
    // before its first await, so later in-place edits cannot reach this write. The row list itself is copied.
    const change = this.dirty.get(session)
    const doc = session.toDocument()
    const rows = [...doc.messages as Message[]]
    delete doc.messages
    // One serialization per row serves the prefix check, the diff and the JSON backend's document.
    const snapshot = rows.map((row) => JSON.stringify(row))
    if (appendOnly) for (let i = 0; i < prefix!.length; i += 1) if (!prefix!.matchesRow(i, snapshot[i]!)) { appendOnly = false; break }
    const indexEntry = session.compact()
    const persisted = this.persistedMessages.get(session)
    const previous = persisted && ('rows' in persisted ? persisted.rows.map((row) => JSON.stringify(row)) : persisted.serialized)
    if (previous) this.persistedMessages.set(session, { serialized: previous })
    let messages: SessionChange['messages'] = { kind: 'replace', rows }
    if (previous) {
      let from = 0
      while (from < previous.length && from < snapshot.length && previous[from] === snapshot[from]) from += 1
      if (from === previous.length) messages = from === snapshot.length ? { kind: 'unchanged' } : { kind: 'append', rows: rows.slice(from) }
      else if (snapshot.length >= previous.length) {
        let tail = 0
        while (tail < previous.length - from && tail < snapshot.length - from && previous[previous.length - 1 - tail] === snapshot[snapshot.length - 1 - tail]) tail += 1
        messages = { kind: 'splice', from, deleteCount: previous.length - from - tail, rows: rows.slice(from, rows.length - tail) }
      }
    }
    const expected = session.sidecarLoadedSignature
    try { session.sidecarLoadedSignature = await this.backend.write(sid, { doc, messages, all: rows, serializedRows: snapshot }, expected) }
    catch (error) {
      if (error instanceof RevisionConflict) {
        this.sessions.delete(sid)
        const fresh = await this.load(sid, { saveRepairs: false })
        if (fresh) this.sessions.set(sid, fresh)
      }
      throw error
    }
    if (this.dirty.get(session) === change) this.dirty.delete(session)
    this.persistedMessages.set(session, { serialized: snapshot })
    const settled = this.unsaved.get(sid)
    if (settled?.session === session) { this.unsaved.delete(sid); settled.onSaved?.() }
    if (appendOnly && session.messages === liveRows && liveRows.length === rows.length && session.tool_calls === liveCalls && liveCalls.length === callCount) {
      prefix!.savedAppend(liveRows, session.sidecarLoadedSignature, liveCalls)
    } else delete session.prefixIndex
    // The document is committed; the batched index flush must not delay the caller (the turn's `done`).
    if (!(opts.skipIndex ?? false)) void this.queueIndexUpdate([indexEntry])
    if (rows.length) await this.backend.tombstones.remove(sid)
  }

  async searchMessages(sids: readonly string[], terms: readonly string[], depth: number): Promise<Map<string, MessageMatch>> {
    const matches = new Map<string, MessageMatch>()
    const remaining: string[] = []
    const search = (sid: string, session: Session): void => {
      const rows = depth ? session.messages.slice(0, depth) : session.messages
      const idx = rows.findIndex((row) => sessionSearchMatches(sessionSearchMessageText(row), terms))
      if (idx >= 0) matches.set(sid, { idx, ...sessionSearchEntry(rows[idx]) })
    }
    for (const sid of sids) {
      const cached = this.sessions.get(sid)
      if (!cached || cached.loadedMetadataOnly || await this.cachedLagsStorage(cached)) remaining.push(sid)
      else search(sid, cached)
    }
    for (const [sid, match] of await this.backend.searchMessages(remaining, terms, depth)) {
      matches.set(sid, { ...match, key: match.key || null })
      if (match.key !== '') continue
      // A document saved before rows had ids gets them on its first load, so its hit can name the row it lands on.
      // ponytail: one load per old chat hit, once each; migrate in the background if a first search is ever too slow.
      const session = await this.get(sid, { promote: false, cacheOnMiss: false }).catch(() => null)
      if (session) search(sid, session)
    }
    return matches
  }

  async hasPersistedSessionFiles(): Promise<boolean> { return (await this.backend.ids()).size > 0 }
  async readIndexEntries(): Promise<Record<string, unknown>[]> { return (await this.index()).entries }
  async indexMessageCounts(entries?: Record<string, unknown>[]): Promise<Map<string, number>> {
    let rows = entries
    if (!rows) { try { rows = await this.readIndexEntries() } catch { rows = [] } }
    const out = new Map<string, number>()
    for (const row of rows) {
      const sid = str(row.session_id), n = Number(row.message_count)
      if (sid && Number.isInteger(n) && n >= 0) out.set(sid, n)
    }
    return out
  }

  private async serializeIndex(fn: () => Promise<void>): Promise<void> {
    const pending = this.indexWriter.then(fn, fn)
    this.indexWriter = pending.catch(() => { /* the next operation must still run */ })
    return pending
  }
  private async rebuildIndexNow(opts: { diskOnly?: boolean } = {}): Promise<void> {
    const map = new Map<string, Record<string, unknown>>()
    for (const sid of await this.backend.ids()) {
      try {
        const session = await this.load(sid, { drafts: false, saveRepairs: false })
        if (session) map.set(session.session_id, session.compact())
      } catch { /* corrupt sessions are omitted */ }
    }
    if (!opts.diskOnly) for (const s of this.sessions.values()) if (!map.has(s.session_id)) map.set(s.session_id, s.compact())
    await this.backend.writeIndex([...map.values()].sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0)))
  }
  async rebuildIndex(opts: { diskOnly?: boolean } = {}): Promise<void> { await this.serializeIndex(async () => { await this.rebuildIndexNow(opts); }); }
  async writeIndex(updates?: (Session | Record<string, unknown>)[]): Promise<void> {
    const snapshots = updates?.map((s) => s instanceof Session ? s.compact() : s)
    await this.serializeIndex(async () => {
      if (!snapshots || !await this.backend.hasIndex()) { await this.rebuildIndexNow(); return }
      let rows: Record<string, unknown>[]
      try { rows = (await this.backend.index()).entries } catch { await this.rebuildIndexNow(); return }
      const ids = await this.backend.ids()
      const live = (sid: string) => ids.has(sid) || this.sessions.has(sid)
      const kept = rows.filter((r) => live(str(r.session_id)))
      // Only the pruned and upserted entries can differ, so compare those instead of serializing the whole index.
      let changed = kept.length !== rows.length
      rows = kept
      const order = rows.map((r) => str(r.session_id))
      const positions = new Map(rows.map((r, i) => [str(r.session_id), i]))
      for (const row of snapshots) {
        const sid = str(row.session_id)
        // A queued row can outlive its session (deleted while a failed batch waited for a retry).
        if (!sid || !live(sid)) continue
        const i = positions.get(sid)
        if (i === undefined) { positions.set(sid, rows.length); rows.push(row); changed = true }
        else {
          changed ||= JSON.stringify(rows[i]) !== JSON.stringify(row)
          rows[i] = row
        }
      }
      rows.sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
      changed ||= rows.some((r, i) => str(r.session_id) !== order[i])
      if (changed) await this.backend.writeIndex(rows)
    });
  }
  queueIndexUpdate(updates: (Session | Record<string, unknown>)[]): Promise<void> {
    for (const update of updates) {
      const row = update instanceof Session ? update.compact() : update
      const sid = str(row.session_id)
      if (sid) this.indexPending.set(sid, row)
    }
    this.indexFlush ??= Promise.resolve().then(async () => {
      try {
        while (this.indexPending.size) {
          const batch = new Map(this.indexPending)
          this.indexPending.clear()
          try { await this.writeIndex([...batch.values()]); this.indexFailure = null }
          catch (error) {
            // Nobody awaits the flush, so a failed batch stays queued for the next save or index read instead of being lost.
            for (const [sid, row] of batch) if (!this.indexPending.has(sid)) this.indexPending.set(sid, row)
            this.indexFailure = error instanceof Error ? error : new Error(String(error))
            this.deps.log(`[webui] WARNING: session index update failed: ${this.indexFailure.message}`)
            break
          }
        }
      } finally { this.indexFlush = null }
    })
    return this.indexFlush
  }
  async pruneFromIndex(sid: string): Promise<void> {
    await this.serializeIndex(async () => {
      if (!sid || !await this.backend.hasIndex()) return
      try {
        const rows = (await this.backend.index()).entries
        const pruned = rows.filter((r) => r.session_id !== sid)
        if (pruned.length !== rows.length) await this.backend.writeIndex(pruned)
      } catch { await this.rebuildIndexNow() }
    });
  }

  async isEvictable(s: Session | undefined): Promise<boolean> {
    if (!s) return true
    if (!s.session_id || this.held(s)) return false
    if (s.loadedMetadataOnly) return true
    try { if (await this.backend.readDocument(s.session_id, { metadataOnly: true })) return true } catch { /* corrupt */ }
    if (s.messages.length || Object.keys(s.composer_draft).length || await this.backend.exists(s.session_id)) return false
    return this.deps.now() - s.created_at > UNSAVED_SHELL_GRACE_S
  }
  async evictOverCap(cap?: number): Promise<number> {
    let limit = cap ?? this.deps.cacheMax()
    if (!Number.isInteger(limit) || limit < 1) limit = 100
    let evicted = 0
    for (const sid of [...this.sessions.keys()]) {
      if (this.sessions.size <= limit) break
      const session = this.sessions.get(sid)
      if (await this.isEvictable(session) && this.sessions.get(sid) === session && !(session && this.held(session))) {
        this.sessions.delete(sid)
        evicted += 1
      }
    }
    return evicted
  }
  delete(sid: string, opts: { tombstone?: boolean } = {}): Promise<boolean> {
    return this.serializeSession(sid, async () => {
      if (!await this.backend.delete(sid, { tombstone: opts.tombstone ?? true })) return false
      this.deletions.set(sid, (this.deletions.get(sid) ?? 0) + 1)
      this.sessions.delete(sid)
      this.unsaved.delete(sid)
      this.indexPending.delete(sid)
      try { await this.pruneFromIndex(sid) } catch { /* ignore */ }
      let draftError: unknown = null
      try { await this.deps.drafts.delete(sid) } catch (error) { draftError = error }
      await this.deps.onDeleted?.(sid)
      // TAL-1073: the owner is gone, but its unsent draft text is not; callers report the failure and retry the orphan.
      if (draftError) throw new DraftDeleteFailed(sid, draftError)
      return true
    })
  }
  /**
   * TAL-1028: unlink a deleted project from every session that names it, resident or indexed.
   * Cache-only drafts and running turns change in memory only; their own next save persists `project_id: null`.
   */
  async unlinkProject(projectId: string): Promise<void> {
    const indexed = new Set<string>()
    try { for (const row of await this.readIndexEntries()) if (row.project_id === projectId) indexed.add(str(row.session_id)) } catch { /* no index */ }
    const sids = new Set(indexed)
    for (const [sid, s] of this.sessions) if (s.project_id === projectId) sids.add(sid)
    const live = this.deps.activeStreamIds()
    for (const sid of sids) {
      try {
        await this.withLock(sid, async () => {
          const cached = this.sessions.get(sid)
          if (cached && ((cached.active_stream_id && live.has(cached.active_stream_id)) || !await this.backend.exists(sid))) {
            if (cached.project_id !== projectId) return
            cached.project_id = null
            // Refresh a row the index already holds; never add one for an unsaved draft.
            if (indexed.has(sid)) void this.queueIndexUpdate([cached])
            return
          }
          const s = await this.get(sid)
          if (s.project_id !== projectId) return
          s.project_id = null
          await this.save(s)
        })
      } catch { /* one slow or failing session never aborts the deletion */ }
    }
  }
  async scanAll(): Promise<Session[]> {
    const out: Session[] = []
    for (const sid of await this.backend.ids()) { const s = await this.load(sid); if (s) out.push(s) }
    return out
  }
}

/** The session itself was deleted, but its composer draft could not be removed (TAL-1073). */
export class DraftDeleteFailed extends Error {
  constructor(readonly sid: string, cause: unknown) { super(`Failed to delete composer draft: ${sid}`, { cause }); this.name = 'DraftDeleteFailed' }
}
export class SessionBusy extends Error {
  constructor(readonly sid: string) { super(`Session busy: ${sid}`); this.name = 'SessionBusy' }
}
export { anchorSceneIndexFromRecords }
