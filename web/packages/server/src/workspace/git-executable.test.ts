import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { usableGit, usableGitAsync, type GitHost } from './git-executable.js'
import { tempDir } from '../test/temp-dir.js'

/** An executable `git` at `dir/rel`. */
function gitAt(dir: string, rel: string): string {
  mkdirSync(join(dir, rel), { recursive: true })
  const path = join(dir, rel, 'git')
  writeFileSync(path, '#!/bin/sh\n', { mode: 0o755 })
  return path
}

describe('usableGit (TAL-2793)', () => {
  it('keeps Apple Git once the selected developer directory ships Git, by DEVELOPER_DIR or xcode-select', async () => {
    const dir = realpathSync(tempDir('talaria-git-host-'))
    const stub = gitAt(dir, 'usr-bin')
    gitAt(dir, 'clt/usr/bin')
    const host = (developer: string): GitHost => ({ platform: 'darwin', appleStub: stub, developerDir: () => developer })
    const env = { PATH: join(dir, 'usr-bin') }

    expect(usableGit(env, dir, host(''))).toBeNull()
    expect(await usableGitAsync(env, dir, host(join(dir, 'clt')))).toBe(stub)
    expect(usableGit(env, dir, host(join(dir, 'clt')))).toBe(stub)
    expect(usableGit({ ...env, DEVELOPER_DIR: join(dir, 'clt') }, dir, host(''))).toBe(stub)
    expect(usableGit({ ...env, DEVELOPER_DIR: join(dir, 'empty') }, dir, host(join(dir, 'clt')))).toBeNull()
  })

  it('takes a relative PATH entry from the working directory, as the spawn does', () => {
    const dir = realpathSync(tempDir('talaria-git-cwd-'))
    const git = gitAt(dir, 'tools')
    expect(usableGit({ PATH: 'tools' }, dir, { platform: 'darwin', appleStub: '/usr/bin/git', developerDir: () => '' })).toBe(git)
  })

  it('leaves lookup to the spawn off macOS', () => {
    expect(usableGit({ PATH: '' }, '/', { platform: 'linux', appleStub: '/usr/bin/git', developerDir: () => '' })).toBe('git')
  })
})
