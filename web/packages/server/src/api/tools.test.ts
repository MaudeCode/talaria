import { updateNotificationOwner } from '../tools/update-notifications.js'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { SidecarError } from '../sidecar/client.js'
import { RPC_ERROR_CODES, type SidecarResult } from '@maudecode/talaria-web-contracts'
import { FakeSidecar, loadSidecarFixtures } from '../sidecar/fake.js'
import { bootTestServer, type TestServer, openStateDb, post, json } from '../test/harness.js'
import { sanitizeClientEvent, WindowLimiter } from './tools-router.js'
import type { SessionInfo } from '../auth/store.js'
import { forgetGatewayProbes, gatewayStatus } from '../tools/health.js'
import type { GatewayMode } from '@maudecode/talaria-web-contracts'
import { buildInsights } from '../tools/insights.js'
import { CLIENT_COMMANDS } from '../tools/commands.js'
import { insightsSessionRows } from '../sessions/state-db.js'
import { homeDotenvKeys, setHomeDotenvKeys } from '../cli/dotenv.js'
import { serverSummary } from '../tools/mcp.js'
import { toggleName, walkSkillFiles } from '../tools/skills.js'
import { UpdateService, type UpdateServiceDeps } from '../tools/updates.js'
import { serializePluginSettingsSave } from '../tools/plugin-settings.js'

// TAL-806: the plugin settings save chain, passed through, so a test sees a save join it.
vi.mock('../tools/plugin-settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tools/plugin-settings.js')>()
  return { ...actual, serializePluginSettingsSave: vi.fn(actual.serializePluginSettingsSave) }
})

type Json = Record<string, unknown>
function holdUpdate(updates: UpdateService) {
  const original = updates.apply.bind(updates)
  let enter!: () => void
  let finish!: () => void
  let calls = 0
  const admitted = new Promise<void>((resolve) => { enter = resolve })
  const gate = new Promise<void>((resolve) => { finish = resolve })
  updates.apply = async () => { calls += 1; enter(); await gate; return { ok: false, message: 'fixture failure' } }
  return { admitted, calls: () => calls, finish, restore: () => { finish(); updates.apply = original } }
}

/** TAL-784: a memory page save carrying the revision the server reads for its section now. */
const save = async (s: TestServer, body: Json): Promise<Response> => {
  const revision = (await json(await s.get('/api/memory')))[`${String(body.section ?? body.target)}_revision`]
  return post(s, '/api/memory/write', { revision, ...body })
}
/** TAL-886: the shared refusal bodies the native and Web clients render. */
const refusals = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/memory-write-refusals.json'), 'utf8')) as Record<'char_limit' | 'mask_ambiguous' | 'mask_edited' | 'conflict', Json>
const speechFailures = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/speech-stream.json'), 'utf8')) as Record<'tts_quota_exceeded' | 'tts_auth_failed' | 'tts_failed', Json>

describe('skills, memory, prompts, commands, mcp, health, updates, diagnostics', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  const configs = new Map<string, Json>()
  const fetched: string[] = []
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      fetched.push(url)
      if (url.endsWith('/api/status')) return Promise.resolve(new Response(JSON.stringify({ version: '9.9.9', app: 'hermes-dashboard' }), { status: 200, headers: { 'content-type': 'application/json' } }))
      if (url.includes('/audio/speech') && typeof init?.body === 'string' && init.body.includes('"input":"big"')) return Promise.resolve(new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024 * 1024)) } }), { status: 200, headers: { 'content-type': 'audio/mpeg' } }))
      if (url.includes('/audio/speech')) return Promise.resolve(new Response(Buffer.from('ID3fake-mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } }))
      return Promise.resolve(new Response('nope', { status: 404 }))
    }
    s = await bootTestServer({ sidecar, deps: (deps) => {
      deps.fetch = fakeFetch
      deps.dnsLookup = () => Promise.resolve([{ address: '104.18.7.192', family: 4 }])
      deps.pinnedFetch = (url, init) => fakeFetch(url, init)
      // The test server's web root is this checkout; point the updater at an npm-style install so no fetch reaches GitHub or origin.
      const original = deps.updates
      deps.updates = new UpdateService({ ...(original as unknown as { deps: UpdateServiceDeps }).deps, webRoot: join(deps.config.stateDir, 'not-a-checkout'), agentDir: () => null })
    } })
    sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: existsSync(join(params.profile_home, 'config.yaml')), config: configs.get(params.profile_home) ?? {} }))
    sidecar.respond('config.set', (params) => { configs.set(params.profile_home, params.config); writeFileSync(join(params.profile_home, 'config.yaml'), `# ${String(Math.random())}\n`); return { ok: true as const, path: join(params.profile_home, 'config.yaml') } })
    // TAL-784: the sidecar's compare-and-write, without the Agent lock a test cannot contend for here.
    sidecar.respond('memory.write', (params) => {
      const file = params.section === 'soul' ? join(params.profile_home, 'SOUL.md') : join(params.profile_home, 'memories', params.section === 'user' ? 'USER.md' : 'MEMORY.md')
      const current = existsSync(file) ? readFileSync(file) : Buffer.alloc(0)
      if (createHash('sha256').update(current).digest('hex') !== params.base) return { written: false }
      writeFileSync(file, params.content)
      return { written: true }
    })
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
    configs.set(s.state, { mcp_servers: { joplin: { url: 'https://notes.example/mcp', headers: { Authorization: 'Bearer secret' } }, local: { command: 'npx', args: ['server'], enabled: false }, broken: 'oops' }, webui: { dashboard: { enabled: 'auto' } }, tts: { openai: { voice: 'nova' } } })
  })
  afterAll(() => s.close())

  it.each([
    ['ok', 200, { ok: true, name: 'mine', locked: true }],
    ['not_found', 404, { error: "Skill 'mine' not found" }],
    ['unreadable', 409, { error: 'skills/.usage.json could not be read; repair it before changing a lock' }],
    ['failed', 409, { error: 'skills/.usage.json could not be written' }],
  ] as const)('answers a %s skill lock write as %i', async (status, code, body) => {
    sidecar.respond('skills.set_locked', () => ({ status }))
    const res = await post(s, '/api/skills/lock', { name: 'mine', locked: true })
    expect(res.status).toBe(code)
    expect(await json(res)).toMatchObject(body)
    expect(sidecar.calls.filter((c) => c.method === 'skills.set_locked').at(-1)?.params).toEqual({ profile_home: s.state, name: 'mine', locked: true })
  })

  it('refuses an ambiguous skill lock name as a bad request', async () => {
    sidecar.respond('skills.set_locked', () => { throw new SidecarError('Ambiguous skill name', { code: -32602, condition: 'invalid_params' }) })
    const res = await post(s, '/api/skills/lock', { name: 'dup-demo', locked: true })
    expect(res.status).toBe(400)
    expect(await json(res)).toMatchObject({ error: 'Ambiguous skill name' })
  })

  // TAL-2717: a tab still showing `alpha` after another tab switched the shared cookie to `beta` writes nothing into `beta`.
  it('refuses skill and memory writes naming a profile other than the active one, and writes when it matches', async () => {
    const homes = { alpha: join(s.state, 'profiles', 'alpha'), beta: join(s.state, 'profiles', 'beta') }
    const beta = homes.beta
    const files = [join(beta, 'config.yaml'), join(beta, 'skills', 'notes', 'SKILL.md'), join(beta, 'memories', 'MEMORY.md')]
    for (const home of Object.values(homes)) {
      mkdirSync(join(home, 'skills', 'notes'), { recursive: true })
      mkdirSync(join(home, 'memories'), { recursive: true })
      writeFileSync(join(home, 'config.yaml'), `# ${home}\n`)
      writeFileSync(join(home, 'skills', 'notes', 'SKILL.md'), `---\nname: notes\n---\n${home}`)
      writeFileSync(join(home, 'memories', 'MEMORY.md'), '')
    }
    const row = (name: string, path: string): Json => ({ name, path, is_default: name === 'default', gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 })
    sidecar.respond('profiles.list', () => ({ profiles: [row('default', s.state), row('alpha', homes.alpha), row('beta', beta)] as never[] }))
    sidecar.respond('skills.find', ({ profile_home, name }) => ({ found: existsSync(join(profile_home, 'skills', name, 'SKILL.md')), skill_dir: join(profile_home, 'skills', name), skill_md: join(profile_home, 'skills', name, 'SKILL.md') }))
    sidecar.respond('skills.set_locked', () => ({ status: 'ok' }))
    s.deps.profiles.invalidate()
    try {
      const cookie = ((await post(s, '/api/profile/switch', { name: 'beta' })).headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      expect(cookie).toMatch(/^hermes_profile=beta/)
      const asBeta = (path: string, body: Json) => post(s, path, body, { cookie })
      const memory = await json(await s.get('/api/memory', { headers: { cookie } }))
      const writes = (profile: string): [string, Json][] => [
        ['/api/skills/toggle', { name: 'notes', enabled: false, profile }],
        ['/api/skills/lock', { name: 'notes', locked: true, profile }],
        ['/api/skills/save', { name: 'notes', content: `---\nname: notes\n---\ntyped for ${profile}`, profile }],
        // Both files are empty, so the revision `alpha`'s editor started from is also `beta`'s.
        ['/api/memory/write', { section: 'memory', content: `typed for ${profile}`, revision: memory.memory_revision, profile }],
        ['/api/skills/delete', { name: 'notes', profile }],
      ]
      const before = files.map((file) => readFileSync(file))
      const writeCalls = () => sidecar.calls.filter((c) => ['config.set', 'skills.set_locked', 'memory.write'].includes(c.method)).length
      const callsBefore = writeCalls()
      for (const [path, body] of writes('alpha')) {
        const res = await asBeta(path, body)
        expect([path, res.status]).toEqual([path, 409])
        expect(await json(res)).toEqual({ error: 'The active profile changed to beta in another tab. Nothing was saved.', condition: 'profile_changed' })
      }
      expect(files.map((file) => readFileSync(file))).toEqual(before)
      expect(writeCalls()).toBe(callsBefore)
      // The owning profile each page sends back is the server's.
      expect(memory).toMatchObject({ profile: 'beta' })
      expect(await json(await s.get('/api/skills', { headers: { cookie } }))).toMatchObject({ profile: 'beta' })
      // The tab showing `beta` writes as before.
      for (const [path, body] of writes('beta')) expect([path, (await asBeta(path, body)).status]).toEqual([path, 200])
      expect(readFileSync(join(beta, 'memories', 'MEMORY.md'), 'utf8')).toBe('typed for beta')
      expect(existsSync(join(beta, 'skills', 'notes'))).toBe(false)
      expect(readFileSync(join(homes.alpha, 'skills', 'notes', 'SKILL.md'), 'utf8')).toBe(`---\nname: notes\n---\n${homes.alpha}`)
    } finally {
      for (const method of ['profiles.list', 'skills.find', 'skills.set_locked'] as const) sidecar.respond(method, undefined)
      s.deps.profiles.invalidate()
      rmSync(join(s.state, 'profiles'), { recursive: true, force: true })
    }
  })

  describe('lists skills from the Agent, reads usage counters, and saves/toggles/deletes local skills', () => {
    const skills = (): string => join(s.state, 'skills')
    const mySkill = (): string => join(skills(), 'custom', 'my-skill')
    const outside = (): string => join(s.state, 'outside-skills')
    const forgotten = (): unknown[] => sidecar.calls.filter((c) => c.method === 'profiles.skills_stats_invalidate').map((c) => c.params)
    beforeEach(() => {
      rmSync(skills(), { recursive: true, force: true })
      mkdirSync(skills(), { recursive: true })
      sidecar.respond('skills.find', (params) => ({ found: params.name === 'my-skill' && existsSync(mySkill()), skill_dir: params.name === 'my-skill' ? mySkill() : null, skill_md: params.name === 'my-skill' ? join(mySkill(), 'SKILL.md') : null }))
      sidecar.respond('skills.list', (params) => ({ success: true, skills: [{ name: 'alpha', description: 'A', category: params.category ?? null, disabled: false, locked: false, source: 'local' as const, toggleable: true }, { name: 'beta', description: 'B', category: null, disabled: true, locked: false, source: 'local' as const, toggleable: true }], categories: [], count: 2 }))
    })
    afterEach(() => {
      rmSync(skills(), { recursive: true, force: true })
      rmSync(outside(), { recursive: true, force: true })
    })
    const saveMySkill = (): Promise<Response> => post(s, '/api/skills/save', { name: 'My Skill', content: '---\nname: my-skill\n---\n# hi', category: 'custom' })

    // TAL-2480: the filter runs here; `total` and `categories` describe the whole install.
    it('filters skills by name or description and category, with the install total and categories', async () => {
      sidecar.respond('skills.list', () => ({ success: true, categories: [], count: 5, skills: [
        { name: 'alpha', description: 'Reads PDFs', category: ' docs ', disabled: false, locked: false, source: 'local' as const, toggleable: true },
        { name: 'beta', description: 'Writes PDF reports', category: 'Tools', disabled: true, locked: false, source: 'local' as const, toggleable: true },
        { name: 'pdf-gamma', description: '', category: 'Tools', disabled: false, locked: false, source: 'local' as const, toggleable: true },
        { name: ' zed', description: '', category: 'Tools', disabled: false, locked: false, source: 'local' as const, toggleable: true },
        { name: 'delta', description: 'Other', category: '   ', disabled: false, locked: false, source: 'local' as const, toggleable: true },
      ] }))
      const list = async (query: string) => {
        const res = await s.get(`/api/skills${query}`)
        expect(res.status).toBe(200)
        const body = await json(res)
        expect(body.categories).toEqual(['   ', ' docs ', 'Tools'])
        return { names: (body.skills as Json[]).map((r) => r.name), total: body.total, groups: body.category_groups }
      }
      const groups = [
        { category: 'docs', names: ['alpha'] },
        { category: 'Tools', names: ['beta', 'pdf-gamma', ' zed'] },
        { category: null, names: ['delta'] },
      ]
      expect(await list('')).toEqual({ names: ['alpha', 'beta', 'pdf-gamma', ' zed', 'delta'], total: 5, groups })
      expect(await list('?q=%20PDF%20')).toEqual({ names: ['alpha', 'beta', 'pdf-gamma'], total: 5, groups })
      expect(await list('?q=pdf&category=Tools')).toEqual({ names: ['beta', 'pdf-gamma'], total: 5, groups })
      expect(await list('?category=docs')).toEqual({ names: ['alpha'], total: 5, groups })
      // TAL-2528: `q` also matches the category text, so the App's search loses no match it made on its own.
      expect(await list('?q=TOOL')).toEqual({ names: ['beta', 'pdf-gamma', ' zed'], total: 5, groups })
    })

    it('reads usage counters, coercing counts and skipping a malformed row', async () => {
      writeFileSync(join(skills(), '.usage.json'), JSON.stringify({ alpha: { use_count: 2, view_count: '1', last_used: 'x' }, weird: 'nope' }))
      const usage = await json(await s.get('/api/skills/usage'))
      expect(usage.total_invocations).toBe(3)
      expect(usage.unique_skills_used).toBe(1)
      expect((usage.usage as Json).alpha).toMatchObject({ use_count: 2, view_count: 1, patch_count: 0, last_used: 'x' })
      expect(usage.skill_names).toEqual(['alpha', 'beta'])
    })

    it('saves a local skill under its declared name and ends the sidecar\'s cached skill count for the home', async () => {
      const before = forgotten().length
      const res = await saveMySkill()
      expect(res.status).toBe(200)
      // TAL-1578: the sidecar's cached skill count for this home ends with the write.
      expect(forgotten().slice(before)).toEqual([{ profile_home: s.state }])
      const saved = await json(res)
      expect(saved.name).toBe('my-skill')
      expect(readFileSync(String(saved.path), 'utf8')).toContain('# hi')
      expect(await walkSkillFiles(skills())).toEqual([join(mySkill(), 'SKILL.md')])
    })

    it('refuses a save whose name leaves the skills root', async () => {
      expect((await post(s, '/api/skills/save', { name: '../escape', content: 'x' })).status).toBe(400)
    })

    it('toggles a local skill in config and refuses an unknown one', async () => {
      expect((await saveMySkill()).status).toBe(200)
      expect(await json(await post(s, '/api/skills/toggle', { name: 'my-skill', enabled: false }))).toEqual({ ok: true, name: 'my-skill', enabled: false })
      expect((configs.get(s.state)?.skills as Json).disabled).toEqual(['my-skill'])
      await post(s, '/api/skills/toggle', { name: 'my-skill', enabled: true })
      expect((configs.get(s.state)?.skills as Json).disabled).toEqual([])
      expect((await post(s, '/api/skills/toggle', { name: 'ghost', enabled: true })).status).toBe(404)
    })

    it('reads a text file inside a skill', async () => {
      expect((await saveMySkill()).status).toBe(200)
      writeFileSync(join(mySkill(), 'notes.md'), 'linked')
      expect(await json(await s.get('/api/skills/content?name=my-skill&file=notes.md'))).toEqual({ content: 'linked', path: 'notes.md' })
    })

    it('classifies a binary asset, never decoding it into replacement-character text', async () => {
      expect((await saveMySkill()).status).toBe(200)
      mkdirSync(join(mySkill(), 'assets'))
      writeFileSync(join(mySkill(), 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]))
      expect(await json(await s.get('/api/skills/content?name=my-skill&file=assets/logo.png'))).toEqual({ path: 'assets/logo.png', size: 10, binary: true })
    })

    it('refuses a file path that leaves the skill', async () => {
      expect((await saveMySkill()).status).toBe(200)
      writeFileSync(join(skills(), '.usage.json'), '{}')
      expect((await s.get('/api/skills/content?name=my-skill&file=../../.usage.json')).status).toBe(400)
    })

    // TAL-3253: the connector gateway checks every call to its managed guides, so Talaria cannot turn one off.
    it('refuses to toggle a gateway guide and leaves config untouched', async () => {
      const before = structuredClone(configs.get(s.state))
      const res = await post(s, '/api/skills/toggle', { name: 'gateway:demo', enabled: false })
      expect(res.status).toBe(400)
      expect((await json(res)).error).toBe("'gateway:demo' is a guide from your connected apps; it cannot be turned off here")
      expect(configs.get(s.state)).toEqual(before)
    })

    it('reads a gateway guide\'s linked file through the Agent and keeps its refusal', async () => {
      sidecar.respond('skills.view', ({ name, file_path }) => file_path === 'references/setup.md'
        ? { success: true, name, description: '', tags: [], related_skills: [], content: '# Setup', path: file_path, skill_dir: null, linked_files: {}, editable: false }
        : { success: false, managed: true, error: `File '${file_path}' not found in skill '${name}'.` })
      try {
        expect(await json(await s.get('/api/skills/content?name=gateway:demo&file=references/setup.md'))).toEqual({ content: '# Setup', path: 'references/setup.md' })
        const missing = await s.get('/api/skills/content?name=gateway:demo&file=references/missing.md')
        expect(missing.status).toBe(404)
        expect((await json(missing)).error).toBe("File 'references/missing.md' not found in skill 'gateway:demo'.")
      } finally { sidecar.respond('skills.view', undefined) }
    })

    it('keeps a gateway guide\'s refusal over a colliding local skill\'s file', async () => {
      const local = join(skills(), 'gateway', 'demo')
      mkdirSync(join(local, 'references'), { recursive: true })
      writeFileSync(join(local, 'references', 'setup.md'), 'local copy')
      sidecar.respond('skills.find', () => ({ found: true, skill_dir: local, skill_md: join(local, 'SKILL.md') }))
      sidecar.respond('skills.view', ({ name }) => ({ success: false, managed: true, error: `Access to gateway skill '${name}' was refused.` }))
      try {
        const refused = await s.get('/api/skills/content?name=gateway:demo&file=references/setup.md')
        expect(refused.status).toBe(404)
        expect((await json(refused)).error).toBe("Access to gateway skill 'gateway:demo' was refused.")
      } finally { sidecar.respond('skills.view', undefined) }
    })

    it('deletes a local skill, ending the cached skill count, and answers 404 once it is gone', async () => {
      expect((await saveMySkill()).status).toBe(200)
      const before = forgotten().length
      expect(await json(await post(s, '/api/skills/delete', { name: 'my-skill' }))).toEqual({ ok: true, name: 'my-skill' })
      expect(forgotten().slice(before)).toEqual([{ profile_home: s.state }])
      expect(existsSync(mySkill())).toBe(false)
      expect((await post(s, '/api/skills/delete', { name: 'my-skill' })).status).toBe(404)
    })

    // TAL-3323: the Agent refuses to load a skill on its revoked list; Talaria still lists it, and only deletes it.
    describe('a revoked skill', () => {
      const notice = "Revoked skill 'my-skill' will not load: listed."
      beforeEach(async () => {
        expect((await saveMySkill()).status).toBe(200)
        sidecar.respond('skills.list', () => ({ success: true, categories: [], count: 1, skills: [{ name: 'my-skill', load_name: 'my-skill', declared_name: 'my-skill', status: 'revoked', description: 'Hi', category: 'custom', locked: null, source: 'local', toggleable: false, editable: false, revoked_notice: notice }] }))
        sidecar.respond('skills.find', () => (existsSync(mySkill()) ? { found: true, revoked: true, skill_dir: mySkill(), skill_md: join(mySkill(), 'SKILL.md') } : { found: false, skill_dir: null, skill_md: null }))
        sidecar.respond('skills.set_locked', () => ({ status: 'revoked' }))
      })
      afterEach(() => { sidecar.respond('skills.set_locked', undefined) })

      it('lists with the Agent\'s notice and counts in usage', async () => {
        const res = await s.get('/api/skills')
        expect(res.status).toBe(200)
        expect((await json(res)).skills).toEqual([expect.objectContaining({ name: 'my-skill', status: 'revoked', toggleable: false, editable: false, revoked_notice: notice })])
        expect((await json(await s.get('/api/skills/usage'))).skill_names).toEqual(['my-skill'])
      })

      it('deletes', async () => {
        expect(await json(await post(s, '/api/skills/delete', { name: 'my-skill' }))).toEqual({ ok: true, name: 'my-skill' })
        expect(existsSync(mySkill())).toBe(false)
      })

      it.each([
        ['toggle', { enabled: true }], ['lock', { locked: true }], ['save', { content: 'changed' }],
      ])('refuses %s with 409 and changes nothing', async (action, body) => {
        const before = [structuredClone(configs.get(s.state)), readFileSync(join(mySkill(), 'SKILL.md'), 'utf8')]
        const res = await post(s, `/api/skills/${action}`, { name: 'my-skill', ...body })
        expect(res.status).toBe(409)
        expect((await json(res)).error).toBe("Skill 'my-skill' is revoked; it can only be deleted")
        expect([configs.get(s.state), readFileSync(join(mySkill(), 'SKILL.md'), 'utf8')]).toEqual(before)
      })

      it('refuses to read its linked files', async () => {
        writeFileSync(join(mySkill(), 'notes.md'), 'linked')
        expect((await s.get('/api/skills/content?name=my-skill&file=notes.md')).status).toBe(409)
      })
    })

    it('never follows a category directory that is a symlink out of the skills root on delete', async () => {
      mkdirSync(join(outside(), 'victim-skill'), { recursive: true })
      writeFileSync(join(outside(), 'victim-skill', 'SKILL.md'), '# victim')
      symlinkSync(outside(), join(skills(), 'linked-category'))
      expect((await post(s, '/api/skills/delete', { name: 'victim-skill' })).status).toBe(404)
      expect(existsSync(join(outside(), 'victim-skill', 'SKILL.md'))).toBe(true)
    })
  })

  it('toggles a duplicate by its resolved load name, not a directory alias', async () => {
    sidecar.respond('skills.find', () => ({ found: true, skill_dir: null, skill_md: null, load_name: 'a/one', declared_name: 'dup-demo' }))
    configs.set(s.state, { ...configs.get(s.state), skills: { disabled: ['unrelated'], platform_disabled: { webui: [] } } })
    writeFileSync(join(s.state, 'config.yaml'), '# duplicate fixture\n')
    const response = await post(s, '/api/skills/toggle', { name: 'one', enabled: false })
    expect(response.status).toBe(200)
    expect(await json(response)).toEqual({ ok: true, name: 'a/one', enabled: false })
    expect(configs.get(s.state)?.skills).toEqual({ disabled: ['unrelated', 'a/one'], platform_disabled: { webui: ['a/one'] } })
  })

  it('enables one copy of a legacy bare-name disable without enabling its sibling', async () => {
    sidecar.respond('skills.find', () => ({ found: true, skill_dir: null, skill_md: null, load_name: 'a/one', declared_name: 'dup-demo', sibling_load_names: ['a/one', 'b/two'] }))
    configs.set(s.state, { ...configs.get(s.state), skills: { disabled: ['unrelated', 'dup-demo'], platform_disabled: { webui: ['dup-demo'], telegram: ['dup-demo'] } } })
    writeFileSync(join(s.state, 'config.yaml'), '# legacy duplicate disable\n')
    const response = await post(s, '/api/skills/toggle', { name: 'a/one', enabled: true })
    expect(response.status).toBe(200)
    expect(configs.get(s.state)?.skills).toEqual({ disabled: ['unrelated', 'b/two'], platform_disabled: { webui: ['b/two'], telegram: ['dup-demo'] } })
  })

  it('saves and deletes an exact local duplicate path without touching its sibling', async () => {
    sidecar.respond('skills.find', ({ name }) => ({ found: existsSync(join(s.state, 'skills', name, 'SKILL.md')), skill_dir: join(s.state, 'skills', name), skill_md: join(s.state, 'skills', name, 'SKILL.md') }))
    for (const name of ['a/One', 'b/Two']) {
      mkdirSync(join(s.state, 'skills', name), { recursive: true })
      writeFileSync(join(s.state, 'skills', name, 'SKILL.md'), `---\nname: dup-demo\n---\n${name}`)
    }
    let response = await post(s, '/api/skills/save', { name: 'a/One', content: 'updated first copy' })
    expect(response.status).toBe(200)
    expect(readFileSync(join(s.state, 'skills/a/One/SKILL.md'), 'utf8')).toBe('updated first copy')
    response = await post(s, '/api/skills/delete', { name: 'a/One' })
    expect(response.status).toBe(200)
    expect(existsSync(join(s.state, 'skills/a/One'))).toBe(false)
    expect(readFileSync(join(s.state, 'skills/b/Two/SKILL.md'), 'utf8')).toContain('b/Two')
    for (const name of ['/tmp/escape', 'a/../../escape']) {
      expect((await post(s, '/api/skills/save', { name, content: 'bad' })).status).toBe(400)
      expect((await post(s, '/api/skills/delete', { name })).status).toBe(400)
    }
  })

  it('refuses to edit a selected project skill through a shadowed local copy', async () => {
    const project = join(s.state, 'project/.agents/skills/shared/SKILL.md')
    const local = join(s.state, 'skills/shared/SKILL.md')
    mkdirSync(join(project, '..'), { recursive: true })
    mkdirSync(join(local, '..'), { recursive: true })
    writeFileSync(project, 'project content')
    writeFileSync(local, 'shadowed local content')
    sidecar.respond('skills.find', () => ({ found: true, skill_dir: join(project, '..'), skill_md: project }))
    expect((await post(s, '/api/skills/save', { name: 'shared', content: 'incorrect edit' })).status).toBe(403)
    expect((await post(s, '/api/skills/delete', { name: 'shared' })).status).toBe(403)
    expect(readFileSync(project, 'utf8')).toBe('project content')
    expect(readFileSync(local, 'utf8')).toBe('shadowed local content')
  })

  it('reads and writes memory files, honours config flags, and reports project context', async () => {
    const ws = s.workspace
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'AGENTS.md'), '---\ntitle: x\n---\n\n# Rules\nsk-live-1234567890abcdefghij')
    writeFileSync(join(ws, 'CLAUDE.md'), 'shadowed')
    let res = await s.get(`/api/memory?workspace=${encodeURIComponent(ws)}`)
    expect(res.status).toBe(200)
    let body = await json(res)
    expect(body.memory).toBe('')
    expect(body.soul_path).toBe(join(s.state, 'SOUL.md'))
    expect(body.project_context_name).toBe('AGENTS.md')
    expect(body.project_context).toContain('# Rules')
    expect(body.project_context).not.toContain('---')
    expect(body.project_context).not.toContain('sk-live-1234567890abcdefghij')
    expect((body.project_context_shadowed as Json[])[0]).toMatchObject({ name: 'CLAUDE.md', shadowed_by: 'AGENTS.md' })
    expect(body.external_notes_enabled).toBe(false)
    res = await save(s, { target: 'memory', content: '# remembered' })
    expect(await json(res)).toEqual({ ok: true, section: 'memory', path: join(s.state, 'memories', 'MEMORY.md') })
    res = await save(s, { section: 'soul', content: 'soul text' })
    expect(res.status).toBe(200)
    res = await save(s, { section: 'nope', content: 'x' })
    expect(res.status).toBe(400)
    // A symlinked USER.md is refused by the open itself (O_NOFOLLOW), not only by the pre-check, and its target is untouched.
    writeFileSync(join(s.state, 'victim.txt'), 'untouched')
    symlinkSync(join(s.state, 'victim.txt'), join(s.state, 'memories', 'USER.md'))
    res = await save(s, { section: 'user', content: 'overwrite' })
    expect(res.status).toBe(400)
    expect(readFileSync(join(s.state, 'victim.txt'), 'utf8')).toBe('untouched')
    res = await s.get('/api/memory')
    body = await json(res)
    expect(body.memory).toBe('# remembered')
    expect(body.soul).toBe('soul text')
    expect(typeof body.memory_mtime).toBe('number')
    configs.set(s.state, { ...configs.get(s.state), memory: { memory_enabled: false } })
    writeFileSync(join(s.state, 'config.yaml'), '# bump\n')
    res = await save(s, { section: 'memory', content: 'x' })
    expect(res.status).toBe(403)
    res = await s.get('/api/memory')
    expect((await json(res)).memory_path).toBe('')
    configs.set(s.state, { ...configs.get(s.state), memory: {} })
    writeFileSync(join(s.state, 'config.yaml'), '# bump2\n')
  })

  it('keeps the secrets the memory page masked when it saves (TAL-886)', async () => {
    sidecar.respond('memory.check', (params) => ({ count: params.content.length, limit: 2200 }))
    mkdirSync(join(s.state, 'memories'), { recursive: true })
    const file = join(s.state, 'memories', 'MEMORY.md')
    const original = 'Deploy box: ssh deploy@10.0.0.5, token ghp_AbCDEFGHIJKLMNOP6789\n§\nOpenAI key sk-proj-ABCDEFGHIJKLMNOPabcd for evals\n§\npassword: hunter2\n§\npassword: other99'
    writeFileSync(file, original)
    const shown = String((await json(await s.get('/api/memory'))).memory)
    expect(shown).toBe('Deploy box: ssh deploy@10.0.0.5, token ghp_Ab...6789\n§\nOpenAI key sk-pro...abcd for evals\n§\npassword: ***\n§\npassword: ***')
    expect((await save(s, { section: 'memory', content: shown })).status).toBe(200)
    expect(readFileSync(file, 'utf8')).toBe(original)
    // An edited line saves; each unchanged mask, the two identical `***` included, keeps its own secret.
    expect((await save(s, { section: 'memory', content: shown.replace('Deploy box', 'Build box') })).status).toBe(200)
    expect(readFileSync(file, 'utf8')).toBe(original.replace('Deploy box', 'Build box'))
    // A moved entry carries its secret along.
    const moved = 'OpenAI key sk-pro...abcd for evals\n§\nBuild box: ssh deploy@10.0.0.5, token ghp_Ab...6789\n§\npassword: ***\n§\npassword: ***'
    expect((await save(s, { section: 'memory', content: moved })).status).toBe(200)
    const reordered = 'OpenAI key sk-proj-ABCDEFGHIJKLMNOPabcd for evals\n§\nBuild box: ssh deploy@10.0.0.5, token ghp_AbCDEFGHIJKLMNOP6789\n§\npassword: hunter2\n§\npassword: other99'
    expect(readFileSync(file, 'utf8')).toBe(reordered)
    // A copied mask that stands for two different secrets is refused, and the file is untouched.
    const res = await save(s, { section: 'memory', content: `${moved}\n§\nbackup password: ***` })
    expect(res.status).toBe(422)
    expect(await json(res)).toEqual(refusals.mask_ambiguous)
    expect(readFileSync(file, 'utf8')).toBe(reordered)
    // An edit inside a mask is refused rather than written over the secret.
    const edited = await save(s, { section: 'memory', content: moved.replace('ghp_Ab...6789', 'ghp_Ab...6789.') })
    expect(edited.status).toBe(422)
    expect(await json(edited)).toEqual(refusals.mask_edited)
    expect(readFileSync(file, 'utf8')).toBe(reordered)
    // A file the server cannot read back is refused rather than overwritten blind.
    chmodSync(file, 0o200)
    const unreadable = await save(s, { section: 'memory', content: 'x' })
    chmodSync(file, 0o644)
    expect(unreadable.status).toBe(403)
    expect(String((await json(unreadable)).error)).toContain('MEMORY.md is not readable')
    expect(readFileSync(file, 'utf8')).toBe(reordered)
    // Redaction switched off between the page load and the save still restores the masks the page showed (fails closed).
    await s.deps.settings.save({ api_redact_enabled: false })
    try {
      expect((await save(s, { section: 'memory', content: moved })).status).toBe(200)
    } finally {
      await s.deps.settings.save({ api_redact_enabled: true })
    }
    expect(readFileSync(file, 'utf8')).toBe(reordered)
    // SOUL.md keeps its secrets too.
    writeFileSync(join(s.state, 'SOUL.md'), 'Sign with sk-proj-ABCDEFGHIJKLMNOPabcd')
    const soul = String((await json(await s.get('/api/memory'))).soul)
    expect((await save(s, { section: 'soul', content: `${soul}\nBe brief.` })).status).toBe(200)
    expect(readFileSync(join(s.state, 'SOUL.md'), 'utf8')).toBe('Sign with sk-proj-ABCDEFGHIJKLMNOPabcd\nBe brief.')
  })

  it('refuses a memory save over the Agent store char limit and leaves the file untouched (TAL-886)', async () => {
    const checks: Json[] = []
    sidecar.respond('memory.check', (params) => { checks.push(params); return { count: params.content.length, limit: 2200 } })
    mkdirSync(join(s.state, 'memories'), { recursive: true })
    const file = join(s.state, 'memories', 'MEMORY.md')
    writeFileSync(file, 'User prefers tabs')
    const res = await save(s, { section: 'memory', content: `User prefers tabs\n§\n${'x'.repeat(2415)}` })
    expect(res.status).toBe(422)
    expect(await json(res)).toEqual(refusals.char_limit)
    expect(readFileSync(file, 'utf8')).toBe('User prefers tabs')
    expect(checks).toEqual([{ profile_home: s.state, target: 'memory', content: `User prefers tabs\n§\n${'x'.repeat(2415)}` }])
    // SOUL.md stays free-form.
    expect((await save(s, { section: 'soul', content: 'y'.repeat(5000) })).status).toBe(200)
    expect(checks).toHaveLength(1)
  })

  it('refuses a memory save over entries the Agent stored after the page loaded (TAL-784)', async () => {
    sidecar.respond('memory.check', (params) => ({ count: params.content.length, limit: 2200 }))
    mkdirSync(join(s.state, 'memories'), { recursive: true })
    const file = join(s.state, 'memories', 'MEMORY.md')
    writeFileSync(file, 'Entry A: user prefers tabs')
    const loaded = await json(await s.get('/api/memory'))
    // The Agent stores entry B while the page is open; the page then saves its loaded text plus an edit.
    const agent = 'Entry A: user prefers tabs\n§\nEntry B: agent learned the deploy host'
    writeFileSync(file, agent)
    let res = await post(s, '/api/memory/write', { section: 'memory', content: 'Entry A: user prefers tabs\n§\nEntry C: typed in Web', revision: loaded.memory_revision })
    expect(res.status).toBe(409)
    expect(await json(res)).toEqual(refusals.conflict)
    expect(readFileSync(file, 'utf8')).toBe(agent)
    // A save with the current revision writes as before.
    const current = await json(await s.get('/api/memory'))
    expect(current.memory_revision).not.toBe(loaded.memory_revision)
    res = await post(s, '/api/memory/write', { section: 'memory', content: `${agent}\n§\nEntry C: typed in Web`, revision: current.memory_revision })
    expect(res.status).toBe(200)
    expect(readFileSync(file, 'utf8')).toBe(`${agent}\n§\nEntry C: typed in Web`)
    // The revision is keyed: it does not let the page guess a masked secret from the file's plain hash.
    expect(current.memory_revision).not.toBe(createHash('sha256').update(agent).digest('hex'))
    // The file changing between the server's read and the sidecar's locked write is a conflict too.
    const fresh = await json(await s.get('/api/memory'))
    const write = sidecar.responderFor('memory.write')
    sidecar.respond('memory.write', () => ({ written: false }))
    try {
      res = await post(s, '/api/memory/write', { section: 'memory', content: 'lost', revision: fresh.memory_revision })
    } finally {
      sidecar.respond('memory.write', write)
    }
    expect(res.status).toBe(409)
    expect(readFileSync(file, 'utf8')).toBe(`${agent}\n§\nEntry C: typed in Web`)
    // A file the sidecar cannot replace answers 403 with the fix.
    sidecar.respond('memory.write', () => { throw new SidecarError('MEMORY.md is not writable: Permission denied', { condition: 'memory_not_writable' }) })
    try {
      res = await save(s, { section: 'memory', content: 'denied' })
    } finally {
      sidecar.respond('memory.write', write)
    }
    expect(res.status).toBe(403)
    expect(String((await json(res)).error)).toContain('MEMORY.md is not writable')
    // A save without the revision it loaded is refused, and so is a stale SOUL.md save.
    res = await post(s, '/api/memory/write', { section: 'memory', content: 'blind' })
    expect(res.status).toBe(400)
    writeFileSync(join(s.state, 'SOUL.md'), 'Be brief.')
    const soul = await json(await s.get('/api/memory'))
    writeFileSync(join(s.state, 'SOUL.md'), 'Be brief and kind.')
    res = await post(s, '/api/memory/write', { section: 'soul', content: 'Be terse.', revision: soul.soul_revision })
    expect(res.status).toBe(409)
    expect(String((await json(res)).error)).toBe('SOUL.md changed after you opened it. Not saved.')
    expect(readFileSync(join(s.state, 'SOUL.md'), 'utf8')).toBe('Be brief and kind.')
    expect(readFileSync(file, 'utf8')).toBe(`${agent}\n§\nEntry C: typed in Web`)
  })

  it('saved prompts round-trip with limits', async () => {
    let res = await s.get('/api/prompts')
    expect(await json(res)).toEqual({ prompts: [] })
    res = await post(s, '/api/prompts', { text: '  hello world  ' })
    expect(res.status).toBe(200)
    const created = (await json(res)).prompt as Json
    expect(created.label).toBe('hello world')
    expect(String(created.id)).toHaveLength(12)
    res = await post(s, '/api/prompts', { text: 'x'.repeat(8001) })
    expect(res.status).toBe(400)
    res = await post(s, '/api/prompts', {})
    expect(res.status).toBe(400)
    res = await s.get('/api/prompts')
    expect(((await json(res)).prompts as Json[]).map((p) => p.id)).toEqual([created.id])
    res = await post(s, '/api/prompts', { id: created.id }, {}, 'DELETE')
    expect(await json(res)).toEqual({ ok: true })
    res = await s.get('/api/prompts')
    expect(await json(res)).toEqual({ prompts: [] })
  })

  it('commands list and exec go through the sidecar with error mapping', async () => {
    let res = await s.get('/api/commands')
    expect(res.status).toBe(200)
    const commands = (await json(res)).commands as Json[]
    expect(commands.length).toBeGreaterThan(0)
    expect(commands.some((c) => c.gateway_only === true)).toBe(false)
    res = await post(s, '/api/commands/exec', { command: '/reload-skills' })
    expect((await json(res)).output).toContain('Reloaded skills')
    res = await post(s, '/api/commands/exec', { command: '' })
    expect(res.status).toBe(400)
    sidecar.respond('commands.exec', () => { throw new SidecarError('unknown command', { condition: 'command_not_found' }) })
    res = await post(s, '/api/commands/exec', { command: '/nope' })
    expect(res.status).toBe(404)
  })

  it("a chat's command runs under that chat's session and workspace; one without a chat binds none (TAL-904)", async () => {
    const created = await json(await post(s, '/api/session/new', {}))
    const session = created.session as Json
    await post(s, '/api/commands/exec', { command: '/probe', session_id: session.session_id })
    expect(sidecar.calls.at(-1)).toEqual({ method: 'commands.exec', params: { profile_home: s.deps.profileHome('default'), command: '/probe', session_id: session.session_id, workspace: session.workspace } })
    expect(session.workspace).toBeTruthy()
    await post(s, '/api/commands/exec', { command: '/probe' })
    expect(sidecar.calls.at(-1)).toEqual({ method: 'commands.exec', params: { profile_home: s.deps.profileHome('default'), command: '/probe' } })
    // A chat that is gone refuses the command instead of running it without its workspace.
    const calls = sidecar.calls.length
    const res = await post(s, '/api/commands/exec', { command: '/probe', session_id: 'feedfacecafe' })
    expect(res.status).toBe(404)
    expect(sidecar.calls).toHaveLength(calls)
  })

  it('command bundles list and resolve through the active profile with the old statuses (TAL-265)', async () => {
    let res = await s.get('/api/commands/bundles')
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ bundles: [{ name: 'media-kit', description: 'Find media', skill_count: 2, source: 'bundle' }] })
    expect(sidecar.calls.at(-1)).toEqual({ method: 'commands.bundles', params: { profile_home: s.deps.profileHome('default') } })
    res = await post(s, '/api/commands/bundles/resolve', { command: '/media-kit find a cat' })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ name: 'media-kit', source: 'bundle', loaded_skills: ['youtube-content'], missing_skills: ['not-installed'] })
    expect(sidecar.calls.at(-1)).toEqual({ method: 'commands.bundle_resolve', params: { profile_home: s.deps.profileHome('default'), command: '/media-kit find a cat' } })
    res = await post(s, '/api/commands/bundles/resolve', { command: '  ' })
    expect(res.status).toBe(400)
    const { SidecarError } = await import('../sidecar/client.js')
    for (const [error, status, message] of [
      [new SidecarError('Bundle command not found', { condition: 'bundle_not_found' }), 404, 'Bundle command not found'],
      [new SidecarError('bad bundle name', { condition: 'invalid_params', code: -32602 }), 400, 'bad bundle name'],
      [new SidecarError('Skill bundle command unavailable', { condition: 'bundle_unavailable' }), 500, 'Skill bundle command unavailable'],
    ] as const) {
      sidecar.respond('commands.bundle_resolve', () => { throw error })
      res = await post(s, '/api/commands/bundles/resolve', { command: '/x' })
      expect(res.status).toBe(status)
      expect((await json(res)).error).toBe(message)
    }
    sidecar.respond('commands.bundle_resolve', undefined)
    sidecar.respond('commands.bundles', () => { throw new SidecarError('boom', { condition: 'sidecar_error' }) })
    expect(await json(await s.get('/api/commands/bundles'))).toEqual({ bundles: [] })
    sidecar.respond('commands.bundles', undefined)
    sidecar.status = 'stopped'
    try {
      expect(await json(await s.get('/api/commands/bundles'))).toEqual({ bundles: [] })
      expect((await post(s, '/api/commands/bundles/resolve', { command: '/media-kit' })).status).toBe(503)
    } finally {
      sidecar.status = 'ready'
    }
  })

  it('MoA resolve returns the profile config merged with its preset, 503 without MoA (TAL-265)', async () => {
    let res = await s.get('/api/commands/moa/resolve')
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body).toMatchObject({ default_preset: 'default', preset: 'default' })
    expect(typeof body.usage).toBe('string')
    expect(Array.isArray(body.reference_models)).toBe(true)
    expect(sidecar.calls.at(-1)).toEqual({ method: 'commands.moa_preset', params: { profile_home: s.deps.profileHome('default'), preset: null } })
    expect((await s.get('/api/commands/moa/resolve?preset=Frontier%20Tuned')).status).toBe(200)
    expect(sidecar.calls.at(-1)).toEqual({ method: 'commands.moa_preset', params: { profile_home: s.deps.profileHome('default'), preset: 'Frontier Tuned' } })
    const { SidecarError } = await import('../sidecar/client.js')
    sidecar.respond('commands.moa_preset', () => { throw new SidecarError('MoA runtime unavailable (hermes-agent not installed or too old)', { condition: 'moa_unavailable' }) })
    try {
      res = await s.get('/api/commands/moa/resolve')
      expect(res.status).toBe(503)
      expect((await json(res)).error).toBe('MoA runtime unavailable (hermes-agent not installed or too old)')
    } finally {
      sidecar.respond('commands.moa_preset', undefined)
    }
  })

  it('commands list merges the client-command table ahead of the Agent registry (TAL-314)', async () => {
    const row = (name: string, extra: Json = {}) => ({ name, description: `agent ${name}`, category: 'Session', aliases: [], args_hint: '', subcommands: [], cli_only: false, gateway_only: false, exec: false, prompt: null, ...extra })
    sidecar.respond('commands.registry', () => ({
      commands: [
        row('stop'), row('bg'), row('compress', { aliases: ['compact', 'squash'] }),
        row('reload-skills', { aliases: ['reload_skills'], exec: true }), row('history', { cli_only: true }), row('sethome', { gateway_only: true }),
        row('initiate-setup', { aliases: ['initiate_setup'], prompt: 'expand' }), row('blueprint', { prompt: 'unsupported' }),
        row('agents', { aliases: ['agent-list'] }), row('reload-mcp', { exec: true }), row('autoprune', { exec: true }),
        row('refine'), row('plugin-task', { category: 'Plugin', exec: true }),
      ],
    }))
    try {
      const commands = (await json(await s.get('/api/commands'))).commands as Json[]
      const names = commands.map((c) => c.name)
      // Client entries lead in display order; each name appears once and the client entry wins a clash.
      expect(names.slice(0, 3)).toEqual(['help', 'new', 'clear'])
      expect(new Set(names).size).toBe(names.length)
      expect(commands.find((c) => c.name === 'stop')).toMatchObject({ handler: 'client', clients: ['web', 'ios'] })
      // An Agent command named like a client alias is dropped, so `/bg` resolves to `background` only.
      expect(names).not.toContain('bg')
      expect(commands.find((c) => c.name === 'background')).toMatchObject({ aliases: ['bg'], handler: 'client' })
      expect(commands.find((c) => c.name === 'compress')).toMatchObject({ aliases: ['compact'], handler: 'client' })
      expect(commands.find((c) => c.name === 'branch')).toMatchObject({ aliases: ['fork'] })
      // Web-only commands carry the message other clients show.
      expect(commands.find((c) => c.name === 'terminal')).toMatchObject({ clients: ['web'], unsupported_message: 'Terminal is not available in the mobile app.' })
      expect(commands.find((c) => c.name === 'usage')?.clients).toEqual(['web'])
      // TAL-2641: Web runs /handoff through the owner's native verbs; the App adopts it in TAL-2311.
      expect(commands.filter((c) => c.name === 'handoff')).toEqual([expect.objectContaining({ handler: 'client', clients: ['web'], unsupported_message: 'Handoff is not available in the mobile app yet.' })])
      // Agent rows follow; only executable commands and expandable prompts list clients.
      expect(names.slice(-9)).toEqual(['reload-skills', 'history', 'initiate-setup', 'blueprint', 'agents', 'reload-mcp', 'autoprune', 'refine', 'plugin-task'])
      expect(commands.find((c) => c.name === 'reload-skills')).toMatchObject({ handler: 'agent', clients: ['web', 'ios'], aliases: ['reload_skills'], exec: true })
      expect(commands.find((c) => c.name === 'history')).toMatchObject({ handler: 'agent', clients: [], unsupported_message: '/history runs only in the Hermes CLI.', exec: false })
      expect(commands.find((c) => c.name === 'agents')).toMatchObject({ handler: 'agent', clients: [], aliases: ['agent-list'], unsupported_message: '/agents runs only in the Hermes CLI.', exec: false })
      for (const name of ['reload-mcp', 'autoprune', 'refine', 'plugin-task']) {
        expect(commands.find((c) => c.name === name)).toMatchObject({ handler: 'agent', clients: ['web', 'ios'], exec: true })
      }
      expect(names).not.toContain('sethome')
      // TAL-817: an Agent prompt built-in the sidecar expands runs everywhere as a prompt turn; one it cannot is offered nowhere.
      expect(commands.find((c) => c.name === 'initiate-setup')).toMatchObject({ handler: 'prompt', clients: ['web', 'ios'], aliases: ['initiate_setup'] })
      expect(commands.find((c) => c.name === 'initiate-setup')).not.toHaveProperty('unsupported_message')
      expect(commands.find((c) => c.name === 'blueprint')).toMatchObject({ handler: 'agent', clients: [], unsupported_message: '/blueprint is not available in Talaria yet.' })
    } finally {
      const recorded = loadSidecarFixtures().get('commands.registry')?.[0]?.result
      sidecar.respond('commands.registry', () => recorded as never)
    }
  })

  it('classifies submitted text from the shared fixture without running anything, and fails closed without the registry (TAL-1927)', async () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/command-decisions.json'), 'utf8')) as { registry: Json[]; cases: { text: string; decision: Json }[] }
    sidecar.respond('commands.registry', () => ({ commands: fixture.registry }) as never)
    const classify = (text: string) => post(s, '/api/commands/classify', { text })
    const effects = () => sidecar.calls.filter((c) => c.method !== 'commands.registry' && /^(commands|chat)\./.test(c.method)).length
    try {
      const before = effects()
      for (const { text, decision } of fixture.cases) {
        const res = await classify(text)
        expect(res.status, text).toBe(200)
        expect(await json(res), text).toEqual(decision)
      }
      expect(effects()).toBe(before)
      // Without the registry, plain text and the client table still decide; any other command token is refused.
      sidecar.respond('commands.registry', () => { throw new SidecarError('boom', { condition: 'sidecar_unavailable' }) })
      expect(await json(await classify('/FORK Copy'))).toEqual({ kind: 'client', name: 'branch', args: 'Copy' })
      expect(await json(await classify('/tmp/example.js explain'))).toEqual({ kind: 'text' })
      const unavailable = await classify('/unknownword')
      expect(unavailable.status).toBe(503)
      expect((await json(unavailable)).error).toBe('Slash commands are unavailable because the Agent command registry could not be loaded.')
    } finally {
      const recorded = loadSidecarFixtures().get('commands.registry')?.[0]?.result
      sidecar.respond('commands.registry', () => recorded as never)
    }
  })

  it('commands mark arguments accepted without a value as optional (TAL-1759)', async () => {
    const commands = (await json(await s.get('/api/commands'))).commands as Json[]
    for (const [name, args_hint] of [['reasoning', '[show|hide|<level>]'], ['personality', '[name]'], ['goal', '[text]']]) {
      expect(commands.find((c) => c.name === name)).toMatchObject({ args_hint })
    }
  })

  it('commands publish the other `_`/`-` spelling of a server-run command without shadowing a literal name (TAL-1577)', async () => {
    const row = (name: string, extra: Json = {}) => ({ name, description: `agent ${name}`, category: 'Plugin', aliases: [], args_hint: '', subcommands: [], cli_only: false, gateway_only: false, exec: true, prompt: null, ...extra })
    const catalog = async (rows: Json[]) => {
      sidecar.respond('commands.registry', () => ({ commands: rows }) as never)
      return (await json(await s.get('/api/commands'))).commands as Json[]
    }
    const aliasesOf = (commands: Json[], name: string) => commands.find((c) => c.name === name)?.aliases
    try {
      let commands = await catalog([row('knowledge-loop'), row('plugin_review'), row('Mixed-Case')])
      expect(aliasesOf(commands, 'knowledge-loop')).toEqual(['knowledge_loop'])
      expect(aliasesOf(commands, 'plugin_review')).toEqual(['plugin-review'])
      expect(aliasesOf(commands, 'Mixed-Case')).toEqual(['Mixed_Case'])
      // Client entries are untouched, and every typed name still resolves to one entry.
      const clientRows = commands.filter((c) => c.handler === 'client')
      expect(clientRows.map((c) => [c.name, c.aliases])).toEqual(CLIENT_COMMANDS.map((c) => [c.name, c.aliases]))
      const all = (cs: Json[]) => cs.flatMap((c) => [c.name, ...(c.aliases as string[])])
      expect(new Set(all(commands)).size).toBe(all(commands).length)

      // Both literal spellings registered, in either order: each stays its own command and neither gets the other's name.
      for (const rows of [[row('plugin-review'), row('plugin_review')], [row('plugin_review'), row('plugin-review')]]) {
        commands = await catalog(rows)
        expect(aliasesOf(commands, 'plugin-review')).toEqual([])
        expect(aliasesOf(commands, 'plugin_review')).toEqual([])
      }
      // A literal name is reserved before an earlier row's explicit alias can take it.
      commands = await catalog([row('lint', { aliases: ['plugin_review'] }), row('plugin_review')])
      expect(aliasesOf(commands, 'lint')).toEqual([])
      expect(aliasesOf(commands, 'plugin_review')).toEqual(['plugin-review'])
      // Explicit aliases outrank generated ones; alias-only clashes go to the first row in server order.
      commands = await catalog([row('knowledge-loop'), row('loop', { aliases: ['knowledge_loop'] }), row('a-b_c'), row('a_b-c')])
      expect(aliasesOf(commands, 'knowledge-loop')).toEqual([])
      expect(aliasesOf(commands, 'loop')).toEqual(['knowledge_loop'])
      expect(aliasesOf(commands, 'a-b_c')).toEqual(['a_b_c', 'a-b-c'])
      expect(aliasesOf(commands, 'a_b-c')).toEqual([])
      // The sidecar runs an Agent command and its explicit aliases before any plugin, so a plugin named like one is not listed.
      commands = await catalog([row('reload-skills', { category: 'Tools & Skills', aliases: ['reload_skills'] }), row('reload_skills'), row('reload-mcp', { category: 'Tools & Skills' }), row('reload_mcp')])
      expect(aliasesOf(commands, 'reload-skills')).toEqual(['reload_skills'])
      expect(commands.filter((c) => c.name === 'reload_skills')).toEqual([])
      expect(aliasesOf(commands, 'reload-mcp')).toEqual([])
      expect(aliasesOf(commands, 'reload_mcp')).toEqual([])
      // Names are reserved case-insensitively, as clients and the sidecar match them.
      commands = await catalog([row('knowledge_loop'), row('Knowledge-Loop'), row('KNOWLEDGE_LOOP')])
      expect(aliasesOf(commands, 'knowledge_loop')).toEqual([])
      expect(aliasesOf(commands, 'Knowledge-Loop')).toEqual([])
      expect(commands.filter((c) => c.name === 'KNOWLEDGE_LOOP')).toEqual([])
      // Only commands the server runs get one: CLI-only, unsupported, prompt and chat-turn rows keep their aliases.
      commands = await catalog([
        row('history-log', { cli_only: true, exec: false }), row('blue-print', { prompt: 'unsupported', exec: false }),
        row('initiate-setup', { prompt: 'expand', exec: false, aliases: ['initiate_setup'] }), row('say-hi', { exec: false, category: 'Session' }),
        row('reload-skills', { aliases: ['reload_skills'] }), row('knowledgebase'), row('knowledge'),
      ])
      expect(aliasesOf(commands, 'history-log')).toEqual([])
      expect(aliasesOf(commands, 'blue-print')).toEqual([])
      expect(aliasesOf(commands, 'initiate-setup')).toEqual(['initiate_setup'])
      expect(aliasesOf(commands, 'say-hi')).toEqual([])
      expect(aliasesOf(commands, 'reload-skills')).toEqual(['reload_skills'])
      expect(aliasesOf(commands, 'knowledgebase')).toEqual([])
      expect(aliasesOf(commands, 'knowledge')).toEqual([])
    } finally {
      const recorded = loadSidecarFixtures().get('commands.registry')?.[0]?.result
      sidecar.respond('commands.registry', () => recorded as never)
    }
  })

  it('lists the commands a client runs for a typed prefix, an exact name or alias first, ranked before the bound (TAL-2314)', async () => {
    const row = (name: string, extra: Json = {}) => ({ name, description: `agent ${name}`, category: 'Plugin', aliases: [], args_hint: '', subcommands: [], cli_only: false, gateway_only: false, exec: true, prompt: null, ...extra })
    const suggest = async (query: string) => ((await json(await s.get(`/api/commands?${query}`))).commands as Json[]).map((c) => c.name)
    const filler = Array.from({ length: 45 }, (_, i) => row(`zz${String(i).padStart(2, '0')}`))
    sidecar.respond('commands.registry', () => ({ commands: [
      row('Model-Card'), row('mod'), row('lint', { aliases: ['re'] }), row('history', { cli_only: true, exec: false, category: 'Session' }),
      row('plugin-review-all'), row('plugin_review'), row('own-a'), row('own_a'), ...filler, row('zz'),
    ] }))
    try {
      // The reported /mod: the exact plugin leads the client's longer /model, which keeps its place among the rest.
      expect(await suggest('prefix=mod&client=web')).toEqual(['mod', 'model', 'Model-Card'])
      expect(await suggest('prefix=MOD&client=web')).toEqual(['mod', 'model', 'Model-Card'])
      // A short prefix with no exact entry keeps catalog order, so its established first row stays first.
      expect(await suggest('prefix=mo&client=web')).toEqual(['model', 'Model-Card', 'mod'])
      // An explicit alias that equals the prefix leads too, and an entry matching by name and alias is listed once.
      expect(await suggest('prefix=re&client=web')).toEqual(['lint', 'retry', 'reasoning'])
      expect(await suggest('prefix=comp&client=web')).toEqual(['compress'])
      expect(await suggest('prefix=bg&client=web')).toEqual(['background'])
      // Separator spellings resolve as reserved (TAL-1577): a generated alias names its command; a literal keeps its own.
      expect(await suggest('prefix=plugin-review&client=web')).toEqual(['plugin_review', 'plugin-review-all'])
      expect(await suggest('prefix=own_a&client=web')).toEqual(['own_a'])
      expect(await suggest('prefix=own-a&client=web')).toEqual(['own-a'])
      // Only commands the requesting client runs; without a client, only commands no client runs are left out.
      expect(await suggest('prefix=term&client=web')).toEqual(['terminal'])
      expect(await suggest('prefix=term&client=ios')).toEqual([])
      expect(await suggest('prefix=term')).toEqual(['terminal'])
      expect(await suggest('prefix=hist&client=web')).toEqual([])
      expect(await suggest('prefix=nothing&client=web')).toEqual([])
      // Ranking comes before the bound: an exact name listed after 45 longer ones is still offered, first.
      const bounded = await suggest('prefix=zz&client=web')
      expect(bounded).toHaveLength(40)
      expect(bounded.slice(0, 3)).toEqual(['zz', 'zz00', 'zz01'])
      // An empty prefix lists the client's commands in catalog order, bounded; callers without a query keep the whole catalog.
      const all = (await json(await s.get('/api/commands'))).commands as Json[]
      expect(await suggest('prefix=&client=web')).toEqual(all.filter((c) => (c.clients as string[]).includes('web')).map((c) => c.name).slice(0, 40))
      expect(all.map((c) => c.name)).toContain('history')
      expect(all.length).toBeGreaterThan(40)
    } finally {
      const recorded = loadSidecarFixtures().get('commands.registry')?.[0]?.result
      sidecar.respond('commands.registry', () => recorded as never)
    }
  })

  it('reserves a name the Agent retired ahead of plugin commands, offers it to no client, and keeps Talaria runtime commands (TAL-2812)', async () => {
    const row = (name: string, extra: Json = {}) => ({ name, description: `agent ${name}`, category: 'Plugin', aliases: [], args_hint: '', subcommands: [], cli_only: false, gateway_only: false, exec: true, prompt: null, ...extra })
    const retired = (name: string, replacement: string, aliases: string[] = []) => row(name, { category: 'Retired', aliases, exec: false, retired: replacement })
    sidecar.respond('commands.registry', () => ({ commands: [
      row('reload-mcp', { category: 'Tools & Skills' }), retired('sessions', 'resume'), retired('set-home', 'sethome', ['set_home']),
      row('sessions'), row('set_home'), row('sessions-export'),
    ] }))
    const suggest = async (query: string) => ((await json(await s.get(`/api/commands?${query}`))).commands as Json[]).map((c) => c.name)
    try {
      const commands = (await json(await s.get('/api/commands'))).commands as Json[]
      expect(commands.filter((c) => c.name === 'sessions')).toEqual([expect.objectContaining({ handler: 'agent', clients: [], exec: false, unsupported_message: '/sessions is now /resume.' })])
      expect(commands.filter((c) => c.name === 'set_home')).toEqual([])
      expect(commands.find((c) => c.name === 'set-home')).toMatchObject({ aliases: ['set_home'], clients: [], unsupported_message: '/set-home is now /sethome.' })
      expect(commands.find((c) => c.name === 'reload-mcp')).toMatchObject({ clients: ['web', 'ios'], exec: true })
      expect(await suggest('prefix=sess&client=web')).toEqual(['sessions-export'])
      expect(await suggest('prefix=set&client=ios')).toEqual([])
    } finally {
      const recorded = loadSidecarFixtures().get('commands.registry')?.[0]?.result
      sidecar.respond('commands.registry', () => recorded as never)
    }
  })

  it('exec runs a generated separator alias as its command once, with the argument bytes unchanged (TAL-1577)', async () => {
    const row = (name: string, extra: Json = {}) => ({ name, description: `agent ${name}`, category: 'Plugin', aliases: [], args_hint: '', subcommands: [], cli_only: false, gateway_only: false, exec: true, prompt: null, ...extra })
    sidecar.respond('commands.registry', () => ({ commands: [row('knowledge-loop'), row('plugin-review'), row('plugin_review'), row('reload-skills', { aliases: ['reload_skills'] }), row('history-log', { cli_only: true, exec: false }), row('Mixed-Case')] }))
    const sent = async (command: string) => {
      const before = sidecar.calls.filter((c) => c.method === 'commands.exec').length
      await post(s, '/api/commands/exec', { command })
      const execs = sidecar.calls.filter((c) => c.method === 'commands.exec')
      expect(execs).toHaveLength(before + 1)
      return (execs.at(-1)?.params as Json).command
    }
    try {
      expect(await sent('/knowledge_loop  Draft_A-b\n  "x_y"')).toBe('/knowledge-loop  Draft_A-b\n  "x_y"')
      expect(await sent('/KNOWLEDGE_LOOP')).toBe('/knowledge-loop')
      expect(await sent('knowledge_loop go')).toBe('knowledge-loop go')
      expect(await sent('/mixed_case')).toBe('/Mixed-Case')
      // A literal registered spelling, an explicit alias, a trailing separator and a non-executable row pass unchanged.
      expect(await sent('/plugin_review x')).toBe('/plugin_review x')
      expect(await sent('/plugin-review x')).toBe('/plugin-review x')
      expect(await sent('/reload_skills')).toBe('/reload_skills')
      expect(await sent('/knowledge_ x')).toBe('/knowledge_ x')
      expect(await sent('/history_log')).toBe('/history_log')
      // A plugin spelled like an Agent command's alias, or a literal differing only in case, is never rewritten onto another command.
      sidecar.respond('commands.registry', () => ({ commands: [row('reload-skills', { category: 'Tools & Skills', aliases: ['reload_skills'] }), row('reload_skills'), row('knowledge_loop'), row('Knowledge-Loop')] }))
      expect(await sent('/reload_skills')).toBe('/reload_skills')
      expect(await sent('/knowledge_loop')).toBe('/knowledge_loop')
      expect(await sent('/knowledge-loop')).toBe('/knowledge-loop')
      // Without the Agent registry nothing is rewritten.
      sidecar.respond('commands.registry', () => { throw new SidecarError('boom', { condition: 'sidecar_error' }) })
      expect(await sent('/knowledge_loop')).toBe('/knowledge_loop')
      // Bundles are not catalog rows: the Agent's own resolver owns their spelling, so the route forwards the text as typed.
      await post(s, '/api/commands/bundles/resolve', { command: '/media_kit find a cat' })
      expect(sidecar.calls.at(-1)).toEqual({ method: 'commands.bundle_resolve', params: { profile_home: s.deps.profileHome('default'), command: '/media_kit find a cat' } })
    } finally {
      const recorded = loadSidecarFixtures().get('commands.registry')?.[0]?.result
      sidecar.respond('commands.registry', () => recorded as never)
    }
  })

  it('MCP inventory masks secrets and actions edit config.yaml', async () => {
    let res = await s.get('/api/mcp/servers')
    expect(res.status).toBe(200)
    let body = await json(res)
    const servers = body.servers as Json[]
    expect(servers.map((r) => r.name)).toEqual(['joplin', 'local', 'broken'])
    expect(servers[0]).toMatchObject({ transport: 'http', enabled: true, active: false, status: 'configured', health: 'unknown', headers: { Authorization: '••••••' } })
    expect(servers[1]).toMatchObject({ transport: 'stdio', enabled: false, status: 'disabled', health: 'not_checked' })
    expect(servers[2]).toMatchObject({ transport: 'invalid', status: 'invalid_config' })
    expect(body.toggle_supported).toBe(true)
    res = await s.get('/api/mcp/tools')
    body = await json(res)
    expect(body).toMatchObject({ tools: [], total: 0, source: 'none', unavailable_servers: ['joplin'] })
    res = await post(s, '/api/mcp/servers/local', { enabled: true })
    expect(await json(res)).toEqual({ ok: true, name: 'local', enabled: true })
    res = await post(s, '/api/mcp/servers/new-one', { url: 'https://x.example/mcp', headers: { 'X-Token': 'abc' }, timeout: '30' })
    expect(res.status).toBe(200)
    expect((await json(res)).server).toMatchObject({ name: 'new-one', transport: 'http', headers: { 'X-Token': '••••••' }, timeout: 30 })
    res = await post(s, '/api/mcp/servers/new-one', { url: 'https://x.example/mcp', headers: { 'X-Token': '••••••' } }, {}, 'PUT')
    expect(res.status).toBe(200)
    expect(((configs.get(s.state)?.mcp_servers as Json)['new-one'] as Json).headers).toEqual({ 'X-Token': 'abc' })
    res = await post(s, '/api/mcp/servers/new-one', { enabled: false }, {}, 'PATCH')
    expect(await json(res)).toEqual({ ok: true, name: 'new-one', enabled: false })
    res = await post(s, '/api/mcp/servers/new-one', {}, {}, 'DELETE')
    expect(await json(res)).toEqual({ ok: true, deleted: 'new-one' })
    res = await post(s, '/api/mcp/servers/new-one', { delete: true })
    expect(res.status).toBe(404)
    res = await post(s, '/api/mcp/servers/x', { nothing: true })
    expect(res.status).toBe(400)
  })

  it('notes drawer stays disabled by default', async () => {
    let res = await s.get('/api/notes/sources')
    expect(await json(res)).toMatchObject({ enabled: false, source: 'disabled', sources: [] })
    res = await s.get('/api/notes/search?q=x')
    expect(res.status).toBe(404)
  })

  it('TAL-1734: /api/plugins asks for its list, settings, OAuth, isolation and auto-update state at once and returns the same body', async () => {
    const row = { name: 'probe', key: 'probe', version: '1', description: '', enabled: true, kind: 'standalone' as const, activation: 'enabled' as const, hooks: [] }
    const oauthClient = { id: 'google', state: 'logged_out' as const, authorize_host: 'idp.example.test', token_host: 'token.example.test' }
    const isolationRow = (name: string) => ({ name, isolation: 'in_process' as const, third_party_plugins: 1 })
    let gate: Promise<void> = Promise.resolve()
    const started: string[] = []
    const held = async <T>(method: string, value: T) => { started.push(method); await gate; return value }
    sidecar.respond('plugins.list', () => held('plugins.list', { plugins: [row], supported_hooks: ['pre_tool_call'] }))
    sidecar.respond('plugins.settings', () => held('plugins.settings', { supported: true, plugins: [{ key: 'probe', fields: [] }] }))
    sidecar.respond('plugins.oauth_status', () => held('plugins.oauth_status', { supported: true, plugins: [{ key: 'probe', clients: [oauthClient] }] }))
    sidecar.respond('plugins.isolation', () => held('plugins.isolation', { profiles: [isolationRow('default'), isolationRow('work')] }))
    sidecar.respond('plugins.auto_update', () => held('plugins.auto_update', { supported: true, auto_apply: false, check_hours: 24 }))
    sidecar.respond('plugins.idle_tasks', () => held('plugins.idle_tasks', { tasks: [] }))
    sidecar.respond('gateway.mode', () => ({ gateway_mode: 'stopped' }))
    try {
      const expected = {
        plugins: [{ ...row, can_toggle: false, settings: [], oauth_clients: [{ ...oauthClient, can_sign_out: false }] }],
        total: 1, empty: false, supported_hooks: ['pre_tool_call'], read_only: false, plugin_isolation_advisory: true,
        auto_update: { auto_apply: false, check_hours: 24, inactive_reason: 'no_gateway' }, idle_task_runner: 'none',
        groups: [{ id: 'installed', plugin_keys: [], enabled_count: 0, total_count: 0, enabled_percent: 0 }, { id: 'other', plugin_keys: ['probe'], enabled_count: 1, total_count: 1, enabled_percent: 100 }],
        summary: { installed: 0, bundled: 1, enabled: 1, total: 1, updates: 0, updates_tone: null },
      }
      expect(await json(await s.get('/api/plugins'))).toEqual(expected)
      let release!: () => void
      gate = new Promise((resolve) => { release = resolve })
      started.length = 0
      const page = s.get('/api/plugins')
      await vi.waitFor(() => { expect([...started].sort()).toEqual(['plugins.auto_update', 'plugins.idle_tasks', 'plugins.isolation', 'plugins.list', 'plugins.oauth_status', 'plugins.settings']) })
      release()
      expect(await json(await page)).toEqual(expected)
    } finally {
      for (const method of ['plugins.list', 'plugins.settings', 'plugins.oauth_status', 'plugins.isolation', 'plugins.auto_update', 'plugins.idle_tasks', 'gateway.mode'] as const) sidecar.respond(method, undefined)
    }
  })

  it('TAL-2664: ships each plugin\'s idle tasks with server-owned status, next due time and pause availability, and who runs them', async () => {
    const row = (key: string) => ({ name: key, key, version: '1', description: '', enabled: true, kind: 'standalone', activation: 'enabled', hooks: [] })
    const task: SidecarResult<'plugins.idle_task_set_paused'> = { plugin: 'probe', task: 'compact', seeded: true, paused: false, run_count: 3, last_run_at: '2026-11-20T08:00:00+00:00', next_due_at: '2026-11-21T08:00:00+00:00', interval_hours: 24, last_status: 'ok', last_result: 'Compacted 12 notes' }
    const tasks: SidecarResult<'plugins.idle_tasks'> = { tasks: [
      { ...task, task: 'compact' },
      { ...task, task: 'broken', last_status: 'error', last_result: 'RuntimeError: boom' },
      { ...task, task: 'held', paused: true },
      { ...task, task: 'fresh', last_status: null, last_run_at: 'not a time', last_result: null },
      { plugin: 'probe', task: 'unseen', seeded: false, paused: false, run_count: 0, last_run_at: null, next_due_at: null, interval_hours: 6, last_status: null, last_result: null },
    ] }
    let gateway: 'own' | 'stopped' = 'stopped'
    sidecar.respond('plugins.list', () => ({ plugins: [row('probe'), row('quiet')], supported_hooks: [] }))
    sidecar.respond('plugins.idle_tasks', () => tasks)
    sidecar.respond('gateway.mode', () => ({ gateway_mode: gateway }))
    const view = { status: 'ok', paused: false, run_count: 3, last_run_at: '2026-11-20T08:00:00.000Z', next_due_at: '2026-11-21T08:00:00.000Z', interval_hours: 24, last_result: 'Compacted 12 notes', can_pause: true }
    try {
      let body = await json(await s.get('/api/plugins'))
      expect(body.idle_task_runner).toBe('none')
      const [probe, quiet] = body.plugins as Json[]
      expect(quiet).not.toHaveProperty('idle_tasks')
      expect(probe!.idle_tasks).toEqual([
        { ...view, name: 'compact' },
        { ...view, name: 'broken', status: 'error', last_result: 'RuntimeError: boom' },
        { ...view, name: 'held', status: 'paused', paused: true, next_due_at: null },
        { ...view, name: 'fresh', status: 'waiting', last_run_at: null, last_result: null },
        { name: 'unseen', status: 'not_seeded', paused: false, run_count: 0, last_run_at: null, next_due_at: null, interval_hours: 6, last_result: null, can_pause: false },
      ])
      gateway = 'own'
      expect((await json(await s.get('/api/plugins'))).idle_task_runner).toBe('gateway')
      sidecar.respond('plugins.idle_tasks', () => { throw new SidecarError('state unreadable', { condition: 'internal' }) })
      body = await json(await s.get('/api/plugins'))
      expect(body).not.toHaveProperty('idle_task_runner')
      expect((body.plugins as Json[]).map((plugin) => plugin.key)).toEqual(['probe', 'quiet'])
    } finally {
      for (const method of ['plugins.list', 'plugins.idle_tasks', 'gateway.mode'] as const) sidecar.respond(method, undefined)
    }
  })

  it('TAL-2664: pauses or resumes one idle task through the Agent, answers with the read-back task and maps its refusals', async () => {
    const calls: unknown[] = []
    sidecar.respond('plugins.idle_task_set_paused', (params) => { calls.push(params); return { plugin: 'probe', task: params.task, seeded: true, paused: params.paused, run_count: 1, last_run_at: '2026-11-20T08:00:00+00:00', next_due_at: '2026-11-21T08:00:00+00:00', interval_hours: 24, last_status: 'ok', last_result: null } })
    try {
      expect(await json(await post(s, '/api/plugins/idle-task', { key: 'probe', task: 'compact', paused: true }))).toEqual({ name: 'compact', status: 'paused', paused: true, run_count: 1, last_run_at: '2026-11-20T08:00:00.000Z', next_due_at: null, interval_hours: 24, last_result: null, can_pause: true })
      expect(await json(await post(s, '/api/plugins/idle-task', { key: 'probe', task: 'compact', paused: false }))).toMatchObject({ status: 'ok', paused: false, next_due_at: '2026-11-21T08:00:00.000Z' })
      expect(calls).toEqual([{ profile_home: s.deps.profileHome('default'), key: 'probe', task: 'compact', paused: true }, { profile_home: s.deps.profileHome('default'), key: 'probe', task: 'compact', paused: false }])
      expect((await post(s, '/api/plugins/idle-task', { key: 'probe', task: 'compact', paused: 'yes' })).status).toBe(400)
      for (const [condition, status] of [['idle_task_not_found', 404], ['idle_task_not_saved', 409]] as const) {
        sidecar.respond('plugins.idle_task_set_paused', () => { throw new SidecarError(`refused: ${condition}`, { condition }) })
        const refused = await post(s, '/api/plugins/idle-task', { key: 'probe', task: 'compact', paused: true })
        expect(refused.status).toBe(status)
        expect(await json(refused)).toMatchObject({ error: `refused: ${condition}`, condition })
      }
    } finally {
      sidecar.respond('plugins.idle_task_set_paused', undefined)
    }
  })

  it('TAL-820: Settings advises plugins.isolation: host when several profiles have third-party plugins and one runs them in-process', async () => {
    const row = (name: string, isolation: 'in_process' | 'host', plugins: number) => ({ name, isolation, third_party_plugins: plugins })
    const cases: [ReturnType<typeof row>[], boolean][] = [
      [[row('default', 'in_process', 1), row('work', 'in_process', 2)], true],
      [[row('default', 'host', 1), row('work', 'in_process', 1)], true],
      [[row('default', 'in_process', 1), row('work', 'in_process', 0)], false],
      [[row('default', 'in_process', 0), row('work', 'in_process', 3), row('play', 'host', 0)], false],
      [[row('default', 'host', 1), row('work', 'host', 1)], false],
    ]
    const bases: string[] = []
    try {
      for (const [profiles, advisory] of cases) {
        sidecar.respond('plugins.isolation', (params) => { bases.push(params.base_home); return { profiles } })
        expect((await json(await s.get('/api/plugins'))).plugin_isolation_advisory).toBe(advisory)
      }
      expect(new Set(bases)).toEqual(new Set([s.deps.profileHome('default')]))
      // A survey failure drops only the advisory.
      sidecar.respond('plugins.isolation', () => { throw new SidecarError('survey failed', { condition: 'yaml_unavailable' }) })
      const body = await json(await s.get('/api/plugins'))
      expect(body.plugin_isolation_advisory).toBe(false)
      expect(body.unavailable).toBeUndefined()
    } finally {
      sidecar.respond('plugins.isolation', undefined)
    }
  })

  it('TAL-2129: q keeps plugins whose name (else key) or description contains it; total counts the install', async () => {
    const row = { version: '1', enabled: true, kind: 'standalone', activation: 'enabled', hooks: [] }
    sidecar.respond('plugins.list', () => ({ supported_hooks: [], plugins: [
      { ...row, key: 'inbox', name: 'Gmail Inbox', description: 'Reads messages' },
      { ...row, key: 'notes', name: 'Notes', description: 'Files MAIL digests' },
      { ...row, key: 'mailbox', name: '', description: 'Keyed only' },
      { ...row, key: 'calendar', name: 'Calendar', description: 'Events' },
    ] }))
    try {
      const keysFor = async (path: string) => { const body = await json(await s.get(path)); return { keys: (body.plugins as Json[]).map((p) => p.key), total: body.total, empty: body.empty } }
      expect(await keysFor('/api/plugins?q=%20mAiL%20')).toEqual({ keys: ['inbox', 'notes', 'mailbox'], total: 4, empty: false })
      expect(await keysFor('/api/plugins?q=nothing')).toEqual({ keys: [], total: 4, empty: false })
      for (const path of ['/api/plugins', '/api/plugins?q=', '/api/plugins?q=%20']) expect(await keysFor(path)).toEqual({ keys: ['inbox', 'notes', 'mailbox', 'calendar'], total: 4, empty: false })
    } finally {
      sidecar.respond('plugins.list', undefined)
    }
  })

  it('TAL-1829: carries the update reason on its row with credentials redacted', async () => {
    const row = { name: 'probe', key: 'probe', version: '1', description: '', enabled: false, kind: 'standalone', activation: 'disabled', hooks: [] }
    sidecar.respond('plugins.list', () => ({ plugins: [{ ...row, disabled_reason: { kind: 'update', reason: 'build failed at https://user:synthetic-secret@index.example.test/simple' } }, { ...row, key: 'by-hand' }], supported_hooks: [] }))
    try {
      const plugins = (await json(await s.get('/api/plugins'))).plugins as Json[]
      const shown = JSON.stringify(plugins[0]?.disabled_reason)
      expect(shown).toContain('{"kind":"update","reason":"build failed at ')
      expect(shown).not.toContain('synthetic-secret')
      expect(plugins[1]?.disabled_reason).toBeUndefined()
      // The setting is not a way to read an index credential.
      await post(s, '/api/settings', { api_redact_enabled: false })
      expect(JSON.stringify(((await json(await s.get('/api/plugins'))).plugins as Json[])[0]?.disabled_reason)).not.toContain('synthetic-secret')
    } finally {
      await post(s, '/api/settings', { api_redact_enabled: true })
      sidecar.respond('plugins.list', undefined)
    }
  })

  it('TAL-1829: a URL the 300-character cut split before its @ leaks no credential; a short reason keeps its host', async () => {
    const row = { name: 'probe', key: 'probe', version: '1', description: '', enabled: false, kind: 'standalone', activation: 'disabled', hooks: [] }
    const cut = 'https://user:ordinary-passwo'
    // As the Agent's record cuts it, as the sidecar's limit cuts it, and a short reason.
    const reasons = [`${'x'.repeat(300 - cut.length - 1)} ${cut}`, `${'x'.repeat(300 - cut.length - 2)} ${cut}…`, 'build failed at https://index.example.test']
    expect(reasons[0]).toHaveLength(300)
    expect(reasons[1]).toHaveLength(300)
    sidecar.respond('plugins.list', () => ({ plugins: reasons.map((reason, i) => ({ ...row, key: `p${i}`, disabled_reason: { kind: 'update' as const, reason } })), supported_hooks: [] }))
    try {
      const plugins = (await json(await s.get('/api/plugins'))).plugins as Json[]
      for (const plugin of plugins.slice(0, 2)) {
        expect(JSON.stringify(plugin.disabled_reason)).not.toContain('ordinary-passwo')
        expect(JSON.stringify(plugin.disabled_reason)).toContain('xxx')
      }
      expect(plugins[2]?.disabled_reason).toEqual({ kind: 'update', reason: reasons[2] })
    } finally {
      sidecar.respond('plugins.list', undefined)
    }
  })

  it('TAL-1275: exposes cached plugin updates and forwards consent under the selected profile', async () => {
    const row = { name: 'probe', key: 'probe', version: '1', description: '', enabled: false, kind: 'standalone', activation: 'disabled', hooks: [] }
    const calls: unknown[] = []
    sidecar.respond('plugins.list', () => ({ plugins: [{ ...row, update_available: true, latest_revision: 'new-sha' }, { ...row, key: 'legacy' }], supported_hooks: [] }))
    sidecar.respond('plugins.update', (params) => {
      calls.push(params)
      return params.accept_caution ? { status: 'updated', key: params.key, restart_required: true, platforms_restarted: ['telegram'] } : { status: 'needs_consent', key: params.key, verdict: 'caution', findings: 'Review this revision', consent_token: 'synthetic-consent' }
    })
    try {
      const body = await json(await s.get('/api/plugins'))
      const plugins = body.plugins as Json[]
      expect(plugins[0]?.update).toEqual({ available: true, latest_revision: 'new-sha' })
      expect(plugins[1]?.update).toBeUndefined()
      expect(await json(await post(s, '/api/plugins/update', { key: 'probe' }))).toMatchObject({ status: 'needs_consent', verdict: 'caution', findings: 'Review this revision', consent_token: 'synthetic-consent' })
      expect(await json(await post(s, '/api/plugins/update', { key: 'probe', accept_caution: true, consent_token: 'synthetic-consent' }))).toEqual({ status: 'updated', key: 'probe', restart_required: true, platforms_restarted: ['telegram'] })
      expect(calls).toEqual([{ profile_home: s.deps.profileHome('default'), key: 'probe', accept_caution: false }, { profile_home: s.deps.profileHome('default'), key: 'probe', accept_caution: true, consent_token: 'synthetic-consent' }])
      sidecar.respond('plugins.update', (params) => ({ status: 'blocked', key: params.key, verdict: 'dangerous', findings: 'Dangerous revision' }))
      expect(await json(await post(s, '/api/plugins/update', { key: 'probe', accept_caution: true }))).toMatchObject({ status: 'blocked', verdict: 'dangerous' })
      sidecar.respond('plugins.update', () => { throw new SidecarError('Confirmation changed; review again', { condition: 'plugin_update_consent_changed' }) })
      expect((await post(s, '/api/plugins/update', { key: 'probe', accept_caution: true, consent_token: 'stale-consent' })).status).toBe(409)
      expect((await post(s, '/api/plugins/update', { key: 'probe', accept_caution: 'yes' })).status).toBe(400)
    } finally {
      sidecar.respond('plugins.list', undefined)
      sidecar.respond('plugins.update', undefined)
    }
  })

  it('TAL-1914: ships the switch and its effect only on an Agent that has it, and maps the Agent refusal', async () => {
    const row = { name: 'probe', key: 'probe', version: '1', description: '', enabled: true, kind: 'standalone', activation: 'enabled', hooks: [] }
    const state = { supported: true, auto_apply: false, check_hours: 24 }
    const writes: unknown[] = []
    let gateway: 'own' | 'stopped' = 'stopped'
    sidecar.respond('plugins.list', () => ({ plugins: [row], supported_hooks: [] }))
    sidecar.respond('plugins.auto_update', () => state)
    sidecar.respond('gateway.mode', () => ({ gateway_mode: gateway }))
    sidecar.respond('plugins.auto_update_set', (params) => { writes.push(params); return { ...state, auto_apply: params.enabled } })
    try {
      expect((await json(await s.get('/api/plugins'))).auto_update).toEqual({ auto_apply: false, check_hours: 24, inactive_reason: 'no_gateway' })
      gateway = 'own'
      expect((await json(await s.get('/api/plugins'))).auto_update).toEqual({ auto_apply: false, check_hours: 24, inactive_reason: null })
      expect(await json(await post(s, '/api/plugins/auto-update', { enabled: true }))).toEqual({ auto_apply: true, check_hours: 24, inactive_reason: null })
      expect(writes).toEqual([{ profile_home: s.deps.profileHome('default'), enabled: true }])
      state.check_hours = 0
      expect((await json(await s.get('/api/plugins'))).auto_update).toMatchObject({ inactive_reason: 'checks_off' })
      expect((await post(s, '/api/plugins/auto-update', { enabled: 'yes' })).status).toBe(400)
      sidecar.respond('plugins.auto_update_set', () => { throw new SidecarError('Managed by a package manager', { condition: 'plugin_update_refused' }) })
      const refused = await post(s, '/api/plugins/auto-update', { enabled: true })
      expect(refused.status).toBe(409)
      expect(await json(refused)).toMatchObject({ error: 'Managed by a package manager' })
      sidecar.respond('plugins.auto_update', () => ({ supported: false, auto_apply: false, check_hours: 0 }))
      expect(await json(await s.get('/api/plugins'))).not.toHaveProperty('auto_update')
      sidecar.respond('plugins.auto_update', () => { throw new SidecarError('state unreadable', { condition: 'plugins_unavailable' }) })
      const unreadable = await json(await s.get('/api/plugins'))
      expect(unreadable).not.toHaveProperty('auto_update')
      expect((unreadable.plugins as Json[]).map((plugin) => plugin.key)).toEqual(['probe'])
    } finally {
      for (const method of ['plugins.list', 'plugins.auto_update', 'plugins.auto_update_set', 'gateway.mode'] as const) sidecar.respond(method, undefined)
    }
  })

  it('TAL-2133: turns a plugin on or off through the Agent and maps its refusal, a managed install and an old Agent', async () => {
    const calls: unknown[] = []
    sidecar.respond('plugins.list', () => ({ plugins: [
      { name: 'probe', key: 'probe', version: '1', description: '', enabled: false, kind: 'standalone', activation: 'disabled', hooks: [], can_toggle: true },
      { name: 'solo', key: 'memory/solo', version: '1', description: '', enabled: false, kind: 'exclusive', activation: 'exclusive', hooks: [], can_toggle: false },
    ], supported_hooks: [] }))
    sidecar.respond('plugins.set_enabled', (params) => { calls.push(params); return { supported: true, ok: true, name: 'probe', unchanged: false, restart_required: !params.enabled } })
    try {
      expect(((await json(await s.get('/api/plugins'))).plugins as Json[]).map((p) => [p.key, p.can_toggle])).toEqual([['probe', true], ['memory/solo', false]])
      expect(await json(await post(s, '/api/plugins/enabled', { key: 'probe', enabled: true }))).toEqual({ key: 'probe', enabled: true, restart_required: false })
      expect(await json(await post(s, '/api/plugins/enabled', { key: 'probe', enabled: false }))).toEqual({ key: 'probe', enabled: false, restart_required: true })
      expect(calls).toEqual([{ profile_home: s.deps.profileHome('default'), key: 'probe', enabled: true }, { profile_home: s.deps.profileHome('default'), key: 'probe', enabled: false }])
      expect((await post(s, '/api/plugins/enabled', { key: 'probe', enabled: 'yes' })).status).toBe(400)
      sidecar.respond('plugins.set_enabled', () => ({ supported: true, ok: false, error: "Plugin 'nope' is not installed or bundled." }))
      const refused = await post(s, '/api/plugins/enabled', { key: 'nope', enabled: true })
      expect(refused.status).toBe(409)
      expect(await json(refused)).toMatchObject({ error: "Plugin 'nope' is not installed or bundled.", condition: 'plugin_enable_refused' })
      sidecar.respond('plugins.set_enabled', () => { throw new SidecarError('Managed by a package manager', { condition: 'plugin_enable_managed' }) })
      const managed = await post(s, '/api/plugins/enabled', { key: 'probe', enabled: true })
      expect(managed.status).toBe(403)
      expect(await json(managed)).toMatchObject({ error: 'Managed by a package manager' })
      sidecar.respond('plugins.set_enabled', () => ({ supported: false }))
      expect((await post(s, '/api/plugins/enabled', { key: 'probe', enabled: true })).status).toBe(503)
    } finally {
      sidecar.respond('plugins.list', undefined)
      sidecar.respond('plugins.set_enabled', undefined)
    }
  })

  it('TAL-1914: Update all returns the Agent rows', async () => {
    const calls: unknown[] = []
    const rows = [{ name: 'moved', status: 'updated', detail: '', restart_required: true }, { name: 'wider', status: 'needs_review', detail: 'adds tools: x' }, { name: 'held', status: 'skipped', detail: 'held with --ref' }] as const
    sidecar.respond('plugins.update_all', (params) => { calls.push(params); return { results: [...rows], current: 3, restart_required: true } })
    try {
      expect(await json(await post(s, '/api/plugins/update-all', {}))).toEqual({ results: rows, current: 3, restart_required: true })
      expect(calls).toEqual([{ profile_home: s.deps.profileHome('default') }])
    } finally {
      sidecar.respond('plugins.update_all', undefined)
    }
  })

  /** TAL-806: one synthetic plugin whose settings the fake sidecar keeps in memory; `.env` writes go through the fake's real file writer. */
  const fakePlugin = () => {
    const state = { home: '', saves: [] as Json[], secretEnvs: [] as Json[], current: { endpoint: 'https://example.invalid', limit: 5, verbose: null, mode: 'fast', rules: null } as Json }
    const fields = (): Json[] => [
      { key: 'endpoint', type: 'string', label: 'Endpoint', description: '', required: false, value: state.current.endpoint },
      { key: 'limit', type: 'number', label: 'limit', description: '', required: false, default: 5, value: state.current.limit },
      { key: 'verbose', type: 'boolean', label: 'verbose', description: '', required: false, value: state.current.verbose },
      { key: 'mode', type: 'enum', label: 'mode', description: '', required: false, choices: ['fast', 'careful'], default: 'fast', value: state.current.mode },
      { key: 'rules', type: 'json', label: 'rules', description: '', required: false, value: state.current.rules },
      { key: 'api_key', type: 'secret', label: 'API key', description: '', required: false, env: 'FAKE_SETTINGS_API_KEY', has_value: state.home !== '' && existsSync(join(state.home, '.env')) && readFileSync(join(state.home, '.env'), 'utf8').includes('FAKE_SETTINGS_API_KEY=') },
    ]
    const save = (params: { key: string; values: Json; secret_envs?: Record<string, string> | undefined }) => {
      if (Object.keys(params.values).length) state.saves.push(params.values)
      state.secretEnvs.push(params.secret_envs ?? {})
      Object.assign(state.current, params.values)
      return { key: params.key, written: Object.keys(params.values), fields: fields() as never }
    }
    sidecar.respond('plugins.list', () => ({ plugins: [{ name: 'fake-settings', key: 'fake-settings', version: '1', description: '', enabled: true, kind: 'standalone', activation: 'enabled', hooks: [] }], supported_hooks: [] }))
    sidecar.respond('plugins.settings', (params) => { state.home = params.profile_home; return { supported: true, plugins: [{ key: 'fake-settings', fields: fields() as never }] } })
    sidecar.respond('plugins.settings_save', save)
    const envText = () => existsSync(join(state.home, '.env')) ? readFileSync(join(state.home, '.env'), 'utf8') : ''
    const restore = () => {
      sidecar.respond('plugins.settings', undefined)
      sidecar.respond('plugins.settings_save', undefined)
      sidecar.respond('plugins.list', undefined)
      if (state.home) rmSync(join(state.home, '.env'), { force: true })
      // A save commits the secret to the process env and marks it `.env`-owned; later tests start without it.
      Reflect.deleteProperty(s.deps.config.env, 'FAKE_SETTINGS_API_KEY')
      setHomeDotenvKeys(s.deps.config.env, new Set([...homeDotenvKeys(s.deps.config.env)].filter((key) => key !== 'FAKE_SETTINGS_API_KEY')))
    }
    return { state, fields, save, envText, restore }
  }

  it.each(['applied', 'restart_required', 'unknown', undefined] as const)('keeps confirmed secrets and projects runtime application %s', async (runtime_application) => {
    const f = fakePlugin()
    try {
      sidecar.respond('plugins.settings_save', (params) => ({ ...f.save(params), runtime_application }))
      const result = await json(await post(s, '/api/plugins/settings', { key: 'fake-settings', values: { limit: '7' }, secrets: { api_key: 'synthetic-new-secret' } }))
      expect(result).toMatchObject({ ok: true, runtime_application: runtime_application ?? 'restart_required', written: ['limit', 'api_key'] })
      expect(f.envText()).toContain('synthetic-new-secret')
      expect(JSON.stringify(result)).not.toContain('synthetic-new-secret')
    } finally { f.restore() }
  })

  it('TAL-819: staged writes list with diffs and a panel flag, and approve and reject forward their ids', async () => {
    const calls: Json[] = []
    const restore = sidecar.responderFor('write_approval.pending')
    try {
      // The recorded fixture holds one staged skill create.
      let body = await json(await s.get('/api/pending-writes?kind=skills'))
      expect(body).toMatchObject({ kind: 'skills', visible: true, enabled: true })
      expect((body.items as Json[])[0]).toMatchObject({ kind: 'skills', target: 'demo-skill', op: 'create' })
      expect(String((body.items as Json[])[0]!.revision)).toMatch(/^[0-9a-f]{64}$/)
      expect(String((body.items as Json[])[0]!.diff)).toContain('name: demo-skill')
      sidecar.respond('write_approval.pending', (params) => { calls.push(params); return { supported: true, enabled: false, items: [] } })
      body = await json(await s.get('/api/pending-writes?kind=memory'))
      expect(body).toEqual({ kind: 'memory', visible: false, enabled: false, items: [] })
      expect(calls[0]).toMatchObject({ kind: 'memory', profile_home: s.deps.profileHome('default') })

      sidecar.respond('write_approval.reject', (params) => { calls.push(params); return { results: params.writes.map(({ id }) => ({ id, done: true, message: 'Rejected' })) } })
      let res = await post(s, '/api/pending-writes/reject', { kind: 'skills', writes: [{ id: '494239e0', revision: 'r1' }] })
      expect(res.status).toBe(200)
      expect(await json(res)).toEqual({ results: [{ id: '494239e0', done: true, message: 'Rejected' }] })
      expect(calls[1]).toMatchObject({ kind: 'skills', writes: [{ id: '494239e0', revision: 'r1' }] })
      res = await post(s, '/api/pending-writes/approve', { kind: 'skills', writes: [{ id: '../../config', revision: 'r1' }] })
      expect(res.status).toBe(400)
      expect(calls).toHaveLength(2)
    } finally {
      sidecar.respond('write_approval.pending', restore)
      sidecar.respond('write_approval.reject', undefined)
    }
  })

  it('TAL-819: staged write diffs, summaries and review messages are redacted like the memory page', async () => {
    const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`
    const restore = sidecar.responderFor('write_approval.pending')
    sidecar.respond('write_approval.pending', () => ({ supported: true, enabled: true, items: [{ id: 'abcd1234', kind: 'memory', target: 'memory', op: 'remove', summary: `remove from memory: ${token}`, origin: 'foreground', created_at: 1, diff: `--- a/MEMORY.md\n+++ b/MEMORY.md\n@@ -1 +0,0 @@\n-GitHub token ${token}\n`, approvable: true, revision: 'r'.repeat(64) }] }))
    sidecar.respond('write_approval.approve', (params) => ({ results: params.writes.map(({ id }) => ({ id, done: true, message: `Approved 1 memory write(s).\nRemoved entry (re-add anything you still need):\n  ${id}: GitHub token ${token}` })) }))
    try {
      const body = await json(await s.get('/api/pending-writes?kind=memory'))
      const item = (body.items as Json[])[0]!
      expect(JSON.stringify(body)).not.toContain(token)
      expect(String(item.diff)).toContain('-GitHub token ghp_')
      expect(item.revision).toBe('r'.repeat(64))
      const res = await post(s, '/api/pending-writes/approve', { kind: 'memory', writes: [{ id: 'abcd1234', revision: 'r'.repeat(64) }] })
      const reviewed = JSON.stringify(await json(res))
      expect(reviewed).toContain('Removed entry')
      expect(reviewed).not.toContain(token)
    } finally {
      sidecar.respond('write_approval.pending', restore)
      sidecar.respond('write_approval.approve', undefined)
    }
  })

  it('TAL-806: plugin settings ship as fields and save non-secrets to config, secrets to .env', async () => {
    const { state, envText, restore } = fakePlugin()
    try {
      let body = await json(await s.get('/api/plugins'))
      expect(body).toMatchObject({ read_only: false })
      expect(((body.plugins as Json[])[0]!.settings as Json[]).map((f) => f.type)).toEqual(['string', 'number', 'boolean', 'enum', 'json', 'secret'])

      // Numbers and JSON arrive as typed text; secrets go to `.env` under the manifest's name, never to the config writer.
      let res = await post(s, '/api/plugins/settings', { key: 'fake-settings', values: { endpoint: 'https://api.example.invalid', limit: ' 9 ', verbose: true, mode: 'careful', rules: '{"a": [1]}' }, secrets: { api_key: ' sk-synthetic-plugin ' } })
      body = await json(res)
      expect(res.status).toBe(200)
      expect(state.saves).toEqual([{ endpoint: 'https://api.example.invalid', limit: 9, verbose: true, mode: 'careful', rules: { a: [1] } }])
      expect(body).toMatchObject({ ok: true, key: 'fake-settings', written: ['endpoint', 'limit', 'verbose', 'mode', 'rules', 'api_key'] })
      expect(envText()).toContain('FAKE_SETTINGS_API_KEY=sk-synthetic-plugin')
      expect(((body.settings as Json[]).find((f) => f.key === 'api_key'))).toMatchObject({ has_value: true })
      expect(JSON.stringify(state.saves)).not.toContain('sk-synthetic-plugin')

      // An unchanged form writes nothing.
      res = await post(s, '/api/plugins/settings', { key: 'fake-settings', values: { limit: '9', mode: 'careful' } })
      expect(await json(res)).toMatchObject({ written: [] })
      expect(state.saves).toHaveLength(1)

      for (const bad of [{ values: { api_key: 'sk-x' } }, { values: { mode: 'reckless' } }, { values: { nope: 1 } }, { values: { limit: 'abc' } }, { values: { rules: '"text"' } }, { secrets: { limit: 'x' } }, { secrets: { nope: 'x' } }]) {
        res = await post(s, '/api/plugins/settings', { key: 'fake-settings', ...bad })
        expect(res.status, JSON.stringify(bad)).toBe(400)
      }
      expect(state.saves).toHaveLength(1)
      expect((await post(s, '/api/plugins/settings', { key: 'other', values: { limit: '1' } })).status).toBe(404)

      // An emptied secret field clears the stored secret.
      res = await post(s, '/api/plugins/settings', { key: 'fake-settings', secrets: { api_key: '' } })
      expect(res.status).toBe(200)
      expect(await json(res)).toMatchObject({ written: ['api_key'] })
      expect(envText()).not.toContain('FAKE_SETTINGS_API_KEY')

      // A refused secret leaves config.yaml untouched.
      const envWrite = sidecar.responderFor('config.env_write')
      sidecar.respond('config.env_write', () => { throw new SidecarError('Cannot set FAKE_SETTINGS_API_KEY: this Hermes installation manages it', { condition: 'env_write_refused' }) })
      res = await post(s, '/api/plugins/settings', { key: 'fake-settings', values: { limit: '4' }, secrets: { api_key: 'sk-refused' } })
      expect(res.status).toBe(409)
      expect(state.saves).toHaveLength(1)
      sidecar.respond('config.env_write', envWrite)

      // A refused config write restores the secrets written before it.
      writeFileSync(join(state.home, '.env'), 'FAKE_SETTINGS_API_KEY=sk-before\n')
      sidecar.respond('plugins.settings_save', () => { throw new SidecarError('Plugin settings cannot be changed in a managed install', { condition: 'plugin_settings_managed' }) })
      res = await post(s, '/api/plugins/settings', { key: 'fake-settings', values: { limit: '3' }, secrets: { api_key: 'sk-after' } })
      expect(res.status).toBe(403)
      expect(envText()).toContain('FAKE_SETTINGS_API_KEY=sk-before')
    } finally {
      restore()
    }
  })

  it('TAL-1276: plugin OAuth clients ship on their row, sign in through the OAuth routes, and only this flow\'s redirect reaches the sidecar', async () => {
    const authorize = 'https://idp.example.test/authorize?client_id=synthetic&state=synthetic-state&code_challenge=synthetic-challenge'
    const redirect = 'http://127.0.0.1:43123/callback'
    let flows = 0
    const statuses = new Map<string, 'pending' | 'approved'>()
    sidecar.respond('plugins.list', () => ({ plugins: [{ name: 'Calendar', key: 'tools/Calendar', version: '1', description: '', enabled: true, kind: 'standalone', activation: 'enabled', hooks: [] }, { name: 'plain', key: 'plain', version: '1', description: '', enabled: true, kind: 'standalone', activation: 'enabled', hooks: [] }], supported_hooks: [] }))
    sidecar.respond('plugins.oauth_status', () => ({ supported: true, plugins: [{ key: 'tools/Calendar', clients: [{ id: 'google', state: 'logged_out', authorize_host: 'idp.example.test', token_host: 'token.example.test' }, { id: 'drive', state: 'revoked', authorize_host: 'idp.example.test', token_host: 'idp.example.test' }] }] }))
    sidecar.respond('oauth.start', (params) => {
      const flowId = `plugin-flow-${++flows}`
      statuses.set(flowId, 'pending')
      return { flow_id: flowId, provider: params.provider, status: 'pending', verification_url: authorize, redirect_uri: redirect, authorize_host: 'idp.example.test', token_host: 'token.example.test', expires_in: 180, interval: 2 }
    })
    sidecar.respond('oauth.submit_redirect', (params) => { statuses.set(params.flow_id, 'approved'); return { flow_id: params.flow_id, provider: 'plugin:tools/Calendar:google', status: 'pending', error: null } })
    sidecar.respond('oauth.poll', (params) => ({ flow_id: params.flow_id, provider: 'plugin:tools/Calendar:google', status: statuses.get(params.flow_id)!, error: null }))
    sidecar.respond('plugins.oauth_logout', (params) => ({ key: params.key, id: params.id, removed: true }))
    const submits = () => sidecar.calls.filter((c) => c.method === 'oauth.submit_redirect')
    try {
      // The row carries each declared client's state and the hosts the sign-in sends the code to; a plugin without clients has none.
      const plugins = (await json(await s.get('/api/plugins'))).plugins as Json[]
      expect(plugins.find((p) => p.key === 'tools/Calendar')?.oauth_clients).toEqual([{ id: 'google', state: 'logged_out', authorize_host: 'idp.example.test', token_host: 'token.example.test', can_sign_out: false }, { id: 'drive', state: 'revoked', authorize_host: 'idp.example.test', token_host: 'idp.example.test', can_sign_out: true }])
      expect(plugins.find((p) => p.key === 'plain')).not.toHaveProperty('oauth_clients')

      // The plugin flow kind starts through the onboarding route, keeping the key's case, and answers the disclosure hosts.
      let res = await post(s, '/api/onboarding/oauth/start', { provider: 'plugin:tools/Calendar:google' })
      expect(res.status).toBe(200)
      const started = await json(res)
      expect(started).toMatchObject({ ok: true, status: 'pending', flow_id: 'plugin-flow-1', verification_url: authorize, url: authorize, redirect_uri: redirect, authorize_host: 'idp.example.test', token_host: 'token.example.test', expires_in: 180, interval: 2 })
      expect(started).not.toHaveProperty('user_code')
      expect(sidecar.calls.filter((c) => c.method === 'oauth.start').at(-1)?.params).toEqual({ profile_home: s.state, provider: 'plugin:tools/Calendar:google' })

      // Anything but this flow's loopback address with its own state is refused before the sidecar sees it.
      const answer = `${redirect}?code=synthetic-code&state=synthetic-state`
      for (const url of [`${redirect}?code=synthetic-code&state=other-state`, `${redirect}?code=synthetic-code`, 'http://attacker.example:43123/callback?code=synthetic-code&state=synthetic-state',
        'https://127.0.0.1:43123/callback?code=synthetic-code&state=synthetic-state', 'http://127.0.0.1:43124/callback?code=synthetic-code&state=synthetic-state',
        'http://127.0.0.1:43123/other?code=synthetic-code&state=synthetic-state', `${redirect}?state=synthetic-state`, 'not a url']) {
        res = await post(s, '/api/plugins/oauth/redirect', { flow_id: 'plugin-flow-1', url })
        expect(res.status, url).toBe(400)
        expect(await json(res), url).toMatchObject({ condition: 'oauth_redirect_invalid' })
      }
      expect((await post(s, '/api/plugins/oauth/redirect', { flow_id: 'unknown-flow', url: answer })).status).toBe(404)
      expect(submits()).toHaveLength(0)

      // The flow's own answer goes through; the flow is then polled to its ending, after which no paste is accepted.
      res = await post(s, '/api/plugins/oauth/redirect', { flow_id: 'plugin-flow-1', url: answer })
      expect(res.status).toBe(200)
      expect(await json(res)).toMatchObject({ ok: true, status: 'pending', flow_id: 'plugin-flow-1' })
      expect(submits().at(-1)?.params).toEqual({ profile_home: s.state, flow_id: 'plugin-flow-1', url: answer })
      expect(await json(await s.get('/api/onboarding/oauth/poll?flow_id=plugin-flow-1'))).toMatchObject({ ok: true, status: 'approved' })
      expect((await post(s, '/api/plugins/oauth/redirect', { flow_id: 'plugin-flow-1', url: answer })).status).toBe(404)
      expect(submits()).toHaveLength(1)

      // A sidecar refusal keeps its condition; responses never echo the pasted code or the state.
      await post(s, '/api/onboarding/oauth/start', { provider: 'plugin:tools/Calendar:google' })
      sidecar.respond('oauth.submit_redirect', () => { throw new SidecarError('This sign-in already ended.', { condition: 'oauth_flow_ended' }) })
      res = await post(s, '/api/plugins/oauth/redirect', { flow_id: 'plugin-flow-2', url: answer })
      expect(res.status).toBe(409)
      const refused = JSON.stringify(await json(res))
      expect(refused).not.toContain('synthetic-code')
      expect(refused).not.toContain('synthetic-state')

      // Sign-out removes the grant through the sidecar.
      res = await post(s, '/api/plugins/oauth/logout', { key: 'tools/Calendar', id: 'google' })
      expect(await json(res)).toEqual({ ok: true, removed: true })
      expect(sidecar.calls.filter((c) => c.method === 'plugins.oauth_logout').at(-1)?.params).toEqual({ profile_home: s.state, key: 'tools/Calendar', id: 'google' })

      // On an Agent without plugin OAuth the rows carry no OAuth fields.
      sidecar.respond('plugins.oauth_status', () => ({ supported: false, plugins: [] }))
      expect(((await json(await s.get('/api/plugins'))).plugins as Json[]).every((p) => !('oauth_clients' in p))).toBe(true)
      // An OAuth status failure leaves the list readable.
      sidecar.respond('plugins.oauth_status', () => { throw new SidecarError('status failed', { condition: 'internal' }) })
      expect(((await json(await s.get('/api/plugins'))).plugins as Json[]).map((p) => p.key)).toEqual(['tools/Calendar', 'plain'])
    } finally {
      for (const method of ['plugins.list', 'plugins.oauth_status', 'oauth.start', 'oauth.submit_redirect', 'oauth.poll', 'plugins.oauth_logout'] as const) sidecar.respond(method, undefined)
    }
  })

  it('TAL-806: overlapping saves of one secret run one at a time, so a failed save cannot restore over a later one', async () => {
    const { state, save, envText, restore } = fakePlugin()
    try {
      await s.get('/api/plugins')
      writeFileSync(join(state.home, '.env'), 'FAKE_SETTINGS_API_KEY=sk-before\n')
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      let calls = 0
      sidecar.respond('plugins.settings_save', async (params) => {
        calls += 1
        if (calls === 1) { await gate; throw new SidecarError('Plugin settings cannot be changed in a managed install', { condition: 'plugin_settings_managed' }) }
        return save(params)
      })
      const first = post(s, '/api/plugins/settings', { key: 'fake-settings', values: { limit: '7' }, secrets: { api_key: 'sk-first' } })
      await vi.waitFor(() => { expect(calls).toBe(1) })
      const joined = vi.mocked(serializePluginSettingsSave).mock.calls.length
      const manifestReads = () => sidecar.calls.filter((c) => c.method === 'plugins.settings').length
      const read = manifestReads()
      const second = post(s, '/api/plugins/settings', { key: 'fake-settings', secrets: { api_key: 'sk-second' } })
      await vi.waitFor(() => { expect(vi.mocked(serializePluginSettingsSave).mock.calls.length).toBe(joined + 1) }, { timeout: 15_000 })
      // A save starts by reading the manifest; the second one has joined the chain and has not started.
      expect(manifestReads()).toBe(read)
      release()
      expect((await first).status).toBe(403)
      expect((await second).status).toBe(200)
      expect(envText()).toContain('FAKE_SETTINGS_API_KEY=sk-second')
    } finally {
      restore()
    }
  })

  it('TAL-806: a secret-only save is checked against the current manifest, and a stale mapping is restored', async () => {
    const { state, envText, restore } = fakePlugin()
    try {
      await s.get('/api/plugins')
      writeFileSync(join(state.home, '.env'), 'FAKE_SETTINGS_API_KEY=sk-before\n')
      sidecar.respond('plugins.settings_save', (params) => {
        state.secretEnvs.push(params.secret_envs ?? {})
        throw new SidecarError("'api_key' is no longer stored in FAKE_SETTINGS_API_KEY", { condition: 'plugin_settings_changed' })
      })
      const res = await post(s, '/api/plugins/settings', { key: 'fake-settings', secrets: { api_key: 'sk-stale' } })
      expect(res.status).toBe(409)
      expect(state.secretEnvs).toEqual([{ api_key: 'FAKE_SETTINGS_API_KEY' }])
      expect(envText()).toContain('FAKE_SETTINGS_API_KEY=sk-before')
    } finally {
      restore()
    }
  })

  it('TAL-806: a save reports success once its writes commit, with the fields the write returned', async () => {
    const { restore } = fakePlugin()
    const lookup = sidecar.responderFor('plugins.settings')!
    try {
      await s.get('/api/plugins')
      let lookups = 0
      sidecar.respond('plugins.settings', (params, emit, opts) => {
        lookups += 1
        if (lookups > 1) throw new SidecarError('sidecar exited', { condition: 'sidecar_unavailable' })
        return lookup(params, emit, opts)
      })
      const res = await post(s, '/api/plugins/settings', { key: 'fake-settings', secrets: { api_key: 'sk-committed' } })
      expect(res.status).toBe(200)
      expect(((await json(res)).settings as Json[]).find((f) => f.key === 'api_key')).toMatchObject({ has_value: true })
    } finally {
      restore()
    }
  })

  it('TAL-806: a secret the server\'s launch environment supplies is locked, not reported as saved', async () => {
    const { state, envText, restore } = fakePlugin()
    s.deps.config.env.FAKE_SETTINGS_API_KEY = 'sk-from-deployment'
    try {
      const body = await json(await s.get('/api/plugins'))
      expect(((body.plugins as Json[])[0]!.settings as Json[]).find((f) => f.key === 'api_key')).toMatchObject({ locked: true })
      const res = await post(s, '/api/plugins/settings', { key: 'fake-settings', secrets: { api_key: 'sk-ignored' } })
      expect(res.status).toBe(400)
      expect(envText()).not.toContain('sk-ignored')
      expect(state.secretEnvs).toEqual([])
    } finally {
      restore()
    }
  })

  it('TAL-806: a save whose outcome the sidecar never confirmed keeps its secrets and says so', async () => {
    const { state, envText, restore } = fakePlugin()
    try {
      await s.get('/api/plugins')
      writeFileSync(join(state.home, '.env'), 'FAKE_SETTINGS_API_KEY=sk-before\n')
      sidecar.respond('plugins.settings_save', () => { throw new SidecarError('sidecar call plugins.settings_save timed out', { condition: 'sidecar_timeout' }) })
      const res = await post(s, '/api/plugins/settings', { key: 'fake-settings', values: { limit: '6' }, secrets: { api_key: 'sk-after' } })
      expect(res.status).toBe(503)
      expect(envText()).toContain('FAKE_SETTINGS_API_KEY=sk-after')
    } finally {
      restore()
    }
  })

  describe('insights, logs, health, dashboard, plugins, and updates answer their shapes', () => {
    const logs = (): string => join(s.state, 'logs')
    const bootstrapLog = (): string => join(s.deps.config.stateDir, `bootstrap-${String(s.deps.config.port)}.log`)
    const gatewayLog = '2026-11-08 12:00:01,000 INFO gateway: up\n2026-11-08 12:00:02,000 ERROR gateway: mcp down\nTraceback (most recent call last):\n2026-11-08 12:00:03,000 WARNING gateway: slow mcp\n'
    afterEach(() => {
      rmSync(logs(), { recursive: true, force: true })
      rmSync(bootstrapLog(), { force: true })
      rmSync(join(s.state, 'outside-secret.txt'), { force: true })
    })

    it('insights answer one row per day of the period', async () => {
      const res = await s.get('/api/insights?days=7')
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body.period_days).toBe(7)
      expect((body.daily_tokens as Json[]).length).toBe(7)
      expect((body.daily_tokens as Record<string, unknown>[])[0]).toMatchObject({ total_tokens: 0 })
      for (const row of body.models as Record<string, unknown>[]) expect(row).toHaveProperty('display_share')
      expect((body.activity_by_day as Json[]).length).toBe(7)
    })

    it('a log that does not exist answers no lines', async () => {
      expect(await json(await s.get('/api/logs?file=agent&tail=100'))).toMatchObject({ file: 'agent', tail: 100, lines: [], truncated: false, total_bytes: 0 })
    })

    it('a log tail below the minimum reads the minimum', async () => {
      mkdirSync(logs(), { recursive: true })
      writeFileSync(join(logs(), 'errors.log'), 'a\nb\nc\n')
      expect(await json(await s.get('/api/logs?file=errors&tail=7'))).toMatchObject({ tail: 200, lines: ['a', 'b', 'c'], total_bytes: 6, hint: '' })
    })

    // TAL-2139: classified entries, the listed files, counts over the tail and the filters' match count.
    it('a log read classifies its entries, counts them over the tail, and lists the log files', async () => {
      mkdirSync(logs(), { recursive: true })
      writeFileSync(join(logs(), 'gateway.log'), gatewayLog)
      const body = await json(await s.get('/api/logs?file=gateway&tail=2000'))
      expect(body).toMatchObject({ tail: 2000, counts: { error: 2, warning: 1, lines: 4 }, matched: 4 })
      expect(body.lines).toHaveLength(4)
      expect((body.files as Json[]).map((f) => [f.id, f.exists])).toEqual([['agent', false], ['webui', false], ['gateway', true]])
    })

    it('a log read filters entries by level and query, and refuses a level it does not filter by', async () => {
      mkdirSync(logs(), { recursive: true })
      writeFileSync(join(logs(), 'gateway.log'), gatewayLog)
      const body = await json(await s.get('/api/logs?file=gateway&level=error&q=MCP'))
      expect(body).toMatchObject({ lines: (body.lines as string[]).slice(0, 4), counts: { error: 2, warning: 1, lines: 4 }, matched: 1, entries: [{ time: '2026-11-08 12:00:02,000', level: 'error', text: 'gateway: mcp down', matches: [[9, 12]] }] })
      expect((await s.get('/api/logs?file=gateway&level=info')).status).toBe(400)
    })

    it('a log read refuses a file outside the listed logs', async () => {
      expect((await s.get('/api/logs?file=constructor')).status).toBe(400)
      expect((await s.get('/api/logs?file=../etc/passwd')).status).toBe(400)
    })

    it('bookmark reads fall back to the profile Agent log for unlisted sources (TAL-2766)', async () => {
      for (const file of ['constructor', 'errors', 'bootstrap']) {
        const res = await s.get(`/api/logs?file=${file}&tail=1000&fallback=agent`)
        expect([res.status, await json(res)]).toEqual([200, expect.objectContaining({ file: 'agent', tail: 1000 })])
      }
    })

    it('the server owner reads this server\'s own log', async () => {
      writeFileSync(bootstrapLog(), '[bootstrap] ERROR: port in use\n')
      const body = await json(await s.get('/api/logs?file=webui'))
      expect(body).toMatchObject({ file: 'webui', entries: [{ level: 'error', text: '[bootstrap] port in use', time: null }] })
      expect((body.files as Json[]).find((f) => f.id === 'webui')).toMatchObject({ exists: true, total_bytes: 31 })
    })

    it('a log symlinked outside the logs directory is refused rather than followed', async () => {
      mkdirSync(logs(), { recursive: true })
      writeFileSync(join(s.state, 'outside-secret.txt'), 'secret\n')
      symlinkSync(join(s.state, 'outside-secret.txt'), join(logs(), 'agent.log'))
      const res = await s.get('/api/logs?file=agent')
      expect(res.status).toBe(400)
      expect(JSON.stringify(await res.json())).not.toContain('secret')
    })

    it('system health reports memory and the Python runtime sections', async () => {
      const body = await json(await s.get('/api/system/health'))
      expect(body.available).toBe(true)
      expect(typeof (body.memory as Json).percent).toBe('number')
      // Python `_webui_runtime_payload` sections.
      expect(body.webui_runtime).toMatchObject({ sessions: { available: true }, streams: { available: true, active: 0, subscriber_dropped_events: 0 }, session_list_cache: { available: false }, models_cache: { available: true } })
      expect(typeof ((body.webui_runtime as Json).sessions as Json).cap).toBe('number')
    })

    it('agent health reports a local chat backend with no liveness probe', async () => {
      const body = await json(await s.get('/api/health/agent'))
      expect(body.alive).toBeNull()
      expect(body.gateway_chat).toMatchObject({ enabled: false, backend: 'local' })
    })

    it('dashboard status reads the running dashboard\'s own status', async () => {
      expect(await json(await s.get('/api/dashboard/status'))).toMatchObject({ running: true, enabled: 'auto', version: '9.9.9', host: '127.0.0.1', port: 9119 })
      expect(fetched.some((u) => u === 'http://127.0.0.1:9119/api/status')).toBe(true)
    })

    it('plugins list the Agent\'s plugins without their settings', async () => {
      sidecar.respond('plugins.list', () => ({ plugins: [{ name: 'p', key: 'memory/p', version: '1', description: '', enabled: false, kind: 'exclusive', activation: 'exclusive', hooks: [], is_active_provider: false }], supported_hooks: ['pre_tool_call'] }))
      const body = await json(await s.get('/api/plugins'))
      expect(body.empty).toBe(false)
      expect((body.plugins as Json[])[0]).toMatchObject({ key: 'memory/p' })
      expect((body.plugins as Json[])[0]).not.toHaveProperty('settings')
    })

    // GET answers the cache without network or git work; POST runs the check (an npm install has no checkout to fast-forward).
    it('an update check GET answers the cache, and a POST decides each target\'s status and apply availability', async () => {
      expect(await json(await s.get('/api/updates/check'))).toMatchObject({ webui: null, agent: null, cached: true, channel: 'stable' })
      const body = await json(await post(s, '/api/updates/check', { force: true }))
      // TAL-559: the server decides each target's status and apply availability.
      expect((body.webui as Json)).toMatchObject({ name: 'webui', manual_update: true, no_git: true, current_version: 'web-v0.0.0-test', state: 'check_failed', can_apply: false, installed_unverified: false, manual_link: true, target_version: null })
      expect((body.agent as Json)).toMatchObject({ name: 'agent', behind: null, no_git: true, state: 'manual', can_apply: false, manual_link: false })
      expect((await json(await s.get('/api/updates/check'))).cached).toBe(true)
    })

    it('an update apply answers a manual install, an Agent without a checkout, and refuses an unknown target', async () => {
      expect(await json(await post(s, '/api/updates/apply', { target: 'webui' }))).toMatchObject({ ok: false, manual_update: true })
      const agent = await json(await post(s, '/api/updates/apply', { target: 'agent' }))
      expect(agent).toMatchObject({ ok: false, message: 'Not a git repository' })
      expect(typeof agent.notification_id).toBe('string')
      expect((await post(s, '/api/updates/apply', { target: 'x' })).status).toBe(400)
    })

    // The server summarizes its own last check; clients send only the target.
    it('an update summary refuses client-supplied updates and summarizes the server\'s own last check', async () => {
      expect((await post(s, '/api/updates/summary', { updates: { webui: { behind: 2 } }, target: 'webui' })).status).toBe(400)
      expect(await json(await post(s, '/api/updates/summary', { target: 'webui' }))).toMatchObject({ ok: true, target: 'webui', generated_by: 'none', source: 'none', summary_sections: [] })
    })

    it('a check made while Agent updates were ignored does not keep the Agent off once they are re-enabled', async () => {
      await post(s, '/api/settings', { ignore_agent_updates: true })
      expect((await json(await post(s, '/api/updates/check', { force: true }))).agent).toMatchObject({ ignored: true, state: 'off' })
      await post(s, '/api/settings', { ignore_agent_updates: false })
      expect((await json(await s.get('/api/updates/check'))).agent).toBeNull()
    })

    it('turning update checks off answers every target off, and a forced check keeps the channel', async () => {
      expect((await post(s, '/api/settings', { check_for_updates: false })).status).toBe(200)
      const off = { state: 'off', can_apply: false, availability: 'off', installed_unverified: false, manual_link: false, target_version: null, summary_available: false, versions: [], folded_count: 0 }
      expect(await json(await s.get('/api/updates/check'))).toEqual({ disabled: true, webui: off, agent: { ...off, figure_tone: null } })
      expect((await json(await post(s, '/api/updates/check', { force: true }))).channel).toBe('stable')
    })

    it('transcription is unavailable without a provider', async () => {
      expect(await json(await s.get('/api/transcribe/capability'))).toEqual({ ok: true, available: false, provider: 'none', streaming: false, warm_supported: false })
    })
  })

  it('insights add CLI, messaging, and cron sessions from state.db, counting a Web session once (TAL-550)', async () => {
    const now = s.deps.nowSeconds()
    const index = vi.spyOn(s.deps.sessionStore, 'readIndexEntries').mockResolvedValue([
      { session_id: 'web', created_at: now - 100, updated_at: now - 50, input_tokens: 10, output_tokens: 5, estimated_cost: 0.5, message_count: 2, model: 'm' },
      // A CLI session claimed into the Web index keeps its state.db id; its row also holds the usage from before the claim.
      { session_id: 'imported', created_at: now - 100, updated_at: now - 50, input_tokens: 1, output_tokens: 1, message_count: 1, model: 'm' },
    ])
    const dbPath = join(s.deps.profileHome('default'), 'state.db')
    const db = openStateDb(dbPath)
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, message_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, estimated_cost_usd REAL, started_at REAL, ended_at REAL)')
    const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    insert.run('web', 'webui', 'm', 2, 10, 5, 0, 0.5, now - 100, null)
    insert.run('imported', 'cli', 'm2', 6, 30, 15, 5, 0.5, now - 100, null)
    insert.run('cli', 'cli', 'c', 4, 100, 50, 25, 1.25, now - 300, now - 200)
    insert.run('tg', 'telegram', 'c', 3, 20, 10, 0, null, now - 400, null)
    insert.run('cron_j_1', 'cron', null, 2, 7, 3, 0, 0.25, now - 500, now - 450)
    insert.run('old', 'cli', 'c', 9, 900, 900, 0, 9, now - 40 * 86_400, now - 40 * 86_400)
    // A long-lived gateway session started before the window, still open, with a message inside it.
    insert.run('gateway', 'telegram', 'c', 5, 11, 4, 0, null, now - 40 * 86_400, null)
    db.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, timestamp REAL); INSERT INTO messages (session_id, timestamp) VALUES ('gateway', ${String(now - 40 * 86_400)}), ('gateway', ${String(now - 600)}), ('old', ${String(now - 40 * 86_400)}), ('imported', ${String(now - 10)})`)
    db.close()
    try {
      // Both last-message strategies: one grouped scan without `idx_messages_session`, a per-session lookup with it.
      for (const index of [false, true]) {
        if (index) { const indexDb = openStateDb(dbPath); indexDb.exec('CREATE INDEX idx_messages_session ON messages(session_id, timestamp)'); indexDb.close() }
        const body = await json(await s.get('/api/insights?days=7'))
        expect(body).toMatchObject({ total_sessions: 6, total_messages: 22, total_input_tokens: 208, total_output_tokens: 87, total_cache_read_tokens: 30, total_cache_hit_percent: 14, total_cost: 2.5 })
        // The claimed session's later CLI turn on `m2` moves its usage to that model.
        expect((body.models as Json[]).map((m) => [m.model, m.sessions])).toEqual([['c', 3], ['m', 1], ['m2', 1], ['unknown', 1]])
        expect((body.daily_tokens as Json[]).reduce((n, d) => n + Number(d.sessions), 0)).toBe(6)
      }
    } finally {
      index.mockRestore()
      rmSync(dbPath)
    }
  })

  // TAL-1115: the window starts at local midnight `days - 1` calendar days back and lists each calendar day once, even
  // when a DST change makes a day 23 or 25 hours long. `rows` are activity times; `in` lists the window's days with
  // the sessions each one holds, and a row on no listed day sits outside the window.
  it.each([
    { tz: 'America/New_York', now: '2026-03-09T14:00:00-04:00', days: 3, rows: ['2026-03-06T23:59:59-05:00', '2026-03-07T00:00:00-05:00', '2026-03-08T12:00:00-04:00', '2026-03-09T10:00:00-04:00'], in: { '2026-03-07': 1, '2026-03-08': 1, '2026-03-09': 1 } },
    { tz: 'America/New_York', now: '2026-03-08T12:00:00-04:00', days: 1, rows: ['2026-03-07T23:59:59-05:00', '2026-03-08T00:00:00-05:00', '2026-03-08T03:00:00-04:00'], in: { '2026-03-08': 2 } },
    { tz: 'America/New_York', now: '2026-11-02T14:00:00-05:00', days: 3, rows: ['2026-10-30T23:59:59-04:00', '2026-10-31T00:00:00-04:00', '2026-10-31T00:30:00-04:00', '2026-11-01T01:30:00-05:00', '2026-11-02T09:00:00-05:00'], in: { '2026-10-31': 2, '2026-11-01': 1, '2026-11-02': 1 } },
    { tz: 'America/New_York', now: '2026-03-20T12:00:00-04:00', days: 30, rows: ['2026-02-18T23:59:59-05:00', '2026-02-19T00:00:00-05:00', '2026-03-08T23:30:00-04:00', '2026-03-20T08:00:00-04:00'], in: { '2026-02-19': 1, '2026-03-08': 1, '2026-03-20': 1 } },
    { tz: 'UTC', now: '2026-03-09T14:00:00Z', days: 3, rows: ['2026-03-06T23:59:59Z', '2026-03-07T00:00:00Z', '2026-03-08T12:00:00Z', '2026-03-09T10:00:00Z'], in: { '2026-03-07': 1, '2026-03-08': 1, '2026-03-09': 1 } },
    { tz: 'Asia/Kolkata', now: '2026-03-09T14:00:00+05:30', days: 3, rows: ['2026-03-06T23:59:59+05:30', '2026-03-07T00:00:00+05:30', '2026-03-08T12:00:00+05:30', '2026-03-09T10:00:00+05:30'], in: { '2026-03-07': 1, '2026-03-08': 1, '2026-03-09': 1 } },
  ])('insights list each calendar day of a $days-day window in $tz at $now (TAL-1115)', async ({ tz, now: nowIso, days, rows, in: expected }) => {
    const previousTz = process.env.TZ
    process.env.TZ = tz
    const now = Date.parse(nowIso) / 1000
    const at = rows.map((iso) => Date.parse(iso) / 1000)
    // Rows alternate between the session index and state.db; the first is in both, counted once with the state.db usage.
    const entries: Json[] = at.flatMap((ts, i) => (i % 2 === 0 ? [{ session_id: `s${String(i)}`, created_at: ts, updated_at: ts, input_tokens: i === 0 ? 0 : 10, output_tokens: i === 0 ? 0 : 5, message_count: 1, model: 'm' }] : []))
    const dbPath = join(s.deps.profileHome('default'), 'state.db')
    const db = openStateDb(dbPath)
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, message_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, started_at REAL, ended_at REAL)')
    const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    at.forEach((ts, i) => { if (i % 2 === 1 || i === 0) insert.run(`s${String(i)}`, 'cli', 'm', 1, 10, 5, ts, null) })
    db.close()
    const index = vi.spyOn(s.deps.sessionStore, 'readIndexEntries').mockResolvedValue(entries)
    const clock = vi.spyOn(s.deps, 'nowSeconds').mockReturnValue(now)
    try {
      const direct = await buildInsights(entries, { days: String(days) }, now, (cutoff) => insightsSessionRows(dbPath, cutoff))
      const body = await json(await s.get(`/api/insights?days=${String(days)}`))
      expect(body).toEqual(direct)
      const series = body.daily_tokens as Json[]
      expect(series).toHaveLength(days)
      expect(new Set(series.map((d) => d.date)).size).toBe(days)
      expect(series.at(-1)?.date).toBe(nowIso.slice(0, 10))
      expect(Object.fromEntries(series.filter((d) => Number(d.sessions)).map((d) => [d.date, d.sessions]))).toEqual(expected)
      const sessions = Object.values(expected).reduce((n, v) => n + v, 0)
      expect(body).toMatchObject({ total_sessions: sessions, total_tokens: sessions * 15, total_input_tokens: sessions * 10 })
      expect(series.reduce((n, d) => n + Number(d.input_tokens) + Number(d.output_tokens), 0)).toBe(body.total_tokens)
    } finally {
      clock.mockRestore()
      index.mockRestore()
      rmSync(dbPath)
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })

  it('insights drop future-dated index and state.db sessions on the HTTP route (TAL-1116)', async () => {
    const now = Math.trunc(s.deps.nowSeconds())
    const index = vi.spyOn(s.deps.sessionStore, 'readIndexEntries').mockResolvedValue([
      { session_id: 'web', created_at: now - 100, updated_at: now - 50, input_tokens: 10, output_tokens: 5, model: 'm' },
      { session_id: 'web-future', created_at: now - 100, updated_at: now + 86_400, input_tokens: 1000, output_tokens: 1000, model: 'f' },
    ])
    const dbPath = join(s.deps.profileHome('default'), 'state.db')
    const db = openStateDb(dbPath)
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, message_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, estimated_cost_usd REAL, started_at REAL, ended_at REAL)')
    const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    insert.run('cli', 'cli', 'c', 2, 20, 10, 0, 0.25, now - 300, now - 200)
    insert.run('cli-future', 'cli', 'f', 2, 500, 500, 0, 5, now + 3600, null)
    db.close()
    try {
      const body = await json(await s.get('/api/insights?days=7'))
      expect(body).toMatchObject({ total_sessions: 2, total_input_tokens: 30, total_output_tokens: 15, total_cost: 0.25 })
      expect((body.models as Json[]).map((m) => m.model)).toEqual(['c', 'm'])
      expect((body.daily_tokens as Json[]).reduce((n, d) => n + Number(d.input_tokens), 0)).toBe(30)
      expect((body.activity_by_hour as Json[]).reduce((n, d) => n + Number(d.sessions), 0)).toBe(2)
    } finally {
      index.mockRestore()
      rmSync(dbPath)
    }
  })

  it('insights serve a custom range to index and state.db sessions alike, and fall back on a blank endpoint (TAL-1117)', async () => {
    const previousTz = process.env.TZ
    process.env.TZ = 'UTC'
    const at = (iso: string) => Date.parse(iso) / 1000
    const clock = vi.spyOn(s.deps, 'nowSeconds').mockReturnValue(at('2026-03-20T12:00:00Z'))
    const index = vi.spyOn(s.deps.sessionStore, 'readIndexEntries').mockResolvedValue([
      { session_id: 'web-in', created_at: at('2026-03-02T10:00:00Z'), updated_at: at('2026-03-02T10:00:00Z'), input_tokens: 10, output_tokens: 5, model: 'm' },
      { session_id: 'web-after', created_at: at('2026-03-11T00:00:00Z'), updated_at: at('2026-03-11T00:00:00Z'), input_tokens: 1000, output_tokens: 1000, model: 'm' },
    ])
    const dbPath = join(s.deps.profileHome('default'), 'state.db')
    const db = openStateDb(dbPath)
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, message_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, started_at REAL, ended_at REAL)')
    const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    insert.run('cli-in', 'cli', 'c', 1, 20, 10, at('2026-03-10T23:59:59Z'), null)
    insert.run('cli-before', 'cli', 'c', 1, 500, 500, at('2026-02-28T23:59:59Z'), null)
    db.close()
    try {
      const body = await json(await s.get('/api/insights?start=2026-03-01&end=2026-03-10'))
      expect(body).toMatchObject({ period_days: 10, total_sessions: 2, total_input_tokens: 30, total_output_tokens: 15, range: { mode: 'custom', start_date: '2026-03-01', end_date: '2026-03-10', timezone: 'UTC', fallback_reason: null } })
      const series = body.daily_tokens as Json[]
      expect(series.map((d) => d.date)).toEqual(Array.from({ length: 10 }, (_, i) => `2026-03-${String(i + 1).padStart(2, '0')}`))
      expect(series.filter((d) => d.sessions).map((d) => [d.date, d.input_tokens])).toEqual([['2026-03-02', 10], ['2026-03-10', 20]])
      const blank = await json(await s.get('/api/insights?days=7&start=&end=2026-03-10'))
      expect(blank).toMatchObject({ period_days: 7, range: { mode: 'preset', start_date: '2026-03-14', end_date: '2026-03-20', fallback_reason: 'invalid_start' } })
    } finally {
      clock.mockRestore()
      index.mockRestore()
      rmSync(dbPath)
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })

  it('shutdown and restart are operator-gated and restart maps sidecar outcomes', async () => {
    sidecar.respond('gateway.restart', () => ({ status: 'busy', message: 'Restart already in progress. Please wait a moment and try again.' }))
    let res = await post(s, '/api/health/restart', {})
    expect(res.status).toBe(429)
    let timeoutMs: number | undefined
    sidecar.respond('gateway.restart', (params, _emit, opts) => { expect(params.interrupt).toBe(true); timeoutMs = opts.timeoutMs; return { status: 'completed', message: 'ok' } })
    res = await post(s, '/api/health/restart', {})
    expect(await json(res)).toEqual({ ok: true, message: 'Gateway service restarted successfully' })
    // TAL-894: the sidecar waits out the Agent's own restart budget; a client timeout would cancel, and so kill, the restart first.
    expect(timeoutMs).toBe(0)
    const original = s.deps.requestShutdown
    let requested = false
    s.deps.requestShutdown = () => { requested = true }
    res = await post(s, '/api/shutdown', {})
    expect(await json(res)).toEqual({ status: 'shutting_down' })
    expect(requested).toBe(true)
    s.deps.requestShutdown = original
  })

  it('gateway status follows Agent health and the profile gateway sessions without a gateway mode (TAL-266)', async () => {
    sidecar.respond('gateway.mode', () => { throw new Error('the sidecar cannot answer') })
    let body = await json(await s.get('/api/gateway/status'))
    expect(body).toEqual({ running: false, configured: false, gateway_mode: null, platforms: [], last_active: '', session_count: 0, health: { state: 'unknown', reason: 'gateway_not_configured', gateway_state: null }, lifecycle: { managed: true, reason: 'local_gateway', start_command: null } })
    const sessions = join(s.state, 'sessions', 'sessions.json')
    mkdirSync(join(s.state, 'sessions'), { recursive: true })
    writeFileSync(sessions, JSON.stringify({ a: { session_id: 'sa', origin: { platform: 'telegram' } }, b: { session_id: 'sb', platform: 'Discord' }, c: { session_id: 'sc' } }))
    try {
      body = await json(await s.get('/api/gateway/status'))
      expect(body).toMatchObject({ running: true, configured: true, platforms: [{ name: 'discord', label: 'Discord' }, { name: 'telegram', label: 'Telegram' }], session_count: 3 })
      expect(Date.parse(String(body.last_active))).toBeGreaterThan(0)
      writeFileSync(join(s.state, 'gateway.pid'), String(process.pid))
      forgetGatewayProbes()
      expect(await json(await s.get('/api/gateway/status'))).toMatchObject({ running: true, configured: true, health: { state: 'alive' } })
    } finally {
      sidecar.respond('gateway.mode', undefined)
      rmSync(join(s.state, 'sessions'), { recursive: true, force: true })
      rmSync(join(s.state, 'gateway.pid'), { force: true })
      forgetGatewayProbes()
    }
  })

  it('a parked named profile is not running while the host gateway.pid is live, in status and the Stop response (TAL-805)', async () => {
    const work = join(s.state, 'profiles', 'work')
    const row = (name: string, path: string): Json => ({ name, path, is_default: name === 'default', gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 })
    const modes: Json[] = []
    mkdirSync(work, { recursive: true })
    writeFileSync(join(s.state, 'gateway.pid'), String(process.pid))
    forgetGatewayProbes()
    sidecar.respond('profiles.list', () => ({ profiles: [row('default', s.state), row('work', work)] as never[] }))
    sidecar.respond('gateway.mode', (params) => { modes.push(params); return { gateway_mode: params.profile_home === work ? 'parked' : 'own' } })
    sidecar.respond('gateway.control', () => ({ status: 'completed', message: 'Gateway service stopped successfully' }))
    try {
      const cookie = ((await post(s, '/api/profile/switch', { name: 'work' })).headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      expect(cookie).toMatch(/^hermes_profile=work/)
      const status = await json(await s.get('/api/gateway/status', { headers: { cookie } }))
      expect(status).toMatchObject({ running: false, configured: true, gateway_mode: 'parked', last_active: '', health: { state: 'alive' } })
      const stop = await json(await s.get('/api/gateway/stop', { method: 'POST', body: '{}', headers: { cookie, 'content-type': 'application/json' } }))
      expect(stop).toMatchObject({ ok: true, action: 'stop', status: { running: false, gateway_mode: 'parked' } })
      expect(modes.at(-1)).toEqual({ profile_home: work, name: 'work', is_default: false })
      // An unconfirmed mode never borrows the host's health for a named profile; the root profile keeps its health.
      sidecar.respond('gateway.mode', () => { throw new Error('the sidecar cannot answer') })
      expect(await json(await s.get('/api/gateway/status', { headers: { cookie } }))).toMatchObject({ running: false, gateway_mode: 'stopped', health: { state: 'alive' } })
      expect(await json(await s.get('/api/gateway/status'))).toMatchObject({ running: true, gateway_mode: null })
      sidecar.respond('gateway.mode', (params) => ({ gateway_mode: params.profile_home === work ? 'parked' : 'own' }))
      expect(await json(await s.get('/api/gateway/status'))).toMatchObject({ running: true, gateway_mode: 'own' })
    } finally {
      for (const method of ['profiles.list', 'gateway.mode', 'gateway.control'] as const) sidecar.respond(method, undefined)
      rmSync(join(s.state, 'gateway.pid'), { force: true })
      forgetGatewayProbes()
      rmSync(join(s.state, 'profiles'), { recursive: true, force: true })
    }
  })

  it('gateway start, stop, and restart run sidecar gateway.control and return only the Agent\'s error line, never CLI output (TAL-266, TAL-884)', async () => {
    const calls: Json[] = []
    const timeouts: (number | undefined)[] = []
    let outcome: Json = {}
    sidecar.respond('gateway.control', (params, _emit, opts) => { calls.push(params); timeouts.push(opts.timeoutMs); return outcome as never })
    try {
      outcome = { status: 'completed', message: 'Gateway service started successfully', detail: 'pid 4242 /srv/hermes secret' }
      let res = await post(s, '/api/gateway/start', { name: 'telegram' })
      let text = await res.text()
      expect(res.status).toBe(200)
      expect(text).not.toContain('4242')
      expect(JSON.parse(text)).toMatchObject({ ok: true, action: 'start', message: 'Gateway start completed.', status: { running: false, configured: false, platforms: [] } })
      expect(calls).toEqual([{ profile_home: s.state, action: 'start', interrupt: true, background_wait_seconds: 60 }])
      outcome = { status: 'failed', message: 'Stop failed: stop failed', detail: 'partial output', returncode: 7 }
      res = await post(s, '/api/gateway/stop', {})
      text = await res.text()
      expect([res.status, JSON.parse(text)]).toEqual([500, { error: 'Gateway stop failed with exit code 7', ok: false, action: 'stop', returncode: 7 }])
      expect(calls[1]).toEqual({ profile_home: s.state, action: 'stop', interrupt: true, background_wait_seconds: 60 })
      // TAL-980: a restart drains for the Agent's own budget, so the sidecar picks the wait and the call has no deadline.
      outcome = { status: 'failed', message: 'Gateway restart process timed out after 1915s and was terminated', timed_out: true }
      res = await post(s, '/api/gateway/restart', {})
      const body = await json(res)
      expect(calls[2]).toEqual({ profile_home: s.state, action: 'restart', interrupt: true })
      expect(timeouts.slice(0, 3)).toEqual([300_000, 300_000, 0])
      expect([res.status, body]).toEqual([504, { error: 'Gateway restart process timed out after 1915s and was terminated', ok: false, action: 'restart' }])
      outcome = { status: 'busy', message: 'Another gateway action is already in progress. Please wait a moment and try again.' }
      res = await post(s, '/api/gateway/restart', {})
      expect([res.status, await json(res)]).toEqual([409, { error: 'Another gateway action is already in progress; try again shortly.', ok: false, action: 'restart' }])
      outcome = { status: 'failed', message: 'Hermes CLI not found' }
      res = await post(s, '/api/gateway/start', {})
      expect([res.status, await json(res)]).toEqual([500, { error: 'Hermes CLI not found', ok: false, action: 'start' }])
      outcome = { status: 'failed', message: 'Start failed: ✗ Profile ...', detail: '✗ Profile \'work\' does not get a gateway of its own.\n  pid 4242', returncode: 78, reason: 'Profile \'work\' does not get a gateway of its own.' }
      res = await post(s, '/api/gateway/start', {})
      text = await res.text()
      expect(text).not.toContain('4242')
      expect([res.status, JSON.parse(text)]).toEqual([500, { error: 'Gateway start failed: Profile \'work\' does not get a gateway of its own.', ok: false, action: 'start', returncode: 78 }])
      expect(calls.map((c) => c.action)).toEqual(['start', 'stop', 'restart', 'restart', 'start', 'start'])
      expect(calls.every((c) => c.interrupt === true)).toBe(true)
      // With no Gateway URL the local profile lifecycle is decided without an ownership probe.
      expect(sidecar.calls.some((c) => c.method === 'gateway.ownership')).toBe(false)
    } finally {
      sidecar.respond('gateway.control', undefined)
    }
  })

  it('gateway actions are owner-only; status is not (TAL-266)', async () => {
    const t = await bootTestServer({ env: { TALARIA_WEB_TRUSTED_AUTH_HEADER: 'X-Remote-User', TALARIA_WEB_TRUSTED_GROUPS_HEADER: 'X-Remote-Groups', TALARIA_WEB_GROUP_PROFILE_MAP: '{"ops":"work"}' } })
    try {
      const headers = { 'X-Remote-User': 'kim', 'X-Remote-Groups': 'ops', 'content-type': 'application/json' }
      for (const action of ['start', 'stop', 'restart']) {
        const res = await t.get(`/api/gateway/${action}`, { method: 'POST', body: '{}', headers })
        expect([res.status, await json(res)]).toEqual([403, { error: 'Owner session required' }])
      }
      expect(await json(await t.get('/api/gateway/status', { headers }))).not.toEqual({ error: 'Owner session required' })
      // TAL-2139: this server's own logs are the owner's; a profile-bound person lists and reads only the profile's.
      expect(((await json(await t.get('/api/logs', { headers }))).files as Json[]).map((f) => f.id)).toEqual(['agent', 'gateway'])
      expect((await t.get('/api/logs?file=webui', { headers })).status).toBe(400)
    } finally {
      await t.close()
    }
  })

  // Python test_dashboard_probe.py::test_dashboard_config_roundtrip_writes_profile_config_yaml
  it('dashboard config round-trips through the profile config.yaml (TAL-266)', async () => {
    const seed = structuredClone(configs.get(s.state))
    const dashboard = (): unknown => ((configs.get(s.state)?.webui as Json | undefined)?.dashboard)
    try {
      expect(await json(await s.get('/api/dashboard/config'))).toEqual({ enabled: 'auto', url: '' })
      expect(await json(await post(s, '/api/dashboard/config', { enabled: 'never', url: '' }))).toEqual({ enabled: 'never', url: '' })
      expect(dashboard()).toEqual({ enabled: 'never' })
      expect(await json(await post(s, '/api/dashboard/config', { enabled: 'auto', url: 'http://127.0.0.1:19119' }))).toEqual({ enabled: 'auto', url: 'http://127.0.0.1:19119' })
      expect(dashboard()).toEqual({ enabled: 'auto', url: 'http://127.0.0.1:19119' })
      expect(await json(await post(s, '/api/dashboard/config', { enabled: 'ALWAYS', url: ' https://Dashboard.example.test/ ' }))).toEqual({ enabled: 'always', url: 'https://dashboard.example.test' })
      expect(await json(await s.get('/api/dashboard/config'))).toEqual({ enabled: 'always', url: 'https://dashboard.example.test' })
      for (const [url, error] of [['https://example.com/path', 'invalid dashboard URL path'], ['https://user:pass@example.com', 'invalid dashboard URL credentials'], ['javascript:alert(1)', 'invalid dashboard URL scheme']]) {
        const res = await post(s, '/api/dashboard/config', { enabled: 'auto', url })
        expect([res.status, await json(res)]).toEqual([400, { error }])
      }
      const res = await post(s, '/api/dashboard/config', { enabled: 'sometimes' })
      expect([res.status, await json(res)]).toEqual([400, { error: 'invalid dashboard enabled mode' }])
      expect(dashboard()).toEqual({ enabled: 'always', url: 'https://dashboard.example.test' })
      expect(await json(await post(s, '/api/dashboard/config', { enabled: 'auto', url: '' }))).toEqual({ enabled: 'auto', url: '' })
      expect(dashboard()).toEqual({ enabled: 'auto' })
      // A legacy `target` is the link until a save replaces or clears it.
      configs.set(s.state, { ...structuredClone(seed), webui: { dashboard: { enabled: 'always', target: 'http://127.0.0.1:19200' } } })
      s.deps.agentConfig.invalidate()
      expect(await json(await s.get('/api/dashboard/config'))).toEqual({ enabled: 'always', url: 'http://127.0.0.1:19200' })
      expect(await json(await post(s, '/api/dashboard/config', { enabled: 'always', url: '' }))).toEqual({ enabled: 'always', url: '' })
      expect(dashboard()).toEqual({ enabled: 'always' })
      expect(await json(await s.get('/api/dashboard/status'))).toMatchObject({ url: 'http://127.0.0.1:9119' })
      configs.set(s.state, { ...structuredClone(seed), webui: { dashboard: { url: 'ftp://nope' } } })
      s.deps.agentConfig.invalidate()
      const stored = await s.get('/api/dashboard/config')
      expect([stored.status, await json(stored)]).toEqual([400, { error: 'invalid dashboard URL scheme' }])
    } finally {
      configs.set(s.state, seed!)
      s.deps.agentConfig.invalidate()
    }
  })

  it('project-os dashboard reads the Project OS files of the last workspace (TAL-266)', async () => {
    const repo = join(s.state, 'project-os-repo')
    mkdirSync(join(repo, '.ax', 'status'), { recursive: true })
    mkdirSync(join(repo, 'docs', 'project-os'), { recursive: true })
    writeFileSync(join(repo, '.ax', 'status', 'heartbeat.json'), JSON.stringify({ phase: 'review' }))
    writeFileSync(join(repo, 'docs', 'project-os', 'PROJECT.md'), '# P\nGateway parity\n')
    const previous = (await s.deps.workspaces.lastWorkspace())
    await s.deps.workspaces.setLastWorkspace(repo)
    try {
      const body = await json(await s.get('/api/project-os/dashboard'))
      expect(body).toMatchObject({ repo_root: repo, workspace: repo, selected_board_slug: null, heartbeat: { phase: 'review' }, handoff: null, goal_summary: 'Gateway parity', docs: { project: { path: 'docs/project-os/PROJECT.md' } } })
    } finally {
      await s.deps.workspaces.setLastWorkspace(previous)
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('owns update notification lifecycle through typed HTTP routes', async () => {
    let res = await s.get('/api/update-notifications')
    expect(res.status).toBe(200)
    let body = await json(res)
    expect(typeof body.unread_count).toBe('number')
    expect(typeof body.clearable_count).toBe('number')
    expect(typeof body.can_clear).toBe('boolean')
    expect(typeof body.scope_id).toBe('string')

    res = await post(s, '/api/updates/apply', { target: 'webui' })
    const applied = await json(res)
    expect(applied.ok).toBe(false)
    const notificationID = String(applied.notification_id)
    expect(notificationID).toMatch(/^[0-9a-f-]{36}$/)

    body = await json(await s.get('/api/update-notifications'))
    const notification = (body.notifications as Json[]).find((row) => row.id === notificationID)
    expect(notification).toMatchObject({ kind: 'update', target: 'webui', phase: 'failed', read_at: null, destination: null, message: 'The update could not be completed.' })
    expect(typeof notification?.detail).toBe('string')

    res = await post(s, `/api/update-notifications/${notificationID}/read`, { read: true })
    const readNotification = await json(res)
    expect(readNotification.id).toBe(notificationID)
    expect(typeof readNotification.read_at).toBe('string')
    res = await post(s, '/api/update-notifications/clear', { clear: true })
    body = await json(res)
    expect((body.notifications as Json[]).some((row) => row.id === notificationID)).toBe(false)
    expect(body.clearable_count).toBe(0)
    expect(body.can_clear).toBe(false)
  })

  it('compares a Web tab build and keeps its refresh notice tab-scoped until the reloaded build is verified', async () => {
    const oldBuild = 'a'.repeat(64)
    const newBuild = 'b'.repeat(64)
    const originalBuildId = s.deps.spa.buildId.bind(s.deps.spa)
    let current: string | null = newBuild
    s.deps.spa.buildId = () => current
    try {
      const list = async (query: string) => json(await s.get(`/api/update-notifications${query}`))
      const res = await s.get('/api/update-notifications?tab_id=tab-aaaaaaaa&loaded_build=' + oldBuild)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      let body = await json(res)
      const id = String((body.frontend_build as Json).notification_id)
      expect(body.frontend_build).toEqual({ current_build: newBuild, loaded_build: oldBuild, refresh_required: true, notification_id: id })
      expect((body.notifications as Json[]).filter((row) => row.kind === 'web_refresh')).toMatchObject([{ id, requires_interaction: true, can_dismiss: false, actions: [{ id: 'reload', acknowledges: false }] }])

      body = await list('')
      expect(body.frontend_build).toEqual({ current_build: newBuild, loaded_build: null, refresh_required: false, notification_id: null })
      expect((body.notifications as Json[]).some((row) => row.id === id)).toBe(false)
      body = await list('?tab_id=tab-bbbbbbbb&loaded_build=' + newBuild)
      expect((body.notifications as Json[]).some((row) => row.id === id)).toBe(false)
      expect((await s.get(`/api/update-notifications?tab_id=x&loaded_build=${oldBuild}`)).status).toBe(400)

      expect((await post(s, `/api/update-notifications/${id}/read`, { read: true })).status).toBe(404)
      expect(await json(await post(s, `/api/update-notifications/${id}/read`, { read: true, tab_id: 'tab-aaaaaaaa' }))).toMatchObject({ unread: false, requires_interaction: true })
      expect((await post(s, `/api/update-notifications/${id}/dismiss`, { dismiss: true, tab_id: 'tab-aaaaaaaa' })).status).toBe(409)
      body = await json(await post(s, '/api/update-notifications/clear', { clear: true, tab_id: 'tab-aaaaaaaa', loaded_build: oldBuild }))
      expect((body.notifications as Json[]).map((row) => row.id)).toContain(id)
      expect(body.frontend_build).toMatchObject({ refresh_required: true, notification_id: id })
      expect(await json(await post(s, `/api/update-notifications/${id}/actions/reload`, { perform: true, tab_id: 'tab-aaaaaaaa' }))).toMatchObject({ requires_interaction: true })

      current = null
      body = await list('?tab_id=tab-aaaaaaaa&loaded_build=' + newBuild)
      expect(body.frontend_build).toMatchObject({ current_build: null, refresh_required: false })
      expect((body.notifications as Json[]).map((row) => row.id)).toContain(id)

      current = newBuild
      body = await list('?tab_id=tab-aaaaaaaa&loaded_build=' + newBuild)
      expect(body.frontend_build).toEqual({ current_build: newBuild, loaded_build: newBuild, refresh_required: false, notification_id: null })
      expect((body.notifications as Json[]).some((row) => row.id === id)).toBe(false)
    } finally {
      s.deps.spa.buildId = originalBuildId
    }
  })

  it('TAL-953: an Agent update waits for the busy gateway, reuses the wait, and Restart now ends it with the stash note kept', async () => {
    const originalApply = s.deps.updates.apply.bind(s.deps.updates)
    const message = 'agent updated to v2.0.0. Your local modifications could not be re-applied cleanly and were set aside in the git stash.'
    // A wait with no Web restart to come runs in this server; one behind a Web restart waits for the restarted server.
    s.deps.updates.apply = () => Promise.resolve({ ok: true, target: 'agent', stash_conflict: true, message, restart_scheduled: false, gateway_restart: 'waiting_for_idle' })
    let restarts = 0
    // TAL-1138: the restart replaces the gateway process, so the update's check sees a new pid.
    sidecar.respond('gateway.restart', () => { restarts += 1; writeFileSync(join(s.state, 'gateway.pid'), JSON.stringify({ pid: process.ppid })); return { status: 'completed', message: 'ok' } })
    writeFileSync(join(s.state, 'gateway.pid'), JSON.stringify({ pid: process.pid }))
    writeFileSync(join(s.state, 'gateway_state.json'), JSON.stringify({ gateway_state: 'running', active_agents: 2, updated_at: new Date().toISOString() }))
    const row = async (id: unknown) => ((await json(await s.get('/api/update-notifications'))).notifications as Json[]).find((entry) => entry.id === id)
    try {
      const result = await json(await post(s, '/api/updates/apply', { target: 'agent', tab_id: 'tab-gateway' }))
      expect(result).toMatchObject({ ok: true, gateway_restart: 'waiting_for_idle' })
      // The wait's first blocker probe records the gateway's task count.
      await vi.waitFor(async () => {
        expect(await row(result.notification_id)).toMatchObject({
          phase: 'waiting_for_idle', detail: message, can_dismiss: false,
          message: 'Waiting for 2 running gateway tasks to finish before restarting the gateway.',
          actions: [{ id: expect.stringMatching(/^restart_gateway_now-[a-f0-9]{12}-2$/) as string, label: 'Restart now', style: 'primary', acknowledges: false }],
        })
      }, { timeout: 15_000 })
      expect((await post(s, `/api/update-notifications/${String(result.notification_id)}/dismiss`, { dismiss: true })).status).toBe(409)
      const again = await json(await post(s, '/api/updates/apply', { target: 'agent', tab_id: 'tab-gateway' }))
      expect(again.notification_id).toBe(result.notification_id)
      expect((await json(await s.get('/api/update-notifications?tab_id=tab-gateway'))).tab_update).toMatchObject({ id: result.notification_id })
      // A stale tab repeating the update finds the Agent current and follows the wait, not a premature success.
      s.deps.updates.apply = () => Promise.resolve({ ok: true, target: 'agent', up_to_date: true })
      const stale = await json(await post(s, '/api/updates/apply', { target: 'agent', tab_id: 'tab-stale' }))
      expect(stale.notification_id).toBe(result.notification_id)
      expect((await json(await s.get('/api/update-notifications?tab_id=tab-stale'))).tab_update).toMatchObject({ id: result.notification_id, phase: 'waiting_for_idle' })
      expect(restarts).toBe(0)
      const restartNow = ((await row(result.notification_id))?.actions as Json[])[0]?.id as string
      // TAL-2625: Restart now shown for 2 tasks restarts nothing once a third starts; the record offers a fresh one.
      writeFileSync(join(s.state, 'gateway_state.json'), JSON.stringify({ gateway_state: 'running', active_agents: 3, updated_at: new Date().toISOString() }))
      expect((await post(s, `/api/update-notifications/${String(result.notification_id)}/actions/${restartNow}`, { perform: true })).status).toBe(409)
      expect(restarts).toBe(0)
      const fresh = ((await row(result.notification_id))?.actions as Json[])[0]?.id as string
      expect(fresh).toMatch(/^restart_gateway_now-[a-f0-9]{12}-3$/)
      expect((await post(s, `/api/update-notifications/${String(result.notification_id)}/actions/${fresh}`, { perform: true })).status).toBe(200)
      await vi.waitFor(async () => { expect(await row(result.notification_id)).toMatchObject({ phase: 'succeeded', detail: message, actions: [] }) }, { timeout: 15_000 })
      expect(restarts).toBe(1)
    } finally {
      s.deps.updates.apply = originalApply
      rmSync(join(s.state, 'gateway.pid'), { force: true })
      rmSync(join(s.state, 'gateway_state.json'), { force: true })
    }
  })

  it('TAL-1138: an Agent update behind a Web restart leaves the gateway steps to the restarted server', async () => {
    const originalApply = s.deps.updates.apply.bind(s.deps.updates)
    let restarts = 0
    sidecar.respond('gateway.restart', () => { restarts += 1; return { status: 'completed', message: 'ok' } })
    const steps = (row: Json | null | undefined) => (row?.steps as { label: string; state: string }[] | undefined)?.map((step) => `${step.label}:${step.state}`)
    try {
      s.deps.updates.apply = () => Promise.resolve({ ok: true, target: 'agent', restart_scheduled: true, gateway_restart: 'waiting_for_idle' })
      const waiting = await json(await post(s, '/api/updates/apply', { target: 'agent', tab_id: 'tab-deferred' }))
      const waitingRow = (await json(await s.get('/api/update-notifications?tab_id=tab-deferred'))).tab_update as Json
      expect(waitingRow).toMatchObject({ id: waiting.notification_id, phase: 'waiting_for_idle', actions: [], presents_dialog: true, dialog_close: 'none' })
      expect(steps(waitingRow)).toEqual(['Fetched:done', 'Applied:done', 'Synced dependencies:done', 'Restarting Talaria Web:active', 'Restarting gateway:pending', 'Agent responding:pending'])
      expect(s.deps.gatewayRestarts.pendingId()).toBeNull()
      // The native updater restarted the gateways itself; the restarted server checks that they and the Agent answer.
      s.deps.updates.apply = () => Promise.resolve({ ok: true, target: 'agent', verified_revision: 'e'.repeat(40), verified_version: 'v0.23.0', restart_scheduled: true, gateway_restart: 'resumed' })
      // The resumable phase is saved only after the gateways it must replace, so a crash between them never resumes without them.
      const order: string[] = []
      const notifications = s.deps.updateNotifications
      const recordBaseline = notifications.recordGatewayBaseline.bind(notifications)
      const transitionTo = notifications.transition.bind(notifications)
      const record = vi.spyOn(notifications, 'recordGatewayBaseline').mockImplementation((...args) => { order.push('baseline'); return recordBaseline(...args) })
      const transition = vi.spyOn(notifications, 'transition').mockImplementation((...args) => { if (args[1] === 'verifying') order.push('verifying'); return transitionTo(...args) })
      const resumed = await json(await post(s, '/api/updates/apply', { target: 'agent', tab_id: 'tab-native' }))
      record.mockRestore()
      transition.mockRestore()
      expect(order).toEqual(['baseline', 'verifying'])
      const resumedRow = (await json(await s.get('/api/update-notifications?tab_id=tab-native'))).tab_update as Json
      expect(resumedRow).toMatchObject({ id: resumed.notification_id, phase: 'verifying', active: true, presents_dialog: true, dialog_close: 'none' })
      expect(steps(resumedRow)).toEqual(['Fetched:done', 'Applied:done', 'Synced dependencies:done', 'Restarting Talaria Web:active', 'Restarting gateway:pending', 'Agent responding:pending'])
      expect(s.deps.gatewayRestarts.restarting()).toBe(false)
      expect(s.deps.updateNotifications.pendingGatewayRestarts().map((row) => [row.id, row.phase])).toEqual(expect.arrayContaining([[waiting.notification_id, 'waiting_for_idle'], [resumed.notification_id, 'verifying']]))
      expect(restarts).toBe(0)
    } finally {
      s.deps.updates.apply = originalApply
      // This server never restarts, so end both records rather than leave an update in progress for the next test.
      for (const pending of s.deps.updateNotifications.pendingGatewayRestarts()) await s.deps.updateNotifications.transition(pending.id, 'failed')
    }
  })

  it('TAL-1138: a native Agent update with no Web restart succeeds only once the Agent runtime answers', async () => {
    const originalApply = s.deps.updates.apply.bind(s.deps.updates)
    const row = async (id: unknown) => ((await json(await s.get('/api/update-notifications'))).notifications as Json[]).find((entry) => entry.id === id)
    let ready = false
    let probes = 0
    sidecar.respond('runtime.status', () => { probes += 1; return { ...sidecar.describe!, compatible: ready, stale: false } })
    try {
      s.deps.updates.apply = () => Promise.resolve({ ok: true, target: 'agent', verified_revision: 'e'.repeat(40), verified_version: 'v0.23.0', restart_scheduled: false, gateway_restart: 'resumed' })
      const result = await json(await post(s, '/api/updates/apply', { target: 'agent', tab_id: 'tab-native-now' }))
      // A second runtime probe comes only after the first one found the runtime not ready and the check polled again.
      await vi.waitFor(() => { expect(probes).toBeGreaterThanOrEqual(2) }, { timeout: 15_000 })
      expect((await row(result.notification_id))?.phase).toBe('verifying')
      ready = true
      await vi.waitFor(async () => { expect(await row(result.notification_id)).toMatchObject({ phase: 'succeeded', presents_dialog: false, dialog_close: 'auto' }) }, { timeout: 15_000 })
    } finally {
      s.deps.updates.apply = originalApply
      sidecar.respond('runtime.status', undefined)
    }
  })

  it('deduplicates concurrent update requests onto one server lifecycle record', async () => {
    const held = holdUpdate(s.deps.updates)
    try {
      const first = post(s, '/api/updates/apply', { target: 'webui' })
      await held.admitted
      expect(held.calls()).toBe(1)
      const cleared = await json(await post(s, '/api/update-notifications/clear', { clear: true }))
      expect(cleared.notifications).toEqual([])
      const duplicate = await json(await post(s, '/api/updates/apply', { target: 'webui' }))
      expect(duplicate).toMatchObject({ ok: false, status: 'already_in_progress' })
      expect(typeof duplicate.notification_id).toBe('string')
      expect(held.calls()).toBe(1)
      held.finish()
      const completed = await json(await first)
      expect(completed.notification_id).toBe(duplicate.notification_id)
      const listed = await json(await s.get('/api/update-notifications'))
      expect((listed.notifications as Json[]).filter((row) => row.id === completed.notification_id)).toHaveLength(0)
    } finally {
      held.restore()
    }
  })

  it('names the update operation each tab started, even once cleared, and never an automatic one', async () => {
    const held = holdUpdate(s.deps.updates)
    const tabUpdate = async (tab: string) => (await json(await s.get(`/api/update-notifications?tab_id=${tab}`))).tab_update as Json | null
    try {
      const automatic = (await s.deps.updateNotifications.begin({ owner: '*', profile: 'default', serverOwner: true }, 'agent'))
      await s.deps.updateNotifications.transition(automatic.id, 'succeeded')
      expect(await tabUpdate('tab-starter')).toBeNull()
      const first = post(s, '/api/updates/apply', { target: 'webui', tab_id: 'tab-starter' })
      await held.admitted
      const started = await tabUpdate('tab-starter')
      expect(started).toMatchObject({ kind: 'update', target: 'webui', phase: 'applying', active: true })
      expect(await tabUpdate('tab-bystander')).toBeNull()
      expect((await json(await s.get('/api/update-notifications'))).tab_update).toBeNull()
      const rejoined = await json(await post(s, '/api/updates/apply', { target: 'webui', tab_id: 'tab-rejoiner' }))
      expect(rejoined).toMatchObject({ status: 'already_in_progress', notification_id: started!.id })
      expect((await tabUpdate('tab-rejoiner'))?.id).toBe(started!.id)
      await post(s, '/api/update-notifications/clear', { clear: true })
      held.finish()
      expect((await json(await first)).notification_id).toBe(started!.id)
      expect(await tabUpdate('tab-starter')).toMatchObject({ id: started!.id, phase: 'failed', active: false, detail: 'fixture failure' })
      expect((await post(s, '/api/updates/apply', { target: 'webui', tab_id: 'x' })).status).toBe(400)
    } finally {
      held.restore()
    }
  })

  it('transcribe proxies multipart audio to the sidecar', async () => {
    sidecar.respond('stt.transcribe', (params) => ({ transcript: `heard ${String(Buffer.from(params.audio_b64, 'base64').length)} bytes${params.suffix ?? ''}`, filtered: false }))
    const boundary = 'abc'
    const body = [`--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="clip.webm"', 'Content-Type: audio/webm', '', 'audio-bytes', `--${boundary}--`, ''].join('\r\n')
    let res = await s.get('/api/transcribe', { method: 'POST', body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, transcript: 'heard 11 bytes.webm', filtered: false, no_speech: false, has_usable_transcript: true })
    // TAL-1608: the sidecar's clean-empty command-provider result is a successful empty transcript, flagged no_speech.
    sidecar.respond('stt.transcribe', () => ({ transcript: '', filtered: false, no_speech: true }))
    res = await s.get('/api/transcribe', { method: 'POST', body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, transcript: '', filtered: false, no_speech: true, has_usable_transcript: false })
    sidecar.respond('stt.transcribe', () => { throw new SidecarError("STT command provider 'x' exited with code 3: produced no stdout", { condition: 'stt_failed' }) })
    res = await s.get('/api/transcribe', { method: 'POST', body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } })
    expect(res.status).toBe(400)
    expect(await json(res)).toEqual({ error: "STT command provider 'x' exited with code 3: produced no stdout" })
    res = await s.get('/api/transcribe', { method: 'POST', body: '--x--', headers: { 'content-type': 'multipart/form-data; boundary=x' } })
    expect(res.status).toBe(400)
  })

  it.each([
    { result: 'empty text', transcript: '', filtered: false },
    { result: 'whitespace', transcript: ' \n ', filtered: false },
    { result: 'filtered silence', transcript: '', filtered: true },
  ])('marks $result unusable in the recorded transcription response', async ({ transcript, filtered }) => {
    sidecar.respond('stt.transcribe', () => ({ transcript, filtered }))
    const body = new FormData()
    body.set('file', new Blob(['audio'], { type: 'audio/webm' }), 'clip.webm')
    const res = await s.get('/api/transcribe', { method: 'POST', body })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, transcript: '', filtered, no_speech: false, has_usable_transcript: false })
  })

  it('client events are sanitised and csp reports are accepted without auth', async () => {
    let res = await post(s, '/api/client-events/log', { event: 'sse_closed', url_path: 'https://evil/x?token=1', reason: 'r'.repeat(500), cookie: 'secret' })
    expect(await json(res)).toEqual({ ok: true, event: 'sse_closed' })
    expect(sanitizeClientEvent({ event: 'e', url_path: 'https://evil/x?token=1', reason: 'r'.repeat(500), cookie: 'x' })).toEqual({ event: 'e', url_path: '/x', reason: 'r'.repeat(160) })
    expect(sanitizeClientEvent('nope')).toEqual({ event: 'unknown' })
    expect(sanitizeClientEvent({ event: 'net', ready_state: 2, online: 'no' })).toEqual({ event: 'net', ready_state: 2, online: false })
    expect(sanitizeClientEvent({ event: 'net', ready_state: true, online: 'maybe' })).toEqual({ event: 'net' })
    res = await s.get('/api/csp-report', { method: 'POST', body: JSON.stringify({ 'csp-report': { 'violated-directive': 'script-src' } }), headers: { 'content-type': 'application/csp-report' } })
    expect(res.status).toBe(204)
    expect(s.logs.some((l) => l.includes('[csp-report]') && l.includes('script-src'))).toBe(true)
  })

  it('TAL-2216: an over-limit CSP flood logs one drop per window, and report text never reaches the feedback recent errors', async () => {
    let t = 0
    const original = s.deps.cspLimiter
    s.deps.cspLimiter = new WindowLimiter(60, 1, () => t)
    onTestFinished(() => { s.deps.cspLimiter = original })
    const report = (): Promise<Response> => s.get('/api/csp-report', { method: 'POST', body: JSON.stringify({ 'csp-report': { 'script-sample': 'planted error failed' } }), headers: { 'content-type': 'application/csp-report' } })
    const dropped = (): number => s.logs.filter((l) => l.startsWith('[csp-report] dropped')).length
    const before = dropped()
    for (let i = 0; i < 4; i += 1) expect((await report()).status).toBe(204)
    expect(dropped() - before).toBe(1)
    t = 61
    await report()
    await report()
    expect(dropped() - before).toBe(2)
    expect(s.deps.recentErrors().join('\n')).not.toContain('planted')
  })
})

describe('agent health chat readiness', () => {
  it('ships chat availability from the sidecar status, independent of the gateway', async () => {
    const sidecar = new FakeSidecar()
    let current: FakeSidecar | null = sidecar
    // Each probe runs its own check rather than the one a ready sidecar's last probe ran.
    let clock = 1000
    const s = await bootTestServer({ sidecar, deps: (deps) => { deps.sidecar = () => current; deps.nowSeconds = () => (clock += 5) } })
    try {
      const chat = async (): Promise<Json> => {
        const body = await json(await s.get('/api/health/agent'))
        // TAL-951: no gateway runs here, and chat readiness never reads it.
        expect(body.alive).toBeNull()
        return body.chat as Json
      }
      const handshake = sidecar.describe!
      const cases: [FakeSidecar['status'], boolean, Json][] = [
        ['ready', false, { available: true, condition: null }],
        ['starting', false, { available: false, condition: 'sidecar_unavailable' }],
        ['restarting', false, { available: false, condition: 'sidecar_unavailable' }],
        ['stopped', false, { available: false, condition: 'sidecar_unavailable' }],
        ['incompatible', false, { available: false, condition: 'agent_incompatible' }],
        ['incompatible', true, { available: false, condition: 'agent_runtime_stale', agent_runtime_reason: 'unknown', retryable: true, restart_scheduled: false }],
      ]
      for (const [status, stale, expected] of cases) {
        sidecar.status = status
        sidecar.describe = { ...handshake, stale }
        expect(await chat(), `${status}${stale ? ' (stale)' : ''}`).toEqual(expected)
      }
      // The checkout changed after the handshake: turn admission's live check refuses, so health says so too.
      sidecar.status = 'ready'
      sidecar.describe = handshake
      sidecar.respond('runtime.ensure_current', () => { throw new SidecarError('Hermes Agent was updated', { condition: 'agent_runtime_stale' }) })
      expect(await chat(), 'ready, checkout changed').toEqual({ available: false, condition: 'agent_runtime_stale', agent_runtime_reason: 'unknown', retryable: true, restart_scheduled: false })
      // A ready sidecar that cannot answer the check is not verified ready, and the wait stays well inside the browser's probe timeout.
      let checkTimeout: number | undefined
      sidecar.respond('runtime.ensure_current', (_params, _emit, opts) => { checkTimeout = opts.timeoutMs; throw new SidecarError('sidecar call runtime.ensure_current timed out', { condition: 'sidecar_timeout' }) })
      expect(await chat(), 'ready, check timed out').toEqual({ available: false, condition: 'sidecar_unavailable' })
      expect(checkTimeout).toBeLessThanOrEqual(5_000)
      current = null
      expect(await chat()).toEqual({ available: false, condition: 'sidecar_unavailable' })
    } finally {
      await s.close()
    }
  })

  it('checks a ready sidecar once per 5 s and per handshake, and never answers another state from that check (TAL-1707)', async () => {
    const sidecar = new FakeSidecar()
    let clock = 1000
    const s = await bootTestServer({ sidecar, deps: (deps) => { deps.nowSeconds = () => clock } })
    try {
      const chat = async (): Promise<Json> => (await json(await s.get('/api/health/agent'))).chat as Json
      const checks = () => sidecar.calls.filter((call) => call.method === 'runtime.ensure_current').length
      const ready = { available: true, condition: null }
      expect(await Promise.all([chat(), chat(), chat()])).toEqual([ready, ready, ready])
      expect(await chat()).toEqual(ready)
      expect(checks()).toBe(1)
      clock += 4.9
      await chat()
      expect(checks()).toBe(1)
      clock += 0.1
      await chat()
      expect(checks()).toBe(2)
      // A failed check answers the same window, so it is not forgotten for a sidecar that keeps failing.
      clock += 5
      sidecar.respond('runtime.ensure_current', () => { throw new SidecarError('Hermes Agent was updated', { condition: 'agent_runtime_stale' }) })
      const stale = { available: false, condition: 'agent_runtime_stale', agent_runtime_reason: 'unknown', retryable: true, restart_scheduled: false }
      expect(await chat()).toEqual(stale)
      expect(await chat()).toEqual(stale)
      expect(checks()).toBe(3)
      // Restarting never reads a remembered verdict, and the handshake that follows checks at once.
      sidecar.status = 'restarting'
      expect(await chat()).toEqual({ available: false, condition: 'sidecar_unavailable' })
      sidecar.respond('runtime.ensure_current', undefined)
      sidecar.status = 'ready'
      sidecar.describe = { ...sidecar.describe! }
      expect(await chat()).toEqual(ready)
      expect(checks()).toBe(4)
      // A source-stale sidecar is what recovery watches: every poll asks whether the guard cleared.
      sidecar.status = 'incompatible'
      sidecar.describe = { ...sidecar.describe, stale: true }
      await chat()
      await chat()
      expect(checks()).toBe(6)
    } finally {
      await s.close()
    }
  })
})

describe('transcribe upload limit', () => {
  it('rejects a transcribe upload above TALARIA_WEB_MAX_UPLOAD_MB with 413', async () => {
    const s = await bootTestServer({ sidecar: new FakeSidecar(), env: { TALARIA_WEB_MAX_UPLOAD_MB: '1' } })
    try {
      const boundary = 'abc'
      const head = Buffer.from([`--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="clip.webm"', 'Content-Type: audio/webm', '', ''].join('\r\n'))
      const body = Buffer.concat([head, Buffer.alloc(2 * 1024 * 1024), Buffer.from(`\r\n--${boundary}--\r\n`)])
      const res = await s.get('/api/transcribe', { method: 'POST', body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } })
      expect(res.status).toBe(413)
      expect(await json(res)).toEqual({ error: 'File too large (max 1MB)' })
    } finally {
      await s.close()
    }
  })
})

describe('tools helpers', () => {
  it('keys OIDC notifications by stable issuer and subject without cross-owner sharing', () => {
    const session = (token: string, issuer: string, subject: string, boundProfile = 'work'): SessionInfo => ({
      token, expiry: 2_000_000_000, auth_type: 'oidc', username: 'shared@example.test', bound_profile: boundProfile,
      oidc_issuer: issuer, oidc_subject: subject,
    })
    const first = updateNotificationOwner(session('token-a', 'https://issuer.example', 'principal-a'))
    expect(updateNotificationOwner(session('token-b', 'https://issuer.example', 'principal-a'))).toBe(first)
    expect(updateNotificationOwner(session('token-c', 'https://issuer.example', 'principal-a', 'personal'))).toBe(first)
    expect(updateNotificationOwner(session('token-d', 'https://issuer.example', 'principal-b'))).not.toBe(first)
    expect(updateNotificationOwner(session('token-e', 'https://other-issuer.example', 'principal-a'))).not.toBe(first)
    expect(updateNotificationOwner(session('token-f', 'https://issuer.example', 'principal-a '))).not.toBe(first)
    expect(first.length).toBeLessThanOrEqual(256)

    const legacy = (token: string): SessionInfo => ({ token, expiry: 2_000_000_000, auth_type: 'oidc', username: 'shared@example.test', bound_profile: 'work' })
    expect(updateNotificationOwner(legacy('legacy-a'))).not.toBe(updateNotificationOwner(legacy('legacy-b')))
  })

  // Python test_gateway_status_agent_health.py and test_issue3194_gateway_configured_banner.py.
  it('gateway status maps every Agent health outcome like the Python payload (TAL-266)', () => {
    const tg = { raw_source: 'telegram', platform: 'telegram' }
    const ids = (...metas: { raw_source: string; platform: string }[]): Map<string, { raw_source: string; platform: string }> => new Map(metas.map((m, i) => [`s${String(i)}`, m]))
    const status = (alive: boolean | null, identity = ids(), details: Json = {}): Json => gatewayStatus({ alive, details }, identity, '/nonexistent/sessions.json', null, { managed: true, reason: 'local_gateway', start_command: null })
    const flags = (body: Json): [unknown, unknown] => [body.running, body.configured]
    // alive true: running and configured, whatever the sessions.
    expect(status(true)).toEqual({ running: true, configured: true, gateway_mode: null, platforms: [], last_active: '', session_count: 0, health: { state: null, reason: null, gateway_state: null }, lifecycle: { managed: true, reason: 'local_gateway', start_command: null } })
    expect(status(true, ids(tg, { raw_source: 'discord', platform: 'discord' })).platforms).toEqual([{ name: 'discord', label: 'Discord' }, { name: 'telegram', label: 'Telegram' }])
    expect(status(true, ids({ raw_source: '', platform: '' }, { raw_source: '', platform: '' }))).toMatchObject({ running: true, platforms: [], session_count: 2 })
    // alive false: configured but down, platforms still listed.
    expect(flags(status(false))).toEqual([false, true])
    expect(status(false, ids(tg))).toMatchObject({ running: false, configured: true, platforms: [{ name: 'telegram', label: 'Telegram' }] })
    // alive null: sessions mean running and configured; only stale running metadata marks configured without them.
    expect(flags(status(null))).toEqual([false, false])
    expect(flags(status(null, ids(tg)))).toEqual([true, true])
    expect(flags(status(null, ids(tg), { state: 'unknown', reason: 'gateway_not_configured' }))).toEqual([true, true])
    expect(flags(status(null, ids(), { state: 'unknown', reason: 'gateway_not_configured' }))).toEqual([false, false])
    expect(status(null, ids(), { state: 'unknown', reason: 'gateway_stale_running_state', gateway_state: 'running' })).toMatchObject({ running: false, configured: true, health: { state: 'unknown', reason: 'gateway_stale_running_state', gateway_state: 'running' } })
    expect(flags(status(null, ids(), { state: 'unknown', reason: 'cross_container_freshness', gateway_state: 'running' }))).toEqual([false, true])
    expect(flags(status(null, ids(), { state: 'unknown', reason: 'gateway_stale_stopped_state', gateway_state: 'stopped' }))).toEqual([false, false])
    // TAL-805: a known profile mode decides running over health and sessions; any mode but stopped is configured.
    const moded = (mode: GatewayMode, alive: boolean | null = true): [unknown, unknown, unknown] => { const body = gatewayStatus({ alive, details: {} }, ids(tg), '/nonexistent/sessions.json', mode, { managed: true, reason: 'local_gateway', start_command: null }); return [body.running, body.configured, body.gateway_mode] }
    expect(moded('parked')).toEqual([false, true, 'parked'])
    expect(moded('standalone')).toEqual([false, true, 'standalone'])
    expect(moded('stopped', null)).toEqual([false, true, 'stopped'])
    expect(moded('served', false)).toEqual([true, true, 'served'])
    expect(moded('own', null)).toEqual([true, true, 'own'])
    // Unknown platforms are title-cased; a non-string gateway state is not passed through.
    expect(status(true, ids({ raw_source: 'home_assistant', platform: 'home_assistant' }), { gateway_state: { nested: true } })).toMatchObject({ platforms: [{ name: 'home_assistant', label: 'Home_Assistant' }], health: { gateway_state: null } })
  })

  it('the window limiter refuses a key past its count until the window passes', () => {
    let t = 0
    const limiter = new WindowLimiter(60, 2, () => t)
    expect(limiter.limited('a')).toBe(false)
    expect(limiter.limited('a')).toBe(false)
    expect(limiter.limited('a')).toBe(true)
    t = 61
    expect(limiter.limited('a')).toBe(false)
  })

  it('the window limiter reports at most one drop per key per window', () => {
    let t = 0
    const limiter = new WindowLimiter(60, 1, () => t)
    const drops: string[] = []
    for (let i = 0; i < 1_001; i += 1) limiter.limited('a', () => { drops.push('a') })
    limiter.limited('b', () => { drops.push('b') })
    expect(drops).toEqual(['a'])
    t = 61
    limiter.limited('a', () => { drops.push('a') })
    limiter.limited('a', () => { drops.push('a') })
    expect(drops).toEqual(['a', 'a'])
  })

  it('toggleName removes an enabled name from a comma list and adds a disabled one to an array', () => {
    expect(toggleName('a, b', 'b', true)).toEqual(['a'])
    expect(toggleName(['a'], 'b', false)).toEqual(['a', 'b'])
  })

  it('the MCP summary of a connected stdio server counts its tools and masks its env', () => {
    expect(serverSummary('s', { command: 'run', env: { SECRET: 'x' } }, { connected: true, tools: [1, 2] })).toMatchObject({ transport: 'stdio', active: true, status: 'active', tool_count: 2, env: { SECRET: '••••••' } })
  })

  it('insights total the sessions inside the period and share them by model', async () => {
    const now = 1_760_000_000
    const insights = await buildInsights([{ created_at: now - 100, updated_at: now - 50, input_tokens: 10, output_tokens: 5, cache_read_tokens: 5, estimated_cost: '$0.5', message_count: 3, model: 'm' }, { created_at: now - 10 * 86_400 * 4 }], { days: '3' }, now)
    expect(insights).toMatchObject({ period_days: 3, total_sessions: 1, total_messages: 3, total_tokens: 15, total_cost: 0.5, total_cache_hit_percent: 50 })
    expect((insights.models as Json[])[0]).toMatchObject({ model: 'm', sessions: 1, session_share: 100, cost_share: 100 })
  })

  it('insights name each chart\'s peak point (the first of equal ones) and scale maximum (TAL-2479)', async () => {
    const previousTz = process.env.TZ
    process.env.TZ = 'UTC'
    try {
      // 2025-10-09 is a Thursday; both of its sessions run in the 08:00 hour.
      const now = Date.parse('2025-10-09T08:50:00Z') / 1000
      const at = (iso: string) => Date.parse(iso) / 1000
      const insights = await buildInsights([
        { session_id: 'a', created_at: at('2025-10-08T20:00:00Z'), input_tokens: 90, output_tokens: 10, model: 'm' },
        { session_id: 'b', created_at: at('2025-10-09T08:10:00Z'), input_tokens: 10, output_tokens: 10, estimated_cost: '$0.25', model: 'm' },
        { session_id: 'c', created_at: at('2025-10-09T08:20:00Z'), input_tokens: 5, output_tokens: 5, model: 'm' },
      ], { days: '3' }, now)
      expect(insights.chart_peaks).toEqual({
        daily: { tokens: { peak_index: 1, max: 100 }, cost: { peak_index: 2, max: 0.25 }, sessions: { peak_index: 2, max: 2 } },
        by_day: { peak_index: 3, max: 2 },
        by_hour: { peak_index: 8, max: 2 },
      })
      const empty = await buildInsights([], { days: '3' }, now)
      expect(empty.chart_peaks).toMatchObject({ daily: { cost: { peak_index: 0, max: 0 } }, by_day: { peak_index: 0, max: 0 } })
    } finally {
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })

  it('insights place a session on the day of the activity that admitted it to the window (TAL-1115)', async () => {
    const now = 1_760_000_000
    // An index entry whose stored update predates its creation is admitted by its creation time and counted on that day.
    const insights = await buildInsights([{ created_at: now - 100, updated_at: now - 10 * 86_400, input_tokens: 10, output_tokens: 5, model: 'm' }], { days: '3' }, now)
    const series = insights.daily_tokens as Json[]
    expect(insights).toMatchObject({ total_sessions: 1, total_tokens: 15 })
    expect(series.reduce((n, d) => n + Number(d.sessions), 0)).toBe(1)
    expect(series.reduce((n, d) => n + Number(d.input_tokens) + Number(d.output_tokens), 0)).toBe(15)
  })

  it('insights divide cache reads by the whole prompt a Talaria chat records as input (TAL-1173)', async () => {
    const now = 1_760_000_000
    const insights = await buildInsights([{ created_at: now - 100, updated_at: now - 50, input_tokens: 1000, cache_read_tokens: 900, model: 'm' }], { days: '3' }, now)
    expect(insights).toMatchObject({ total_input_tokens: 1000, total_cache_hit_percent: 90 })
    expect((insights.models as Json[])[0]).toMatchObject({ model: 'm', cache_hit_percent: 90 })
  })

  it('insights admit usage up to the server clock and drop future-dated sessions from totals and series (TAL-1116)', async () => {
    const now = Date.parse('2026-10-17T12:00:00Z') / 1000
    const insights = await buildInsights([
      { session_id: 'at-now', created_at: now - 100, updated_at: now, input_tokens: 10, model: 'm' },
      { session_id: 'later-today', created_at: now - 100, updated_at: now + 60, input_tokens: 20, model: 'm' },
      { session_id: 'tomorrow', created_at: now + 86_400, updated_at: now + 86_400, input_tokens: 30, model: 'f' },
      { session_id: 'invalid', created_at: 'soon', updated_at: -5, input_tokens: 40, model: 'i' },
      { session_id: 'dup', created_at: now - 300, updated_at: now - 200, input_tokens: 1, model: 'm' },
      { session_id: 'dup-future', created_at: now + 600, updated_at: now + 600, input_tokens: 2, model: 'f' },
    ], { days: '7' }, now, () => [
      { session_id: 'dup', created_at: now - 300, updated_at: now - 100, input_tokens: 5, model: 'm' },
      { session_id: 'dup-future', created_at: now + 600, updated_at: now + 900, input_tokens: 3, model: 'f' },
      { session_id: 'cli-future', created_at: now - 50, updated_at: now + 7200, input_tokens: 50, model: 'f' },
    ])
    expect(insights).toMatchObject({ total_sessions: 2, total_input_tokens: 15, total_tokens: 15 })
    expect((insights.models as Json[]).map((m) => [m.model, m.sessions, m.input_tokens])).toEqual([['m', 2, 15]])
    const daily = insights.daily_tokens as Json[]
    expect(daily.reduce((n, d) => n + Number(d.input_tokens), 0)).toBe(15)
    expect(daily.reduce((n, d) => n + Number(d.sessions), 0)).toBe(2)
    expect((insights.activity_by_day as Json[]).reduce((n, d) => n + Number(d.sessions), 0)).toBe(2)
    expect((insights.activity_by_hour as Json[]).reduce((n, d) => n + Number(d.sessions), 0)).toBe(2)
  })
})

async function bootTts(env: Record<string, string> = {}) {
  const sidecar = new FakeSidecar()
  const configs = new Map<string, Json>()
  const requests: unknown[] = []
  sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: configs.get(params.profile_home) ?? {} }))
  const s = await bootTestServer({ sidecar, env, deps: (deps) => {
    const forbidden = vi.fn((...args: unknown[]) => { requests.push(args); return Promise.reject(new Error('TTS must never fetch from Node')) })
    deps.fetch = forbidden
    deps.pinnedFetch = forbidden
    deps.dnsLookup = forbidden
  } })
  writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
  return { s, sidecar, requests, configs }
}

describe('TTS validation, limits, and engines', () => {
  let s: TestServer
  let requests: unknown[]
  let configs: Map<string, Json>
  let sidecar: FakeSidecar
  beforeAll(async () => { ({ s, requests, configs, sidecar } = await bootTts()) })
  afterAll(() => s.close())
  const setConfig = (cfg: Json): void => { configs.set(s.state, cfg); s.deps.agentConfig.invalidate() }
  const ttsCalls = () => sidecar.calls.filter((call) => call.method === 'tts.synthesize') as { params: Record<string, unknown> }[]
  const fresh = (): void => {
    s.deps.ttsLimiter = new WindowLimiter(60, 100)
    requests.length = 0
    sidecar.calls.length = 0
    sidecar.respond('tts.synthesize', undefined)
  }

  it.each([['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['flac', 'audio/flac']])('routes a configured Agent provider and returns %s without Node fetches', async (format, contentType) => {
    fresh()
    setConfig({ tts: { provider: 'piper' } })
    sidecar.respond('tts.synthesize', () => ({ provider: 'piper', format, audio_b64: Buffer.from('synthetic audio').toString('base64') }))
    const res = await post(s, '/api/tts', { text: 'Hello', rate: '+50%', pitch: '+20Hz', voice: 'ignored', voice_id: 'ignored' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe(contentType)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('synthetic audio')
    expect(ttsCalls()).toEqual([{ method: 'tts.synthesize', params: { profile_home: s.state, text: 'Hello', provider: 'piper', speed: 1.5 } }])
    expect(requests).toEqual([])
  })

  it.each([['-200%', 0.5], ['+200%', 2], ['', undefined]])('maps rate %s to Agent speed %s', async (rate, speed) => {
    fresh()
    const res = await post(s, '/api/tts', { text: 'Hello', engine: 'openai', rate })
    expect(res.status).toBe(200)
    expect(ttsCalls()[0]?.params.speed).toBe(speed)
    expect(ttsCalls()[0]?.params.provider).toBe('openai')
    expect(requests).toEqual([])
  })

  it('GET /api/tts answers 405', async () => {
    const res = await s.get('/api/tts')
    expect(res.status).toBe(405)
    expect(String((await json(res)).error)).toContain('POST required')
  })

  it.each([
    [{ text: 'x'.repeat(5001), engine: 'openai' }, 'too long'],
    [{ text: 'x'.repeat(5001), engine: 'elevenlabs' }, 'too long'],
    [{ text: '', engine: 'piper' }, 'text is required'],
    [{ text: 'hi', rate: '<break/>' }, 'invalid rate'],
    [{ text: 'hi', pitch: '+500Hz' }, 'invalid pitch'],
  ])('rejects invalid text or prosody before synthesis', async (body, message) => {
    fresh()
    const res = await post(s, '/api/tts', body)
    expect(res.status).toBe(400)
    expect(String((await json(res)).error)).toContain(message)
    expect(ttsCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('X-Forwarded-For does not split the limiter key unless opted in', async () => {
    fresh()
    s.deps.ttsLimiter = new WindowLimiter(60, 1)
    expect((await post(s, '/api/tts', { text: 'hi', engine: 'openai' }, { 'x-forwarded-for': '203.0.113.1' })).status).toBe(200)
    expect((await post(s, '/api/tts', { text: 'hi', engine: 'openai' }, { 'x-forwarded-for': '203.0.113.2' })).status).toBe(429)
    expect(ttsCalls()).toHaveLength(1)
  })

  it('uses configured providers, allows explicit overrides, and preserves the unconfigured fallback', async () => {
    fresh()
    setConfig({ tts: { provider: 'gemini' } })
    expect((await post(s, '/api/tts', { text: 'Hello' })).status).toBe(200)
    expect(ttsCalls()[0]?.params.provider).toBe('gemini')
    fresh()
    expect((await post(s, '/api/tts', { text: 'Hello', engine: 'edge' })).status).toBe(200)
    expect(ttsCalls()[0]?.params.provider).toBe('edge')
    fresh()
    setConfig({ tts: { elevenlabs: { model: 'eleven_v3' } } })
    const res = await post(s, '/api/tts', { text: 'Hello' })
    expect(res.status).toBe(503)
    expect(await json(res)).toMatchObject({ code: 'tts_unconfigured' })
    expect(ttsCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it.each([
    [new SidecarError("TTS engine bogus is not this profile's configured engine edge", { code: RPC_ERROR_CODES.invalidParams, condition: 'invalid_params' }), 400, { error: "TTS engine bogus is not this profile's configured engine edge" }],
    [new SidecarError('private provider detail', { condition: 'tts_failed' }), 502, speechFailures.tts_failed],
    // TAL-3085: a provider refusal no retry fixes is named, still without the provider's own message.
    [new SidecarError('private provider detail', { condition: 'tts_quota_exceeded' }), 503, speechFailures.tts_quota_exceeded],
    [new SidecarError('private provider detail', { condition: 'tts_auth_failed' }), 503, speechFailures.tts_auth_failed],
    [new SidecarError('sidecar restarting', { condition: 'sidecar_unavailable' }), 503, { condition: 'sidecar_unavailable' }],
    [new SidecarError('stale Agent', { condition: 'agent_runtime_stale' }), 503, { condition: 'agent_runtime_stale' }],
  ])('maps sidecar errors without disclosing provider failures', async (error, status, body) => {
    fresh()
    setConfig({})
    sidecar.respond('tts.synthesize', () => { throw error })
    const res = await post(s, '/api/tts', { text: 'Hello', engine: 'bogus' })
    expect(res.status).toBe(status)
    const answer = await json(res)
    expect(answer).toMatchObject(body)
    expect(JSON.stringify(answer)).not.toContain('private provider detail')
    expect(requests).toEqual([])
  })

  it.each([
    { provider: 'piper', format: 'ogg', audio_b64: 'SUQz' },
    { provider: 'piper', format: 'mp3', audio_b64: '' },
    { provider: 'piper', format: 'mp3', audio_b64: Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64') },
  ])('rejects unsupported, empty, or oversized sidecar audio', async (result) => {
    fresh()
    sidecar.respond('tts.synthesize', () => result)
    const res = await post(s, '/api/tts', { text: 'Hello', engine: 'piper' })
    expect(res.status).toBe(502)
    expect(await json(res)).toEqual(speechFailures.tts_failed)
    expect(requests).toEqual([])
  })

  it('a named profile sends only its own home, never keys or provider configuration', async () => {
    fresh()
    const home = join(s.state, 'profiles', 'voice')
    mkdirSync(home, { recursive: true })
    sidecar.respond('profiles.list', () => ({ profiles: [s.state, home].map((path, i) => ({ name: i ? 'voice' : 'default', path, is_default: !i, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 })) }))
    s.deps.profiles.invalidate()
    try {
      const switched = await post(s, '/api/profile/switch', { name: 'voice' })
      const cookie = (switched.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      const res = await post(s, '/api/tts', { text: 'Hello', engine: 'elevenlabs', voice_id: 'attacker' }, { cookie })
      expect(res.status).toBe(200)
      expect(ttsCalls()[0]?.params).toEqual({ profile_home: home, text: 'Hello', provider: 'elevenlabs' })
      expect(requests).toEqual([])
    } finally {
      sidecar.respond('profiles.list', undefined)
      s.deps.profiles.invalidate()
    }
  })

  it('an unreadable profile config answers 503 without synthesis', async () => {
    fresh()
    setConfig({})
    sidecar.respond('config.get', () => { throw new Error('sidecar restarting') })
    try {
      const res = await post(s, '/api/tts', { text: 'Hello', engine: 'openai' })
      expect(res.status).toBe(503)
      expect(String((await json(res)).error)).toContain('configuration is unavailable')
      expect(ttsCalls()).toEqual([])
      expect(requests).toEqual([])
    } finally {
      sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: configs.get(params.profile_home) ?? {} }))
    }
  })
  // TAL-906: the Agent's answers for these texts are recorded in contracts/fixtures/sidecar/text.json.
  const CORPUS = 'Saved peyton-sample-20260922.wav to /tmp/out/9f2c1e7a-3b4d-4c2e-8f1a-0b9e2d7c6a51.json, see https://example.com/a/b?x=1 and commit 4bf46b7c8.'
  const PROSE = 'Meet Ana on 2026-10-14 at ana@example.com; the ratio is 3:2, a well-known plan.'

  const expectSpokenCorpus = (spoken: string): void => {
    for (const identifier of ['peyton-sample-20260922.wav', '/tmp/out', '9f2c1e7a-3b4d-4c2e-8f1a-0b9e2d7c6a51', 'https://example.com']) expect(spoken).not.toContain(identifier)
    expect(spoken).toBe('Saved to, see and commit 4bf46b7c8.')
  }

  it('/api/tts sends the engine the Agent spoken text without the filename, path, UUID, or URL', async () => {
    fresh()
    setConfig({})
    const res = await post(s, '/api/tts', { text: CORPUS, engine: 'openai' })
    expect(res.status).toBe(200)
    expectSpokenCorpus(String(ttsCalls()[0]?.params.text))
  })

  it('speech.prepare answers the same spoken text', async () => {
    const res = await post(s, '/api/speech/prepare', { text: CORPUS })
    expect(res.status).toBe(200)
    expectSpokenCorpus(String((await json(res)).spoken_text))
  })

  it.each([
    ['keeps them for ElevenLabs v4 Turbo', { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_v4_turbo' } }, '[angry] How dare you!'],
    ['drops them for Edge', { provider: 'edge', elevenlabs: { model_id: 'eleven_v4_turbo' } }, 'How dare you!'],
    ['drops them for ElevenLabs Multilingual v2', { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_multilingual_v2' } }, 'How dare you!'],
  ])('the read-aloud script %s, the audio tags only some voices perform (TAL-2903)', async (_case, tts, script) => {
    fresh()
    setConfig({ tts })
    expect(await json(await post(s, '/api/speech/prepare', { text: '[angry] How dare you!' }))).toEqual({ spoken_text: script })
    expect((await post(s, '/api/tts', { text: '[angry] How dare you!' })).status).toBe(200)
    expect(ttsCalls()[0]?.params.text).toBe(script)
    // A request for another engine speaks with that engine's script.
    fresh()
    expect((await post(s, '/api/tts', { text: '[angry] How dare you!', engine: 'edge' })).status).toBe(200)
    expect(ttsCalls()[0]?.params.text).toBe('How dare you!')
  })

  it('speech.prepare keeps prose, dates, and emails as written', async () => {
    const res = await post(s, '/api/speech/prepare', { text: PROSE })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ spoken_text: PROSE })
  })

  it('a sidecar that cannot prepare the text leaves it as written, and a script with nothing to say calls no engine', async () => {
    fresh()
    setConfig({})
    const recorded = sidecar.responderFor('text.spoken')
    try {
      sidecar.respond('text.spoken', () => { throw new Error('boom') })
      expect(await json(await post(s, '/api/speech/prepare', { text: `  ${CORPUS}\n` }))).toEqual({ spoken_text: CORPUS })
      // The text as written keeps the 4000-character spoken cap.
      expect(await json(await post(s, '/api/speech/prepare', { text: 'word '.repeat(2000) }))).toEqual({ spoken_text: 'word '.repeat(800).trimEnd() })
      sidecar.respond('text.spoken', () => ({ spoken_text: '' }))
      const res = await post(s, '/api/tts', { text: '```\nls\n```', engine: 'openai' })
      expect(res.status).toBe(400)
      expect(String((await json(res)).error)).toContain('nothing to speak')
      expect(requests).toEqual([])
    } finally {
      sidecar.respond('text.spoken', recorded)
    }
  })

})

describe('TTS limiter behind an opted-in trusted proxy', () => {
  let s: TestServer
  beforeAll(async () => { ({ s } = await bootTts({ TALARIA_WEB_TRUST_FORWARDED_FOR: '1' })) })
  afterAll(() => s.close())

  const tts = async (headers: Record<string, string>): Promise<number> => (await post(s, '/api/tts', { text: 'hi', engine: 'openai' }, headers)).status

  it('implicit loopback trust keys every forwarded client on the peer', async () => {
    s.deps.ttsLimiter = new WindowLimiter(60, 1)
    expect(await tts({ 'x-forwarded-for': '203.0.113.1' })).toBe(200)
    expect(await tts({ 'x-forwarded-for': '203.0.113.2' })).toBe(429)
  })

  it('a listed proxy gives different forwarded clients separate limiter keys', async () => {
    s.deps.config.env.TALARIA_WEB_TRUSTED_PROXY_CIDRS = '127.0.0.1/32'
    try {
      s.deps.ttsLimiter = new WindowLimiter(60, 1)
      expect(await tts({ 'x-forwarded-for': '203.0.113.1' })).toBe(200)
      expect(await tts({ 'x-forwarded-for': '203.0.113.2' })).toBe(200)
      expect(await tts({ 'x-forwarded-for': '203.0.113.2' })).toBe(429)
      expect(await tts({ 'x-forwarded-for': '203.0.113.3', 'x-real-ip': '192.0.2.99' })).toBe(200)
      expect(await tts({ 'x-forwarded-for': '203.0.113.4', 'x-real-ip': '192.0.2.99' })).toBe(429)
    } finally {
      delete s.deps.config.env.TALARIA_WEB_TRUSTED_PROXY_CIDRS
    }
  })
})
