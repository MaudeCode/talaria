import { expect, settle, test } from './fixtures'
import { routePlugins } from './plugins'

test.use({ serviceWorkers: 'block' })

test('plugin filter narrows the installed list and each description keeps to one line (TAL-2082)', async ({ page }, testInfo) => {
  const long = 'Connects the agent to a synthetic calendar service so it can read, create and move events, answer availability questions and send invitations on your behalf'
  const plugins = Array.from({ length: 12 }, (_, i) => ({ key: `plugin-${i}`, name: `Plugin ${i}`, version: '1.0.0', kind: 'standalone', enabled: true, source: 'installed' as const, description: i === 3 ? `${long} with MAILBOX access` : long }))
  // The server's answer to each filter: the matching rows, listed in the Installed group by name.
  const matched: Record<string, string[]> = {
    '': ['plugin-0', 'plugin-1', 'plugin-10', 'plugin-11', 'plugin-2', 'plugin-3', 'plugin-4', 'plugin-5', 'plugin-6', 'plugin-7', 'plugin-8', 'plugin-9'],
    mailbox: ['plugin-3'], 'PLUGIN 1': ['plugin-1', 'plugin-10', 'plugin-11'], 'nothing like this': [],
  }
  await routePlugins(page, (q) => {
    const keys = matched[q] ?? []
    return {
      read_only: false, plugins: plugins.filter((row) => keys.includes(row.key)), total: 12, empty: false,
      groups: q && !keys.length ? [] : [{ id: 'installed', plugin_keys: keys, enabled_count: 12, total_count: 12, enabled_percent: 100 }],
      summary: { installed: 12, bundled: 0, enabled: 12, total: 12, updates: 0, updates_tone: null },
    }
  })
  await page.route('**/api/settings', async (route) => route.request().method() === 'GET' ? route.fulfill({ json: { ...await (await route.fetch()).json(), agent_approvals: true } }) : route.continue())
  await page.goto('/settings/tools?tab=plugins')
  await settle(page)
  const section = page.locator('[data-section="plugins"]')
  const rows = section.locator('[data-plugin]')
  await expect(rows).toHaveCount(12)
  await expect(page.getByRole('region', { name: 'Agent permissions' })).toBeVisible()
  const description = rows.first().getByText(long, { exact: true })
  await expect(description).toHaveAttribute('title', long)
  const lineHeight = await description.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight))
  expect((await description.boundingBox())!.height).toBeLessThanOrEqual(lineHeight + 1)
  if (testInfo.project.name === 'desktop') for (const height of await rows.evaluateAll((els) => els.map((el) => el.firstElementChild!.getBoundingClientRect().height))) expect(height).toBeLessThanOrEqual(48)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('plugins.png') })
  const filter = section.getByRole('searchbox', { name: 'Filter plugins' })
  await filter.fill('mailbox')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toHaveAttribute('data-plugin', 'plugin-3')
  await filter.fill('PLUGIN 1')
  await expect(rows).toHaveCount(3)
  await page.screenshot({ path: testInfo.outputPath('plugins-filtered.png') })
  await filter.fill('nothing like this')
  await expect(rows).toHaveCount(0)
  await expect(section.getByText('No plugins match')).toBeVisible()
  await filter.fill('')
  await expect(rows).toHaveCount(12)
})
