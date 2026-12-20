import type { Page, TestInfo } from '@playwright/test'
import { expect, settle, test } from './fixtures'

test.use({ serviceWorkers: 'block' })

const model = { id: 'gpt-oss:120b', label: 'gpt-oss 120b', provider_id: 'ollama-cloud', bare_id: 'gpt-oss:120b' }
const reading = { source: 'offpeak-bekci', name: 'Off-Peak Watch', status: 'available', window: 'peak', next_window: 'off_peak', next_change_at: '2030-01-01T18:00:00Z', seconds_to_change: 90, pending: 3, approved: 1, read_at: '2030-01-01T17:58:30Z' }
const unknown = { ...reading, status: 'unavailable', window: null, next_window: null, next_change_at: null, seconds_to_change: null, pending: null, approved: null, read_at: null }

/** A chat on an Ollama Cloud model with the quota chip on, whose server answers `offPeak()` on every quota read. */
async function openChat(page: Page, offPeak: () => unknown): Promise<void> {
  const settings = { ...await (await page.request.get('/api/settings')).json() as object, show_quota_chip: true }
  await page.route('**/api/settings', (route) => route.request().method() === 'GET' ? route.fulfill({ json: settings }) : route.fallback())
  await page.route('**/api/models', (route) => route.fulfill({ json: { default_model: model.id, default_option_id: model.id, groups: [{ provider: 'Ollama Cloud', provider_id: 'ollama-cloud', models: [model] }] } }))
  await page.route('**/api/provider/quotas*', (route) => route.fulfill({ json: {
    version: 1, computed_at: '2030-01-01T17:58:30Z', scope_id: 'test-scope', profile_id: 'default', active_provider: 'ollama-cloud', requested_source_id: null, missing_source: false,
    sources: [], composer: null, off_peak: offPeak(),
  } }))
  const created = await page.request.post('/api/session/new', { data: {} })
  expect(created.ok()).toBe(true)
  const { session } = await created.json() as { session: { session_id: string } }
  await page.route('**/api/session?**', async (route) => {
    const response = await route.fetch()
    const body = await response.json() as { session: Record<string, unknown> }
    await route.fulfill({ response, json: { ...body, session: { ...body.session, model: model.id, model_provider: 'ollama-cloud', model_option_id: model.id } } })
  })
  await page.goto(`/session/${session.session_id}`); await settle(page)
}

/** The chip, or on the phone the overflow panel's row, whose accessible name carries the label. */
async function chip(page: Page, info: TestInfo) {
  if (info.project.name !== 'mobile') return page.locator('#composerQuotaChip')
  // The phone composer folds its chips into the config panel once a draft makes it refit.
  await page.locator('#msg').fill('Synthetic draft')
  if (!await page.locator('#composerMobileConfigPanel').isVisible()) await page.locator('#composerMobileConfigBtn').click()
  return page.locator('#composerMobileConfigPanel').getByRole('group', { name: /^Provider quota:/ })
}

const setVisibility = (page: Page, state: 'visible' | 'hidden') => page.evaluate((value) => {
  Object.defineProperty(document, 'visibilityState', { value, configurable: true })
  document.dispatchEvent(new Event('visibilitychange'))
}, state)

test('the composer chip counts down to the server\'s off-peak change only while the page is visible, then reads it again (TAL-1357)', async ({ page }, info) => {
  let answer: unknown = reading
  await page.clock.install()
  await openChat(page, () => answer)
  const control = await chip(page, info)
  await expect(control).toHaveAccessibleName('Provider quota: Off-peak in 2m')
  if (info.project.name !== 'mobile') await control.click()
  const detail = info.project.name === 'mobile' ? control : page.getByRole('dialog', { name: 'Provider quota' })
  await expect(detail.locator('[data-off-peak="available"]')).toContainText('3 awaiting approval · 1 approved')
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ animations: 'disabled', path: info.outputPath('off-peak-detail.png') })
  await page.clock.runFor(31_000)
  await expect(control).toHaveAccessibleName('Provider quota: Off-peak in 1m')
  // Hidden, the countdown holds; the reading the server gives next is the off-peak window.
  answer = { ...reading, window: 'off_peak', next_window: 'peak', next_change_at: '2030-01-02T12:00:00Z', seconds_to_change: 18 * 3600, read_at: '2030-01-01T18:00:00Z' }
  await setVisibility(page, 'hidden')
  await page.clock.runFor(60_000)
  await expect(control).toHaveAccessibleName('Provider quota: Off-peak in 1m')
  await setVisibility(page, 'visible')
  await expect(control).toHaveAccessibleName('Provider quota: Off-peak for 18h')
  await page.screenshot({ animations: 'disabled', path: info.outputPath('off-peak-after-change.png') })
})

test('the chip says an enabled plugin\'s off-peak hours are unknown (TAL-1357)', async ({ page }, info) => {
  await openChat(page, () => unknown)
  const control = await chip(page, info)
  await expect(control).toHaveAccessibleName('Provider quota: Off-peak hours unknown')
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ animations: 'disabled', path: info.outputPath('off-peak-unknown.png') })
})
