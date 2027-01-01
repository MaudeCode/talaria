import { beforeEach, describe, expect, it } from 'vitest'
import { configureClient, resetClientForTests } from '../api/client'
import { checkExternalLink } from '../api/endpoints'
import { resetAppRootForTests } from '../lib/appRoot'
import { contractTransport, type ContractRoutes } from './contractTransport'
import { callRealEndpoints } from './endpoints'

const answer: ContractRoutes = { 'settings.linkCheck': ({ url }) => ({ opens_directly: false, host: new URL(url).hostname }) }

beforeEach(() => callRealEndpoints())
beforeEach(() => {
  resetAppRootForTests()
  resetClientForTests()
})

describe('contractTransport', () => {
  it('answers a request and a response that both match the route contract', async () => {
    configureClient({ transport: contractTransport(answer) })
    await expect(checkExternalLink('https://example.com/a')).resolves.toEqual({ opens_directly: false, host: 'example.com' })
  })

  it.each([
    ['a request body that fails the input schema', answer, () => checkExternalLink(`https://example.com/${'a'.repeat(16_384)}`), 'settings.linkCheck request fails its contract'],
    ['a response that fails the output schema', { 'settings.linkCheck': () => ({ opens_directly: 'yes', host: null }) } as unknown as ContractRoutes, () => checkExternalLink('https://example.com/a'), 'settings.linkCheck response fails its contract'],
  ])('refuses %s', async (_name, routes, call, reason) => {
    configureClient({ transport: contractTransport(routes) })
    await expect(call()).rejects.toThrow(reason)
  })

  it('refuses a route the contract does not define instead of answering 404', async () => {
    const transport = contractTransport(answer)
    const request = (path: string) => transport({ url: new URL(path, 'http://localhost/'), method: 'GET', headers: new Headers(), credentials: 'include' })
    await expect(request('/api/bootstrap')).resolves.toHaveProperty('status', 200)
    await expect(request('/api/not-a-route')).rejects.toThrow('No contract route for GET /api/not-a-route')
  })
})
