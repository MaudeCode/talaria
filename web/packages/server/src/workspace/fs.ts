/**
 * Workspace file operations (Python `api/workspace.py` list/read/anchored
 * helpers). The anchored helpers walk the path one component at a time from
 * an open directory descriptor (Python `openat`): on Linux every component is
 * opened through `/proc/self/fd/<dirfd>/<name>` with `O_NOFOLLOW`, so a parent
 * swapped for a symlink mid-walk cannot redirect the next step. Where the
 * kernel offers no descriptor-relative open (macOS), each step instead makes
 * the verified directory the process working directory (checked by device and
 * inode against the descriptor we hold) and names the child with a bare
 * relative path, so the kernel resolves it against that directory's vnode and
 * a pathname swapped underneath us can never be followed. The sections are
 * synchronous, so nothing else in the process observes the temporary cwd.
 *
 * The root itself is acquired the same way: the walk starts at `/` and opens
 * every component of the canonical root, so an ancestor swapped for a symlink
 * after the root was resolved fails closed instead of redirecting the walk.
 * Directories that are only traversed open search-only (Linux `O_PATH`, Darwin
 * `O_SEARCH`), so a directory with execute but no read permission is crossed
 * exactly as the kernel's own lookup would; a directory being listed still
 * opens read-only.
 */
import { closeSync, constants, existsSync, fchmodSync, fsyncSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, readlinkSync, renameSync, rmdirSync, statSync, unlinkSync, type Stats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { isUtf8 } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { isWithin, resolvePathLikePython, resolvePathLikePythonAsync } from './paths.js'
import { isBlockedSystemPath } from './workspaces.js'
import { writeFully } from '../fs/atomic.js'
import { sortKeys, storageFull } from '../util.js'

export const MAX_FILE_BYTES = 400_000

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0
const O_DIRECTORY = constants.O_DIRECTORY ?? 0
// A FIFO planted where a file is expected would park the single-threaded server in open(2); regular files ignore the flag.
const O_NONBLOCK = constants.O_NONBLOCK ?? 0

/** Linux `O_PATH` from asm-generic; alpha, parisc and sparc use other bits, so they keep the read-only open. */
const LINUX_O_PATH = 0o10000000
const LINUX_O_PATH_ARCHES = new Set(['x64', 'ia32', 'arm', 'arm64', 'ppc', 'ppc64', 's390', 's390x', 'riscv64', 'loong64'])
/** Darwin `O_EXEC` (`sys/fcntl.h`); `O_SEARCH` is `O_EXEC | O_DIRECTORY`. Node does not export either. */
const DARWIN_O_EXEC = 0x40000000

/**
 * The flags that open a directory the walk only traverses. `supported` is false where a no-follow directory open
 * is unavailable, and every anchored helper then refuses rather than fall back to an unchecked pathname.
 */
export function directoryOpenPolicy(platform: string, arch: string, c: Partial<Record<'O_RDONLY' | 'O_DIRECTORY' | 'O_NOFOLLOW' | 'O_SEARCH', number>>): { supported: boolean; traverse: number } {
  const noFollowDir = (c.O_DIRECTORY ?? 0) | (c.O_NOFOLLOW ?? 0)
  if (platform === 'win32' || !c.O_DIRECTORY || !c.O_NOFOLLOW) return { supported: false, traverse: 0 }
  let search = c.O_RDONLY ?? 0
  if (platform === 'linux' && LINUX_O_PATH_ARCHES.has(arch)) search = LINUX_O_PATH
  else if (platform === 'darwin') search = c.O_SEARCH ?? DARWIN_O_EXEC
  return { supported: true, traverse: search | noFollowDir }
}

/** The live policy, feature-checked once: a kernel that rejects the search-only bit traverses with read-only opens. */
const POLICY = (() => {
  const policy = directoryOpenPolicy(process.platform, process.arch, constants)
  if (!policy.supported) return policy
  try {
    closeSync(openSync('/', policy.traverse))
    return policy
  } catch {
    return { supported: true, traverse: constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW }
  }
})()
const LIST_FLAGS = constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW

export class PathTraversalError extends Error {}
export class NotFoundError extends Error {}

/** Python `safe_resolve_ws`: the resolved target must stay under the resolved root. */
export function safeResolveWs(root: string, requested: string): string {
  const rootResolved = resolvePathLikePython(root)
  const resolved = resolvePathLikePython(resolve(root, requested))
  if (!isWithin(resolved, rootResolved)) throw new PathTraversalError(`Path traversal blocked: ${requested}`)
  return resolved
}

/** Python `helpers.safe_resolve`: same rule, different error text. */
export function safeResolve(root: string, requested: string): string {
  if (requested.includes('\0')) throw new PathTraversalError('embedded null byte')
  const rootResolved = resolvePathLikePython(root)
  const resolved = resolvePathLikePython(resolve(root, requested))
  if (!isWithin(resolved, rootResolved)) throw new PathTraversalError(`path escapes root: ${requested}`)
  return resolved
}

function relParts(root: string, target: string): string[] {
  const rootResolved = resolvePathLikePython(root)
  if (!isWithin(target, rootResolved)) throw new PathTraversalError(`Path traversal blocked: ${target}`)
  const rel = relative(rootResolved, target)
  return rel ? rel.split(sep) : []
}

const DESCRIPTOR_PATHS = process.platform === 'linux' && existsSync('/proc/self/fd')

/** The pathname that names `name` relative to an open directory descriptor (Linux only). */
function fdPath(dirfd: number, name: string): string {
  return `/proc/self/fd/${String(dirfd)}/${name}`
}

class DirHandle {
  constructor(readonly fd: number, readonly path: string) {}
  /** The pathname that names `name` inside this directory; only valid inside `anchored()`. */
  child(name: string): string {
    return DESCRIPTOR_PATHS ? fdPath(this.fd, name) : name
  }
  /** Pathname fallback: the directory at our pathname must still be the one our descriptor holds. */
  assertIdentity(): void {
    if (DESCRIPTOR_PATHS) return
    let current: Stats
    try { current = statSync(this.path) } catch { throw new NotFoundError(`Not found: ${this.path}`) }
    if (!sameFile(current, fstatSync(this.fd))) throw new NotFoundError(`Not found: ${this.path}`)
  }
  /**
   * Run `op` with `child()` pathnames resolving against this descriptor. On the descriptor platform they already
   * do; on the fallback the process cwd becomes this directory for the duration, verified by identity so a
   * swapped pathname fails closed before any child is touched.
   */
  anchored<T>(op: () => T): T {
    if (DESCRIPTOR_PATHS) return op()
    const previous = process.cwd()
    try { process.chdir(this.path) } catch { throw new NotFoundError(`Not found: ${this.path}`) }
    try {
      // `.` always names the cwd vnode, so stat needs no read permission and cannot be redirected.
      if (!sameFile(statSync('.'), fstatSync(this.fd))) throw new NotFoundError(`Not found: ${this.path}`)
      return op()
    } finally {
      process.chdir(previous)
    }
  }
  close(): void { try { closeSync(this.fd) } catch { /* already closed */ } }
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

/** Open `name` inside `dir` as a directory, refusing symlinks; `list` keeps read permission for enumeration. */
function openChildDir(dir: DirHandle, name: string, opts: { createMissing?: boolean; createExclusive?: boolean; list?: boolean } = {}): DirHandle {
  const flags = opts.list ? LIST_FLAGS : POLICY.traverse
  const path = join(dir.path, name)
  const fd = dir.anchored(() => {
    const target = dir.child(name)
    if (opts.createExclusive) {
      try {
        mkdirSync(target, { mode: 0o755 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new FileExistsError(path)
        throw new NotFoundError(`Not found: ${path}`)
      }
    }
    try {
      return openSync(target, flags)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && opts.createMissing) {
        mkdirSync(target, { mode: 0o755 })
        return openSync(target, flags)
      }
      throw new NotFoundError(`Not found: ${path}`)
    }
  })
  // `O_PATH | O_NOFOLLOW` can hand back the symlink itself; only a real directory continues the walk.
  if (!fstatSync(fd).isDirectory()) { closeSync(fd); throw new NotFoundError(`Not found: ${path}`) }
  return new DirHandle(fd, path)
}

/** A root whose pathname the caller validated earlier (escape grants): opening it must still yield that inode. */
let pinnedRoot: { path: string; dev: number; ino: number } | null = null

/** Run `fn` with every anchored open of `root` refused unless the root is still the inode `id`. */
export function withPinnedRoot<T>(root: string, id: { dev: number; ino: number }, fn: () => T): T {
  const previous = pinnedRoot
  pinnedRoot = { path: root, dev: id.dev, ino: id.ino }
  try {
    return fn()
  } finally {
    pinnedRoot = previous
  }
}

/**
 * Acquire the canonical root by walking it from `/` one no-follow component at a time, so no ancestor pathname is
 * trusted after resolution. A pinned root must still be the inode the caller validated.
 */
function openRoot(root: string, rootResolved: string, target: string, opts: { list?: boolean } = {}): DirHandle {
  const refuse = () => new NotFoundError(`Not found: ${target}`)
  if (!POLICY.supported || !rootResolved.startsWith(sep)) throw refuse()
  const parts = rootResolved.split(sep).filter(Boolean)
  let dir: DirHandle
  try { dir = new DirHandle(openSync(sep, opts.list && !parts.length ? LIST_FLAGS : POLICY.traverse), sep) } catch { throw refuse() }
  try {
    for (const [i, part] of parts.entries()) {
      if (part === '.' || part === '..') throw refuse()
      const next = openChildDir(dir, part, { list: opts.list === true && i === parts.length - 1 })
      dir.close()
      dir = next
    }
    if (pinnedRoot?.path === root) {
      const st = fstatSync(dir.fd)
      if (st.dev !== pinnedRoot.dev || st.ino !== pinnedRoot.ino) throw refuse()
    }
  } catch {
    dir.close()
    throw refuse()
  }
  return dir
}

/** Walk from the root to the parent of the leaf, one descriptor at a time. Caller closes the returned handle. */
function openAnchoredParent(root: string, target: string, opts: { createMissingDirs?: boolean } = {}): { dir: DirHandle; leaf: string } {
  const rootResolved = resolvePathLikePython(root)
  const parts = relParts(rootResolved, target)
  if (!parts.length) throw new PathTraversalError(`Invalid target: ${target}`)
  const leaf = parts[parts.length - 1] ?? ''
  if (!leaf || leaf === '.' || leaf === '..') throw new PathTraversalError(`Invalid target: ${target}`)
  let dir = openRoot(root, rootResolved, target)
  try {
    for (const part of parts.slice(0, -1)) {
      if (!part || part === '.' || part === '..') throw new PathTraversalError(`Path traversal blocked: ${target}`)
      const next = openChildDir(dir, part, { createMissing: opts.createMissingDirs ?? false })
      dir.close()
      dir = next
    }
  } catch (error) {
    dir.close()
    throw error
  }
  return { dir, leaf }
}

/** Open `target` for reading with the anchored walk (Python `open_anchored_fd`). Caller closes the fd. */
export function openAnchoredFd(root: string, target: string, opts: { wantDir: boolean }): number {
  const rootResolved = resolvePathLikePython(root)
  if (relParts(rootResolved, target).length === 0) {
    if (!opts.wantDir) throw new NotFoundError(`Not found: ${target}`)
    return openRoot(root, rootResolved, target, { list: true }).fd
  }
  const { dir, leaf } = openAnchoredParent(root, target)
  try {
    try { return dir.anchored(() => openSync(dir.child(leaf), constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (opts.wantDir ? O_DIRECTORY : 0))) } catch (error) {
      // TAL-2652: a refusal stays a NotFoundError for every caller, but keeps its errno so access verdicts can name it.
      const code = (error as NodeJS.ErrnoException).code
      throw Object.assign(new NotFoundError(`Not found: ${target}`), code === 'EACCES' || code === 'EPERM' ? { code } : {})
    }
  } finally {
    dir.close()
  }
}

/** Exclusive create under the root, creating missing parents (Python `open_anchored_create_fd`). */
export function openAnchoredCreateFd(root: string, dest: string): number {
  const { dir, leaf } = openAnchoredParent(root, dest, { createMissingDirs: true })
  try {
    return dir.anchored(() => openSync(dir.child(leaf), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW | O_NONBLOCK, 0o644))
  } catch (error) {
    if (error instanceof NotFoundError) throw error
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new FileExistsError(dest)
    // A full disk keeps its errno so the dispatcher answers 507 (TAL-2716).
    if (storageFull(error)) throw error
    throw new NotFoundError(`Not found: ${dest}`)
  } finally {
    dir.close()
  }
}

export class FileExistsError extends Error {}

/** Create `dest` under the root, missing parents included; `exclusive` refuses one that exists with `FileExistsError`. */
export function makeAnchoredDir(root: string, dest: string, opts: { exclusive?: boolean } = {}): void {
  const rootResolved = resolvePathLikePython(root)
  const destResolved = resolvePathLikePython(dest)
  if (destResolved === rootResolved) return
  const { dir, leaf } = openAnchoredParent(rootResolved, destResolved, { createMissingDirs: true })
  try {
    const last = openChildDir(dir, leaf, opts.exclusive ? { createExclusive: true } : { createMissing: true })
    last.close()
  } finally {
    dir.close()
  }
}

export function openAnchoredWriteFd(root: string, target: string): number {
  const targetResolved = resolvePathLikePython(target)
  const { dir, leaf } = openAnchoredParent(root, targetResolved)
  try {
    return dir.anchored(() => {
      const fd = openSync(dir.child(leaf), constants.O_WRONLY | O_NOFOLLOW | O_NONBLOCK)
      // Truncate only once the descriptor is known to be a regular file (never a FIFO or device).
      if (!fstatSync(fd).isFile()) { closeSync(fd); throw new NotFoundError(`Not a file: ${target}`) }
      ftruncateSync(fd, 0)
      return fd
    })
  } catch {
    throw new NotFoundError(`Not found: ${target}`)
  } finally {
    dir.close()
  }
}

export class FileRevisionConflict extends Error {}

function fileRevision(file: Stats, bytes: Uint8Array): string {
  // The inode distinguishes a replacement with identical bytes. The digest detects in-place edits, even at the same size.
  return createHash('sha256').update(`${file.dev}:${file.ino}:${file.birthtimeMs}:`).update(bytes).digest('hex')
}

/** Stage and replace an existing regular file without truncating it on a failed save. */
export function replaceAnchoredFile(root: string, target: string, data: Uint8Array, baseRevision?: string): string | undefined {
  const { dir, leaf } = openAnchoredParent(root, target)
  try {
    // Keep staging, commit and cleanup in one cwd anchor, even if the parent pathname is swapped mid-write.
    return dir.anchored(() => {
      const dest = dir.child(leaf)
      let original: number
      const access = baseRevision === undefined ? constants.O_WRONLY : constants.O_RDWR
      try { original = openSync(dest, access | O_NOFOLLOW | O_NONBLOCK) } catch { throw new NotFoundError(`Not found: ${target}`) }
      try {
        const before = fstatSync(original)
        if (!before.isFile()) throw new NotFoundError(`Not a file: ${target}`)
        const staged = dir.child(`.talaria-save-${randomBytes(16).toString('hex')}`)
        let fd: number | undefined
        let created = false
        let committed = false
        try {
          fd = openSync(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600)
          created = true
          writeFully(fd, data)
          fchmodSync(fd, before.mode & 0o777)
          fsyncSync(fd)
          const stagedStat = fstatSync(fd)
          closeSync(fd)
          fd = undefined
          // Refuse a swapped staging entry; rename never follows a symlink's referent.
          if (!sameFile(stagedStat, lstatSync(staged))) throw new NotFoundError(`File changed: ${target}`)
          if (baseRevision === undefined) {
            if (!sameFile(before, lstatSync(dest))) throw new NotFoundError(`File changed: ${target}`)
          } else {
            const current = readFdUpTo(original, MAX_FILE_BYTES + 1)
            if (current.length > MAX_FILE_BYTES || fileRevision(before, current) !== baseRevision || !sameFile(before, lstatSync(dest))) throw new FileRevisionConflict()
          }
          renameSync(staged, dest)
          committed = true
          return baseRevision === undefined ? undefined : fileRevision(stagedStat, data)
        } finally {
          if (fd !== undefined) { try { closeSync(fd) } catch { /* already closed */ } }
          if (created && !committed) { try { unlinkSync(staged) } catch { /* already removed */ } }
        }
      } finally {
        closeSync(original)
      }
    })
  } finally {
    dir.close()
  }
}

export function unlinkAnchored(root: string, target: string): void {
  const targetResolved = resolvePathLikePython(target)
  const { dir, leaf } = openAnchoredParent(root, targetResolved)
  try {
    dir.anchored(() => { unlinkSync(dir.child(leaf)) })
  } catch (error) {
    // The errno survives on the wrapped error so a caller can tell a benign race (`ENOENT`) from a refusal.
    throw Object.assign(new NotFoundError(`Not found: ${target}`), { code: (error as NodeJS.ErrnoException).code })
  } finally {
    dir.close()
  }
}

/** Remove an empty directory through the anchored walk; a non-empty or symlinked target is left alone (throws). */
export function rmdirAnchored(root: string, target: string): void {
  const targetResolved = resolvePathLikePython(target)
  const { dir, leaf } = openAnchoredParent(root, targetResolved)
  try {
    dir.anchored(() => { rmdirSync(dir.child(leaf)) })
  } finally {
    dir.close()
  }
}

/**
 * Remove a directory tree through the anchored walk (Python `shutil.rmtree(dir_fd=...)`): every directory is
 * opened from its parent's descriptor with `O_NOFOLLOW` and emptied through its own, so an entry swapped for a
 * symlink mid-walk is unlinked as a link and never followed.
 */
export function rmtreeAnchored(root: string, target: string): void {
  const targetResolved = resolvePathLikePython(target)
  const { dir, leaf } = openAnchoredParent(root, targetResolved)
  try {
    // The leaf itself must still be a real directory; a symlinked or non-directory leaf is refused, not unlinked.
    const sub = openChildDir(dir, leaf)
    try { emptyAnchoredDir(sub) } finally { sub.close() }
    dir.anchored(() => { rmdirSync(dir.child(leaf)) })
  } catch (error) {
    if (error instanceof NotFoundError) throw error
    throw new NotFoundError(`Not found: ${target}`)
  } finally {
    dir.close()
  }
}

/**
 * Remove every entry of `dir` through its descriptor (Python `_rmtree_safe_fd`). Each subdirectory is opened
 * `O_NOFOLLOW` and must still be the inode listed, so one swapped for another directory fails closed and one swapped
 * for a symlink fails the open and is unlinked as a link. Subdirectories are emptied outside the anchored section
 * so the cwd fallback never nests.
 */
function emptyAnchoredDir(dir: DirHandle): void {
  const subdirs = dir.anchored(() => {
    const found: { name: string; listed: Stats }[] = []
    for (const name of readdirSync(dir.child('.'))) {
      const listed = lstatSync(dir.child(name))
      if (listed.isDirectory()) found.push({ name, listed })
      else unlinkSync(dir.child(name))
    }
    return found
  })
  for (const { name, listed } of subdirs) {
    let sub: DirHandle
    try {
      sub = openChildDir(dir, name)
    } catch {
      dir.anchored(() => { unlinkSync(dir.child(name)) })
      continue
    }
    try {
      if (!sameFile(fstatSync(sub.fd), listed)) throw new NotFoundError(`Not found: ${sub.path}`)
      emptyAnchoredDir(sub)
    } finally {
      sub.close()
    }
    dir.anchored(() => { rmdirSync(dir.child(name)) })
  }
}

export function renameAnchored(root: string, source: string, dest: string): void {
  const rootResolved = resolvePathLikePython(root)
  const sourceResolved = resolvePathLikePython(source)
  const destParent = resolvePathLikePython(dirname(dest))
  if (!isWithin(destParent, rootResolved)) throw new PathTraversalError(`Path traversal blocked: ${dest}`)
  const leaf = basename(dest)
  if (!leaf || leaf === '.' || leaf === '..') throw new PathTraversalError(`Invalid destination: ${dest}`)
  const from = openAnchoredParent(rootResolved, sourceResolved)
  try {
    if (destParent === resolvePathLikePython(dirname(sourceResolved))) {
      // Same directory: both names resolve against the one anchored descriptor.
      from.dir.anchored(() => {
        assertAbsent(from.dir.child(leaf), leaf)
        renameSync(from.dir.child(from.leaf), from.dir.child(leaf))
      })
      return
    }
    const to = destParent === rootResolved ? openRoot(rootResolved, rootResolved, dest) : (() => { const p = openAnchoredParent(rootResolved, destParent); const h = openChildDir(p.dir, p.leaf); p.dir.close(); return h })()
    try {
      to.anchored(() => { assertAbsent(to.child(leaf), leaf) })
      if (DESCRIPTOR_PATHS) {
        from.dir.anchored(() => { renameSync(from.dir.child(from.leaf), to.child(leaf)) })
        return
      }
      // Without renameat only one side of a rename can be cwd-anchored, so the entry hops through the root: the
      // root's own pathname has no workspace-controlled component, and the hop name is fresh, so each step names
      // one anchored side and one path nobody inside the workspace can redirect. The root pathname must still name
      // the root we walked to before each hop step, so a swapped root ancestor fails closed.
      // ponytail: the identity check narrows the ancestor-swap window to the rename itself; renameat would close it.
      const rootDir = destParent === rootResolved ? to : openRoot(rootResolved, rootResolved, dest)
      try {
        const hop = join(rootResolved, `.talaria-move-${randomBytes(8).toString('hex')}`)
        rootDir.assertIdentity()
        from.dir.anchored(() => { renameSync(from.dir.child(from.leaf), hop) })
        try {
          rootDir.assertIdentity()
          to.anchored(() => { assertAbsent(to.child(leaf), leaf); renameSync(hop, to.child(leaf)) })
        } catch (error) {
          try { from.dir.anchored(() => { renameSync(hop, from.dir.child(from.leaf)) }) } catch { /* the entry stays at the hop path */ }
          throw error
        }
      } finally {
        if (rootDir !== to) rootDir.close()
      }
    } finally {
      to.close()
    }
  } finally {
    from.dir.close()
  }
}

function assertAbsent(path: string, leaf: string): void {
  try {
    lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  throw new FileExistsError(leaf)
}

/**
 * Run `fn` against the directory `target` through its held descriptor: `child(name)` names an entry (and
 * `child('.')` the directory itself) so enumeration and per-entry metadata never resolve `target`'s pathname
 * again (Python listed through the `openat` descriptor for the same reason).
 */
export function withAnchoredDir<T>(root: string, target: string, fn: (child: (name: string) => string) => T): T {
  const dir = new DirHandle(openAnchoredFd(root, target, { wantDir: true }), target)
  try {
    return dir.anchored(() => fn((name) => (name === '.' ? (DESCRIPTOR_PATHS ? `/proc/self/fd/${String(dir.fd)}` : '.') : dir.child(name))))
  } finally {
    dir.close()
  }
}

export interface DirEntry {
  name: string
  path: string
  type: 'dir' | 'file' | 'symlink'
  is_dir?: boolean
  target?: string
  size?: number | null
  mtime_ns?: bigint | null
  birthtime_ns?: bigint | null
  workspace_sort_rank: number
  target_outside_workspace?: boolean
}

function birthtimeNs(st: import('node:fs').BigIntStats | null): bigint | null {
  if (!st) return null
  return st.birthtimeNs > 0n ? st.birthtimeNs : null
}

const DIRECTORY_PAGE_SIZE = 200
interface DirectoryOrder { rank: number; key: string; name: string }
interface DirectoryPage { entries: DirEntry[]; nextCursor?: string }
const compareName = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0
const compareDirectoryOrder = (a: DirectoryOrder, b: DirectoryOrder): number =>
  a.rank - b.rank || compareName(a.key, b.key) || compareName(a.name, b.name)

/** The bounded first page for callers without a continuation contract. */
export function listDir(workspace: string, rel = '.'): DirEntry[] {
  return listDirPage(workspace, rel).entries
}

/** Bounded, sorted (symlinks, dirs, files), symlink-aware listing. */
export function listDirPage(workspace: string, rel = '.', { showHidden = true, cursor }: { showHidden?: boolean; cursor?: string | undefined } = {}): DirectoryPage {
  const target = safeResolveWs(workspace, rel)
  let st
  try {
    st = statSync(target)
  } catch {
    throw new NotFoundError(`Not a directory: ${rel}`)
  }
  if (!st.isDirectory()) throw new NotFoundError(`Not a directory: ${rel}`)
  const wsResolved = resolvePathLikePython(workspace)
  const name = cursor === undefined ? '' : Buffer.from(cursor.slice(2), 'base64url').toString('utf8')
  const after = cursor === undefined ? null : { rank: Number(cursor[0]), key: name.toLowerCase(), name }
  return withAnchoredDir(workspace, target, (child) => listAnchored(target, rel, wsResolved, child, showHidden, after))
}

function listAnchored(target: string, rel: string, wsResolved: string, child: (name: string) => string, showHidden: boolean, after: DirectoryOrder | null): DirectoryPage {
  const entries: DirEntry[] = []
  const children = readdirSync(child('.'), { withFileTypes: true })
  const visible = showHidden ? children : children.filter((de) => !de.name.startsWith('.'))
  // Skip everything before the boundary without rereading its metadata. The original name breaks case-folded ties.
  const ranked = visible.map((de) => ({ de, rank: de.isSymbolicLink() ? 0 : de.isFile() ? 2 : 1, key: de.name.toLowerCase(), name: de.name }))
    .filter((entry) => after === null || compareDirectoryOrder(entry, after) > 0)
    .sort(compareDirectoryOrder)
  let cursor = ''
  for (const { de, rank, name } of ranked) {
    const full = child(name)
    let lst: import('node:fs').BigIntStats | null = null
    try {
      lst = lstatSync(full, { bigint: true })
    } catch {
      lst = null
    }
    const entryPath = rel && rel !== '.' ? `${rel}/${name}` : name
    if (de.isSymbolicLink()) {
      let rawLink: string
      try {
        rawLink = readlinkSync(full)
      } catch {
        continue
      }
      try {
        statSync(full)
      } catch {
        continue
      }
      let linkTarget: string
      try {
        linkTarget = resolvePathLikePython(resolve(target, rawLink))
      } catch {
        continue
      }
      if (linkTarget === target || linkTarget === wsResolved) continue
      if (isWithin(target, linkTarget)) continue
      const outside = !isWithin(linkTarget, wsResolved)
      if (isBlockedSystemPath(linkTarget)) continue
      if (outside) {
        entries.push({ name, path: entryPath, type: 'symlink', is_dir: false, workspace_sort_rank: 0, target_outside_workspace: true, mtime_ns: lst?.mtimeNs ?? null, birthtime_ns: birthtimeNs(lst) })
      } else {
        let isDirectory = false
        let size: number | null | undefined
        try {
          const ts = statSync(linkTarget)
          isDirectory = ts.isDirectory()
          if (!isDirectory) size = ts.size
        } catch {
          size = null
        }
        const entry: DirEntry = { name, path: entryPath, type: 'symlink', target: linkTarget, is_dir: isDirectory, workspace_sort_rank: 0, target_outside_workspace: false, mtime_ns: lst?.mtimeNs ?? null, birthtime_ns: birthtimeNs(lst) }
        if (!isDirectory) entry.size = size ?? null
        entries.push(entry)
      }
    } else {
      const isFile = lst ? lst.isFile() : false
      const isDirectory = lst ? lst.isDirectory() : false
      entries.push({
        name,
        path: entryPath,
        type: isDirectory ? 'dir' : 'file',
        size: isFile && lst ? Number(lst.size) : null,
        mtime_ns: lst?.mtimeNs ?? null,
        birthtime_ns: birthtimeNs(lst),
        workspace_sort_rank: lst ? (isFile ? 2 : 1) : 1,
      })
    }
    if (entries.length === DIRECTORY_PAGE_SIZE) cursor = `${String(rank)}:${Buffer.from(name).toString('base64url')}`
    // Only advertise a continuation after finding another eligible entry.
    if (entries.length > DIRECTORY_PAGE_SIZE) {
      entries.pop()
      return { entries, nextCursor: cursor }
    }
  }
  return { entries }
}

/** Python `_browser_timestamp_ns`: nanosecond timestamps are always decimal strings on the wire. */
export function serializeEntriesForBrowser(entries: DirEntry[]): Record<string, unknown>[] {
  return entries.map((e) => {
    const out: Record<string, unknown> = { ...e }
    out.mtime_ns = e.mtime_ns === null || e.mtime_ns === undefined ? null : e.mtime_ns.toString()
    out.birthtime_ns = e.birthtime_ns === null || e.birthtime_ns === undefined ? null : e.birthtime_ns.toString()
    return out
  })
}

/**
 * Python `dir_signature`: sha256 of `json.dumps(payload, sort_keys=True, separators=(',', ':'), ensure_ascii=False)`
 * with `mtime_ns` as a bare integer, so a listing hashes identically across the Python and TypeScript servers.
 */
export function dirSignature(workspace: string, rel = '.', entries?: DirEntry[]): string {
  const list = entries ?? listDir(workspace, rel)
  const payload = list.map((e) => ({ name: e.name, path: e.path, type: e.type, is_dir: e.is_dir ?? null, size: e.size ?? null, mtime_ns: e.mtime_ns === undefined || e.mtime_ns === null ? null : `\u0000int:${e.mtime_ns.toString()}\u0000`, target: e.target ?? null, target_outside_workspace: e.target_outside_workspace ?? null }))
  // A NUL sentinel cannot survive JSON.stringify unescaped in a real name, so only the integer placeholders are unquoted.
  const raw = JSON.stringify(payload.map(sortKeys)).replaceAll(/"\\u0000int:(\d+)\\u0000"/g, '$1')
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}


/** A text read carries `content`/`lines`; a stat-only read and a binary file carry only the size. */
export interface FileContent { path: string; size: number; content?: string; lines?: number; binary?: true; revision?: string }

export class FileTooLargeError extends Error {}
export class HardLinkError extends Error {}

/** Whether `raw` is binary: a NUL byte, or bytes that are not valid UTF-8 (so would not round-trip through a decode). */
export function isBinary(raw: Buffer): boolean {
  return raw.includes(0) || !isUtf8(raw)
}

/** `raw` as UTF-8 text, or null for a binary file. */
export function decodeText(raw: Buffer): string | null {
  return isBinary(raw) ? null : raw.toString('utf8')
}

/** Python `read_file_content`; an Office preview reads its package with `readFileSnapshot`. */
export function readFileContent(workspace: string, rel: string, opts: { statOnly?: boolean; revision?: boolean; denyHardLinks?: boolean } = {}): FileContent {
  if (opts.statOnly) return { path: rel, size: readAnchoredFile(workspace, rel, false, false, opts.denyHardLinks ?? false).size }
  const { raw, stat } = readAnchoredFile(workspace, rel, true, false, opts.denyHardLinks ?? false)
  const file = decodedContent(rel, raw)
  return opts.revision && !file.binary ? { ...file, revision: fileRevision(stat, raw) } : file
}

/** The file's bytes and their revision come from the same anchored descriptor. */
export function readFileSnapshot(workspace: string, rel: string, options?: { denyHardLinks?: boolean }): { bytes: Buffer; revision: string }
export function readFileSnapshot(workspace: string, rel: string, options: { metadataOnLimit: true; denyHardLinks?: boolean }): { bytes: Buffer; revision: string } | { size: number }
export function readFileSnapshot(workspace: string, rel: string, options?: { metadataOnLimit?: true; denyHardLinks?: boolean }): { bytes: Buffer; revision: string } | { size: number } {
  const file = readAnchoredFile(workspace, rel, true, options?.metadataOnLimit ?? false, options?.denyHardLinks ?? false)
  return 'raw' in file ? { bytes: file.raw, revision: fileRevision(file.stat, file.raw) } : file
}

function readAnchoredFile(workspace: string, rel: string, read: false, metadataOnLimit?: boolean, denyHardLinks?: boolean): { size: number }
function readAnchoredFile(workspace: string, rel: string, read: true, metadataOnLimit?: false, denyHardLinks?: boolean): { raw: Buffer; stat: Stats }
function readAnchoredFile(workspace: string, rel: string, read: true, metadataOnLimit: boolean, denyHardLinks?: boolean): { size: number } | { raw: Buffer; stat: Stats }
function readAnchoredFile(workspace: string, rel: string, read: boolean, metadataOnLimit = false, denyHardLinks = false): { size: number } | { raw: Buffer; stat: Stats } {
  const target = safeResolveWs(workspace, rel)
  let st
  try {
    st = statSync(target)
  } catch {
    throw new NotFoundError(`Not a file: ${rel}`)
  }
  if (!st.isFile()) throw new NotFoundError(`Not a file: ${rel}`)
  const fd = openAnchoredFd(workspace, target, { wantDir: false })
  try {
    const fst = fstatSync(fd)
    if (!fst.isFile()) throw new NotFoundError(`Not a file: ${rel}`)
    if (denyHardLinks && fst.nlink > 1) throw new HardLinkError('Path not in allowed location')
    if (!read) return { size: fst.size }
    if (fst.size > MAX_FILE_BYTES) {
      if (metadataOnLimit) return { size: fst.size }
      throw new FileTooLargeError(`File too large (${fst.size} bytes, max ${MAX_FILE_BYTES})`)
    }
    const raw = readFdUpTo(fd, MAX_FILE_BYTES + 1)
    if (raw.length > MAX_FILE_BYTES) {
      if (metadataOnLimit) return { size: fstatSync(fd).size }
      throw new FileTooLargeError(`File exceeds ${MAX_FILE_BYTES} bytes`)
    }
    return { raw, stat: fst }
  } finally {
    closeSync(fd)
  }
}

function decodedContent(rel: string, raw: Buffer): FileContent {
  const content = decodeText(raw)
  if (content === null) return { path: rel, size: raw.length, binary: true }
  const unterminatedLine = content.length > 0 && !content.endsWith('\n') ? 1 : 0
  const lines = (content.match(/\n/g)?.length ?? 0) + unterminatedLine
  return { path: rel, content, size: raw.length, lines }
}

/**
 * Darwin's `/.vol/<dev>/<ino>/<name>` resolves `name` against a directory's inode whatever its pathname now holds, so it
 * stands in for a descriptor-relative open where the chdir fallback cannot run: that one needs a synchronous section.
 */
const INODE_PATHS = process.platform === 'darwin' && (() => {
  try { const root = statSync(sep); return statSync(`/.vol/${root.dev}/${root.ino}`).ino === root.ino } catch { return false }
})()

async function anchoredChild(dir: FileHandle, name: string): Promise<string> {
  if (DESCRIPTOR_PATHS) return fdPath(dir.fd, name)
  const { dev, ino } = await dir.stat({ bigint: true })
  return `/.vol/${dev}/${ino}/${name}`
}

/** `openAnchoredFd` for a file, off the event loop: the same no-follow walk from `/`, holding each directory it crosses. */
async function openAnchoredAsync(target: string): Promise<FileHandle> {
  const parts = target.split(sep).filter(Boolean)
  const leaf = parts.pop()
  if (!leaf) throw new NotFoundError(`Not found: ${target}`)
  let dir = await open(sep, POLICY.traverse)
  try {
    for (const part of parts) {
      const next = await open(await anchoredChild(dir, part), POLICY.traverse)
      await dir.close()
      dir = next
      // `O_PATH | O_NOFOLLOW` can hand back the symlink itself; only a real directory continues the walk.
      if (!(await dir.stat()).isDirectory()) throw new NotFoundError(`Not found: ${target}`)
    }
    return await open(await anchoredChild(dir, leaf), constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } finally {
    await dir.close()
  }
}

/**
 * `readFileContent` off the event loop. `root` is the caller's already resolved root and is never resolved again here, so
 * an ancestor swapped at any point sends the target outside it or fails the walk. Where no descriptor or inode path exists
 * to anchor the walk, the synchronous read does it.
 */
export async function readFileContentAsync(root: string, rel: string): Promise<FileContent> {
  return decodedContent(rel, await readFileUpToAsync(root, rel, MAX_FILE_BYTES))
}

/**
 * The bytes of the regular file `rel` under the resolved `root`, read off the event loop through the anchored walk: a
 * symlink is followed only while it stays inside `root`. A file over `limit` bytes throws `FileTooLargeError`, and with
 * `denyHardLinks` a file with a second link throws `HardLinkError`. Where no descriptor or inode path exists to anchor the
 * walk, the synchronous walk does it.
 */
export async function readFileUpToAsync(root: string, rel: string, limit: number, opts: { denyHardLinks?: boolean } = {}): Promise<Buffer> {
  const refuse = (): NotFoundError => new NotFoundError(`Not a file: ${rel}`)
  if (!POLICY.supported) throw refuse()
  const target = await resolvePathLikePythonAsync(resolve(root, rel))
  if (!isWithin(target, root)) throw new PathTraversalError(`Path traversal blocked: ${rel}`)
  const tooLarge = (size: number): FileTooLargeError => new FileTooLargeError(`File too large (${size} bytes, max ${limit})`)
  if (!DESCRIPTOR_PATHS && !INODE_PATHS) {
    const fd = openAnchoredFd(root, target, { wantDir: false })
    try {
      const opened = fstatSync(fd)
      if (!opened.isFile()) throw refuse()
      if (opts.denyHardLinks && opened.nlink > 1) throw new HardLinkError('Path not in allowed location')
      if (opened.size > limit) throw tooLarge(opened.size)
      return readFdUpTo(fd, limit + 1)
    } finally {
      closeSync(fd)
    }
  }
  let handle: FileHandle
  try { handle = await openAnchoredAsync(target) } catch { throw refuse() }
  try {
    const opened = await handle.stat()
    if (!opened.isFile()) throw refuse()
    if (opts.denyHardLinks && opened.nlink > 1) throw new HardLinkError('Path not in allowed location')
    if (opened.size > limit) throw tooLarge(opened.size)
    return await readHandleUpTo(handle, limit + 1)
  } finally {
    await handle.close()
  }
}

/** `readFdUpTo` for a promise file handle. */
export async function readHandleUpTo(handle: FileHandle, limit: number): Promise<Buffer> {
  const buf = Buffer.alloc(limit)
  let total = 0
  for (let n = 1; n > 0 && total < limit; total += n) ({ bytesRead: n } = await handle.read(buf, total, limit - total, null))
  return buf.subarray(0, total)
}

/** At most `limit` bytes from the descriptor's current offset, whatever its earlier fstat size; fewer only at end of file. */
export function readFdUpTo(fd: number, limit: number): Buffer {
  const buf = Buffer.alloc(limit)
  let total = 0
  for (let n = 1; n > 0 && total < limit; total += n) n = readSync(fd, buf, total, limit - total, null)
  return buf.subarray(0, total)
}
