import type { Page } from '@playwright/test'
import type { SpeechVoice, SpeechVoices } from '@maudecode/talaria-web-contracts'
import { expect, settle, test } from './fixtures'

test.use({ serviceWorkers: 'block' })

/**
 * TAL-2854: Settings › Speech's Assistant voice group over a stand-in voice API, and the "Assistant voice" read-aloud
 * engine playing `/api/tts` audio. Audio playback records its sources instead of sounding.
 */
const KEY = 'sk-synthetic-e2e-key'
const PROVIDERS = [{ id: 'edge', label: 'Edge TTS' }, { id: 'elevenlabs', label: 'ElevenLabs' }]
const MODELS = [{ id: 'eleven_v4_turbo', label: 'v4 Turbo', fastest: true }, { id: 'eleven_v4', label: 'v4', fastest: false }, { id: 'eleven_multilingual_v2', label: 'Multilingual v2', fastest: false }]
const page1 = (ids: string[], next: string | null): SpeechVoices => ({ voices: ids.map((id) => ({ voice_id: id, name: `Voice ${id}`, detail: `About ${id}`, preview_url: `https://cdn.example/${id}.mp3` })), next_page: next })
// A one-sample WAV, enough for a Blob URL.
const WAV = Buffer.from('UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==', 'base64')

async function standIn(page: Page) {
  await page.addInitScript(() => {
    const played: string[] = []
    Object.assign(window, { played })
    HTMLMediaElement.prototype.play = function () { played.push(this.src); return Promise.resolve() }
  })
  let view: SpeechVoice = { provider: 'elevenlabs', providers: PROVIDERS, key_supported: true, key_set: true, voice_supported: true, voice_id: 'voice-a', voice_name: 'Adam',
    model_id: 'eleven_multilingual_v2', model_options: MODELS, voice_search_available: true,
    voice_filters: { gender: ['female'], age: [], language: [] } }
  const writes: unknown[] = [], searches: Record<string, string>[] = [], spoken: unknown[] = []
  let refuse: Promise<undefined> | null = null
  await page.route('**/api/speech/voice', async (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: view })
    const body = route.request().postDataJSON() as Partial<SpeechVoice>
    writes.push(body)
    // A refusal belongs to the next write, which may arrive after the test releases it.
    if (refuse) { const held = refuse; refuse = null; await held; return route.fulfill({ status: 503, json: { error: 'The sidecar is unavailable', condition: 'sidecar_unavailable' } }) }
    view = { ...view, ...body }
    return route.fulfill({ json: view })
  })
  await page.route('**/api/speech/voice/key', (route) => {
    const { api_key: key } = route.request().postDataJSON() as { api_key: string | null }
    writes.push({ key })
    view = { ...view, key_set: key !== null }
    return route.fulfill({ json: view })
  })
  await page.route('**/api/speech/voices?**', (route) => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams)
    searches.push(query)
    return route.fulfill({ json: query.page ? page1(['v3'], null) : page1(query.gender ? ['v2'] : ['v1'], '2') })
  })
  await page.route('https://cdn.example/**', (route) => route.fulfill({ contentType: 'audio/mpeg', body: WAV }))
  await page.route('**/api/tts', (route) => { spoken.push(route.request().postDataJSON()); return route.fulfill({ contentType: 'audio/wav', body: WAV }) })
  const played = () => page.evaluate(() => (window as unknown as { played: string[] }).played)
  return { writes, searches, spoken, played, holdRefusal: () => { const held = Promise.withResolvers<undefined>(); refuse = held.promise; return () => held.resolve(undefined) } }
}

test('the assistant voice applies at once, rolls back a refusal, keeps the key hidden, and picks a voice', async ({ page, errors }, testInfo) => {
  const api = await standIn(page)
  await page.goto('/settings/speech')
  await settle(page)
  const group = page.getByRole('region', { name: 'Assistant voice' })
  await expect(group.getByText('Adam')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('assistant-voice.png'), fullPage: true })

  // A refused model shows at once, then returns to the confirmed one.
  const release = api.holdRefusal()
  const model = group.getByRole('combobox', { name: 'Model' })
  await model.click()
  await page.getByRole('option', { name: 'v4 Turbo, fastest for Talk mode' }).click()
  await expect(model).toHaveText('v4 Turbo, fastest for Talk mode')
  release()
  await expect(model).toHaveText('Multilingual v2')
  // The refusal is the point; nothing else failed.
  expect(errors.splice(0)).toEqual([expect.stringMatching(/^503 POST .*\/api\/speech\/voice$/)])

  // The key field starts empty whatever is stored.
  await group.getByRole('button', { name: 'Replace key' }).click()
  const field = page.getByLabel('ElevenLabs API key')
  await expect(field).toHaveValue('')
  await field.fill(KEY)
  await field.press('Enter')
  await expect(group.getByText('Set', { exact: true })).toBeVisible()

  await group.getByRole('button', { name: 'Choose a voice' }).click()
  const picker = page.getByRole('dialog', { name: 'Choose a voice' })
  await expect(picker.getByText('Voice v1')).toBeVisible()
  await picker.getByRole('button', { name: 'Filter voices' }).click()
  await page.getByRole('searchbox', { name: 'Search voices' }).fill('calm')
  await expect.poll(() => api.searches.at(-1)?.query).toBe('calm')
  await page.getByRole('menuitemradio', { name: 'Female' }).click()
  await expect(picker.getByText('Voice v2')).toBeVisible()
  await picker.getByRole('button', { name: 'More voices' }).click()
  await expect(picker.getByText('Voice v3')).toBeVisible()
  expect(api.searches.at(-1)).toEqual({ source: 'account', query: 'calm', gender: 'female', page: '2' })
  await picker.getByRole('button', { name: 'Play the Voice v3 preview' }).click()
  await expect.poll(api.played).toEqual(['https://cdn.example/v3.mp3'])
  await page.screenshot({ path: testInfo.outputPath('voice-picker.png'), fullPage: true })
  await picker.getByRole('button', { name: /^Voice v3/, pressed: false }).click()
  await expect(picker).toBeHidden()
  await expect(group.getByText('Voice v3')).toBeVisible()
  await expect.poll(() => api.writes).toEqual([{ model_id: 'eleven_v4_turbo' }, { key: KEY }, { voice_id: 'v3', voice_name: 'Voice v3' }])
  await expect(page.getByText(KEY)).toHaveCount(0)
})

test('Play a sample and the Assistant voice engine speak through /api/tts', async ({ page }) => {
  const api = await standIn(page)
  const answer = 'The backup finished.'
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: { session_id: 'assistant-voice-chat', title: 'Assistant voice', messages: [
    { role: 'user', message_id: '1', content: 'Is the backup done?', _turn_id: 't1' }, { role: 'assistant', message_id: '2', content: answer, _turn_id: 't1' },
  ] } } }))
  expect((await page.request.post('/api/settings', { data: { tts_enabled: true } })).ok()).toBe(true)
  try {
    await page.goto('/settings/speech')
    await settle(page)
    await page.getByRole('region', { name: 'Assistant voice' }).getByRole('button', { name: 'Play a sample of the assistant voice' }).click()
    await expect.poll(() => api.spoken.length).toBe(1)
    await expect.poll(async () => (await api.played()).map((src) => src.startsWith('blob:'))).toEqual([true])

    await page.locator('#settingsTtsEngine').getByRole('radio', { name: 'Assistant voice' }).click()
    await expect(page.getByLabel('Pitch')).toHaveCount(0)
    await page.goto('/session/assistant-voice-chat')
    await page.getByRole('button', { name: 'Read aloud' }).click()
    await expect.poll(() => api.spoken.at(-1)).toEqual({ text: answer })
    await expect.poll(async () => (await api.played()).length).toBe(1)
  } finally {
    await page.request.post('/api/settings', { data: { tts_enabled: false } })
  }
})
