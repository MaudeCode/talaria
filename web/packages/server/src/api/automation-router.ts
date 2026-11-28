/** Crons, kanban, extensions, and terminal procedures (Python `api/routes.py` cron/terminal/extension sections, `api/kanban_bridge.py`). */
import { implement } from '@orpc/server'
import { automationContract, type SidecarMethodName, type SidecarParams } from '@maudecode/talaria-web-contracts'
import { HttpError, type ApiContext } from './router.js'
import { requestSessionIdGuard } from './session-visibility.js'
import type { RequestContext } from '../http/context.js'
import { activeProfileName, ensureTrustedAuthSession, requestCanManageServer, sessionCanManageServer } from '../auth/gate.js'
import { HttpFailure } from '../sessions/service.js'
import { SessionNotFound } from '../sessions/store.js'
import { ConfigUnavailable, type Dict } from '../config/agent-config.js'
import { SidecarError } from '../sidecar/client.js'
import { dashboardScope, isAgentDashboardId } from '../tools/dashboard-plugins.js'
import { ExtensionError } from '../tools/extensions.js'
import { listCronScripts } from '../tools/cron-scripts.js'
import { boardSlug, intQuery, kanbanFailure, truthyQuery, withKanbanPolicy, withStatsTotals } from '../tools/kanban.js'
import { TerminalNotRunning } from '../tools/terminal.js'
import { sessionTerminal, startSessionTerminal, terminalSlice, TerminalRefused } from '../tools/agent-terminal.js'
import { onboardingGateAllows } from './settings-router.js'
import { requestProfileReach } from './sessions-router.js'
import { updateNotificationScope } from './notification-scope.js'
import { sanitizeError } from '../workspace/media.js'
import { containsQuery, str } from '../util.js'

const os = implement(automationContract).$context<ApiContext>().use(requestSessionIdGuard)

const TERMINAL_GATE_DENIED = 'Embedded terminal is only available from local networks when authentication is not configured. Configure a password/passkey, or set TALARIA_WEB_ONBOARDING_OPEN=1 to allow it on a deliberately-exposed server.'
const REMOTE_TERMINAL_ERROR = { error: 'remote_terminal_backend_unsupported', message: 'Embedded terminal is only supported for local terminal backends.' }

function failure(error: unknown): never {
  if (error instanceof HttpError) throw error
  if (error instanceof HttpFailure) throw new HttpError(error.status, error.message, error.extra)
  if (error instanceof ExtensionError) throw new HttpError(error.status, error.message)
  if (error instanceof SessionNotFound) throw new HttpError(404, 'Session not found')
  if (error instanceof ConfigUnavailable) throw new HttpError(503, error.message)
  if (error instanceof SidecarError && error.condition === 'plugin_toggle_refused') throw new HttpError(409, error.message, { condition: error.condition })
  if (error instanceof SidecarError) throw new HttpError(error.condition === 'sidecar_unavailable' ? 503 : 500, error.message, { condition: error.condition })
  throw error
}

/** Handler boundary: contract outputs are pinned loose objects (index signatures), so the concrete return type is erased here like the `as never` casts elsewhere. */
async function run<T>(fn: () => Promise<T> | T): Promise<never> {
  try {
    return (await fn()) as never
  } catch (error) {
    return failure(error)
  }
}

const home = (ctx: RequestContext): string => ctx.deps.profileHome(activeProfileName(ctx))
const boardOf = (v: unknown): string | null => str(v).trim() || null

/** Profiles this login may run agent work as (Kanban assignees, cron execution profiles): `null` for the owner, `[bound]` for a profile-bound login, else the active profile's reach. */
export async function executionProfileScope(ctx: RequestContext): Promise<string[] | null> {
  const session = await ensureTrustedAuthSession(ctx)
  if (await sessionCanManageServer(ctx, session)) return null
  const bound = session?.bound_profile?.trim()
  return bound ? [bound] : ctx.deps.crons.accessibleProfileNames(activeProfileName(ctx))
}

export async function kanbanCall<M extends Extract<SidecarMethodName, `kanban.${string}`>>(ctx: RequestContext, method: M, params: SidecarParams<M>) {
  const allowed = await executionProfileScope(ctx)
  if (method === 'kanban.create_task' && allowed !== null) {
    const { task } = params as SidecarParams<'kanban.create_task'>
    // The allowed scope starts with the session's bound or active profile. Persist that assignment for callers that omit it.
    if (task.assignee === undefined && allowed[0]) task.assignee = allowed[0]
    if (task.workspace_kind === 'dir' || task.workspace_kind === 'worktree' || task.workspace_path) {
      const raw = str(task.workspace_path).trim()
      if (!raw) throw new HttpFailure(400, 'workspace_path is required')
      task.workspace_path = await ctx.deps.workspaces.resolveTrusted(raw, activeProfileName(ctx), await requestCanManageServer(ctx))
    }
  }
  return ctx.deps.kanban.call(method, params, allowed)
}

/** Kanban dispatcher mapping: sidecar refusals → 400/404/409 like Python. Every returned task carries its card policy. */
async function kb<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return withKanbanPolicy(await fn())
  } catch (error) {
    return kanbanFailure(error)
  }
}

/** Python `_terminal_local_io_allowed` + `_terminal_session_lookup`. */
async function terminalSession(ctx: RequestContext, sid: string, missing = 'session_id required'): Promise<{ workspace: string; profile: string | null }> {
  if (!sid) throw new HttpError(400, missing)
  let session
  // Python surfaced the lookup's `KeyError` through `str(e)`, which keeps the repr quotes.
  try { session = (await ctx.deps.sessionStore.get(sid, { metadataOnly: true })) } catch { throw new HttpError(404, "'Session not found'") }
  if (!ctx.deps.workspaces.profileSupportsLocalIo(session.profile)) throw new HttpError(400, REMOTE_TERMINAL_ERROR.error, { message: REMOTE_TERMINAL_ERROR.message })
  return { workspace: str(session.workspace), profile: session.profile }
}

export async function terminalGate(ctx: RequestContext): Promise<void> {
  if (!(await onboardingGateAllows(ctx))) throw new HttpError(403, TERMINAL_GATE_DENIED)
}

export const automationRouter = os.router({
  promptQueues: {
    list: os.promptQueues.list.handler(({ context: { ctx } }) => run(() => ctx.deps.promptQueues.list())),
    create: os.promptQueues.create.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.promptQueues.create(input.request_id, input.cards, await requestCanManageServer(ctx)))),
    edit: os.promptQueues.edit.handler(({ input, context: { ctx } }) => run(() => ctx.deps.promptQueues.replace(input.id, input.revision, input.cards))),
    action: os.promptQueues.action.handler(({ input, context: { ctx } }) => run(() => ctx.deps.promptQueues.action(input.id, input.revision, input.action))),
  },
  crons: {
    blueprints: os.crons.blueprints.handler(({ context: { ctx } }) => run(() => ctx.deps.crons.blueprints(home(ctx)))),
    blueprintFill: os.crons.blueprintFill.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.blueprintFill(home(ctx), input))),
    contextSources: os.crons.contextSources.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.crons.contextSources(home(ctx), input, await executionProfileScope(ctx)))),
    list: os.crons.list.handler(({ input, context: { ctx } }) => run(async () => {
      const scope = await updateNotificationScope(ctx, input.tab_id)
      return ctx.deps.crons.list(scope.profile, await requestProfileReach(ctx, input.all_profiles), scope)
    })),
    history: os.crons.history.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.history(home(ctx), str(input.job_id), input.offset, input.limit, input.job_store))),
    output: os.crons.output.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.output(home(ctx), str(input.job_id), input.limit))),
    run: os.crons.run.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.runDetail(home(ctx), str(input.job_id), str(input.filename), input.job_store))),
    status: os.crons.status.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.status(str(input.job_id)))),
    recent: os.crons.recent.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.recent(home(ctx), input.since))),
    scripts: os.crons.scripts.handler(({ context: { ctx } }) => run(() => listCronScripts(home(ctx)))),
    deliveryOptions: os.crons.deliveryOptions.handler(({ context: { ctx } }) => run(() => ctx.deps.crons.deliveryOptions(home(ctx)))),
    create: os.crons.create.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.crons.create(home(ctx), input, await executionProfileScope(ctx)) as Promise<never>)),
    update: os.crons.update.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.crons.update(home(ctx), input, await executionProfileScope(ctx)) as Promise<never>)),
    delete: os.crons.delete.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.delete(home(ctx), str(input.job_id)) as Promise<never>)),
    runNow: os.crons.runNow.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.runNow(home(ctx), str(input.job_id)) as Promise<never>)),
    cancel: os.crons.cancel.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.cancel(home(ctx), str(input.job_id)) as Promise<never>)),
    pause: os.crons.pause.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.pause(home(ctx), str(input.job_id), input.reason ?? null, input.job_store) as Promise<never>)),
    resume: os.crons.resume.handler(({ input, context: { ctx } }) => run(() => ctx.deps.crons.resume(home(ctx), str(input.job_id), input.job_store) as Promise<never>)),
  },
  kanban: {
    inspection: os.kanban.inspection.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.kanban.inspection(home(ctx), input, activeProfileName(ctx), await executionProfileScope(ctx)) as Promise<never>)),
    boards: os.kanban.boards.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.kanban.boards(home(ctx), activeProfileName(ctx), truthyQuery(input.include_archived), await executionProfileScope(ctx)))),
    board: os.kanban.board.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.kanban.board(home(ctx), input, activeProfileName(ctx), await executionProfileScope(ctx)) as Promise<never>)),
    config: os.kanban.config.handler(({ input, context: { ctx } }) => run(() => kb(() => kanbanCall(ctx, 'kanban.config', { profile_home: home(ctx), board: boardOf(input.board) })))),
    updateConfig: os.kanban.updateConfig.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.kanban.updateConfig(home(ctx), input, await executionProfileScope(ctx)))),
    stats: os.kanban.stats.handler(({ input, context: { ctx } }) => run(() => kb(() => kanbanCall(ctx, 'kanban.stats', { profile_home: home(ctx), board: boardOf(input.board) }).then(withStatsTotals)))),
    assignees: os.kanban.assignees.handler(({ input, context: { ctx } }) => run(() => kb(() => kanbanCall(ctx, 'kanban.assignees', { profile_home: home(ctx), board: boardOf(input.board) })))),
    events: os.kanban.events.handler(({ input, context: { ctx } }) => run(async () => ctx.deps.kanban.events(home(ctx), boardOf(input.board), input.since, input.limit, await executionProfileScope(ctx)) as Promise<never>)),
    createBoard: os.kanban.createBoard.handler(({ input, context: { ctx } }) => run(() => kb(async () => {
      const spec: Dict = { ...input }
      // A board named without a slug gets one from its name.
      if (!str(spec.slug).trim()) spec.slug = boardSlug(str(spec.name))
      if ('default_workdir' in spec) { const raw = str(spec.default_workdir).trim(); spec.default_workdir = raw ? (await ctx.deps.workspaces.resolveTrusted(raw, activeProfileName(ctx), await requestCanManageServer(ctx))) : '' }
      return kanbanCall(ctx, 'kanban.create_board', { profile_home: home(ctx), board_spec: spec })
    }))),
    switchBoard: os.kanban.switchBoard.handler(({ input, context: { ctx } }) => run(() => kb(() => kanbanCall(ctx, 'kanban.switch_board', { profile_home: home(ctx), slug: pathParam(ctx, 'slug', input.slug) })))),
    updateBoard: os.kanban.updateBoard.handler(({ input, context: { ctx } }) => run(() => kb(async () => {
      const { slug, ...spec } = input
      if ('default_workdir' in spec) { const raw = str(spec.default_workdir).trim(); spec.default_workdir = raw ? (await ctx.deps.workspaces.resolveTrusted(raw, activeProfileName(ctx), await requestCanManageServer(ctx))) : '' }
      if (typeof spec.archived === 'string') spec.archived = truthyQuery(spec.archived)
      return kanbanCall(ctx, 'kanban.update_board', { profile_home: home(ctx), slug: pathParam(ctx, 'slug', slug), board_spec: spec })
    }))),
    deleteBoard: os.kanban.deleteBoard.handler(({ input, context: { ctx } }) => run(() => kb(() => kanbanCall(ctx, 'kanban.delete_board', { profile_home: home(ctx), slug: pathParam(ctx, 'slug', input.slug), delete: truthyQuery(input.delete) })))),
    dispatch: os.kanban.dispatch.handler(({ input, context: { ctx } }) => run(() => kb(() => kanbanCall(ctx, 'kanban.dispatch', { profile_home: home(ctx), board: boardOf(input.board), dry_run: truthyQuery(input.dry_run), max: intQuery(input.max, 8, 1, 100) ?? 8 })))),
    bulk: os.kanban.bulk.handler(({ input, context: { ctx } }) => run(() => kb(() => { const { board, ...bulk } = input; return kanbanCall(ctx, 'kanban.bulk', { profile_home: home(ctx), board: boardOf(board), bulk }) }))),
    createTask: os.kanban.createTask.handler(({ input, context: { ctx } }) => run(() => kb(() => { const { board, ...task } = input; return kanbanCall(ctx, 'kanban.create_task', { profile_home: home(ctx), board: boardOf(board), task }) }))),
    link: os.kanban.link.handler(({ input, context: { ctx } }) => run(() => kb(() => linkCall(ctx, input, false)))),
    unlink: os.kanban.unlink.handler(({ input, context: { ctx } }) => run(() => kb(() => linkCall(ctx, input, true)))),
    unlinkDelete: os.kanban.unlinkDelete.handler(({ input, context: { ctx } }) => run(() => kb(() => linkCall(ctx, input, true)))),
    task: os.kanban.task.handler(({ input, context: { ctx } }) => run(() => kb(() => kanbanCall(ctx, 'kanban.task', { profile_home: home(ctx), board: boardOf(input.board), task_id: pathParam(ctx, 'task_id', input.task_id) })))),
    taskLog: os.kanban.taskLog.handler(({ input, context: { ctx } }) => run(() => kb(() => kanbanCall(ctx, 'kanban.task_log', { profile_home: home(ctx), board: boardOf(input.board), task_id: pathParam(ctx, 'task_id', input.task_id), ...(intQuery(input.tail, null, 1, 2_000_000) !== null ? { tail: intQuery(input.tail, null, 1, 2_000_000) ?? 0 } : {}) })))),
    comment: os.kanban.comment.handler(({ input, context: { ctx } }) => run(() => kb(() => {
      const { board, body, author } = input
      const task_id = pathParam(ctx, 'task_id', input.task_id)
      if (!str(task_id).trim()) throw new HttpFailure(400, 'task_id is required')
      if (!str(body).trim()) throw new HttpFailure(400, 'body is required')
      return kanbanCall(ctx, 'kanban.comment', { profile_home: home(ctx), board: boardOf(board), task_id: task_id.trim(), body: str(body).trim(), ...(author ? { author: str(author) } : {}) })
    }))),
    // Python: `body.get("reason") or body.get("block_reason")` — an empty reason falls through to `block_reason`.
    block: os.kanban.block.handler(({ input, context: { ctx } }) => run(() => kb(() => kanbanCall(ctx, 'kanban.task_action', { profile_home: home(ctx), board: boardOf(input.board), task_id: pathParam(ctx, 'task_id', input.task_id).trim(), action: 'block', reason: str(input.reason) || str(input.block_reason) || null, confirm_running_exit: input.confirm_running_exit === true })))),
    unblock: os.kanban.unblock.handler(({ input, context: { ctx } }) => run(() => kb(() => kanbanCall(ctx, 'kanban.task_action', { profile_home: home(ctx), board: boardOf(input.board), task_id: pathParam(ctx, 'task_id', input.task_id).trim(), action: 'unblock' })))),
    patch: os.kanban.patch.handler(({ input, context: { ctx } }) => run(() => kb(() => patchCall(ctx, input)))),
    patchTask: os.kanban.patchTask.handler(({ input, context: { ctx } }) => run(() => kb(() => patchCall(ctx, input)))),
  },
  extensions: {
    status: os.extensions.status.handler(({ context: { ctx } }) => run(() => ctx.deps.extensions.status() as Promise<never>)),
    registry: os.extensions.registry.handler(({ input, context: { ctx } }) => run(() => ctx.deps.extensions.registry(input.q))),
    // TAL-2142: `q` filters the rows; `total` and `enabled_count` count every row.
    manifests: os.extensions.manifests.handler(({ input, context: { ctx } }) => run(async () => {
      const { protocol_version, manifests } = await manifestList(ctx)
      return { protocol_version, total: manifests.length, enabled_count: manifests.filter((m) => m.enabled === true).length, manifests: manifests.filter((m) => containsQuery(input.q, [m.name, m.id, m.description])) }
    })),
    toggle: os.extensions.toggle.handler(({ input, context: { ctx } }) => run(async () => {
      // A listed plugin row persists `dashboard_plugins.<id>`; every other id is an extension override.
      const id = typeof input.id === 'string' ? input.id.trim() : ''
      if (isAgentDashboardId(id)) {
        await ctx.deps.dashboardPlugins.setAgentEnabled(dashboardScope(ctx), id, input.enabled)
        return ctx.deps.extensions.status() as Promise<never>
      }
      if (!(await manifestList(ctx)).manifests.some((m) => m.id === id && m.source === 'plugin')) return ctx.deps.extensions.setEnabled(input.id, input.enabled) as Promise<never>
      await ctx.deps.dashboardPlugins.setEnabled(id, input.enabled)
      return ctx.deps.extensions.status() as Promise<never>
    })),
    consent: os.extensions.consent.handler(({ input, context: { ctx } }) => run(() => ctx.deps.extensions.setConsent(input.id, input.approved) as Promise<never>)),
    install: os.extensions.install.handler(({ input, context: { ctx } }) => run(async () => (await ctx.deps.extensions.install(input.id, input.download_url, input.sha256)))),
    uninstall: os.extensions.uninstall.handler(({ input, context: { ctx } }) => run(async () => (await ctx.deps.extensions.uninstall(input.id)))),
  },
  terminal: {
    exec: os.terminal.exec.handler(({ input, context: { ctx } }) => run(async () => {
      await terminalGate(ctx)
      if (!ctx.deps.sessions.owner) throw new HttpError(503, 'Native owner connection unavailable')
      return ctx.deps.sessions.owner.capturedCommand(input.session_id, input.target_key, input.command)
    })),
    start: os.terminal.start.handler(({ input, context: { ctx } }) => run(async () => {
      await terminalGate(ctx)
      const sid = str(input.session_id).trim()
      if (!ctx.deps.sessions.owner) throw new HttpError(503, 'Native owner connection unavailable')
      const native = await ctx.deps.sessions.owner.terminal(sid)
      if (native) {
        ctx.deps.terminals.close(sid)
        return { ok: true as const, mode: 'owner_command' as const, session_id: sid, workspace: str(native.snap.info.cwd), running: false as const, target_key: native.key }
      }
      const { workspace, profile } = (await terminalSession(ctx, sid))
      try {
        // TAL-1974: a `terminal_open` card attaches to its own terminal, keeping a closed one's output, and never starts another.
        const attach = input.terminal_id ?? null
        const term = attach === null ? await startSessionTerminal(ctx.deps, { session_id: sid, workspace, profile }, { rows: input.rows, cols: input.cols, restart: Boolean(input.restart) }) : sessionTerminal(ctx.deps.terminals, sid, attach)
        if (attach !== null) term.setSize(input.rows, input.cols)
        return { ok: true as const, mode: 'web_pty' as const, session_id: sid, workspace: term.workspace, running: term.isAlive, terminal_id: term.id }
      } catch (error) {
        if (error instanceof TerminalRefused) throw new HttpError(error.status, error.message)
        const message = str((error as Error).message)
        // Python: `int()` failures and other ValueErrors → 400 with the text; unexpected errors → 500 sanitised.
        throw new HttpError(/not a directory|required|capacity|invalid literal|cannot convert/.test(message) ? 400 : 500, message.includes('not supported') ? message : sanitizeError(error))
      }
    })),
    // TAL-1997: a client's read-only terminal view reads the terminal a `terminal_open` card names, as `terminal_read` does.
    read: os.terminal.read.handler(({ input, context: { ctx } }) => run(async () => {
      await terminalGate(ctx)
      const sid = str(input.session_id).trim()
      await terminalSession(ctx, sid)
      let term
      try { term = sessionTerminal(ctx.deps.terminals, sid, str(input.terminal_id)) } catch (error) {
        if (error instanceof TerminalRefused) throw new HttpError(error.status, error.condition, { message: error.message })
        throw error
      }
      return terminalSlice(term, intQuery(input.after_event_id, 0, 0), intQuery(input.max_lines, null, 1), true)
    })),
    input: os.terminal.input.handler(({ input, context: { ctx } }) => run(async () => {
      await terminalGate(ctx)
      const sid = str(input.session_id).trim()
      await terminalSession(ctx, sid, 'Missing required field(s): session_id')
      const data = str(input.data)
      if (data.length > 8192) throw new HttpError(413, 'input too large')
      try { ctx.deps.terminals.write(sid, data) } catch (error) { if (error instanceof TerminalNotRunning) throw new HttpError(404, `'${error.message}'`); throw error }
      return { ok: true as const }
    })),
    resize: os.terminal.resize.handler(({ input, context: { ctx } }) => run(async () => {
      await terminalGate(ctx)
      const sid = str(input.session_id).trim()
      await terminalSession(ctx, sid, 'Missing required field(s): session_id')
      try { ctx.deps.terminals.resize(sid, input.rows ?? 24, input.cols ?? 80) } catch (error) {
        if (error instanceof TerminalNotRunning) throw new HttpError(404, `'${error.message}'`)
        const message = str((error as Error).message)
        if (/invalid literal|cannot convert/.test(message)) throw new HttpError(400, message)
        throw error
      }
      return { ok: true as const }
    })),
    close: os.terminal.close.handler(({ input, context: { ctx } }) => run(async () => {
      await terminalGate(ctx)
      const sid = str(input.session_id).trim()
      if (!sid) throw new HttpError(400, 'Missing required field(s): session_id')
      return { ok: true as const, closed: ctx.deps.terminals.close(sid) }
    })),
  },
})

/** Python `build_manifests`: extension entries first, then each dashboard plugin whose id is still free. */
async function manifestList(ctx: RequestContext): Promise<{ protocol_version: 1; manifests: Dict[] }> {
  const out = await ctx.deps.extensions.manifests()
  const seen = new Set(out.manifests.map((m) => m.id))
  out.manifests.push(...(await ctx.deps.dashboardPlugins.manifests()).filter((m) => !seen.has(m.id)))
  out.manifests.push(...await ctx.deps.dashboardPlugins.agentManifests(dashboardScope(ctx)))
  return out
}

function linkCall(ctx: RequestContext, input: Dict, unlink: boolean): Promise<Dict> {
  const parent = str(input.parent_id).trim()
  const child = str(input.child_id).trim()
  if (!parent || !child) throw new HttpFailure(400, 'parent_id and child_id are required')
  const params = { profile_home: home(ctx), board: boardOf(input.board), parent_id: parent, child_id: child }
  return unlink ? kanbanCall(ctx, 'kanban.unlink', params) : kanbanCall(ctx, 'kanban.link', params)
}

function patchCall(ctx: RequestContext, input: { task_id: string } & Dict): Promise<never> {
  const { task_id, board, ...patch } = input
  const id = pathParam(ctx, 'task_id', str(task_id)).trim()
  if (!id) throw new HttpFailure(400, 'task_id is required')
  return kanbanCall(ctx, 'kanban.patch_task', { profile_home: home(ctx), board: boardOf(board), task_id: id, patch }) as Promise<never>
}

/**
 * Python read `slug` / `task_id` from the URL path only (`unquote`d once); oRPC spreads the JSON body over the path
 * parameters, so the path segment is re-read from the request so a body key of the same name cannot redirect a write.
 */
function pathParam(ctx: RequestContext, name: 'slug' | 'task_id', fallback: string): string {
  const segments = ctx.path.split('/')
  const anchor = name === 'slug' ? segments.indexOf('boards') : segments.indexOf('tasks')
  const raw = anchor >= 0 ? segments[anchor + 1] : undefined
  if (raw === undefined || raw === '') return fallback
  try { return decodeURIComponent(raw) } catch { return raw }
}
