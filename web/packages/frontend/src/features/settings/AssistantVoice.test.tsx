import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SpeechVoice, SpeechVoices } from '@maudecode/talaria-web-contracts'
import { deferred } from '../../test/fixtures'
import { ApiError } from '../../contracts/common'

vi.mock(import('../../api/endpoints'), async (importOriginal) => ({ ...(await importOriginal()), fetchSpeechVoice: vi.fn(), setSpeechVoice: vi.fn(), setSpeechKey: vi.fn(), searchSpeechVoices: vi.fn() }))
const auth = vi.hoisted(() => ({ can_manage_server: true }))
vi.mock('../../app/bootstrap', () => ({ useBootstrap: () => ({ auth }) }))
vi.mock('../toast/errorToast', () => ({ showErrorToast: vi.fn() }))
import * as api from '../../api/endpoints'
import { showErrorToast } from '../toast/errorToast'
import { AssistantVoiceGroup } from './AssistantVoice'

const ELEVEN: SpeechVoice = {
  provider: 'elevenlabs', providers: [{ id: 'edge', label: 'Edge TTS' }, { id: 'elevenlabs', label: 'ElevenLabs' }], key_supported: true, key_set: true, voice_supported: true,
  voice_id: 'voice-a', voice_name: 'Adam', model_id: 'eleven_multilingual_v2', voice_search_available: true,
  voice_filters: { gender: ['female'], age: [], language: [] },
  model_options: [{ id: 'eleven_v4_turbo', label: 'v4 Turbo', fastest: true }, { id: 'eleven_v4', label: 'v4', fastest: false }, { id: 'eleven_multilingual_v2', label: 'Multilingual v2', fastest: false }],
}
const page = (ids: string[], next: string | null): SpeechVoices => ({ voices: ids.map((id) => ({ voice_id: id, name: `Voice ${id}`, detail: `About ${id}`, preview_url: `https://cdn.example/${id}.mp3` })), next_page: next })

class FakeAudio {
  static made: FakeAudio[] = []
  readonly pause = vi.fn()
  readonly play = vi.fn(() => Promise.resolve())
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(readonly src: string) { FakeAudio.made.push(this) }
}

function renderGroup(view: SpeechVoice) {
  vi.mocked(api.fetchSpeechVoice).mockResolvedValue(view)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={qc}><AssistantVoiceGroup sample={<button type="button">Sample</button>} /></QueryClientProvider>)
}

async function choose(name: string, option: string) {
  await userEvent.click(await screen.findByRole('combobox', { name }))
  await userEvent.click(await screen.findByRole('option', { name: option }))
}

beforeEach(() => { FakeAudio.made = []; vi.stubGlobal('Audio', FakeAudio) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.mocked(showErrorToast).mockReset(); auth.can_manage_server = true })

describe('Assistant voice (TAL-2854)', () => {
  it.each([
    ['Engine', 'Edge TTS', 'ElevenLabs', { provider: 'edge' }],
    ['Model', 'v4 Turbo, fastest for Talk mode', 'Multilingual v2', { model_id: 'eleven_v4_turbo' }],
  ])('shows the new %s at once and restores the confirmed one when the server refuses', async (name, option, confirmed, patch) => {
    const write = deferred<SpeechVoice>()
    vi.mocked(api.setSpeechVoice).mockReturnValue(write.promise)
    renderGroup(ELEVEN)
    await choose(name, option)
    expect(api.setSpeechVoice).toHaveBeenCalledWith(patch)
    expect(screen.getByRole('combobox', { name })).toHaveTextContent(option)
    write.reject(new Error('refused'))
    await vi.waitFor(() => { expect(screen.getByRole('combobox', { name })).toHaveTextContent(confirmed) })
    expect(showErrorToast).toHaveBeenCalledOnce()
  })

  it('keeps a write whose answer was lost until a fresh read of the view decides it', async () => {
    const write = deferred<SpeechVoice>()
    vi.mocked(api.setSpeechVoice).mockReturnValue(write.promise)
    renderGroup(ELEVEN)
    await choose('Model', 'v4 Turbo, fastest for Talk mode')
    // The server saved the model, then its answer was lost; the read that decides is still on its way.
    const read = deferred<SpeechVoice>()
    vi.mocked(api.fetchSpeechVoice).mockReturnValue(read.promise)
    write.reject(new ApiError({ kind: 'http', status: 503, path: '/api/speech/voice', message: 'unavailable' }))
    await vi.waitFor(() => { expect(api.fetchSpeechVoice).toHaveBeenCalledTimes(2) })
    const model = screen.getByRole('combobox', { name: 'Model' })
    expect(model).toHaveTextContent('v4 Turbo, fastest for Talk mode')
    expect(showErrorToast).toHaveBeenCalledOnce()
    read.resolve({ ...ELEVEN, model_id: 'eleven_v4_turbo' })
    await vi.waitFor(() => { expect(api.fetchSpeechVoice).toHaveBeenCalledTimes(2) })
    expect(model).toHaveTextContent('v4 Turbo, fastest for Talk mode')
  })

  it('shows an engine the profile does not name as not set, with no sample to play', async () => {
    renderGroup({ ...ELEVEN, provider: null, key_supported: false, voice_supported: false, voice_id: null, voice_name: null, model_id: null, model_options: [], voice_search_available: false })
    expect(await screen.findByRole('combobox', { name: 'Engine' })).toHaveTextContent('Not set')
    expect(screen.queryByRole('button', { name: 'Sample' })).toBeNull()
  })

  it('shows only whether a key is set and sends a replacement or removal', async () => {
    renderGroup(ELEVEN)
    // The stand-in server keeps what it was sent; the fresh read after each write reports it.
    vi.mocked(api.setSpeechKey).mockImplementation((key) => {
      const view = { ...ELEVEN, key_set: key !== null }
      vi.mocked(api.fetchSpeechVoice).mockResolvedValue(view)
      return Promise.resolve(view)
    })
    const row = await screen.findByText('Set')
    await userEvent.click(screen.getByRole('button', { name: 'Replace key' }))
    const field = screen.getByLabelText<HTMLInputElement>('ElevenLabs API key')
    expect(field.value).toBe('')
    await userEvent.type(field, 'sk-synthetic-replacement{Enter}')
    expect(api.setSpeechKey).toHaveBeenLastCalledWith('sk-synthetic-replacement')
    await userEvent.click(screen.getByRole('button', { name: 'Remove key' }))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove key' }))
    expect(api.setSpeechKey).toHaveBeenLastCalledWith(null)
    await vi.waitFor(() => { expect(row).toHaveTextContent('Not set') })
  })

  it('searches, filters and pages voices, plays a preview and uses the chosen voice', async () => {
    vi.mocked(api.searchSpeechVoices).mockImplementation((q) => Promise.resolve(q.page ? page(['v3'], null) : page(q.gender ? ['v2'] : ['v1'], '2')))
    vi.mocked(api.setSpeechVoice).mockReturnValue(new Promise(() => undefined))
    renderGroup(ELEVEN)
    expect(await screen.findByText('Adam')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Choose a voice' }))
    const picker = await screen.findByRole('dialog', { name: 'Choose a voice' })
    expect(await within(picker).findByText('Voice v1')).toBeTruthy()
    await userEvent.click(within(picker).getByRole('button', { name: 'Filter voices' }))
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search voices' }), 'calm')
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Female' }))
    await vi.waitFor(() => { expect(api.searchSpeechVoices).toHaveBeenLastCalledWith({ source: 'account', gender: 'female', query: 'calm' }) })
    expect(await within(picker).findByText('Voice v2')).toBeTruthy()
    await userEvent.click(within(picker).getByRole('button', { name: 'More voices' }))
    expect(await within(picker).findByText('Voice v3')).toBeTruthy()
    expect(api.searchSpeechVoices).toHaveBeenLastCalledWith({ source: 'account', gender: 'female', query: 'calm', page: '2' })
    await userEvent.click(within(picker).getByRole('button', { name: 'Play the Voice v3 preview' }))
    expect(FakeAudio.made.map((clip) => [clip.src, clip.play.mock.calls.length])).toEqual([['https://cdn.example/v3.mp3', 1]])
    await userEvent.click(within(picker).getByRole('button', { name: /Voice v3/, pressed: false }))
    expect(api.setSpeechVoice).toHaveBeenCalledWith({ voice_id: 'v3', voice_name: 'Voice v3' })
    expect(FakeAudio.made[0]!.pause).toHaveBeenCalled()
    expect(await screen.findByText('Voice v3')).toBeTruthy()
  })

  it('shows the voice read-only to anyone but the server owner', async () => {
    auth.can_manage_server = false
    renderGroup(ELEVEN)
    expect(await screen.findByText('Adam')).toBeTruthy()
    for (const name of ['Engine', 'Model']) expect(screen.getByRole('combobox', { name })).toBeDisabled()
    for (const name of ['Replace key', 'Remove key', 'Choose a voice']) expect(screen.queryByRole('button', { name })).toBeNull()
  })

  it('offers the server’s language options and sends an unknown code unchanged', async () => {
    vi.mocked(api.searchSpeechVoices).mockResolvedValue(page(['v1'], null))
    renderGroup({ ...ELEVEN, voice_filters: { gender: [], age: [], language: ['xx'] } })
    await userEvent.click(await screen.findByRole('button', { name: 'Choose a voice' }))
    await userEvent.click(screen.getByRole('button', { name: 'Filter voices' }))
    const menu = await screen.findByRole('menu')
    const unknown = within(menu).getByRole('menuitemradio', { name: 'xx' })
    expect(within(menu).queryByRole('menuitemradio', { name: 'English' })).toBeNull()
    await userEvent.click(unknown)
    await vi.waitFor(() => { expect(api.searchSpeechVoices).toHaveBeenLastCalledWith({ source: 'account', language: 'xx' }) })
  })

  it('sends every field changed while an earlier write was still on its way', async () => {
    const first = deferred<SpeechVoice>()
    vi.mocked(api.setSpeechVoice).mockReturnValueOnce(first.promise).mockImplementation(() => Promise.resolve(ELEVEN))
    renderGroup({ ...ELEVEN, voice_search_available: false })
    await choose('Model', 'v4 Turbo, fastest for Talk mode')
    await choose('Model', 'Multilingual v2')
    const field = screen.getByRole('textbox', { name: 'Voice' })
    await userEvent.clear(field)
    await userEvent.type(field, 'typed-voice{Enter}')
    first.resolve({ ...ELEVEN, model_id: 'eleven_v4_turbo' })
    await vi.waitFor(() => { expect(api.setSpeechVoice).toHaveBeenCalledTimes(3) })
    expect(vi.mocked(api.setSpeechVoice).mock.calls.map(([patch]) => patch)).toEqual(expect.arrayContaining([{ model_id: 'eleven_v4_turbo' }, { model_id: 'eleven_multilingual_v2' }, { voice_id: 'typed-voice' }]))
  })

  it('takes a typed voice ID when the Agent cannot search voices', async () => {
    vi.mocked(api.setSpeechVoice).mockReturnValue(new Promise(() => undefined))
    renderGroup({ ...ELEVEN, voice_name: null, voice_search_available: false })
    const field = await screen.findByRole('textbox', { name: 'Voice' }) as HTMLInputElement
    expect(field.value).toBe('voice-a')
    await userEvent.clear(field)
    await userEvent.type(field, 'typed-voice{Enter}')
    expect(api.setSpeechVoice).toHaveBeenCalledWith({ voice_id: 'typed-voice' })
    expect(screen.queryByRole('button', { name: 'Choose a voice' })).toBeNull()
  })
})
