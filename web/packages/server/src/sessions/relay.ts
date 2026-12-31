import type { SessionEventBus } from './events.js'
import { filterAsync } from '../util.js'
/**
 * Talaria Relay: publisher pairing, profile enrollment, browser presence
 * leases, and the best-effort snapshot publisher (Python
 * `api/talaria_relay.py`). Snapshots are Ed25519-signed complete states per
 * enrolled profile; failures back off and never block a turn. Each session that
 * first appears in an enrolled profile is announced once with a signed
 * session-started event (contracts/fixtures/publisher-session-started.json).
 */
import { readCapped } from '../http/capped.js'
import { personMaySee, type PersonAccess } from '../auth/person.js'
import { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { z } from 'zod'
import type { DocumentBackend } from './storage/backend.js'
import { updateDocument } from './storage/document.js'
import { FEEDBACK_ATTACHMENT_LIMITS, type ActivityTool, type SessionActivityPhase } from '@maudecode/talaria-web-contracts'
import type { BackgroundActivity } from './background-tasks.js'
import type { TurnOrigin } from './background-updates.js'
import type { StreamRegistry } from './streams.js'
import type { PendingPrompts } from './pending.js'
import type { Session } from './session.js'
import type { SessionPrefixIndex } from './prefix-index.js'
import type { SessionStore } from './store.js'
import { str } from '../util.js'
import { ActivityStates, activityRowFields, hasSessionData, TERMINAL_PHASES, type ActivityState, type AgentNotice } from './notify/activity.js'
import type { NotificationChannel, ServerNotice } from './notify/channel.js'
import type { UpdateNotificationStore } from '../tools/update-notifications.js'
import { completionNotification, type OwnerCompletionRun } from './notify/alerts.js'

export const PRESENCE_LEASE_SECONDS = 90
export const PRESENCE_MAX_LEASES = 256
/** How long a tab's sequence fence outlives its lease, so a reloaded tab whose clock moved back recovers. */
export const PRESENCE_FENCE_SECONDS = 15 * 60
const PRESENCE_TAB_RE = /^[A-Za-z0-9_-]{8,64}$/
const DEFAULT_RELAY_URL = 'https://relay.talaria.kil.dev'
const REQUEST_TIMEOUT_MS = 10_000
const PUBLISHER_IDLE_SECONDS = 60
// Sessions started longer ago than this are never announced, which bounds the started ledger.
const STARTED_WINDOW_MS = 24 * 60 * 60 * 1000
const b64u = (data: Buffer): string => data.toString('base64url')

export class RelayPairingError extends Error {
  constructor(message: string, readonly status: number, readonly extra: Record<string, unknown> = {}) { super(message) }
}

class RelayHttpError extends Error {
  readonly retryable: boolean
  constructor(readonly status: number) {
    super(`Talaria relay returned HTTP ${String(status)}`)
    this.retryable = [408, 425, 429].includes(status) || status >= 500
  }
}

const UPLOAD_TIMEOUT_MS = 120_000
const AdmissionIndex = z.number().int().nonnegative().max(FEEDBACK_ATTACHMENT_LIMITS.maxAttachments - 1)
/** Relay's per-entry answer to a feedback manifest (relay/docs/http-api.md, Attachments). */
const FeedbackAdmissionSchema = z.union([
  z.object({ index: AdmissionIndex, status: z.literal('accepted'), uploadToken: z.string().min(1).max(256) }),
  z.object({ index: AdmissionIndex, status: z.enum(['stored', 'missing']) }),
  z.object({ index: AdmissionIndex, status: z.literal('refused'), reason: z.enum(['tier', 'quota', 'disabled']) }),
])
export type FeedbackAdmission = z.infer<typeof FeedbackAdmissionSchema>
const FeedbackAcceptedSchema = z.object({ reportId: z.string().min(1).max(256), attachments: z.array(FeedbackAdmissionSchema).max(FEEDBACK_ATTACHMENT_LIMITS.maxAttachments).optional() })

export interface RelayProfile {
  identity: string
  profile_id: string
  owner_scope?: string
  person_scopes?: Record<string, string>
}
interface PublicationScope extends RelayProfile { access?: PersonAccess }
export interface RelayConfig { url: string; publisher_id: string; key_id: string; private_key_path: string; private_key_document?: string; profiles: Record<string, RelayProfile> }

/** Python `RelayConfig._validated_origin`: a bare origin with no path, query, credentials, or fragment. */
export function validatedOrigin(raw: string, httpsOnly = false): string {
  const value = raw.trim().replace(/\/+$/, '')
  let u: URL
  try { u = new URL(value) } catch { throw new Error(`value must be an ${httpsOnly ? 'HTTPS' : 'HTTP(S)'} origin`) }
  const schemes = httpsOnly ? ['https:'] : ['http:', 'https:']
  if (!schemes.includes(u.protocol) || !u.host || u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash || value.includes('?') || value.includes('#')) {
    throw new Error(`value must be an ${httpsOnly ? 'HTTPS' : 'HTTP(S)'} origin`)
  }
  return value
}

/** Python `RelayConfig.from_state`: null when absent or a v1 file (registration is required again); throws on corruption. */
export async function loadRelayConfig(documents: DocumentBackend): Promise<RelayConfig | null> {
  const record = await documents.get('relay', 'config')
  if (!record) return null
  const values = record.value
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('saved relay configuration is not an object')
  const v = values as Record<string, unknown>
  if (v.version !== 2) return null
  const profiles = v.profiles
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles) || !Object.keys(profiles).length) throw new Error('saved relay profiles are invalid')
  const normalized: Record<string, RelayProfile> = {}
  for (const [name, profile] of Object.entries(profiles as Record<string, unknown>)) {
    const p = profile as Record<string, unknown> | null
    if (!name || !p || typeof p !== 'object' || typeof p.identity !== 'string' || !p.identity || typeof p.profile_id !== 'string' || !p.profile_id) throw new Error('saved relay profiles are invalid')
    const owner_scope = z.string().min(1).optional().parse(p.owner_scope)
    const person_scopes = z.record(z.string(), z.string().min(1)).optional().parse(p.person_scopes)
    normalized[name] = {
      identity: p.identity, profile_id: p.profile_id,
      ...(owner_scope ? { owner_scope } : {}), ...(person_scopes ? { person_scopes } : {}),
    }
  }
  return { url: validatedOrigin(str(v.url)), publisher_id: validatedOrigin(str(v.publisher_id)), key_id: str(v.key_id), private_key_path: str(v.private_key_path), ...(typeof v.private_key_document === 'string' ? { private_key_document: v.private_key_document } : {}), profiles: normalized }
}

export async function saveRelayConfig(documents: DocumentBackend, config: RelayConfig): Promise<void> {
  const payload = { key_id: config.key_id, private_key_path: config.private_key_path, profiles: sortedProfiles(config.profiles), publisher_id: config.publisher_id, url: config.url, version: 2 }
  const value = { ...payload, ...(config.private_key_document ? { private_key_document: config.private_key_document } : {}) }
  await updateDocument(documents, 'relay', 'config', () => ({ value, result: undefined }), { replaceInvalid: true })
}

function sortedProfiles(profiles: Record<string, RelayProfile>): Record<string, RelayProfile> {
  return Object.fromEntries(Object.keys(profiles).sort().map((k) => [k, profiles[k]!]))
}

function publicationScopes(config: RelayConfig, isolated: boolean): [string, PublicationScope][] {
  return Object.entries(config.profiles).flatMap(([profile, cfg]): [string, PublicationScope][] => {
    if (!isolated) return [[profile, cfg]]
    const scopes: [string, PublicationScope][] = Object.entries(cfg.person_scopes ?? {}).map(([personId, profile_id]) =>
      [profile, { identity: cfg.identity, profile_id, access: { personId, serverOwner: false } }])
    if (cfg.owner_scope) scopes.push([profile, { identity: cfg.identity, profile_id: cfg.owner_scope, access: { personId: null, serverOwner: true } }])
    return scopes
  })
}

// The started ledger records announcements; deletions need a separate, non-expiring delivery outbox.
const DeletedViewSchema = z.object({
  id: z.string().min(1), sessionId: z.string().min(1), profile: z.string().min(1),
  through: z.number().int().nonnegative(), identity: z.string().nullable(),
  personId: z.string().nullable().optional(),
  scope: z.object({ url: z.string(), publisherId: z.string(), profileId: z.string() }).nullable(),
})
type DeletedView = z.infer<typeof DeletedViewSchema>
interface QueuedView { profile: string | null; through: number; personId: string | null | undefined; deleted?: DeletedView }
const DeletedViewsSchema = z.object({ version: z.literal(1), views: z.array(DeletedViewSchema) })

function parseDeletedViews(raw: unknown): DeletedView[] { return raw === undefined ? [] : DeletedViewsSchema.parse(raw).views }

async function loadDeletedViews(documents: DocumentBackend): Promise<DeletedView[]> { return parseDeletedViews((await documents.get('relay', 'deleted'))?.value) }

async function mutateDeletedViews<T>(documents: DocumentBackend, edit: (views: DeletedView[]) => T | Promise<T>): Promise<T> {
  return (await updateDocument(documents, 'relay', 'deleted', async (raw) => {
    const views = parseDeletedViews(raw)
    const result = await edit(views)
    return { value: { version: 1, views }, result }
  }))
}

/** The profile identity lives in the selected backend, with the JSON adapter retaining its old private file. */
export async function profileIdentity(deps: Pick<RelayPublisherDeps, 'documents' | 'profileHome'>, profile: string): Promise<string> {
  if (!statSync(deps.profileHome(profile)).isDirectory()) throw new Error('Hermes profile is unavailable')
  return (await updateDocument(deps.documents, 'relay-identities', profile, (raw) => {
    const identity = typeof raw === 'string' ? raw.trim() : `pfi_${randomUUID().replace(/-/g, '')}`
    if (!/^pfi_[0-9a-f]{32}$/.test(identity)) throw new Error('invalid Talaria Relay profile identity')
    return { value: typeof raw === 'string' ? raw : identity + '\n', result: identity }
  }))
}

async function loadKey(documents: DocumentBackend, config: RelayConfig): Promise<KeyObject> {
  const value = config.private_key_document ? (await documents.get('relay-keys', config.private_key_document))?.value : readFileSync(config.private_key_path, 'utf8')
  if (typeof value !== 'string') throw new Error('Talaria publisher key is missing')
  const key = createPrivateKey(value)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Talaria publisher key must be an Ed25519 private key')
  return key
}

function signedHeaders(key: KeyObject, keyId: string, method: string, path: string, body: string, now: () => number): Record<string, string> {
  const timestamp = String(Math.floor(now()))
  const nonce = randomUUID().replace(/-/g, '')
  const signed = [method, path, timestamp, nonce, b64u(createHash('sha256').update(body, 'utf8').digest())].join('\n')
  return { 'Content-Type': 'application/json', 'X-Talaria-Key-Id': keyId, 'X-Talaria-Timestamp': timestamp, 'X-Talaria-Nonce': nonce, 'X-Talaria-Signature': b64u(cryptoSign(null, Buffer.from(signed, 'utf8'), key)) }
}

// ── presence leases ───────────────────────────────────────────────────────

/**
 * Browser activity leases mute alerts within the profile and its person scope, when present.
 * Each tab's entry also fences its sequence number for PRESENCE_FENCE_SECONDS past lease expiry,
 * so a delayed lower sequence stays rejected. At most PRESENCE_MAX_LEASES tabs are kept; the least
 * recently updated tab is evicted first, which drops its fence too.
 */
export class PresenceLeases {
  private readonly leases = new Map<string, { expires: number; seq: number; active: boolean }>()
  constructor(private readonly now: () => number) {}

  private apply(profile: string, tabId: string, seq: number, active: boolean): void {
    const now = this.now()
    for (const [key, entry] of this.leases) if (entry.expires + PRESENCE_FENCE_SECONDS <= now) this.leases.delete(key)
    const key = `${profile}\n${tabId}`
    const current = this.leases.get(key)
    if (current && seq <= current.seq) return
    this.leases.delete(key)
    if (this.leases.size >= PRESENCE_MAX_LEASES) this.leases.delete(this.leases.keys().next().value!)
    this.leases.set(key, { expires: now + PRESENCE_LEASE_SECONDS, seq, active })
  }

  renew(profile: string, tabId: string, seq = 1): void { this.apply(profile, tabId, seq, true) }
  revoke(profile: string, tabId: string, seq = 1): void { this.apply(profile, tabId, seq, false) }

  private scope(profile: string, personId?: string | null): string {
    return personId === undefined ? profile : JSON.stringify([profile, personId])
  }

  has(profile: string, personId?: string | null): boolean {
    const now = this.now()
    const prefix = `${this.scope(profile, personId)}\n`
    for (const [key, entry] of this.leases) if (entry.active && entry.expires > now && key.startsWith(prefix)) return true
    return false
  }

  /** Python `update_presence`. */
  update(body: unknown, profile: string, access?: PersonAccess): { ok: true; lease_seconds: number } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RelayPairingError('Invalid presence request', 400)
    const { tab_id: tabId, active, seq } = body as Record<string, unknown>
    if (typeof tabId !== 'string' || !PRESENCE_TAB_RE.test(tabId) || typeof active !== 'boolean' || typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0 || seq > 2 ** 53) {
      throw new RelayPairingError('Invalid presence request', 400)
    }
    const name = profile.trim()
    if (!name) throw new RelayPairingError('Hermes profile is unavailable', 403)
    const scopes = !access ? [name] : [
      ...(access.personId ? [this.scope(name, access.personId)] : []),
      ...(access.serverOwner ? [this.scope(name, null)] : []),
    ]
    for (const scope of scopes) this.apply(scope, tabId, seq, active)
    return { ok: true, lease_seconds: active ? PRESENCE_LEASE_SECONDS : 0 }
  }
}

// ── publisher ─────────────────────────────────────────────────────────────

export interface RelayPublisherDeps {
  documents: DocumentBackend
  registry: StreamRegistry
  pending: PendingPrompts
  store: SessionStore
  presence: PresenceLeases
  background?: BackgroundActivity
  activitySummary?: (session: Session) => ReturnType<SessionPrefixIndex['activitySummary']>
  profileHome: (profile: string) => string
  profilesMatch: (row: string | null | undefined, active: string | null | undefined) => boolean
  /** The profile's messageful Agent `state.db` sessions (`readImportableAgentSessionRows`). */
  agentSessions: (profile: string) => Promise<Record<string, unknown>[]>
  /** TAL-1722: the identity of the profile's `state.db` as it stands (`stateDbStamp`); null while unknown. Without it every idle tick rereads the sessions. */
  agentSessionsStamp?: (profile: string) => string | null
  /** Shared with the other notification channels; a standalone publisher tracks its own. */
  activity?: ActivityStates
  updateNotices?: Pick<UpdateNotificationStore, 'hasPendingRelayNotices' | 'deliverRelayNotices'>
  /** Publish only through device-scoped grants when person isolation is on. */
  personIsolation?: () => boolean
  /** The person an Agent session in `profile` belongs to (`SessionService.foreignOwnerOf`): recorded, continued or delegated. */
  agentSessionOwner?: (sid: string, profile: string) => Promise<string | null>
  fetch: () => typeof fetch
  now: () => number
  log: (line: string) => void
}

/** Per relay profile scope: sessions started before `floor` (first tracking) are never announced. */
type StartedLedger = Map<string, { floor: number; sessions: Map<string, { startedAt: number; sent: boolean }> }>

export interface RelayState { sessionId: string; streamId: string | null; eventId: string; revision: number; title: string; phase: string; activityPhase?: SessionActivityPhase; startedAt: number; updatedAt: number; toolCount?: number; activityAt?: number; currentTool?: ActivityTool; planCompleted?: number; planTotal?: number; workerCount?: number; deepLink: string; origin: TurnOrigin; alertEligible?: false; approvalHeadId?: string; inputHeadId?: string; decisionReviewId?: string; decisionReviewTitle?: string; agentNotices?: AgentNotice[] }

/** Python `TalariaRelayPublisher`: coalesces changes into signed complete snapshots with capped backoff. */
export class RelayPublisher {
  private key!: KeyObject
  private startedUnsupportedLogged = false
  private lastRevision = 0
  private readonly activity: ActivityStates
  /** TAL-1722: profiles whose last snapshot held live activity, whose relay lease idle ticks refresh; all of them until the first. */
  private readonly liveScopes: Set<string>
  /** TAL-1722: each profile's `state.db` identity when its sessions were last read. */
  private readonly agentStamps = new Map<string, string>()
  private readonly disabledProfiles = new Set<string>()
  private readonly views = new Map<string, QueuedView>()
  private viewedUnsupportedLogged = false
  private alertEligibilitySupported = true
  private stopped = false
  private loop: Promise<void> | null = null
  /** Set once the loop returned: stopped, or refused permanently. */
  private ended = false
  /** The pass the loop is running, until it ends or backs off after a failure. */
  private passing: Promise<void> | null = null
  private noticePass: Promise<void> | null = null
  private nextNoticeAttempt = 0
  private dirty = false
  /** The hub change the next pass answers, while no other change followed it. */
  private change: number | undefined
  private wake: (() => void) | null = null
  private timer: NodeJS.Timeout | null = null
  private failures = 0

  constructor(readonly config: RelayConfig, private readonly deps: RelayPublisherDeps) {
    this.activity = deps.activity ?? new ActivityStates(deps)
    this.liveScopes = new Set(this.scopes().map(([, cfg]) => cfg.profile_id))
  }

  private scopes(): [string, PublicationScope][] {
    return publicationScopes(this.config, this.deps.personIsolation?.() === true)
  }

  async initialize(): Promise<void> {
    this.key = await loadKey(this.deps.documents, this.config)
    try { await this.mutateStarted((ledger) => { this.trackScopes(ledger) }) } catch { /* the first pass retries */ }
    try { this.lastRevision = Number.parseInt(str((await this.deps.documents.get('relay', 'revision'))?.value), 10) || 0 } catch { this.lastRevision = 0 }
  }

  /** Carry unpublished terminal state, queued views, and the revision floor from the publisher being replaced. */
  inherit(previous: RelayPublisher): void {
    this.activity.inherit(previous.activity)
    for (const [sid, view] of previous.views) this.views.set(sid, view)
    this.lastRevision = Math.max(this.lastRevision, previous.lastRevision)
  }

  async start(publishInitial = true): Promise<void> {
    if (this.loop) return
    this.loop = this.run().finally(() => { this.ended = true })
    this.flushServerNotices()
    if (publishInitial || (await loadDeletedViews(this.deps.documents)).length) this.changed()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    this.wake?.()
  }

  changed(change?: number): void {
    this.change = change
    this.dirty = true
    this.wake?.()
  }

  /** Settles once no pass runs and no change waits for one (tests). */
  async idle(): Promise<void> {
    while (this.passing || this.noticePass || (this.dirty && this.loop !== null && !this.ended)) {
      await (this.passing ?? this.noticePass ?? new Promise<void>((resolve) => setImmediate(resolve)))
    }
  }

  noteTerminal(streamId: string, phase: string): void {
    if (this.activity.noteTerminal(streamId, phase)) this.changed()
  }

  /** Queue a viewed acknowledgement; the loop sends it after the snapshot carrying the session's terminal state. */
  markViewed(sid: string, profile: string | null, personId?: string | null): void {
    this.views.set(sid, { profile, personId, through: Math.floor(this.deps.now() * 1000) })
    this.changed()
  }

  /** Bind an unconfigured deletion once, before sending, so retries cannot cross relay or profile identities. */
  private async pendingDeleted(): Promise<DeletedView[]> {
    const views = await mutateDeletedViews(this.deps.documents, async (views) => {
      for (const view of views) {
        if (view.scope) continue
        const cfg = this.scopes().find(([profile, scope]) => profile === view.profile && scope.access?.personId === view.personId)?.[1]
        if (!cfg || (view.identity !== null && cfg.identity !== view.identity) || !await this.publishes(view.profile, cfg)) continue
        view.identity = cfg.identity
        view.scope = { url: this.config.url, publisherId: this.config.publisher_id, profileId: cfg.profile_id }
      }
      return views
    })
    return filterAsync(views, async (view) => !await hasSessionData(this.deps.store, view.sessionId))
  }

  /** Send the views queued before the snapshot just published, so the relay already holds every outcome they saw. */
  private async flushViews(ready: readonly (readonly [string, QueuedView])[]): Promise<void> {
    for (const [sid, view] of ready) {
      if (view.deleted && (await hasSessionData(this.deps.store, sid))) continue
      let accepted = false
      for (const [profile, cfg] of this.scopes()) {
        if (!this.deps.profilesMatch(view.profile, profile) || cfg.access?.personId !== view.personId || !(await this.publishes(profile, cfg))) continue
        if (view.deleted && (view.deleted.identity !== cfg.identity || view.deleted.scope?.url !== this.config.url || view.deleted.scope.publisherId !== this.config.publisher_id || view.deleted.scope.profileId !== cfg.profile_id)) continue
        const path = `/v1/publishers/${encodeURIComponent(this.config.publisher_id)}/profiles/${encodeURIComponent(cfg.profile_id)}/sessions/${encodeURIComponent(sid)}/viewed`
        try {
          await this.put(path, JSON.stringify({ through: view.through }))
          if (view.deleted && !await hasSessionData(this.deps.store, sid)) {
            const revision = (await this.reserveRevisions(1))[0]!
            await this.put(path.replace(/\/viewed$/, '/activity'), JSON.stringify({ eventId: `deleted:${view.deleted.id}`, revision, state: null }))
          }
          accepted = true
        } catch (error) {
          if (!(error instanceof RelayHttpError) || error.retryable) throw error
          if (error.status === 404 && !this.viewedUnsupportedLogged) {
            this.viewedUnsupportedLogged = true
            this.deps.log('[relay] Talaria relay does not support viewed acknowledgements (HTTP 404); Live Activities clear only from the app')
          } else if (error.status !== 404) this.deps.log(`[relay] Talaria relay rejected a viewed acknowledgement (HTTP ${String(error.status)})`)
        }
      }
      if (view.deleted) {
        if (accepted) await mutateDeletedViews(this.deps.documents, (views) => { const index = views.findIndex((entry) => entry.id === view.deleted!.id && entry.through === view.through); if (index >= 0) views.splice(index, 1) })
      } else if (this.views.get(sid) === view) this.views.delete(sid)
    }
  }

  private async reserveRevisions(count: number): Promise<number[]> {
    return (await updateDocument(this.deps.documents, 'relay', 'revision', (raw) => {
      let floor = Number.parseInt(str(raw), 10) || 0
      const revisions = Array.from({ length: count }, () => {
        this.lastRevision = Math.max(this.lastRevision + 1, floor + 1, Math.floor(this.deps.now() * 1000))
        floor = this.lastRevision
        return floor
      })
      return { value: `${String(this.lastRevision)}\n`, result: revisions }
    }))
  }

  private sleep(seconds: number): Promise<void> {
    return new Promise((resolve) => {
      this.wake = () => { if (this.timer) clearTimeout(this.timer); this.timer = null; this.wake = null; resolve() }
      this.timer = setTimeout(() => { this.wake = null; this.timer = null; resolve() }, seconds * 1000)
      this.timer.unref()
    })
  }

  /** Whether a profile's `state.db` changed since its sessions were last read; an unknown identity counts as changed. */
  private agentSessionsMoved(): boolean {
    return this.scopes().some(([profile]) => {
      const stamp = this.deps.agentSessionsStamp?.(profile) ?? null
      return stamp === null || stamp !== this.agentStamps.get(profile)
    })
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      let idle = false
      if (!this.dirty) { await this.sleep(PUBLISHER_IDLE_SECONDS); idle = !this.dirty }
      if (this.stopped) return
      this.flushServerNotices()
      this.dirty = false
      const change = idle ? undefined : this.change
      this.change = undefined
      let passed!: () => void
      this.passing = new Promise<void>((resolve) => { passed = resolve })
      const settled = (): void => { this.passing = null; passed() }
      try {
        // TAL-1722: a tick with no change republishes only to refresh live activity's lease or deliver queued views, and
        // rereads the session lists only after an Agent wrote state.db, since every Web change arrives as a change.
        const snapshot = !idle || this.liveScopes.size > 0 || this.views.size > 0 || (await loadDeletedViews(this.deps.documents)).length > 0
        const started = !idle || this.agentSessionsMoved()
        if (snapshot) {
          const ready: (readonly [string, QueuedView])[] = [...this.views, ...(await this.pendingDeleted()).map((view) => [view.sessionId, { profile: view.profile, personId: view.personId, through: view.through, deleted: view }] as const)]
          await this.publishSnapshot(true, change)
          await this.flushViews(ready)
        }
        if (started) await this.publishStarted()
        if (this.failures) this.deps.log('[relay] Talaria relay snapshot recovered')
        this.failures = 0
      } catch (error) {
        settled()
        if (error instanceof RelayHttpError && !error.retryable) {
          this.deps.log(`[relay] Talaria relay publisher stopped after permanent HTTP ${String(error.status)}`)
          return
        }
        this.failures += 1
        const delay = Math.min(5 * 2 ** Math.min(this.failures - 1, 6) * (0.8 + Math.random() * 0.4), 300)
        this.deps.log(`[relay] Talaria relay snapshot ${this.failures === 1 ? 'failed' : 'still failing'} (${(error as Error).message}); retrying in ${delay.toFixed(1)}s`)
        await this.sleep(delay)
        if (!this.stopped) this.dirty = true
      } finally {
        settled()
      }
    }
  }

  /** TAL-1970: a session of `profile` owned by `owner` is published to an enrolled relay profile. */
  async reaches(profile: string | null, owner: string | null): Promise<boolean> {
    for (const [name, cfg] of this.scopes()) {
      if (this.deps.profilesMatch(profile, name) && personMaySee(cfg.access, owner) && await this.publishes(name, cfg)) return true
    }
    return false
  }

  /** Python `build_states`: the shared activity rows, numbered with this relay's revisions. */
  async buildStates(profile: string, change?: number, access?: PersonAccess): Promise<RelayState[]> {
    return this.scopeStates(await this.readActivity(profile, change), access)
  }

  private readActivity(profile: string, change?: number): Promise<ActivityState[]> {
    return this.activity.states(profile, () => { this.changed() }, change)
  }

  private async scopeStates(rows: ActivityState[], access?: PersonAccess): Promise<RelayState[]> {
    const states: RelayState[] = rows.filter((row) => personMaySee(access, row.ownerPersonId)).map((row) => {
      const state: RelayState = { eventId: 'snapshot:0:' + row.sessionId, revision: 0, ...activityRowFields(row) }
      if (this.alertEligibilitySupported && !row.alertEligible) state.alertEligible = false
      return state
    })
    if (states.length) {
      const revisions = await this.reserveRevisions(states.length)
      for (const [index, state] of states.entries()) {
        state.revision = revisions[index]!
        state.eventId = `snapshot:${String(state.revision)}:${state.sessionId}`
      }
    }
    return states
  }

  async publishSnapshot(isolatePermanent = false, change?: number): Promise<void> {
    let retryable: RelayHttpError | null = null
    const rowsByProfile = new Map<string, ActivityState[]>()
    for (const [profile, cfg] of this.scopes()) {
      if (!(await this.publishes(profile, cfg))) { this.liveScopes.delete(cfg.profile_id); continue }
      try {
        let rows = rowsByProfile.get(profile)
        if (!rows) {
          rows = await this.readActivity(profile, change)
          rowsByProfile.set(profile, rows)
        }
        await this.publishProfileSnapshot(profile, cfg, rows)
      } catch (error) {
        if (!(error instanceof RelayHttpError) || !isolatePermanent) throw error
        if (error.retryable) { retryable ??= error; continue }
        this.disabledProfiles.add(cfg.profile_id)
        this.liveScopes.delete(cfg.profile_id)
        this.deps.log(`[relay] Talaria relay disabled profile after permanent HTTP ${String(error.status)}`)
      }
    }
    if (retryable) throw retryable
  }

  private async publishes(profile: string, cfg: RelayProfile): Promise<boolean> {
    if (this.disabledProfiles.has(cfg.profile_id)) return false
    try { return await this.ownsProfile(profile, cfg) } catch { return false }
  }

  private async ownsProfile(profile: string, cfg: RelayProfile): Promise<boolean> {
    return !cfg.identity || (await profileIdentity(this.deps, profile)) === cfg.identity
  }

  /** Validation publish for one newly enrolled profile (Python `publish_profile`). */
  async publishProfile(profileId: string, expectedIdentity: string): Promise<void> {
    for (const [profile, cfg] of this.scopes()) {
      if (cfg.profile_id !== profileId) continue
      if (cfg.identity !== expectedIdentity || (await profileIdentity(this.deps, profile)) !== expectedIdentity) throw new RelayPairingError('Hermes profile changed during relay enrollment', 409)
      await this.publishProfileSnapshot(profile, cfg, await this.readActivity(profile))
      return
    }
    throw new RelayPairingError('Talaria Relay profile enrollment is unavailable', 502)
  }

  // The ledger is reread for every change, so a restarted or replacement publisher resends an unsent event under its ID.
  private parseStarted(raw: unknown): StartedLedger {
    const ledger: StartedLedger = new Map()

    const profiles = (raw as { profiles?: unknown } | null)?.profiles
    if (!Array.isArray(profiles)) return ledger
    for (const p of profiles as { profileId?: unknown; floor?: unknown; sessions?: unknown }[]) {
      if (typeof p?.profileId !== 'string' || typeof p.floor !== 'number' || !Array.isArray(p.sessions)) continue
      const sessions = new Map<string, { startedAt: number; sent: boolean }>()
      for (const e of p.sessions as { sessionId?: unknown; startedAt?: unknown; sent?: unknown }[]) {
        if (typeof e?.sessionId === 'string' && typeof e.startedAt === 'number') sessions.set(e.sessionId, { startedAt: e.startedAt, sent: e.sent === true })
      }
      ledger.set(p.profileId, { floor: p.floor, sessions })
    }
    return ledger
  }

  private startedDocument(ledger: StartedLedger): unknown {
    const profiles = [...ledger].map(([profileId, p]) => ({ profileId, floor: p.floor, sessions: [...p.sessions].map(([sessionId, e]) => ({ sessionId, startedAt: e.startedAt, sent: e.sent })) }))
    return { version: 1, profiles }
  }

  private async mutateStarted<T>(edit: (ledger: StartedLedger) => T | Promise<T>): Promise<T> {
    return (await updateDocument(this.deps.documents, 'relay', 'started', async (raw) => {
      const ledger = this.parseStarted(raw)
      const result = await edit(ledger)
      return { value: this.startedDocument(ledger), result }
    }, { replaceInvalid: true }))
  }

  /** Give each enrolled scope without a ledger entry a floor of now. */
  private trackScopes(ledger: StartedLedger): void {
    const nowMs = Math.floor(this.deps.now() * 1000)
    for (const [, cfg] of this.scopes()) {
      if (ledger.has(cfg.profile_id)) continue
      ledger.set(cfg.profile_id, { floor: nowMs, sessions: new Map() })
    }
  }

  /** Record every messageful Web or Agent session that started in an enrolled profile since tracking began. */
  private async observeStarted(): Promise<StartedLedger> {
    // Agent rows come from the listing worker first, so the ledger's load-to-save stays synchronous.
    const scopes = await filterAsync(this.scopes(), ([profile, cfg]) => this.publishes(profile, cfg))
    const agentRows = new Map<string, { sid: unknown; started: unknown; owner: unknown }[]>()
    const isolated = this.deps.personIsolation?.() === true
    for (const profile of new Set(scopes.map(([name]) => name))) {
      // Taken before the read, so a write during it moves the stamp again; a failed read keeps none, so the next tick retries.
      const stamp = this.deps.agentSessionsStamp?.(profile) ?? null
      this.agentStamps.delete(profile)
      const remember = (): void => { if (stamp !== null) this.agentStamps.set(profile, stamp) }
      try {
        const recorded = isolated && !this.deps.agentSessionOwner ? await this.deps.store.foreignOwners() : undefined
        const rows = await this.deps.agentSessions(profile)
        agentRows.set(profile, await Promise.all(rows.map(async (row) => {
          const sid = row._lineage_root_id || row.id
          const owner = isolated ? (this.deps.agentSessionOwner ? await this.deps.agentSessionOwner(str(sid), profile) : recorded?.get(str(sid))) : null
          return { sid, started: row.started_at, owner }
        })))
        remember()
      } catch { /* A failed read keeps its stamp unset so a later pass retries. */ }
    }
    let index: Record<string, unknown>[] = []
    try { index = await this.deps.store.readIndexEntries() } catch { /* no resident index */ }
    return (await this.mutateStarted((ledger) => {
    const nowMs = Math.floor(this.deps.now() * 1000)
    this.trackScopes(ledger)
    for (const [profile, cfg] of scopes) {
      const entry = ledger.get(cfg.profile_id)!
      const floor = Math.max(entry.floor, nowMs - STARTED_WINDOW_MS)
      for (const [sid, e] of entry.sessions) if (e.startedAt < floor) { entry.sessions.delete(sid) }
      // A compressed Agent chat keeps its lineage root's id and start, so later segments are not new sessions.
      const agent = agentRows.get(profile) ?? []
      const seen = [
        ...index.filter((row) => Number(row.message_count) > 0 && this.deps.profilesMatch(row.profile as string | null | undefined, profile) && personMaySee(cfg.access, row.owner_person_id)).map((row) => [row.session_id, row.created_at]),
        ...agent.filter((row) => personMaySee(cfg.access, row.owner)).map((row) => [row.sid, row.started]),
      ]
      for (const [rawSid, created] of seen) {
        const sid = str(rawSid).trim()
        const startedAt = Math.floor(Number(created) * 1000)
        if (!sid || sid.length > 191 || !Number.isSafeInteger(startedAt) || startedAt < floor || entry.sessions.has(sid)) continue
        entry.sessions.set(sid, { startedAt, sent: false })
      }
    }
    return ledger
    }))
  }

  /** Announce each newly observed session once, oldest first, to the relay scope of the profile that owns it. */
  async publishStarted(): Promise<void> {
    const ledger = await this.observeStarted()
    for (const [profile, cfg] of this.scopes()) {
      if (!(await this.publishes(profile, cfg))) continue
      const unsent = [...(ledger.get(cfg.profile_id)?.sessions ?? [])].filter(([, e]) => !e.sent).sort((a, b) => a[1].startedAt - b[1].startedAt)
      for (const [sid, e] of unsent) {
        const path = `/v1/publishers/${encodeURIComponent(this.config.publisher_id)}/profiles/${encodeURIComponent(cfg.profile_id)}/sessions/${encodeURIComponent(sid)}/started`
        const body = JSON.stringify({ version: 1, eventId: `started:${sid}`, publisherId: this.config.publisher_id, profileId: cfg.profile_id, sessionId: sid, startedAt: e.startedAt })
        try {
          await this.put(path, body)
        } catch (error) {
          if (!(error instanceof RelayHttpError) || error.retryable) throw error
          if (error.status !== 404) this.deps.log(`[relay] Talaria relay rejected a session-started event (HTTP ${String(error.status)})`)
          else if (!this.startedUnsupportedLogged) {
            this.startedUnsupportedLogged = true
            this.deps.log('[relay] Talaria relay does not support session-started events (HTTP 404); devices refresh on their own schedule')
          }
        }
        await this.mutateStarted((latest) => { const sent = latest.get(cfg.profile_id)?.sessions.get(sid); if (sent) sent.sent = true })
      }
    }
  }

  private serverNoticeDestination(cfg: RelayProfile): string {
    return createHash('sha256').update(JSON.stringify([this.config.url, this.config.publisher_id, cfg.profile_id, cfg.identity])).digest('hex')
  }

  serverNoticeDestinations(): string[] {
    return [...new Set(this.noticeScopes().map(([, cfg]) => this.serverNoticeDestination(cfg)))]
  }

  private noticeScopes(): [string, PublicationScope][] {
    return this.scopes().filter(([, cfg]) => cfg.access?.serverOwner !== false)
  }

  serverNoticesChanged(): void {
    this.nextNoticeAttempt = 0
    this.flushServerNotices()
  }

  /** Retry on publisher ticks without holding up activity snapshots or adding a separate timer. */
  private flushServerNotices(): void {
    const notices = this.deps.updateNotices
    if (this.stopped || this.noticePass || this.deps.now() < this.nextNoticeAttempt || !notices?.hasPendingRelayNotices()) return
    this.nextNoticeAttempt = this.deps.now() + PUBLISHER_IDLE_SECONDS
    this.noticePass = notices.deliverRelayNotices((notice, destination, isCurrent) => this.serverNotice(notice, destination, isCurrent))
      .catch((error: unknown) => { this.deps.log(`[relay] server notice persistence failed (${(error as Error).message})`) })
      .finally(() => { this.noticePass = null; this.flushServerNotices() })
  }

  /** True settles this destination on acknowledgement or permanent removal or rejection. */
  async serverNotice(notice: ServerNotice, destination: string, isCurrent: () => boolean): Promise<boolean> {
    if (this.stopped) return false
    const enrollment = this.noticeScopes().find(([, cfg]) => this.serverNoticeDestination(cfg) === destination)
    if (!enrollment) return true
    const [profile, cfg] = enrollment
    try {
      if (!(await this.ownsProfile(profile, cfg))) return true
      if (this.stopped || !isCurrent()) return false
      const path = `/v1/publishers/${encodeURIComponent(this.config.publisher_id)}/profiles/${encodeURIComponent(cfg.profile_id)}/notices/${encodeURIComponent(notice.id)}`
      const body = JSON.stringify({ version: 1, kind: notice.kind, noticeId: notice.id, publisherId: this.config.publisher_id, profileId: cfg.profile_id, title: notice.title, body: notice.body, deepLink: notice.url })
      await this.put(path, body)
      return true
    } catch (error) {
      this.deps.log(`[relay] Talaria relay did not take a server notice (${(error as Error).message})`)
      return error instanceof RelayHttpError ? !error.retryable : (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
  }

  private async publishProfileSnapshot(profile: string, config: PublicationScope, rows: ActivityState[]): Promise<void> {
    const profileId = config.profile_id
    const states = await this.scopeStates(rows, config.access)
    // Relay leases by the session's activity, which a finished turn keeps running while its background work runs; a
    // session left out because it could not be read may be live too, so the next tick reads it again.
    if (this.activity.incomplete(profile) || states.some((state) => !(TERMINAL_PHASES as readonly string[]).includes(state.activityPhase ?? state.phase))) this.liveScopes.add(profileId)
    else this.liveScopes.delete(profileId)
    if (!await this.publishes(profile, config)) return
    try {
      await this.putSnapshot(profileId, states)
    } catch (error) {
      if (!(error instanceof RelayHttpError) || error.retryable || !states.some((s) => 'alertEligible' in s)) throw error
      // A relay that predates alertEligible rejects unknown fields: resend eligible and stop stamping.
      for (const state of states) delete state.alertEligible
      await this.putSnapshot(profileId, states)
      this.alertEligibilitySupported = false
      this.deps.log(`[relay] Talaria relay rejected alertEligible (HTTP ${String(error.status)}); publishing alert-eligible snapshots only`)
    }
  }

  private async putSnapshot(profileId: string, states: RelayState[]): Promise<void> {
    const body = JSON.stringify({ snapshotId: `webui:${randomUUID().replace(/-/g, '')}`, states })
    await this.put(`/v1/publishers/${encodeURIComponent(this.config.publisher_id)}/profiles/${encodeURIComponent(profileId)}/snapshot`, body)
  }

  private async put(path: string, body: string): Promise<void> {
    let res: Response
    try {
      res = await this.deps.fetch()(this.config.url + path, { method: 'PUT', body, headers: signedHeaders(this.key, this.config.key_id, 'PUT', path, body, this.deps.now), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } catch (error) {
      throw new Error(`Could not reach Talaria Relay: ${(error as Error).message}`)
    }
    if (!res.ok) throw new RelayHttpError(res.status)
  }
}

// ── pairing and lifecycle ─────────────────────────────────────────────────

export interface RelayServiceDeps extends RelayPublisherDeps {
  events: SessionEventBus
  env: Record<string, string | undefined>
  canonicalProfile: (profile: string) => string
  /** TAL-2157: whether a completion's notification text is redacted like session payloads. */
  redactEnabled?: () => boolean
}

/** Owns the current publisher and the pairing state machine (Python module-level `_publisher` and friends). */
export class RelayService implements NotificationChannel {
  readonly id = 'relay'
  readonly presence: PresenceLeases
  private publisher: RelayPublisher | null = null
  private candidate: RelayPublisher | null = null
  private pairing: Promise<unknown> = Promise.resolve()
  private readonly clearedDeleted = new Set<string>()

  constructor(private readonly deps: RelayServiceDeps) { this.presence = deps.presence }

  current(): RelayPublisher | null { return this.publisher }

  /** Python `start_talaria_relay_publisher`: resume from saved state; invalid state disables the publisher. */
  async start(): Promise<boolean> {
    if (this.publisher) return true
    let candidate: RelayPublisher | null = null
    try {
      const config = (await loadRelayConfig(this.deps.documents))
      if (!config) return false
      candidate = new RelayPublisher(config, this.deps)
      await candidate.initialize()
      this.candidate = candidate
      this.adopt(candidate, null)
      await candidate.start(false)
      return true
    } catch (error) {
      candidate?.stop()
      this.publisher = null
      this.candidate = null
      this.deps.log(`[relay] Talaria relay publisher disabled: invalid configuration (${(error as Error).message})`)
      return false
    }
  }

  stop(): void {
    const previous = this.publisher
    this.publisher = null
    this.candidate = null
    previous?.stop()
  }

  /** The notification hub forwards every session event; only the adopted publisher republishes. */
  changed(change?: number): void { this.publisher?.changed(change) }

  /** TAL-1970: the adopted publisher sends a session's agent notice to the relay; without one it reaches no device. */
  async noticeReach(profile: string | null, owner: string | null): Promise<boolean> { return await this.publisher?.reaches(profile, owner) ?? false }

  private adopt(candidate: RelayPublisher, previous: RelayPublisher | null): void {
    this.publisher = candidate
    this.candidate = null
    if (previous) { candidate.inherit(previous); previous.stop() }
  }

  /** A viewed session clears its finished runs on the relay; without a publisher there is nothing to clear. */
  async markViewed(sid: string): Promise<void> {
    const publisher = this.publisher ?? this.candidate
    if (!publisher) return
    const session = await this.deps.store.get(sid, { metadataOnly: true })
    publisher.markViewed(sid, session.profile, this.deps.personIsolation?.() ? session.owner_person_id : undefined)
  }

  /** Persist before reporting successful deletion, even when publication is unavailable. */
  async clearDeleted(sid: string, profile: string | null, owner?: string | null): Promise<void> {
    const publisher = this.publisher ?? this.candidate
    const name = this.deps.canonicalProfile(profile ?? 'default')
    const isolated = this.deps.personIsolation?.() === true
    if (isolated && owner === undefined) return
    const personId = isolated ? owner : undefined
    const key = JSON.stringify([name, sid])
    const live = (await hasSessionData(this.deps.store, sid))
    if (!live && this.clearedDeleted.has(key)) return
    await mutateDeletedViews(this.deps.documents, async (views) => {
    const queued = views.find((view) => view.sessionId === sid && view.profile === name)
    if (queued && live) {
      const through = Math.max(queued.through, Math.floor(this.deps.now() * 1000))
      if (through !== queued.through) { queued.through = through }
    } else if (!queued) {
      let config = publisher?.config ?? null
      if (!config) {
        try { config = (await loadRelayConfig(this.deps.documents)) } catch { /* preserve unconfigured cleanup */ }
      }
      const cfg = config ? publicationScopes(config, isolated).find(([profile, scope]) => profile === name && scope.access?.personId === personId)?.[1] : undefined
      let identity = cfg?.identity ?? null
      if (identity === null) {
        try { identity = (await profileIdentity(this.deps, name)) } catch { /* bind when this profile becomes available */ }
      }
      views.push({
        id: randomUUID(), sessionId: sid, profile: name, through: Math.floor(this.deps.now() * 1000), identity,
        ...(personId !== undefined ? { personId } : {}),
        scope: config && cfg ? { url: config.url, publisherId: config.publisher_id, profileId: cfg.profile_id } : null,
      })
    }
    })
    this.clearedDeleted.add(key)
    publisher?.changed()
  }

  /** The hub records the finished run in the shared activity and republishes; this adds the Web completion projection. */
  noteTerminal(streamId: string, phase: string): void {
    const run = this.deps.registry.activeRuns.get(streamId)
    if (phase !== 'completed' || !run || run.ephemeral || (run as { health_only?: boolean }).health_only) return
    // Capture the run before teardown; this never materializes an owner-managed session. The finished turn is persisted.
    void this.deps.store.get(run.session_id).then((session) => {
      this.noteWebCompletion(session.profile ?? 'default', run.session_id, run.stream_id, session)
    }).catch(() => undefined)
  }

  /** Shared Web-only projection for direct turns and receipt-confirmed native owner executions. */
  noteWebCompletion(profileName: string, sessionId: string, run: string | OwnerCompletionRun, session: { title?: unknown; messages?: unknown } | null): void {
    const profile = this.deps.canonicalProfile(profileName)
    const expires = this.deps.now() * 1000 + 60_000
    const notification = completionNotification(sessionId, session, this.deps.redactEnabled?.() ?? true, run)
    void (async () => {
      const scope = await profileIdentity(this.deps, profile)
      const runIdentity = typeof run === 'string' ? run : run.identity
      const identity = createHash('sha256').update(JSON.stringify([scope, runIdentity])).digest('hex')
      this.deps.events.publish('web_completion', { profile, sessionId, streamId: typeof run === 'string' ? run : undefined, webAudio: { identity, scope, profile, eligible: true, expires_at: expires, notification } })
    })().catch(() => undefined)
  }

  /** Python `configure_talaria_relay_publisher`: validate with a real snapshot before swapping publishers. */
  private async configure(config: RelayConfig, validate: { profileId: string; identity: string; ownerProfileId: string | undefined } | null): Promise<void> {
    const candidate = new RelayPublisher(config, this.deps)
    await candidate.initialize()
    const previous = this.publisher
    this.candidate = candidate
    if (previous) candidate.inherit(previous)
    try {
      if (validate) {
        await candidate.publishProfile(validate.profileId, validate.identity)
        if (validate.ownerProfileId) await candidate.publishProfile(validate.ownerProfileId, validate.identity)
      } else await candidate.publishSnapshot()
    } catch (error) {
      if (this.candidate === candidate) this.candidate = null
      throw new RelayPairingError(error instanceof RelayPairingError ? error.message : 'Could not publish the initial Talaria Relay snapshot', error instanceof RelayPairingError ? error.status : 502)
    }
    this.adopt(candidate, previous)
    await candidate.start(false)
    candidate.changed()
  }

  /** Python `pair_talaria_relay`, serialised so concurrent enrollments preserve both mappings. */
  pair(body: unknown, profile: string, operator: boolean, personId: string | null = null): Promise<{ ok: true; publisher_id: string }> {
    const run = this.pairing.then(() => this.pairUnlocked(body, profile, operator, personId))
    this.pairing = run.catch(() => undefined)
    return run
  }

  private async relayPost(url: string, body: string, headers: Record<string, string>, reject: string, failure?: (response: Response | null) => RelayPairingError | undefined, acceptedStatus?: number): Promise<Record<string, unknown>> {
    let res: Response
    try {
      res = await this.deps.fetch()(url, { method: 'POST', body, headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } catch {
      throw failure?.(null) ?? new RelayPairingError('Could not reach Talaria Relay', 502)
    }
    if (!res.ok || (acceptedStatus !== undefined && res.status !== acceptedStatus)) { void res.body?.cancel(); throw failure?.(res) ?? new RelayPairingError(`${reject} (HTTP ${String(res.status)})`, res.status >= 400 && res.status < 500 ? 409 : 502) }
    let payload: unknown
    try { const raw = await readCapped(res, 256 * 1024); if (!raw) throw new Error('too large'); payload = JSON.parse(raw.toString('utf8')) } catch { throw failure?.(null) ?? new RelayPairingError('Talaria Relay returned an invalid response', 502) }
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {}
  }

  private feedbackOrigin(config: RelayConfig | null): string {
    return config?.url ?? (this.deps.env.TALARIA_WEB_TALARIA_RELAY_URL ?? DEFAULT_RELAY_URL).trim().replace(/\/+$/, '')
  }

  /** Feedback shares publisher identity, signing, response bounds and transport with enrollment. */
  async submitFeedback(body: string): Promise<{ reportId: string; attachments: FeedbackAdmission[] }> {
    const config = await loadRelayConfig(this.deps.documents)
    const url = this.feedbackOrigin(config)
    const key = config ? await loadKey(this.deps.documents, config) : null
    const failure = (response: Response | null): RelayPairingError => {
      if (response?.status === 429) {
        const raw = response.headers.get('Retry-After') ?? ''
        const seconds = /^\d+$/.test(raw) ? Number(raw) : Math.ceil((Date.parse(raw) - this.deps.now() * 1000) / 1000)
        return new RelayPairingError('rate_limited', 429, { retryAfterSeconds: Number.isSafeInteger(seconds) ? Math.max(0, seconds) : 60 })
      }
      if (response?.status === 404) return new RelayPairingError('feedback_unavailable', 503)
      if (response && response.status >= 400 && response.status < 500) return new RelayPairingError('invalid', 400)
      return new RelayPairingError('relay_unreachable', 502)
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const path = '/v1/feedback'
        const headers = config && key ? signedHeaders(key, config.key_id, 'POST', path, body, this.deps.now) : { 'Content-Type': 'application/json' }
        const payload = await this.relayPost(url + path, body, headers, '', failure, 202)
        const parsed = FeedbackAcceptedSchema.safeParse(payload)
        if (!parsed.success) throw failure(null)
        return { reportId: parsed.data.reportId, attachments: parsed.data.attachments ?? [] }
      } catch (error) {
        if (attempt === 0 && error instanceof RelayPairingError && error.message === 'relay_unreachable') continue
        throw error
      }
    }
  }

  /** One attachment PUT with its upload token; `unknown` means the outcome must be reconciled by resubmitting. */
  async uploadFeedbackAttachment(reportId: string, index: number, uploadToken: string, data: Buffer): Promise<'stored' | 'invalid' | 'expired' | 'disabled' | 'unknown'> {
    const url = `${this.feedbackOrigin(await loadRelayConfig(this.deps.documents))}/v1/feedback/${encodeURIComponent(reportId)}/attachments/${String(index)}`
    let res: Response
    try {
      res = await this.deps.fetch()(url, { method: 'PUT', body: data, headers: { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'application/octet-stream' }, redirect: 'error', signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) })
    } catch { return 'unknown' }
    let error: unknown
    try { const raw = await readCapped(res, 4096); error = raw ? (JSON.parse(raw.toString('utf8')) as { error?: unknown }).error : undefined } catch { /* the status alone decides */ }
    if (res.status === 200) return 'stored'
    if (res.status === 400 && error === 'invalid_attachment') return 'invalid'
    if (res.status === 410) return 'expired'
    if (res.status === 503 && error === 'attachments_disabled') return 'disabled'
    return 'unknown'
  }

  private async pairUnlocked(body: unknown, rawProfile: string, operator: boolean, personId: string | null): Promise<{ ok: true; publisher_id: string }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RelayPairingError('Invalid pairing request', 400)
    const b = body as Record<string, unknown>
    const label = b.label || 'Talaria Web'
    if ([b.relay_url, b.publisher_id, b.publisher_invitation, label].some((v) => typeof v !== 'string')) throw new RelayPairingError('Missing relay pairing fields', 400)
    const invitation = b.publisher_invitation as string
    let relayUrl: string
    let publisherId: string
    try {
      relayUrl = validatedOrigin(b.relay_url as string, true)
      publisherId = validatedOrigin(b.publisher_id as string)
    } catch (error) {
      throw new RelayPairingError((error as Error).message, 400)
    }
    const allowed = (this.deps.env.TALARIA_WEB_TALARIA_RELAY_URL ?? DEFAULT_RELAY_URL).trim().replace(/\/+$/, '')
    if (relayUrl !== allowed) throw new RelayPairingError('Untrusted Talaria Relay origin', 400)
    if (invitation.length < 1 || invitation.length > 256 || (label as string).length < 1 || (label as string).length > 80) throw new RelayPairingError('Invalid relay pairing fields', 400)
    const profile = rawProfile.trim()
    if (!profile) throw new RelayPairingError('Hermes profile is unavailable', 403)
    let canonical: string
    let identity: string
    try {
      canonical = this.deps.canonicalProfile(profile)
      identity = (await profileIdentity(this.deps, canonical))
    } catch {
      throw new RelayPairingError('Hermes profile is unavailable', 403)
    }
    const existing = (await loadRelayConfig(this.deps.documents))
    if (existing && (existing.url !== relayUrl || existing.publisher_id !== publisherId)) {
      throw new RelayPairingError('This Hermes server is registered to a different relay', 409)
    }
    const isolated = this.deps.personIsolation?.() === true
    if (isolated && !personId && !operator) throw new RelayPairingError('Sign in with a person identity to enroll in Talaria Relay', 403)
    const newScopeId = () => `prf_${randomUUID().replace(/-/g, '')}`
    const known = existing?.profiles[canonical]
    const base: RelayProfile = known?.identity === identity ? known : { identity, profile_id: newScopeId() }
    const ownerScope = isolated && operator ? base.owner_scope ?? newScopeId() : undefined
    const personScope = isolated && personId ? base.person_scopes?.[personId] ?? newScopeId() : undefined
    const isolatedScope = personScope ?? ownerScope
    const ownerProfileId = personScope ? ownerScope : undefined
    const scopeFields = isolated ? { deviceScoped: true, ...(ownerProfileId ? { ownerProfileId } : {}) } : {}
    const acceptsScope = (payload: Record<string, unknown>) => !isolated ||
      (payload.deviceScoped === true && payload.ownerProfileId === ownerProfileId && payload.profileId === isolatedScope)
    const enrolled = (relayProfileId: string): RelayProfile => isolated ? {
      ...base, ...(ownerScope ? { owner_scope: ownerScope } : {}),
      ...(personId && personScope ? { person_scopes: { ...base.person_scopes, [personId]: personScope } } : {}),
    } : { ...base, profile_id: relayProfileId }
    const key = existing ? await loadKey(this.deps.documents, existing).catch((error: unknown) => {
      if (!operator) throw error
      return undefined
    }) : undefined
    if (existing && key) {
      const profileId = isolatedScope ?? base.profile_id
      const requestBody = JSON.stringify({ invitation, publisherId, profileId, ...scopeFields })
      const path = isolated ? '/v1/pairings/profile/redeem-device' : '/v1/pairings/profile/redeem'
      const rejectedEnrollment = new RelayPairingError('Talaria Relay rejected the profile enrollment (HTTP 401)', 409)
      const payload = await this.relayPost(
        existing.url + path, requestBody, signedHeaders(key, existing.key_id, 'POST', path, requestBody, this.deps.now),
        'Talaria Relay rejected the profile enrollment', (response) => response?.status === 401 ? rejectedEnrollment : undefined,
      ).catch((error: unknown) => {
        if (error === rejectedEnrollment && operator) return null
        throw error
      })
      if (payload) {
        if (payload.protocolVersion !== 2 || payload.publisherId !== publisherId || payload.profileId !== profileId || !acceptsScope(payload)) throw new RelayPairingError('Talaria Relay returned an invalid response', 502)
        const config: RelayConfig = { ...existing, profiles: { ...existing.profiles, [canonical]: enrolled(profileId) } }
        await saveRelayConfig(this.deps.documents, config)
        await this.configure(config, { profileId, identity, ownerProfileId })
        return { ok: true, publisher_id: publisherId }
      }
    }
    if (!operator) throw new RelayPairingError('An owner must register this Hermes server with Talaria Relay before profile enrollment', 409)
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const profileId = isolatedScope ?? newScopeId()
    const publicRaw = Buffer.from((publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url')
    const path = isolated ? '/v1/pairings/publisher/redeem-device' : '/v1/pairings/publisher/redeem'
    const requestBody = JSON.stringify({ invitation, publisherId, profileId, label, publicKey: b64u(publicRaw), ...scopeFields })
    const headers = existing && key ? signedHeaders(key, existing.key_id, 'POST', path, requestBody, this.deps.now) : { 'Content-Type': 'application/json' }
    const payload = await this.relayPost(relayUrl + path, requestBody, headers, 'Talaria Relay rejected server registration')
    const keyId = payload.keyId
    const pairedPublisher = payload.publisherId
    const pairedProfile = payload.profileId
    const preserved = payload.profileIdPreserved
    if (payload.protocolVersion !== 2 || typeof keyId !== 'string' || !keyId || typeof pairedPublisher !== 'string' || typeof pairedProfile !== 'string' || !pairedProfile || typeof preserved !== 'boolean' || (pairedProfile !== profileId && !preserved) || !acceptsScope(payload)) {
      throw new RelayPairingError('Talaria Relay returned an invalid response', 502)
    }
    let finalPublisher: string
    try { finalPublisher = validatedOrigin(pairedPublisher) } catch { throw new RelayPairingError('Talaria Relay returned an invalid response', 502) }
    if (finalPublisher !== publisherId) throw new RelayPairingError('Talaria Relay returned an invalid response', 502)
    const keyDocument = createHash('sha256').update(keyId, 'utf8').digest('hex').slice(0, 16)
    await updateDocument(this.deps.documents, 'relay-keys', keyDocument, () => ({ value: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), result: undefined }))
    const config: RelayConfig = { url: relayUrl, publisher_id: finalPublisher, key_id: keyId, private_key_path: '', private_key_document: keyDocument, profiles: { ...existing?.profiles, [canonical]: enrolled(pairedProfile) } }
    await saveRelayConfig(this.deps.documents, config)
    await this.configure(config, { profileId: pairedProfile, identity, ownerProfileId })
    return { ok: true, publisher_id: finalPublisher }
  }
}
