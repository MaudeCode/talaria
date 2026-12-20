/**
 * The request auth gate (Python `api/auth.check_auth` and friends): public
 * paths, trusted-header session reconciliation, owner-only routes, profile
 * binding, CSRF, and the login redirect with a safe `next`.
 */
import { updateNotificationOwner } from '../tools/update-notifications.js'
import { truthy } from '../config.js'
import { formatSetCookie } from './cookies.js'
import { COOKIE_NAME_RE } from './cookies.js'
import { CSRF_HEADER_NAME, SIGNED_OUT_MARKER_TTL, type SessionInfo } from './store.js'
import { PERSON_ISOLATION_VERSION, personIdentity, personIsolationEnabled } from './person.js'
import { validProfileName, type AppDeps, type RequestContext } from '../http/context.js'
import { checkSameOriginBrowserRequest, isBrowserUnsafeRequest, rawPeerIsTrustedProxy } from '../http/origin.js'
import type { AuthStatus } from '@maudecode/talaria-web-contracts'
import { PREVIEW_PREFIX } from '../workspace/preview.js'
import { SHOW_FRAME_PREFIX } from '../sessions/show.js'

export const PUBLIC_PATHS = new Set([
  '/login', '/health', '/favicon.ico', '/sw.js',
  '/api/bootstrap',
  '/api/auth/login', '/api/auth/status',
  '/api/auth/oidc/start', '/api/auth/oidc/callback',
  '/api/auth/oidc/native/start', '/api/auth/oidc/native/exchange', '/api/auth/oidc/native/cancel',
  '/api/auth/passkey/options', '/api/auth/passkey/login',
  '/share',
  '/manifest.json', '/manifest.webmanifest',
  '/session/manifest.json', '/session/manifest.webmanifest',
])

export const OPERATOR_ONLY_PATHS = new Set([
  '/api/model/auxiliary/delegation',
  '/api/profile/import', '/api/profile/import/result', '/api/profile/import/preview', '/api/profile/import/apply',
  '/api/kanban/dispatch',
  '/api/shutdown', '/api/health/restart', '/api/updates/apply', '/api/updates/force', '/api/updates/clear_lock',
  '/api/plugins/settings', '/api/plugins/update', '/api/plugins/update-all', '/api/plugins/auto-update', '/api/plugins/enabled', '/api/plugins/install', '/api/plugins/oauth/redirect', '/api/plugins/oauth/logout', '/api/plugins/idle-task',
  '/api/extensions/toggle', '/api/extensions/sidecar-proxy-consent', '/api/extensions/install', '/api/extensions/uninstall',
  '/api/gateway/start', '/api/gateway/stop', '/api/gateway/restart', '/api/profile/create', '/api/profile/update', '/api/profile/delete', '/api/profile/avatar',
  '/api/auth/passkey/register/options', '/api/auth/passkey/register', '/api/auth/passkey/delete', '/api/auth/passkeys',
  // TAL-259: recovery acts on every session on the server.
  '/api/session/recovery/audit', '/api/session/recovery/repair-safe',
  // TAL-2201: these re-point a profile's model endpoint, write provider credentials, or make the server fetch a URL.
  '/api/onboarding/setup', '/api/onboarding/probe', '/api/onboarding/complete', '/api/providers/self-hosted', '/api/providers/delete', '/api/env-keys/delete', '/api/dashboard/config',
  // TAL-2661: the archive holds every profile's state and credentials.
  '/api/agent-backup',
])

/**
 * TAL-2201: every route under these prefixes is owner-only. The host terminal runs a shell outside the agent's approval
 * cards and the profile's toolsets; a device-code sign-in saves a provider credential. TAL-2380: the agent's screen shows
 * what it works on and, taken over, drives its desktop as the agent's user.
 */
export const OPERATOR_ONLY_PREFIXES = ['/api/terminal/', '/api/onboarding/oauth/', '/api/groups/', '/api/screen/', '/api/agent-backup/']

/**
 * TAL-2201: reads stay open, every other method is owner-only. An MCP server's `command` runs on the host with the next
 * chat; `POST /api/providers` and `POST /api/speech/voice/key` (TAL-2854) write a provider key. `POST /api/speech/voice` picks the
 * engine `/api/tts` runs, a paid or host-command one included; `POST /api/media-models` (TAL-3243) picks the image or video
 * generation model, a premium one included. Non-owners propose MCP servers through `/api/proposals`.
 */
export const OPERATOR_ONLY_WRITES = { paths: ['/api/mcp/servers', '/api/providers', '/api/env-keys', '/api/speech/voice', '/api/speech/voice/key', '/api/media-models'], prefixes: ['/api/mcp/servers/'] }

/** Whether `method path` needs owner authority; `path` is the gate's normalized request path. */
export function isOperatorOnly(method: string, path: string): boolean {
  if (OPERATOR_ONLY_PATHS.has(path) || path === '/api/groups' || OPERATOR_ONLY_PREFIXES.some((prefix) => path.startsWith(prefix))) return true
  if (method === 'GET' || method === 'HEAD') return false
  return OPERATOR_ONLY_WRITES.paths.includes(path) || OPERATOR_ONLY_WRITES.prefixes.some((prefix) => path.startsWith(prefix))
}

// `/api/process-complete-ack` only answers 410: an old tab without a token learns the replacement instead of a 403.
const CSRF_EXEMPT_PATHS = new Set(['/api/auth/login', '/api/auth/passkey/options', '/api/auth/passkey/login', '/api/csp-report', '/api/process-complete-ack'])
export const PROFILE_COOKIE_NAME = 'hermes_profile'

export function isPublicPath(path: string): boolean {
  return (
    PUBLIC_PATHS.has(path) ||
    path.startsWith('/share/') ||
    (path.startsWith('/api/share/') && path !== '/api/share/create' && path !== '/api/share/revoke') ||
    // The HTML preview frame is sandboxed and sends no cookie; its signed path grant authorizes it (TAL-566).
    path.startsWith(PREVIEW_PREFIX) ||
    // TAL-1968: a `show` HTML frame is sandboxed and sends no cookie; its signed grant authorizes it.
    path.startsWith(SHOW_FRAME_PREFIX) ||
    // The opaque extension frame's cookie-free assets carry a revocable static-only grant.
    path.startsWith('/agent-dashboard-plugins/') ||
    path.startsWith('/static/') ||
    path.startsWith('/assets/') ||
    path.startsWith('/session/static/')
  )
}

export function isCsrfExemptPath(path: string): boolean {
  return CSRF_EXEMPT_PATHS.has(path)
}

// ── profile cookie ────────────────────────────────────────────────────────

export function profileCookieName(ctx: RequestContext): string {
  const env = ctx.deps.config.env
  const name = (env.TALARIA_WEB_PROFILE_COOKIE_NAME ?? '').trim()
  if (name) return name
  const legacy = (env.WEBUI_PROFILE_COOKIE_NAME ?? '').trim()
  if (legacy) {
    ctx.deps.auth.warnOnce('legacy-profile-cookie', 'WEBUI_PROFILE_COOKIE_NAME is deprecated; use TALARIA_WEB_PROFILE_COOKIE_NAME instead.')
    return legacy
  }
  return PROFILE_COOKIE_NAME
}

/** The authenticated active-profile cookie value, or null (Python `get_profile_cookie`). */
export async function getProfileCookie(ctx: RequestContext): Promise<string | null> {
  const raw = ctx.cookies.get(profileCookieName(ctx))
  if (!raw) return null
  if (await ctx.deps.auth.isAuthEnabled()) {
    const value = ctx.deps.auth.verifyProfileCookieValue(raw, ctx.authCookie(), validProfileName)
    return value && validProfileName(value) ? value : null
  }
  return validProfileName(raw) ? raw : null
}

/** `Set-Cookie` for the active profile; signed to the session when auth is on. */
export async function buildProfileCookie(ctx: RequestContext, name: string, sessionCookieValue?: string | null): Promise<string> {
  let value = name
  const auth = ctx.deps.auth
  if (sessionCookieValue !== undefined && sessionCookieValue !== null) value = auth.signProfileCookieValue(name, sessionCookieValue)
  else if (await auth.isAuthEnabled()) value = auth.signProfileCookieValue(name, ctx.authCookie())
  return formatSetCookie(profileCookieName(ctx), value, { path: '/', httpOnly: true, sameSite: 'Lax' })
}

export function clearProfileCookieHeader(ctx: RequestContext): string {
  return formatSetCookie(profileCookieName(ctx), '', { path: '/', httpOnly: true, sameSite: 'Lax', maxAge: '0' })
}

export function clearAuthCookieHeader(ctx: RequestContext): string {
  return formatSetCookie(ctx.deps.auth.cookieName(), '', { httpOnly: true, path: '/', sameSite: 'Lax', maxAge: '0' })
}

// ── sign-out marker (TAL-2930) ────────────────────────────────────────────

function signedOutMarkerName(ctx: RequestContext): string {
  return `${ctx.deps.auth.cookieName()}_signed_out`
}

/** `Set-Cookie` starting the browser's sign-out window, or with `clear` ending it. */
export function signedOutMarkerHeader(ctx: RequestContext, clear = false): string {
  const value = clear ? '' : ctx.deps.auth.signedOutMarker()
  return formatSetCookie(signedOutMarkerName(ctx), value, { httpOnly: true, path: '/', sameSite: 'Lax', maxAge: clear ? '0' : String(SIGNED_OUT_MARKER_TTL), secure: ctx.isSecureContext() })
}

/** Whether this browser signed out within the window; a forged, stale or missing marker is none. */
export function hasSignedOutMarker(ctx: RequestContext): boolean {
  return ctx.deps.auth.signedOutMarkerValid(ctx.cookies.get(signedOutMarkerName(ctx)))
}

/** Every deliberate sign-in sets its session cookie here, which also ends a sign-out window the browser still carries. */
export function queueSignInCookie(ctx: RequestContext, cookieValue: string): void {
  ctx.queueCookie(ctx.authCookieHeader(cookieValue))
  if (ctx.cookies.get(signedOutMarkerName(ctx)) !== undefined) ctx.queueCookie(signedOutMarkerHeader(ctx, true))
}

// ── profiles ──────────────────────────────────────────────────────────────

export function activeProfileName(ctx: RequestContext): string {
  return ctx.deps.isolatedProfileMode() ? ctx.deps.activeProfile() : ctx.requestProfile ?? ctx.deps.activeProfile()
}

export function profilesMatch(ctx: RequestContext, rowProfile: string | null | undefined, activeProfile: string | null | undefined): boolean {
  const row = rowProfile ?? 'default'
  const active = activeProfile ?? 'default'
  if (row === active) return true
  return ctx.deps.isRootProfile(row) && ctx.deps.isRootProfile(active)
}

function requestProfileMatchesBound(ctx: RequestContext, boundProfile: string | null): boolean {
  if (!boundProfile) return true
  return profilesMatch(ctx, boundProfile, activeProfileName(ctx))
}

// ── trusted-header auth ───────────────────────────────────────────────────

function trustedAuthHeaderName(ctx: RequestContext): string | null {
  const name = (ctx.deps.config.env.TALARIA_WEB_TRUSTED_AUTH_HEADER ?? '').trim()
  if (!name) return null
  if (!COOKIE_NAME_RE.test(name)) {
    ctx.deps.auth.warnOnce('trusted-auth-header', `Ignoring invalid TALARIA_WEB_TRUSTED_AUTH_HEADER=${JSON.stringify(name)}; trusted-header auth rejects every request`)
    return null
  }
  return name
}

export function trustedGroupProfileMap(ctx: RequestContext): Record<string, string> | null {
  const raw = (ctx.deps.config.env.TALARIA_WEB_GROUP_PROFILE_MAP ?? '').trim()
  if (!raw) return null
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    ctx.deps.auth.warnOnce('trusted-group-map', 'Ignoring invalid TALARIA_WEB_GROUP_PROFILE_MAP JSON; trusted-header auth falls back to default profile binding')
    return {}
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    ctx.deps.auth.warnOnce('trusted-group-map-type', 'Ignoring non-dict TALARIA_WEB_GROUP_PROFILE_MAP; trusted-header auth falls back to default profile binding')
    return {}
  }
  const mapping: Record<string, string> = {}
  for (const [group, profile] of Object.entries(data as Record<string, unknown>)) {
    const groupName = group.trim()
    const profileName = typeof profile === 'string' ? profile.trim() : typeof profile === 'number' ? String(profile) : ''
    if (!groupName || !profileName) {
      ctx.deps.auth.warnOnce('trusted-group-map-entry', 'Ignoring invalid entry in TALARIA_WEB_GROUP_PROFILE_MAP; trusted-header auth falls back to default profile binding')
      continue
    }
    mapping[groupName] = profileName
  }
  return mapping
}

export function trustedGroupsHeaderValue(ctx: RequestContext): string[] {
  const env = ctx.deps.config.env
  const headerName = (env.TALARIA_WEB_TRUSTED_GROUPS_HEADER ?? '').trim()
  if (!headerName) return []
  // Only the last field: the one the proxy nearest this server wrote. A proxy that appends keeps client-sent fields before it.
  const raw = ctx.req.headersDistinct[headerName.toLowerCase()]?.at(-1) ?? ''
  if (!raw) return []
  let normalized = raw.replace(/\n/g, ',')
  if (truthy(env.TALARIA_WEB_TRUSTED_GROUPS_PIPE_SEPARATOR)) normalized = normalized.replace(/\|/g, ',')
  return normalized.split(',').map((p) => p.trim()).filter(Boolean)
}

function trustedAuthUsername(ctx: RequestContext): string | null {
  const headerName = trustedAuthHeaderName(ctx)
  if (!headerName) return null
  return (ctx.header(headerName) ?? '').trim() || null
}

function trustedAuthBoundProfile(ctx: RequestContext): string | null {
  const mapping = trustedGroupProfileMap(ctx)
  if (mapping === null) return null
  const groups = new Set(trustedGroupsHeaderValue(ctx))
  for (const [group, profile] of Object.entries(mapping)) if (groups.has(group)) return profile
  return 'default'
}

function remember(ctx: RequestContext, info: SessionInfo | null, cookieValue?: string | null): SessionInfo | null {
  ctx.notificationOwner = updateNotificationOwner(info)
  ctx.trusted.reconciled = info
  if (info?.auth_type === 'trusted') {
    ctx.trusted.info = info
    ctx.trusted.cookieValue = cookieValue ?? null
  }
  return info
}

async function applyBoundSessionProfile(ctx: RequestContext, boundProfile: string | null, cookieValue: string, issue = true): Promise<void> {
  if (boundProfile === null) return
  ctx.requestProfile = boundProfile
  if (issue && (await getProfileCookie(ctx)) !== boundProfile) ctx.queueCookie(await buildProfileCookie(ctx, boundProfile, cookieValue))
}

/**
 * Reconcile the request's session with the trusted proxy identity (Python `ensure_trusted_auth_session`). With
 * `mint: false` (TAL-2930) it only reports a trusted session that still matches the proxy, username and profile: it
 * never creates, replaces, invalidates or re-signs one.
 */
export async function ensureTrustedAuthSession(ctx: RequestContext, { mint = true }: { mint?: boolean } = {}): Promise<SessionInfo | null> {
  if ('reconciled' in ctx.trusted) return ctx.trusted.reconciled ?? null
  const auth = ctx.deps.auth
  let cookieValue = ctx.authCookie()
  const info = auth.getSessionInfo(cookieValue)
  if (info?.auth_type !== undefined && info?.auth_type !== 'trusted') {
    if (info.auth_type === 'oidc' && !(await ctx.deps.oidc.sessionBindingIsCurrent(info))) {
      auth.invalidateSession(cookieValue)
      ctx.trusted.rejected = true
      return remember(ctx, null)
    }
    await applyBoundSessionProfile(ctx, (info.bound_profile ?? '').trim() || null, cookieValue ?? '')
    return remember(ctx, info)
  }
  const reject = () => {
    if (info && mint) {
      auth.invalidateSession(cookieValue)
      ctx.trusted.rejected = true
    }
    return remember(ctx, null)
  }
  if (!auth.isTrustedAuthEnabled()) return reject()
  // Identity needs a listed proxy: a loopback peer may be another local process or a relay that skipped the auth proxy.
  if (!rawPeerIsTrustedProxy(ctx.peer, ctx.deps.config.env, { implicitLoopback: false })) return reject()
  const username = trustedAuthUsername(ctx)
  if (!username) return reject()
  const boundProfile = trustedAuthBoundProfile(ctx)
  if (info?.username === username && info?.bound_profile === boundProfile) {
    await applyBoundSessionProfile(ctx, boundProfile, cookieValue ?? '', mint)
    return remember(ctx, info, cookieValue)
  }
  if (!mint) return remember(ctx, null)
  if (info) auth.invalidateSession(cookieValue)
  cookieValue = auth.createSession({ authType: 'trusted', username, boundProfile })
  ctx.queueCookie(ctx.authCookieHeader(cookieValue))
  await applyBoundSessionProfile(ctx, boundProfile, cookieValue)
  return remember(ctx, auth.getSessionInfo(cookieValue), cookieValue)
}

export function trustedSessionAllowsActiveProfile(ctx: RequestContext, info: SessionInfo | null): boolean {
  if (!info) return true
  return requestProfileMatchesBound(ctx, (info.bound_profile ?? '') || null)
}

/**
 * TAL-48: bind the request's session authority once; every session check reads it from the request scope. The gate
 * binds it for a protected path, and the public bootstrap before it reads the shell's data (TAL-1712).
 */
export async function bindPersonAccess(ctx: RequestContext, info: SessionInfo): Promise<void> {
  if (personIsolationEnabled(ctx.deps.config.env)) ctx.personAccess = { personId: personIdentity(info)?.id ?? null, serverOwner: await sessionCanManageServer(ctx, info) }
}

/** Owner authority for `OPERATOR_ONLY_PATHS` (Python `session_can_manage_server`). */
export async function sessionCanManageServer(ctx: { deps: Pick<AppDeps, 'auth' | 'oidc'> }, info: SessionInfo | null): Promise<boolean> {
  if (!(await ctx.deps.auth.isAuthEnabled())) return true
  if (!info) return false
  const authType = info.auth_type ?? ''
  if (authType === 'oidc') return ctx.deps.oidc.sessionCanManageServer(info)
  // An untyped record predates typed logins; unknown provenance is not owner authority under a selective policy.
  if (!authType && (await ctx.deps.oidc.ownerPolicyConfigured())) return false
  return !(info.bound_profile ?? '').trim()
}

export async function requestCanManageServer(ctx: RequestContext): Promise<boolean> {
  return ctx.personAccess?.serverOwner ?? await sessionCanManageServer(ctx, await ensureTrustedAuthSession(ctx))
}

// ── login redirect ────────────────────────────────────────────────────────

function isLoginShaped(probe: string): boolean {
  const p = (probe.split('?', 1)[0] ?? '').split('#', 1)[0]?.split('&', 1)[0]?.replace(/\/+$/, '') ?? ''
  return p === '/login' || p.endsWith('/login')
}

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
  }
}

/** Python `_safe_login_redirect_path`: a safe path-absolute `next`, else `/`. */
export function safeLoginRedirectPath(rawPath: string | null | undefined): string {
  const path = (rawPath ?? '').trim()
  if (!path || !path.startsWith('/') || path[1] === '/' || path[1] === '\\') return '/'
  if (/[\x00-\x1f\x7f\s]/.test(path) || path.length > 2048) return '/'
  let probe = path
  for (let i = 0; i < 8; i += 1) {
    if (isLoginShaped(probe)) return '/'
    const decoded = decodeOnce(probe)
    if (decoded === probe) return path
    probe = decoded
  }
  return '/'
}

const MOUNT_PATH_RE = /^\/(?:[^/?#\\\s\x00-\x1f\x7f]+\/)*$/

/** A browser-reported mount pathname (`/` or `/seg/…/`, no dot segments); anything else counts as the origin root. */
function safeMountPath(raw: string | null | undefined): string {
  const mount = (raw ?? '').trim()
  if (!MOUNT_PATH_RE.test(mount)) return '/'
  const dotted = mount.split('/').some((seg) => ['.', '..'].includes(seg.toLowerCase().replaceAll('%2e', '.')))
  return dotted ? '/' : mount
}

/**
 * TAL-1075: the browser destination after sign-in. A prefix-stripping proxy hands the server `/tasks` while
 * the page itself sends `/mount/tasks`; mount a safe target exactly once (on a segment boundary), revalidate
 * the result, and fall back to the mount root.
 */
export function loginRedirectPath(rawNext: string | null | undefined, rawMount: string | null | undefined): string {
  const mount = safeMountPath(rawMount)
  const next = safeLoginRedirectPath(rawNext)
  if (mount === '/') return next
  const pathname = next.split(/[?#]/, 1)[0] ?? ''
  const target = pathname === mount.slice(0, -1) || pathname.startsWith(mount) ? next : mount + next.slice(1)
  return safeLoginRedirectPath(target) === target ? target : mount
}

/** Python `_safe_login_inner_next`: preserve a safe non-login inner `next`, else ``. */
export function safeLoginInnerNext(query: URLSearchParams): string {
  const path = (query.get('next') ?? '').trim()
  if (!path || !path.startsWith('/') || path[1] === '/' || path[1] === '\\') return ''
  if (/[\x00-\x1f\x7f\s]/.test(path) || path.length > 2048) return ''
  let probe = path
  for (let i = 0; i < 8; i += 1) {
    if (isLoginShaped(probe)) return ''
    const decoded = decodeOnce(probe)
    if (decoded === probe) return path
    probe = decoded
  }
  return ''
}

/** Python `urllib.parse.quote(value, safe='/')`. */
export function quotePath(value: string): string {
  return encodeURIComponent(value).replace(/%2F/gi, '/').replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

// ── the gate ──────────────────────────────────────────────────────────────

/** True when the request may proceed; otherwise the 401/403/302 has been sent. */
export async function checkAuth(ctx: RequestContext): Promise<boolean> {
  const auth = ctx.deps.auth
  if (!(await auth.isAuthEnabled())) return true
  const path = ctx.path
  if (isPublicPath(path)) return true
  const cookieVal = ctx.authCookie()
  const hasSession = Boolean(cookieVal && auth.verifySession(cookieVal))
  if (path === '/api/auth/logout') {
    if (hasSession) return true
    await ctx.rawJson(401, { error: 'Authentication required' })
    return false
  }
  const info = await ensureTrustedAuthSession(ctx)
  if (info) {
    // Discussions (`/api/groups`) can execute several managed profiles, including through streams and files.
    if (isOperatorOnly(ctx.method, path) && !(await sessionCanManageServer(ctx, info))) {
      await ctx.rawJson(403, { error: 'Owner session required' })
      return false
    }
    if (!trustedSessionAllowsActiveProfile(ctx, info)) {
      if (path.startsWith('/api/')) (await ctx.rawJson(403, { error: 'Profile access forbidden' }))
      else (await ctx.send({ status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Profile access forbidden', security: false }))
      return false
    }
    ctx.authRefreshCookie = ctx.trusted.cookieValue ?? cookieVal
    await bindPersonAccess(ctx, info)
    return true
  }
  if (path.startsWith('/api/')) {
    await ctx.rawJson(401, { error: 'Authentication required' })
    return false
  }
  const loginPath = (path || '/').replace(/\/+$/, '')
  if (loginPath === '/login' || loginPath.endsWith('/login')) {
    let target = loginPath.replace(/^\/+/, '').includes('/') ? '../login' : 'login'
    const inner = safeLoginInnerNext(ctx.query)
    if (inner) target += '?next=' + quotePath(inner)
    await ctx.redirect(target, { security: false })
    return false
  }
  let pathWithQuery = path || '/'
  if (ctx.search) pathWithQuery += ctx.search
  await ctx.redirect('login?next=' + quotePath(pathWithQuery), { security: false })
  return false
}

/** Python `_check_csrf`: cross-origin or tokenless authenticated browser writes are rejected. */
export async function checkCsrf(ctx: RequestContext): Promise<boolean> {
  const headers = {
    origin: ctx.header('origin'), referer: ctx.header('referer'), host: ctx.header('host'), secFetchSite: ctx.header('sec-fetch-site'),
    forwardedHost: ctx.header('x-forwarded-host'), realHost: ctx.header('x-real-host'),
  }
  ctx.csrfFailure = checkSameOriginBrowserRequest(headers, ctx.deps.config.env)
  if (ctx.csrfFailure) return false
  if (!isBrowserUnsafeRequest(headers)) return true
  if (!(await ctx.deps.auth.isAuthEnabled())) return true
  const submitted = ctx.header(CSRF_HEADER_NAME) ?? ctx.header('x-csrf-token') ?? ''
  if (ctx.deps.auth.verifyCsrfToken(ctx.authCookie() ?? '', submitted)) return true
  ctx.csrfFailure = 'token_mismatch'
  return false
}

/** `/api/auth/status` and the `auth` block of `/api/bootstrap`. */
export async function authStatusPayload(ctx: RequestContext): Promise<AuthStatus> {
  const auth = ctx.deps.auth
  const authEnabled = await auth.isAuthEnabled()
  const oidc = await auth.oidcState()
  let sessionInfo: SessionInfo | null = null
  let loggedIn = false
  if (authEnabled) {
    // TAL-2930: the login page Sign Out lands on reads this; while its marker is valid the proxy identity cannot sign in again here.
    sessionInfo = await ensureTrustedAuthSession(ctx, { mint: !hasSignedOutMarker(ctx) })
    // A binding the pinned profile refuses is no login here: the public bootstrap must not hand it the profile's payload.
    if (!trustedSessionAllowsActiveProfile(ctx, sessionInfo)) sessionInfo = null
    loggedIn = Boolean(sessionInfo)
  }
  const passkeyFlag = auth.passkeyFeatureFlagEnabled()
  const passkeys = passkeyFlag ? (await ctx.deps.passkeys.registered()).length : 0
  const passwordAuthEnabled = (await auth.getPasswordHash()) !== null
  const acknowledged = authEnabled ? false : Boolean((await ctx.deps.settings.load()).auth_disabled_acknowledged)
  const canManageServer = await sessionCanManageServer(ctx, sessionInfo)
  const payload: AuthStatus = {
    auth_enabled: authEnabled,
    logged_in: loggedIn,
    oidc_enabled: oidc.available,
    oidc_native_handoff_enabled: oidc.available,
    oidc_unavailable: oidc.unavailable,
    password_auth_enabled: passwordAuthEnabled,
    passwordless_enabled: passkeys > 0 && !passwordAuthEnabled,
    passkeys_enabled: passkeys > 0,
    // TAL-2216: how many passkeys the owner registered is not for a visitor; the login page needs only `passkeys_enabled`.
    ...(authEnabled && !loggedIn ? {} : { passkeys_count: passkeys }),
    passkey_feature_flag: passkeyFlag,
    auth_disabled_acknowledged: acknowledged,
    can_manage_server: canManageServer,
    // TAL-2158: who sees the sidebar's no-password warning, and how loudly.
    no_password_warning: authEnabled || !canManageServer ? null : acknowledged ? 'warning' : 'error',
    instance_id: ctx.deps.instanceId,
  }
  if (auth.isTrustedAuthEnabled() || sessionInfo?.auth_type === 'trusted') payload.trusted_auth_enabled = true
  // Isolation needs a sign-in to tell people apart; a server without auth stays single-user.
  const isolated = authEnabled && personIsolationEnabled(ctx.deps.config.env)
  payload.person_isolation = { version: PERSON_ISOLATION_VERSION, enabled: isolated }
  if (isolated && loggedIn) payload.person = personIdentity(sessionInfo)
  if (sessionInfo && (sessionInfo.auth_type === 'trusted' || sessionInfo.auth_type === 'oidc')) {
    payload.auth_type = sessionInfo.auth_type
    payload.user = sessionInfo.username
    payload.bound_profile = sessionInfo.bound_profile
  }
  return payload
}
