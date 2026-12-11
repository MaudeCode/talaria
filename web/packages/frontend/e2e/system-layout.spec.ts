import { expect, settle, test } from './fixtures'
import { behindTarget, updateTarget } from '../src/test/fixtures'

// Service-worker requests bypass page routing; these fixtures own every response.
test.use({ serviceWorkers: 'block' })

test('failed checks keep both update paths aligned', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**/api/updates/check', (route) => route.fulfill({ json: {
    cached: false,
    webui: updateTarget('check_failed', 'check_failed', { behind: null, manual_update: true, manual_link: true, error: 'GitHub answered 404', current_version: 'web-v1.0.0-46-g8c2d4c2-dirty' }),
    agent: updateTarget('check_failed', 'check_failed', { behind: null, error: 'fetch failed: git fetch origin --tags --force timed out after 15s', current_version: '0.21.3' }),
  } }))
  await page.goto('/settings/system')
  await settle(page)
  const web = page.locator('[data-update-path="systemWebPath"] ol')
  const agent = page.locator('[data-update-path="systemAgentPath"] ol')
  await expect(web).toBeVisible()
  const [a, b] = await Promise.all([web.boundingBox(), agent.boundingBox()])
  expect(Math.abs((a?.y ?? 0) - (b?.y ?? 1))).toBeLessThan(1)
  await page.screenshot({ path: testInfo.outputPath('system-failed-aligned.png') })
})

// The phone stacks the two paths in one column, where they could run together; SystemSection.test.tsx owns their behaviour.
test('System page keeps Web and Agent update paths separate at 390px', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'the stacked phone column is the layout at risk')
  await page.setViewportSize({ width: 390, height: 1500 })
  await page.route('**/api/settings', (route) => route.fulfill({ json: {
    update_channel: 'stable', update_channels: ['stable', 'nightly', 'experimental'], agent_update_channel: 'main', agent_update_channels: ['stable', 'canary', 'main'], agent_channel_selectable: true, check_for_updates: true, auto_apply_updates: false,
    webui_version: 'web-v1.2.3', agent_version: 'v2026.9.21',
  } }))
  await page.route('**/api/updates/check', (route) => route.fulfill({ json: {
    cached: false,
    webui: updateTarget('release_ready', 'available', { behind: 1, release_based: true, current_version: 'web-v1.2.3', latest_version: 'web-v1.3.0', install_kind: 'npm', no_git: true, manual_update: false, can_apply: true, target_version: 'web-v1.3.0', summary_available: true }),
    agent: behindTarget(14, { release_based: false, current_version: 'v2026.9.21', latest_version: 'main', figure_tone: 'warning' }),
  } }))
  await page.goto('/settings/system')
  await settle(page)
  // Two separate paths, each with its own heading, installed version and channel, the Web path stacked above the Agent's.
  const web = page.locator('[data-update-path="systemWebPath"]')
  const agent = page.locator('[data-update-path="systemAgentPath"]')
  await expect(web).toHaveAccessibleName('Talaria Web')
  await expect(agent).toHaveAccessibleName('Hermes Agent')
  await expect(web).toContainText('web-v1.2.3')
  await expect(agent).toContainText('v2026.9.21')
  await expect(web.getByRole('combobox', { name: 'Web update channel' })).toBeVisible()
  await expect(agent.getByRole('combobox', { name: 'Agent update channel' })).toBeVisible()
  await expect(web.getByRole('combobox')).toHaveCount(1)
  await expect(agent.getByRole('combobox')).toHaveCount(1)
  const [webBox, agentBox] = await Promise.all([web.boundingBox(), agent.boundingBox()])
  expect(webBox!.y + webBox!.height).toBeLessThanOrEqual(agentBox!.y)
  const automatic = page.getByRole('switch', { name: 'Summarize updates with AI', exact: true })
  await expect(automatic).toBeVisible()
  await expect(automatic).toBeChecked()
  await expect(automatic).toHaveCSS('opacity', '1')
  expect(await automatic.boundingBox()).toMatchObject({ width: 32, height: 18 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('system.png') })
  await page.getByRole('button', { name: 'About Install Web updates automatically', exact: true }).click()
  await expect(page.getByText('Hermes Agent is never updated automatically', { exact: false })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('system-help.png') })
})

test('help buttons keep a 44px touch target around the small icon', async ({ page }) => {
  await page.goto('/settings/system')
  await settle(page)
  const help = page.getByRole('button', { name: 'About Install Web updates automatically', exact: true })
  const box = await help.boundingBox()
  if (!box) throw new Error('help button not rendered')
  // Points 10px beyond each visible edge still land on the button.
  const hits = await page.evaluate(({ x, y, w, h }) => [[x - 10, y + h / 2], [x + w + 10, y + h / 2], [x + w / 2, y - 10], [x + w / 2, y + h + 10]]
    .map(([px, py]) => document.elementFromPoint(px!, py!)?.closest('button')?.getAttribute('aria-label') ?? null), { x: box.x, y: box.y, w: box.width, h: box.height })
  expect(hits).toEqual(Array(4).fill('About Install Web updates automatically'))
})
