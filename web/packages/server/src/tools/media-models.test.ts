/** TAL-3243: Settings › Tools' image and video generation models, and the profile-scoped `<kind>_gen.model` write. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { SidecarResult } from '@maudecode/talaria-web-contracts'
import { FakeSidecar } from '../sidecar/fake.js'
import { bootTestServer, json, post, type TestServer } from '../test/harness.js'

type Json = Record<string, unknown>
type Listing = SidecarResult<'plugins.media_models'>
/** The exchange every client reads: the sidecar's listing (rows recorded from Agent v1.0.5) and this server's view of it. */
const shared = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../contracts/fixtures/media-models.json'), 'utf8')) as Record<'fal' | 'older_agent' | 'none', { sidecar: Listing; view: Json }>
const profileRow = (name: string, path: string, isDefault: boolean) => ({ name, path, is_default: isDefault, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 })

describe('image and video generation models', () => {
  let s: TestServer
  let other: string
  const sidecar = new FakeSidecar()
  const configs = new Map<string, Json>()
  let listing: Listing

  beforeAll(async () => {
    s = await bootTestServer({ sidecar })
    other = join(s.state, 'profiles', 'other')
    mkdirSync(other, { recursive: true })
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: true, config: configs.get(p.profile_home) ?? {} }))
    sidecar.respond('config.set', (p) => { configs.set(p.profile_home, structuredClone(p.config)); return { ok: true as const, path: join(p.profile_home, 'config.yaml') } })
    sidecar.respond('profiles.list', () => ({ profiles: [profileRow('default', s.state, true), profileRow('other', other, false)] }))
    // The Agent reads `<kind>_gen.model` back as the configured id.
    sidecar.respond('plugins.media_models', (p) => {
      const config = configs.get(p.profile_home) ?? {}
      const configured = (kind: 'image' | 'video') => ((config[`${kind}_gen`] ?? {}) as Json).model as string | undefined
      const read = (kind: 'image' | 'video') => listing[kind] && { ...listing[kind], configured: configured(kind) ?? listing[kind].configured }
      return { image: read('image'), video: read('video') }
    })
    s.deps.profiles.invalidate()
  })
  afterAll(() => s.close())
  beforeEach(() => {
    listing = structuredClone(shared.fal.sidecar)
    for (const home of [s.state, other]) { configs.set(home, { model: { default: 'keep-me' }, video_gen: { provider: 'fal', fal: { model: 'veo3.1' } } }); writeFileSync(join(home, 'config.yaml'), '# seed\n') }
    s.deps.agentConfig.invalidate()
  })

  it.each(['fal', 'older_agent', 'none'] as const)('shows the %s listing as every client reads it', async (name) => {
    listing = structuredClone(shared[name].sidecar)
    expect(await json(await s.get('/api/media-models'))).toEqual(shared[name].view)
  })

  it('keeps a configured model the provider does not list selected, shown as its id', async () => {
    listing.video!.configured = 'retired-family'
    const view = await json(await s.get('/api/media-models')) as { video: { selected: string; selected_label: string; models: Json[] } }
    expect([view.video.selected, view.video.selected_label]).toEqual(['retired-family', 'retired-family'])
    expect(view.video.models.at(-1)).toEqual({ id: 'retired-family', label: 'retired-family', price: null, durations: null, end_frame: null, references: null, camera_moves: 0 })
  })

  it('narrows each kind to models whose label or id matches and that take the chosen input, keeping its filters', async () => {
    const ids = async (query: string) => {
      const view = await json(await s.get(`/api/media-models?${query}`)) as Record<'image' | 'video', { selected: string; filters: string[]; models: { id: string }[] }>
      return { image: view.image.models.map((m) => m.id), video: view.video.models.map((m) => m.id), selected: view.video.selected, filters: view.video.filters }
    }
    expect(await ids('q=KLING')).toEqual({ image: [], video: ['kling-v4.5-preview'], selected: 'kling-v4.5-preview', filters: ['end_frame', 'camera', 'references'] })
    expect(await ids('q=nano-banana')).toMatchObject({ image: ['google/nano-banana-3'], video: [] })
    expect(await ids('takes=camera')).toMatchObject({ image: [], video: ['ltx-2.5-pro'] })
    expect(await ids('takes=references')).toMatchObject({ video: ['happy-wan'] })
    expect(await ids('q=happy&takes=end_frame')).toMatchObject({ video: ['happy-wan'] })
  })

  it('writes the chosen model to the active profile only, keeping the rest of its section', async () => {
    const cookie = ((await post(s, '/api/profile/switch', { name: 'other' })).headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const res = await post(s, '/api/media-models', { kind: 'video', model: 'ltx-2.5-pro' }, { cookie })
    expect(res.status).toBe(200)
    expect(((await json(res)).video as Json).selected).toBe('ltx-2.5-pro')
    expect(configs.get(other)).toEqual({ model: { default: 'keep-me' }, video_gen: { provider: 'fal', fal: { model: 'veo3.1' }, model: 'ltx-2.5-pro' } })
    expect(configs.get(s.state)).toEqual({ model: { default: 'keep-me' }, video_gen: { provider: 'fal', fal: { model: 'veo3.1' } } })
    expect((await post(s, '/api/media-models', { kind: 'image', model: 'fal-ai/flux-2/klein/9b' })).status).toBe(200)
    expect(configs.get(s.state)?.image_gen).toEqual({ model: 'fal-ai/flux-2/klein/9b' })
  })

  it('refuses a model the provider does not list, a page showing another profile, and a kind with no active provider, without writing', async () => {
    const before = structuredClone(configs.get(s.state))
    expect(await json(await post(s, '/api/media-models', { kind: 'video', model: 'not-a-family' }))).toMatchObject({ error: "FAL offers no video model 'not-a-family'" })
    const stale = await post(s, '/api/media-models', { kind: 'video', model: 'ltx-2.5-pro', profile: 'other' })
    expect({ status: stale.status, condition: (await json(stale)).condition }).toEqual({ status: 409, condition: 'profile_changed' })
    listing.image = null
    const res = await post(s, '/api/media-models', { kind: 'image', model: 'google/nano-banana-3' })
    expect({ status: res.status, condition: (await json(res)).condition }).toEqual({ status: 409, condition: 'media_provider_unavailable' })
    expect(configs.get(s.state)).toEqual(before)
  })
})
