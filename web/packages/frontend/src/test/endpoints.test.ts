import { afterAll, expect, it } from 'vitest'
import { fetchSettings } from '../api/endpoints'
import { replaceEndpoints, resetEndpoints } from './endpoints'

const expectUnreplaced = () => {
  expect(fetchSettings).not.toHaveBeenCalled()
  expect(() => fetchSettings()).toThrow('api/endpoints fetchSettings was called without a replacement')
}

// Both tests leave a replacement behind, so in either order the later one proves that the earlier one's ended.
it.each(['one', 'another'])('ends the replacement of %s test before the next, where the function fails by name again', async (bot_name) => {
  expectUnreplaced()
  replaceEndpoints({ fetchSettings: () => Promise.resolve({ bot_name }) })
  await expect(fetchSettings()).resolves.toEqual({ bot_name })
  expect(fetchSettings).toHaveBeenCalled()
})

// Only setup's hook ran since the last test. The next file of a shared worker starts from what this reads.
afterAll(() => {
  expectUnreplaced()
  resetEndpoints()
})
