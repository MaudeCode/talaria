/** MCP server inventory from config.yaml plus the Agent's already-known runtime status and the background health verdicts (Python MCP handlers). */
import { createHash } from 'node:crypto'
import { McpCostPatchSchema, McpToolsFilterSchema, type McpEventsSchema, type McpParallelCallsSchema, type McpToolFilterSchema, type SidecarResult } from '@maudecode/talaria-web-contracts'
import type { z } from 'zod'
import { SidecarError, type SidecarLike } from '../sidecar/client.js'
import { dict, type AgentConfig, type Config, type Dict } from '../config/agent-config.js'
import { HttpFailure } from '../sessions/service.js'
import { isCredentialKey, redactString } from '../redact.js'
import { isDict, str } from '../util.js'
import type { McpHealthProber } from './mcp-health.js'

export const MASK = '••••••'
const STDIO_LIFECYCLE_KEYS = ['idle_timeout_seconds', 'max_lifetime_seconds']
/** TAL-1967: an HTTP server's settings bound to its host: credentials, TLS identity and trust. `null` in an update clears each. */
export const MCP_HOST_BOUND_KEYS = ['headers', 'auth', 'oauth', 'ssl_verify', 'client_cert', 'client_key', 'skip_preflight', 'identity_header', 'strict_redirect_headers', 'trust']
/**
 * TAL-2207: what an update drops when the server is pointed at another endpoint: its credentials, and (TAL-2731) the
 * parallel-calls opt-in, which vouched for the old endpoint's concurrency.
 */
const MCP_ENDPOINT_BOUND_KEYS = ['headers', 'auth', 'oauth', 'client_cert', 'client_key', 'identity_header', 'env', 'supports_parallel_tool_calls']

/** TAL-2207: where a server's credentials go: a remote URL's origin (the whole URL when it has none), or a stdio command and its argv. */
function endpointOf(cfg: Dict): string {
  if (!('url' in cfg)) return JSON.stringify(['stdio', cfg.command ?? '', cfg.args ?? []])
  const url = str(cfg.url)
  let origin = 'null'
  try { origin = new URL(url).origin } catch { /* a template or invalid URL compares whole */ }
  return JSON.stringify(['url', origin === 'null' ? url : origin])
}

/** TAL-2731: an opaque digest of where a server's calls go, so an opt-in lands only on the endpoint its view showed. */
const endpointRevision = (cfg: Dict) => createHash('sha256').update(endpointOf(cfg)).digest('hex')

/** TAL-2207: listings redact tokens in a URL or argv element. */
const redacted = (value: unknown): unknown => typeof value === 'string' ? redactString(value) : value
/** The masks `redactString` writes: `***`, a `[REDACTED …]` label, or a token cut to its ends (`sk-abc...wxyz`). */
const REDACTION_MASK_RE = /\*{3,}|\[REDACTED[^\]]*\]|[^\s/?#&=]{0,6}\.\.\.[^\s/?#&=]{0,4}/g
/**
 * A submitted URL or argv element: the redacted listing of `stored` saved back unchanged keeps `stored`; one edited
 * around a mask that listing put in place of a stored token is refused, so the mask is never saved as the credential.
 */
function unredacted(submitted: unknown, stored: unknown, listed: unknown[]): unknown {
  if (typeof stored === 'string' && submitted === redactString(stored)) return stored
  const masks = listed.flatMap((value) => typeof value === 'string' ? [...redactString(value).matchAll(REDACTION_MASK_RE)].map((m) => m[0]).filter((mask) => !value.includes(mask)) : [])
  if (typeof submitted === 'string' && masks.some((mask) => submitted.includes(mask))) throw new HttpFailure(400, 'Enter the hidden credential again to change this URL or argument')
  return submitted
}

function maskSecrets(obj: unknown): unknown {
  if (!isDict(obj)) return obj
  const out: Dict = {}
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && isCredentialKey(k, true)) out[k] = MASK
    else if (isDict(v)) out[k] = maskSecrets(v)
    else out[k] = v
  }
  return out
}

function stripMasked(submitted: unknown, existing: unknown): unknown {
  if (!isDict(submitted) || !isDict(existing)) return submitted
  const out: Dict = {}
  for (const [k, v] of Object.entries(submitted)) {
    // A mask with no stored secret behind it is absent, never saved as a value.
    if (v === MASK) { if (typeof existing[k] === 'string') out[k] = existing[k] }
    else if (isDict(v)) out[k] = stripMasked(v, isDict(existing[k]) ? existing[k] : {})
    else out[k] = v
  }
  return out
}

/** Native `_parse_boolish`: `fallback` for an absent or unreadable value (`enabled` defaults on, `events` off). */
export function parseEnabled(value: unknown, fallback = true): boolean {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const n = value.trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(n)) return true
    if (['false', '0', 'no', 'off'].includes(n)) return false
  }
  return fallback
}

/** Native `mcp_server_enabled` (Agent v0.23.2): `enabled` defaults on, and a truthy legacy `disabled` wins over it. */
export function mcpServerEnabled(cfg: unknown): boolean {
  return isDict(cfg) && parseEnabled(cfg.enabled) && !parseEnabled(cfg.disabled, false)
}

/** Native `write_mcp_server_enabled`: the legacy `disabled` goes in the same write, or it would undo an enable. */
function withEnabled(cfg: Dict, enabled: boolean): Dict {
  const { disabled: _legacy, ...rest } = cfg
  return { ...rest, enabled }
}

type McpEvents = z.infer<typeof McpEventsSchema>
type McpEventsData = SidecarResult<'mcp.events'>
const NO_SUBSCRIPTIONS = { active: 0, refresh_overdue: 0, lapsed: 0, pending: 0, paused: 0 }
const SUBSCRIPTION_ORDER = ['active', 'refresh_overdue', 'lapsed', 'pending', 'paused'] as const

/**
 * TAL-1510: one server's events opt-in and native subscription health, by `McpEventsStateSchema` precedence. `data` is
 * null when the sidecar could not answer: an opted-in server is then `error`, never a guessed healthy state.
 */
export function eventsView(cfg: unknown, summary: Dict, runtime: Dict | null, data: McpEventsData | null): McpEvents {
  const enabled = isDict(cfg) && parseEnabled(cfg.events, false)
  const row = data?.servers.find((s) => s.name === summary.name)
  const subscriptions = { ...(row?.subscriptions ?? NO_SUBSCRIPTIONS) }
  const supported = data?.supported === true
  const state: McpEvents['state'] = !data ? (enabled ? 'error' : 'off') : !enabled ? 'off'
    : data.callback === 'missing' ? 'needs_public_url' : data.callback === 'not_https' ? 'invalid_public_url'
      : subscriptions.lapsed ? 'lapsed' : subscriptions.refresh_overdue ? 'refresh_overdue' : subscriptions.active ? 'subscribed'
        : summary.active === true ? 'ready' : 'unavailable'
  const can_edit = summary.can_toggle === true && (supported || enabled)
  const counts = SUBSCRIPTION_ORDER.filter((key) => subscriptions[key] > 0).map((key) => ({ state: key, count: subscriptions[key] }))
  return { supported, enabled, can_edit, state, detail: state === 'unavailable' ? safeText(runtime?.error, 300) : '', utilities: row?.utilities ?? 0,
    counts, show_state: enabled, show_panel: can_edit || enabled }
}

type McpParallelCalls = z.infer<typeof McpParallelCallsSchema>
type SerialReason = McpParallelCalls['serial_reasons'][number]

/** Native `config.get(key, {}).get("enabled", True)` truthiness: a sampling or elicitation handler is on unless set falsy. */
function callbackOn(value: unknown): boolean {
  if (!isDict(value) || !('enabled' in value)) return true
  const on = value.enabled
  return !(on === null || on === false || on === 0 || on === '' || (Array.isArray(on) && !on.length) || (isDict(on) && !Object.keys(on).length))
}

/**
 * TAL-2731: one server's parallel tool-call opt-in, by the Agent's `_tool_call_scope`: calls share a session only on
 * Streamable HTTP (a `url` without `transport: sse`) with neither sampling nor elicitation on.
 */
export function parallelCallsView(cfg: unknown, summary: Dict): McpParallelCalls {
  const c = isDict(cfg) ? cfg : {}
  const enabled = parseEnabled(c.supports_parallel_tool_calls, false)
  const http = 'url' in c
  const reasons: [SerialReason, boolean][] = [['stdio', !http], ['sse', http && c.transport === 'sse'], ['sampling', callbackOn(c.sampling)], ['elicitation', callbackOn(c.elicitation)]]
  const serial_reasons = reasons.filter(([, applies]) => applies).map(([reason]) => reason)
  return { enabled, state: !enabled ? 'off' : serial_reasons.length ? 'serial' : 'parallel', serial_reasons,
    can_edit: summary.can_toggle === true && (http || enabled), show_panel: http || enabled, endpoint_revision: endpointRevision(c) }
}

function readOnlyRow(row: Dict): Dict {
  const events = row.events as McpEvents | undefined
  const parallel = row.parallel_calls as McpParallelCalls | undefined
  const policy = row.cost_policy as Dict | undefined
  const filter = row.tool_filter as Dict | undefined
  return { ...row, can_toggle: false,
    ...(events ? { events: { ...events, can_edit: false, show_panel: events.enabled } } : {}),
    ...(parallel ? { parallel_calls: { ...parallel, can_edit: false, show_panel: parallel.enabled } } : {}),
    ...(policy ? { cost_policy: { ...policy, can_edit: false } } : {}),
    ...(filter ? { tool_filter: { ...filter, can_edit: false } } : {}) }
}

type McpPackageServer = SidecarResult<'mcp.package_servers'>['servers'][number]

/** A server only a plugin package declares: no config.yaml entry, so its summary comes from the runtime and `enabled`. */
function packageSummary(name: string, enabled: boolean, rt: Dict | null): Dict {
  return { ...serverSummary(name, { command: '', enabled }, rt), transport: str(rt?.transport) || 'package', can_toggle: false }
}

/** TAL-2932: a plugin-owned server's row, editable through the Agent's package policy writers unless it is managed. */
function packageRow(pkg: McpPackageServer, rt: Dict | null): Dict {
  const filter: z.infer<typeof McpToolFilterSchema> = { mode: pkg.tools?.include ? 'include' : pkg.tools?.exclude ? 'exclude' : 'all',
    tools: (pkg.tools?.include ?? pkg.tools?.exclude ?? []).map((tool) => safeText(tool, 200)), can_edit: !pkg.managed }
  return { ...packageSummary(pkg.name, pkg.enabled, rt), can_toggle: !pkg.managed, tool_filter: filter }
}

/** The Agent writer's refusals, by `mcp.package_set` condition. */
const PACKAGE_REFUSALS: Record<string, number> = { mcp_server_not_found: 404, mcp_managed: 409, mcp_package_unsupported: 409, mcp_invalid_filter: 400, invalid_params: 400 }

/**
 * TAL-1845: the Agent's own word on a server, which outranks a probe: a probe races its connects, evicts a single-session
 * host's live session and carries no OAuth token. Null when it has none (never tried, or an Agent without these fields).
 */
function runtimeHealth(rt: Dict): Dict | null {
  const known = (health: string, detail: unknown) => ({ health, health_detail: safeText(detail, 300), health_checked_at: null, health_pending: false })
  if (rt.connected) return known('healthy', '')
  if (rt.needs_auth === true) return known('needs_auth', rt.error)
  return rt.status === 'failed' ? known('unhealthy', rt.error) : null
}

/** Python `_server_summary`. */
export function serverSummary(name: string, cfg: unknown, runtime: Dict | null): Dict {
  const rt = runtime ?? {}
  const out: Dict = { name }
  if (!isDict(cfg)) {
    return { ...out, transport: 'invalid', timeout: 120, connect_timeout: 60, enabled: false, can_toggle: false, active: false, status: 'invalid_config', tool_count: null, health: 'not_checked', health_detail: '', health_checked_at: null, health_pending: false }
  }
  let enabled = mcpServerEnabled(cfg)
  let connected = enabled && Boolean(rt.connected)
  if ('url' in cfg) {
    out.transport = 'http'
    if ('headers' in cfg) out.headers = maskSecrets(cfg.headers)
    out.url = redacted(cfg.url)
  } else if ('command' in cfg) {
    out.transport = 'stdio'
    out.command = cfg.command ?? ''
    out.args = Array.isArray(cfg.args) ? cfg.args.map(redacted) : cfg.args ?? []
    if ('env' in cfg) out.env = maskSecrets(cfg.env)
  } else {
    out.transport = 'invalid'
    enabled = false
    connected = false
  }
  out.timeout = cfg.timeout ?? 120
  out.connect_timeout = cfg.connect_timeout ?? 60
  out.enabled = enabled
  out.can_toggle = out.transport !== 'invalid'
  out.active = connected
  out.status = out.transport === 'invalid' ? 'invalid_config' : !enabled ? 'disabled' : connected ? 'active' : rt.status === 'failed' ? 'failed' : 'configured'
  out.tool_count = runtime ? (typeof rt.tools === 'number' ? rt.tools : Array.isArray(rt.tools) ? rt.tools.length : null) : null
  if (!enabled || out.transport === 'invalid') Object.assign(out, { health: 'not_checked', health_detail: '', health_checked_at: null, health_pending: false })
  else Object.assign(out, runtimeHealth(rt) ?? { health: str(rt.health) || 'unknown', health_detail: str(rt.health_detail), health_checked_at: rt.health_checked_at ?? null, health_pending: Boolean(rt.health_pending) })
  return out
}

function schemaType(schema: unknown): string {
  if (!isDict(schema)) return 'unknown'
  const t = schema.type
  if (Array.isArray(t)) return t.filter(Boolean).map(String).join('/')
  if (typeof t === 'string' && t) return t
  for (const c of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(schema[c]) && schema[c].length) return c
  return 'unknown'
}

export function safeText(value: unknown, limit: number): string {
  let text = redactString(str(value)).trim().replace(/Authorization:\s*Bearer\s+\S+/gi, '[REDACTED CREDENTIAL]')
  if (text.length > limit) text = text.slice(0, Math.max(0, limit - 1)).trimEnd() + '…'
  return text
}

function schemaSummary(schema: unknown, limit = 12): Dict[] {
  if (!isDict(schema) || !isDict(schema.properties)) return []
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : [])
  const out: Dict[] = []
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (out.length >= limit) break
    const p = dict(prop)
    out.push({ name, type: schemaType(p), required: required.has(name), description: safeText(p.description, 200) })
  }
  return out
}

function toolSchema(tool: Dict): unknown {
  for (const key of ['parameters', 'inputSchema', 'input_schema', 'schema']) {
    const value = tool[key]
    if (isDict(value)) return key === 'schema' && isDict(value.parameters) ? value.parameters : value
  }
  return {}
}

function toolSummary(name: string, toolRaw: unknown, server: Dict): Dict {
  const tool: Dict = typeof toolRaw === 'string' ? { name: toolRaw } : isDict(toolRaw) ? toolRaw : {}
  return { name: str(tool.name) || name, server: str(server.name), description: safeText(tool.description, 360), active: Boolean(server.active), enabled: Boolean(server.enabled), status: str(server.status) || 'unknown', schema_summary: schemaSummary(toolSchema(tool)) }
}

/**
 * Each cost policy's edit revision: the complete saved config and profile, serialized and hashed once per view (a
 * config can be large), each copy finished with the policy's name and package declaration. Never exposes any of them.
 */
function policyRevisions(profileHome: string, config: Config): (name: string, packageRevision: string) => string {
  const shared = createHash('sha256').update(JSON.stringify([profileHome, config]).slice(0, -1))
  return (name, packageRevision) => shared.copy().update(`,${JSON.stringify([name, packageRevision]).slice(1)}`).digest('hex')
}

export class McpService {
  constructor(private readonly deps: { sidecar: () => SidecarLike | null; config: AgentConfig; health?: McpHealthProber }) {}

  private async status(profileHome: string): Promise<Map<string, Dict>> {
    const byName = new Map<string, Dict>()
    const sidecar = this.deps.sidecar()
    if (sidecar) {
      try {
        for (const entry of (await sidecar.call('mcp.status', { profile_home: profileHome })).servers) byName.set(entry.name, entry)
      } catch { /* runtime unavailable → configured only */ }
    }
    return byName
  }

  private async runtime(profileHome: string, servers: Dict, byName: Map<string, Dict>): Promise<Map<string, Dict>> {
    const unknownServers = Object.fromEntries(Object.entries(servers).filter(([name, cfg]) => mcpServerEnabled(cfg) && !runtimeHealth(byName.get(name) ?? {})))
    const health = this.deps.health
    const verdicts = health?.runningRound(profileHome, unknownServers) ?? health?.refreshAndRead(profileHome, await this.probeConfigs(profileHome, unknownServers), unknownServers) ?? {}
    for (const [name, cfg] of Object.entries(servers)) {
      const entry = { ...(byName.get(name) ?? { name }) }
      const enabled = mcpServerEnabled(cfg)
      const verdict = verdicts[name]
      Object.assign(entry, enabled ? { health: verdict?.health ?? 'unknown', health_detail: verdict?.detail ?? '', health_checked_at: verdict?.checked_at ?? null, health_pending: verdict?.pending ?? true } : { health: 'not_checked', health_detail: '', health_checked_at: null, health_pending: false })
      byName.set(name, entry)
    }
    return byName
  }

  /**
   * `servers` with each remote url/headers rendered by the Agent in this profile's secret scope, as it connects. The
   * resolved values stay in this process for the probe; without the sidecar the raw references fail the probe closed.
   */
  private async probeConfigs(profileHome: string, servers: Dict): Promise<Dict> {
    const sidecar = this.deps.sidecar()
    if (!sidecar || !Object.values(servers).some((cfg) => isDict(cfg) && 'url' in cfg)) return servers
    let targets: SidecarResult<'mcp.probe_targets'>['targets'] = []
    try { targets = (await sidecar.call('mcp.probe_targets', { profile_home: profileHome, servers })).targets } catch { return servers }
    const rendered = { ...servers }
    for (const target of targets) {
      const cfg = rendered[target.name]
      if (isDict(cfg)) rendered[target.name] = { ...cfg, url: target.url, headers: target.headers }
    }
    return rendered
  }

  private async policies(profileHome: string, config: Config): Promise<SidecarResult<'mcp.cost_policies'> | null> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return null
    try { return await sidecar.call('mcp.cost_policies', { profile_home: profileHome, servers: dict(config.mcp_servers) }) }
    catch { return null }
  }

  private policyView(revisionOf: ReturnType<typeof policyRevisions>, policy: SidecarResult<'mcp.cost_policies'>['policies'][number]): Dict {
    const { package_revision, ...view } = policy
    const revision = revisionOf(policy.name, package_revision)
    const overrides = { ...view.overrides }
    if (overrides.tool_costs) overrides.tool_costs = Object.fromEntries(Object.entries(overrides.tool_costs).map(([name, value]) => [
      safeText(name, 200), typeof value === 'object' && !Array.isArray(value)
        ? { ...value, ...(value.note !== undefined ? { note: safeText(value.note, 2000) } : {}) } : value,
    ]))
    if (overrides.cost_unit !== null) overrides.cost_unit = safeText(overrides.cost_unit, 32)
    return { ...view, overrides, revision, provenance: 'declared_estimate', reload_required: true, runtime_state: 'unknown',
      cost_unit: safeText(view.cost_unit, 32), tool_costs: view.tool_costs.map((tool) => ({ ...tool, name: safeText(tool.name, 200), note: safeText(tool.note, 2000) })) }
  }

  private async packages(profileHome: string): Promise<SidecarResult<'mcp.package_servers'> | null> {
    try { return await this.deps.sidecar()?.call('mcp.package_servers', { profile_home: profileHome }) ?? null }
    catch { return null }
  }

  /** TAL-2932: one change through the Agent's package policy writer, which also reconciles the profile's live MCP scope. */
  private async setPackage(profileHome: string, name: string, change: { enabled: boolean } | { tools: z.infer<typeof McpToolsFilterSchema> | null }): Promise<void> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) throw new HttpFailure(503, 'Hermes Agent sidecar is not running')
    try { await sidecar.call('mcp.package_set', { profile_home: profileHome, name, ...change }, { timeoutMs: 0 }) }
    catch (error) {
      const status = error instanceof SidecarError ? PACKAGE_REFUSALS[error.condition] : undefined
      if (status) throw new HttpFailure(status, (error as Error).message)
      throw error
    }
  }

  private async events(profileHome: string, servers: Dict): Promise<McpEventsData | null> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return null
    try { return await sidecar.call('mcp.events', { profile_home: profileHome, servers }) }
    catch { return null }
  }

  private async inventory(profileHome: string): Promise<{ servers: Dict; runtime: Map<string, Dict>; summaries: Map<string, Dict> }> {
    const config = await this.deps.config.read(profileHome)
    const servers = dict(config.mcp_servers)
    const [status, policies, events, packages] = await Promise.all([this.status(profileHome), this.policies(profileHome, config), this.events(profileHome, servers), this.packages(profileHome)])
    const runtime = await this.runtime(profileHome, servers, status)
    const summaries = new Map<string, Dict>(Object.entries(servers).map(([name, cfg]) => {
      const rt = runtime.get(name) ?? null
      const summary = serverSummary(name, cfg, rt)
      return [name, { ...summary, events: eventsView(cfg, summary, rt, events), parallel_calls: parallelCallsView(cfg, summary) }]
    }))
    for (const pkg of packages?.supported ? packages.servers : []) {
      if (!summaries.has(pkg.name)) summaries.set(pkg.name, packageRow(pkg, runtime.get(pkg.name) ?? null))
    }
    if (policies?.supported) {
      const revisionOf = policyRevisions(profileHome, config)
      for (const policy of policies.policies) {
        const rt = runtime.get(policy.name) ?? null
        const summary = summaries.get(policy.name) ?? packageSummary(policy.name, rt?.disabled !== true, rt)
        summary.cost_policy = this.policyView(revisionOf, policy)
        summaries.set(policy.name, summary)
      }
    }
    return { servers, runtime, summaries }
  }

  /** TAL-2201: `owner` false (a session without owner authority) ships every row read-only; the gate refuses its writes. */
  async servers(profileHome: string, owner = true): Promise<Dict> {
    const { summaries } = await this.inventory(profileHome)
    const rows = [...summaries.values()].map((row) => owner ? row : readOnlyRow(row))
    return { servers: rows, toggle_supported: owner, reload_required: true, health_pending: rows.some((r) => Boolean(r.enabled) && Boolean(r.health_pending)) }
  }

  /** `q` keeps tools whose name, server, or description contains it (case-insensitive); `total` counts the unfiltered inventory. */
  async tools(profileHome: string, q = ''): Promise<Dict> {
    const { runtime, summaries } = await this.inventory(profileHome)
    let tools: Dict[] = []
    for (const [serverName, rt] of runtime) {
      const raw = Array.isArray(rt.tools) ? rt.tools : Array.isArray(rt.tool_schemas) ? rt.tool_schemas : null
      if (!raw) continue
      const server = summaries.get(serverName) ?? { name: serverName }
      raw.forEach((tool, index) => { const row = toolSummary(`${serverName}:${String(index)}`, tool, server); if (row.name) tools.push(row) })
    }
    let source = 'mcp_runtime_status'
    if (!tools.length) {
      const sidecar = this.deps.sidecar()
      if (sidecar) {
        try {
          // The registry view also holds the launch profile's unscoped registrations; list only servers in this profile's
          // effective config: config.yaml, plus portable-plugin servers that only the runtime status reports.
          tools = (await sidecar.call('mcp.registry_tools', { profile_home: profileHome })).tools
            .filter((t) => summaries.has(t.server) || runtime.has(t.server))
            .map((t) => toolSummary(t.name, { name: t.name, ...t.schema }, summaries.get(t.server) ?? { name: t.server, enabled: true, active: false, status: 'configured' }))
        } catch { tools = [] }
      }
      source = tools.length ? 'tool_registry' : 'none'
    }
    tools.sort((a, b) => `${str(a.server)}\0${str(a.name)}`.localeCompare(`${str(b.server)}\0${str(b.name)}`))
    const total = tools.length
    const needle = q.trim().toLowerCase()
    if (needle) tools = tools.filter((t) => [t.name, t.server, t.description].some((v) => str(v).toLowerCase().includes(needle)))
    return { tools, total, source, inventory_scope: 'already_known_runtime_only', unavailable_servers: [...summaries.values()].filter((s) => Boolean(s.enabled) && !s.active).map((s) => str(s.name)) }
  }

  async delete(profileHome: string, name: string): Promise<{ ok: true; deleted: string }> {
    if (!name) throw new HttpFailure(400, 'name is required')
    await this.deps.config.update(profileHome, (c) => {
      const servers = dict(c.mcp_servers)
      if (!(name in servers)) throw new HttpFailure(404, `MCP server '${name}' not found`)
      Reflect.deleteProperty(servers, name)
      c.mcp_servers = servers
    })
    return { ok: true, deleted: name }
  }

  async toggle(profileHome: string, name: string, enabledRaw: unknown): Promise<{ ok: true; name: string; enabled: boolean }> {
    if (!name) throw new HttpFailure(400, 'name is required')
    if (enabledRaw === undefined) throw new HttpFailure(400, 'enabled field is required')
    const enabled = Boolean(enabledRaw)
    // TAL-2932: a server only a plugin declares goes through the Agent's package writer; config.yaml entries stay here.
    if (!(name in dict((await this.deps.config.read(profileHome)).mcp_servers))) {
      await this.setPackage(profileHome, name, { enabled })
      return { ok: true, name, enabled }
    }
    await this.deps.config.update(profileHome, (c) => {
      const servers = dict(c.mcp_servers)
      if (!(name in servers)) throw new HttpFailure(404, `MCP server '${name}' not found`)
      if (!serverSummary(name, servers[name], null).can_toggle) throw new HttpFailure(400, `MCP server '${name}' has invalid config`)
      servers[name] = withEnabled(dict(servers[name]), enabled)
      c.mcp_servers = servers
    })
    return { ok: true, name, enabled }
  }

  private async updatePolicy(profileHome: string, name: string, body: Dict): Promise<{ ok: true; server: Dict }> {
    const parsed = McpCostPatchSchema.safeParse(body.cost_policy)
    if (!parsed.success || Object.keys(body).some((key) => !['cost_policy', 'config_revision'].includes(key))) throw new HttpFailure(400, 'Invalid cost policy patch')
    let summary: Dict = {}
    await this.deps.config.update(profileHome, async (config) => {
      const result = await this.policies(profileHome, config)
      const policy = result?.supported ? result.policies.find((p) => p.name === name) : null
      if (!policy) throw new HttpFailure(503, 'Declared MCP cost policy is unavailable')
      const current = this.policyView(policyRevisions(profileHome, config), policy)
      if (typeof body.config_revision !== 'string' || body.config_revision !== current.revision) throw new HttpFailure(409, 'MCP configuration changed; refresh before editing')
      if (!policy.can_edit) throw new HttpFailure(409, 'Package policy requires a native server override in config.yaml')
      const servers = dict(config.mcp_servers)
      const server = { ...dict(servers[name]) }
      for (const [key, value] of Object.entries(parsed.data)) {
        if (value === null) Reflect.deleteProperty(server, key)
        else server[key] = value
      }
      config.mcp_servers = { ...servers, [name]: server }
      const validated = await this.policies(profileHome, config)
      const updated = validated?.supported ? validated.policies.find((p) => p.name === name) : null
      if (!updated?.valid) throw new HttpFailure(400, 'Invalid declared cost policy')
      if (updated.package_revision !== policy.package_revision) throw new HttpFailure(409, 'MCP package policy changed; refresh before editing')
      summary = { ...serverSummary(name, server, null), cost_policy: this.policyView(policyRevisions(profileHome, config), updated) }
    })
    return { ok: true, server: summary }
  }

  /**
   * TAL-1510, TAL-2731: one boolean opt-in, the body's only field, sets its native `key`; opting out removes it (the
   * native default). Nothing else changes. `admit` refuses an opt-in the server cannot take; `extra` names the other
   * body fields it reads.
   */
  private async updateOptIn(profileHome: string, name: string, body: Dict, field: string, key: string, admit: (servers: Dict, server: Dict) => Promise<void> | void, extra: string[] = []): Promise<{ ok: true; server: Dict }> {
    const on = body[field]
    if (typeof on !== 'boolean' || Object.keys(body).some((k) => k !== field && !extra.includes(k))) throw new HttpFailure(400, `${field} must be the only field and a boolean`)
    await this.deps.config.update(profileHome, async (c) => {
      const servers = dict(c.mcp_servers)
      if (!(name in servers)) throw new HttpFailure(404, `MCP server '${name}' not found`)
      if (!serverSummary(name, servers[name], null).can_toggle) throw new HttpFailure(400, `MCP server '${name}' has invalid config`)
      const server = { ...dict(servers[name]) }
      if (on) {
        await admit(servers, server)
        server[key] = true
      } else Reflect.deleteProperty(server, key)
      c.mcp_servers = { ...servers, [name]: server }
    })
    const summary = (await this.inventory(profileHome)).summaries.get(name)
    if (!summary) throw new HttpFailure(404, `MCP server '${name}' not found`)
    return { ok: true, server: summary }
  }

  /** TAL-2932: `tools` (an include or exclude list, or null to clear) is the only field, written by the Agent's filter writer. */
  private async updateToolFilter(profileHome: string, name: string, body: Dict): Promise<{ ok: true; server: Dict }> {
    const parsed = McpToolsFilterSchema.strict().nullable().safeParse(body.tools)
    if (!parsed.success || Object.keys(body).length !== 1) throw new HttpFailure(400, 'tools must be the only field and an include or exclude list, or null')
    await this.setPackage(profileHome, name, { tools: parsed.data })
    const summary = (await this.inventory(profileHome)).summaries.get(name)
    if (!summary) throw new HttpFailure(404, `MCP server '${name}' not found`)
    return { ok: true, server: summary }
  }

  async update(profileHome: string, name: string, body: Dict): Promise<{ ok: true; server: Dict }> {
    if (!name) throw new HttpFailure(400, 'name is required')
    if ('cost_policy' in body) return this.updatePolicy(profileHome, name, body)
    if ('events' in body) return this.updateOptIn(profileHome, name, body, 'events', 'events', async (servers) => {
      if (!(await this.events(profileHome, servers))?.supported) throw new HttpFailure(409, 'The installed Agent does not support MCP events')
    })
    if ('parallel_calls' in body) return this.updateOptIn(profileHome, name, body, 'parallel_calls', 'supports_parallel_tool_calls', (_servers, server) => {
      if (!('url' in server)) throw new HttpFailure(409, 'Only a Streamable HTTP server runs tool calls in parallel')
      if (body.endpoint_revision !== endpointRevision(server)) throw new HttpFailure(409, 'MCP server endpoint changed; refresh before turning on parallel calls')
    }, ['endpoint_revision'])
    if ('tools' in body && !body.url && !body.command) return this.updateToolFilter(profileHome, name, body)
    let summary: Dict = {}
    await this.deps.config.update(profileHome, (c) => {
      const servers = dict(c.mcp_servers)
      const existing = dict(servers[name])
      const server: Dict = { ...existing }
      if (body.url) {
        for (const key of ['command', 'args', 'env', 'cwd', ...STDIO_LIFECYCLE_KEYS]) Reflect.deleteProperty(server, key)
        if (isDict(server.lifecycle)) {
          const lifecycle = { ...server.lifecycle }
          for (const key of STDIO_LIFECYCLE_KEYS) Reflect.deleteProperty(lifecycle, key)
          if (Object.keys(lifecycle).length) server.lifecycle = lifecycle
          else Reflect.deleteProperty(server, 'lifecycle')
        }
        server.url = unredacted(str(body.url).trim(), existing.url, [existing.url])
      } else if (body.command) {
        for (const key of ['url', 'headers', 'auth', 'oauth', 'ssl_verify', 'client_cert', 'client_key', 'skip_preflight', 'transport', 'identity_header', 'strict_redirect_headers']) Reflect.deleteProperty(server, key)
        server.command = str(body.command).trim()
        const storedArgs = Array.isArray(existing.args) ? existing.args : []
        if (body.args) server.args = (Array.isArray(body.args) ? body.args : [body.args]).map((arg, i) => unredacted(arg, storedArgs[i], storedArgs))
      } else throw new HttpFailure(400, 'url or command is required')
      // TAL-2207: credentials stay with the endpoint they were saved for; a new one gets only what the body sends.
      const moved = endpointOf(existing) !== endpointOf(server)
      if (moved) for (const key of MCP_ENDPOINT_BOUND_KEYS) Reflect.deleteProperty(server, key)
      const kept = moved ? {} : existing
      if (body.url && body.headers) server.headers = stripMasked(body.headers, kept.headers ?? {})
      if (!body.url && body.env) server.env = stripMasked(body.env, kept.env ?? {})
      for (const key of new Set(['headers', 'args', 'env', 'timeout', ...MCP_HOST_BOUND_KEYS])) {
        if (body[key] === null) Reflect.deleteProperty(server, key)
      }
      if (body.timeout !== undefined && body.timeout !== null) {
        const t = Number.parseInt(str(body.timeout), 10)
        if (Number.isFinite(t)) server.timeout = t
      }
      servers[name] = server
      c.mcp_servers = servers
      summary = serverSummary(name, server, null)
    })
    return { ok: true, server: summary }
  }
}
