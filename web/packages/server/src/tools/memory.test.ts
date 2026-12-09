/** `memory.get` stays off the event loop: no sync spawn or fs, and one toplevel lookup per repository workspace (TAL-1732). */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { syncFsCalls } from '../test/sync-fs.js'
import { GitRunner } from '../workspace/git.js'
import { MAX_SHOWN_ENTRIES, memoryRevision, projectContextDetail, readMemory, readProjectContext } from './memory.js'
import { tempDir } from '../test/temp-dir.js'

vi.mock('node:fs', { spy: true })
vi.mock('node:child_process', { spy: true })

describe('memory.get', () => {
  let root: string
  const key = Buffer.from('signing-key')
  const write = (rel: string, body: string): string => {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
    return path
  }
  const gitInit = (rel: string): void => { execFileSync('git', ['init', '--quiet', join(root, rel)]) }

  beforeEach(() => { root = realpathSync(tempDir('memory-get-')) })

  it('answers the same payload with no sync spawn or fs call, and asks git for the toplevel once', async () => {
    const memory = write('profile/memories/MEMORY.md', 'remember\n')
    const user = write('profile/memories/USER.md', 'user\n')
    const soul = write('profile/SOUL.md', 'soul\n')
    gitInit('repo')
    const hermes = write('repo/HERMES.md', '---\ntitle: x\n---\nrepo context\n')
    const agents = write('repo/apps/web/AGENTS.md', 'agents\n')
    const workspace = join(root, 'repo', 'apps', 'web')
    const git = new GitRunner({ env: process.env })
    const toplevel = vi.spyOn(git, 'run')
    const [memoryMtime, userMtime, soulMtime, hermesMtime, agentsMtime] = [memory, user, soul, hermes, agents].map((path) => statSync(path).mtimeMs / 1000)
    vi.clearAllMocks()

    const first = await readMemory(join(root, 'profile'), {}, workspace, {}, false, key, git)

    expect(first).toEqual({
      memory: 'remember\n', user: 'user\n', soul: 'soul\n', project_context: 'repo context\n',
      memory_entries: ['remember'], user_entries: ['user'], memory_name: 'MEMORY.md', user_name: 'USER.md', soul_name: 'SOUL.md',
      memory_revision: memoryRevision(key, Buffer.from('remember\n')), user_revision: memoryRevision(key, Buffer.from('user\n')), soul_revision: memoryRevision(key, Buffer.from('soul\n')),
      memory_path: memory, user_path: user, soul_path: soul, project_context_path: hermes, project_context_name: 'HERMES.md', project_context_workspace: workspace,
      project_context_detail: `HERMES.md — ${workspace}`,
      memory_mtime: memoryMtime, user_mtime: userMtime, soul_mtime: soulMtime, project_context_mtime: hermesMtime,
      project_context_shadowed: [{ name: 'AGENTS.md', path: agents, mtime: agentsMtime, shadowed_by: 'HERMES.md', shadowed_by_path: hermes }],
      external_notes_enabled: false, memory_enabled: true, user_enabled: true,
    })
    expect(syncFsCalls()).toEqual([])
    expect(spawnSync).not.toHaveBeenCalled()

    expect(await readMemory(join(root, 'profile'), {}, workspace, {}, false, key, git)).toEqual(first)
    expect(toplevel).toHaveBeenCalledTimes(1)
  })

  it('joins the project-context name and workspace that are not blank into one detail line (TAL-2498)', () => {
    expect(projectContextDetail(' AGENTS.md ', '/w')).toBe('AGENTS.md — /w')
    expect(projectContextDetail('', '/w')).toBe('/w')
    expect(projectContextDetail('AGENTS.md', ' \n ')).toBe('AGENTS.md')
    expect(projectContextDetail(' ', '')).toBeNull()
  })

  it('names each file and splits MEMORY.md and USER.md into their masked § entries (TAL-2126)', async () => {
    write('profile/memories/MEMORY.md', 'Uses TypeScript.\n§\na token ghp_AbCDEFGHIJKLMNOP6789\n§\n- one\n- two\n')
    write('profile/SOUL.md', 'soul\n§\nnot an entry store\n')
    const body = await readMemory(join(root, 'profile'), {}, null, {}, true, key, new GitRunner({ env: process.env }))
    expect(body).toMatchObject({ memory_name: 'MEMORY.md', user_name: 'USER.md', soul_name: 'SOUL.md', user_entries: [] })
    expect(body.memory_entries).toEqual(['Uses TypeScript.', 'a token ghp_Ab...6789', '- one\n- two'])
    expect(body).not.toHaveProperty('soul_entries')
    // Entries as the Agent holds them: a repeated entry once, and none past the cap, where the page shows the text as written.
    write('profile/memories/USER.md', 'a\n§\n a \n§\nb\n§\na')
    expect((await readMemory(join(root, 'profile'), {}, null, {}, true, key, new GitRunner({ env: process.env }))).user_entries).toEqual(['a', 'b'])
    write('profile/memories/USER.md', Array.from({ length: MAX_SHOWN_ENTRIES + 1 }, (_, i) => `e${String(i)}`).join('\n§\n'))
    expect(await readMemory(join(root, 'profile'), {}, null, {}, true, key, new GitRunner({ env: process.env }))).toHaveProperty('user_entries', undefined)
    const disabled = await readMemory(join(root, 'profile'), { memory: { memory_enabled: false } }, null, {}, true, key, new GitRunner({ env: process.env }))
    expect(disabled).toMatchObject({ memory_name: '', memory_entries: [] })
  })

  it.each([
    { store: 'both stores by default', config: {}, memory: true, user: true },
    { store: 'MEMORY.md disabled', config: { memory: { memory_enabled: false } }, memory: false, user: true },
    { store: 'USER.md disabled while its file exists', config: { memory: { user_profile_enabled: 'off' } }, memory: true, user: false },
  ])('says whether each store is enabled by the setting that gates its reads and writes: $store (TAL-3013)', async ({ config, memory, user }) => {
    write('profile/memories/MEMORY.md', 'remember\n')
    write('profile/memories/USER.md', 'user\n')
    const body = await readMemory(join(root, 'profile'), config, null, {}, true, key, new GitRunner({ env: process.env }))
    expect(body).toMatchObject({ memory_enabled: memory, user_enabled: user })
  })

  it('the workspace copy wins and the parent copy is neither content nor shadowed', async () => {
    write('both/HERMES.md', 'parent copy\n')
    write('both/ws/HERMES.md', 'workspace copy\n')
    const ctx = await readProjectContext(join(root, 'both', 'ws'), new GitRunner({ env: process.env }))
    expect(ctx.content).toBe('workspace copy\n')
    expect(ctx.shadowed).toEqual([])
  })

  it('sees a workspace that became a repository after it was first read', async () => {
    write('outer/HERMES.md', 'outer context\n')
    mkdirSync(join(root, 'outer', 'ws'))
    const workspace = join(root, 'outer', 'ws')
    const git = new GitRunner({ env: process.env })
    expect((await readProjectContext(workspace, git)).content).toBe('')
    gitInit('outer')
    expect((await readProjectContext(workspace, git)).content).toBe('outer context\n')
  })

  it('stops at a nested repository created after the workspace was read, and at the outer one once it is gone', async () => {
    gitInit('outer')
    write('outer/HERMES.md', 'outer context\n')
    mkdirSync(join(root, 'outer', 'ws'))
    const workspace = join(root, 'outer', 'ws')
    const git = new GitRunner({ env: process.env })
    expect((await readProjectContext(workspace, git)).content).toBe('outer context\n')
    gitInit('outer/ws')
    expect((await readProjectContext(workspace, git)).content).toBe('')
    rmSync(join(workspace, '.git'), { recursive: true })
    expect((await readProjectContext(workspace, git)).content).toBe('outer context\n')
  })
})
