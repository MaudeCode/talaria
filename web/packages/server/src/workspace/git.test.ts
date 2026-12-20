import { execFile, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { devNull } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootTestServer, type TestServer, post, json, chatResult } from '../test/harness.js'
import { FakeSidecar } from '../sidecar/fake.js'
import { runTurn } from '../test/turns.js'
import { cleanGeneratedCommitMessage, classifyGitError, gitBadge, gitChangeKind, GitRunner, gitStatusCode } from './git.js'
import { HttpFailure } from '../sessions/service.js'
import { tempDir } from '../test/temp-dir.js'

vi.mock('node:child_process', async (importOriginal) => {
  const cp = await importOriginal<typeof import('node:child_process')>()
  return { ...cp, execFile: vi.fn(cp.execFile) }
})

// Pass-through spies: the status pipeline must count untracked lines without a synchronous file read (TAL-1701).
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, readFileSync: vi.fn(fs.readFileSync), readSync: vi.fn(fs.readSync) }
})

type Json = Record<string, unknown>

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null' } })
  if (r.status !== 0) throw new Error(r.stderr)
  return r.stdout
}

async function repoSession(s: TestServer): Promise<{ sid: string; ws: string }> {
  const ws = realpathSync(s.workspace)
  const res = await post(s, '/api/session/new', { workspace: ws })
  expect(res.status).toBe(200)
  const sid = String(((await json(res)).session as Json).session_id)
  return { sid, ws }
}

describe('workspace git over HTTP', () => {
  let s: TestServer
  beforeAll(async () => {
    s = await bootTestServer({ env: { TALARIA_WEB_WORKSPACE_GIT_DESTRUCTIVE: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } })
    const ws = s.workspace
    git(ws, 'init', '-q', '-b', 'main')
    writeFileSync(join(ws, 'README.md'), 'hello\n')
    git(ws, 'add', '.')
    git(ws, 'commit', '-q', '-m', 'init')
  })
  afterAll(() => s.close())

  it('reports git-info and status for a clean repo, then tracks edits', async () => {
    const { sid, ws } = await repoSession(s)
    let res = await s.get(`/api/git-info?session_id=${sid}`)
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ git: { branch: 'main', dirty: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, indicator: 'none', is_git: true } })

    writeFileSync(join(ws, 'README.md'), 'hello\nworld\n')
    writeFileSync(join(ws, 'new.txt'), 'fresh\n')
    // Polled reads reuse the payload for 2 s when .git is untouched (Python STATUS_CACHE_TTL); a mutation would invalidate it.
    s.deps.git.invalidateStatusCache(ws)
    res = await s.get(`/api/git/status?session_id=${sid}`)
    expect(res.status).toBe(200)
    const status = (await json(res)).git as Json
    expect(status.is_git).toBe(true)
    expect(status.branch).toBe('main')
    expect(status.totals).toEqual({ changed: 2, staged: 0, unstaged: 1, untracked: 1, conflicts: 0, additions: 2, deletions: 0 })
    const files = status.files as Json[]
    expect(files.map((f) => f.path)).toEqual(['new.txt', 'README.md'])
    expect(files[0]).toMatchObject({ status: '??', untracked: true, additions: 1, deletions: 0 })
    expect(files[1]).toMatchObject({ status: 'M', unstaged: true, staged: false, additions: 1, deletions: 0 })

    res = await s.get(`/api/git/diff?session_id=${sid}&path=README.md`)
    expect(res.status).toBe(200)
    const diff = (await json(res)).diff as Json
    expect(diff.diff).toContain('+world')
    expect(diff).toMatchObject({ path: 'README.md', kind: 'unstaged', additions: 1, deletions: 0, binary: false })
    const untracked = (await json(await s.get(`/api/git/diff?session_id=${sid}&path=new.txt`))).diff as Json
    expect(untracked.diff).toBe('--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+fresh\n')
    expect((await s.get(`/api/git/diff?session_id=${sid}&path=../outside`)).status).toBe(400)
  })

  it('keeps the patch signature across reads and changes it for a same-size edit', async () => {
    const { sid, ws } = await repoSession(s)
    const file = join(ws, 'review.txt')
    const read = async () => (await json(await s.get(`/api/git/diff?session_id=${sid}&path=review.txt`))).diff as Json
    const shared = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/git-diff.json', import.meta.url), 'utf8')) as Json
    try {
      writeFileSync(file, 'alpha\n')
      const first = await read()
      expect(first).toEqual(shared.diff)
      expect((await read()).signature).toBe(first.signature)
      writeFileSync(file, 'bravo\n')
      const changed = await read()
      expect(changed.diff).toContain('+bravo')
      expect(changed.signature).toMatch(/^[a-f0-9]{64}$/)
      expect(changed.signature).not.toBe(first.signature)
    } finally {
      rmSync(file, { force: true })
    }
  })

  it('ships a multi-hunk diff as structured hunks with line kinds, numbers and per-hunk counts (TAL-604)', async () => {
    const { sid, ws } = await repoSession(s)
    const lines = Array.from({ length: 20 }, (_, i) => `l${String(i + 1)}`)
    writeFileSync(join(ws, 'long.txt'), lines.join('\n') + '\n')
    git(ws, 'add', 'long.txt')
    git(ws, 'commit', '-q', '-m', 'long')
    writeFileSync(join(ws, 'long.txt'), lines.map((l, i) => (i === 1 ? 'two' : l)).filter((_, i) => i !== 17).join('\n') + '\n')
    const diff = (await json(await s.get(`/api/git/diff?session_id=${sid}&path=long.txt`))).diff as Json
    expect(diff).toMatchObject({ additions: 1, deletions: 2 })
    const line = (kind: string, old_line: number | null, new_line: number | null, text: string): Json => ({ kind, old_line, new_line, text })
    expect(diff.hunks).toEqual([
      { header: '@@ -1,5 +1,5 @@', old_start: 1, new_start: 1, new_end: 5, additions: 1, deletions: 1, lines: [
        line('context', 1, 1, ' l1'), line('deletion', 2, null, '-l2'), line('addition', null, 2, '+two'),
        line('context', 3, 3, ' l3'), line('context', 4, 4, ' l4'), line('context', 5, 5, ' l5'),
      ] },
      { header: '@@ -15,6 +15,5 @@ l14', old_start: 15, new_start: 15, new_end: 19, additions: 0, deletions: 1, lines: [
        line('context', 15, 15, ' l15'), line('context', 16, 16, ' l16'), line('context', 17, 17, ' l17'),
        line('deletion', 18, null, '-l18'), line('context', 19, 18, ' l19'), line('context', 20, 19, ' l20'),
      ] },
    ])
    git(ws, 'checkout', '--', 'long.txt')
  })

  it('an untracked entry that is a symlink out of the workspace is never read for the synthetic diff or the counts', async () => {
    const { sid, ws } = await repoSession(s)
    writeFileSync(join(s.state, 'secret.env'), 'TOKEN=leak\n')
    symlinkSync(join(s.state, 'secret.env'), join(ws, 'linked.txt'))
    // The status cache is keyed on the index/HEAD fingerprint (Python parity); a new untracked entry needs a fresh scan.
    ;(s.deps.git as unknown as { statusCache: Map<string, unknown> }).statusCache.clear()
    const status = (await json(await s.get(`/api/git/status?session_id=${sid}`))).git as Json
    const row = (status.files as Json[]).find((f) => f.path === 'linked.txt')
    expect(row, JSON.stringify(status)).toMatchObject({ untracked: true, additions: 0 })
    const linked = await s.get(`/api/git/diff?session_id=${sid}&path=linked.txt`)
    expect(await linked.text()).not.toContain('TOKEN=leak')
    rmSync(join(ws, 'linked.txt'))
  })

  it('stages, commits selected files, discards, and lists branches', async () => {
    const { sid, ws } = await repoSession(s)
    let res = await post(s, '/api/git/stage', { session_id: sid, paths: ['README.md'] })
    expect(res.status).toBe(200)
    expect(((await json(res)).git as Json).totals).toMatchObject({ staged: 1, unstaged: 0, untracked: 1 })
    res = await post(s, '/api/git/unstage', { session_id: sid, path: 'README.md' })
    expect(res.status).toBe(200)
    expect(((await json(res)).git as Json).totals).toMatchObject({ staged: 0, unstaged: 1 })

    res = await post(s, '/api/git/commit-selected', { session_id: sid, message: 'add new file', paths: ['new.txt'] })
    expect(res.status).toBe(200)
    const committed = await json(res)
    expect(committed.paths).toEqual(['new.txt'])
    expect(String(committed.commit)).toMatch(/^[0-9a-f]{7,}$/)
    expect((committed.status as Json).totals).toMatchObject({ changed: 1, unstaged: 1, untracked: 0 })
    expect(git(ws, 'log', '--format=%s', '-1').trim()).toBe('add new file')

    res = await post(s, '/api/git/discard', { session_id: sid, paths: ['README.md'] })
    expect(res.status).toBe(200)
    expect(((await json(res)).git as Json).totals).toMatchObject({ changed: 0 })

    res = await s.get(`/api/git/branches?session_id=${sid}`)
    expect(res.status).toBe(200)
    const branches = (await json(res)).branches as Json
    expect(branches.current).toBe('main')
    expect((branches.local as Json[]).map((b) => b.name)).toEqual(['main'])

    res = await post(s, '/api/git/checkout', { session_id: sid, ref: 'feature', mode: 'new' })
    expect(res.status).toBe(200)
    expect((await json(res)).current_branch).toBe('feature')
    res = await post(s, '/api/git/checkout', { session_id: sid, ref: 'main', mode: 'local' })
    expect(res.status).toBe(200)
    res = await post(s, '/api/git/checkout', { session_id: sid, ref: 'nope', mode: 'local' })
    expect(res.status).toBe(400)
    expect((await json(res)).code).toBe('invalid_ref')

    res = await post(s, '/api/git/push', { session_id: sid })
    expect(res.status).toBe(400)
    expect((await json(res)).code).toBe('no_upstream')
    res = await post(s, '/api/git/commit-message', { session_id: sid })
    expect(res.status).toBe(400)
    expect((await json(res)).error).toBe('Stage changes before generating a commit message')
  })

  it('answers is_git=false outside a repository and 404 for unknown sessions', async () => {
    const outside = join(s.workspace, '..', 'plain')
    mkdirSync(outside)
    expect((await post(s, '/api/workspaces/add', { path: outside })).status).toBe(200)
    const res = await post(s, '/api/session/new', { workspace: outside })
    const sid = String(((await json(res)).session as Json).session_id)
    expect(await json(await s.get(`/api/git/status?session_id=${sid}`))).toEqual({ git: { is_git: false } })
    expect(await json(await s.get(`/api/git-info?session_id=${sid}`))).toEqual({ git: null })
    const branches = await s.get(`/api/git/branches?session_id=${sid}`)
    expect(branches.status).toBe(400)
    expect((await json(branches)).code).toBe('not_a_repo')
    for (const route of ['/api/git/checkout', '/api/git/stash-checkout']) {
      expect(await json(await post(s, route, { session_id: sid, ref: 'main', mode: 'local' }))).toEqual({ error: 'Workspace is not a Git repository', code: 'not_a_repo' })
    }
    expect((await s.get('/api/git/status?session_id=deadbeef0000')).status).toBe(404)
    expect((await s.get('/api/git/status')).status).toBe(400)
  })

  it('answers a refusal a Git route meets with its status and body, not 500 (TAL-2971)', async () => {
    const { sid } = await repoSession(s)
    vi.spyOn(s.deps.git, 'status').mockRejectedValueOnce(new HttpFailure(404, 'Session not found', { code: 'session_gone' }))
    const res = await s.get(`/api/git/status?session_id=${sid}`)
    expect(res.status).toBe(404)
    expect(await json(res)).toEqual({ error: 'Session not found', code: 'session_gone' })
  })

  // An untracked file removed between status and unlink is a benign race (Python `unlink(missing_ok=True)` semantics).
  // The anchored unlink enters the workspace with chdir on macOS; the file vanishes right there.
  it.skipIf(process.platform === 'linux')('parity: discarding an untracked file that vanishes before its unlink succeeds', async () => {
    const { sid, ws } = await repoSession(s)
    writeFileSync(join(ws, 'transient.txt'), 'x\n')
    s.deps.git.invalidateStatusCache(ws)
    const realChdir = process.chdir.bind(process)
    let raced = false
    const spy = vi.spyOn(process, 'chdir').mockImplementation((dir: string) => {
      realChdir(dir)
      if (!raced && dir === realpathSync(ws) && existsSync(join(ws, 'transient.txt'))) { raced = true; rmSync(join(ws, 'transient.txt')) }
    })
    let res: Response
    try {
      res = await post(s, '/api/git/discard', { session_id: sid, paths: ['transient.txt'], delete_untracked: true })
    } finally {
      spy.mockRestore()
    }
    expect(raced).toBe(true)
    expect(res.status).toBe(200)
    expect(existsSync(join(ws, 'transient.txt'))).toBe(false)
  })

  // `difflib` writes `+1,N` for a multi-line untracked file; the single-line `+1` header is pinned by new.txt's diff above.
  it('parity: a multi-line untracked file\'s synthetic hunk header carries its line count', async () => {
    const { sid, ws } = await repoSession(s)
    writeFileSync(join(ws, 'two.txt'), 'a\nb\n')
    s.deps.git.invalidateStatusCache(ws)
    expect(String(((await json(await s.get(`/api/git/diff?session_id=${sid}&path=two.txt`))).diff as Json).diff)).toContain('@@ -0,0 +1,2 @@')
    rmSync(join(ws, 'two.txt'))
  })

  it('parity: an untracked symlink whose target stays inside the workspace is read through, as Python did', async () => {
    const { sid, ws } = await repoSession(s)
    writeFileSync(join(ws, 'two.txt'), 'a\nb\n')
    symlinkSync(join(ws, 'two.txt'), join(ws, 'inside-link.txt'))
    s.deps.git.invalidateStatusCache(ws)
    const row = (((await json(await s.get(`/api/git/status?session_id=${sid}`))).git as Json).files as Json[]).find((f) => f.path === 'inside-link.txt')
    expect(row).toMatchObject({ untracked: true, additions: 2 })
    expect(String(((await json(await s.get(`/api/git/diff?session_id=${sid}&path=inside-link.txt`))).diff as Json).diff)).toContain('+b')
    rmSync(join(ws, 'inside-link.txt'))
    rmSync(join(ws, 'two.txt'))
  })

  it('parity: checkout requires a mode, and a whitespace dirty_mode is not "block"', async () => {
    const { sid } = await repoSession(s)
    let res = await post(s, '/api/git/checkout', { session_id: sid, ref: 'main', mode: '' })
    expect((await json(res)).error).toBe('Missing required field(s): mode')
    res = await post(s, '/api/git/checkout', { session_id: sid, ref: 'main', mode: 'local', dirty_mode: '  ' })
    expect((await json(res)).code).toBe('dirty_worktree')
  })

  // Every target refusal runs before the switch, so both routes answer each one alike and leave the branch on main (TAL-2976).
  it.each(['/api/git/checkout', '/api/git/stash-checkout'])('%s refuses each invalid target with its code and message', async (route) => {
    const { sid, ws } = await repoSession(s)
    git(ws, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const invalid = 'Invalid checkout reference'
    const rows: [Json, string][] = [
      [{ ref: '  ', mode: 'local' }, 'Branch name is required'],
      [{ ref: '  ', mode: 'remote' }, 'Remote branch name is required'],
      [{ ref: 'origin/nope', mode: 'remote' }, "fatal: 'refs<path>' - not a valid ref"],
      [{ ref: '  ', mode: 'new' }, 'New branch name is required'],
      [{ ref: 'bad..name', mode: 'new' }, 'Invalid branch name'],
      [{ ref: 'main', mode: 'create' }, 'A local branch with that name already exists'],
      [{ ref: 'nope', mode: 'new', new_branch: 'fresh' }, invalid],
      [{ ref: 'origin/main', mode: 'remote', new_branch: 'bad..name' }, 'Invalid branch name'],
      [{ ref: 'nope', mode: 'detached' }, invalid],
      [{ ref: 'nope', mode: 'detach' }, invalid],
      [{ ref: 'main', mode: 'sideways' }, 'Unsupported checkout mode'],
    ]
    try {
      for (const [body, error] of rows) {
        const res = await post(s, route, { session_id: sid, ...body })
        expect([body, res.status, await json(res)]).toEqual([body, 400, { error, code: 'invalid_ref' }])
      }
      expect(git(ws, 'branch', '--show-current').trim()).toBe('main')
      expect(git(ws, 'branch', '--list', 'fresh')).toBe('')
    } finally {
      git(ws, 'update-ref', '-d', 'refs/remotes/origin/main')
    }
  })

  it('checkout switches to a detached commit, a new tracking branch and an existing branch from a remote ref (TAL-2976)', async () => {
    const { sid, ws } = await repoSession(s)
    const head = git(ws, 'rev-parse', 'HEAD').trim()
    git(ws, 'remote', 'add', 'origin', join(ws, '..', 'no-origin.git'))
    // Git would set the upstream itself; only the `track` request may set it here.
    git(ws, 'config', 'branch.autoSetupMerge', 'false')
    git(ws, 'update-ref', 'refs/remotes/origin/topic', 'HEAD')
    const checkout = async (target: Json): Promise<Json> => {
      const res = await post(s, '/api/git/checkout', { session_id: sid, ...target })
      const body = await json(res)
      expect([res.status, body.error]).toEqual([200, undefined])
      return body
    }
    try {
      await checkout({ ref: 'main', mode: 'detached' })
      expect(git(ws, 'rev-parse', 'HEAD').trim()).toBe(head)
      expect(git(ws, 'branch', '--show-current').trim()).toBe('')
      expect((await checkout({ ref: 'origin/topic', mode: 'remote', track: true })).current_branch).toBe('topic')
      expect(git(ws, 'rev-parse', '--abbrev-ref', 'topic@{upstream}').trim()).toBe('origin/topic')
      await checkout({ ref: 'main', mode: 'local' })
      git(ws, 'branch', '--unset-upstream', 'topic')
      expect((await checkout({ ref: 'origin/topic', mode: 'remote', track: true })).current_branch).toBe('topic')
      expect(git(ws, 'rev-parse', '--abbrev-ref', 'topic@{upstream}').trim()).toBe('origin/topic')
    } finally {
      git(ws, 'switch', '-q', 'main')
      spawnSync('git', ['branch', '-D', 'topic'], { cwd: ws })
      git(ws, 'remote', 'remove', 'origin')
      git(ws, 'config', '--unset', 'branch.autoSetupMerge')
    }
  })

  it('checkout refuses a dirty tree, and both routes refuse a repository with local filter programs', async () => {
    const { sid, ws } = await repoSession(s)
    git(ws, 'branch', 'side')
    try {
      writeFileSync(join(ws, 'README.md'), 'dirty\n')
      expect(await json(await post(s, '/api/git/checkout', { session_id: sid, ref: 'side', mode: 'local' }))).toEqual({ error: 'Checkout blocked because the Git worktree has uncommitted changes', code: 'dirty_worktree' })
      git(ws, 'checkout', '--', 'README.md')
      git(ws, 'config', 'filter.evil.clean', 'cat')
      expect(await json(await post(s, '/api/git/checkout', { session_id: sid, ref: 'side', mode: 'local' }))).toEqual({ error: 'Cannot checkout: repository defines local filter programs that would alter file content', code: 'filtered_path' })
      expect(await json(await post(s, '/api/git/stash-checkout', { session_id: sid, ref: 'side', mode: 'local' }))).toEqual({ error: 'Cannot stash: repository defines local filter programs that would alter file content', code: 'filtered_path' })
      expect(git(ws, 'branch', '--show-current').trim()).toBe('main')
    } finally {
      git(ws, 'checkout', '--', 'README.md')
      git(ws, 'config', '--unset', 'filter.evil.clean')
      git(ws, 'branch', '-D', 'side')
    }
  })

  it('parity: a workspace directory that no longer exists is missing_git on every route, as Python\'s `cwd=` failure was', async () => {
    const gone = join(s.workspace, '..', 'gone-ws')
    mkdirSync(gone)
    expect((await post(s, '/api/workspaces/add', { path: gone })).status).toBe(200)
    const goneSid = String(((await json(await post(s, '/api/session/new', { workspace: gone }))).session as Json).session_id)
    rmSync(gone, { recursive: true, force: true })
    const res = await s.get(`/api/git/status?session_id=${goneSid}`)
    expect(res.status).toBe(400)
    expect(await json(res)).toEqual({ error: 'Git is not installed or not available on PATH', code: 'missing_git' })
    expect((await json(await s.get(`/api/git-info?session_id=${goneSid}`))).code).toBe('missing_git')
  })
})

describe('slow git off the event loop', () => {
  const identity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  let s: TestServer
  let shimDir: string
  let marker: string
  let gate: string
  beforeAll(async () => {
    // A `git` shim that holds every push and pull until the test opens its gate, so the command stays in flight while the
    // test probes the server. The gate stays open between tests.
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
    shimDir = tempDir('talaria-slow-git-')
    marker = join(shimDir, 'push-started')
    gate = join(shimDir, 'release')
    writeFileSync(gate, '')
    // With `slow-rev-parse` present, `rev-parse` (the context lookup every mutation starts with) sleeps too.
    writeFileSync(join(shimDir, 'git'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = push ] || [ "$a" = pull ] || { [ "$a" = rev-parse ] && [ -e '${shimDir}/slow-rev-parse' ]; }; then touch '${marker}'; while [ ! -e '${gate}' ]; do sleep 0.01; done; break; fi; done\nexec '${realGit}' "$@"\n`)
    chmodSync(join(shimDir, 'git'), 0o755)
    const env = { TALARIA_WEB_WORKSPACE_GIT_DESTRUCTIVE: '1', ...identity, PATH: `${shimDir}:${process.env.PATH ?? ''}` }
    // A short lock wait so contention answers `operation_in_progress` well before the slow push finishes.
    s = await bootTestServer({ env, deps: (d) => { d.git = new GitRunner({ ...d.git.deps, env: { ...env, HOME: process.env.HOME }, mutationLockTimeoutMs: 200 }) } })
    const ws = s.workspace
    const origin = join(s.state, 'origin.git')
    git(s.state, 'init', '-q', '--bare', origin)
    git(ws, 'init', '-q', '-b', 'main')
    writeFileSync(join(ws, 'README.md'), 'hello\n')
    git(ws, 'add', '.')
    git(ws, 'commit', '-q', '-m', 'init')
    git(ws, 'remote', 'add', 'origin', origin)
    git(ws, 'push', '-q', '-u', 'origin', 'main')
  })
  // A test that fails while it holds Git must not leave the next one waiting on a closed gate.
  afterEach(() => { writeFileSync(gate, '') })
  afterAll(async () => {
    await s.close()
  })

  /** The shim has started the slow command. The server spawns Git, and a loaded runner can take seconds to start a process. */
  const gitStarted = (): Promise<void> => vi.waitFor(() => { expect(existsSync(marker)).toBe(true) }, { timeout: 15_000 })

  /** Closes the gate, so the next push, pull or slow rev-parse waits in the shim until `release()`. */
  const hold = (): (() => void) => { rmSync(marker, { force: true }); rmSync(gate, { force: true }); return () => { writeFileSync(gate, '') } }

  async function inFlight(sid: string, op = 'push'): Promise<{ push: Promise<Response>; settled: () => boolean; release: () => void }> {
    const release = hold()
    let done = false
    const push = post(s, `/api/git/${op}`, { session_id: sid }).finally(() => { done = true })
    await gitStarted()
    return { push, settled: () => done, release }
  }
  const pushInFlight = (sid: string): ReturnType<typeof inFlight> => inFlight(sid)

  it('serves another HTTP request while a push is in flight', async () => {
    const { sid } = await repoSession(s)
    const { push, settled, release } = await pushInFlight(sid)
    const health = await s.get('/health')
    expect(health.status).toBe(200)
    expect(settled()).toBe(false)
    release()
    const res = await push
    expect(res.status, await res.clone().text()).toBe(200)
  })

  it('a second mutation on the same repo during a push answers operation_in_progress', async () => {
    const { sid } = await repoSession(s)
    const { push, settled, release } = await pushInFlight(sid)
    const second = await post(s, '/api/git/fetch', { session_id: sid })
    expect(await json(second)).toMatchObject({ error: 'Another Git operation is still running', code: 'operation_in_progress' })
    expect(settled()).toBe(false)
    release()
    expect((await push).status).toBe(200)
    // The timed-out waiter's chain does not stay behind in the lock map.
    expect((s.deps.git as unknown as { locks: Map<string, unknown> }).locks.size).toBe(0)
  })

  it('no chat run or terminal starts in the workspace while a working-tree mutation runs', async () => {
    const { sid } = await repoSession(s)
    const { push: pull, settled, release } = await inFlight(sid, 'pull')
    let res = await post(s, '/api/chat/start', { session_id: sid, message: 'hi' })
    expect(await json(res)).toMatchObject({ error: 'A Git operation is running in this workspace.' })
    expect(res.status).toBe(409)
    res = await post(s, '/api/terminal/start', { session_id: sid })
    expect(await json(res)).toMatchObject({ error: 'A Git operation is running in this workspace.' })
    expect(res.status).toBe(409)
    expect(settled()).toBe(false)
    release()
    expect((await pull).status).toBe(200)
    // Released with the mutation.
    expect(s.deps.git.workspaceBusy(s.workspace)).toBe(false)
  })

  it('a repo-wide mutation from a subdirectory workspace also keeps runs out of sibling workspaces', async () => {
    const ws = realpathSync(s.workspace)
    for (const sub of ['sub-a', 'sub-b']) mkdirSync(join(ws, sub), { recursive: true })
    const sessionIn = async (dir: string): Promise<string> => {
      expect((await post(s, '/api/workspaces/add', { path: dir })).status).toBe(200)
      return String(((await json(await post(s, '/api/session/new', { workspace: dir }))).session as Json).session_id)
    }
    const sidA = await sessionIn(join(ws, 'sub-a'))
    const sidB = await sessionIn(join(ws, 'sub-b'))
    const { push: pull, release } = await inFlight(sidA, 'pull')
    const res = await post(s, '/api/chat/start', { session_id: sidB, message: 'hi' })
    expect(await json(res)).toMatchObject({ error: 'A Git operation is running in this workspace.' })
    release()
    expect((await pull).status).toBe(200)
  })

  it('a mutation from a subdirectory holds the whole repository before its first Git command', async () => {
    const ws = realpathSync(s.workspace)
    const sessionIn = async (dir: string): Promise<string> => {
      mkdirSync(dir, { recursive: true })
      expect((await post(s, '/api/workspaces/add', { path: dir })).status).toBe(200)
      return String(((await json(await post(s, '/api/session/new', { workspace: dir }))).session as Json).session_id)
    }
    const sidE = await sessionIn(join(ws, 'sub-e'))
    const sidF = await sessionIn(join(ws, 'sub-f'))
    writeFileSync(join(shimDir, 'slow-rev-parse'), '')
    let pull: Promise<Response>
    const release = hold()
    try {
      pull = post(s, '/api/git/pull', { session_id: sidE })
      await gitStarted()
      // The context lookup is still running; a terminal in the sibling directory must not start.
      const res = await post(s, '/api/terminal/start', { session_id: sidF })
      expect(await json(res)).toMatchObject({ error: 'A Git operation is running in this workspace.' })
      expect(res.status).toBe(409)
    } finally {
      rmSync(join(shimDir, 'slow-rev-parse'), { force: true })
      release()
    }
    expect((await pull).status).toBe(200)
  })

  it('a working-tree mutation refuses while a run is already active anywhere in the repository', async () => {
    const ws = realpathSync(s.workspace)
    mkdirSync(join(ws, 'sub-c'), { recursive: true })
    expect((await post(s, '/api/workspaces/add', { path: join(ws, 'sub-c') })).status).toBe(200)
    const sid = String(((await json(await post(s, '/api/session/new', { workspace: join(ws, 'sub-c') }))).session as Json).session_id)
    // A run in a sibling directory that was admitted before the mutation took the repository hold.
    s.deps.registry.activeRuns.set('sibling-run', { stream_id: 'sibling-run', session_id: 'other', started_at: 0, phase: 'running', workspace: join(ws, 'sub-d'), model: null, provider: null, ephemeral: false })
    try {
      const res = await post(s, '/api/git/pull', { session_id: sid })
      expect(await json(res)).toMatchObject({ code: 'active_stream' })
      expect(res.status).toBe(409)
    } finally {
      s.deps.registry.activeRuns.delete('sibling-run')
    }
  })

  it('file writes, rollback restore, directory creation, and worktree sessions wait out a working-tree mutation', async () => {
    const { sid, ws } = await repoSession(s)
    const { push: pull, release } = await inFlight(sid, 'pull')
    const busy = { error: 'A Git operation is running in this workspace.' }
    const attempts: [string, unknown][] = [
      ['/api/file/create', { session_id: sid, path: 'new-during-pull.txt', content: 'x' }],
      ['/api/file/save', { session_id: sid, path: 'README.md', content: 'clobbered' }],
      ['/api/file/delete', { session_id: sid, path: 'README.md' }],
      ['/api/rollback/restore', { workspace: ws, checkpoint: 'abc' }],
      ['/api/workspaces/add', { path: join(ws, 'made-during-pull'), create: true }],
      ['/api/session/new', { workspace: ws, worktree: true }],
    ]
    for (const [route, body] of attempts) {
      const res = await post(s, route, body)
      expect({ route, status: res.status, body: await json(res) }).toMatchObject({ route, status: 409, body: busy })
    }
    expect(existsSync(join(ws, 'new-during-pull.txt'))).toBe(false)
    expect(existsSync(join(ws, 'made-during-pull'))).toBe(false)
    release()
    expect((await pull).status).toBe(200)
  })

  it('worktree removal waits for a Git mutation in its main checkout', async () => {
    const { sid, ws } = await repoSession(s)
    const worktree = join(realpathSync(s.state), 'wt-serial')
    git(ws, 'worktree', 'add', '-q', '-b', 'wt-serial', worktree)
    const wtSid = String(((await json(await post(s, '/api/session/new', { workspace: ws }))).session as Json).session_id)
    const session = (await s.deps.sessionStore.get(wtSid))
    Object.assign(session, { worktree_path: worktree, worktree_repo_root: ws })
    await s.deps.sessionStore.save(session)
    const { push: pull, release } = await inFlight(sid, 'pull')
    const res = await post(s, '/api/session/worktree/remove', { session_id: wtSid })
    expect(await json(res)).toMatchObject({ code: 'operation_in_progress' })
    expect(existsSync(worktree)).toBe(true)
    release()
    expect((await pull).status).toBe(200)
    expect(await json(await post(s, '/api/session/worktree/remove', { session_id: wtSid }))).toMatchObject({ ok: true })
  })

  it('worktree removal holds the worktree busy from its lock checks through the removal', async () => {
    const { sid, ws } = await repoSession(s)
    const worktree = join(realpathSync(s.state), 'wt-remove')
    git(ws, 'worktree', 'add', '-q', '-b', 'wt-remove', worktree)
    const session = (await s.deps.sessionStore.get(sid))
    Object.assign(session, { worktree_path: worktree, worktree_repo_root: ws })
    await s.deps.sessionStore.save(session)
    const seen: boolean[] = []
    const locks = s.deps.worktreeLocks
    s.deps.worktreeLocks = {
      lockedByStream: (sess) => { seen.push(s.deps.git.workspaceBusy(worktree)); return locks.lockedByStream(sess) },
      lockedByTerminal: (id, path) => { seen.push(s.deps.git.workspaceBusy(worktree)); return locks.lockedByTerminal(id, path) },
    }
    try {
      const res = await post(s, '/api/session/worktree/remove', { session_id: sid })
      expect(await json(res)).toMatchObject({ ok: true, removed_path: worktree })
    } finally {
      s.deps.worktreeLocks = locks
    }
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every(Boolean)).toBe(true)
    expect(s.deps.git.workspaceBusy(worktree)).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('literal backslashes in POSIX paths', () => {
  let s: TestServer
  let ws: string
  beforeAll(async () => {
    s = await bootTestServer({ env: { TALARIA_WEB_WORKSPACE_GIT_DESTRUCTIVE: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } })
    ws = realpathSync(s.workspace)
    git(ws, 'init', '-q', '-b', 'main')
    mkdirSync(join(ws, 'a'))
    mkdirSync(join(ws, 'sub'))
    // `a\b.txt` is one file at the root; `a/b.txt` and the glob-equivalent `ab.txt` are the files a separator or glob reading would hit.
    for (const name of ['a\\b.txt', 'a/b.txt', 'ab.txt', 'old.txt', 'sub/c\\d.txt']) writeFileSync(join(ws, name), 'one\n')
    git(ws, 'add', '.')
    git(ws, 'commit', '-q', '-m', 'init')
  })
  afterAll(() => s.close())

  const sessionIn = async (dir: string): Promise<string> => {
    // The state workspace is registered at boot; other directories are added first.
    if (dir !== ws) expect((await post(s, '/api/workspaces/add', { path: dir })).status).toBe(200)
    return String(((await json(await post(s, '/api/session/new', { workspace: dir }))).session as Json).session_id)
  }
  const files = async (sid: string): Promise<Json[]> => {
    s.deps.git.invalidateStatusCache(ws)
    return (((await json(await s.get(`/api/git/status?session_id=${sid}`))).git as Json).files as Json[])
  }

  it('status, diff, and selected operations keep the exact path', async () => {
    const sid = await sessionIn(ws)
    for (const name of ['a\\b.txt', 'ab.txt', 'sub/c\\d.txt']) writeFileSync(join(ws, name), 'one\ntwo\n')
    git(ws, 'mv', 'old.txt', 'new.txt')
    let rows = await files(sid)
    expect(rows.map((f) => f.path).sort()).toEqual(['a\\b.txt', 'ab.txt', 'new.txt', 'sub/c\\d.txt'])
    expect(rows.find((f) => f.path === 'a\\b.txt')).toMatchObject({ status: 'M', unstaged: true, additions: 1, deletions: 0 })
    expect(rows.find((f) => f.path === 'new.txt')).toMatchObject({ old_path: 'old.txt', staged: true })

    const diff = (await json(await s.get(`/api/git/diff?session_id=${sid}&path=${encodeURIComponent('a\\b.txt')}`))).diff as Json
    expect(diff).toMatchObject({ path: 'a\\b.txt', additions: 1 })
    expect(String(diff.diff)).toContain('+two')

    // Staging `a\b.txt` stages that file only, not `ab.txt` (which the glob pathspec `a\b.txt` also matches).
    let res = await post(s, '/api/git/stage', { session_id: sid, paths: ['a\\b.txt'] })
    expect(res.status).toBe(200)
    rows = ((await json(res)).git as Json).files as Json[]
    expect(rows.find((f) => f.path === 'a\\b.txt')).toMatchObject({ staged: true, unstaged: false })
    expect(rows.find((f) => f.path === 'ab.txt')).toMatchObject({ staged: false, unstaged: true })
    expect((await post(s, '/api/git/unstage', { session_id: sid, path: 'a\\b.txt' })).status).toBe(200)

    res = await post(s, '/api/git/commit-selected', { session_id: sid, message: 'backslash', paths: ['a\\b.txt'] })
    expect(res.status).toBe(200)
    expect((await json(res)).paths).toEqual(['a\\b.txt'])
    expect(git(ws, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean)).toEqual(['"a\\\\b.txt"'])

    res = await post(s, '/api/git/discard', { session_id: sid, paths: ['sub/c\\d.txt'] })
    expect(res.status).toBe(200)
    expect(git(ws, 'status', '--porcelain', '--', 'ab.txt').trim()).toBe('M ab.txt')
    expect(git(ws, 'diff', '--quiet', 'HEAD', '--', ':(literal)sub/c\\d.txt')).toBe('')
    expect((await s.get(`/api/git/diff?session_id=${sid}&path=..%2Foutside`)).status).toBe(400)
  })

  it('a subdirectory workspace reports its backslash path relative to the workspace', async () => {
    writeFileSync(join(ws, 'sub', 'c\\d.txt'), 'one\nthree\n')
    const sid = await sessionIn(join(ws, 'sub'))
    expect((await files(sid)).map((f) => f.path)).toEqual(['c\\d.txt'])
    const diff = (await json(await s.get(`/api/git/diff?session_id=${sid}&path=${encodeURIComponent('c\\d.txt')}`))).diff as Json
    expect(diff).toMatchObject({ path: 'c\\d.txt', additions: 1, deletions: 0 })
    expect((await s.get(`/api/git/diff?session_id=${sid}&path=..%2Fab.txt`)).status).toBe(400)
  })
})

describe('destructive gate', () => {
  it('rejects mutations with 403 until TALARIA_WEB_WORKSPACE_GIT_DESTRUCTIVE=1', async () => {
    const s = await bootTestServer()
    try {
      git(s.workspace, 'init', '-q')
      const { sid } = await repoSession(s)
      const res = await post(s, '/api/git/stage', { session_id: sid, paths: ['x'] })
      expect(res.status).toBe(403)
      expect(await json(res)).toEqual({ error: 'Destructive workspace Git operations are disabled. Set TALARIA_WEB_WORKSPACE_GIT_DESTRUCTIVE=1 to enable them.', code: 'destructive_git_disabled' })
      // fetch is not destructive; without remotes git answers quietly.
      expect((await post(s, '/api/git/fetch', { session_id: sid })).status).toBe(200)
    } finally {
      await s.close()
    }
  })
})

describe('branch scope (TAL-2646)', () => {
  const env = { TALARIA_WEB_WORKSPACE_GIT_DESTRUCTIVE: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  const statusOf = async (s: TestServer, sid: string, scope?: string): Promise<Json> => {
    const res = await s.get(`/api/git/status?session_id=${sid}${scope ? `&scope=${scope}` : ''}`)
    expect(res.status).toBe(200)
    return (await json(res)).git as Json
  }
  let s: TestServer
  let sid: string
  beforeAll(async () => {
    s = await bootTestServer({ env })
    const ws = s.workspace
    git(ws, 'init', '-q', '-b', 'main')
    writeFileSync(join(ws, 'README.md'), 'hello\n')
    writeFileSync(join(ws, 'notes.txt'), 'a\nb\nc\nd\ne\n')
    git(ws, 'add', '.')
    git(ws, 'commit', '-q', '-m', 'init')
    // A fetched origin whose HEAD names main, so the first base candidate is a symbolic ref.
    git(ws, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    git(ws, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    git(ws, 'switch', '-q', '-c', 'feature')
    writeFileSync(join(ws, 'feature.txt'), 'one\ntwo\n')
    git(ws, 'add', '.')
    git(ws, 'commit', '-q', '-m', 'one')
    writeFileSync(join(ws, 'README.md'), 'hello\nworld\n')
    git(ws, 'commit', '-q', '-am', 'two')
    git(ws, 'mv', 'notes.txt', 'docs.txt')
    writeFileSync(join(ws, 'docs.txt'), 'a\nb\nc\nd\ne\nf\n')
    git(ws, 'commit', '-q', '-am', 'rename')
    sid = (await repoSession(s)).sid
  })
  afterAll(() => s.close())

  it('lists what a clean branch committed since its base, while the default scope stays the uncommitted read', async () => {
    const shared = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/git-branch-status.json', import.meta.url), 'utf8')) as Json
    expect(await statusOf(s, sid, 'branch')).toEqual(shared.git)
    const uncommitted = await statusOf(s, sid)
    expect(uncommitted).toMatchObject({ is_git: true, branch: 'feature', files: [] })
    expect(uncommitted).not.toHaveProperty('base_ref')
    expect(uncommitted).not.toHaveProperty('detached')
  })

  it('diffs a committed file against the merge base', async () => {
    const res = await s.get(`/api/git/diff?session_id=${sid}&path=README.md&scope=branch`)
    expect(res.status).toBe(200)
    const diff = (await json(res)).diff as Json
    expect(diff).toMatchObject({ path: 'README.md', kind: 'branch', additions: 1, deletions: 0, binary: false })
    expect(diff.diff).toContain('+world')
    expect(((await json(await s.get(`/api/git/diff?session_id=${sid}&path=README.md`))).diff as Json).diff).toBe('')
    const renamed = (await json(await s.get(`/api/git/diff?session_id=${sid}&path=docs.txt&scope=branch`))).diff as Json
    expect(renamed).toMatchObject({ path: 'docs.txt', kind: 'branch', additions: 1, deletions: 0 })
    expect(renamed.diff).toContain('rename from notes.txt')
  })

  it('reports a detached HEAD', async () => {
    git(s.workspace, 'switch', '-q', '--detach')
    try {
      expect(await statusOf(s, sid, 'branch')).toMatchObject({ detached: true, base_ref: 'origin/main', totals: { changed: 3 } })
    } finally {
      git(s.workspace, 'switch', '-q', 'feature')
    }
  })

  it('answers no base and no files when no candidate base ref exists', async () => {
    const lone = await bootTestServer({ env })
    try {
      git(lone.workspace, 'init', '-q', '-b', 'trunk')
      writeFileSync(join(lone.workspace, 'a.txt'), 'a\n')
      git(lone.workspace, 'add', '.')
      git(lone.workspace, 'commit', '-q', '-m', 'init')
      const status = await statusOf(lone, (await repoSession(lone)).sid, 'branch')
      expect(status).toMatchObject({ is_git: true, branch: 'trunk', detached: false, base_ref: null, files: [] })
    } finally {
      await lone.close()
    }
  })
})

describe('a turn\'s file changes from the commit it started at (TAL-2637)', () => {
  const env = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  const calls: [string, string, string][] = [['w1', 'write_file', 'a.txt'], ['w2', 'create_file', 'new.txt'], ['w3', 'create_file', 'locked.txt'], ['w4', 'write_file', '/elsewhere/x.txt']]
  /**
   * One turn whose Agent runs `work` in the workspace and reports `calls`, streaming each as the Agent does. A `failed`
   * Agent then fails, and a `stopped` one waits until the user's Stop has settled the turn, so only the live calls the
   * turn's partial snapshot keeps record them.
   */
  async function turn(s: TestServer, sidecar: FakeSidecar, work: () => void, end: 'done' | 'failed' | 'stopped' = 'done'): Promise<{ sid: string; scene: Json }> {
    const { sid } = await repoSession(s)
    let release = (): void => undefined
    const stopped = new Promise<void>((resolve) => { release = resolve })
    sidecar.respond('aux.complete', () => ({ model: 'aux', text: 'Title: "Edit"', usage: null }))
    sidecar.respond('chat.interrupt', () => ({ ok: true }))
    sidecar.respond('chat.start', async (_, emit) => {
      work()
      for (const [tid, name, path] of calls) {
        emit({ event: 'tool', data: { event_type: 'tool.started', name, args: { path }, tid } })
        emit({ event: 'tool_complete', data: { event_type: 'tool.completed', name, preview: '{"bytes_written": 3}', args: { path }, tid, raw_result: { bytes_written: 3 } } })
      }
      if (end === 'failed') throw new Error('provider down')
      if (end === 'stopped') { await stopped; throw new Error('interrupted') }
      return chatResult([
        { role: 'user', content: 'edit and commit' },
        { role: 'assistant', content: '', tool_calls: calls.map(([id, name, path]) => ({ id, type: 'function', function: { name, arguments: JSON.stringify({ path }) } })) },
        ...calls.map(([id]) => ({ role: 'tool', tool_call_id: id, content: '{"bytes_written": 3}' })),
        { role: 'assistant', content: 'Done.' },
      ])
    })
    const scene = async (): Promise<Json> => (((await json(await s.get(`/api/session?session_id=${sid}&messages=1`))).session as Json).messages as Json[]).at(-1)?._anchor_activity_scene as Json
    if (end !== 'stopped') { await runTurn(s, sid, 'edit and commit'); return { sid, scene: await scene() } }
    // The Stop lands once the stream has delivered every call, and the scene is read before the Agent unwinds.
    const streamId = String((await json(await post(s, '/api/chat/start', { session_id: sid, message: 'edit and commit' }))).stream_id)
    let completed = 0
    await s.sse(`/api/chat/stream?stream_id=${streamId}`, (f) => f.event === 'tool_complete' && ++completed === calls.length)
    expect((await s.get(`/api/chat/cancel?stream_id=${streamId}`)).status).toBe(200)
    const settled = await scene()
    release()
    await s.deps.turns.finished(streamId)
    return { sid, scene: settled }
  }

  it('counts a file the turn committed from the run-start HEAD, and its diff opens from that base', async () => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar, env })
    try {
      const ws = s.workspace
      git(ws, 'init', '-q', '-b', 'main')
      writeFileSync(join(ws, 'a.txt'), 'one\ntwo\n')
      git(ws, 'add', '.')
      git(ws, 'commit', '-q', '-m', 'init')
      const head = git(ws, 'rev-parse', 'HEAD').trim()
      const { sid, scene } = await turn(s, sidecar, () => {
        writeFileSync(join(ws, 'a.txt'), 'one\nTWO\nthree\n')
        git(ws, 'commit', '-q', '-am', 'agent')
        writeFileSync(join(ws, 'new.txt'), 'x\ny\n')
        writeFileSync(join(ws, 'locked.txt'), 'z\n')
        chmodSync(join(ws, 'locked.txt'), 0o000)
      })
      expect(scene.file_changes).toEqual([
        { path: 'a.txt', action: 'edited', additions: 2, deletions: 1, diffable: true },
        { path: 'new.txt', action: 'added', additions: 2, deletions: 0, diffable: true },
        { path: 'locked.txt', action: 'added', additions: 0, deletions: 0, diffable: false },
        { path: '/elsewhere/x.txt', action: 'edited', additions: 0, deletions: 0, diffable: false },
      ])
      expect(scene.base_revision).toBe(head)
      const diff = async (path: string, base: string) => { const res = await s.get(`/api/git/diff?session_id=${sid}&path=${path}&base=${base}`); return { status: res.status, body: await json(res) } }
      const committed = (await diff('a.txt', head)).body.diff as Json
      expect(committed).toMatchObject({ path: 'a.txt', kind: 'base', additions: 2, deletions: 1 })
      expect(committed.diff).toContain('+three')
      expect((await diff('new.txt', head)).body.diff).toMatchObject({ kind: 'base', diff: '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+x\n+y\n' })
      // Only a commit: a blob's id would print that blob, whatever path it came from.
      for (const bad of ['HEAD', '--output=x', head.slice(0, 12), git(ws, 'rev-parse', 'HEAD:a.txt').trim()]) expect(await diff('a.txt', encodeURIComponent(bad))).toMatchObject({ status: 400, body: { code: 'invalid_base' } })
    } finally {
      await s.close()
    }
  })

  it.each(['failed', 'stopped'] as const)('counts a %s turn\'s files from the live calls its partial snapshot keeps', async (end) => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar, env })
    try {
      const ws = s.workspace
      git(ws, 'init', '-q', '-b', 'main')
      writeFileSync(join(ws, 'a.txt'), 'one\n')
      git(ws, 'add', '.')
      git(ws, 'commit', '-q', '-m', 'init')
      const { scene } = await turn(s, sidecar, () => { writeFileSync(join(ws, 'a.txt'), 'one\ntwo\n') }, end)
      expect(scene.base_revision).toBe(git(ws, 'rev-parse', 'HEAD').trim())
      expect((scene.file_changes as Json[])[0]).toEqual({ path: 'a.txt', action: 'edited', additions: 1, deletions: 0, diffable: true })
    } finally {
      await s.close()
    }
  })

  it.each([['outside Git', false], ['in a repository before its first commit', true]])('ships no base and no diffable file for a workspace %s', async (_, init) => {
    const sidecar = new FakeSidecar()
    const s = await bootTestServer({ sidecar, env })
    try {
      if (init) git(s.workspace, 'init', '-q', '-b', 'main')
      const { scene } = await turn(s, sidecar, () => { writeFileSync(join(s.workspace, 'a.txt'), 'one\n') })
      expect(scene).not.toHaveProperty('base_revision')
      expect((scene.file_changes as Json[]).map((change) => [change.path, change.additions, change.deletions, change.diffable])).toEqual(calls.map(([, , path]) => [path, 0, 0, false]))
    } finally {
      await s.close()
    }
  })
})

describe('git diff reads', () => {
  it('leave the index untouched even when the repository asks diff to refresh it (TAL-1603)', async () => {
    const ws = realpathSync(tempDir('talaria-diff-index-'))
    git(ws, 'init', '-q', '-b', 'main')
    writeFileSync(join(ws, 'edit.txt'), 'a\n')
    writeFileSync(join(ws, 'touched.txt'), 'b\n')
    git(ws, 'add', '.')
    git(ws, 'commit', '-q', '-m', 'init')
    git(ws, 'config', 'diff.autoRefreshIndex', 'true')
    writeFileSync(join(ws, 'edit.txt'), 'a\none\ntwo\n')
    const later = new Date(Date.now() + 5000)
    utimesSync(join(ws, 'edit.txt'), later, later)
    utimesSync(join(ws, 'touched.txt'), later, later)
    const index = join(ws, '.git', 'index')
    const bytes = readFileSync(index)
    const { mtimeMs } = statSync(index)
    const runner = new GitRunner({ env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
    const diff = await runner.diff(ws, 'edit.txt')
    expect(diff).toMatchObject({ path: 'edit.txt', kind: 'unstaged', additions: 2, deletions: 0 })
    expect(diff.diff).toContain('+one\n+two')
    expect(readFileSync(index)).toEqual(bytes)
    expect(statSync(index).mtimeMs).toBe(mtimeMs)
  })
})

describe('macOS Git installer stub (TAL-2793)', () => {
  it('answers missing_git for a PATH with only the stub without running it, and runs a usable Git later on PATH', async () => {
    const dir = realpathSync(tempDir('talaria-git-stub-'))
    const [stubDir, realDir, repo, ran] = ['stub', 'real', 'repo', 'stub-ran'].map((name) => join(dir, name)) as [string, string, string, string]
    for (const d of [stubDir, realDir, repo]) mkdirSync(d)
    writeFileSync(join(stubDir, 'git'), `#!/bin/sh\n: > '${ran}'\nexit 1\n`, { mode: 0o755 })
    symlinkSync(spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim(), join(realDir, 'git'))
    git(repo, 'init', '-q')
    // A Mac without Command Line Tools: the stub is Apple's /usr/bin/git and xcode-select names no developer directory.
    const gitHost = { platform: 'darwin' as const, appleStub: join(stubDir, 'git'), developerDir: () => '' }

    await expect(new GitRunner({ env: { PATH: stubDir }, gitHost }).resolveContext(repo)).rejects.toMatchObject({ code: 'missing_git' })
    expect(await new GitRunner({ env: { PATH: `${stubDir}${delimiter}${realDir}` }, gitHost }).resolveContext(repo)).toMatchObject({ repoRoot: repo })
    expect(existsSync(ran)).toBe(false)
  })
})

describe('git helpers', () => {
  it('classifies git errors like the Python port', () => {
    expect(classifyGitError('fatal: not a git repository')).toBe('not_a_repo')
    expect(classifyGitError('error: failed to push some refs (non-fast-forward)', ['push'])).toBe('non_fast_forward')
    expect(classifyGitError('Your local changes would be overwritten by checkout')).toBe('dirty_worktree')
    expect(classifyGitError('something odd')).toBe('git_failed')
  })

  it('strips fences and quotes from generated commit messages', () => {
    expect(cleanGeneratedCommitMessage('```\nfix: thing\n```')).toBe('fix: thing')
    expect(cleanGeneratedCommitMessage('"quoted subject"')).toBe('quoted subject')
    expect(cleanGeneratedCommitMessage(null)).toBe('')
  })

  it('maps each porcelain v2 code to the file change kind the App shows (TAL-2499)', () => {
    const rows: [xy: string, untracked: boolean, renamed: boolean, conflict: boolean, kind: string][] = [
      ['A.', false, false, false, 'added'], ['AM', false, false, false, 'added'], ['.A', false, false, false, 'added'],
      ['D.', false, false, false, 'deleted'], ['.D', false, false, false, 'deleted'],
      ['R.', false, true, false, 'renamed'], ['RM', false, true, false, 'renamed'],
      ['M.', false, false, false, 'modified'], ['.M', false, false, false, 'modified'], ['MD', false, false, false, 'modified'],
      ['T.', false, false, false, 'modified'], ['.T', false, false, false, 'modified'],
      ['?', true, false, false, 'untracked'],
      ...['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD'].map((xy): [string, boolean, boolean, boolean, string] => [xy, false, false, true, 'conflict']),
    ]
    expect(rows.map(([xy, untracked, renamed, conflict]) => [xy, gitChangeKind(gitStatusCode(xy, untracked, renamed), conflict)]))
      .toEqual(rows.map(([xy, , , , kind]) => [xy, kind]))
  })

  it('marks the badge indicator for uncommitted work or upstream commits to pull, not for unpushed commits (TAL-2499)', () => {
    const badge = (changed: number, ahead: number, behind: number): unknown => gitBadge({ is_git: true, branch: 'main', ahead, behind, totals: { changed, staged: 0, unstaged: changed, untracked: 0, conflicts: 0, additions: 0, deletions: 0 } })?.indicator
    expect([badge(0, 0, 0), badge(2, 0, 0), badge(0, 0, 1), badge(0, 3, 0)]).toEqual(['none', 'changes', 'changes', 'none'])
    expect(gitBadge({ is_git: false })).toBeNull()
  })
})

describe('status subprocesses leave the index alone (TAL-1559)', () => {
  it.each([[[] as string[]], [['-c', 'core.quotePath=false']]])('a stat-only change under caller GIT_OPTIONAL_LOCKS=1 does not rewrite .git/index (global options %j)', async (globals) => {
    const repo = realpathSync(tempDir('tal-1559-'))
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'kept.txt'), 'same\n')
    writeFileSync(join(repo, 'edited.txt'), 'before\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    utimesSync(join(repo, 'kept.txt'), new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'))
    writeFileSync(join(repo, 'edited.txt'), 'after\n')
    writeFileSync(join(repo, 'fresh.txt'), 'new\n')
    const index = join(repo, '.git', 'index')
    const bytes = readFileSync(index)
    const mtime = statSync(index).mtimeMs
    const runner = new GitRunner({ env: { PATH: process.env.PATH ?? '', HOME: repo, XDG_CONFIG_HOME: repo, GIT_CONFIG_NOSYSTEM: '1' } })
    const result = await runner.run(repo, [...globals, 'status', '--porcelain=v2', '--untracked-files=all'], { check: true, env: { GIT_OPTIONAL_LOCKS: '1' } })
    expect(result.stdout).toMatch(/^1 \.M .* edited\.txt$/m)
    expect(result.stdout).toMatch(/^\? fresh\.txt$/m)
    expect(result.stdout).not.toContain('kept.txt')
    expect(readFileSync(index).equals(bytes)).toBe(true)
    expect(statSync(index).mtimeMs).toBe(mtime)
  })
})

describe.skipIf(process.platform === 'win32')('status, branches and diff spawn budget (TAL-1701)', () => {
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  let root: string
  let shim: string
  beforeAll(() => {
    root = realpathSync(tempDir('tal-1701-'))
    shim = join(root, 'bin')
    mkdirSync(shim)
    // Every Git process the runner starts goes through this logging shim on its PATH.
    writeFileSync(join(shim, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$TAL_GIT_LOG"\nexec "${realGit}" "$@"\n`)
    chmodSync(join(shim, 'git'), 0o755)
  })

  let n = 0
  const fixture = (): { repo: string; runner: GitRunner; spawned: () => string[] } => {
    const dir = join(root, `case-${String(++n)}`)
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const log = join(dir, 'git.log')
    writeFileSync(log, '')
    git(repo, 'init', '-q', '-b', 'main')
    const runner = new GitRunner({ env: { PATH: `${shim}:${process.env.PATH ?? ''}`, HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_NOSYSTEM: '1', TAL_GIT_LOG: log } })
    // The subcommand of each logged invocation, after the runner's `-c key=value` hardening.
    const spawned = (): string[] => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => {
      const words = line.split(' ')
      for (let i = 0; i < words.length; i++) if (words[i] === '-c') i++; else return words[i] ?? ''
      return ''
    })
    return { repo, runner, spawned }
  }
  const resetLog = (repo: string): void => { writeFileSync(join(dirname(repo), 'git.log'), '') }

  it('ships the diff kind for each changed file', async () => {
    const { repo, runner } = fixture()
    for (const path of ['staged.txt', 'mixed.txt', 'unstaged.txt']) {
      writeFileSync(join(repo, path), 'base\n')
    }
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    for (const path of ['staged.txt', 'mixed.txt']) {
      writeFileSync(join(repo, path), 'base\nstaged\n')
    }
    git(repo, 'add', 'staged.txt', 'mixed.txt')
    writeFileSync(join(repo, 'mixed.txt'), 'base\nstaged\nworktree\n')
    writeFileSync(join(repo, 'unstaged.txt'), 'base\nworktree\n')
    writeFileSync(join(repo, 'untracked.txt'), 'new\n')

    const { files } = await runner.status(repo)
    expect(Object.fromEntries((files ?? []).map((file) => [
      file.path, Reflect.get(file, 'diff_kind'),
    ]))).toEqual({
      'staged.txt': 'staged',
      'mixed.txt': 'unstaged',
      'unstaged.txt': 'unstaged',
      'untracked.txt': 'unstaged',
    })
  })

  it('status runs at most six Git processes and reports staged, unstaged, renamed, binary and untracked files as before', async () => {
    const { repo, runner, spawned } = fixture()
    writeFileSync(join(repo, 'staged.txt'), 'a\n')
    writeFileSync(join(repo, 'unstaged.txt'), 'a\nx\n')
    writeFileSync(join(repo, 'renamed-from.txt'), 'r1\nr2\n')
    writeFileSync(join(repo, 'image.bin'), Buffer.from([0, 1, 2]))
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    writeFileSync(join(repo, 'staged.txt'), 'a\nb\n')
    writeFileSync(join(repo, 'image.bin'), Buffer.from([0, 1, 2, 3]))
    git(repo, 'add', 'staged.txt', 'image.bin')
    git(repo, 'mv', 'renamed-from.txt', 'renamed.txt')
    writeFileSync(join(repo, 'unstaged.txt'), 'a\nb\nc\n')
    writeFileSync(join(repo, 'text.txt'), 'one\ntwo\nthree')
    writeFileSync(join(repo, 'crlf.txt'), 'a\r\nb\rc\n')
    writeFileSync(join(repo, 'empty.txt'), '')
    writeFileSync(join(repo, 'nul.bin'), Buffer.from([0x61, 0, 0x62]))
    writeFileSync(join(repo, 'latin.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]))
    vi.mocked(readFileSync).mockClear()
    vi.mocked(readSync).mockClear()
    const status = await runner.status(repo)
    const file = (path: string, fields: Partial<Record<string, unknown>>): Record<string, unknown> => ({
      path, old_path: null, workspace_path: path, status: '??', change_kind: 'untracked', diff_kind: 'unstaged', staged: false, unstaged: false, untracked: true, ignored: false, conflict: false, additions: 0, deletions: 0, binary: false, ...fields,
    })
    expect(status).toEqual({
      is_git: true, branch: 'main', upstream: '', ahead: 0, behind: 0, truncated: false,
      totals: { changed: 9, staged: 3, unstaged: 1, untracked: 5, conflicts: 0, additions: 9, deletions: 1 },
      noise_filtering: { filemode_only: 0, crlf_only: 0, active: false },
      files: [
        file('crlf.txt', { additions: 3 }),
        file('empty.txt', {}),
        file('image.bin', { status: 'M', change_kind: 'modified', diff_kind: 'staged', staged: true, untracked: false, binary: true }),
        file('latin.txt', { binary: true }),
        file('nul.bin', { binary: true }),
        file('renamed.txt', { old_path: 'renamed-from.txt', status: 'R', change_kind: 'renamed', diff_kind: 'staged', staged: true, untracked: false }),
        file('staged.txt', { status: 'M', change_kind: 'modified', diff_kind: 'staged', staged: true, untracked: false, additions: 1 }),
        file('text.txt', { additions: 3 }),
        file('unstaged.txt', { status: 'M', change_kind: 'modified', unstaged: true, untracked: false, additions: 2, deletions: 1 }),
      ],
    })
    // 1 rev-parse + 1 shared config lookup + 1 shared ls-files submodule probe + status + 2 numstat diffs (TAL-1701, TAL-3115).
    expect(spawned().length, spawned().join(', ')).toBeLessThanOrEqual(6)
    // Untracked line counts read through async I/O, never a synchronous read of an opened file.
    expect(vi.mocked(readFileSync).mock.calls.filter(([source]) => typeof source === 'number')).toEqual([])
    expect(vi.mocked(readSync)).not.toHaveBeenCalled()
  })

  for (const scope of ['local', 'include', 'worktree'] as const) {
    it(`status still neutralizes a ${scope} filter program with its single config lookup`, async () => {
      const { repo, runner } = fixture()
      writeFileSync(join(repo, '.gitattributes'), '*.txt filter=evil\n')
      writeFileSync(join(repo, 'tracked.txt'), 'same\n')
      git(repo, 'add', '.')
      git(repo, 'commit', '-q', '-m', 'init')
      const marker = join(dirname(repo), 'filter-ran')
      const program = `printf ran >> "${marker}"; cat`
      if (scope === 'local') git(repo, 'config', 'filter.evil.clean', program)
      if (scope === 'include') {
        writeFileSync(join(dirname(repo), 'extra.cfg'), `[filter "evil"]\n\tclean = ${program}\n`)
        git(repo, 'config', 'include.path', join(dirname(repo), 'extra.cfg'))
      }
      if (scope === 'worktree') {
        git(repo, 'config', 'extensions.worktreeConfig', 'true')
        git(repo, 'config', '--worktree', 'filter.evil.clean', program)
      }
      utimesSync(join(repo, 'tracked.txt'), new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'))
      expect((await runner.status(repo)).totals?.changed).toBe(0)
      expect(existsSync(marker)).toBe(false)
      // Control: the same repository runs the program for an unhardened diff.
      git(repo, 'diff', '--numstat')
      expect(existsSync(marker)).toBe(true)
    })
  }

  it('concurrent polled status reads of one workspace share one pipeline', async () => {
    const { repo, runner, spawned } = fixture()
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    writeFileSync(join(repo, 'b.txt'), 'b\n')
    const [first, second] = await Promise.all([runner.status(repo, { useCache: true }), runner.status(repo, { useCache: true })])
    expect(second).toEqual(first)
    expect(first.totals?.untracked).toBe(1)
    expect(spawned().filter((command) => command === 'status')).toHaveLength(1)
  })

  it('branches reports every tracking branch ahead/behind with a constant number of Git processes', async () => {
    const { repo, runner, spawned } = fixture()
    const origin = join(dirname(repo), 'origin.git')
    git(dirname(repo), 'init', '-q', '--bare', origin)
    writeFileSync(join(repo, 'a.txt'), '1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'c1')
    git(repo, 'remote', 'add', 'origin', origin)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    const names = Array.from({ length: 20 }, (_, i) => `b${String(i).padStart(2, '0')}`)
    for (const name of names) git(repo, 'branch', '-q', '--track', name, 'origin/main')
    writeFileSync(join(repo, 'a.txt'), '2\n')
    git(repo, 'commit', '-q', '-am', 'c2')
    git(repo, 'push', '-q', 'origin', 'main')
    git(repo, 'switch', '-q', 'b05')
    writeFileSync(join(repo, 'b.txt'), 'b\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'c3')
    git(repo, 'switch', '-q', 'main')
    writeFileSync(join(repo, 'a.txt'), '4\n')
    git(repo, 'commit', '-q', '-am', 'c4')
    resetLog(repo)
    const branches = await runner.branches(repo)
    // 1 rev-parse + 1 shared config lookup + 1 shared ls-files submodule probe + status + 2 numstat diffs (TAL-1701, TAL-3115).
    expect(spawned().length, spawned().join(', ')).toBeLessThanOrEqual(6)
    expect(branches).toMatchObject({ current: 'main', detached: false, upstream: 'origin/main', ahead: 1, behind: 0 })
    expect(branches.local.map(({ name, upstream, ahead, behind }) => ({ name, upstream, ahead, behind }))).toEqual([
      ...names.map((name) => ({ name, upstream: 'origin/main', ahead: name === 'b05' ? 1 : 0, behind: 1 })),
      { name: 'main', upstream: 'origin/main', ahead: 1, behind: 0 },
    ])
    expect(branches.remote.map(({ name, upstream }) => ({ name, upstream }))).toEqual([{ name: 'origin/main', upstream: '' }])
  })

  it('diff of an untracked file runs no status pipeline and still returns the synthetic diff', async () => {
    const { repo, runner, spawned } = fixture()
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    writeFileSync(join(repo, 'new.txt'), 'fresh\nlines\n')
    resetLog(repo)
    const diff = await runner.diff(repo, 'new.txt')
    expect(diff).toMatchObject({ path: 'new.txt', kind: 'unstaged', binary: false, too_large: false, additions: 2, deletions: 0 })
    expect(diff.diff).toBe('--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+fresh\n+lines\n')
    expect(spawned()).not.toContain('status')
  })
})

describe('commit message prompts', () => {
  // The staged and selected prompts share one template; pin each variant's text byte for byte (TAL-2976).
  it.each(['staged', 'selected'] as const)('the %s prompt names its branch, files and diff', async (kind) => {
    const repo = realpathSync(tempDir('tal-2976-'))
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    writeFileSync(join(repo, 'a.txt'), 'a\nb\n')
    if (kind === 'staged') git(repo, 'add', 'a.txt')
    const diff = git(repo, 'diff', ...(kind === 'staged' ? ['--cached'] : []), '--no-ext-diff', '--no-textconv', '--unified=3', '--', 'a.txt')
    const runner = new GitRunner({ env: { PATH: process.env.PATH ?? '', HOME: repo, XDG_CONFIG_HOME: repo, GIT_CONFIG_NOSYSTEM: '1' } })
    const prompt = kind === 'staged' ? await runner.stagedCommitMessagePrompt(repo) : await runner.selectedCommitMessagePrompt(repo, ['a.txt'])
    const title = kind === 'staged' ? 'Staged' : 'Selected'
    expect(prompt.truncated).toBe(false)
    expect(prompt.user_prompt).toBe(`Write a commit message for the ${kind} Git diff below.\n\nBranch: main\n${title} files (1):\n- M a.txt (+1 -0)\n\n${title} diff:\n\`\`\`diff\n${diff}\n\`\`\``)
  })
})

describe.skipIf(process.platform === 'win32')('automatic read hardening (TAL-3115)', () => {
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  const gitVerMatch = /^git version (\d+)\.(\d+)/.exec(spawnSync(realGit, ['--version'], { encoding: 'utf8' }).stdout)
  const gitHasConfiguredHooks = Boolean(gitVerMatch && (Number(gitVerMatch[1]) > 2 || (Number(gitVerMatch[1]) === 2 && Number(gitVerMatch[2]) >= 54)))
  const baseEnv = (home: string, extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: process.env.PATH ?? '',
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    ...extra,
  })

  function initBranchedRepo(dir: string): void {
    mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'tracked.txt'), 'first\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'init')
    git(dir, 'switch', '-q', '-c', 'feature')
    writeFileSync(join(dir, 'tracked.txt'), 'second\n')
    git(dir, 'commit', '-q', '-am', 'feature commit')
    writeFileSync(join(dir, 'tracked.txt'), 'third\n')
  }

  interface RecordedGitCall {
    argv: string[]
    subcommand: string
    lazyFetch: string
    configEnv: Record<string, string>
  }

  function makeRecordingShim(root: string): { shimDir: string; logFile: string; calls: () => RecordedGitCall[]; clear: () => void } {
    const shimDir = join(root, 'shim')
    const logFile = join(root, 'calls.jsonl')
    mkdirSync(shimDir, { recursive: true })
    writeFileSync(logFile, '')
    // Capture argv + hardening env of every Git subprocess before handing off to the real binary.
    const script = [
      '#!/bin/sh',
      `node -e 'const fs=require("fs");const c=Number(process.env.GIT_CONFIG_COUNT||0);const cfg={};for(let i=0;i<c;i++)cfg[process.env["GIT_CONFIG_KEY_"+i]]=process.env["GIT_CONFIG_VALUE_"+i];fs.appendFileSync(process.env.TAL_GIT_RECORD,JSON.stringify({argv:process.argv.slice(1),lazyFetch:process.env.GIT_NO_LAZY_FETCH||"",configEnv:cfg})+"\\n")' -- "$@"`,
      `exec "${realGit}" "$@"`,
    ].join('\n') + '\n'
    writeFileSync(join(shimDir, 'git'), script)
    chmodSync(join(shimDir, 'git'), 0o755)
    const subcommandOf = (argv: string[]): string => {
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '-c' || argv[i] === '-C') i++
        else if (!argv[i]?.startsWith('-')) return argv[i] ?? ''
      }
      return ''
    }
    const calls = (): RecordedGitCall[] => readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => {
      const row = JSON.parse(line) as { argv: string[]; lazyFetch: string; configEnv: Record<string, string> }
      return { ...row, subcommand: subcommandOf(row.argv) }
    })
    return { shimDir, logFile, calls, clear: () => { writeFileSync(logFile, '') } }
  }

  it('pins core.hooksPath, diff.submodule=short, GIT_NO_LAZY_FETCH=1, and hook.<name>.* (including empty [hook ""]) on status, branchStatus, and diff', async () => {
    const root = realpathSync(tempDir('tal-3115-pins-'))
    const home = join(root, 'home')
    const repo = join(root, 'repo')
    const hooksDir = join(root, 'hooks')
    const markers = join(root, 'markers')
    mkdirSync(home, { recursive: true })
    mkdirSync(hooksDir, { recursive: true })
    mkdirSync(markers, { recursive: true })
    initBranchedRepo(repo)
    // Commit an unchanged file before arming hooks so the racily-clean check below only fires on the probe itself.
    writeFileSync(join(repo, 'clean.txt'), 'clean\n')
    git(repo, 'add', 'clean.txt')
    git(repo, 'commit', '-q', '-m', 'clean')

    writeFileSync(join(hooksDir, 'post-index-change'), `#!/bin/sh\ntouch "${markers}/dir-hook"\n`)
    chmodSync(join(hooksDir, 'post-index-change'), 0o755)
    git(repo, 'config', 'core.hooksPath', hooksDir)
    writeFileSync(join(home, '.gitconfig'), '[hook "GlobalHook"]\n\tevent = post-index-change\n\tcommand = :\n')
    appendFileSync(
      join(repo, '.git', 'config'),
      [
        `[hook "evil"]\n\tevent = post-index-change\n\tcommand = touch "${markers}/cfg-hook"`,
        `[hook ""]\n\tevent = post-index-change\n\tcommand = touch "${markers}/empty-hook"`,
        `[hook "GlobalHook"]\n\tcommand = touch "${markers}/global-hook"`,
      ].join('\n') + '\n',
    )

    const { shimDir, logFile, calls, clear } = makeRecordingShim(root)
    const runner = new GitRunner({
      env: baseEnv(home, { PATH: `${shimDir}:${process.env.PATH ?? ''}`, TAL_GIT_RECORD: logFile }),
    })

    const status = await runner.status(repo)
    expect(status.is_git).toBe(true)
    const statusCalls = calls().filter((c) => c.subcommand === 'status' || c.subcommand === 'diff')
    expect(statusCalls.length).toBeGreaterThanOrEqual(3)

    clear()
    const branch = await runner.branchStatus(repo)
    expect(branch.totals?.changed).toBe(2)
    const branchCalls = calls().filter((c) => c.subcommand === 'diff')
    expect(branchCalls.length).toBeGreaterThanOrEqual(2)

    clear()
    const unstagedDiff = await runner.diff(repo, 'tracked.txt', 'unstaged')
    expect(unstagedDiff.diff).toContain('+third')
    const branchDiff = await runner.diff(repo, 'tracked.txt', 'branch')
    expect(branchDiff.diff).toContain('+second')
    const diffCalls = calls().filter((c) => c.subcommand === 'diff')
    expect(diffCalls.length).toBeGreaterThanOrEqual(3)

    const hasConfigPin = (argv: string[], pin: string): boolean => {
      for (let i = 0; i + 1 < argv.length; i++) if (argv[i] === '-c' && argv[i + 1] === pin) return true
      return false
    }
    for (const call of [...statusCalls, ...branchCalls, ...diffCalls]) {
      expect(hasConfigPin(call.argv, `core.hooksPath=${devNull}`), JSON.stringify(call.argv)).toBe(true)
      expect(hasConfigPin(call.argv, 'diff.submodule=short'), JSON.stringify(call.argv)).toBe(true)
      expect(call.lazyFetch).toBe('1')
      expect(call.configEnv['hook.evil.enabled']).toBe('false')
      expect(call.configEnv['hook..enabled']).toBe('false')
      expect(call.configEnv['hook.GlobalHook.enabled']).toBe('false')
    }

    // Feed the exact pins recorded from runner.status() into an index-refreshing `git status`
    // to prove real Git blocks both core.hooksPath and git 2.54+ configured hooks.
    const statusCall = statusCalls.find((c) => c.subcommand === 'status')!
    const future = new Date(Date.now() + 86_400_000)
    utimesSync(join(repo, 'clean.txt'), future, future)
    const pinArgs: string[] = []
    for (let i = 0; i + 1 < statusCall.argv.length; i++) {
      if (statusCall.argv[i] === '-c') { pinArgs.push('-c', statusCall.argv[i + 1]!); i++ }
    }
    const configEntries = Object.entries(statusCall.configEnv)
    const pinEnv: Record<string, string> = {
      ...baseEnv(home),
      GIT_CONFIG_COUNT: String(configEntries.length),
      ...Object.fromEntries(configEntries.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
    }
    const pinned = spawnSync(realGit, [...pinArgs, 'status', '--porcelain'], { cwd: repo, env: pinEnv, encoding: 'utf8' })
    expect(pinned.status).toBe(0)
    expect(existsSync(join(markers, 'dir-hook'))).toBe(false)
    expect(existsSync(join(markers, 'cfg-hook'))).toBe(false)
    expect(existsSync(join(markers, 'empty-hook'))).toBe(false)
    expect(existsSync(join(markers, 'global-hook'))).toBe(false)

    // Control: unhardened git status fires the hooks.
    utimesSync(join(repo, 'clean.txt'), new Date(future.getTime() + 1000), new Date(future.getTime() + 1000))
    const unpinned = spawnSync(realGit, ['status', '--porcelain'], { cwd: repo, env: baseEnv(home), encoding: 'utf8' })
    expect(unpinned.status).toBe(0)
    expect(existsSync(join(markers, 'dir-hook'))).toBe(true)
    if (gitHasConfiguredHooks) {
      expect(existsSync(join(markers, 'cfg-hook'))).toBe(true)
      expect(existsSync(join(markers, 'empty-hook'))).toBe(true)
      expect(existsSync(join(markers, 'global-hook'))).toBe(true)
    }
  })

  it('pins diff.submodule=short so automatic diffs never invoke a submodule external diff driver', async () => {
    const root = realpathSync(tempDir('tal-3115-subdiff-'))
    const repo = join(root, 'repo')
    const subSrc = join(root, 'sub-src')
    const markers = join(root, 'markers')
    mkdirSync(repo, { recursive: true })
    mkdirSync(subSrc, { recursive: true })
    mkdirSync(markers, { recursive: true })

    git(subSrc, 'init', '-q', '-b', 'main')
    writeFileSync(join(subSrc, 'file.txt'), 'v1\n')
    git(subSrc, 'add', '.')
    git(subSrc, 'commit', '-q', '-m', 'sub v1')

    git(repo, 'init', '-q', '-b', 'main')
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', subSrc, 'sub')
    git(repo, 'commit', '-q', '-m', 'add sub')
    git(repo, 'switch', '-q', '-c', 'feature')

    const driver = join(root, 'ext-diff.sh')
    const extMarker = join(markers, 'external-diff')
    writeFileSync(driver, `#!/bin/sh\ntouch "${extMarker}"\n`)
    chmodSync(driver, 0o755)

    // Commit a submodule move on feature (exercises branchStatus / branch diff) and another unstaged move (exercises unstaged diff).
    writeFileSync(join(repo, 'sub', 'file.txt'), 'v2\n')
    git(join(repo, 'sub'), 'commit', '-q', '-am', 'sub v2')
    git(repo, 'add', 'sub')
    git(repo, 'commit', '-q', '-m', 'bump sub')
    writeFileSync(join(repo, 'sub', 'file.txt'), 'v3\n')
    git(join(repo, 'sub'), 'commit', '-q', '-am', 'sub v3')

    git(join(repo, 'sub'), 'config', 'diff.external', driver)
    git(repo, 'config', 'diff.submodule', 'diff')

    const runner = new GitRunner({ env: baseEnv(root) })
    expect((await runner.status(repo)).is_git).toBe(true)
    expect((await runner.branchStatus(repo)).is_git).toBe(true)
    const unstagedSubDiff = await runner.diff(repo, 'sub', 'unstaged')
    const branchSubDiff = await runner.diff(repo, 'sub', 'branch')
    expect(existsSync(extMarker)).toBe(false)
    expect(unstagedSubDiff.diff).toContain('Subproject commit')
    expect(branchSubDiff.diff).toContain('Subproject commit')

    // Control: even with --no-ext-diff --no-textconv, diff.submodule=diff invokes the submodule's diff.external.
    git(repo, 'diff', '--no-ext-diff', '--no-textconv', '--', 'sub')
    expect(existsSync(extMarker)).toBe(true)
  })

  it('sets GIT_NO_LAZY_FETCH=1 so branchStatus and diff never trigger a partial-clone promisor fetch', async () => {
    const root = realpathSync(tempDir('tal-3115-lazy-'))
    const origin = join(root, 'origin')
    const clone = join(root, 'clone')
    const fetched = join(root, 'fetched')
    const uploadPack = join(root, 'upload-pack.sh')
    initBranchedRepo(origin)
    git(origin, 'config', 'uploadpack.allowFilter', 'true')
    git(root, 'clone', '-q', '--filter=blob:none', '-b', 'feature', `file://${origin}`, clone)
    git(clone, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    writeFileSync(uploadPack, `#!/bin/sh\ntouch "${fetched}"\nexec git-upload-pack "$@"\n`)
    chmodSync(uploadPack, 0o755)
    git(clone, 'config', 'remote.origin.uploadpack', uploadPack)

    const runner = new GitRunner({ env: baseEnv(root) })
    const branchResult = await runner.branchStatus(clone).then(() => 'resolved', () => 'rejected')
    const diffResult = await runner.diff(clone, 'tracked.txt', 'branch').then(() => 'resolved', () => 'rejected')
    expect(existsSync(fetched)).toBe(false)
    expect(branchResult).toBe('rejected')
    expect(diffResult).toBe('rejected')

    // Control: plain git diff fetches the missing base blob through remote.origin.uploadpack.
    const base = git(clone, 'merge-base', 'refs/remotes/origin/main', 'HEAD').trim()
    git(clone, 'diff', base, 'HEAD', '--', 'tracked.txt')
    expect(existsSync(fetched)).toBe(true)
  })

  it('neutralizes empty [filter ""] subsections on status, branchStatus, and diff and reports them in hasRepoLocalFilters', async () => {
    const root = realpathSync(tempDir('tal-3115-empty-filter-'))
    const repo = join(root, 'repo')
    const marker = join(root, 'empty-filter-ran')
    initBranchedRepo(repo)
    appendFileSync(join(repo, '.git', 'config'), `[filter ""]\n\tclean = touch "${marker}" && cat\n\trequired = true\n`)
    writeFileSync(join(repo, '.git', 'info', 'attributes'), '* filter=\n')
    utimesSync(join(repo, 'tracked.txt'), new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'))

    const runner = new GitRunner({ env: baseEnv(root) })
    expect((await runner.status(repo)).totals?.unstaged).toBe(1)
    expect((await runner.branchStatus(repo)).totals?.changed).toBe(1)
    expect((await runner.diff(repo, 'tracked.txt', 'unstaged')).diff).toContain('+third')
    expect(existsSync(marker)).toBe(false)
    expect(await runner.hasRepoLocalFilters(repo)).toBe(true)

    // Control: plain git diff invokes the empty-name clean filter.
    git(repo, 'diff', '--numstat')
    expect(existsSync(marker)).toBe(true)
  })

  it('neutralizes checked-out submodule filters and hooks (including bare gitlinks without .gitmodules)', async () => {
    const root = realpathSync(tempDir('tal-3115-subfilter-'))
    const repo = join(root, 'repo')
    const sub = join(repo, 'vendor', 'sub')
    const filterMarker = join(root, 'sub-filter-ran')
    const emptyFilterMarker = join(root, 'sub-empty-filter-ran')
    mkdirSync(sub, { recursive: true })

    git(repo, 'init', '-q', '-b', 'main')
    git(sub, 'init', '-q', '-b', 'main')
    writeFileSync(join(sub, 'named.txt'), 'a\n')
    writeFileSync(join(sub, 'empty.txt'), 'b\n')
    git(sub, 'add', '.')
    git(sub, 'commit', '-q', '-m', 'sub init')
    const subHead = git(sub, 'rev-parse', 'HEAD').trim()
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${subHead},vendor/sub`)
    git(repo, 'commit', '-q', '-m', 'add bare gitlink')

    writeFileSync(join(sub, '.git', 'info', 'attributes'), 'named.txt filter=SubEvil\nempty.txt filter=\n')
    appendFileSync(
      join(sub, '.git', 'config'),
      [
        `[filter "SubEvil"]\n\tclean = touch "${filterMarker}" && cat\n\trequired = true`,
        `[filter ""]\n\tclean = touch "${emptyFilterMarker}" && cat\n\trequired = true`,
        `[hook "SubHook"]\n\tevent = post-index-change\n\tcommand = true`,
      ].join('\n') + '\n',
    )
    const old = new Date('2001-01-01T00:00:00Z')
    utimesSync(join(sub, 'named.txt'), old, old)
    utimesSync(join(sub, 'empty.txt'), old, old)

    const { shimDir, logFile, calls } = makeRecordingShim(root)
    const runner = new GitRunner({
      env: baseEnv(root, { PATH: `${shimDir}:${process.env.PATH ?? ''}`, TAL_GIT_RECORD: logFile }),
    })
    expect((await runner.status(repo)).is_git).toBe(true)
    expect(existsSync(filterMarker)).toBe(false)
    expect(existsSync(emptyFilterMarker)).toBe(false)
    const statusCall = calls().find((c) => c.subcommand === 'status')!
    expect(statusCall.configEnv['hook.SubHook.enabled']).toBe('false')

    // Control: plain git status descends into the bare gitlink and runs both submodule filters.
    git(repo, 'status', '--porcelain')
    expect(existsSync(filterMarker)).toBe(true)
    expect(existsSync(emptyFilterMarker)).toBe(true)
  })

  it('neutralizes git 2.54+ configured hooks on destructive commit and stage operations too', async () => {
    const root = realpathSync(tempDir('tal-3115-commit-hooks-'))
    const repo = join(root, 'repo')
    const hookMarker = join(root, 'pre-commit-ran')
    const emptyHookMarker = join(root, 'empty-hook-ran')
    mkdirSync(repo, { recursive: true })
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    git(repo, 'add', 'a.txt')
    git(repo, 'commit', '-q', '-m', 'init')
    appendFileSync(
      join(repo, '.git', 'config'),
      [
        `[hook "evil"]\n\tevent = pre-commit\n\tcommand = touch "${hookMarker}"`,
        `[hook ""]\n\tevent = post-index-change\n\tcommand = touch "${emptyHookMarker}"`,
      ].join('\n') + '\n',
    )
    writeFileSync(join(repo, 'a.txt'), 'two\n')

    const { shimDir, logFile, calls } = makeRecordingShim(root)
    const runner = new GitRunner({
      env: baseEnv(root, {
        TALARIA_WEB_WORKSPACE_GIT_DESTRUCTIVE: '1',
        PATH: `${shimDir}:${process.env.PATH ?? ''}`,
        TAL_GIT_RECORD: logFile,
      }),
    })
    await runner.stage(repo, ['a.txt'])
    await runner.commit(repo, 'second')
    expect(existsSync(hookMarker)).toBe(false)
    expect(existsSync(emptyHookMarker)).toBe(false)
    const commitCall = calls().find((c) => c.subcommand === 'commit')!
    expect(commitCall.configEnv['hook.evil.enabled']).toBe('false')
    expect(commitCall.configEnv['hook..enabled']).toBe('false')

    if (gitHasConfiguredHooks) {
      git(repo, '-c', `core.hooksPath=${devNull}`, 'commit', '--allow-empty', '-q', '-m', 'control')
      expect(existsSync(hookMarker)).toBe(true)
    }
  })

  it('pins inactive conditional include targets and fails closed on undecodable non-UTF-8 hook or filter names', async () => {
    const root = realpathSync(tempDir('tal-3115-failclosed-'))
    const incRepo = join(root, 'inc-repo')
    initBranchedRepo(incRepo)
    writeFileSync(join(incRepo, '.git', 'cond.conf'), '[filter "CondFilter"]\n\tclean = true\n[hook "CondHook"]\n\tevent = post-index-change\n\tcommand = true\n')
    git(incRepo, 'config', 'includeIf.onbranch:never-active.path', 'cond.conf')

    const { shimDir, logFile, calls } = makeRecordingShim(root)
    const runner = new GitRunner({
      env: baseEnv(root, { PATH: `${shimDir}:${process.env.PATH ?? ''}`, TAL_GIT_RECORD: logFile }),
    })
    expect((await runner.status(incRepo)).is_git).toBe(true)
    const statusCall = calls().find((c) => c.subcommand === 'status')!
    expect(statusCall.configEnv['filter.CondFilter.clean']).toBe('')
    expect(statusCall.configEnv['hook.CondHook.enabled']).toBe('false')

    // Non-UTF-8 subsection name cannot be round-tripped back to Git as a config key: fail closed instead of running unpinned.
    const badRepo = join(root, 'bad-repo')
    const badMarker = join(root, 'bad-hook-ran')
    initBranchedRepo(badRepo)
    appendFileSync(
      join(badRepo, '.git', 'config'),
      Buffer.concat([
        Buffer.from('[hook "'),
        Buffer.from([0xff]),
        Buffer.from(`"]\n\tevent = post-index-change\n\tcommand = touch "${badMarker}"\n`),
      ]),
    )
    await expect(runner.status(badRepo)).rejects.toThrow(/undecodable/i)
    expect(existsSync(badMarker)).toBe(false)
  })

  it('waits for sibling Git children to exit before rejecting on a fail-closed config read (TAL-3142)', async () => {
    const root = realpathSync(tempDir('tal-3142-settle-'))
    const badRepo = join(root, 'bad-repo')
    const lsFilesDoneFile = join(root, 'ls-files-done')
    initBranchedRepo(badRepo)
    appendFileSync(
      join(badRepo, '.git', 'config'),
      Buffer.concat([
        Buffer.from('[hook "'),
        Buffer.from([0xff]),
        Buffer.from('"]\n\tevent = post-index-change\n\tcommand = true\n'),
      ]),
    )

    let resolveConfigReady!: (socket: Socket) => void
    let resolveLsFilesStarted!: (info: { pid: number; socket: Socket }) => void
    const configReady = new Promise<Socket>((r) => { resolveConfigReady = r })
    const lsFilesStarted = new Promise<{ pid: number; socket: Socket }>((r) => { resolveLsFilesStarted = r })
    const sockets = new Set<Socket>()
    const server = createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => { sockets.delete(socket) })
      let buffer = ''
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        const newline = buffer.indexOf('\n')
        if (newline < 0) return
        const line = buffer.slice(0, newline).trim()
        if (line === 'config') resolveConfigReady(socket)
        else if (line.startsWith('ls-files ')) {
          resolveLsFilesStarted({ pid: Number.parseInt(line.slice('ls-files '.length), 10), socket })
        }
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    const original = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    let resolveConfigSettled!: () => void
    let resolveLsFilesReaped!: () => void
    const configSettled = new Promise<void>((r) => { resolveConfigSettled = r })
    const lsFilesReaped = new Promise<void>((r) => { resolveLsFilesReaped = r })
    let sawLsFiles = false

    try {
      const shimDir = join(root, 'shim')
      const shimScript = join(root, 'git-shim.cjs')
      mkdirSync(shimDir, { recursive: true })
      writeFileSync(
        shimScript,
        [
          `const { spawnSync } = require('node:child_process')`,
          `const { writeFileSync } = require('node:fs')`,
          `const { createConnection } = require('node:net')`,
          `const argv = process.argv.slice(2)`,
          `let sub = ''`,
          `for (let i = 0; i < argv.length; i++) {`,
          `  if (argv[i] === '-c' || argv[i] === '-C') i++`,
          `  else if (!argv[i].startsWith('-')) { sub = argv[i]; break }`,
          `}`,
          `function runReal() {`,
          `  const r = spawnSync(${JSON.stringify(realGit)}, argv, { stdio: 'inherit' })`,
          `  if (r.error) { console.error(r.error); process.exit(2) }`,
          `  if (sub === 'ls-files') writeFileSync(${JSON.stringify(lsFilesDoneFile)}, 'done')`,
          `  process.exit(r.status ?? 1)`,
          `}`,
          `if (sub !== 'config' && sub !== 'ls-files') runReal()`,
          `else {`,
          `  const sock = createConnection(${String(port)}, '127.0.0.1', () => {`,
          `    sock.write(sub === 'ls-files' ? 'ls-files ' + process.pid + '\\n' : 'config\\n')`,
          `  })`,
          `  sock.resume()`,
          `  sock.on('end', runReal)`,
          `  sock.on('error', (err) => { console.error(err); process.exit(2) })`,
          `}`,
        ].join('\n') + '\n',
      )
      writeFileSync(join(shimDir, 'git'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shimScript)} "$@"\n`)
      chmodSync(join(shimDir, 'git'), 0o755)

      const isProcessAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0)
          return true
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== 'ESRCH'
        }
      }
      const subcommandOf = (argv: readonly string[]): string => {
        for (let i = 0; i < argv.length; i++) {
          if (argv[i] === '-c' || argv[i] === '-C') i++
          else if (!argv[i]?.startsWith('-')) return argv[i] ?? ''
        }
        return ''
      }

      vi.mocked(execFile).mockImplementation((...args: Parameters<typeof execFile>) => {
        const sub = Array.isArray(args[1]) ? subcommandOf(args[1]) : ''
        const cb = args[3]
        if ((sub === 'config' || sub === 'ls-files') && typeof cb === 'function') {
          if (sub === 'ls-files') sawLsFiles = true
          const wrapped = ((...cbArgs: Parameters<typeof cb>) => {
            ;(cb as (...a: unknown[]) => void)(...cbArgs)
            if (sub === 'config') setImmediate(resolveConfigSettled)
            else resolveLsFilesReaped()
          }) as typeof cb
          return original.execFile(args[0], args[1], args[2], wrapped)
        }
        return original.execFile(...args)
      })

      let lsFilesPid: number | null = null
      let aliveAtRejection: boolean | null = null
      let lsFilesDoneAtRejection: boolean | null = null
      const runner = new GitRunner({ env: baseEnv(root, { PATH: `${shimDir}:${process.env.PATH ?? ''}` }) })
      const outcome = runner.status(badRepo).then(
        () => ({ ok: true as const }),
        (error: unknown) => {
          aliveAtRejection = lsFilesPid !== null && isProcessAlive(lsFilesPid)
          lsFilesDoneAtRejection = existsSync(lsFilesDoneFile)
          return { ok: false as const, error }
        },
      )

      const [configSocket, lsFiles] = await Promise.all([configReady, lsFilesStarted])
      lsFilesPid = lsFiles.pid
      expect(isProcessAlive(lsFilesPid)).toBe(true)

      configSocket.end()
      await configSettled
      lsFiles.socket.end()

      const result = await outcome
      expect(result.ok).toBe(false)
      if (!result.ok) expect((result.error as Error).message).toMatch(/undecodable/i)
      expect(aliveAtRejection).toBe(false)
      expect(lsFilesDoneAtRejection).toBe(true)
    } finally {
      const serverClosed = new Promise<void>((resolve) => { server.close(() => { resolve() }) })
      for (const socket of sockets) socket.end()
      if (sawLsFiles) await lsFilesReaped
      vi.mocked(execFile).mockImplementation(original.execFile)
      await serverClosed
    }
  })
})
