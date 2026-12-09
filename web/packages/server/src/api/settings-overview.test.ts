import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { settingsContract } from '@maudecode/talaria-web-contracts'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootTestServer, type TestServer } from '../test/harness.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { writeEnvFile } from '../test/env-file.js'

const fixture: unknown = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../contracts/fixtures/settings-overview.json'), 'utf8'))
const toolset = (name: string, selected: boolean, available = true) => ({ name, description: name, available, selected, unavailable_reason: available ? null : 'unavailable' as const, group: available ? 'available' as const : 'not_available' as const })

/** TAL-2845: the Settings root rows' state, read from the same sources as the pages they open. */
describe('GET /api/settings/overview', () => {
  let s: TestServer
  const read = async () => {
    const response = await s.get('/api/settings/overview')
    expect(response.status).toBe(200)
    return settingsContract.settings.overview['~orpc'].outputSchema!.parse(await response.json())
  }

  beforeAll(async () => {
    const sidecar = new FakeSidecar()
    s = await bootTestServer({ sidecar })
    writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
    writeEnvFile(join(s.state, '.env'), { ANTHROPIC_API_KEY: 'sk-ant-synthetic-1234' })
    const config = {
      model: { default: 'claude-sonnet-4.5', provider: 'anthropic' },
      providers: { ollama: { base_url: 'http://localhost:11434/v1', models: ['llama3:8b'] } },
    }
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: existsSync(join(p.profile_home, 'config.yaml')), config }))
    sidecar.respond('providers.auth_status', (p) => ({ status: { logged_in: false, provider: p.provider ?? '' } }))
    sidecar.respond('plugins.providers', () => ({ providers: [] }))
    sidecar.respond('providers.model_ids', (p) => ({ provider: p.provider, model_ids: [], fallback: true }))
    // Two toolsets on, one off, and one selected but unavailable, which is not on.
    sidecar.respond('toolsets.defaults', () => ({ toolsets: [toolset('file', true), toolset('web', true), toolset('todo', false), toolset('browser', true, false)], selected_toolsets: ['file', 'web', 'browser'], using_defaults: false, default_toolsets: ['file'] }))
  })
  afterAll(() => s.close())

  it('answers the shared fixture for a seeded profile with an installable Web update', async () => {
    const cached = vi.spyOn(s.deps.updates, 'cachedStatus').mockReturnValue({ webui: { behind: 2, release_based: true, current_version: 'v1.1.0', latest_version: 'v1.2.0' }, agent: { behind: 0 } })
    const checkNow = vi.spyOn(s.deps.updates, 'check')
    try {
      expect(await read()).toEqual(fixture)
      expect(checkNow).not.toHaveBeenCalled()
    } finally { cached.mockRestore(); checkNow.mockRestore() }
  })

  it('reports no pending update when both components are current or checks are off', async () => {
    const cached = vi.spyOn(s.deps.updates, 'cachedStatus').mockReturnValue({ webui: { behind: 0 }, agent: { behind: 0 } })
    try {
      expect((await read()).update_pending).toBe(false)
      cached.mockReturnValue({ webui: { behind: 2, release_based: true, latest_version: 'v1.2.0' }, agent: null })
      await s.deps.settings.save({ check_for_updates: false })
      expect((await read()).update_pending).toBe(false)
    } finally {
      cached.mockRestore()
      await s.deps.settings.save({ check_for_updates: true })
    }
  })
})

it('leaves the Agent-backed values empty and hides Tools without the Agent sidecar', async () => {
  const s = await bootTestServer({ sidecar: null })
  try {
    const response = await s.get('/api/settings/overview')
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    settingsContract.settings.overview['~orpc'].outputSchema!.parse(body)
    expect(body).toMatchObject({ tools_enabled: null, shows_tools: false, update_pending: false })
  } finally { await s.close() }
})

/** TAL-3050: `shows_tools` is true iff `agent_approvals` is exposed (boolean) or at least one toolset is in `available`/`not_available`. */
describe('GET /api/settings/overview shows_tools', () => {
  const overviewWith = async (opts: { configManaged?: Record<string, unknown> | null; configFails?: boolean; toolsets?: ReturnType<typeof toolset>[] | null }) => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar })
    try {
      if (!opts.configFails) writeFileSync(join(s.state, 'config.yaml'), '# seed\n')
      sidecar.respond('config.get', (p) => {
        if (opts.configFails) throw new Error('config unavailable')
        return {
          path: join(p.profile_home, 'config.yaml'),
          exists: existsSync(join(p.profile_home, 'config.yaml')),
          config: {},
          ...(opts.configManaged !== undefined ? { managed: opts.configManaged } : {}),
        }
      })
      sidecar.respond('providers.auth_status', (p) => ({ status: { logged_in: false, provider: p.provider ?? '' } }))
      sidecar.respond('plugins.providers', () => ({ providers: [] }))
      sidecar.respond('providers.model_ids', (p) => ({ provider: p.provider, model_ids: [], fallback: true }))
      sidecar.respond('toolsets.defaults', () => {
        if (opts.toolsets === null || opts.toolsets === undefined) throw new Error('toolsets unavailable')
        return { toolsets: opts.toolsets, selected_toolsets: [], using_defaults: true, default_toolsets: [] }
      })
      const response = await s.get('/api/settings/overview')
      expect(response.status).toBe(200)
      const body: unknown = await response.json()
      settingsContract.settings.overview['~orpc'].outputSchema!.parse(body)
      return body
    } finally { await s.close() }
  }

  it('is true when agent_approvals is available even without toolsets', async () => {
    expect(await overviewWith({ toolsets: [] })).toMatchObject({ tools_enabled: 0, shows_tools: true })
    expect(await overviewWith({ toolsets: null })).toMatchObject({ tools_enabled: null, shows_tools: true })
  })

  it('is true when agent_approvals is unavailable but an available or not_available toolset exists', async () => {
    expect(await overviewWith({ configManaged: null, toolsets: [toolset('file', false, true)] })).toMatchObject({ shows_tools: true })
    expect(await overviewWith({ configFails: true, toolsets: [toolset('browser', false, false)] })).toMatchObject({ shows_tools: true })
  })

  it('is false when neither agent_approvals nor any available/not_available toolset exists', async () => {
    expect(await overviewWith({ configManaged: null, toolsets: [] })).toMatchObject({ tools_enabled: 0, shows_tools: false })
    expect(await overviewWith({ configFails: true, toolsets: null })).toMatchObject({ tools_enabled: null, shows_tools: false })
  })
})
