import { bootServer, saveHandles, stopAndRethrow } from './server'

export const E2E_PASSWORD = 'e2e-password-123'
export const E2E_PROXY_USER_HEADER = 'X-E2E-Proxy-User'

export default async function globalSetup(): Promise<void> {
  // streamdown-copy.spec.ts loads this server as http://talaria.test (an insecure origin), like a LAN hostname install.
  const open = await bootServer(process.env.HERMES_E2E_BASE_URL!, { TALARIA_WEB_ALLOWED_HOSTS: 'talaria.test' })
  try {
    // The auth server also trusts an identity header from loopback proxies; only auth.spec.ts's proxy sends one (TAL-2930).
    const trusted = { TALARIA_WEB_TRUSTED_AUTH_HEADER: E2E_PROXY_USER_HEADER, TALARIA_WEB_TRUSTED_PROXY_CIDRS: '127.0.0.1/32' }
    saveHandles([open, await bootServer(process.env.HERMES_E2E_AUTH_BASE_URL!, { TALARIA_WEB_PASSWORD: E2E_PASSWORD, ...trusted })])
  } catch (err) {
    // No handle file exists yet, so teardown cannot stop this server; left running, it would fail every later run on this port.
    await stopAndRethrow([open], err)
  }
}
