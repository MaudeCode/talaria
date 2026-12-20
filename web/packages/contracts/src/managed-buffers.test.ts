import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { DirListingSchema, FileContentSchema } from './views.js'
import { workspacesContract } from './routes/workspaces.js'

it('publishes explicit managed identity, permissions and unconditional write semantics', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../../contracts/fixtures/managed-buffers.json', import.meta.url), 'utf8')) as { listing: unknown; content: unknown; unavailable: unknown }
  expect(DirListingSchema.parse(fixture.listing)).toMatchObject({ source: 'managed', write_semantics: 'unconditional', entries: [{ read_only: false }] })
  expect(FileContentSchema.parse(fixture.content)).toMatchObject({ source: 'managed', read_only: false, content: 'original', preview: 'text', download_allowed: false })
  expect(DirListingSchema.parse(fixture.unavailable)).toMatchObject({ source: 'managed', unavailable: true })
})

it('allows source=local only on read-only files.read and rejects it on list and save (TAL-3093)', () => {
  const readInput = workspacesContract.files.read['~orpc'].inputSchema!
  const readOutput = workspacesContract.files.read['~orpc'].outputSchema!
  const listInput = workspacesContract.files.list['~orpc'].inputSchema!
  const saveInput = workspacesContract.files.save['~orpc'].inputSchema!

  expect(readInput.safeParse({ session_id: 's1', path: '/hermes/SOUL.md', source: 'local' }).success).toBe(true)
  expect(readOutput.safeParse({
    source: 'local',
    read_only: true,
    path: '/hermes/SOUL.md',
    name: 'SOUL.md',
    display_path: '~/.hermes/SOUL.md',
    content: '# Soul',
    preview: 'markdown',
    preview_too_large: false,
    download_allowed: true,
    open_allowed: true,
  }).success).toBe(true)
  expect(listInput.safeParse({ session_id: 's1', source: 'local' }).success).toBe(false)
  expect(saveInput.safeParse({ session_id: 's1', path: '/hermes/SOUL.md', content: 'x', source: 'local' }).success).toBe(false)
})
