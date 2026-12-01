/** Health, gateway status, logs, dashboard probe and link settings, and diagnostics (Python `api/agent_health.py`, `api/system_health.py`, `api/dashboard_probe.py`, `_handle_logs`). */
import { readCapped } from '../http/capped.js'
import { execFile } from 'node:child_process'
import { constants, existsSync, readFileSync, statSync, statfsSync } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { cpus, loadavg, freemem, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { GatewayLifecycle, GatewayMode, GatewayStatus, LogFile, LogLevelFilter } from '@maudecode/talaria-web-contracts'
import type { Config, Dict } from '../config/agent-config.js'
import type { RestartBlockers } from './updates.js'
import { dict } from '../config/agent-config.js'
import { statSignature } from '../fs/stat.js'
import { webuiLogPaths } from './hygiene.js'
import { classifyLog } from './log-lines.js'
import { HttpFailure } from '../sessions/service.js'
import { singleFlightRead, str, type SingleFlightEntry } from '../util.js'

const LOG_FILES: Record<string, string> = { agent: 'agent.log', errors: 'errors.log', gateway: 'gateway.log' }
const LOG_TAILS = new Set([100, 200, 500, 1000, 2000])
const LOG_MAX_BYTES = 4 * 1024 * 1024
const LOG_CHUNK_BYTES = 64 * 1024
/** Rereads after a log shrinks under the read (truncation in place) before giving up. */
const LOG_READ_ATTEMPTS = 3

// Opening with O_NOFOLLOW refuses a symlinked log atomically; O_NONBLOCK keeps a FIFO in its place from blocking the open.
const LOG_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

/** The logs a request may read by id, and the ones the Logs page lists, in display order. */
export interface LogCatalog { listed: readonly string[]; paths: Readonly<Record<string, string>> }

/**
 * TAL-2139: the active profile's Agent and gateway logs, and, for the server owner (`server`), this server's own log
 * and the launcher's `bootstrap-<port>.log`. Bootstrap is listed only when it is a different file from the server's log
 * (`ctl` and `TALARIA_WEB_LOG_FILE`); under the launcher both are the same file. `errors` stays readable, unlisted.
 */
export function logCatalog(profileHome: string, server: { env: Record<string, string | undefined>; stateDir: string; port: number } | null): LogCatalog {
  const dir = resolve(profileHome, 'logs')
  const paths: Record<string, string> = Object.fromEntries(Object.entries(LOG_FILES).map(([id, name]) => [id, resolve(dir, name)]))
  if (!server) return { listed: ['agent', 'gateway'], paths }
  const web = resolve(webuiLogPaths(server.env, server.stateDir, server.port)[0] ?? '')
  const bootstrap = resolve(server.stateDir, `bootstrap-${String(server.port)}.log`)
  paths.webui = web
  if (bootstrap !== web) paths.bootstrap = bootstrap
  return { listed: ['agent', 'webui', 'gateway', ...(bootstrap !== web ? ['bootstrap'] : [])], paths }
}

async function logFileRow(id: string, path: string): Promise<LogFile> {
  try {
    const st = await lstat(path)
    return st.isFile() ? { id, exists: true, total_bytes: st.size } : { id, exists: false, total_bytes: null }
  } catch { return { id, exists: false, total_bytes: null } }
}

export interface LogQuery { file?: unknown; tail?: unknown; q?: string | undefined; level?: LogLevelFilter | undefined; fallback?: 'agent' | undefined }

export async function readLogTail(catalog: LogCatalog, query: LogQuery, signal?: AbortSignal): Promise<Dict> {
  const requested = str(query.file).trim().toLowerCase() || 'agent'
  const fileKey = query.fallback === 'agent' && !catalog.listed.includes(requested) ? 'agent' : requested
  const path = Object.hasOwn(catalog.paths, fileKey) ? catalog.paths[fileKey] : undefined
  if (!path) throw new HttpFailure(400, 'Unknown log file')
  const parsedTail = Number.parseInt(str(query.tail).trim(), 10)
  const tail = LOG_TAILS.has(parsedTail) ? parsedTail : 200
  const files = await Promise.all(catalog.listed.map((id) => logFileRow(id, catalog.paths[id] ?? '')))
  const view = (lines: string[]) => ({ lines, files, ...classifyLog(lines, query) })
  const notFound = { file: fileKey, tail, truncated: false, total_bytes: 0, mtime: null, hint: `Log file for ${fileKey} not found yet.`, ...view([]) }
  let handle: FileHandle
  try { handle = await open(path, LOG_OPEN_FLAGS) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Python `_handle_logs` refused a log resolving outside the logs dir; refusing every symlink makes the open itself the check.
    if (code === 'ELOOP') throw new HttpFailure(400, 'Invalid log file')
    if (code === 'ENOENT') return notFound
    throw error
  }
  try {
    for (let attempt = 0; attempt < LOG_READ_ATTEMPTS; attempt += 1) {
      const st = await handle.stat()
      if (!st.isFile()) return notFound
      const lines = await tailLines(handle, st.size, tail, signal)
      if (lines) return { file: fileKey, tail, truncated: st.size > LOG_MAX_BYTES, total_bytes: st.size, mtime: st.mtimeMs / 1000, hint: '', ...view(lines) }
    }
    throw new HttpFailure(503, 'Log file changed while reading')
  } finally { await handle.close() }
}

/**
 * The last `tail` lines of the window `[size - LOG_MAX_BYTES, size)`, read backward in chunks until `tail` complete
 * lines are held, so only the retained tail is decoded. Null when end of file comes early: the log shrank under the read.
 */
async function tailLines(handle: FileHandle, size: number, tail: number, signal?: AbortSignal): Promise<string[] | null> {
  const floor = Math.max(0, size - LOG_MAX_BYTES)
  const chunks: Buffer[] = []
  let start = size
  let cut = floor
  let newlines = 0
  while (start > floor) {
    const length = Math.min(LOG_CHUNK_BYTES, start - floor)
    const chunk = Buffer.alloc(length)
    // A positioned read may return fewer bytes than asked; only end of file (0 bytes) shows the log shrank.
    for (let filled = 0; filled < length;) {
      const { bytesRead } = await handle.read(chunk, filled, length - filled, start - length + filled)
      signal?.throwIfAborted()
      if (bytesRead === 0) return null
      filled += bytesRead
    }
    start -= length
    chunks.unshift(chunk)
    // A newline ending the file closes its last line rather than separating another one.
    // A negative offset would search from the chunk's end, so the loop stops before one.
    for (let from = start + length === size ? length - 2 : length - 1; from >= 0;) {
      const i = chunk.lastIndexOf(0x0a, from)
      if (i < 0) break
      newlines += 1
      if (newlines === tail) { cut = start + i + 1; break }
      from = i - 1
    }
    if (newlines === tail) break
  }
  const lines = Buffer.concat(chunks).subarray(cut - start).toString('utf8').split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.slice(-tail)
}

const checkedAt = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
const clamp = (v: number): number => Math.max(0, Math.min(100, Math.round(v * 10) / 10))

/** Python `build_system_health_payload` with Node primitives (loadavg-based CPU, statfs on the volume holding Web's state). */
export function systemHealth(stateDir: string, runtime: Dict): Dict {
  const errors: { metric: string; code: string }[] = []
  let cpu: Dict | null = null
  let memory: Dict | null = null
  let disk: Dict | null = null
  try {
    const cores = Math.max(1, cpus().length)
    cpu = { percent: clamp(((loadavg()[0] ?? 0) / cores) * 100) }
  } catch { errors.push({ metric: 'cpu', code: 'cpu_unavailable' }) }
  try {
    const total = totalmem()
    const used = total - freemem()
    memory = { used_bytes: used, total_bytes: total, percent: clamp((used / total) * 100) }
  } catch { errors.push({ metric: 'memory', code: 'memory_unavailable' }) }
  // TAL-2798: never the home directory or `/`; in Docker those sit on the image filesystem, not the state's bind mount.
  try {
    const fs = statfsSync(stateDir)
    const total = fs.blocks * fs.bsize
    const used = total - fs.bavail * fs.bsize
    if (total <= 0) throw new Error('disk_unavailable')
    const percent = clamp((used / total) * 100)
    disk = { used_bytes: used, total_bytes: total, percent, display_level: diskLevel(percent) }
  } catch { errors.push({ metric: 'disk', code: 'disk_unavailable' }) }
  const available = cpu !== null || memory !== null || disk !== null
  const status = available && !errors.length ? 'ok' : available ? 'partial' : 'unavailable'
  return { status, ...systemDisplay(status, errors), available, checked_at: checkedAt(), cpu, memory, disk, webui_runtime: runtime, errors }
}

/** TAL-2162: disk use at which the System meter and figures turn warning, then critical (common 85/95 disk alert defaults). */
const DISK_WARNING_PERCENT = 85
const DISK_CRITICAL_PERCENT = 95
export const diskLevel = (percent: number): 'healthy' | 'warning' | 'critical' =>
  percent >= DISK_CRITICAL_PERCENT ? 'critical' : percent >= DISK_WARNING_PERCENT ? 'warning' : 'healthy'

/** TAL-2162: a health row's dot and, when not ok, the text beside it; clients word only ok and a reasonless error. */
export interface HealthDisplay { display_state: 'ok' | 'warning' | 'error' | 'idle'; display_reason: string | null }

/** Web's health row from `systemHealth`'s status: partial names the metrics it could not read. */
export function systemDisplay(status: string, errors: readonly { metric: string }[]): HealthDisplay {
  if (status === 'ok') return { display_state: 'ok', display_reason: null }
  if (status === 'partial') return { display_state: 'warning', display_reason: `Metrics unavailable: ${errors.map((e) => e.metric).join(', ')}` }
  return { display_state: 'error', display_reason: 'Metrics unavailable' }
}

/** The Agent gateway's health row: down carries its reason, unknown carries its state. */
export function agentDisplay(alive: unknown, details: unknown): HealthDisplay {
  const d = (details && typeof details === 'object' ? details : {}) as Dict
  const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
  if (alive === true) return { display_state: 'ok', display_reason: null }
  if (alive === false) return { display_state: 'error', display_reason: text(d.reason) }
  return { display_state: 'idle', display_reason: text(d.state) }
}

const REMOTE_PROBE_TIMEOUT_MS = 2000
const GATEWAY_PROBE_CACHE_TTL_S = 5
/** How long a memoized start time answers before `ps` checks the pid's identity again; also how long a pid reused between two probes can pass for the gateway. */
const START_TIME_MEMO_TTL_S = 60
const REMOTE_PROBE_PATHS = ['/health/detailed', '/health', '/v1/health']
const REMOTE_PROBE_BODY_LIMIT_BYTES = 64 * 1024
const DASHBOARD_PROBE_BODY_LIMIT_BYTES = 64 * 1024
const GATEWAY_FRESHNESS_THRESHOLD_S = 120

export interface AgentHealthDeps {
  env: Record<string, string | undefined>
  /** Root Hermes home (gateway runtime files are root-level singletons) and the active profile home fallback. */
  hermesHome: string
  profileHome: () => string
  fetch: () => typeof fetch
  now: () => number
}

/** Python `_remote_gateway_base_url`: an explicit remote gateway wins over local signals; health-path suffixes are stripped. */
export function remoteGatewayBaseUrl(env: Record<string, string | undefined>): string | null {
  for (const name of ['GATEWAY_HEALTH_URL', 'HERMES_GATEWAY_HEALTH_URL', 'HERMES_API_URL', 'TALARIA_WEB_GATEWAY_BASE_URL']) {
    const value = (env[name] ?? '').trim()
    if (!value) continue
    let base = value.replace(/\/+$/, '')
    for (const suffix of ['/health/detailed', '/health', '/v1/health', '/status']) if (base.endsWith(suffix)) { base = base.slice(0, -suffix.length).replace(/\/+$/, ''); break }
    return base
  }
  return null
}

function ageSeconds(status: Dict | null, state: string, now: number): number | null {
  if (status?.gateway_state !== state) return null
  const raw = status.updated_at
  if (typeof raw !== 'string' || !raw) return null
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/.test(raw)) return null // naive timestamps are refused, as in Python
  const t = Date.parse(raw)
  if (!Number.isFinite(t)) return null
  return now - t / 1000
}

function runtimeStatusIsFresh(status: Dict | null, now: number): boolean {
  const age = ageSeconds(status, 'running', now)
  if (age === null) return false
  return age < 0 ? -age <= GATEWAY_FRESHNESS_THRESHOLD_S : age <= GATEWAY_FRESHNESS_THRESHOLD_S
}

function runtimeDetailSubset(status: Dict | null): Dict {
  if (!status) return {}
  const details: Dict = {}
  if (typeof status.gateway_state === 'string' && status.gateway_state) details.gateway_state = status.gateway_state
  if (typeof status.updated_at === 'string' && status.updated_at) details.updated_at = status.updated_at
  const agents = Number(status.active_agents ?? 0)
  if (Number.isFinite(agents)) details.active_agents = Math.max(0, Math.trunc(agents))
  if (typeof status.platforms === 'object' && status.platforms !== null && !Array.isArray(status.platforms)) {
    const platforms = status.platforms as Dict
    details.platform_count = Object.keys(platforms).length
    const states: Record<string, number> = {}
    for (const payload of Object.values(platforms)) { const state = (payload as Dict | null)?.state; if (typeof state === 'string' && state) states[state] = (states[state] ?? 0) + 1 }
    if (Object.keys(states).length) details.platform_states = states
  }
  return details
}

function readJsonFile(path: string): Dict | null {
  try { const v: unknown = JSON.parse(readFileSync(path, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? (v as Dict) : null } catch { return null }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

/** Remote probes by base URL and local ones by gateway dir. */
const gatewayProbes = new Map<string, SingleFlightEntry<Dict>>()

/** TAL-1627: after a lifecycle action, the next probe reads the Gateway afresh rather than its state before the action. */
export function forgetGatewayProbes(): void { gatewayProbes.clear() }

async function runRemoteProbe(base: string, env: Record<string, string | undefined>, fetchImpl: typeof fetch): Promise<Dict> {
  const apiKey = (env.TALARIA_WEB_GATEWAY_API_KEY ?? env.API_SERVER_KEY ?? '').trim()
  let lastStatus: number | null = null
  let lastError: string | null = null
  for (const path of REMOTE_PROBE_PATHS) {
    const headers: Record<string, string> = path === '/health/detailed' && apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
    try {
      const res = await fetchImpl(base + path, { headers, signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS) })
      if (res.ok) {
        const details: Dict = { state: 'alive', reason: 'remote_gateway', endpoint: base + path, status_code: res.status }
        const body = ((await readCapped(res, REMOTE_PROBE_BODY_LIMIT_BYTES).catch(() => null)) ?? null)?.toString('utf8') ?? null
        if (body !== null) { try { const data: unknown = JSON.parse(body); if (data && typeof data === 'object' && 'gateway_state' in data) details.gateway_state = (data as Dict).gateway_state } catch { /* not json */ } }
        return { alive: true, checked_at: checkedAt(), details }
      }
      lastStatus = res.status
    } catch (error) { lastError = (error as Error).name || 'Error' }
  }
  const details: Dict = { state: 'down', reason: 'remote_gateway_unreachable', endpoint: base }
  if (lastStatus !== null) details.status_code = lastStatus
  if (lastError !== null) details.error = lastError
  return { alive: false, checked_at: checkedAt(), details }
}

/** Agent `gateway.pid`: a JSON record `{"pid": …, "start_time": …}`, or a legacy bare integer. */
const gatewayPid = (text: string): { pid: number; startTime: number | null } => {
  let value: unknown
  try { value = JSON.parse(text) } catch { return { pid: Number.parseInt(text.trim(), 10), startTime: null } }
  const record = typeof value === 'number' ? { pid: value } : dict(value)
  return { pid: typeof record.pid === 'number' ? record.pid : Number.NaN, startTime: typeof record.start_time === 'number' ? record.start_time : null }
}

/** Agent `START_TIME_DRIFT_TOLERANCE` (2 s) plus `ps`'s 1 s resolution, in centiseconds or Linux clock ticks. */
const START_TIME_TOLERANCE = 300

/** Agent `_get_process_start_time`: Linux `/proc/<pid>/stat` start ticks, else creation time in centiseconds; null when unreadable. */
export async function processStartTime(pid: number): Promise<number | null> {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
    return Number.isInteger(ticks) ? ticks : null
  } catch { /* no /proc: macOS */ }
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => {
      const ms = error ? Number.NaN : Date.parse(stdout.trim())
      resolve(Number.isFinite(ms) ? Math.round(ms / 10) : null)
    })
  })
}

const startTimes = new Map<string, { pid: number; signature: string; startTime: number; checkedAt: number }>()

/**
 * TAL-1707: `processStartTime` for the pid a record at `pidPath` names, `ps` running at most once a minute per record. A
 * live process never changes its start time and a new gateway rewrites the record, but a dead gateway's pid can be reused
 * under an unchanged record, even between two probes that each see it alive: the memo expires however often it is read,
 * and `gatewayHealthAt` drops it when a probe sees the pid dead.
 */
async function recordedProcessStartTime(pidPath: string, pid: number, now: number): Promise<number | null> {
  const signature = statSignature(pidPath)
  const memo = startTimes.get(pidPath)
  if (signature !== null && memo?.pid === pid && memo.signature === signature && now - memo.checkedAt < START_TIME_MEMO_TTL_S) return memo.startTime
  const startTime = await processStartTime(pid)
  if (startTime === null || signature === null) startTimes.delete(pidPath)
  else startTimes.set(pidPath, { pid, signature, startTime, checkedAt: now })
  return startTime
}

/** The local gateway's liveness from its pid record and runtime status (root-level files first, then the profile's). */
function localGatewayHealth(hermesHome: string, profileHome: string, now: () => number): Promise<Dict> {
  const rootPid = join(hermesHome, 'gateway.pid')
  const pidPath = existsSync(rootPid) ? rootPid : existsSync(join(profileHome, 'gateway.pid')) ? join(profileHome, 'gateway.pid') : rootPid
  const dir = dirname(pidPath)
  return singleFlightRead(gatewayProbes, dir, GATEWAY_PROBE_CACHE_TTL_S, now, async () => (await gatewayHealthAt(dir, now())).health)
}

/** One gateway's liveness from the pid record and runtime status in `dir`, with the raw status it read and the live process its pid record names. */
async function gatewayHealthAt(dir: string, now: number): Promise<{ health: Dict; status: Dict | null; process: { pid: number; startTime: number | null } | null }> {
  const runtimeStatus = readJsonFile(join(dir, 'gateway_state.json'))
  const safe = runtimeDetailSubset(runtimeStatus)
  const checked = checkedAt()
  let running: { pid: number; startTime: number | null } | null = null
  const result = (alive: boolean | null, details: Dict) => ({ health: { alive, checked_at: checked, details }, status: runtimeStatus, process: running })
  try {
    const pidPath = join(dir, 'gateway.pid')
    const { pid, startTime } = gatewayPid(readFileSync(pidPath, 'utf8'))
    // Agent `_live_pid_from_record`: a start time known on both sides that disagrees means the pid was reused.
    const reused = async (): Promise<boolean> => { if (startTime === null) return false; const current = await recordedProcessStartTime(pidPath, pid, now); return current !== null && Math.abs(current - startTime) > START_TIME_TOLERANCE }
    const alive = Number.isInteger(pid) && pid > 0 && pidAlive(pid)
    if (!alive) startTimes.delete(pidPath)
    if (alive && !(await reused())) running = { pid, startTime }
  } catch { running = null }
  if (running !== null) return result(true, { state: 'alive', ...safe })
  if (runtimeStatusIsFresh(runtimeStatus, now)) return result(true, { state: 'alive', reason: 'cross_container_freshness', ...safe })
  const stoppedAge = ageSeconds(runtimeStatus, 'stopped', now)
  if (stoppedAge !== null && stoppedAge > GATEWAY_FRESHNESS_THRESHOLD_S) return result(null, { state: 'unknown', reason: 'gateway_stale_stopped_state', ...safe })
  const runningAge = ageSeconds(runtimeStatus, 'running', now)
  if (runningAge !== null && runningAge > GATEWAY_FRESHNESS_THRESHOLD_S) return result(null, { state: 'unknown', reason: 'gateway_stale_running_state', ...safe })
  if (runtimeStatus) return result(false, { state: 'down', reason: 'gateway_not_running', ...safe })
  return result(null, { state: 'unknown', reason: 'gateway_not_configured' })
}

/**
 * TAL-953: the in-flight work (messaging turns, cron jobs, API runs) of every local gateway a restart of `profileHome`
 * can reach: the root host gateway, which serves multiplexed profiles, and the profile's own. The Agent persists it as
 * `active_agents` at every turn boundary. Only a gateway `agentHealth` would judge alive can block; a missing, stopped,
 * or stale one has nothing to drain. A live gateway whose count cannot be read stays blocked until it can, or until
 * Restart now.
 */
export async function gatewayRestartBlockers(hermesHome: string, profileHome: string, now: number): Promise<RestartBlockers> {
  let runs = 0
  let unknown = false
  for (const dir of new Set([hermesHome, profileHome])) {
    const { health, status } = await gatewayHealthAt(dir, now)
    if (health.alive !== true) continue
    const agents = status?.active_agents
    if (typeof agents === 'number' && Number.isFinite(agents)) runs += Math.max(0, Math.trunc(agents))
    else unknown = true
  }
  return { active_streams: 0, active_runs: runs, blocking_stream_ids: [], blocking_run_ids: [], restart_blocked: unknown || runs > 0 }
}

/** TAL-1138: a live local gateway process, identified by its pid and process start time. */
export interface GatewayProcess { dir: string; pid: number; start_time: number | null }

/**
 * TAL-1138: the live local gateway processes a restart of `profileHome` replaces (the root host gateway and the
 * profile's own, as `gatewayRestartBlockers` reads them). Only a pid record naming a live process counts; the
 * record's start time tells a new process from the old one when the pid repeats.
 */
export async function liveGateways(hermesHome: string, profileHome: string, now: number): Promise<GatewayProcess[]> {
  const live: GatewayProcess[] = []
  for (const dir of new Set([hermesHome, profileHome])) {
    const { process } = await gatewayHealthAt(dir, now)
    if (process) live.push({ dir, pid: process.pid, start_time: process.startTime })
  }
  return live
}

/** TAL-1828: when `dir`'s gateway process wrote its pid record, which the Agent creates once per process; null when unreadable. */
export function gatewayRecordedAt(dir: string): number | null {
  try { return statSync(join(dir, 'gateway.pid')).mtimeMs } catch { return null }
}

/** Python `build_agent_health_payload` + `gateway_chat_config_status`: remote probe else local pid/state files, each behind a 5 s single-flight cache. */
export async function agentHealth(deps: AgentHealthDeps): Promise<Dict> {
  const { env } = deps
  const mode = (env.TALARIA_WEB_CHAT_BACKEND ?? '').trim().toLowerCase() === 'gateway' ? 'gateway' : 'local'
  const gatewayChat = { enabled: mode === 'gateway', backend: mode, base_url_configured: Boolean((env.TALARIA_WEB_GATEWAY_BASE_URL ?? '').trim()), api_key_configured: Boolean((env.TALARIA_WEB_GATEWAY_API_KEY ?? '').trim()) }
  const remote = remoteGatewayBaseUrl(env)
  const probe = remote !== null
    ? singleFlightRead(gatewayProbes, remote, GATEWAY_PROBE_CACHE_TTL_S, deps.now, () => runRemoteProbe(remote, env, deps.fetch()))
    : localGatewayHealth(deps.hermesHome, deps.profileHome(), deps.now)
  const health = await probe
  return { ...health, ...agentDisplay(health.alive, health.details), checked_at: checkedAt(), gateway_chat: gatewayChat }
}

const PLATFORM_LABELS: Record<string, string> = { telegram: 'Telegram', discord: 'Discord', slack: 'Slack', email: 'Email', web: 'Web', api: 'API' }
const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const titleCase = (name: string): string => name.replace(/(^|[^a-z])([a-z])/g, (_, before: string, letter: string) => before + letter.toUpperCase())

/**
 * Python `_gateway_status_payload`: a known profile `mode` (TAL-805) decides running, and any mode but `stopped` marks the
 * gateway configured. Otherwise `health` (`agentHealth`) decides running and configured; when it is inconclusive
 * (`alive` null), stale running metadata or any known gateway session marks the gateway configured, and sessions mean running.
 */
export function gatewayStatus(health: Dict, identity: ReadonlyMap<string, { raw_source: string; platform: string }>, sessionsPath: string, mode: GatewayMode | null, lifecycle: GatewayLifecycle): GatewayStatus {
  const details = dict(health.details)
  const state = textOrNull(details.state)
  const reason = textOrNull(details.reason)
  const gatewayState = textOrNull(details.gateway_state)
  const hasSessions = identity.size > 0
  const running = mode !== null ? mode === 'own' || mode === 'served' : health.alive === true || (health.alive !== false && hasSessions)
  const configured = (mode !== null && mode !== 'stopped') || health.alive === true || health.alive === false || reason === 'gateway_stale_running_state' || gatewayState === 'running' || hasSessions
  const names = new Set<string>()
  for (const meta of identity.values()) {
    const name = (meta.raw_source || meta.platform).trim().toLowerCase()
    if (name) names.add(name)
  }
  const platforms = [...names].map((name) => ({ name, label: PLATFORM_LABELS[name] ?? titleCase(name) })).sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
  let lastActive = ''
  if (running) { try { lastActive = statSync(sessionsPath).mtime.toISOString() } catch { lastActive = '' } }
  return { running, configured, gateway_mode: mode, platforms, last_active: lastActive, session_count: identity.size, health: { state, reason, gateway_state: gatewayState }, lifecycle }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1'])
const DASHBOARD_PORT = 9119

function baseUrl(host: string, port: number, scheme = 'http'): string {
  const display = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `${scheme}://${display}:${String(port)}`
}

function normalizeDashboardUrl(raw: string): [string, number, string, string] | null {
  const value = raw.trim()
  if (!value) return null
  const u = new URL(value)
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) throw new Error('invalid dashboard url')
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!LOOPBACK.has(host)) throw new Error('dashboard url must be loopback')
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
  const scheme = u.protocol.replace(':', '')
  return [host, port, scheme, baseUrl(host, port, scheme)]
}

/** Python `normalize_dashboard_browser_url`: an http(s) origin with no credentials, path, query, or fragment; 400 otherwise. */
export function normalizeBrowserUrl(raw: string): string {
  const value = raw.trim()
  if (!value) return ''
  let u: URL
  try { u = new URL(value) } catch { throw new HttpFailure(400, 'invalid dashboard URL') }
  if (!['http:', 'https:'].includes(u.protocol)) throw new HttpFailure(400, 'invalid dashboard URL scheme')
  if (u.username || u.password) throw new HttpFailure(400, 'invalid dashboard URL credentials')
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) throw new HttpFailure(400, 'invalid dashboard URL path')
  return `${u.protocol}//${u.host}`
}

const DASHBOARD_MODES = ['auto', 'always', 'never'] as const
type DashboardMode = (typeof DASHBOARD_MODES)[number]

/** Python `str(value or "auto").strip().lower()` checked against the known modes; null for anything else. */
function dashboardMode(raw: unknown): DashboardMode | null {
  const mode = (raw ? str(raw) : 'auto').trim().toLowerCase()
  return (DASHBOARD_MODES as readonly string[]).includes(mode) ? (mode as DashboardMode) : null
}

/** The configured dashboard link: `url`, else the legacy `target`. */
const dashboardLink = (cfg: Dict): string => str(cfg.url ?? cfg.target)

/** Python `get_dashboard_config`: the profile's `webui.dashboard` link settings; 400 for an invalid stored URL. */
export function dashboardConfig(config: Config): { enabled: DashboardMode; url: string } {
  const cfg = dict(dict(config.webui).dashboard)
  return { enabled: dashboardMode(cfg.enabled) ?? 'auto', url: normalizeBrowserUrl(dashboardLink(cfg)) }
}

/** Python `save_dashboard_config` validation: 400 for an unknown mode or an unsafe URL; an empty URL clears it. */
export function parseDashboardConfig(body: { enabled?: unknown; url?: unknown }): { enabled: DashboardMode; url: string } {
  const enabled = dashboardMode(body.enabled)
  if (!enabled) throw new HttpFailure(400, 'invalid dashboard enabled mode')
  return { enabled, url: normalizeBrowserUrl(body.url ? str(body.url) : '') }
}

/** Writes `next` to `webui.dashboard` in place, replacing a non-object `webui` or `dashboard`. */
export function applyDashboardConfig(config: Config, next: { enabled: DashboardMode; url: string }): void {
  if (!config.webui || typeof config.webui !== 'object' || Array.isArray(config.webui)) config.webui = {}
  const webui = config.webui as Dict
  if (!webui.dashboard || typeof webui.dashboard !== 'object' || Array.isArray(webui.dashboard)) webui.dashboard = {}
  const dashboard = webui.dashboard as Dict
  dashboard.enabled = next.enabled
  // `url` replaces the legacy `target`, so clearing the URL clears the link.
  Reflect.deleteProperty(dashboard, 'target')
  if (next.url) dashboard.url = next.url
  else Reflect.deleteProperty(dashboard, 'url')
}

/** Python `get_dashboard_status`: probe `hermes dashboard` on loopback only. */
export async function dashboardStatus(config: Config, env: Record<string, string | undefined>, f: typeof fetch = fetch): Promise<Dict> {
  const cfg = dict(dict(config.webui).dashboard)
  const enabled = dashboardMode(cfg.enabled) ?? 'auto'
  if (enabled === 'never') return { running: false, enabled: 'never' }
  const raw = dashboardLink(cfg)
  let browserUrl = ''
  try { browserUrl = raw ? normalizeBrowserUrl(raw) : '' } catch { return { running: false, enabled, error: 'invalid dashboard url' } }
  let override: [string, number, string, string] | null = null
  try { override = normalizeDashboardUrl(raw) } catch { override = null }
  const targets: [string, number, string, string][] = override ? [override] : [['127.0.0.1', DASHBOARD_PORT, 'http', baseUrl('127.0.0.1', DASHBOARD_PORT)], ['localhost', DASHBOARD_PORT, 'http', baseUrl('localhost', DASHBOARD_PORT)]]
  if (enabled === 'always') {
    if (browserUrl && !override) return { running: true, enabled, url: browserUrl, browser_url: browserUrl }
    const [host, port, , base] = targets[0] ?? ['127.0.0.1', DASHBOARD_PORT, 'http', baseUrl('127.0.0.1', DASHBOARD_PORT)]
    return { running: true, enabled, host, port, url: browserUrl || base, browser_url: browserUrl || base }
  }
  const bindHost = (env.TALARIA_WEB_HOST ?? '127.0.0.1').trim().toLowerCase().replace(/[[\]]/g, '')
  if (!LOOPBACK.has(bindHost)) return { running: false, enabled }
  for (const [host, port, , base] of targets) {
    try {
      const res = await f(`${base}/api/status`, { headers: { Accept: 'application/json', 'User-Agent': 'hermes-webui-dashboard-probe' }, signal: AbortSignal.timeout(500) })
      if (res.status !== 200) continue
      const raw = await readCapped(res, DASHBOARD_PROBE_BODY_LIMIT_BYTES).catch(() => null)
      if (!raw) continue
      let payload: unknown
      try { payload = JSON.parse(raw.toString('utf8')) } catch { continue }
      const p = dict(payload)
      if (!(typeof p.version === 'string' || p.hermes === true || str(p.app).toLowerCase().includes('hermes'))) continue
      const result: Dict = { running: true, enabled, host, port, url: browserUrl || base, browser_url: browserUrl || base }
      if (typeof p.version === 'string' && p.version.trim()) result.version = p.version.trim()
      return result
    } catch { /* next target */ }
  }
  return { running: false, enabled }
}

export const LOG_FILE_KEYS = Object.keys(LOG_FILES)
export const logPath = (profileHome: string, key: string): string => join(profileHome, 'logs', LOG_FILES[key] ?? '')
