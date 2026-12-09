import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, settle, test } from './fixtures'
import { bootTestServer, type TestServer } from '../../server/dist/test/harness.js'
import { FakeSidecar } from '../../server/dist/sidecar/fake.js'

// Service-worker requests bypass page routing; these fixtures own every response.
test.use({ serviceWorkers: 'block' })

/** These pages can overflow at phone width, so the flows run once there; McpSection.test.tsx and the server's mcp.test.ts also own the behaviour. */
const PHONE_ONLY = 'one phone-width run guards the layout'

const TOOLS = [
  { name: 'create_issue', server: 'github', description: 'Open an issue in a repository', status: 'active' },
  { name: 'list_pulls', server: 'github', description: 'List pull requests', status: 'active' },
  { name: 'search_notes', server: 'notes', description: 'Find notes by text', status: 'configured' },
]

/** A row as `/api/mcp/servers` sends it: the config's transport plus the server's status and health. */
const row = (name: string, fields: Record<string, unknown>) => ({ name, timeout: 120, connect_timeout: 60, enabled: true, can_toggle: true, active: false, tool_count: null, health_detail: '', health_checked_at: null, health_pending: false, ...fields })
const disabled = { enabled: false, status: 'disabled', health: 'not_checked' }
/** Each server's row while enabled and while disabled. */
const ROWS: Record<string, (enabled: boolean) => ReturnType<typeof row>> = {
  github: (on) => row('github', { transport: 'stdio', command: 'gh-mcp', args: ['serve'], tool_count: 0, ...(on ? { status: 'failed', health: 'needs_auth' } : disabled) }),
  notes: (on) => row('notes', { transport: 'http', url: 'https://notes.example/mcp', ...(on ? { status: 'configured', health: 'unknown' } : disabled) }),
  broken: () => row('broken', { transport: 'invalid', timeout: 5, enabled: false, can_toggle: false, status: 'invalid_config', health: 'not_checked' }),
  live: () => row('live', { transport: 'stdio', command: 'live-mcp', args: [], active: true, status: 'active', tool_count: 2, health: 'healthy' }),
  crashed: () => row('crashed', { transport: 'stdio', command: 'crashed-mcp', args: [], status: 'failed', tool_count: 0, health: 'unhealthy', health_detail: 'Connection closed' }),
}

/** Boot a server whose Agent `config` the fake sidecar reads and writes in place. */
async function bootMcp(sidecar: FakeSidecar, config: Record<string, unknown>): Promise<TestServer> {
  let revision = 0
  sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: structuredClone(config) }))
  sidecar.respond('config.set', (params) => {
    for (const key of Object.keys(config)) Reflect.deleteProperty(config, key)
    Object.assign(config, structuredClone(params.config))
    // A new fingerprint, so the server's next read does not reuse its cached config.
    writeFileSync(join(params.profile_home, 'config.yaml'), `# ${String(++revision)}\n`)
    return { ok: true as const, path: join(params.profile_home, 'config.yaml') }
  })
  const server = await bootTestServer({ sidecar, env: { TALARIA_WEB_SKIP_ONBOARDING: '1' } })
  writeFileSync(join(server.state, 'config.yaml'), '# seed\n')
  return server
}

test('MCP servers toggle through PATCH and tool search filters at 390px', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', PHONE_ONLY)
  await page.setViewportSize({ width: 390, height: 1400 })
  const enabled: Record<string, boolean> = { github: true, notes: false }
  const patches: unknown[] = []
  const queries: string[] = []
  await page.route('**/api/mcp/servers', (route) => route.fulfill({ json: {
    toggle_supported: true, reload_required: true, health_pending: false,
    servers: Object.entries(ROWS).map(([name, server]) => server(enabled[name] ?? true)),
  } }))
  await page.route('**/api/mcp/servers/*', async (route) => {
    const name = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop() ?? '')
    const body = route.request().postDataJSON() as { enabled: boolean }
    patches.push({ method: route.request().method(), name, body })
    enabled[name] = body.enabled
    await route.fulfill({ json: { ok: true, name, enabled: body.enabled } })
  })
  await page.route('**/api/mcp/tools*', (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? ''
    queries.push(q)
    return route.fulfill({ json: { tools: TOOLS.filter((t) => [t.name, t.server, t.description].some((v) => v.toLowerCase().includes(q.toLowerCase()))), total: TOOLS.length, source: 'mcp_runtime_status', unavailable_servers: [] } })
  })
  await page.goto('/settings/tools?tab=mcp')
  await settle(page)
  const github = page.locator('[data-mcp-server="github"]')
  const notes = page.locator('[data-mcp-server="notes"]')
  await expect(github).toContainText('Failed')
  await expect(github).toContainText('Needs sign-in')
  const live = page.locator('[data-mcp-server="live"]')
  await expect(live).toContainText('Active')
  await expect(live).not.toContainText('Needs sign-in')
  const crashed = page.locator('[data-mcp-server="crashed"]')
  await expect(crashed).toContainText('Failed')
  await expect(crashed).toContainText('Unreachable')
  await expect(notes).toContainText('Disabled')
  const broken = page.locator('[data-mcp-server="broken"]')
  await expect(broken).toContainText('Invalid config')
  await expect(broken.getByRole('switch')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.getByRole('heading', { name: 'MCP Servers' }).scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('mcp.png') })

  await notes.getByRole('switch', { name: 'notes' }).click()
  await expect(notes).toContainText('Configured')
  await expect(notes.getByRole('switch', { name: 'notes' })).toBeChecked()
  await github.getByRole('switch', { name: 'github' }).click()
  await expect(github).toContainText('Disabled')
  await expect(github).not.toContainText('Needs sign-in')
  await expect(github.getByRole('switch', { name: 'github' })).not.toBeChecked()
  expect(patches).toEqual([{ method: 'PATCH', name: 'notes', body: { enabled: true } }, { method: 'PATCH', name: 'github', body: { enabled: false } }])
  await page.screenshot({ path: testInfo.outputPath('mcp-toggled.png') })

  const tools = page.getByRole('list', { name: 'MCP Tools' })
  await expect(tools).toHaveAttribute('data-row-list', '')
  await expect(tools.getByRole('listitem')).toHaveCount(3)
  await page.getByRole('searchbox', { name: 'Search MCP tools' }).fill('pull')
  await expect(tools.getByRole('listitem')).toHaveCount(1)
  await expect(tools).toContainText('list_pulls')
  expect(queries).toContain('pull')
  await tools.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('mcp-search.png') })
  await page.getByRole('searchbox').fill('zzz')
  await expect(page.getByText('No MCP tools match your search.')).toBeVisible()
})

test('MCP declared policy saves and unsets through the service at 390px', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', PHONE_ONLY)
  const config: Record<string, unknown> = { mcp_servers: { paid: { command: 'synthetic-mcp', trust: 'full', enabled: false, spend_limit: 5, tool_costs: { search: { credits: [1, 3], note: 'Declared upper-range estimate' } }, future: 'keep' } } }
  const sidecar = new FakeSidecar()
  sidecar.respond('mcp.status', () => ({ servers: [] }))
  sidecar.respond('mcp.events', () => { throw new Error('mcp.events') })
  sidecar.respond('mcp.cost_policies', (params) => {
    const native = params.servers.paid as Record<string, unknown>
    return { supported: true, policies: [{ name: 'paid', source: 'native', valid: true, can_edit: true, error: null, package_revision: 'none', overrides: { tool_costs: native.tool_costs, spend_limit: native.spend_limit ?? null, cost_unit: null }, tool_costs: [{ name: 'search', low: 1, high: 3, note: 'Declared upper-range estimate' }], spend_limit: native.spend_limit ?? 0, cost_unit: 'credits', budget_enabled: (native.spend_limit as number ?? 0) > 0, field_sources: { tool_costs: 'native', spend_limit: 'spend_limit' in native ? 'native' : 'default', cost_unit: 'default' } }] } as never
  })
  const server = await bootMcp(sidecar, config)
  await page.setViewportSize({ width: 390, height: 1100 })
  const writes: unknown[] = []
  let release: (() => void) | undefined
  await page.route('**/api/mcp/servers/paid', async (route) => {
    writes.push(route.request().postDataJSON())
    await new Promise<void>((resolve) => { release = resolve })
    await route.fallback()
  })
  try {
    await page.goto(`${server.base}/settings/tools?tab=mcp`)
    await settle(page)
    const row = page.locator('[data-mcp-server="paid"]')
    await row.getByText('Cost policy', { exact: true }).click()
    await expect(row.getByText('Declared estimate', { exact: true })).toBeVisible()
    await expect(row).toContainText('5 credits')
    await expect(row).toContainText('Runtime policy is unconfirmed')
    const limit = row.getByRole('textbox', { name: 'Per-chat limit', exact: true })
    await limit.fill('0')
    await row.getByRole('button', { name: 'Save policy', exact: true }).click()
    await expect(limit).toHaveValue('0')
    await expect.poll(() => writes.length).toBe(1)
    release!()
    await expect(row).toContainText('0 credits')
    await expect(limit).toHaveValue('0')
    expect((config.mcp_servers as Record<string, unknown>).paid).toMatchObject({ spend_limit: 0, trust: 'full', enabled: false, future: 'keep' })
    await row.scrollIntoViewIfNeeded()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('policy-after.png') })
    await row.getByRole('button', { name: 'Use inherited/default', exact: true }).click()
    await expect.poll(() => writes.length).toBe(2)
    release!()
    await expect(limit).toHaveValue('')
    await expect.poll(() => Object.hasOwn((config.mcp_servers as Record<string, object>).paid!, 'spend_limit')).toBe(false)
    expect(writes).toMatchObject([{ cost_policy: { spend_limit: 0 } }, { cost_policy: { spend_limit: null } }])
  } finally {
    await page.goto('about:blank')
    await server.close()
  }
})

test('MCP events opt-in is optimistic and rows show native subscription state at 390px (TAL-1510)', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', PHONE_ONLY)
  const config: Record<string, unknown> = { platforms: { webhook: { enabled: false } }, mcp_servers: {
    hooks: { command: 'hooks-mcp', trust: 'full', spend_limit: 5 },
    live: { command: 'live-mcp', events: true },
    idle: { command: 'idle-mcp', events: true, lazy: true },
  } }
  const subscriptions = (counts: Record<string, number>) => ({ active: 0, refresh_overdue: 0, lapsed: 0, pending: 0, paused: 0, ...counts })
  const sidecar = new FakeSidecar()
  sidecar.respond('mcp.status', () => ({ servers: [{ name: 'hooks', connected: true, status: 'connected', tools: 2 }, { name: 'live', connected: true, status: 'connected', tools: 5 }, { name: 'idle', connected: false, status: 'lazy', tools: 3 }] }) as never)
  sidecar.respond('mcp.cost_policies', () => { throw new Error('mcp.cost_policies') })
  sidecar.respond('mcp.events', (params) => ({ supported: true, callback: 'ready', servers: Object.entries(params.servers).map(([name, cfg]) => ({
    name, utilities: (cfg as Record<string, unknown>).events && name !== 'idle' ? 3 : 0,
    subscriptions: name === 'live' ? subscriptions({ active: 2, paused: 1 }) : name === 'idle' ? subscriptions({ active: 1, lapsed: 1 }) : subscriptions({}),
  })) }) as never)
  const server = await bootMcp(sidecar, config)
  await page.setViewportSize({ width: 390, height: 1100 })
  const writes: unknown[] = []
  let release: (() => void) | undefined
  await page.route('**/api/mcp/servers/hooks', async (route) => {
    writes.push(route.request().postDataJSON())
    await new Promise<void>((resolve) => { release = resolve })
    await route.fallback()
  })
  try {
    await page.goto(`${server.base}/settings/tools?tab=mcp`)
    await settle(page)
    const section = page.locator('[data-section="mcp-servers"]')
    const live = page.locator('[data-mcp-server="live"]')
    const idle = page.locator('[data-mcp-server="idle"]')
    const hooks = page.locator('[data-mcp-server="hooks"]')
    await expect(live.getByText('Subscribed', { exact: true })).toBeVisible()
    await expect(idle.getByText('Subscription lapsed', { exact: true })).toBeVisible()
    await expect(hooks.getByText('Off', { exact: true })).toHaveCount(0)
    await live.getByText('Events', { exact: true }).click()
    await expect(live).toContainText('2 active · 1 paused')
    await hooks.getByText('Events', { exact: true }).click()
    const toggle = hooks.getByRole('switch', { name: 'Experimental events for hooks' })
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await expect(toggle).toBeChecked()
    await expect.poll(() => writes.length).toBe(1)
    await section.scrollIntoViewIfNeeded()
    await page.screenshot({ path: testInfo.outputPath('events-pending.png') })
    release!()
    await expect(hooks.getByText('Events ready', { exact: true })).toBeVisible()
    await expect(toggle).toBeChecked()
    expect(writes).toEqual([{ events: true }])
    expect((config.mcp_servers as Record<string, unknown>).hooks).toEqual({ command: 'hooks-mcp', trust: 'full', spend_limit: 5, events: true })
    expect(config.platforms).toEqual({ webhook: { enabled: false } })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('events-after.png') })
  } finally {
    await page.goto('about:blank')
    await server.close()
  }
})
