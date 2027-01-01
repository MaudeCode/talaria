import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

/** `web/` (the npm workspaces root). */
export const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..')
const SERVER_BIN = join(REPO_ROOT, 'packages', 'server', 'dist', 'bin', 'talaria-web.js')

let bundleBuilt = false

/**
 * The TS server ships as a built bin (built once when a fresh checkout has no `dist/`) and serves the frontend
 * bundle, which is not committed (TAL-379). Rebuild it once per run unless CI restored this run's checked build.
 */
function ensureServerBuilt(): void {
  if (bundleBuilt || process.env.TALARIA_PREBUILT_WEB === '1') return
  execFileSync('npm', ['run', 'build', '-w', 'packages/contracts'], { cwd: REPO_ROOT, stdio: 'inherit' })
  if (!existsSync(SERVER_BIN)) execFileSync('npm', ['run', 'build', '-w', 'packages/server'], { cwd: REPO_ROOT, stdio: 'inherit' })
  execFileSync('npm', ['run', 'build:fast', '-w', 'packages/frontend'], { cwd: REPO_ROOT, stdio: 'inherit' })
  bundleBuilt = true
}
const STATE_FILE = join(tmpdir(), `hermes-e2e-${process.env.HERMES_E2E_PORT ?? '8797'}.json`)
/**
 * Server state lives on tmpfs where the OS has one. The login and session stores fsync on the request path, and on a
 * shared CI disk a neighbouring `npm ci` or browser install can stall each fsync for seconds, blocking the server.
 */
const STATE_ROOT = existsSync('/dev/shm') ? '/dev/shm' : tmpdir()

interface ServerHandle { pid: number; state: string; workspace: string; log: string }

/** A listener on the port would answer the `/health` wait below for a server that could not bind. Only a refused connection proves the port free. */
function assertPortFree(url: URL): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: url.hostname, port: Number(url.port) })
    socket.once('connect', () => {
      socket.destroy()
      reject(new Error(`e2e port ${url.port} is already in use, likely by another run. Set HERMES_E2E_PORT to a free port; the run also uses the next port.`))
    })
    socket.once('error', (err: NodeJS.ErrnoException) => { if (err.code === 'ECONNREFUSED') resolve(); else reject(err) })
  })
}

/** Boot one isolated Talaria Web server (the Node bin) and wait for `/health`. */
export async function bootServer(baseUrl: string, extraEnv: Record<string, string> = {}): Promise<ServerHandle> {
  const url = new URL(baseUrl)
  await assertPortFree(url)
  ensureServerBuilt()
  const port = url.port
  const home = mkdtempSync(join(STATE_ROOT, 'hermes-e2e-'))
  const state = join(home, 'state')
  const workspace = join(home, 'workspace')
  mkdirSync(state)
  mkdirSync(workspace)
  mkdirSync(join(state, 'claude-projects'))
  mkdirSync(join(state, 'sessions'))
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('HERMES_') && !k.startsWith('TALARIA_WEB_')) env[k] = v
  // The isolated HERMES_HOME hides the developer's ~/.hermes Agent; playwright.config.ts defaults to the replay sidecar.
  for (const key of ['TALARIA_WEB_AGENT_DIR', 'TALARIA_WEB_PYTHON', 'TALARIA_WEB_SIDECAR_COMMAND']) if (process.env[key]) env[key] = process.env[key]
  Object.assign(env, {
    // The tmpfs workspace must be inside the same disposable user home as the server.
    HOME: home,
    TALARIA_WEB_PORT: port,
    TALARIA_WEB_HOST: '127.0.0.1',
    TALARIA_WEB_STATE_DIR: state,
    TALARIA_WEB_DEFAULT_WORKSPACE: workspace,
    HERMES_HOME: state,
    HERMES_BASE_HOME: state,
    HERMES_CONFIG_PATH: join(state, 'config.yaml'),
    // Keep the developer's real ~/.claude/projects out of the imported-session list.
    TALARIA_WEB_CLAUDE_PROJECTS_DIR: join(state, 'claude-projects'),
    TALARIA_WEB_SKIP_ONBOARDING: '1',
    TALARIA_WEB_TEST_NETWORK_BLOCK: '1',
    AWS_EC2_METADATA_DISABLED: 'true',
    // Native Agent trials use their preprovisioned interpreter and no scanner download/updater.
    HERMES_DISABLE_LAZY_INSTALLS: '1',
    TIRITH_ENABLED: '0',
    ...extraEnv,
  })
  const log = join(state, 'server.log')
  const fd = openSync(log, 'w')
  env.TALARIA_WEB_ROOT = REPO_ROOT
  // Foreground keeps the launcher attached as the supervisor of the server worker; SIGTERM to it stops both.
  const child: ChildProcess = spawn(process.execPath, [SERVER_BIN, '--foreground', '--no-browser'], { cwd: REPO_ROOT, env, stdio: ['ignore', fd, fd], detached: true })
  child.unref()
  const handle: ServerHandle = { pid: child.pid!, state, workspace, log }
  if (await listening(child, log)) {
    try {
      const res = await fetch(`${baseUrl}/health`)
      if (res.ok) return handle
    } catch { /* reported with the log below */ }
  }
  const output = readFileSync(log, 'utf8')
  const excerpt = output.length > 6000 ? `${output.slice(0, 3000)}\n[... ${String(output.length - 6000)} bytes ...]\n${output.slice(-3000)}` : output
  return stopAndRethrow([handle], new Error(`server on ${baseUrl} did not become healthy (exit ${String(child.exitCode)}):\n${excerpt}`))
}

/** Wakes on each write to the server's log and on its exit, so readiness is the listening line itself, under one 60 s ceiling. */
function listening(child: ChildProcess, log: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (up: boolean) => {
      if (settled) return
      settled = true
      watcher.close()
      clearTimeout(ceiling)
      child.off('exit', exited)
      resolve(up)
    }
    const check = () => { if (readFileSync(log, 'utf8').includes('Talaria Web listening on')) finish(true) }
    const exited = () => { check(); finish(false) }
    const watcher = watch(log, check)
    const ceiling = setTimeout(() => { finish(false) }, 60_000)
    child.once('exit', exited)
    if (child.exitCode !== null) exited()
    else check()
  })
}

export function saveHandles(handles: ServerHandle[]): void { writeFileSync(STATE_FILE, JSON.stringify(handles)) }

/** Disposable server state for specs that seed server-read files. */
function serverHandle(kind: 'open' | 'authenticated'): ServerHandle { return (JSON.parse(readFileSync(STATE_FILE, 'utf8')) as ServerHandle[])[kind === 'open' ? 0 : 1]! }
export function serverState(kind: 'open' | 'authenticated'): string { return serverHandle(kind).state }
export function openServerWorkspace(): string { return serverHandle('open').workspace }
export function openServerState(): string { return serverState('open') }

/** A spec's own handle on a server's Agent state.db. The server reads the same file while it runs, so writes wait out its lock instead of failing with "database is locked". */
export function openStateDb(state: string): DatabaseSync { return new DatabaseSync(join(state, 'state.db'), { timeout: 5000 }) }

/** Ends only a hang: the launcher kills a worker that has not exited 15 s after the signal (`STOP_GRACE_MS`). */
const STOP_CEILING_MS = 30_000

/** The launcher leads its own process group, which also holds the worker and its sidecar; all of them write to the state folder. */
async function groupExited(pid: number, ceilingMs: number): Promise<boolean> {
  const deadline = Date.now() + ceilingMs
  for (;;) {
    try { process.kill(-pid, 0) } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true }
    if (Date.now() >= deadline) return false
    await delay(20)
  }
}

/** Stops each server, then removes its folder once nothing can write there (TAL-3353). A server that never exits keeps its folder and fails the stop. */
export async function stopHandles(handles: ServerHandle[], { ceilingMs = STOP_CEILING_MS, keepState = Boolean(process.env.HERMES_E2E_KEEP_STATE) } = {}): Promise<void> {
  for (const h of handles) try { process.kill(h.pid, 'SIGTERM') } catch { /* already gone */ }
  const running: number[] = []
  await Promise.all(handles.map(async (h) => {
    if (!await groupExited(h.pid, ceilingMs)) running.push(h.pid)
    else if (!keepState) rmSync(dirname(h.workspace), { recursive: true, force: true })
  }))
  if (running.length) throw new Error(`e2e server pid ${running.join(', ')} did not exit within ${String(ceilingMs)} ms of SIGTERM; its state folder is kept`)
}

/** Stops `handles` for a run that already failed: the run's own error stays first, and a failed stop joins it. */
export async function stopAndRethrow(handles: ServerHandle[], error: unknown): Promise<never> {
  await stopHandles(handles).catch((stop: unknown) => { throw new Error(`${String(error)}\n${String(stop)}`, { cause: error }) })
  throw error
}

export async function stopServers(): Promise<void> {
  let handles: ServerHandle[] = []
  try { handles = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as ServerHandle[] } catch { return }
  rmSync(STATE_FILE, { force: true })
  await stopHandles(handles)
}
