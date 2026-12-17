/**
 * Release identity: the stamped `<webRoot>/_release.json` (written by
 * `scripts/stamp-release.py`), the sidecar Agent pin, supported contract versions
 * (`<webRoot>/contract_versions.json`), the process-lifetime version string, and the
 * installed release's What's New announcement (`<webRoot>/_whats_new.json`, TAL-1616).
 */
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { gitNotFound, usableGit } from './workspace/git-executable.js'
import { ReleaseInfoSchema, WhatsNewAnnouncementSchema, type ReleaseInfo, type WhatsNewAnnouncement, type WhatsNewState } from '@maudecode/talaria-web-contracts'

const SHA_RE = /^[a-f0-9]{40}$/

export interface ReleaseSources {
  /** `web/` root (or the installed package root): owns `sidecar/agent_dependency.json` and `contract_versions.json`. */
  webRoot: string
  releaseFile?: string
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

export function compatibleAgent(webRoot: string): ReleaseInfo['compatibleAgent'] {
  const agent = readJson(resolve(webRoot, 'sidecar', 'agent_dependency.json'))
  const x = agent['x-talaria'] as Record<string, unknown>
  const services = agent.services as Record<string, Record<string, unknown>>
  return { ...x, image: services['hermes-agent']?.image } as ReleaseInfo['compatibleAgent']
}

export interface SupportedAgent { releaseTag: string; version: string; sourceRevision: string }

/** An Agent window's `releases` records; anything invalid proves nothing, so it is empty. */
export function agentWindow(releases: unknown): SupportedAgent[] {
  if (!Array.isArray(releases)) return []
  const records = releases.map((r: unknown) => {
    const record = r && typeof r === 'object' ? r as Record<string, unknown> : {}
    return { releaseTag: record.releaseTag, version: record.version, sourceRevision: record.sourceRevision }
  })
  return records.every((r) => typeof r.releaseTag === 'string' && r.releaseTag !== '' && typeof r.version === 'string' && r.version !== '' && typeof r.sourceRevision === 'string' && SHA_RE.test(r.sourceRevision))
    ? records as SupportedAgent[] : []
}

/** TAL-349's verified Agent window (`sidecar/agent_support.json`); a missing, unreadable or invalid record proves nothing, so it is empty. */
export function supportedAgents(webRoot: string): SupportedAgent[] {
  try { return agentWindow(readJson(resolve(webRoot, 'sidecar', 'agent_support.json')).releases) } catch { return [] }
}

/** One Agent revision's support against the verified window (TAL-946, TAL-2833). */
export type AgentSupport = 'supported' | 'unchecked' | 'unsupported'
/** One-line wording for a revision's support; `unsupported` is worded with its versions by `installedAgentSupport`. */
export const SUPPORT_LABELS = { supported: 'Supported', unchecked: 'Not tested with this Talaria' } as const

/** Compares two `X.Y.Z` versions: negative when `a` is older, positive when newer. */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return Math.sign((x[i] ?? 0) - (y[i] ?? 0))
  return 0
}
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/

/**
 * TAL-2833: the installed Agent against the verified window. `supported` is an exact window revision; `unsupported`
 * a release older than the window's oldest, which this Talaria no longer runs against but still updates from;
 * anything else (newer, untagged, unreadable) stays `unchecked`. `label` is the installed row's one-line note,
 * `reason` the sentence that explains why provider data is unavailable on an `unsupported` Agent, and `range` the window it names.
 */
export function installedAgentSupport(window: readonly SupportedAgent[], revision: unknown, version: unknown): { support: AgentSupport; label: string | null; reason: string | null; range: string | null } {
  if (typeof revision === 'string' && window.some((agent) => agent.sourceRevision === revision)) return { support: 'supported', label: null, reason: null, range: null }
  const installed = typeof version === 'string' ? version.trim().replace(/^v/, '') : ''
  const versions = window.map((agent) => agent.version).filter((v) => RELEASE_VERSION.test(v)).sort(compareVersions)
  const oldest = versions[0], newest = versions.at(-1)
  if (RELEASE_VERSION.test(installed) && oldest && newest && compareVersions(installed, oldest) < 0) {
    const range = oldest === newest ? `v${oldest}` : `v${oldest}–v${newest}`
    return { support: 'unsupported', label: `Unsupported: needs ${range}`, range,
      reason: `Hermes Agent v${installed} is older than this Talaria supports (${range}). Update the Agent.` }
  }
  return { support: 'unchecked', label: SUPPORT_LABELS.unchecked, reason: null, range: null }
}

export function supportedContracts(webRoot: string): ReleaseInfo['contracts'] {
  const c = readJson(resolve(webRoot, 'contract_versions.json')) as Record<string, Record<string, number>>
  return { appWeb: [c.appWeb?.fixtureVersion ?? 0], webRelay: [c.webRelay?.protocolVersion ?? 0] }
}

export function developmentInfo(webRoot: string): ReleaseInfo {
  return { tag: null, version: 'development', sourceRevision: null, releaseSet: null, contracts: supportedContracts(webRoot), compatibleAgent: compatibleAgent(webRoot) }
}

export function validateReleaseInfo(metadata: unknown, webRoot: string): ReleaseInfo {
  const fields = ['tag', 'version', 'sourceRevision', 'releaseSet', 'contracts', 'compatibleAgent']
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Invalid Web release metadata fields')
  const m = metadata as Record<string, unknown>
  const keys = Object.keys(m).sort()
  if (keys.join(',') !== [...fields].sort().join(',')) throw new Error('Invalid Web release metadata fields')
  for (const key of ['sourceRevision', 'releaseSet']) {
    if (typeof m[key] !== 'string' || !SHA_RE.test(m[key])) throw new Error(`Web ${key} must be an immutable commit`)
  }
  if (m.sourceRevision !== m.releaseSet) throw new Error('Web release-set identity must match its source')
  // An Experimental package is `X.Y.Z-exp.<12-hex source>` under a web-exp tag (TAL-343).
  const experimental = typeof m.version === 'string' && typeof m.tag === 'string' && m.tag.startsWith('web-exp-v') && m.version.endsWith(`-exp.${String(m.sourceRevision).slice(0, 12)}`)
  if (typeof m.version !== 'string' || !(experimental ? /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-exp\.[a-f0-9]{12}$/ : /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/).test(m.version)) throw new Error('Web release version must be X.Y.Z')
  if (m.tag !== `web-v${m.version}` && m.tag !== `web-exp-v${m.version}`) throw new Error('Web release tag must match its namespaced version')
  if (JSON.stringify(m.contracts) !== JSON.stringify(supportedContracts(webRoot)) || JSON.stringify(m.compatibleAgent) !== JSON.stringify(compatibleAgent(webRoot))) {
    throw new Error('Web release metadata disagrees with its packaged contracts or Agent pin')
  }
  return ReleaseInfoSchema.parse(m)
}

/** Development build identity runs only a usable Git (TAL-2793); none fails like a missing one. */
function gitSync(args: string[], options: Omit<ExecFileSyncOptionsWithStringEncoding, 'encoding'>): string {
  const git = usableGit()
  if (!git) throw gitNotFound()
  return execFileSync(git, args, { ...options, encoding: 'utf8' })
}

export function checkoutRevision(root: string): string | null {
  try {
    const head = gitSync(['-C', root, 'rev-parse', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim()
    return SHA_RE.test(head) ? head : null
  } catch {
    return null
  }
}

const checkoutMarker = (webRoot: string): string | undefined => [resolve(webRoot, '.git'), resolve(webRoot, '..', '.git')].find((m) => existsSync(m))

export function loadReleaseInfo(sources: ReleaseSources, opts: { verifyCheckout?: boolean } = {}): ReleaseInfo {
  const file = sources.releaseFile ?? resolve(sources.webRoot, '_release.json')
  let metadata: ReleaseInfo
  try {
    metadata = validateReleaseInfo(readJson(file), sources.webRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return developmentInfo(sources.webRoot)
    throw error
  }
  const webRoot = dirname(file)
  if ((opts.verifyCheckout ?? true) && checkoutMarker(webRoot) && checkoutRevision(webRoot) !== metadata.sourceRevision) {
    return developmentInfo(sources.webRoot)
  }
  return metadata
}

/** `-dirty-<sha1(diff)[:8]>` for changed Web content (a cache fingerprint), else ``. */
function dirtySuffix(webRoot: string): string {
  // A version lookup must not refresh the whole Git index behind a Web-only pathspec.
  const gitDiff = ['-C', webRoot, '-c', 'diff.autoRefreshIndex=false', 'diff']
  try {
    gitSync([...gitDiff, '--quiet', 'HEAD', '--', '.'], { stdio: 'ignore', timeout: 1000 })
    return ''
  } catch (error) {
    if ((error as { status?: number }).status !== 1) return ''
  }
  try {
    const diff = gitSync([...gitDiff, '--binary', 'HEAD', '--', '.'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000, maxBuffer: 64 * 1024 * 1024 })
    if (diff) return `-dirty-${createHash('sha1').update(diff, 'utf8').digest('hex').slice(0, 8)}`
  } catch {
    /* fall through */
  }
  return '-dirty'
}

/** Stamped tag, else a `web-v*` git describe, else the package version, else `unknown`. */
export function detectWebuiVersion(release: ReleaseInfo, webRoot: string, packageVersion?: string): string {
  if (release.tag) return release.tag
  try {
    const out = gitSync(
      ['-C', webRoot, 'describe', '--tags', '--always', '--abbrev=7', '--match', 'web-v[0-9]*', '--match', 'web-exp-v[0-9]*'],
      { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
    ).trim()
    if (out) return out + dirtySuffix(webRoot)
  } catch {
    /* not a checkout */
  }
  if (packageVersion && packageVersion !== '0.0.0') return packageVersion.startsWith('web-') ? packageVersion : `web-v${packageVersion}`
  return 'unknown'
}

/**
 * A stat signature of what decides `git describe`, read without spawning git: HEAD, packed refs, and the loose tag
 * directory `git fetch` adds new tags to. A linked worktree keeps HEAD in its own gitdir and shares the rest through
 * `commondir`. Empty outside a checkout; null when unreadable. Working-tree edits are not inputs, so a dirty suffix
 * refreshes with the next signature change.
 */
function describeInputs(webRoot: string): string | null {
  const marker = checkoutMarker(webRoot)
  if (!marker) return ''
  try {
    const gitDir = statSync(marker).isDirectory() ? marker : resolve(dirname(marker), readFileSync(marker, 'utf8').replace(/^gitdir:/, '').trim())
    const shared = existsSync(join(gitDir, 'commondir')) ? resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()) : gitDir
    return [join(gitDir, 'HEAD'), join(shared, 'packed-refs'), join(shared, 'refs', 'tags')].map((path) => {
      const stat = statSync(path, { throwIfNoEntry: false })
      return stat ? `${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeMs)}` : '-'
    }).join('|')
  } catch {
    return null
  }
}

/** `read`, run again only once `describeInputs` changed (TAL-1692): describing a checkout costs synchronous git spawns on the event loop. */
export function whenDescribeInputsChange(webRoot: string, read: () => void): () => void {
  let seen: string | null = null
  return () => {
    const inputs = describeInputs(webRoot)
    if (inputs !== null && inputs === seen) return
    seen = inputs
    read()
  }
}

/**
 * The installed release's What's New announcement, or null: absent, malformed, or generated for another component,
 * version or source than the release this server runs. A bad payload stays quiet rather than failing startup.
 */
export function loadWhatsNew(webRoot: string, release: ReleaseInfo): WhatsNewAnnouncement | null {
  try {
    const parsed = WhatsNewAnnouncementSchema.safeParse(readJson(resolve(webRoot, '_whats_new.json')))
    const announcement = parsed.success ? parsed.data : null
    return announcement?.component === 'web' && release.sourceRevision !== null && announcement.version === release.version
      && announcement.sourceCommit === release.sourceRevision ? announcement : null
  } catch {
    return null
  }
}

const ROW_TOKEN_RE = /^web:rows:((?:TAL-[1-9][0-9]*-[1-9][0-9]*)(?:,TAL-[1-9][0-9]*-[1-9][0-9]*)*)?$/
const LEGACY_TOKEN_RE = /^web:(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/
const TOKEN_IDS = 64
const TOKEN_CHARS = 1024

/** The acknowledged row ids in `observed`; a legacy release token acknowledges none, an unreadable one is null. */
function acknowledgedRows(observed: string | undefined): string[] | null {
  if (observed !== undefined && LEGACY_TOKEN_RE.test(observed)) return []
  const match = ROW_TOKEN_RE.exec(observed ?? '')
  return match === null ? null : match[1]?.split(',') ?? []
}

/** The token for `prior` plus `added` ids, newest last, keeping only the most recent that fit the contract's limits. */
function rowToken(prior: readonly string[], added: readonly string[]): string {
  const ids = [...prior.filter((id) => !added.includes(id)), ...added]
  let token = `web:rows:${ids.join(',')}`
  while (ids.length > TOKEN_IDS || token.length > TOKEN_CHARS) {
    ids.shift()
    token = `web:rows:${ids.join(',')}`
  }
  return token
}

/**
 * Whether one tab presents `announcement` now (TAL-1616, TAL-1981). A browser's observation token lists the row ids
 * it acknowledged. The first observation is quiet and records every packaged row; afterwards the packaged rows it has
 * not acknowledged are presented once, whatever the release version, so Experimental builds of one X.Y.Z and skipped
 * releases announce their new rows. A legacy `web:X.Y.Z` token acknowledges no row. A tab whose loaded bundle is not
 * the build this server serves (a stale UI, or no verifiable build) neither presents nor records anything. `observed`
 * is compared, never trusted as release identity.
 */
export function whatsNewState(announcement: WhatsNewAnnouncement | null, release: ReleaseInfo, observed: string | undefined, loadedBuild: string | undefined, currentBuild: string | null): WhatsNewState {
  const quiet = { announcement, presentation: null, eligible: false, observation: null, acknowledgement: null }
  if (release.sourceRevision === null || !currentBuild || loadedBuild !== currentBuild) return quiet
  const packaged = announcement?.rows.map((row) => row.id) ?? []
  const prior = acknowledgedRows(observed)
  const unseen = prior === null ? [] : announcement?.rows.filter((row) => !prior.includes(row.id)) ?? []
  if (announcement && unseen.length > 0) {
    return { ...quiet, presentation: { ...announcement, rows: unseen }, eligible: true, acknowledgement: rowToken(prior ?? [], packaged) }
  }
  // Prior ids are kept, so a rollback or a release without rows never re-presents a row the browser acknowledged.
  return { ...quiet, observation: rowToken(prior ?? [], packaged) }
}
