/**
 * Endpoint responses for tests that mock `api/endpoints` (TAL-3034). Every value parses through its route's output schema,
 * so a mocked read or write answers only what a server could send, and a contract change fails the test that feeds it.
 * `contractOutput` checks any route's answer; the builders below fill the required fields of the responses many tests share
 * and take the fields a test is about.
 */
import { vi } from 'vitest'
import { routeContract, type SessionRow } from '@maudecode/talaria-web-contracts'
import type { RouteKey, RouteOutput } from './contractTransport'

interface Parser { parse: (value: unknown) => unknown }

/**
 * `value` once it parses through the output schema of `route`; it throws otherwise. The value itself is returned, as the
 * client receives a server's JSON without parsing it, so the rows a test passes keep their identity.
 */
export function contractOutput<K extends RouteKey>(route: K, value: RouteOutput<K>): RouteOutput<K> {
  const node = route.split('.').reduce<Record<string, unknown>>((at, name) => at[name] as Record<string, unknown>, routeContract as unknown as Record<string, unknown>)
  ;(node['~orpc'] as { outputSchema: Parser }).outputSchema.parse(value)
  return value
}

/** A sidebar row as `GET /api/sessions` lists it: a writable Talaria chat unless the test says otherwise. */
export function sessionRow(value: Partial<SessionRow> & Pick<SessionRow, 'session_id'>): SessionRow {
  return {
    title: value.session_id, is_streaming: false, source_kind: 'webui', is_messaging_session: false, sort_ts: 0, read_only: false,
    can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_rename: true, can_move: true, can_duplicate: true, can_share: true, ...value,
  }
}

type SessionsList = RouteOutput<'sessions.list'>
/** `GET /api/sessions` for the default profile with healthy storage and empty counts, around the test's rows and fields. */
export const sessionsList = (value: Partial<SessionsList> & Pick<SessionsList, 'sessions'>) => contractOutput('sessions.list', {
  sidebar_reference_sessions: [], server_time: 1_700_000_200, server_tz: 'UTC', active_profile: 'default', all_profiles: false, include_archived: false,
  archived_count: 0, archived_webui_count: 0, archived_cli_count: 0, other_profile_count: 0, cli_count: 0, webui_session_count: 0, cli_session_count: 0,
  scheduled_session_count: 0, scheduled_sessions_truncated: false, webhook_session_count: 0, webhook_sessions_truncated: false, sidebar_groups: [],
  agent_storage: { state: 'ok', reason: null }, has_unprojected: false, ...value,
})

type SessionSearch = RouteOutput<'sessions.search'>
/** `GET /api/sessions/search` in the default profile. */
export const sessionSearch = (value: Partial<SessionSearch> & Pick<SessionSearch, 'sessions'>) => contractOutput('sessions.search', { all_profiles: false, active_profile: 'default', ...value })

type Projects = RouteOutput<'projects.list'>
/** `GET /api/projects` in the default profile. */
export const projectsList = (projects: Projects['projects'], value: Partial<Projects> = {}) => contractOutput('projects.list', { projects, active_profile: 'default', all_profiles: false, other_profile_count: 0, ...value })

/** A session write that answers `{ ok: true, session }` with the row it changed: pin, archive, move, share revoke. */
export const sessionRowResult = (route: 'session.pin' | 'session.archive' | 'session.move' | 'share.revoke', session: SessionRow) => contractOutput(route, { ok: true, session })

type WorktreeStatus = RouteOutput<'worktree.status'>['status']
/** `GET /api/worktree/status` for a clean, listed, unlocked worktree that can be removed without force. */
export const worktreeStatus = (value: Partial<WorktreeStatus> = {}) => contractOutput('worktree.status', { status: {
  path: '/w', exists: true, listed: true, dirty: false, untracked_count: 0, ahead_behind: { ahead: 0, behind: 0, available: true, upstream: null },
  locked_by_stream: false, locked_by_terminal: false, removable: true, force_required: false, ...value,
} })

/** `GET /api/ops/agent` for a healthy Agent behind the locally managed gateway. */
export const agentHealth = (value: Partial<RouteOutput<'ops.agent'>> = {}) => contractOutput('ops.agent', {
  alive: true, display_state: 'ok', gateway_lifecycle: { managed: true, reason: 'local_gateway', start_command: null }, ...value,
})

/** `GET /api/clarify/pending` with no question waiting. */
export const clarifyPending = () => contractOutput('clarify.pending', { pending: null, pending_count: 0 })

/** `GET /api/pending-writes` for a `kind` whose review queue is off and empty. */
export const pendingWritesList = (kind: RouteOutput<'pendingWrites.list'>['kind']) => contractOutput('pendingWrites.list', { kind, visible: false, enabled: false, items: [] })

/** `POST /api/profile/switch` onto the default profile with no other profiles and no profile defaults. */
export const profileSwitch = () => contractOutput('profiles.switch', { profiles: [], active: 'default', is_default: true, default_model: null, default_model_provider: null, default_workspace: null })

/** `GET /api/auth/passkeys`: one never-used credential per `[id, label]`. */
export const passkeysList = (...credentials: [id: string, label: string][]) => contractOutput('auth.passkeys', {
  credentials: credentials.map(([id, label]) => ({ id, label, created_at: 1_700_000_000, last_used_at: null, sign_count: 0 })),
})

type ProviderQuotas = RouteOutput<'providers.quotas'>
/**
 * `GET /api/provider/quotas` around the test's sources. Each source and window gets the freshness fields every server read
 * sets (TAL-1533) unless it names its own.
 */
export const providerQuotas = (sources: Record<string, unknown>[], value: Partial<ProviderQuotas> = {}) => contractOutput('providers.quotas', {
  version: 1, computed_at: '2030-01-01T00:00:00Z', scope_id: 'qscope_test', profile_id: 'default', active_provider: null, requested_source_id: null, missing_source: false, ...value,
  sources: sources.map((s) => ({ is_stale: s.status === 'stale', stale_since: null, ...s, windows: (s.windows as Record<string, unknown>[] | undefined)?.map((w) => ({ pace_needs_refresh: false, ...w })) })) as ProviderQuotas['sources'],
})

/** The endpoints module with every function a mock whose promise never settles; a test then answers the reads it feeds. */
export function pendingEndpoints<M extends object>(real: M): M {
  return Object.fromEntries(Object.entries(real).map(([name, value]) => [name, typeof value === 'function' ? vi.fn(() => new Promise<never>(() => undefined)) : value])) as M
}
