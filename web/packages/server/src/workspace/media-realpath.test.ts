import { mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionService, type SessionServiceDeps } from '../sessions/service.js'
import type { Session } from '../sessions/session.js'
import { mediaAnchorRoot, type MediaAccessDeps, type MediaPolicyDeps } from './media.js'
import { tempDir } from '../test/temp-dir.js'

const calls = vi.hoisted(() => ({ realpath: 0 }))

// Both entry points: `resolvePathLikePython` walks with `.native`, the policy with the plain call.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const count = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
    calls.realpath += 1
    return fn(...args)
  }
  return { ...fs, realpathSync: Object.assign(count(fs.realpathSync as (path: string) => string), { native: count(fs.realpathSync.native as (path: string) => string) }) }
})

/**
 * One `/api/media` decision with five profile roots resolves its target, its allowed roots and the policy's homes in
 * 22 to 24 calls while the policy scope stays cached; rebuilding the scope on every decision costs 27 to 29.
 */
const BUDGET = 24

const realpathCalls = async (run: () => Promise<unknown>): Promise<number> => {
  const before = calls.realpath
  await run()
  return calls.realpath - before
}

describe('/api/media realpath cost (TAL-1696)', () => {
  let base: string
  let home: string
  let hermesHome: string
  let workspace: string
  let outside: string
  let policy: MediaPolicyDeps<string | null>

  beforeEach(() => {
    base = realpathSync(tempDir('tal-1696-'))
    home = join(base, 'home')
    hermesHome = join(home, '.hermes')
    workspace = join(base, 'ws')
    outside = join(base, 'outside')
    for (const dir of [hermesHome, workspace, outside]) mkdirSync(dir, { recursive: true })
    policy = { home, hermesHome, stateDir: join(hermesHome, 'webui_state'), legacySnapshotDir: join(base, 'snapshots'), activeWorkspace: () => workspace }
  })

  const addProfiles = (count: number): void => {
    for (let i = 0; i < count; i += 1) mkdirSync(join(hermesHome, 'profiles', `p${String(i)}`, 'sessions'), { recursive: true })
  }

  /** Age every directory past the two-second window in which a same-tick write could share a stat signature. */
  const settle = (dir = hermesHome): void => {
    for (const child of readdirSync(dir, { withFileTypes: true })) if (child.isDirectory()) settle(join(dir, child.name))
    const past = new Date('2020-01-01T00:00:00Z')
    utimesSync(dir, past, past)
  }

  const access = (extraRoots = ''): MediaAccessDeps => ({ home, hermesHome, extraRoots, activeWorkspace: () => workspace, policy, caller: null })

  /** The root `/api/media` anchors `target` to, with `outside` allowed: null exactly when the media policy denies it. */
  const anchor = (target: string): Promise<string | null> => mediaAnchorRoot(target, null, access(outside))

  it('stays within the realpath budget per decision on a warm cache with 5 profile roots, with the cold decisions', async () => {
    addProfiles(5)
    settle()
    const cases: [string, string | null][] = [
      [join(hermesHome, 'profiles', 'p3', 'sessions', 'a.json'), null],
      [join(hermesHome, 'profiles', 'p3', 'webui_state', 'logs', 'a.log'), null],
      [join(hermesHome, 'profiles', 'p3', 'state.db'), null],
      [join(hermesHome, 'generated', 'a.png'), hermesHome],
      [join(workspace, 'a.png'), workspace],
    ]
    const cold = await Promise.all(cases.map(([target]) => anchor(target)))
    expect(cold).toEqual(cases.map(([, root]) => root))
    for (const [target, root] of cases) {
      let decision: string | null = 'unset'
      const used = await realpathCalls(async () => { decision = await anchor(target) })
      expect(decision, target).toBe(root)
      expect(used, target).toBeLessThanOrEqual(BUDGET)
    }
  })

  it('sees a profile created after the roots were cached', async () => {
    addProfiles(2)
    settle()
    const target = join(hermesHome, 'profiles', 'fresh', 'sessions', 'a.json')
    expect(await anchor(target)).toBe(hermesHome)
    expect(await anchor(target)).toBe(hermesHome)
    mkdirSync(join(hermesHome, 'profiles', 'fresh'))
    expect(await anchor(target)).toBeNull()
  })

  it('sees a deny directory that was missing when cached and arrives as a symlink elsewhere', async () => {
    settle()
    const target = join(outside, 'a.bak')
    expect(await anchor(target)).toBe(outside)
    expect(await anchor(target)).toBe(outside)
    symlinkSync(outside, join(hermesHome, 'backups'))
    expect(await anchor(target)).toBeNull()
  })

  it('follows a deny directory through a symlink chain retargeted outside the home', async () => {
    const [first, second] = [join(outside, 'first'), join(outside, 'second')]
    for (const dir of [first, second]) mkdirSync(dir)
    const link = join(base, 'link')
    symlinkSync(first, link)
    symlinkSync(link, join(hermesHome, 'backups'))
    settle()
    settle(outside)
    expect(await anchor(join(first, 'a.bak'))).toBeNull()
    expect(await anchor(join(second, 'a.bak'))).toBe(outside)
    rmSync(link)
    symlinkSync(second, link)
    expect(await anchor(join(second, 'a.bak'))).toBeNull()
    expect(await anchor(join(first, 'a.bak'))).toBe(outside)
  })

  it('resolves a symlinked webui_state and its deny directories', async () => {
    const redirected = join(outside, 'state')
    mkdirSync(join(redirected, 'sessions'), { recursive: true })
    symlinkSync(redirected, join(hermesHome, 'webui_state'))
    expect(await anchor(join(redirected, 'sessions', 'a.json'))).toBeNull()
    expect(await anchor(join(redirected, 'a.png'))).toBe(outside)
  })

  const assistantSession = (refs: string[]): Session => ({
    session_id: 'session',
    profile: null,
    workspace: workspace,
    messages: [{ role: 'assistant', content: refs.map((ref) => `MEDIA:${ref}`).join('\n\n') }],
  }) as unknown as Session

  it.each([
    ['under the active workspace', () => workspace],
    ['granted only by the reply\'s own MEDIA tokens', () => outside],
  ])('opens a session with 50 distinct references %s within 50 + roots + denyDirs realpath calls', async (_name, dir) => {
    const refs = Array.from({ length: 50 }, (_, i) => join(dir(), `image-${String(i)}.png`))
    for (const ref of refs) writeFileSync(ref, 'png-bytes')
    const session = assistantSession(refs)
    const service = new SessionService({ store: {}, media: { access: access(), localIo: () => true, serverOwner: () => Promise.resolve(true) } } as unknown as SessionServiceDeps)
    const before = calls.realpath
    const project = await service.mediaProjector(session)
    const projection = project(refs.map((ref) => `MEDIA:${ref}`).join('\n\n'))
    const used = calls.realpath - before
    expect(projection?.media).toHaveLength(50)
    // `~/.hermes` is the Agent home here and the state dir sits inside it: two roots, twenty-four deny directories each.
    expect(used).toBeLessThanOrEqual(50 + 2 + 2 * 24)
  })

  it('resolves a saved transcript\'s references once across requests (TAL-1730)', async () => {
    const link = join(base, 'link')
    symlinkSync(outside, link)
    const refs = Array.from({ length: 50 }, (_, i) => join(link, `image-${String(i)}.png`))
    const session = Object.assign(assistantSession(refs), { sidecarLoadedSignature: 'revision' })
    await mediaAnchorRoot(join(outside, 'image-0.png'), session, access())
    const before = calls.realpath
    expect(await mediaAnchorRoot(join(outside, 'image-1.png'), session, access())).toBe(outside)
    expect(calls.realpath - before).toBeLessThan(refs.length)
  })

  it('grants a reference the assistant wrote through a symlink, and never one a user wrote', async () => {
    const link = join(base, 'link')
    symlinkSync(outside, link)
    for (const name of ['assistant.png', 'user.png']) writeFileSync(join(outside, name), 'png-bytes')
    const session = { messages: [{ role: 'user', content: `MEDIA:${join(link, 'user.png')}` }, { role: 'assistant', content: `MEDIA:${join(link, 'assistant.png')}` }] } as unknown as Session
    expect(await mediaAnchorRoot(join(outside, 'assistant.png'), session, access())).toBe(outside)
    expect(await mediaAnchorRoot(join(outside, 'user.png'), session, access())).toBeNull()
  })

  it('projects workspace and authorized local file:// Markdown links and strips denied ones (TAL-3093)', async () => {
    mkdirSync(join(workspace, 'src'), { recursive: true })
    const wsFile = join(workspace, 'src', 'app.ts')
    const soulFile = join(hermesHome, 'SOUL.md')
    const configFile = join(hermesHome, 'config.yaml')
    writeFileSync(wsFile, 'export const ok = true\n')
    writeFileSync(soulFile, '# Soul\n')
    writeFileSync(configFile, 'api_key: secret\n')
    const session = { session_id: 's-3093', profile: null, workspace, messages: [] } as unknown as Session
    const workspaces = {
      isInWebState: () => false,
      resolveTrusted: (p: string) => Promise.resolve(p),
    }
    const service = new SessionService({
      store: {},
      workspaces,
      media: { access: access(), localIo: () => true, serverOwner: () => Promise.resolve(true) },
    } as unknown as SessionServiceDeps)
    const project = await service.mediaProjector(session)
    const input = `Check [app.ts](file://${wsFile}#L10-L20), [SOUL.md](file://${soulFile}), and [config.yaml](file://${configFile}).`
    const projected = project(input)
    expect(projected?.text).toBe(
      `Check [app.ts](./api/file?session_id=s-3093&path=src%2Fapp.ts&line=10), [SOUL.md](./api/file?session_id=s-3093&source=local&path=${encodeURIComponent(soulFile)}), and config.yaml.`
    )
    expect(projected?.media).toEqual([])
  })
})
