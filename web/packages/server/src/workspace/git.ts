/**
 * Git helpers for the workspace panel (Python `api/workspace_git.py`).
 *
 * The browser only sends session ids and workspace-relative paths. This module
 * resolves the workspace server-side, scopes paths before they become Git
 * pathspecs, and keeps every Git subprocess shell-free, env-scrubbed, hardened
 * against repo-local config, and bounded by a timeout.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, stat, symlink, writeFile, type FileHandle } from 'node:fs/promises'
import { devNull, homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { expandHome, isWithin, resolvePathLikePython } from './paths.js'
import { gitNotFound, usableGitAsync, type GitHost } from './git-executable.js'
import { decodeText, FileTooLargeError, isBinary, readFileUpToAsync, rmtreeAnchored, safeResolveWs, unlinkAnchored } from './fs.js'
import { str } from '../util.js'
import { diffHunks, hunkTotals } from '../text/diff.js'
import type { GitDiff } from '@maudecode/talaria-web-contracts'
import { truthy } from '../config.js'

export const GIT_TIMEOUT_MS = 5_000
export const GIT_REMOTE_TIMEOUT_MS = 60_000
export const STATUS_FILE_LIMIT = 500
export const STATUS_CACHE_TTL_MS = 2_000
export const STATUS_CACHE_LIMIT = 32
export const DIFF_SIZE_LIMIT = 512 * 1024
/** A full commit id (SHA-1 or SHA-256), the only form a turn's `base_revision` or a diff's `base` takes. */
const REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
export const COMMIT_MESSAGE_DIFF_LIMIT = 64 * 1024
export const WORKSPACE_GIT_DESTRUCTIVE_ENV = 'TALARIA_WEB_WORKSPACE_GIT_DESTRUCTIVE'
export const WORKSPACE_BUSY_MESSAGE = 'A Git operation is running in this workspace.'
const ACTIVE_RUN_MESSAGE = 'A session run is active. Wait for it to finish before running this Git operation.'
export const WORKSPACE_WRITE_BUSY_MESSAGE = 'A file operation is running in this workspace.'
const GIT_ENV_SCRUB_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']
const GIT_ENV_SCRUB_PREFIXES = ['GIT_CONFIG_KEY_', 'GIT_CONFIG_VALUE_']
const BRANCH_SWITCH_STASH_PREFIX = 'hermes-webui branch switch'
const GIT_HARDENED_CONFIG: [string, string][] = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', devNull],
  ['core.sshCommand', 'ssh'],
  ['core.askPass', ''],
  ['credential.helper', ''],
  ['protocol.ext.allow', 'never'],
  ['core.gitProxy', ''],
  ['diff.submodule', 'short'],
  ['submodule.recurse', 'false'],
  ['fetch.recurseSubmodules', 'false'],
]
const GIT_HARDENED_ARGS = GIT_HARDENED_CONFIG.flatMap(([key, value]) => ['-c', `${key}=${value}`])
const REPO_PROGRAM_PATTERN = String.raw`^(filter\..*\.(clean|smudge|process|required)|hook\..*\.[^.]+|includeif\..*\.path)$`
const INCLUDE_FILE_PROGRAM_PATTERN = String.raw`^(filter\..*\.(clean|smudge|process|required)|hook\..*\.[^.]+|include(\..*|if\..*)\.path)$`
const FILTER_KEY_RE = /^filter\.(.*)\.(?:clean|smudge|process|required)$/
const HOOK_KEY_RE = /^hook\.(.*)\.[^.]+$/
const INCLUDE_IF_KEY_RE = /^includeif\..*\.path$/
const INCLUDE_KEY_RE = /^include(?:if\..*)?\.path$/
const BYTE_LOCALE_ENV = { LANG: 'C', LC_ALL: 'C' }
const MAX_SUBMODULE_REPOS = 64
const MAX_GITLINKS = 4096
const MAX_INCLUDE_TARGETS = 16
const MAX_PINNED_KEYS = 256
const GIT_DESTRUCTIVE_HARDENED_CONFIG: [string, string][] = [
  ['commit.gpgSign', 'false'],
  ['push.gpgSign', 'false'],
  ['gpg.program', ''],
  ['gpg.ssh.program', ''],
  ['gpg.x509.program', ''],
  ['core.alternateRefsCommand', ''],
]
const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])
const STATUS_CONFIG_KEYS = /^(core\.(autocrlf|eol|filemode|ignorecase|symlinks|ignorestat|checkstat|trustctime|protecthfs|protectntfs|precomposeunicode|excludesfile|attributesfile|quotepath)|(?:diff|status)\.(renames|renamelimit))$/

export class GitWorkspaceError extends Error {
  constructor(message: string, readonly code = 'git_failed', options?: ErrorOptions) {
    super(message, options)
    this.name = 'GitWorkspaceError'
  }
}

function gitDeadline(timeoutMs: number): () => number {
  const deadline = Date.now() + timeoutMs
  return () => {
    const ms = deadline - Date.now()
    if (ms <= 0) throw new GitWorkspaceError('Git command timed out', 'timeout', { cause: Object.assign(new Error('git timed out'), { code: 'ETIMEDOUT' }) })
    return ms
  }
}

export interface GitContext { workspace: string; repoRoot: string; workspacePrefix: string }
export type GitChangeKind = 'conflict' | 'untracked' | 'added' | 'deleted' | 'renamed' | 'modified'
export interface GitFile {
  path: string; old_path: string | null; workspace_path: string; status: string; change_kind: GitChangeKind; diff_kind: 'staged' | 'unstaged' | 'branch'; staged: boolean; unstaged: boolean; untracked: boolean
  ignored: boolean; conflict: boolean; additions: number; deletions: number; binary: boolean
}
export interface GitTotals { changed: number; staged: number; unstaged: number; untracked: number; conflicts: number; additions: number; deletions: number }
export interface GitStatus {
  is_git: boolean; branch?: string; upstream?: string; ahead?: number; behind?: number; totals?: GitTotals; files?: GitFile[]; truncated?: boolean
  noise_filtering?: { filemode_only: number; crlf_only: number; active: boolean }
  /** Branch scope only (TAL-2646). */
  detached?: boolean; base_ref?: string | null
}
/** A branch-scope status compares HEAD with the first of these refs that exists (TAL-2646). */
const BRANCH_BASE_REFS = ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']

/** Files sorted by case-folded path, with their totals. */
function summarizeFiles(files: Iterable<GitFile>): { files: GitFile[]; totals: GitTotals } {
  const fileList = [...files].sort((a, b) => (a.path.toLowerCase() < b.path.toLowerCase() ? -1 : a.path.toLowerCase() > b.path.toLowerCase() ? 1 : 0))
  const totals: GitTotals = { changed: fileList.length, staged: 0, unstaged: 0, untracked: 0, conflicts: 0, additions: 0, deletions: 0 }
  for (const item of fileList) {
    totals.additions += item.additions
    totals.deletions += item.deletions
    if (item.staged) totals.staged += 1
    if (item.unstaged) totals.unstaged += 1
    if (item.untracked) totals.untracked += 1
    if (item.conflict) totals.conflicts += 1
  }
  return { files: fileList, totals }
}
/**
 * Python `git_info_for_workspace`: the branch badge for a status, null outside a repo. `indicator` is `changes` while there is
 * uncommitted work or upstream commits to pull (TAL-2499).
 */
export function gitBadge(status: GitStatus): { branch: string; dirty: number; modified: number; untracked: number; ahead: number; behind: number; indicator: 'none' | 'changes'; is_git: true } | null {
  if (!status.is_git) return null
  const totals = status.totals ?? { changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0 }
  const behind = status.behind ?? 0
  return {
    branch: status.branch ?? 'HEAD', dirty: totals.changed, modified: totals.staged + totals.unstaged, untracked: totals.untracked, ahead: status.ahead ?? 0, behind,
    indicator: totals.changed > 0 || behind > 0 ? 'changes' : 'none', is_git: true,
  }
}

/** The status column's code for one porcelain v2 entry: `??`, a two-letter conflict, or one `MADRCUT` letter. */
export function gitStatusCode(xy: string, untracked: boolean, renamed: boolean): string {
  if (untracked) return '??'
  if (CONFLICT_CODES.has(xy)) return xy
  if (renamed) return 'R'
  for (const ch of xy) if ('MADRCUT'.includes(ch)) return ch
  return xy.replace(/^\.+|\.+$/g, '') || 'M'
}

/** The file's change kind (TAL-2499): a conflict or untracked entry first, then its status code; any other tracked change is a modification. */
export function gitChangeKind(status: string, conflict: boolean): GitChangeKind {
  if (conflict) return 'conflict'
  if (status === '??') return 'untracked'
  return status === 'A' ? 'added' : status === 'D' ? 'deleted' : status === 'R' ? 'renamed' : 'modified'
}
export interface GitRef { name: string; sha: string; updated: number; updated_relative: string; author: string; subject: string; upstream: string; ahead: number; behind: number }
export interface GitBranches { is_git: true; current: string; detached: boolean; head: string; local: GitRef[]; remote: GitRef[]; upstream: string; ahead: number; behind: number }

export interface GitRunnerDeps {
  env: Record<string, string | undefined>
  /** Generates commit messages from a prompt (sidecar `aux.complete`). */
  now?: () => number
  /** How long a mutation waits for the repo's previous one before answering `operation_in_progress`. */
  mutationLockTimeoutMs?: number
  /** Whether a chat run is active in a workspace overlapping `path`; a working-tree mutation refuses to start then. */
  activeRunIn?: (path: string) => boolean
  /** The platform deciding which Git may run (TAL-2793); the server's own by default. */
  gitHost?: GitHost
}

interface RepoPrograms {
  filters: Set<string>
  hooks: Set<string>
}

interface RunOptions {
  timeoutMs?: number
  check?: boolean
  env?: Record<string, string>
  destructive?: boolean
  forceDestructiveHardening?: boolean
  disableFilterAttributes?: boolean
  neutralizeFilterPrograms?: boolean
  neutralizeRemoteHelpers?: boolean
  /** The repository's filter and configured-hook names already discovered for this read, shared across sibling commands. */
  repoPrograms?: RepoPrograms
  /** Trusted private config directory, also inherited by Git's own worktree-removal status subprocess. */
  commonDir?: string
}

/** Unlike GitContext's caller paths, these identify the administrative files behind a private status view. */
interface StatusRepositoryMetadata { gitDir: string; commonDir: string; privateDir: string; refStorage: string }

export interface GitResult { status: number; stdout: string; stderr: string }
export interface GitWorktreeStatus extends GitResult { hasGitlinks: boolean }

/** Porcelain v1 records retain their second NUL field for a rename/copy's source path. */
export function porcelainStatusEntries(output: string): string[][] {
  const fields = output.split('\0')
  const entries: string[][] = []
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i]
    if (!record) continue
    entries.push(/[RC]/.test(record.slice(0, 2)) ? [record, fields[++i] ?? ''] : [record])
  }
  return entries
}

export interface GitSpawn { status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }

/** The subcommand after Git's global options; `-c` and `-C` take their value as the next argument. */
function gitSubcommand(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (arg === '-c' || arg === '-C') i++
    else if (!arg.startsWith('-')) return arg
  }
  return undefined
}

/**
 * Run `git` without blocking the event loop, resolving like `spawnSync`: the exit status (null when a signal ended it),
 * plus the `error` that prevented a normal run (`ETIMEDOUT` when the timeout killed it, `ENOENT` when no usable Git is on
 * PATH). Without `env` the child inherits the server's environment.
 */
export async function spawnGit(cwd: string, argv: string[], timeoutMs: number, env?: Record<string, string>, host?: GitHost): Promise<GitSpawn> {
  const git = await usableGitAsync(env, cwd, host)
  if (!git) return { status: null, stdout: '', stderr: '', error: gitNotFound() }
  return await new Promise((done) => {
    execFile(git, argv, { cwd, ...(env ? { env } : {}), encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) done({ status: 0, stdout, stderr })
      else if (typeof error.code === 'number') done({ status: error.code, stdout, stderr })
      else if (error.code == null) done({ status: null, stdout, stderr, ...(error.killed ? { error: Object.assign(new Error('git timed out'), { code: 'ETIMEDOUT' }) } : {}) })
      else done({ status: null, stdout, stderr, error: error as NodeJS.ErrnoException })
    })
  })
}

type Stats = Map<string, [number, number, boolean]>

/**
 * The nearest directory at or above `path` holding a `.git` entry (a repository, linked worktree, or submodule root), the
 * root Git itself would discover, found synchronously so a caller can hold it before its first await.
 */
export function enclosingRepoRoot(path: string): string | null {
  let dir = resolvePathLikePython(path)
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** Whether two paths are the same directory or one contains the other. */
export function pathsOverlap(a: string, b: string): boolean {
  const x = resolvePathLikePython(a)
  const y = resolvePathLikePython(b)
  return x === y || isWithin(x, y) || isWithin(y, x)
}

function overlapsAny(held: Map<string, number>, path: string): boolean {
  for (const p of held.keys()) if (pathsOverlap(p, path)) return true
  return false
}

/** Wait for every promise to settle before rethrowing the first rejection in order, so no sibling Git child outlives a failed call. */
export async function settleAll<T extends readonly unknown[] | []>(values: T): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }> {
  const results = await Promise.allSettled(values)
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason
  }
  return results.map((result) => (result as PromiseFulfilledResult<unknown>).value) as { -readonly [P in keyof T]: Awaited<T[P]> }
}

/** Count `path` in `held` until `fn` settles; the count is taken before `fn` runs. */
async function holding<T>(held: Map<string, number>, path: string, fn: () => Promise<T>): Promise<T> {
  const key = resolvePathLikePython(path)
  held.set(key, (held.get(key) ?? 0) + 1)
  try {
    return await fn()
  } finally {
    const left = (held.get(key) ?? 1) - 1
    if (left) held.set(key, left)
    else held.delete(key)
  }
}

export function classifyGitError(message: string, args: string[] = []): string {
  const text = message.toLowerCase()
  const joined = args.join(' ').toLowerCase()
  if (text.includes('timed out')) return 'timeout'
  if (text.includes('not installed') || text.includes("no such file or directory: 'git'")) return 'missing_git'
  if (text.includes('not a git repository') || text.includes('can only be used inside a git repository')) return 'not_a_repo'
  if (text.includes('outside the workspace') || text.includes('outside the git repository')) return 'path_outside_workspace'
  if (text.includes('authentication failed') || text.includes('permission denied') || text.includes('could not read username')) return 'auth_failed'
  if (text.includes('no upstream') || text.includes('no configured push destination') || text.includes('has no upstream branch')) return 'no_upstream'
  if (text.includes('non-fast-forward') || text.includes('fetch first') || (text.includes('rejected') && joined.includes('push'))) return 'non_fast_forward'
  if (text.includes('conflict') || text.includes('unmerged') || (text.includes('merge') && text.includes('needs'))) return 'conflict'
  if (text.includes('working tree') && (text.includes('clean') || text.includes('dirty'))) return 'dirty_worktree'
  if (text.includes('local changes') || text.includes('would be overwritten by checkout')) return 'dirty_worktree'
  if (text.includes('invalid reference') || text.includes('not a valid') || text.includes('unknown revision')) return 'invalid_ref'
  if (text.includes('hook')) return 'hook_failed'
  return 'git_failed'
}

/** Unified diff of `[]` → `lines` (Python `difflib.unified_diff` for an empty left side). */
function unifiedDiffFromEmpty(lines: string[], toFile: string): string[] {
  if (!lines.length) return []
  // `difflib` writes `+1` for a single-line range and `+1,N` otherwise.
  return [`--- /dev/null`, `+++ ${toFile}`, `@@ -0,0 +${lines.length === 1 ? '1' : `1,${String(lines.length)}`} @@`, ...lines.map((l) => `+${l}`)]
}

/** Count the cut patch even when hunks are hidden, and sign only the text sent to the client. */
function diffFields(raw: string, { binary = false, tooLarge = Buffer.byteLength(raw, 'utf8') > DIFF_SIZE_LIMIT } = {}): Omit<GitDiff, 'path' | 'kind'> {
  const patch = tooLarge ? raw.slice(0, DIFF_SIZE_LIMIT) : raw
  const hunks = diffHunks(patch)
  const [additions, deletions] = hunkTotals(hunks)
  const diff = binary ? '' : patch
  const signature = createHash('sha256').update(diff, 'utf8').digest('hex')
  return { binary, too_large: tooLarge, additions, deletions, diff, signature, hunks: binary || tooLarge ? [] : hunks }
}

function splitLines(text: string): string[] {
  // Python `str.splitlines()`: no trailing empty element for a final newline.
  const lines = text.split(/\r\n|\r|\n/)
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** `splitLines(text).length` counted on the bytes: `\r\n`, `\r` and `\n` each end a line, and a final unterminated line counts. */
function lineCount(data: Buffer): number {
  let lines = 0
  for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10, at + 1)) lines++
  for (let at = data.indexOf(13); at >= 0; at = data.indexOf(13, at + 1)) if (data[at + 1] !== 10) lines++
  const last = data.at(-1)
  return last === undefined || last === 10 || last === 13 ? lines : lines + 1
}

export class GitRunner {
  private readonly locks = new Map<string, Promise<void>>()
  private readonly statusCache = new Map<string, { storedAt: number; repoRoot: string; fingerprint: string; payload: GitStatus }>()
  private readonly statusInFlight = new Map<string, Promise<GitStatus>>()
  private readonly generations = new Map<string, number>()
  /** Workspaces a working-tree mutation or worktree removal is changing; runs, terminals, and file writes stay out. */
  private readonly busy = new Map<string, number>()
  /** Workspaces an asynchronous writer (worktree creation) is changing; working-tree mutations stay out. */
  private readonly writing = new Map<string, number>()

  constructor(readonly deps: GitRunnerDeps) {}

  /**
   * Hold `path` busy until `fn` settles. The hold is taken before `fn` runs, so checks `fn` makes synchronously (no run
   * active) and admission's `workspaceBusy` refusal leave no gap for a chat run, terminal, or file write in between.
   */
  holdWorkspace<T>(path: string, fn: () => Promise<T>): Promise<T> {
    return holding(this.busy, path, fn)
  }

  /** Whether `path` overlaps a held workspace (the same directory, inside it, or containing it). */
  workspaceBusy(path: string): boolean {
    return overlapsAny(this.busy, path)
  }

  /**
   * A checkpoint diff or restore at `path` (TAL-913): refused while Git holds it or a run is active there, since the
   * Agent's per-turn checkpoint capture stages into the same store index, and held busy so no run starts meanwhile.
   */
  holdCheckpoint<T>(path: string, fn: () => Promise<T>): Promise<T> {
    if (this.workspaceBusy(path)) throw new GitWorkspaceError(WORKSPACE_BUSY_MESSAGE, 'operation_in_progress')
    if (this.deps.activeRunIn?.(path)) throw new GitWorkspaceError(ACTIVE_RUN_MESSAGE, 'active_stream')
    return this.holdWorkspace(path, fn)
  }

  /** Run an asynchronous workspace writer at `path`: refused while Git holds it, and Git mutations refuse meanwhile. */
  holdWrite<T>(path: string, fn: () => Promise<T>): Promise<T> {
    if (this.workspaceBusy(path)) throw new GitWorkspaceError(WORKSPACE_BUSY_MESSAGE, 'operation_in_progress')
    return holding(this.writing, path, fn)
  }

  /**
   * Worktree removal: serialized with Git mutations in the main checkout and in the worktree (the same per-repo locks),
   * and held busy so no run, terminal, or file write starts there. `fn`'s synchronous lock checks run inside the hold.
   */
  async removeWorktreeExclusive<T>(worktree: string, repoRoot: string | null, fn: () => Promise<T>): Promise<T> {
    const inWorktree = (): Promise<T> => this.withLock(worktree, () => this.holdWorkspace(worktree, fn))
    return repoRoot ? await this.withLock(repoRoot, inWorktree) : await inWorktree()
  }

  destructiveEnabled(): boolean {
    return truthy(this.deps.env[WORKSPACE_GIT_DESTRUCTIVE_ENV])
  }

  private cleanEnv(extra?: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(this.deps.env)) if (v !== undefined) env[k] = v
    Object.assign(env, extra ?? {})
    for (const key of GIT_ENV_SCRUB_KEYS) Reflect.deleteProperty(env, key)
    for (const key of Object.keys(env)) if (GIT_ENV_SCRUB_PREFIXES.some((p) => key.startsWith(p))) Reflect.deleteProperty(env, key)
    env.GIT_TERMINAL_PROMPT = '0'
    // Every pathspec here is a resolved file path; a glob reading would let `a\b.txt` also match `ab.txt`.
    env.GIT_LITERAL_PATHSPECS = '1'
    // Never trigger on-demand promisor fetches from untrusted partial-clone repositories.
    env.GIT_NO_LAZY_FETCH = '1'
    return env
  }

  private now(): number {
    return this.deps.now ? this.deps.now() * 1000 : Date.now()
  }

  // ── subprocess ───────────────────────────────────────────────────────────

  private static assertLegalConfigName(name: string, kind: string): void {
    if (name.includes('\n') || name.includes('\0') || name.includes('\uFFFD')) {
      throw new GitWorkspaceError(`Unsupported ${kind} name in repository Git configuration`, 'git_failed')
    }
  }

  private static isMissingPath(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return code === 'ENOENT' || code === 'ENOTDIR'
  }

  private static resolveIncludeTarget(configFile: string, value: string, home: string): string {
    if (!value || value.startsWith('%(') || (value.startsWith('~') && !value.startsWith('~/'))) {
      throw new GitWorkspaceError('Unsupported conditional include path in repository Git configuration', 'git_failed')
    }
    if (value.startsWith('~/')) return `${home}${value.slice(1)}`
    if (isAbsolute(value)) return value
    const slash = Math.max(configFile.lastIndexOf('/'), process.platform === 'win32' ? configFile.lastIndexOf('\\') : -1)
    return `${configFile.slice(0, slash + 1)}${value}`
  }

  private async spawnHardenedProbe(cwd: string, args: string[], env: Record<string, string>): Promise<GitSpawn> {
    return await spawnGit(cwd, [...GIT_HARDENED_ARGS, ...args], GIT_TIMEOUT_MS, { ...env, ...BYTE_LOCALE_ENV }, this.deps.gitHost)
  }

  /**
   * Names from the repository's own config (`local` and `worktree` scopes, includes resolved within them) matching
   * `pattern`, in one lookup: Git reads `config.worktree` only when `extensions.worktreeConfig` enables it.
   */
  private async namesLocalAndWorktree(cwd: string, env: Record<string, string>, pattern: string, nameRe: RegExp): Promise<Set<string>> {
    const result = await this.spawnHardenedProbe(cwd, ['config', '--includes', '--show-scope', '--name-only', '-z', '--get-regexp', pattern], env)
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      const message = (result.stderr || result.stdout || result.error?.message || 'Git command failed').trim()
      throw new GitWorkspaceError(message, classifyGitError(message, ['config']), { cause: result.error })
    }
    const names = new Set<string>()
    const fields = result.stdout.split('\0')
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const scope = fields[i] ?? ''
      const key = fields[i + 1] ?? ''
      if (scope !== 'local' && scope !== 'worktree') continue
      if (key.includes('\uFFFD')) throw new GitWorkspaceError('Repository Git configuration contains undecodable key names', 'git_failed')
      const m = nameRe.exec(key)
      if (m?.[1] !== undefined) names.add(m[1])
    }
    return names
  }

  private static collectProgramKey(key: string, filters: Set<string>, hooks: Set<string>): void {
    const filterMatch = FILTER_KEY_RE.exec(key)
    if (filterMatch?.[1] !== undefined) {
      GitRunner.assertLegalConfigName(filterMatch[1], 'filter')
      filters.add(filterMatch[1])
      return
    }
    const hookMatch = HOOK_KEY_RE.exec(key)
    if (hookMatch?.[1] !== undefined) {
      GitRunner.assertLegalConfigName(hookMatch[1], 'hook')
      hooks.add(hookMatch[1])
    }
  }

  private async inspectIncludeIfTarget(
    target: string,
    env: Record<string, string>,
    seenIncludes: Set<string>,
    filters: Set<string>,
    hooks: Set<string>,
  ): Promise<void> {
    let real: string
    let isFile: boolean
    try {
      real = await realpath(target)
      isFile = (await stat(real)).isFile()
    } catch (error) {
      if (GitRunner.isMissingPath(error)) return
      throw new GitWorkspaceError('Conditional include target could not be inspected', 'git_failed', { cause: error })
    }
    if (seenIncludes.has(real)) return
    if (!isFile || seenIncludes.size >= MAX_INCLUDE_TARGETS) {
      throw new GitWorkspaceError('Conditional include target cannot be inspected safely', 'git_failed')
    }
    seenIncludes.add(real)
    const result = await this.spawnHardenedProbe(dirname(real), ['config', '--file', real, '--name-only', '-z', '--get-regexp', INCLUDE_FILE_PROGRAM_PATTERN], env)
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      const message = (result.stderr || result.stdout || result.error?.message || 'Git command failed').trim()
      throw new GitWorkspaceError(message, classifyGitError(message, ['config']), { cause: result.error })
    }
    if (result.stdout.includes('\uFFFD')) throw new GitWorkspaceError('Conditional include contains undecodable key names', 'git_failed')
    for (const key of result.stdout.split('\0')) {
      if (!key) continue
      if (INCLUDE_KEY_RE.test(key)) throw new GitWorkspaceError('Nested includes inside conditional Git config are not supported', 'git_failed')
      GitRunner.collectProgramKey(key, filters, hooks)
    }
  }

  private async repoConfigPrograms(
    repo: string,
    env: Record<string, string>,
    seenIncludes: Set<string>,
    filters: Set<string>,
    hooks: Set<string>,
  ): Promise<void> {
    const result = await this.spawnHardenedProbe(repo, ['config', '--includes', '--show-scope', '--show-origin', '-z', '--get-regexp', REPO_PROGRAM_PATTERN], env)
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      const message = (result.stderr || result.stdout || result.error?.message || 'Git command failed').trim()
      throw new GitWorkspaceError(message, classifyGitError(message, ['config']), { cause: result.error })
    }
    const home = env.HOME || homedir()
    let topPromise: Promise<string> | undefined
    const toplevel = (): Promise<string> => (topPromise ??= this.spawnHardenedProbe(repo, ['rev-parse', '--show-toplevel'], env).then((res) => {
      if (res.error || res.status !== 0 || res.stdout.includes('\uFFFD')) {
        throw new GitWorkspaceError('Repository root could not be resolved for conditional include inspection', 'git_failed', { cause: res.error })
      }
      return res.stdout.replace(/\r?\n$/, '')
    }))
    const fields = result.stdout.split('\0')
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const scope = fields[i] ?? ''
      const origin = fields[i + 1] ?? ''
      const entry = fields[i + 2] ?? ''
      if (scope !== 'local' && scope !== 'worktree') continue
      const newline = entry.indexOf('\n')
      const key = newline < 0 ? entry : entry.slice(0, newline)
      if (key.includes('\uFFFD')) throw new GitWorkspaceError('Repository Git configuration contains undecodable key names', 'git_failed')
      if (!INCLUDE_IF_KEY_RE.test(key)) {
        GitRunner.collectProgramKey(key, filters, hooks)
        continue
      }
      if (!origin.startsWith('file:') || origin.includes('\uFFFD') || entry.includes('\uFFFD')) {
        throw new GitWorkspaceError('Unsupported conditional include origin in repository Git configuration', 'git_failed')
      }
      const originPath = origin.slice('file:'.length)
      const configFile = isAbsolute(originPath) ? originPath : `${await toplevel()}${sep}${originPath}`
      const target = GitRunner.resolveIncludeTarget(configFile, newline < 0 ? '' : entry.slice(newline + 1), home)
      await this.inspectIncludeIfTarget(target, env, seenIncludes, filters, hooks)
    }
  }

  private async initializedSubmodules(repo: string, env: Record<string, string>, counts: { repos: number; gitlinks: number }): Promise<string[]> {
    // `:/` is a top-of-repo magic pathspec, so override cleanEnv's GIT_LITERAL_PATHSPECS=1 for this fixed literal arg.
    const result = await this.spawnHardenedProbe(repo, ['ls-files', '--stage', '-z', ':/'], { ...env, GIT_LITERAL_PATHSPECS: '0' })
    if (result.error || result.status === null) {
      const message = (result.stderr || result.stdout || result.error?.message || 'Git command failed').trim()
      throw new GitWorkspaceError(message, classifyGitError(message, ['ls-files']), { cause: result.error })
    }
    if (result.status !== 0) return []
    const roots: string[] = []
    for (const entry of result.stdout.split('\0')) {
      if (!entry.startsWith('160000 ')) continue
      const tab = entry.indexOf('\t')
      if (tab < 0) continue
      const rel = entry.slice(tab + 1)
      if (rel.includes('\uFFFD')) throw new GitWorkspaceError('Repository index contains undecodable submodule paths', 'git_failed')
      counts.gitlinks += 1
      if (counts.gitlinks > MAX_GITLINKS) throw new GitWorkspaceError('Repository has too many submodules to inspect safely', 'git_failed')
      const subRoot = resolve(repo, rel)
      try {
        await lstat(join(subRoot, '.git'))
      } catch (error) {
        if (GitRunner.isMissingPath(error)) continue
        throw new GitWorkspaceError('Checked-out submodule could not be inspected safely', 'git_failed', { cause: error })
      }
      counts.repos += 1
      if (counts.repos > MAX_SUBMODULE_REPOS) throw new GitWorkspaceError('Repository has too many checked-out submodules to inspect safely', 'git_failed')
      roots.push(subRoot)
    }
    return roots
  }

  /**
   * Discover filter and git 2.54+ configured-hook names across `cwd` and all checked-out submodules,
   * including empty subsection names (`[filter ""]`, `[hook ""]`) and conditional includes.
   */
  private async discoverRepoPrograms(cwd: string, env: Record<string, string>): Promise<RepoPrograms> {
    const filters = new Set<string>()
    const hooks = new Set<string>()
    const visited = new Set<string>()
    const seenIncludes = new Set<string>()
    const counts = { repos: 1, gitlinks: 0 }
    const pending = [cwd]
    while (pending.length > 0) {
      const repo = pending.pop()!
      const key = await realpath(repo).catch(() => resolvePathLikePython(repo))
      if (visited.has(key)) continue
      visited.add(key)
      const [, submodules] = await settleAll([
        this.repoConfigPrograms(repo, env, seenIncludes, filters, hooks),
        this.initializedSubmodules(repo, env, counts),
      ])
      pending.push(...submodules)
    }
    if (filters.size * 4 + hooks.size > MAX_PINNED_KEYS) {
      throw new GitWorkspaceError('Repository defines too many Git filters or hooks to pin safely', 'git_failed')
    }
    return { filters, hooks }
  }

  private async filterNames(cwd: string, env: Record<string, string>): Promise<Set<string>> {
    return (await this.discoverRepoPrograms(cwd, env)).filters
  }

  private async mergeDriverNames(cwd: string, env: Record<string, string>): Promise<Set<string>> {
    return await this.namesLocalAndWorktree(cwd, env, String.raw`^merge\..*\.driver$`, /^merge\.(.*)\.driver$/)
  }

  private async remoteHelperNames(cwd: string, env: Record<string, string>): Promise<Set<string>> {
    return await this.namesLocalAndWorktree(cwd, env, String.raw`^remote\..*\.(uploadpack|receivepack)$`, /^remote\.(.*)\.(?:uploadpack|receivepack)$/)
  }

  private static legal(name: string): boolean {
    return !name.includes('\n') && !name.includes('\0') && !name.includes('\uFFFD')
  }

  async hasRepoLocalFilters(cwd: string): Promise<boolean> {
    return (await this.filterNames(cwd, this.cleanEnv())).size > 0
  }

  /** Hold the opened inode and reject devices/FIFOs before reading repository-controlled metadata. */
  private static async withStatusFile<T>(path: string, read: (file: FileHandle, size: number, mtimeNs: bigint) => Promise<T>): Promise<T | null> {
    let file: FileHandle
    try { file = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    try {
      const stat = await file.stat({ bigint: true })
      if (!stat.isFile()) throw new GitWorkspaceError('Git status metadata must be a regular file', 'git_failed')
      return await read(file, Number(stat.size), stat.mtimeNs)
    } finally { await file.close() }
  }

  /** A private metadata view never loads executable repository/global configuration, even if the originals change. */
  private async withStatusRepository<T>(cwd: string, remaining: () => number, read: (prefix: string[], env: Record<string, string>, ignores: Map<string, string>, metadata: StatusRepositoryMetadata) => Promise<T>): Promise<T> {
    const location = await this.run(cwd, ['rev-parse', '--absolute-git-dir', '--verify', 'HEAD'], { timeoutMs: remaining() })
    const output = location.stdout.replace(/\r?\n$/, '')
    const split = output.lastIndexOf('\n')
    const gitDir = location.status === 0 ? output.slice(0, split).replace(/\r$/, '') : output
    const head = location.status === 0 ? output.slice(split + 1) : 'ref: refs/heads/status-probe'
    if (!gitDir || (location.status !== 0 && location.status !== 128) || (location.status === 0 && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))) {
      const message = (location.stderr || 'Git repository metadata could not be read').trim()
      throw new GitWorkspaceError(message, classifyGitError(message, ['rev-parse']))
    }
    let common = gitDir
    const commonPath = await GitRunner.withStatusFile(join(gitDir, 'commondir'), async (file, size) => {
      if (size > DIFF_SIZE_LIMIT) throw new GitWorkspaceError('Git common directory path is too large', 'git_failed')
      const bytes = Buffer.alloc(DIFF_SIZE_LIMIT + 1)
      let offset = 0
      while (offset < bytes.length) {
        remaining()
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset > DIFF_SIZE_LIMIT) throw new GitWorkspaceError('Git common directory path is too large', 'git_failed')
      return bytes.subarray(0, offset).toString('utf8')
    })
    if (commonPath !== null) common = resolve(gitDir, commonPath.replace(/\r?\n$/, ''))
    const config = await this.run(cwd, ['-c', `include.path=${join(cwd, '.gitmodules')}`, 'config', '--includes', '--null', '--list', '--show-scope'], { check: true, timeoutMs: remaining() })
    const values = new Map<string, string>()
    const modules = new Map<string, string>()
    const entries = config.stdout.split('\0')
    for (let i = 0; i + 1 < entries.length; i += 2) {
      const scope = entries[i]
      const entry = entries[i + 1] ?? ''
      const split = entry.indexOf('\n')
      if (split < 0) continue
      const key = entry.slice(0, split)
      if (scope === 'command') {
        if (/^submodule\..+\.(path|ignore)$/.test(key)) modules.set(key, entry.slice(split + 1))
      } else values.set(key, entry.slice(split + 1))
    }
    const ignores = new Map<string, string>()
    for (const [key, path] of modules) {
      if (!key.endsWith('.path')) continue
      const ignore = values.get(`${key.slice(0, -5)}.ignore`) ?? modules.get(`${key.slice(0, -5)}.ignore`) ?? values.get('diff.ignoresubmodules') ?? 'none'
      if (!['none', 'untracked', 'dirty', 'all'].includes(ignore)) throw new GitWorkspaceError('Invalid submodule ignore setting', 'git_failed')
      ignores.set(path, ignore)
    }
    const root = await mkdtemp(join(tmpdir(), 'talaria-git-status-'))
    try {
      const objectFormat = values.get('extensions.objectformat') ?? 'sha1'
      if (!['sha1', 'sha256'].includes(objectFormat)) throw new GitWorkspaceError('Unsupported Git repository format', 'git_failed')
      await mkdir(join(root, 'info'))
      await mkdir(join(root, 'refs'))
      await writeFile(join(root, 'config'), `[core]\nrepositoryFormatVersion = ${objectFormat === 'sha256' ? '1' : '0'}\nbare = false\n${objectFormat === 'sha256' ? '[extensions]\nobjectFormat = sha256\n' : ''}`)
      await writeFile(join(root, 'HEAD'), `${head}\n`)
      const copy = async (directory: string, file: string): Promise<void> => {
        await GitRunner.withStatusFile(join(directory, file), async (source, _size, mtimeNs) => {
          const target = await open(join(root, file), 'wx', 0o600)
          try {
            const chunk = Buffer.allocUnsafe(64 * 1024)
            for (;;) {
              remaining()
              const { bytesRead } = await source.read(chunk, 0, chunk.length, null)
              if (!bytesRead) break
              await target.writeFile(chunk.subarray(0, bytesRead))
            }
            if (file === 'index' || file.startsWith('sharedindex.')) {
              // A newer index timestamp would suppress Git's racy-stat content check; round conservatively earlier.
              let margin = 1
              do {
                remaining()
                const stamp = new Date(Number(mtimeNs / 1_000_000n) - margin)
                await target.utimes(stamp, stamp)
                margin *= 2
              } while ((await target.stat({ bigint: true })).mtimeNs > mtimeNs)
            }
          } finally { await target.close() }
        })
      }
      for (const file of ['index', ...(await readdir(gitDir)).filter((name) => /^sharedindex\.[a-f0-9]+$/.test(name))]) {
        await copy(gitDir, file)
      }
      for (const file of ['packed-refs', 'shallow', 'info/attributes', 'info/exclude', 'info/sparse-checkout']) {
        await copy(common, file)
      }
      await symlink(join(common, 'objects'), join(root, 'objects'), process.platform === 'win32' ? 'junction' : 'dir')
      const originalEnv = this.cleanEnv()
      const home = originalEnv.HOME || homedir()
      const xdg = originalEnv.XDG_CONFIG_HOME || join(home, '.config')
      if (!values.has('core.attributesfile')) values.set('core.attributesfile', join(xdg, 'git', 'attributes'))
      if (!values.has('core.excludesfile')) values.set('core.excludesfile', join(xdg, 'git', 'ignore'))
      const prefix = [`--git-dir=${root}`, `--work-tree=${cwd}`]
      for (const [key, raw] of values) {
        if (!STATUS_CONFIG_KEYS.test(key)) continue
        const value = key === 'core.attributesfile' || key === 'core.excludesfile' ? resolve(cwd, expandHome(raw, home)) : raw
        prefix.push('-c', `${key}=${value}`)
      }
      return await read(prefix, { HOME: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_INDEX_FILE: join(root, 'index'), GIT_OBJECT_DIRECTORY: join(root, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: '' }, ignores, { gitDir, commonDir: common, privateDir: root, refStorage: values.get('extensions.refstorage') ?? 'files' })
    } finally { await rm(root, { recursive: true, force: true }) }
  }

  /** Worktree lifecycle probes need only porcelain v1; child worktrees are inspected through the same private view. */
  async worktreeStatus(cwd: string, timeoutMs = GIT_TIMEOUT_MS): Promise<GitWorktreeStatus> {
    const remaining = gitDeadline(timeoutMs)
    const visited = new Set<string>()
    const inspect = async (path: string): Promise<GitWorktreeStatus & { trackedDirty: boolean; untrackedDirty: boolean }> => {
      visited.add(resolvePathLikePython(path))
      return this.withStatusRepository(path, remaining, async (prefix, env, ignores) => {
        const run = async (args: string[]): Promise<GitResult> => await this.run(path, [...prefix, ...args], { check: true, timeoutMs: remaining(), env })
        // Gitlinks are looked up only at the `.gitmodules` paths (literal pathspecs) instead of listing the whole index;
        // a path Git refuses as a pathspec (outside the repository) falls back to the full listing.
        const modules = [...ignores.keys()]
        const listing = ['ls-files', '--stage', '-z']
        const [result, index] = await settleAll([
          // Commit differences remain visible; Git must not run a child status against live submodule configuration.
          run(['status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=dirty']),
          modules.length ? run([...listing, '--', ...modules]).catch(() => run(listing)) : null,
        ])
        const gitlinks = index ? index.stdout.split('\0').filter((entry) => entry.startsWith('160000 ')) : []
        const records = porcelainStatusEntries(result.stdout)
        for (let i = records.length - 1; i >= 0; i--) {
          const record = records[i]?.[0] ?? ''
          if (ignores.get(record.slice(3)) !== 'all' || record.startsWith('??')) continue
          if (record.startsWith(' ')) records.splice(i, 1)
          else { const fields = records[i]; if (fields) fields[0] = `${record[0]} ${record.slice(2)}` }
        }
        result.stdout = records.length ? `${records.flat().join('\0')}\0` : ''
        let trackedDirty = records.some(([record]) => !record?.startsWith('??'))
        let untrackedDirty = records.some(([record]) => record?.startsWith('??'))
        for (const entry of gitlinks) {
          const match = /^160000 [a-f0-9]+ [0-3]\t(.+)$/s.exec(entry)
          if (!match?.[1]) continue
          const ignore = ignores.get(match[1]) ?? 'none'
          if (ignore === 'all' || ignore === 'dirty') continue
          const child = safeResolveWs(path, match[1])
          if (visited.has(child) || !existsSync(join(child, '.git'))) continue
          const childStatus = await inspect(child)
          const untracked = ignore !== 'untracked' && childStatus.untrackedDirty
          if (childStatus.trackedDirty || untracked) result.stdout += ` M ${match[1]}\0`
          trackedDirty ||= childStatus.trackedDirty
          untrackedDirty ||= untracked
        }
        return { ...result, hasGitlinks: gitlinks.length > 0, trackedDirty, untrackedDirty }
      })
    }
    const { status, stdout, stderr, hasGitlinks } = await inspect(cwd)
    return { status, stdout, stderr, hasGitlinks }
  }

  /** Keep Git's own final clean check, but make its inherited configuration private and non-executable. */
  async removeWorktree(repoRoot: string, worktree: string, timeoutMs = GIT_TIMEOUT_MS): Promise<GitResult> {
    const remaining = gitDeadline(timeoutMs)
    const target = resolvePathLikePython(worktree)
    const listed = await this.run(repoRoot, ['worktree', 'list', '--porcelain', '-z'], { check: true, timeoutMs: remaining() })
    const paths = listed.stdout.split('\0').filter((field) => field.startsWith('worktree ')).map((field) => resolvePathLikePython(field.slice(9)))
    if (paths[0] === target || !paths.slice(1).includes(target)) throw new GitWorkspaceError('Not a registered linked worktree', 'git_failed')
    const callerCommon = (await this.run(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { check: true, timeoutMs: remaining() })).stdout.replace(/\r?\n$/, '')
    const gitDir = (await this.run(target, ['rev-parse', '--absolute-git-dir'], { check: true, timeoutMs: remaining() })).stdout.replace(/\r?\n$/, '')
    const registryRoot = join(callerCommon, 'worktrees')
    if (dirname(resolvePathLikePython(gitDir)) !== resolvePathLikePython(registryRoot)) throw new GitWorkspaceError('Worktree Git directory does not belong to the repository', 'git_failed')
    const lockPath = join(gitDir, 'index.lock')
    let lock: number
    try { lock = openSync(lockPath, 'wx', 0o600) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new GitWorkspaceError('The worktree index is locked by another Git operation', 'operation_in_progress')
      throw error
    }
    let identity: ReturnType<typeof fstatSync> | undefined
    try {
      identity = fstatSync(lock)
      return await this.withStatusRepository(target, remaining, async (prefix, env, _ignores, metadata) => {
        if (metadata.gitDir !== gitDir || resolvePathLikePython(metadata.commonDir) !== resolvePathLikePython(callerCommon)) throw new GitWorkspaceError('Worktree metadata changed during removal', 'operation_in_progress')
        const entries = await this.run(worktree, [...prefix, 'ls-files', '--stage', '-z'], { check: true, timeoutMs: remaining(), env })
        // An uninitialized gitlink could become populated between Git's submodule guard and its internal status.
        if (entries.stdout.split('\0').some((entry) => entry.startsWith('160000 '))) return { status: 128, stdout: '', stderr: 'Worktrees containing submodules require force=true to remove' }
        const linkType = process.platform === 'win32' ? 'junction' : 'dir'
        rmdirSync(join(metadata.privateDir, 'refs'))
        if (existsSync(join(metadata.commonDir, 'refs'))) symlinkSync(join(metadata.commonDir, 'refs'), join(metadata.privateDir, 'refs'), linkType)
        else mkdirSync(join(metadata.privateDir, 'refs'))
        if (metadata.refStorage === 'reftable') {
          writeFileSync(join(metadata.privateDir, 'config'), '\n[core]\nrepositoryFormatVersion = 1\n[extensions]\nrefStorage = reftable\n', { flag: 'a' })
          symlinkSync(join(metadata.commonDir, 'reftable'), join(metadata.privateDir, 'reftable'), linkType)
        } else if (metadata.refStorage !== 'files') throw new GitWorkspaceError('Unsupported Git reference format', 'git_failed')
        const registry = join(metadata.privateDir, 'worktrees')
        mkdirSync(registry)
        symlinkSync(gitDir, join(registry, 'target'), linkType)
        return this.run(repoRoot, [...prefix, 'worktree', 'remove', worktree], { timeoutMs: remaining(), env, commonDir: metadata.privateDir })
      })
    } finally {
      try {
        const current = lstatSync(lockPath)
        if (current.dev === identity?.dev && current.ino === identity.ino) unlinkSync(lockPath)
      } catch { /* Git may already have removed its administrative directory */ }
      finally { closeSync(lock) }
    }
  }

  async run(ctxOrCwd: GitContext | string, args: string[], opts: RunOptions = {}): Promise<GitResult> {
    const cwd = typeof ctxOrCwd === 'string' ? ctxOrCwd : ctxOrCwd.repoRoot
    const runEnv = this.cleanEnv(opts.env)
    if (opts.commonDir) runEnv.GIT_COMMON_DIR = opts.commonDir
    let argv = [...args]
    const subcommand = gitSubcommand(argv)
    // Read-only status/diff must not refresh .git/index (or a submodule's index via child status) behind a concurrent writer's back.
    if (subcommand === 'status' || subcommand === 'diff') runEnv.GIT_OPTIONAL_LOCKS = '0'
    const effectiveDestructive = Boolean(opts.destructive) && this.destructiveEnabled()
    const hardenedDestructive = effectiveDestructive || Boolean(opts.forceDestructiveHardening)
    const hasPrivateGitDir = argv.some((arg) => arg.startsWith('--git-dir='))
    const neutralizePrograms =
      opts.disableFilterAttributes ||
      opts.neutralizeFilterPrograms ||
      hardenedDestructive ||
      (!hasPrivateGitDir && (subcommand === 'status' || subcommand === 'diff'))
    let attributesFile: string | null = null
    const extraConfigs: [string, string][] = []
    try {
      if (opts.disableFilterAttributes) {
        attributesFile = join(mkdtempSync(join(tmpdir(), 'hermes-webui-git-attrs-')), 'attributes')
        writeFileSync(attributesFile, '')
      }
      if (neutralizePrograms) {
        const programs = opts.repoPrograms ?? await this.discoverRepoPrograms(cwd, runEnv)
        for (const name of [...programs.filters].sort()) {
          GitRunner.assertLegalConfigName(name, 'filter')
          extraConfigs.push([`filter.${name}.clean`, ''], [`filter.${name}.smudge`, ''], [`filter.${name}.process`, ''], [`filter.${name}.required`, 'false'])
        }
        for (const name of [...programs.hooks].sort()) {
          GitRunner.assertLegalConfigName(name, 'hook')
          extraConfigs.push([`hook.${name}.enabled`, 'false'])
        }
      }
      if (effectiveDestructive) {
        for (const name of [...await this.mergeDriverNames(cwd, runEnv)].sort()) {
          if (!GitRunner.legal(name)) continue
          extraConfigs.push([`merge.${name}.driver`, 'git merge-file "%A" "%O" "%B"'])
        }
      }
      if (effectiveDestructive || opts.neutralizeRemoteHelpers) {
        const names = [...await this.remoteHelperNames(cwd, runEnv)].sort()
        for (const name of names) {
          if (!GitRunner.legal(name)) continue
          extraConfigs.push([`remote.${name}.uploadpack`, 'git-upload-pack'], [`remote.${name}.receivepack`, 'git-receive-pack'])
        }
        if (names.length && argv.length) {
          const command = argv[0]
          if (command === 'fetch' || command === 'pull') argv = [command, '--upload-pack=git-upload-pack', ...argv.slice(1)]
          else if (command === 'push') argv = [command, '--receive-pack=git-receive-pack', ...argv.slice(1)]
        }
      }
      if (extraConfigs.length) {
        runEnv.GIT_CONFIG_COUNT = String(extraConfigs.length)
        extraConfigs.forEach(([key, value], i) => {
          runEnv[`GIT_CONFIG_KEY_${i}`] = key
          runEnv[`GIT_CONFIG_VALUE_${i}`] = value
        })
      }
      const full: string[] = [...GIT_HARDENED_ARGS]
      // `git diff` refreshes stat-dirty index entries regardless of GIT_OPTIONAL_LOCKS; reads must not write the index.
      if (subcommand === 'diff') full.push('-c', 'diff.autoRefreshIndex=false')
      if (hardenedDestructive) {
        for (const [key, value] of GIT_DESTRUCTIVE_HARDENED_CONFIG) full.push('-c', `${key}=${value}`)
      }
      if (attributesFile) full.push('-c', `core.attributesFile=${attributesFile}`)
      full.push(...argv)
      const result = await spawnGit(cwd, full, opts.timeoutMs ?? GIT_TIMEOUT_MS, runEnv, this.deps.gitHost)
      if (result.error) {
        const err = result.error
        if (err.code === 'ETIMEDOUT') throw new GitWorkspaceError('Git command timed out', 'timeout', { cause: err })
        if (err.code === 'ENOENT') throw new GitWorkspaceError('Git is not installed or not available on PATH', 'missing_git', { cause: err })
        throw new GitWorkspaceError(err.message, classifyGitError(err.message, args), { cause: err })
      }
      const out: GitResult = { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
      if (opts.check && out.status !== 0) {
        const message = (out.stderr || out.stdout || 'Git command failed').trim()
        throw new GitWorkspaceError(message, classifyGitError(message, args))
      }
      return out
    } finally {
      if (attributesFile) rmSync(dirname(attributesFile), { recursive: true, force: true })
    }
  }

  // ── context and paths ────────────────────────────────────────────────────

  async resolveContext(workspace: string): Promise<GitContext | null> {
    const ws = resolvePathLikePython(workspace)
    // Python ran `git rev-parse` with `cwd=<workspace>`; a vanished directory raised `FileNotFoundError`, which `_run_git`
    // reported as `missing_git` — every route answered 400 rather than "not a repo".
    if (!existsSync(ws)) throw new GitWorkspaceError('Git is not installed or not available on PATH', 'missing_git')
    let result: GitResult
    try {
      result = await this.run(ws, ['rev-parse', '--show-toplevel'])
    } catch (error) {
      if (error instanceof GitWorkspaceError && (error.code === 'missing_git' || error.code === 'timeout')) throw error
      return null
    }
    if (result.status !== 0) return null
    const repoRoot = resolvePathLikePython(result.stdout.trim())
    if (ws !== repoRoot && !isWithin(ws, repoRoot)) return null
    const prefix = ws === repoRoot ? '' : relative(repoRoot, ws).split(sep).join('/')
    return { workspace: ws, repoRoot, workspacePrefix: prefix }
  }

  private static workspacePathspec(ctx: GitContext): string {
    return ctx.workspacePrefix || '.'
  }

  private static repoRel(ctx: GitContext, workspaceRel: string): string {
    let target: string
    try {
      target = safeResolveWs(ctx.workspace, workspaceRel || '.')
    } catch (error) {
      throw new GitWorkspaceError((error as Error).message, 'path_outside_workspace')
    }
    if (target !== ctx.repoRoot && !isWithin(target, ctx.repoRoot)) throw new GitWorkspaceError('Path is outside the Git repository', 'path_outside_workspace')
    if (ctx.workspacePrefix && target !== ctx.workspace && !isWithin(target, ctx.workspace)) throw new GitWorkspaceError('Path is outside the workspace', 'path_outside_workspace')
    const rel = relative(ctx.repoRoot, target).split(sep).join('/')
    return rel || '.'
  }

  /** Git and `repoRel` both separate with `/`; a backslash is a literal POSIX filename character, never a separator. */
  private static workspaceRel(ctx: GitContext, repoRel: string): string | null {
    if (!ctx.workspacePrefix) return repoRel
    const prefix = `${ctx.workspacePrefix.replace(/\/+$/, '')}/`
    if (repoRel === ctx.workspacePrefix) return '.'
    if (repoRel.startsWith(prefix)) return repoRel.slice(prefix.length)
    return null
  }

  // ── mutation lock ────────────────────────────────────────────────────────

  /**
   * The per-repo mutation lock. `holdRepo` (working-tree mutations) also holds the whole repository busy and, in the same
   * tick, refuses when a run or an asynchronous writer is already active anywhere in it.
   */
  private async withMutationLock<T>(ctx: GitContext, fn: () => Promise<T>, { holdRepo = true } = {}): Promise<T> {
    try {
      return await this.withLock(ctx.repoRoot, () => (holdRepo ? this.holdWorkspace(ctx.repoRoot, () => { this.assertRepoFree(ctx.repoRoot); return fn() }) : fn()))
    } finally {
      this.invalidateStatusCache(ctx.repoRoot)
    }
  }

  private assertRepoFree(repoRoot: string): void {
    if (this.deps.activeRunIn?.(repoRoot)) throw new GitWorkspaceError(ACTIVE_RUN_MESSAGE, 'active_stream')
    if (overlapsAny(this.writing, repoRoot)) throw new GitWorkspaceError(WORKSPACE_WRITE_BUSY_MESSAGE, 'operation_in_progress')
  }

  private async withLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const key = resolvePathLikePython(path)
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((r) => { release = r })
    const chained = previous.then(() => current)
    this.locks.set(key, chained)
    // Drop the entry once this link settles and nothing queued behind it, whether it ran or timed out waiting.
    void chained.then(() => { if (this.locks.get(key) === chained) this.locks.delete(key) })
    let timer: NodeJS.Timeout | undefined
    const acquired = await Promise.race([previous.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => { r(false) }, this.deps.mutationLockTimeoutMs ?? GIT_REMOTE_TIMEOUT_MS) })])
    clearTimeout(timer)
    if (!acquired) {
      release()
      throw new GitWorkspaceError('Another Git operation is still running', 'operation_in_progress')
    }
    try {
      return await fn()
    } finally {
      release()
    }
  }

  // ── status cache ─────────────────────────────────────────────────────────

  private static resolveGitDir(repoRoot: string): string {
    const dotGit = join(repoRoot, '.git')
    try {
      if (statSync(dotGit).isFile()) {
        const text = readFileSync(dotGit, 'utf8').trim()
        if (text.startsWith('gitdir:')) {
          const target = text.slice('gitdir:'.length).trim()
          return resolve(repoRoot, target)
        }
      }
    } catch { /* fall through */ }
    return dotGit
  }

  private statusFingerprint(repoRoot: string): string {
    const gitDir = GitRunner.resolveGitDir(repoRoot)
    const parts: string[] = [String(this.destructiveEnabled())]
    for (const name of ['index', 'HEAD']) {
      try {
        const st = statSync(join(gitDir, name), { bigint: true })
        parts.push(`${st.mtimeNs}:${st.size}:${st.ino}`)
      } catch {
        parts.push('null')
      }
    }
    return parts.join('|')
  }

  private cachedStatus(workspace: string): GitStatus | null {
    const entry = this.statusCache.get(workspace)
    if (!entry) return null
    if (this.now() - entry.storedAt >= STATUS_CACHE_TTL_MS || this.statusFingerprint(entry.repoRoot) !== entry.fingerprint) {
      this.statusCache.delete(workspace)
      return null
    }
    return structuredClone(entry.payload)
  }

  private storeStatus(ctx: GitContext, generation: number, fingerprint: string, payload: GitStatus): void {
    if ((this.generations.get(ctx.repoRoot) ?? 0) !== generation) return
    if (!this.statusCache.has(ctx.workspace) && this.statusCache.size >= STATUS_CACHE_LIMIT) {
      const oldest = this.statusCache.keys().next()
      if (!oldest.done) this.statusCache.delete(oldest.value)
    }
    this.statusCache.set(ctx.workspace, { storedAt: this.now(), repoRoot: ctx.repoRoot, fingerprint, payload: structuredClone(payload) })
  }

  invalidateStatusCache(repoRoot: string): void {
    this.generations.set(repoRoot, (this.generations.get(repoRoot) ?? 0) + 1)
    for (const [key, entry] of this.statusCache) if (entry.repoRoot === repoRoot) this.statusCache.delete(key)
    // A read that started before the change keeps its callers, but no later poll joins it.
    for (const key of this.statusInFlight.keys()) if (isWithin(key, repoRoot)) this.statusInFlight.delete(key)
  }

  // ── status ───────────────────────────────────────────────────────────────

  private parseNumstat(text: string, ctx: GitContext): Stats {
    const stats: Stats = new Map()
    const tokens = text.split('\0')
    let i = 0
    while (i < tokens.length) {
      const record = tokens[i] ?? ''
      i += 1
      if (!record) continue
      const first = record.indexOf('\t')
      const second = first >= 0 ? record.indexOf('\t', first + 1) : -1
      if (first < 0 || second < 0) continue
      const rawAdd = record.slice(0, first)
      const rawDel = record.slice(first + 1, second)
      let rawPath = record.slice(second + 1)
      if (!rawPath) {
        if (i + 1 >= tokens.length) break
        rawPath = tokens[i + 1] ?? ''
        i += 2
      }
      const binary = rawAdd === '-' || rawDel === '-'
      const additions = binary ? 0 : Number.parseInt(rawAdd || '0', 10) || 0
      const deletions = binary ? 0 : Number.parseInt(rawDel || '0', 10) || 0
      const workspacePath = GitRunner.workspaceRel(ctx, rawPath)
      if (workspacePath === null) continue
      stats.set(workspacePath, [additions, deletions, binary])
    }
    return stats
  }

  private async collectNumstat(ctx: GitContext, cached: boolean, read: RunOptions): Promise<Stats | null> {
    const args = ['diff', '--numstat', '-z', '--no-textconv', '--ignore-cr-at-eol']
    if (cached) args.push('--cached')
    args.push('--', GitRunner.workspacePathspec(ctx))
    const result = await this.run(ctx, args, read)
    if (result.status !== 0) return null
    return this.parseNumstat(result.stdout, ctx)
  }

  /**
   * An untracked file's bytes through the anchored walk, off the event loop, or null when unreadable. Python read an
   * untracked symlink through its target; that is kept for links that stay inside the workspace, so a link pointing
   * outside can never pull foreign bytes into a diff.
   */
  private static async readUntracked(workspace: string, rel: string): Promise<Buffer | 'too_large' | null> {
    try {
      return await readFileUpToAsync(workspace, rel, DIFF_SIZE_LIMIT)
    } catch (error) {
      return error instanceof FileTooLargeError ? 'too_large' : null
    }
  }

  /** An untracked file's added lines, counted on its bytes; nothing for an unreadable or too-large file. */
  private static async countUntrackedFile(workspace: string, rel: string): Promise<Pick<GitFile, 'additions' | 'deletions' | 'binary'>> {
    const data = await GitRunner.readUntracked(workspace, rel)
    if (!(data instanceof Buffer)) return { additions: 0, deletions: 0, binary: false }
    if (isBinary(data)) return { additions: 0, deletions: 0, binary: true }
    return { additions: lineCount(data), deletions: 0, binary: false }
  }

  /**
   * A workspace's Git status. Polled reads (`useCache`) take a fresh cached payload, else share the read already running
   * for the workspace; a mutation's own read always runs after it.
   */
  async status(workspace: string, opts: { useCache?: boolean } = {}): Promise<GitStatus> {
    const resolved = resolvePathLikePython(workspace)
    if (!opts.useCache) return await this.readStatus(resolved)
    const cached = this.cachedStatus(resolved)
    if (cached) return cached
    let pending = this.statusInFlight.get(resolved)
    if (!pending) {
      const read = this.readStatus(resolved).finally(() => { if (this.statusInFlight.get(resolved) === read) this.statusInFlight.delete(resolved) })
      this.statusInFlight.set(resolved, read)
      pending = read
    }
    return structuredClone(await pending)
  }

  private async readStatus(resolved: string): Promise<GitStatus> {
    const ctx = await this.resolveContext(resolved)
    if (!ctx) return { is_git: false }
    const generation = this.generations.get(ctx.repoRoot) ?? 0
    // One program lookup serves the three reads, which run together: none takes the index lock (GIT_OPTIONAL_LOCKS=0 for
    // status, diff.autoRefreshIndex=false for diff).
    const read: RunOptions = { disableFilterAttributes: this.destructiveEnabled(), neutralizeFilterPrograms: true, repoPrograms: await this.discoverRepoPrograms(ctx.repoRoot, this.cleanEnv()) }
    const [result, stagedStats, unstagedStats] = await settleAll([
      this.run(ctx, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--', GitRunner.workspacePathspec(ctx)], { ...read, check: true }),
      this.collectNumstat(ctx, true, read),
      this.collectNumstat(ctx, false, read),
    ])
    const statSources: Stats[] = [stagedStats ?? new Map<string, [number, number, boolean]>(), unstagedStats ?? new Map<string, [number, number, boolean]>()]
    let branch = ''
    let upstream = ''
    let ahead = 0
    let behind = 0
    const files = new Map<string, GitFile>()
    const untrackedFiles: GitFile[] = []
    const noise = { filemode_only: 0, crlf_only: 0 }
    const tokens = result.stdout.split('\0')
    let i = 0
    let truncated = false
    while (i < tokens.length) {
      const rec = tokens[i] ?? ''
      i += 1
      if (!rec) continue
      if (rec.startsWith('# ')) {
        const parts = rec.split(' ')
        const key = parts[1]
        const value = parts.slice(2).join(' ')
        if (key === 'branch.head') branch = value === '(detached)' ? '' : value
        else if (key === 'branch.upstream') upstream = value
        else if (key === 'branch.ab') {
          for (const bit of value.split(/\s+/)) {
            if (bit.startsWith('+') && /^\d+$/.test(bit.slice(1))) ahead = Number.parseInt(bit.slice(1), 10)
            else if (bit.startsWith('-') && /^\d+$/.test(bit.slice(1))) behind = Number.parseInt(bit.slice(1), 10)
          }
        }
        continue
      }
      let oldPath: string | null = null
      let renamed = false
      let modeHead = ''
      let modeIndex = ''
      let modeWorktree = ''
      let xy: string
      let repoPath: string
      let untracked: boolean
      if (rec.startsWith('? ')) {
        xy = '??'
        repoPath = rec.slice(2)
        untracked = true
      } else if (rec.startsWith('1 ')) {
        const parts = rec.split(' ')
        if (parts.length < 9) continue
        xy = parts[1] ?? ''
        modeHead = parts[3] ?? ''
        modeIndex = parts[4] ?? ''
        modeWorktree = parts[5] ?? ''
        repoPath = parts.slice(8).join(' ')
        untracked = false
      } else if (rec.startsWith('2 ')) {
        const parts = rec.split(' ')
        if (parts.length < 10) continue
        xy = parts[1] ?? ''
        modeHead = parts[3] ?? ''
        modeIndex = parts[4] ?? ''
        modeWorktree = parts[5] ?? ''
        repoPath = parts.slice(9).join(' ')
        if (i < tokens.length) {
          oldPath = tokens[i] ?? null
          i += 1
        }
        renamed = true
        untracked = false
      } else if (rec.startsWith('u ')) {
        const parts = rec.split(' ')
        if (parts.length < 11) continue
        xy = parts[1] ?? ''
        repoPath = parts.slice(10).join(' ')
        untracked = false
      } else continue

      const workspacePath = GitRunner.workspaceRel(ctx, repoPath)
      if (workspacePath === null) continue
      const oldWorkspacePath = oldPath ? GitRunner.workspaceRel(ctx, oldPath) : null
      const x = xy[0] ?? '.'
      const y = xy[1] ?? '.'
      const conflict = CONFLICT_CODES.has(xy) || rec.startsWith('u ')
      let additions = 0
      let deletions = 0
      let binary = false
      for (const source of statSources) {
        const entry = source.get(workspacePath)
        if (entry) {
          additions += entry[0]
          deletions += entry[1]
          binary = binary || entry[2]
        }
      }
      let staged = x !== '.' && x !== '?' && !untracked
      let unstaged = y !== '.' && y !== ' ' && !untracked
      if (staged && stagedStats && !renamed) {
        staged = stagedStats.has(workspacePath) || (oldWorkspacePath !== null && stagedStats.has(oldWorkspacePath))
        if (!staged) noise.crlf_only += 1
      }
      if (unstaged && unstagedStats && !renamed) {
        unstaged = unstagedStats.has(workspacePath) || (oldWorkspacePath !== null && unstagedStats.has(oldWorkspacePath))
        if (!unstaged) noise.crlf_only += 1
      }
      if (!(staged || unstaged || untracked || conflict || renamed)) continue
      if (!(untracked || conflict || renamed || binary) && additions === 0 && deletions === 0) {
        const modeOnly = (staged && modeHead !== modeIndex) || (unstaged && modeIndex !== modeWorktree)
        noise[modeOnly ? 'filemode_only' : 'crlf_only'] += 1
        continue
      }
      const status = gitStatusCode(xy, untracked, renamed)
      const file: GitFile = {
        path: workspacePath, old_path: oldWorkspacePath, workspace_path: workspacePath, status, change_kind: gitChangeKind(status, conflict),
        diff_kind: staged && !unstaged && !conflict ? 'staged' : 'unstaged',
        staged, unstaged, untracked, ignored: false, conflict, additions, deletions, binary,
      }
      files.set(workspacePath, file)
      if (untracked) untrackedFiles.push(file)
      if (files.size >= STATUS_FILE_LIMIT) {
        truncated = true
        break
      }
    }
    // A few reads at a time keep the event loop free without holding hundreds of descriptors open.
    const queue = [...untrackedFiles]
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let file = queue.shift(); file; file = queue.shift()) Object.assign(file, await GitRunner.countUntrackedFile(ctx.workspace, file.path))
    }))
    const { files: fileList, totals } = summarizeFiles(files.values())
    if (!branch) branch = (await this.run(ctx, ['rev-parse', '--short', 'HEAD'])).stdout.trim()
    const payload: GitStatus = {
      is_git: true, branch: branch || 'HEAD', upstream, ahead, behind, totals, files: fileList, truncated,
      noise_filtering: { ...noise, active: noise.filemode_only > 0 || noise.crlf_only > 0 },
    }
    this.storeStatus(ctx, generation, this.statusFingerprint(ctx.repoRoot), payload)
    return payload
  }

  // ── branch scope ─────────────────────────────────────────────────────────

  /**
   * The branch's base: the first `BRANCH_BASE_REFS` entry that exists, named as the user knows it (`origin/HEAD` by the
   * branch it points at), and its merge base with HEAD; null when none exists or none shares history with HEAD.
   */
  private async branchBase(ctx: GitContext): Promise<{ ref: string; mergeBase: string } | null> {
    const listed = await this.run(ctx, ['for-each-ref', '--format=%(refname)%00%(refname:short)%00%(symref:short)', ...BRANCH_BASE_REFS])
    const found = new Map<string, string>()
    for (const line of listed.stdout.split('\n')) {
      const [full = '', short = '', target = ''] = line.split('\0')
      if (full) found.set(full, target || short)
    }
    const full = BRANCH_BASE_REFS.find((ref) => found.has(ref))
    if (!full) return null
    const base = await this.run(ctx, ['merge-base', full, 'HEAD'])
    return base.status === 0 ? { ref: found.get(full) ?? full, mergeBase: base.stdout.trim() } : null
  }

  /** The branch's committed changes in the workspace as repo-relative `[code letter, path, renamed-from path]` rows. */
  private async branchChanges(ctx: GitContext, range: string[], read: RunOptions): Promise<[string, string, string | null][]> {
    const tokens = (await this.run(ctx, ['diff', '--name-status', ...range], read)).stdout.split('\0')
    const rows: [string, string, string | null][] = []
    for (let i = 0; i < tokens.length;) {
      const code = (tokens[i++] ?? '').charAt(0)
      if (!code) continue
      const oldPath = code === 'R' || code === 'C' ? (tokens[i++] ?? '') : null
      rows.push([code, tokens[i++] ?? '', oldPath])
    }
    return rows
  }

  private static branchRange(ctx: GitContext, mergeBase: string): string[] {
    return ['--no-ext-diff', '--no-textconv', '-M', '-z', mergeBase, 'HEAD', '--', GitRunner.workspacePathspec(ctx)]
  }

  /** What HEAD committed since its merge base with the branch's base (`base...HEAD`), file by file (TAL-2646). */
  async branchStatus(workspace: string): Promise<GitStatus> {
    const ctx = await this.resolveContext(workspace)
    if (!ctx) return { is_git: false }
    const [current, base] = await settleAll([this.run(ctx, ['branch', '--show-current']).then((r) => r.stdout.trim()), this.branchBase(ctx)])
    const branch = current || (await this.run(ctx, ['rev-parse', '--short', 'HEAD'])).stdout.trim() || 'HEAD'
    const files = new Map<string, GitFile>()
    let truncated = false
    if (base) {
      const range = GitRunner.branchRange(ctx, base.mergeBase)
      const read: RunOptions = { check: true, neutralizeFilterPrograms: true, repoPrograms: await this.discoverRepoPrograms(ctx.repoRoot, this.cleanEnv()) }
      const [changes, numstat] = await settleAll([this.branchChanges(ctx, range, read), this.run(ctx, ['diff', '--numstat', ...range], read)])
      const stats = this.parseNumstat(numstat.stdout, ctx)
      for (const [code, repoPath, oldPath] of changes) {
        const path = GitRunner.workspaceRel(ctx, repoPath)
        if (path === null) continue
        const status = gitStatusCode(code, false, code === 'R')
        const [additions, deletions, binary] = stats.get(path) ?? [0, 0, false]
        files.set(path, {
          path, old_path: oldPath === null ? null : GitRunner.workspaceRel(ctx, oldPath), workspace_path: path, status, change_kind: gitChangeKind(status, false), diff_kind: 'branch',
          staged: false, unstaged: false, untracked: false, ignored: false, conflict: false, additions, deletions, binary,
        })
        if (files.size >= STATUS_FILE_LIMIT) {
          truncated = true
          break
        }
      }
    }
    return { is_git: true, branch, detached: !current, base_ref: base?.ref ?? null, ...summarizeFiles(files.values()), truncated }
  }

  // ── branches ─────────────────────────────────────────────────────────────

  /** The refs under `refPrefix` sorted by name, keyed by full ref name too; `%(upstream:track)` carries ahead/behind. */
  private async forEachRef(ctx: GitContext, refPrefix: string): Promise<{ refs: GitRef[]; byRef: Map<string, GitRef> }> {
    const fmt = '%(refname)%00%(refname:short)%00%(upstream:short)%00%(upstream:track)%00%(objectname:short)%00%(committerdate:unix)%00%(committerdate:relative)%00%(authorname)%00%(subject)'
    const result = await this.run(ctx, ['for-each-ref', `--format=${fmt}`, refPrefix], { check: true })
    const byRef = new Map<string, GitRef>()
    for (const line of result.stdout.split('\n')) {
      const [fullName = '', name = '', upstream = '', track = '', sha = '', updated = '', updatedRelative = '', author = '', subject = ''] = line.split('\0')
      if (!name || fullName.endsWith('/HEAD') || name.endsWith('/HEAD')) continue
      if (refPrefix === 'refs/remotes' && !name.includes('/')) continue
      // `[ahead N, behind M]`, either half alone, `[gone]`, or empty when in sync.
      const count = (side: string): number => (upstream ? Number.parseInt(new RegExp(`${side} (\\d+)`).exec(track)?.[1] ?? '0', 10) : 0)
      byRef.set(fullName, { name, sha, updated: /^\d+$/.test(updated) ? Number.parseInt(updated, 10) : 0, updated_relative: updatedRelative, author, subject, upstream, ahead: count('ahead'), behind: count('behind') })
    }
    const refs = [...byRef.values()].sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0))
    return { refs, byRef }
  }

  async branches(workspace: string): Promise<GitBranches> {
    const ctx = await this.requireContext(workspace)
    const [headName, headSha, local, remote] = await settleAll([
      this.run(ctx, ['branch', '--show-current'], { check: true }).then((r) => r.stdout.trim()),
      this.run(ctx, ['rev-parse', '--short', 'HEAD'], { check: true }).then((r) => r.stdout.trim()),
      this.forEachRef(ctx, 'refs/heads'),
      this.forEachRef(ctx, 'refs/remotes'),
    ])
    const head = headName ? local.byRef.get(`refs/heads/${headName}`) : undefined
    return {
      is_git: true, current: headName || headSha || 'HEAD', detached: !headName, head: headSha, local: local.refs, remote: remote.refs,
      upstream: head?.upstream ?? '', ahead: head?.ahead ?? 0, behind: head?.behind ?? 0,
    }
  }

  // ── checkout ─────────────────────────────────────────────────────────────

  private async validateLocalBranch(ctx: GitContext, ref: string): Promise<string> {
    const r = ref.trim()
    if (!r) throw new GitWorkspaceError('Branch name is required', 'invalid_ref')
    await this.run(ctx, ['show-ref', '--verify', `refs/heads/${r}`], { check: true })
    return r
  }

  private async validateRemoteBranch(ctx: GitContext, ref: string): Promise<string> {
    const r = ref.trim()
    if (!r) throw new GitWorkspaceError('Remote branch name is required', 'invalid_ref')
    await this.run(ctx, ['show-ref', '--verify', `refs/remotes/${r}`], { check: true })
    return r
  }

  private async validateCheckoutStart(ctx: GitContext, ref: string): Promise<string> {
    const r = (ref || 'HEAD').trim() || 'HEAD'
    if ((await this.run(ctx, ['rev-parse', '--verify', `${r}^{commit}`])).status !== 0) throw new GitWorkspaceError('Invalid checkout reference', 'invalid_ref')
    return r
  }

  private async validateNewBranchName(ctx: GitContext, name: string): Promise<string> {
    const n = name.trim()
    if (!n) throw new GitWorkspaceError('New branch name is required', 'invalid_ref')
    if ((await this.run(ctx, ['check-ref-format', '--branch', n])).status !== 0) throw new GitWorkspaceError('Invalid branch name', 'invalid_ref')
    if ((await this.run(ctx, ['show-ref', '--verify', `refs/heads/${n}`])).status === 0) throw new GitWorkspaceError('A local branch with that name already exists', 'invalid_ref')
    return n
  }

  private async dirtyWorktree(ctx: GitContext): Promise<boolean> {
    return (await this.run(ctx, ['status', '--porcelain=v2', '--untracked-files=all'], { check: true, neutralizeFilterPrograms: true })).stdout.trim() !== ''
  }

  private async currentCheckoutLabel(ctx: GitContext): Promise<string> {
    const branch = (await this.run(ctx, ['branch', '--show-current'])).stdout.trim()
    if (branch) return branch
    return (await this.run(ctx, ['rev-parse', '--short', 'HEAD'], { check: true })).stdout.trim() || 'HEAD'
  }

  private static stashSubjectParts(subject: string): [string, string] | null {
    const s = subject.trim()
    if (!s.startsWith('On ') || !s.includes(': ')) return null
    const idx = s.indexOf(': ')
    const branch = s.slice(3, idx).trim()
    const message = s.slice(idx + 2).trim()
    if (!branch || !message.startsWith(BRANCH_SWITCH_STASH_PREFIX)) return null
    return [branch, message]
  }

  private async branchSwitchStashes(ctx: GitContext): Promise<{ ref: string; branch: string; message: string }[]> {
    const result = await this.run(ctx, ['stash', 'list', '--format=%gd%x00%gs'])
    if (result.status !== 0) return []
    const out: { ref: string; branch: string; message: string }[] = []
    for (const line of result.stdout.split('\n')) {
      const idx = line.indexOf('\0')
      if (idx < 0) continue
      const parts = GitRunner.stashSubjectParts(line.slice(idx + 1))
      if (!parts) continue
      out.push({ ref: line.slice(0, idx), branch: parts[0], message: parts[1] })
    }
    return out
  }

  private async restoreBranchSwitchStashLocked(ctx: GitContext, branch: string): Promise<Record<string, unknown>> {
    if (this.destructiveEnabled() && await this.hasRepoLocalFilters(ctx.repoRoot)) return { restore_blocked: true, restore_reason: 'Repository defines local filter programs' }
    if (await this.dirtyWorktree(ctx)) return {}
    for (const item of await this.branchSwitchStashes(ctx)) {
      if (item.branch !== branch) continue
      const result = await this.run(ctx, ['stash', 'pop', '--index', item.ref], { destructive: true, disableFilterAttributes: true })
      if (result.status === 0) return { restored_stash: item }
      return { restore_failed: true, restore_error: (result.stderr || result.stdout || 'Git stash restore failed').trim(), restore_stash: item }
    }
    return {}
  }

  /** The one validation of a checkout target: every Git process that later switches to it takes these values. */
  private async validateCheckoutRequestLocked(ctx: GitContext, ref: string, mode: string, newBranch: string | null): Promise<CheckoutPlan> {
    if (mode === 'local') return { mode: 'local', branch: await this.validateLocalBranch(ctx, ref) }
    if (mode === 'new' || mode === 'create') {
      const branch = await this.validateNewBranchName(ctx, newBranch || ref)
      return { mode: 'new', branch, startRef: await this.validateCheckoutStart(ctx, newBranch && ref && ref !== newBranch ? ref : 'HEAD') }
    }
    if (mode === 'remote') {
      const remoteRef = await this.validateRemoteBranch(ctx, ref)
      const branchName = (newBranch || remoteRef.split('/').slice(1).join('/')).trim()
      if ((await this.run(ctx, ['show-ref', '--verify', `refs/heads/${branchName}`])).status === 0) return { mode: 'remote', remoteRef, branch: branchName, exists: true }
      return { mode: 'remote', remoteRef, branch: await this.validateNewBranchName(ctx, branchName), exists: false }
    }
    if (mode === 'detached' || mode === 'detach') return { mode: 'detached', startRef: await this.validateCheckoutStart(ctx, ref) }
    throw new GitWorkspaceError('Unsupported checkout mode', 'invalid_ref')
  }

  private async performCheckoutLocked(ctx: GitContext, plan: CheckoutPlan, track: boolean): Promise<GitResult> {
    await this.blockFilteredDestructiveWrite(ctx, 'Cannot checkout: repository defines local filter programs that would alter file content')
    const destructive = { check: true, destructive: true, disableFilterAttributes: true } as const
    const switchArgs = ['switch', '--recurse-submodules=no']
    switch (plan.mode) {
      case 'local': return await this.run(ctx, [...switchArgs, plan.branch], destructive)
      case 'new': return await this.run(ctx, [...switchArgs, '-c', plan.branch, plan.startRef], destructive)
      case 'detached': return await this.run(ctx, [...switchArgs, '--detach', plan.startRef], destructive)
      case 'remote': {
        if (plan.exists) {
          const result = await this.run(ctx, [...switchArgs, plan.branch], destructive)
          if (track) await this.run(ctx, ['branch', '--set-upstream-to', plan.remoteRef, plan.branch])
          return result
        }
        return await this.run(ctx, [...switchArgs, '-c', plan.branch, ...(track ? ['--track'] : []), plan.remoteRef], destructive)
      }
    }
  }

  private static remoteMessage(result: GitResult): string {
    return (result.stdout || result.stderr || '').trim()
  }

  async checkout(workspace: string, ref: string, mode: string, opts: { newBranch?: string | null; track?: boolean; dirtyMode?: string } = {}): Promise<Record<string, unknown>> {
    const ctx = await this.requireContext(workspace)
    const m = (mode || 'local').trim().toLowerCase()
    const dirtyMode = (opts.dirtyMode || 'block').trim().toLowerCase()
    if (dirtyMode !== 'block') throw new GitWorkspaceError('Only dirty_mode=block is supported for branch checkout', 'dirty_worktree')
    const result = await this.withMutationLock(ctx, async () => {
      const plan = await this.validateCheckoutRequestLocked(ctx, ref, m, opts.newBranch ?? null)
      if (await this.dirtyWorktree(ctx)) throw new GitWorkspaceError('Checkout blocked because the Git worktree has uncommitted changes', 'dirty_worktree')
      const checkedOut = await this.performCheckoutLocked(ctx, plan, Boolean(opts.track))
      const [status, branches] = await settleAll([this.status(workspace), this.branches(workspace)])
      return { checkedOut, status, branches }
    })
    const { status, branches } = result
    return { ok: true, message: GitRunner.remoteMessage(result.checkedOut), current_branch: branches.current, status, branches }
  }

  async stashAndCheckout(workspace: string, ref: string, mode: string, opts: { newBranch?: string | null; track?: boolean } = {}): Promise<Record<string, unknown>> {
    const ctx = await this.requireContext(workspace)
    const m = (mode || 'local').trim().toLowerCase()
    const targetLabel = (opts.newBranch || ref || 'HEAD').trim() || 'HEAD'
    const stashName = `${BRANCH_SWITCH_STASH_PREFIX} to ${targetLabel}`.trim()
    const outcome = await this.withMutationLock(ctx, async () => {
      const plan = await this.validateCheckoutRequestLocked(ctx, ref, m, opts.newBranch ?? null)
      await this.blockFilteredDestructiveWrite(ctx, 'Cannot stash: repository defines local filter programs that would alter file content')
      let stashed = false
      if (await this.dirtyWorktree(ctx)) {
        const stashResult = await this.run(ctx, ['stash', 'push', '-u', '-m', stashName], { check: true, destructive: true, disableFilterAttributes: true })
        stashed = !GitRunner.remoteMessage(stashResult).includes('No local changes to save')
      }
      let result: GitResult
      try {
        result = await this.performCheckoutLocked(ctx, plan, Boolean(opts.track))
      } catch (error) {
        if (stashed) await this.run(ctx, ['stash', 'pop', '--index', 'stash@{0}'], { destructive: true, disableFilterAttributes: true })
        throw error
      }
      const restored = await this.restoreBranchSwitchStashLocked(ctx, await this.currentCheckoutLabel(ctx))
      const [status, branches] = await settleAll([this.status(workspace), this.branches(workspace)])
      return { result, stashed, restored, status, branches }
    })
    const { restored, status, branches } = outcome
    return {
      ok: true, message: GitRunner.remoteMessage(outcome.result), stash_name: outcome.stashed ? stashName : '', stashed: outcome.stashed,
      restored_stash: restored.restored_stash ?? null, restore_failed: Boolean(restored.restore_failed), restore_error: str(restored.restore_error),
      restore_stash: restored.restore_stash ?? null, current_branch: branches.current, status, branches,
    }
  }

  // ── diff ─────────────────────────────────────────────────────────────────

  private static async syntheticUntrackedDiff(workspace: string, rel: string): Promise<Omit<GitDiff, 'path' | 'kind'>> {
    const data = await GitRunner.readUntracked(workspace, rel)
    if (!data) throw new GitWorkspaceError('Path is not a file')
    if (data === 'too_large') return diffFields('', { tooLarge: true })
    const text = decodeText(data)
    if (text === null) return diffFields('', { binary: true })
    const diffLines = unifiedDiffFromEmpty(splitLines(text), `b/${rel}`)
    return diffFields(diffLines.join('\n') + (diffLines.length ? '\n' : ''))
  }

  /**
   * `kind` `branch` diffs the committed file against the branch's merge base, from its renamed-from path when the branch
   * renamed it, and is empty without a base (TAL-2646).
   */
  async diff(workspace: string, path: string, kind = 'unstaged', base: string | null = null): Promise<GitDiff> {
    const ctx = await this.resolveContext(workspace)
    if (!ctx) throw new GitWorkspaceError('Workspace is not a Git repository')
    if (base !== null) {
      kind = 'base'
      await this.assertCommit(ctx, base)
    } else if (kind !== 'unstaged' && kind !== 'staged' && kind !== 'branch') throw new GitWorkspaceError('kind must be staged, unstaged or branch')
    const repoRel = GitRunner.repoRel(ctx, path)
    const workspaceRel = GitRunner.workspaceRel(ctx, repoRel) ?? path
    if (kind === 'unstaged' || kind === 'base') {
      const untracked = await this.run(ctx, ['ls-files', '-z', '--others', '--exclude-standard', '--', repoRel], { check: true })
      if (untracked.stdout.split('\0').includes(repoRel)) return { path: workspaceRel, kind, ...await GitRunner.syntheticUntrackedDiff(ctx.workspace, workspaceRel) }
    }
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--unified=3']
    if (kind === 'staged') args.push('--cached')
    let read: RunOptions = { check: true, neutralizeFilterPrograms: true }
    // TAL-2637: a turn's change, from the commit it started at to the working tree, its own commits included.
    if (base !== null) {
      read = { check: true, neutralizeFilterPrograms: true, repoPrograms: await this.discoverRepoPrograms(ctx.repoRoot, this.cleanEnv()) }
      args.push('--no-renames', base, '--')
    } else if (kind === 'branch') {
      const base = await this.branchBase(ctx)
      if (!base) return { path: workspaceRel, kind, ...diffFields('') }
      read = { check: true, neutralizeFilterPrograms: true, repoPrograms: await this.discoverRepoPrograms(ctx.repoRoot, this.cleanEnv()) }
      const source = (await this.branchChanges(ctx, GitRunner.branchRange(ctx, base.mergeBase), read)).find(([code, path]) => code === 'R' && path === repoRel)?.[2]
      args.push('-M', base.mergeBase, 'HEAD', '--', ...(source ? [source] : []))
    } else args.push('--')
    args.push(repoRel)
    const diff = (await this.run(ctx, args, read)).stdout
    const binary = diff.includes('Binary files ') || diff.includes('GIT binary patch')
    return { path: workspaceRel, kind, ...diffFields(diff, { binary }) }
  }

  /**
   * TAL-2637: `base` names a commit by its full id. A blob or tree id would make `diff <id> -- <path>` print that object,
   * whatever path it came from, so anything else is refused before any diff runs.
   */
  private async assertCommit(ctx: GitContext, base: string): Promise<void> {
    const commit = REVISION.test(base) ? (await this.run(ctx, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])).stdout.trim() : ''
    if (commit !== base) throw new GitWorkspaceError('base must be a full commit id', 'invalid_base')
  }

  /** TAL-2637: the full commit id `HEAD` names, or null outside a repository, before its first commit or when Git fails. */
  async headRevision(workspace: string): Promise<string | null> {
    // A workspace no repository encloses needs no Git process, so its turns start without waiting for one.
    if (!enclosingRepoRoot(workspace)) return null
    try {
      const ctx = await this.resolveContext(workspace)
      const sha = ctx ? (await this.run(ctx, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).stdout.trim() : ''
      return REVISION.test(sha) ? sha : null
    } catch {
      return null
    }
  }

  /**
   * TAL-2637: each path's line counts from `base` to the working tree, as `diff` with that base counts them (an untracked
   * file is all added), keyed by the path as given. A path outside the workspace or repository is left out.
   */
  async turnFileStats(workspace: string, base: string, paths: readonly string[]): Promise<Map<string, { additions: number; deletions: number }>> {
    const ctx = await this.resolveContext(workspace)
    if (!ctx) throw new GitWorkspaceError('Workspace is not a Git repository')
    await this.assertCommit(ctx, base)
    const targets: { path: string; repoRel: string; workspaceRel: string }[] = []
    for (const path of paths) {
      try {
        const repoRel = GitRunner.repoRel(ctx, path)
        const workspaceRel = GitRunner.workspaceRel(ctx, repoRel)
        if (repoRel !== '.' && workspaceRel !== null) targets.push({ path, repoRel, workspaceRel })
      } catch { /* outside the workspace: no count */ }
    }
    const stats = new Map<string, { additions: number; deletions: number }>()
    if (!targets.length) return stats
    const read: RunOptions = { check: true, neutralizeFilterPrograms: true, repoPrograms: await this.discoverRepoPrograms(ctx.repoRoot, this.cleanEnv()) }
    // A few hundred paths per Git call keeps a turn that wrote thousands of files under the argument-length limit.
    for (let at = 0; at < targets.length; at += STATUS_FILE_LIMIT) {
      const batch = targets.slice(at, at + STATUS_FILE_LIMIT)
      const specs = batch.map((t) => t.repoRel)
      const [numstat, untracked] = await settleAll([
        this.run(ctx, ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', base, '--', ...specs], read),
        this.run(ctx, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...specs], { check: true }),
      ])
      const counted = this.parseNumstat(numstat.stdout, ctx)
      const others = new Set(untracked.stdout.split('\0'))
      for (const { path, repoRel, workspaceRel } of batch) {
        if (!others.has(repoRel)) {
          const [additions, deletions] = counted.get(workspaceRel) ?? [0, 0]
          stats.set(path, { additions, deletions })
          continue
        }
        // An untracked file its diff could not read stays uncounted, so it is not offered as diffable.
        const data = await GitRunner.readUntracked(ctx.workspace, workspaceRel)
        if (data !== null) stats.set(path, { additions: data instanceof Buffer && !isBinary(data) ? lineCount(data) : 0, deletions: 0 })
      }
    }
    return stats
  }

  // ── stage / unstage / discard ────────────────────────────────────────────

  private static cleanPaths(paths: Iterable<unknown>): string[] {
    const cleaned: string[] = []
    for (const p of paths) {
      const value = str(p).trim()
      if (value && !cleaned.includes(value)) cleaned.push(value)
    }
    if (!cleaned.length) throw new GitWorkspaceError('At least one path is required')
    return cleaned
  }

  private static pathspecs(ctx: GitContext, paths: Iterable<unknown>): string[] {
    return GitRunner.cleanPaths(paths).map((p) => GitRunner.repoRel(ctx, p))
  }

  private async blockFilteredDestructiveWrite(ctx: GitContext, message: string): Promise<void> {
    if (this.destructiveEnabled() && await this.hasRepoLocalFilters(ctx.repoRoot)) throw new GitWorkspaceError(message, 'filtered_path')
  }

  private async requireContext(workspace: string): Promise<GitContext> {
    const ctx = await this.resolveContext(workspace)
    if (!ctx) throw new GitWorkspaceError('Workspace is not a Git repository', 'not_a_repo')
    return ctx
  }

  async stage(workspace: string, paths: Iterable<unknown>): Promise<GitStatus> {
    const ctx = await this.requireContext(workspace)
    return await this.withMutationLock(ctx, async () => {
      await this.blockFilteredDestructiveWrite(ctx, 'Repository uses local Git filters; stage may corrupt index content. Use the terminal to stage manually.')
      await this.run(ctx, ['add', '--', ...GitRunner.pathspecs(ctx, paths)], { check: true, destructive: true, disableFilterAttributes: true })
      return await this.status(workspace)
    })
  }

  async unstage(workspace: string, paths: Iterable<unknown>): Promise<GitStatus> {
    const ctx = await this.requireContext(workspace)
    const specs = GitRunner.pathspecs(ctx, paths)
    return await this.withMutationLock(ctx, async () => {
      const result = await this.run(ctx, ['restore', '--staged', '--', ...specs], { destructive: true })
      if (result.status !== 0) await this.run(ctx, ['reset', 'HEAD', '--', ...specs], { check: true, destructive: true })
      return await this.status(workspace)
    })
  }

  async discard(workspace: string, paths: Iterable<unknown>, opts: { deleteUntracked?: boolean } = {}): Promise<GitStatus> {
    const ctx = await this.requireContext(workspace)
    return await this.withMutationLock(ctx, async () => {
      await this.blockFilteredDestructiveWrite(ctx, 'Repository uses local Git filters; discard may corrupt working-tree content. Use the terminal to discard manually.')
      const status = await this.status(workspace)
      const byPath = new Map((status.files ?? []).map((f) => [f.path, f]))
      for (const path of GitRunner.cleanPaths(paths)) {
        const repoRel = GitRunner.repoRel(ctx, path)
        const workspaceRel = GitRunner.workspaceRel(ctx, repoRel) ?? path
        const state = byPath.get(workspaceRel) ?? byPath.get(`${workspaceRel.replace(/\/+$/, '')}/`)
        if (state?.conflict) throw new GitWorkspaceError('Conflicted files cannot be discarded from this panel', 'conflict')
        if (state?.untracked) {
          if (!opts.deleteUntracked) throw new GitWorkspaceError('Untracked files require delete_untracked=true')
          const target = safeResolveWs(ctx.workspace, workspaceRel)
          let isDir = false
          try { isDir = lstatSync(target).isDirectory() } catch { isDir = false }
          if (isDir) rmtreeAnchored(ctx.workspace, target)
          else {
            try {
              unlinkAnchored(ctx.workspace, target)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            }
          }
          continue
        }
        await this.run(ctx, ['restore', '--worktree', '--', repoRel], { check: true, destructive: true, disableFilterAttributes: true })
      }
      return await this.status(workspace)
    })
  }

  // ── commit messages ──────────────────────────────────────────────────────

  private async stagedDiffText(ctx: GitContext): Promise<[string, boolean]> {
    const diff = (await this.run(ctx, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--unified=3', '--', GitRunner.workspacePathspec(ctx)], { check: true, neutralizeFilterPrograms: true })).stdout
    return GitRunner.capDiff(diff)
  }

  private static capDiff(diff: string): [string, boolean] {
    const encoded = Buffer.from(diff, 'utf8')
    if (encoded.length <= COMMIT_MESSAGE_DIFF_LIMIT) return [diff, false]
    return [encoded.subarray(0, COMMIT_MESSAGE_DIFF_LIMIT).toString('utf8'), true]
  }

  private async selectedTempIndexEnv(ctx: GitContext, specs: string[]): Promise<[Record<string, string>, string]> {
    await this.blockFilteredDestructiveWrite(ctx, 'Repository uses local Git filters; selected commit staging may corrupt index content. Use the terminal to commit manually.')
    const dir = mkdtempSync(join(tmpdir(), 'hermes-webui-git-index-'))
    const indexPath = join(dir, 'index')
    const env = { GIT_INDEX_FILE: indexPath }
    try {
      const head = await this.run(ctx, ['rev-parse', '--verify', 'HEAD'], { env, destructive: true })
      if (head.status === 0) await this.run(ctx, ['read-tree', 'HEAD'], { check: true, env, destructive: true })
      else await this.run(ctx, ['read-tree', '--empty'], { check: true, env, destructive: true })
      await this.run(ctx, ['add', '-A', '--', ...specs], { check: true, env, destructive: true, disableFilterAttributes: true })
      return [env, dir]
    } catch (error) {
      rmSync(dir, { recursive: true, force: true })
      throw error
    }
  }

  private async selectedFiles(ctx: GitContext, paths: Iterable<unknown>): Promise<[string[], string[], GitFile[]]> {
    const requested = GitRunner.cleanPaths(paths)
    const requestedSpecs = requested.map((p) => GitRunner.repoRel(ctx, p))
    const workspacePaths = requestedSpecs.map((spec, i) => GitRunner.workspaceRel(ctx, spec) ?? requested[i] ?? spec)
    const status = await this.status(ctx.workspace)
    const byPath = new Map((status.files ?? []).map((f) => [f.path, f]))
    const specs: string[] = []
    const selected: GitFile[] = []
    workspacePaths.forEach((path, i) => {
      const state = byPath.get(path)
      if (!state) return
      if (state.conflict) throw new GitWorkspaceError('Resolve conflicts before committing selected files', 'conflict')
      if (state.staged || state.unstaged || state.untracked) {
        selected.push(state)
        for (const spec of [requestedSpecs[i] ?? '', state.old_path ? GitRunner.repoRel(ctx, state.old_path) : '']) if (spec && !specs.includes(spec)) specs.push(spec)
      }
    })
    if (selected.length !== workspacePaths.length) throw new GitWorkspaceError('Selected paths have no committable changes')
    return [specs, workspacePaths, selected]
  }

  private async selectedDiffText(ctx: GitContext, specs: string[]): Promise<[string, boolean]> {
    const [env, dir] = await this.selectedTempIndexEnv(ctx, specs)
    try {
      return GitRunner.capDiff((await this.run(ctx, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--unified=3', '--', ...specs], { check: true, env, destructive: true, disableFilterAttributes: true })).stdout)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  private static fileLines(files: GitFile[], label: string): string[] {
    const lines = files.slice(0, 80).map((item) => `- ${item.status || 'M'} ${item.path} (${item.binary ? 'binary' : `+${item.additions || 0} -${item.deletions || 0}`})`)
    if (files.length > 80) lines.push(`- ... ${files.length - 80} more ${label} file(s)`)
    return lines
  }

  private static commitMessagePrompt(kind: 'selected' | 'staged', status: GitStatus, files: GitFile[], diff: string, truncated: boolean): CommitMessagePrompt {
    const title = kind === 'selected' ? 'Selected' : 'Staged'
    const userPrompt = `Write a commit message for the ${kind} Git diff below.\n\nBranch: ${status.branch || 'HEAD'}\n${title} files (${files.length}):\n${GitRunner.fileLines(files, kind).join('\n')}${truncated ? '\n\nDiff was truncated for size; summarize only what is visible.\n' : '\n'}\n${title} diff:\n\`\`\`diff\n${diff}\n\`\`\``
    return { system_prompt: COMMIT_MESSAGE_SYSTEM_PROMPT, user_prompt: userPrompt, truncated, status }
  }

  async selectedCommitMessagePrompt(workspace: string, paths: Iterable<unknown>): Promise<CommitMessagePrompt> {
    const ctx = await this.requireContext(workspace)
    const [specs, , selected] = await this.selectedFiles(ctx, paths)
    const [diff, truncated] = await this.selectedDiffText(ctx, specs)
    if (!diff.trim()) throw new GitWorkspaceError('No selected diff is available')
    const status = await this.status(workspace)
    return GitRunner.commitMessagePrompt('selected', status, selected, diff, truncated)
  }

  async stagedCommitMessagePrompt(workspace: string): Promise<CommitMessagePrompt> {
    const ctx = await this.resolveContext(workspace)
    if (!ctx) throw new GitWorkspaceError('Workspace is not a Git repository')
    const status = await this.status(workspace)
    if ((status.totals?.staged ?? 0) <= 0) throw new GitWorkspaceError('Stage changes before generating a commit message')
    const [diff, truncated] = await this.stagedDiffText(ctx)
    if (!diff.trim()) throw new GitWorkspaceError('No staged diff is available')
    const stagedFiles = (status.files ?? []).filter((f) => f.staged)
    return GitRunner.commitMessagePrompt('staged', status, stagedFiles, diff, truncated)
  }

  // ── commit / remote ──────────────────────────────────────────────────────

  async commit(workspace: string, message: string): Promise<Record<string, unknown>> {
    const msg = str(message).trim()
    if (!msg) throw new GitWorkspaceError('Commit message is required')
    const ctx = await this.requireContext(workspace)
    // The SHA and status are read under the lock so a later mutation's state cannot be reported as this commit's.
    return await this.withMutationLock(ctx, async () => {
      await this.run(ctx, ['commit', '-m', msg], { timeoutMs: 10_000, check: true, destructive: true, disableFilterAttributes: true })
      const sha = (await this.run(ctx, ['rev-parse', '--short', 'HEAD'], { check: true })).stdout.trim()
      return { ok: true, commit: sha, status: await this.status(workspace) }
    })
  }

  async commitSelected(workspace: string, message: string, paths: Iterable<unknown>): Promise<Record<string, unknown>> {
    const msg = str(message).trim()
    if (!msg) throw new GitWorkspaceError('Commit message is required')
    const ctx = await this.requireContext(workspace)
    return await this.withMutationLock(ctx, async () => {
      const [specs, wsPaths] = await this.selectedFiles(ctx, paths)
      const [env, dir] = await this.selectedTempIndexEnv(ctx, specs)
      try {
        const quiet = await this.run(ctx, ['diff', '--cached', '--quiet', '--no-textconv', '--', ...specs], { env, destructive: true, disableFilterAttributes: true })
        if (quiet.status === 0) throw new GitWorkspaceError('Selected paths have no committable changes')
        await this.run(ctx, ['commit', '-m', msg], { timeoutMs: 10_000, check: true, env, destructive: true, disableFilterAttributes: true })
        await this.run(ctx, ['reset', '-q', 'HEAD', '--', ...specs], { check: true, destructive: true })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
      const sha = (await this.run(ctx, ['rev-parse', '--short', 'HEAD'], { check: true })).stdout.trim()
      return { ok: true, commit: sha, paths: wsPaths, status: await this.status(workspace) }
    })
  }

  private async branchName(ctx: GitContext): Promise<string> {
    const branch = (await this.run(ctx, ['branch', '--show-current'], { check: true })).stdout.trim()
    if (!branch) throw new GitWorkspaceError('Cannot push from a detached HEAD')
    return branch
  }

  async fetch(workspace: string): Promise<Record<string, unknown>> {
    const ctx = await this.requireContext(workspace)
    return await this.withMutationLock(ctx, async () => {
      const result = await this.run(ctx, ['fetch', '--prune', '--no-recurse-submodules'], {
        timeoutMs: GIT_REMOTE_TIMEOUT_MS, check: true, forceDestructiveHardening: true, disableFilterAttributes: this.destructiveEnabled(), neutralizeFilterPrograms: true, neutralizeRemoteHelpers: true,
      })
      return { ok: true, message: GitRunner.remoteMessage(result), status: await this.status(workspace) }
    }, { holdRepo: false })
  }

  async pull(workspace: string): Promise<Record<string, unknown>> {
    const ctx = await this.requireContext(workspace)
    return await this.withMutationLock(ctx, async () => {
      await this.blockFilteredDestructiveWrite(ctx, 'Repository uses local Git filters; pull may corrupt working-tree content. Use the terminal to pull manually.')
      const result = await this.run(ctx, ['pull', '--ff-only', '--no-recurse-submodules'], { timeoutMs: GIT_REMOTE_TIMEOUT_MS, check: true, destructive: true, disableFilterAttributes: true, neutralizeFilterPrograms: true, neutralizeRemoteHelpers: true })
      return { ok: true, message: GitRunner.remoteMessage(result), status: await this.status(workspace) }
    })
  }

  async push(workspace: string): Promise<Record<string, unknown>> {
    const ctx = await this.requireContext(workspace)
    return await this.withMutationLock(ctx, async () => {
      const status = await this.status(workspace)
      const args = ['push']
      if (!status.upstream) {
        const branch = await this.branchName(ctx)
        const remotes = (await this.run(ctx, ['remote'], { check: true })).stdout.split(/\s+/).filter(Boolean)
        if (!remotes.includes('origin')) throw new GitWorkspaceError('No upstream branch or origin remote is configured', 'no_upstream')
        args.push('-u', 'origin', branch)
      }
      const result = await this.run(ctx, args, { timeoutMs: GIT_REMOTE_TIMEOUT_MS, check: true, destructive: true, disableFilterAttributes: true, neutralizeFilterPrograms: true, neutralizeRemoteHelpers: true })
      return { ok: true, message: GitRunner.remoteMessage(result), status: await this.status(workspace) }
    }, { holdRepo: false })
  }
}

/** A validated checkout target; only `validateCheckoutRequestLocked` builds one. */
type CheckoutPlan =
  | { mode: 'local'; branch: string }
  | { mode: 'new'; branch: string; startRef: string }
  | { mode: 'remote'; remoteRef: string; branch: string; exists: boolean }
  | { mode: 'detached'; startRef: string }

export interface CommitMessagePrompt { system_prompt: string; user_prompt: string; truncated: boolean; status: GitStatus }

export const COMMIT_MESSAGE_SYSTEM_PROMPT = `When writing commit messages, PR titles, or PR descriptions:

- Inspect the staged diff before suggesting a commit message.
- Do not use vague subjects like "update", "improve", "refine", "misc changes", "fix stuff", or "various changes".
- For large commits, write a concise subject plus a short body with 2-5 bullets summarizing the main areas changed.
- The subject should describe the actual user-facing result or bug fixed, not just broad implementation activity.
- Keep wording short, clear, and natural.
- Never mention AI, Cursor, Zed, agents, or similar tooling in commits, branch names, PR titles, or PR descriptions.
- Never add your own thoughts or questions into the commit message, the commit message is definitive in nature.

Return only the commit message text. Do not wrap it in Markdown fences.`

export function cleanGeneratedCommitMessage(message: unknown): string {
  let text = str(message).trim()
  if (text.startsWith('```')) {
    let lines = text.split('\n')
    if (lines[0]?.startsWith('```')) lines = lines.slice(1)
    if (lines.length && lines[lines.length - 1]?.trim() === '```') lines = lines.slice(0, -1)
    text = lines.join('\n').trim()
  }
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) text = text.slice(1, -1).trim()
  return text
}
