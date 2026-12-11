import { afterEach, expect, it } from 'vitest'
import { bootTestServer, type TestServer } from '../test/harness.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { SidecarError } from '../sidecar/client.js'

let server: TestServer | undefined
afterEach(async () => { await server?.close() })

it('keeps member catalog reads display-only and refuses installation before calling the Agent', async () => {
  const sidecar = new FakeSidecar()
  server = await bootTestServer({ sidecar, env: { TALARIA_WEB_TRUSTED_AUTH_HEADER: 'X-Remote-User', TALARIA_WEB_TRUSTED_GROUPS_HEADER: 'X-Remote-Groups', TALARIA_WEB_GROUP_PROFILE_MAP: '{"ops":"work"}' } })
  const headers = { 'X-Remote-User': 'kim', 'X-Remote-Groups': 'ops', 'content-type': 'application/json' }
  const read = await server.get('/api/plugins/catalog', { headers })
  expect(read.status).toBe(200)
  expect(await read.json()).toMatchObject({ read_only: true, entries: [{ can_install: false }] })
  expect((await server.get('/api/plugins/install', { method: 'POST', body: '{"name":"catalog-probe"}', headers })).status).toBe(403)
  expect(sidecar.calls.some((c) => c.method === 'plugins.install')).toBe(false)
  // TAL-2133: a member sees no plugin switch, and the switch's route refuses before calling the Agent.
  sidecar.respond('plugins.list', () => ({ plugins: [{ name: 'probe', key: 'probe', version: '1', description: '', enabled: true, kind: 'standalone', activation: 'enabled', hooks: [], can_toggle: true }], supported_hooks: [] }))
  expect(await (await server.get('/api/plugins', { headers })).json()).toMatchObject({ read_only: true, plugins: [{ key: 'probe', can_toggle: false }] })
  expect((await server.get('/api/plugins/enabled', { method: 'POST', body: '{"key":"probe","enabled":false}', headers })).status).toBe(403)
  expect(sidecar.calls.some((c) => c.method === 'plugins.set_enabled')).toBe(false)
  // TAL-2664: a member sees idle tasks without the pause, and the pause route refuses before calling the Agent.
  sidecar.respond('plugins.idle_tasks', () => ({ supported: true, tasks: [{ plugin: 'probe', task: 'compact', seeded: true, paused: false, run_count: 1, last_run_at: null, next_due_at: null, interval_hours: 24, last_status: null, last_result: null }] }))
  expect(await (await server.get('/api/plugins', { headers })).json()).toMatchObject({ plugins: [{ key: 'probe', idle_tasks: [{ name: 'compact', can_pause: false }] }] })
  expect((await server.get('/api/plugins/idle-task', { method: 'POST', body: '{"key":"probe","task":"compact","paused":true}', headers })).status).toBe(403)
  expect(sidecar.calls.some((c) => c.method === 'plugins.idle_task_set_paused')).toBe(false)
  // TAL-1812: the provider card's install offer follows the same operator gate.
  sidecar.respond('plugins.providers', () => ({ providers: [{ name: 'left-core', display_name: 'Left Core', auth_type: '', setup: 'not_installed', install_hint: 'left-core-plugin' }] }))
  const { providers } = await (await server.get('/api/providers', { headers })).json() as { providers: { id: string; install_hint?: string }[] }
  const row = providers.find((p) => p.id === 'left-core')
  expect(row).toBeDefined()
  expect(row?.install_hint).toBeUndefined()
})

it('TAL-1331: exposes a bounded catalog and installs only after a profile-bound preview', async () => {
  const sidecar = new FakeSidecar()
  server = await bootTestServer({ sidecar })
  const response = await server.get('/api/plugins/catalog?query=probe&offset=0&limit=10')
  expect(response.status, 'Plugins settings must expose the reviewed Agent catalog').toBe(200)
  const body = await response.json() as { entries: unknown[] }
  expect(body.entries).toBeInstanceOf(Array)
  expect(sidecar.calls.filter((c) => c.method === 'plugins.catalog').at(-1)?.params).toEqual({ profile_home: server.deps.profileHome('default'), query: 'probe', offset: 0, limit: 10 })
  expect((await server.get('/api/plugins/catalog?limit=51')).status).toBe(400)
  const calls: unknown[] = []
  sidecar.respond('plugins.install', (params, _emit, opts) => {
    calls.push(params)
    expect(opts.timeoutMs).toBe(0)
    return params.consent_token ? { name: params.name, key: 'different-manifest-name', status: 'installed', enabled: false }
      : { name: params.name, status: 'needs_consent', findings: 'Disabled only; dependencies not approved', consent_token: 'preview-bound-to-profile' }
  })
  const install = (body: unknown) => server!.get('/api/plugins/install', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  expect(await (await install({ name: 'catalog-probe' })).json()).toMatchObject({ status: 'needs_consent' })
  expect(await (await install({ name: 'catalog-probe', consent_token: 'preview-bound-to-profile' })).json()).toMatchObject({ key: 'different-manifest-name', enabled: false })
  expect(calls).toEqual([{ name: 'catalog-probe', profile_home: server.deps.profileHome('default') }, { name: 'catalog-probe', consent_token: 'preview-bound-to-profile', profile_home: server.deps.profileHome('default') }])
  expect((await install({ name: 'https://example.invalid/arbitrary' })).status).toBe(400)
  sidecar.respond('plugins.install', () => { throw new SidecarError('Profile or preview changed', { condition: 'plugin_install_consent_changed' }) })
  expect((await install({ name: 'catalog-probe', consent_token: 'stale' })).status).toBe(409)
  const before = calls.length
  sidecar.respond('plugins.install', () => { calls.push('lost-ack'); throw new Error('sidecar disconnected after publication') })
  const lost = await install({ name: 'catalog-probe', consent_token: 'valid-but-ack-lost' })
  expect(lost.status).toBe(503)
  expect(await lost.json()).toMatchObject({ condition: 'plugin_install_unconfirmed' })
  expect(calls).toHaveLength(before + 1)
})

it('TAL-3124: forwards capability disclosure and install-time capability consent, refusing grant without preview token', async () => {
  const sidecar = new FakeSidecar()
  server = await bootTestServer({ sidecar })
  const calls: unknown[] = []
  const capabilities = {
    declared: ['tools.override'],
    supported: ['tools.override'],
    unsupported: [],
    hash: '1'.repeat(64),
    descriptions: { 'tools.override': 'Replace built-in tools' },
    can_grant: true,
  }
  sidecar.respond('plugins.install', (params) => {
    calls.push(params)
    if (!params.consent_token) {
      return { name: params.name, status: 'needs_consent', findings: 'Review capabilities', consent_token: 'cap-token-1', capabilities }
    }
    return {
      name: params.name,
      key: params.name,
      status: 'installed',
      enabled: false,
      ...(params.grant_capabilities ? { granted_capabilities: capabilities.supported } : {}),
    }
  })
  const install = (body: unknown) => server!.get('/api/plugins/install', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })

  // Grant without a preview token is rejected before calling the sidecar.
  expect((await install({ name: 'cap-probe', grant_capabilities: true })).status).toBe(400)
  expect(calls).toHaveLength(0)

  // Preview surfaces structured capability disclosure.
  const preview = await install({ name: 'cap-probe' })
  expect(preview.status).toBe(200)
  expect(await preview.json()).toMatchObject({ status: 'needs_consent', consent_token: 'cap-token-1', capabilities })

  // Confirm with grant_capabilities: true forwards the flag and returns granted capabilities.
  const approved = await install({ name: 'cap-probe', consent_token: 'cap-token-1', grant_capabilities: true })
  expect(approved.status).toBe(200)
  expect(await approved.json()).toMatchObject({ status: 'installed', enabled: false, granted_capabilities: ['tools.override'] })

  // Confirm with grant_capabilities: false forwards false and leaves capabilities ungranted.
  const unapproved = await install({ name: 'cap-probe', consent_token: 'cap-token-1', grant_capabilities: false })
  expect(unapproved.status).toBe(200)
  expect(await unapproved.json()).toEqual({ name: 'cap-probe', key: 'cap-probe', status: 'installed', enabled: false })

  expect(calls).toEqual([
    { name: 'cap-probe', profile_home: server.deps.profileHome('default') },
    { name: 'cap-probe', consent_token: 'cap-token-1', grant_capabilities: true, profile_home: server.deps.profileHome('default') },
    { name: 'cap-probe', consent_token: 'cap-token-1', grant_capabilities: false, profile_home: server.deps.profileHome('default') },
  ])

  // Sidecar refusal (e.g. older Agent without capability_consent) maps to 409.
  sidecar.respond('plugins.install', () => { throw new SidecarError('This Agent does not support install-time host capability consent.', { condition: 'plugin_install_refused' }) })
  const refused = await install({ name: 'cap-probe', consent_token: 'cap-token-1', grant_capabilities: true })
  expect(refused.status).toBe(409)
  expect(await refused.json()).toMatchObject({ condition: 'plugin_install_refused' })
})
