import { expect, settle, test } from './fixtures'

test.use({ serviceWorkers: 'block' })

// TAL-1639: the server files cron and webhook rows under its Scheduled and Webhook groups; the sidebar shows them as disclosures.
// TAL-3121: every group the server marks collapsible is one, a discovered plugin source's (Cowtail) included.
test('Scheduled, Webhook and discovered-source sessions sit in collapsed disclosures with a View all list', async ({ page }, info) => {
  const now = Math.floor(Date.now() / 1000)
  const base = { is_streaming: false, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_rename: true, can_move: true, can_duplicate: true, can_share: true, is_messaging_session: false }
  const chat = (id: string, title: string, ago: number) => ({ ...base, session_id: id, title, sort_ts: now - ago, source_kind: 'webui', sidebar_group: 'recent' })
  const cron = Array.from({ length: 7 }, (_, i) => ({ ...base, session_id: `cron_daily_${String(i)}`, title: `Daily digest ${String(i + 1)}`, sort_ts: now - 3600 * (i + 1), source_kind: 'cron', read_only: true, sidebar_group: 'scheduled' }))
  const hooks = [{ ...base, session_id: 'hook-deploy', title: 'Deploy hook', sort_ts: now - 7200, source_kind: 'webhook', read_only: true, sidebar_group: 'webhook' }]
  const cow = Array.from({ length: 6 }, (_, i) => ({ ...base, session_id: `cow_${String(i)}`, title: `Cowtail alert ${String(i + 1)}`, sort_ts: now - 3600 * (i + 1), source_kind: 'other', read_only: true, sidebar_group: 'source:cowtail', source_display_id: 'source:cowtail' }))
  const group = (kind: string, title: string, count: number, truncated = false) => ({ kind, title, collapsible: true, count, truncated, source_id: kind === 'scheduled' ? 'cron' : kind })
  await page.route(/\/api\/sessions(\?|$)/, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), sessions: [chat('chat-plan', 'Plan the release', 60), chat('chat-notes', 'Meeting notes', 600), ...cron, ...hooks, ...cow],
      scheduled_session_count: 7, scheduled_sessions_truncated: false, webhook_session_count: 1, webhook_sessions_truncated: false,
      sidebar_groups: [{ kind: 'recent', title: 'Recents' }, group('scheduled', 'Scheduled', 7), group('webhook', 'Webhooks', 1), group('source:cowtail', 'Cowtail', 6, true)] } })
  })
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: { ...chat('chat-plan', 'Plan the release', 60), messages: [] } } }))
  await page.goto('/session/chat-plan')
  await settle(page)
  if (await page.locator('#btnHamburger').isVisible()) await page.locator('#btnHamburger').click()

  const scheduled = page.getByRole('button', { name: /Scheduled sessions/ })
  const webhook = page.getByRole('button', { name: /Webhook sessions/ })
  await expect(scheduled).toHaveAttribute('aria-expanded', 'false')
  await expect(webhook).toHaveAttribute('aria-expanded', 'false')
  await expect(scheduled).toContainText('7')
  const cowtail = page.getByRole('button', { name: /Cowtail/ })
  await expect(cowtail).toHaveAttribute('aria-expanded', 'false')
  await expect(cowtail).toContainText('6+')
  await expect(page.locator('[data-sid="cron_daily_0"]')).toBeHidden()
  await expect(page.locator('[data-sid="cow_0"]')).toBeHidden()
  await expect(page.locator('[data-sid="chat-notes"]')).toBeVisible()
  await page.screenshot({ path: info.outputPath('collapsed.png') })

  await scheduled.click()
  await expect(page.locator('[data-sid^="cron_daily_"]:visible')).toHaveCount(5)
  await page.screenshot({ path: info.outputPath('expanded.png') })

  await cowtail.click()
  await expect(page.locator('[data-sid^="cow_"]:visible')).toHaveCount(5)
  await page.getByRole('button', { name: 'View all' }).nth(1).click()
  const cowtailAll = page.getByRole('dialog', { name: 'Cowtail' })
  await expect(cowtailAll.locator('[data-sid]')).toHaveCount(6)
  await page.screenshot({ path: info.outputPath('view-all-cowtail.png') })
  await page.keyboard.press('Escape')
  await expect(cowtailAll).toBeHidden()

  await page.getByRole('button', { name: 'View all' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Scheduled sessions' })
  await expect(dialog.locator('[data-sid]')).toHaveCount(7)
  await page.screenshot({ path: info.outputPath('view-all.png') })
  // A row's action menu opens above the dialog and takes clicks (Playwright's trial click fails on an occluded target).
  // Touch layouts hide the row action buttons, so the pointer check runs on desktop.
  if (info.project.name !== 'desktop') return
  const row = dialog.locator('[data-sid="cron_daily_6"]')
  await row.hover()
  await row.locator('.session-actions-trigger').click()
  await page.getByRole('menuitem').first().click({ trial: true, timeout: 2000 })
})
