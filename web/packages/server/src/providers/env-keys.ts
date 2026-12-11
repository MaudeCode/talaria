/**
 * Server-owned profile environment-key catalog and CRUD (TAL-2660).
 *
 * The sidecar (`config.env_catalog`) supplies Agent metadata, channel ownership,
 * managed locks and writer denylist without ever returning secret values. This
 * module merges the profile's own `.env` and process environment, computes
 * ordered sections, labels, display masks and edit/removal capabilities, and
 * routes every write through the shared `writeRuntimeCredential` boundary.
 */
import type {
  EnvKeyDeleteInput,
  EnvKeyDeleteResult,
  EnvKeyItem,
  EnvKeyMutationResult,
  EnvKeySection,
  EnvKeySectionId,
  EnvKeySetInput,
  EnvKeySource,
  EnvKeysList,
  EnvKeysListInput,
  SidecarResult,
} from '@maudecode/talaria-web-contracts'
import { LEGACY_WEB_ENV_PREFIX } from '../config.js'
import { homeDotenvKeys } from '../cli/dotenv.js'
import { activeProfileName, ensureTrustedAuthSession, profilesMatch, sessionCanManageServer } from '../auth/gate.js'
import type { RequestContext } from '../http/context.js'
import { HttpError } from '../api/router.js'
import { validateProfileName } from '../profiles/profiles.js'
import { EnvWriteError } from './env-file.js'
import { readDotenvFile, RuntimeCredentialError, writeRuntimeCredential } from './runtime-env.js'
import { SidecarError } from '../sidecar/client.js'
import { resolvePathLikePythonAsync } from '../workspace/paths.js'
import { str } from '../util.js'

type EnvCatalogResult = SidecarResult<'config.env_catalog'>
type EnvCatalogEntry = EnvCatalogResult['entries'][number]

const ENV_KEY_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const READONLY_ENV_KEYS = new Set(['UID', 'GID', 'EUID', 'EGID', 'PPID'])
const OPERATOR_ENV_PREFIXES = ['TALARIA_WEB_', LEGACY_WEB_ENV_PREFIX, 'WEBUI_'] as const
const DISPLAY_MASK_MARKERS = new Set(['***', '••••', '[redacted]', '<redacted>', '(redacted)', 'redacted'])
const PASSWORD_NAME_RE = /(?:^|_)(?:password|passwd|passphrase)$/i
const ELLIPSIS_MASK_RE = /^\S{0,8}(?:\.\.\.|…)(?:\S{4})?$/
const STARS_MASK_RE = /^\*{3,}\S{0,4}$/
const BULLETS_MASK_RE = /^•{3,}\S{0,4}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g
const UNWRITABLE_VALUE_RE = /[^\x21-\x7e]|[#"']/

const SECTION_ORDER: readonly { id: EnvKeySectionId; label: string }[] = [
  { id: 'provider', label: 'Providers' },
  { id: 'tool', label: 'Tools' },
  { id: 'skill', label: 'Skills' },
  { id: 'setting', label: 'Settings' },
  { id: 'custom', label: 'Custom' },
]

const ACRONYMS: Record<string, string> = {
  AI: 'AI', API: 'API', AWS: 'AWS', CLI: 'CLI', CN: 'CN', DB: 'DB', DNS: 'DNS', E2B: 'E2B',
  GCP: 'GCP', GLM: 'GLM', GMI: 'GMI', HF: 'HF', HTTP: 'HTTP', HTTPS: 'HTTPS', ID: 'ID', IP: 'IP',
  JSON: 'JSON', JWT: 'JWT', LLM: 'LLM', MCP: 'MCP', OAUTH: 'OAuth', OK: 'OK', S3: 'S3', SDK: 'SDK',
  SQL: 'SQL', SSH: 'SSH', SSL: 'SSL', STT: 'STT', TLS: 'TLS', TTS: 'TTS', UI: 'UI', URL: 'URL', XAI: 'xAI',
  OPENAI: 'OpenAI', OPENROUTER: 'OpenRouter', MINIMAX: 'MiniMax', DEEPSEEK: 'DeepSeek',
}

/** Display-only mask matching Agent `mask_secret` (4 head / 4 tail with 12-char floor, else `***`). */
export function maskEnvValue(value: string | null | undefined): string | null {
  if (!value) return null
  const clean = value.replace(CONTROL_CHAR_RE, '').trim()
  if (!clean) return null
  return clean.length < 12 ? '***' : `${clean.slice(0, 4)}...${clean.slice(-4)}`
}

/** True when `value` is a display-mask sentinel or redacted preview that must never overwrite a secret. */
export function isDisplayMaskSentinel(key: string, value: string, currentValue: string | null): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  const lowered = trimmed.toLowerCase()
  if (lowered.startsWith('«redacted') || lowered.startsWith('[redacted') || DISPLAY_MASK_MARKERS.has(lowered)) return true
  if (currentValue !== null && trimmed === maskEnvValue(currentValue)) return true
  if (PASSWORD_NAME_RE.test(key)) return false
  return STARS_MASK_RE.test(trimmed) || BULLETS_MASK_RE.test(trimmed) || ELLIPSIS_MASK_RE.test(trimmed)
}

function isOperatorOwnedKey(key: string): boolean {
  return READONLY_ENV_KEYS.has(key) || OPERATOR_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
}

function isDenylistedKey(key: string, catalog: EnvCatalogResult): boolean {
  return catalog.denylisted_keys.includes(key) || catalog.denylisted_prefixes.some((prefix) => key.startsWith(prefix))
}

function isChannelManagedKey(key: string, catalog: EnvCatalogResult, entry?: EnvCatalogEntry): boolean {
  if (entry?.channel_managed) return true
  return catalog.channel_managed_keys.includes(key) || catalog.channel_managed_prefixes.some((prefix) => key.startsWith(prefix))
}

function validateEnvKeyName(raw: string): string {
  const key = raw.trim()
  if (!key || !ENV_KEY_NAME_RE.test(key)) {
    throw new HttpError(400, `Invalid environment variable name: ${JSON.stringify(raw)}`)
  }
  return key
}

function humanizeKeyName(key: string): string {
  return key
    .split('_')
    .filter(Boolean)
    .map((part) => {
      const upper = part.toUpperCase()
      return ACRONYMS[upper] ?? `${upper.slice(0, 1)}${upper.slice(1).toLowerCase()}`
    })
    .join(' ')
}

function formatEnvKeyLabel(key: string, entry?: EnvCatalogEntry): string {
  const providerLabel = entry?.provider_label?.trim()
  if (providerLabel) {
    if (key.endsWith('_BASE_URL')) return `${providerLabel} Base URL`
    if (key.endsWith('_API_KEY')) return `${providerLabel} API Key`
    if (key.endsWith('_TOKEN')) return `${providerLabel} Token`
    if (key.endsWith('_SECRET')) return `${providerLabel} Secret`
    return `${providerLabel} (${key})`
  }
  return humanizeKeyName(key)
}

function sectionForEntry(entry?: EnvCatalogEntry): EnvKeySectionId {
  if (!entry) return 'custom'
  switch (entry.category) {
    case 'provider': return 'provider'
    case 'tool': return 'tool'
    case 'skill': return 'skill'
    case 'setting':
    case 'messaging': // Cross-cutting non-channel gateway keys (e.g. GATEWAY_PROXY_KEY) land under Settings.
      return 'setting'
    default:
      return entry.provider ? 'provider' : 'setting'
  }
}

interface ResolvedEnvProfile {
  profile: string
  profileHome: string
  isLaunchProfile: boolean
  canManage: boolean
  release: () => void
}

async function resolveEnvKeysProfile(
  ctx: RequestContext,
  requestedProfile: string | undefined,
  opts: { write: boolean },
): Promise<ResolvedEnvProfile> {
  const active = activeProfileName(ctx)
  const requested = requestedProfile?.trim()
  const target = requested || active
  if (ctx.deps.isolatedProfileMode() && !profilesMatch(ctx, target, active)) {
    throw new HttpError(403, `Only profile '${active}' is accessible in isolated profile mode.`)
  }
  const sessionInfo = await ensureTrustedAuthSession(ctx)
  const bound = str(sessionInfo?.bound_profile).trim() || null
  if (bound && !profilesMatch(ctx, target, bound)) {
    throw new HttpError(403, 'Profile access forbidden')
  }
  const canManage = await sessionCanManageServer(ctx, sessionInfo)
  if (!canManage && (opts.write || !profilesMatch(ctx, target, active))) {
    throw new HttpError(403, 'Owner session required')
  }
  const isRoot = ctx.deps.isRootProfile(target)
  if (!isRoot) {
    try { validateProfileName(target) } catch (error) { throw new HttpError(400, (error as Error).message) }
    if (ctx.deps.profiles.escapes(target)) throw new HttpError(400, `Profile '${target}' escapes the profiles directory.`)
    if (requested !== undefined) {
      const profiles = await ctx.deps.profiles.list(active)
      if (!profiles.some((row) => row.name === target)) throw new HttpError(404, `Profile '${target}' not found.`)
    }
  }
  let release: () => void = () => undefined
  if (opts.write && !profilesMatch(ctx, target, active)) {
    const lease = await ctx.deps.profiles.beginWrite(target)
    if (lease === 'deleting') throw new HttpError(409, `Profile '${target}' is being deleted.`)
    if (lease === 'missing') throw new HttpError(404, `Profile '${target}' does not exist.`)
    if (lease === 'unreadable') throw new HttpError(503, 'Profile deletion records are unreadable; retry in a moment.')
    release = lease
  }
  const profileHome = ctx.deps.profileHome(target)
  const [resolvedHome, launchHome] = await Promise.all([
    resolvePathLikePythonAsync(profileHome),
    resolvePathLikePythonAsync(ctx.deps.config.hermesHome),
  ])
  return { profile: target, profileHome, isLaunchProfile: resolvedHome === launchHome, canManage, release }
}

async function loadEnvCatalog(ctx: RequestContext, profileHome: string): Promise<EnvCatalogResult> {
  const sidecar = ctx.deps.sidecar()
  if (!sidecar) throw new HttpError(503, 'The Agent sidecar is unavailable, so environment keys cannot be loaded.')
  try {
    return await sidecar.call('config.env_catalog', { profile_home: profileHome })
  } catch (error) {
    if (error instanceof SidecarError) {
      throw new HttpError(error.condition === 'sidecar_unavailable' ? 503 : 502, `Failed to load environment key catalog: ${error.message}`)
    }
    throw error
  }
}

function explicitProcessEnvValue(ctx: RequestContext, key: string): string | null {
  const env = ctx.deps.config.env
  if (homeDotenvKeys(env).has(key)) return null
  const raw = env[key]
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null
}

function buildEnvKeyItem(
  ctx: RequestContext,
  key: string,
  entry: EnvCatalogEntry | undefined,
  opts: {
    isLaunchProfile: boolean
    canManage: boolean
    catalog: EnvCatalogResult
    managedKeys: ReadonlySet<string>
    dotenv: Record<string, string>
  },
): EnvKeyItem {
  const custom = entry === undefined
  const dotenvRaw = Object.hasOwn(opts.dotenv, key) ? (opts.dotenv[key] ?? '').trim() : ''
  const inDotenv = dotenvRaw.length > 0
  const adminManaged = opts.managedKeys.has(key)
  // Named profiles run under isolated file-backed secret scopes and never fall through to the launch environment.
  const procVal = custom || !opts.isLaunchProfile ? null : explicitProcessEnvValue(ctx, key)

  let source: EnvKeySource = 'none'
  let maskedValue: string | null = null
  if (adminManaged) {
    source = 'managed'
    maskedValue = '***'
  } else if (inDotenv) {
    source = 'dotenv'
    maskedValue = maskEnvValue(dotenvRaw)
  } else if (procVal !== null) {
    source = 'process_env'
    maskedValue = maskEnvValue(procVal)
  }
  const isSet = source !== 'none'

  let canEdit = true
  let editRefusal: string | null = null
  let canRemove = inDotenv
  let removeRefusal: string | null = null

  if (!opts.canManage) {
    canEdit = false
    editRefusal = 'Owner session required'
    canRemove = false
    removeRefusal = isSet ? 'Owner session required' : null
  } else if (opts.catalog.managed_install) {
    const reason = opts.catalog.managed_message ?? 'This Hermes installation is package-managed and cannot be modified here.'
    canEdit = false
    editRefusal = reason
    canRemove = false
    removeRefusal = isSet ? reason : null
  } else if (adminManaged) {
    canEdit = false
    editRefusal = 'Managed by your administrator and cannot be changed.'
    canRemove = false
    removeRefusal = 'Managed by your administrator and cannot be removed.'
  } else if (source === 'process_env') {
    canRemove = false
    removeRefusal = 'Set in the server environment; remove it there.'
  }

  return {
    key,
    label: formatEnvKeyLabel(key, entry),
    description: entry?.description ?? '',
    section: sectionForEntry(entry),
    url: entry?.url ?? null,
    is_secret: custom ? true : entry.is_password,
    advanced: custom ? false : entry.advanced,
    custom,
    provider: entry?.provider ?? null,
    provider_label: entry?.provider_label ?? null,
    tools: entry?.tools ?? [],
    is_set: isSet,
    source,
    masked_value: maskedValue,
    can_edit: canEdit,
    can_remove: canRemove,
    edit_refusal: editRefusal,
    remove_refusal: removeRefusal,
  }
}

function assertKeyPolicyAllowed(key: string, catalog: EnvCatalogResult, entry: EnvCatalogEntry | undefined, managedKeys: ReadonlySet<string>, action: 'set' | 'remove'): void {
  if (catalog.managed_install) {
    throw new HttpError(409, catalog.managed_message ?? 'This Hermes installation is package-managed and cannot be modified here.', { condition: 'env_write_refused' })
  }
  if (isOperatorOwnedKey(key)) {
    throw new HttpError(409, `Cannot ${action} ${key}: operator-owned server variables cannot be modified here.`, { condition: 'env_write_refused' })
  }
  if (isChannelManagedKey(key, catalog, entry)) {
    throw new HttpError(409, `Cannot ${action} ${key}: messaging channel credentials are managed through channel configuration.`, { condition: 'env_write_refused' })
  }
  if (isDenylistedKey(key, catalog)) {
    throw new HttpError(409, `Cannot ${action} ${key}: this environment variable is on the writer denylist.`, { condition: 'env_write_refused' })
  }
  if (managedKeys.has(key)) {
    throw new HttpError(409, `Cannot ${action} ${key}: it is managed by your administrator and cannot be changed.`, { condition: 'env_write_refused' })
  }
}

function mapWriteError(error: unknown): never {
  if (error instanceof HttpError) throw error
  if (error instanceof RuntimeCredentialError) throw new HttpError(503, error.message)
  if (error instanceof EnvWriteError) throw new HttpError(error.status, `Failed to save environment key: ${error.message}`, { condition: error.condition })
  throw new HttpError(400, `Failed to save environment key: ${str((error as Error).message)}`)
}

export async function listEnvKeys(ctx: RequestContext, input: EnvKeysListInput): Promise<EnvKeysList> {
  const scope = await resolveEnvKeysProfile(ctx, input.profile, { write: false })
  const [catalog, dotenv] = await Promise.all([loadEnvCatalog(ctx, scope.profileHome), readDotenvFile(scope.profileHome)])
  const managedKeys = new Set(catalog.managed_keys)
  const catalogByKey = new Map<string, EnvCatalogEntry>()
  const orderIndex = new Map<string, number>()

  const rows: EnvKeyItem[] = []
  const seen = new Set<string>()

  catalog.entries.forEach((entry, idx) => {
    if (!ENV_KEY_NAME_RE.test(entry.key) || seen.has(entry.key)) return
    seen.add(entry.key)
    catalogByKey.set(entry.key, entry)
    orderIndex.set(entry.key, idx)
    if (isOperatorOwnedKey(entry.key) || isDenylistedKey(entry.key, catalog) || isChannelManagedKey(entry.key, catalog, entry)) return
    rows.push(buildEnvKeyItem(ctx, entry.key, entry, { isLaunchProfile: scope.isLaunchProfile, canManage: scope.canManage, catalog, managedKeys, dotenv }))
  })

  for (const key of Object.keys(dotenv)) {
    if (!ENV_KEY_NAME_RE.test(key) || seen.has(key)) continue
    if (isOperatorOwnedKey(key) || isDenylistedKey(key, catalog) || isChannelManagedKey(key, catalog, undefined)) continue
    if (!(dotenv[key] ?? '').trim()) continue
    seen.add(key)
    rows.push(buildEnvKeyItem(ctx, key, undefined, { isLaunchProfile: scope.isLaunchProfile, canManage: scope.canManage, catalog, managedKeys, dotenv }))
  }

  const query = (input.q ?? '').trim().toLowerCase()
  const filtered = query
    ? rows.filter((item) =>
        item.key.toLowerCase().includes(query)
        || item.label.toLowerCase().includes(query)
        || item.description.toLowerCase().includes(query)
        || (item.provider_label ?? '').toLowerCase().includes(query),
      )
    : rows

  const bySection = new Map<EnvKeySectionId, EnvKeyItem[]>()
  for (const item of filtered) {
    const bucket = bySection.get(item.section)
    if (bucket) bucket.push(item)
    else bySection.set(item.section, [item])
  }

  const sections: EnvKeySection[] = []
  let setCount = 0
  let totalCount = 0
  for (const def of SECTION_ORDER) {
    const items = bySection.get(def.id)
    if (!items || items.length === 0) continue
    items.sort((a, b) => {
      if (def.id === 'provider') {
        const entryA = catalogByKey.get(a.key)
        const entryB = catalogByKey.get(b.key)
        const orderA = entryA?.provider_order ?? Number.MAX_SAFE_INTEGER
        const orderB = entryB?.provider_order ?? Number.MAX_SAFE_INTEGER
        if (orderA !== orderB) return orderA - orderB
        const primA = entryA?.provider_primary ? 0 : 1
        const primB = entryB?.provider_primary ? 0 : 1
        if (primA !== primB) return primA - primB
      } else if (def.id !== 'custom') {
        const advA = a.advanced ? 1 : 0
        const advB = b.advanced ? 1 : 0
        if (advA !== advB) return advA - advB
        const idxA = orderIndex.get(a.key) ?? Number.MAX_SAFE_INTEGER
        const idxB = orderIndex.get(b.key) ?? Number.MAX_SAFE_INTEGER
        if (idxA !== idxB) return idxA - idxB
      }
      return a.key.localeCompare(b.key)
    })
    sections.push({ id: def.id, label: def.label, keys: items })
    totalCount += items.length
    for (const item of items) if (item.is_set) setCount += 1
  }

  const refusal = !scope.canManage
    ? 'Owner session required'
    : catalog.managed_install
      ? (catalog.managed_message ?? 'This Hermes installation is package-managed and cannot be modified here.')
      : null

  return {
    profile: scope.profile,
    can_manage: scope.canManage,
    can_add_custom: scope.canManage && !catalog.managed_install,
    managed_install: catalog.managed_install,
    refusal,
    sections,
    set_count: setCount,
    total_count: totalCount,
  }
}

export async function setEnvKey(ctx: RequestContext, input: EnvKeySetInput): Promise<EnvKeyMutationResult> {
  const scope = await resolveEnvKeysProfile(ctx, input.profile, { write: true })
  try {
    const key = validateEnvKeyName(input.key)
    const value = input.value.trim()
    if (!value) throw new HttpError(400, 'Environment variable value must not be empty.')
    const [catalog, dotenv] = await Promise.all([loadEnvCatalog(ctx, scope.profileHome), readDotenvFile(scope.profileHome)])
    const managedKeys = new Set(catalog.managed_keys)
    const entry = catalog.entries.find((row) => row.key === key)
    assertKeyPolicyAllowed(key, catalog, entry, managedKeys, 'set')

    const previousValue = Object.hasOwn(dotenv, key) && (dotenv[key] ?? '').trim() ? dotenv[key]!.trim() : null
    if (isDisplayMaskSentinel(key, value, previousValue)) {
      throw new HttpError(400, `Refusing to save ${key}: the value is a redacted display mask, not the credential. Enter the real secret.`, { condition: 'env_write_refused' })
    }
    if (value.includes('\n') || value.includes('\r')) {
      throw new HttpError(400, 'Environment variable value must not contain newline characters.')
    }
    if (UNWRITABLE_VALUE_RE.test(value)) {
      throw new HttpError(400, "Environment variable value must not contain spaces, quotes, '#' or non-ASCII characters.")
    }

    try {
      await writeRuntimeCredential(
        { env: ctx.deps.config.env, sidecar: ctx.deps.sidecar, log: ctx.deps.log },
        scope.isLaunchProfile,
        scope.profileHome,
        key,
        value,
        undefined,
        { lifecycle: true },
      )
    } catch (error) {
      mapWriteError(error)
    }
    ctx.deps.agentConfig.invalidate(scope.profileHome)
    ctx.deps.catalog.invalidate(scope.profileHome)

    const updatedDotenv = await readDotenvFile(scope.profileHome)
    const item = buildEnvKeyItem(ctx, key, entry, {
      isLaunchProfile: scope.isLaunchProfile,
      canManage: scope.canManage,
      catalog,
      managedKeys,
      dotenv: updatedDotenv,
    })
    return { ok: true, profile: scope.profile, key, action: previousValue !== null ? 'updated' : 'added', item }
  } finally {
    scope.release()
  }
}

export async function deleteEnvKey(ctx: RequestContext, input: EnvKeyDeleteInput): Promise<EnvKeyDeleteResult> {
  const scope = await resolveEnvKeysProfile(ctx, input.profile, { write: true })
  try {
    const key = validateEnvKeyName(input.key)
    const [catalog, dotenv] = await Promise.all([loadEnvCatalog(ctx, scope.profileHome), readDotenvFile(scope.profileHome)])
    const managedKeys = new Set(catalog.managed_keys)
    const entry = catalog.entries.find((row) => row.key === key)
    assertKeyPolicyAllowed(key, catalog, entry, managedKeys, 'remove')

    const previousValue = Object.hasOwn(dotenv, key) && (dotenv[key] ?? '').trim() ? dotenv[key]!.trim() : null
    if (previousValue === null && scope.isLaunchProfile && entry !== undefined && explicitProcessEnvValue(ctx, key) !== null) {
      throw new HttpError(409, `${key} is set in the server environment and cannot be removed here.`, { condition: 'env_write_refused' })
    }

    let writeResult
    try {
      writeResult = await writeRuntimeCredential(
        { env: ctx.deps.config.env, sidecar: ctx.deps.sidecar, log: ctx.deps.log },
        scope.isLaunchProfile,
        scope.profileHome,
        key,
        null,
        undefined,
        { lifecycle: true },
      )
    } catch (error) {
      mapWriteError(error)
    }
    ctx.deps.agentConfig.invalidate(scope.profileHome)
    ctx.deps.catalog.invalidate(scope.profileHome)

    const removed = writeResult.removed_keys.includes(key)
    const updatedDotenv = await readDotenvFile(scope.profileHome)
    const item = entry !== undefined || (Object.hasOwn(updatedDotenv, key) && (updatedDotenv[key] ?? '').trim().length > 0)
      ? buildEnvKeyItem(ctx, key, entry, {
          isLaunchProfile: scope.isLaunchProfile,
          canManage: scope.canManage,
          catalog,
          managedKeys,
          dotenv: updatedDotenv,
        })
      : null
    return { ok: true, profile: scope.profile, key, action: removed ? 'removed' : 'unchanged', removed, item }
  } finally {
    scope.release()
  }
}
