import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { FileAccessErrorSchema, workspacesContract } from './routes/workspaces.js'

it('publishes a file read\'s byte actions and the access verdict for a failed load (TAL-2652)', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../../contracts/fixtures/file-access.json', import.meta.url), 'utf8')) as Record<string, unknown>
  const read = workspacesContract.files.read['~orpc'].outputSchema!
  const access = workspacesContract.files.access['~orpc'].outputSchema!
  expect(read.parse(fixture.read_served)).toMatchObject({ download_allowed: true, open_allowed: true })
  expect(FileAccessErrorSchema.parse(fixture.read_refused)).toMatchObject({ access_error: 'not_found', download_allowed: false })
  expect(access.parse(fixture.verdict_served)).toEqual({ access_error: null, download_allowed: true, open_allowed: true })
  expect(access.parse(fixture.verdict_refused)).toMatchObject({ access_error: 'forbidden', download_allowed: false })
  // A refusal never allows a byte action; a verdict names its kind or null, never a guess.
  expect(FileAccessErrorSchema.safeParse({ ...(fixture.read_refused as object), download_allowed: true }).success).toBe(false)
  expect(access.safeParse({ access_error: 'unauthorized', download_allowed: false, open_allowed: false }).success).toBe(false)
})
