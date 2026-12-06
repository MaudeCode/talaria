import { oc } from '@orpc/contract'
import { z } from 'zod'
import { AgentRuntimeMetadataSchema, FrontendBuildIdSchema, LoginRedirectSchema, LoginResponseSchema, ProfilesSchema, ProjectsSchema, SettingsSchema, WorkspacesSchema } from '../views.js'

/**
 * Core routes: liveness, the public bootstrap document, and password
 * sessions. Shapes mirror the Python backend byte for byte where a consumer
 * (frontend `BootstrapSchema`, iOS app, `ctl` scripts) reads them.
 */

const NullableString = z.string().nullable()

export const ErrorBodySchema = z.object({ error: z.string(), condition: z.string().optional(), type: z.string().optional(), ...AgentRuntimeMetadataSchema.shape }).catchall(z.unknown())
export type ErrorBody = z.infer<typeof ErrorBodySchema>

export const AuthStatusSchema = z.object({
  auth_enabled: z.boolean(),
  logged_in: z.boolean(),
  oidc_enabled: z.boolean(),
  oidc_native_handoff_enabled: z.boolean(),
  /** SSO may be configured but the operator config could not be resolved: the gate stays closed and SSO is withheld until it resolves. */
  oidc_unavailable: z.boolean(),
  password_auth_enabled: z.boolean(),
  passwordless_enabled: z.boolean(),
  passkeys_enabled: z.boolean(),
  /** TAL-2216: omitted while auth is on and the request is not signed in. */
  passkeys_count: z.number().int().optional(),
  passkey_feature_flag: z.boolean(),
  auth_disabled_acknowledged: z.boolean(),
  can_manage_server: z.boolean(),
  /**
   * TAL-2158: the sidebar's no-password warning for this session. `error` while auth is off and unacknowledged,
   * `warning` once `auth_disabled_acknowledged` is on, null when auth is on or the session cannot manage the server.
   */
  no_password_warning: z.enum(['error', 'warning']).nullable(),
  /** TAL-2663: this install's stable opaque ID, so a client recognizes the server whatever address reaches it. */
  instance_id: z.string(),
  trusted_auth_enabled: z.boolean().optional(),
  auth_type: z.string().optional(),
  user: NullableString.optional(),
  bound_profile: NullableString.optional(),
  /**
   * TAL-48: the per-person session-ownership capability. `enabled` means each person's sessions are visible only to
   * that person; older servers omit it and stay single-user.
   */
  person_isolation: z.object({ version: z.number().int(), enabled: z.boolean() }).optional(),
  /**
   * The signed-in person the server derived from a validated login: an opaque `id` and a display name, nothing else.
   * Null while isolation is on and this login carries no person (sign in with SSO again); omitted while isolation is off.
   */
  person: z.object({ id: z.string(), display_name: z.string() }).nullable().optional(),
})
export type AuthStatus = z.infer<typeof AuthStatusSchema>

export const BootstrapFeaturesSchema = z.object({
  dashboard: z.boolean(),
  terminal_remote_backend: z.boolean(),
  extensions: z.boolean(),
  single_profile_mode: z.boolean(),
})
export type BootstrapFeatures = z.infer<typeof BootstrapFeaturesSchema>

export const BootstrapSchema = z.object({
  /** TAL-2216: omitted while auth is on and the request is not signed in. */
  webui_version: z.string().optional(),
  max_upload_bytes: z.number().int().positive(),
  csrf_token: z.string(),
  /** The explicitly saved `language` setting; `` when none is saved or the request is unauthenticated. */
  language: z.string(),
  /**
   * TAL-1031: the supported locale code the request's `Accept-Language` prefers, or `en` (`negotiateLocale`).
   * A first-visit fallback for the Web client, never a saved choice; optional because older servers omit it.
   */
  browser_language: z.string().optional(),
  bot_name: z.string(),
  /** The active profile's agent name, as `assistant_name` on a session. */
  assistant_name: z.string(),
  auth: AuthStatusSchema,
  /**
   * TAL-2930: whether the login page sends this browser into the app. False within ten minutes of its Sign Out, even
   * while `auth.logged_in` reports a session the proxy issued since; older servers omit it.
   */
  login_redirect: z.boolean().optional(),
  profile: z.object({ name: z.string(), is_default: z.boolean() }).nullable(),
  onboarding: z.object({ completed: z.boolean() }).nullable(),
  features: BootstrapFeaturesSchema,
  /**
   * TAL-1712: the shell's own data, equal to the bodies of `/api/settings`, `/api/profiles`, `/api/workspaces` and
   * `/api/projects` for this request, so the client seeds those queries instead of reading them. Present only for an
   * authenticated request whose four reads all succeeded in time; without it the client reads them as before.
   */
  shell: z.object({ settings: SettingsSchema, profiles: ProfilesSchema, workspaces: WorkspacesSchema, projects: ProjectsSchema }).optional(),
})
export type Bootstrap = z.infer<typeof BootstrapSchema>

const Sha1 = z.string().regex(/^[a-f0-9]{40}$/)

/** `<webRoot>/_release.json` as written by `scripts/stamp-release.py`; a development checkout reports nulls. */
export const ReleaseInfoSchema = z.object({
  tag: z.string().nullable(),
  version: z.string(),
  sourceRevision: Sha1.nullable(),
  releaseSet: Sha1.nullable(),
  contracts: z.object({ appWeb: z.array(z.number().int()), webRelay: z.array(z.number().int()) }),
  compatibleAgent: z.object({ sourceRevision: Sha1, version: z.string(), image: z.string() }).catchall(z.unknown()),
})
export type ReleaseInfo = z.infer<typeof ReleaseInfoSchema>

/**
 * TAL-1616: the What's New announcement packaged with one installed App or Web release (`app/ci/release_notes.py`
 * generates it from opted-in release fragments; `scripts/stamp-release.py` packages it). Its rows are display-ready
 * and ordered; each client maps the semantic `icon` key to its own symbol and draws it in its accent color.
 * `contracts/whats-new.schema.json` is generated from this schema and holds the authoring limits the generator enforces.
 */
export const WhatsNewIconSchema = z.enum([
  'sparkles', 'chat', 'voice', 'attachment', 'search', 'notifications', 'automation', 'model',
  'appearance', 'speed', 'reliability', 'security', 'sync', 'share', 'settings', 'accessibility', 'display',
])
// Single-line plain text without surrounding whitespace, as the release-note generator authors it.
const SingleLine = (max: number) => z.string().min(1).max(max).regex(/^\S(?:[^\u0000-\u001f]*\S)?$/)
export const WhatsNewRowSchema = z.object({
  /** The fragment entry this row comes from (`TAL-<n>-<entry>`): stable across rebuilds, never shown. */
  id: z.string().regex(/^TAL-[1-9][0-9]*-[1-9][0-9]*$/),
  icon: WhatsNewIconSchema,
  title: SingleLine(40),
  description: SingleLine(120),
})
export const WhatsNewAnnouncementSchema = z.object({
  schemaVersion: z.literal(1),
  /** `<component>-<version>`: one announcement per installed component release. */
  id: z.string().regex(/^(app|web)-[0-9A-Za-z.-]+$/),
  component: z.enum(['app', 'web']),
  /** The installed release version and source the rows were generated for. */
  version: z.string().min(1),
  sourceCommit: Sha1,
  rows: z.array(WhatsNewRowSchema).min(1).max(24),
})
export type WhatsNewAnnouncement = z.infer<typeof WhatsNewAnnouncementSchema>

/** A browser's stored observation token: opaque to clients, read by the server only to find the rows it acknowledged. */
export const WhatsNewObservedSchema = z.string().max(1024)
/**
 * Whether this tab presents the installed Web release's announcement now. The client keeps one opaque token in local
 * storage: it stores `observation` at once when it is non-null, and `acknowledgement` only after the user dismisses an
 * `eligible` announcement, so a failed read or an unseen announcement is never recorded as seen.
 */
export const WhatsNewStateSchema = z.object({
  /** The installed release's announcement, also for replay from Settings; null when it has none. */
  announcement: WhatsNewAnnouncementSchema.nullable(),
  /** The automatic prompt: the announcement with only the rows this browser has not acknowledged; non-null exactly when `eligible`. */
  presentation: WhatsNewAnnouncementSchema.nullable(),
  eligible: z.boolean(),
  observation: z.string().nullable(),
  acknowledgement: z.string().nullable(),
})
export type WhatsNewState = z.infer<typeof WhatsNewStateSchema>

/**
 * TAL-2216: while auth is on, a request without a session gets only `status` and `agent`; the release identity,
 * counters and activity times below need a session (or auth off), so every other field is optional.
 */
export const HealthSchema = z.object({
  release: ReleaseInfoSchema.optional(),
  /** The installed API returns rendered text ranges for chat Find. Absent on older servers and before sign-in. */
  session_find: z.literal(true).optional(),
  status: z.enum(['ok', 'degraded', 'starting']),
  phase: z.string().optional(),
  sessions: z.number().int().optional(),
  active_streams: z.number().int().optional(),
  active_runs: z.number().int().optional(),
  runs: z.array(z.record(z.string(), z.unknown())).optional(),
  last_run_finished_at: z.number().nullable().optional(),
  server_started_at: z.number().optional(),
  uptime_seconds: z.number().optional(),
  accept_loop: z.object({ requests_total: z.number().int(), last_request_at: z.number() }).optional(),
  checks: z.record(z.string(), z.unknown()).optional(),
  /** Hermes Agent sidecar readiness, separate from server liveness: chat needs `ready`; `unavailable` means no Agent is configured. */
  agent: z.object({ status: z.enum(['ready', 'starting', 'restarting', 'incompatible', 'stopped', 'unavailable']) }),
})
export type Health = z.infer<typeof HealthSchema>

/** TAL-1075: a browser sign-in's requested return target and the page's mount; the server validates both and answers `redirect_path`. */
export const LoginDestinationSchema = z.object({
  next: z.string().optional().describe('Requested return target, prefix-stripped or already mounted.'),
  mount_path: z.string().optional().describe('The page\'s mount pathname with its trailing slash; `/` at the origin root.'),
})
export const LoginRequestSchema = z.object({ password: z.string().optional(), ...LoginDestinationSchema.shape })
export const LogoutResponseSchema = z.object({
  ok: z.literal(true),
  /** The operator's HTTP(S) proxy sign-out page, for a trusted-header session; the client navigates there. */
  trusted_logout_url: z.string().optional(),
})

export const OidcNativeStartRequestSchema = z.object({ callback_url: z.string(), state: z.string(), code_challenge: z.string(), code_challenge_method: z.string() })
export const OidcNativeStartResponseSchema = z.object({ flow_id: z.string(), authorization_url: z.string(), server_id: z.string(), expires_in: z.number().int() })
export const OidcNativeExchangeRequestSchema = z.object({ flow_id: z.string(), code: z.string(), state: z.string(), code_verifier: z.string() })
export const OidcNativeCancelRequestSchema = z.object({ flow_id: z.string(), state: z.string() })
const AuthOkSchema = z.object({ ok: z.literal(true) })
const OkFlagSchema = z.object({ ok: z.boolean() })

/** WebAuthn options are handed to the browser verbatim (`PublicKeyCredentialCreationOptions` / `RequestOptions` with base64url binaries). */
export const PasskeyOptionsResponseSchema = z.object({ ok: z.literal(true), publicKey: z.record(z.string(), z.unknown()) })
export const PasskeyCredentialSchema = z.object({ id: z.string(), label: z.string(), created_at: z.number(), last_used_at: z.number().nullable(), sign_count: z.number().int() })
export type PasskeyCredential = z.infer<typeof PasskeyCredentialSchema>
/** A serialised `PublicKeyCredential` (`id`, `rawId`, `type`, `response.{clientDataJSON,attestationObject|authenticatorData,signature}`), plus an optional `label` on register (the Python field; the frontend's `name` is reconciled in checkpoint 8). */
export const PasskeyAssertionSchema = z.object({ id: z.string().optional(), rawId: z.string().optional(), type: z.string().optional(), name: z.string().optional(), response: z.record(z.string(), z.unknown()).optional() }).catchall(z.unknown())
export const PasskeyRegisterResponseSchema = z.object({ ok: z.literal(true), credential: z.object({ id: z.string(), label: z.string() }), credentials: z.array(PasskeyCredentialSchema) })
export const PasskeyLoginRequestSchema = PasskeyAssertionSchema.extend(LoginDestinationSchema.shape)
export const PasskeyLoginResponseSchema = z.object({ ok: z.literal(true), ...LoginRedirectSchema.shape })
export const PasskeyDeleteRequestSchema = z.object({ id: z.string() })
export const PasskeyDeleteResponseSchema = z.object({ ok: z.literal(true), credentials: z.array(PasskeyCredentialSchema) })
export const PasskeysListSchema = z.object({ credentials: z.array(PasskeyCredentialSchema), disabled: z.boolean().optional() })
export type PasskeysList = z.infer<typeof PasskeysListSchema>

export const coreContract = {
  health: oc
    .route({ method: 'GET', path: '/health', tags: ['core'], summary: 'Liveness and release identity; `deep=1` adds startup and store probes.' })
    .input(z.object({ deep: z.string().optional() }))
    .output(HealthSchema),
  bootstrap: oc
    .route({ method: 'GET', path: '/api/bootstrap', tags: ['core'], summary: 'Public runtime configuration and initial state for the shell.' })
    .output(BootstrapSchema),
  whatsNew: oc
    .route({ method: 'GET', path: '/api/whats-new', tags: ['core'], summary: 'The installed Web release\'s What\'s New announcement and whether this tab presents it now. A tab passes its loaded_build and stored observation token; a stale tab neither presents nor records a newer release.' })
    .input(z.object({ loaded_build: FrontendBuildIdSchema.optional(), observed: WhatsNewObservedSchema.optional() }))
    .output(WhatsNewStateSchema),
  auth: {
    status: oc.route({ method: 'GET', path: '/api/auth/status', tags: ['auth'] }).output(AuthStatusSchema),
    login: oc.route({ method: 'POST', path: '/api/auth/login', tags: ['auth'] }).input(LoginRequestSchema).output(LoginResponseSchema),
    logout: oc.route({ method: 'POST', path: '/api/auth/logout', tags: ['auth'] }).output(LogoutResponseSchema),
    oidcNativeStart: oc
      .route({ method: 'POST', path: '/api/auth/oidc/native/start', tags: ['auth'], summary: 'Begin a native-app OIDC handoff (S256 PKCE, rate limited per client IP).' })
      .input(OidcNativeStartRequestSchema).output(OidcNativeStartResponseSchema),
    oidcNativeExchange: oc
      .route({ method: 'POST', path: '/api/auth/oidc/native/exchange', tags: ['auth'], summary: 'Redeem the one-time native handoff code for a session cookie.' })
      .input(OidcNativeExchangeRequestSchema).output(AuthOkSchema),
    oidcNativeCancel: oc
      .route({ method: 'POST', path: '/api/auth/oidc/native/cancel', tags: ['auth'], summary: 'Abandon a pending native handoff.' })
      .input(OidcNativeCancelRequestSchema).output(OkFlagSchema),
    passkeyOptions: oc
      .route({ method: 'POST', path: '/api/auth/passkey/options', tags: ['auth'], summary: 'WebAuthn assertion options for login (public; CSRF exempt).' })
      .output(PasskeyOptionsResponseSchema),
    passkeyLogin: oc
      .route({ method: 'POST', path: '/api/auth/passkey/login', tags: ['auth'], summary: 'Verify a passkey assertion and start a session (public; CSRF exempt).' })
      .input(PasskeyLoginRequestSchema).output(PasskeyLoginResponseSchema),
    passkeyRegisterOptions: oc
      .route({ method: 'POST', path: '/api/auth/passkey/register/options', tags: ['auth'], summary: 'WebAuthn creation options (owner session or local first-run bootstrap).' })
      .output(PasskeyOptionsResponseSchema),
    passkeyRegister: oc
      .route({ method: 'POST', path: '/api/auth/passkey/register', tags: ['auth'], summary: 'Store a new ES256 passkey credential.' })
      .input(PasskeyAssertionSchema).output(PasskeyRegisterResponseSchema),
    passkeyDelete: oc
      .route({ method: 'POST', path: '/api/auth/passkey/delete', tags: ['auth'], summary: 'Remove a passkey; the last one is kept while no password is set (409).' })
      .input(PasskeyDeleteRequestSchema).output(PasskeyDeleteResponseSchema),
    passkeys: oc
      .route({ method: 'GET', path: '/api/auth/passkeys', tags: ['auth'], summary: 'Registered passkey metadata (`disabled: true` when the feature flag is off).' })
      .output(PasskeysListSchema),
    passkeysPost: oc
      .route({ method: 'POST', path: '/api/auth/passkeys', tags: ['auth'], summary: 'Legacy POST form of the passkey list (owner only).' })
      .output(PasskeysListSchema),
  },
}
