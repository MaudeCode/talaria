import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SpeechVoice, SpeechVoices } from '@maudecode/talaria-web-contracts'
import { deferred } from '../../test/fixtures'

vi.mock(import('../../api/endpoints'), async (importOriginal) => ({ ...(await importOriginal()), fetchSpeechVoice: vi.fn(), setSpeechVoice: vi.fn(), setSpeechKey: vi.fn(), searchSpeechVoices: vi.fn() }))
vi.mock('../../app/bootstrap', () => ({ useBootstrap: () => ({ auth: { can_manage_server: true } }) }))
vi.mock('../toast/errorToast', () => ({ showErrorToast: vi.fn() }))
import * as api from '../../api/endpoints'
import { showErrorToast } from '../toast/errorToast'
import { AssistantVoiceGroup } from './AssistantVoice'

const ELEVEN: SpeechVoice = {
  provider: 'elevenlabs', providers: [{ id: 'edge', label: 'Edge TTS' }, { id: 'elevenlabs', label: 'ElevenLabs' }], key_supported: true, key_set: true, voice_supported: true,
  voice_id: 'voice-a', voice_name: 'Adam', model_id: 'eleven_multilingual_v2', voice_search_available: true,
  model_options: [{ id: 'eleven_flash_v2_5', label: 'Flash v2.5', fastest: true }, { id: 'eleven_multilingual_v2', label: 'Multilingual v2', fastest: false }],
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
  render(<QueryClientProvider client={qc}><AssistantVoiceGroup sample={null} /></QueryClientProvider>)
}

async function choose(name: string, option: string) {
  await userEvent.click(await screen.findByRole('combobox', { name }))
  await userEvent.click(await screen.findByRole('option', { name: option }))
}

beforeEach(() => { FakeAudio.made = []; vi.stubGlobal('Audio', FakeAudio) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.mocked(showErrorToast).mockReset() })

describe('Assistant voice (TAL-2854)', () => {
  it.each([
    ['Engine', 'Edge TTS', 'ElevenLabs', { provider: 'edge' }],
    ['Model', 'Flash v2.5, fastest for Talk mode', 'Multilingual v2', { model_id: 'eleven_flash_v2_5' }],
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

  it('shows only whether a key is set and sends a replacement or removal', async () => {
    vi.mocked(api.setSpeechKey).mockImplementation((key) => Promise.resolve({ ...ELEVEN, key_set: key !== null }))
    renderGroup(ELEVEN)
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
