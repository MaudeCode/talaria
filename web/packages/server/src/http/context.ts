/**
 * Per-request state and response helpers (the Python `Handler` attributes plus
 * `api/helpers.j/t`). Every response goes through `send()`, which applies the
 * security headers, CSP report-only policy, sliding-session renewal, queued
 * cookies, and the structured access log.
 */
import type { BlobStore } from '../sessions/storage/blobs.js'
import type { Groups } from '../sessions/groups.js'
import { StartupTiming } from '../startup-timing.js'
import type { AsyncLocalStorage } from 'node:async_hooks'
import type { DnsLookup, PinnedFetch } from './pinned.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TLSSocket } from 'node:tls'
import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import type { ServerConfig } from '../config.js'
import { truthy } from '../config.js'
import { parseCookieHeader } from '../auth/cookies.js'
import type { AuthStore, SessionInfo } from '../auth/store.js'
import type { PersonAccess } from '../auth/person.js'
import type { SettingsStore } from '../settings.js'
import type { AssetCache, SpaShell } from '../spa.js'
import type { StartupGate } from '../startup.js'
import type { SessionService } from '../sessions/service.js'
import type { SessionStore } from '../sessions/store.js'
import type { SessionEventBus } from '../sessions/events.js'
import type { ProjectStore } from '../projects.js'
import type { WorkspaceRegistry } from '../workspace/workspaces.js'
import type { GitRunner } from '../workspace/git.js'
import type { RollbackStore } from '../workspace/rollback.js'
import type { UploadInbox } from '../workspace/upload.js'
import type { EscapeGrants } from '../workspace/escape.js'
import type { MediaAccessBase } from '../workspace/media.js'
import type { WorktreeLocks } from '../workspace/worktrees.js'
import type { Session } from '../sessions/session.js'
import type { SidecarLike } from '../sidecar/client.js'
import type { TurnRunner } from '../sessions/turn.js'
import type { SessionChannels, StreamRegistry } from '../sessions/streams.js'
import type { TalkCheckins } from '../sessions/talk-checkins.js'
import type { PendingPrompts } from '../sessions/pending.js'
import type { RunJournal } from '../sessions/journal.js'
import type { BackgroundActivity } from '../sessions/background-tasks.js'
import type { MessageQueues } from '../sessions/message-queue.js'
import type { PromptQueues } from '../sessions/prompt-queues.js'
import type { DecisionReviews } from '../sessions/decisions.js'
import type { Proposals } from '../sessions/proposals.js'
import type { ShowBlocks } from '../sessions/show.js'
import type { SecretRequests } from '../sessions/secret-requests.js'
import type { ConnectorOffers } from '../tools/connectors.js'
import type { StreamSlots } from '../api/sse-routes.js'
import type { BootstrapFeatures, ReleaseInfo, WhatsNewAnnouncement } from '@maudecode/talaria-web-contracts'
import { buildCspEnforcedPolicy, buildCspReportOnlyPolicy, cspExtras, CSP_REPORT_TO, type CspExtras } from './csp.js'
import { forwardedLogFields, rawPeerIsTrustedProxy, type CsrfFailure } from './origin.js'
import type { AgentConfig } from '../config/agent-config.js'
import type { ScreenService } from '../tools/screen.js'
import type { ProviderCatalog } from '../providers/catalog.js'
import type { ProfileService } from '../profiles/profiles.js'
import type { Onboarding } from '../onboarding.js'
import type { SkillsService } from '../tools/skills.js'
import type { SkillReplayService } from '../tools/skill-replay.js'
import type { McpService } from '../tools/mcp.js'
import type { WindowLimiter } from '../api/tools-router.js'
import type { CronService } from '../tools/crons.js'
import type { KanbanService } from '../tools/kanban.js'
import type { DashboardPlugins } from '../tools/dashboard-plugins.js'
import type { MeshyHost } from '../tools/meshy.js'
import type { ExtensionService } from '../tools/extensions.js'
import type { TerminalRegistry } from '../tools/terminal.js'
import type { OidcService } from '../auth/oidc.js'
import type { RelayService } from '../sessions/relay.js'
import type { NotificationHub } from '../sessions/notify/channel.js'
import type { ActivityStates } from '../sessions/notify/activity.js'
import type { WebPushChannel } from '../sessions/notify/web-push.js'
import type { CliSessionSource } from '../sessions/cli-sessions.js'
import type { CompletionDrain } from '../sessions/completions.js'
import type { HygieneTicker } from '../tools/hygiene.js'
import type { PruneAdvice } from '../tools/prune-advice.js'
import type { AgentRestores } from '../tools/agent-restore.js'
import type { AgentBackups } from '../tools/agent-backup.js'
import type { McpHealthProber } from '../tools/mcp-health.js'
import type { GatewayWatcherRegistry } from '../sessions/gateway-watcher.js'
import type { PasskeyStore } from '../auth/passkeys.js'
import type { UpdateService } from '../tools/updates.js'
import type { GatewayRestartQueue } from '../tools/gateway-restart.js'
import type { PluginWatch } from '../sidecar/plugin-watch.js'
import type { GatewayLifecycle } from '@maudecode/talaria-web-contracts'
import type { UpdateNotificationStore } from '../tools/update-notifications.js'

/**
 * A request target fit for logs: `token` query values (escape grants, media tokens) are masked. Keys are compared
 * decoded, as the query parser reads them, so `tok%65n=` cannot carry a token past the mask.
 */
export function loggedUrl(url: string | undefined): string {
  const target = url ?? ''
  const q = target.indexOf('?')
  if (q < 0) return target
  const query = target.slice(q + 1).split('&').map((part) => {
    const eq = part.indexOf('=')
    const key = eq < 0 ? part : part.slice(0, eq)
    let name = key
    try { name = decodeURIComponent(key.replaceAll('+', ' ')) } catch { /* malformed escapes stay raw */ }
    return name.trim().toLowerCase() === 'token' ? `${key}=***` : part
  })
  return `${target.slice(0, q + 1)}${query.join('&')}`
}

/** What `requestScope` binds for one request (the request context itself, or a session acting as its caller). */
export interface RequestScope {
  requestProfile: string | null; notificationOwner?: string; personAccess?: PersonAccess
  /** The HTTP auth gate's existing reconciled identity; absent for callers without a login. */
  trusted?: { reconciled?: SessionInfo | null }
  /** Session cookie signature results for this request (`AuthStore.verifySession`). */
  sessionSignatures?: Map<string, boolean>
}

export interface AppDeps {
  config: ServerConfig
  settings: SettingsStore
  auth: AuthStore
  startup: StartupGate
  /** The longest the bootstrap waits for its shell; past it the client reads the four routes itself. */
  // ponytail: fixed budget; a slow sidecar (profiles) must not hold the whole shell's first paint.
  shellBudgetMs: number
  spa: SpaShell
  /** Files under `static/` outside `dist/` (brand icons, extension SDK). */
  staticFiles: AssetCache
  release: ReleaseInfo
  /** The installed release's What's New announcement (`_whats_new.json`), null when it has none. */
  whatsNew: WhatsNewAnnouncement | null
  version: string
  /** Seconds since the epoch when the server started. */
  startedAt: number
  /** TAL-2663: this install's stable opaque identity (`<stateDir>/instance_id`). */
  instanceId: string
  log: (line: string) => void
  /** Bounded feedback-safe error entries; raw log payloads are never retained here. */
  recentErrors: () => readonly string[]
  /** Accept-loop counters for `/health`. */
  stats: { requestsTotal: number; lastRequestAt: number }
  /** Later checkpoints replace these seams with the real domains. */
  features: () => BootstrapFeatures
  /** The request's profile when called inside `requestScope.run`, else the process default. */
  activeProfile: () => string
  /** Binds `activeProfile()` to the request context for the whole handler (cookie, bound session, and later retags). */
  requestScope: AsyncLocalStorage<RequestScope>
  isRootProfile: (name: string) => boolean
  /** The agent's display name for a profile (`assistant_name`). */
  assistantName: (profile: string | null) => string
  onboardingCompleted: () => boolean
  /** Counts for `/health`: sessions and live runs (checkpoints 5/6). */
  health: () => { sessions: number; activeStreams: number; activeRuns: number; runs: Record<string, unknown>[]; lastRunFinishedAt: number | null }
  // ── session domain (checkpoint 5) ──
  sessions: SessionService
  sessionStore: SessionStore
  events: SessionEventBus
  projects: ProjectStore
  workspaces: WorkspaceRegistry
  /** Python `_is_isolated_profile_mode` / `_profiles_match` (profile domain, checkpoint 7). */
  isolatedProfileMode: () => boolean
  profilesMatch: (row: string | null | undefined, active: string | null | undefined) => boolean
  /** Agent config `worktree:` default for a profile. */
  worktreeDefault: (profile: string | null) => boolean
  /** Worktree creation goes through the Agent (sidecar method, checkpoint 5b). */
  worktrees: { create: (workspace: string) => Promise<{ path: string; branch: string; repo_root: string; created_at: number }> }
  /** `vscode:` block from config.yaml: command lookup and Docker path translation. */
  vscode: () => VsCodeConfig
  // ── files, git, media (checkpoint 5b) ──
  git: GitRunner
  rollback: RollbackStore
  uploads: UploadInbox
  /** Chat attachment bytes (TAL-1069): the local directory or an S3 bucket behind one port. */
  blobs: BlobStore
  /** Read-only grants for workspace symlinks that point outside the workspace (TAL-263). */
  escapeGrants: EscapeGrants
  /** The `/api/media` allow-list, shared with the transcript media projection (TAL-186). */
  mediaAccess: MediaAccessBase
  worktreeLocks: WorktreeLocks
  /** Commit-message generation (sidecar `aux.complete`); rejects with `GitWorkspaceError` when no model is available. */
  commitMessage: (session: Session, systemPrompt: string, userPrompt: string) => Promise<string>
  // ── chat runtime (checkpoint 6) ──
  sidecar: () => SidecarLike | null
  turns: TurnRunner
  registry: StreamRegistry
  channels: SessionChannels
  talkCheckins: TalkCheckins
  pending: PendingPrompts
  journal: RunJournal
  background: BackgroundActivity
  connectorOffers: ConnectorOffers
  promptQueues: PromptQueues
  messageQueues: MessageQueues
  decisions: DecisionReviews
  proposals: Proposals
  show: ShowBlocks
  secrets: SecretRequests
  groups: Groups
  streamSlots: StreamSlots
  /** How long a feed with no natural end runs before it ends cleanly (`SSE_STREAM_LEASE_MS`). */
  streamLeaseMs: number
  /** How often an idle session stream looks for a change of its chat (`SSE_HEARTBEAT_INTERVAL_MS`). */
  sessionCheckMs: number
  commandSlots: StreamSlots
  // ── settings, profiles, providers, onboarding (checkpoint 7a) ──
  /** Home directory for a logical profile name (root aliases and invalid names clamp to the base home). */
  profileHome: (name: string) => string
  /** TAL-2380: each profile's Bot Screen: its `screen` view, viewers and control. */
  screens: ScreenService
  agentConfig: AgentConfig
  catalog: ProviderCatalog
  profiles: ProfileService
  onboarding: Onboarding
  /** Running Agent version from the sidecar handshake, else the pinned version. */
  agentVersion: () => string
  /** Passkey credentials are dropped when password auth is cleared. */
  clearPasskeys: () => void | Promise<void>
  // ── tools (checkpoint 7b) ──
  skills: SkillsService
  /** TAL-1563: bounded saved-check replay jobs. */
  skillReplays: SkillReplayService
  mcp: McpService
  nowSeconds: () => number
  /** `/api/system/health` `webui_runtime` block (process counters). */
  runtimeDiagnostics: () => Record<string, unknown>
  /** `/api/shutdown`: SIGINT the process shortly after the response is flushed. */
  requestShutdown: () => void
  /** Self-update: exit with the supervisor's restart code once active chat work drains (ticket §13). */
  requestRestart: () => void
  updates: UpdateService
  updateNotifications: UpdateNotificationStore
  /** TAL-1274: the Agent's low-disk session auto-prune question, per profile. */
  pruneAdvice: PruneAdvice
  /** TAL-2661: the owner's one native Agent-home backup and its private archive. */
  agentBackups: AgentBackups
  agentRestores: AgentRestores
  /** TAL-953: the post-update gateway restart that waits for the gateway to go idle. */
  gatewayRestarts: GatewayRestartQueue
  /** TAL-3134: restarts the sidecar once idle after installed plugins change on disk; null without a sidecar. */
  pluginWatch: PluginWatch | null
  /** TAL-1627: whether Web's local gateway CLI controls the Gateway it monitors for the profile at this home. */
  gatewayLifecycle: (profileHome: string) => Promise<GatewayLifecycle>
  cspLimiter: WindowLimiter
  clientEventLimiter: WindowLimiter
  ttsLimiter: WindowLimiter
  /** Detached sidecar work for a profile (`null` = root): profile deletion is refused until the returned release runs. */
  profileActivity: (profile: string | null) => () => void
  fetch: typeof fetch
  /** Vetted outbound (`http/pinned.ts`): DNS answers are checked and the connection is pinned to them. */
  dnsLookup: DnsLookup
  pinnedFetch: PinnedFetch
  // ── workers (checkpoint 7h) ──
  completions: CompletionDrain
  hygiene: HygieneTicker
  mcpHealth: McpHealthProber
  // ── state.db projection and gateway watcher (checkpoint 7f) ──
  cliSessions: CliSessionSource
  gatewayWatchers: GatewayWatcherRegistry
  // ── Talaria Relay (checkpoint 7e) ──
  relay: RelayService
  webPush: WebPushChannel
  notifications: NotificationHub
  /** The per-profile activity rows every notification channel and `GET /api/activity/summary` read. */
  activity: ActivityStates
  // ── OIDC and passkeys (checkpoint 7d) ──
  oidc: OidcService
  passkeys: PasskeyStore
  /** Python `_native_oidc_start_rate_limited`: 10 starts per client IP per 60 s. */
  nativeOidcLimiter: WindowLimiter
  /** TAL-2206: browser `/api/auth/oidc/start`, the same policy and client key as native starts. */
  browserOidcLimiter: WindowLimiter
  /** TAL-2221: public `/api/auth/passkey/options`, 10 per client per 60 s, so a client cannot churn the challenge store. */
  passkeyOptionsLimiter: WindowLimiter
  // ── crons, kanban, extensions, terminal (checkpoint 7c) ──
  crons: CronService
  kanban: KanbanService
  extensions: ExtensionService
  dashboardPlugins: DashboardPlugins
  /** TAL-1514: Meshy previews and gallery over the reviewed native plugin. */
  meshy: MeshyHost
  terminals: TerminalRegistry
}

export interface VsCodeConfig {
  configuredCommand: string
  command: () => string | null
  translate: (path: string) => string
}

export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
export function validProfileName(name: string): boolean {
  return name === 'default' || PROFILE_ID_RE.test(name)
}

export type HeaderMap = Record<string, string | string[]>

export interface SendOptions {
  status?: number
  headers?: HeaderMap
  body?: Buffer | string
  /** Emit the security-header set (Python `_security_headers`). */
  security?: boolean
  /** Gzip bodies over 1 KiB when the client accepts it. */
  gzip?: boolean
}

/** WHATWG-resolved pathname (dot segments collapsed) without a trailing slash; `/` stays `/`. */
export function normalizeRequestPath(raw: string): string {
  let path: string
  // One leading slash: a target starting `//` or `/\` would otherwise parse as a host (`//api/x` → host `api`, path `/x`).
  try { path = new URL(raw.replace(/^[/\\]*/, '/'), 'http://placeholder').pathname } catch { path = '/' }
  path = path.replace(/\/{2,}/g, '/')
  return path.length > 1 ? path.replace(/\/+$/, '') : path
}

export class RequestContext {
  readonly req: IncomingMessage
  readonly res: ServerResponse
  readonly deps: AppDeps
  readonly method: string
  /** Raw request path, not normalised (Python `urlparse` semantics, so `/assets/../x` stays a traversal probe). */
  readonly path: string
  readonly search: string
  private queryParams: URLSearchParams | null = null
  readonly startedAtMs = Date.now()
  readonly startupTiming: StartupTiming | undefined
  private closeStartupGuards: (() => void) | undefined
  readonly peer: string
  pendingCookies: string[] = []
  authRefreshCookie: string | null = null
  requestProfile: string | null = null
  notificationOwner?: string
  /** TAL-48: the request's session authority while person isolation is on (set by the auth gate). */
  personAccess?: PersonAccess
  csrfFailure: CsrfFailure = null
  /** Headers a `RawResponse` asks the oRPC layer to add. */
  extraResponseHeaders: Record<string, string> = {}
  /** Set by a procedure whose ETag matched `If-None-Match`; the root interceptor turns the response into a bodiless 304. */
  notModified = false
  trusted: { reconciled?: SessionInfo | null; info?: SessionInfo | null; cookieValue?: string | null; rejected?: boolean } = {}
  readonly sessionSignatures = new Map<string, boolean>()
  readonly cspExtras: CspExtras
  private cookieMap: Map<string, string> | null = null
  private finished = false
  private disconnect: AbortController | null = null

  constructor(req: IncomingMessage, res: ServerResponse, deps: AppDeps) {
    this.req = req
    this.res = res
    this.deps = deps
    this.method = (req.method ?? 'GET').toUpperCase()
    const raw = req.url ?? '/'
    const hash = raw.indexOf('#')
    const target = hash >= 0 ? raw.slice(0, hash) : raw
    const q = target.indexOf('?')
    // One canonical path for the auth gate, CSRF, and routing: dot segments resolved and the trailing slash dropped, so
    // `/api/share/create/` can never reach a handler under a different gate decision than `/api/share/create`.
    this.path = normalizeRequestPath(q >= 0 ? target.slice(0, q) : target)
    this.search = q >= 0 ? target.slice(q) : ''
    if (this.method === 'POST' && ['/api/chat/start', '/api/chat', '/api/chat/steer'].includes(this.path)) {
      this.startupTiming = new StartupTiming(deps.log)
      this.startupTiming.observe('request_receipt')
      this.closeStartupGuards = this.startupTiming.begin('request_guards')
    }
    this.peer = req.socket.remoteAddress ?? ''
    this.cspExtras = cspExtras(deps.config.env, (line) => { deps.log(`[webui] WARNING: ${line}`) })
  }

  enterChatStart(): void { this.closeStartupGuards?.(); this.closeStartupGuards = undefined }

  /**
   * TAL-3094: aborts once the client goes away before the response ends. The request stream's own `close` says nothing
   * here: Node emits it as soon as a POST body has been read.
   */
  get disconnectSignal(): AbortSignal {
    if (this.disconnect) return this.disconnect.signal
    const controller = this.disconnect = new AbortController()
    const res = this.res
    if (res.destroyed && !res.writableEnded) { controller.abort(); return controller.signal }
    const closed = (): void => { if (!res.writableEnded) controller.abort() }
    res.once('close', closed)
    res.once('finish', () => { res.off('close', closed) })
    return controller.signal
  }

  get query(): URLSearchParams {
    this.queryParams ??= new URLSearchParams(this.search)
    return this.queryParams
  }

  header(name: string): string | undefined {
    const value = this.req.headers[name.toLowerCase()]
    return Array.isArray(value) ? value[0] : value
  }

  headerAll(name: string): string[] {
    const value = this.req.headers[name.toLowerCase()]
    if (value === undefined) return []
    return Array.isArray(value) ? value : [value]
  }

  get cookies(): Map<string, string> {
    this.cookieMap ??= parseCookieHeader(this.header('cookie'))
    return this.cookieMap
  }

  /** The raw auth cookie value, if present. */
  authCookie(): string | null {
    return this.cookies.get(this.deps.auth.cookieName()) ?? null
  }

  acceptsGzip(): boolean {
    return acceptsEncoding(this.header('accept-encoding'), 'gzip')
  }

  /** Python `_is_secure_context`: env override, direct TLS, opt-in forwarded proto. */
  isSecureContext(): boolean {
    const env = (this.deps.config.env.TALARIA_WEB_SECURE ?? '').trim().toLowerCase()
    if (['1', 'true', 'yes'].includes(env)) return true
    if (['0', 'false', 'no'].includes(env)) return false
    if ((this.req.socket as TLSSocket).encrypted) return true
    if (truthy(this.deps.config.env.TALARIA_WEB_TRUST_FORWARDED_PROTO) && this.header('x-forwarded-proto') === 'https') return true
    return false
  }

  queueCookie(header: string): void {
    if (header) this.pendingCookies.push(header)
  }

  /** Sliding renewal on a successful response (Python `refresh_session_for_response`), also before the oRPC adapter writes one. */
  async refreshSessionForResponse(status: number): Promise<void> {
    const cookieValue = this.authRefreshCookie
    this.authRefreshCookie = null
    if (!cookieValue || status < 200 || status >= 400) return
    const auth = this.deps.auth
    if (!auth.sessionNeedsExtension(cookieValue, auth.resolveSessionTtl()) || !(await auth.resolveSessionSliding())) return
    // The sliding read refreshed the settings snapshot: renew with the TTL it holds.
    const ttl = auth.resolveSessionTtl()
    if (auth.extendSession(cookieValue, ttl)) this.queueCookie(this.authCookieHeader(cookieValue, ttl))
  }

  authCookieHeader(cookieValue: string, ttl?: number): string {
    const auth = this.deps.auth
    const parts = [`${auth.cookieName()}=${cookieValue}`, 'HttpOnly', `Max-Age=${ttl ?? auth.resolveSessionTtl()}`, 'Path=/', 'SameSite=Lax']
    if (this.isSecureContext()) parts.push('Secure')
    return parts.join('; ')
  }

  /** `frameable`: the same-origin app may frame this response (a sandboxed panel document). */
  securityHeaders(opts: { frameable?: boolean } = {}): HeaderMap {
    return {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': opts.frameable ? 'SAMEORIGIN' : 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': buildCspEnforcedPolicy(this.cspExtras, opts.frameable ? "'self'" : "'none'"),
      'Permissions-Policy': 'camera=(), microphone=(self), geolocation=(), clipboard-write=(self)',
    }
  }

  /** The report-only twin mirrors the default policy, so a response that pins its own CSP instead (a sandboxed,
   * frameable preview) skips it; its `frame-ancestors 'none'` would report every framing of the preview. */
  private reportOnlyPolicy(headers: HeaderMap, security: boolean): void {
    if (!security && headers['Content-Security-Policy']) return
    headers['Content-Security-Policy-Report-Only'] = buildCspReportOnlyPolicy(this.cspExtras)
    headers['Report-To'] = CSP_REPORT_TO
  }

  async send(opts: SendOptions): Promise<void> {
    if (this.finished) return
    this.finished = true
    const status = opts.status ?? 200
    await this.refreshSessionForResponse(status)
    const security = opts.security ?? true
    const headers = this.baseHeaders(opts.headers, security)
    let body = opts.body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8')
    if (opts.gzip) {
      const encoded = await encodeJsonResponse(body, this.header('accept-encoding')).catch((error: unknown) => {
        this.res.destroy(error instanceof Error ? error : new Error(String(error)))
        throw error
      })
      body = encoded.body
      if (encoded.gzipped) headers['Content-Encoding'] = 'gzip'
      const vary = Array.isArray(headers.Vary) ? headers.Vary.join(', ') : headers.Vary
      headers.Vary = vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding'
    }
    if (this.res.destroyed) return
    headers['Content-Length'] = String(body.length)
    this.writeHead(status, headers, security)
    this.res.end(this.method === 'HEAD' ? undefined : body)
    this.logRequest(status)
  }

  /** The security set (unless `security` is false) under the caller's headers. */
  private baseHeaders(headers: HeaderMap | undefined, security: boolean): HeaderMap {
    return { ...(security ? this.securityHeaders() : {}), ...headers }
  }

  /** Writes the head with the report-only policy and the queued cookies after the caller's own. */
  private writeHead(status: number, headers: HeaderMap, security: boolean): void {
    this.reportOnlyPolicy(headers, security)
    const cookies = [...(Array.isArray(headers['Set-Cookie']) ? headers['Set-Cookie'] : headers['Set-Cookie'] ? [headers['Set-Cookie']] : []), ...this.pendingCookies]
    this.pendingCookies = []
    if (cookies.length) headers['Set-Cookie'] = cookies
    this.res.writeHead(status, headers)
  }

  /** Stream a body with backpressure (large file spans); headers and cookies are applied like `send`, the stream owns its source. */
  async sendStream(opts: { status?: number; headers?: HeaderMap; security?: boolean }, body: NodeJS.ReadableStream & { destroy?: (error?: Error) => void }): Promise<void> {
    if (this.finished) return
    this.finished = true
    const status = opts.status ?? 200
    await this.refreshSessionForResponse(status)
    if (this.res.destroyed) { body.destroy?.(); return }
    const security = opts.security ?? true
    this.writeHead(status, this.baseHeaders(opts.headers, security), security)
    if (this.method === 'HEAD') { body.destroy?.(); this.res.end(); this.logRequest(status); return }
    this.res.on('close', () => { body.destroy?.() })
    body.on('error', () => { this.res.destroy() })
    body.pipe(this.res)
    this.logRequest(status)
  }

  logRequest(status: number): void {
    this.closeStartupGuards?.()
    if (this.startupTiming) {
      this.startupTiming.observe('acknowledgement')
      this.startupTiming.emit('acknowledgement', status >= 500 ? 'error' : status >= 400 ? 'refused' : 'ok')
      if (status >= 400) this.startupTiming.finish(status >= 500 ? 'error' : 'refused')
      else if (this.closeStartupGuards) this.startupTiming.finish('noop')
    }
    const record: Record<string, unknown> = {
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      remote: this.peer || '-',
      method: this.method,
      path: loggedUrl(this.req.url) || '-',
      status,
      ...(this.startupTiming ? { trace_id: this.startupTiming.traceId } : {}),
      ms: Math.round((Date.now() - this.startedAtMs) * 10) / 10,
    }
    const env = this.deps.config.env
    const forwarded = forwardedLogFields(this.headerAll('x-forwarded-for'), this.peer, env)
    Object.assign(record, forwarded)
    if ('forwarded_for_ignored' in forwarded && truthy(env.TALARIA_WEB_TRUST_FORWARDED_FOR) && !rawPeerIsTrustedProxy(this.peer, env) &&
      !untrustedForwardingWarned.has(this.deps)) {
      untrustedForwardingWarned.add(this.deps)
      this.deps.log(`[webui] warning: ignoring X-Forwarded-For from ${JSON.stringify(this.peer.slice(0, 64))}, which is not in TALARIA_WEB_TRUSTED_PROXY_CIDRS; ` +
        'add the proxy address there to log its clients. Requests that lose the header carry forwarded_for_ignored. Shown once.')
    }
    this.deps.log(`[webui] ${JSON.stringify(record)}`)
  }

  /** Called by the pipeline for responses written outside `send()` (oRPC). */
  markFinished(status: number): void {
    if (this.finished) return
    this.finished = true
    this.logRequest(status)
  }

  get isFinished(): boolean {
    return this.finished
  }

  async json(payload: unknown, opts: { status?: number; headers?: HeaderMap; security?: boolean; etag?: string; pretty?: boolean } = {}): Promise<void> {
    const status = opts.status ?? 200
    if (opts.etag && status === 200 && ifNoneMatchMatches(this.header('if-none-match') ?? '', opts.etag)) {
      await this.send({ status: 304, headers: { ETag: opts.etag, 'Cache-Control': 'no-store', ...opts.headers }, security: opts.security ?? true })
      return
    }
    const body = opts.pretty === true ? JSON.stringify(payload, null, 2) : JSON.stringify(payload)
    const headers: HeaderMap = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...opts.headers }
    if (opts.etag) headers.ETag = opts.etag
    await this.send({ status, headers, body, gzip: true, security: opts.security ?? true })
  }

  /** Bare `{"error":...}` responses the Python auth gate wrote without the security-header set. */
  async rawJson(status: number, payload: unknown, headers: HeaderMap = {}): Promise<void> {
    await this.send({ status, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload), security: false })
  }

  async text(body: string | Buffer, opts: { status?: number; contentType?: string; headers?: HeaderMap } = {}): Promise<void> {
    await this.send({ status: opts.status ?? 200, headers: { 'Content-Type': opts.contentType ?? 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...opts.headers }, body })
  }

  async redirect(location: string, opts: { status?: number; headers?: HeaderMap; security?: boolean } = {}): Promise<void> {
    await this.send({ status: opts.status ?? 302, headers: { Location: location, ...opts.headers }, security: opts.security ?? true })
  }

  /** The request body as bytes, bounded by `maxBytes`. */
  async readRawBody(maxBytes: number): Promise<Buffer> {
    const rawLength = this.header('content-length')
    const length = rawLength === undefined ? 0 : Number(rawLength)
    if (!Number.isInteger(length) || length < 0) throw new BodyError(`Invalid Content-Length: ${JSON.stringify(rawLength)}`)
    if (length > maxBytes) throw new BodyError(`Request body too large (${length} bytes, max ${maxBytes})`)
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of this.req) {
      const buf = chunk as Buffer
      total += buf.length
      if (total > maxBytes) throw new BodyError(`Request body too large (${total} bytes, max ${maxBytes})`)
      chunks.push(buf)
    }
    return Buffer.concat(chunks)
  }

  /** Read and JSON-parse the request body as an object (Python `read_body`, 20 MiB cap). */
  async readJsonBody(maxBytes = 20 * 1024 * 1024): Promise<Record<string, unknown>> {
    const raw = (await this.readRawBody(maxBytes)).toString('utf8')
    if (!raw.trim()) return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new BodyError('Invalid JSON body')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BodyError('JSON body must be an object')
    return parsed as Record<string, unknown>
  }
}

export class BodyError extends Error {
  constructor(message: string, readonly status = 413) { super(message) }
}

/** RFC 7232 3.2 weak comparison; `W/` prefixes are ignored on both sides. */
export function ifNoneMatchMatches(headerValue: string, etag: string): boolean {
  if (!headerValue || !etag) return false
  if (headerValue.trim() === '*') return true
  const strip = (v: string) => (v.startsWith('W/') ? v.slice(2) : v)
  const current = strip(etag)
  return headerValue.split(',').map((c) => c.trim()).filter(Boolean).some((c) => strip(c) === current)
}

/**
 * RFC 9110 `Accept-Encoding` negotiation for one coding: a listed coding with `q=0` (or `*;q=0` with the coding
 * unlisted) is unacceptable; a plain listing or a positive quality accepts it.
 */
export function acceptsEncoding(header: string | undefined, coding: string): boolean {
  if (!header) return false
  let wildcard: number | null = null
  for (const part of header.split(',')) {
    const [rawName = '', ...params] = part.trim().split(';')
    const name = rawName.trim().toLowerCase()
    if (!name) continue
    let q = 1
    for (const param of params) {
      const [key = '', value = ''] = param.split('=')
      if (key.trim().toLowerCase() === 'q') { const parsed = Number.parseFloat(value.trim()); q = Number.isFinite(parsed) ? parsed : 0 }
    }
    if (name === coding) return q > 0
    if (name === '*') wildcard = q
  }
  return wildcard !== null && wildcard > 0
}

const gzipAsync = promisify(gzip)
/** Apps (one per process outside tests) that already warned about an untrusted proxy's X-Forwarded-For. */
const untrustedForwardingWarned = new WeakSet<object>()

/** Encode already-serialized JSON bytes, including oRPC output, without blocking the event loop on gzip. */
export async function encodeJsonResponse(payload: Buffer, acceptEncoding: string | undefined): Promise<{ body: Buffer; gzipped: boolean }> {
  if (payload.length <= 1024 || !acceptsEncoding(acceptEncoding, 'gzip')) return { body: payload, gzipped: false }
  return { body: await gzipAsync(payload, { level: 6 }), gzipped: true }
}
