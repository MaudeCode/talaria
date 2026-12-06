import { createServer, request as forward } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import { expect, settle, test } from './fixtures'
import { E2E_PASSWORD, E2E_PROXY_USER_HEADER } from './global-setup'

const AUTH = () => process.env.HERMES_E2E_AUTH_BASE_URL!
/** Anchored at the auth origin: the login URL itself (`/login?next=/settings/appearance`) must not match. */
const authUrl = (path: string) => new RegExp(`^${AUTH().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${path}$`)

test.describe('password auth', () => {
  test('protected routes redirect to login and back', async ({ page }) => {
    await page.goto(`${AUTH()}/settings/appearance`)
    await settle(page)
    await expect(page).toHaveURL(/\/login\?next=/)
    await page.locator('#pw').fill('wrong')
    await page.getByRole('button', { name: /sign in/i }).click()
    await expect(page.getByRole('alert')).toBeVisible()
    await page.locator('#pw').fill(E2E_PASSWORD)
    await page.getByRole('button', { name: /sign in/i }).click()
    await expect(page).toHaveURL(authUrl('/settings/appearance'))
    await settle(page)
  })

  test('the login page rejects an off-origin next target', async ({ page }) => {
    await page.goto(`${AUTH()}/login?next=https://evil.example/`)
    await settle(page)
    await page.locator('#pw').fill(E2E_PASSWORD)
    await page.getByRole('button', { name: /sign in/i }).click()
    await expect(page).toHaveURL(authUrl('/?'))
  })

  test('the login and onboarding pages do not load the Markdown renderer (TAL-1693)', async ({ page }) => {
    const chunks: string[] = []
    page.on('request', (req) => { if (/\/MarkdownRenderer-[^/]*\.js$/.test(new URL(req.url()).pathname)) chunks.push(req.url()) })
    await page.goto(`${AUTH()}/login`)
    await settle(page)
    await expect(page.locator('#pw')).toBeVisible()
    await page.goto('/onboarding')
    await settle(page)
    expect(chunks).toEqual([])
  })

  test('API requests without a session are refused', async ({ request }) => {
    const res = await request.get(`${AUTH()}/api/settings`)
    expect(res.status()).toBe(401)
    const boot = await request.get(`${AUTH()}/api/bootstrap`)
    expect(boot.status()).toBe(200)
    const body = await boot.json() as { auth: { auth_enabled: boolean; logged_in: boolean } }
    expect(body.auth).toMatchObject({ auth_enabled: true, logged_in: false })
  })
})

/** TAL-1075: serve the auth server under `/mount/` through a proxy that strips the prefix, as subpath installs do. */
async function mountProxy(target: string, identity: Record<string, string> = {}): Promise<{ url: string; close: () => Promise<void> }> {
  const upstream = new URL(target)
  const server = createServer((req, res) => {
    const path = req.url ?? '/'
    if (path !== '/mount' && !path.startsWith('/mount/')) { res.writeHead(404).end(); return }
    const proxied = forward({ host: upstream.hostname, port: upstream.port, method: req.method, path: path.slice('/mount'.length) || '/', headers: { ...req.headers, ...identity } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers)
      up.pipe(res)
    })
    proxied.on('error', () => { res.writeHead(502).end() })
    req.pipe(proxied)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(port)}/mount`, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) }) }
}

test.describe('password auth under a subpath mount', () => {
  let proxy: Awaited<ReturnType<typeof mountProxy>>
  test.beforeAll(async () => { proxy = await mountProxy(AUTH()) })
  test.afterAll(async () => { await proxy.close() })

  test('a server-issued stripped target lands under the mount once', async ({ page }) => {
    await page.goto(`${proxy.url}/settings/appearance`)
    await settle(page)
    await expect(page).toHaveURL(/\/mount\/login\?next=%2Fsettings%2Fappearance$/)
    await page.locator('#pw').fill(E2E_PASSWORD)
    await page.getByRole('button', { name: /sign in/i }).click()
    await expect(page).toHaveURL(`${proxy.url}/settings/appearance`)
    await settle(page)
  })

  test('a page-issued prefixed target lands under the mount once', async ({ page }) => {
    await page.goto(`${proxy.url}/login?next=${encodeURIComponent('/mount/settings/tools?tab=plugins')}`)
    await settle(page)
    await page.locator('#pw').fill(E2E_PASSWORD)
    await page.getByRole('button', { name: /sign in/i }).click()
    await expect(page).toHaveURL(`${proxy.url}/settings/tools?tab=plugins`)
    await settle(page)
    await expect(page).toHaveURL(`${proxy.url}/settings/tools?tab=plugins`)
  })
})

/** TAL-2930: an authentication proxy that keeps sending the same user after Talaria's Sign Out. */
test.describe('trusted-proxy sign-out under a subpath mount', () => {
  let proxy: Awaited<ReturnType<typeof mountProxy>>
  test.beforeAll(async () => { proxy = await mountProxy(AUTH(), { [E2E_PROXY_USER_HEADER.toLowerCase()]: 'e2e-proxy-user' }) })
  test.afterAll(async () => { await proxy.close() })

  const signOut = async (page: Page) => {
    await page.goto(`${proxy.url}/settings/access`)
    await settle(page)
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page).toHaveURL(`${proxy.url}/login`)
    await settle(page)
  }

  test('Sign Out stays on the login page until the browser deliberately signs in again', async ({ page }) => {
    await signOut(page)
    await page.reload()
    await settle(page)
    await expect(page).toHaveURL(`${proxy.url}/login`)
    await expect(page.locator('#pw')).toBeVisible()

    // Returning to the app through the proxy signs in again; the login page still keeps its form for this browser.
    await page.getByRole('link', { name: 'Continue with proxy sign-in' }).click()
    await expect(page).toHaveURL(`${proxy.url}/`)
    await settle(page)
    await page.goto(`${proxy.url}/login`)
    await settle(page)
    await expect(page.locator('#pw')).toBeVisible()

    // A password sign-in ends the window: the login page sends this browser into the app again.
    await page.locator('#pw').fill(E2E_PASSWORD)
    await page.getByRole('button', { name: /sign in/i }).click()
    await expect(page).toHaveURL(`${proxy.url}/`)
    await page.goto(`${proxy.url}/login`)
    await expect(page).toHaveURL(`${proxy.url}/`)
    await settle(page)
  })

  test('Sign Out follows the proxy logout page the server returns', async ({ page }) => {
    const proxyLogout = 'https://sso.talaria.test/logout'
    await page.route(proxyLogout, (route) => route.fulfill({ contentType: 'text/html', body: '<p>Signed out of the proxy</p>' }))
    await page.route('**/api/auth/logout', async (route) => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...(await response.json() as object), trusted_logout_url: proxyLogout } })
    })
    await page.goto(`${proxy.url}/settings/access`)
    await settle(page)
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page).toHaveURL(proxyLogout)
  })
})
