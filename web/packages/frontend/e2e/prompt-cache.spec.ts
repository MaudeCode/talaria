import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { bootDemoServer, DEMO_SESSION_ID } from './demo-server'
import { expect, expectNoOverflow, test } from './fixtures'

const shots = process.env.TOUR_SHOTS
test.use({ serviceWorkers: 'block', video: shots ? 'on' : 'off' })

test('a closed context chip follows the session stream while idle', async ({ page }, info) => {
  const { server, sidecar } = await bootDemoServer()
  const url = `${server.base}/session/${DEMO_SESSION_ID}`
  let deadline: number | undefined
  sidecar.respond('chat.prompt_cache', () => deadline === undefined ? {} : { prompt_cache_warm_until: deadline })
  const status = () => page.locator('.composer-right [title^="Prompt cache"]')
  const setCache = (value: number) => {
    deadline = value
    server.deps.channels.emit(DEMO_SESSION_ID, 'session-updated', { session_id: DEMO_SESSION_ID, source: 'prompt_cache' }, 'default')
  }
  const capture = async (name: string) => {
    if (!shots) return
    mkdirSync(shots, { recursive: true })
    await page.screenshot({ path: join(shots, `${name}.png`) })
  }
  try {
    const chat = await server.deps.sessionStore.get(DEMO_SESSION_ID)
    chat.last_prompt_tokens = 48_200
    chat.context_length = 200_000
    await server.deps.sessionStore.save(chat)
    await page.goto(url)
    await expect(page.getByText('Filed two tickets and ordered them so they cannot conflict.')).toBeVisible()
    await expect.poll(() => server.deps.channels.subscriberCount(DEMO_SESSION_ID)).toBe(1)
    await expect(status()).toHaveCount(0)
    await capture(`cache-before-${info.project.name}`)

    setCache(Math.floor(Date.now() / 1000) + 240)
    await expect(status()).toHaveAttribute('title', /^Prompt cache live for /)
    await expect(status()).toBeInViewport({ ratio: 1 })
    await expect(page.locator('#ctxPopup')).toHaveCount(0)
    await capture(`cache-live-${info.project.name}`)
    if (shots && info.project.name === 'desktop') {
      await expectNoOverflow(page, 'cache-live', async (name) => {
        await expect(status()).toBeInViewport({ ratio: 1 })
        await capture(name)
      })
    }

    setCache(0)
    await expect(status()).toHaveAttribute('title', 'Prompt cache cold')
    await capture(`cache-cold-${info.project.name}`)
    await page.locator('#msg').fill('/usage')
    await page.locator('#btnSend').click()
    await expect(page.getByText(/\bin · .* out.*Prompt cache cold/)).toBeVisible()

    if (shots) {
      await page.goto(`${server.base}/settings/appearance`)
      await page.locator('#main [data-theme-val="light"]').click()
      deadline = Math.floor(Date.now() / 1000) + 240
      await page.goto(url)
      await expect(page.locator('html')).not.toHaveClass(/\bdark\b/)
      await expect(status()).toBeInViewport({ ratio: 1 })
      await capture(`cache-live-light-${info.project.name}`)
    }
  } finally { await page.goto('about:blank').catch(() => undefined); await server.close() }
})
