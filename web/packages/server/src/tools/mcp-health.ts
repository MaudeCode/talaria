/**
 * Background MCP server health probes (Python `api/mcp_health.py`): demand
 * driven, fingerprint keyed, at most four in flight, eight seconds each, one
 * probe per server identity per 120 s. `unknown` is never treated as healthy.
 * An HTTP probe negotiates as the Agent connects (TAL-2933): `server/discover`
 * first, the legacy `initialize` handshake when that fails, and only the
 * handshake for a server configured with `protocol: legacy`.
 */
import { createHmac, randomBytes } from 'node:crypto'
import { accessSync, constants as fsConstants } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { str } from '../util.js'

type Dict = Record<string, unknown>
export const HEALTH_INTERVAL_S = 120
export const PROBE_TIMEOUT_MS = 8000
const PROBE_BODY_LIMIT_BYTES = 64 * 1024
const MAX_CONCURRENT_PROBES = 4
const AUTH_STATUSES = new Set([401, 403, 407])
const PROTOCOL_MISMATCH_STATUSES = new Set([404, 405, 406, 415])
const PROTOCOL_VERSION_RE = /\d{4}-\d{2}-\d{2}/
/** The Agent's `${VAR}` reference; one left after rendering is unset, and the Agent refuses to connect with it. */
const ENV_REF_RE = /\$\{([^}]+)\}/g
/** Fingerprints cover resolved credentials, so they are keyed per process rather than plain hashes. */
const FINGERPRINT_KEY = randomBytes(32)
const PROBE_ID = 'hermes-webui-health'
const CLIENT_INFO = { name: 'hermes-webui-health', version: '1' }
const HANDSHAKE_VERSION = '2025-06-18'
/** The stateless revision the Agent's `server/discover` proposes. */
const MODERN_VERSION = '2026-07-28'
/** Agent `_negotiate_session`: these `protocol` values skip discovery; any other value discovers first. */
const LEGACY_PROTOCOLS = new Set(['legacy', 'handshake'])
const INITIALIZE_REQUEST = { jsonrpc: '2.0', id: PROBE_ID, method: 'initialize', params: { protocolVersion: HANDSHAKE_VERSION, capabilities: {}, clientInfo: CLIENT_INFO } }
const DISCOVER_REQUEST = { jsonrpc: '2.0', id: PROBE_ID, method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION, 'io.modelcontextprotocol/clientInfo': CLIENT_INFO, 'io.modelcontextprotocol/clientCapabilities': {} } } }

export type Health = 'healthy' | 'needs_auth' | 'unhealthy' | 'unknown'
export interface HealthRow { health?: Health; detail?: string; checked_at?: number; pending: boolean }

const parseObject = (s: string): Dict | null => { try { const v: unknown = JSON.parse(s); return v && typeof v === 'object' && !Array.isArray(v) ? (v as Dict) : null } catch { return null } }

/** Incremental `text/event-stream` framing: feed decoded text, get back the `data` of each event it completes. */
function sseFramer(): (text: string) => string[] {
  let buffer = ''
  let data: string[] = []
  let endedOnCr = false
  return (chunk) => {
    // A chunk-final CR ends its line at once; drop the LF that completes it as a CRLF in the next chunk.
    const text = endedOnCr && chunk.startsWith('\n') ? chunk.slice(1) : chunk
    if (chunk) endedOnCr = text.endsWith('\r')
    buffer += text
    const events: string[] = []
    const lineEnd = /\r\n|\r|\n/g
    let start = 0
    for (let m = lineEnd.exec(buffer); m; m = lineEnd.exec(buffer)) {
      const line = buffer.slice(start, m.index)
      start = lineEnd.lastIndex
      if (!line) { if (data.length) events.push(data.join('\n')); data = [] }
      else if (line.startsWith('data:')) data.push(line.slice(line.startsWith('data: ') ? 6 : 5))
    }
    buffer = buffer.slice(start)
    return events
  }
}

/** The probe's reply within the byte and deadline budget: a JSON body, or the SSE event answering our request id, read without waiting for EOF. */
async function readReply(res: Response, deadline: number): Promise<Dict | null> {
  if (!res.body) return null
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  const frame = sseFramer()
  const reply = (events: string[]): Dict | null => events.map(parseObject).find((p) => p?.id === PROBE_ID && ('result' in p || 'error' in p)) ?? null
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<null>((resolve) => { timer = setTimeout(() => { resolve(null) }, Math.max(1, deadline - Date.now())).unref() })
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), expired])
      if (!chunk) return null
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > PROBE_BODY_LIMIT_BYTES) return null
      const decoded = decoder.decode(chunk.value, { stream: true })
      text += decoded
      const found = reply(frame(decoded))
      if (found) return found
    }
    const rest = decoder.decode()
    // The trailing blank line dispatches a final event the server closed without terminating.
    return parseObject((text + rest).trim()) ?? reply(frame(`${rest}\n\n`))
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    reader.cancel().catch(() => undefined)
  }
}

function initializeResult(payload: Dict | null): Dict | null {
  const result = payload?.result
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null
  const r = result as Dict
  return typeof r.protocolVersion === 'string' && PROTOCOL_VERSION_RE.test(r.protocolVersion) ? r : null
}

/** A discover result the Agent adopts: it names the revision the Agent proposed. */
function discovered(payload: Dict | null): boolean {
  const result = payload?.result
  return Boolean(result && typeof result === 'object' && Array.isArray((result as Dict).supportedVersions) && ((result as Dict).supportedVersions as unknown[]).includes(MODERN_VERSION))
}

function statusResult(code: number, payload: Dict | null): [Health, string] {
  if (code >= 200 && code < 300) {
    if (initializeResult(payload)) return ['healthy', `HTTP ${String(code)}`]
    const error = payload?.error
    if (error && typeof error === 'object') return ['unhealthy', `initialize rejected: ${str((error as Dict).message) || 'error'}`]
    return ['unknown', 'unexpected initialize reply']
  }
  if (AUTH_STATUSES.has(code)) return ['needs_auth', `HTTP ${String(code)}`]
  if (PROTOCOL_MISMATCH_STATUSES.has(code)) return ['unknown', `HTTP ${String(code)} (protocol mismatch)`]
  return ['unhealthy', `HTTP ${String(code)}`]
}

async function probeHttp(url: string, cfg: Dict, fetchImpl: typeof fetch): Promise<[Health, string]> {
  const configured: Record<string, string> = {}
  if (cfg.headers && typeof cfg.headers === 'object') for (const [k, v] of Object.entries(cfg.headers as Dict)) if (typeof v === 'string') configured[k] = v
  // Agent `_require_rendered_remote`: an unset reference would go out literally and read as a bad credential.
  const unresolved = [...new Set([url, ...Object.values(configured)].flatMap((v) => [...v.matchAll(ENV_REF_RE)].map((m) => m[0])))].sort()
  if (unresolved.length) return ['unhealthy', `unresolved in url/headers: ${unresolved.join(', ')}`]
  let scheme = ''
  try { scheme = new URL(url).protocol } catch { return ['unhealthy', 'unsupported url scheme'] }
  if (scheme !== 'http:' && scheme !== 'https:') return ['unhealthy', 'unsupported url scheme']
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...configured }
  // A transport error or initialize rejection can quote a header value or the url, which may hold a resolved credential.
  const scrub = (text: string) => [url, ...Object.values(configured)].filter((v) => v.length >= 4).reduce((t, v) => t.split(v).join('[REDACTED]'), text)
  const deadline = Date.now() + PROBE_TIMEOUT_MS
  /** Each session a reply opened, with the revision to end it at. */
  const sessions: [string, string | null][] = []
  const post = async (request: Dict, sent: Record<string, string>): Promise<[number, Dict | null, string | null]> => {
    const res = await fetchImpl(url, { method: 'POST', headers: sent, body: JSON.stringify(request), redirect: 'manual', signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) })
    const payload = res.ok ? await readReply(res, deadline) : null
    if (!res.ok) res.body?.cancel().catch(() => undefined)
    return [res.status, payload, res.headers.get('mcp-session-id')]
  }
  const legacy = LEGACY_PROTOCOLS.has(str(cfg.protocol).trim().toLowerCase())
  try {
    if (!legacy) {
      try {
        const discoverHeaders = { ...Object.fromEntries(Object.entries(headers).filter(([k]) => !['mcp-protocol-version', 'mcp-method'].includes(k.toLowerCase()))), 'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': 'server/discover' }
        const [status, payload, sessionId] = await post(DISCOVER_REQUEST, discoverHeaders)
        if (sessionId) sessions.push([sessionId, MODERN_VERSION])
        if (status >= 200 && status < 300 && discovered(payload)) return ['healthy', `HTTP ${String(status)}`]
        if (AUTH_STATUSES.has(status)) return ['needs_auth', `HTTP ${String(status)}`]
      } catch (error) {
        if ((error as Error).name === 'TimeoutError') throw error
      }
      // Agent: any discover failure but a timeout or a credential rejection falls back to the handshake.
      if (Date.now() >= deadline) return ['unhealthy', 'timeout']
    }
    // Agent `_run_http`: a legacy server is told the handshake revision unless the config names one.
    const handshakeHeaders = legacy && !Object.keys(headers).some((k) => k.toLowerCase() === 'mcp-protocol-version') ? { ...headers, 'MCP-Protocol-Version': HANDSHAKE_VERSION } : headers
    const [status, payload, sessionId] = await post(INITIALIZE_REQUEST, handshakeHeaders)
    if (sessionId) sessions.push([sessionId, str(initializeResult(payload)?.protocolVersion) || null])
    const [health, detail] = statusResult(status, payload)
    return [health, scrub(detail)]
  } catch (error) {
    return ['unhealthy', (error as Error).name === 'TimeoutError' ? 'timeout' : scrub((error as Error).message || 'transport error')]
  } finally {
    for (const [sessionId, protocolVersion] of sessions) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const terminate = { ...headers, 'Mcp-Session-Id': sessionId, ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}) }
      try { await fetchImpl(url, { method: 'DELETE', headers: terminate, signal: AbortSignal.timeout(remaining) }) } catch { /* best effort */ }
    }
  }
}

function commandExists(command: string, env: unknown): boolean {
  if (isAbsolute(command) || command.includes('/')) { try { accessSync(command, fsConstants.X_OK); return true } catch { return false } }
  const path = env && typeof env === 'object' && typeof (env as Dict).PATH === 'string' ? (env as Dict).PATH as string : process.env.PATH ?? ''
  for (const dir of path.split(delimiter).filter(Boolean)) { try { accessSync(join(dir, command), fsConstants.X_OK); return true } catch { /* next */ } }
  return false
}

export async function probeServer(cfg: unknown, fetchImpl: typeof fetch): Promise<[Health, string]> {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return ['unhealthy', 'invalid config']
  const c = cfg as Dict
  const url = str(c.url).trim()
  if (url) return probeHttp(url, c, fetchImpl)
  const command = str(c.command).trim()
  if (command) return commandExists(command, c.env) ? ['unknown', 'stdio server not probed'] : ['unhealthy', `command not found: ${command.split('/').pop() ?? command}`]
  return ['unhealthy', 'invalid config']
}

export function configFingerprint(cfg: unknown): string {
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
    if (value && typeof value === 'object') return `{${Object.keys(value as Dict).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Dict)[k])}`).join(',')}}`
    return JSON.stringify(value ?? null) ?? 'null'
  }
  return createHmac('sha256', FINGERPRINT_KEY).update(canonical(cfg)).digest('hex').slice(0, 16)
}

export class McpHealthProber {
  private readonly state = new Map<string, { health: Health; detail: string; checked_at: number }>()
  private readonly inFlight = new Set<string>()
  private readonly startedAt = new Map<string, number>()
  /** Per profile, the unrendered config of the last read and each row's probe. Keyed fingerprints only, no resolved credential. */
  private readonly rounds = new Map<string, { raw: string; keys: Map<string, string> }>()
  constructor(private readonly deps: { fetch: () => typeof fetch; now: () => number; log: (line: string) => void }) {}

  /**
   * Python `refresh_and_read`: schedule due probes and read back the verdicts for these exact configs, as rendered
   * for `profile`. A verdict belongs to its profile and rendered config, so another profile's or a rotated credential's never shows.
   * `raw` is the config before rendering, which `runningRound` matches against.
   */
  refreshAndRead(profile: string, servers: Dict, raw: Dict = servers): Record<string, HealthRow> {
    const now = this.deps.now()
    const current = new Map(Object.entries(servers).map(([name, cfg]) => [name, configFingerprint(cfg)]))
    const keyOf = (name: string, fp: string) => JSON.stringify([profile, name, fp])
    for (const key of [...this.startedAt.keys()]) {
      const [owner, name, fp] = JSON.parse(key) as [string, string, string]
      if (owner === profile && now - (this.startedAt.get(key) ?? 0) >= HEALTH_INTERVAL_S && current.get(name) !== fp) { this.startedAt.delete(key); this.state.delete(key) }
    }
    const due: [string, unknown, string][] = []
    for (const [name, fp] of current) {
      const key = keyOf(name, fp)
      if (!this.isDue(key, now)) continue
      if (this.inFlight.size >= MAX_CONCURRENT_PROBES) continue
      this.inFlight.add(key)
      this.startedAt.set(key, now)
      due.push([name, servers[name], key])
    }
    const keys = new Map([...current].map(([name, fp]) => [name, keyOf(name, fp)]))
    this.rounds.set(profile, { raw: configFingerprint(raw), keys })
    const readable = this.read(keys, now)
    for (const [, cfg, key] of due) {
      void probeServer(cfg, this.deps.fetch()).catch((): [Health, string] => ['unknown', 'health check failed']).then(([health, detail]) => {
        this.state.set(key, { health, detail, checked_at: this.deps.now() })
      }).finally(() => { this.inFlight.delete(key) })
    }
    return readable
  }

  /**
   * TAL-1734: the verdicts for an unrendered config without rendering it, while the probes its last read started still
   * run and so the page keeps polling. Null asks for a render: nothing is running, the config changed, or a row is due.
   * Only a render can see a rotated credential, so one shows on the first read after the round settles.
   */
  runningRound(profile: string, raw: Dict): Record<string, HealthRow> | null {
    const round = this.rounds.get(profile)
    if (!round || round.raw !== configFingerprint(raw)) return null
    const now = this.deps.now()
    const keys = [...round.keys.values()]
    return keys.some((key) => this.inFlight.has(key)) && !keys.some((key) => this.isDue(key, now)) ? this.read(round.keys, now) : null
  }

  private isDue(key: string, now: number): boolean {
    if (this.inFlight.has(key)) return false
    const started = this.startedAt.get(key)
    return started === undefined || now - started >= HEALTH_INTERVAL_S
  }

  private read(keys: Map<string, string>, now: number): Record<string, HealthRow> {
    return Object.fromEntries([...keys].map(([name, key]) => [name, { ...(this.state.get(key) ?? {}), pending: this.inFlight.has(key) || this.isDue(key, now) }]))
  }

  /** Resolve once every in-flight probe has settled (tests). */
  async settle(): Promise<void> {
    while (this.inFlight.size) await new Promise((r) => setTimeout(r, 10))
  }
}
