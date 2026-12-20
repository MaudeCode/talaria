import rawFixture from '../../../../../../contracts/fixtures/media-models.json'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MediaModels } from '@maudecode/talaria-web-contracts'
import { deferred, testQueryClient } from '../../test/fixtures'
import { contractOutput } from '../../test/responses'

vi.mock(import('../../api/endpoints'), async (importOriginal) => ({ ...(await importOriginal()), fetchMediaModels: vi.fn(), setMediaModel: vi.fn() }))
const auth = vi.hoisted(() => ({ can_manage_server: true }))
vi.mock('../../app/bootstrap', () => ({ useBootstrap: () => ({ auth }) }))
vi.mock('../toast/errorToast', () => ({ showErrorToast: vi.fn() }))
import * as api from '../../api/endpoints'
import { showErrorToast } from '../toast/errorToast'
import { MediaModelsGroup } from './MediaModels'

/** JSON imports widen the contract's enums; contracts `index.test.ts` parses this fixture and the server test produces it. */
const fixture = rawFixture as unknown as Record<keyof typeof rawFixture, { view: MediaModels }>
const view = (name: keyof typeof rawFixture) => contractOutput('mediaModels.list', fixture[name].view)

function renderGroup(shown: MediaModels) {
  vi.mocked(api.fetchMediaModels).mockResolvedValue(shown)
  render(<QueryClientProvider client={testQueryClient()}><MediaModelsGroup /></QueryClientProvider>)
}

const row = (name: string) => screen.findByRole('button', { name: new RegExp(`^${name}`) })
async function openVideoPicker() {
  await userEvent.click(await row('Video model'))
  return screen.findByRole('dialog', { name: 'Choose a video model' })
}

afterEach(() => { cleanup(); vi.mocked(showErrorToast).mockReset(); vi.mocked(api.setMediaModel).mockReset(); auth.can_manage_server = true })

describe('Generation models (TAL-3243)', () => {
  it('shows each kind\'s model and provider, and lists every model with its price, lengths and what it takes', async () => {
    renderGroup(view('fal'))
    expect(await row('Image model')).toHaveTextContent('Nano Banana 3 · FAL.ai')
    expect(await row('Video model')).toHaveTextContent('Kling 4.5 Preview · FAL')
    const dialog = await openVideoPicker()
    const options = await within(dialog).findAllByRole('button', { pressed: false })
    expect(options.map((option) => option.textContent)).toEqual([
      'LTX 2.5 Propremium · 6–10 s · End frame · 8 camera moves',
      'HappyWanpremium · 2–45 s · End frame · 50 reference images · 10 reference videos · 10 reference audio clips',
    ])
    expect(within(dialog).getByRole('button', { pressed: true })).toHaveTextContent('Kling 4.5 Previewpremium · 3–45 s, 10 s default · End frame')
  })

  it('shows a model from an Agent that states no capabilities with only its price and lengths', async () => {
    renderGroup(view('older_agent'))
    expect(await row('Image model')).toHaveTextContent('FLUX 2 Klein 9B · FAL.ai')
    const options = await within(await openVideoPicker()).findAllByRole('button', { pressed: false })
    expect(options.map((option) => option.textContent)).toEqual(['Pixverse v6cheap · 1–15 s'])
  })

  it('shows a kind without an active provider as not set up, with no picker', async () => {
    renderGroup({ ...view('fal'), image: null })
    expect(await screen.findByText('No provider set up')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Image model/ })).toBeNull()
    expect(await row('Video model')).toHaveTextContent('Kling 4.5 Preview · FAL')
  })

  it('says no provider is set up, with no picker', async () => {
    renderGroup(view('none'))
    expect(await screen.findByText('No image or video generation provider is set up.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /model/ })).toBeNull()
  })

  it('shows each model read-only to anyone but the server owner', async () => {
    auth.can_manage_server = false
    renderGroup(view('fal'))
    for (const name of ['Image model', 'Video model']) expect(await row(name)).toBeDisabled()
    expect(await row('Video model')).toHaveTextContent('Kling 4.5 Preview · FAL')
  })

  it('asks the server for the models that match a search', async () => {
    renderGroup(view('fal'))
    const dialog = await openVideoPicker()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Model filters' }))
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search models' }), 'happy')
    await vi.waitFor(() => { expect(api.fetchMediaModels).toHaveBeenLastCalledWith({ q: 'happy' }) })
  })

  it('sends a choice of the model shown as selected, which another client may since have changed', async () => {
    vi.mocked(api.setMediaModel).mockResolvedValue(view('fal'))
    renderGroup(view('fal'))
    await userEvent.click(await within(await openVideoPicker()).findByRole('button', { name: /^Kling 4.5 Preview/ }))
    expect(api.setMediaModel).toHaveBeenCalledWith({ kind: 'video', model: 'kling-v4.5-preview', profile: 'default' })
  })

  it('names the profile of the list a choice was made from, not the one the group last read', async () => {
    renderGroup(view('fal'))
    const dialog = await openVideoPicker()
    const fal = view('fal')
    vi.mocked(api.fetchMediaModels).mockResolvedValue({ ...fal, profile: 'other', video: { ...fal.video!, models: fal.video!.models.filter((m) => m.id === 'ltx-2.5-pro') } })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Model filters' }))
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search models' }), 'ltx')
    await userEvent.keyboard('{Escape}')
    await vi.waitFor(() => { expect(within(dialog).queryByRole('button', { name: /^HappyWan/ })).toBeNull() })
    await userEvent.click(await within(dialog).findByRole('button', { name: /^LTX 2.5 Pro/ }))
    expect(api.setMediaModel).toHaveBeenCalledWith({ kind: 'video', model: 'ltx-2.5-pro', profile: 'other' })
  })

  it('shows the chosen model at once and restores the confirmed one when the server refuses', async () => {
    const write = deferred<MediaModels>()
    vi.mocked(api.setMediaModel).mockReturnValue(write.promise)
    renderGroup(view('fal'))
    await userEvent.click(await within(await openVideoPicker()).findByRole('button', { name: /^LTX 2.5 Pro/ }))
    expect(api.setMediaModel).toHaveBeenCalledWith({ kind: 'video', model: 'ltx-2.5-pro', profile: 'default' })
    expect(await row('Video model')).toHaveTextContent('LTX 2.5 Pro · FAL')
    write.reject(new Error('refused'))
    await vi.waitFor(() => { expect(screen.getByRole('button', { name: /^Video model/ })).toHaveTextContent('Kling 4.5 Preview · FAL') })
    expect(showErrorToast).toHaveBeenCalledOnce()
  })
})
