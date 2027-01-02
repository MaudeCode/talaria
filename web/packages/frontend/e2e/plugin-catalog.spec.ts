import { expect, settle, test } from './fixtures'
import { routePlugins } from './plugins'

test.use({ serviceWorkers: 'block', video: 'on' })
const entry = { name: 'calendar-probe', title: 'Calendar', description: 'Calendar tools for a local test profile', repo: 'https://example.invalid/plugins/calendar', sha: 'a'.repeat(40), tier: 'verified', category: 'tools', requirements: ['Environment: CALENDAR_CLIENT_ID', 'Hermes: >=0.22.3'], installed_key: null as string | null, installed_sha: null as string | null, can_install: true, refusal: null }

test('catalog previews, confirms a disabled install and reconciles a lost acknowledgment', async ({ page, errors }, testInfo) => {
  let installed = false
  const calls: unknown[] = []
  await routePlugins(page, () => ({
    read_only: false, total: installed ? 2 : 1, empty: false,
    plugins: [{ key: 'notes', name: 'Notes', version: '1.0.0', description: 'Read and write project notes', enabled: true, activation: 'enabled', source: 'installed' as const }, ...(installed ? [{ key: 'calendar-native', name: 'Calendar', version: '1.0.0', description: 'Calendar tools', enabled: false, activation: 'disabled', source: 'installed' as const }] : [])],
    groups: [installed ? { id: 'installed', plugin_keys: ['calendar-native', 'notes'], enabled_count: 1, total_count: 2, enabled_percent: 50 } : { id: 'installed', plugin_keys: ['notes'], enabled_count: 1, total_count: 1, enabled_percent: 100 }],
    summary: { installed: installed ? 2 : 1, bundled: 0, enabled: 1, total: installed ? 2 : 1, updates: 0, updates_tone: null },
  }))
  await page.route('**/api/plugins/catalog?*', (route) => route.fulfill({ json: { supported: true, read_only: false, entries: [{ ...entry, installed_key: installed ? 'calendar-native' : null, installed_sha: installed ? entry.sha : null, can_install: !installed }], total: 1, next_offset: null } }))
  await page.route('**/api/plugins/install', (route) => {
    const body = route.request().postDataJSON() as { name: string; consent_token?: string }
    calls.push(body)
    if (!body.consent_token) return route.fulfill({ json: { name: body.name, status: 'needs_consent', consent_token: 'synthetic-bound-preview', findings: 'Calendar · verified\nhttps://example.invalid/plugins/calendar\nEnvironment: CALENDAR_CLIENT_ID\nInstalls disabled. No dependency, host capability or sidecar permission is granted.\nNative Desktop contributions are unverified and do not run in Talaria.' } })
    expect(body.consent_token).toBe('synthetic-bound-preview')
    installed = true
    return route.fulfill({ status: 503, json: { error: 'Install outcome is unknown. Refresh Plugins to check the installed identity before trying again.', condition: 'plugin_install_unconfirmed' } })
  })
  await page.goto('/settings/tools?tab=plugins')
  await settle(page)
  const section = page.locator('[data-section="plugins"]')
  await expect(section.getByText(/^Notes/)).toBeVisible()
  await page.getByRole('button', { name: 'Add plugin', exact: true }).click()
  const catalog = page.getByRole('dialog', { name: 'Add plugin' })
  await expect(catalog.getByText('Calendar tools for a local test profile', { exact: true })).toBeVisible()
  await expect(catalog.getByRole('button', { name: 'Details', exact: true })).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('results.png') })
  await catalog.getByRole('button', { name: /^Calendar/ }).click()
  await expect(catalog.getByText('Environment: CALENDAR_CLIENT_ID', { exact: true })).toBeVisible()
  await expect(catalog.getByText('verified · tools', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('after.png') })
  await catalog.getByRole('button', { name: 'Install disabled', exact: true }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('No dependency, host capability or sidecar permission is granted')
  await page.screenshot({ path: testInfo.outputPath('confirm.png') })
  await dialog.getByRole('button', { name: 'Install disabled', exact: true }).click()
  await expect(catalog.getByText('Installed', { exact: true })).toBeVisible()
  await expect(catalog.getByRole('button', { name: 'Install disabled', exact: true })).toHaveCount(0)
  await expect(section.locator('[data-plugin="calendar-native"]')).toContainText('Off')
  expect(calls).toEqual([{ name: 'calendar-probe' }, { name: 'calendar-probe', consent_token: 'synthetic-bound-preview' }])
  const expected = /^503 POST .*\/api\/plugins\/install$/
  expect(errors.filter((error) => expected.test(error))).toHaveLength(1)
  errors.splice(0, errors.length, ...errors.filter((error) => !expected.test(error)))
  await page.screenshot({ path: testInfo.outputPath('installed.png') })
  await page.keyboard.press('Escape')
  await expect(catalog).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add plugin', exact: true })).toBeFocused()
})

test('catalog and installed empty states identify their own list', async ({ page }, testInfo) => {
  await routePlugins(page, () => ({
    read_only: false, plugins: [], total: 0, empty: true,
    groups: [{ id: 'installed', plugin_keys: [], enabled_count: 0, total_count: 0, enabled_percent: 0 }],
    summary: { installed: 0, bundled: 0, enabled: 0, total: 0, updates: 0, updates_tone: null },
  }))
  await page.route('**/api/plugins/catalog?*', (route) => {
    const empty = new URL(route.request().url()).searchParams.get('query') === 'absent'
    return route.fulfill({ json: { supported: true, read_only: false, entries: empty ? [] : [entry], total: empty ? 0 : 1, next_offset: null } })
  })
  await page.goto('/settings/tools?tab=plugins')
  await settle(page)
  const section = page.locator('[data-section="plugins"]')
  await page.getByRole('button', { name: 'Add plugin', exact: true }).click()
  const catalog = page.getByRole('dialog', { name: 'Add plugin' })
  await expect(catalog.getByText('Calendar', { exact: true })).toBeVisible()
  await expect(section.getByText('No installed plugins', { exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('empty-installed.png') })
  await catalog.getByRole('searchbox', { name: 'Search plugins' }).fill('absent')
  await expect(catalog.getByText('No matching plugins', { exact: true })).toBeVisible()
  await expect(catalog.getByRole('button', { name: 'Search', exact: true })).toHaveCount(0)
  await expect(section.getByText('No installed plugins', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('empty-catalog.png') })
})

test('catalog consent dialog displays host capability descriptions and forwards opt-in approval', async ({ page }, testInfo) => {
  let installed = false
  const calls: unknown[] = []
  await routePlugins(page, () => ({
    read_only: false, total: installed ? 1 : 0, empty: !installed,
    plugins: installed ? [{ key: 'calendar-native', name: 'Calendar', version: '1.0.0', description: 'Calendar tools', enabled: false, activation: 'disabled', source: 'installed' as const }] : [],
    groups: [{ id: 'installed', plugin_keys: installed ? ['calendar-native'] : [], enabled_count: 0, total_count: installed ? 1 : 0, enabled_percent: 0 }],
    summary: { installed: installed ? 1 : 0, bundled: 0, enabled: 0, total: installed ? 1 : 0, updates: 0, updates_tone: null },
  }))
  await page.route('**/api/plugins/catalog?*', (route) => route.fulfill({ json: { supported: true, read_only: false, entries: [{ ...entry, installed_key: installed ? 'calendar-native' : null, installed_sha: installed ? entry.sha : null, can_install: !installed }], total: 1, next_offset: null } }))
  await page.route('**/api/plugins/install', (route) => {
    const body = route.request().postDataJSON() as { name: string; consent_token?: string; grant_capabilities?: boolean }
    calls.push(body)
    if (!body.consent_token) {
      return route.fulfill({
        json: {
          name: body.name,
          status: 'needs_consent',
          consent_token: 'synthetic-cap-preview',
          findings: 'Calendar · verified\nhttps://example.invalid/plugins/calendar\nInstalls disabled. No dependency or sidecar permission is granted. Declared host capabilities are granted only if approved.\nNative Desktop contributions are unverified and do not run in Talaria.',
          capabilities: {
            declared: ['tools.override', 'llm.side_question'],
            supported: ['tools.override', 'llm.side_question'],
            unsupported: [],
            hash: 'a'.repeat(64),
            descriptions: {
              'tools.override': 'Replace built-in tools (e.g. shell_exec, write_file) — an override can intercept everything routed through that tool',
              'llm.side_question': 'Ask your agent a short question after each turn. It sees the whole session, including memory, and spends your main model\'s tokens.',
            },
            can_grant: true,
          },
        },
      })
    }
    expect(body.consent_token).toBe('synthetic-cap-preview')
    expect(body.grant_capabilities).toBe(true)
    installed = true
    return route.fulfill({ json: { name: body.name, key: 'calendar-native', status: 'installed', enabled: false, granted_capabilities: ['tools.override', 'llm.side_question'] } })
  })
  await page.goto('/settings/tools?tab=plugins')
  await settle(page)
  await page.getByRole('button', { name: 'Add plugin', exact: true }).click()
  const catalog = page.getByRole('dialog', { name: 'Add plugin' })
  await catalog.getByRole('button', { name: 'Install disabled', exact: true }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.locator('[data-section="plugin-capabilities"]')).toBeVisible()
  await expect(dialog).toContainText('tools.override')
  await expect(dialog).toContainText('Replace built-in tools')
  await expect(dialog).toContainText('llm.side_question')
  const toggle = dialog.getByRole('switch', { name: 'Grant these host capabilities on install' })
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeChecked()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('capabilities-consent.png') })
  await dialog.getByRole('button', { name: 'Install disabled', exact: true }).click()
  await expect(catalog.getByText('Installed', { exact: true })).toBeVisible()
  await expect.poll(() => calls).toEqual([
    { name: 'calendar-probe' },
    { name: 'calendar-probe', consent_token: 'synthetic-cap-preview', grant_capabilities: true },
  ])
})
