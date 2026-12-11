/** TAL-2854: Settings › Speech's voice view, its writes to the Agent config and `.env`, and ElevenLabs voice search. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FakeSidecar } from '../sidecar/fake.js'
import { SidecarError } from '../sidecar/client.js'
import { bootTestServer, type TestServer } from '../test/harness.js'

type Json = Record<string, unknown>
const KEY = 'synthetic-eleven-key'
/** The shared exchange the App decodes (TAL-2859): this server's view and one page of the recorded Agent search. */
const shared = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../contracts/fixtures/speech-voice.json'), 'utf8')) as { voice: Json; voices: Json }
const recordedSearch = (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../contracts/fixtures/sidecar/tts.json'), 'utf8')) as Record<string, { result: Json }[]>)['tts.voices']?.[0]?.result
/**
 * TAL-2903: Talk mode's pick first, both models that perform audio tags, then the Agent's default. TAL-3139: Flash v2.5,
 * the fastest, is offered last and never picked.
 */
const MODELS = [{ id: 'eleven_v4_turbo', label: 'v4 Turbo', fastest: false }, { id: 'eleven_v4', label: 'v4', fastest: false }, { id: 'eleven_multilingual_v2', label: 'Multilingual v2', fastest: false }, { id: 'eleven_flash_v2_5', label: 'Flash v2.5', fastest: true }]
const PROVIDERS = [{ id: 'edge', label: 'Edge TTS' }, { id: 'elevenlabs', label: 'ElevenLabs' }, { id: 'piper', label: 'Piper (local)' }]

describe('speaking voice', () => {
  let s: TestServer
  const sidecar = new FakeSidecar()
  let config: Json = {}
  let writes = 0
  const envFile = () => (existsSync(join(s.state, '.env')) ? readFileSync(join(s.state, '.env'), 'utf8') : '')
  const post = (path: string, body: unknown) => s.get(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const read = async (res: Response) => ({ status: res.status, body: await res.json() as Json })
  const tts = () => (config.tts ?? {}) as Json

  beforeAll(async () => {
    sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config }))
    sidecar.respond('config.set', (params) => { config = structuredClone(params.config); writes += 1; writeFileSync(join(params.profile_home, 'config.yaml'), `# write ${String(writes)}\n`); return { ok: true as const, path: join(params.profile_home, 'config.yaml') } })
    // A fake Agent over that config and the `.env` the key writer saves: ElevenLabs keys under ELEVENLABS_API_KEY.
    sidecar.respond('tts.voice', () => {
      const provider = typeof tts().provider === 'string' ? tts().provider as string : 'edge'
      const eleven = (tts().elevenlabs ?? {}) as Json
      const keyEnv = provider === 'elevenlabs' ? 'ELEVENLABS_API_KEY' : null
      const keySet = keyEnv !== null && envFile().includes(`${keyEnv}=`)
      return { provider, providers: PROVIDERS, key_env: keyEnv, key_set: keySet, voice_id: provider === 'elevenlabs' ? (eleven.voice_id as string | undefined) ?? 'default-voice' : null,
        model_id: provider === 'elevenlabs' ? (eleven.model_id as string | undefined) ?? 'eleven_multilingual_v2' : null, voice_search_available: provider === 'elevenlabs' && keySet }
    })
    s = await bootTestServer({ sidecar })
  })
  afterAll(() => s.close())
  beforeEach(() => { config = { model: { default: 'keep-me' }, tts: { provider: 'edge', edge: { voice: 'en-US-AriaNeural' } } }; writeFileSync(join(s.state, '.env'), ''); writeFileSync(join(s.state, 'config.yaml'), '# seed\n'); s.deps.agentConfig.invalidate(); sidecar.calls.length = 0 })

  it('reports the engine, whether its key is set and the ElevenLabs voice and model, never the key', async () => {
    expect((await read(await s.get('/api/speech/voice'))).body).toEqual({ provider: 'edge', providers: PROVIDERS, key_supported: false, key_set: false, voice_supported: false,
      voice_id: null, voice_name: null, model_id: null, model_options: [], voice_search_available: false, voice_filters: { gender: [], age: [], language: [] } })
    config = { tts: { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_turbo_v2_5' } } }
    expect((await post('/api/speech/voice/key', { api_key: KEY })).status).toBe(200)
    const res = await s.get('/api/speech/voice')
    const raw = await res.text()
    expect(raw).not.toContain(KEY)
    expect(JSON.parse(raw)).toEqual({ provider: 'elevenlabs', providers: PROVIDERS, key_supported: true, key_set: true, voice_supported: true, voice_id: 'default-voice', voice_name: null,
      model_id: 'eleven_turbo_v2_5', model_options: [...MODELS, { id: 'eleven_turbo_v2_5', label: 'eleven_turbo_v2_5', fastest: false }],
      voice_search_available: true, voice_filters: shared.voice.voice_filters })
  })

  it('shows no engine for a profile that names none, the profile /api/tts refuses', async () => {
    config = { tts: { elevenlabs: { model_id: 'eleven_v3' } } }
    expect((await read(await s.get('/api/speech/voice'))).body).toMatchObject({ provider: null, key_supported: false, voice_supported: false })
    expect(await read(await post('/api/tts', { text: 'Hello' }))).toMatchObject({ status: 503, body: { code: 'tts_unconfigured' } })
  })

  it('writes only the chosen tts keys, keeps the picked voice name, and replaces or clears the key in .env', async () => {
    let view = (await read(await post('/api/speech/voice', { provider: 'ElevenLabs' }))).body
    // TAL-2903: a profile switched to ElevenLabs without a model gets v4 Turbo.
    expect(view).toMatchObject({ provider: 'elevenlabs', voice_supported: true, key_set: false, model_id: 'eleven_v4_turbo', model_options: MODELS })
    expect(tts().elevenlabs).toEqual({ model_id: 'eleven_v4_turbo' })
    view = (await read(await post('/api/speech/voice', { voice_id: 'voice-b', voice_name: 'Rachel', model_id: 'eleven_v4' }))).body
    expect(view).toMatchObject({ voice_id: 'voice-b', voice_name: 'Rachel', model_id: 'eleven_v4' })
    expect(config).toEqual({ model: { default: 'keep-me' }, tts: { provider: 'elevenlabs', edge: { voice: 'en-US-AriaNeural' }, elevenlabs: { voice_id: 'voice-b', model_id: 'eleven_v4' } } })
    // A typed ID carries no name, and the settings payload never lists the remembered names.
    expect((await read(await post('/api/speech/voice', { voice_id: 'typed-id' }))).body).toMatchObject({ voice_id: 'typed-id', voice_name: null })
    expect(await (await s.get('/api/settings')).json()).not.toHaveProperty('tts_voice_names')
    expect((await read(await post('/api/speech/voice/key', { api_key: KEY }))).body.key_set).toBe(true)
    expect(envFile()).toContain(`ELEVENLABS_API_KEY=${KEY}`)
    expect((await read(await post('/api/speech/voice/key', { api_key: null }))).body.key_set).toBe(false)
    expect(envFile()).not.toContain('ELEVENLABS_API_KEY')
  })

  it('keeps a configured model through an engine switch, listed and selected after the offered ones (TAL-2903)', async () => {
    config = { tts: { provider: 'edge', elevenlabs: { model_id: 'eleven_turbo_v2_5' } } }
    const view = (await read(await post('/api/speech/voice', { provider: 'elevenlabs' }))).body
    expect(view).toMatchObject({ model_id: 'eleven_turbo_v2_5', model_options: [...MODELS, { id: 'eleven_turbo_v2_5', label: 'eleven_turbo_v2_5', fastest: false }] })
    expect(tts().elevenlabs).toEqual({ model_id: 'eleven_turbo_v2_5' })
    expect((await read(await post('/api/speech/voice', { model_id: 'eleven_v4_turbo' }))).body).toMatchObject({ model_id: 'eleven_v4_turbo', model_options: MODELS })
  })

  it('refuses an engine the profile cannot use, a voice or model on another engine, an unknown model and a keyless engine', async () => {
    const before = structuredClone(config)
    expect(await read(await post('/api/speech/voice', { provider: 'unregistered' }))).toMatchObject({ status: 400 })
    expect(await read(await post('/api/speech/voice', { voice_id: 'voice-b' }))).toMatchObject({ status: 409, body: { condition: 'voice_unsupported' } })
    expect(await read(await post('/api/speech/voice/key', { api_key: KEY }))).toMatchObject({ status: 409, body: { condition: 'key_unsupported' } })
    expect(await read(await post('/api/speech/voice', { provider: 'elevenlabs', model_id: 'eleven_v9' }))).toMatchObject({ status: 400 })
    expect(config).toEqual(before)
    expect(envFile()).not.toContain(KEY)
  })

  it('answers the shared speech-voice fixture the App decodes (TAL-2859)', async () => {
    config = { tts: { provider: 'elevenlabs' } }
    await post('/api/speech/voice/key', { api_key: KEY })
    expect((await read(await post('/api/speech/voice', { voice_id: 'synthetic-voice-1', voice_name: 'Rachel', model_id: 'eleven_v4_turbo' }))).body).toEqual(shared.voice)
    expect((await read(await s.get('/api/speech/voice'))).body).toEqual(shared.voice)
    sidecar.respond('tts.voices', () => recordedSearch as never)
    expect((await read(await s.get('/api/speech/voices?source=library'))).body).toEqual(shared.voices)
  })

  it('passes the search to the sidecar and maps its refusals', async () => {
    const page = { voices: [{ voice_id: 'v1', name: 'Rachel', detail: 'Calm', preview_url: 'https://cdn.example/v1.mp3' }], next_page: '2' }
    sidecar.respond('tts.voices', () => page)
    const res = await s.get('/api/speech/voices?source=library&query=calm&gender=female&age=young&accent=british&language=en&page=1')
    expect(await read(res)).toEqual({ status: 200, body: page })
    expect(sidecar.calls.filter((c) => c.method === 'tts.voices').map((c) => c.params)).toEqual([{ profile_home: s.state, source: 'library', query: 'calm', gender: 'female', age: 'young', accent: 'british', language: 'en', page: '1' }])
    for (const [condition, status] of [['voice_search_unconfigured', 409], ['voice_search_unavailable', 409], ['voice_search_failed', 502]] as const) {
      sidecar.respond('tts.voices', () => { throw new SidecarError('refused', { condition }) })
      expect(await read(await s.get('/api/speech/voices?source=account'))).toMatchObject({ status, body: { condition } })
    }
  })
})
