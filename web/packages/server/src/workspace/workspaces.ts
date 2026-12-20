import { ConfigUnavailable } from '../config/agent-config.js'
import { pyOsError, str } from '../util.js'
/**
 * Workspace registry and trust boundary (Python `api/workspace.py`): per-profile
 * `workspaces.json` / `last_workspace.txt`, blocked system roots, trusted
 * resolution, suggestions, and add-validation. Remote terminal backends
 * (SSH/Docker) resolve through the profile's config.yaml, supplied by a hook.
 */
import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, posix, resolve, sep } from 'node:path'
import type { DocumentBackend } from '../sessions/storage/backend.js'
import { updateDocument } from '../sessions/storage/document.js'
import { expandHome, isWithin, resolvePathLikePython } from './paths.js'
import type { FileAccessErrorKind } from '@maudecode/talaria-web-contracts'

export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const REMOTE_WORKSPACE_UNSUPPORTED_CODE = 'remote_workspace_unsupported'
export const REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE = 'Workspace file operations are only supported for local terminal backends.'

export interface WorkspaceEntry { path: string; name: string }

export interface TerminalConfig { backend?: string; cwd?: string }

export interface WorkspaceDeps {
  /** Global STATE_DIR (default profile state). */
  documents: DocumentBackend
  /** Boot-time default workspace. */
  defaultWorkspace: () => string
  /** Home directory for a logical profile name; throws on an invalid name. */
  profileHome: (profile: string) => string
  /** The active request profile name. */
  activeProfile: () => string
  isRootProfileHome: (home: string) => boolean
  /** `terminal:` block and workspace keys from the profile's config.yaml (checkpoint 7 wires the reader). */
  profileConfig: (profile: string | null) => { terminal?: TerminalConfig | null; workspace?: string; default_workspace?: string } | null
  home?: string
  stateDir?: string
  hermesHome?: string
}

export function isRemoteTerminalBackend(terminal: TerminalConfig | null | undefined): boolean {
  if (!terminal || typeof terminal !== 'object') return false
  const backend = (terminal.backend ?? '').trim().toLowerCase()
  return backend !== '' && backend !== 'local'
}

export function stripSurroundingQuotes(path: string): string {
  const s = path.trim()
  const quote = s.startsWith("'") ? "'" : s.startsWith('"') ? '"' : null
  if (quote && s.length >= 2 && s.endsWith(quote)) return s.slice(1, -1)
  return s
}

const USER_TMP_PREFIXES = ['/var/folders', '/private/var/folders', '/var/tmp', '/private/var/tmp']
const BLOCKED_RAW = ['/etc', '/usr', '/var', '/bin', '/sbin', '/boot', '/proc', '/sys', '/dev', '/lib', '/lib64', '/opt/homebrew', '/System', '/Library']

function normalizePosix(path: string | null | undefined): string | null {
  if (!path) return null
  const raw = path.replace(/\\/g, '/')
  if (!raw.startsWith('/')) return null
  return posix.normalize(raw).replace(/\/+$/, '') || '/'
}
function posixWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root === '/' ? '/' : root + '/')
}

interface BlockedPaths { roots: readonly string[]; exact: ReadonlySet<string>; subtrees: readonly string[] }
let blockedPathsMemo: BlockedPaths | null = null

/** Resolved once per process: every input is a constant system path, and `listDir` checks once per symlink (TAL-1725). */
function blockedPaths(): BlockedPaths {
  if (blockedPathsMemo) return blockedPathsMemo
  const forms = BLOCKED_RAW.map((p) => [p, resolvePathLikePython(p)] as const)
  const resolved = forms.map(([, real]) => real)
  blockedPathsMemo = {
    roots: [...new Set(forms.flat())],
    exact: new Set(['/', '/private/var', ...resolved]),
    subtrees: [...new Set([...resolved, resolvePathLikePython('/private/etc')])],
  }
  return blockedPathsMemo
}

function isBlockedPosixWorkspacePath(raw: string | null | undefined): boolean {
  const candidate = normalizePosix(raw)
  if (candidate === null) return false
  if (candidate === '/') return true
  if (USER_TMP_PREFIXES.some((t) => posixWithin(candidate, t))) return false
  return [...BLOCKED_RAW, '/private/etc', '/private/var'].some((b) => posixWithin(candidate, b))
}

/** Blocked system root check with user-tmp carve-outs (Python `_is_blocked_system_path`); the filesystem root itself is blocked (TAL-2218). */
export function isBlockedSystemPath(candidate: string): boolean {
  if (candidate === '/') return true
  if (USER_TMP_PREFIXES.some((t) => isWithin(candidate, t))) return false
  return blockedPaths().roots.some((b) => isWithin(candidate, b))
}

/** Python `_is_blocked_workspace_path`: compares the raw spelling and the resolved path. */
export function isBlockedWorkspacePath(candidate: string, rawPath?: string | null): boolean {
  let raw: string | null = null
  if (rawPath) {
    const normalized = normalizePosix(rawPath)
    raw = normalized ?? resolve(expandHome(rawPath))
  }
  if (isBlockedPosixWorkspacePath(rawPath || candidate)) return true
  const { roots, exact, subtrees } = blockedPaths()
  if (exact.has(candidate) || (raw !== null && roots.includes(raw))) return true
  for (const tmp of USER_TMP_PREFIXES) if (isWithin(candidate, tmp) || (raw !== null && isWithin(raw, tmp))) return false
  if (raw !== null) for (const blocked of roots) if (isWithin(raw, blocked)) return true
  const allowedPrivateVar = ['/private/var/folders', '/private/var/tmp']
  for (const blocked of subtrees) {
    if (blocked === '/private/var') {
      if (candidate === blocked) return true
      if (allowedPrivateVar.some((a) => isWithin(candidate, a))) continue
      if (isWithin(candidate, blocked)) return true
      continue
    }
    if (isWithin(candidate, blocked)) return true
  }
  return false
}

/** TAL-303: the label every client shows for a workspace: its registered name, else its folder name (the path itself at `/`). */
export function workspaceDisplayName(path: string, entries: readonly WorkspaceEntry[]): string | null {
  if (!path) return null
  return entries.find((w) => w.path === path)?.name || basename(path) || path
}

/**
 * TAL-2141: the Add space folder browser's view of a suggest prefix: each suggestion's last folder and the input value that
 * lists its children, the value one folder up (exactly one, with or without a trailing separator), and the default name.
 */
export function folderBrowse(prefix: string, suggestions: readonly string[], home: string): { folders: { path: string; name: string; target: string }[]; parent: string | null; default_name: string | null } {
  const raw = prefix.trim()
  const stripped = raw.replace(/\/+$/, '')
  const cut = stripped.lastIndexOf('/')
  return {
    folders: suggestions.map((path) => ({ path, name: basename(path) || path, target: path.endsWith('/') ? path : `${path}/` })),
    parent: stripped ? (cut < 0 ? '' : stripped.slice(0, cut + 1)) : null,
    default_name: raw ? basename(expandHome(stripped, home)) || '/' : null,
  }
}

class WorkspaceAuthorityError extends Error {}

export class WorkspaceRegistry {
  readonly home: string
  constructor(readonly deps: WorkspaceDeps) {
    this.home = deps.home ?? homedir()
  }

  private profileHomeParam(profile: string | null): string {
    if (profile === null || profile.trim() === '') return this.deps.profileHome(this.deps.activeProfile())
    const raw = profile.trim()
    if (!PROFILE_NAME_RE.test(raw)) throw new Error(`invalid profile name: ${JSON.stringify(raw)}`)
    return resolvePathLikePython(this.deps.profileHome(raw))
  }

  private profileKey(profile: string | null): string {
    if (profile !== null) {
      if (profile.trim() === 'default') return 'default'
      return this.deps.isRootProfileHome(this.profileHomeParam(profile)) ? 'default' : profile.trim()
    }
    const name = this.deps.activeProfile()
    return name && name !== 'default' ? name : 'default'
  }

  private async readLast(profile: string | null): Promise<string | null> {
    try {
      const value = (await this.deps.documents.get('workspaces', `${this.profileKey(profile)}.last`))?.value
      return typeof value === 'string' ? this.validLastWorkspace(value.trim(), profile, this.remoteTerminalCwd(profile)) : null
    } catch { return null }
  }

  homePath(): string {
    return resolvePathLikePython('~', this.home)
  }

  resolvePath(path: string, profile: string | null = null): string {
    const remote = this.remoteTerminalWorkspaceCandidate(path, profile)
    if (remote !== null) return remote
    return resolvePathLikePython(path, this.home)
  }

  remoteTerminalCwd(profile: string | null): string | null {
    try {
      const cfg = this.deps.profileConfig(profile)
      const terminal = cfg?.terminal
      if (!isRemoteTerminalBackend(terminal)) return null
      const cwd = (terminal?.cwd ?? '').trim()
      return cwd && cwd !== '.' ? cwd : null
    } catch {
      return null
    }
  }

  /** A target-side path under `terminal.cwd` for a remote profile, without a local stat. */
  remoteTerminalWorkspaceCandidate(path: string, profile: string | null = null): string | null {
    const cwd = this.remoteTerminalCwd(profile)
    if (!cwd) return null
    const raw = stripSurroundingQuotes(path).trim()
    if (!raw || raw.includes('\0') || cwd.includes('\0')) return null
    const normalizedRaw = normalizePosix(raw)
    const normalizedCwd = normalizePosix(cwd)
    if (normalizedRaw !== null && normalizedCwd !== null) {
      if (isBlockedWorkspacePath(normalizedRaw, normalizedRaw) || isBlockedWorkspacePath(normalizedCwd, normalizedCwd)) return null
      return posixWithin(normalizedRaw, normalizedCwd) ? normalizedRaw : null
    }
    const candidate = resolvePathLikePython(raw, this.home)
    const base = resolvePathLikePython(cwd, this.home)
    if (isBlockedWorkspacePath(candidate, raw) || isBlockedWorkspacePath(base, cwd)) return null
    return isWithin(candidate, base) ? candidate : null
  }

  profileSupportsLocalIo(profile: string | null = null): boolean {
    try {
      // Python: `get_config_for_profile_home(...) or {}`; a missing config or terminal block means local.
      const cfg = this.deps.profileConfig(profile)
      // Fail closed while a profile's config is still unresolved (null); a missing file resolves to `{}` and means local.
      if (cfg === null) return false
      const terminal = cfg.terminal ?? {}
      if (typeof terminal !== 'object') return false
      return !isRemoteTerminalBackend(terminal)
    } catch {
      return false
    }
  }

  /**
   * Python `get_profile_default_workspace` (`GET /api/profile/active`): a named profile's own last workspace first,
   * never the global one (#5169), then the profile's configured default.
   */
  async profileDefaultWorkspace(profile: string | null = null): Promise<string> {
    if (profile?.trim() && !this.deps.isRootProfileHome(this.profileHomeParam(profile))) {
      const path = await this.readLast(profile)
      if (path) return path
    }
    return this.profileConfigDefaultWorkspace(profile)
  }

  /** Python `_profile_default_workspace`: config.yaml `workspace` / `default_workspace` / `terminal.cwd`, else the live default — never `last_workspace.txt`. */
  profileConfigDefaultWorkspace(profile: string | null = null): string {
    try {
      const cfg = this.deps.profileConfig(profile)
      if (cfg) {
        const terminal = cfg.terminal ?? {}
        const remote = isRemoteTerminalBackend(terminal)
        for (const key of ['workspace', 'default_workspace'] as const) {
          const ws = cfg[key]
          if (ws) {
            if (remote) return ws.trim()
            const p = resolvePathLikePython(ws, this.home)
            if (isDir(p)) return p
          }
        }
        const cwd = (terminal?.cwd ?? '')
        if (cwd && cwd !== '.') {
          if (remote) return cwd.trim()
          const p = resolvePathLikePython(cwd, this.home)
          if (isDir(p)) return p
        }
      }
    } catch {
      /* fall through */
    }
    return resolvePathLikePython(this.deps.defaultWorkspace(), this.home)
  }

  /** `forNames` keeps every entry a profile without local I/O would drop: a label grants no access (TAL-303). */
  private cleanWorkspaceList(workspaces: unknown, profile: string | null, forNames = false): WorkspaceEntry[] {
    const hermesProfiles = resolvePathLikePython(resolve(this.homePath(), '.hermes', 'profiles'))
    const result: WorkspaceEntry[] = []
    // A cold config.yaml cache reads as non-local until its background refresh lands, which would drop every entry.
    const localIo = forNames || this.profileSupportsLocalIo(profile)
    if (!Array.isArray(workspaces)) return result
    for (const w of workspaces) {
      if (!w || typeof w !== 'object') continue
      const entry = w as Record<string, unknown>
      const path = str(entry.path)
      let name = str(entry.name)
      if (!path) continue
      const remote = this.remoteTerminalWorkspaceCandidate(path, profile)
      let p: string
      if (remote !== null) p = remote
      else {
        if (!localIo) continue
        p = resolvePathLikePython(path, this.home)
      }
      if (isWithin(p, hermesProfiles)) {
        try {
          const own = profile !== null ? this.profileHomeParam(profile) : this.deps.profileHome(this.deps.activeProfile())
          if (!isWithin(p, resolvePathLikePython(own))) continue
        } catch {
          continue
        }
      }
      if (name.toLowerCase() === 'default') name = 'Home'
      // TAL-303: every entry carries a label, so no client names a workspace from its path.
      if (!name.trim()) name = basename(p) || p
      result.push({ path: p, name })
    }
    return result
  }

  private configResolved(profile: string | null): boolean {
    try { return this.deps.profileConfig(profile) !== null } catch { return false }
  }

  private requireResolvedConfig(profile: string | null): void {
    if (!this.configResolved(profile)) throw new ConfigUnavailable('config.yaml is unavailable; retry')
  }

  async load(profile: string | null = null): Promise<WorkspaceEntry[]> {
    return (await this.read(profile, false))
  }

  /** TAL-303: the registry as named for display: never rewritten on read, and complete before a profile's config is cached. */
  async entries(profile: string | null = null): Promise<WorkspaceEntry[]> {
    return (await this.read(profile, true))
  }

  private withDefaultWorkspace(entries: WorkspaceEntry[], profile: string | null): WorkspaceEntry[] {
    return entries.length ? entries : [{ path: this.profileConfigDefaultWorkspace(profile), name: 'Home' }]
  }

  private async read(profile: string | null, forNames: boolean): Promise<WorkspaceEntry[]> {
    try {
      const key = `${this.profileKey(profile)}.registry`
      const record = await this.deps.documents.get('workspaces', key)
      if (record) {
        const resolved = this.configResolved(profile)
        const cleaned = this.cleanWorkspaceList(record.value, profile, forNames)
        if (!forNames && resolved && this.configResolved(profile) && Array.isArray(record.value) && cleaned.length !== record.value.length) {
          try { await this.deps.documents.put('workspaces', key, cleaned, record.revision) } catch { /* next read reconciles a competing edit */ }
        }
        return this.withDefaultWorkspace(cleaned, profile)
      }
    } catch {
      // Malformed or unavailable registry falls back to the profile default.
    }
    return this.withDefaultWorkspace([], profile)
  }

  async edit(profile: string | null, apply: (entries: WorkspaceEntry[]) => WorkspaceEntry[] | Promise<WorkspaceEntry[]>): Promise<WorkspaceEntry[]> {
    this.requireResolvedConfig(profile)
    const key = `${this.profileKey(profile)}.registry`
    return updateDocument(this.deps.documents, 'workspaces', key, async (value) => {
      this.requireResolvedConfig(profile)
      const entries = this.withDefaultWorkspace(this.cleanWorkspaceList(value, profile), profile)
      const updated = await apply(entries)
      this.requireResolvedConfig(profile)
      return { value: updated, result: updated }
    })
  }

  private validLastWorkspace(raw: string, profile: string | null, remoteCwd: string | null): string | null {
    if (!raw) return null
    if (remoteCwd) return this.remoteTerminalWorkspaceCandidate(raw, profile) !== null ? raw : null
    return isDir(raw) ? raw : null
  }

  /** Profile `last_workspace.txt` -> profile config -> live default (never the global file). */
  async profileDefaultWorkspaceForBoot(profile: string | null = null): Promise<string> {
    return await this.readLast(profile) ?? this.profileConfigDefaultWorkspace(profile)
  }

  async lastWorkspace(profile: string | null = null): Promise<string> {
    const path = await this.readLast(profile)
    if (path) return path
    let globalAllowed = false
    if (profile === null) globalAllowed = ['', 'default'].includes(this.deps.activeProfile())
    else if (profile.trim() === 'default') globalAllowed = true
    else { try { globalAllowed = this.deps.isRootProfileHome(this.profileHomeParam(profile)) } catch { /* invalid profile */ } }
    if (globalAllowed) {
      try {
        const value = (await this.deps.documents.get('workspaces', 'default.last'))?.value
        const global = typeof value === 'string' ? this.validLastWorkspace(value.trim(), profile, this.remoteTerminalCwd(profile)) : null
        if (global) return global
      } catch { /* fall back to profile configuration */ }
    }
    return this.profileConfigDefaultWorkspace(profile)
  }

  async setLastWorkspace(path: string, profile: string | null = null): Promise<void> {
    try { await updateDocument(this.deps.documents, 'workspaces', `${this.profileKey(profile)}.last`, () => ({ value: path, result: undefined })) } catch { /* legacy best effort */ }
  }

  /** Python `_workspace_access_error`. */
  accessError(candidate: string, missingLabel = 'Path does not exist'): string | null {
    let st
    try {
      st = statSync(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return `${missingLabel}: ${candidate}`
      if (accessErrorKind(error) === 'forbidden') {
        return `Cannot access path: ${candidate}. The server process could not inspect this directory (${pyOsError(error, candidate)}). On macOS, grant Full Disk Access or Files and Folders permission to the Hermes/WebUI app or server process, then try again.`
      }
      return `Cannot access path: ${candidate}. The server process could not inspect this path (${pyOsError(error, candidate)}).`
    }
    if (!st.isDirectory()) return `Path is not a directory: ${candidate}`
    return null
  }

  async trustedRoots(profile: string | null = null): Promise<string[]> {
    const roots: string[] = []
    const add = (candidate: string | null | undefined) => {
      if (!candidate) return
      let p: string
      try { p = this.resolvePath(candidate) } catch { return }
      if (!isDir(p)) return
      if (isBlockedWorkspacePath(p, candidate)) return
      if (!roots.includes(p)) roots.push(p)
    }
    add(this.homePath())
    add(this.deps.defaultWorkspace())
    for (const w of (await this.load(profile))) add(w.path)
    roots.sort((a, b) => a.length - b.length)
    return roots
  }

  /** Directory suggestions under trusted roots only (Python `list_workspace_suggestions`). */
  async suggest(prefix = '', limit = 12, profile: string | null = null): Promise<string[]> {
    if (!this.profileSupportsLocalIo(profile)) return []
    const roots = (await this.trustedRoots(profile))
    if (!roots.length) return []
    const raw = prefix.trim()
    if (!raw) return roots.slice(0, limit)
    let target: string
    if (raw.startsWith('~')) target = expandHome(raw, this.home)
    else if (isAbsolute(raw)) target = raw
    else target = resolve(this.homePath(), raw)
    let matchTarget: string
    try { matchTarget = resolvePathLikePython(target, this.home) } catch { matchTarget = target }
    const normalizedLower = matchTarget.toLowerCase()
    const preserveTilde = raw.startsWith('~')
    const homeRoot = preserveTilde ? this.homePath() : null
    const suggestions: string[] = []
    const format = (p: string): string => {
      if (preserveTilde && homeRoot !== null) {
        const real = resolvePathLikePython(p)
        if (real === homeRoot) return '~'
        if (isWithin(real, homeRoot)) return '~/' + real.slice(homeRoot.length + 1).split(sep).join('/')
      }
      return p
    }
    const add = (p: string) => { const v = format(p); if (!suggestions.includes(v)) suggestions.push(v) }
    for (const root of roots) if (root.toLowerCase().startsWith(normalizedLower)) add(root)
    const inRoot = roots.filter((root) => matchTarget === root || matchTarget.startsWith(root + sep))
    if (!inRoot.length) return suggestions.slice(0, limit)
    const anchor = inRoot.reduce((a, b) => (b.length > a.length ? b : a))
    const endsWithSep = raw.endsWith(sep) || raw.endsWith('/')
    const parent = endsWithSep ? target : resolve(target, '..')
    const leaf = endsWithSep ? '' : basename(target)
    const showHidden = leaf.startsWith('.')
    let parentResolved: string
    try { parentResolved = resolvePathLikePython(parent, this.home) } catch { return suggestions.slice(0, limit) }
    if (!isDir(parentResolved) || !isWithin(parentResolved, anchor)) return suggestions.slice(0, limit)
    const leafLower = leaf.toLowerCase()
    let children: string[]
    try { children = readdirSync(parentResolved).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())) } catch { return suggestions.slice(0, limit) }
    for (const child of children) {
      const full = resolve(parentResolved, child)
      if (!isDir(full)) continue
      if (child.startsWith('.') && !showHidden) continue
      if (leafLower && !child.toLowerCase().startsWith(leafLower)) continue
      add(resolvePathLikePython(full))
      if (suggestions.length >= limit) break
    }
    return suggestions.slice(0, limit)
  }

  private outside(candidate: string): Error {
    return new WorkspaceAuthorityError(`Path is outside the allowed workspace roots: ${candidate}`)
  }

  isInWebState(path: string): boolean {
    return !!this.deps.stateDir && isWithin(resolvePathLikePython(path, this.home), resolvePathLikePython(this.deps.stateDir, this.home))
  }

  containsWebState(path: string): boolean {
    return !!this.deps.stateDir && isWithin(resolvePathLikePython(this.deps.stateDir, this.home), resolvePathLikePython(path, this.home))
  }

  /**
   * TAL-2200: a resolved path a non-owner may never work in or read through — one containing `$HOME`, or overlapping
   * Hermes home, Web state or `~/.ssh`. Workspace authority and non-owner escape grants (TAL-2586) both use it.
   */
  protectedFromNonOwner(path: string): boolean {
    const home = this.homePath()
    const roots = [this.deps.hermesHome, this.deps.stateDir, resolve(home, '.ssh')]
      .filter((root): root is string => !!root)
      .map((root) => resolvePathLikePython(root, this.home))
    return isWithin(home, path) || roots.some((root) => isWithin(path, root) || isWithin(root, path))
  }

  private async assertWorkspaceAuthority(candidate: string, profile: string | null, serverOwner: boolean, entries?: readonly WorkspaceEntry[]): Promise<void> {
    if (this.isInWebState(candidate)) throw this.outside(candidate)
    if (serverOwner) return
    if (this.protectedFromNonOwner(candidate)) throw this.outside(candidate)

    const saved = entries ?? await this.entries(profile)
    const roots = [this.deps.defaultWorkspace(), this.profileConfigDefaultWorkspace(profile), ...saved.map((entry) => entry.path)]
    if (!roots.some((path) => {
      const root = this.resolvePath(path, profile)
      return !this.protectedFromNonOwner(root) && isWithin(candidate, root)
    })) throw this.outside(candidate)
  }

  /** Python `resolve_trusted_workspace`: home, saved list, or under the boot default. */
  async resolveTrusted(path: string | null | undefined, profile: string | null, serverOwner: boolean, options?: { localIo?: boolean }): Promise<string> {
    const localIo = options?.localIo ?? this.profileSupportsLocalIo(profile)
    if (!path) {
      if (!localIo) {
        const remote = this.remoteTerminalWorkspaceCandidate(this.profileConfigDefaultWorkspace(profile), profile)
        if (remote === null) throw new Error('Remote terminal workspace is not configured')
        return remote
      }
      path = serverOwner ? this.deps.defaultWorkspace() : this.profileConfigDefaultWorkspace(profile)
    }
    if (!options?.localIo) {
      const remote = this.remoteTerminalWorkspaceCandidate(path, profile)
      if (remote !== null) return remote
      if (!localIo) {
        this.rejectBlockedRemote(path)
        throw new Error('Path is outside the configured remote terminal workspace')
      }
    }
    const candidate = this.resolvePath(path, profile)
    await this.assertWorkspaceAuthority(candidate, profile, serverOwner)
    const accessError = this.accessError(candidate)
    if (accessError) throw new Error(accessError)
    if (!serverOwner) return candidate
    const home = this.homePath()
    if (home !== '/' && isWithin(candidate, home)) return candidate
    if (isBlockedWorkspacePath(candidate, path)) throw new Error(`Path points to a system directory: ${candidate}`)
    try {
      const saved = new Set((await (options?.localIo ? this.entries(profile) : this.load(profile))).map((w) => this.resolvePath(w.path, profile)))
      if (saved.has(candidate)) return candidate
    } catch { /* ignore */ }
    const bootDefault = resolvePathLikePython(this.deps.defaultWorkspace(), this.home)
    if (isWithin(candidate, bootDefault)) return candidate
    throw new Error(`Path is outside the user home directory, not in the saved workspace list, and not under the default workspace: ${candidate}. Add it via Settings → Workspaces first.`)
  }

  private rejectBlockedRemote(path: string): void {
    const raw = stripSurroundingQuotes(path).trim()
    const normalized = normalizePosix(raw)
    const candidate = normalized ?? raw
    if (isBlockedWorkspacePath(candidate, raw)) throw new Error(`Path points to a system directory: ${candidate}`)
  }

  /** Recover only a genuinely missing implicit workspace (Python `resolve_implicit_workspace_with_recovery`). */
  async resolveImplicitWithRecovery(candidate: string | null | undefined, fallback: (profile: string | null) => string | Promise<string>, profile: string | null, serverOwner: boolean): Promise<[string, boolean]> {
    try {
      return [(await this.resolveTrusted(candidate, profile, serverOwner)), false]
    } catch (original) {
      if (!candidate || original instanceof WorkspaceAuthorityError) throw original
      let terminal: TerminalConfig | null | undefined
      try {
        terminal = this.deps.profileConfig(profile)?.terminal
      } catch {
        throw original
      }
      if (isRemoteTerminalBackend(terminal)) throw original
      const local = this.resolvePath(candidate, profile)
      try {
        statSync(local)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [(await this.resolveTrusted((await fallback(profile)), profile, serverOwner)), true]
        throw original
      }
      throw original
    }
  }

  /** Less strict than `resolveTrusted`: explicit user intent to register (Python `validate_workspace_to_add`). */
  async validateToAdd(path: string, profile: string | null, serverOwner: boolean, options: { allowMissing?: boolean; entries?: readonly WorkspaceEntry[] } = {}): Promise<string> {
    const cleaned = stripSurroundingQuotes(path)
    const remote = this.remoteTerminalWorkspaceCandidate(cleaned, profile)
    if (remote !== null) return remote
    if (!this.profileSupportsLocalIo(profile)) {
      this.rejectBlockedRemote(cleaned)
      throw new Error('Path is outside the configured remote terminal workspace')
    }
    const candidate = this.resolvePath(cleaned, profile)
    await this.assertWorkspaceAuthority(candidate, profile, serverOwner, options.entries)
    if (!options.allowMissing) {
      const accessError = this.accessError(candidate)
      if (accessError) throw new Error(accessError)
    }
    const home = this.homePath()
    if (home !== '/' && isWithin(candidate, home)) return candidate
    if (isBlockedWorkspacePath(candidate, cleaned)) throw new Error(`Path points to a system directory: ${candidate}`)
    return candidate
  }
}

/**
 * TAL-2652: the access-error kind a failed stat or open names, shared by `accessError` and the byte routes' open
 * (`openServedFile`) so a file's preview, bytes and access verdict agree. Null for a failure that is not about access.
 */
export function accessErrorKind(error: unknown): FileAccessErrorKind | null {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EACCES' || code === 'EPERM') return 'forbidden'
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP') return 'not_found'
  return null
}

/** TAL-2652: the kind a byte or file route's refusal status names. */
export function accessStatusKind(status: number): FileAccessErrorKind | null {
  return status === 403 ? 'forbidden' : status === 404 ? 'not_found' : null
}

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
