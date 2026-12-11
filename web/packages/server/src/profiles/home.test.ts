/**
 * TAL-3105: a profile the Agent deleted or renamed leaves `<base>/profiles/.deleted/<name>`, and no Node writer may
 * recreate its missing home (Hermes Agent v1.0.1 `ui-tui/src/lib/profileHome.ts`). A live home keeps writing.
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AgentConfig } from '../config/agent-config.js'
import { ProviderCatalog } from '../providers/catalog.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { tempDir } from '../test/temp-dir.js'
import { memoryRevision, savePrompts, writeMemory } from '../tools/memory.js'
import { SkillsService } from '../tools/skills.js'

/** `<base>/profiles/<name>`, absent, with the Agent's retirement record beside it. */
function retiredHome(name = 'gone'): string {
  const base = tempDir('talaria-retired-profile-')
  mkdirSync(join(base, 'profiles', '.deleted', name), { recursive: true })
  return join(base, 'profiles', name)
}

describe('Node writers under a retired profile home (TAL-3105)', () => {
  it('a skill save is refused as a missing profile, never recreating the home', async () => {
    const home = retiredHome()
    const sidecar = new FakeSidecar()
    sidecar.respond('skills.find', () => ({ found: false, skill_dir: null, skill_md: null }))
    const skills = new SkillsService({ sidecar: () => sidecar, config: new AgentConfig({ sidecar: () => sidecar, env: {} }), log: () => undefined })
    const outcome: unknown = await skills.save(home, 'note', '# note\n', '').catch((error: unknown) => error)
    expect(existsSync(home)).toBe(false)
    expect(outcome).toMatchObject({ status: 404 })
  })

  it('a memory file save is refused as a missing profile, never recreating the home', async () => {
    const home = retiredHome()
    const key = Buffer.from('synthetic-memory-key')
    const deps = { key, check: () => Promise.resolve({ count: 0, limit: 10 }), write: () => Promise.resolve({ written: true }) }
    const outcome: unknown = await writeMemory(home, {}, 'soul', 'synthetic soul\n', memoryRevision(key, Buffer.alloc(0)), deps).catch((error: unknown) => error)
    expect(existsSync(home)).toBe(false)
    expect(outcome).toMatchObject({ status: 404 })
  })

  it('a saved-prompts write is refused for a retired home and still lands in a live home with a stale record', () => {
    const home = retiredHome()
    expect(() => { savePrompts(home, []) }).toThrow(expect.objectContaining({ status: 404 }) as Error)
    expect(existsSync(home)).toBe(false)
    // A recreated profile keeps its home; a leftover record no longer retires it.
    const live = retiredHome('back')
    mkdirSync(live)
    savePrompts(live, [])
    expect(existsSync(join(live, 'webui', 'saved_prompts.json'))).toBe(true)
  })

  it('an OpenRouter cost read records no snapshot and never recreates the home', async () => {
    const home = retiredHome()
    const sidecar = new FakeSidecar()
    sidecar.respond('config.get', (p) => ({ path: join(p.profile_home, 'config.yaml'), exists: false, config: { model: { provider: 'openrouter' } } }))
    sidecar.respond('usage.balance', () => ({ status: 'ok', http_status: null, label: null, quota: { usage: 3, limit: 100, limit_remaining: 97 }, is_available: null, balances: [], windows: [] }))
    const catalog = new ProviderCatalog({ sidecar: () => sidecar, config: new AgentConfig({ sidecar: () => sidecar, env: {} }), env: {}, now: () => 1_800_000_000, log: () => undefined, costBudget: () => null, isRootProfileHome: () => false })
    await catalog.costHistory(home, 'openrouter', 30)
    expect(existsSync(home)).toBe(false)
  })
})
