/**
 * Process configuration from the environment (Python `api/config.py`
 * HOST/PORT/TLS/STATE_DIR block). Everything is a plain value computed once at
 * startup so tests can build a config for a temp directory without touching
 * `process.env`.
 */
import { accessSync, constants, existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { resolvePathLikePython } from './workspace/paths.js'
import { str } from './util.js'
import { StartupConfigError } from './startup.js'

export type Env = Record<string, string | undefined>
export const LEGACY_WEB_ENV_PREFIX = 'HERMES_WEBUI_'

/** Normalize each startup environment source before its keys are read or filtered. Never log values. */
export function migrateLegacyWebEnv(env: Env, warn?: (line: string) => void, loadEnv?: (normalize: (source: Env) => void) => void): string[] {
  const used = new Map<string, string>()
  const normalize = (source: Env): void => {
    for (const [legacy, value] of Object.entries(source)) {
      if (!legacy.startsWith(LEGACY_WEB_ENV_PREFIX) || value === undefined) continue
      const current = `TALARIA_WEB_${legacy.slice(LEGACY_WEB_ENV_PREFIX.length)}`
      const conflict = source[current] !== undefined && source[current] !== value
      source[current] ??= value
      if (conflict || !used.has(legacy)) used.set(legacy, `${legacy} -> ${current}${conflict ? ` (${current} wins)` : ''}`)
      // Children inherit canonical names, avoiding repeated deprecation warnings at each respawn.
      Reflect.deleteProperty(source, legacy)
    }
  }
  normalize(env)
  loadEnv?.(normalize)
  if (used.size) warn?.(`[webui] WARNING: Deprecated environment variables: ${[...used.values()].join(', ')}. Use the TALARIA_WEB_ names.`)
  return [...used.keys()]
}

export interface ServerConfig {
  host: string
  port: number
  tlsCert: string | null
  tlsKey: string | null
  hermesHome: string
  stateDir: string
  storage: StorageKind
  /** Where chat attachments live (TAL-1069), chosen independently of `storage`. */
  blobs: BlobConfig
  sessionDir: string
  settingsFile: string
  /** `web/` checkout or npm package root that owns `static/`. */
  webRoot: string
  staticRoot: string
  distRoot: string
  defaultWorkspace: string
  maxUploadBytes: number
  /** Total bytes one archive upload may extract (zip/tar-bomb guard). */
  maxExtractedBytes: number
  botName: string
  env: Env
  /** The user's home directory (tests pass a temp dir). */
  homeDir: string
}

export type BlobConfig =
  | { kind: 'local' }
  | { kind: 's3'; endpoint: string | undefined; bucket: string; prefix: string; forcePathStyle: boolean; region: string | undefined; cacheDir: string; cacheMaxBytes: number }

/** `TALARIA_BLOB_STORAGE` and its S3 settings; an unknown kind or a missing bucket fails startup, never falls back. */
export function loadBlobConfig(env: Env, stateDir: string, warn: (line: string) => void): BlobConfig {
  const kind = (env.TALARIA_BLOB_STORAGE ?? '').trim() || 'local'
  if (kind === 'local') return { kind }
  if (kind !== 's3') throw new Error(`Unknown TALARIA_BLOB_STORAGE=${JSON.stringify(kind)}; supported: local, s3`)
  const bucket = (env.TALARIA_BLOB_S3_BUCKET ?? '').trim()
  if (!bucket) throw new Error('TALARIA_BLOB_STORAGE=s3 needs TALARIA_BLOB_S3_BUCKET')
  const pathStyle = (env.TALARIA_BLOB_S3_FORCE_PATH_STYLE ?? '').trim()
  return {
    kind,
    endpoint: (env.TALARIA_BLOB_S3_ENDPOINT ?? '').trim() || undefined,
    bucket,
    prefix: (env.TALARIA_BLOB_S3_PREFIX ?? '').trim(),
    forcePathStyle: pathStyle ? truthy(pathStyle) : true,
    region: (env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? '').trim() || undefined,
    cacheDir: resolve(stateDir, 'blob-cache'),
    cacheMaxBytes: envMbBytes(env.TALARIA_BLOB_CACHE_MAX_MB, 2048, warn, 'TALARIA_BLOB_CACHE_MAX_MB'),
  }
}

/** A flag's on value (`1`, `true`, `yes`, `on`, any case and padding); anything else, unset included, is off. */
export function truthy(value: unknown): boolean {
  return ['1', 'true', 'yes', 'on'].includes(str(value).trim().toLowerCase())
}

export function platformDefaultHermesHome(env: Env, home = homedir()): string {
  // Agent treats the suffix literally, including whitespace and path separators.
  const suffix = env.HERMES_DATA_DIR_SUFFIX ?? ''
  if (process.platform === 'win32') {
    const localAppData = (env.LOCALAPPDATA ?? '').trim()
    if (localAppData || suffix) {
      const next = resolve(localAppData || resolve(home, 'AppData', 'Local'), `hermes${suffix}`)
      const legacy = resolve(home, '.hermes')
      if (!suffix && existsSync(resolve(legacy, 'webui')) && !existsSync(resolve(next, 'webui'))) return legacy
      return next
    }
  }
  return resolve(home, `.hermes${suffix}`)
}

export function resolveHermesHome(env: Env, home = homedir()): string {
  return resolve((env.HERMES_HOME ?? '').trim().replace(/^~(?=$|\/)/, home) || platformDefaultHermesHome(env, home))
}

function envMbBytes(raw: string | undefined, defaultMb: number, warn: (line: string) => void, name: string): number {
  const value = (raw ?? '').trim()
  if (!value) return defaultMb * 1024 * 1024
  const m = /^(\d+)\s*(?:m|mb|mib)?$/i.exec(value)
  const mb = m ? Number(m[1]) : 0
  if (!m || mb <= 0) {
    warn(`Invalid ${name}=${JSON.stringify(value)}; expected a positive integer in MB. Falling back to ${defaultMb}MB.`)
    return defaultMb * 1024 * 1024
  }
  return mb * 1024 * 1024
}

function ensureWorkspaceDir(path: string): boolean {
  try {
    mkdirSync(path, { recursive: true })
    if (!statSync(path).isDirectory()) return false
    accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Ordered workspace candidates: explicit, env, ~/workspace, ~/work, STATE_DIR/workspace (Python `_workspace_candidates`). */
export function resolveDefaultWorkspace(raw: string | null | undefined, opts: { env: Env; stateDir: string; home?: string }): string {
  const home = opts.home ?? homedir()
  const candidates: string[] = []
  const add = (candidate: string | null | undefined) => {
    if (!candidate) return
    const path = resolve(candidate.replace(/^~(?=$|\/)/, home))
    if (!candidates.includes(path)) candidates.push(path)
  }
  add(raw)
  add(opts.env.TALARIA_WEB_DEFAULT_WORKSPACE)
  const homeWorkspace = resolve(home, 'workspace')
  const homeWork = resolve(home, 'work')
  if (existsSync(homeWorkspace)) add(homeWorkspace)
  if (existsSync(homeWork)) add(homeWork)
  add(homeWorkspace)
  add(resolve(opts.stateDir, 'workspace'))
  // TAL-2098: the canonical spelling the workspace list uses, so clients can match the two by string.
  for (const candidate of candidates) if (ensureWorkspaceDir(candidate)) return resolvePathLikePython(candidate, home)
  throw new Error('Could not create or access any usable workspace directory. Set TALARIA_WEB_DEFAULT_WORKSPACE to a writable path.')
}

/** `TALARIA_STORAGE` values; `json` stays the default. */
export const STORAGE_KINDS = ['json', 'jsonl', 'sqlite', 'postgres'] as const
export type StorageKind = typeof STORAGE_KINDS[number]
export function assertStorageKind(kind: string): asserts kind is StorageKind {
  if (!(STORAGE_KINDS as readonly string[]).includes(kind)) throw new Error(`Unknown TALARIA_STORAGE=${JSON.stringify(kind)}; supported backends: ${STORAGE_KINDS.join(', ')}`)
}

export interface LoadConfigOptions {
  env?: Env
  webRoot: string
  home?: string
  warn?: (line: string) => void
}

export function loadConfig(opts: LoadConfigOptions): ServerConfig {
  const env = opts.env ?? process.env
  const storage = env.TALARIA_STORAGE ?? 'json'
  assertStorageKind(storage)
  const home = opts.home ?? homedir()
  const warn = opts.warn ?? ((line) => { console.error(`[webui] WARNING: ${line}`) })
  const hermesHome = resolveHermesHome(env, home)
  const stateDir = resolve((env.TALARIA_WEB_STATE_DIR ?? '').trim().replace(/^~(?=$|\/)/, home) || resolve(hermesHome, 'webui'))
  const port = Number.parseInt(env.TALARIA_WEB_PORT ?? '8787', 10)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid TALARIA_WEB_PORT=${JSON.stringify(env.TALARIA_WEB_PORT)}`)
  const staticRoot = resolve(opts.webRoot, 'static')
  const maxUploadBytes = envMbBytes(env.TALARIA_WEB_MAX_UPLOAD_MB, 20, warn, 'TALARIA_WEB_MAX_UPLOAD_MB')
  // Python `_max_extracted_bytes`: a positive (fractional) MB value, else ten times the upload cap.
  const extractedMb = Number((env.TALARIA_WEB_MAX_EXTRACTED_MB ?? '').trim() || Number.NaN)
  const tlsCert = (env.TALARIA_WEB_TLS_CERT ?? '').trim() || null
  const tlsKey = (env.TALARIA_WEB_TLS_KEY ?? '').trim() || null
  // TAL-2222: half a pair would silently serve plain HTTP; direct TLS needs both, plain HTTP neither. The fatal exit code
  // keeps a self-update from rolling back to a release that served plain HTTP for this configuration.
  if (Boolean(tlsCert) !== Boolean(tlsKey)) {
    const [set, missing] = tlsCert ? ['TALARIA_WEB_TLS_CERT', 'TALARIA_WEB_TLS_KEY'] : ['TALARIA_WEB_TLS_KEY', 'TALARIA_WEB_TLS_CERT']
    throw new StartupConfigError(`${set} is set but ${missing} is not. Set both to serve HTTPS directly, or neither to serve plain HTTP.`)
  }
  return {
    host: env.TALARIA_WEB_HOST ?? '127.0.0.1',
    port,
    tlsCert,
    tlsKey,
    hermesHome,
    storage,
    blobs: loadBlobConfig(env, stateDir, warn),
    stateDir,
    sessionDir: resolve(stateDir, 'sessions'),
    settingsFile: resolve(stateDir, 'settings.json'),
    webRoot: opts.webRoot,
    staticRoot,
    distRoot: resolve(staticRoot, 'dist'),
    defaultWorkspace: resolveDefaultWorkspace(null, { env, stateDir, home }),
    maxUploadBytes,
    maxExtractedBytes: Number.isFinite(extractedMb) && extractedMb > 0 ? Math.floor(extractedMb * 1024 * 1024) : 10 * maxUploadBytes,
    botName: env.TALARIA_WEB_BOT_NAME ?? 'Hermes',
    homeDir: home,
    env,
  }
}
