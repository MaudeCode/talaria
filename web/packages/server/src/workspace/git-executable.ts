/**
 * TAL-2793: the Git a headless call may run. On a Mac without the Command Line Tools, `/usr/bin/git` is Apple's stub,
 * and running it opens the Tools installer. Mirrors the Agent's `hermes_platform.resolver.git`; the sidecar reuses that
 * one (`talaria_sidecar/git.py`).
 */
import { execFile, spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, realpathSync, statSync } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'

type Env = Record<string, string | undefined>

export interface GitHost {
  platform: NodeJS.Platform
  /** Apple's Git, a stub until the developer tools are installed. */
  appleStub: string
  /** The selected developer directory; `` when none. `xcode-select -p` when absent. Not asked when `DEVELOPER_DIR` is set. */
  developerDir?: (env: Env) => string
}

const HOST: GitHost = { platform: process.platform, appleStub: '/usr/bin/git' }

/** `xcode-select -p`, held for a minute, or 5 s while it names nothing, so installing or moving the tools takes effect promptly. */
let selected: { dir: string; until: number } | null = null
const cachedSelection = (): string | undefined => (selected && Date.now() < selected.until ? selected.dir : undefined)
const select = (dir: string): string => {
  selected = { dir, until: Date.now() + (dir ? 60_000 : 5_000) }
  return dir
}
const XCODE_SELECT = ['/usr/bin/xcode-select', ['-p']] as const

/** One question the decision needs answered from the file system or `xcode-select`. */
type Ask = { executable: string } | { real: string } | { developer: Env }

/**
 * The Git to run for a child started in `cwd` with `env`, or null when only the uninstalled stub (or nothing) is on its
 * PATH. Off macOS this is plain `git`, found by the spawn as before. On macOS it is the first Git on the child's PATH,
 * relative entries taken from `cwd` as the spawn would, that is not the stub; Apple's Git counts once the effective
 * developer directory, or the Xcode app holding one, ships Git.
 */
function* choose(env: Env, cwd: string, host: GitHost): Generator<Ask, string | null, unknown> {
  if (host.platform !== 'darwin') return 'git'
  const stub = (yield { real: host.appleStub }) as string
  for (const dir of (env.PATH ?? '/usr/bin:/bin').split(delimiter)) {
    const candidate = resolve(cwd, dir, 'git')
    if (!(yield { executable: candidate })) continue
    if ((yield { real: candidate }) !== stub) return candidate
    const developer = env.DEVELOPER_DIR?.trim() || ((yield { developer: env }) as string)
    if (!developer) continue
    for (const root of [developer, join(developer, 'Contents', 'Developer')]) {
      if (yield { executable: join(root, 'usr', 'bin', 'git') }) return candidate
    }
  }
  return null
}

/** `usableGit` for synchronous callers: startup build identity and `ctl`. */
export function usableGit(env: Env = process.env, cwd = process.cwd(), host: GitHost = HOST): string | null {
  const answer = (ask: Ask): unknown => {
    if ('real' in ask) { try { return realpathSync(ask.real) } catch { return ask.real } }
    if ('executable' in ask) { try { accessSync(ask.executable, fsConstants.X_OK); return statSync(ask.executable).isFile() } catch { return false } }
    if (host.developerDir) return host.developerDir(ask.developer)
    const r = cachedSelection() ?? spawnSync(XCODE_SELECT[0], XCODE_SELECT[1], { encoding: 'utf8', env: ask.developer, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 })
    return typeof r === 'string' ? r : select(r.status === 0 ? r.stdout.trim() : '')
  }
  const steps = choose(env, cwd, host)
  for (let step = steps.next(); ; step = steps.next(answer(step.value))) if (step.done) return step.value
}

/** `usableGit` off the event loop, for workspace Git on request paths. */
export async function usableGitAsync(env: Env = process.env, cwd = process.cwd(), host: GitHost = HOST): Promise<string | null> {
  const answer = async (ask: Ask): Promise<unknown> => {
    if ('real' in ask) return await realpath(ask.real).catch(() => ask.real)
    if ('executable' in ask) return await access(ask.executable, fsConstants.X_OK).then(async () => (await stat(ask.executable)).isFile(), () => false)
    if (host.developerDir) return host.developerDir(ask.developer)
    return cachedSelection() ?? select(await new Promise<string>((done) => {
      execFile(XCODE_SELECT[0], XCODE_SELECT[1], { encoding: 'utf8', env: ask.developer, timeout: 2000 }, (error, stdout) => { done(error ? '' : stdout.trim()) })
    }))
  }
  const steps = choose(env, cwd, host)
  for (let step = steps.next(); ; step = steps.next(await answer(step.value))) if (step.done) return step.value
}

/** The spawn error a missing Git raises, for callers that treat a refused stub like no Git at all. */
export const gitNotFound = (): NodeJS.ErrnoException => Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn git', path: 'git' })
