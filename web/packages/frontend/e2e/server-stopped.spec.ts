import type { BrowserContext, Locator } from '@playwright/test'
import { expect, settle, test } from './fixtures'

// Service-worker requests bypass page routing; these tests own every API answer.
test.use({ serviceWorkers: 'block' })

/** Every API request in the context fails without an HTTP answer while `down` is set; otherwise the real server answers. */
async function serveApi(context: BrowserContext) {
  const start = Date.now()
  await context.clock.install({ time: start })
  const api = { down: false, pause: () => context.clock.pauseAt(start + 60_000) }
  await context.route('**/api/**', (route) => (api.down ? route.abort('connectionrefused') : route.fallback()))
  return api
}

/** Render both tabs without letting either reach its next automatic health check. */
async function expectBroadcast(context: BrowserContext, overlays: Locator[], stopped: boolean) {
  let frames = 0
  await expect.poll(async () => {
    if (frames++ < 30) await context.clock.runFor(16)
    return Promise.all(overlays.map((overlay) => overlay.isVisible()))
  }).toEqual([stopped, stopped])
}

/** The refused requests are these tests' subject; their console noise is expected. */
const dropRefused = (errors: string[]) => errors.splice(0, errors.length, ...errors.filter((e) => !/ERR_CONNECTION_REFUSED|Failed to load resource/.test(e)))

test('an unreachable server covers every open tab and clears in all of them on recovery', async ({ page, context, errors }, testInfo) => {
  const api = await serveApi(context)
  const other = await context.newPage()
  await page.goto('/settings/system')
  await other.goto('/')
  await Promise.all([settle(page), settle(other)])
  const overlay = page.getByRole('alertdialog', { name: 'Server stopped' })
  const otherOverlay = other.getByRole('alertdialog', { name: 'Server stopped' })
  await expect(overlay).toHaveCount(0)

  api.down = true
  await api.pause()
  await expect.poll(async () => {
    await context.clock.runFor(1_000)
    return Promise.all([overlay.isVisible(), otherOverlay.isVisible()])
  }).toEqual([true, true])
  await expect(overlay.getByRole('button', { name: 'Retry' })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('server-stopped.png') })

  api.down = false
  await overlay.getByRole('button', { name: 'Retry' }).click()
  await expectBroadcast(context, [overlay, otherOverlay], false)
  await context.clock.resume()
  await expect(overlay).toHaveCount(0)
  await expect(otherOverlay).toHaveCount(0)
  dropRefused(errors)
})

test('stopping the server from Settings shows the overlay in every open tab at once', async ({ page, context, errors }) => {
  const api = await serveApi(context)
  await context.route('**/api/shutdown', (route) => { api.down = true; return route.fulfill({ json: { status: 'shutting_down' } }) })
  const other = await context.newPage()
  await page.goto('/settings/system')
  await other.goto('/')
  await Promise.all([settle(page), settle(other)])

  await page.getByRole('button', { name: 'Stop server', exact: true }).click()
  await api.pause()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop server', exact: true }).click()
  await expectBroadcast(context, [page, other].map((tab) => tab.getByRole('alertdialog', { name: 'Server stopped' })), true)
  dropRefused(errors)
})
