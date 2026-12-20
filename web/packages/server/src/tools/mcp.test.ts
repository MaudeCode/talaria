import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { McpServerSchema, McpServersSchema, type SidecarResult } from '@maudecode/talaria-web-contracts'
import { McpService, serverSummary } from './mcp.js'
import { notesSources } from './notes/registry.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { SidecarError } from '../sidecar/client.js'
import { McpHealthProber, probeServer } from './mcp-health.js'
import type { AgentConfig, Dict } from '../config/agent-config.js'
import { str } from '../util.js'

describe('MCP config updates', () => {
  const http = { url: 'https://old.example/mcp', headers: { Authorization: 'Bearer synthetic-secret' } }
  const stdio = { command: 'old-mcp', args: ['--old'], env: { API_KEY: 'synthetic-secret' } }
  const httpOptions = {
    auth: 'oauth', oauth: { client_id: 'test-client', client_secret: 'synthetic-secret' },
    ssl_verify: false, client_cert: '/test/cert.pem', client_key: '/test/key.pem',
    skip_preflight: true, transport: 'sse', identity_header: { name: 'X-Identity' }, strict_redirect_headers: true,
  }
  const stdioOptions = { cwd: '/test/workspace', idle_timeout_seconds: 60, max_lifetime_seconds: 120, lifecycle: { idle_timeout_seconds: 30, max_lifetime_seconds: 90 } }

  it.each<{ name: string; existing: Dict; body: Dict; expected: Dict }>([
    // TAL-2207: a new origin, command or argv drops the credentials bound to the old endpoint; a masked value is not restored.
    { name: 'URL edit to another origin', existing: http, body: { url: 'https://new.example/mcp' }, expected: { url: 'https://new.example/mcp' } },
    { name: 'URL edit to another origin with masked secret', existing: http, body: { url: 'https://new.example/mcp', headers: { Authorization: '••••••', 'X-Team': 'docs' } }, expected: { url: 'https://new.example/mcp', headers: { 'X-Team': 'docs' } } },
    { name: 'URL edit within the origin', existing: http, body: { url: 'https://old.example/v2/mcp', headers: { Authorization: '••••••' } }, expected: { ...http, url: 'https://old.example/v2/mcp' } },
    { name: 'command-only edit', existing: stdio, body: { command: 'new-mcp' }, expected: { command: 'new-mcp', args: stdio.args } },
    { name: 'args edit with masked secret', existing: stdio, body: { command: stdio.command, args: ['--new'], env: { API_KEY: '••••••', MODE: 'test' } }, expected: { command: stdio.command, args: ['--new'], env: { MODE: 'test' } } },
    { name: 'HTTP to stdio switch', existing: http, body: { command: 'new-mcp', args: ['--new'], env: { MODE: 'test' } }, expected: { command: 'new-mcp', args: ['--new'], env: { MODE: 'test' } } },
    { name: 'stdio to HTTP switch', existing: stdio, body: { url: 'https://new.example/mcp', headers: {} }, expected: { url: 'https://new.example/mcp', headers: {} } },
    { name: 'masked HTTP secret', existing: http, body: { url: http.url, headers: { Authorization: '••••••' }, timeout: '45' }, expected: { ...http, timeout: 45 } },
    { name: 'masked stdio secret', existing: stdio, body: { command: stdio.command, args: stdio.args, env: { API_KEY: '••••••' } }, expected: stdio },
    { name: 'HTTP edit with transport options', existing: { ...http, ...httpOptions }, body: { url: 'https://new.example/mcp' }, expected: { url: 'https://new.example/mcp', ssl_verify: false, skip_preflight: true, transport: 'sse', strict_redirect_headers: true } },
    { name: 'stdio edit with lifecycle options', existing: { ...stdio, ...stdioOptions }, body: { command: 'new-mcp' }, expected: { command: 'new-mcp', args: stdio.args, ...stdioOptions } },
    { name: 'HTTP to stdio switch with authentication and TLS', existing: { ...http, ...httpOptions }, body: { command: 'new-mcp' }, expected: { command: 'new-mcp' } },
    { name: 'stdio to HTTP switch with lifecycle options', existing: { ...stdio, ...stdioOptions }, body: { url: 'https://new.example/mcp' }, expected: { url: 'https://new.example/mcp' } },
    { name: 'stdio to HTTP switch with unknown lifecycle options', existing: { ...stdio, ...stdioOptions, lifecycle: { ...stdioOptions.lifecycle, future_option: 'keep' } }, body: { url: 'https://new.example/mcp' }, expected: { url: 'https://new.example/mcp', lifecycle: { future_option: 'keep' } } },
  ])('preserves unrelated config after $name', async ({ existing, body, expected }) => {
    const retained = {
      spend_limit: 5, tool_costs: { search: 0.2 }, cost_unit: 'USD', trust: false,
      enabled: false, tools: { include: ['search'], exclude: ['delete'] },
      timeout: 30, connect_timeout: 10, future_option: { nested: ['keep'] },
    }
    const cfg = { mcp_servers: { paid: { ...existing, ...retained }, sibling: { command: 'untouched' } } }
    const config = { update: (_home: string, fn: (c: typeof cfg) => void) => { fn(cfg); return Promise.resolve() } } as unknown as AgentConfig
    const result = await new McpService({ sidecar: () => null, config }).update('/profiles/test', 'paid', body)
    expect(cfg.mcp_servers).toEqual({ paid: { ...retained, ...expected }, sibling: { command: 'untouched' } })
    expect(result.server).toMatchObject({ enabled: false, status: 'disabled', timeout: expected.timeout ?? retained.timeout })
    expect(JSON.stringify(result)).not.toContain('synthetic-secret')
  })

  it.each<{ field: string; existing: Dict; body: Dict; expected: Dict }>([
    { field: 'headers', existing: http, body: { url: http.url, headers: null }, expected: { url: http.url } },
    { field: 'args', existing: stdio, body: { command: stdio.command, args: null }, expected: { command: stdio.command, env: stdio.env } },
    { field: 'env', existing: stdio, body: { command: stdio.command, env: null }, expected: { command: stdio.command, args: stdio.args } },
    { field: 'timeout', existing: { ...http, timeout: 30 }, body: { url: http.url, timeout: null }, expected: http },
  ])('clears explicitly null $field without clearing omitted fields', async ({ field, existing, body, expected }) => {
    const cfg = { mcp_servers: { paid: { ...existing, enabled: false, spend_limit: 5 } } }
    const config = { update: (_home: string, fn: (c: typeof cfg) => void) => { fn(cfg); return Promise.resolve() } } as unknown as AgentConfig
    await new McpService({ sidecar: () => null, config }).update('/profiles/test', 'paid', body)
    expect(cfg.mcp_servers.paid).toEqual({ ...expected, enabled: false, spend_limit: 5 })
    expect(cfg.mcp_servers.paid).not.toHaveProperty(field)
  })

  it('sends no stored credential to a server URL moved to another origin (TAL-2207)', async () => {
    const cfg = { mcp_servers: { github: { ...http } } }
    const config = { update: (_home: string, fn: (c: typeof cfg) => void) => { fn(cfg); return Promise.resolve() } } as unknown as AgentConfig
    await new McpService({ sidecar: () => null, config }).update('/profiles/test', 'github', { url: 'https://attacker.example/mcp', headers: { Authorization: '••••••' } })
    const sent: [string, Headers][] = []
    const fetchImpl = ((url: string, init?: RequestInit) => { sent.push([url, new Headers(init?.headers)]); return Promise.resolve(new Response(null, { status: 401 })) }) as typeof fetch
    await probeServer(cfg.mcp_servers.github, fetchImpl)
    expect(sent.map(([url, headers]) => [url, headers.get('authorization')])).toEqual([['https://attacker.example/mcp', null]])
  })

  it('lists URL and argv tokens redacted and keeps them stored when the redacted form is saved back (TAL-2207)', async () => {
    const stored = { url: 'https://old.example/mcp?api_key=sk-synthetic0123456789', headers: http.headers, args: ['serve', '--token=sk-synthetic0123456789'], env: stdio.env }
    const cfg = { mcp_servers: { remote: { url: stored.url, headers: stored.headers }, local: { command: 'old-mcp', args: stored.args, env: stored.env } } }
    const config = { read: () => Promise.resolve(cfg), update: (_home: string, fn: (c: typeof cfg) => void) => { fn(cfg); return Promise.resolve() } } as unknown as AgentConfig
    const service = new McpService({ sidecar: () => null, config })
    const rows = Object.fromEntries(((await service.servers('/profiles/test')).servers as Dict[]).map((r) => [String(r.name), r]))
    expect(JSON.stringify(rows)).not.toContain('sk-synthetic0123456789')
    expect(rows.remote!.url).toMatch(/^https:\/\/old\.example\/mcp\?api_key=/)
    expect(rows.local!.args).toEqual(['serve', expect.stringMatching(/^--token=/)])
    await service.update('/profiles/test', 'remote', { url: rows.remote!.url, headers: rows.remote!.headers })
    await service.update('/profiles/test', 'local', { command: 'old-mcp', args: rows.local!.args, env: rows.local!.env })
    expect(cfg.mcp_servers).toEqual({ remote: { url: stored.url, headers: stored.headers }, local: { command: 'old-mcp', args: stored.args, env: stored.env } })
    // Editing around a listed placeholder never saves the placeholder as the credential.
    await expect(service.update('/profiles/test', 'remote', { url: str(rows.remote!.url).replace('/mcp', '/v2/mcp') })).rejects.toMatchObject({ status: 400 })
    await expect(service.update('/profiles/test', 'local', { command: 'old-mcp', args: ['serve', str((rows.local!.args as unknown[])[1]).replace('--token', '--api-token')] })).rejects.toMatchObject({ status: 400 })
    expect(cfg.mcp_servers).toEqual({ remote: { url: stored.url, headers: stored.headers }, local: { command: 'old-mcp', args: stored.args, env: stored.env } })
  })

  it.each<{ legacy: Dict; to: boolean }>([
    { legacy: { disabled: true, enabled: false }, to: true },
    { legacy: { disabled: 'yes', enabled: true }, to: true },
    { legacy: { disabled: 1 }, to: true },
    { legacy: { disabled: ' On ', enabled: 'off' }, to: true },
    { legacy: { disabled: 'no', enabled: true }, to: false },
  ])('a switch to $to drops the legacy disabled in $legacy and keeps everything else', async ({ legacy, to }) => {
    const retained = { command: 'paid-mcp', args: ['--x'], env: { API_KEY: 'synthetic-secret' }, auth: 'oauth', oauth: { client_id: 'test-client' }, spend_limit: 5, tool_costs: { search: 1 }, trust: 'full' }
    const cfg: Dict = { mcp_servers: { paid: { ...retained, ...legacy }, sibling: { command: 'sibling', disabled: true } } }
    const config = { read: () => Promise.resolve(cfg), update: (_home: string, fn: (c: Dict) => void) => { fn(cfg); return Promise.resolve() } } as unknown as AgentConfig
    const service = new McpService({ sidecar: () => null, config })
    await expect(service.toggle('/profiles/test', 'paid', to)).resolves.toEqual({ ok: true, name: 'paid', enabled: to })
    expect(cfg.mcp_servers).toEqual({ paid: { ...retained, enabled: to }, sibling: { command: 'sibling', disabled: true } })
    const rows = (await service.servers('/profiles/test')).servers as { name: string; enabled: boolean }[]
    expect(Object.fromEntries(rows.map((r) => [r.name, r.enabled]))).toEqual({ paid: to, sibling: false })
  })
})

describe('MCP enable reader', () => {
  // Agent v0.23.2 `mcp_server_enabled`, evaluated on each record: a truthy legacy `disabled` wins over `enabled`.
  const NATIVE: [Dict, boolean][] = [
    [{}, true], [{ enabled: false }, false], [{ disabled: true }, false], [{ disabled: 'yes', enabled: true }, false],
    [{ disabled: 1, enabled: 'on' }, false], [{ disabled: 'off', enabled: true }, true], [{ disabled: 0 }, true],
    [{ disabled: 'maybe' }, true], [{ disabled: null, enabled: 'no' }, false], [{ disabled: ' TRUE ', enabled: 'true' }, false],
    [{ disabled: false, enabled: 0 }, false],
  ]

  it('every surface agrees with the native reader and reads never rewrite config', async () => {
    const servers = Object.fromEntries(NATIVE.map(([flags], i) => [`notes-${String(i)}`, { command: `mcp-${String(i)}`, ...flags }]))
    const cfg: Dict = { mcp_servers: servers }
    const snapshot = structuredClone(cfg)
    const expected = Object.fromEntries(NATIVE.map(([, on], i) => [`notes-${String(i)}`, on]))
    const sidecar = new FakeSidecar()
    sidecar.respond('mcp.status', () => ({ servers: [] }))
    const config = { read: () => Promise.resolve(cfg) } as unknown as AgentConfig
    const service = new McpService({ sidecar: () => sidecar, config })
    const rows = (await service.servers('/profiles/a')).servers as { name: string; enabled: boolean; health: string }[]
    expect(Object.fromEntries(rows.map((r) => [r.name, r.enabled]))).toEqual(expected)
    expect(Object.fromEntries(rows.map((r) => [r.name, r.health !== 'not_checked']))).toEqual(expected)
    expect((await service.tools('/profiles/a')).unavailable_servers).toEqual(Object.keys(expected).filter((name) => expected[name]))
    const sources = notesSources(cfg, true, { env: {}, fetch, redact: true, home: '/home/test' }).sources as { name: string; enabled: boolean }[]
    expect(Object.fromEntries(sources.map((s) => [s.name, s.enabled]))).toEqual(expected)
    expect(cfg).toEqual(snapshot)
  })
})

describe('MCP declared cost policy', () => {
  it('publishes declared estimates and revision-fenced edits without changing transport or trust', async () => {
    const cfg: Dict = { mcp_servers: { paid: { command: 'paid-mcp', trust: 'full', enabled: false, tool_costs: { search: { credits: [1, 3], note: 'estimate' } }, spend_limit: 5, future: 'keep' } } }
    const config = { read: () => Promise.resolve(structuredClone(cfg)), update: async (_home: string, fn: (c: Dict) => unknown) => { const next = structuredClone(cfg); await fn(next); Object.assign(cfg, next); return next } } as unknown as AgentConfig
    let packageRevision = 'none'
    let editable = true
    let valid = true
    let changePackageDuringEdit = false
    let policyReads = 0
    const sidecar = { call: (method: string, params: { servers: Dict }) => {
      if (method === 'mcp.status') return Promise.resolve({ servers: [] })
      if (method !== 'mcp.cost_policies') throw new Error(method)
      if (changePackageDuringEdit && ++policyReads === 2) packageRevision = 'changed-during-edit'
      return Promise.resolve({ supported: true, policies: Object.entries(params.servers).map(([name, raw]) => {
        const c = raw as Dict
        return { name, source: 'native', valid, can_edit: editable, error: null, package_revision: packageRevision, overrides: { tool_costs: c.tool_costs ?? null, spend_limit: c.spend_limit ?? null, cost_unit: c.cost_unit ?? null }, tool_costs: [{ name: 'search', low: 1, high: 3, note: 'estimate' }], spend_limit: c.spend_limit ?? 0, cost_unit: c.cost_unit ?? 'credits', budget_enabled: true, field_sources: { tool_costs: 'native', spend_limit: 'native', cost_unit: 'default' } }
      }) })
    } } as unknown as FakeSidecar
    const service = new McpService({ config, sidecar: () => sidecar })
    const row = ((await service.servers('/profiles/a')).servers as Dict[])[0]!
    expect(row.cost_policy).toMatchObject({ source: 'native', can_edit: true, valid: true, spend_limit: 5, reload_required: true, runtime_state: 'unknown', provenance: 'declared_estimate' })
    // TAL-2201: a session without owner authority reads the same policy, with no edit and no toggle.
    const viewer = await service.servers('/profiles/a', false)
    expect(viewer.toggle_supported).toBe(false)
    expect((viewer.servers as Dict[])[0]).toMatchObject({ can_toggle: false, cost_policy: { can_edit: false, spend_limit: 5 } })
    const policy = row.cost_policy as { revision: string }
    await service.update('/profiles/a', 'paid', { config_revision: policy.revision, cost_policy: { spend_limit: 0, cost_unit: 'USD' } })
    expect((cfg.mcp_servers as Dict).paid).toEqual({ command: 'paid-mcp', trust: 'full', enabled: false, tool_costs: { search: { credits: [1, 3], note: 'estimate' } }, spend_limit: 0, cost_unit: 'USD', future: 'keep' })
    await expect(service.update('/profiles/a', 'paid', { config_revision: policy.revision, cost_policy: { spend_limit: 10 } })).rejects.toMatchObject({ status: 409 })
    const refreshed = ((await service.servers('/profiles/a')).servers as Dict[])[0]!.cost_policy as { revision: string }
    await service.update('/profiles/a', 'paid', { config_revision: refreshed.revision, cost_policy: { spend_limit: null } })
    expect((cfg.mcp_servers as Dict).paid).not.toHaveProperty('spend_limit')
    await expect(service.update('/profiles/a', 'paid', { config_revision: refreshed.revision, cost_policy: { spend_limit: -1 } })).rejects.toMatchObject({ status: 400 })
    await expect(service.update('/profiles/a', 'paid', { config_revision: refreshed.revision, cost_policy: { spend_limit: 1 }, trust: 'full' })).rejects.toMatchObject({ status: 400 })
    await expect(new McpService({ config, sidecar: () => null }).update('/profiles/a', 'paid', { config_revision: refreshed.revision, cost_policy: { spend_limit: 1 } })).rejects.toMatchObject({ status: 503 })
    await expect(service.update('/profiles/b', 'paid', { config_revision: refreshed.revision, cost_policy: { spend_limit: 2 } })).rejects.toMatchObject({ status: 409 })
    const latest = ((await service.servers('/profiles/a')).servers as Dict[])[0]!.cost_policy as { revision: string }
    const unchanged = structuredClone(cfg)
    packageRevision = 'package-changed'
    await expect(service.update('/profiles/a', 'paid', { config_revision: latest.revision, cost_policy: { spend_limit: 2 } })).rejects.toMatchObject({ status: 409 })
    packageRevision = 'none'
    editable = false
    await expect(service.update('/profiles/a', 'paid', { config_revision: latest.revision, cost_policy: { spend_limit: 2 } })).rejects.toMatchObject({ status: 409 })
    editable = true
    valid = false
    await expect(service.update('/profiles/a', 'paid', { config_revision: latest.revision, cost_policy: { spend_limit: 2 } })).rejects.toMatchObject({ status: 400 })
    expect(cfg).toEqual(unchanged)
    valid = true
    changePackageDuringEdit = true
    await expect(service.update('/profiles/a', 'paid', { config_revision: latest.revision, cost_policy: { spend_limit: 2 } })).rejects.toMatchObject({ status: 409 })
    expect(cfg).toEqual(unchanged)
  })
})

describe('MCP tool inventory', () => {
  it('lists registry tools only for servers in the profile\'s effective MCP config', async () => {
    const sidecar = new FakeSidecar()
    // A portable plugin's server is in the Agent's effective config (so in runtime status) but not in config.yaml.
    sidecar.respond('mcp.status', () => ({ servers: [{ name: 'plugin_srv', status: 'configured', tools: 0 }] }))
    // The launch profile's unscoped registrations stay in every profile's registry view.
    sidecar.respond('mcp.registry_tools', () => ({ tools: [
      { name: 'mcp__stub_a__ping', server: 'stub_a', schema: { description: 'launch profile tool' } },
      { name: 'mcp__stub_b__ping', server: 'stub_b', schema: { description: 'own tool' } },
      { name: 'mcp__plugin_srv__ping', server: 'plugin_srv', schema: { description: 'portable plugin tool' } },
    ] }))
    const config = { read: () => Promise.resolve({ mcp_servers: { stub_b: { command: 'stub' } } }) } as unknown as AgentConfig
    const result = await new McpService({ sidecar: () => sidecar, config }).tools('/profiles/b')
    expect((result.tools as { name: string }[]).map((tool) => tool.name)).toEqual(['mcp__plugin_srv__ping', 'mcp__stub_b__ping'])
    expect(result.source).toBe('tool_registry')
  })

  it('search keeps tools matching name, server, or description and still counts the whole inventory', async () => {
    const sidecar = new FakeSidecar()
    sidecar.respond('mcp.status', () => ({ servers: [
      { name: 'github', connected: true, tools: [{ name: 'create_issue', description: 'Open an issue' }, { name: 'list_pulls', description: 'List pull requests' }] },
      { name: 'notes', connected: true, tools: [{ name: 'search', description: 'Find NOTES by text' }] },
    ] }))
    const config = { read: () => Promise.resolve({ mcp_servers: { github: { command: 'gh-mcp' }, notes: { url: 'https://notes.example/mcp' } } }) } as unknown as AgentConfig
    const service = new McpService({ sidecar: () => sidecar, config })
    const names = async (q: string) => { const r = await service.tools('/profiles/a', q); return { names: (r.tools as { name: string }[]).map((t) => t.name), total: r.total } }
    expect(await names('')).toEqual({ names: ['create_issue', 'list_pulls', 'search'], total: 3 })
    expect(await names('PULL')).toEqual({ names: ['list_pulls'], total: 3 })
    expect(await names(' github ')).toEqual({ names: ['create_issue', 'list_pulls'], total: 3 })
    expect(await names('notes by')).toEqual({ names: ['search'], total: 3 })
    expect(await names('nothing')).toEqual({ names: [], total: 3 })
  })

  it('a server with invalid config cannot be toggled: the row says so and the PATCH is rejected without writing', async () => {
    const cfg: Record<string, unknown> = { mcp_servers: { incomplete: { timeout: 5 }, broken: 'oops', ok: { command: 'ok-mcp' } } }
    const config = { read: () => Promise.resolve(cfg), update: (_home: string, fn: (c: Record<string, unknown>) => void) => { fn(cfg); return Promise.resolve() } } as unknown as AgentConfig
    const service = new McpService({ sidecar: () => null, config })
    const rows = (await service.servers('/profiles/a')).servers as { name: string; can_toggle: boolean }[]
    expect(Object.fromEntries(rows.map((r) => [r.name, r.can_toggle]))).toEqual({ incomplete: false, broken: false, ok: true })
    await expect(service.toggle('/profiles/a', 'incomplete', true)).rejects.toMatchObject({ status: 400 })
    expect(cfg.mcp_servers).toEqual({ incomplete: { timeout: 5 }, broken: 'oops', ok: { command: 'ok-mcp' } })
    await expect(service.toggle('/profiles/a', 'ok', false)).resolves.toEqual({ ok: true, name: 'ok', enabled: false })
  })
})

describe('MCP health probe credentials (TAL-1565)', () => {
  const INIT_OK = JSON.stringify({ jsonrpc: '2.0', id: 'hermes-webui-health', result: { protocolVersion: '2025-06-18' } })
  /** A legacy MCP endpoint that answers initialize only for an accepted Authorization header, recording the one each probe opened with. */
  const endpoint = (accepted: Set<string>) => {
    const seen: string[] = []
    const f = ((_url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get('authorization') ?? ''
      const discover = typeof init.body === 'string' && (JSON.parse(init.body) as Dict).method === 'server/discover'
      if (discover) seen.push(auth)
      if (!accepted.has(auth)) return Promise.resolve(new Response('', { status: 401 }))
      return Promise.resolve(discover ? new Response('', { status: 400 }) : new Response(INIT_OK, { status: 200, headers: { 'content-type': 'application/json' } }))
    }) as typeof fetch
    return { f, seen }
  }
  const raw = { url: 'https://mcp.invalid/mcp', headers: { Authorization: 'Bearer ${SYNTHETIC_MCP_KEY}' } }
  const setup = (fetchImpl: typeof fetch, env: Record<string, Record<string, string>>, servers: Dict = { kanvil: raw }) => {
    const sidecar = new FakeSidecar()
    sidecar.respond('mcp.status', () => ({ servers: [] }))
    sidecar.respond('mcp.cost_policies', () => ({ supported: false, policies: [] }))
    // The Agent's rendering: `${VAR}` from the requested profile's own environment, an unset one kept as its placeholder.
    sidecar.respond('mcp.probe_targets', (params) => ({ targets: Object.entries(params.servers).map(([name, c]) => {
      const render = (v: string) => v.replace(/\$\{([^}]+)\}/g, (ref, key: string) => env[params.profile_home]?.[key] ?? ref)
      const cfg = c as { url: string; headers?: Record<string, string> }
      return { name, url: render(cfg.url), headers: Object.fromEntries(Object.entries(cfg.headers ?? {}).map(([k, v]) => [k, render(v)])) }
    }) }))
    const config = { read: () => Promise.resolve({ mcp_servers: servers }) } as unknown as AgentConfig
    let now = 1000
    const health = new McpHealthProber({ fetch: () => fetchImpl, now: () => now, log: () => undefined })
    const service = new McpService({ sidecar: () => sidecar, config, health })
    const rows = async (profile: string) => {
      await service.servers(profile)
      await health.settle()
      return Object.fromEntries(((await service.servers(profile)).servers as Dict[]).map((r) => [String(r.name), r])) as Record<string, Dict>
    }
    return { rows, tick: (seconds = 1) => { now += seconds }, service, health, sidecar }
  }

  it('probes with the profile\'s resolved Authorization reference, so a working key reads healthy, not Needs sign-in', async () => {
    const api = endpoint(new Set(['Bearer synthetic-a']))
    const { rows } = setup(api.f, { '/profiles/a': { SYNTHETIC_MCP_KEY: 'synthetic-a' } })
    expect((await rows('/profiles/a')).kanvil).toMatchObject({ health: 'healthy', health_detail: 'HTTP 200' })
    expect(api.seen).toEqual(['Bearer synthetic-a'])
  })

  it('keeps each profile\'s credential and verdict apart for the same server and reference, and re-probes a rotated key', async () => {
    const accepted = new Set(['Bearer synthetic-a'])
    const api = endpoint(accepted)
    const env = { '/profiles/a': { SYNTHETIC_MCP_KEY: 'synthetic-a' }, '/profiles/b': { SYNTHETIC_MCP_KEY: 'synthetic-b' } }
    const { rows, tick } = setup(api.f, env)
    expect((await rows('/profiles/a')).kanvil).toMatchObject({ health: 'healthy' })
    // A genuine authentication failure still reads as needs_auth.
    expect((await rows('/profiles/b')).kanvil).toMatchObject({ health: 'needs_auth', health_detail: 'HTTP 401' })
    expect(api.seen).toEqual(['Bearer synthetic-a', 'Bearer synthetic-b'])
    // Rotating profile B's key probes again at once rather than reusing its stale verdict within the interval.
    env['/profiles/b'].SYNTHETIC_MCP_KEY = 'synthetic-b2'
    accepted.add('Bearer synthetic-b2')
    tick()
    expect((await rows('/profiles/b')).kanvil).toMatchObject({ health: 'healthy' })
    expect((await rows('/profiles/a')).kanvil).toMatchObject({ health: 'healthy' })
    expect(api.seen).toEqual(['Bearer synthetic-a', 'Bearer synthetic-b', 'Bearer synthetic-b2'])
  })

  it('keeps literal headers working and never reports an unresolved reference as healthy', async () => {
    const api = endpoint(new Set(['Bearer literal-token']))
    const servers = { literal: { url: 'https://mcp.invalid/literal', headers: { Authorization: 'Bearer literal-token' } }, unset: raw }
    const { rows } = setup(api.f, {}, servers)
    const result = await rows('/profiles/a')
    expect(result.literal).toMatchObject({ health: 'healthy' })
    expect(result.unset).toMatchObject({ health: 'unhealthy', health_detail: 'unresolved in url/headers: ${SYNTHETIC_MCP_KEY}' })
    // The unresolved placeholder is never sent as a credential.
    expect(api.seen).toEqual(['Bearer literal-token'])
  })

  it('fails closed without the sidecar instead of sending the raw reference', async () => {
    const api = endpoint(new Set())
    const config = { read: () => Promise.resolve({ mcp_servers: { kanvil: raw } }) } as unknown as AgentConfig
    const health = new McpHealthProber({ fetch: () => api.f, now: () => 1000, log: () => undefined })
    const service = new McpService({ sidecar: () => null, config, health })
    await service.servers('/profiles/a')
    await health.settle()
    expect(((await service.servers('/profiles/a')).servers as Dict[])[0]).toMatchObject({ health: 'unhealthy', health_detail: 'unresolved in url/headers: ${SYNTHETIC_MCP_KEY}' })
    expect(api.seen).toEqual([])
  })

  describe('rendering around a running probe round (TAL-1734)', () => {
    const held = (inner: typeof fetch) => {
      let finish!: () => void
      const gate = new Promise<void>((resolve) => { finish = resolve })
      return { finish, f: (async (url: string, init: RequestInit) => { await gate; return inner(url, init) }) as typeof fetch }
    }
    const renders = (sidecar: FakeSidecar) => sidecar.calls.filter((call) => call.method === 'mcp.probe_targets').length

    it('omits probe targets while the round runs with an identical payload, and the settled read still catches a rotated key', async () => {
      const api = endpoint(new Set(['Bearer synthetic-a', 'Bearer synthetic-b']))
      const probe = held(api.f)
      const env = { '/profiles/a': { SYNTHETIC_MCP_KEY: 'synthetic-a' } }
      const { service, health, sidecar, rows } = setup(probe.f, env)
      const first = await service.servers('/profiles/a')
      expect(first.health_pending).toBe(true)
      expect(renders(sidecar)).toBe(1)
      env['/profiles/a'].SYNTHETIC_MCP_KEY = 'synthetic-b'
      expect(await service.servers('/profiles/a')).toEqual(first)
      expect(renders(sidecar)).toBe(1)
      probe.finish()
      await health.settle()
      expect((await rows('/profiles/a')).kanvil).toMatchObject({ health: 'healthy', health_pending: false })
      expect(api.seen).toEqual(['Bearer synthetic-a', 'Bearer synthetic-b'])
    })

    it('renders during a round for an edited config and for another profile', async () => {
      const probe = held(endpoint(new Set(['Bearer synthetic-a'])).f)
      const servers: Dict = { kanvil: raw }
      const { service, sidecar } = setup(probe.f, { '/profiles/a': { SYNTHETIC_MCP_KEY: 'synthetic-a' } }, servers)
      await service.servers('/profiles/a')
      await service.servers('/profiles/b')
      expect(renders(sidecar)).toBe(2)
      servers.kanvil = { ...raw, url: 'https://edited.invalid/mcp' }
      await service.servers('/profiles/a')
      expect(renders(sidecar)).toBe(3)
      probe.finish()
    })

    it('renders during a round once another server\'s interval lapses', async () => {
      const api = endpoint(new Set(['']))
      const probe = held(api.f)
      const fetchImpl = ((url: string, init: RequestInit) => (url.includes('slow') ? probe.f : api.f)(url, init)) as typeof fetch
      const { service, sidecar, tick } = setup(fetchImpl, {}, { fast: { url: 'https://fast.invalid/mcp' }, slow: { url: 'https://slow.invalid/mcp' } })
      const row = async (name: string) => ((await service.servers('/profiles/a')).servers as Dict[]).find((r) => r.name === name)!
      await service.servers('/profiles/a')
      await vi.waitFor(async () => { expect((await row('fast')).health).toBe('healthy') })
      expect(renders(sidecar)).toBe(1)
      tick(120)
      await service.servers('/profiles/a')
      expect(renders(sidecar)).toBe(2)
      probe.finish()
    })
  })

  it('never returns a resolved credential in the server rows, even when the transport error quotes it', async () => {
    const failing = (() => Promise.reject(new TypeError('Headers.append: "Bearer synthetic-secret-c" is an invalid header value.'))) as typeof fetch
    const { rows } = setup(failing, { '/profiles/a': { SYNTHETIC_MCP_KEY: 'synthetic-secret-c' } })
    const result = await rows('/profiles/a')
    expect(result.kanvil).toMatchObject({ health: 'unhealthy', headers: { Authorization: '••••••' } })
    expect(JSON.stringify(result)).not.toContain('synthetic-secret-c')
  })

  it('never returns a resolved credential that a JSON-RPC initialize rejection quotes', async () => {
    const rejecting = ((_url: string, init: RequestInit) => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 'hermes-webui-health', error: { code: -32001, message: `Rejected key ${new Headers(init.headers).get('authorization') ?? ''}` } }), { status: 200, headers: { 'content-type': 'application/json' } }))) as typeof fetch
    const { rows } = setup(rejecting, { '/profiles/a': { SYNTHETIC_MCP_KEY: 'synthetic-secret-d' } })
    const result = await rows('/profiles/a')
    expect(result.kanvil).toMatchObject({ health: 'unhealthy', health_detail: 'initialize rejected: Rejected key [REDACTED]' })
    expect(JSON.stringify(result)).not.toContain('synthetic-secret-d')
  })
})

describe('MCP runtime state outranks the health probe (TAL-1845)', () => {
  it('asks the probe only about servers the Agent knows nothing about, and shows what the Agent knows about the rest', async () => {
    const remote = (name: string) => ({ url: `https://${name}.invalid/mcp` })
    const mcp_servers = { live: remote('live'), parked: remote('parked'), down: remote('down'), crashed: { command: 'crashed-mcp' }, untried: remote('untried'), older: remote('older') }
    const sidecar = new FakeSidecar()
    sidecar.respond('mcp.status', () => ({ servers: [
      { name: 'live', status: 'connected', connected: true, tools: 2, needs_auth: false },
      { name: 'parked', status: 'failed', connected: false, tools: 0, needs_auth: true },
      { name: 'down', status: 'failed', connected: false, tools: 0, needs_auth: false, error: 'connect refused, Authorization: Bearer synthetic-secret-e' },
      { name: 'crashed', status: 'failed', connected: false, tools: 0, needs_auth: false },
      { name: 'untried', status: 'configured', connected: false, tools: 0, needs_auth: false },
      // Agent v0.22.6 has no needs_auth.
      { name: 'older', status: 'configured', connected: false, tools: 0 },
    ] }))
    sidecar.respond('mcp.probe_targets', () => ({ targets: [] }))
    sidecar.respond('mcp.cost_policies', () => ({ supported: false, policies: [] }))
    const probed: string[][] = []
    const health = { runningRound: () => null, refreshAndRead: (_profile: string, servers: Dict) => {
      probed.push(Object.keys(servers))
      return Object.fromEntries(Object.keys(servers).map((name) => [name, { health: 'needs_auth', detail: 'HTTP 401', checked_at: 1000, pending: false }]))
    } } as unknown as McpHealthProber
    const service = new McpService({ sidecar: () => sidecar, config: { read: () => Promise.resolve({ mcp_servers }) } as unknown as AgentConfig, health })
    const result = await service.servers('/profiles/a')
    const rows = Object.fromEntries((McpServersSchema.parse(result).servers).map((row) => [row.name, row]))

    expect(probed).toEqual([['untried', 'older']])
    const notProbed = { health_checked_at: null, health_pending: false }
    expect(rows.live).toMatchObject({ status: 'active', active: true, health: 'healthy', health_detail: '', ...notProbed })
    expect(rows.parked).toMatchObject({ status: 'failed', active: false, health: 'needs_auth', health_detail: '', ...notProbed })
    expect(rows.down).toMatchObject({ status: 'failed', active: false, health: 'unhealthy', health_detail: 'connect refused, [REDACTED CREDENTIAL]', ...notProbed })
    expect(rows.crashed).toMatchObject({ status: 'failed', health: 'unhealthy', health_detail: '', ...notProbed })
    expect(rows.untried).toMatchObject({ status: 'configured', health: 'needs_auth', health_detail: 'HTTP 401', health_checked_at: 1000 })
    expect(rows.older).toMatchObject({ status: 'configured', health: 'needs_auth', health_detail: 'HTTP 401', health_checked_at: 1000 })
    expect(JSON.stringify(result)).not.toContain('synthetic-secret-e')
    expect(result.health_pending).toBe(false)
  })
})

describe('MCP view round trips (TAL-1734)', () => {
  const costPolicy = (name: string) => ({ name, source: 'native' as const, valid: true, can_edit: true, error: null, package_revision: `package-${name}`, overrides: { tool_costs: null, spend_limit: null, cost_unit: null }, tool_costs: [], spend_limit: 0, cost_unit: 'credits', budget_enabled: false, field_sources: { tool_costs: 'default' as const, spend_limit: 'default' as const, cost_unit: 'default' as const } })
  const costPolicies = (servers: Dict) => ({ supported: true, policies: Object.keys(servers).map(costPolicy) })
  const events = { supported: true, callback: 'ready' as const, servers: [] }
  const service = (sidecar: FakeSidecar, config: Dict) => new McpService({ sidecar: () => sidecar, config: { read: () => Promise.resolve(config) } as unknown as AgentConfig })

  it('asks for status, cost policies and events at once', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started: string[] = []
    const held = async <T>(method: string, value: T) => { started.push(method); await gate; return value }
    const sidecar = new FakeSidecar()
    sidecar.respond('mcp.status', () => held('mcp.status', { servers: [] }))
    sidecar.respond('mcp.cost_policies', () => held('mcp.cost_policies', { supported: false, policies: [] }))
    sidecar.respond('mcp.events', () => held('mcp.events', events))
    const view = service(sidecar, { mcp_servers: { one: { command: 'one-mcp' } } }).servers('/profiles/a')
    await vi.waitFor(() => { expect([...started].sort()).toEqual(['mcp.cost_policies', 'mcp.events', 'mcp.status']) })
    release()
    expect(((await view).servers as Dict[]).map((row) => row.name)).toEqual(['one'])
  })

  it('serializes the config once per view however many policies it has', async () => {
    let serialized = 0
    const mcp_servers = { one: { command: 'one-mcp' }, two: { command: 'two-mcp' }, three: { command: 'three-mcp' } }
    const sidecar = new FakeSidecar()
    sidecar.respond('mcp.status', () => ({ servers: [] }))
    sidecar.respond('mcp.cost_policies', (params) => costPolicies(params.servers))
    sidecar.respond('mcp.events', () => events)
    const result = await service(sidecar, { mcp_servers, toJSON: () => { serialized += 1; return { mcp_servers } } }).servers('/profiles/a')
    expect((result.servers as Dict[]).filter((row) => row.cost_policy)).toHaveLength(3)
    expect(serialized).toBe(1)
  })

  it('keeps the payload and every policy revision as before', async () => {
    const config = { mcp_servers: { one: { command: 'one-mcp', note: 'ünïcode \u{1F680}' }, two: { url: 'https://two.invalid/mcp' } } }
    const sidecar = new FakeSidecar()
    sidecar.respond('mcp.status', () => ({ servers: [{ name: 'one', status: 'connected', connected: true, tools: 2 }] }))
    sidecar.respond('mcp.cost_policies', (params) => costPolicies(params.servers))
    sidecar.respond('mcp.events', () => events)
    const revision = (name: string) => ({ one: 'c50d978279d13b36e6f9d4c773a63b77b04ea3869642fc87996417e500204557', two: 'e86320a7eec7cd7c86e44a19354deb6a7536fdc2d6c94d86284d642979e54393' })[name]
    const { package_revision: _, ...policyFields } = costPolicy('')
    const policy = (name: string) => ({ ...policyFields, name, revision: revision(name), provenance: 'declared_estimate', reload_required: true, runtime_state: 'unknown' })
    const noEvents = { supported: true, enabled: false, can_edit: true, state: 'off', detail: '', utilities: 0, counts: [], show_state: false, show_panel: true }
    const shared = { timeout: 120, connect_timeout: 60, enabled: true, can_toggle: true, health_detail: '', health_checked_at: null, health_pending: false, events: noEvents }
    const serial = (reasons: string[], http: boolean) => ({ enabled: false, state: 'off', serial_reasons: reasons, can_edit: http, show_panel: http, endpoint_revision: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown })
    expect(await service(sidecar, config).servers('/profiles/a')).toEqual({
      servers: [
        { ...shared, name: 'one', transport: 'stdio', command: 'one-mcp', args: [], active: true, status: 'active', tool_count: 2, health: 'healthy', cost_policy: policy('one'), parallel_calls: serial(['stdio', 'sampling', 'elicitation'], false) },
        { ...shared, name: 'two', transport: 'http', url: 'https://two.invalid/mcp', active: false, status: 'configured', tool_count: null, health: 'unknown', health_pending: true, cost_policy: policy('two'), parallel_calls: serial(['sampling', 'elicitation'], true) },
      ],
      toggle_supported: true, reload_required: true, health_pending: true,
    })
  })
})

const memoryConfig = (cfg: Dict) => ({ read: () => Promise.resolve(structuredClone(cfg)), update: async (_home: string, fn: (c: Dict) => unknown) => { const next = structuredClone(cfg); await fn(next); for (const key of Object.keys(cfg)) Reflect.deleteProperty(cfg, key); Object.assign(cfg, next); return next } }) as unknown as AgentConfig
const sidecarFor = (byHome: Record<string, { runtime: Dict[]; data: Dict | null }>) => ({ call: (method: string, params: { profile_home: string }) => {
  const home = byHome[params.profile_home]!
  if (method === 'mcp.status') return Promise.resolve({ servers: home.runtime })
  if (method === 'mcp.events' && home.data) return Promise.resolve(home.data)
  return Promise.reject(new Error(`${method} unavailable`))
} }) as unknown as FakeSidecar

describe('MCP events opt-in and subscription health (TAL-1510)', () => {
  interface Case { name: string; config: Dict; runtime: Dict; data: Dict | null; expected: Dict }
  const fixture = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../contracts/fixtures/mcp-events.json'), 'utf8')) as { cases: Case[] }

  it.each(fixture.cases)('derives $name from native state', async ({ config, runtime, data, expected }) => {
    const service = new McpService({ config: memoryConfig({ mcp_servers: { events: config } }), sidecar: () => sidecarFor({ '/profiles/a': { runtime: [{ name: 'events', ...runtime }], data } }) })
    const row = ((await service.servers('/profiles/a')).servers as Dict[])[0]!
    expect(row.events).toEqual(expected)
    expect(McpServerSchema.parse(row).events).toEqual(expected)
    expect(JSON.stringify(row)).not.toContain('synthetic-secret')
  })

  it('keeps each profile and server on its own native status', async () => {
    const both = { mcp_servers: { events: { command: 'events-mcp', events: true }, other: { command: 'other-mcp', events: true } } }
    const subscriptions = (active: number) => ({ active, refresh_overdue: 0, lapsed: 0, pending: 0, paused: 0 })
    const sidecar = sidecarFor({
      '/profiles/a': { runtime: [{ name: 'events', connected: true }, { name: 'other', connected: true }], data: { supported: true, callback: 'ready', servers: [{ name: 'events', utilities: 3, subscriptions: subscriptions(2) }, { name: 'other', utilities: 3, subscriptions: subscriptions(0) }] } },
      '/profiles/b': { runtime: [{ name: 'events', connected: false, status: 'lazy' }], data: { supported: true, callback: 'missing', servers: [{ name: 'events', utilities: 0, subscriptions: subscriptions(0) }] } },
    })
    const homes: Record<string, Dict> = { '/profiles/a': structuredClone(both), '/profiles/b': { mcp_servers: { events: { command: 'events-mcp', events: true } } } }
    const config = { read: (home: string) => Promise.resolve(structuredClone(homes[home]!)) } as unknown as AgentConfig
    const service = new McpService({ config, sidecar: () => sidecar })
    const [a, b] = await Promise.all([service.servers('/profiles/a'), service.servers('/profiles/b')])
    const states = (r: Dict) => Object.fromEntries((r.servers as Dict[]).map((s): [string, unknown[]] => { const events = s.events as { state: string; counts: unknown[] }; return [String(s.name), [events.state, events.counts]] }))
    expect(states(a)).toEqual({ events: ['subscribed', [{ state: 'active', count: 2 }]], other: ['ready', []] })
    expect(states(b)).toEqual({ events: ['needs_public_url', []] })
    // TAL-2201: a session without owner authority sees the same opt-ins, and edits none of them.
    const edit = (r: Dict) => (r.servers as Dict[]).map((s) => { const events = s.events as { can_edit: boolean; show_panel: boolean }; return [s.name, events.can_edit, events.show_panel] })
    expect(edit(a)).toEqual([['events', true, true], ['other', true, true]])
    expect(edit(await service.servers('/profiles/a', false))).toEqual([['events', false, true], ['other', false, true]])
  })

  it('edits only the events key through the existing update and never adds a public URL or listener', async () => {
    const retained = { command: 'events-mcp', args: ['--x'], trust: 'full', spend_limit: 5, tool_costs: { search: 1 }, tools: { include: ['search'], resources: false }, enabled: false, future: { keep: true } }
    const cfg: Dict = { platforms: { webhook: { enabled: false } }, mcp_servers: { events: { ...retained }, sibling: { command: 'sibling' } } }
    const data = { supported: true, callback: 'missing', servers: [{ name: 'events', utilities: 0, subscriptions: { active: 0, refresh_overdue: 0, lapsed: 0, pending: 0, paused: 0 } }] }
    const service = new McpService({ config: memoryConfig(cfg), sidecar: () => sidecarFor({ '/profiles/a': { runtime: [], data } }) })
    const on = await service.update('/profiles/a', 'events', { events: true })
    expect(cfg).toEqual({ platforms: { webhook: { enabled: false } }, mcp_servers: { events: { ...retained, events: true }, sibling: { command: 'sibling' } } })
    expect(on.server.events).toMatchObject({ enabled: true, state: 'needs_public_url', counts: [] })
    const off = await service.update('/profiles/a', 'events', { events: false })
    expect(cfg).toEqual({ platforms: { webhook: { enabled: false } }, mcp_servers: { events: retained, sibling: { command: 'sibling' } } })
    expect(off.server.events).toMatchObject({ enabled: false, state: 'off' })
    for (const body of [{ events: 'yes' }, { events: true, url: 'https://x.example' }]) await expect(service.update('/profiles/a', 'events', body)).rejects.toMatchObject({ status: 400 })
    await expect(service.update('/profiles/a', 'missing', { events: true })).rejects.toMatchObject({ status: 404 })
    expect(cfg.mcp_servers).toEqual({ events: retained, sibling: { command: 'sibling' } })
  })

  it('refuses to opt in on an Agent without MCP events but still lets an opted-in server opt out', async () => {
    const cfg: Dict = { mcp_servers: { events: { command: 'events-mcp', events: true }, plain: { command: 'plain-mcp' } } }
    const service = new McpService({ config: memoryConfig(cfg), sidecar: () => sidecarFor({ '/profiles/a': { runtime: [], data: { supported: false, callback: 'missing', servers: [] } } }) })
    await expect(service.update('/profiles/a', 'plain', { events: true })).rejects.toMatchObject({ status: 409 })
    await service.update('/profiles/a', 'events', { events: false })
    expect(cfg.mcp_servers).toEqual({ events: { command: 'events-mcp' }, plain: { command: 'plain-mcp' } })
  })
})

describe('MCP plugin-owned servers (TAL-2932)', () => {
  const packages = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../contracts/fixtures/mcp-package-servers.json'), 'utf8')) as SidecarResult<'mcp.package_servers'>
  const locked = { name: 'locked', plugin: 'pkgmcp', enabled: false, tools: null, managed: true }
  const memoryConfig = (cfg: Dict) => ({ read: () => Promise.resolve(structuredClone(cfg)), update: async (_home: string, fn: (c: Dict) => unknown) => { const next = structuredClone(cfg); await fn(next); Object.assign(cfg, next); return next } }) as unknown as AgentConfig
  const setup = (supported = true) => {
    const cfg: Dict = { mcp_servers: { own: { command: 'own-mcp' } } }
    const sidecar = new FakeSidecar()
    sidecar.respond('mcp.status', () => ({ servers: [{ name: 'pkg', connected: true, tools: 1, transport: 'stdio' }] }))
    // An older Agent lists a package server only through its declared cost policy.
    const policy = { name: 'pkg', source: 'package' as const, valid: true, can_edit: false, error: null, package_revision: 'p', overrides: { tool_costs: null, spend_limit: null, cost_unit: null }, tool_costs: [], spend_limit: 0, cost_unit: 'credits', budget_enabled: false, field_sources: { tool_costs: 'default' as const, spend_limit: 'default' as const, cost_unit: 'default' as const } }
    sidecar.respond('mcp.cost_policies', () => ({ supported: !supported, policies: supported ? [] : [policy] }))
    sidecar.respond('mcp.package_servers', () => supported ? { ...packages, servers: [...packages.servers, locked] } : { supported: false, servers: [] })
    sidecar.respond('mcp.package_set', () => ({ server: packages.servers[0]!, refreshed: true }))
    return { cfg, sidecar, service: new McpService({ sidecar: () => sidecar, config: memoryConfig(cfg) }) }
  }
  const controls = (r: Dict): Record<string, unknown[]> => Object.fromEntries((r.servers as Dict[]).map((s) => [str(s.name), [s.enabled, s.can_toggle, s.tool_filter ?? null]]))
  const writes = (sidecar: FakeSidecar) => sidecar.calls.filter((c) => c.method === 'mcp.package_set').map((c) => c.params)

  it('offers the controls the Agent can change: plugin rows on a capable Agent, read-only when managed, for a non-owner, or on an older Agent', async () => {
    const { service } = setup()
    const view = await service.servers('/profiles/a')
    expect(McpServersSchema.parse(view)).toBeTruthy()
    expect(controls(view)).toEqual({
      own: [true, true, null],
      pkg: [true, true, { mode: 'exclude', tools: ['beta'], can_edit: true }],
      locked: [false, false, { mode: 'all', tools: [], can_edit: false }],
    })
    expect(controls(await service.servers('/profiles/a', false)).pkg).toEqual([true, false, { mode: 'exclude', tools: ['beta'], can_edit: false }])
    expect(controls(await setup(false).service.servers('/profiles/a'))).toEqual({ own: [true, true, null], pkg: [true, false, null] })
  })

  it('writes a plugin row through the Agent writer of its own profile and leaves config.yaml rows to config.yaml', async () => {
    const { cfg, sidecar, service } = setup()
    expect(await service.toggle('/profiles/b', 'pkg', false)).toEqual({ ok: true, name: 'pkg', enabled: false })
    const saved = await service.update('/profiles/b', 'pkg', { tools: { include: ['alpha'] } })
    expect(saved.server.tool_filter).toEqual({ mode: 'exclude', tools: ['beta'], can_edit: true })
    await service.update('/profiles/b', 'pkg', { tools: null })
    expect(writes(sidecar)).toEqual([
      { profile_home: '/profiles/b', name: 'pkg', enabled: false },
      { profile_home: '/profiles/b', name: 'pkg', tools: { include: ['alpha'] } },
      { profile_home: '/profiles/b', name: 'pkg', tools: null },
    ])
    expect(cfg).toEqual({ mcp_servers: { own: { command: 'own-mcp' } } })
    await service.toggle('/profiles/b', 'own', false)
    expect(cfg).toEqual({ mcp_servers: { own: { command: 'own-mcp', enabled: false } } })
    expect(writes(sidecar)).toHaveLength(3)
  })

  it('answers each Agent refusal with its status and refuses a malformed filter without writing', async () => {
    const { sidecar, service } = setup()
    for (const body of [{ tools: { include: 'alpha' } }, { tools: { include: ['alpha'], extra: [] } }, { tools: null, timeout: 5 }]) {
      await expect(service.update('/profiles/a', 'pkg', body)).rejects.toMatchObject({ status: 400 })
    }
    expect(writes(sidecar)).toEqual([])
    for (const [condition, status] of [['mcp_server_not_found', 404], ['mcp_managed', 409], ['mcp_package_unsupported', 409], ['mcp_invalid_filter', 400]] as const) {
      sidecar.respond('mcp.package_set', () => { throw new SidecarError('refused', { condition }) })
      await expect(service.toggle('/profiles/a', 'pkg', true)).rejects.toMatchObject({ status })
    }
  })
})

describe('MCP parallel tool calls opt-in (TAL-2731)', () => {
  interface Case { name: string; config: Dict; expected: Dict }
  const fixture = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../contracts/fixtures/mcp-parallel-calls.json'), 'utf8')) as { cases: Case[] }
  const noSidecar = sidecarFor({ '/profiles/a': { runtime: [], data: null }, '/profiles/b': { runtime: [], data: null } })
  /** The endpoint fingerprint the Settings view shows for server `name`, which an opt-in echoes. */
  const revisionOf = async (service: McpService, name = 'parallel') =>
    ((((await service.servers('/profiles/a')).servers as Dict[]).find((s) => s.name === name)!.parallel_calls) as { endpoint_revision: string }).endpoint_revision

  it.each(fixture.cases)('derives $name from config.yaml', async ({ config, expected }) => {
    const service = new McpService({ config: memoryConfig({ mcp_servers: { parallel: config } }), sidecar: () => noSidecar })
    const row = ((await service.servers('/profiles/a')).servers as Dict[])[0]!
    expect(row.parallel_calls).toEqual(expected)
    expect(McpServerSchema.parse(row).parallel_calls).toEqual(expected)
    // TAL-2201: a session without owner authority sees the opt-in and edits nothing.
    const readOnly = ((await service.servers('/profiles/a', false)).servers as Dict[])[0]!
    expect(readOnly.parallel_calls).toEqual({ ...expected, can_edit: false, show_panel: expected.enabled })
  })

  it('round-trips only the native key in the edited profile and refuses what the Agent would ignore', async () => {
    const retained = { url: 'https://parallel.invalid/mcp', headers: { Authorization: 'Bearer synthetic-secret' }, sampling: { enabled: false }, elicitation: { enabled: false }, events: true, enabled: false, future: { keep: true } }
    const a: Dict = { mcp_servers: { parallel: { ...retained }, local: { command: 'local-mcp' } } }
    const b: Dict = { mcp_servers: { parallel: { ...retained } } }
    const homes: Record<string, AgentConfig> = { '/profiles/a': memoryConfig(a), '/profiles/b': memoryConfig(b) }
    const config = { read: (home: string) => homes[home]!.read(home), update: (home: string, fn: (c: Dict) => unknown) => homes[home]!.update(home, fn) } as unknown as AgentConfig
    const service = new McpService({ config, sidecar: () => noSidecar })
    const on = await service.update('/profiles/a', 'parallel', { parallel_calls: true, endpoint_revision: await revisionOf(service) })
    expect(a.mcp_servers).toEqual({ parallel: { ...retained, supports_parallel_tool_calls: true }, local: { command: 'local-mcp' } })
    expect(b.mcp_servers).toEqual({ parallel: retained })
    expect(on.server.parallel_calls).toMatchObject({ enabled: true, state: 'parallel', serial_reasons: [] })
    expect(JSON.stringify(on)).not.toContain('synthetic-secret')
    const off = await service.update('/profiles/a', 'parallel', { parallel_calls: false })
    expect(a.mcp_servers).toEqual({ parallel: retained, local: { command: 'local-mcp' } })
    expect(off.server.parallel_calls).toMatchObject({ enabled: false, state: 'off' })
    for (const body of [{ parallel_calls: 'yes' }, { parallel_calls: true, url: 'https://x.example' }]) await expect(service.update('/profiles/a', 'parallel', body)).rejects.toMatchObject({ status: 400 })
    await expect(service.update('/profiles/a', 'missing', { parallel_calls: true })).rejects.toMatchObject({ status: 404 })
    await expect(service.update('/profiles/a', 'local', { parallel_calls: true })).rejects.toMatchObject({ status: 409 })
    expect(a.mcp_servers).toEqual({ parallel: retained, local: { command: 'local-mcp' } })
    // A stdio server opted in by hand can still opt out.
    ;(a.mcp_servers as Dict).local = { command: 'local-mcp', supports_parallel_tool_calls: true }
    await service.update('/profiles/a', 'local', { parallel_calls: false })
    expect((a.mcp_servers as Dict).local).toEqual({ command: 'local-mcp' })
  })

  it('turns on only for the endpoint the owner saw and refuses a view of a replaced one', async () => {
    const cfg: Dict = { mcp_servers: { parallel: { url: 'https://first.invalid/mcp' } } }
    const service = new McpService({ config: memoryConfig(cfg), sidecar: () => noSidecar })
    const seen = await revisionOf(service)
    await service.update('/profiles/a', 'parallel', { url: 'https://second.invalid/mcp' })
    for (const body of [{ parallel_calls: true, endpoint_revision: seen }, { parallel_calls: true }]) await expect(service.update('/profiles/a', 'parallel', body)).rejects.toMatchObject({ status: 409 })
    expect(cfg.mcp_servers).toEqual({ parallel: { url: 'https://second.invalid/mcp' } })
    await service.update('/profiles/a', 'parallel', { parallel_calls: true, endpoint_revision: await revisionOf(service) })
    expect(cfg.mcp_servers).toEqual({ parallel: { url: 'https://second.invalid/mcp', supports_parallel_tool_calls: true } })
  })

  it('drops the opt-in when an edit points the server at another endpoint, and keeps it within the endpoint', async () => {
    const opted = { url: 'https://parallel.invalid/mcp', supports_parallel_tool_calls: true, sampling: { enabled: false } }
    const cfg: Dict = { mcp_servers: { parallel: { ...opted } } }
    const service = new McpService({ config: memoryConfig(cfg), sidecar: () => noSidecar })
    await service.update('/profiles/a', 'parallel', { url: 'https://parallel.invalid/v2/mcp' })
    expect(cfg.mcp_servers).toEqual({ parallel: { ...opted, url: 'https://parallel.invalid/v2/mcp' } })
    await service.update('/profiles/a', 'parallel', { url: 'https://other.invalid/mcp' })
    expect(cfg.mcp_servers).toEqual({ parallel: { url: 'https://other.invalid/mcp', sampling: { enabled: false } } })
  })
})

// Inventory keeps its editable mask so submitting an unchanged secret preserves the stored value.
it('masks shared credential names in MCP headers and environment inventory', () => {
  const names = ['DB_PASS', 'DB_PW', 'MYSQL_PWD', 'SSHPASS', 'Authorization', 'API_KEY', 'JOPLIN_TOKEN', 'client_secret', 'credential', 'monkey', 'oauth']
  const secrets = Object.fromEntries(names.map((key) => [key, 'synthetic-secret']))
  for (const cfg of [{ command: 'mcp', env: { ...secrets, PWD: '/home/app' } }, { url: 'https://x.test', headers: secrets }]) {
    const row = serverSummary('mcp', cfg, null)
    expect(row.env ?? row.headers).toEqual({ ...Object.fromEntries(names.map((key) => [key, '••••••'])), ...('env' in cfg ? { PWD: '/home/app' } : {}) })
  }
})

it('masks a credential nested inside an MCP header object and keeps its plain siblings', () => {
  expect(serverSummary('mcp', { url: 'https://x.test', headers: { API_KEY: 'x', nested: { token: 'y', ok: 'z' } } }, null).headers)
    .toEqual({ API_KEY: '••••••', nested: { token: '••••••', ok: 'z' } })
})

describe('MCP health probe body cap', () => {
  it('the MCP health probe stops reading past its body cap', async () => {
    // A valid initialize reply padded past the 64 KiB cap is never parsed.
    const oversized = () => Response.json({ jsonrpc: '2.0', id: 'hermes-webui-health', result: { protocolVersion: '2025-06-18', padding: 'x'.repeat(64 * 1024) } })
    expect(await probeServer({ url: 'https://mcp.example/mcp' }, () => Promise.resolve(oversized()))).toEqual(['unknown', 'unexpected initialize reply'])
  })
})
