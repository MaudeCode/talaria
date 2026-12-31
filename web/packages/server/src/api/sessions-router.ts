/** Session, project, share, workspace, and file procedures. */
import { implement, type Router } from '@orpc/server'
import { sessionsContract, workspacesContract, type Attachment, type FileAccessError, type SessionDeleteRefused, type SessionsListQuery, type WorkspaceTextSizeError } from '@maudecode/talaria-web-contracts'
import { mkdirSync } from 'node:fs'
import { closeSync, existsSync, lstatSync, statSync } from 'node:fs'
import { writeFully } from '../fs/atomic.js'
import { basename, dirname, join, relative } from 'node:path'
import { platform } from 'node:os'
import { spawn } from 'node:child_process'
import { ifNoneMatchMatches, type AppDeps, type RequestContext } from '../http/context.js'
import { SidecarError } from '../sidecar/client.js'
import { HttpError, RawResponse, requireFields, type ApiContext } from './router.js'
import { GitWorkspaceError, WORKSPACE_BUSY_MESSAGE } from '../workspace/git.js'
import { requestSessionIdGuard } from './session-visibility.js'
import { HttpFailure, sanitizePaths } from '../sessions/service.js'
import { botDeliveries } from '../sessions/bot-deliveries.js'
import { compressionStatusPayload } from '../sessions/compress.js'
import { titleFailureReason } from '../sessions/titles.js'
import { SessionNotFound } from '../sessions/store.js'
import { type Session } from '../sessions/session.js'
import { accessErrorKind, accessStatusKind, folderBrowse, isBlockedSystemPath, isDir, REMOTE_WORKSPACE_UNSUPPORTED_CODE, REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE, stripSurroundingQuotes, type WorkspaceEntry } from '../workspace/workspaces.js'
import { isWithin, resolvePathLikePython } from '../workspace/paths.js'
import { fileSourceSession, managedBuffers } from '../workspace/managed-buffers.js'
import { fileAccess } from './raw-routes.js'
import { officeFilePreview, previewUrl, readFilePreview } from '../workspace/preview.js'
import { mediaAccessFor, mediaAccessResolver, mediaTarget, resolveMediaAccess } from '../workspace/media.js'
import { OfficeError, officeFormat, saveDocx } from '../workspace/office.js'
import { exportReport, reportExportCapability } from '../workspace/report-export.js'
import { dirSignature, FileExistsError, FileRevisionConflict, HardLinkError, listDirPage, makeAnchoredDir, MAX_FILE_BYTES, NotFoundError, openAnchoredCreateFd, readFileSnapshot, replaceAnchoredFile, PathTraversalError, renameAnchored, rmtreeAnchored, safeResolve, serializeEntriesForBrowser, unlinkAnchored, FileTooLargeError } from '../workspace/fs.js'
import { randomUUID } from 'node:crypto'
import { pyOsError, pyRepr, storageFull, str } from '../util.js'
import { activeProfileName, ensureTrustedAuthSession, requestCanManageServer, sessionCanManageServer } from '../auth/gate.js'
import { personIdentity, personIsolationEnabled } from '../auth/person.js'
import { RelayPairingError } from '../sessions/relay.js'
import { loginHash, WebPushRequestError, type WebPushRequester } from '../sessions/notify/web-push.js'
import { activitySummary } from '../sessions/notify/activity.js'
import { requestBaseUrl } from './auth-raw.js'
import { EscapeGrantExpired, type EscapeFence, type EscapeRequest } from '../workspace/escape.js'
import { BUILTIN_SIDEBAR_SOURCES, priorShownModeForBuiltin, resolveSidebarSourceDisplay, type Settings } from '../settings.js'
import { projectBindings, type Project } from '../projects.js'
import type { ProfileReach } from '../sessions/list.js'
import { truthy } from '../config.js'

const os = implement({ ...sessionsContract, ...workspacesContract }).$context<ApiContext>().use(requestSessionIdGuard)

function queryBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  const raw = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true
  if (['0', 'false', 'no', 'off'].includes(raw)) return false
  return fallback
}
function queryPositiveInt(value: string | undefined, fallback: number | null, maximum?: number): number | null {
  const n = Number.parseInt((value ?? '').trim(), 10)
  if (!Number.isFinite(n) || n < 0) return fallback
  return maximum !== undefined ? Math.min(n, maximum) : n
}

const sanitizeError = sanitizePaths

export function assertWorkspaceFileAllowed(ctx: RequestContext, target: string, recursive = false): void {
  const ws = ctx.deps.workspaces
  if (ws.isInWebState(target) || (recursive && ws.containsWebState(target))) {
    throw new HttpError(403, 'Path is outside the allowed workspace files')
  }
}

function displayPath(home: string, target: string): string {
  return home !== '/' && isWithin(target, home) ? `~${target.slice(home.length)}` : target
}

function workspaceFileTarget(ctx: RequestContext, root: string, path: string): string {
  const target = safeResolve(root, path)
  assertWorkspaceFileAllowed(ctx, target)
  return target
}

/** TAL-1032: project rows with their bindings normalized and the catalog entry each bound model pair selects. */
async function projectViews(deps: AppDeps, projects: Project[]): Promise<Project[]> {
  const resolvers = new Map<string, Promise<(model: string | null, provider: string | null) => string | null>>()
  return Promise.all(projects.map(async (p) => {
    const bound = projectBindings(p)
    let option: string | null = null
    if (bound.model) {
      try {
        const home = deps.profileHome(p.profile || deps.activeProfile())
        if (!resolvers.has(home)) resolvers.set(home, deps.catalog.modelOptionResolver(home))
        option = (await resolvers.get(home)!)(bound.model, bound.model_provider)
      } catch { option = null }
    }
    return { ...p, ...bound, model_option_id: option }
  }))
}

/** TAL-1032: a bound path passes the same trust check a new chat's workspace does, as its canonical path. */
async function trustedProjectWorkspace(ctx: RequestContext, raw: string, profile: string): Promise<string> {
  const path = stripSurroundingQuotes(raw.trim())
  if (!path) throw new HttpError(400, 'Workspace path is required')
  try { return await ctx.deps.workspaces.resolveTrusted(path, profile, await requestCanManageServer(ctx)) } catch (error) { throw new HttpError(400, (error as Error).message) }
}

/** Python `_guard_request_session_visibility` for a body/query session id. */
async function guardVisibility(ctx: RequestContext, sid: unknown): Promise<void> {
  if (!(await ctx.deps.sessions.sessionIdVisible(sid))) throw new HttpError(404, 'Session not found')
}

/** Python `float(body["since"])` for the handoff dock: a unix time or numeric string; absent is null. */
function handoffSince(value: unknown): number | null {
  if (value === undefined || value === null) return null
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN
  if (Number.isNaN(n)) throw new HttpError(400, 'since must be a unix timestamp (number)')
  return n
}

/** The handoff dock's session id and `since`, validated in the predecessor's order. */
async function handoffInput(ctx: RequestContext, input: { session_id?: string | undefined; since?: unknown }): Promise<{ sid: string; since: number | null }> {
  requireFields(input, 'session_id')
  const sid = str(input.session_id).trim()
  if (!sid) throw new HttpError(400, 'session_id is required')
  const since = handoffSince(input.since)
  await guardVisibility(ctx, sid)
  return { sid, since }
}

/**
 * TAL-2202: a listing's reach for an `all_profiles` flag. Other profiles' rows, and their count, reach only server-owner
 * authority (`owner`), and no one in isolated mode; anyone else's flag is ignored, as isolated mode ignores it.
 */
export function profileReach(deps: Pick<AppDeps, 'isolatedProfileMode'>, owner: boolean, flag: string | undefined): ProfileReach {
  if (deps.isolatedProfileMode() || !owner) return 'none'
  return truthy(flag) ? 'all' : 'counted'
}

/** `profileReach` for an HTTP request's own authority. */
export async function requestProfileReach(ctx: RequestContext, flag: string | undefined): Promise<ProfileReach> {
  return profileReach(ctx.deps, await requestCanManageServer(ctx), flag)
}

/** Search inputs that select the sidebar rows rather than every stored session (TAL-308). */
const SIDEBAR_SEARCH_KEYS = ['project_id', 'sidebar_source', 'include_archived', 'show_cli_sessions', 'show_claude_code_sessions', 'show_messaging_sessions', 'show_cron_sessions', 'show_webhook_sessions', 'show_kanban_sessions'] as const

/** The `/api/sessions` row selection for a list or sidebar-search query (TAL-308 shares it). */
async function sidebarListParams(ctx: RequestContext, input: SessionsListQuery): Promise<Parameters<RequestContext['deps']['sessions']['list']>[0]> {
  return sidebarListSelection(await ctx.deps.settings.load(), input, await requestProfileReach(ctx, input.all_profiles))
}

/** The row selection `/api/sessions` makes for `input` under `settings`; the agent's `session_list` uses it with no input (TAL-1164). */
export function sidebarListSelection(settings: Settings, input: SessionsListQuery, reach: ProfileReach): Parameters<RequestContext['deps']['sessions']['list']>[0] {
  const sidebarSourceRaw = (input.sidebar_source ?? '').trim().toLowerCase()
  const archivedOnly = truthy(input.archived_only)
  const sourceDisplay = resolveSidebarSourceDisplay(settings)
  for (const spec of BUILTIN_SIDEBAR_SOURCES) {
    const rawQuery = input[spec.legacySetting]
    if (rawQuery === undefined) continue
    const currentMode = sourceDisplay[spec.id] ?? (Boolean(settings[spec.legacySetting]) ? spec.defaultShownMode : 'hidden')
    const on = queryBool(rawQuery, currentMode !== 'hidden')
    sourceDisplay[spec.id] = on
      ? (currentMode !== 'hidden' ? currentMode : priorShownModeForBuiltin(settings, spec.id))
      : 'hidden'
  }
  return {
    allProfiles: reach === 'all',
    countOtherProfiles: reach === 'counted',
    includeArchived: archivedOnly || truthy(input.include_archived),
    archivedOnly,
    visibleOnly: true,
    showCliSessions: sourceDisplay.cli !== 'hidden',
    showClaudeCodeSessions: sourceDisplay.claude_code !== 'hidden',
    showMessagingSessions: sourceDisplay.messaging !== 'hidden',
    showPreviousMessagingSessions: Boolean(settings.show_previous_messaging_sessions),
    showCronSessions: sourceDisplay.cron !== 'hidden',
    showWebhookSessions: sourceDisplay.webhook !== 'hidden',
    showKanbanSessions: sourceDisplay.kanban !== 'hidden',
    sourceDisplay,
    sidebarSource: sidebarSourceRaw === 'webui' || sidebarSourceRaw === 'cli' ? sidebarSourceRaw : null,
    projectId: input.project_id?.trim() || null,
    archivedLimit: queryPositiveInt(input.archived_limit, null, 2000),
    archivedOffset: queryPositiveInt(input.archived_offset, 0, 200000) ?? 0,
    detailedRows: settings.sidebar_density === 'detailed',
  }
}

/**
 * The services behind `/api/projects{,/create,/rename}` and `/api/workspaces{,/add,/rename}`, in the request's profile.
 * The agent's project and workspace tools call them too (TAL-1170).
 */
export async function projectList(deps: AppDeps, reach: ProfileReach) {
  const activeProfile = deps.activeProfile()
  const all = (await deps.projects.load())
  const allProfiles = reach === 'all'
  const scoped = allProfiles ? all : all.filter((p) => deps.profilesMatch(p.profile ?? null, activeProfile))
  return { projects: await projectViews(deps, scoped), all_profiles: allProfiles, active_profile: activeProfile, other_profile_count: reach === 'counted' ? all.length - scoped.length : 0 }
}

export async function projectCreate(deps: AppDeps, input: { name: string; color?: string | null | undefined; profile?: string | null | undefined }) {
  const name = input.name.trim().slice(0, 128)
  if (!name) throw new HttpError(400, 'name required')
  const color = input.color ?? null
  if (color && !/^#[0-9a-fA-F]{3,8}$/.test(color)) throw new HttpError(400, 'Invalid color format')
  const requested = (input.profile ?? '').trim()
  if (requested && requested !== 'default' && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(requested)) throw new HttpError(400, 'invalid profile')
  const proj = { project_id: randomUUID().replace(/-/g, '').slice(0, 12), name, color, profile: requested || deps.activeProfile() || 'default', created_at: deps.auth.now() }
  await deps.projects.mutate((projects) => { projects.push(proj) })
  deps.events.publish('project_create', { profile: proj.profile })
  return { ok: true as const, project: proj }
}

export async function projectRename(deps: AppDeps, input: { project_id: string; name: string; color?: string | null | undefined }) {
  const activeProfile = deps.activeProfile()
  const proj = await deps.projects.mutate((projects) => {
    const proj = projects.find((p) => p.project_id === input.project_id)
    if (!proj || !deps.profilesMatch(proj.profile ?? null, activeProfile)) throw new HttpError(404, 'Project not found')
    requireFields(input, 'project_id', 'name')
    proj.name = input.name.trim().slice(0, 128)
    if ('color' in input) {
      const color = input.color ?? null
      if (color && !/^#[0-9a-fA-F]{3,8}$/.test(color)) throw new HttpError(400, 'Invalid color format')
      proj.color = color
    }
    return proj
  })
  deps.events.publish('project_rename', { profile: activeProfile })
  return { ok: true as const, project: proj }
}

export async function workspaceList(deps: AppDeps) {
  const profile = deps.activeProfile()
  return { workspaces: await workspaceRows(deps, await deps.workspaces.load(profile), profile), last: (await deps.workspaces.lastWorkspace(profile)), terminal_remote_backend: deps.features().terminal_remote_backend }
}

/** TAL-2141: each space as Settings › Spaces shows it: the default new chats start in, whether its folder exists, its path from `~`, and its chat count. */
async function workspaceRows(deps: AppDeps, entries: WorkspaceEntry[], profile: string) {
  const ws = deps.workspaces
  const setting = (await deps.settings.load()).default_workspace
  // TAL-2098: the setting is stored in the list's canonical spelling; resolving again covers a value written before it.
  const defaultPath = typeof setting === 'string' && setting ? resolvePathLikePython(setting, ws.home) : null
  // A remote terminal backend's paths live on its target, and an unresolved config is not known to be local: existence stays unknown.
  const local = ws.profileSupportsLocalIo(profile)
  const home = ws.homePath()
  let counts: Map<string, number> | null = new Map()
  try {
    for (const row of await deps.sessionStore.readIndexEntries()) {
      if (!deps.sessions.personMaySee(row.owner_person_id) || !deps.profilesMatch(str(row.profile) || null, profile)) continue
      const path = str(row.workspace)
      counts.set(path, (counts.get(path) ?? 0) + 1)
    }
  } catch { counts = null }
  return entries.map((w) => ({
    ...w,
    is_default: w.path === defaultPath,
    ...(local ? { exists: isDir(w.path) } : {}),
    display_path: displayPath(home, w.path),
    ...(counts ? { chat_count: counts.get(w.path) ?? 0 } : {}),
  }))
}

export async function workspaceAdd(deps: AppDeps, input: { path: string; name?: string | undefined; create?: unknown }, serverOwner: boolean) {
  const ws = deps.workspaces
  const pathStr = stripSurroundingQuotes(input.path.trim())
  const name = (input.name ?? '').trim()
  if (!pathStr) throw new HttpError(400, 'path is required')
  const profile = deps.activeProfile()
  let candidate: string
  let remote: string | null
  try {
    remote = ws.remoteTerminalWorkspaceCandidate(pathStr, profile)
    candidate = ws.resolvePath(pathStr, profile)
  } catch (error) {
    throw new HttpError(400, `Invalid path: ${sanitizeError(error)}`)
  }
  if (remote === null) {
    if (isBlockedSystemPath(candidate)) {
      const home = ws.homePath()
      if (!(home !== '/' && (candidate === home || isWithin(candidate, home)))) throw new HttpError(400, `Path points to a system directory: ${candidate}`)
    }
    if (input.create) {
      try { await ws.validateToAdd(pathStr, profile, serverOwner, { allowMissing: true }) } catch (error) { throw new HttpError(400, (error as Error).message) }
      assertWorkspaceFree(deps, candidate)
      try { mkdirSync(candidate, { recursive: true }) } catch (error) { throw new HttpError(400, `Could not create directory: ${sanitizeError(error)}`) }
    }
  }
  let p: string
  try { p = await ws.validateToAdd(pathStr, profile, serverOwner) } catch (error) { throw new HttpError(400, (error as Error).message) }
  const workspaces = await ws.edit(profile, async (entries) => {
    let path = p
    // A concurrent removal can revoke a non-owner's saved root before this add commits.
    if (!serverOwner) {
      try { path = await ws.validateToAdd(pathStr, profile, false, { entries }) } catch (error) { throw new HttpError(400, (error as Error).message) }
    }
    if (entries.some((entry) => entry.path === path)) throw new HttpError(400, 'Workspace already in list')
    return [...entries, { path, name: name || basename(path) }]
  })
  return { ok: true as const, workspaces }
}

export async function workspaceRename(deps: AppDeps, input: { path: string; name: string }) {
  const pathStr = input.path.trim()
  const name = input.name.trim()
  if (!pathStr || !name) throw new HttpError(400, 'path and name are required')
  const workspaces = await deps.workspaces.edit(deps.activeProfile(), (entries) => {
    const entry = entries.find((w) => w.path === pathStr)
    if (!entry) throw new HttpError(404, 'Workspace not found')
    entry.name = name
    return entries
  })
  return { ok: true as const, workspaces }
}

/** TAL-2326: typed by its contract, so the declaration names it rather than inlining every procedure's output past TS7056's limit. */
export const sessionsRouter: Router<typeof sessionsContract & typeof workspacesContract, ApiContext> = os.router({
  sessions: {
    references: os.sessions.references.handler(async ({ input, context: { ctx } }) => ctx.deps.sessions.referenceSearch(input.q ?? '', await sidebarListParams(ctx, {})) as never),
    list: os.sessions.list.handler(async ({ input, context: { ctx } }) => {
      const { body, etag } = await ctx.deps.sessions.list((await sidebarListParams(ctx, input)))
      ctx.extraResponseHeaders = { etag }
      if (ifNoneMatchMatches(ctx.header('if-none-match') ?? '', etag)) ctx.notModified = true
      return body as never
    }),
    search: os.sessions.search.handler(async ({ input, context: { ctx } }) => {
      // Python: `int(depth)` falls back to 5 when malformed.
      const depthRaw = (input.depth ?? '5').trim()
      const depth = /^[+-]?\d+$/.test(depthRaw) ? Math.max(0, Number.parseInt(depthRaw, 10)) : 5
      const opts = { content: (input.content ?? '1') === '1', depth, allProfiles: (await requestProfileReach(ctx, input.all_profiles)) === 'all' }
      // TAL-308: any sidebar filter answers from the sidebar's own rows; without one the store-only search stays.
      if (SIDEBAR_SEARCH_KEYS.some((k) => input[k] !== undefined)) {
        return await ctx.deps.sessions.sidebarSearch(input.q ?? '', (await sidebarListParams(ctx, input)), opts) as never
      }
      return await ctx.deps.sessions.search(input.q ?? '', opts) as never
    }),
    cleanup: os.sessions.cleanup.handler(async ({ context: { ctx } }) => (await ctx.deps.sessions.cleanup(false)) as { ok: true; cleaned: number }),
    cleanupZeroMessage: os.sessions.cleanupZeroMessage.handler(async ({ context: { ctx } }) => (await ctx.deps.sessions.cleanup(true)) as { ok: true; cleaned: number }),
    // TAL-627: each id runs the single-session route's own guards, lock and cleanup, one at a time; a failure becomes
    // that id's result and the rest still run.
    bulk: os.sessions.bulk.handler(async ({ input, context: { ctx } }) => {
      const results = []
      for (const sid of input.session_ids) {
        try {
          await guardVisibility(ctx, sid)
          if (input.action === 'delete') {
            const { state_db_cleanup_failed } = await ctx.deps.sessions.delete(sid)
            results.push({ session_id: sid, ok: true, state_db_cleanup_failed: Boolean(state_db_cleanup_failed) })
          } else {
            await ctx.deps.sessions.archive(sid, input.action === 'archive')
            results.push({ session_id: sid, ok: true })
          }
        } catch (error) {
          const [status, message] = error instanceof HttpError ? [error.status, error.message]
            : error instanceof HttpFailure ? [error.status, error.message]
              : error instanceof SessionNotFound ? [404, 'Session not found']
                : [500, sanitizeError(error)]
          const refused = error instanceof HttpFailure ? error.extra.refused as SessionDeleteRefused | undefined : undefined
          results.push({ session_id: sid, ok: false, status, error: message, ...(refused ? { refused } : {}) })
        }
      }
      return { results }
    }),
  },
  session: {
    // No visibility guard here: `detail()` answers 409 `session_profile_mismatch` so the frontend can switch to the owning profile.
    get: os.session.get.handler(async ({ input, context: { ctx } }) => {
      await ctx.deps.sessions.deps.warmModelOptions?.()
      await ctx.deps.turns.loadGoal(input.session_id.trim())
      try {
        const session = await ctx.deps.sessions.detail(input.session_id, input)
        // TAL-2676: the chat-open read names the first row since this profile last viewed it; older pages need none.
        if ((input.messages ?? '1') !== '0' && !input.msg_before && !input.before_id) session.unread_from_message_id = await ctx.deps.sessions.unreadFromMessageId(str(session.session_id) || input.session_id, requesterProfile(ctx, await ensureTrustedAuthSession(ctx)), session)
        return { session: session as { session_id: string; title: string } } as never
      } catch (error) {
        // Runs left on the relay by a deletion that predates `clearRelayCompletions` clear when the id is next requested.
        const sid = input.session_id.trim()
        if (error instanceof HttpFailure && error.status === 404 && (await ctx.deps.sessionStore.backend.tombstones.has(sid))) (await ctx.deps.notifications.clearDeleted(sid, ctx.deps.activeProfile()))
        throw error
      }
    }),
    status: os.session.status.handler(async ({ input, context: { ctx } }) => {
      if (!input.session_id) throw new HttpError(400, 'Missing session_id')
      await guardVisibility(ctx, input.session_id)
      return await ctx.deps.sessions.status(input.session_id) as never
    }),
    contextDetail: os.session.contextDetail.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return ctx.deps.sessions.contextDetail(input.session_id, input.context_detail_key)
    }),
    skills: os.session.skills.handler(async ({ input, context: { ctx } }) => {
      if (!input.session_id) throw new HttpError(400, 'Missing session_id')
      await guardVisibility(ctx, input.session_id)
      return ctx.deps.sessions.sessionSkills(input.session_id, () => ctx.deps.skills.list(ctx.deps.profileHome(activeProfileName(ctx))))
    }),
    botDeliveries: os.session.botDeliveries.handler(async ({ input, context: { ctx } }) => {
      if (!input.session_id) throw new HttpError(400, 'Missing session_id')
      await guardVisibility(ctx, input.session_id)
      // Only the requesting profile's own Bot Chat answers; the sidecar resolves it from that profile's home alone.
      return botDeliveries(ctx.deps.sidecar(), ctx.deps.profileHome(activeProfileName(ctx)), input.session_id, ctx.deps.sessions.deps.redactEnabled())
    }),
    outline: os.session.outline.handler(async ({ input, context: { ctx } }) => {
      if (!input.session_id) throw new HttpError(400, 'Missing session_id')
      await guardVisibility(ctx, input.session_id)
      return ctx.deps.sessions.outline(input.session_id)
    }),
    find: os.session.find.handler(async ({ input, context: { ctx } }) => {
      if (!input.session_id) throw new HttpError(400, 'Missing session_id')
      await guardVisibility(ctx, input.session_id)
      return ctx.deps.sessions.find(input.session_id, input.q ?? '')
    }),
    usage: os.session.usage.handler(async ({ input, context: { ctx } }) => {
      if (!input.session_id) throw new HttpError(400, 'Missing session_id')
      await guardVisibility(ctx, input.session_id)
      return await ctx.deps.sessions.usage(input.session_id)
    }),
    executionModes: os.session.executionModes.handler(async ({ context: { ctx } }) => ctx.deps.sessions.owner!.modes(ctx.deps.activeProfile())),
    new: os.session.new.handler(async ({ input, context: { ctx } }) => {
      if (input.source_references?.length && input.execution_mode && input.execution_mode !== 'normal') throw new HttpError(400, 'Conversation references require an ordinary chat')
      const serverOwner = await requestCanManageServer(ctx)
      if (input.execution_mode === 'ignore_config' || input.execution_mode === 'safe') {
        // The owner has no worktree flow; refuse it rather than silently start an ordinary chat.
        if (input.worktree !== undefined && input.worktree !== false) throw new HttpError(400, 'A diagnostic chat cannot start in a new worktree')
        // TAL-1032: an owner chat is display-only in Talaria, so Web could not file it in the project or keep it there.
        if (input.project_id) throw new HttpError(400, 'A diagnostic chat cannot start in a project')
        await ctx.deps.agentConfig.read(ctx.deps.profileHome(ctx.deps.activeProfile())).catch(() => undefined)
        return { session: (await ctx.deps.sessions.createDiagnostic(input, input.execution_mode, serverOwner)) as { session_id: string; title: string } } as never
      }
      // Python: an invisible prev_session_id is ignored (the service drops it), never an error (#5420).
      const profile = input.profile || null
      if (profile && !serverOwner && !ctx.deps.sessions.visibleToActiveProfile(profile)) throw new HttpError(403, 'Profile access forbidden')
      // The middleware warms only the cookie profile's config; new-session defaults read the target's synchronously.
      // `profileHome` refuses a profile whose home escapes the profiles root (400) before any warm-up failure is swallowed.
      if (profile) { const home = ctx.deps.profileHome(profile); await ctx.deps.agentConfig.read(home).catch(() => undefined) }
      let worktreeSkipped: string | null = null
      // The durable creation identity is the request itself; the project's mutable defaults resolve only when a chat is created.
      const s = await ctx.deps.sessions.createWithReferences(input, async (sessionId, validateSources) => {
        const body = await ctx.deps.sessions.withProjectDefaults(input)
        let worktree: { path: string; branch: string; repo_root: string; created_at: number } | null = null
        const explicit = 'worktree' in input
        let requested = explicit ? input.worktree === true || ['1', 'true', 'yes', 'on'].includes(String(input.worktree).trim().toLowerCase()) : ctx.deps.worktreeDefault(profile)
        if (requested && !ctx.deps.workspaces.profileSupportsLocalIo(profile)) {
          if (explicit) throw new HttpError(400, REMOTE_WORKSPACE_UNSUPPORTED_CODE, { message: REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE })
          worktreeSkipped = REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE
          requested = false
        }
        if (requested) {
          try {
            let base = body.workspace ? (await ctx.deps.sessions.resolveNewSessionWorkspace(body, null, profile, serverOwner)) : null
            base ??= (await ctx.deps.workspaces.resolveTrusted((await ctx.deps.workspaces.lastWorkspace(profile)), profile, serverOwner))
            const repo = base
            worktree = await ctx.deps.git.holdWrite(repo, async () => {
              await validateSources?.()
              return ctx.deps.worktrees.create(repo)
            })
          } catch (error) {
            if (error instanceof HttpFailure) throw error
            if (error instanceof GitWorkspaceError) throw new HttpError(409, error.message, { code: error.code })
            // Python: `ValueError`/`TypeError` (not a repo, not a directory) → 400 or a degraded plain session; the Agent
            // helper failing (`RuntimeError`) → 500 `Failed to create worktree: ...`.
            const valueError = error instanceof SidecarError ? (error.condition === 'not_a_repo' || error.condition === 'invalid_params' || error.code === -32602) : !(error instanceof Error && 'code' in error)
            if (!valueError) throw new HttpError(500, `Failed to create worktree: ${(error as Error).message}`)
            if (explicit) throw new HttpError(400, (error as Error).message)
            worktree = null
            worktreeSkipped = (error as Error).message
          }
        }
        // A worktree has already passed source validation before allocation.
        return ctx.deps.sessions.create(body, { worktree, serverOwner, ...(sessionId ? { sessionId } : {}), ...(!worktree && validateSources ? { validateSources } : {}) })
      })
      const payload: Record<string, unknown> = { session: (await ctx.deps.sessions.publicSession(s)) }
      if (worktreeSkipped) payload.worktree_skipped = worktreeSkipped
      return payload as never
    }),
    rename: os.session.rename.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      if (!input.title) throw new HttpError(400, 'Missing required field(s): title')
      return await ctx.deps.sessions.rename(input.session_id, input.title) as never
    }),
    delete: os.session.delete.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return (await ctx.deps.sessions.delete(input.session_id)) as { ok: true; state_db_cleanup_failed: boolean }
    }),
    pin: os.session.pin.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return ctx.deps.sessions.pin(input.session_id, input.pinned ?? true) as never
    }),
    archive: os.session.archive.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return await ctx.deps.sessions.archive(input.session_id, input.archived ?? true) as never
    }),
    move: os.session.move.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return await ctx.deps.sessions.move(input.session_id, input.project_id || null) as never
    }),
    duplicate: os.session.duplicate.handler(async ({ input, context: { ctx } }) => {
      if (!input.session_id) throw new HttpError(400, 'session_id is required')
      await guardVisibility(ctx, input.session_id)
      return await ctx.deps.sessions.duplicate(input.session_id) as never
    }),
    branch: os.session.branch.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return (await ctx.deps.sessions.branch(input.session_id, input)) as { session_id: string; title: string; parent_session_id: string }
    }),
    truncate: os.session.truncate.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      // A body without `confirm_deep_truncate` is a released App's, which asked on the device before sending it.
      const hold = input.confirm_deep_truncate === undefined ? null : { confirmToken: input.confirm_deep_truncate ? input.confirm_token ?? null : null }
      return await ctx.deps.sessions.truncate(input.session_id, input.keep_count, hold, input.message_id ?? null) as never
    }),
    clear: os.session.clear.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return await ctx.deps.sessions.clear(input.session_id) as never
    }),
    retry: os.session.retry.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return (await ctx.deps.sessions.retry(input.session_id)) as { ok: true; last_user_text: string; last_user_prompt: string; last_user_attachments: Attachment[]; removed_count: number; retry_token: string } | { error: string }
    }),
    undo: os.session.undo.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return (await ctx.deps.sessions.undo(input.session_id)) as { ok: true; removed_count: number; removed_preview: string; changed_files: string[] } | { error: string }
    }),
    modelCommand: os.session.modelCommand.handler(async ({ input, context: { ctx } }) => {
      if (input.session_id !== undefined) await guardVisibility(ctx, input.session_id)
      return ctx.deps.sessions.modelCommand(input.session_id, input.args, input.current_model)
    }),
    update: os.session.update.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      const newChatOnWorkspaceSwitch = input.accept_switched_to === true && input.workspace !== undefined && (await ctx.deps.settings.load()).new_chat_on_workspace_switch === true
      return await ctx.deps.sessions.update(input.session_id, input, { newChatOnWorkspaceSwitch, serverOwner: await requestCanManageServer(ctx) }) as never
    }),
    toolsets: os.session.toolsets.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return (await ctx.deps.sessions.setToolsets(input.session_id, input.toolsets)) as { ok: true; enabled_toolsets: string[] | null }
    }),
    yoloGet: os.session.yoloGet.handler(({ input, context: { ctx } }) => ctx.deps.sessions.yolo(input.session_id) as { yolo_enabled: boolean }),
    yoloSet: os.session.yoloSet.handler(async ({ input, context: { ctx } }) => {
      const sid = input.session_id.trim()
      // Python `_enable_session_yolo_and_release_pending`: turning YOLO on releases every parked approval but a job's (`once`)
      // before the flag is committed, so a turn blocked on an approval card resumes; turning it off only flips the flag.
      if (!sid) throw new HttpError(400, 'Missing required field(s): session_id')
      if (!input.enabled) {
        const disabled = await ctx.deps.turns.disableYolo(sid)
        if (typeof disabled._status === 'number' && disabled._status >= 400) { const { _status, error, ...rest } = disabled; throw new HttpError(_status, str(error), rest) }
        return disabled as { ok: true; yolo_enabled: boolean }
      }
      const released = await ctx.deps.turns.respondApproval(sid, 'once', '', true)
      if (typeof released._status === 'number' && released._status >= 400) { const { _status, error, ...rest } = released; throw new HttpError(_status, str(error), rest) }
      return { ok: true as const, yolo_enabled: Boolean(released.yolo_enabled ?? ctx.deps.sessions.yolo(sid).yolo_enabled), ...(released.stale_cleared ? { stale_cleared: true } : {}) }
    }),
    import: os.session.import.handler(async ({ input, context: { ctx } }) => await ctx.deps.sessions.import(input, await requestCanManageServer(ctx)) as never),
    regenerateTitle: os.session.regenerateTitle.handler(async ({ input, context: { ctx } }) => {
      const sid = input.session_id
      let session: Session
      try { session = (await ctx.deps.sessionStore.get(sid)) } catch { throw new HttpError(404, 'Session not found') }
      if ((await ctx.deps.sessions.isReadOnly(session)) || (await ctx.deps.sessions.isSubagentViewOnly(sid))) throw new HttpError(403, 'Read-only imported sessions cannot regenerate titles')
      const generated = await ctx.deps.turns.generateTitle(session, { preferLatest: Boolean(input.prefer_latest) })
      if (!generated.title) {
        ctx.deps.log(`[webui] title regenerate failed for ${sid}: status=${generated.status || 'empty'}`)
        throw new HttpError(422, titleFailureReason(generated.status))
      }
      const current = await ctx.deps.sessions.persistGeneratedTitle(sid, generated.title, 'session_title_regenerate')
      return { session: (await ctx.deps.sessions.wireRow(current)), title: current.title, status: generated.status, raw_preview: generated.rawPreview.slice(0, 240) } as never
    }),
    recoveryAudit: os.session.recoveryAudit.handler(async ({ context: { ctx } }) => (await ctx.deps.sessions.recoveryAudit())),
    recoveryRepairSafe: os.session.recoveryRepairSafe.handler(async ({ context: { ctx } }) => {
      const result = await ctx.deps.sessions.recoveryRepairSafe()
      if (!result.clean) throw new RawResponse(409, result)
      return result
    }),
    lineageReport: os.session.lineageReport.handler(async ({ input, context: { ctx } }) => {
      const sid = input.session_id ?? ''
      if (!sid) throw new HttpError(400, 'session_id required')
      const report = await ctx.deps.sessions.lineageReport(sid)
      if (!report.found) throw new HttpError(404, 'Session not found')
      return report as never
    }),
    compressionRecoveryStart: os.session.compressionRecoveryStart.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id')
      const sid = str(input.session_id).trim()
      if (!sid) throw new HttpError(400, 'session_id is required')
      return await ctx.deps.sessions.compressionRecoveryStart(sid) as never
    }),
    // TAL-255: the iOS `/compress` route joins or starts the session's compression job and answers with its result.
    compress: os.session.compress.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id')
      const sid = str(input.session_id).trim()
      await guardVisibility(ctx, sid)
      return ctx.deps.sessions.compressNow(sid, input.focus_topic || input.topic) as never
    }),
    compressStart: os.session.compressStart.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id')
      const sid = str(input.session_id).trim()
      await guardVisibility(ctx, sid)
      return compressionStatusPayload(await ctx.deps.sessions.startCompression(sid, input.focus_topic || input.topic)) as { status: 'running' }
    }),
    // TAL-258: the handoff dock. Rounds decides when to offer it; the summary is generated and appended to the transcript.
    conversationRounds: os.session.conversationRounds.handler(async ({ input, context: { ctx } }) => {
      const { sid, since } = (await handoffInput(ctx, input))
      return (await ctx.deps.sessions.conversationRounds(sid, since))
    }),
    handoffSummary: os.session.handoffSummary.handler(async ({ input, context: { ctx } }) => {
      const { sid, since } = (await handoffInput(ctx, input))
      return (await ctx.deps.sessions.handoffSummary(sid, since))
    }),
    // TAL-2641: the chat's native handoff, through its own owner only.
    nativeHandoff: os.session.nativeHandoff.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      const owner = ctx.deps.sessions.owner
      if (!owner) throw new HttpError(503, 'Native session controls are unavailable')
      return owner.handoff(input)
    }),
    compressStatus: os.session.compressStatus.handler(async ({ input, context: { ctx } }) => {
      const sid = input.session_id.trim()
      if (!sid) throw new HttpError(400, 'session_id is required')
      await guardVisibility(ctx, sid)
      const job = (await ctx.deps.sessions.compressionJob(sid))
      return (job ? compressionStatusPayload(job) : { ok: true, status: 'idle', session_id: sid }) as { status: 'idle' }
    }),
    draftGet: os.session.draftGet.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return (await ctx.deps.sessions.readDraft(input.session_id)) as { draft: { text: string; files: unknown[] }; draft_version: string | null }
    }),
    draftSave: os.session.draftSave.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return (await ctx.deps.sessions.writeDraft(input)) as { ok: true; draft: { text: string; files: unknown[] }; draft_version: string | null; unchanged?: boolean }
    }),
    anchorSceneGet: os.session.anchorSceneGet.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return await ctx.deps.sessions.readAnchorScene(input) as never
    }),
    outboundDraft: os.session.outboundDraft.handler(({ input, context: { ctx } }) => ctx.deps.sessions.reviewOutboundDraft(input)),
    outboundDraftAct: os.session.outboundDraftAct.handler(({ input, context: { ctx } }) => ctx.deps.sessions.reviewOutboundDraft(input)),
    toolResult: os.session.toolResult.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return (await ctx.deps.sessions.readToolResult(input))
    }),
    anchorSceneSave: os.session.anchorSceneSave.handler(async ({ input, context: { ctx } }) => {
      await guardVisibility(ctx, input.session_id)
      return (await ctx.deps.sessions.saveAnchorScene(input)) as { ok: true; message_index: number; message_ref: string }
    }),
  },
  projects: {
    list: os.projects.list.handler(async ({ input, context: { ctx } }) => projectList(ctx.deps, await requestProfileReach(ctx, input.all_profiles))),
    create: os.projects.create.handler(({ input, context: { ctx } }) => projectCreate(ctx.deps, input)),
    rename: os.projects.rename.handler(({ input, context: { ctx } }) => projectRename(ctx.deps, input)),
    setBindings: os.projects.setBindings.handler(async ({ input, context: { ctx } }) => {
      const activeProfile = ctx.deps.activeProfile()
      const visible = (p: Project | undefined): p is Project => !!p && ctx.deps.profilesMatch(p.profile ?? null, activeProfile)
      const current = (await ctx.deps.projects.load()).find((p) => p.project_id === input.project_id)
      if (!visible(current)) throw new HttpError(404, 'Project not found')
      // Every field is validated before the one write, so a refused request changes nothing.
      const before = projectBindings(current)
      const next = { ...before }
      if (input.workspaces !== undefined) {
        const resolved: string[] = []
        for (const raw of input.workspaces) {
          const path = await trustedProjectWorkspace(ctx, raw, activeProfile)
          if (!resolved.includes(path)) resolved.push(path)
        }
        next.workspaces = resolved
        if (next.default_workspace && !resolved.includes(next.default_workspace)) next.default_workspace = null
      }
      if (input.default_workspace !== undefined) {
        const chosen = input.default_workspace?.trim() ? await trustedProjectWorkspace(ctx, input.default_workspace, activeProfile) : null
        if (chosen && !next.workspaces.includes(chosen)) throw new HttpError(400, "The default workspace must be one of the project's workspaces")
        next.default_workspace = chosen
      }
      if (input.model_provider !== undefined && input.model === undefined) throw new HttpError(400, 'model_provider requires model')
      if (input.model !== undefined) {
        const [model, provider] = input.model?.trim() ? ctx.deps.sessions.deps.modelStateFromRequest(input.model, input.model_provider ?? null, null) : [null, null]
        // A bare id never picks its provider: several providers can serve the same id.
        if (model && !provider) throw new HttpError(400, 'Choose the provider that serves this model')
        // A saved pair the catalog no longer offers stays as is; any other pair must be one the catalog offers.
        if (model && provider && !(model === before.model && provider === before.model_provider)) {
          const option = (await ctx.deps.catalog.modelOptionResolver(ctx.deps.profileHome(activeProfile)))(model, provider)
          if (!option) throw new HttpError(400, `${model} is not offered by ${provider}`)
        }
        next.model = model
        next.model_provider = provider
      }
      const project = await ctx.deps.projects.mutate((rows) => {
        const row = rows.find((p) => p.project_id === input.project_id)
        if (!visible(row)) throw new HttpError(404, 'Project not found')
        if (JSON.stringify(projectBindings(row)) !== JSON.stringify(before)) throw new HttpError(409, 'The project changed; reopen it and try again')
        Object.assign(row, next)
        // Upstream's single-workspace alias follows the default when a row carries it.
        if ('workspace' in row) row.workspace = next.default_workspace ?? next.workspaces[0] ?? null
        return row
      })
      ctx.deps.events.publish('project_rename', { profile: activeProfile })
      return { ok: true as const, project: (await projectViews(ctx.deps, [project]))[0]! }
    }),
    delete: os.projects.delete.handler(async ({ input, context: { ctx } }) => {
      const activeProfile = ctx.deps.activeProfile()
      await ctx.deps.projects.mutate((projects) => {
        const position = projects.findIndex((p) => p.project_id === input.project_id)
        const proj = projects[position]
        if (!proj || !ctx.deps.profilesMatch(proj.profile ?? null, activeProfile)) throw new HttpError(404, 'Project not found')
        projects.splice(position, 1)
      })
      await ctx.deps.sessionStore.unlinkProject(input.project_id)
      ctx.deps.events.publish('project_delete', { profile: activeProfile })
      return { ok: true as const }
    }),
  },
  activity: {
    summary: os.activity.summary.handler(async ({ input, context: { ctx } }) => {
      const session = await ensureTrustedAuthSession(ctx)
      const bound = str(session?.bound_profile).trim() || null
      const active = bound ?? activeProfileName(ctx)
      const profile = str(input.profile).trim() || active
      // A login bound to one profile, or a server pinned to one, never reads another profile's activity.
      if ((bound || ctx.deps.isolatedProfileMode()) && !ctx.deps.profilesMatch(profile, active)) throw new HttpError(403, 'This sign-in cannot read another profile')
      const key = ctx.deps.isRootProfile(profile) ? 'default' : profile
      // A run that replaced another mid-build drops its row from that build; one rebuild picks it up.
      let replaced = false
      let rows = await ctx.deps.activity.states(key, () => { replaced = true })
      if (replaced) rows = await ctx.deps.activity.states(key, () => undefined)
      return activitySummary(rows, (owner) => ctx.deps.sessions.personMaySee(owner), ctx.deps.sessions.deps.redactEnabled())
    }),
  },
  talaria: {
    pair: os.talaria.pair.handler(async ({ input, context }) => {
      const { ctx } = context
      const session = await ensureTrustedAuthSession(ctx)
      const bound = str(session?.bound_profile).trim() || null
      // Owner permission authorizes publisher registration; it never widens which profile's data the caller reaches.
      const operator = await sessionCanManageServer(ctx, session)
      return relayCall(() => ctx.deps.relay.pair(input, bound ?? ctx.deps.activeProfile(), operator, personIdentity(session)?.id))
    }),
    presence: os.talaria.presence.handler(async ({ input, context }) => {
      const { ctx } = context
      return relayCall(async () => {
        const session = await ensureTrustedAuthSession(ctx)
        const access = personIsolationEnabled(ctx.deps.config.env) ? {
          personId: personIdentity(session)?.id ?? null, serverOwner: await sessionCanManageServer(ctx, session),
        } : undefined
        return ctx.deps.relay.presence.update(input, requesterProfile(ctx, session), access)
      })
    }),
    viewed: os.talaria.viewed.handler(async ({ input, context: { ctx } }) => {
      const sid = input.session_id.trim()
      if (personIsolationEnabled(ctx.deps.config.env)) await guardVisibility(ctx, sid)
      await ctx.deps.notifications.markViewed(sid)
      await ctx.deps.sessions.markViewed(sid, requesterProfile(ctx, await ensureTrustedAuthSession(ctx)))
      return { ok: true as const }
    }),
  },
  webPush: {
    status: os.webPush.status.handler(async ({ input, context: { ctx } }) => webPushCall(async () => ctx.deps.webPush.status(input.endpoint, await notificationRequester(ctx)))),
    subscribe: os.webPush.subscribe.handler(async ({ input, context: { ctx } }) => webPushCall(async () => ({ ok: true as const, ...(await ctx.deps.webPush.subscribe(input, await notificationRequester(ctx))) }))),
    update: os.webPush.update.handler(async ({ input, context: { ctx } }) => webPushCall(async () => ({ ok: true as const, ...(await ctx.deps.webPush.update(input.endpoint, input.preferences, await notificationRequester(ctx))) }))),
    unsubscribe: os.webPush.unsubscribe.handler(async ({ input, context: { ctx } }) => webPushCall(async () => { await ctx.deps.webPush.unsubscribe(input.endpoint, await notificationRequester(ctx)); return { ok: true as const } })),
  },
  share: {
    create: os.share.create.handler(async ({ input, context: { ctx } }) => {
      const sid = input.session_id.trim()
      if (!sid) throw new HttpError(400, 'session_id is required')
      return await ctx.deps.sessions.createShare(sid) as never
    }),
    revoke: os.share.revoke.handler(async ({ input, context: { ctx } }) => {
      const sid = input.session_id.trim()
      if (!sid) throw new HttpError(400, 'session_id is required')
      return await ctx.deps.sessions.revokeShare(sid) as never
    }),
    read: os.share.read.handler(async ({ input, context: { ctx } }) => {
      ctx.extraResponseHeaders = { 'x-robots-tag': 'noindex, nofollow' }
      return await ctx.deps.sessions.loadShare(input.token.trim()) as never
    }),
  },
  workspaces: {
    list: os.workspaces.list.handler(({ context: { ctx } }) => workspaceList(ctx.deps)),
    suggest: os.workspaces.suggest.handler(async ({ input, context: { ctx } }) => {
      const prefix = input.prefix ?? ''
      const suggestions = await ctx.deps.workspaces.suggest(prefix, 12, ctx.deps.activeProfile())
      return { suggestions, prefix, ...folderBrowse(prefix, suggestions, ctx.deps.workspaces.home) }
    }),
    add: os.workspaces.add.handler(async ({ input, context: { ctx } }) => workspaceAdd(ctx.deps, input, await requestCanManageServer(ctx)) as never),
    remove: os.workspaces.remove.handler(async ({ input, context: { ctx } }) => {
      const pathStr = input.path.trim()
      if (!pathStr) throw new HttpError(400, 'path is required')
      const workspaces = await ctx.deps.workspaces.edit(ctx.deps.activeProfile(), (entries) => entries.filter((w) => w.path !== pathStr))
      return { ok: true as const, workspaces } as never
    }),
    rename: os.workspaces.rename.handler(({ input, context: { ctx } }) => workspaceRename(ctx.deps, input) as never),
    reorder: os.workspaces.reorder.handler(async ({ input, context: { ctx } }) => {
      const paths = input.paths
      if (!Array.isArray(paths) || !paths.length) throw new HttpError(400, 'paths is required and must be a list')
      const workspaces = await ctx.deps.workspaces.edit(ctx.deps.activeProfile(), (entries) => {
        const byPath = new Map(entries.map((w) => [w.path, w]))
        const reordered: WorkspaceEntry[] = []
        const seen = new Set<string>()
        for (const raw of paths) {
          const p = String(raw).trim()
          const entry = byPath.get(p)
          if (entry && !seen.has(p)) { reordered.push(entry); seen.add(p) }
        }
        for (const w of entries) if (!seen.has(w.path)) reordered.push(w)
        return reordered
      })
      return { ok: true as const, workspaces } as never
    }),
  },
  files: {
    list: os.files.list.handler(async ({ input, context: { ctx } }) => {
      if (input.source === 'managed') { await guardVisibility(ctx, input.session_id); return managedBuffers(ctx, input, 'list') as never }
      if (!input.session_id) throw new HttpError(400, 'session_id is required')
      await guardVisibility(ctx, input.session_id)
      // Python `_handle_list` resolved the workspace directly and answered 404 with the trust error; the POST file ops
      // keep `get_session_for_file_ops`' lenient fallback.
      const s = (await fileOpsSession(ctx, input.session_id, { strictWorkspace: true }))
      const rel = input.path ?? '.'
      try {
        workspaceFileTarget(ctx, s.workspace, rel)
        const { entries, nextCursor } = listDirPage(s.workspace, rel, { showHidden: input.show_hidden === '1', cursor: input.cursor })
        return { source: 'workspace' as const, entries: serializeEntriesForBrowser(entries) as { name: string; path: string; type: 'dir' | 'file' | 'symlink'; workspace_sort_rank: number }[], signature: dirSignature(s.workspace, rel, entries), path: rel, workspace: s.workspace, workspace_recovered: s.recovered, ...(nextCursor ? { next_cursor: nextCursor } : {}) }
      } catch (error) {
        throw fileError(error, 404)
      }
    }),
    read: os.files.read.handler(async ({ input, context: { ctx } }) => {
      try {
        const file = await readFileView(ctx, input)
        // TAL-2652: a workspace or local file's bytes also stream from its raw or media route; a managed buffer has none.
        const served = input.source !== 'managed'
        return { ...file, download_allowed: served, open_allowed: served }
      } catch (error) {
        throw fileReadRefusal(error)
      }
    }),
    access: os.files.access.handler(async ({ input, context: { ctx } }) => fileAccess(ctx, input.url)),
    save: os.files.save.handler(async ({ input, context: { ctx } }) => {
      if (input.source === 'managed') { await guardVisibility(ctx, input.session_id); return managedBuffers(ctx, input, 'save') as never }
      requireFields(input, 'session_id', 'path')
      const s = (await fileOpsSession(ctx, input.session_id))
      try {
        if (officeFormat(input.path)) throw new HttpError(400, 'Use /api/file/office-save for Office documents')
        const root = s.workspace
        assertWorkspaceFree(ctx.deps, root)
        const target = workspaceFileTarget(ctx, root, input.path)
        if (isSymlinkAt(join(root, input.path))) throw new HttpError(400, 'Cannot save to a symlinked entry')
        if (!existsSync(target)) throw new HttpError(404, 'File not found')
        if (statSync(target).isDirectory()) throw new HttpError(400, 'Cannot save: path is a directory')
        const data = Buffer.from(input.content, 'utf8')
        if (data.length > MAX_FILE_BYTES) throw workspaceTextSizeError('save')
        const revision = replaceAnchoredFile(root, target, data, input.base_revision)
        return { ok: true as const, path: input.path, size: data.length, ...(revision ? { revision } : {}) }
      } catch (error) {
        throw fileError(error)
      }
    }),
    /**
     * TAL-262: an editable `.docx` preview's text saved back as its paragraphs. The checks run in the text save's order,
     * then the save holds the workspace against Git while it rebuilds the package, and replaces the file only once the
     * rebuilt package still previews as editable.
     */
    officeSave: os.files.officeSave.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id', 'path')
      const s = (await fileOpsSession(ctx, input.session_id))
      try {
        const root = s.workspace
        assertWorkspaceFree(ctx.deps, root)
        const target = workspaceFileTarget(ctx, root, input.path)
        if (isSymlinkAt(join(root, input.path))) throw new HttpError(400, 'Cannot save to a symlinked entry')
        if (!existsSync(target)) throw new HttpError(404, 'File not found')
        if (statSync(target).isDirectory()) throw new HttpError(400, 'Cannot save: path is a directory')
        const format = officeFormat(input.path)
        if (!format) throw new HttpError(400, 'Office save is only available for .docx, .xlsx, and .pptx files')
        if (format !== 'docx') throw new HttpError(400, `${format} is preview-only`)
        return await ctx.deps.git.holdWrite(root, async () => {
          const base = readFileSnapshot(root, input.path)
          if (input.base_revision !== undefined && base.revision !== input.base_revision) throw new FileRevisionConflict()
          const saved = await saveDocx(base.bytes, input.content)
          const revision = replaceAnchoredFile(root, target, saved.bytes, input.base_revision)
          return { ...officeFilePreview({ ...saved.preview, path: input.path }), ok: true as const, source: 'workspace' as const, ...(revision ? { revision } : {}) }
        })
      } catch (error) {
        throw fileError(error)
      }
    }),
    /** TAL-3242: the report's formats written into a fresh folder beside it; see `workspace/report-export.ts`. */
    exportReport: os.files.exportReport.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id', 'path')
      const s = (await fileOpsSession(ctx, input.session_id))
      const sidecar = ctx.deps.sidecar()
      const profileHome = sessionProfileHome(ctx, s)
      if (!(await reportExportCapability(sidecar, profileHome)).supported || !sidecar) throw new HttpError(409, 'This Hermes Agent cannot export reports', { condition: 'report_export_unsupported' })
      try {
        const root = s.workspace
        assertWorkspaceFree(ctx.deps, root)
        return await ctx.deps.git.holdWrite(root, () => exportReport({
          sidecar, profileHome, root, rel: input.path, formats: input.formats, baseRevision: input.base_revision,
          guard: (path) => workspaceFileTarget(ctx, root, path),
        }))
      } catch (error) {
        throw fileError(error, 404)
      }
    }),
    create: os.files.create.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id', 'path')
      const s = (await fileOpsSession(ctx, input.session_id))
      try {
        const root = s.workspace
        assertWorkspaceFree(ctx.deps, root)
        const target = workspaceFileTarget(ctx, root, input.path)
        if (existsSync(target)) throw new HttpError(400, 'File already exists')
        const data = Buffer.from(input.content ?? '', 'utf8')
        const fd = openAnchoredCreateFd(root, target)
        try { writeFully(fd, data) } finally { closeSync(fd) }
        return { ok: true as const, path: relative(resolvePathLikePython(root), target).split('\\').join('/') }
      } catch (error) {
        if (error instanceof FileExistsError) throw new HttpError(400, 'File already exists')
        throw fileError(error)
      }
    }),
    createDir: os.files.createDir.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id', 'path')
      const s = (await fileOpsSession(ctx, input.session_id))
      try {
        const root = s.workspace
        assertWorkspaceFree(ctx.deps, root)
        const target = workspaceFileTarget(ctx, root, input.path)
        if (existsSync(target)) throw new HttpError(400, 'Path already exists')
        makeAnchoredDir(root, target)
        return { ok: true as const, path: relative(resolvePathLikePython(root), target).split('\\').join('/') }
      } catch (error) {
        throw fileError(error)
      }
    }),
    delete: os.files.delete.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id', 'path')
      const s = (await fileOpsSession(ctx, input.session_id))
      try {
        const root = s.workspace
        assertWorkspaceFree(ctx.deps, root)
        const target = workspaceFileTarget(ctx, root, input.path)
        if (isSymlinkAt(join(root, input.path))) throw new HttpError(400, 'Cannot delete a symlinked entry')
        if (!existsSync(target)) throw new HttpError(404, 'File not found')
        if (statSync(target).isDirectory()) {
          if (!input.recursive) throw new HttpError(400, 'Set recursive=true to delete directories')
          assertWorkspaceFileAllowed(ctx, target, true)
          rmtreeAnchored(root, target)
        } else unlinkAnchored(root, target)
        return { ok: true as const, path: input.path }
      } catch (error) {
        throw fileError(error)
      }
    }),
    rename: os.files.rename.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id', 'path', 'new_name')
      const s = (await fileOpsSession(ctx, input.session_id))
      try {
        const root = s.workspace
        assertWorkspaceFree(ctx.deps, root)
        const rootResolved = resolvePathLikePython(root)
        const source = workspaceFileTarget(ctx, root, input.path)
        if (isSymlinkAt(join(root, input.path))) throw new HttpError(400, 'Cannot rename a symlinked entry')
        if (!existsSync(source)) throw new HttpError(404, 'File not found')
        const newName = input.new_name.trim()
        if (!newName || newName.includes('/') || newName.includes('\\') || newName.includes('..')) throw new HttpError(400, 'Invalid file name')
        const dest = join(dirname(source), newName)
        if (existsSync(dest)) throw new HttpError(400, `A file named "${newName}" already exists`)
        assertWorkspaceFileAllowed(ctx, source, true)
        assertWorkspaceFileAllowed(ctx, dest, true)
        renameAnchored(root, source, dest)
        return { ok: true as const, old_path: input.path, new_path: relative(rootResolved, dest).split('\\').join('/') }
      } catch (error) {
        if (error instanceof FileExistsError) throw new HttpError(400, `A file named "${input.new_name}" already exists`)
        throw fileError(error)
      }
    }),
    move: os.files.move.handler(async ({ input, context: { ctx } }) => {
      requireFields({ ...input, dest_dir: input.dest_dir ?? input.destination }, 'session_id', 'path', 'dest_dir')
      const destDirRaw = (input.dest_dir ?? input.destination ?? '.').trim() || '.'
      const s = (await fileOpsSession(ctx, input.session_id))
      try {
        const root = s.workspace
        assertWorkspaceFree(ctx.deps, root)
        const rootResolved = resolvePathLikePython(root)
        const source = workspaceFileTarget(ctx, root, input.path)
        if (isSymlinkAt(join(root, input.path))) throw new HttpError(400, 'Cannot move a symlinked entry')
        if (!existsSync(source)) throw new HttpError(404, 'File not found')
        if (destDirRaw.split('/').includes('..')) throw new HttpError(400, 'Invalid destination')
        const destParent = workspaceFileTarget(ctx, root, destDirRaw)
        if (!existsSync(destParent) || !statSync(destParent).isDirectory()) throw new HttpError(404, 'Destination folder not found')
        if (statSync(source).isDirectory() && isWithin(resolvePathLikePython(destParent), resolvePathLikePython(source))) throw new HttpError(400, 'Cannot move a folder into itself or its subfolder')
        const dest = join(destParent, basename(source))
        if (resolvePathLikePython(dest) === resolvePathLikePython(source)) return { ok: true as const, old_path: input.path, new_path: relative(rootResolved, source).split('\\').join('/') }
        if (existsSync(dest)) throw new HttpError(400, `A file named "${basename(source)}" already exists in that folder`)
        assertWorkspaceFileAllowed(ctx, source, true)
        assertWorkspaceFileAllowed(ctx, dest, true)
        renameAnchored(root, source, dest)
        return { ok: true as const, old_path: input.path, new_path: relative(rootResolved, dest).split('\\').join('/') }
      } catch (error) {
        if (error instanceof FileExistsError) throw new HttpError(400, `A file named "${basename(input.path)}" already exists in that folder`)
        throw fileError(error)
      }
    }),
    reveal: os.files.reveal.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id', 'path')
      const s = (await fileOpsSession(ctx, input.session_id))
      try {
        const target = workspaceFileTarget(ctx, s.workspace, input.path)
        if (!existsSync(target)) throw new HttpError(404, `File not found: ${target}`)
        const targetStr = ctx.deps.vscode().translate(target)
        const system = platform()
        if (system === 'darwin') await spawnDetached(['open', '-R', targetStr])
        else if (system === 'win32') await spawnDetached(['explorer.exe', `/select,${targetStr}`])
        else await spawnDetached(['xdg-open', dirname(targetStr)])
        return { ok: true as const, path: input.path }
      } catch (error) {
        throw fileError(error)
      }
    }),
    path: os.files.path.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id', 'path')
      const s = (await fileOpsSession(ctx, input.session_id))
      try {
        return { ok: true as const, path: workspaceFileTarget(ctx, s.workspace, input.path) }
      } catch (error) {
        throw fileError(error)
      }
    }),
    openVsCode: os.files.openVsCode.handler(async ({ input, context: { ctx } }) => {
      requireFields(input, 'session_id', 'path')
      const s = (await fileOpsSession(ctx, input.session_id))
      try {
        const target = workspaceFileTarget(ctx, s.workspace, input.path)
        if (!existsSync(target)) throw new HttpError(404, `File not found: ${target}`)
        const vscode = ctx.deps.vscode()
        const cmd = vscode.command()
        if (!cmd) throw new HttpError(400, `VS Code command not found: ${pyRepr(vscode.configuredCommand)}. Install VS Code and ensure the 'code' CLI is on PATH, or set vscode.command in config.yaml to the full path.`)
        await spawnDetached([cmd, vscode.translate(target)])
        return { ok: true as const, path: input.path }
      } catch (error) {
        throw fileError(error)
      }
    }),
    escapeAuthorize: os.files.escapeAuthorize.handler(async ({ input, context: { ctx } }) => {
      // A Referer alone is not a browser fetch: Python required `Origin`, which the global CSRF check has already matched.
      if (!ctx.header('origin')) throw new HttpError(403, 'browser origin required')
      if (input.token?.trim()) throw new HttpError(400, 'token must not be provided')
      const sid = (input.session_id ?? '').trim()
      const rel = (input.path ?? '').trim()
      if (!sid) throw new HttpError(400, 'session_id is required')
      if (!rel) throw new HttpError(400, 'path is required')
      const s = (await fileOpsSession(ctx, sid))
      try {
        return ctx.deps.escapeGrants.authorize(s.workspace, sid, s.profile, rel, await escapeFence(ctx))
      } catch (error) {
        throw fileError(error, 404)
      }
    }),
    escapeList: os.files.escapeList.handler(async ({ input, context: { ctx } }) => {
      const req = (await escapeRequest(ctx, input.session_id, input.token, input.path ?? '.'))
      try {
        const listing = ctx.deps.escapeGrants.list(req)
        return { ...listing, entries: serializeEntriesForBrowser(listing.entries) } as never
      } catch (error) {
        throw fileError(error, 404)
      }
    }),
    escapeRead: os.files.escapeRead.handler(async ({ input, context: { ctx } }) => {
      const req = (await escapeRequest(ctx, input.session_id, input.token, input.path ?? ''))
      try {
        const file = ctx.deps.escapeGrants.read(req)
        // The frame loads the bytes through the same grant; the workspace preview grant would outlive and skip its re-checks.
        return (file.preview === 'html' ? { ...file, preview_url: `api/escape/file/raw?${new URLSearchParams({ session_id: String(input.session_id), token: String(input.token), path: req.requestPath, inline: '1' }).toString()}` } : file) as never
      } catch (error) {
        throw fileError(error, 404)
      }
    }),
  },
})

/** TAL-2586: a non-owner's escape grant stops at the same protected roots as its workspaces (TAL-2200); the owner's does not. */
async function escapeFence(ctx: RequestContext): Promise<EscapeFence> {
  if (await requestCanManageServer(ctx)) return () => false
  return (path) => ctx.deps.workspaces.protectedFromNonOwner(path)
}

/** The escape routes' shared front half: required ids, the session, and the grant re-check (403 when it fails). */
export async function escapeRequest(ctx: RequestContext, sid: string | undefined, token: string | undefined, rel: string): Promise<EscapeRequest> {
  if (!sid) throw new HttpError(400, 'session_id is required')
  if (!token) throw new HttpError(400, 'token is required')
  const s = (await fileOpsSession(ctx, sid))
  try {
    const grant = ctx.deps.escapeGrants.resolve(s.workspace, sid, s.profile, token, rel, await escapeFence(ctx))
    assertWorkspaceFileAllowed(ctx, join(grant.externalRoot, grant.externalRel))
    return grant
  } catch (error) {
    if (error instanceof EscapeGrantExpired) throw new HttpError(403, error.message)
    throw fileError(error, 404)
  }
}

function isSymlinkAt(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink() } catch { return false }
}

/** Workspace writes are synchronous, so refusing while Git holds the workspace keeps the two from overlapping. */
function assertWorkspaceFree(deps: AppDeps, path: string): void {
  if (deps.git.workspaceBusy(path)) throw new HttpError(409, WORKSPACE_BUSY_MESSAGE)
}

/** `files.read` before its byte actions: a managed buffer, an authorized local file, or a workspace file. */
async function readFileView(ctx: RequestContext, input: { session_id: string; path: string; source?: 'workspace' | 'managed' | 'local' | undefined }) {
  if (input.source === 'managed') { await guardVisibility(ctx, input.session_id); return managedBuffers(ctx, input, 'read') as never }
  if (!input.session_id) throw new HttpError(400, 'session_id is required')
  await guardVisibility(ctx, input.session_id)
  if (!input.path) throw new HttpError(400, 'path is required')
  if (input.source === 'local') {
    const { session, profile } = await fileSourceSession(ctx, input.session_id)
    const activeProfile = session?.profile ?? profile
    if (!ctx.deps.workspaces.profileSupportsLocalIo(activeProfile)) {
      throw new HttpError(400, REMOTE_WORKSPACE_UNSUPPORTED_CODE, { message: REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE })
    }
    let target: string
    try { target = mediaTarget(input.path) } catch { throw new HttpError(400, 'Invalid path') }
    const serverOwner = await requestCanManageServer(ctx)
    const access = await resolveMediaAccess(mediaAccessFor(ctx.deps.mediaAccess, serverOwner, activeProfileName(ctx), input.session_id))
    const anchorRoot = mediaAccessResolver(session, access)(target, target, false)?.root
    if (!anchorRoot) throw new HttpError(403, 'Path not in allowed location')
    const rel = relative(anchorRoot, target)
    if (!rel || rel.startsWith('..')) throw new HttpError(403, 'Path not in allowed location')
    try {
      const preview = readFilePreview(anchorRoot, rel, { revision: false, denyHardLinks: true })
      const base = {
        ...preview,
        source: 'local' as const,
        read_only: true as const,
        path: target,
        name: basename(target),
        display_path: displayPath(ctx.deps.workspaces.homePath(), target),
      }
      if (base.preview === 'html') {
        const ws = session?.workspace.trim() || null
        const previewWorkspace = ws
          ? (!serverOwner
            ? await ctx.deps.workspaces.resolveTrusted(ws, activeProfile, serverOwner).catch(() => null)
            : ws)
          : null
        if (previewWorkspace) {
          try {
            const wsTarget = workspaceFileTarget(ctx, previewWorkspace, target)
            return { ...base, preview_url: previewUrl(ctx.deps.auth.signingKey(), previewWorkspace, wsTarget) }
          } catch { /* outside workspace: omit inline HTML execution */ }
        }
      }
      return base
    } catch (error) {
      if (error instanceof HardLinkError) throw new HttpError(403, 'Path not in allowed location')
      if (error instanceof FileTooLargeError) throw workspaceTextSizeError('read')
      throw error
    }
  }
  const s = (await fileOpsSession(ctx, input.session_id))
  try {
    workspaceFileTarget(ctx, s.workspace, input.path)
    const file = { ...readFilePreview(s.workspace, input.path, { revision: true }), source: 'workspace' as const }
    if (file.preview === 'markdown') return { ...file, export: await reportExportCapability(ctx.deps.sidecar(), sessionProfileHome(ctx, s)) }
    return (file.preview === 'html' ? { ...file, preview_url: previewUrl(ctx.deps.auth.signingKey(), s.workspace, input.path) } : file)
  } catch (error) {
    if (error instanceof FileTooLargeError) throw workspaceTextSizeError('read')
    throw error
  }
}

/**
 * TAL-2652: a read refused because the file is missing (404) or unreadable (403) says which, and that no byte action of
 * the same file is allowed. Any other refusal (bad input, too large, a full disk) keeps its own answer.
 */
function fileReadRefusal(error: unknown): Error {
  const mapped = fileError(error, 404)
  const kind = accessErrorKind(error) ?? (mapped instanceof HttpError ? accessStatusKind(mapped.status) : null)
  if (!kind || !(mapped instanceof HttpError)) return mapped
  const { error: message, ...data }: FileAccessError = { error: kind === 'forbidden' ? 'Permission denied' : mapped.message, access_error: kind, download_allowed: false, open_allowed: false }
  return new HttpError(kind === 'forbidden' ? 403 : 404, message, { ...mapped.data, ...data })
}

function workspaceTextSizeError(operation: 'read' | 'save'): HttpError {
  const limit = MAX_FILE_BYTES.toLocaleString('en-US')
  const { error, ...data }: WorkspaceTextSizeError = {
    error: operation === 'read'
      ? `File is too large to preview (${limit}-byte limit).`
      : `File is too large to save. Shorten your draft to ${limit} bytes or less.`,
    condition: 'file_too_large',
    max_bytes: MAX_FILE_BYTES,
    ...(operation === 'read' ? { download_allowed: true } : {}),
  }
  return new HttpError(413, error, data)
}

export function fileError(error: unknown, notFoundStatus = 400): Error {
  if (error instanceof HttpError) return error
  if (error instanceof FileRevisionConflict) return new HttpError(409, 'File changed since you started editing. Copy your draft before discarding it to load the latest version.', { condition: 'file_revision_conflict' })
  if (error instanceof HttpFailure) return new HttpError(error.status, error.message, error.extra)
  if (error instanceof OfficeError) return new HttpError(400, error.message)
  // A full disk reaches the dispatcher unchanged, which answers 507 (TAL-2716).
  if (storageFull(error)) return error as Error
  if (error instanceof NotFoundError || error instanceof PathTraversalError || error instanceof FileTooLargeError) return new HttpError(notFoundStatus, sanitizeError(error))
  if (error instanceof Error && 'code' in error) return new HttpError(notFoundStatus, sanitizeError(error))
  return error as Error
}

export interface FileOpsSession { workspace: string; profile: string | null; recovered: boolean; session: Session | null }

function sessionProfileHome(ctx: RequestContext, s: FileOpsSession): string {
  return ctx.deps.profileHome(s.profile || ctx.deps.activeProfile())
}

/**
 * Python `get_session_for_file_ops` + `_file_ops_session_or_error`. A session the Agent owns in the active profile's
 * `state.db` but that has no `sessions/<sid>.json` (CLI, messaging) is served as an external view bound to the active
 * workspace, as the sidebar already lists it (issue #3280).
 */
export async function fileOpsSession(ctx: RequestContext, sid: string, opts: { strictWorkspace?: boolean } = {}): Promise<FileOpsSession> {
  const { session, profile } = await fileSourceSession(ctx, sid)
  const serverOwner = await requestCanManageServer(ctx)
  if (!session) {
    if (!ctx.deps.workspaces.profileSupportsLocalIo(profile)) throw new HttpError(400, REMOTE_WORKSPACE_UNSUPPORTED_CODE, { message: REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE })
    const workspace = await ctx.deps.workspaces.lastWorkspace(profile)
    if (!serverOwner || ctx.deps.workspaces.isInWebState(workspace)) {
      try { await ctx.deps.workspaces.resolveTrusted(workspace, profile, serverOwner) } catch { throw new HttpError(403, 'Workspace is not trusted') }
    }
    return { workspace, profile, recovered: false, session: null }
  }
  if (!ctx.deps.workspaces.profileSupportsLocalIo(session.profile)) throw new HttpError(400, REMOTE_WORKSPACE_UNSUPPORTED_CODE, { message: REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE })
  const missing = session.workspace
  let workspace = missing
  let recovered = false
  try {
    ;[workspace, recovered] = (await ctx.deps.workspaces.resolveImplicitWithRecovery(session.workspace, async (p) => (await ctx.deps.workspaces.lastWorkspace(p)), session.profile, serverOwner))
  } catch (error) {
    if (!serverOwner || ctx.deps.workspaces.isInWebState(workspace)) throw new HttpError(403, 'Workspace is not trusted')
    if (opts.strictWorkspace) throw new HttpError(404, error instanceof Error ? error.message : 'Workspace is not trusted')
    workspace = session.workspace
  }
  if (recovered) {
    const store = ctx.deps.sessionStore
    const changed = await store.withLock(sid, async () => {
      const current = await store.get(sid)
      if (current.workspace !== missing) return true
      current.workspace = workspace
      // A new chat without a message stays unsaved.
      try { if (await store.backend.exists(sid)) await store.save(current, { touchUpdatedAt: false }) } catch { /* recovery persistence is best effort */ }
      return false
    })
    // The chat may be deleted or given another workspace while this waits; the request then never acts in the fallback.
    if (changed) return fileOpsSession(ctx, sid, opts)
    if (session.workspace === missing) session.workspace = workspace
  }
  return { workspace, profile: session.profile, recovered, session }
}

/**
 * Python `spawn_detached_app`: `Popen` raised synchronously when the launcher binary was missing, so the route answered
 * 400 instead of `{ok:true}`; Node reports that on the `error` event, awaited here before the handler answers.
 */
function spawnDetached(cmd: string[]): Promise<void> {
  const [file, ...args] = cmd
  if (!file) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore' })
    child.once('error', (error: NodeJS.ErrnoException) => { reject(new HttpError(400, error.code ? pyOsError(error, file) : sanitizeError(error))) })
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

/** Alerts are scoped like presence leases: the login's bound profile, else the active one, with root as `default`. */
export async function notificationRequester(ctx: RequestContext): Promise<WebPushRequester> {
  const session = await ensureTrustedAuthSession(ctx)
  return { profile: requesterProfile(ctx, session), login: session?.token ? loginHash(session.token) : null, origin: new URL(await requestBaseUrl(ctx)).origin }
}

/** The profile a request acts as: its sign-in's bound profile, else the active one; the root profile is `default`. */
function requesterProfile(ctx: RequestContext, session: Awaited<ReturnType<typeof ensureTrustedAuthSession>>): string {
  const name = str(session?.bound_profile).trim() || ctx.deps.activeProfile()
  return ctx.deps.isRootProfile(name) ? 'default' : name
}

async function webPushCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof WebPushRequestError) throw new HttpError(error.status, error.message)
    throw error
  }
}

async function relayCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof RelayPairingError) throw new HttpError(error.status, error.message)
    throw error
  }
}
