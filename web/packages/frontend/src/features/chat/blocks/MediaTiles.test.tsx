import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DisplayMedia } from '@maudecode/talaria-web-contracts'
import { queryWrapper } from '../../../test/fixtures'

vi.mock('../../meshy/api', () => ({ fetchMeshyCard: vi.fn() }))
vi.mock(import('../../../api/endpoints'), () => ({ fileAccess: vi.fn() }))
import { fetchMeshyCard } from '../../meshy/api'
import { fileAccess } from '../../../api/endpoints'
import { contractOutput } from '../../../test/responses'
import { MediaTiles } from './MediaTiles'

afterEach(() => { cleanup(); vi.resetAllMocks() })

it('renders a model item in the shared 3D preview instead of a plain file link (TAL-1514)', async () => {
  vi.mocked(fetchMeshyCard).mockResolvedValue({ availability: 'plugin_unavailable', message: 'Install and enable the Meshy plugin.', balance: null, title: 'Robot model', item: null, task: null })
  const media = [{ url: '', name: 'Robot', mime: 'model/gltf-binary', kind: 'model', model: { ref: 'opaque' } }] as unknown as DisplayMedia[]
  render(<MediaTiles media={media} sessionId="synthetic" />, { wrapper: queryWrapper() })
  // The loading fallback is a figure with the same name; only the loaded card reads the server's card for this session.
  const card = (await screen.findByText('Install and enable the Meshy plugin.')).closest('figure')!
  expect(card).toHaveAccessibleName('Robot')
  expect(within(card).getByText('Robot model')).toBeInTheDocument()
  expect(fetchMeshyCard).toHaveBeenCalledWith('synthetic', 'opaque', expect.any(AbortSignal))
  expect(screen.queryByRole('link', { name: 'Robot' })).not.toBeInTheDocument()
})

it('keeps a delivered report as a link until the reply settles, then opens the sandboxed frame', () => {
  const report = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../../contracts/fixtures/delivered-html-media.json'), 'utf8')) as DisplayMedia
  const { rerender } = render(<MediaTiles media={[report]} />)
  expect(screen.getByRole('link', { name: report.name })).toBeVisible()
  expect(screen.queryByTitle(report.name)).toBeNull()

  rerender(<MediaTiles media={[report]} settled />)
  const frame = screen.getByTitle(report.name)
  expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
  expect(new URL(frame.getAttribute('src') ?? '').pathname).toBe('/workspace-preview/example-grant/summary.html')
  expect(screen.queryByRole('link', { name: report.name })).toBeNull()
})

describe('a transcript player that fails to load asks the server why (TAL-2652)', () => {
  const clip = (kind: 'audio' | 'video', name: string) => ({ url: `./api/media?path=%2Ftmp%2F${name}&session_id=s1`, name, mime: kind === 'audio' ? 'audio/mpeg' : 'video/mp4', kind, preview: kind, preview_too_large: false }) as DisplayMedia
  const verdict = (access_error: 'forbidden' | 'not_found' | null) => contractOutput('files.access', { access_error, download_allowed: access_error === null, open_allowed: access_error === null })

  it('replaces a refused clip with the reason and no download, and Retry loads it again', async () => {
    vi.mocked(fileAccess).mockResolvedValue(verdict('forbidden'))
    const { container } = render(<MediaTiles media={[clip('audio', 'memo.mp3'), clip('video', 'walk.mp4')]} />, { wrapper: queryWrapper() })
    fireEvent.error(container.querySelector('audio')!)
    expect(await screen.findByRole('alert')).toHaveTextContent("Talaria can't read memo.mp3")
    expect(fileAccess).toHaveBeenCalledWith('./api/media?path=%2Ftmp%2Fmemo.mp3&session_id=s1', expect.any(AbortSignal))
    expect(container.querySelector('audio')).toBeNull()
    expect(container.querySelector('video')).not.toBeNull()
    expect(screen.queryByRole('link', { name: 'Download memo.mp3' })).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(container.querySelector('audio')).not.toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the download the server allows when only the browser cannot play the clip', async () => {
    vi.mocked(fileAccess).mockResolvedValue(verdict(null))
    const { container } = render(<MediaTiles media={[clip('video', 'walk.mp4')]} />, { wrapper: queryWrapper() })
    fireEvent.error(container.querySelector('video')!)
    expect(await screen.findByText("This browser can't show walk.mp4.")).toBeVisible()
    expect(screen.getByRole('link', { name: 'Download walk.mp4' })).toHaveAttribute('href', expect.stringContaining('/api/media?path=%2Ftmp%2Fwalk.mp4&session_id=s1'))
  })
})
