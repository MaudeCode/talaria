import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { EnvKeyDeleteResultSchema, EnvKeysListSchema } from '@maudecode/talaria-web-contracts'
import { bootTestServer, type TestServer } from '../test/harness.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { loadEnvFile } from '../providers/env-file.js'
import { writeEnvFile } from '../test/env-file.js'
import { tempDir } from '../test/temp-dir.js'

type Json = Record<string, unknown>

const post = (s: TestServer, path: string, body: unknown, headers: Record<string, string> = {}) =>
  s.get(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

const json = async (res: Response): Promise<Json> => (await res.json()) as Json

const profileRow = (name: string, path: string): Json => ({
  name, path, is_default: name === 'default', gateway_running: false, model: null, provider: null,
  has_env: true, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0,
})

describe('environment keys API (TAL-2660)', () => {
  let s: TestServer
  const sidecar = new FakeSidecar()
  let defaultEnvWrite: ReturnType<FakeSidecar['responderFor']>

  beforeAll(async () => {
    defaultEnvWrite = sidecar.responderFor('config.env_write')
    s = await bootTestServer({ sidecar })
  })
  afterAll(async () => { await s.close() })
  afterEach(() => {
    chmodSync(s.state, 0o700)
    const envPath = join(s.state, '.env')
    if (existsSync(envPath)) rmSync(envPath, { force: true })
    const alphaEnv = join(s.state, 'profiles', 'alpha', '.env')
    if (existsSync(alphaEnv)) rmSync(alphaEnv, { force: true })
    for (const key of [
      'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'EXA_API_KEY',
      'CUSTOM_SYNTHETIC_API_KEY', 'CUSTOM_CONCURRENT_A_KEY', 'CUSTOM_CONCURRENT_B_KEY',
      'HERMES_PROXY_TOKEN', 'SUDO_PASSWORD', 'TALARIA_WEB_HOME_DOTENV_KEYS',
    ]) {
      Reflect.deleteProperty(s.deps.config.env, key)
    }
    sidecar.status = 'ready'
    sidecar.respond('config.env_catalog', undefined)
    sidecar.respond('config.env_write', defaultEnvWrite)
    sidecar.respond('runtime.env', () => ({ ok: true as const }))
    sidecar.respond('profiles.list', () => ({ profiles: [profileRow('default', s.state)] as never }))
    s.deps.profiles.invalidate()
    s.deps.catalog.invalidate()
  })

  it('lists ordered sections with masked display values and no plaintext secret leakage', async () => {
    const secret = 'sk-synthetic-openrouter-987654'
    writeEnvFile(join(s.state, '.env'), {
      OPENROUTER_API_KEY: secret,
      CUSTOM_SYNTHETIC_API_KEY: 'sk-custom-secret-554433',
      TELEGRAM_BOT_TOKEN: '123456:telegram-channel-secret',
      TALARIA_WEB_AUTH_TOKEN: 'operator-only-secret-value',
    })
    const res = await s.get('/api/env-keys')
    expect(res.status).toBe(200)
    const raw = await res.text()
    expect(raw).not.toContain(secret)
    expect(raw).not.toContain('sk-custom-secret-554433')
    expect(raw).not.toContain('telegram-channel-secret')
    expect(raw).not.toContain('operator-only-secret-value')
    const body = EnvKeysListSchema.parse(JSON.parse(raw))
    expect(body.profile).toBe('default')
    expect(body.can_manage).toBe(true)
    expect(body.can_add_custom).toBe(true)
    expect(body.sections.map((section) => section.id)).toEqual(['provider', 'tool', 'skill', 'setting', 'custom'])
    const allKeys = body.sections.flatMap((section) => section.keys.map((row) => row.key))
    expect(allKeys).not.toContain('TELEGRAM_BOT_TOKEN')
    expect(allKeys).not.toContain('TALARIA_WEB_AUTH_TOKEN')
    const openrouter = body.sections.find((sec) => sec.id === 'provider')?.keys.find((row) => row.key === 'OPENROUTER_API_KEY')
    expect(openrouter).toMatchObject({ is_set: true, source: 'dotenv', masked_value: 'sk-s...7654', can_edit: true, can_remove: true, custom: false })
    const proxyToken = body.sections.find((sec) => sec.id === 'setting')?.keys.find((row) => row.key === 'HERMES_PROXY_TOKEN')
    expect(proxyToken).toMatchObject({ is_set: false, source: 'none', masked_value: null, is_secret: true, advanced: true, can_edit: true, can_remove: false })
    const custom = body.sections.find((sec) => sec.id === 'custom')?.keys.find((row) => row.key === 'CUSTOM_SYNTHETIC_API_KEY')
    expect(custom).toMatchObject({ is_set: true, source: 'dotenv', masked_value: 'sk-c...4433', is_secret: true, can_edit: true, can_remove: true, custom: true })
  })

  it('adds, replaces, and removes known and custom keys for one profile without touching another', async () => {
    const alphaHome = join(s.state, 'profiles', 'alpha')
    mkdirSync(alphaHome, { recursive: true })
    writeEnvFile(join(s.state, '.env'), { EXA_API_KEY: 'exa-default-unchanged-1111' })
    writeEnvFile(join(alphaHome, '.env'), { EXA_API_KEY: 'exa-alpha-original-2222' })
    sidecar.respond('profiles.list', () => ({
      profiles: [profileRow('default', s.state), profileRow('alpha', alphaHome)] as never,
    }))
    s.deps.profiles.invalidate()

    const addRes = await post(s, '/api/env-keys', { profile: 'alpha', key: 'CUSTOM_SYNTHETIC_API_KEY', value: 'sk-alpha-custom-3333' })
    expect(addRes.status).toBe(200)
    expect(await json(addRes)).toMatchObject({ ok: true, profile: 'alpha', key: 'CUSTOM_SYNTHETIC_API_KEY', action: 'added', item: { is_set: true, masked_value: 'sk-a...3333', custom: true } })
    expect(loadEnvFile(join(alphaHome, '.env')).CUSTOM_SYNTHETIC_API_KEY).toBe('sk-alpha-custom-3333')
    expect(loadEnvFile(join(s.state, '.env')).CUSTOM_SYNTHETIC_API_KEY).toBeUndefined()

    const replaceRes = await post(s, '/api/env-keys', { profile: 'alpha', key: 'EXA_API_KEY', value: 'exa-alpha-rotated-4444' })
    expect(replaceRes.status).toBe(200)
    expect(await json(replaceRes)).toMatchObject({ ok: true, profile: 'alpha', key: 'EXA_API_KEY', action: 'updated', item: { is_set: true, masked_value: 'exa-...4444' } })
    expect(loadEnvFile(join(alphaHome, '.env')).EXA_API_KEY).toBe('exa-alpha-rotated-4444')
    expect(loadEnvFile(join(s.state, '.env')).EXA_API_KEY).toBe('exa-default-unchanged-1111')

    const delRes = await post(s, '/api/env-keys/delete', { profile: 'alpha', key: 'CUSTOM_SYNTHETIC_API_KEY' })
    expect(delRes.status).toBe(200)
    expect(await json(delRes)).toMatchObject({ ok: true, profile: 'alpha', key: 'CUSTOM_SYNTHETIC_API_KEY', action: 'removed', removed: true, item: null })
    expect(loadEnvFile(join(alphaHome, '.env')).CUSTOM_SYNTHETIC_API_KEY).toBeUndefined()

    // Duplicate deletion succeeds cleanly without changing anything.
    const dupRes = await post(s, '/api/env-keys/delete', { profile: 'alpha', key: 'CUSTOM_SYNTHETIC_API_KEY' })
    expect(dupRes.status).toBe(200)
    expect(await json(dupRes)).toMatchObject({ ok: true, profile: 'alpha', key: 'CUSTOM_SYNTHETIC_API_KEY', action: 'unchanged', removed: false, item: null })
  })

  it('filters keys server-side with q while preserving canonical section order', async () => {
    const res = await s.get('/api/env-keys?q=proxy')
    expect(res.status).toBe(200)
    const body = EnvKeysListSchema.parse(await res.json())
    expect(body.sections.map((section) => section.id)).toEqual(['setting'])
    expect(body.sections[0]?.keys.map((row) => row.key)).toEqual(['HERMES_PROXY_TOKEN'])
    expect(body.total_count).toBe(1)
  })

  it('rejects invalid names, mask sentinels, channel keys, operator keys, and denylisted keys before writing', async () => {
    writeEnvFile(join(s.state, '.env'), { OPENROUTER_API_KEY: 'sk-keep-synthetic-1234', SUDO_PASSWORD: 'MyRealPassword2026' })
    const before = loadEnvFile(join(s.state, '.env'))

    for (const badName of ['123_INVALID', 'BAD-KEY', 'HAS SPACE', 'KEY=VAL']) {
      expect((await post(s, '/api/env-keys', { key: badName, value: 'sk-valid-synthetic-1234' })).status, badName).toBe(400)
      expect((await post(s, '/api/env-keys/delete', { key: badName })).status, badName).toBe(400)
    }

    for (const sentinel of ['«redacted:sk-k...1234»', '***', '••••', '[REDACTED]', 'sk-k...1234']) {
      const res = await post(s, '/api/env-keys', { key: 'OPENROUTER_API_KEY', value: sentinel })
      expect(res.status, sentinel).toBe(400)
      expect((await json(res)).condition).toBe('env_write_refused')
    }
    // Even for a password-named key, echoing the stored value's own mask is refused.
    expect((await post(s, '/api/env-keys', { key: 'SUDO_PASSWORD', value: 'MyRe...2026' })).status).toBe(400)

    for (const restricted of [
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_CUSTOM_TOKEN',
      'DISCORD_BOT_TOKEN',
      'WEBHOOK_SECRET',
      'TALARIA_WEB_PASSWORD_HASH',
      'HERMES_WEBUI_SECRET_KEY',
      'WEBUI_SECRET_KEY',
      'UID',
      'LD_PRELOAD',
      'LD_CUSTOM_HOOK',
      'HERMES_HOME',
      'HERMES_YOLO_MODE',
      'PATH',
    ]) {
      const setRes = await post(s, '/api/env-keys', { key: restricted, value: 'sk-blocked-synthetic-1234' })
      expect(setRes.status, `set ${restricted}`).toBe(409)
      const delRes = await post(s, '/api/env-keys/delete', { key: restricted })
      expect(delRes.status, `delete ${restricted}`).toBe(409)
    }

    expect(loadEnvFile(join(s.state, '.env'))).toEqual(before)
  })

  it('honors package-managed install and administrator-managed key refusals on list and writes', async () => {
    const baseCatalog = await sidecar.call('config.env_catalog', { profile_home: s.state })
    sidecar.respond('config.env_catalog', () => ({
      ...baseCatalog,
      managed_keys: ['OPENAI_API_KEY'],
    }))

    const adminList = EnvKeysListSchema.parse(await (await s.get('/api/env-keys')).json())
    const openai = adminList.sections.find((sec) => sec.id === 'provider')?.keys.find((row) => row.key === 'OPENAI_API_KEY')
    expect(openai).toMatchObject({ is_set: true, source: 'managed', masked_value: '***', can_edit: false, can_remove: false })
    expect(openai?.edit_refusal).toContain('administrator')
    expect((await post(s, '/api/env-keys', { key: 'OPENAI_API_KEY', value: 'sk-override-123456' })).status).toBe(409)
    expect((await post(s, '/api/env-keys/delete', { key: 'OPENAI_API_KEY' })).status).toBe(409)

    sidecar.respond('config.env_catalog', () => ({
      ...baseCatalog,
      managed_install: true,
      managed_message: 'Managed by NixOS; update declarative config instead.',
    }))
    const managedList = EnvKeysListSchema.parse(await (await s.get('/api/env-keys')).json())
    expect(managedList.managed_install).toBe(true)
    expect(managedList.can_add_custom).toBe(false)
    expect(managedList.refusal).toContain('NixOS')
    expect(managedList.sections.flatMap((sec) => sec.keys).every((row) => !row.can_edit && !row.can_remove)).toBe(true)
    expect((await post(s, '/api/env-keys', { key: 'EXA_API_KEY', value: 'exa-blocked-123456' })).status).toBe(409)
    expect((await post(s, '/api/env-keys/delete', { key: 'EXA_API_KEY' })).status).toBe(409)
    expect(existsSync(join(s.state, '.env'))).toBe(false)
  })

  it('protects process-env-only keys from removal on the launch profile without leaking them to named profiles', async () => {
    s.deps.config.env.EXA_API_KEY = 'exa-process-env-1234'
    const listed = EnvKeysListSchema.parse(await (await s.get('/api/env-keys')).json())
    const exa = listed.sections.find((sec) => sec.id === 'tool')?.keys.find((row) => row.key === 'EXA_API_KEY')
    expect(exa).toMatchObject({ is_set: true, source: 'process_env', masked_value: 'exa-...1234', can_edit: true, can_remove: false })
    expect(exa?.remove_refusal).toContain('server environment')

    const delRes = await post(s, '/api/env-keys/delete', { key: 'EXA_API_KEY' })
    expect(delRes.status).toBe(409)
    expect(s.deps.config.env.EXA_API_KEY).toBe('exa-process-env-1234')

    // Named profiles never fall through to the launch process environment or refuse missing-key deletes with 409.
    const alphaHome = join(s.state, 'profiles', 'alpha')
    mkdirSync(alphaHome, { recursive: true })
    sidecar.respond('profiles.list', () => ({
      profiles: [profileRow('default', s.state), profileRow('alpha', alphaHome)] as never,
    }))
    s.deps.profiles.invalidate()
    const alphaList = EnvKeysListSchema.parse(await (await s.get('/api/env-keys?profile=alpha')).json())
    const alphaExa = alphaList.sections.find((sec) => sec.id === 'tool')?.keys.find((row) => row.key === 'EXA_API_KEY')
    expect(alphaExa).toMatchObject({ is_set: false, source: 'none', masked_value: null, can_edit: true, can_remove: false, remove_refusal: null })
    const alphaDel = await post(s, '/api/env-keys/delete', { key: 'EXA_API_KEY', profile: 'alpha' })
    expect(alphaDel.status).toBe(200)
    expect(EnvKeyDeleteResultSchema.parse(await alphaDel.json())).toMatchObject({ action: 'unchanged', removed: false })

    // Writing to .env leaves the operator-supplied process environment untouched.
    const setRes = await post(s, '/api/env-keys', { key: 'EXA_API_KEY', value: 'exa-file-value-5678' })
    expect(setRes.status).toBe(200)
    expect(loadEnvFile(join(s.state, '.env')).EXA_API_KEY).toBe('exa-file-value-5678')
    expect(s.deps.config.env.EXA_API_KEY).toBe('exa-process-env-1234')
  })

  it('serializes concurrent writes and rolls back runtime env on write or sidecar failure', async () => {
    // 1. Sidecar runtime.env refusal leaves .env and process env unchanged.
    sidecar.respond('runtime.env', () => { throw new Error('sidecar busy') })
    const runtimeFailed = await post(s, '/api/env-keys', { key: 'CUSTOM_SYNTHETIC_API_KEY', value: 'sk-runtime-fail-1234' })
    expect(runtimeFailed.status).toBe(503)
    expect(loadEnvFile(join(s.state, '.env')).CUSTOM_SYNTHETIC_API_KEY).toBeUndefined()
    expect(s.deps.config.env.CUSTOM_SYNTHETIC_API_KEY).toBeUndefined()

    // 2. File write failure after runtime.env accepted rolls runtime.env back.
    sidecar.respond('runtime.env', () => ({ ok: true as const }))
    chmodSync(s.state, 0o500)
    const callsBefore = sidecar.calls.length
    const writeFailed = await post(s, '/api/env-keys', { key: 'CUSTOM_SYNTHETIC_API_KEY', value: 'sk-write-fail-1234' })
    chmodSync(s.state, 0o700)
    expect(writeFailed.status).toBe(400)
    expect(sidecar.calls.slice(callsBefore).filter((c) => c.method === 'runtime.env').map((c) => c.params)).toEqual([
      { set: { CUSTOM_SYNTHETIC_API_KEY: 'sk-write-fail-1234' } },
      { unset: ['CUSTOM_SYNTHETIC_API_KEY'] },
    ])
    expect(s.deps.config.env.CUSTOM_SYNTHETIC_API_KEY).toBeUndefined()

    // 3. Concurrent root-profile writes serialize through the shared credential chain without dropping either key.
    const gates: (() => void)[] = []
    sidecar.respond('runtime.env', () => new Promise((resolve) => { gates.push(() => { resolve({ ok: true as const }) }) }))
    const a = post(s, '/api/env-keys', { key: 'CUSTOM_CONCURRENT_A_KEY', value: 'sk-concurrent-aaa-1111' })
    const b = post(s, '/api/env-keys', { key: 'CUSTOM_CONCURRENT_B_KEY', value: 'sk-concurrent-bbb-2222' })
    await vi.waitFor(() => { expect(gates).toHaveLength(1) })
    gates[0]!()
    await vi.waitFor(() => { expect(gates).toHaveLength(2) })
    gates[1]!()
    expect((await a).status).toBe(200)
    expect((await b).status).toBe(200)
    expect(loadEnvFile(join(s.state, '.env'))).toMatchObject({
      CUSTOM_CONCURRENT_A_KEY: 'sk-concurrent-aaa-1111',
      CUSTOM_CONCURRENT_B_KEY: 'sk-concurrent-bbb-2222',
    })
    expect(s.deps.config.env.TALARIA_WEB_HOME_DOTENV_KEYS?.split(',').sort()).toEqual([
      'CUSTOM_CONCURRENT_A_KEY',
      'CUSTOM_CONCURRENT_B_KEY',
    ])
  })

  it('routes existing provider setKey and delete through the shared lifecycle-enabled config.env_write owner', async () => {
    const start = sidecar.calls.length
    expect((await post(s, '/api/providers', { provider: 'deepseek', api_key: 'sk-deepseek-shared-1234' })).status).toBe(200)
    expect((await post(s, '/api/providers/delete', { provider: 'deepseek' })).status).toBe(200)
    const writes = sidecar.calls.slice(start).filter((call) => call.method === 'config.env_write').map((call) => call.params)
    expect(writes).toEqual([
      { profile_home: s.state, updates: { DEEPSEEK_API_KEY: 'sk-deepseek-shared-1234' }, lifecycle: true },
      { profile_home: s.state, updates: { DEEPSEEK_API_KEY: null }, lifecycle: true },
    ])
  })
})

describe('environment keys auth and profile isolation (TAL-2660)', () => {
  let authed: TestServer
  let isolated: TestServer
  let isolatedBase = ''
  const sidecar = new FakeSidecar()
  const issuer = 'https://identity.invalid'
  let boundHeaders: Record<string, string>
  let personHeaders: Record<string, string>
  let ownerHeaders: Record<string, string>

  beforeAll(async () => {
    authed = await bootTestServer({
      sidecar,
      env: {
        TALARIA_WEB_TRUSTED_AUTH_HEADER: 'X-Remote-User',
        TALARIA_WEB_GROUP_PROFILE_MAP: '{}',
        TALARIA_WEB_OIDC_ISSUER: issuer,
        TALARIA_WEB_OIDC_CLIENT_ID: 'synthetic-client',
        TALARIA_WEB_OIDC_OWNER_CLAIM: 'groups',
        TALARIA_WEB_OIDC_OWNER_VALUES: 'admins',
      },
      deps: (deps) => { deps.oidc.sessionBindingIsCurrent = () => Promise.resolve(true) },
    })
    const alphaHome = join(authed.state, 'profiles', 'alpha')
    mkdirSync(alphaHome, { recursive: true })
    sidecar.respond('profiles.list', () => ({
      profiles: [profileRow('default', authed.state), profileRow('alpha', alphaHome)] as never,
    }))
    authed.deps.profiles.invalidate()

    const cookie = (val: string) => `${authed.deps.auth.cookieName()}=${val}`
    boundHeaders = { cookie: cookie(authed.deps.auth.createSession({ authType: 'trusted', username: 'bound-user', boundProfile: 'default' })), 'X-Remote-User': 'bound-user' }
    personHeaders = { cookie: cookie(authed.deps.auth.createSession({ authType: 'oidc', username: 'alice', oidcBinding: { issuer, subject: 'alice' } })) }
    ownerHeaders = { cookie: cookie(authed.deps.auth.createSession({ authType: 'password' })) }

    isolatedBase = tempDir('talaria-env-isolated-')
    const isolatedHome = join(isolatedBase, 'profiles', 'pinned')
    mkdirSync(isolatedHome, { recursive: true })
    isolated = await bootTestServer({ sidecar: new FakeSidecar(), env: { TALARIA_WEB_ISOLATED_PROFILE: '1', HERMES_HOME: isolatedHome } })
  })
  afterAll(async () => {
    await authed.close()
    await isolated.close()
    if (isolatedBase) rmSync(isolatedBase, { recursive: true, force: true })
  })

  it('refuses unauthenticated access, denies writes and cross-profile reads to non-owners, and enforces isolated mode', async () => {
    expect((await authed.get('/api/env-keys')).status).toBe(401)

    // Non-owner can read their own profile as read-only, never another profile, and never write.
    for (const headers of [boundHeaders, personHeaders]) {
      const own = await authed.get('/api/env-keys', { headers })
      expect(own.status).toBe(200)
      const body = EnvKeysListSchema.parse(await own.json())
      expect(body.can_manage).toBe(false)
      expect(body.can_add_custom).toBe(false)
      expect(body.sections.flatMap((sec) => sec.keys).every((row) => !row.can_edit && !row.can_remove)).toBe(true)

      expect((await authed.get('/api/env-keys?profile=alpha', { headers })).status).toBe(403)
      expect((await post(authed, '/api/env-keys', { key: 'EXA_API_KEY', value: 'exa-denied-123456' }, headers)).status).toBe(403)
      expect((await post(authed, '/api/env-keys/delete', { key: 'EXA_API_KEY' }, headers)).status).toBe(403)
    }

    // Owner can read and manage another existing profile, and gets 404 for a nonexistent profile.
    expect((await authed.get('/api/env-keys?profile=alpha', { headers: ownerHeaders })).status).toBe(200)
    expect((await authed.get('/api/env-keys?profile=missing', { headers: ownerHeaders })).status).toBe(404)

    // Isolated profile mode refuses selecting any other profile.
    expect((await isolated.get('/api/env-keys')).status).toBe(200)
    expect((await isolated.get('/api/env-keys?profile=other')).status).toBe(403)
    expect((await post(isolated, '/api/env-keys', { profile: 'other', key: 'EXA_API_KEY', value: 'exa-denied-123456' })).status).toBe(403)
  })
})
