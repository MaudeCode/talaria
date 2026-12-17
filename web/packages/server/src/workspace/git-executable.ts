/**
 * TAL-2793: the Git a headless call may run. On a Mac without the Command Line Tools, `/usr/bin/git` is Apple's stub,
 * and running it opens the Tools installer. Mirrors the Agent's `hermes_platform.resolver.git`; the sidecar reuses that
 * one (`talaria_sidecar/git.py`).
 */
import { spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, realpathSync, statSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

export interface GitHost {
  platform: NodeJS.Platform
  /** Apple's Git, a stub until the developer tools are installed. */
  appleStub: string
  /** The selected developer directory, `xcode-select -p`; `` when none. Not asked when `DEVELOPER_DIR` is set. */
  developerDir: (env: Record<string, string | undefined>) => string
}

let selected: { dir: string; until: number } | null = null
/**
 * `xcode-select -p`, held while the directory it named still ships Git and for 5 s while it does not, so installing,
 * moving or removing the tools takes effect promptly.
 */
function xcodeSelect(env: Record<string, string | undefined>): string {
  if (selected && Date.now() < selected.until && (selected.until !== Infinity || hasGit(selected.dir))) return selected.dir
  const r = spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 })
  const dir = r.status === 0 ? r.stdout.trim() : ''
  selected = { dir, until: dir && hasGit(dir) ? Infinity : Date.now() + 5000 }
  return dir
}

const HOST: GitHost = { platform: process.platform, appleStub: '/usr/bin/git', developerDir: xcodeSelect }

const executable = (path: string): boolean => {
  try { accessSync(path, fsConstants.X_OK); return statSync(path).isFile() } catch { return false }
}
const real = (path: string): string => { try { return realpathSync(path) } catch { return path } }
/** A developer directory, or the Xcode app holding one, that ships Git. */
const hasGit = (dir: string): boolean => [dir, join(dir, 'Contents', 'Developer')].some((root) => executable(join(root, 'usr', 'bin', 'git')))

/**
 * The Git to run for a child started in `cwd` with `env`, or null when only the uninstalled stub (or nothing) is on its
 * PATH. Off macOS this is plain `git`, found by the spawn as before. On macOS it is the first Git on the child's PATH,
 * relative entries taken from `cwd` as the spawn would, that is not the stub; Apple's Git counts once the effective
 * developer directory ships one.
 */
export function usableGit(env: Record<string, string | undefined> = process.env, cwd = process.cwd(), host: GitHost = HOST): string | null {
  if (host.platform !== 'darwin') return 'git'
  const stub = real(host.appleStub)
  for (const dir of (env.PATH ?? '/usr/bin:/bin').split(delimiter)) {
    const candidate = resolve(cwd, dir, 'git')
    if (!executable(candidate)) continue
    if (real(candidate) !== stub) return candidate
    const developer = env.DEVELOPER_DIR?.trim() || host.developerDir(env)
    if (developer && hasGit(developer)) return candidate
  }
  return null
}

/** The spawn error a missing Git raises, for callers that treat a refused stub like no Git at all. */
export const gitNotFound = (): NodeJS.ErrnoException => Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn git', path: 'git' })
