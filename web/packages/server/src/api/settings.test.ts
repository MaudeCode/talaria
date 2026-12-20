import { OUTSIDE_SOURCE_SETTING_KEYS, ProfileCreateResultSchema } from '@maudecode/talaria-web-contracts'
import { useJsonStorage, useSelectedStorage } from '../test/storage.js'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeSidecar, loadSidecarFixtures } from '../sidecar/fake.js'
import { SidecarError } from '../sidecar/client.js'
import { AccountUsageSnapshotSchema, BootstrapSchema, ProviderQuotaSchema, type FallbackCheck, type SidecarResult } from '@maudecode/talaria-web-contracts'
import { bootTestServer, cookieHeader, type TestServer, post, json } from '../test/harness.js'
import { homeDotenvKeys, loadStartupEnv } from '../cli/dotenv.js'
import { OAUTH_PROVIDERS, PROVIDER_ENV_VAR, SUPPORTED_PROVIDER_SETUPS } from '../providers/tables.js'
import { loadEnvFile } from '../providers/env-file.js'
import { writeEnvFile } from '../test/env-file.js'
import { applyProviderPrefix, deduplicateModelIds, formatOllamaLabel, labelForModel, providerListing, uniqueQuotaSources } from '../providers/catalog.js'
import { coerceReasoningEffort, customProviderSlug, type SpeedTier } from '../config/agent-config.js'
import { ProfileService, splitProviderModel } from '../profiles/profiles.js'
import { tempDir } from '../test/temp-dir.js'

useJsonStorage()

type Json = Record<string, unknown>
const dictOf = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
/** Event-loop turns until `done` holds: a wait on an event, bounded only by the suite's test timeout. */
const until = async (done: () => boolean): Promise<void> => { while (!done()) await new Promise<void>((resolve) => { setImmediate(resolve) }) }
/** One event-loop turn: work that needs no I/O to reach its next step has taken it. */
const settle = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })
const tasksFrom = (body: Json): Record<string, { reasoning: Record<string, unknown> }> => Object.fromEntries(((dictOf(body.auxiliary).tasks ?? []) as { task: string; reasoning: Record<string, unknown> }[]).map((t) => [t.task, t]))

const row = (name: string, extra: Json = {}): Json => ({ name, path: '', is_default: false, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0, ...extra })

function profileShapedHome(profile: string): { base: string; home: string } {
  const base = tempDir('talaria-iso-')
  const home = join(base, 'profiles', profile)
  mkdirSync(home, { recursive: true })
  return { base, home }
}

/**
 * An in-memory config.yaml the fake sidecar serves and stores, keyed by profile home. Like the real sidecar (TAL-3209), `config.get`
 * returns a version of the file (here its bytes) and `config.set` refuses a stale `expected_version` with `config_changed`.
 */
function fakeConfigStore(sidecar: FakeSidecar, initial: Record<string, Json> = {}): Map<string, Json> {
  const store = new Map<string, Json>(Object.entries(initial))
  const version = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : 'missing')
  sidecar.respond('config.get', (params) => {
    const path = join(params.profile_home, 'config.yaml')
    if (existsSync(path)) {
      // The fake serves the in-memory copy written by config.set.
      return { path, exists: true, config: store.get(params.profile_home) ?? {}, version: version(path) }
    }
    return { path, exists: false, config: {}, version: version(path) }
  })
  sidecar.respond('config.set', (params) => {
    if (params.expected_version !== undefined && params.expected_version !== version(join(params.profile_home, 'config.yaml'))) {
      throw new SidecarError('config.yaml changed since it was read; reload and retry', { condition: 'config_changed' })
    }
    store.set(params.profile_home, params.config)
    const path = join(params.profile_home, 'config.yaml')
    mkdirSync(params.profile_home, { recursive: true })
    writeFileSync(path, `# fake yaml ${String(Date.now())} ${String(Math.random())}\n`)
    return { ok: true as const, path }
  })
  return store
}

describe('settings, profiles, models, providers, reasoning, onboarding', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  let configs: Map<string, Json>
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
    configs = fakeConfigStore(sidecar)
    // Seed config.yaml so config.get answers with the seeded model section.
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
    configs.set(s.state, { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' }, agent: { reasoning_effort: 'high', personalities: { pirate: 'Talk like a pirate', calm: { description: 'Calm helper', system_prompt: 'Be calm', tone: 'gentle' } } }, display: { show_reasoning: false } })
    sidecar.respond('models.reasoning_efforts', (params) => ({ efforts: params.model.startsWith('claude') ? ['low', 'medium', 'high'] : [], supports_reasoning: params.model.startsWith('claude') }))
    sidecar.respond('providers.model_ids', (params) => ({ provider: params.provider, model_ids: params.provider === 'anthropic' ? ['claude-opus-4-7', 'claude-sonnet-4-6'] : [], fallback: params.provider !== 'anthropic' }))
    sidecar.respond('providers.auth_status', (params) => ({ status: { logged_in: false, provider: params.provider ?? '', error: 'not logged in' } }))
  })
  afterAll(() => s.close())

  it('publishes the Agent\'s static fallback verdicts in chain order as the shared fixture shows them (TAL-2655)', async () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/fixtures/fallback-check.json'), 'utf8')) as Record<'mixed' | 'none', { sidecar: SidecarResult<'providers.fallback_check'>; view: Json }>
    try {
      for (const { sidecar: result, view } of Object.values(fixture)) {
        sidecar.respond('providers.fallback_check', () => result)
        expect(await json(await s.get('/api/model/fallback'))).toEqual(view)
      }
      expect(sidecar.calls.filter((c) => c.method === 'providers.fallback_check').at(-1)?.params).toEqual({ profile_home: s.state })
      // The server redacts and bounds the Agent's reason.
      const secret = 'sk-ant-api03-synthetic0123456789abcdefghijkl'
      sidecar.respond('providers.fallback_check', () => ({ entries: [{ provider: 'anthropic', model: 'm', configured: true, auth_ready: false, ready: false, error_class: 'auth', error: `Rejected key ${secret} ${'x'.repeat(400)}` }] }))
      const error = ((await json(await s.get('/api/model/fallback'))) as FallbackCheck).entries[0]?.error ?? ''
      expect(error).toMatch(/^Rejected key /)
      expect(error).not.toContain(secret)
      expect(error.length).toBe(300)
    } finally {
      sidecar.respond('providers.fallback_check', undefined)
    }
  })

  it('projects the saved delegation backend and redacted named routes instead of a fixed model alone (TAL-1499)', async () => {
    const routeKeys = [{ name: 'daybreak', type: 'boolean' as const }, { name: 'note', type: 'value' as const }]
    const before = structuredClone(configs.get(s.state))
    sidecar.respond('aux.delegation', () => ({ supported: true, configured: 'missing_plugin', effective: null, available: false, blocked_reason: 'Install or enable the saved plugin, or restore Default.', fixed_model_active: false, backends: [{ name: 'model_map', label: 'Named model routes', description: '', available: true, reason: '', route_keys: routeKeys }], profiles: ['default'] }))
    configs.set(s.state, { delegation: { backend: 'missing_plugin', backends: { model_map: { options: [{ name: 'Research', description: 'Deep research', provider: 'openai', model: 'synthetic-model', api_key: 'synthetic-private-key', service_tier: 'normal', fallback_providers: [], daybreak: true, note: 'hand-written' }], default: 'Research' } } } })
    s.deps.agentConfig.invalidate(s.state)
    try {
      const body = await json(await s.get('/api/model/auxiliary'))
      // TAL-2059: the backend's declared route keys reach the client, and each declared boolean key is a route flag.
      expect(body.delegation).toMatchObject({ configured: 'missing_plugin', effective: null, fixed_model_active: false, backends: [{ name: 'model_map', route_keys: routeKeys }], model_map: { default: 'Research', options: [{ name: 'Research', api_key_set: true, service_tier: 'normal', fallback_providers: [], flags: { daybreak: true } }] } })
      expect(JSON.stringify(body)).not.toContain('synthetic-private-key')
      expect(JSON.stringify(body)).not.toContain('hand-written')
      const confirmed = structuredClone(configs.get(s.state))
      expect((await post(s, '/api/model/set', { scope: 'auxiliary', task: 'delegation', provider: 'openai', model: 'synthetic-model' })).status).toBe(503)
      expect(configs.get(s.state)).toEqual(confirmed)
    } finally {
      sidecar.respond('aux.delegation', undefined)
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  it('marks each changed slot and counts the configured delegation mode\'s routes (TAL-2161)', async () => {
    const before = structuredClone(configs.get(s.state)) ?? {}
    const backends = { model_map: { options: [{ name: 'one' }, { name: 'two' }], default: null }, profile_routes: { profiles: [{ name: 'research' }], default: null } }
    const read = async (configured: string, config: Json): Promise<{ changed: Record<string, unknown>; delegation: Json }> => {
      sidecar.respond('aux.delegation', () => ({ supported: true, configured, effective: configured, available: true, blocked_reason: null, fixed_model_active: configured === 'default', backends: [], profiles: ['default'] }))
      configs.set(s.state, { model: before.model, delegation: { backend: configured, backends }, ...config })
      s.deps.agentConfig.invalidate(s.state)
      s.deps.catalog.invalidate()
      const body = await json(await s.get('/api/model/auxiliary'))
      return { changed: Object.fromEntries((body.tasks as { task: string; changed: boolean }[]).map((t) => [t.task, t.changed])), delegation: dictOf(body.delegation) }
    }
    try {
      let state = await read('default', {})
      expect(state.delegation.route_count).toBeNull()
      expect(Object.values(state.changed).every((changed) => changed === false)).toBe(true)
      state = await read('model_map', {})
      expect(state.delegation.route_count).toBe(2)
      expect(state.changed).toMatchObject({ delegation: true, vision: false })
      state = await read('profile_routes', {})
      expect(state.delegation.route_count).toBe(1)
      expect(state.changed).toMatchObject({ delegation: true })
      state = await read('default', { auxiliary: { vision: { provider: 'anthropic', model: 'claude-opus-4-7' }, compression: { provider: 'auto', model: '', reasoning_effort: 'high' } } })
      expect(state.delegation.route_count).toBeNull()
      expect(state.changed).toMatchObject({ vision: true, compression: true, title_generation: false, delegation: false })
    } finally {
      sidecar.respond('aux.delegation', undefined)
      configs.set(s.state, before)
      s.deps.agentConfig.invalidate(s.state)
      s.deps.catalog.invalidate()
    }
  })

  it('serializes native backend and route writes with other profile settings and rejects managed edits (TAL-1499)', async () => {
    const before = structuredClone(configs.get(s.state))
    const methods = ['aux.delegation_backend', 'aux.delegation_routes', 'aux.delegation', 'config.set'] as const
    const responders = methods.map((method) => sidecar.responderFor(method))
    const saveConfig = sidecar.responderFor('config.set')!
    sidecar.respond('aux.delegation_backend', async (params, emit, opts) => {
      const config = structuredClone(configs.get(params.profile_home) ?? {})
      config.delegation = { ...dictOf(config.delegation), backend: params.backend }
      await saveConfig({ profile_home: params.profile_home, config_path: params.config_path, config }, emit, opts)
      return { ok: true }
    })
    sidecar.respond('aux.delegation_routes', (params) => ({ block: { ...params.block, options: params.block.options?.map((row) => ({ ...row, api_key: 'synthetic-retained-key' })) } }))
    try {
      expect((await post(s, '/api/model/auxiliary/delegation', { action: 'backend', backend: 'model_map' })).status).toBe(200)
      expect(dictOf(configs.get(s.state)?.delegation).backend).toBe('model_map')
      const route = { name: 'Research', description: 'Research tasks', provider: 'anthropic', model: '@anthropic:synthetic-model', service_tier: 'normal', fallback_providers: [] }
      const responses = await Promise.all([
        post(s, '/api/model/auxiliary/delegation', { action: 'routes', backend: 'model_map', block: { options: [route], default: 'Research' } }),
        post(s, '/api/settings', { max_tokens: 1234 }),
      ])
      expect(responses.map((res) => res.status)).toEqual([200, 200])
      expect(configs.get(s.state)?.max_tokens).toBe(1234)
      const saved = dictOf(dictOf(dictOf(configs.get(s.state)?.delegation).backends).model_map)
      expect(saved.options).toMatchObject([{ model: 'synthetic-model', service_tier: 'normal', fallback_providers: [] }])
      const body = await json(responses[0])
      expect(JSON.stringify(body)).not.toContain('synthetic-retained-key')
      expect(dictOf(body.delegation).model_map).toMatchObject({ options: [{ api_key_set: true }] })
      sidecar.respond('aux.delegation_routes', () => ({ block: { options: [] } }))
      expect((await post(s, '/api/model/auxiliary/delegation', { action: 'routes', backend: 'model_map', block: { options: [], default: null } })).status).toBe(200)
      expect(dictOf(dictOf(dictOf(configs.get(s.state)?.delegation).backends).model_map).options).toEqual([])
      expect((await post(s, '/api/model/set', { scope: 'auxiliary', task: '__reset__', provider: 'auto', model: '' })).status).toBe(200)
      expect(dictOf(configs.get(s.state)?.delegation).backend).toBe('default')
      const confirmed = structuredClone(configs.get(s.state))
      const refusal = () => { throw new SidecarError('config.yaml is package-managed. Update the declarative configuration instead.', { condition: 'config_write_refused' }) }
      sidecar.respond('config.set', refusal)
      sidecar.respond('aux.delegation_backend', refusal)
      for (const write of [{ action: 'backend', backend: 'default' }, { action: 'routes', backend: 'model_map', block: { options: [], default: null } }]) {
        const res = await post(s, '/api/model/auxiliary/delegation', write)
        expect(res.status).toBe(409)
        expect(await json(res)).toMatchObject({ condition: 'config_write_refused' })
        expect(configs.get(s.state)).toEqual(confirmed)
      }
    } finally {
      methods.forEach((method, index) => { sidecar.respond(method, responders[index]) })
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  it('round-trips compression.prepare_ahead through the profile config, keeping the section\'s other keys (TAL-1825)', async () => {
    const before = structuredClone(configs.get(s.state))
    configs.set(s.state, { ...before, compression: { threshold: 0.5 } })
    s.deps.agentConfig.invalidate(s.state)
    try {
      expect((await json(await s.get('/api/settings'))).compression_prepare_ahead).toBe(false)
      for (const value of [true, false]) {
        const saved = await post(s, '/api/settings', { compression_prepare_ahead: value })
        expect(saved.status).toBe(200)
        expect((await json(saved)).compression_prepare_ahead).toBe(value)
        expect(configs.get(s.state)?.compression).toEqual({ threshold: 0.5, prepare_ahead: value })
        expect((await json(await s.get('/api/settings'))).compression_prepare_ahead).toBe(value)
      }
      expect(await s.deps.settings.readRaw()).not.toHaveProperty('compression_prepare_ahead')
      expect((await post(s, '/api/settings', { compression_prepare_ahead: 'yes' })).status).toBe(400)
      expect(configs.get(s.state)?.compression).toEqual({ threshold: 0.5, prepare_ahead: false })
    } finally {
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  it('round-trips security.redact_phone_numbers through the profile config, on by default, and reports it unavailable on an Agent without it (TAL-2651)', async () => {
    const before = structuredClone(configs.get(s.state))
    configs.set(s.state, { ...before, security: { redact_secrets: true } })
    s.deps.agentConfig.invalidate(s.state)
    sidecar.respond('config.declares_key', (params) => ({ declared: params.key === 'security.redact_phone_numbers' }))
    try {
      expect((await json(await s.get('/api/settings'))).redact_phone_numbers).toBe(true)
      for (const value of [false, true]) {
        const saved = await post(s, '/api/settings', { redact_phone_numbers: value })
        expect(saved.status).toBe(200)
        expect((await json(saved)).redact_phone_numbers).toBe(value)
        expect(configs.get(s.state)?.security).toEqual({ redact_secrets: true, redact_phone_numbers: value })
      }
      expect(await s.deps.settings.readRaw()).not.toHaveProperty('redact_phone_numbers')
      expect((await post(s, '/api/settings', { redact_phone_numbers: 'false' })).status).toBe(400)
      sidecar.respond('config.declares_key', () => ({ declared: false }))
      expect((await json(await s.get('/api/settings'))).redact_phone_numbers).toBeNull()
      const refused = await post(s, '/api/settings', { redact_phone_numbers: false, bot_name: 'Refused' })
      expect(refused.status).toBe(409)
      expect(await json(refused)).toMatchObject({ condition: 'setting_unavailable' })
      expect(configs.get(s.state)?.security).toEqual({ redact_secrets: true, redact_phone_numbers: true })
      expect((await json(await s.get('/api/settings'))).bot_name).not.toBe('Refused')
    } finally {
      sidecar.respond('config.declares_key', undefined)
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  it('round-trips security.require_https_downloads through the profile config, off by default, and withholds it on an Agent without it (TAL-3226)', async () => {
    const before = structuredClone(configs.get(s.state))
    const originalGet = sidecar.responderFor('config.get')
    configs.set(s.state, { ...before, security: { redact_secrets: true } })
    s.deps.agentConfig.invalidate(s.state)
    sidecar.respond('config.declares_key', (params) => ({ declared: params.key === 'security.require_https_downloads', default: false }))
    try {
      expect((await json(await s.get('/api/settings'))).require_https_downloads).toBe(false)
      for (const value of [true, false]) {
        const saved = await post(s, '/api/settings', { require_https_downloads: value })
        expect(saved.status).toBe(200)
        expect((await json(saved)).require_https_downloads).toBe(value)
        expect(configs.get(s.state)?.security).toEqual({ redact_secrets: true, require_https_downloads: value })
      }
      expect(await s.deps.settings.readRaw()).not.toHaveProperty('require_https_downloads')
      expect((await post(s, '/api/settings', { require_https_downloads: 'true' })).status).toBe(400)
      // The Agent turns it on only for a YAML `true`.
      configs.set(s.state, { ...before, security: { require_https_downloads: 'yes' } })
      s.deps.agentConfig.invalidate(s.state)
      expect((await json(await s.get('/api/settings'))).require_https_downloads).toBe(false)
      // An administrator pin shows as the effective value, and a conflicting write is refused.
      sidecar.respond('config.get', async (params, emit, opts) => ({ ...(await originalGet!(params, emit, opts)), managed: { security: { require_https_downloads: true } } }))
      const managed = await json(await s.get('/api/settings'))
      expect(managed.require_https_downloads).toBe(true)
      expect(managed.managed_fields).toMatchObject({ require_https_downloads: { managed: true } })
      expect(await json(await post(s, '/api/settings', { require_https_downloads: false }))).toMatchObject({ condition: 'config_key_managed' })
      sidecar.respond('config.get', originalGet)
      s.deps.agentConfig.invalidate(s.state)
      sidecar.respond('config.declares_key', () => ({ declared: false }))
      expect((await json(await s.get('/api/settings'))).require_https_downloads).toBeNull()
      const refused = await post(s, '/api/settings', { require_https_downloads: true, bot_name: 'Refused' })
      expect(refused.status).toBe(409)
      expect(await json(refused)).toMatchObject({ condition: 'setting_unavailable' })
      expect(configs.get(s.state)?.security).toEqual({ require_https_downloads: 'yes' })
      expect((await json(await s.get('/api/settings'))).bot_name).not.toBe('Refused')
    } finally {
      sidecar.respond('config.declares_key', undefined)
      sidecar.respond('config.get', originalGet)
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  it('round-trips talaria.agent_approvals through the profile config, off by default, keeping the section\'s other keys (TAL-1169)', async () => {
    const before = structuredClone(configs.get(s.state))
    configs.set(s.state, { ...before, talaria: { other: 1 } })
    s.deps.agentConfig.invalidate(s.state)
    try {
      expect((await json(await s.get('/api/settings'))).agent_approvals).toBe(false)
      for (const value of [true, false]) {
        const saved = await post(s, '/api/settings', { agent_approvals: value })
        expect(saved.status).toBe(200)
        expect((await json(saved)).agent_approvals).toBe(value)
        expect(configs.get(s.state)?.talaria).toEqual({ other: 1, agent_approvals: value })
      }
      expect(await s.deps.settings.readRaw()).not.toHaveProperty('agent_approvals')
      // A refused value changes nothing, not even a sibling field of the same save.
      const refused = await post(s, '/api/settings', { agent_approvals: 'yes', bot_name: 'Refused' })
      expect(refused.status).toBe(400)
      expect(configs.get(s.state)?.talaria).toEqual({ other: 1, agent_approvals: false })
      expect((await json(await s.get('/api/settings'))).bot_name).not.toBe('Refused')
    } finally {
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  // Same rule as the Agent's `is_truthy_value`, so a hand-edited config shows what the Agent will do.
  it.each([['yes', true], ['Off', false], [1, true], [0, false], [null, false]])('reads a hand-written prepare_ahead of %j as the Agent does (TAL-1825)', async (value, expected) => {
    const before = structuredClone(configs.get(s.state))
    configs.set(s.state, { ...before, compression: { prepare_ahead: value } })
    s.deps.agentConfig.invalidate(s.state)
    try {
      expect((await json(await s.get('/api/settings'))).compression_prepare_ahead).toBe(expected)
    } finally {
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  // v1.0.3 turned prepared compaction on by default; v1.0.1 and v1.0.2 leave it off.
  it.each([
    [true, undefined, true], [false, undefined, false], [true, false, false], [false, true, true],
  ])('shows prepare_ahead with the Agent default %j when the profile sets %j (TAL-3178)', async (agentDefault, value, expected) => {
    const before = structuredClone(configs.get(s.state))
    configs.set(s.state, { ...before, compression: value === undefined ? { threshold: 0.5 } : { prepare_ahead: value } })
    s.deps.agentConfig.invalidate(s.state)
    sidecar.respond('config.declares_key', () => ({ declared: true, default: agentDefault }))
    try {
      expect((await json(await s.get('/api/settings'))).compression_prepare_ahead).toBe(expected)
    } finally {
      sidecar.respond('config.declares_key', undefined)
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  it.each([
    ['an Agent without the key', () => ({ declared: false })],
    ['an Agent that cannot say', () => { throw new SidecarError('sidecar not ready', { condition: 'sidecar_unavailable' }) }],
  ])('reports prepared compaction unavailable and refuses its write on %s (TAL-1825)', async (_name, answer) => {
    const before = structuredClone(configs.get(s.state))
    sidecar.respond('config.declares_key', answer)
    try {
      expect((await json(await s.get('/api/settings'))).compression_prepare_ahead).toBeNull()
      const refused = await post(s, '/api/settings', { compression_prepare_ahead: true, bot_name: 'Refused' })
      expect(refused.status).toBe(409)
      expect(await json(refused)).toMatchObject({ condition: 'setting_unavailable' })
      expect(configs.get(s.state)).toEqual(before)
      expect((await json(await s.get('/api/settings'))).bot_name).not.toBe('Refused')
    } finally {
      sidecar.respond('config.declares_key', undefined)
    }
  })

  it('reads, edits and resets skills.index_desc_limit in the active profile only, and refuses it on an Agent without the key (TAL-2728)', async () => {
    const before = structuredClone(configs.get(s.state))
    const sibling = join(s.state, 'profiles', 'skillwidth')
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, 'config.yaml'), '# sibling\n')
    configs.set(sibling, { skills: { index_desc_limit: 300 } })
    configs.set(s.state, { ...before, skills: { disabled: ['old-skill'] } })
    s.deps.agentConfig.invalidate()
    const originalList = sidecar.responderFor('profiles.list')
    sidecar.respond('profiles.list', () => ({ profiles: [row('default', { path: s.state, is_default: true }), row('skillwidth', { path: sibling })] as never }))
    s.deps.profiles.invalidate()
    const read = async (headers: Record<string, string> = {}) => await json(await s.get('/api/settings', { headers }))
    try {
      const siblingCookie = ((await post(s, '/api/profile/switch', { name: 'skillwidth' })).headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      expect(await read()).toMatchObject({ skill_index_desc_limit: null, skill_index_desc_limit_bounds: { default: 60, min: 60, max: 1024 } })
      const saved = await post(s, '/api/settings', { skill_index_desc_limit: 512 })
      expect(saved.status).toBe(200)
      expect((await json(saved)).skill_index_desc_limit).toBe(512)
      expect(configs.get(s.state)?.skills).toEqual({ disabled: ['old-skill'], index_desc_limit: 512 })
      expect((await read({ cookie: siblingCookie })).skill_index_desc_limit).toBe(300)
      expect(configs.get(sibling)).toEqual({ skills: { index_desc_limit: 300 } })
      for (const refused of [59, 1025, 100.5, '512', true]) {
        expect((await post(s, '/api/settings', { skill_index_desc_limit: refused })).status, String(refused)).toBe(400)
      }
      expect(configs.get(s.state)?.skills).toEqual({ disabled: ['old-skill'], index_desc_limit: 512 })
      expect((await json(await post(s, '/api/settings', { skill_index_desc_limit: null }))).skill_index_desc_limit).toBeNull()
      expect(configs.get(s.state)?.skills).toEqual({ disabled: ['old-skill'] })
      expect(configs.get(sibling)).toEqual({ skills: { index_desc_limit: 300 } })
      // A hand-written value reads as the Agent's `get_skill_desc_limit` does: integer strings parse, the range clamps, the rest is unset.
      for (const [value, expected] of [[' 200 ', 200], [5000, 1024], [10, 60], ['wide', null]] as const) {
        configs.set(s.state, { ...before, skills: { index_desc_limit: value } })
        s.deps.agentConfig.invalidate(s.state)
        expect((await read()).skill_index_desc_limit, String(value)).toBe(expected)
      }
      sidecar.respond('config.declares_key', () => ({ declared: false }))
      expect(await read()).toMatchObject({ skill_index_desc_limit: null, skill_index_desc_limit_bounds: null })
      const unoffered = await post(s, '/api/settings', { skill_index_desc_limit: 100 })
      expect(unoffered.status).toBe(409)
      expect(await json(unoffered)).toMatchObject({ condition: 'setting_unavailable' })
      expect(configs.get(s.state)?.skills).toEqual({ index_desc_limit: 'wide' })
    } finally {
      sidecar.respond('config.declares_key', undefined)
      sidecar.respond('profiles.list', originalList)
      s.deps.profiles.invalidate()
      configs.delete(sibling)
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate()
    }
  })

  it('round-trips x_search.provider through the profile config, defaults to auto, keeps sibling x_search keys, and rejects invalid values (TAL-3128)', async () => {
    const before = structuredClone(configs.get(s.state))
    configs.set(s.state, { ...before, x_search: { model: 'grok-4.5', retries: 2 } })
    s.deps.agentConfig.invalidate(s.state)
    sidecar.respond('config.declares_key', (params) => ({ declared: params.key === 'x_search.provider' }))
    try {
      expect((await json(await s.get('/api/settings'))).x_search_provider).toBe('auto')
      for (const [value, stored] of [['xai', 'xai'], ['xai-oauth', 'xai-oauth'], ['auto', null]] as const) {
        const saved = await post(s, '/api/settings', { x_search_provider: value })
        expect(saved.status).toBe(200)
        expect((await json(saved)).x_search_provider).toBe(value)
        expect(configs.get(s.state)?.x_search).toEqual({ model: 'grok-4.5', retries: 2, provider: stored })
        expect((await json(await s.get('/api/settings'))).x_search_provider).toBe(value)
      }
      expect(await s.deps.settings.readRaw()).not.toHaveProperty('x_search_provider')
      // Hand-written values normalize as the Agent does (`str(...).strip().lower()`).
      for (const [raw, expected] of [[' XAI-OAUTH ', 'xai-oauth'], ['XAI', 'xai'], ['', 'auto'], ['unknown', 'auto'], [null, 'auto']] as const) {
        configs.set(s.state, { ...before, x_search: { model: 'grok-4.5', provider: raw } })
        s.deps.agentConfig.invalidate(s.state)
        expect((await json(await s.get('/api/settings'))).x_search_provider).toBe(expected)
      }
      // Invalid writes fail with 400 and leave config and sibling settings untouched.
      configs.set(s.state, { ...before, x_search: { model: 'grok-4.5', provider: 'xai' } })
      s.deps.agentConfig.invalidate(s.state)
      for (const invalid of ['openai', '', null, true, 42]) {
        const refused = await post(s, '/api/settings', { x_search_provider: invalid, bot_name: 'Refused' })
        expect(refused.status).toBe(400)
        expect(configs.get(s.state)?.x_search).toEqual({ model: 'grok-4.5', provider: 'xai' })
        expect((await json(await s.get('/api/settings'))).bot_name).not.toBe('Refused')
      }
    } finally {
      sidecar.respond('config.declares_key', undefined)
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  it('enforces administrator-managed x_search.provider and reports it unavailable on older Agents (TAL-3128)', async () => {
    const before = structuredClone(configs.get(s.state))
    const originalGet = sidecar.responderFor('config.get')
    configs.set(s.state, { ...before, x_search: { model: 'grok-4.5', provider: 'xai' } })
    s.deps.agentConfig.invalidate(s.state)
    try {
      // Administrator-managed pin: GET shows effective value + managed_fields; conflicting write is 409 config_key_managed.
      sidecar.respond('config.declares_key', (params) => ({ declared: params.key === 'x_search.provider' }))
      sidecar.respond('config.get', async (params, emit, opts) => {
        const base = originalGet ? await originalGet(params, emit, opts) : { path: join(params.profile_home, 'config.yaml'), exists: true, config: configs.get(params.profile_home) ?? {} }
        return { ...base, managed: { x_search: { provider: 'xai-oauth' } } }
      })
      const managedBody = await json(await s.get('/api/settings'))
      expect(managedBody.x_search_provider).toBe('xai-oauth')
      expect(managedBody.managed_fields).toMatchObject({ x_search_provider: { managed: true } })
      const managedRefused = await post(s, '/api/settings', { x_search_provider: 'xai', bot_name: 'Refused' })
      expect(managedRefused.status).toBe(409)
      expect(await json(managedRefused)).toMatchObject({ condition: 'config_key_managed' })
      expect(configs.get(s.state)?.x_search).toEqual({ model: 'grok-4.5', provider: 'xai' })
      expect((await json(await s.get('/api/settings'))).bot_name).not.toBe('Refused')
      // Writing the already-pinned effective value does not error or overwrite the user file.
      const managedSame = await post(s, '/api/settings', { x_search_provider: 'xai-oauth' })
      expect(managedSame.status).toBe(200)
      expect(configs.get(s.state)?.x_search).toEqual({ model: 'grok-4.5', provider: 'xai' })

      // Older Agent without x_search.provider in DEFAULT_CONFIG (v0.23.6, v1.0.0) — stays null even if managed.yaml mentions it.
      for (const answer of [
        () => ({ declared: false }),
        () => { throw new SidecarError('sidecar not ready', { condition: 'sidecar_unavailable' }) },
      ]) {
        sidecar.respond('config.declares_key', answer)
        const olderBody = await json(await s.get('/api/settings'))
        expect(olderBody.x_search_provider).toBeNull()
        expect(olderBody.managed_fields).not.toHaveProperty('x_search_provider')
        const unavailable = await post(s, '/api/settings', { x_search_provider: 'xai-oauth', bot_name: 'Refused' })
        expect(unavailable.status).toBe(409)
        expect(await json(unavailable)).toMatchObject({ condition: 'setting_unavailable' })
        expect(configs.get(s.state)?.x_search).toEqual({ model: 'grok-4.5', provider: 'xai' })
        expect((await json(await s.get('/api/settings'))).bot_name).not.toBe('Refused')
      }
    } finally {
      sidecar.respond('config.declares_key', undefined)
      sidecar.respond('config.get', originalGet)
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  describe('Group Chat discussion limits (TAL-1828)', () => {
    const fields = async (): Promise<Json> => {
      const { group_discussion_max_rounds, group_discussion_max_messages, group_discussion_restart_required } = await json(await s.get('/api/settings'))
      return { group_discussion_max_rounds, group_discussion_max_messages, group_discussion_restart_required }
    }
    const withRootConfig = async (config: Json, run: () => Promise<void>): Promise<void> => {
      const before = structuredClone(configs.get(s.state))
      configs.set(s.state, config)
      s.deps.agentConfig.invalidate()
      try { await run() } finally {
        configs.set(s.state, before ?? {})
        s.deps.agentConfig.invalidate()
        await s.deps.settings.save({ group_discussion_restart_baseline: null })
        vi.restoreAllMocks()
      }
    }

    it('round-trips both values in the root config, keeping the section\'s other keys', async () => {
      await withRootConfig({ model: { default: 'kept' }, hosted_rooms: { other: 1, discussion: { note: 'kept' } } }, async () => {
        expect(await fields()).toEqual({ group_discussion_max_rounds: 3, group_discussion_max_messages: 10, group_discussion_restart_required: false })
        const saved = await post(s, '/api/settings', { group_discussion_max_rounds: 5 })
        expect(saved.status).toBe(200)
        expect(await json(saved)).toMatchObject({ group_discussion_max_rounds: 5, group_discussion_max_messages: 10 })
        expect((await post(s, '/api/settings', { group_discussion_max_messages: 25 })).status).toBe(200)
        expect(configs.get(s.state)).toEqual({ model: { default: 'kept' }, hosted_rooms: { other: 1, discussion: { note: 'kept', max_rounds: 5, max_messages: 25 } } })
        expect(await fields()).toMatchObject({ group_discussion_max_rounds: 5, group_discussion_max_messages: 25 })
        expect(await s.deps.settings.readRaw()).not.toHaveProperty('group_discussion_max_rounds')
      })
    })

    it.each([0, -1, 1.5, '5', null, true])('refuses %j before any write', async (value) => {
      await withRootConfig({ hosted_rooms: { discussion: { max_rounds: 4 } } }, async () => {
        for (const key of ['group_discussion_max_rounds', 'group_discussion_max_messages']) {
          const refused = await post(s, '/api/settings', { [key]: value, bot_name: 'Refused' })
          expect(refused.status).toBe(400)
          expect(configs.get(s.state)).toEqual({ hosted_rooms: { discussion: { max_rounds: 4 } } })
          expect((await json(await s.get('/api/settings'))).bot_name).not.toBe('Refused')
        }
      })
    })

    // The Agent's `_discussion_limits` drops the whole section on one bad value, so a saved value next to a typo would never load.
    it.each([
      ['a typo', { discussion: { max_rounds: 'typo', max_messages: 40 } }],
      ['zero', { discussion: { max_rounds: 8, max_messages: 0 } }],
      ['a null value', { discussion: { max_rounds: 8, max_messages: null } }],
      ['a scalar section', { discussion: 'typo' }],
    ])('reads %s as the Agent does, and a save repairs it', async (_name, hosted_rooms) => {
      await withRootConfig({ hosted_rooms }, async () => {
        expect(await fields()).toMatchObject({ group_discussion_max_rounds: 3, group_discussion_max_messages: 10 })
        expect((await post(s, '/api/settings', { group_discussion_max_rounds: 6 })).status).toBe(200)
        expect((configs.get(s.state)?.hosted_rooms as Json).discussion).toEqual({ max_rounds: 6, max_messages: 10 })
      })
    })

    it.each([
      ['an Agent without the key', () => ({ declared: false })],
      ['an Agent that cannot say', () => { throw new SidecarError('sidecar not ready', { condition: 'sidecar_unavailable' }) }],
    ])('reports the fields unavailable and refuses their write on %s', async (_name, answer) => {
      await withRootConfig({}, async () => {
        sidecar.respond('config.declares_key', answer)
        try {
          expect(await fields()).toEqual({ group_discussion_max_rounds: null, group_discussion_max_messages: null, group_discussion_restart_required: null })
          const refused = await post(s, '/api/settings', { group_discussion_max_rounds: 5, bot_name: 'Refused' })
          expect(refused.status).toBe(409)
          expect(await json(refused)).toMatchObject({ condition: 'setting_unavailable' })
          expect(configs.get(s.state)).toEqual({})
          expect((await json(await s.get('/api/settings'))).bot_name).not.toBe('Refused')
        } finally {
          sidecar.respond('config.declares_key', undefined)
        }
      })
    })

    /** Waits for the millisecond clock the save stamps `saved_at` with to pass `mark`, and returns its reading. */
    const clockPast = async (mark: number): Promise<number> => {
      while (Date.now() <= mark) await new Promise<void>((resolve) => { setImmediate(resolve) })
      return Date.now()
    }

    /** A live gateway whose pid record was written before, or after, every save in the test. */
    const gatewayStarted = (when: 'before' | 'after') => {
      const record = join(s.state, 'gateway.pid')
      const at = new Date(when === 'before' ? '2020-01-01T00:00:00Z' : '2100-01-01T00:00:00Z')
      writeFileSync(record, '{}')
      utimesSync(record, at, at)
      return [{ dir: s.state, pid: 10, start_time: 10 }]
    }

    it('requires a restart after a save until a gateway started since replaces the one that loaded the old limits', async () => {
      const live = vi.spyOn(s.deps.gatewayRestarts, 'gateways').mockResolvedValue(gatewayStarted('before'))
      await withRootConfig({}, async () => {
        try {
          expect((await fields()).group_discussion_restart_required).toBe(false)
          const saved = await post(s, '/api/settings', { group_discussion_max_rounds: 7 })
          expect((await json(saved)).group_discussion_restart_required).toBe(true)
          expect((await fields()).group_discussion_restart_required).toBe(true)
          // A second edit keeps measuring from what the running gateway loaded, so returning to it needs no restart.
          expect((await post(s, '/api/settings', { group_discussion_max_messages: 20 })).status).toBe(200)
          expect((await fields()).group_discussion_restart_required).toBe(true)
          await post(s, '/api/settings', { group_discussion_max_rounds: 3, group_discussion_max_messages: 10 })
          expect((await fields()).group_discussion_restart_required).toBe(false)
          // Overlapping saves (fast typing) still measure from what the gateway loaded, whichever lands last.
          await s.deps.settings.save({ group_discussion_restart_baseline: null })
          await Promise.all([post(s, '/api/settings', { group_discussion_max_rounds: 4 }), post(s, '/api/settings', { group_discussion_max_rounds: 6 }), post(s, '/api/settings', { group_discussion_max_rounds: 8 })])
          await post(s, '/api/settings', { group_discussion_max_rounds: 3 })
          expect((await fields()).group_discussion_restart_required).toBe(false)
          await post(s, '/api/settings', { group_discussion_max_rounds: 9 })
          expect((await fields()).group_discussion_restart_required).toBe(true)
          live.mockResolvedValue(gatewayStarted('after'))
          expect((await fields()).group_discussion_restart_required).toBe(false)
          // Saving what the new gateway already loaded changes nothing it would need to reload.
          await post(s, '/api/settings', { group_discussion_max_rounds: 9 })
          expect((await fields()).group_discussion_restart_required).toBe(false)
        } finally { rmSync(join(s.state, 'gateway.pid'), { force: true }) }
      })
    })

    it('stays required with no visible gateway until one starts, since nothing proves it read the save', async () => {
      const live = vi.spyOn(s.deps.gatewayRestarts, 'gateways').mockResolvedValue([])
      await withRootConfig({}, async () => {
        try {
          await post(s, '/api/settings', { group_discussion_max_rounds: 7 })
          expect((await fields()).group_discussion_restart_required).toBe(true)
          live.mockResolvedValue(gatewayStarted('after'))
          expect((await fields()).group_discussion_restart_required).toBe(false)
        } finally { rmSync(join(s.state, 'gateway.pid'), { force: true }) }
      })
    })

    it('stays required when a gateway unseen at the save turns up with a record older than the save', async () => {
      const live = vi.spyOn(s.deps.gatewayRestarts, 'gateways').mockResolvedValue([])
      await withRootConfig({}, async () => {
        try {
          await post(s, '/api/settings', { group_discussion_max_rounds: 7 })
          live.mockResolvedValue(gatewayStarted('before'))
          expect((await fields()).group_discussion_restart_required).toBe(true)
        } finally { rmSync(join(s.state, 'gateway.pid'), { force: true }) }
      })
    })

    it('stays required for a gateway that started while the save was still writing, since it read the old file', async () => {
      vi.spyOn(s.deps.gatewayRestarts, 'gateways').mockResolvedValue([{ dir: s.state, pid: 10, start_time: 10 }])
      const write = sidecar.responderFor('config.set')!
      // The gateway records its start strictly after the save began and strictly before the write returns.
      sidecar.respond('config.set', async (...call) => {
        const at = await clockPast(Date.now())
        const record = join(s.state, 'gateway.pid')
        writeFileSync(record, '{}')
        utimesSync(record, at / 1000, at / 1000)
        await clockPast(at)
        return write(...call)
      })
      await withRootConfig({}, async () => {
        try {
          await post(s, '/api/settings', { group_discussion_max_rounds: 7 })
          expect((await fields()).group_discussion_restart_required).toBe(true)
        } finally {
          sidecar.respond('config.set', write)
          rmSync(join(s.state, 'gateway.pid'), { force: true })
        }
      })
    })

    it('never takes a client\'s restart baseline, and never shows it', async () => {
      await withRootConfig({}, async () => {
        const forged = { limits: { max_rounds: 99, max_messages: 99 }, saved_at: 1 }
        const saved = await json(await post(s, '/api/settings', { group_discussion_restart_baseline: forged }))
        expect(saved).not.toHaveProperty('group_discussion_restart_baseline')
        expect((await s.deps.settings.readRaw()).group_discussion_restart_baseline ?? null).toBeNull()
        expect((await fields()).group_discussion_restart_required).toBe(false)
      })
    })

    it('writes the root config while a named profile is active', async () => {
      mkdirSync(join(s.state, 'profiles', 'gcnamed'), { recursive: true })
      await withRootConfig({}, async () => {
        const cookie = ((await post(s, '/api/profile/switch', { name: 'gcnamed' })).headers.get('set-cookie') ?? '').split(';')[0] ?? ''
        const saved = await post(s, '/api/settings', { group_discussion_max_rounds: 5 }, { cookie })
        expect(saved.status).toBe(200)
        expect(configs.get(s.state)).toEqual({ hosted_rooms: { discussion: { max_rounds: 5, max_messages: 10 } } })
        expect(configs.get(join(s.state, 'profiles', 'gcnamed'))).toBeUndefined()
      })
    })
  })

  it('GET /api/settings carries auth state, max_tokens, and version badges without the password hash', async () => {
    const res = await s.get('/api/settings')
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body).not.toHaveProperty('password_hash')
    expect(body.auth_enabled).toBe(false)
    expect(body.password_auth_enabled).toBe(false)
    expect(body.password_env_var).toBe(false)
    expect(body.passkeys_enabled).toBe(false)
    expect(body.webui_version).toBe('web-v0.0.0-test')
    expect(typeof body.agent_version).toBe('string')
    expect(body.max_tokens).toBeNull()
    expect(body.max_tokens_effective).toBeNull()
    expect(body.persisted_speech_keys).toEqual([])
    expect(body.default_model).toBe('claude-sonnet-4-6')
    expect(body.default_model_provider).toBe('anthropic')
  })

  it('ships the max_tokens a turn uses and where it comes from (TAL-2160)', async () => {
    const { max_tokens: root, ...base } = structuredClone(configs.get(s.state)) ?? {}
    const read = async (config: Json): Promise<unknown[]> => {
      configs.set(s.state, { ...base, ...config })
      s.deps.agentConfig.invalidate(s.state)
      const body = await json(await s.get('/api/settings'))
      return [body.max_tokens, body.max_tokens_effective, body.max_tokens_source]
    }
    const agent = (maxTokens: number): Json => ({ agent: { ...dictOf(base.agent), max_tokens: maxTokens } })
    try {
      expect(await read({ max_tokens: 2048, ...agent(1024) })).toEqual([2048, 2048, 'profile'])
      expect(await read(agent(1024))).toEqual([null, 1024, 'agent'])
      expect(await read({})).toEqual([null, null, 'none'])
    } finally {
      configs.set(s.state, { ...base, ...(root === undefined ? {} : { max_tokens: root }) })
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  it('says whether title refresh and the insights sync can run, and the pinned limit\'s maximum (TAL-2160)', async () => {
    const before = structuredClone(configs.get(s.state)) ?? {}
    const read = async (config: Json): Promise<Json> => {
      configs.set(s.state, { ...before, ...config })
      s.deps.agentConfig.invalidate(s.state)
      return json(await s.get('/api/settings'))
    }
    try {
      expect(await read({})).toMatchObject({ auto_title_refresh_available: true, sync_to_insights_available: true, pinned_sessions_limit_max: 99 })
      expect((await read({ auxiliary: { title_generation: { enabled: false } } })).auto_title_refresh_available).toBe(false)
      const noSidecar = vi.spyOn(s.deps, 'sidecar').mockReturnValue(null)
      try { expect((await read({})).sync_to_insights_available).toBe(false) } finally { noSidecar.mockRestore() }
      // The server owns the range: a save outside it keeps the stored value, for every client.
      expect((await json(await post(s, '/api/settings', { pinned_sessions_limit: 42 }))).pinned_sessions_limit).toBe(42)
      expect((await json(await post(s, '/api/settings', { pinned_sessions_limit: 100 }))).pinned_sessions_limit).toBe(42)
      expect((await json(await post(s, '/api/settings', { pinned_sessions_limit: 0 }))).pinned_sessions_limit).toBe(42)
      expect((await json(await post(s, '/api/settings', { pinned_sessions_limit: 99 }))).pinned_sessions_limit).toBe(99)
    } finally {
      configs.set(s.state, before)
      s.deps.agentConfig.invalidate(s.state)
      await post(s, '/api/settings', { pinned_sessions_limit: 3 })
    }
  })

  it('POST /api/settings persists allowed keys, writes max_tokens to config.yaml, and clears it on blank', async () => {
    let res = await post(s, '/api/settings', { bot_name: '  ', send_key: 'ctrl+enter', max_tokens: '4096', not_a_setting: true })
    expect(res.status).toBe(200)
    let body = await json(res)
    expect(body.bot_name).toBe('Hermes')
    expect(body.send_key).toBe('ctrl+enter')
    expect(body.max_tokens).toBe(4096)
    expect(body.max_tokens_effective).toBe(4096)
    expect(body.logged_in).toBe(false)
    expect(body.auth_just_enabled).toBe(false)
    expect(configs.get(s.state)?.max_tokens).toBe(4096)
    expect(body).not.toHaveProperty('not_a_setting')
    res = await post(s, '/api/settings', { max_tokens: '' })
    body = await json(res)
    expect(body.max_tokens).toBeNull()
    expect(configs.get(s.state)).not.toHaveProperty('max_tokens')
  })

  it('managed YAML refusals preserve confirmed settings and auxiliary values with a non-auth conflict', async () => {
    const before = structuredClone(configs.get(s.state))
    const settingsBefore = await json(await s.get('/api/settings'))
    const auxBefore = await json(await s.get('/api/model/auxiliary'))
    const original = sidecar.responderFor('config.set')
    const message = 'config.yaml is package-managed. Update the declarative configuration instead.'
    sidecar.respond('config.set', () => { throw new SidecarError(message, { condition: 'config_write_refused' }) })
    try {
      for (const [path, input] of [
        ['/api/settings', { max_tokens: 1234 }],
        ['/api/settings', { compression_prepare_ahead: true }],
        ['/api/settings', { x_search_provider: 'xai-oauth' }],
        ['/api/model/set', { scope: 'auxiliary', task: 'compression', provider: 'anthropic', model: 'claude-opus-4-7' }],
        ['/api/model/set', { scope: 'auxiliary', task: 'delegation', provider: 'anthropic', model: 'claude-opus-4-7' }],
        // TAL-2304: the sidecar refuses an entered key's .env name with this condition too, before either file changes.
        ['/api/model/set', { scope: 'main', provider: 'custom', model: 'synthetic-model', advanced: { base_url: 'https://models.invalid/v1', api_key: 'synthetic-entered-key' } }],
        ['/api/model/set', { scope: 'auxiliary', task: 'compression', provider: 'custom', model: 'synthetic-model', advanced: { base_url: 'https://models.invalid/v1', api_key: 'synthetic-entered-key' } }],
      ] as const) {
        const res = await post(s, path, input)
        expect(res.status).toBe(409)
        expect(await json(res)).toMatchObject({ error: message, condition: 'config_write_refused' })
        expect(res.headers.get('set-cookie')).toBeNull()
        expect(configs.get(s.state)).toEqual(before)
        expect((await json(await s.get('/api/settings'))).max_tokens).toEqual(settingsBefore.max_tokens)
        expect(await json(await s.get('/api/model/auxiliary'))).toEqual(auxBefore)
      }
    } finally {
      if (original) sidecar.respond('config.set', original)
    }
  })

  it.each([
    ['preferences', { bot_name: 'Changed name', send_key: 'ctrl+enter' }],
    ['password setup', { _set_password: 'synthetic new password' }],
    ['credential clearing', { _clear_password: true }],
  ] as const)('managed YAML conflicts preserve the whole mixed patch: %s', async (_name, patch) => {
    const managed = new FakeSidecar()
    const isolated = await bootTestServer({ sidecar: managed })
    try {
      const store = fakeConfigStore(managed)
      writeFileSync(join(isolated.state, 'config.yaml'), '# seed\n')
      store.set(isolated.state, { max_tokens: 512 })
      const before = await isolated.deps.settings.readRaw()
      const clearPasskeys = vi.spyOn(isolated.deps, 'clearPasskeys')
      managed.respond('config.set', () => { throw new SidecarError('config.yaml is package-managed. Update the declarative configuration instead.', { condition: 'config_write_refused' }) })
      const res = await post(isolated, '/api/settings', { max_tokens: 1234, ...patch })
      expect(res.status).toBe(409)
      expect(await isolated.deps.settings.readRaw()).toEqual(before)
      expect(clearPasskeys).not.toHaveBeenCalled()
      expect(await isolated.deps.auth.isAuthEnabled()).toBe(false)
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(store.get(isolated.state)).toEqual({ max_tokens: 512 })
    } finally {
      await isolated.close()
    }
  })

  it('POST /api/settings/link-check answers the saved link preferences per clicked URL (TAL-279)', async () => {
    const check = async (url: string) => (await json(await post(s, '/api/settings/link-check', { url }))).opens_directly
    expect(await json(await post(s, '/api/settings/link-check', { url: 'https://Docs.Example.com:8443/guide' }))).toEqual({ opens_directly: false, host: 'docs.example.com' })
    expect(await check('https://docs.example.com/guide')).toBe(false)
    await post(s, '/api/settings', { trusted_link_hosts: ['Docs.Example.com'] })
    expect(await check('https://DOCS.example.com:8443/guide')).toBe(true)
    expect(await check('https://docs.example.com.evil.test/')).toBe(false)
    expect(await check('javascript:alert(1)')).toBe(false)
    await post(s, '/api/settings', { confirm_external_links: false, trusted_link_hosts: [] })
    expect(await check('https://anything.test/')).toBe(true)
    expect(await check('/relative')).toBe(false)
    await post(s, '/api/settings', { confirm_external_links: true })
    expect(await check('https://anything.test/')).toBe(false)
  })

  it('TAL-2143: load and save answer the count of normalized trusted link hosts', async () => {
    try {
      const saved = await json(await post(s, '/api/settings', { trusted_link_hosts: [' Docs.Example.com ', 'docs.example.com', 'b.example', 'not a host'] }))
      expect(saved).toMatchObject({ trusted_link_hosts: ['docs.example.com', 'b.example'], trusted_link_hosts_count: 2 })
      expect((await json(await s.get('/api/settings'))).trusted_link_hosts_count).toBe(2)
    } finally {
      await post(s, '/api/settings', { trusted_link_hosts: [] })
    }
    expect((await json(await s.get('/api/settings'))).trusted_link_hosts_count).toBe(0)
  })

  it('TAL-2143: load and save answer the password row\'s status: the no-password level, then ok once a password is set', async () => {
    const fresh = await bootTestServer({ sidecar: new FakeSidecar() })
    try {
      expect((await json(await fresh.get('/api/settings'))).password_state).toBe('error')
      expect((await json(await post(fresh, '/api/settings', { auth_disabled_acknowledged: true }))).password_state).toBe('warning')
      expect((await json(await fresh.get('/api/settings'))).password_state).toBe('warning')
      expect((await json(await post(fresh, '/api/settings', { _set_password: 'correct horse battery' }))).password_state).toBe('ok')
    } finally {
      await fresh.close()
    }
  })

  it('first password setup from loopback enables auth and logs the caller in with a session cookie', async () => {
    const res = await post(s, '/api/settings', { _set_password: 'correct horse battery' })
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.auth_enabled).toBe(true)
    expect(body.password_auth_enabled).toBe(true)
    expect(body.auth_just_enabled).toBe(true)
    expect(body.logged_in).toBe(true)
    const cookie = res.headers.get('set-cookie') ?? ''
    expect(cookie).toContain('hermes_session=')
    const sessionCookie = cookie.split(';')[0] ?? ''
    // Changing it again needs the current password; wrong → 403, right → 200.
    let again = await post(s, '/api/settings', { _set_password: 'new one here', _current_password: 'nope' }, { cookie: sessionCookie, 'x-hermes-csrf-token': await csrfFor(s, sessionCookie) })
    expect(again.status).toBe(403)
    expect((await json(again)).error).toBe('Current password is incorrect.')
    again = await post(s, '/api/settings', { _clear_password: true, _current_password: 'correct horse battery' }, { cookie: sessionCookie, 'x-hermes-csrf-token': await csrfFor(s, sessionCookie) })
    expect(again.status).toBe(200)
    expect((await json(again)).password_auth_enabled).toBe(false)
  })

  it('TAL-2209: setting, changing, and clearing the password sign out every other session and keep the caller\'s', async () => {
    const fresh = await bootTestServer({ sidecar: new FakeSidecar() })
    try {
      const auth = fresh.deps.auth
      let other = auth.createSession({ authType: 'password' })
      const first = await post(fresh, '/api/settings', { _set_password: 'correct horse battery' })
      const caller = (first.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      expect(auth.verifySession(other)).toBe(false)
      for (const change of [{ _set_password: 'new one here', _current_password: 'correct horse battery' }, { _clear_password: true, _current_password: 'new one here' }]) {
        other = auth.createSession({ authType: 'password' })
        const res = await post(fresh, '/api/settings', change, { cookie: caller, 'x-hermes-csrf-token': await csrfFor(fresh, caller) })
        expect(res.status).toBe(200)
        expect(auth.verifySession(other)).toBe(false)
        expect(auth.verifySession(caller.split('=')[1])).toBe(true)
      }
    } finally {
      await fresh.close()
    }
  })

  it('previews task-specific auxiliary reasoning without writing configuration', async () => {
    const fake = new FakeSidecar()
    const server = await bootTestServer({ sidecar: fake })
    const store = fakeConfigStore(fake)
    const before = { model: { default: 'claude-main', provider: 'anthropic', api_key: 'synthetic-preview-secret' }, agent: { reasoning_effort: 'high' }, auxiliary: {
      vision: { provider: 'custom', model: 'old-pin', base_url: 'https://old.test', reasoning_effort: 'high' },
      compression: { provider: 'openrouter', model: 'small' },
      plugin_task: { provider: 'custom', model: 'old-pin', base_url: 'https://old.test' },
    } }
    writeFileSync(join(server.state, 'config.yaml'), '# synthetic preview state\n')
    store.set(server.state, structuredClone(before))
    const slot = (key: string, takes: boolean | null, inherit: string | null = null) => ({ key, label: key, description: key,
      inherit_from: inherit, reasoning_effort: 'low', effective: { provider: 'custom', model: 'old-pin', base_url: 'https://old.test' }, takes_reasoning: takes })
    fake.respond('aux.tasks', () => ({ tasks: [slot('vision', true), slot('compression', true), slot('plugin_task', true, 'compression'), slot('ignored', false), slot('unknown', null), slot('delegation', true)], reserved: [] }))
    fake.respond('models.reasoning_efforts', (params) => ({ efforts: params.model === 'small' ? (params.provider === 'openrouter' ? ['low', 'high'] : ['high']) : [], supports_reasoning: params.model === 'small' }))
    const writes = fake.calls.filter((c) => c.method === 'config.set').length
    try {
      const read = async (task: string, model = '@openrouter:small', provider = 'openrouter') => {
        const query = new URLSearchParams({ auxiliary_task: task, model, provider })
        const response = await server.get(`/api/reasoning?${query.toString()}`)
        expect(response.status).toBe(200)
        const body = await json(response)
        expect(JSON.stringify(body)).not.toContain('synthetic-preview-secret')
        return dictOf(body.auxiliary_reasoning)
      }
      expect(await read('vision')).toMatchObject({ saved: 'high', inherited: false, default_source: 'provider', options: ['low', 'high', 'none'], unavailable: null })
      expect(await read('ignored')).toMatchObject({ options: [], unavailable: 'slot' })
      expect(await read('unknown')).toMatchObject({ options: [], unavailable: 'agent' })
      expect(await read('vision', 'plain')).toMatchObject({ options: [], unavailable: 'model' })
      expect(await read('vision', 'small', 'anthropic')).toMatchObject({ options: ['high', 'none'] })
      expect(await read('plugin_task', '', 'auto')).toMatchObject({ options: ['low', 'high', 'none'], unavailable: null })
      expect((await server.get('/api/reasoning?auxiliary_task=missing&model=small')).status).toBe(400)
      expect((await server.get('/api/reasoning?auxiliary_task=__reset__&model=small')).status).toBe(400)
      expect((await server.get('/api/reasoning?auxiliary_task=vision&session_id=other')).status).toBe(400)
      expect((await server.get('/api/reasoning?auxiliary_task=vision&model=%40openrouter%3Asmall&provider=anthropic')).status).toBe(400)
      const delegation = loadSidecarFixtures().get('aux.delegation')![0]!.result as SidecarResult<'aux.delegation'>
      fake.respond('aux.delegation', () => ({ ...delegation, fixed_model_active: false }))
      expect(await read('delegation')).toMatchObject({ options: [], unavailable: 'slot', default_source: 'parent' })
      expect(store.get(server.state)).toEqual(before)
      expect(fake.calls.filter((c) => c.method === 'config.set')).toHaveLength(writes)
      const persisted = await post(server, '/api/model/set', { scope: 'auxiliary', task: 'vision', provider: 'openrouter', model: '@openrouter:small', reasoning_effort: 'none' })
      expect(persisted.status).toBe(200)
      expect(dictOf(store.get(server.state)?.auxiliary).vision).toEqual({ provider: 'openrouter', model: 'small', reasoning_effort: 'none' })
      expect(tasksFrom(await json(persisted)).vision!.reasoning.saved).toBe('none')
    } finally { await server.close() }
  })

  it('GET/POST /api/reasoning reads and writes config.yaml keys and coerces the stored effort', async () => {
    let res = await s.get('/api/reasoning')
    expect(res.status).toBe(200)
    let body = await json(res)
    expect(body.supports_session_scope).toBe(true)
    expect(body).toEqual({ show_reasoning: false, reasoning_effort: 'high', supported_efforts: ['low', 'medium', 'high'], effort_options: ['low', 'medium', 'high'], supports_reasoning_effort: true, supports_thinking_toggle: true, supports_session_scope: true })
    res = await post(s, '/api/reasoning', { effort: 'xhigh' })
    body = await json(res)
    expect(body.reasoning_effort).toBe('high')
    expect(configs.get(s.state)?.agent).toMatchObject({ reasoning_effort: 'xhigh' })
    res = await post(s, '/api/reasoning', { display: 'show' })
    expect((await json(res)).show_reasoning).toBe(true)
    res = await post(s, '/api/reasoning', { effort: 'bogus' })
    expect(res.status).toBe(400)
    res = await post(s, '/api/reasoning', {})
    expect(res.status).toBe(400)
    res = await post(s, '/api/reasoning', { effort: '' })
    expect((await json(res)).reasoning_effort).toBe('')
    expect(configs.get(s.state)?.agent).not.toHaveProperty('reasoning_effort')
    res = await s.get('/api/reasoning?model=gpt-4o&provider=openai')
    body = await json(res)
    expect(body.supported_efforts).toEqual([])
    expect(body.supports_thinking_toggle).toBe(false)
  })

  it('offers a saved effort the model does not list after its own levels, and nothing more otherwise (TAL-2529)', async () => {
    sidecar.respond('models.reasoning_efforts', () => ({ efforts: ['low', 'high'], supports_reasoning: true }))
    const options = async (effort: string) => {
      expect((await post(s, '/api/reasoning', { effort })).status).toBe(200)
      return json(await s.get('/api/reasoning'))
    }
    expect(await options('none')).toMatchObject({ reasoning_effort: 'none', supported_efforts: ['low', 'high'], effort_options: ['low', 'high', 'none'] })
    expect(await options('low')).toMatchObject({ reasoning_effort: 'low', effort_options: ['low', 'high'] })
    expect(await options('')).toMatchObject({ reasoning_effort: '', effort_options: ['low', 'high'] })
  })

  it('reads the levels of a catalog id an unsaved chat picked, split into its model and provider (TAL-2078)', async () => {
    const levels: { model: string; provider: string }[] = []
    sidecar.respond('models.reasoning_efforts', (params) => { levels.push({ model: params.model, provider: params.provider }); return { efforts: params.model.startsWith('claude') ? ['low', 'high'] : [], supports_reasoning: true } })
    const body = await json(await s.get('/api/reasoning?model=%40openrouter%3Aclaude-opus-4-7'))
    expect(body.supported_efforts).toEqual(['low', 'high'])
    expect(levels.at(-1)).toEqual({ model: 'claude-opus-4-7', provider: 'openrouter' })
  })

  it('keeps direct-chat effort and reset on the chat and refuses stale or empty targets without config writes', async () => {
    const created = await json(await post(s, '/api/session/new', {}))
    const sid = String((created.session as Json).session_id)
    const profileDefault = JSON.stringify(configs.get(s.state)?.agent)
    for (const effort of ['low', '']) {
      const res = await post(s, '/api/reasoning', { session_id: sid, effort })
      expect(res.status).toBe(200)
      expect((await json(res)).reasoning_effort).toBe(effort)
      // TAL-1647: the chat keeps its own choice; the profile default is untouched.
      expect(JSON.stringify(configs.get(s.state)?.agent)).toBe(profileDefault)
      expect((await s.deps.sessionStore.get(sid)).reasoning_effort).toBe(effort)
    }
    for (const [session_id, status] of [['missing-chat', 404], ['', 400], ['   ', 400]] as const) {
      const before = readFileSync(join(s.state, 'config.yaml'), 'utf8')
      const start = sidecar.calls.length
      expect((await post(s, '/api/reasoning', { session_id, effort: 'high' })).status).toBe(status)
      expect(readFileSync(join(s.state, 'config.yaml'), 'utf8')).toBe(before)
      expect(sidecar.calls.slice(start).filter((c) => c.method === 'config.set')).toEqual([])
    }
  })

  it('the reasoning display toggle writes only the webui platform key and reads a global value as before', async () => {
    const seeded = configs.get(s.state) ?? {}
    try {
      // TAL-895: a global display.show_reasoning overrides every gateway platform; sidecar/tests/test_display_config.py
      // proves the Agent resolver keeps telegram off and webui on for exactly this display section.
      configs.set(s.state, { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' } })
      s.deps.agentConfig.invalidate()
      expect((await json(await post(s, '/api/reasoning', { display: 'show' }))).show_reasoning).toBe(true)
      expect(configs.get(s.state)?.display).toEqual({ platforms: { webui: { show_reasoning: true } } })
      expect((await json(await post(s, '/api/reasoning', { display: 'hide' }))).show_reasoning).toBe(false)
      expect(configs.get(s.state)?.display).toEqual({ platforms: { webui: { show_reasoning: false } } })
      // An existing global value still reads, and survives the Web toggle untouched.
      configs.set(s.state, { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' }, display: { show_reasoning: false, platforms: { telegram: { show_reasoning: true } } } })
      s.deps.agentConfig.invalidate()
      expect((await json(await s.get('/api/reasoning'))).show_reasoning).toBe(false)
      expect((await json(await post(s, '/api/reasoning', { display: 'show' }))).show_reasoning).toBe(true)
      expect(configs.get(s.state)?.display).toEqual({ show_reasoning: false, platforms: { telegram: { show_reasoning: true }, webui: { show_reasoning: true } } })
    } finally {
      configs.set(s.state, seeded)
      s.deps.agentConfig.invalidate()
    }
  })

  it('TAL-901: personalities are the Agent catalog: built-ins and the top-level block, by case-folded name', async () => {
    const saved = configs.get(s.state) ?? {}
    // The recorded `personalities.list` fixture is the pinned Agent's answer for this block.
    configs.set(s.state, { ...saved, personalities: { Reviewer: 'You review code tersely.' } })
    s.deps.agentConfig.invalidate()
    try {
      const rows = (await json(await s.get('/api/personalities'))).personalities as Json[]
      expect(rows).toHaveLength(15)
      expect(rows).toContainEqual({ name: 'reviewer', description: 'You review code tersely.' })
      expect(sidecar.calls.findLast((c) => c.method === 'personalities.list')?.params).toEqual({ config: configs.get(s.state) })
      const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
      expect(await json(await post(s, '/api/personality/set', { session_id: sid, name: 'Reviewer' }))).toEqual({ ok: true, personality: 'reviewer', prompt: 'You review code tersely.' })
      expect(await json(await post(s, '/api/personality/set', { session_id: sid, name: 'concise' }))).toEqual({ ok: true, personality: 'concise', prompt: 'You are a concise assistant. Keep responses brief and to the point.' })
    } finally {
      configs.set(s.state, saved)
      s.deps.agentConfig.invalidate()
    }
  })

  it('TAL-2500: /personality autocomplete names are the clear keyword, then trimmed, non-blank, unique names in the Agent order', async () => {
    const row = (name: string) => ({ name, description: '', prompt: '' })
    sidecar.respond('personalities.list', () => ({ personalities: [row('  mentor '), row('none'), row('critic'), row('   '), row('mentor')] }))
    try {
      expect((await json(await s.get('/api/personalities'))).autocomplete_names).toEqual(['none', 'mentor', 'critic'])
    } finally {
      sidecar.respond('personalities.list', undefined)
    }
  })

  it('TAL-2975: without an Agent listing, personalities refuse rather than read config.yaml', async () => {
    sidecar.respond('personalities.list', () => { throw new SidecarError('Agent unavailable', { condition: 'sidecar_unavailable' }) })
    try {
      const res = await s.get('/api/personalities')
      expect(res.status).toBe(503)
      const body = JSON.stringify(await json(res))
      expect(body).toContain('Personalities are unavailable: Agent unavailable')
      expect(body).not.toContain('pirate')
    } finally {
      sidecar.respond('personalities.list', undefined)
    }
  })

  it('personality/set resolves the Agent listing\'s prompt onto the session', async () => {
    sidecar.respond('personalities.list', () => ({ personalities: [{ name: 'pirate', description: 'Talk like a pirate', prompt: 'Talk like a pirate' }, { name: 'calm', description: 'Calm helper', prompt: 'Be calm\nTone: gentle' }] }))
    let res: Response
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    res = await post(s, '/api/personality/set', { session_id: sid, name: 'calm' })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, personality: 'calm', prompt: 'Be calm\nTone: gentle' })
    res = await post(s, '/api/personality/set', { session_id: sid, name: 'missing' })
    expect(res.status).toBe(404)
    res = await post(s, '/api/personality/set', { session_id: sid, name: '' })
    expect(await json(res)).toEqual({ ok: true, personality: null, prompt: '' })
    // TAL-612: `/personality none` (or `default`/`clear`) clears it, since `/personality` alone now only lists.
    for (const name of ['none', 'Default', 'clear']) {
      await post(s, '/api/personality/set', { session_id: sid, name: 'calm' })
      res = await post(s, '/api/personality/set', { session_id: sid, name })
      expect(await json(res)).toEqual({ ok: true, personality: null, prompt: '' })
    }
    res = await post(s, '/api/personality/set', { session_id: 'nope', name: 'calm' })
    expect(res.status).toBe(404)
    sidecar.respond('personalities.list', undefined)
  })

  it('GET /api/models composes the catalog: active provider first, live ids for keyed providers, prefixes for others', async () => {
    writeEnvFile(join(s.state, '.env'), { ANTHROPIC_API_KEY: 'sk-ant-test-1234', OPENROUTER_API_KEY: 'sk-or-test-1234' })
    const res = await s.get('/api/models')
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.active_provider).toBe('anthropic')
    expect(body.default_model).toBe('claude-sonnet-4-6')
    const groups = body.groups as { provider: string; provider_id: string; models: { id: string; label: string }[] }[]
    expect(groups[0]?.provider_id).toBe('anthropic')
    expect(groups[0]?.models.map((m) => m.id)).toEqual(['claude-opus-4-7', 'claude-sonnet-4-6'])
    const openrouter = groups.find((g) => g.provider_id === 'openrouter')
    expect(openrouter).toBeDefined()
    expect(openrouter?.models.every((m) => m.id.startsWith('@openrouter:') || m.id.includes('/'))).toBe(true)
    expect(body.configured_model_badges).toMatchObject({ 'claude-sonnet-4-6': { role: 'main', label: 'Main', provider: 'anthropic' } })
    const bad = await s.get('/api/models?freshness=nope')
    expect(bad.status).toBe(400)
  })

  it('POST /api/models/refresh evicts the live cache and re-asks the sidecar', async () => {
    const before = sidecar.calls.filter((c) => c.method === 'providers.model_ids').length
    const res = await post(s, '/api/models/refresh', { provider: 'anthropic' })
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.ok).toBe(true)
    expect(body.provider).toBe('anthropic')
    expect(sidecar.calls.filter((c) => c.method === 'providers.model_ids').length).toBeGreaterThan(before)
    // TAL-570: a refresh reaches past the Agent's own catalog cache.
    expect(sidecar.calls.slice(before).some((c) => c.method === 'providers.model_ids' && (c.params as Json).provider === 'anthropic' && (c.params as Json).force_refresh === true)).toBe(true)
  })

  it('GET /api/providers reports key presence and sources; POST writes and removes keys in .env', async () => {
    let res = await s.get('/api/providers')
    expect(res.status).toBe(200)
    let body = await json(res)
    const providers = body.providers as { id: string; has_key: boolean; key_source: string; configurable: boolean; is_oauth: boolean; models_total: number }[]
    const anthropic = providers.find((p) => p.id === 'anthropic')
    expect(anthropic).toMatchObject({ has_key: true, key_source: 'env_file', configurable: true, is_oauth: false, removable: true })
    expect(providers.find((p) => p.id === 'openai')).toMatchObject({ has_key: false, key_source: 'none', removable: false })
    expect(providers.find((p) => p.id === 'openai-codex')).toMatchObject({ is_oauth: true, configurable: false, has_key: false, auth_error: 'not logged in', removable: false })
    expect(body.active_provider).toBe('anthropic')
    res = await post(s, '/api/providers', { provider: 'deepseek', api_key: 'sk-deepseek-12345' })
    expect(await json(res)).toEqual({ ok: true, provider: 'deepseek', display_name: 'DeepSeek', action: 'updated' })
    expect(loadEnvFile(join(s.state, '.env')).DEEPSEEK_API_KEY).toBe('sk-deepseek-12345')
    expect(statSync(join(s.state, '.env')).mode & 0o777).toBe(0o600)
    res = await post(s, '/api/providers', { provider: 'deepseek', api_key: 'short' })
    expect(res.status).toBe(400)
    res = await post(s, '/api/providers', { provider: 'openai-codex', api_key: 'sk-whatever-1234' })
    expect(res.status).toBe(400)
    res = await post(s, '/api/providers/delete', { provider: 'deepseek' })
    expect((await json(res)).action).toBe('removed')
    expect(loadEnvFile(join(s.state, '.env'))).not.toHaveProperty('DEEPSEEK_API_KEY')
    res = await s.get('/api/providers')
    body = await json(res)
    expect((body.providers as { id: string; has_key: boolean }[]).find((p) => p.id === 'deepseek')?.has_key).toBe(false)
  })

  it('GET /api/providers filters rows by name and groups configured rows before available ones (TAL-2127)', async () => {
    // The keys the models test above leaves in place; OpenRouter is the one configured `open` row.
    writeEnvFile(join(s.state, '.env'), { ANTHROPIC_API_KEY: 'sk-ant-test-1234', OPENROUTER_API_KEY: 'sk-or-test-1234' })
    s.deps.catalog.invalidate()
    const all = await json(await s.get('/api/providers'))
    const res = await s.get('/api/providers?q=OPEN')
    expect(res.status).toBe(200)
    const body = await json(res)
    const available = ['openai', 'openai-api', 'openai-codex', 'opencode-go', 'opencode-zen']
    expect((body.providers as { id: string }[]).map((p) => p.id)).toEqual(['openrouter', ...available])
    expect(body.groups).toEqual([{ id: 'configured', provider_ids: ['openrouter'] }, { id: 'available', provider_ids: available }])
    expect((all.groups as { provider_ids: string[] }[]).flatMap((g) => g.provider_ids)).toHaveLength((all.providers as unknown[]).length)
  })

  it('providerListing matches the id when a row has no display name and groups a keyed but unconfigured row as available (TAL-2127)', () => {
    const payload = { active_provider: 'zai', providers: [
      { id: 'openai', display_name: 'OpenAI', has_key: false, configured: false },
      { id: 'zai', display_name: 'Z.AI', has_key: true, configured: true },
      { id: 'openrouter', display_name: 'OpenRouter', has_key: true, configured: false },
      { id: 'my-openllm', has_key: true, configured: true },
      { id: 'anthropic', display_name: 'Anthropic', has_key: true, configured: true },
    ] }
    expect(providerListing(payload)).toMatchObject({ active_provider: 'zai', groups: [{ id: 'configured', provider_ids: ['zai', 'my-openllm', 'anthropic'] }, { id: 'available', provider_ids: ['openai', 'openrouter'] }] })
    expect(providerListing(payload, '  ').providers).toHaveLength(5)
    const open = providerListing(payload, 'Open')
    expect(open.providers.map((p) => p.id)).toEqual(['openai', 'openrouter', 'my-openllm'])
    expect(open.groups).toEqual([{ id: 'configured', provider_ids: ['my-openllm'] }, { id: 'available', provider_ids: ['openai', 'openrouter'] }])
    expect(providerListing(payload, 'z.a').groups).toEqual([{ id: 'configured', provider_ids: ['zai'] }])
    expect(providerListing(payload, 'zzz')).toMatchObject({ providers: [], groups: [] })
  })

  it('providerListing names how each provider is set up, first match winning (TAL-2136)', () => {
    const rows: Record<string, unknown>[] = [
      { id: 'plugin-llm', install_hint: 'llm-plugin', is_self_hosted: true, device_login: true },
      { id: 'lmstudio', is_self_hosted: true, device_login: true },
      { id: 'copilot', device_login: true, configurable: true },
      { id: 'nous', is_oauth: true },
      { id: 'deepseek' },
      { id: 'openai-codex', is_oauth: true },
      { id: 'bedrock', configurable: false },
    ]
    expect(providerListing({ providers: rows }).providers.map((p): unknown[] => [p.id, p.setup])).toEqual([
      ['plugin-llm', 'plugin'], ['lmstudio', 'self_hosted'], ['copilot', 'oauth'], ['nous', 'oauth'], ['deepseek', 'key'], ['openai-codex', 'cli'], ['bedrock', 'cli'],
    ])
  })

  it('POST /api/providers refuses a key the Agent writer would rewrite and leaves no runtime copy (TAL-797)', async () => {
    const res = await post(s, '/api/providers', { provider: 'deepseek', api_key: 'sk-caf\u00e9-12345' })
    expect(res.status).toBe(400)
    expect(loadEnvFile(join(s.state, '.env'))).not.toHaveProperty('DEEPSEEK_API_KEY')
    expect(s.deps.config.env.DEEPSEEK_API_KEY).toBeUndefined()
    // The sidecar was given the key before the write and has been told to drop it again.
    const runtime = sidecar.calls.filter((c) => c.method === 'runtime.env').slice(-2).map((c) => c.params)
    expect(runtime).toEqual([{ set: { DEEPSEEK_API_KEY: 'sk-caf\u00e9-12345' } }, { unset: ['DEEPSEEK_API_KEY'] }])
  })

  describe('a credential copied from the default profile .env at startup', () => {
    const profileRow = (name: string, path: string): Json => ({ name, path, is_default: name === 'default', gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 })
    const envFile = (): string => join(s.state, '.env')
    let dotenvBefore: string | null = null
    // Simulates `loadStartupEnv`: the default profile's .env put OPENAI_API_KEY into the process environment.
    beforeEach(() => {
      const env = s.deps.config.env
      dotenvBefore = existsSync(envFile()) ? readFileSync(envFile(), 'utf8') : null
      env.OPENAI_API_KEY = 'sk-from-home-dotenv-1234'
      env.TALARIA_WEB_HOME_DOTENV_KEYS = 'OPENAI_API_KEY'
      writeEnvFile(envFile(), { OPENAI_API_KEY: 'sk-from-home-dotenv-1234' })
      mkdirSync(join(s.state, 'profiles', 'nokey'), { recursive: true })
      sidecar.respond('profiles.list', () => ({ profiles: [profileRow('default', s.state), profileRow('nokey', join(s.state, 'profiles', 'nokey'))] as never }))
      s.deps.profiles.invalidate()
      s.deps.catalog.invalidate()
    })
    afterEach(() => {
      const env = s.deps.config.env
      for (const key of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'TALARIA_WEB_HOME_DOTENV_KEYS']) Reflect.deleteProperty(env, key)
      chmodSync(s.state, 0o700)
      if (dotenvBefore === null) rmSync(envFile(), { force: true })
      else writeFileSync(envFile(), dotenvBefore, { mode: 0o600 })
      sidecar.status = 'ready'
      sidecar.respond('runtime.env', () => ({ ok: true as const }))
      sidecar.respond('profiles.list', () => ({ profiles: [profileRow('default', s.state)] as never }))
      s.deps.profiles.invalidate()
      s.deps.catalog.invalidate()
    })
    const rows = async (cookie?: string): Promise<{ id: string; has_key: boolean; key_source: string }[]> => ((await json(await s.get('/api/providers', cookie ? { headers: { cookie } } : {}))).providers as { id: string; has_key: boolean; key_source: string }[])
    const nokeyCookie = async (): Promise<string> => ((await post(s, '/api/profile/switch', { name: 'nokey' })).headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const runtimeEnvSince = (from: number): unknown[] => sidecar.calls.slice(from).filter((c) => c.method === 'runtime.env').map((c) => c.params)

    // TAL-641: the delete retires a startup copy of the .env key with the file entry, so the key is removable.
    it('counts for the default profile, removable', async () => {
      expect((await rows()).find((p) => p.id === 'openai')).toMatchObject({ has_key: true, removable: true })
    })

    it('never counts for a named profile', async () => {
      expect((await rows(await nokeyCookie())).find((p) => p.id === 'openai')).toMatchObject({ has_key: false, key_source: 'none' })
    })

    // TAL-641: a process-environment key is not in .env, so the server offers no Remove for it.
    it('a key the process environment supplied applies to a named profile too, with no Remove', async () => {
      s.deps.config.env.DEEPSEEK_API_KEY = 'sk-deepseek-process-1234'
      expect((await rows(await nokeyCookie())).find((p) => p.id === 'deepseek')).toMatchObject({ has_key: true, key_source: 'env_var', removable: false })
    })

    it('a delete leaves a key the process environment supplied', async () => {
      s.deps.config.env.DEEPSEEK_API_KEY = 'sk-deepseek-process-1234'
      await post(s, '/api/providers/delete', { provider: 'deepseek' })
      expect(s.deps.config.env.DEEPSEEK_API_KEY).toBe('sk-deepseek-process-1234')
    })

    it('removing it on the default profile clears the runtime copy and tells the sidecar', async () => {
      const env = s.deps.config.env
      const before = sidecar.calls.length
      expect((await json(await post(s, '/api/providers/delete', { provider: 'openai' }))).action).toBe('removed')
      expect(env.OPENAI_API_KEY).toBeUndefined()
      expect(env.TALARIA_WEB_HOME_DOTENV_KEYS).toBe('')
      expect(sidecar.calls.slice(before).find((c) => c.method === 'runtime.env')?.params).toEqual({ unset: ['OPENAI_API_KEY'] })
      expect((await rows()).find((p) => p.id === 'openai')).toMatchObject({ has_key: false })
    })

    it('a key the default profile did not have at startup becomes dotenv-owned and reaches the runtime and sidecar', async () => {
      const env = s.deps.config.env
      Reflect.deleteProperty(env, 'OPENAI_API_KEY')
      env.TALARIA_WEB_HOME_DOTENV_KEYS = ''
      writeEnvFile(envFile(), { OPENAI_API_KEY: null })
      const added = sidecar.calls.length
      expect((await json(await post(s, '/api/providers', { provider: 'openai', api_key: 'sk-added-later-1234' }))).action).toBe('updated')
      expect(env.OPENAI_API_KEY).toBe('sk-added-later-1234')
      expect(env.TALARIA_WEB_HOME_DOTENV_KEYS).toBe('OPENAI_API_KEY')
      expect(sidecar.calls.slice(added).find((c) => c.method === 'runtime.env')?.params).toEqual({ set: { OPENAI_API_KEY: 'sk-added-later-1234' } })
    })

    it('a sidecar that refuses the change fails the edit and leaves the file and runtime as they were', async () => {
      sidecar.respond('runtime.env', () => { throw new Error('sidecar busy') })
      const refused = await post(s, '/api/providers/delete', { provider: 'openai' })
      expect(refused.status).toBe(503)
      expect(String((await json(refused)).error)).toContain('did not apply')
      expect(s.deps.config.env.OPENAI_API_KEY).toBe('sk-from-home-dotenv-1234')
      expect(loadEnvFile(envFile()).OPENAI_API_KEY).toBe('sk-from-home-dotenv-1234')
    })

    it('a write failure after the sidecar accepted the change rolls the sidecar back to the previous value', async () => {
      chmodSync(s.state, 0o500)
      const envCalls = sidecar.calls.length
      const failed = await post(s, '/api/providers/delete', { provider: 'openai' })
      expect(failed.status).toBe(400)
      expect(runtimeEnvSince(envCalls)).toEqual([{ unset: ['OPENAI_API_KEY'] }, { set: { OPENAI_API_KEY: 'sk-from-home-dotenv-1234' } }])
      expect(s.deps.config.env.OPENAI_API_KEY).toBe('sk-from-home-dotenv-1234')
    })

    it('a failed compensating call recycles the divergent child so its replacement starts from the unchanged environment', async () => {
      let envCalls = 0
      sidecar.respond('runtime.env', () => { envCalls += 1; if (envCalls === 2) throw new Error('sidecar restarting'); return { ok: true as const } })
      chmodSync(s.state, 0o500)
      const recycledBefore = sidecar.recycled.length
      expect((await post(s, '/api/providers/delete', { provider: 'openai' })).status).toBe(400)
      expect(sidecar.recycled.length).toBe(recycledBefore + 1)
      expect(sidecar.recycled.at(-1)).toContain('OPENAI_API_KEY')
      expect(s.deps.config.env.OPENAI_API_KEY).toBe('sk-from-home-dotenv-1234')
    })

    // Two overlapping root-profile edits run as one transaction each: the second sidecar apply waits for the first
    // edit to commit (out-of-order sidecar replies can no longer commit the wrong value), and both keep ownership.
    it('overlapping root-profile edits apply one at a time and both keep ownership', async () => {
      const gates: (() => void)[] = []
      sidecar.respond('runtime.env', () => new Promise((resolve) => { gates.push(() => { resolve({ ok: true as const }) }) }))
      // Each edit names its profile as it enters the shared credential chain; nothing after that waits on I/O before its sidecar apply.
      const entered = vi.spyOn(s.deps, 'isRootProfile')
      const a = post(s, '/api/providers', { provider: 'anthropic', api_key: 'sk-ant-overlap-1234' })
      const b = post(s, '/api/providers', { provider: 'openrouter', api_key: 'sk-or-overlap-1234' })
      await until(() => entered.mock.calls.length === 2 && gates.length >= 1)
      await settle()
      expect(gates).toHaveLength(1)
      gates[0]!()
      await until(() => gates.length === 2)
      gates[1]!()
      expect((await a).status).toBe(200)
      expect((await b).status).toBe(200)
      expect(s.deps.config.env.TALARIA_WEB_HOME_DOTENV_KEYS?.split(',').sort()).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY'])
    })

    // TAL-3045: `hermes config unset` (an atomic rewrite of the file) while Web runs.
    const removeOutsideWeb = (): void => {
      writeFileSync(`${envFile()}.tmp`, '# rewritten outside Web\n', { mode: 0o600 })
      renameSync(`${envFile()}.tmp`, envFile())
    }

    it('a key removed from the .env outside Web leaves the providers, the picker and the runtime without a restart (TAL-3045)', async () => {
      const env = s.deps.config.env
      env.DEEPSEEK_API_KEY = 'sk-deepseek-process-1234'
      writeFileSync(envFile(), 'OPENAI_API_KEY=sk-from-home-dotenv-1234\n', { mode: 0o600 })
      writeEnvFile(join(s.state, 'profiles', 'nokey', '.env'), { OPENAI_API_KEY: 'sk-nokey-profile-1234' })
      const groups = async (): Promise<unknown[]> => ((await json(await s.get('/api/models'))).groups as { provider_id: string }[]).map((g) => g.provider_id)
      expect((await rows()).find((p) => p.id === 'openai')).toMatchObject({ has_key: true })
      expect(await groups()).toContain('openai')
      const before = sidecar.calls.length
      removeOutsideWeb()
      expect((await rows()).find((p) => p.id === 'openai')).toMatchObject({ has_key: false })
      expect(await groups()).not.toContain('openai')
      expect(runtimeEnvSince(before)).toEqual([{ set: {}, unset: ['OPENAI_API_KEY'] }])
      expect(env.OPENAI_API_KEY).toBeUndefined()
      expect(env.TALARIA_WEB_HOME_DOTENV_KEYS).toBe('')
      // An explicit launch key and another profile's own key stay.
      expect(env.DEEPSEEK_API_KEY).toBe('sk-deepseek-process-1234')
      expect((await rows()).find((p) => p.id === 'deepseek')).toMatchObject({ has_key: true, key_source: 'env_var' })
      expect((await rows(await nokeyCookie())).find((p) => p.id === 'openai')).toMatchObject({ has_key: true, key_source: 'env_file' })
    })

    it('a symlinked .env, which Web never reads, leaves the startup credentials in place (TAL-3045)', async () => {
      const target = join(s.state, 'dotenv-target')
      writeFileSync(target, 'OPENAI_API_KEY=sk-from-home-dotenv-1234\n', { mode: 0o600 })
      rmSync(envFile())
      symlinkSync(target, envFile())
      try {
        const before = sidecar.calls.length
        expect((await rows()).find((p) => p.id === 'openai')).toMatchObject({ has_key: true })
        expect(runtimeEnvSince(before)).toEqual([])
        expect(s.deps.config.env.OPENAI_API_KEY).toBe('sk-from-home-dotenv-1234')
      } finally {
        rmSync(envFile())
        rmSync(target)
      }
    })

    it('a value the process environment supplied explicitly keeps precedence when its provider key is written', async () => {
      s.deps.config.env.DEEPSEEK_API_KEY = 'sk-deepseek-process-1234'
      expect((await json(await post(s, '/api/providers', { provider: 'deepseek', api_key: 'sk-deepseek-file-1234' }))).action).toBe('updated')
      expect(s.deps.config.env.DEEPSEEK_API_KEY).toBe('sk-deepseek-process-1234')
    })
  })

  it('deleting a provider credential removes YAML blocks stored under any alias of the provider', async () => {
    configs.set(s.state, { ...(configs.get(s.state) ?? {}), providers: { ramp: { api_key: 'sk-router-legacy-1234' }, 'ramp-router': { base_url: 'https://router.example' } } })
    s.deps.agentConfig.invalidate()
    s.deps.catalog.invalidate()
    expect(((await json(await s.get('/api/providers'))).providers as { id: string; has_key: boolean }[]).find((p) => p.id === 'router')).toMatchObject({ has_key: true })
    expect((await json(await post(s, '/api/providers/delete', { provider: 'router' }))).action).toBe('removed')
    expect(configs.get(s.state)?.providers).toEqual({ ramp: {}, 'ramp-router': { base_url: 'https://router.example' } })
    expect(((await json(await s.get('/api/providers'))).providers as { id: string; has_key: boolean }[]).find((p) => p.id === 'router')).toMatchObject({ has_key: false })
  })

  it('a failed YAML credential removal is the response, and the dotenv credential stays until every source is clear', async () => {
    writeEnvFile(join(s.state, '.env'), { ...loadEnvFile(join(s.state, '.env')), DEEPSEEK_API_KEY: 'sk-deepseek-keep-1234' })
    configs.set(s.state, { ...(configs.get(s.state) ?? {}), providers: { deepseek: { api_key: 'sk-deepseek-yaml-1234' } } })
    s.deps.agentConfig.invalidate()
    s.deps.catalog.invalidate()
    const original = sidecar.responderFor('config.set')
    sidecar.respond('config.set', () => { throw new SidecarError('config.yaml is not valid YAML', { condition: 'config_invalid' }) })
    try {
      const res = await post(s, '/api/providers/delete', { provider: 'deepseek' })
      expect(res.status).toBeGreaterThanOrEqual(500)
      expect(loadEnvFile(join(s.state, '.env')).DEEPSEEK_API_KEY).toBe('sk-deepseek-keep-1234')
      expect((configs.get(s.state)?.providers as Json).deepseek).toEqual({ api_key: 'sk-deepseek-yaml-1234' })
    } finally {
      if (original) sidecar.respond('config.set', original)
    }
    expect((await json(await post(s, '/api/providers/delete', { provider: 'deepseek' }))).action).toBe('removed')
    expect(loadEnvFile(join(s.state, '.env'))).not.toHaveProperty('DEEPSEEK_API_KEY')
    expect((configs.get(s.state)?.providers as Json).deepseek).toEqual({})
  })

  it('the VS Code launcher honours vscode.command and the Docker path prefixes from config.yaml', async () => {
    const ws = realpathSync(s.workspace)
    const sid = String(((await json(await post(s, '/api/session/new', { workspace: ws }))).session as Json).session_id)
    writeFileSync(join(ws, 'note.txt'), 'x')
    configs.set(s.state, { ...(configs.get(s.state) ?? {}), vscode: { command: '/nonexistent/code-cli', container_path_prefix: '/app/workspace', host_path_prefix: '/Users/me/proj' } })
    s.deps.agentConfig.invalidate()
    await s.deps.agentConfig.read(s.state)
    const res = await post(s, '/api/file/open-vscode', { session_id: sid, path: 'note.txt' })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe("VS Code command not found: '/nonexistent/code-cli'. Install VS Code and ensure the 'code' CLI is on PATH, or set vscode.command in config.yaml to the full path.")
    expect(s.deps.vscode().translate('/app/workspace/a.txt')).toBe('/Users/me/proj/a.txt')
    expect(s.deps.vscode().translate('/elsewhere/a.txt')).toBe('/elsewhere/a.txt')
    const cfg = configs.get(s.state) ?? {}
    Reflect.deleteProperty(cfg, 'vscode')
    configs.set(s.state, cfg)
    s.deps.agentConfig.invalidate()
  })

  it('quota endpoints answer per-provider status without network for unsupported providers', async () => {
    let res = await s.get('/api/provider/quota?provider=zai')
    expect(await json(res)).toMatchObject({ ok: false, provider: 'zai', supported: false, status: 'unsupported' })
    res = await s.get('/api/provider/cost-history?provider=zai&days=3')
    expect(await json(res)).toMatchObject({ ok: false, supported: false, status: 'unsupported' })
    res = await s.get('/api/provider/cost-history')
    expect(await json(res)).toMatchObject({ ok: false, status: 'missing_provider' })
    sidecar.respond('usage.account', (params) => ({ snapshot: { provider: params.provider, available: true, title: 'Claude limits', plan: 'max', windows: [{ label: '5h', used_percent: 12 }], details: [] } }))
    // A picker read (TAL-807) may have cached the earlier stub's answer.
    res = await s.get('/api/provider/quotas?refresh=1')
    const body = await json(res)
    expect(body.active_provider).toBe('anthropic')
    const sources = body.sources as { source_id: string; provider_id: string; status: string; is_active_provider: boolean; windows: unknown[] }[]
    const anthropic = sources.find((q) => q.provider_id === 'anthropic')
    expect(anthropic).toMatchObject({ status: 'available', is_active_provider: true })
    expect(anthropic?.windows).toHaveLength(1)
    // The stable-identity envelope the iOS widget persists: scope and profile ids, the requested source, and
    // `missing_source` when a persisted source id no longer exists. The scope id is derived from `.quota_scope_id`.
    const scopeFile = readFileSync(join(s.state, '.quota_scope_id'), 'utf8').trim()
    expect(scopeFile).toMatch(/^[0-9a-f]{32}$/)
    const expectedScope = `qscope_${createHash('sha256').update(`${scopeFile}\0default`).digest('hex').slice(0, 32)}`
    expect(body).toMatchObject({ version: 1, scope_id: expectedScope, profile_id: 'default', requested_source_id: null, missing_source: false })
    const anthropicId = `qsrc_${createHash('sha256').update(`${expectedScope}\0anthropic\0provider`).digest('hex').slice(0, 32)}`
    expect(anthropic?.source_id).toBe(anthropicId)
    // TAL-2151: `?provider=` adds the composer chip's quota for that provider, null for one without a source; a plain read has none.
    expect(body).not.toHaveProperty('composer')
    expect((await json(await s.get('/api/provider/quotas?provider=anthropic'))).composer).toMatchObject({ source_id: anthropicId, label: '88% left', percent_remaining: 88, level: 'healthy' })
    expect((await json(await s.get('/api/provider/quotas?provider=zai'))).composer).toBeNull()
    // TAL-1357: `?provider=` also carries that provider's off-peak hours from the enabled plugin that reports them; null otherwise.
    expect(body).not.toHaveProperty('off_peak')
    expect((await json(await s.get('/api/provider/quotas?provider=anthropic'))).off_peak).toBeNull()
    sidecar.respond('plugins.off_peak_status', () => ({ state: 'ok', status: { window: 'peak', next_window: 'off-peak', next_change_at: new Date(Date.now() + 3_600_000).toISOString(), pending: 2, approved: 1, queue_error: false } }))
    expect((await json(await s.get('/api/provider/quotas?provider=ollama-cloud'))).off_peak).toMatchObject({ source: 'offpeak-bekci', status: 'available', window: 'peak', next_window: 'off_peak', pending: 2, approved: 1 })
    sidecar.respond('plugins.off_peak_status', undefined)
    const missing = await json(await s.get('/api/provider/quotas?source=qsrc_unknown'))
    expect(missing).toMatchObject({ requested_source_id: 'qsrc_unknown', missing_source: true, sources: [] })
    // The scope survives restarts: a second read answers the same id.
    expect((await json(await s.get(`/api/provider/quotas?source=${anthropicId}`))).sources).toHaveLength(1)
  })

  it('the composer chip headlines the window the saved quota_chip_window selects (TAL-2513)', async () => {
    const reset = (h: number) => `2026-12-0${String(h)}T00:00:00Z`
    sidecar.respond('usage.account', (params) => ({ snapshot: { provider: params.provider, available: true, title: 'Claude limits', details: [], windows: [
      { label: 'Session', used_percent: 20, window_seconds: 18_000, reset_at: reset(1) },
      { label: 'Opus week', used_percent: 99, window_seconds: 604_800, reset_at: reset(2), scope: 'model' },
      { label: 'Weekly', used_percent: 60, window_seconds: 604_800, reset_at: reset(3) },
      { label: '30-day', used_percent: 10, window_seconds: 2_592_000, reset_at: reset(4) },
    ] } }))
    const chip = async () => dictOf((await json(await s.get('/api/provider/quotas?provider=anthropic&refresh=1'))).composer)
    const headlines: unknown[] = []
    for (const pick of ['most_constrained', 'shortest', 'longest']) {
      expect((await json(await post(s, '/api/settings', { quota_chip_window: pick }))).quota_chip_window).toBe(pick)
      const { label, reset_at } = await chip()
      headlines.push([pick, label, reset_at])
    }
    expect(headlines).toEqual([['most_constrained', '40% left', reset(3)], ['shortest', '80% left', reset(1)], ['longest', '90% left', reset(4)]])
    expect(((await chip()).windows as Json[]).map((w) => w.label)).toEqual(['Session', 'Weekly', '30-day', 'Opus week'])
    // An unknown value is dropped like any enum outside its set; the saved choice stands.
    await post(s, '/api/settings', { quota_chip_window: 'monthly' })
    expect((await json(await s.get('/api/settings'))).quota_chip_window).toBe('longest')
    await post(s, '/api/settings', { quota_chip_window: 'most_constrained' })
  })

  it('names new chats when sent, then refines them after the reply, by default (TAL-3130)', async () => {
    expect((await json(await s.get('/api/settings'))).auto_title_timing).toBe('both')
  })

  it('an available Agent snapshot, as the sidecar serialises it, loads as available (TAL-508)', async () => {
    // Asserted equal to `usage.account`'s output for a property-backed `available` in sidecar/tests/test_usage_account.py.
    const snapshot = AccountUsageSnapshotSchema.parse(JSON.parse(readFileSync(join(import.meta.dirname, '../../../../sidecar/tests/fixtures/usage_account_available.json'), 'utf8')))
    sidecar.respond('usage.account', () => ({ snapshot }))
    expect(await json(await s.get('/api/provider/quota?provider=anthropic&refresh=1'))).toMatchObject({ ok: true, provider: 'anthropic', status: 'available', label: 'Claude limits' })
    const sources = (await json(await s.get('/api/provider/quotas?refresh=1'))).sources as { provider_id: string; status: string; windows: unknown[] }[]
    expect(sources.find((q) => q.provider_id === 'anthropic')).toMatchObject({ status: 'available', windows: [expect.objectContaining({ label: 'Current session', used_percent: 12 })] })
  })

  it('counts the composer controls shown on every settings read and save (TAL-2172)', async () => {
    const count = (body: Json) => [body.composer_controls_shown, body.composer_controls_total]
    try {
      // By default every control shows but the provider quota chip.
      expect(count(await json(await s.get('/api/settings')))).toEqual([9, 10])
      expect(count(await json(await post(s, '/api/settings', { show_quota_chip: true })))).toEqual([10, 10])
      expect(count(await json(await post(s, '/api/settings', { hide_composer_model: true, hide_composer_mic: true, show_quota_chip: false })))).toEqual([7, 10])
      expect(count(await json(await s.get('/api/settings')))).toEqual([7, 10])
    } finally {
      await post(s, '/api/settings', { hide_composer_model: false, hide_composer_mic: false, show_quota_chip: false })
    }
  })

  it('counts the sidebar items and outside chats shown on every settings read and save (TAL-2175)', async () => {
    const count = (body: Json) => [body.sidebar_items_shown, body.sidebar_items_total, body.outside_chats_shown, body.outside_chats_total]
    const outside = OUTSIDE_SOURCE_SETTING_KEYS
    const all = (on: boolean) => Object.fromEntries(outside.map((key) => [key, on]))
    const before = await json(await s.get('/api/settings'))
    try {
      // By default every destination shows, the Feedback button and profile switcher do not; terminal, Claude Code and messaging chats show (TAL-2159).
      expect(count(before)).toEqual([8, 10, 3, 6])
      // Legacy ids and the fixed Chat hide nothing; Settings drops `chat` and the server ignores `logs` and `profiles`.
      expect(count(await json(await post(s, '/api/settings', { hidden_tabs: ['logs', 'profiles', 'workspaces', 'chat'] })))).toEqual([8, 10, 3, 6])
      expect(count(await json(await post(s, '/api/settings', { hidden_tabs: ['kanban', 'insights', 'logs'], show_titlebar_profile: true, show_cron_sessions: true, show_cli_sessions: false })))).toEqual([7, 10, 3, 6])
      expect(count(await json(await s.get('/api/settings')))).toEqual([7, 10, 3, 6])
      const allHidden = { hidden_tabs: ['tasks', 'kanban', 'skills', 'memory', 'insights', 'groups', 'todos', 'decisions'], show_sidebar_feedback: false, show_titlebar_profile: false, ...all(false) }
      expect(count(await json(await post(s, '/api/settings', allHidden)))).toEqual([0, 10, 0, 6])
      expect(count(await json(await post(s, '/api/settings', { hidden_tabs: [], show_sidebar_feedback: true, show_titlebar_profile: true, ...all(true) })))).toEqual([10, 10, 6, 6])
    } finally {
      await post(s, '/api/settings', { hidden_tabs: before.hidden_tabs, show_sidebar_feedback: before.show_sidebar_feedback, show_titlebar_profile: before.show_titlebar_profile, ...Object.fromEntries(outside.map((key) => [key, before[key]])) })
    }
  })

  it('projects the pinned sources this read lists, in pinned order, for the Web sidebar (TAL-1870)', async () => {
    const saved = configs.get(s.state)
    const reset = (config: Json | undefined): void => { configs.set(s.state, config ?? {}); s.deps.agentConfig.invalidate(); s.deps.catalog.invalidate() }
    reset({ model: { default: 'claude-sonnet-4-6', provider: 'anthropic' }, custom_providers: [{ name: 'Zeta', base_url: 'http://zeta.test/v1' }, { name: 'Yota', base_url: 'http://yota.test/v1' }] })
    const projection = async (pins: string[]) => {
      const saved = await json(await post(s, '/api/settings', { sidebar_quota_sources: pins }))
      const { sidebar_source_ids, sidebar_can_pin } = await json(await s.get('/api/provider/quotas'))
      // The save answers with the same projection, so the client never derives one.
      expect({ sidebar_source_ids: saved.sidebar_source_ids, sidebar_can_pin: saved.sidebar_can_pin }).toEqual({ sidebar_source_ids, sidebar_can_pin })
      return { sidebar_source_ids, sidebar_can_pin }
    }
    try {
      sidecar.respond('usage.account', (params) => ({ snapshot: { provider: params.provider, available: true, title: 'Limits', windows: [], details: [] } }))
      const [first, second] = ((await json(await s.get('/api/provider/quotas'))).sources as { source_id: string }[]).map((q) => q.source_id) as [string, string]
      expect(await projection([])).toEqual({ sidebar_source_ids: [], sidebar_can_pin: true })
      expect(await projection([second, first])).toEqual({ sidebar_source_ids: [second, first], sidebar_can_pin: false })
      // A pin the server no longer lists neither shows nor counts toward the two.
      expect(await projection(['qsrc_gone', first])).toEqual({ sidebar_source_ids: [first], sidebar_can_pin: true })
    } finally {
      await post(s, '/api/settings', { sidebar_quota_sources: [] })
      reset(saved)
    }
  })

  it('quota sources list each source id once, ordered by provider (TAL-272)', async () => {
    // The keys the models test above leaves in place.
    writeEnvFile(join(s.state, '.env'), { ANTHROPIC_API_KEY: 'sk-ant-test-1234', OPENROUTER_API_KEY: 'sk-or-test-1234' })
    const saved = configs.get(s.state)
    const reset = (config: Json | undefined): void => { configs.set(s.state, config ?? {}); s.deps.agentConfig.invalidate(); s.deps.catalog.invalidate() }
    // `My LLM` and `my-llm` share the `custom:my-llm` slug, so both entries derive one source id.
    reset({
      model: { default: 'claude-sonnet-4-6', provider: 'anthropic' },
      custom_providers: [{ name: 'Zeta', base_url: 'http://zeta.test/v1' }, { name: 'My LLM', base_url: 'http://a.test/v1' }, { name: 'my-llm', base_url: 'http://b.test/v1' }],
    })
    try {
      sidecar.respond('usage.account', (params) => ({ snapshot: { provider: params.provider, available: true, title: 'Limits', windows: [], details: [] } }))
      const sources = (await json(await s.get('/api/provider/quotas'))).sources as { source_id: string; provider_id: string; account_label: string }[]
      const ids = sources.map((q) => q.source_id)
      expect(ids).toEqual([...new Set(ids)])
      expect(sources.filter((q) => q.provider_id === 'custom:my-llm')).toHaveLength(1)
      expect(sources.filter((q) => q.provider_id === 'custom:zeta')).toHaveLength(1)
      // The fixture lists Zeta first; the listing sorts it after my-llm.
      expect(sources.map((q) => q.provider_id)).toEqual(['anthropic', 'custom:my-llm', 'custom:zeta', 'openrouter'])
    } finally {
      reset(saved)
    }
  })

  it('a pooled provider lists one source per account; DeepSeek and OpenCode Go balances load (TAL-548)', async () => {
    const envFile = join(s.state, '.env')
    writeEnvFile(envFile, { DEEPSEEK_API_KEY: 'sk-synthetic-deepseek', OPENCODE_GO_API_KEY: 'sk-synthetic-opencode', GLM_API_KEY: 'sk-synthetic-zai' })
    s.deps.catalog.invalidate()
    const resetAt = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const pools: Record<string, SidecarResult<'usage.pool'>['entries']> = {
      zai: [
        // The configured GLM_API_KEY is the Work account, so the provider's own key adds no separate source.
        { credential_id: 'zai-work', label: 'Work', status: 'available', unavailable_reason: null, retry_after: null, matches_api_key: true },
        { credential_id: 'zai-home', label: 'Home', status: 'exhausted', unavailable_reason: 'Credential pool marked this credential exhausted after provider status 429.', retry_after: resetAt(1), matches_api_key: false },
      ],
      'opencode-go': [{ credential_id: 'oc-1', label: 'OPENCODE_GO_API_KEY', status: 'available', unavailable_reason: null, retry_after: null, matches_api_key: true }],
    }
    const empty = { status: 'ok' as const, http_status: null, quota: null, label: null, is_available: null, balances: [], windows: [] }
    sidecar.respond('usage.pool', (params) => ({ entries: pools[params.provider] ?? [] }))
    sidecar.respond('usage.balance', (params) => params.provider === 'deepseek'
      ? { ...empty, is_available: true, balances: [{ currency: 'USD' as const, total: 12.5, granted: 2.5, topped_up: 10 }] }
      : { ...empty, windows: [{ key: 'rolling' as const, used_percent: 40, reset_at: resetAt(2), rate_limited: false }, { key: 'weekly' as const, used_percent: 10, reset_at: resetAt(100), rate_limited: false }, { key: 'monthly' as const, used_percent: 5, reset_at: resetAt(400), rate_limited: true }] })
    try {
      const body = await json(await s.get('/api/provider/quotas'))
      const sources = body.sources as { source_id: string; provider_id: string; account_label: string; status: string; retry_after: unknown; windows: { label: string; used_percent: number; window_seconds: number | null; detail: string | null }[] }[]
      const sourceId = (pid: string, credential: string): string => `qsrc_${createHash('sha256').update(`${String(body.scope_id)}\0${pid}\0${credential}`).digest('hex').slice(0, 32)}`
      // One source per pool account, each with its own stable id, label, and local pool state.
      const zai = sources.filter((q) => q.provider_id === 'zai')
      expect(zai.map((q) => [q.source_id, q.account_label, q.status])).toEqual([[sourceId('zai', 'zai-home'), 'Home', 'exhausted'], [sourceId('zai', 'zai-work'), 'Work', 'available']])
      expect(zai[0]?.retry_after).toBe(pools.zai?.[1]?.retry_after)
      // DeepSeek has no pool, so its single source reads the configured key's balance.
      expect(sources.find((q) => q.provider_id === 'deepseek')).toMatchObject({ source_id: sourceId('deepseek', 'provider'), status: 'available', message: 'DeepSeek balance loaded.', balances: [{ currency: 'USD', total: 12.5, granted: 2.5, topped_up: 10 }] })
      // OpenCode Go's pool account reads its own usage windows.
      const opencode = sources.find((q) => q.provider_id === 'opencode-go')
      expect(opencode).toMatchObject({ source_id: sourceId('opencode-go', 'oc-1'), account_label: 'OPENCODE_GO_API_KEY', status: 'available' })
      expect(opencode?.windows.map((w) => [w.label, w.used_percent, w.window_seconds, w.detail])).toEqual([['5-hour', 40, 18_000, null], ['Weekly', 10, 604_800, null], ['Monthly', 5, null, 'Rate limited']])
      const balanceCalls = sidecar.calls.filter((c) => c.method === 'usage.balance').map((c) => c.params as Json)
      expect(balanceCalls).toEqual(expect.arrayContaining([expect.objectContaining({ provider: 'deepseek', api_key: 'sk-synthetic-deepseek' }), expect.objectContaining({ provider: 'opencode-go', credential_id: 'oc-1' })]))
      expect(balanceCalls.find((c) => c.provider === 'opencode-go')).not.toHaveProperty('api_key')
      // A widget's persisted pool-account id resolves to that one account.
      const one = await json(await s.get(`/api/provider/quotas?source=${sourceId('zai', 'zai-work')}`))
      expect(one).toMatchObject({ missing_source: false, sources: [{ account_label: 'Work', status: 'available' }] })
    } finally {
      sidecar.respond('usage.pool', () => ({ entries: [] }))
      writeEnvFile(envFile, { DEEPSEEK_API_KEY: null, OPENCODE_GO_API_KEY: null, GLM_API_KEY: null })
      s.deps.catalog.invalidate()
    }
  })

  it('a provider configured only through the credential pool lists its accounts (TAL-548)', async () => {
    sidecar.respond('usage.pool_providers', () => ({ providers: ['opencode-go'] }))
    sidecar.respond('usage.pool', (params) => ({ entries: params.provider === 'opencode-go' ? [{ credential_id: 'oc-pool', label: 'go@example.test', status: 'exhausted', unavailable_reason: 'Credential pool marked this credential exhausted.', retry_after: null, matches_api_key: false }] : [] }))
    s.deps.catalog.invalidate()
    try {
      const body = await json(await s.get('/api/provider/quotas'))
      const opencode = (body.sources as Json[]).filter((q) => q.provider_id === 'opencode-go')
      expect(opencode).toEqual([expect.objectContaining({ account_label: 'go@example.test', status: 'exhausted', source_id: `qsrc_${createHash('sha256').update(`${String(body.scope_id)}\0opencode-go\0oc-pool`).digest('hex').slice(0, 32)}` })])
    } finally {
      sidecar.respond('usage.pool_providers', () => ({ providers: [] }))
      sidecar.respond('usage.pool', () => ({ entries: [] }))
    }
  })

  it('a .env key stays unremovable while another source would keep the provider keyed (TAL-641)', async () => {
    const env = s.deps.config.env
    const row = async (id: string): Promise<Json | undefined> => { s.deps.catalog.invalidate(); return ((await json(await s.get('/api/providers'))).providers as Json[]).find((p) => p.id === id) }
    const envPath = join(s.state, '.env')
    const saved = loadEnvFile(envPath)
    try {
      writeEnvFile(envPath, { ...saved, DEEPSEEK_API_KEY: 'sk-deepseek-file-1234' })
      expect(await row('deepseek')).toMatchObject({ has_key: true, key_source: 'env_file', removable: true })
      // A value the process environment supplied explicitly outlives the delete, which only clears the file entry. The
      // file entry was written outside Web, which the server adopts as dotenv-owned (TAL-3045); a launch value never is.
      env.DEEPSEEK_API_KEY = 'sk-deepseek-process-1234'
      env.TALARIA_WEB_HOME_DOTENV_KEYS = [...homeDotenvKeys(env)].filter((key) => key !== 'DEEPSEEK_API_KEY').join(',')
      expect(await row('deepseek')).toMatchObject({ has_key: true, key_source: 'env_file', removable: false })
      delete env.DEEPSEEK_API_KEY
      // So does an alias variable, which the delete never names.
      writeEnvFile(envPath, { ...saved, ANTHROPIC_TOKEN: 'sk-ant-alias-token-1234' })
      expect(await row('anthropic')).toMatchObject({ has_key: true, key_source: 'env_file', removable: false })
      // And a credential-pool account.
      sidecar.respond('usage.pool_providers', () => ({ providers: ['deepseek'] }))
      writeEnvFile(envPath, { ...saved, DEEPSEEK_API_KEY: 'sk-deepseek-file-1234' })
      expect(await row('deepseek')).toMatchObject({ has_key: true, key_source: 'env_file', removable: false })
    } finally {
      delete env.DEEPSEEK_API_KEY
      sidecar.respond('usage.pool_providers', () => ({ providers: [] }))
      writeEnvFile(envPath, saved)
      s.deps.catalog.invalidate()
    }
  })

  it('a provider keyed only through the credential pool counts as configured in providers and models (TAL-638)', async () => {
    const zai = async (): Promise<Json | undefined> => ((await json(await s.get('/api/providers'))).providers as Json[]).find((p) => p.id === 'zai')
    const fail = (): never => { throw new SidecarError('usage.pool_providers timed out', { condition: 'timeout' }) }
    try {
      for (const answer of [() => ({ providers: [] }), fail]) {
        sidecar.respond('usage.pool_providers', answer)
        s.deps.catalog.invalidate()
        expect(await zai()).toMatchObject({ has_key: false, key_source: 'none' })
      }
      sidecar.respond('usage.pool_providers', () => ({ providers: ['zai'] }))
      s.deps.catalog.invalidate()
      expect(await zai()).toMatchObject({ has_key: true, configured: true, key_source: 'credential_pool', removable: false })
      const groups = (await json(await s.get('/api/models'))).groups as { provider_id: string }[]
      expect(groups.map((g) => g.provider_id)).toContain('zai')
    } finally {
      sidecar.respond('usage.pool_providers', () => ({ providers: [] }))
      s.deps.catalog.invalidate()
    }
  })

  it('a failed pool lookup never reports a pool account as removed (TAL-548)', async () => {
    const envFile = join(s.state, '.env')
    writeEnvFile(envFile, { GLM_API_KEY: 'sk-synthetic-zai' })
    let failing = false
    const fail = (): never => { throw new SidecarError('usage.pool timed out', { condition: 'timeout' }) }
    sidecar.respond('usage.pool', (params) => (failing ? fail() : { entries: params.provider === 'zai' ? [{ credential_id: 'zai-work', label: 'Work', status: 'available', unavailable_reason: null, retry_after: null, matches_api_key: true }] : [] }))
    sidecar.respond('usage.pool_providers', () => (failing ? fail() : { providers: ['zai'] }))
    s.deps.catalog.invalidate()
    try {
      const first = await json(await s.get('/api/provider/quotas'))
      const work = (first.sources as Json[]).find((q) => q.provider_id === 'zai' && q.account_label === 'Work')
      expect(work).toBeDefined()
      // A transient failure keeps the accounts the last lookup found, so a widget's account id still resolves.
      failing = true
      const again = await json(await s.get(`/api/provider/quotas?source=${String(work?.source_id)}`))
      expect(again).toMatchObject({ missing_source: false, sources: [{ account_label: 'Work' }] })
      // Once a credential change drops that answer, a pool nobody can read is never reported as a removed account.
      s.deps.catalog.invalidate()
      const other = await json(await s.get('/api/provider/quotas?source=qsrc_unconfirmed'))
      expect(other).toMatchObject({ missing_source: false, sources: [] })
    } finally {
      sidecar.respond('usage.pool', () => ({ entries: [] }))
      sidecar.respond('usage.pool_providers', () => ({ providers: [] }))
      writeEnvFile(envFile, { GLM_API_KEY: null })
      s.deps.catalog.invalidate()
    }
  })

  it('a configured key that no pool account holds keeps its own source beside the pool accounts (TAL-548)', async () => {
    const envFile = join(s.state, '.env')
    writeEnvFile(envFile, { DEEPSEEK_API_KEY: 'sk-synthetic-deepseek' })
    sidecar.respond('usage.pool', (params) => ({ entries: params.provider === 'deepseek' ? [{ credential_id: 'ds-other', label: 'other@example.test', status: 'available', unavailable_reason: null, retry_after: null, matches_api_key: false }] : [] }))
    sidecar.respond('usage.balance', () => ({ status: 'ok', http_status: null, quota: null, label: null, is_available: true, balances: [{ currency: 'USD', total: 1, granted: null, topped_up: 1 }], windows: [] }))
    s.deps.catalog.invalidate()
    try {
      const body = await json(await s.get('/api/provider/quotas'))
      const id = (credential: string): string => `qsrc_${createHash('sha256').update(`${String(body.scope_id)}\0deepseek\0${credential}`).digest('hex').slice(0, 32)}`
      const deepseek = (body.sources as Json[]).filter((q) => q.provider_id === 'deepseek').map((q) => [q.source_id, q.account_label, q.status])
      expect(deepseek).toEqual([[id('provider'), 'DeepSeek', 'available'], [id('ds-other'), 'other@example.test', 'available']])
      // The sidecar compares the pool's keys with the configured one; the key itself never comes back.
      expect(sidecar.calls.filter((c) => c.method === 'usage.pool').map((c) => c.params as Json)).toContainEqual(expect.objectContaining({ provider: 'deepseek', api_key: 'sk-synthetic-deepseek' }))
    } finally {
      sidecar.respond('usage.pool', () => ({ entries: [] }))
      writeEnvFile(envFile, { DEEPSEEK_API_KEY: null })
      s.deps.catalog.invalidate()
    }
  })

  it('uniqueQuotaSources keeps the first row per source id and distinct ids of one provider (TAL-272)', () => {
    const row = (source_id: string, provider_id: string, account_label: string, n = 0) => ({ source_id, provider_id, account_label, n })
    expect(uniqueQuotaSources([row('qsrc_c', 'openai-codex', 'Work'), row('qsrc_z', 'anthropic', 'Claude'), row('qsrc_c', 'openai-codex', 'Work', 1), row('qsrc_b', 'openai-codex', 'Personal'), row('qsrc_a', 'openai-codex', 'Work')]))
      .toEqual([row('qsrc_z', 'anthropic', 'Claude'), row('qsrc_b', 'openai-codex', 'Personal'), row('qsrc_a', 'openai-codex', 'Work'), row('qsrc_c', 'openai-codex', 'Work')])
  })

  it('default-model and model/set write config.yaml; auxiliary slots round-trip through /api/model/auxiliary', async () => {
    let res = await post(s, '/api/default-model', { model: '@openrouter:anthropic/claude-opus-4.7', provider: 'auto' })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ ok: true, model: 'anthropic/claude-opus-4.7', provider: 'openrouter' })
    expect(configs.get(s.state)?.model).toEqual({ default: 'anthropic/claude-opus-4.7', provider: 'openrouter' })
    res = await post(s, '/api/model/set', { scope: 'auxiliary', task: 'vision', provider: 'openai', model: '@openai:gpt-4o' })
    expect(await json(res)).toMatchObject({ ok: true, task: 'vision', provider: 'openai', model: 'gpt-4o' })
    res = await post(s, '/api/model/set', { scope: 'auxiliary', task: 'nope', provider: 'auto', model: '' })
    expect(res.status).toBe(400)
    res = await post(s, '/api/model/set', { scope: 'weird' })
    expect(res.status).toBe(400)
    res = await s.get('/api/model/auxiliary')
    const body = await json(res)
    const tasks = body.tasks as { task: string; provider: string; model: string }[]
    expect(tasks.find((t) => t.task === 'vision')).toMatchObject({ provider: 'openai', model: 'gpt-4o' })
    expect(tasks).toHaveLength(15)
    expect(body.main).toMatchObject({ provider: 'openrouter', model: 'anthropic/claude-opus-4.7', api_key_set: false })
    res = await post(s, '/api/model/set', { scope: 'main', provider: 'anthropic', model: 'claude-sonnet-4-6' })
    expect(await json(res)).toEqual({ ok: true, model: 'claude-sonnet-4-6', provider: 'anthropic' })
    // Python `_get_provider_base_url`: a `@provider:` pick carries `providers.<id>.base_url` into the model block.
    configs.set(s.state, { ...(configs.get(s.state) ?? {}), providers: { ...(dictOf(configs.get(s.state)?.providers)), lmstudio: { base_url: 'http://localhost:1234/v1/' } } })
    s.deps.agentConfig.invalidate()
    res = await post(s, '/api/default-model', { model: '@lmstudio:qwen3' })
    expect(await json(res)).toEqual({ ok: true, model: 'qwen3', provider: 'lmstudio' })
    expect(configs.get(s.state)?.model).toMatchObject({ default: 'qwen3', provider: 'lmstudio', base_url: 'http://localhost:1234/v1' })
    // A `vendor/model` id under a different configured provider routes through OpenRouter; a matching prefix is stripped.
    res = await post(s, '/api/default-model', { model: 'anthropic/claude-opus-4.7' })
    expect(await json(res)).toEqual({ ok: true, model: 'anthropic/claude-opus-4.7', provider: 'openrouter' })
    res = await post(s, '/api/default-model', { model: 'openrouter/free' })
    expect(await json(res)).toEqual({ ok: true, model: 'openrouter/free', provider: 'openrouter' })
    res = await post(s, '/api/model/set', { scope: 'main', provider: 'anthropic', model: 'claude-sonnet-4-6' })
    res = await post(s, '/api/default-model', { model: 'anthropic/claude-opus-4.6' })
    expect(await json(res)).toEqual({ ok: true, model: 'claude-opus-4.6', provider: 'anthropic' })
    res = await post(s, '/api/model/set', { scope: 'main', provider: 'anthropic', model: 'claude-sonnet-4-6' })
    expect(res.status).toBe(200)
    res = await post(s, '/api/model/set', { scope: 'auxiliary', task: '__reset__', provider: 'auto', model: '' })
    expect(res.status).toBe(200)
    expect((configs.get(s.state)?.auxiliary as Json).vision).toEqual({ provider: 'auto', model: '' })
  })

  it('a typed `@<declared colon provider>:<model>` keeps the declared route on both model-write routes (TAL-2738)', async () => {
    const before = structuredClone(configs.get(s.state))
    const originalGet = sidecar.responderFor('config.get')
    const other = join(s.state, 'profiles', 'tal-2738-other')
    const api = 'https://eu.invalid/v1'
    // Each declaration shape the Agent routes `openrouter:eu` to, judged against the pinned Agent's `custom_provider_aliases`.
    const declarations: [string, Json][] = [
      ['record key', { providers: { 'openrouter:eu': { api } } }],
      ['record name', { providers: { eu: { name: 'openrouter:eu', api } } }],
      ['a `custom:` key\'s suffix', { providers: { 'custom:openrouter:eu': { api } } }],
      ['a legacy entry\'s name', { custom_providers: [{ name: 'openrouter:eu', base_url: api }] }],
      ['a disabled record', { providers: { 'openrouter:eu': { api, enabled: false } } }],
    ]
    const save = async (route: string, model: string): Promise<Json> => {
      const res = route === 'set' ? await post(s, '/api/model/set', { scope: 'main', model }) : await post(s, '/api/default-model', { model })
      expect(res.status).toBe(200)
      return json(res)
    }
    const seed = (extra: Json): void => {
      configs.set(s.state, { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' }, ...extra })
      s.deps.agentConfig.invalidate(s.state)
    }
    try {
      for (const route of ['set', 'default']) {
        for (const [shape, declaration] of declarations) {
          seed(declaration)
          expect(await save(route, '@openrouter:eu:demo'), `${route}: ${shape}`).toEqual({ ok: true, model: 'demo', provider: 'openrouter:eu' })
          expect(configs.get(s.state)?.model, `${route}: ${shape}`).toEqual({ default: 'demo', provider: 'openrouter:eu' })
          // Identity only: a disabled declaration stays disabled, so the Agent refuses the saved route.
          expect(configs.get(s.state)?.providers ?? configs.get(s.state)?.custom_providers, `${route}: ${shape}`).toEqual(declaration.providers ?? declaration.custom_providers)
        }
        // A model tag after the declared route stays on the model; an Agent spelling with spaces matches its hyphen form.
        seed(declarations[0]![1])
        expect(await save(route, '@openrouter:eu:demo:free')).toMatchObject({ model: 'demo:free', provider: 'openrouter:eu' })
        seed({ custom_providers: [{ name: 'OpenRouter EU:west', base_url: api }] })
        expect(await save(route, '@openrouter-eu:west:demo')).toMatchObject({ model: 'demo', provider: 'openrouter-eu:west' })
        // Declarations the profile's `${VAR}`-expanded view or the administrator overlay hold count too.
        for (const view of ['resolved', 'managed']) {
          seed({})
          sidecar.respond('config.get', async (params, emit, opts) => {
            const base = await originalGet!(params, emit, opts)
            return { ...base, [view]: view === 'resolved' ? { ...base.config, providers: { eu: { name: 'openrouter:eu', api } } } : { providers: { 'openrouter:eu': { api } } } }
          })
          s.deps.agentConfig.invalidate(s.state)
          expect(await save(route, '@openrouter:eu:demo'), `${route}: ${view}`).toMatchObject({ model: 'demo', provider: 'openrouter:eu' })
          sidecar.respond('config.get', originalGet)
        }
        // Another profile's declaration leaves this save to the generic split, as does no declaration at all.
        mkdirSync(other, { recursive: true })
        writeFileSync(join(other, 'config.yaml'), '# other profile\n')
        configs.set(other, declarations[0]![1])
        seed({})
        expect(await save(route, '@openrouter:eu:demo')).toMatchObject({ model: 'eu:demo', provider: 'openrouter' })
        expect(await save(route, '@openrouter:meta-llama/llama-3:free')).toMatchObject({ model: 'meta-llama/llama-3:free', provider: 'openrouter' })
      }
    } finally {
      sidecar.respond('config.get', originalGet)
      configs.delete(other)
      configs.set(s.state, before ?? {})
      s.deps.agentConfig.invalidate(s.state)
    }
  })

  describe('auxiliary slots are typed, server-matched against the catalog, written one at a time, and profile-scoped (TAL-388)', () => {
    interface Task { task: string; provider: string; model: string; is_auto: boolean; value_label: string | null; provider_label: string | null; selected_option_id: string | null; in_catalog: boolean }
    interface Group { provider: string; provider_id: string; models: { id: string; label: string }[] }
    const reset = (config: Json): void => { configs.set(s.state, config); s.deps.agentConfig.invalidate(); s.deps.catalog.invalidate() }
    const tasksOf = (body: Json): Task[] => body.tasks as Task[]
    const read = async (headers: Record<string, string> = {}): Promise<Task[]> => tasksOf(await json(await s.get('/api/model/auxiliary', { headers })))
    const groups = async (): Promise<Group[]> => (await json(await s.get('/api/models'))).groups as Group[]
    const betaPick = async (): Promise<{ beta: Group; option: { id: string; label: string } }> => { const beta = (await groups()).find((g) => g.provider_id === 'custom:beta')!; return { beta, option: beta.models[0]! } }
    const profileHome = (): string => join(s.state, 'profiles', 'auxp')
    let saved: Json | undefined
    // Two custom providers list the same bare model id; only the saved provider's entry may match.
    beforeEach(() => {
      saved = configs.get(s.state)
      reset({
        model: { default: 'claude-sonnet-4-6', provider: 'anthropic' },
        custom_providers: [{ name: 'alpha', base_url: 'http://alpha.test/v1', model: 'llama3' }, { name: 'beta', base_url: 'http://beta.test/v1/', model: 'llama3' }],
        auxiliary: { vision: { provider: 'openrouter', model: 'legacy/gone-model' } },
      })
    })
    afterEach(() => {
      Reflect.deleteProperty(s.deps.config.env, 'HERMES_MODEL')
      sidecar.respond('profiles.list', () => ({ profiles: [row('default', { path: s.state, is_default: true })] as never }))
      s.deps.profiles.invalidate()
      configs.delete(profileHome())
      if (saved) reset(saved)
    })

    it('reads tasks in server order; Auto names the main model, and a saved model the catalog no longer lists stays explicit', async () => {
      const mainOption = (await groups()).find((g) => g.provider_id === 'anthropic')!.models.find((m) => m.id.endsWith('claude-sonnet-4-6'))!
      const recordedKeys = (loadSidecarFixtures().get('aux.tasks')![0]!.result as SidecarResult<'aux.tasks'>).tasks.map((t) => t.key)
      const tasks = await read()
      expect(tasks.map((t) => t.task)).toEqual(recordedKeys)
      expect(tasks.find((t) => t.task === 'title_generation')).toMatchObject({ label: 'Title generation', provider: 'auto', model: '', is_auto: true, value_label: mainOption.label, provider_label: 'Anthropic', selected_option_id: null, in_catalog: true })
      expect(tasks.find((t) => t.task === 'vision')).toMatchObject({ is_auto: false, value_label: 'legacy/gone-model', provider_label: 'OpenRouter', selected_option_id: null, in_catalog: false })
    })

    it('Auto names the effective main model, including an environment override the config section does not hold', async () => {
      const otherOption = (await groups()).find((g) => g.provider_id === 'anthropic')!.models.find((m) => !m.id.startsWith('@') && m.id !== 'claude-sonnet-4-6')!
      s.deps.config.env.HERMES_MODEL = otherOption.id
      s.deps.catalog.invalidate()
      expect((await read()).find((t) => t.task === 'title_generation')).toMatchObject({ is_auto: true, value_label: otherOption.label, provider_label: 'Anthropic' })
    })

    it('a write with the picked catalog id answers the refreshed state and ticks exactly that provider\'s entry', async () => {
      const { beta, option } = await betaPick()
      expect((await groups()).find((g) => g.provider_id === 'custom:alpha')!.models[0]!.id).not.toBe(option.id)
      const res = await post(s, '/api/model/set', { scope: 'auxiliary', task: 'title_generation', provider: beta.provider_id, model: option.id })
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body).toMatchObject({ ok: true, task: 'title_generation', provider: 'custom:beta', model: 'llama3' })
      expect(tasksOf(dictOf(body.auxiliary)).find((t) => t.task === 'title_generation')).toMatchObject({ is_auto: false, value_label: option.label, provider_label: beta.provider, selected_option_id: option.id, in_catalog: true })
      expect((configs.get(s.state)?.auxiliary as Json).title_generation).toEqual({ provider: 'custom:beta', model: 'llama3', base_url: 'http://beta.test/v1' })
    })

    it('a write of one task leaves the other slots and the main model untouched', async () => {
      const { beta, option } = await betaPick()
      expect((await post(s, '/api/model/set', { scope: 'auxiliary', task: 'title_generation', provider: beta.provider_id, model: option.id })).status).toBe(200)
      const tasks = await read()
      expect(tasks.filter((t) => t.task !== 'title_generation' && t.task !== 'vision').every((t) => t.is_auto)).toBe(true)
      expect(tasks.find((t) => t.task === 'vision')).toMatchObject({ provider: 'openrouter', model: 'legacy/gone-model' })
      expect(configs.get(s.state)?.model).toEqual({ default: 'claude-sonnet-4-6', provider: 'anthropic' })
    })

    it('rejects invalid input without changing saved state', async () => {
      const alpha = (await groups()).find((g) => g.provider_id === 'custom:alpha')!
      const before = JSON.stringify(configs.get(s.state))
      for (const bad of [
        { task: 'nope', provider: 'auto', model: '' },
        { task: 'title_generation', provider: 'openai', model: alpha.models[0]!.id },
        { task: 'title_generation', provider: 'auto', model: '@nocolon' },
        { task: 'title_generation', provider: 'auto', model: '@openai:' },
      ]) {
        expect((await post(s, '/api/model/set', { scope: 'auxiliary', ...bad })).status, JSON.stringify(bad)).toBe(400)
      }
      expect(JSON.stringify(configs.get(s.state))).toBe(before)
    })

    it('Auto clears the override, including the custom endpoint\'s base_url', async () => {
      const { beta, option } = await betaPick()
      expect((await post(s, '/api/model/set', { scope: 'auxiliary', task: 'title_generation', provider: beta.provider_id, model: option.id })).status).toBe(200)
      const body = await json(await post(s, '/api/model/set', { scope: 'auxiliary', task: 'title_generation', provider: 'auto', model: '' }))
      expect(tasksOf(dictOf(body.auxiliary)).find((t) => t.task === 'title_generation')).toMatchObject({ is_auto: true, selected_option_id: null })
      expect((configs.get(s.state)?.auxiliary as Json).title_generation).toEqual({ provider: 'auto', model: '' })
    })

    it('profiles keep separate selections', async () => {
      mkdirSync(profileHome(), { recursive: true })
      writeFileSync(join(profileHome(), 'config.yaml'), '# seed\n')
      configs.set(profileHome(), { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' } })
      sidecar.respond('profiles.list', () => ({ profiles: [row('default', { path: s.state, is_default: true }), row('auxp', { path: profileHome() })] as never }))
      s.deps.profiles.invalidate()
      const cookie = ((await post(s, '/api/profile/switch', { name: 'auxp' })).headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      expect((await post(s, '/api/model/set', { scope: 'auxiliary', task: 'compression', provider: 'anthropic', model: 'claude-opus-4-7' }, { cookie })).status).toBe(200)
      expect((await read({ cookie })).find((t) => t.task === 'compression')).toMatchObject({ provider: 'anthropic', model: 'claude-opus-4-7' })
      expect((await read()).find((t) => t.task === 'compression')).toMatchObject({ is_auto: true })
      expect((await read({ cookie })).find((t) => t.task === 'vision')).toMatchObject({ is_auto: true })
    })

    it('Reset All returns every slot to Auto and keeps the main model', async () => {
      const body = await json(await post(s, '/api/model/set', { scope: 'auxiliary', task: '__reset__', provider: 'auto', model: '' }))
      expect(tasksOf(dictOf(body.auxiliary)).every((t) => t.is_auto)).toBe(true)
      expect(configs.get(s.state)?.model).toEqual({ default: 'claude-sonnet-4-6', provider: 'anthropic' })
    })
  })

  it("auxiliary slots are the Agent's: voice_chat, profile plugin tasks, inherited values, and the static fallback (TAL-800)", async () => {
    const saved = configs.get(s.state)
    const reset = (config: Json): void => { configs.set(s.state, config); s.deps.agentConfig.invalidate(); s.deps.catalog.invalidate() }
    interface Task { task: string; label: string; provider: string; model: string; is_auto: boolean; value_label: string | null; inherit_from: string | null; reasoning_effort: string | null }
    const read = async (headers: Record<string, string> = {}): Promise<Task[]> => (await json(await s.get('/api/model/auxiliary', { headers }))).tasks as Task[]
    const task = async (key: string, headers: Record<string, string> = {}): Promise<Task | undefined> => (await read(headers)).find((t) => t.task === key)
    const profileHome = join(s.state, 'profiles', 'plugless')
    reset({ model: { default: 'claude-sonnet-4-6', provider: 'anthropic' }, auxiliary: { compression: { provider: 'anthropic', model: 'claude-opus-4-7' } } })
    try {
      // The recorded Agent listing: voice_chat inherits reasoning by default on v1.0.1+ and is assignable.
      expect(await task('voice_chat')).toMatchObject({ label: 'Voice chat', is_auto: true, inherit_from: null, reasoning_effort: '' })
      let res = await post(s, '/api/model/set', { scope: 'auxiliary', task: 'voice_chat', provider: 'anthropic', model: 'claude-opus-4-7' })
      expect(res.status).toBe(200)
      expect((configs.get(s.state)?.auxiliary as Json).voice_chat).toEqual({ provider: 'anthropic', model: 'claude-opus-4-7' })

      // A plugin task exists only in the profile whose Agent lists it; while Auto it shows its base slot's model.
      const { tasks: builtins, reserved } = loadSidecarFixtures().get('aux.tasks')![0]!.result as SidecarResult<'aux.tasks'>
      expect(reserved).toContain('goal_judge')
      const sideTask = { key: 'side_task', label: 'Side model', description: 'side summaries', inherit_from: 'compression', reasoning_effort: '', effective: { provider: 'anthropic', model: 'claude-opus-4-7', base_url: '' }, takes_reasoning: true }
      sidecar.respond('aux.tasks', (params) => ({ tasks: params.profile_home === s.state ? [...builtins, sideTask] : builtins, reserved }))
      const opus = (await json(await s.get('/api/models'))).groups as { provider_id: string; models: { id: string; label: string }[] }[]
      const opusLabel = opus.find((g) => g.provider_id === 'anthropic')!.models.find((m) => m.id.endsWith('claude-opus-4-7'))!.label
      expect(await task('side_task')).toMatchObject({ label: 'Side model', provider: 'auto', is_auto: true, inherit_from: 'compression', value_label: opusLabel })
      res = await post(s, '/api/model/set', { scope: 'auxiliary', task: 'side_task', provider: 'anthropic', model: 'claude-sonnet-4-6' })
      expect(res.status).toBe(200)
      expect(((dictOf((await json(res)).auxiliary).tasks ?? []) as Task[]).find((t) => t.task === 'side_task')).toMatchObject({ is_auto: false, model: 'claude-sonnet-4-6' })
      // Reset All also clears a disabled plugin's leftover pin, never the Agent's own unlisted routes or settings.
      const pinned = { provider: 'anthropic', model: 'claude-opus-4-7' }
      // TAL-2137: the Agent's own unlisted route (goal_judge) is not a leftover; only the plugin's pin keeps Reset All offered.
      reset({ ...configs.get(s.state), auxiliary: { ...dictOf(configs.get(s.state)?.auxiliary), goal_judge: pinned, free_only: true } })
      expect((await json(await s.get('/api/model/auxiliary'))).unlisted_overrides).toBe(false)
      reset({ ...configs.get(s.state), auxiliary: { ...dictOf(configs.get(s.state)?.auxiliary), gone_task: { provider: 'auto', model: '', reasoning_effort: 'high' } } })
      expect((await json(await s.get('/api/model/auxiliary'))).unlisted_overrides).toBe(true)
      reset({ ...configs.get(s.state), auxiliary: { ...dictOf(configs.get(s.state)?.auxiliary), gone_task: pinned } })
      expect((await json(await s.get('/api/model/auxiliary'))).unlisted_overrides).toBe(true)
      res = await post(s, '/api/model/set', { scope: 'auxiliary', task: '__reset__', provider: 'auto', model: '' })
      expect(configs.get(s.state)?.auxiliary).toMatchObject({ side_task: { provider: 'auto', model: '' }, gone_task: { provider: 'auto', model: '' }, goal_judge: pinned, free_only: true })
      expect((await json(await s.get('/api/model/auxiliary'))).unlisted_overrides).toBe(false)
      expect(await task('side_task')).toMatchObject({ is_auto: true, value_label: opusLabel })

      mkdirSync(profileHome, { recursive: true })
      writeFileSync(join(profileHome, 'config.yaml'), '# seed\n')
      configs.set(profileHome, { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' } })
      sidecar.respond('profiles.list', () => ({ profiles: [{ name: 'default', path: s.state, is_default: true, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 }, { name: 'plugless', path: profileHome, is_default: false, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 }] }))
      s.deps.profiles.invalidate()
      const cookie = ((await post(s, '/api/profile/switch', { name: 'plugless' })).headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      expect(await task('side_task', { cookie })).toBeUndefined()
      res = await post(s, '/api/model/set', { scope: 'auxiliary', task: 'side_task', provider: 'anthropic', model: 'claude-sonnet-4-6' }, { cookie })
      expect(res.status).toBe(400)
      expect(configs.get(profileHome)?.auxiliary).toBeUndefined()

      // An Agent that cannot list its slots gets the static built-ins, and nothing else is assignable.
      sidecar.respond('aux.tasks', () => { throw new SidecarError('no slot list', { condition: 'sidecar_error' }) })
      const fallback = await read()
      expect(fallback.find((t) => t.task === 'vision')).toMatchObject({ inherit_from: null, reasoning_effort: null })
      const before = JSON.stringify(configs.get(s.state))
      for (const key of ['side_task', 'web_extract', 'skills_hub']) {
        expect(fallback.find((t) => t.task === key)).toBeUndefined()
        expect((await post(s, '/api/model/set', { scope: 'auxiliary', task: key, provider: 'anthropic', model: 'claude-sonnet-4-6' })).status).toBe(400)
      }
      expect(JSON.stringify(configs.get(s.state))).toBe(before)
      // Without the Agent's word on which keys it owns, Reset All leaves every unlisted block alone.
      reset({ ...configs.get(s.state), auxiliary: { ...dictOf(configs.get(s.state)?.auxiliary), gone_task: pinned } })
      expect((await post(s, '/api/model/set', { scope: 'auxiliary', task: '__reset__', provider: 'auto', model: '' })).status).toBe(200)
      expect((configs.get(s.state)?.auxiliary as Json).gone_task).toEqual(pinned)
    } finally {
      sidecar.respond('aux.tasks', undefined)
      sidecar.respond('profiles.list', () => ({ profiles: [{ name: 'default', path: s.state, is_default: true, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 }] }))
      s.deps.profiles.invalidate()
      configs.delete(profileHome)
      if (saved) reset(saved)
    }
  })

  it.each(['current', 'unavailable', 'legacy'] as const)('Reset All removes retired auxiliary blocks and restores only listed legacy slots (%s)', async (listing) => {
    const saved = configs.get(s.state)
    const { tasks, reserved } = loadSidecarFixtures().get('aux.tasks')![0]!.result as SidecarResult<'aux.tasks'>
    const retired = ['session_search', 'web_extract', 'skills_hub']
    const legacySkillsHub = { key: 'skills_hub', label: 'Skills hub', description: 'skills search/install', inherit_from: null, reasoning_effort: '', effective: null, takes_reasoning: true }
    const listed = listing === 'legacy'
      ? [...tasks.filter((t) => !retired.includes(t.key)), legacySkillsHub]
      : tasks.filter((t) => !retired.includes(t.key))
    const pinned = { provider: 'anthropic', model: 'claude-opus-4-7', base_url: 'https://retired.test/v1', reasoning_effort: 'high' }
    configs.set(s.state, { ...saved, auxiliary: { vision: pinned, ...Object.fromEntries(retired.map((key) => [key, pinned])) } })
    s.deps.agentConfig.invalidate()
    sidecar.respond('aux.tasks', () => {
      if (listing === 'unavailable') throw new SidecarError('no slot list', { condition: 'sidecar_error' })
      return { tasks: listed, reserved }
    })
    try {
      const res = await post(s, '/api/model/set', { scope: 'auxiliary', task: '__reset__', provider: 'auto', model: '' })
      expect(res.status).toBe(200)
      const auxiliary = configs.get(s.state)?.auxiliary as Json
      expect(auxiliary.vision).toEqual({ provider: 'auto', model: '' })
      for (const key of retired) {
        if (listing === 'legacy' && key === 'skills_hub') expect(auxiliary[key]).toEqual({ provider: 'auto', model: '' })
        else expect(auxiliary).not.toHaveProperty(key)
      }
    } finally {
      sidecar.respond('aux.tasks', undefined)
      if (saved) configs.set(s.state, saved)
      s.deps.agentConfig.invalidate()
    }
  })

  it('the delegation slot reads and writes the top-level delegation section, never auxiliary.delegation (TAL-1273)', async () => {
    const saved = configs.get(s.state)
    const reset = (config: Json): void => { configs.set(s.state, config); s.deps.agentConfig.invalidate(); s.deps.catalog.invalidate() }
    const { tasks: builtins, reserved } = loadSidecarFixtures().get('aux.tasks')![0]!.result as SidecarResult<'aux.tasks'>
    const row = { key: 'delegation', label: 'Delegation', description: 'subagent model (delegate_task)', inherit_from: null, reasoning_effort: '', effective: null, takes_reasoning: true }
    sidecar.respond('aux.tasks', () => ({ tasks: [...builtins.filter((t) => t.key !== 'delegation'), row], reserved }))
    const set = (provider: string, model: string): Promise<Response> => post(s, '/api/model/set', { scope: 'auxiliary', task: 'delegation', provider, model })
    const delegation = (): Json => dictOf(configs.get(s.state)?.delegation)
    reset({ model: { default: 'claude-sonnet-4-6', provider: 'anthropic' }, delegation: { max_iterations: 50 } })
    try {
      const tasks = (await json(await s.get('/api/model/auxiliary'))).tasks as { task: string; label: string; is_auto: boolean; provider: string }[]
      expect(tasks.at(-1)).toMatchObject({ task: 'delegation', label: 'Delegation', is_auto: true, provider: 'auto' })

      const res = await set('openrouter', 'x/model')
      expect(res.status).toBe(200)
      expect(delegation()).toMatchObject({ provider: 'openrouter', model: 'x/model', max_iterations: 50 })
      expect(configs.get(s.state)?.auxiliary).toBeUndefined()
      expect(((dictOf((await json(res)).auxiliary).tasks ?? []) as { task: string; is_auto: boolean; model: string }[]).find((t) => t.task === 'delegation')).toMatchObject({ is_auto: false, model: 'x/model' })

      // Inherit (Auto) stores empty strings, never the literal "auto" the Agent would resolve as a provider name.
      expect((await set('auto', '')).status).toBe(200)
      expect(delegation()).toMatchObject({ provider: '', model: '', base_url: '', max_iterations: 50 })

      // base_url outranks provider in the Agent's resolver, so a provider pick leaves the direct endpoint entirely.
      reset({ ...configs.get(s.state), delegation: { provider: 'custom', model: 'local-model', base_url: 'http://127.0.0.1:8000/v1', api_mode: 'chat_completions', max_iterations: 50 } })
      expect((await set('openrouter', 'x/model')).status).toBe(200)
      expect(delegation()).toEqual({ provider: 'openrouter', model: 'x/model', base_url: '', api_mode: '', max_iterations: 50 })

      // Reset All returns the subagent to inheriting the parent, as the Agent's picker does.
      expect((await post(s, '/api/model/set', { scope: 'auxiliary', task: '__reset__', provider: 'auto', model: '' })).status).toBe(200)
      expect(delegation()).toMatchObject({ provider: '', model: '', base_url: '', api_mode: '' })
      expect(dictOf(configs.get(s.state)?.auxiliary).delegation).toBeUndefined()
    } finally {
      sidecar.respond('aux.tasks', undefined)
      if (saved) reset(saved)
    }
  })

  describe('model-slot credentials stay with the endpoint they were saved for (TAL-2294)', () => {
    // Shared with the sidecar's real-Agent check (tests/test_route_credentials.py), which resolves these saved blocks.
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../sidecar/tests/fixtures/route-credential-switch.json'), 'utf8')) as { before: Json; writes: Json[]; switched: Json; reset: Json }
    const reset = (config: Json): void => { configs.set(s.state, structuredClone(config)); s.deps.agentConfig.invalidate(); s.deps.catalog.invalidate() }
    const routes = (): Json => { const c = configs.get(s.state) ?? {}; const aux = dictOf(c.auxiliary); return { model: c.model, auxiliary: { vision: aux.vision, compression: aux.compression }, delegation: c.delegation } }
    let saved: Json | undefined
    beforeEach(() => { saved = configs.get(s.state) })
    afterEach(() => { if (saved) reset(saved) })

    it('a provider change and Reset All drop the old endpoint\'s keys and key pointers; a key entered with the change is kept', async () => {
      reset(fixture.before)
      for (const write of fixture.writes) expect((await post(s, '/api/model/set', write)).status, JSON.stringify(write)).toBe(200)
      expect(routes()).toEqual(fixture.switched)
      reset(fixture.before)
      expect((await post(s, '/api/model/set', { scope: 'auxiliary', task: '__reset__', provider: 'auto', model: '' })).status).toBe(200)
      expect(routes()).toEqual(fixture.reset)
    })

    it('a model-only edit, a re-spelt URL and a bare custom path on one origin keep the key; another origin or named provider drops it', async () => {
      const key = { api_key: 'synthetic-old-key', key_env: 'OLD_KEY', api_mode: 'chat_completions' }
      const endpoint = 'https://old.invalid/v1'
      const keyed = { provider: 'custom', model: 'old-model', base_url: endpoint, ...key }
      const customProviders = [{ name: 'alpha', base_url: endpoint }, { name: 'beta', base_url: endpoint }]
      const cases: [string, Json, Json, Json][] = [
        ['model-only edit', keyed, { model: 'new-model' }, { ...keyed, model: 'new-model' }],
        ['re-spelt URL', keyed, { advanced: { base_url: 'HTTPS://OLD.INVALID:443/v1/' } }, { ...keyed, base_url: 'HTTPS://OLD.INVALID:443/v1' }],
        ['bare custom path on one origin', keyed, { advanced: { base_url: 'https://old.invalid/v2' } }, { ...keyed, base_url: 'https://old.invalid/v2' }],
        ['bare custom on another origin', keyed, { advanced: { base_url: 'https://new.invalid/v1' } }, { provider: 'custom', model: 'old-model', base_url: 'https://new.invalid/v1' }],
        ['another named provider on the same endpoint', { ...keyed, provider: 'custom:alpha' }, { provider: 'custom:beta' }, { provider: 'custom:beta', model: 'old-model', base_url: endpoint }],
      ]
      for (const [name, before, write, expected] of cases) {
        reset({ custom_providers: customProviders, auxiliary: { vision: before } })
        const res = await post(s, '/api/model/set', { scope: 'auxiliary', task: 'vision', provider: 'custom', model: 'old-model', ...write })
        expect(res.status, name).toBe(200)
        expect(dictOf(configs.get(s.state)?.auxiliary).vision, name).toEqual(expected)
      }
      reset({ model: { provider: 'custom', default: 'old-model', base_url: endpoint, ...key }, delegation: keyed })
      expect((await post(s, '/api/model/set', { scope: 'main', provider: 'custom', model: 'new-model' })).status).toBe(200)
      expect((await post(s, '/api/model/set', { scope: 'auxiliary', task: 'delegation', provider: 'custom', model: 'new-model' })).status).toBe(200)
      expect(configs.get(s.state)).toMatchObject({ model: { default: 'new-model', base_url: endpoint, ...key }, delegation: { model: 'new-model', base_url: endpoint, ...key } })
    })
  })

  describe('auxiliary reasoning: server-supported efforts, explicit vs inherited, effort-only and combined writes, reconciliation, rejection, and reset (TAL-1285)', () => {
    interface Reasoning { saved: string | null; effective: string | null; inherited: boolean; default_source: string; options: string[]; unavailable: string | null }
    interface Task { task: string; provider: string; model: string; reasoning: Reasoning }
    const reset = (config: Json): void => { configs.set(s.state, config); s.deps.agentConfig.invalidate(); s.deps.catalog.invalidate() }
    const read = async (): Promise<Record<string, Task>> => Object.fromEntries(((await json(await s.get('/api/model/auxiliary'))).tasks as Task[]).map((t) => [t.task, t]))
    const set = (body: Json): Promise<Response> => post(s, '/api/model/set', { scope: 'auxiliary', ...body })
    const aux = (): Json => dictOf(configs.get(s.state)?.auxiliary)
    const efforts: Record<string, string[]> = { 'claude-opus-4-7': ['low', 'medium', 'high'], 'claude-sonnet-4-6': ['low', 'medium', 'high'], 'small-model': ['low', 'high'] }
    const FULL = ['low', 'medium', 'high', 'none']
    const MAIN = { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' }, agent: { reasoning_effort: 'high' } }
    const pinnedCompression = (effort: string): Json => ({ ...MAIN, auxiliary: { compression: { provider: 'anthropic', model: 'claude-opus-4-7', reasoning_effort: effort } }, delegation: { max_iterations: 50 } })
    let effortReads = 0
    let saved: Json | undefined
    beforeEach(() => {
      saved = configs.get(s.state)
      effortReads = 0
      sidecar.respond('models.reasoning_efforts', (params) => { effortReads += 1; return { efforts: efforts[params.model] ?? [], supports_reasoning: params.model in efforts } })
      reset(pinnedCompression('medium'))
    })
    afterEach(() => {
      sidecar.respond('aux.tasks', undefined)
      sidecar.respond('models.reasoning_efforts', (params) => ({ efforts: params.model.startsWith('claude') ? ['low', 'medium', 'high'] : [], supports_reasoning: params.model.startsWith('claude') }))
      if (saved) reset(saved)
    })

    it('reads an explicit override, an inherited default, slots the Agent says ignore an effort, and delegation\'s parent default', async () => {
      const tasks = await read()
      expect(tasks.compression!.reasoning).toEqual({ saved: 'medium', effective: '', inherited: false, default_source: 'provider', options: FULL, unavailable: null })
      expect(tasks.title_generation!.reasoning).toMatchObject({ saved: null, inherited: true, default_source: 'provider', options: FULL, unavailable: null })
      expect(tasks.review!.reasoning).toMatchObject({ options: [], unavailable: 'slot' })
      expect(tasks.memory_query_rewrite!.reasoning).toMatchObject({ options: [], unavailable: 'slot' })
      expect(tasks.delegation!.reasoning).toMatchObject({ saved: null, inherited: true, default_source: 'parent', options: FULL })
    })

    it('reads each distinct route\'s capability once per listing: the pinned Opus route and the main Sonnet route', async () => {
      await read()
      effortReads = 0
      await read()
      expect(effortReads).toBe(2)
    })

    it('an effort-only write keeps the route; the global chat effort, the main model and the other slots stay as they were', async () => {
      expect((await set({ task: 'compression', reasoning_effort: 'high' })).status).toBe(200)
      expect(aux().compression).toEqual({ provider: 'anthropic', model: 'claude-opus-4-7', reasoning_effort: 'high' })
      expect(configs.get(s.state)?.agent).toEqual({ reasoning_effort: 'high' })
      expect(configs.get(s.state)?.model).toEqual({ default: 'claude-sonnet-4-6', provider: 'anthropic' })
      expect(Object.keys(aux())).toEqual(['compression'])
    })

    it('rejects unsupported combinations and writes nothing, including a route change that carries a bad effort', async () => {
      const before = JSON.stringify(configs.get(s.state))
      for (const bad of [
        { task: 'compression', reasoning_effort: 'xhigh' },
        { task: 'compression', reasoning_effort: 'bogus' },
        { task: 'review', reasoning_effort: 'low' },
        { task: 'compression', provider: 'openrouter', model: 'plain-model', reasoning_effort: 'low' },
      ]) expect((await set(bad)).status, JSON.stringify(bad)).toBe(400)
      expect(JSON.stringify(configs.get(s.state))).toBe(before)
    })

    it('a route change keeps a supported effort, steps an unsupported one down the ladder, and clears it when the model has no control', async () => {
      reset(pinnedCompression('high'))
      expect((await set({ task: 'compression', provider: 'openai', model: 'small-model' })).status).toBe(200)
      expect(aux().compression).toEqual({ provider: 'openai', model: 'small-model', reasoning_effort: 'high' })
      expect((await set({ task: 'compression', provider: 'anthropic', model: 'claude-opus-4-7', reasoning_effort: 'medium' })).status).toBe(200)
      expect((await set({ task: 'compression', provider: 'openai', model: 'small-model' })).status).toBe(200)
      expect(aux().compression).toEqual({ provider: 'openai', model: 'small-model', reasoning_effort: 'low' })
      const res = await set({ task: 'compression', provider: 'openrouter', model: 'plain-model' })
      expect(aux().compression).toEqual({ provider: 'openrouter', model: 'plain-model' })
      expect(tasksFrom(await json(res)).compression!.reasoning).toMatchObject({ saved: null, options: [], unavailable: 'model' })
    })

    it('model and effort persist together; null clears the override and keeps the route; Auto keeps an effort the main model supports', async () => {
      expect((await set({ task: 'title_generation', provider: 'openai', model: 'small-model', reasoning_effort: 'high' })).status).toBe(200)
      expect(aux().title_generation).toEqual({ provider: 'openai', model: 'small-model', reasoning_effort: 'high' })
      const res = await set({ task: 'title_generation', reasoning_effort: null })
      expect(aux().title_generation).toEqual({ provider: 'openai', model: 'small-model' })
      expect(tasksFrom(await json(res)).title_generation!.reasoning).toMatchObject({ saved: null, inherited: true })
      expect((await set({ task: 'title_generation', reasoning_effort: 'low' })).status).toBe(200)
      expect((await set({ task: 'title_generation', provider: 'auto', model: '' })).status).toBe(200)
      expect(aux().title_generation).toEqual({ provider: 'auto', model: '', reasoning_effort: 'low' })
    })

    it('the delegation slot\'s effort lives in the top-level section, never auxiliary.delegation', async () => {
      expect((await set({ task: 'delegation', reasoning_effort: 'low' })).status).toBe(200)
      expect(configs.get(s.state)?.delegation).toEqual({ max_iterations: 50, reasoning_effort: 'low' })
      expect(aux().delegation).toBeUndefined()
    })

    it('Reset All returns every slot to Auto and clears every saved effort', async () => {
      reset({ ...MAIN, auxiliary: { compression: { provider: 'anthropic', model: 'claude-opus-4-7', reasoning_effort: 'medium' }, title_generation: { provider: 'auto', model: '', reasoning_effort: 'low' } }, delegation: { max_iterations: 50, reasoning_effort: 'low' } })
      expect((await set({ task: '__reset__', provider: 'auto', model: '' })).status).toBe(200)
      expect(aux()).toMatchObject({ compression: { provider: 'auto', model: '' }, title_generation: { provider: 'auto', model: '' } })
      expect(Object.values(aux()).some((entry) => 'reasoning_effort' in dictOf(entry))).toBe(false)
      expect('reasoning_effort' in dictOf(configs.get(s.state)?.delegation)).toBe(false)
      expect(Object.values(await read()).every((t) => t.reasoning.inherited)).toBe(true)
    })

    it('an inheriting task leaving its pin for Auto is checked against the slot it now inherits, not the listing\'s stale pinned route', async () => {
      const { tasks: builtins, reserved } = loadSidecarFixtures().get('aux.tasks')![0]!.result as SidecarResult<'aux.tasks'>
      const sideTask = { key: 'side_task', label: 'Side model', description: 'side summaries', inherit_from: 'compression', reasoning_effort: 'high', effective: { provider: 'anthropic', model: 'claude-opus-4-7', base_url: '' }, takes_reasoning: true }
      sidecar.respond('aux.tasks', () => ({ tasks: [...builtins, sideTask], reserved }))
      reset({ ...MAIN, auxiliary: { compression: { provider: 'openrouter', model: 'plain-model' }, side_task: { provider: 'anthropic', model: 'claude-opus-4-7', reasoning_effort: 'high' } } })
      expect((await set({ task: 'side_task', provider: 'auto', model: '', reasoning_effort: 'high' })).status).toBe(400)
      expect(aux().side_task).toEqual({ provider: 'anthropic', model: 'claude-opus-4-7', reasoning_effort: 'high' })
      expect((await set({ task: 'side_task', provider: 'auto', model: '' })).status).toBe(200)
      expect(aux().side_task).toEqual({ provider: 'auto', model: '' })
    })

    it('when the Agent cannot say which levels a route takes, nothing is offered or accepted, and a route change keeps the saved effort', async () => {
      sidecar.respond('models.reasoning_efforts', () => { throw new SidecarError('no capability', { condition: 'sidecar_error' }) })
      expect((await read()).compression!.reasoning).toMatchObject({ saved: 'medium', options: [], unavailable: 'agent' })
      expect((await set({ task: 'compression', reasoning_effort: 'low' })).status).toBe(400)
      expect((await set({ task: 'compression', provider: 'anthropic', model: 'claude-sonnet-4-6' })).status).toBe(200)
      expect(aux().compression).toEqual({ provider: 'anthropic', model: 'claude-sonnet-4-6', reasoning_effort: 'medium' })
    })
  })

  it('auxiliary reads start the delegation, slot and reasoning reads together instead of one after another (TAL-1285)', async () => {
    const registry = loadSidecarFixtures().get('aux.delegation')![0]!.result as SidecarResult<'aux.delegation'>
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    sidecar.respond('aux.delegation', async () => { await held; return registry })
    try {
      s.deps.agentConfig.invalidate()
      sidecar.calls.length = 0
      const pending = s.get('/api/model/auxiliary')
      // While the delegation registry is held, the Agent's slot list and each route's reasoning levels are already being read.
      await vi.waitFor(() => { expect(sidecar.calls.map((c) => c.method)).toEqual(expect.arrayContaining(['aux.delegation', 'aux.tasks', 'models.reasoning_efforts'])) }, { timeout: 2_000 })
      expect(sidecar.calls.filter((c) => c.method === 'aux.tasks')).toHaveLength(1)
      release()
      expect((await pending).status).toBe(200)
    } finally {
      release()
      sidecar.respond('aux.delegation', undefined)
    }
  })

  it('a renamed root profile (is_default from the Agent) is a root alias for switching, home lookup, and session visibility', async () => {
    sidecar.respond('profiles.list', () => ({ profiles: [{ name: 'kinni', path: s.state, is_default: true, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 }] }))
    s.deps.profiles.invalidate()
    const sid = String(((await json(await post(s, '/api/session/new', {}))).session as Json).session_id)
    let res = await post(s, '/api/profile/switch', { name: 'kinni' })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ active: 'kinni', is_default: true })
    expect(s.deps.isRootProfile('kinni')).toBe(true)
    expect(s.deps.profileHome('kinni')).toBe(s.state)
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    expect(cookie).toMatch(/^hermes_profile=kinni/)
    res = await s.get('/api/profile/active', { headers: { cookie } })
    expect(await json(res)).toMatchObject({ name: 'kinni', is_default: true, path: s.state })
    // Rows tagged `default` stay visible under the alias.
    res = await s.get(`/api/session?session_id=${sid}`, { headers: { cookie } })
    expect(res.status).toBe(200)
    expect(((await json(await s.get('/api/sessions', { headers: { cookie } }))).active_profile)).toBe('kinni')
    sidecar.respond('profiles.list', () => ({ profiles: [{ name: 'default', path: s.state, is_default: true, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 }] }))
    s.deps.profiles.invalidate()
  })

  it('TAL-213: each profile row ships its own Bot Mode identity and canonical Bot Chat, and none for a profile without them', async () => {
    const chat = { session_id: 'scout-root', tip_session_id: 'scout-tip' }
    const restore = sidecar.responderFor('profiles.list')
    sidecar.respond('profiles.list', () => ({ profiles: [
      { name: 'default', path: s.state, is_default: true, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 },
      { name: 'scout', path: join(s.state, 'profiles', 'scout'), is_default: false, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0, display_name: 'Research lead', description: 'Finds sources.', has_avatar: true, canonical_session: chat },
    ] }))
    s.deps.profiles.invalidate()
    try {
      const rows = (await json(await s.get('/api/profiles'))).profiles as Json[]
      expect(rows.find((p) => p.name === 'scout')).toMatchObject({ display_name: 'Research lead', description: 'Finds sources.', has_avatar: true, canonical_session: chat })
      expect(rows.find((p) => p.name === 'default')).toMatchObject({ display_name: '', description: '', has_avatar: false, canonical_session: null })
    } finally {
      sidecar.respond('profiles.list', restore)
      s.deps.profiles.invalidate()
    }
  })

  it('TAL-819: each profile row counts the skill and memory writes staged for approval', async () => {
    const pending = join(s.state, 'pending')
    mkdirSync(join(pending, 'skills'), { recursive: true })
    mkdirSync(join(pending, 'memory'), { recursive: true })
    writeFileSync(join(pending, 'skills', 'aaaa1111.json'), '{}')
    writeFileSync(join(pending, 'memory', 'bbbb2222.json'), '{}')
    writeFileSync(join(pending, 'memory', 'bbbb2222.json.tmp'), '{}')
    const restore = sidecar.responderFor('profiles.list')
    sidecar.respond('profiles.list', () => ({ profiles: [
      { name: 'default', path: s.state, is_default: true, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 },
      { name: 'scout', path: join(s.state, 'profiles', 'scout'), is_default: false, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 },
    ] }))
    s.deps.profiles.invalidate()
    try {
      let rows = (await json(await s.get('/api/profiles'))).profiles as Json[]
      expect(rows.map((p) => [p.name, p.pending_writes])).toEqual([['default', 2], ['scout', 0]])
      rmSync(pending, { recursive: true, force: true })
      rows = (await json(await s.get('/api/profiles'))).profiles as Json[]
      expect(rows.map((p) => [p.name, p.pending_writes])).toEqual([['default', 0], ['scout', 0]])
    } finally {
      rmSync(pending, { recursive: true, force: true })
      sidecar.respond('profiles.list', restore)
      s.deps.profiles.invalidate()
    }
  })

  it('TAL-2143: the profile list counts its visible profiles and their running gateways, and names the active one, and classifies each gateway', async () => {
    const restore = sidecar.responderFor('profiles.list')
    const row = (name: string, visible: boolean, gateway_running: boolean) => ({ name, path: join(s.state, 'profiles', name), is_default: false, gateway_running, model: null, provider: null, has_env: false, visible, skill_count: 0, enabled_skills: 0, total_skills: 0 })
    sidecar.respond('profiles.list', () => ({ profiles: [
      { ...row('default', true, true), path: s.state, is_default: true },
      row('scout', true, false),
      row('ghost', false, true),
    ] }))
    s.deps.profiles.invalidate()
    try {
      const body = await json(await s.get('/api/profiles'))
      expect(body.summary).toEqual({ total: 2, gateways_running: 1, active_name: 'default' })
      expect((body.profiles as Json[]).map((p) => [p.name, p.gateway_state])).toEqual([['default', 'ok'], ['scout', 'idle'], ['ghost', 'ok']])
      // Each row says whether it runs on the default model and whether its name differs from the name shown.
      sidecar.respond('profiles.list', () => ({ profiles: [
        { ...row('default', true, true), path: s.state, is_default: true, display_name: 'Writer', model: 'claude-sonnet-4-6', provider: null },
        { ...row('scout', true, false), display_name: 'scout' },
        { ...row('plain', true, false), provider: 'anthropic' },
        { ...row('custom', true, false), provider: 'constructor' },
      ] }))
      s.deps.profiles.invalidate()
      const response = await s.get('/api/profiles')
      expect(response.status).toBe(200)
      const rows = (await json(response)).profiles as Json[]
      expect(rows.map((p) => [p.name, p.uses_default_model, p.name_differs])).toEqual([['default', false, true], ['scout', true, false], ['plain', false, false], ['custom', false, false]])
      expect(rows.map((p) => [p.name, p.model_label, p.provider_label])).toEqual([
        ['default', 'Claude Sonnet 4.6', null],
        ['scout', null, null],
        ['plain', null, 'Anthropic'],
        ['custom', null, 'Constructor'],
      ])
      sidecar.respond('profiles.list', () => ({ profiles: [{ ...row('default', true, true), path: s.state, is_default: true, display_name: 'Writer' }] }))
      s.deps.profiles.invalidate()
      expect((await json(await s.get('/api/profiles'))).summary).toMatchObject({ active_name: 'Writer' })
    } finally {
      sidecar.respond('profiles.list', restore)
      s.deps.profiles.invalidate()
    }
  })

  describe('profiles list/active/switch/create/delete go through the sidecar and set the profile cookie', () => {
    const home = (name: string): string => join(s.state, 'profiles', name)
    const created = (name: string): { profile: never } => ({ profile: row(name, { path: home(name) }) as never })
    let saved: { list: ReturnType<FakeSidecar['responderFor']>; create: ReturnType<FakeSidecar['responderFor']>; remove: ReturnType<FakeSidecar['responderFor']> }
    beforeEach(() => {
      saved = { list: sidecar.responderFor('profiles.list'), create: sidecar.responderFor('profiles.create'), remove: sidecar.responderFor('profiles.delete') }
      sidecar.respond('profiles.create', (params) => created(params.name))
    })
    afterEach(() => {
      sidecar.respond('profiles.list', saved.list)
      sidecar.respond('profiles.create', saved.create)
      sidecar.respond('profiles.delete', saved.remove)
      s.deps.profiles.invalidate()
    })

    it('lists the default profile as the active one', async () => {
      const res = await s.get('/api/profiles')
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body.active).toBe('default')
      expect(body.single_profile_mode).toBe(false)
      expect((body.profiles as Json[])[0]).toMatchObject({ name: 'default', is_active: true, is_default: true })
      const active = await json(await s.get('/api/profile/active'))
      expect(active).toMatchObject({ name: 'default', is_default: true, path: s.state })
      expect(typeof active.default_workspace).toBe('string')
    })

    it('switch refuses a missing name and an unknown profile', async () => {
      expect((await post(s, '/api/profile/switch', {})).status).toBe(400)
      expect((await post(s, '/api/profile/switch', { name: 'ghost' })).status).toBe(404)
    })

    it('switch to a listed profile answers it as active and sets the profile cookie', async () => {
      mkdirSync(home('alpha'), { recursive: true })
      sidecar.respond('profiles.list', () => ({ profiles: [row('default', { path: s.state, is_default: true }), row('alpha', { path: home('alpha'), model: 'm', provider: 'p', skill_count: 1, enabled_skills: 1, total_skills: 2 })] as never }))
      const res = await post(s, '/api/profile/switch', { profile: 'alpha' })
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body.active).toBe('alpha')
      expect(body.is_default).toBe(false)
      expect((body.profiles as Json[]).find((p) => p.name === 'alpha')).toMatchObject({ is_active: true })
      expect(res.headers.get('set-cookie')).toContain('hermes_profile=')
    })

    it('create refuses an invalid name and a non-HTTP base URL', async () => {
      expect((await post(s, '/api/profile/create', { name: 'Bad Name' })).status).toBe(400)
      expect((await post(s, '/api/profile/create', { name: 'beta', base_url: 'ftp://x' })).status).toBe(400)
    })

    it('create writes the key to the new profile\'s .env and its model to its config', async () => {
      const res = await post(s, '/api/profile/create', { name: 'beta', api_key: 'sk-beta-12345', model_provider: 'anthropic', default_model: '@anthropic:claude-sonnet-4-6' })
      expect(res.status).toBe(200)
      expect((await json(res)).ok).toBe(true)
      expect(loadEnvFile(join(home('beta'), '.env')).ANTHROPIC_API_KEY).toBe('sk-beta-12345')
      expect(configs.get(home('beta'))?.model).toEqual({ default: 'claude-sonnet-4-6', provider: 'anthropic' })
    })

    it('create refuses a model its provider does not offer', async () => {
      const res = await post(s, '/api/profile/create', { name: 'gamma', default_model: 'not-a-model', model_provider: 'anthropic' })
      expect(res.status).toBe(400)
      expect((await json(res)).error).toContain('not available for provider')
    })

    it('delete refuses the default profile', async () => {
      expect((await post(s, '/api/profile/delete', { name: 'default' })).status).toBe(400)
    })

    it('delete removes a profile through the sidecar', async () => {
      expect((await post(s, '/api/profile/create', { name: 'beta' })).status).toBe(200)
      expect(await json(await post(s, '/api/profile/delete', { name: 'beta' }))).toEqual({ ok: true, name: 'beta' })
      expect(sidecar.calls.some((c) => c.method === 'profiles.delete' && (c.params as Json).name === 'beta')).toBe(true)
    })

    // A delete issued while the same profile is still being created waits for the creation (sidecar create and the
    // follow-up config/env writes) to finish, so it removes a fully configured home rather than a half-built one.
    it('a delete issued while the same profile is being created waits for the creation to finish', async () => {
      const order: string[] = []
      let finishCreate: () => void = () => undefined
      sidecar.respond('profiles.create', (params) => new Promise((resolve) => { finishCreate = () => { order.push('created'); resolve(created(params.name)) } }))
      sidecar.respond('profiles.delete', (params) => { order.push('deleted'); rmSync(home(params.name), { recursive: true, force: true }); return { ok: true } })
      const creating = post(s, '/api/profile/create', { name: 'delta', api_key: 'sk-delta-12345', model_provider: 'anthropic', default_model: '@anthropic:claude-sonnet-4-6' })
      await until(() => sidecar.calls.some((c) => c.method === 'profiles.create' && (c.params as Json).name === 'delta'))
      // Work in flight on the profile when the delete is admitted: a delete that checked for it then, instead of after
      // the creation, would refuse. The delete joins the profile's lifecycle chain in the turn it is admitted.
      const inFlight = s.deps.profileActivity('delta')
      const admitted = vi.spyOn(s.deps.profiles, 'delete')
      const deleting = post(s, '/api/profile/delete', { name: 'delta' })
      await until(() => admitted.mock.calls.length === 1)
      await settle()
      expect(order).toEqual([])
      inFlight()
      finishCreate()
      expect((await creating).status).toBe(200)
      expect(configs.get(home('delta'))?.model).toEqual({ default: 'claude-sonnet-4-6', provider: 'anthropic' })
      expect(await json(await deleting)).toEqual({ ok: true, name: 'delta' })
      expect(order).toEqual(['created', 'deleted'])
    })

    it('TAL-2656: a create shares keys only when asked and answers what it inherited and bounded, redacted warnings', async () => {
      const fixture = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/profile-create.json', import.meta.url), 'utf8')) as { request: Json; sidecar_provisioning: Json; response: Json }
      sidecar.respond('profiles.list', () => ({ profiles: [row('default', { path: s.state, is_default: true })] as never }))
      s.deps.profiles.invalidate()
      expect((await json(await s.get('/api/profiles'))).inherit_credentials_available).toBe(true)
      sidecar.respond('profiles.create', (params) => ({ ...created(params.name), provisioning: fixture.sidecar_provisioning as never }))
      const res = await post(s, '/api/profile/create', fixture.request)
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(sidecar.calls.findLast((c) => c.method === 'profiles.create')?.params).toMatchObject(fixture.request)
      expect({ warnings: body.warnings, inherited: body.inherited }).toEqual(fixture.response)
      expect(ProfileCreateResultSchema.safeParse(body).success).toBe(true)
      sidecar.respond('profiles.create', (params) => ({ ...created(params.name), provisioning: { warnings: [], inherited: ['keys', 'model'] } }))
      const picked = await json(await post(s, '/api/profile/create', { name: 'picked', inherit_credentials: true, default_model: '@anthropic:claude-sonnet-4-6', model_provider: 'anthropic' }))
      expect(picked.inherited, 'an explicit model replaces the inherited one').toEqual(['keys'])
      sidecar.respond('profiles.create', (params) => created(params.name))
      const plain = await json(await post(s, '/api/profile/create', { name: 'plain2' }))
      expect(sidecar.calls.findLast((c) => c.method === 'profiles.create')?.params).not.toHaveProperty('inherit_credentials')
      expect(plain).not.toHaveProperty('warnings')
      expect(plain).not.toHaveProperty('inherited')
    })

    it('TAL-2656: a create whose answer was lost after the home was made keeps the profile and warns, without a second create', async () => {
      // As `SidecarClient` after an exit: restarting, so every later call is refused until it is ready again. Like it, the
      // fake gives up on a create the server set a deadline: one still provisioning must never be cut short.
      const exit = (params: { name: string }, _emit: unknown, opts: { timeoutMs?: number }) => {
        if (opts.timeoutMs !== 0) throw new SidecarError('sidecar call profiles.create timed out', { condition: 'sidecar_timeout' })
        mkdirSync(home(params.name), { recursive: true }); sidecar.status = 'restarting'; throw new SidecarError('sidecar exited', { condition: 'sidecar_unavailable' })
      }
      sidecar.respond('profiles.create', exit)
      const creates = () => sidecar.calls.filter((c) => c.method === 'profiles.create').length
      const before = creates()
      try {
        const res = await post(s, '/api/profile/create', { name: 'lost' })
        expect(res.status).toBe(200)
        const body = await json(res)
        expect((body.profile as Json).name).toBe('lost')
        expect(body.warnings).toEqual(['The profile was created, but its setup did not report back: sidecar exited'])
        // Requested settings cannot be written while the sidecar restarts: the answer says to retry, and the retry applies
        // them to the profile already made instead of creating it again.
        sidecar.status = 'ready'
        sidecar.respond('profiles.create', exit)
        const pending = await post(s, '/api/profile/create', { name: 'keyed', api_key: 'sk-synthetic-key' })
        expect(pending.status).toBe(500)
        expect(String((await json(pending)).error)).toContain('retry the create to apply the settings')
        sidecar.status = 'ready'
        expect((await post(s, '/api/profile/create', { name: 'keyed', api_key: 'sk-synthetic-key' })).status).toBe(200)
        expect(creates() - before, 'neither the lost create nor its retry ran a second sidecar create').toBe(2)
      } finally {
        sidecar.status = 'ready'
      }
      // Any other failure is the sidecar's answer, never a lost one, even with the home on disk.
      sidecar.respond('profiles.create', (params) => { mkdirSync(home(params.name), { recursive: true }); throw new SidecarError('disk full', { condition: 'sidecar_error' }) })
      expect((await post(s, '/api/profile/create', { name: 'answered' })).status).toBe(400)
      // A refused create that made nothing stays a refusal.
      sidecar.respond('profiles.create', () => { throw new Error('This Hermes Agent cannot share keys and accounts with a new profile.') })
      expect((await post(s, '/api/profile/create', { name: 'refused', inherit_credentials: true })).status).toBe(400)
    })

    // The deletion tombstone survives a failed recreation: a stale-cookie write is still refused afterwards, and only
    // a fully successful recreation lifts it.
    it('a deleted profile stays refused after a failed recreation until a recreation succeeds', async () => {
      const omegaCookie = 'hermes_profile=omega'
      expect((await post(s, '/api/profile/create', { name: 'omega' })).status).toBe(200)
      expect((await post(s, '/api/profile/delete', { name: 'omega' })).status).toBe(200)
      sidecar.respond('profiles.create', () => { throw new Error('disk full') })
      expect((await post(s, '/api/profile/create', { name: 'omega' })).status).toBe(400)
      const staleWrite = await post(s, '/api/model/set', { scope: 'main', model: '@anthropic:claude-sonnet-4-6', provider: 'anthropic' }, { cookie: omegaCookie })
      expect(staleWrite.status).toBe(404)
      sidecar.respond('profiles.create', (params) => created(params.name))
      mkdirSync(home('omega'), { recursive: true })
      expect((await post(s, '/api/profile/create', { name: 'omega' })).status).toBe(200)
      expect((await post(s, '/api/model/set', { scope: 'main', model: '@anthropic:claude-sonnet-4-6', provider: 'anthropic' }, { cookie: omegaCookie })).status).toBe(200)
    })
  })

  it('TAL-2176: a profile\'s avatar is served from its own assets, refused past them, and each row with one names its URL', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const assets = join(s.state, 'profiles', 'pix', 'assets')
    mkdirSync(assets, { recursive: true })
    writeFileSync(join(assets, 'avatar.png'), png)
    writeFileSync(join(assets, 'avatar.jpg'), 'jpeg bytes')
    const avatar = (name: string): Promise<Response> => s.get(`/api/profile/avatar?name=${encodeURIComponent(name)}`)
    let res = await avatar('pix')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type'), 'png comes first in the Agent\'s extension order').toBe('image/png')
    expect(res.headers.get('cache-control')).toBe('private, max-age=300')
    expect(Buffer.from(await res.arrayBuffer())).toEqual(png)
    rmSync(join(assets, 'avatar.png'))
    res = await avatar('pix')
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(await res.text()).toBe('jpeg bytes')
    rmSync(join(assets, 'avatar.jpg'))
    writeFileSync(join(assets, 'avatar.webp'), 'webp bytes')
    expect((await avatar('pix')).headers.get('content-type')).toBe('image/webp')
    // The root profile's avatar lives in the base home.
    mkdirSync(join(s.state, 'assets'), { recursive: true })
    writeFileSync(join(s.state, 'assets', 'avatar.png'), png)
    expect(Buffer.from(await (await avatar('default')).arrayBuffer())).toEqual(png)
    rmSync(join(s.state, 'assets'), { recursive: true, force: true })
    expect((await avatar('default')).status, 'no avatar').toBe(404)
    mkdirSync(join(s.state, 'profiles', 'bare'), { recursive: true })
    expect((await avatar('bare')).status, 'no avatar').toBe(404)
    // Names outside the profiles directory, and links leaving the profile's assets, are refused.
    const outside = tempDir('talaria-avatar-outside-')
    writeFileSync(join(outside, 'avatar.png'), png)
    mkdirSync(join(outside, 'assets'))
    writeFileSync(join(outside, 'assets', 'avatar.png'), png)
    symlinkSync(outside, join(s.state, 'profiles', 'escape'))
    for (const name of ['', '../escape', '..', 'Bad Name', 'escape']) expect((await avatar(name)).status, JSON.stringify(name)).toBe(400)
    mkdirSync(join(s.state, 'profiles', 'linked', 'assets'), { recursive: true })
    symlinkSync(join(outside, 'avatar.png'), join(s.state, 'profiles', 'linked', 'assets', 'avatar.png'))
    expect((await avatar('linked')).status, 'a symlinked avatar file').toBe(404)
    mkdirSync(join(s.state, 'profiles', 'linkdir'), { recursive: true })
    symlinkSync(outside, join(s.state, 'profiles', 'linkdir', 'assets'))
    expect((await avatar('linkdir')).status, 'a symlinked assets directory').toBe(404)
    // An avatar over 2 MB is refused before any bytes; exactly 2 MB is served.
    writeFileSync(join(assets, 'avatar.webp'), Buffer.alloc(2 * 1024 * 1024 + 1))
    expect((await avatar('pix')).status).toBe(403)
    writeFileSync(join(assets, 'avatar.webp'), Buffer.alloc(2 * 1024 * 1024))
    expect((await avatar('pix')).status).toBe(200)
    // Each listed row carries the URL exactly when the Agent saw an avatar.
    const restore = sidecar.responderFor('profiles.list')
    const row = (name: string, has_avatar: boolean | undefined) => ({ name, path: join(s.state, 'profiles', name), is_default: false, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0, ...(has_avatar === undefined ? {} : { has_avatar }) })
    sidecar.respond('profiles.list', () => ({ profiles: [{ ...row('default', false), path: s.state, is_default: true }, row('pix', true), row('bare', undefined), row('a-b_c', true)] }))
    s.deps.profiles.invalidate()
    try {
      const rows = (await json(await s.get('/api/profiles'))).profiles as Json[]
      expect(rows.map((p) => [p.name, p.avatar_url])).toEqual([['default', undefined], ['pix', './api/profile/avatar?name=pix'], ['bare', undefined], ['a-b_c', './api/profile/avatar?name=a-b_c']])
    } finally {
      sidecar.respond('profiles.list', restore)
      s.deps.profiles.invalidate()
      rmSync(join(s.state, 'profiles', 'escape'))
      for (const name of ['pix', 'bare', 'linked', 'linkdir']) rmSync(join(s.state, 'profiles', name), { recursive: true, force: true })
    }
  })

  it('TAL-2176: in isolated profile mode only the pinned profile\'s avatar is read, from its own home', () => {
    const home = tempDir('talaria-avatar-isolated-')
    mkdirSync(join(home, 'assets'))
    writeFileSync(join(home, 'assets', 'avatar.png'), 'pinned')
    mkdirSync(join(home, 'profiles', 'other', 'assets'), { recursive: true })
    writeFileSync(join(home, 'profiles', 'other', 'assets', 'avatar.png'), 'other')
    const service = new ProfileService({ sidecar: () => null, baseHome: home, isolatedProfileMode: () => true, isolatedProfileName: () => 'scout' } as never)
    expect(service.avatar('scout')).toEqual({ type: 'image/png', bytes: Buffer.from('pinned') })
    for (const name of ['other', 'default']) expect(() => service.avatar(name)).toThrow(expect.objectContaining({ status: 403 }))
  })

  it('profile update validates its fields, writes through profiles.set_meta, and waits behind a delete of the same profile (TAL-2093)', async () => {
    const row = (name: string, extra: Json = {}): Json => ({ name, path: join(s.state, 'profiles', name), is_default: false, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0, ...extra })
    const writes: Json[] = []
    sidecar.respond('profiles.set_meta', (params) => {
      if (params.name === 'ghost') throw new SidecarError("Profile 'ghost' does not exist.", { condition: 'not_found' })
      writes.push(params)
      return { profile: row(params.name, { display_name: params.display_name ?? 'Kept', description: params.description ?? 'Kept', display_name_overridden: params.name === 'botted' }) as never }
    })
    mkdirSync(join(s.state, 'profiles', 'zeta'), { recursive: true })
    const res = await post(s, '/api/profile/update', { name: 'zeta', display_name: '  Zeta scout ', description: 'Reads the news.' })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ ok: true, profile: { name: 'zeta', display_name: 'Zeta scout', description: 'Reads the news.', is_active: false, pending_writes: 0 } })
    expect(writes.pop()).toEqual({ base_home: s.state, name: 'zeta', display_name: 'Zeta scout', description: 'Reads the news.' })
    // Omitted fields are not sent; an empty name is sent so the Agent clears it.
    expect((await post(s, '/api/profile/update', { name: 'zeta', display_name: '' })).status).toBe(200)
    expect(writes.pop()).toEqual({ base_home: s.state, name: 'zeta', display_name: '' })
    expect((await json(await post(s, '/api/profile/update', { name: 'default', description: 'Home' }))).profile).toMatchObject({ is_active: true })
    expect(writes.pop()).toMatchObject({ name: 'default', description: 'Home' })
    expect((await json(await post(s, '/api/profile/update', { name: 'botted', description: 'd' }))).profile).toMatchObject({ display_name_overridden: true })
    writes.length = 0
    // Limits count characters, not UTF-16 units; a control character, a second line, and a bad or escaping name are refused unwritten.
    expect((await post(s, '/api/profile/update', { name: 'zeta', display_name: '\u{1F600}'.repeat(80), description: 'é'.repeat(280) })).status).toBe(200)
    writes.length = 0
    const outside = tempDir('talaria-profile-outside-')
    symlinkSync(outside, join(s.state, 'profiles', 'escape'))
    for (const [body, status] of [
      [{ name: 'zeta', display_name: 'x'.repeat(81) }, 400], [{ name: 'zeta', description: 'x'.repeat(281) }, 400],
      [{ name: 'zeta', display_name: 'a\u0007b' }, 400], [{ name: 'zeta', description: 'one\ntwo' }, 400],
      [{ name: 'Bad Name', display_name: 'x' }, 400], [{ name: 'escape', display_name: 'x' }, 400], [{ name: '', display_name: 'x' }, 400],
    ] as const) expect((await post(s, '/api/profile/update', body)).status, JSON.stringify(body)).toBe(status)
    expect(writes).toEqual([])
    expect((await post(s, '/api/profile/update', { name: 'ghost', display_name: 'x' })).status).toBe(404)
    rmSync(join(s.state, 'profiles', 'escape'))
    rmSync(outside, { recursive: true, force: true })
    // An update issued during the same profile's delete waits for it, then is refused because the profile is gone.
    // The update is posted only once the delete has reached the sidecar, however long that takes on the runner.
    let finishDelete: () => void = () => undefined
    let deleteStarted: () => void = () => undefined
    const deleteReachedSidecar = new Promise<void>((r) => { deleteStarted = r })
    sidecar.respond('profiles.delete', (params) => new Promise((resolve) => {
      finishDelete = () => { rmSync(join(s.state, 'profiles', params.name), { recursive: true, force: true }); resolve({ ok: true }) }
      deleteStarted()
    }))
    const deleting = post(s, '/api/profile/delete', { name: 'zeta' })
    await deleteReachedSidecar
    let settled = false
    // An update that skipped the delete's lifecycle chain would read the delete's mark as soon as it is admitted.
    const admitted = vi.spyOn(s.deps.profiles, 'update')
    const updating = post(s, '/api/profile/update', { name: 'zeta', display_name: 'Late' }).then((r) => { settled = true; return r })
    await until(() => admitted.mock.calls.length === 1)
    await settle()
    expect(settled).toBe(false)
    finishDelete()
    expect((await deleting).status).toBe(200)
    expect((await updating).status).toBe(404)
    expect(writes).toEqual([])
    sidecar.respond('profiles.delete', undefined)
  })

  it('onboarding status reflects config.yaml and the local-origin gate protects setup/complete/probe', async () => {
    let res = await s.get('/api/onboarding/status')
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.completed).toBe(true)
    expect(body.settings).toMatchObject({ bot_name: 'Hermes', password_enabled: false })
    expect((body.setup as Json).current).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-4-6' })
    expect((body.system as Json).provider_configured).toBe(true)
    expect((body.system as Json).provider_ready).toBe(true)
    expect(((body.setup as Json).providers as Json[]).map((p) => p.id)).toContain('openrouter')
    expect((body.models as Json).active_provider).toBe('anthropic')
    res = await post(s, '/api/onboarding/setup', { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.6', api_key: 'sk-or-12345' })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ error: 'config_exists', requires_confirm: true })
    const envCalls = sidecar.calls.length
    res = await post(s, '/api/onboarding/setup', { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.6', api_key: 'sk-or-12345', confirm_overwrite: true })
    expect(res.status).toBe(200)
    expect((await json(res)).completed).toBe(true)
    // A root-profile key written by setup reaches the running process and the sidecar like a settings-panel edit.
    expect(sidecar.calls.slice(envCalls).find((c) => c.method === 'runtime.env')?.params).toEqual({ set: { OPENROUTER_API_KEY: 'sk-or-12345' } })
    expect(s.deps.config.env.OPENROUTER_API_KEY).toBe('sk-or-12345')
    delete s.deps.config.env.OPENROUTER_API_KEY
    delete s.deps.config.env.TALARIA_WEB_HOME_DOTENV_KEYS
    expect(configs.get(s.state)?.model).toEqual({ default: 'anthropic/claude-sonnet-4.6', provider: 'openrouter' })
    res = await post(s, '/api/onboarding/setup', { provider: 'custom', model: 'x' })
    expect(res.status).toBe(400)
    res = await post(s, '/api/onboarding/setup', { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.6', confirm_overwrite: true }, { 'x-forwarded-for': '203.0.113.9' })
    // Loopback peer with an (ignored) forwarded header stays local.
    expect(res.status).toBe(200)
    res = await post(s, '/api/onboarding/probe', { provider: 'custom', base_url: 'notaurl' })
    expect(await json(res)).toMatchObject({ ok: false, error: 'invalid_url' })
    res = await post(s, '/api/onboarding/probe', { provider: 'custom', base_url: `http://127.0.0.1:${String(await closedPort())}/v1` })
    expect(await json(res)).toMatchObject({ ok: false, error: 'connect_refused' })
    res = await post(s, '/api/onboarding/complete', {})
    expect((await json(res)).completed).toBe(true)
  })

  it('the auth-off local gate treats CGNAT/Tailscale peers as remote and private LANs as local', async () => {
    s.deps.config.env.TALARIA_WEB_TRUST_FORWARDED_FOR = '1'
    try {
      // Past the gate, a probe without a URL answers invalid_url and a terminal start without a session answers 400.
      const gate = async (ip?: string): Promise<number[]> => {
        const headers: Record<string, string> = ip ? { 'x-forwarded-for': ip } : {}
        return [(await post(s, '/api/onboarding/probe', { provider: 'custom', base_url: 'notaurl' }, headers)).status, (await post(s, '/api/terminal/start', {}, headers)).status]
      }
      for (const ip of ['100.64.1.2', '100.100.100.100', '100.127.255.254', '::ffff:100.64.1.2', 'fd7a:115c:a1e0::1', '8.8.8.8']) expect(await gate(ip), ip).toEqual([403, 403])
      for (const ip of [undefined, '127.0.0.1', '::1', '192.168.1.10', '10.1.2.3', '172.16.0.1', '169.254.1.1', 'fd12::1', 'fe80::1', '::ffff:192.168.1.10']) expect(await gate(ip), String(ip)).toEqual([200, 400])
    } finally {
      delete s.deps.config.env.TALARIA_WEB_TRUST_FORWARDED_FOR
    }
  })

  it('preserves provider catalog fallback when optional Nous status is unavailable', async () => {
    const fake = new FakeSidecar()
    const account = { account_id: 'confirmed-account', email: 'u***@example.test', state: 'claimed' as const, lines: ['Apps moved.'], moved: ['calendar'], dropped: ['gmail'], reconnect: ['gmail'], poll_after: null }
    let available = false
    fake.respond('providers.nous_account', () => {
      if (!available) throw new SidecarError('private native diagnostic', { condition: 'agent_runtime_stale' })
      return { nous_account: account }
    })
    const isolated = await bootTestServer({ sidecar: fake })
    const read = async () => {
      const response = await isolated.get('/api/providers')
      expect(response.status).toBe(200)
      const body = await json(response)
      expect((body.providers as Json[]).some((row) => row.id === 'anthropic')).toBe(true)
      expect(JSON.stringify(body)).not.toContain('private native diagnostic')
      return (body.providers as Json[]).find((row) => row.id === 'nous')!
    }
    try {
      const cold = await read()
      expect(cold).toMatchObject({ nous_account: null, nous_account_error: 'Connected-app transfer status is unavailable.' })
      available = true
      expect(await read()).toMatchObject({ nous_account: account, nous_account_error: null })
      available = false
      expect(await read()).toMatchObject({ nous_account: { ...account, state: 'unavailable', reconnect: [], poll_after: 5 }, nous_account_error: 'Connected-app transfer status is unavailable.' })
      writeFileSync(join(isolated.state, 'auth.json'), JSON.stringify({ providers: { nous: { fixture: 'replacement-account' } } }))
      const changed = await read()
      expect(changed).toMatchObject({ nous_account: null, nous_account_error: 'Connected-app transfer status is unavailable.' })
      expect(JSON.stringify(changed)).not.toContain(account.email)
    } finally { await isolated.close() }
  })

  it('provider refresh reads current Nous account results outside the model catalog cache', async () => {
    const account = { account_id: 'current-account', email: 'u***@example.test', state: 'retrying' as const, lines: ['Moving apps.'], moved: [], dropped: [], reconnect: [], poll_after: 5 }
    const fake = new FakeSidecar()
    let current: typeof account | null = account
    fake.respond('providers.nous_account', () => ({ nous_account: current }))
    const isolated = await bootTestServer({ sidecar: fake })
    try {
      const first = await json(await isolated.get('/api/providers'))
      expect((first.providers as Json[]).find((row) => row.id === 'nous')).toMatchObject({ nous_account: account })
      current = null
      const second = await json(await isolated.get('/api/providers'))
      expect((second.providers as Json[]).find((row) => row.id === 'nous')).toMatchObject({ nous_account: null })
      expect(fake.calls.filter((call) => call.method === 'providers.nous_account').map((call) => call.params)).toEqual([
        { profile_home: isolated.state }, { profile_home: isolated.state },
      ])
    } finally { await isolated.close() }
  })

  it('retains the safe Nous completion independently of handoff failure', async () => {
    const account = { account_id: 'account-1', email: 'u***@example.test', state: 'failed', lines: ['Your free-tier apps could not be moved.'], moved: [], dropped: ['gmail'], reconnect: ['gmail'], poll_after: null }
    sidecar.respond('oauth.poll', () => ({ flow_id: 'nous-result', provider: 'nous', status: 'approved', error: null, nous_account: account } as never))
    const response = await s.get('/api/onboarding/oauth/poll?flow_id=nous-result')
    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject({ ok: true, status: 'approved', nous_account: account })
    sidecar.respond('oauth.poll', () => ({ flow_id: 'nous-result', provider: 'nous', status: 'cancelled', error: null }))
  })

  it('onboarding OAuth runs the device flow through the sidecar: success, expiry, denial and cancel', async () => {
    // Synthetic flows: each flow id answers its scripted statuses in order; nothing reaches a real provider or credential.
    const scripts = new Map<string, { provider: string; statuses: string[]; error?: string }>([
      ['flow-ok', { provider: 'openai-codex', statuses: ['pending', 'approved'] }],
      ['flow-late', { provider: 'nous', statuses: ['expired'], error: 'The sign-in code expired before it was approved.' }],
      ['flow-no', { provider: 'xai-oauth', statuses: ['denied'], error: 'Sign-in was declined.' }],
      ['flow-stop', { provider: 'minimax-oauth', statuses: ['pending'] }],
    ])
    const order = ['flow-ok', 'flow-late', 'flow-no', 'flow-stop']
    sidecar.respond('oauth.start', (params) => {
      const flowId = order.shift()!
      expect(scripts.get(flowId)?.provider).toBe(params.provider)
      return { flow_id: flowId, provider: params.provider, status: 'pending', user_code: `CODE-${flowId}`, verification_url: `https://auth.example.test/device?flow=${flowId}`, expires_in: 900, interval: 5 }
    })
    sidecar.respond('oauth.poll', (params) => {
      const script = scripts.get(params.flow_id)!
      const status = (script.statuses.length > 1 ? script.statuses.shift()! : script.statuses[0]!) as SidecarResult<'oauth.poll'>['status']
      return { flow_id: params.flow_id, provider: script.provider, status, error: status === 'expired' || status === 'denied' ? script.error ?? null : null }
    })
    sidecar.respond('oauth.cancel', (params) => {
      scripts.get(params.flow_id)!.statuses = ['cancelled']
      return { flow_id: params.flow_id, provider: scripts.get(params.flow_id)!.provider, status: 'cancelled', error: null }
    })
    const poll = async (flowId: string): Promise<Json> => json(await s.get(`/api/onboarding/oauth/poll?flow_id=${flowId}`))

    // Success: the start answers the code to show, polling reports pending, then approved.
    let res = await post(s, '/api/onboarding/oauth/start', { provider: 'openai-codex' })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ ok: true, status: 'pending', provider: 'openai-codex', flow_id: 'flow-ok', user_code: 'CODE-flow-ok', verification_url: 'https://auth.example.test/device?flow=flow-ok', expires_in: 900, interval: 5 })
    expect(sidecar.calls.filter((c) => c.method === 'oauth.start').at(-1)?.params).toEqual({ profile_home: s.state, provider: 'openai-codex' })
    expect(await poll('flow-ok')).toMatchObject({ ok: true, status: 'pending', flow_id: 'flow-ok' })
    expect(await poll('flow-ok')).toMatchObject({ ok: true, status: 'approved', flow_id: 'flow-ok', provider: 'openai-codex' })
    expect(sidecar.calls.filter((c) => c.method === 'oauth.poll').at(-1)?.params).toEqual({ profile_home: s.state, flow_id: 'flow-ok' })

    // Expiry and denial end the flow with the Agent's reason.
    expect((await post(s, '/api/onboarding/oauth/start', { provider: 'nous' })).status).toBe(200)
    expect(await poll('flow-late')).toMatchObject({ ok: false, status: 'expired', error: 'The sign-in code expired before it was approved.' })
    expect((await post(s, '/api/onboarding/oauth/start', { provider: 'xai-oauth' })).status).toBe(200)
    expect(await poll('flow-no')).toMatchObject({ ok: false, status: 'denied', error: 'Sign-in was declined.' })

    // Cancel stops the flow; a later poll reports it cancelled.
    expect((await post(s, '/api/onboarding/oauth/start', { provider: 'minimax-oauth' })).status).toBe(200)
    res = await post(s, '/api/onboarding/oauth/cancel', { flow_id: 'flow-stop' })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ ok: true, status: 'cancelled', flow_id: 'flow-stop' })
    expect(sidecar.calls.filter((c) => c.method === 'oauth.cancel').at(-1)?.params).toEqual({ profile_home: s.state, flow_id: 'flow-stop' })
    expect(await poll('flow-stop')).toMatchObject({ ok: false, status: 'cancelled' })

    // Only device-flow providers start; a flow id is required to poll or cancel.
    const starts = sidecar.calls.filter((c) => c.method === 'oauth.start').length
    expect((await post(s, '/api/onboarding/oauth/start', { provider: 'anthropic' })).status).toBe(400)
    expect((await post(s, '/api/onboarding/oauth/start', {})).status).toBe(400)
    expect(sidecar.calls.filter((c) => c.method === 'oauth.start')).toHaveLength(starts)
    expect((await s.get('/api/onboarding/oauth/poll')).status).toBe(400)
    expect((await post(s, '/api/onboarding/oauth/cancel', {})).status).toBe(400)

    // The onboarding gate still applies to every OAuth route: a remote client without the opt-in is refused.
    s.deps.config.env.TALARIA_WEB_TRUST_FORWARDED_FOR = '1'
    try {
      // A global address is remote.
      const remote = { 'x-forwarded-for': '8.8.8.8' }
      expect((await post(s, '/api/onboarding/oauth/start', { provider: 'openai-codex' }, remote)).status).toBe(403)
      expect((await s.get('/api/onboarding/oauth/poll?flow_id=flow-ok', { headers: remote })).status).toBe(403)
      expect((await post(s, '/api/onboarding/oauth/cancel', { flow_id: 'flow-ok' }, remote)).status).toBe(403)
      expect(sidecar.calls.filter((c) => c.method === 'oauth.start')).toHaveLength(starts)
      s.deps.config.env.TALARIA_WEB_ONBOARDING_OPEN = '1'
      expect((await s.get('/api/onboarding/oauth/poll?flow_id=flow-ok', { headers: remote })).status).toBe(200)
    } finally {
      delete s.deps.config.env.TALARIA_WEB_TRUST_FORWARDED_FOR
      delete s.deps.config.env.TALARIA_WEB_ONBOARDING_OPEN
    }
  })

  it('the onboarding wizard lists device-code sign-ins and saves one only after the Agent stored its credential', async () => {
    const providers = ((await json(await s.get('/api/onboarding/status'))).setup as Json).providers as Json[]
    expect(providers.filter((p) => p.oauth_flow === 'device_code').map((p) => p.id).sort()).toEqual(['minimax-oauth', 'nous', 'openai-codex', 'xai-oauth'])
    expect(providers.find((p) => p.id === 'openrouter')?.oauth_flow).toBeNull()
    expect(providers.find((p) => p.id === 'openai-codex')?.signed_in).toBe(false)
    expect(providers.find((p) => p.id === 'openrouter')).not.toHaveProperty('signed_in')
    // Every sign-in provider is an OAuth provider the catalog knows, so an approval brings its model group.
    const catalog = (await json(await s.get('/api/providers'))).providers as Json[]
    for (const id of ['minimax-oauth', 'nous', 'openai-codex', 'xai-oauth']) expect(catalog.find((p) => p.id === id), id).toMatchObject({ is_oauth: true })
    const authPath = join(s.state, 'auth.json')
    const savedAuth = existsSync(authPath) ? readFileSync(authPath, 'utf8') : null
    try {
      let res = await post(s, '/api/onboarding/setup', { provider: 'openai-codex', model: 'gpt-5.5', api_key: 'sk-ignored-12345', confirm_overwrite: true })
      expect(res.status).toBe(400)
      expect((await json(res)).error).toBe('Sign in to ChatGPT before continuing.')
      // A synthetic credential in the profile's own auth store, as the Agent writes it after an approved flow.
      writeFileSync(authPath, JSON.stringify({ providers: { 'openai-codex': { tokens: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' } } } }))
      const envCalls = sidecar.calls.length
      res = await post(s, '/api/onboarding/setup', { provider: 'openai-codex', model: 'gpt-5.5', api_key: 'sk-ignored-12345', confirm_overwrite: true })
      expect(res.status).toBe(200)
      expect(configs.get(s.state)?.model).toEqual({ default: 'gpt-5.5', provider: 'openai-codex' })
      const saved = await json(res)
      // A picker id from the model list is saved as its bare model; one for another provider is refused.
      expect((await post(s, '/api/onboarding/setup', { provider: 'openai-codex', model: '@openai-codex:gpt-5.4', confirm_overwrite: true })).status).toBe(200)
      expect(configs.get(s.state)?.model).toEqual({ default: 'gpt-5.4', provider: 'openai-codex' })
      res = await post(s, '/api/onboarding/setup', { provider: 'openai-codex', model: '@nous:anthropic/claude-sonnet-4.6', confirm_overwrite: true })
      expect(res.status).toBe(400)
      expect(configs.get(s.state)?.model).toEqual({ default: 'gpt-5.4', provider: 'openai-codex' })
      expect(((saved.setup as Json).providers as Json[]).find((p) => p.id === 'openai-codex')?.signed_in).toBe(true)
      expect(saved.system).toMatchObject({ provider_ready: true })
      // No API key is written for a sign-in provider.
      expect(sidecar.calls.slice(envCalls).some((c) => c.method === 'runtime.env')).toBe(false)
      rmSync(authPath)
      const system = (await json(await s.get('/api/onboarding/status'))).system as Json
      expect(system).toMatchObject({ provider_ready: false, provider_note_key: 'onboarding_notice_provider_sign_in_required', provider_note: 'Hermes has a saved provider/model selection but still needs you to sign in to ChatGPT.' })
    } finally {
      if (savedAuth === null) rmSync(authPath, { force: true })
      else writeFileSync(authPath, savedAuth)
      configs.set(s.state, { ...configs.get(s.state), model: { default: 'claude-sonnet-4-6', provider: 'anthropic' } })
    }
  })

  it('a sidecar that cannot start the flow answers its reason, and no sidecar is a 503', async () => {
    sidecar.respond('oauth.start', () => { throw new SidecarError('OpenAI rejected the device-code login request.', { condition: 'oauth_failed' }) })
    let res = await post(s, '/api/onboarding/oauth/start', { provider: 'openai-codex' })
    expect(res.status).toBe(502)
    expect((await json(res)).error).toBe('OpenAI rejected the device-code login request.')
    sidecar.respond('oauth.poll', () => { throw new SidecarError('Unknown or expired sign-in.', { condition: 'oauth_flow_not_found' }) })
    res = await s.get('/api/onboarding/oauth/poll?flow_id=gone')
    expect(res.status).toBe(404)
    sidecar.respond('oauth.start', () => { throw new SidecarError('This profile uses the Nous free tier. Sign in from Hermes with `hermes portal`.', { condition: 'oauth_unsupported' }) })
    expect((await post(s, '/api/onboarding/oauth/start', { provider: 'nous' })).status).toBe(409)
    const previous = sidecar.status
    sidecar.status = 'stopped'
    try {
      expect((await post(s, '/api/onboarding/oauth/start', { provider: 'openai-codex' })).status).toBe(503)
    } finally {
      sidecar.status = previous
    }
  })

  it('providers/self-hosted writes the provider block and activates the model', async () => {
    const endpoint = createHttpServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: 'qwen3' }] } : {})) })
    await new Promise<void>((resolve) => { endpoint.listen(0, '127.0.0.1', resolve) })
    const url = `http://127.0.0.1:${String((endpoint.address() as { port: number }).port)}/v1`
    // TAL-2294: the previous custom endpoint's key and key pointer stay with it.
    configs.set(s.state, { ...configs.get(s.state), model: { provider: 'custom', default: 'old-model', base_url: 'https://old.invalid/v1', api_key: 'synthetic-old-key', key_env: 'OLD_KEY', timeout: 30 } })
    s.deps.agentConfig.invalidate()
    try {
      const res = await post(s, '/api/providers/self-hosted', { provider: 'lmstudio', model: 'qwen3', base_url: `${url}/`, api_key: 'lm-key-12345' })
      expect(res.status).toBe(200)
      expect(await json(res)).toEqual({ ok: true, provider: 'lmstudio', base_url: url, model: 'qwen3' })
      expect((configs.get(s.state)?.providers as Json).lmstudio).toEqual({ base_url: url })
      expect(configs.get(s.state)?.model).toEqual({ provider: 'lmstudio', default: 'qwen3', base_url: url, timeout: 30 })
      expect(loadEnvFile(join(s.state, '.env')).LM_API_KEY).toBe('lm-key-12345')
    } finally {
      endpoint.close()
    }
    const bad = await post(s, '/api/providers/self-hosted', { provider: 'openai', model: 'x' })
    expect(bad.status).toBe(400)
  })

  it('providers/self-hosted refuses an endpoint that does not answer and keeps the working default (TAL-570)', async () => {
    const before = structuredClone(configs.get(s.state))
    const res = await post(s, '/api/providers/self-hosted', { provider: 'ollama', model: 'llama3.2', base_url: `http://127.0.0.1:${String(await closedPort())}/v1` })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toMatch(/connection refused/)
    expect(configs.get(s.state)).toEqual(before)
  })
})

describe('OAuth provider cards and model groups', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  let configs: Map<string, Json>
  let auth: Map<string, Json>
  let liveIds: Map<string, string[]>
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    configs = new Map()
    auth = new Map()
    liveIds = new Map()
    sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: configs.get(params.profile_home) ?? {} }))
    sidecar.respond('providers.auth_status', (params) => ({ status: { logged_in: false, ...(auth.get(params.provider ?? '') ?? { error: 'not logged in' }) } }))
    sidecar.respond('providers.model_ids', (params) => ({ provider: params.provider, model_ids: liveIds.get(params.provider) ?? [], fallback: !liveIds.has(params.provider) }))
    s = await bootTestServer({ sidecar })
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
  })
  afterAll(() => s.close())
  const ENV_KEYS = ['ANTHROPIC_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']
  const reset = (cfg: Json = {}, env: Record<string, string | null> = {}): void => { configs.set(s.state, cfg); writeEnvFile(join(s.state, '.env'), { ...Object.fromEntries(ENV_KEYS.map((k) => [k, null])), ...env }); s.deps.agentConfig.invalidate(); s.deps.catalog.invalidate() }
  interface Card { id: string; has_key: boolean; is_active: boolean; key_source: string; key_source_kind: string | null; removable: boolean; auth_error: string | null; is_oauth: boolean; configurable: boolean; display_name: string; models: { id: string }[]; models_total: number }
  const cards = async (): Promise<Card[]> => (await json(await s.get('/api/providers'))).providers as Card[]

  it.each<[string, Json, Json]>([
    ['a logged-in OAuth provider reports key_source oauth even with a config token', { logged_in: true }, { has_key: true, key_source: 'oauth' }],
    ['a config token keeps has_key with key_source config_yaml when not logged in', { logged_in: false, error: 'token expired' }, { has_key: true, key_source: 'config_yaml', auth_error: 'token expired' }],
  ])('%s', async (_name, status, expected) => {
    reset({ providers: { 'openai-codex': { api_key: 'cfg-token' } } })
    auth.set('openai-codex', status)
    expect((await cards()).find((p) => p.id === 'openai-codex')).toMatchObject(expected)
  })

  it('every provider card carries an auth_error key', async () => {
    reset()
    for (const card of await cards()) expect('auth_error' in card, card.id).toBe(true)
  })

  it('the xAI OAuth card is OAuth-only with live models', async () => {
    reset({ model: { provider: 'xai-oauth', default: 'grok-4' } })
    auth.set('xai-oauth', { logged_in: true })
    liveIds.set('xai-oauth', ['grok-4', 'grok-4-mini'])
    const card = (await cards()).find((p) => p.id === 'xai-oauth')
    expect(card).toMatchObject({ display_name: 'xAI Grok OAuth', is_oauth: true, configurable: false, key_source: 'oauth', has_key: true })
    expect(card?.models.map((m) => m.id)).toEqual(['grok-4', 'grok-4-mini'])
    expect(card?.models_total).toBe(2)
  })

  it('each card ships is_active, key_source_kind and a models_total that covers its list (TAL-603)', async () => {
    reset({ model: { provider: ' XAI-OAuth ', default: 'grok-4' }, providers: { nous: { models: ['extra-model'] }, 'openai-codex': { api_key: 'cfg-token' } } }, { ANTHROPIC_API_KEY: 'sk-ant-env-file-1234' })
    auth.set('xai-oauth', { logged_in: true })
    auth.set('nous', { logged_in: true })
    auth.set('openai-codex', { logged_in: false, error: 'token expired' })
    liveIds.set('nous', ['a/one', 'b/two'])
    const all = await cards()
    const card = (id: string): Card | undefined => all.find((p) => p.id === id)
    expect(all.filter((p) => p.is_active).map((p) => p.id)).toEqual(['xai-oauth'])
    expect(card('anthropic')).toMatchObject({ is_active: false, key_source: 'env_file', key_source_kind: 'env', removable: true })
    expect(card('xai-oauth')).toMatchObject({ key_source_kind: 'oauth', removable: false })
    expect(card('openai-codex')).toMatchObject({ key_source: 'config_yaml', key_source_kind: 'config', removable: false })
    expect(card('openai')).toMatchObject({ has_key: false, key_source_kind: null })
    expect(card('nous')?.models.length).toBe(3)
    expect(card('nous')?.models_total).toBe(3)
  })

  it('a .env key the delete clears is not removable while config.yaml also keys the provider (TAL-641)', async () => {
    reset({ providers: { anthropic: { api_key: 'sk-ant-yaml-token-1234' } } }, { ANTHROPIC_API_KEY: 'sk-ant-env-file-1234' })
    expect((await cards()).find((p) => p.id === 'anthropic')).toMatchObject({ has_key: true, key_source: 'env_file', removable: false })
  })

  it('a custom provider keyed through the environment reports an env key_source_kind (TAL-603)', async () => {
    const env = s.deps.config.env
    env.TAL603_CUSTOM_KEY = 'sk-custom-env-1234'
    try {
      reset({ custom_providers: [{ name: 'Env Box', base_url: 'http://127.0.0.1:9/v1', key_env: 'TAL603_CUSTOM_KEY' }, { name: 'Ref Box', base_url: 'http://127.0.0.1:9/v1', api_key: '${TAL603_CUSTOM_KEY}' }, { name: 'Yaml Box', base_url: 'http://127.0.0.1:9/v1', api_key: 'sk-custom-yaml-1234' }] })
      const all = await cards()
      const named = (name: string): Card | undefined => all.find((p) => p.display_name === name)
      expect(named('Env Box')).toMatchObject({ has_key: true, key_source: 'env_var', key_source_kind: 'env' })
      expect(named('Ref Box')).toMatchObject({ has_key: true, key_source: 'env_var', key_source_kind: 'env' })
      expect(named('Yaml Box')).toMatchObject({ has_key: true, key_source: 'config_yaml', key_source_kind: 'config' })
      // TAL-641: a custom provider's key is never in the profile .env, so no row offers Remove.
      for (const name of ['Env Box', 'Ref Box', 'Yaml Box']) expect(named(name)?.removable, name).toBe(false)
    } finally {
      delete env.TAL603_CUSTOM_KEY
    }
  })

  it('the model picker group for xAI OAuth uses the live ids and is the active provider', async () => {
    reset({ model: { provider: 'xai-oauth', default: 'grok-4' } })
    auth.set('xai-oauth', { logged_in: true })
    liveIds.set('xai-oauth', ['grok-4', 'grok-4-mini'])
    const body = await json(await s.get('/api/models'))
    expect(body.active_provider).toBe('xai-oauth')
    const group = (body.groups as { provider_id: string; provider: string; models: { id: string }[] }[]).find((g) => g.provider_id === 'xai-oauth')
    expect(group?.provider).toBe('xAI Grok OAuth')
    expect(group?.models.map((m) => m.id.replace(/^@xai-oauth:/, ''))).toEqual(['grok-4', 'grok-4-mini'])
  })

  it.each([['ANTHROPIC_TOKEN', 'sk-ant-oat-1234'], ['CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat-5678']])('%s alone surfaces the Anthropic group', async (variable, token) => {
    reset({ model: { provider: 'openrouter', default: 'auto' } }, { [variable]: token })
    const groups = (await json(await s.get('/api/models'))).groups as { provider_id: string; provider: string; models: unknown[] }[]
    const anthropic = groups.find((g) => g.provider_id === 'anthropic')
    expect(anthropic?.provider).toBe('Anthropic')
    expect(anthropic?.models.length).toBeGreaterThan(0)
  })

  it('whitespace-only token variables do not surface Anthropic', async () => {
    reset({ model: { provider: 'openrouter', default: 'auto' } })
    writeEnvFile(join(s.state, '.env'), { ANTHROPIC_TOKEN: '   ', CLAUDE_CODE_OAUTH_TOKEN: ' ' })
    s.deps.catalog.invalidate()
    const groups = (await json(await s.get('/api/models'))).groups as { provider_id: string }[]
    expect(groups.map((g) => g.provider_id)).not.toContain('anthropic')
  })
})

describe('provider key detection', () => {
  useSelectedStorage()
  interface Provider { id: string; has_key: boolean; key_source: string; configurable: boolean; is_oauth: boolean }
  let s: TestServer
  let sidecar: FakeSidecar
  let configs: Map<string, Json>
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    configs = new Map()
    sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: configs.get(params.profile_home) ?? {} }))
    sidecar.respond('config.set', (params) => { configs.set(params.profile_home, params.config); return { ok: true as const, path: join(params.profile_home, 'config.yaml') } })
    s = await bootTestServer({ sidecar })
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
  })
  afterAll(() => s.close())
  const setConfig = (cfg: Json): void => { configs.set(s.state, cfg); s.deps.agentConfig.invalidate(); s.deps.catalog.invalidate() }
  const setEnv = (keys: Record<string, string | null>): void => { writeEnvFile(join(s.state, '.env'), keys); s.deps.catalog.invalidate() }
  const providers = async (): Promise<Provider[]> => (await json(await s.get('/api/providers'))).providers as Provider[]
  const provider = async (id: string): Promise<Provider | undefined> => (await providers()).find((p) => p.id === id)
  const clearEnv = (): void => { const current = loadEnvFile(join(s.state, '.env')); setEnv(Object.fromEntries(Object.keys(current).map((k) => [k, null]))) }

  it('the onboarding setup for LM Studio names the canonical variable and its alias', () => {
    expect(SUPPORTED_PROVIDER_SETUPS.lmstudio?.env_var).toBe('LM_API_KEY')
    expect(SUPPORTED_PROVIDER_SETUPS.lmstudio?.env_var_aliases).toContain('LMSTUDIO_API_KEY')
  })

  it('LM_API_KEY marks LM Studio as keyed and configurable', async () => {
    setConfig({ model: { provider: 'lmstudio', default: 'gpt-4o-mini' } })
    setEnv({ LM_API_KEY: 'lm-studio' })
    const lm = await provider('lmstudio')
    expect(lm).toMatchObject({ has_key: true, configurable: true })
    expect(['env_file', 'env_var']).toContain(lm?.key_source)
  })

  it('only LM_API_KEY keys LM Studio and no other API-key provider', async () => {
    clearEnv()
    setEnv({ LM_API_KEY: 'lm-studio' })
    const all = await providers()
    expect(all.find((p) => p.id === 'lmstudio')?.has_key).toBe(true)
    for (const p of all) if (p.id !== 'lmstudio' && !p.is_oauth && !OAUTH_PROVIDERS.has(p.id) && !p.id.startsWith('custom:')) expect(p.has_key, p.id).toBe(false)
  })

  it('providers.lmstudio.api_key in config.yaml counts as a key from config', async () => {
    clearEnv()
    setConfig({ model: { provider: 'lmstudio' }, providers: { lmstudio: { api_key: 'cfg-key' } } })
    expect(await provider('lmstudio')).toMatchObject({ has_key: true, key_source: 'config_yaml' })
  })

  it('LM Studio stays listed and configurable without any key', async () => {
    clearEnv()
    setConfig({})
    expect(await provider('lmstudio')).toMatchObject({ has_key: false, configurable: true })
  })

  it('the legacy LMSTUDIO_API_KEY alone still counts', async () => {
    clearEnv()
    setEnv({ LMSTUDIO_API_KEY: 'legacy' })
    const lm = await provider('lmstudio')
    expect(lm?.has_key).toBe(true)
    expect(['env_file', 'env_var']).toContain(lm?.key_source)
  })

  it('both variables set keeps LM Studio keyed and configurable', async () => {
    clearEnv()
    setEnv({ LM_API_KEY: 'canonical', LMSTUDIO_API_KEY: 'legacy' })
    expect(await provider('lmstudio')).toMatchObject({ has_key: true, configurable: true })
  })

  it('key presence honours the alias but not unrelated keys', async () => {
    clearEnv()
    setEnv({ OPENAI_API_KEY: 'sk-openai-1234' })
    expect((await provider('lmstudio'))?.has_key).toBe(false)
    setEnv({ LMSTUDIO_API_KEY: 'legacy' })
    expect((await provider('lmstudio'))?.has_key).toBe(true)
  })

  it('XIAOMI_API_KEY keys the Xiaomi provider', async () => {
    expect(PROVIDER_ENV_VAR.xiaomi).toBe('XIAOMI_API_KEY')
    clearEnv()
    setEnv({ XIAOMI_API_KEY: 'xm-1234' })
    expect((await provider('xiaomi'))?.has_key).toBe(true)
  })

  it('the onboarding setup for Xiaomi names the variable, base URL, and MiMo model', () => {
    const setup = SUPPORTED_PROVIDER_SETUPS.xiaomi
    expect(setup?.env_var).toBe('XIAOMI_API_KEY')
    expect(setup?.default_base_url).toBe('https://api.xiaomimimo.com/v1')
    expect(JSON.stringify(setup)).toContain('mimo-v2.5-pro')
  })

  it('a Xiaomi key surfaces a Xiaomi model group in /api/models', async () => {
    clearEnv()
    setEnv({ XIAOMI_API_KEY: 'xm-1234' })
    // Python forced the Agent import to fail so the static table answered; here the live id lookup fails the same way.
    sidecar.respond('providers.model_ids', () => { throw new SidecarError('hermes_cli unavailable', { condition: 'sidecar_error' }) })
    s.deps.catalog.invalidate()
    const groups = (await json(await s.get('/api/models'))).groups as { provider_id: string; provider: string; models: { id: string }[] }[]
    const xiaomi = groups.find((g) => g.provider_id === 'xiaomi')
    expect(xiaomi, JSON.stringify(groups.map((g) => g.provider_id))).toBeDefined()
    expect(xiaomi?.models.some((m) => m.id.includes('mimo-v2.5-pro'))).toBe(true)
  })

  // NeuralWatt has an env var but no display row, so /api/providers never lists it. Its key shows in /api/models: a keyed
  // provider's live catalog is confirmed, an unkeyed one's stays unconfirmed.
  const neuralwattGroup = async (): Promise<{ availability?: { status: string } } | undefined> => {
    const lookup = sidecar.responderFor('providers.model_ids')
    sidecar.respond('providers.model_ids', (params) => ({ provider: params.provider, model_ids: params.provider === 'neuralwatt' ? ['nw-live'] : [], fallback: false }))
    try {
      setConfig({ providers: { neuralwatt: { base_url: 'https://nw.example/v1' } } })
      return ((await json(await s.get('/api/models'))).groups as { provider_id: string; availability?: { status: string } }[]).find((g) => g.provider_id === 'neuralwatt')
    } finally {
      if (lookup) sidecar.respond('providers.model_ids', lookup)
      setConfig({})
    }
  }

  it('NEURALWATT_API_KEY keys the provider', async () => {
    clearEnv()
    setEnv({ NEURALWATT_API_KEY: 'nw-1234' })
    expect((await neuralwattGroup())?.availability?.status).toBe('available')
  })

  it('without the variable NeuralWatt has no key', async () => {
    clearEnv()
    expect((await neuralwattGroup())?.availability?.status).toBe('unavailable')
  })

  it('a NeuralWatt key plus configured models yields a model group', async () => {
    clearEnv()
    setEnv({ NEURALWATT_API_KEY: 'nw-1234' })
    setConfig({ providers: { neuralwatt: { models: ['nw-alpha', 'nw-beta'] } } })
    const groups = (await json(await s.get('/api/models'))).groups as { provider_id: string; models: { id: string }[] }[]
    const nw = groups.find((g) => g.provider_id === 'neuralwatt')
    expect(nw, JSON.stringify(groups.map((g) => g.provider_id))).toBeDefined()
    expect(nw?.models.length).toBeGreaterThan(0)
    setConfig({})
  })
})

describe('password env var lock', () => {
  useSelectedStorage()
  let s: TestServer
  let cookie = ''
  let csrf = ''
  beforeAll(async () => {
    s = await bootTestServer({ env: { TALARIA_WEB_PASSWORD: 'env-secret-123' } })
    const res = await s.get('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'env-secret-123' }) })
    expect(res.status).toBe(200)
    cookie = cookieHeader(res.headers.getSetCookie(), 'hermes_session') ?? ''
    csrf = BootstrapSchema.parse(await (await s.get('/api/bootstrap', { headers: { cookie } })).json()).csrf_token
  })
  afterAll(() => s.close())
  const headers = (): Record<string, string> => ({ cookie, origin: s.base, host: s.base.replace('http://', ''), 'X-Hermes-CSRF-Token': csrf })

  it('setting a password while TALARIA_WEB_PASSWORD is set answers 409 naming the variable', async () => {
    const res = await post(s, '/api/settings', { _set_password: 'another-secret' }, headers())
    expect(res.status).toBe(409)
    expect(String((await json(res)).error)).toContain('TALARIA_WEB_PASSWORD')
  })

  it('clearing the password is refused the same way', async () => {
    const res = await post(s, '/api/settings', { _clear_password: true }, headers())
    expect(res.status).toBe(409)
    expect(String((await json(res)).error)).toContain('TALARIA_WEB_PASSWORD')
  })
})

async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  return port
}

async function csrfFor(s: TestServer, cookie: string): Promise<string> {
  const res = await s.get('/api/bootstrap', { headers: { cookie } })
  const token = ((await res.json()) as Json).csrf_token
  return typeof token === 'string' ? token : ''
}

describe('provider quota windows carry server-computed pace (TAL-409)', () => {
  const NOW = Date.parse('2026-09-28T08:00:00Z') / 1000
  const FIXTURE = join(import.meta.dirname, '../../../../../contracts/fixtures/provider-quotas.json')
  let s: TestServer
  beforeAll(async () => {
    const sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar, now: () => NOW })
    const configs = fakeConfigStore(sidecar)
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
    configs.set(s.state, { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' }, providers: { anthropic: { api_key: 'sk-ant-api03-synthetic-quota-test-key' } } })
    writeFileSync(join(s.state, '.quota_scope_id'), `${'0'.repeat(31)}1\n`)
    // TAL-45: a capped OpenRouter key, so the fixture carries the server's credit block.
    writeEnvFile(join(s.state, '.env'), { OPENROUTER_API_KEY: 'sk-or-synthetic-credits-1234' })
    sidecar.respond('usage.balance', () => ({ status: 'ok', http_status: null, label: 'synthetic', quota: { limit_remaining: 12.5, usage: 7.5, limit: 20 }, is_available: null, balances: [], windows: [] }))
    sidecar.respond('usage.pool', () => ({ entries: [] }))
    sidecar.respond('providers.model_ids', (params) => ({ provider: params.provider, model_ids: [] }))
    sidecar.respond('providers.auth_status', (params) => ({ status: { logged_in: false, provider: params.provider ?? '', error: 'not logged in' } }))
    // TAL-1125: Codex answers with the sidecar's serialisation of a 24-hour and a 5-hour window the Agent both labels "Session".
    const codex = AccountUsageSnapshotSchema.parse(JSON.parse(readFileSync(join(import.meta.dirname, '../../../../sidecar/tests/fixtures/usage_account_codex_durations.json'), 'utf8')))
    // The pre-TAL-409 sidecar's `str(datetime)` form, a blank-label window, a 5h session, a weekly and a monthly window.
    sidecar.respond('usage.account', (params) => params.provider === 'openai-codex' ? { snapshot: codex } : ({ snapshot: { provider: params.provider, available: true, title: 'Claude limits', plan: 'max', fetched_at: '2026-09-28 07:59:30+00:00', details: [], windows: [
      { label: '  ', used_percent: 50, reset_at: '2026-09-28 09:00:00+00:00' },
      { label: ' Session ', used_percent: 10, reset_at: '2026-09-28 12:00:00+00:00', detail: null },
      { label: 'Weekly', used_percent: 32, reset_at: '2026-10-03 08:00:00+00:00' },
      { label: 'Monthly', used_percent: 5, reset_at: '2026-10-15T00:00:00Z' },
    ] } }))
  })
  afterAll(() => s.close())

  it('a provider window duration outranks the label: a 24-hour "Session" gets no 5h pace (TAL-1125)', async () => {
    const quota = await json(await s.get('/api/provider/quota?provider=openai-codex&refresh=1'))
    expect(ProviderQuotaSchema.safeParse(quota).success).toBe(true)
    const limits = dictOf(quota.account_limits)
    // TAL-2967: shortest first.
    expect((limits.windows as Json[]).map((w) => [w.label, w.window_seconds, w.pace === null, w.forecast === null])).toEqual([['Session', 18_000, false, false], ['24-hour', 86_400, true, true]])
    expect((limits.windows as Json[])[0]).toMatchObject({ pace: { minutes_to_reset: 120, elapsed_minutes: 180, expected_remaining_percent: 40 } })
    expect(limits).toMatchObject({ pace_window_index: 0, session_window_index: 0, weekly_window_index: null, identity: 'codex:acct-synthetic:user-synthetic' })
    // The provider's response body never reached the server, so it never reaches a client.
    expect(limits).not.toHaveProperty('raw')
    expect((limits.windows as Json[])[0]).not.toHaveProperty('limit_window_seconds')
  })

  const session = {
    label: 'Session', used_percent: 10, remaining_percent: 90, reset_at: '2026-09-28T12:00:00Z', detail: null, window_seconds: 18_000, scope: 'account',
    pace: { expected_remaining_percent: 80, expected_used_percent: 20, pace_delta_percent: 10, burn_rate: 0.5, minutes_to_reset: 240, projected_minutes_to_empty: 540, elapsed_minutes: 60, valid_until: '2026-09-28T12:00:00Z' },
    forecast: { outcome: 'safe', budget_unit: 'hour', budget_percent: 22.5, depletion_margin_minutes: 300 }, short_label: '5h', compact: true,
  }
  const weekly = {
    label: 'Weekly', used_percent: 32, remaining_percent: 68, reset_at: '2026-10-03T08:00:00Z', detail: null, window_seconds: 604_800, scope: 'account',
    pace: { expected_remaining_percent: 71.4, expected_used_percent: 28.6, pace_delta_percent: -3.4, burn_rate: 1.12, minutes_to_reset: 7200, projected_minutes_to_empty: 6120, elapsed_minutes: 2880, valid_until: '2026-10-03T08:00:00Z' },
    forecast: { outcome: 'warning', budget_unit: 'day', budget_percent: 13.6, depletion_margin_minutes: -1080 }, short_label: 'week', compact: true,
  }
  const monthly = { label: 'Monthly', used_percent: 5, remaining_percent: 95, reset_at: '2026-10-15T00:00:00Z', detail: null, window_seconds: null, scope: 'account', pace: null, forecast: null, short_label: 'month', compact: true }

  it('both quota endpoints normalise windows and ship pace, forecast, window indexes and computed_at', async () => {
    // TAL-2513: the composer chip's read, so the fixture carries `composer` too.
    const quotas = await json(await s.get('/api/provider/quotas?provider=anthropic'))
    const anthropic = (quotas.sources as Json[]).find((q) => q.provider_id === 'anthropic')
    // TAL-411 classifies the quotas windows at the default thresholds; the singular route's are unclassified.
    expect(anthropic?.windows).toEqual([
      { ...session, pace: { ...session.pace, status: 'under' }, projection_eligible: false, urgency: { remaining: 'healthy', pace: 'healthy' }, display_level: 'healthy', pace_needs_refresh: false },
      { ...weekly, pace: { ...weekly.pace, status: 'over' }, projection_eligible: true, urgency: { remaining: 'healthy', pace: 'warning' }, display_level: 'warning', pace_needs_refresh: false },
      { ...monthly, projection_eligible: false, urgency: { remaining: 'healthy', pace: 'healthy' }, display_level: 'healthy', pace_needs_refresh: false },
    ])
    expect(anthropic).toMatchObject({ display_level: 'warning', urgency: { remaining: 'healthy', pace: 'warning' }, pace_window_index: 1, session_window_index: 0, weekly_window_index: 1, fetched_at: '2026-09-28T07:59:30Z', is_stale: false, stale_since: '2026-09-28T08:14:30Z' })
    expect(quotas.computed_at).toBe('2026-09-28T08:00:00Z')
    // TAL-45: the reported amounts with the server's cap, percents and unit.
    const credits = { limit_remaining: 12.5, usage: 7.5, limit: 20, currency: 'USD', is_capped: true, percent_used: 37.5, percent_remaining: 62.5, over_limit: false }
    expect((quotas.sources as Json[]).find((q) => q.provider_id === 'openrouter')?.quota).toEqual(credits)
    expect((await json(await s.get('/api/provider/quota?provider=openrouter'))).quota).toEqual(credits)

    const quota = await json(await s.get('/api/provider/quota?provider=anthropic'))
    expect(quota.computed_at).toBe('2026-09-28T08:00:00Z')
    expect(quota.account_limits).toMatchObject({ windows: [session, weekly, monthly], pace_window_index: 1, session_window_index: 0, weekly_window_index: 1 })
    // Every branch of the singular route answers its contract: account usage, a keyed OpenRouter, an unsupported provider.
    for (const provider of ['anthropic', 'openrouter', 'zai']) {
      const res = await s.get(`/api/provider/quota?provider=${provider}`)
      expect(res.status).toBe(200)
      expect(ProviderQuotaSchema.safeParse(await res.json()).success).toBe(true)
    }

    // Only the opaque source generation varies with the disposable profile's file metadata.
    expect(quotas.availability).toMatchObject({ status: 'available', authoritative: true, unavailable_reason: null })
    expect(quotas.retained_display_level).toBeNull()
    expect((quotas.availability as Json).generation).toMatch(/^[0-9a-f]{64}$/)
    const fixture = { ...quotas, availability: { ...(quotas.availability as Json), generation: 'synthetic-generation' } }
    if (process.env.RECORD_TAL409) writeFileSync(FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`)
    expect(fixture).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')))
  })

  it('urgency, projection eligibility and pace status follow the profile thresholds saved through /api/settings (TAL-411)', async () => {
    const DEFAULTS = { warning_remaining_percent: 25, critical_remaining_percent: 10, pace_tolerance_percent: 3, pace_warning_burn_rate_percent: 125, pace_critical_burn_rate_percent: 175, pace_minimum_elapsed_hours: 12 }
    const classified = async () => {
      const source = ((await json(await s.get('/api/provider/quotas'))).sources as Json[]).find((q) => q.provider_id === 'anthropic')!
      return { urgency: source.urgency, windows: (source.windows as Json[]).map((w) => [w.projection_eligible, w.urgency, w.pace === null ? null : dictOf(w.pace).status]) }
    }
    // Session: 10% used, 1h into its 5h window. Weekly: 32% used, 3.4 points over pace at a 1.12x burn. Monthly: no pace.
    expect(await classified()).toEqual({ urgency: { remaining: 'healthy', pace: 'warning' }, windows: [
      [false, { remaining: 'healthy', pace: 'healthy' }, 'under'],
      [true, { remaining: 'healthy', pace: 'warning' }, 'over'],
      [false, { remaining: 'healthy', pace: 'healthy' }, null],
    ] })
    expect(dictOf(await json(await s.get('/api/settings'))).provider_quota_thresholds).toEqual(DEFAULTS)

    // Critical clamps to at most warning; an out-of-range value clamps to its range (TAL-2136).
    const saved = await json(await post(s, '/api/settings', { provider_quota_thresholds: { warning_remaining_percent: 95, critical_remaining_percent: 99, pace_tolerance_percent: 4, pace_minimum_elapsed_hours: 500 } }))
    const changed = { ...DEFAULTS, warning_remaining_percent: 95, critical_remaining_percent: 95, pace_tolerance_percent: 4, pace_minimum_elapsed_hours: 72 }
    expect(saved.provider_quota_thresholds).toEqual(changed)
    expect(dictOf(await json(await s.get('/api/settings'))).provider_quota_thresholds).toEqual(changed)
    // Projection now waits 72 hours, so the Weekly window is not yet eligible.
    expect(await classified()).toEqual({ urgency: { remaining: 'critical', pace: 'healthy' }, windows: [
      [false, { remaining: 'critical', pace: 'healthy' }, 'under'],
      [false, { remaining: 'critical', pace: 'healthy' }, 'on'],
      [false, { remaining: 'critical', pace: 'critical' }, null],
    ] })

    await post(s, '/api/settings', { provider_quota_thresholds: DEFAULTS })
    expect((await classified()).urgency).toEqual({ remaining: 'healthy', pace: 'warning' })
  })
})

describe('the model picker shows pool rate limits and the account quota level (TAL-807)', () => {
  const NOW = Date.parse('2026-09-28T08:00:00Z') / 1000
  const RESET = '2026-09-28T09:30:00Z'
  let s: TestServer
  let sidecar: FakeSidecar
  let limits: SidecarResult<'usage.limits'>['limits'] = {}
  let windows: Json[] = []
  interface Group { provider_id: string; limit?: unknown; quota_level?: string; models: { id: string; limit?: unknown }[] }
  const anthropic = async (): Promise<Group> => ((await json(await s.get('/api/models'))).groups as Group[]).find((g) => g.provider_id === 'anthropic')!
  // Fixture changes represent a new pool snapshot; explicit refresh evicts the picker cache.
  const setLimits = (value: typeof limits): void => { limits = value; s.deps.catalog.invalidate(s.state) }
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar, now: () => NOW })
    const configs = fakeConfigStore(sidecar)
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
    configs.set(s.state, { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' }, providers: { anthropic: { api_key: 'sk-ant-api03-synthetic-limit-test-key' } } })
    sidecar.respond('providers.model_ids', (params) => ({ provider: params.provider, model_ids: params.provider === 'anthropic' ? ['claude-opus-4-7', 'claude-sonnet-4-6'] : [], fallback: params.provider !== 'anthropic' }))
    sidecar.respond('providers.auth_status', (params) => ({ status: { logged_in: false, provider: params.provider ?? '', error: 'not logged in' } }))
    sidecar.respond('usage.limits', () => ({ limits }))
    sidecar.respond('usage.account', (params) => ({ snapshot: { provider: params.provider, available: true, title: 'Claude limits', fetched_at: '2026-09-28T07:59:30Z', details: [], windows } }))
  })
  afterAll(() => s.close())

  // Runs first: it needs the cold account-usage cache.
  it('the quota level follows the tightest account-scope window; an Opus weekly window at 100% never marks the account', async () => {
    setLimits({})
    windows = [
      { label: 'Current session', used_percent: 10, reset_at: '2026-09-28T12:00:00Z', scope: 'account' },
      { label: 'Current week', used_percent: 40, reset_at: '2026-10-03T08:00:00Z', scope: 'account' },
      { label: 'Opus week', used_percent: 100, reset_at: '2026-10-03T08:00:00Z', scope: 'model' },
    ]
    // The first picker read of a cold home waits for the provider's first account-usage read.
    const group = await anthropic()
    expect(group.quota_level).toBe('healthy')
    expect(group.limit).toBeUndefined()

    windows = [{ label: 'Current session', used_percent: 95, reset_at: '2026-09-28T12:00:00Z', scope: 'account' }, windows[2]!]
    await s.get('/api/provider/quota?provider=anthropic&refresh=1')
    expect((await anthropic()).quota_level).toBe('critical')

    // An account limit already says the login is out: the group carries the limit alone.
    setLimits({ anthropic: { scope: 'account', resets_at: RESET } })
    expect(await anthropic()).toMatchObject({ limit: { scope: 'account', resets_at: RESET } })
    expect((await anthropic()).quota_level).toBeUndefined()
    setLimits({})
  })

  it('an account-wide pool limit marks the group, and a model cooldown only that model', async () => {
    setLimits({ anthropic: { scope: 'account', resets_at: RESET } })
    let group = await anthropic()
    expect(group.limit).toEqual({ scope: 'account', resets_at: RESET })
    expect(group.models.map((m) => m.limit)).toEqual([undefined, undefined])
    expect(sidecar.calls.filter((c) => c.method === 'usage.limits').at(-1)?.params).toMatchObject({ providers: expect.arrayContaining([{ slug: 'anthropic', models: ['claude-opus-4-7', 'claude-sonnet-4-6'] }]) as unknown })

    setLimits({ anthropic: { scope: 'models', models: { 'claude-opus-4-7': RESET } } })
    group = await anthropic()
    expect(group.limit).toEqual({ scope: 'models', models: { 'claude-opus-4-7': RESET } })
    expect(group.models.map((m) => [m.id, m.limit])).toEqual([['claude-opus-4-7', { scope: 'model', resets_at: RESET }], ['claude-sonnet-4-6', undefined]])

    // An expired limit is gone from the sidecar's answer, so it is gone from the picker.
    setLimits({})
    group = await anthropic()
    expect(group.limit).toBeUndefined()
    expect(group.models.every((m) => m.limit === undefined)).toBe(true)
  })

  it('an Agent that cannot say, or a failing read, leaves the catalog without limits and without an error', async () => {
    const restore = sidecar.responderFor('usage.limits')
    sidecar.respond('usage.limits', () => { throw new SidecarError('unknown method', { code: -32601, condition: 'method_not_found' }) })
    s.deps.catalog.invalidate(s.state)
    const reads = sidecar.calls.filter((c) => c.method === 'usage.limits').length
    try {
      const res = await s.get('/api/models')
      expect(res.status).toBe(200)
      expect(sidecar.calls.filter((c) => c.method === 'usage.limits')).toHaveLength(reads + 1)
      const group = ((await json(res)).groups as Group[]).find((g) => g.provider_id === 'anthropic')!
      expect(group.limit).toBeUndefined()
    } finally {
      sidecar.respond('usage.limits', restore)
    }
  })
})

describe('OpenRouter cost history accrues on quota reads and ships server-computed pace (TAL-412)', () => {
  const NOW = Date.parse('2026-09-28T08:00:00Z') / 1000
  let s: TestServer
  let usage: number | null = 2.52
  let keyAvailable = true
  let snapshotFile = ''
  let configs: Map<string, Json>
  const seed = (snapshots: { date: string; used: number | null }[]): void => { mkdirSync(join(s.state, 'cost-snapshots'), { recursive: true }); writeFileSync(snapshotFile, JSON.stringify({ provider: 'openrouter', snapshots: snapshots.map((e) => ({ ...e, limit: null })) })) }
  const stored = (): { date: string; used: number | null }[] => (JSON.parse(readFileSync(snapshotFile, 'utf8')) as { snapshots: { date: string; used: number | null }[] }).snapshots
  const history = async (): Promise<Json> => json(await s.get('/api/provider/cost-history?provider=openrouter'))
  beforeAll(async () => {
    const sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar, now: () => NOW })
    snapshotFile = join(s.state, 'cost-snapshots', 'openrouter.json')
    configs = fakeConfigStore(sidecar)
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
    configs.set(s.state, { model: { default: 'anthropic/claude-sonnet-4.6', provider: 'openrouter' } })
    writeEnvFile(join(s.state, '.env'), { OPENROUTER_API_KEY: 'sk-or-synthetic-cost-history-1234' })
    sidecar.respond('providers.model_ids', (params) => ({ provider: params.provider, model_ids: [] }))
    sidecar.respond('providers.auth_status', (params) => ({ status: { logged_in: false, provider: params.provider ?? '', error: 'not logged in' } }))
    // The sidecar reads OpenRouter's key endpoint (TAL-548); `configuredDown` fails only the configured key's own read.
    sidecar.respond('usage.balance', (params) => {
      const ok = keyAvailable && !(configuredDown && !params.credential_id)
      return { status: ok ? 'ok' : 'http_error', http_status: ok ? null : 503, quota: ok ? { usage, limit: 100, limit_remaining: 50 } : null, label: ok ? 'synthetic' : null, is_available: null, balances: [], windows: [] }
    })
    sidecar.respond('usage.pool', (params) => ({ entries: params.provider === 'openrouter' ? pool : [] }))
  })
  let pool: SidecarResult<'usage.pool'>['entries'] = []
  let configuredDown = false
  afterAll(() => s.close())

  it('a quota read records today\'s snapshot, so cost history shows it without being called first', async () => {
    seed([{ date: '2026-09-27', used: 1.5 }])
    usage = 2.52
    expect((await json(await s.get('/api/provider/quota?provider=openrouter'))).status).toBe('available')
    expect(stored()).toEqual([{ date: '2026-09-27', used: 1.5, limit: null }, { date: '2026-09-28', used: 2.52, limit: 100 }])
    // The batched route updates the same day's snapshot in place.
    usage = 3
    const quotas = await json(await s.get('/api/provider/quotas'))
    expect((quotas.sources as Json[]).find((q) => q.provider_id === 'openrouter')).toMatchObject({ status: 'available' })
    expect(stored().at(-1)).toEqual({ date: '2026-09-28', used: 3, limit: 100 })
    // An unavailable key endpoint writes nothing, yet history still shows the snapshot the quota reads recorded.
    keyAvailable = false
    try {
      expect(await history()).toMatchObject({ status: 'unavailable', snapshots: [{ date: '2026-09-27', used: 1.5, delta: null, bar_percent: 0 }, { date: '2026-09-28', used: 3, delta: 1.5, bar_percent: 100 }], monthly_pace: 45, has_enough_data: true })
    } finally {
      keyAvailable = true
    }
  })

  it('a pooled OpenRouter account records the cost snapshot only when it is the configured key (TAL-548)', async () => {
    s.deps.catalog.invalidate(s.state)
    const account = { credential_id: 'or-1', label: 'work@example.test', status: 'available' as const, unavailable_reason: null, retry_after: null }
    try {
      // Another account's read records nothing; the configured key's own source is the one that would.
      rmSync(snapshotFile, { force: true })
      pool = [{ ...account, matches_api_key: false }]
      configuredDown = true
      usage = 4
      let sources = ((await json(await s.get('/api/provider/quotas'))).sources as Json[]).filter((q) => q.provider_id === 'openrouter')
      expect(sources.map((q) => [q.account_label, q.status])).toEqual([['OpenRouter', 'unavailable'], ['work@example.test', 'available']])
      expect(existsSync(snapshotFile)).toBe(false)
      // The account holding the configured key is its only source, and its read records the snapshot.
      pool = [{ ...account, matches_api_key: true }]
      configuredDown = false
      s.deps.catalog.invalidate(s.state)
      sources = ((await json(await s.get('/api/provider/quotas'))).sources as Json[]).filter((q) => q.provider_id === 'openrouter')
      expect(sources).toMatchObject([{ account_label: 'work@example.test', status: 'available', quota: { usage: 4, limit: 100, limit_remaining: 50 } }])
      expect(stored()).toEqual([{ date: '2026-09-28', used: 4, limit: 100 }])
    } finally {
      pool = []
      configuredDown = false
      usage = 2.52
    }
  })

  it('pace, budget percent and level, and bar heights follow the legacy formulas', async () => {
    // A null `used` breaks two deltas, a drop resets the delta to `used`, and a tiny positive delta takes the 2% floor.
    seed([{ date: '2026-09-22', used: 10 }, { date: '2026-09-23', used: null }, { date: '2026-09-24', used: 11 }, { date: '2026-09-25', used: 13 }, { date: '2026-09-26', used: 0.5 }, { date: '2026-09-27', used: 0.52 }])
    usage = 2.52
    await post(s, '/api/settings', { provider_cost_budget: null })
    const body = await history()
    expect(body).toMatchObject({ ok: true, status: 'available', window_days: 7, monthly_budget: null, monthly_pace: 33.9, has_enough_data: true, budget_percent: null, budget_level: null })
    expect(body.snapshots).toEqual([
      { date: '2026-09-22', used: 10, delta: null, bar_percent: 0 },
      { date: '2026-09-23', used: null, delta: null, bar_percent: 0 },
      { date: '2026-09-24', used: 11, delta: null, bar_percent: 0 },
      { date: '2026-09-25', used: 13, delta: 2, bar_percent: 100 },
      { date: '2026-09-26', used: 0.5, delta: 0.5, bar_percent: 25 },
      { date: '2026-09-27', used: 0.52, delta: 0.02, bar_percent: 2 },
      { date: '2026-09-28', used: 2.52, delta: 2, bar_percent: 100 },
    ])
    // round(33.9 / budget × 100): 79 is ok, 80 starts warn, 99 is still warn, 100 is over.
    for (const [budget, percent, level] of [[42.91, 79, 'ok'], [42.37, 80, 'warn'], [34.24, 99, 'warn'], [33.9, 100, 'over']] as const) {
      await post(s, '/api/settings', { provider_cost_budget: budget })
      expect(await history()).toMatchObject({ monthly_budget: budget, monthly_pace: 33.9, budget_percent: percent, budget_level: level })
    }
    // The live fixture the Web contract test parses is this exact response.
    await post(s, '/api/settings', { provider_cost_budget: 42.37 })
    expect(await history()).toEqual((JSON.parse(readFileSync(join(import.meta.dirname, '../../../frontend/src/schemas/__fixtures__/live/provider_cost_history.json'), 'utf8')) as { body: unknown }).body)
    await post(s, '/api/settings', { provider_cost_budget: null })
  })

  it('a single snapshot has no delta, so there is no pace, budget percent, or level', async () => {
    rmSync(snapshotFile, { force: true })
    await post(s, '/api/settings', { provider_cost_budget: 50 })
    await s.get('/api/provider/quota?provider=openrouter')
    expect(await history()).toMatchObject({ monthly_budget: 50, snapshots: [{ date: '2026-09-28', used: 2.52, delta: null, bar_percent: 0 }], monthly_pace: null, has_enough_data: false, budget_percent: null, budget_level: null })
    await post(s, '/api/settings', { provider_cost_budget: null })
  })

  it('a key stored as config.yaml model.api_key or under a provider alias records and shows history too', async () => {
    const envFile = join(s.state, '.env')
    writeEnvFile(envFile, { OPENROUTER_API_KEY: null })
    try {
      for (const config of [{ model: { default: 'anthropic/claude-sonnet-4.6', provider: 'openrouter', api_key: 'sk-or-synthetic-model-key-1234' } }, { model: { default: 'claude-sonnet-4-6', provider: 'anthropic' }, providers: { OpenRouter: { api_key: 'sk-or-synthetic-alias-key-1234' } } }]) {
        configs.set(s.state, config)
        s.deps.agentConfig.invalidate()
        s.deps.catalog.invalidate()
        rmSync(snapshotFile, { force: true })
        expect((await json(await s.get('/api/provider/quota?provider=openrouter'))).status).toBe('available')
        expect(stored()).toEqual([{ date: '2026-09-28', used: 2.52, limit: 100 }])
        expect(await history()).toMatchObject({ ok: true, status: 'available' })
      }
    } finally {
      writeEnvFile(envFile, { OPENROUTER_API_KEY: 'sk-or-synthetic-cost-history-1234' })
      configs.set(s.state, { model: { default: 'anthropic/claude-sonnet-4.6', provider: 'openrouter' } })
      s.deps.agentConfig.invalidate()
      s.deps.catalog.invalidate()
    }
  })

  it('every cost-history branch answers its contract', async () => {
    const { ProviderCostHistorySchema } = await import('@maudecode/talaria-web-contracts')
    for (const provider of ['openrouter', 'zai', '']) {
      const res = await s.get(`/api/provider/cost-history?provider=${provider}`)
      expect(ProviderCostHistorySchema.safeParse(await res.json()).success).toBe(true)
    }
  })
})

describe('catalog helpers', () => {
  it('labels, prefixes, and dedupe follow the Python rules', () => {
    expect(formatOllamaLabel('qwen3-vl:235b-instruct')).toBe('Qwen3 VL (235B Instruct)')
    expect(labelForModel('@nous:openai/gpt-5.4-mini', [])).toBe('GPT 5.4 Mini')
    expect(labelForModel('claude-opus-4.7', [{ provider: 'Anthropic', provider_id: 'anthropic', models: [{ id: 'anthropic/claude-opus-4.7', label: 'Claude Opus 4.7' }] }])).toBe('Claude Opus 4.7')
    expect(applyProviderPrefix([{ id: 'x', label: 'x' }, { id: 'a/b', label: 'ab' }], 'zai', 'anthropic').map((m) => m.id)).toEqual(['@zai:x', 'a/b'])
    expect(applyProviderPrefix([{ id: 'a/b', label: 'ab' }], 'nous', null).map((m) => m.id)).toEqual(['@nous:a/b'])
    expect(applyProviderPrefix([{ id: 'x', label: 'x' }], 'zai', null).map((m) => m.id)).toEqual(['x'])
    const groups = [{ provider: 'B', provider_id: 'b', models: [{ id: 'gpt', label: 'g' }] }, { provider: 'A', provider_id: 'a', models: [{ id: 'gpt', label: 'g' }] }]
    deduplicateModelIds(groups)
    expect(groups.map((g) => g.models[0]?.id)).toEqual(['@b:gpt', 'gpt'])
  })

  it('labels dashed version numbers as dotted versions', () => {
    expect(labelForModel('claude-opus-5-5', [])).toBe('Claude Opus 5.5')
    expect(labelForModel('claude-opus-4-7', [])).toBe('Claude Opus 4.7')
    expect(labelForModel('claude-sonnet-4-5-20250929', [])).toBe('Claude Sonnet 4.5 (2025-09-29)')
    expect(labelForModel('anthropic/claude-3-5-haiku-20241022', [])).toBe('Claude 3.5 Haiku (2024-10-22)')
    expect(labelForModel('claude-opus-4.7', [])).toBe('Claude Opus 4.7')
    expect(labelForModel('gpt-6-sol', [])).toBe('GPT 6 SOL')
    expect(labelForModel('gpt-4o-2024-08-06', [])).toBe('GPT 4O 2024 08 06')
    expect(labelForModel('llama3:8b', [])).toBe('Llama3 (8B)')
  })

  it('slugs custom providers and coerces efforts down the ladder', () => {
    expect(customProviderSlug('Local (127.0.0.1:15721)')).toBe('custom:local-127.0.0.1-15721')
    expect(coerceReasoningEffort('max', ['low', 'medium', 'high'])).toBe('high')
    expect(coerceReasoningEffort('none', ['low'])).toBe('none')
    expect(coerceReasoningEffort('silly', ['low'])).toBe('')
    // No resolved capability list: `max` degrades to `xhigh` for an unknown/custom provider, stays for a known one.
    expect(coerceReasoningEffort('max', [], 'custom')).toBe('xhigh')
    expect(coerceReasoningEffort('ultra', [], 'custom:proxy')).toBe('xhigh')
    expect(coerceReasoningEffort('max', [], 'anthropic')).toBe('max')
    expect(coerceReasoningEffort('high', [], 'custom')).toBe('high')
    expect(coerceReasoningEffort('max', [])).toBe('xhigh')
    // TAL-3247: persistent is route-gated, never coerced onto xhigh or another level.
    expect(coerceReasoningEffort('persistent', ['low', 'medium', 'high', 'persistent'])).toBe('persistent')
    expect(coerceReasoningEffort('persistent', ['low', 'medium', 'high'])).toBe('')
    expect(coerceReasoningEffort('persistent', [], 'custom')).toBe('')
    expect(coerceReasoningEffort('persistent', [], 'openai')).toBe('')
    expect(coerceReasoningEffort('ultra', ['low', 'medium', 'high', 'persistent'])).toBe('high')
    expect(splitProviderModel('@anthropic:claude-x', null)).toEqual(['claude-x', 'anthropic'])
  })
})

describe('isolated profile mode', () => {
  let s: TestServer
  let home = ''
  beforeAll(async () => {
    const base = tempDir('talaria-isolated-')
    home = join(base, 'profiles', 'tenant')
    mkdirSync(home, { recursive: true })
    const sidecar = new FakeSidecar()
    sidecar.respond('profiles.list', () => ({ profiles: [{ name: 'default', path: base, is_default: true, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 }, { name: 'other', path: join(base, 'profiles', 'other'), is_default: false, gateway_running: false, model: null, provider: null, has_env: false, visible: true, skill_count: 0, enabled_skills: 0, total_skills: 0 }] }))
    s = await bootTestServer({ sidecar, env: { TALARIA_WEB_ISOLATED_PROFILE: '1', HERMES_HOME: home } })
  })
  afterAll(async () => { await s.close(); rmSync(join(home, '..', '..'), { recursive: true, force: true }) })

  it('pins the process to the HERMES_HOME profile and refuses every cross-profile surface', async () => {
    expect(s.deps.isolatedProfileMode()).toBe(true)
    expect(s.deps.activeProfile()).toBe('tenant')
    expect(s.deps.profileHome('tenant')).toBe(home)
    let body = await json(await s.get('/api/profiles'))
    expect((body.profiles as Json[]).map((p) => p.name)).toEqual(['tenant'])
    expect((body.profiles as Json[])[0]).toMatchObject({ display_name: '', description: '', has_avatar: false, canonical_session: null })
    expect(body.single_profile_mode).toBe(true)
    let res = await post(s, '/api/profile/switch', { name: 'other' })
    expect(res.status).toBe(403)
    res = await post(s, '/api/profile/create', { name: 'other2' })
    expect(res.status).toBe(403)
    res = await post(s, '/api/profile/delete', { name: 'other' })
    expect(res.status).toBe(403)
    res = await post(s, '/api/profile/update', { name: 'tenant', display_name: 'Tenant' })
    expect(res.status).toBe(403)
    body = await json(await s.get('/api/sessions?all_profiles=1'))
    expect(body).toMatchObject({ active_profile: 'tenant', all_profiles: false })
    body = await json(await s.get('/api/crons?all_profiles=1'))
    expect(body.all_profiles).toBe(false)
  })

  // The Agent reads `<root>/config.yaml`, which a pinned profile's server cannot address (TAL-1828).
  it('offers no Group Chat limits', async () => {
    expect((await json(await s.get('/api/settings'))).group_discussion_max_rounds).toBeNull()
    const refused = await post(s, '/api/settings', { group_discussion_max_rounds: 5 })
    expect(refused.status).toBe(409)
    expect(await json(refused)).toMatchObject({ condition: 'setting_unavailable' })
  })

  describe('isolation flag semantics', () => {
    const opened: TestServer[] = []
    const bases: string[] = []
    afterAll(async () => { for (const s of opened) await s.close() })
    const boot = async (env: Record<string, string>, profile = 'webui', rows: Json[] = [row('default', { is_default: true }), row('webui'), row('other')], extraEnv: (base: string) => Record<string, string> = () => ({})): Promise<{ s: TestServer; home: string; base: string }> => {
      const { base, home } = profileShapedHome(profile)
      bases.push(base)
      Object.assign(env, extraEnv(base))
      for (const r of rows) { mkdirSync(join(base, 'profiles', String(r.name)), { recursive: true }); writeFileSync(join(base, 'profiles', String(r.name), 'config.yaml'), '# seed\n') }
      writeFileSync(join(home, 'config.yaml'), '# seed\n')
      writeFileSync(join(base, 'config.yaml'), '# seed\n')
      const sidecar = new FakeSidecar()
      sidecar.respond('profiles.list', () => ({ profiles: rows.map((r) => ({ ...r, path: r.is_default ? base : join(base, 'profiles', String(r.name)) })) as never[] }))
      sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: { workspace: params.profile_home } }))
      const s = await bootTestServer({ sidecar, env: { HERMES_HOME: home, ...env } })
      opened.push(s)
      return { s, home, base }
    }

    it('a profiles/<name> home without the flag is not isolated', async () => {
      const { s } = await boot({})
      expect(s.deps.isolatedProfileMode()).toBe(false)
    })

    it('a normal named-profile launch lists every profile', async () => {
      const { s } = await boot({})
      const body = await json(await s.get('/api/profiles'))
      expect((body.profiles as Json[]).map((p) => p.name)).toEqual(['default', 'webui', 'other'])
      expect(body.single_profile_mode).toBe(false)
    })

    it('switching profiles stays allowed under a named-profile home', async () => {
      const { s } = await boot({})
      expect((await post(s, '/api/profile/switch', { name: 'other' })).status).toBe(200)
    })

    it('every truthy flag spelling plus the profile shape isolates', async () => {
      for (const value of ['1', 'true', 'TRUE', 'yes', 'on']) {
        const { s } = await boot({ TALARIA_WEB_ISOLATED_PROFILE: value })
        expect(s.deps.isolatedProfileMode(), value).toBe(true)
        expect(s.deps.activeProfile()).toBe('webui')
      }
    })

    it('the flag with a base home stays off', async () => {
      const sidecar = new FakeSidecar()
      const s = await bootTestServer({ sidecar, env: { TALARIA_WEB_ISOLATED_PROFILE: '1' } })
      opened.push(s)
      expect(s.deps.isolatedProfileMode()).toBe(false)
    })

    it('falsey flag values keep isolation off even with the profile shape', async () => {
      for (const value of ['', '0', 'false', 'no', 'off', '  ']) {
        const { s } = await boot({ TALARIA_WEB_ISOLATED_PROFILE: value })
        expect(s.deps.isolatedProfileMode(), JSON.stringify(value)).toBe(false)
      }
    })

    it('the pinned profile .env cannot turn the startup flag off', () => {
      const { base, home } = profileShapedHome('tenant')
      bases.push(base)
      mkdirSync(join(base, 'web'))
      writeFileSync(join(home, '.env'), 'TALARIA_WEB_ISOLATED_PROFILE=0\nORDINARY_KEY=loaded\n')
      const env: Record<string, string | undefined> = { HERMES_HOME: home, TALARIA_WEB_ISOLATED_PROFILE: '1' }
      loadStartupEnv({ env, webRoot: join(base, 'web'), home: base })
      expect(env.TALARIA_WEB_ISOLATED_PROFILE).toBe('1')
      expect(env.ORDINARY_KEY).toBe('loaded')
    })

    it('HERMES_BASE_HOME alongside the pinned home keeps isolation on', async () => {
      const { s } = await boot({ TALARIA_WEB_ISOLATED_PROFILE: '1' }, 'webui', undefined, (base) => ({ HERMES_BASE_HOME: base }))
      expect(s.deps.isolatedProfileMode()).toBe(true)
    })

    it('a pinned profiles/default home stays pinned for the default name', async () => {
      const { s, home } = await boot({ TALARIA_WEB_ISOLATED_PROFILE: '1' }, 'default')
      expect(s.deps.activeProfile()).toBe('default')
      expect(s.deps.profileHome('default')).toBe(home)
      expect(s.deps.profileHome('')).toBe(home)
    })

    it('a foreign profile name resolves to the pinned home', async () => {
      const { s, home } = await boot({ TALARIA_WEB_ISOLATED_PROFILE: '1' })
      expect(s.deps.profileHome('other')).toBe(home)
      expect(s.deps.profileHome('default')).toBe(home)
    })

    it('the isolated list carries one row whose path is the pinned home', async () => {
      const { s, home } = await boot({ TALARIA_WEB_ISOLATED_PROFILE: '1' }, 'default', [row('default', { is_default: true }), row('default')])
      const profiles = (await json(await s.get('/api/profiles'))).profiles as Json[]
      expect(profiles).toHaveLength(1)
      expect(profiles[0]).toMatchObject({ name: 'default', path: home })
    })

    it('switching to the pinned profile passes the guard', async () => {
      const { s } = await boot({ TALARIA_WEB_ISOLATED_PROFILE: '1' })
      expect((await post(s, '/api/profile/switch', { name: 'webui' })).status).toBe(200)
      expect((await post(s, '/api/profile/switch', { name: 'other' })).status).toBe(403)
    })

    it('switching to default in a pinned profiles/default home reads the pinned config', async () => {
      const { s, home } = await boot({ TALARIA_WEB_ISOLATED_PROFILE: '1' }, 'default')
      const res = await post(s, '/api/profile/switch', { name: 'default' })
      expect(res.status).toBe(200)
      expect(realpathSync(String((await json(res)).default_workspace))).toBe(realpathSync(home))
    })
  })
})

describe('an escaped process-wide profile', () => {
  it('refuses profile-scoped API requests instead of serving the root home, and leaves listing and switching away open', async () => {
    const base = tempDir('talaria-escaped-')
    const outside = tempDir('talaria-escape-')
    mkdirSync(join(base, 'profiles'), { recursive: true })
    symlinkSync(outside, join(base, 'profiles', 'rogue'))
    writeFileSync(join(base, 'active_profile'), 'rogue\n')
    writeFileSync(join(base, 'config.yaml'), '# seed\n')
    const sidecar = new FakeSidecar()
    sidecar.respond('profiles.list', () => ({ profiles: [row('default', { is_default: true, path: base })] as never[] }))
    sidecar.respond('config.get', (params) => ({ path: join(params.profile_home, 'config.yaml'), exists: true, config: {} }))
    const s = await bootTestServer({ sidecar, env: { HERMES_HOME: base } })
    try {
      expect(s.deps.activeProfile()).toBe('rogue')
      const refused = await s.get('/api/profile/active')
      expect(refused.status).toBe(400)
      expect(await refused.text()).toContain('outside the profiles directory')
      expect((await s.get('/api/profiles')).status).toBe(200)
      expect((await post(s, '/api/profile/switch', { name: 'default' })).status).toBe(200)
      // The sidecar-wide completion drain still runs, scoped to the base home instead of failing on every tick.
      const drained: string[] = []
      sidecar.respond('process.drain', (params) => { drained.push(params.profile_home); return { events: [] } })
      await s.deps.completions.drainOnce()
      expect(drained).toEqual([base])
    } finally {
      await s.close()
    }
  })
})

describe('profile home routing and root aliases', () => {
  let s: TestServer
  let sidecar: FakeSidecar
  beforeAll(async () => {
    sidecar = new FakeSidecar()
    sidecar.respond('profiles.list', () => ({ profiles: [row('default', { is_default: true }), row('ayan'), row('haku')] as never[] }))
    s = await bootTestServer({ sidecar })
    mkdirSync(join(s.state, 'profiles', 'ayan'), { recursive: true })
  })
  afterAll(() => s.close())

  it('an existing profile resolves to its directory', () => {
    expect(s.deps.profileHome('ayan')).toBe(join(s.state, 'profiles', 'ayan'))
  })

  it('a profile that does not exist yet still resolves under profiles/', () => {
    expect(s.deps.profileHome('newprofile')).toBe(join(s.state, 'profiles', 'newprofile'))
  })

  it('an empty profile name resolves to the base home', () => {
    expect(s.deps.profileHome('')).toBe(s.state)
  })

  it('deleting a renamed root profile is refused', async () => {
    sidecar.respond('profiles.list', () => ({ profiles: [row('kinni', { is_default: true }), row('haku')] as never[] }))
    s.deps.profiles.invalidate()
    await s.deps.profiles.warmRootAliases()
    const res = await post(s, '/api/profile/delete', { name: 'kinni' })
    expect(res.status).toBe(400)
    expect(String((await json(res)).error)).toContain('Cannot delete the default profile')
  })
})

describe('settings save response keeps the derived fields a load returns', () => {
  const DERIVED = ['password_env_var', 'webui_version', 'agent_version', 'update_channel', 'update_channels', 'agent_update_channel', 'agent_update_channels', 'agent_channel_selectable', 'update_channel_version'] as const
  it.each([{ password: '' }, { password: 'correct horse battery' }])('a single toggle save matches the next GET (env password: %j)', async ({ password }) => {
    const s = await bootTestServer({ env: password ? { TALARIA_WEB_PASSWORD: password } : {} })
    try {
      let headers: Record<string, string> = {}
      if (password) {
        const login = await post(s, '/api/auth/login', { password })
        const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
        headers = { cookie, 'x-hermes-csrf-token': await csrfFor(s, cookie) }
      }
      const saved = await json(await post(s, '/api/settings', { ignore_agent_updates: true }, headers))
      const loaded = await json(await s.get('/api/settings', { headers }))
      expect(saved.password_env_var).toBe(Boolean(password))
      for (const key of DERIVED) expect(saved[key], key).toEqual(loaded[key])
    } finally { await s.close() }
  })

  it('offers the Nightly Web channel and persists choosing it (TAL-1569)', async () => {
    const s = await bootTestServer()
    try {
      expect(await json(await post(s, '/api/settings', { update_channel: 'nightly' }))).toMatchObject({ update_channel: 'nightly', update_channels: ['stable', 'nightly', 'experimental'] })
      expect(await json(await s.get('/api/settings'))).toMatchObject({ update_channel: 'nightly' })
    } finally { await s.close() }
  })

  it('exposes Agent update channels, reads legacy experimental as main, and persists canary (TAL-3125)', async () => {
    const fake = new FakeSidecar()
    const s = await bootTestServer({ sidecar: fake })
    try {
      const initial = await json(await s.get('/api/settings'))
      expect(initial).toMatchObject({
        agent_update_channel: 'stable',
        agent_update_channels: ['stable', 'canary', 'main'],
        agent_channel_selectable: true,
      })
      const existing = await s.deps.sessionStore.deps.storage.documents.get('settings', 'settings')
      const stored = (existing?.value && typeof existing.value === 'object' ? existing.value : {}) as Record<string, unknown>
      await s.deps.sessionStore.deps.storage.documents.put('settings', 'settings', { ...stored, agent_update_channel: 'experimental' }, existing?.revision ?? null)
      expect(await json(await s.get('/api/settings'))).toMatchObject({ agent_update_channel: 'main' })
      expect(await json(await post(s, '/api/settings', { agent_update_channel: 'canary' }))).toMatchObject({
        agent_update_channel: 'canary',
        agent_update_channels: ['stable', 'canary', 'main'],
        agent_channel_selectable: true,
      })
      expect(fake.calls.filter((c) => c.method === 'runtime.agent_update_channel' && (c.params as { action: string }).action === 'set')).toContainEqual({
        method: 'runtime.agent_update_channel',
        params: { action: 'set', channel: 'canary' },
      })
      expect(await json(await s.get('/api/settings'))).toMatchObject({ agent_update_channel: 'canary' })
      // Persisted settings keep Stable-readable `agent_update_channel` alongside additive `agent_update_track` (TAL-343).
      const canaryRaw = (await s.deps.sessionStore.deps.storage.documents.get('settings', 'settings'))?.value as Record<string, unknown>
      expect(canaryRaw).toMatchObject({ agent_update_channel: 'stable', agent_update_track: 'canary' })
      expect('agent_update_track' in (await json(await s.get('/api/settings')))).toBe(false)
      // Legacy client write of 'experimental' normalizes to 'main', syncs 'main' to the Agent, and stays Stable-readable on disk.
      expect(await json(await post(s, '/api/settings', { agent_update_channel: 'experimental' }))).toMatchObject({ agent_update_channel: 'main' })
      expect(fake.calls.filter((c) => c.method === 'runtime.agent_update_channel' && (c.params as { action: string }).action === 'set').at(-1)).toEqual({
        method: 'runtime.agent_update_channel',
        params: { action: 'set', channel: 'main' },
      })
      const mainDoc = await s.deps.sessionStore.deps.storage.documents.get('settings', 'settings')
      const mainRaw = (mainDoc?.value ?? {}) as Record<string, unknown>
      expect(mainRaw).toMatchObject({ agent_update_channel: 'experimental', agent_update_track: 'main' })
      // Switching back to Stable (`web-v1.27.0`) and selecting 'stable' is honored on upgrade back.
      await s.deps.sessionStore.deps.storage.documents.put('settings', 'settings', { ...mainRaw, agent_update_channel: 'stable' }, mainDoc?.revision ?? null)
      expect(await json(await s.get('/api/settings'))).toMatchObject({ agent_update_channel: 'stable' })
    } finally { await s.close() }
  })

  it('syncs Agent channels cleanly on older Agents without update_channel and fails closed when locked or non-selectable (TAL-3125)', async () => {
    const fake = new FakeSidecar()
    const s = await bootTestServer({ sidecar: fake })
    try {
      // Older Agent without hermes_cli.update_channel falls back cleanly while preserving selection.
      fake.respond('runtime.agent_update_channel', (params) => (
        params.action === 'set'
          ? { ok: true, supported: false, selectable: true, synced: false, reason: 'unsupported' }
          : { ok: true, supported: false, selectable: true }
      ))
      expect(await json(await post(s, '/api/settings', { agent_update_channel: 'canary' }))).toMatchObject({
        agent_update_channel: 'canary',
        agent_channel_selectable: true,
      })
      // Busy UpdateLock refuses with 409 without mutating persisted settings.
      fake.respond('runtime.agent_update_channel', (params) => (
        params.action === 'set'
          ? { ok: false, supported: true, selectable: true, synced: false, reason: 'update_in_progress' }
          : { ok: true, supported: true, selectable: true }
      ))
      expect((await post(s, '/api/settings', { agent_update_channel: 'main' })).status).toBe(409)
      expect(await json(await s.get('/api/settings'))).toMatchObject({ agent_update_channel: 'canary' })
      // Managed config refuses with 403 and exposes agent_channel_selectable: false.
      fake.respond('runtime.agent_update_channel', (params) => (
        params.action === 'set'
          ? { ok: false, supported: true, selectable: false, synced: false, reason: 'managed_config' }
          : { ok: true, supported: true, selectable: false, reason: 'managed_config' }
      ))
      expect(await json(await s.get('/api/settings'))).toMatchObject({ agent_channel_selectable: false })
      expect((await post(s, '/api/settings', { agent_update_channel: 'stable' })).status).toBe(403)
      // Unchanged channel in a multi-key save still succeeds when non-selectable.
      expect((await post(s, '/api/settings', { agent_update_channel: 'canary', show_tps: true })).status).toBe(200)
      expect(await json(await s.get('/api/settings'))).toMatchObject({ agent_update_channel: 'canary', show_tps: true })
    } finally { await s.close() }
  })
})

describe('Agent speed tiers (TAL-788)', () => {
  let server: TestServer
  let fake: FakeSidecar
  let saved: Map<string, Json>
  beforeAll(async () => {
    fake = new FakeSidecar()
    server = await bootTestServer({ sidecar: fake })
    saved = fakeConfigStore(fake)
    writeFileSync(join(server.state, 'config.yaml'), '# synthetic speed config\n')
    fake.respond('models.speed_tiers', (params) => ({ tiers: params.routes.map((route): SpeedTier[] => route.base_url?.includes('proxy.example') ? [] : [
      { id: 'standard', service_tier: 'default' },
      { id: route.provider === 'anthropic' ? 'fast' : 'priority', service_tier: 'priority' },
      ...(route.model === 'gpt-6-astra' ? [{ id: 'ultrafast', service_tier: 'ultrafast' } as const] : []),
    ]) }))
  })
  afterAll(() => server.close())

  it('preserves a CLI-set Fast tier when saving GPT-6 Sol', async () => {
    saved.set(server.state, { model: { default: 'gpt-6-sol', provider: 'openai-codex', service_tier: 'priority' } })
    server.deps.agentConfig.invalidate()
    const response = await post(server, '/api/model/set', { scope: 'main', model: 'gpt-6-sol', provider: 'openai-codex' })
    expect(response.status).toBe(200)
    expect(saved.get(server.state)?.model).toMatchObject({ service_tier: 'priority' })
  })

  it('round-trips Ultrafast and rejects unsupported writes without changing config', async () => {
    const selection = { scope: 'main', model: 'gpt-6-astra', provider: 'openai-codex' }
    expect((await post(server, '/api/model/set', { ...selection, advanced: { service_tier: 'ultrafast' } })).status).toBe(200)
    expect((await json(await server.get('/api/model/auxiliary'))).main).toMatchObject({ service_tier: 'ultrafast', supported_speed_tiers: [
      { id: 'standard', service_tier: 'default' }, { id: 'priority', service_tier: 'priority' }, { id: 'ultrafast', service_tier: 'ultrafast' },
    ] })
    const before = structuredClone(saved.get(server.state))
    for (const path of ['/api/model/set', '/api/default-model']) {
      expect((await post(server, path, { ...selection, advanced: { service_tier: 'ultrafast', base_url: 'https://proxy.example/v1' } })).status).toBe(400)
      expect(saved.get(server.state)).toEqual(before)
    }
    expect((await post(server, '/api/default-model', { ...selection, advanced: { service_tier: 'default' } })).status).toBe(200)
    expect(saved.get(server.state)?.model).not.toHaveProperty('service_tier')
  })
  it('stamps catalog and live entries with the resolved route tiers', async () => {
    const ids = ['gpt-6-astra', ...Array.from({ length: 29 }, (_, i) => `gpt-6-sol-${String(i)}`)]
    fake.respond('providers.model_ids', (params) => ({ provider: params.provider, model_ids: params.provider === 'openai' ? ids : [] }))
    saved.set(server.state, { model: { default: 'gpt-6-astra', provider: 'openai' }, providers: { openai: { api_key: 'synthetic-key' } } })
    server.deps.agentConfig.invalidate()
    server.deps.catalog.invalidate()
    const catalog = await server.deps.catalog.models(server.state)
    const group = catalog.groups.find((g) => g.provider_id === 'openai')!
    for (const entry of group.models) {
      expect(entry.supported_speed_tiers).toContainEqual({ id: 'priority', service_tier: 'priority' })
    }
    expect(group.models.find((e) => e.bare_id === 'gpt-6-astra')?.supported_speed_tiers).toContainEqual({ id: 'ultrafast', service_tier: 'ultrafast' })
    const live = await server.deps.catalog.liveModels(server.state, 'openai')
    expect((live.models as Json[])[0]?.supported_speed_tiers).toContainEqual({ id: 'ultrafast', service_tier: 'ultrafast' })
    saved.set(server.state, { model: { default: 'gpt-6-astra', provider: 'openai' }, providers: { openai: { api_key: 'synthetic-key', base_url: 'https://proxy.example/v1' } } })
    server.deps.agentConfig.invalidate()
    server.deps.catalog.invalidate()
    const proxy = await server.deps.catalog.liveModels(server.state, 'openai')
    expect((proxy.models as Json[]).every((m) => Array.isArray(m.supported_speed_tiers) && m.supported_speed_tiers.length === 0)).toBe(true)
  })

  it('keeps auxiliary reads available and config intact when tier resolution fails', async () => {
    const responder = fake.responderFor('models.speed_tiers')
    saved.set(server.state, { model: { default: 'gpt-6-astra', provider: 'openai-codex', service_tier: 'ultrafast' } })
    server.deps.agentConfig.invalidate()
    const before = structuredClone(saved.get(server.state))
    fake.respond('models.speed_tiers', () => { throw new Error('resolver unavailable') })
    try {
      const read = await server.get('/api/model/auxiliary')
      expect(read.status).toBe(200)
      const auxiliary = await json(read)
      expect(auxiliary.main).toMatchObject({ model: 'gpt-6-astra', supported_speed_tiers: [] })
      expect(auxiliary.tasks).toHaveLength(15)
      const res = await post(server, '/api/model/set', { scope: 'main', model: 'gpt-6-astra', provider: 'openai-codex' })
      expect(res.status).toBe(503)
      expect(saved.get(server.state)).toEqual(before)
    } finally { fake.respond('models.speed_tiers', responder) }
  })

})

it('reserves the root-scoped Group Chat limits for an owner (TAL-1828)', async () => {
  const native = new FakeSidecar()
  const server = await bootTestServer({ sidecar: native, env: { TALARIA_WEB_PASSWORD: 'synthetic-test-password' } })
  const configs = fakeConfigStore(native)
  writeFileSync(join(server.state, 'config.yaml'), '# owned config\n')
  configs.set(server.state, {})
  const session = (bound: boolean) => {
    const value = server.deps.auth.createSession({ authType: 'password', ...(bound ? { boundProfile: 'default' } : {}) })
    return { cookie: `${server.deps.auth.cookieName()}=${value}`, origin: server.base, 'x-csrf-token': server.deps.auth.csrfTokenForSession(value) ?? '' }
  }
  try {
    const member = session(true)
    expect((await json(await server.get('/api/settings', { headers: member }))).group_discussion_max_rounds).toBeNull()
    expect((await post(server, '/api/settings', { group_discussion_max_rounds: 5 }, member)).status).toBe(403)
    expect(configs.get(server.state)).toEqual({})
    const owner = session(false)
    expect((await json(await server.get('/api/settings', { headers: owner }))).group_discussion_max_rounds).toBe(3)
    expect((await post(server, '/api/settings', { group_discussion_max_rounds: 5 }, owner)).status).toBe(200)
  } finally {
    await server.close()
  }
})

it('reserves x_search_provider for an owner (TAL-3128)', async () => {
  const native = new FakeSidecar()
  const server = await bootTestServer({ sidecar: native, env: { TALARIA_WEB_PASSWORD: 'synthetic-test-password' } })
  const configs = fakeConfigStore(native)
  writeFileSync(join(server.state, 'config.yaml'), '# owned config\n')
  configs.set(server.state, { x_search: { model: 'grok-4.5' } })
  native.respond('config.declares_key', (params) => ({ declared: params.key === 'x_search.provider' }))
  const session = (bound: boolean) => {
    const value = server.deps.auth.createSession({ authType: 'password', ...(bound ? { boundProfile: 'default' } : {}) })
    return { cookie: `${server.deps.auth.cookieName()}=${value}`, origin: server.base, 'x-csrf-token': server.deps.auth.csrfTokenForSession(value) ?? '' }
  }
  try {
    const member = session(true)
    const memberSettings = await json(await server.get('/api/settings', { headers: member }))
    expect(memberSettings.x_search_provider).toBeNull()
    expect(memberSettings.managed_fields).not.toHaveProperty('x_search_provider')
    expect((await post(server, '/api/settings', { x_search_provider: 'xai-oauth', bot_name: 'Refused' }, member)).status).toBe(403)
    expect(configs.get(server.state)?.x_search).toEqual({ model: 'grok-4.5' })
    expect((await json(await server.get('/api/settings', { headers: member }))).bot_name).not.toBe('Refused')

    const owner = session(false)
    expect((await json(await server.get('/api/settings', { headers: owner }))).x_search_provider).toBe('auto')
    const saved = await post(server, '/api/settings', { x_search_provider: 'xai-oauth' }, owner)
    expect(saved.status).toBe(200)
    expect((await json(saved)).x_search_provider).toBe('xai-oauth')
    expect(configs.get(server.state)?.x_search).toEqual({ model: 'grok-4.5', provider: 'xai-oauth' })
  } finally {
    await server.close()
  }
})

it('addresses the root config.yaml the Agent reads for Group Chat limits, past HERMES_CONFIG_PATH (TAL-1828)', async () => {
  const native = new FakeSidecar()
  const server = await bootTestServer({ sidecar: native, env: { HERMES_CONFIG_PATH: join(tmpdir(), 'talaria-unrelated-config.yaml') } })
  const configs = fakeConfigStore(native)
  writeFileSync(join(server.state, 'config.yaml'), '# owned config\n')
  configs.set(server.state, {})
  try {
    expect((await post(server, '/api/settings', { group_discussion_max_rounds: 5 })).status).toBe(200)
    expect(native.calls.filter((call) => call.method === 'config.set').map((call) => (call.params as { config_path: string }).config_path)).toEqual([join(server.state, 'config.yaml')])
  } finally {
    await server.close()
  }
})

it('refuses delegation configuration and hides other profile identities for a bound non-owner (TAL-1499)', async () => {
  const native = new FakeSidecar()
  const server = await bootTestServer({ sidecar: native, env: { TALARIA_WEB_PASSWORD: 'synthetic-test-password' } })
  const configs = fakeConfigStore(native)
  const path = join(server.state, 'config.yaml')
  writeFileSync(path, '# owned config\n')
  configs.set(server.state, {})
  mkdirSync(join(server.state, 'profiles', 'victim'), { recursive: true })
  native.respond('aux.delegation', () => ({ supported: true, configured: 'default', effective: 'default', available: true, fixed_model_active: true, blocked_reason: null, backends: [{ name: 'default', label: 'Default', available: true, description: '', reason: '' }], profiles: ['default', 'victim'] }))
  native.respond('aux.delegation_routes', (params) => ({ block: { ...params.block } }))
  const value = server.deps.auth.createSession({ authType: 'password', boundProfile: 'default' })
  const headers = { cookie: `${server.deps.auth.cookieName()}=${value}`, origin: server.base, 'x-csrf-token': server.deps.auth.csrfTokenForSession(value) ?? '' }
  try {
    expect((await json(await server.get('/api/auth/status', { headers }))).can_manage_server).toBe(false)
    const before = structuredClone(configs.get(server.state))
    for (const write of [
      { action: 'routes', backend: 'profile_routes', block: { profiles: [{ name: 'victim' }], default: 'victim' } },
      { action: 'routes', backend: 'model_map', block: { options: [{ name: 'borrow', description: 'borrow', model: 'synthetic', provider: 'openai', profile: 'victim' }], default: 'borrow' } },
      { action: 'backend', backend: 'profile_routes' },
    ]) {
      const res = await post(server, '/api/model/auxiliary/delegation', write, headers)
      expect(res.status).toBe(403)
      expect(configs.get(server.state)).toEqual(before)
    }
    expect(native.calls.some((call) => ['aux.delegation_routes', 'aux.delegation_backend', 'config.set'].includes(call.method))).toBe(false)
    expect((await post(server, '/api/model/set', { scope: 'auxiliary', task: '__reset__' }, headers)).status).toBe(403)
    const read = await json(await server.get('/api/model/auxiliary', { headers }))
    expect(read.delegation).toMatchObject({ can_edit: false, profiles: [] })
    expect(JSON.stringify(read.delegation)).not.toContain('victim')
    const owner = server.deps.auth.createSession({ authType: 'password' })
    const ownerHeaders = { cookie: `${server.deps.auth.cookieName()}=${owner}`, origin: server.base, 'x-csrf-token': server.deps.auth.csrfTokenForSession(owner) ?? '' }
    expect((await post(server, '/api/model/auxiliary/delegation', { action: 'routes', backend: 'profile_routes', block: { profiles: [{ name: 'victim' }], default: 'victim' } }, ownerHeaders)).status).toBe(200)
    expect((await json(await server.get('/api/model/auxiliary', { headers: ownerHeaders }))).delegation).toMatchObject({ can_edit: true, profiles: ['default', 'victim'] })
    // TAL-2161: the non-owner's Delegation row still counts the routes it may not list.
    native.respond('aux.delegation', () => ({ supported: true, configured: 'profile_routes', effective: 'profile_routes', available: true, fixed_model_active: false, blocked_reason: null, backends: [], profiles: ['default', 'victim'] }))
    expect((await json(await server.get('/api/model/auxiliary', { headers }))).delegation).toMatchObject({ configured: 'profile_routes', route_count: 1, profile_routes: { profiles: [] } })
  } finally { await server.close() }
})

describe('speech settings', () => {
  let s: TestServer
  const SPEECH = { tts_enabled: false, tts_auto_read: false, tts_engine: 'browser', tts_voice: '', tts_rate: 1, tts_pitch: 1, raw_audio_mode: false }
  beforeAll(async () => { s = await bootTestServer() })
  afterAll(() => s.close())

  it('GET /api/settings carries the speech defaults and no persisted speech keys', async () => {
    const body = await json(await s.get('/api/settings'))
    expect(body).toMatchObject(SPEECH)
    expect(body.persisted_speech_keys).toEqual([])
  })

  it('all speech keys round-trip with string coercion and report as persisted', async () => {
    const payload = { tts_enabled: true, tts_auto_read: true, tts_engine: 'openai', tts_voice: 'nova', tts_rate: '1.4', tts_pitch: '0', raw_audio_mode: true }
    const res = await post(s, '/api/settings', payload)
    expect(res.status).toBe(200)
    const expected = { ...payload, tts_rate: 1.4, tts_pitch: 0 }
    expect(await json(res)).toMatchObject({ ...expected, persisted_speech_keys: Object.keys(payload).sort() })
    expect(await json(await s.get('/api/settings'))).toMatchObject({ ...expected, persisted_speech_keys: Object.keys(payload).sort() })
  })

  it('invalid speech values keep the previous ones while unrelated settings still apply', async () => {
    const res = await post(s, '/api/settings', { tts_engine: '', tts_voice: 'v'.repeat(201), tts_rate: 'nan', tts_pitch: 3, show_tps: true })
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body).toMatchObject({ tts_engine: 'openai', tts_voice: 'nova', tts_rate: 1.4, tts_pitch: 0, show_tps: true })
  })

  it('only the keys present in settings.json are reported as persisted', async () => {
    const other = await bootTestServer()
    try {
      writeFileSync(join(other.state, 'settings.json'), JSON.stringify({ tts_pitch: 0.5, raw_audio_mode: true }))
      const body = await json(await other.get('/api/settings'))
      expect(body.persisted_speech_keys).toEqual(['raw_audio_mode', 'tts_pitch'])
      expect(body).toMatchObject({ tts_pitch: 0.5, raw_audio_mode: true, tts_enabled: false })
    } finally { await other.close() }
  })

  it.each([
    // The voice keys leave the file on the next save; the markers stay written for a switch back to Stable 1.27.
    ['the retired voice mode keys (TAL-2852)', { voice_mode_button: true, voice_continuous: true, voice_silence_ms: 2400 }, false],
    ['the opt-in and default-on markers only Stable reads (TAL-2998)', { virtualize_transcript_optin: true, chat_switches_migrated: true, stream_fade_migrated: true }, true],
  ])('never serves %s a settings file holds', async (_name, retired, keptForStable) => {
    const other = await bootTestServer()
    try {
      writeFileSync(join(other.state, 'settings.json'), JSON.stringify({ tts_pitch: 0.5, ...retired }))
      const body = await json(await other.get('/api/settings'))
      expect(body).toMatchObject({ tts_pitch: 0.5 })
      for (const key of Object.keys(retired)) expect(body).not.toHaveProperty(key)
      expect((await post(other, '/api/settings', { show_tps: true })).status).toBe(200)
      const stored = JSON.parse(readFileSync(join(other.state, 'settings.json'), 'utf8')) as Json
      expect(stored).toMatchObject({ tts_pitch: 0.5, show_tps: true })
      for (const key of Object.keys(retired)) expect(key in stored).toBe(keptForStable)
    } finally { await other.close() }
  })

  it('ships Talaria\'s 1.2 s end of speech and the profile\'s other Talk mode timing, each missing voice key at the Agent default (TAL-2852, TAL-2908)', async () => {
    const sidecar = new FakeSidecar()
    const other = await bootTestServer({ sidecar })
    try {
      const configs = fakeConfigStore(sidecar)
      expect((await json(await other.get('/api/settings'))).talk).toEqual({ end_of_speech_ms: 1200, barge_in: true, barge_in_grace_ms: 500, barge_in_threshold_multiplier: 3, thinking_sound: true, speech_format: 'mp3' })
      writeFileSync(join(other.state, 'config.yaml'), '# seed\n')
      configs.set(other.state, { voice: { silence_duration: 3.0, barge_in: false, barge_in_grace_seconds: 0.2, barge_in_threshold_multiplier: 4.5, thinking_sound: 'off' } })
      other.deps.agentConfig.invalidate()
      expect((await json(await other.get('/api/settings'))).talk).toEqual({ end_of_speech_ms: 1200, barge_in: false, barge_in_grace_ms: 200, barge_in_threshold_multiplier: 4.5, thinking_sound: true, speech_format: 'mp3' })
      configs.set(other.state, { voice: { silence_duration: 0.4 } })
      writeFileSync(join(other.state, 'config.yaml'), '# edited\n')
      other.deps.agentConfig.invalidate()
      expect((await json(await other.get('/api/settings'))).talk).toEqual({ end_of_speech_ms: 1200, barge_in: true, barge_in_grace_ms: 500, barge_in_threshold_multiplier: 3, thinking_sound: true, speech_format: 'mp3' })
      expect(readFileSync(join(other.state, 'config.yaml'), 'utf8')).toBe('# edited\n')
    } finally { await other.close() }
  })
})

describe('Talk mode speech format (TAL-3141)', () => {
  it.each([
    ['an ElevenLabs websocket voice', { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_flash_v2_5' } }, 'pcm'],
    ['a voice synthesized per segment', { provider: 'elevenlabs', elevenlabs: { model_id: 'eleven_multilingual_v2' } }, 'mp3'],
  ])('asks for PCM only from %s', async (_voice, tts, format) => {
    const sidecar = new FakeSidecar()
    const other = await bootTestServer({ sidecar })
    try {
      fakeConfigStore(sidecar).set(other.state, { tts })
      writeFileSync(join(other.state, 'config.yaml'), '# seed\n')
      other.deps.agentConfig.invalidate()
      expect((await json(await other.get('/api/settings'))).talk).toMatchObject({ speech_format: format })
    } finally { await other.close() }
  })
})

describe('Talk mode thinking sound (TAL-2915)', () => {
  it('ships Talaria\'s own talk_thinking_sound as talk.thinking_sound, whatever the profile\'s voice.thinking_sound, and never writes config.yaml', async () => {
    const sidecar = new FakeSidecar()
    const other = await bootTestServer({ sidecar })
    try {
      const configs = fakeConfigStore(sidecar)
      writeFileSync(join(other.state, 'config.yaml'), '# seed\n')
      configs.set(other.state, { voice: { thinking_sound: true } })
      other.deps.agentConfig.invalidate()
      const initial = await json(await other.get('/api/settings'))
      expect(initial).toMatchObject({ talk_thinking_sound: true, talk: { thinking_sound: true } })
      const saved = await json(await post(other, '/api/settings', { talk_thinking_sound: false }))
      expect(saved).toMatchObject({ talk_thinking_sound: false, talk: { thinking_sound: false } })
      expect(await json(await other.get('/api/settings'))).toMatchObject({ talk_thinking_sound: false, talk: { thinking_sound: false } })
      expect(JSON.parse(readFileSync(join(other.state, 'settings.json'), 'utf8'))).toMatchObject({ talk_thinking_sound: false })
      configs.set(other.state, { voice: { thinking_sound: false } })
      other.deps.agentConfig.invalidate()
      await post(other, '/api/settings', { talk_thinking_sound: true })
      expect((await json(await other.get('/api/settings'))).talk).toMatchObject({ thinking_sound: true })
      expect(readFileSync(join(other.state, 'config.yaml'), 'utf8')).toBe('# seed\n')
    } finally { await other.close() }
  })
})

describe('onboarding probe cap (review round 16)', () => {
  it('an unbounded model-list response is cut off at the cap instead of buffered', async () => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar, deps: (deps) => {
      (deps as { fetch: typeof fetch }).fetch = () => Promise.resolve(new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(64 * 1024)) } }), { status: 200, headers: { 'content-type': 'application/json' } }))
      ;(deps.onboarding as unknown as { deps: { fetch?: typeof fetch } }).deps.fetch = deps.fetch
    } })
    try {
      const res = await post(s, '/api/onboarding/probe', { provider: 'custom', base_url: 'http://127.0.0.1:9/v1' })
      expect(await json(res)).toMatchObject({ ok: false, error: 'parse', detail: expect.stringContaining('exceeded') as unknown })
    } finally { await s.close() }
  })
})
