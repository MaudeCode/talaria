/**
 * The Agent's per-profile `config.yaml`, read and written through the sidecar
 * (`config.get` / `config.set`) so the server needs no YAML parser. Reads are
 * memoised on the file's mtime, ctime, size and inode; every write evicts the entry.
 *
 * Policy helpers (model section, reasoning, max_tokens, auxiliary slots,
 * personalities) port Python `api/config.py`.
 */
import { homedir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import type { SidecarResult, DelegationSettings, DelegationWrite, TalkTiming, XSearchProvider } from '@maudecode/talaria-web-contracts'
import { SidecarError, type SidecarLike } from '../sidecar/client.js'
import { LOCAL_RUNTIME_PROVIDER, OAUTH_PROVIDERS, PORTAL_PROVIDERS, PROVIDER_ALIASES, PROVIDER_DISPLAY, PROVIDER_ENV_VAR, PROVIDER_MODELS, VALID_REASONING_EFFORTS, AUXILIARY_TASK_CATALOG, RETIRED_AUX_TASK_SLOTS } from '../providers/tables.js'
import { isDict, str } from '../util.js'
import { fileStatKey } from '../fs/stat.js'
import { truthy } from '../config.js'
import { pyBool } from '../settings.js'

export type SpeedTier = SidecarResult<'models.speed_tiers'>['tiers'][number][number]
/** One auxiliary slot as the Agent lists it (TAL-800); the static catalog's rows carry no effort or inheritance. */
export type AuxSlot = Omit<SidecarResult<'aux.tasks'>['tasks'][number], 'reasoning_effort'> & { reasoning_effort: string | null }
export type Config = Record<string, unknown>
export type Dict = Record<string, unknown>

export const dict = (v: unknown): Dict => (isDict(v) ? v : {})

/** The Agent's `${VAR}` / `${env:VAR}` reference syntax (`hermes_cli.config._ENV_REF_RE`). */
const ENV_REFERENCE = /\$\{[^}]+\}/
export const isReference = (v: unknown): boolean => typeof v === 'string' && ENV_REFERENCE.test(v)
const hasReference = (v: unknown): boolean => isReference(v) || (Array.isArray(v) ? v.some(hasReference) : isDict(v) && Object.values(v).some(hasReference))
/** A reference left after resolution means unset: it never reaches a turn, a session or a path. */
function withoutReferences<T>(value: T): T {
  if (Array.isArray(value)) return value.filter((item) => !isReference(item)).map(withoutReferences) as T
  if (!isDict(value)) return value
  return Object.fromEntries(Object.entries(value).filter(([, item]) => !isReference(item)).map(([key, item]) => [key, withoutReferences(item)])) as T
}
/** An unresolved `terminal.backend` stays: an absent backend means local, and this one is unknown, so host-local operations stay refused. */
function resolvedView(source: Config): Config {
  const view = withoutReferences(source)
  const { backend } = dict(source.terminal)
  if (isReference(backend)) view.terminal = { ...dict(view.terminal), backend }
  return view
}

/**
 * The written fields the resolved view can show or send. A Web write may keep a reference already in one but never add
 * one: its expansion would hand the writer a value from the profile's secret scope, and model writes need no owner session.
 */
const resolvedReaderFields = (config: Config): Dict => {
  const { default: model, provider } = modelFields(config)
  const { cwd, backend } = dict(config.terminal)
  return { model, provider, workspace: config.workspace, default_workspace: config.default_workspace, cwd, backend }
}

export class ConfigUnavailable extends Error {}

/** `profileFile`: address `<home>/config.yaml` itself, ignoring `HERMES_CONFIG_PATH` (Python `_active_profile_config_path` for skills). */
export interface ConfigFileOptions { profileFile?: boolean }

export class AgentConfig {
  /** `resolved` is per home: homes sharing an `HERMES_CONFIG_PATH` override expand it under their own secret scopes, and `.env` is an input. */
  private readonly cache = new Map<string, { key: string; config: Config; version: string | undefined; resolved: Map<string, { env: string; config: Config }>; managed: Config | null }>()
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: { sidecar: () => SidecarLike | null; env: Record<string, string | undefined> }) {}

  /** The authoritative config file: the documented `HERMES_CONFIG_PATH` override, else `<home>/config.yaml`. Every read, write, and fingerprint uses this one path. */
  path(profileHome: string, opts: ConfigFileOptions = {}): string {
    const override = opts.profileFile ? '' : (this.deps.env.HERMES_CONFIG_PATH ?? '').trim()
    return override ? resolvePath(override.replace(/^~(?=$|\/)/, homedir())) : join(profileHome, 'config.yaml')
  }

  /** Fingerprint of the config file; `missing` only when it does not exist. Any other stat failure (EACCES, EIO, ...) is unreadable, never empty. */
  private statKey(profileHome: string, opts: ConfigFileOptions = {}): string {
    try {
      // ctime moves on chmod/chown, so a permission change re-reads through the sidecar instead of serving the old parse.
      return fileStatKey(this.path(profileHome, opts))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing'
      throw new ConfigUnavailable(`config.yaml is unreadable (${code ?? 'stat failed'}); refusing to treat it as empty`)
    }
  }

  /** The config file's current fingerprint, so a value derived from it can tell it is stale; `unreadable` on a stat failure. */
  fingerprint(profileHome: string): string {
    try { return this.statKey(profileHome) } catch { return 'unreadable' }
  }

  private envKey(profileHome: string): string {
    try { return fileStatKey(join(profileHome, '.env')) } catch { return 'unavailable' }
  }

  /** Parsed config.yaml (empty object when the file is missing). */
  async read(profileHome: string, opts: ConfigFileOptions = {}): Promise<Config> {
    return (await this.snapshot(profileHome, opts, true)).config
  }

  /** The parsed config and the sidecar's `version` token for it (TAL-3209); `missingIsEmpty` answers a missing file without a token. */
  private async snapshot(profileHome: string, opts: ConfigFileOptions, missingIsEmpty = false): Promise<{ config: Config; version?: string | undefined }> {
    const key = this.statKey(profileHome, opts)
    const hit = this.cache.get(this.path(profileHome, opts))
    if (hit?.key === key) return { config: structuredClone(hit.config), version: hit.version }
    if (key === 'missing' && missingIsEmpty) return { config: {} }
    const { config, version } = await this.load(profileHome, opts)
    return { config: structuredClone(config), version }
  }

  /**
   * TAL-1833: the config as the Agent reads it for this home, for values used as a model, provider or path. A reference
   * that stays unresolved is absent. It can hold resolved secrets, so it never feeds a client view or a write.
   */
  async readResolved(profileHome: string): Promise<Config> {
    const key = this.statKey(profileHome)
    if (key === 'missing') return {}
    return structuredClone(this.cachedResolved(profileHome, key) ?? (await this.load(profileHome)).resolved)
  }

  /** The resolved view for callers that cannot await; like `peek`, null until a read for the current files lands. */
  peekResolved(profileHome: string): Config | null {
    let key: string
    try { key = this.statKey(profileHome) } catch { return null }
    if (key === 'missing') return {}
    const cached = this.cachedResolved(profileHome, key)
    if (!cached) void this.load(profileHome).catch(() => undefined)
    return cached
  }

  private cachedResolved(profileHome: string, key: string): Config | null {
    const hit = this.cache.get(this.path(profileHome))
    if (hit?.key !== key) return null
    const resolved = hit.resolved.get(profileHome)
    return resolved?.env === this.envKey(profileHome) ? resolved.config : null
  }

  /** Settings refreshes administrator policy independently of the user file fingerprint. */
  async readWithManaged(profileHome: string, opts: ConfigFileOptions = {}): Promise<{ config: Config; managed: Config }> {
    const snapshot = await this.load(profileHome, opts)
    if (snapshot.managed === null) throw new ConfigUnavailable('Administrator config policy is unavailable')
    return { config: snapshot.config, managed: snapshot.managed }
  }

  private async load(profileHome: string, opts: ConfigFileOptions = {}): Promise<{ config: Config; version: string | undefined; resolved: Config; managed: Config | null }> {
    const file = this.path(profileHome, opts)
    const sidecar = this.deps.sidecar()
    if (!sidecar) throw new ConfigUnavailable('Hermes Agent sidecar is not running; config.yaml is unavailable')
    // The snapshot is keyed by the fingerprint observed before the read; a file replaced while the RPC was in flight
    // is re-read once and otherwise reported unavailable rather than cached under the new key.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before = this.statKey(profileHome, opts)
      const env = this.envKey(profileHome)
      const result = await sidecar.call('config.get', { profile_home: profileHome, config_path: file })
      const config = isDict(result.config) ? result.config : {}
      if (this.statKey(profileHome, opts) === before) {
        const previous = this.cache.get(file)
        const homes = previous?.key === before ? previous.resolved : new Map<string, { env: string; config: Config }>()
        const resolved = resolvedView(isDict(result.resolved) ? result.resolved : config)
        homes.set(profileHome, { env, config: resolved })
        const managed = result.managed === null ? null : dict(result.managed)
        this.cache.set(file, { key: before, config, version: result.version, resolved: homes, managed })
        return { config, version: result.version, resolved, managed }
      }
    }
    throw new ConfigUnavailable('config.yaml changed while it was being read; retry')
  }

  /**
   * TAL-2651: the administrator overlay the last read of this home's config returned, or null. It can be older than the
   * administrator's file, so a caller uses it only to skip work that a fresh `readWithManaged` would otherwise do.
   */
  peekManaged(profileHome: string): Config | null {
    return this.cache.get(this.path(profileHome))?.managed ?? null
  }

  /** Synchronous last-known config for callers that cannot await (workspace resolution); refreshes in the background. */
  peek(profileHome: string, opts: { refresh?: boolean; cacheOnly?: boolean } = {}): Config | null {
    // Callers with their own freshness bound can adopt an already-refreshed snapshot without another stat.
    if (opts.cacheOnly) return this.cache.get(this.path(profileHome))?.config ?? null
    let key: string
    try { key = this.statKey(profileHome) } catch { return null }
    const hit = this.cache.get(this.path(profileHome))
    if (hit?.key === key) return hit.config
    if (key === 'missing') return {}
    // A changed file invalidates the snapshot: callers gate on `null` (fail closed) until the matching read lands.
    if (opts.refresh !== false) void this.read(profileHome).catch(() => undefined)
    return null
  }

  /**
   * Read-modify-write under a per-file lock (homes sharing an `HERMES_CONFIG_PATH` override serialise); `mutate` returns false to skip the write. `afterWrite` runs once the file holds the write, still under the lock.
   * TAL-3209: Agent writers (plugin toggles, gateway `/model`, `hermes config set`, `migrate_config`) run outside that lock, so the write carries the read's
   * `version` and the sidecar refuses it with `config_changed` if the file moved; `mutate` is then re-applied to a fresh read once.
   */
  async update(profileHome: string, mutate: (config: Config) => unknown, opts: ConfigFileOptions & { afterWrite?: () => Promise<void> } = {}): Promise<Config> {
    const file = this.path(profileHome, opts)
    const prev = this.locks.get(file) ?? Promise.resolve()
    const run = prev.catch(() => undefined).then(async () => {
      for (let attempt = 0; ; attempt += 1) {
        const { config, version } = await this.snapshot(profileHome, opts)
        const before = resolvedReaderFields(config)
        if (await mutate(config) === false) return config
        for (const [field, value] of Object.entries(resolvedReaderFields(config))) {
          if (isReference(value) && value !== before[field]) throw new Error(`${field} cannot contain a \${...} reference`)
        }
        const sidecar = this.deps.sidecar()
        if (!sidecar) throw new ConfigUnavailable('Hermes Agent sidecar is not running; config.yaml cannot be written')
        try {
          await sidecar.call('config.set', { profile_home: profileHome, config_path: file, config, ...(version === undefined ? {} : { expected_version: version }) })
        } catch (error) {
          this.cache.delete(file)
          if (attempt === 0 && error instanceof SidecarError && error.condition === 'config_changed') continue
          throw error
        }
        this.cache.delete(file)
        await opts.afterWrite?.()
        return config
      }
    })
    this.locks.set(file, run)
    return run
  }

  /** TAL-1825: whether the installed Agent's default config holds a dotted key; false when the sidecar cannot say. */
  async declaresKey(key: string): Promise<boolean> {
    return (await this.declaredKey(key)).declared
  }

  /** TAL-3178: `declaresKey` with the key's value in the Agent's `DEFAULT_CONFIG` (null when it holds none); undeclared when the sidecar cannot say. */
  async declaredKey(key: string): Promise<{ declared: boolean; default: unknown }> {
    try {
      const result = await this.deps.sidecar()?.call('config.declares_key', { key })
      if (result) return result
    } catch { /* undeclared below */ }
    return { declared: false, default: null }
  }

  /** TAL-2655: the profile's fallback chain through the Agent's static check; never sends a request. */
  async fallbackCheck(profileHome: string): Promise<SidecarResult<'providers.fallback_check'>> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) throw new ConfigUnavailable('Hermes Agent sidecar is not running; fallback checks are unavailable')
    return sidecar.call('providers.fallback_check', { profile_home: profileHome })
  }

  /** The Agent owns speed eligibility. A failed lookup must not erase a saved tier. */
  async speedTiers(profileHome: string, config: Config, models: { model: string; provider: string }[]): Promise<SpeedTier[][]> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) throw new ConfigUnavailable('Hermes Agent sidecar is not running; speed tiers are unavailable')
    try {
      const routes = models.map(({ model, provider }) => ({ model, provider: resolveProviderAlias(provider), base_url: modelBaseUrl(config, provider) }))
      const result = await sidecar.call('models.speed_tiers', { profile_home: profileHome, routes })
      if (result.tiers.length !== routes.length) throw new Error('incomplete speed tier response')
      return result.tiers
    } catch (error) {
      throw new ConfigUnavailable(`Speed tiers are unavailable: ${String(error)}`)
    }
  }

  /**
   * TAL-800: the profile's auxiliary slots as its Agent lists them (plugin tasks included), and the Agent's other
   * `auxiliary.*` keys. The static catalog only when the Agent cannot list them; `reserved` is then unknown (null).
   */
  async auxiliarySlots(profileHome: string): Promise<{ slots: AuxSlot[]; reserved: string[] | null }> {
    const sidecar = this.deps.sidecar()
    // A failed listing offers the built-in table only, so a plugin slot is never assignable without the Agent vouching for it.
    const listed = sidecar ? await sidecar.call('aux.tasks', { profile_home: profileHome }).catch(() => null) : null
    return listed ? { slots: listed.tasks, reserved: listed.reserved } : { slots: AUXILIARY_TASK_CATALOG.map((slot) => ({ ...slot, inherit_from: null, reasoning_effort: null, effective: null, takes_reasoning: null })), reserved: null }
  }

  async delegation(profileHome: string, config: Config): Promise<Omit<DelegationSettings, 'can_edit' | 'route_count'>> {
    const section = dict(config.delegation)
    const configured = str(section.backend).trim().toLowerCase() || 'default'
    const sidecar = this.deps.sidecar()
    const registry = sidecar ? await sidecar.call('aux.delegation', { profile_home: profileHome, config }).catch(() => null) : null
    const blocks = dict(section.backends)
    // TAL-2059: the boolean route keys the model_map backend declares, shown and edited as route flags.
    const flagKeys = registry?.backends.find((b) => b.name === 'model_map')?.route_keys?.filter((key) => key.type === 'boolean').map((key) => key.name) ?? []
    const block = (key: string, field: 'options' | 'profiles') => {
      const saved = dict(blocks[key])
      const rows = Array.isArray(saved[field]) ? saved[field] as unknown[] : []
      return { default: str(saved.default) || null, [field]: rows.filter(isDict).map((row) => {
        // Request overrides and credentials stay private and round-trip by original route identity.
        const visible = ['name', 'description', 'provider', 'model', 'base_url', 'api_mode', 'reasoning_effort', 'service_tier', 'profile', 'label']
        return { ...Object.fromEntries(visible.filter((key) => typeof row[key] === 'string').map((key) => [key, row[key]])), name: str(row.name), api_key_set: Boolean(row.api_key),
          ...(Array.isArray(row.fallback_providers) && row.fallback_providers.every((value) => typeof value === 'string') ? { fallback_providers: row.fallback_providers } : {}),
          ...(field === 'options' && flagKeys.length ? { flags: Object.fromEntries(flagKeys.map((name) => [name, row[name] === true])) } : {}) }
      }) }
    }
    return { ...(registry ?? { supported: false, configured, effective: null, available: false, fixed_model_active: false,
      blocked_reason: 'Delegation modes are unavailable. Update or reconnect Hermes Agent.', backends: [{ name: configured, label: configured, description: '', available: false, reason: 'Reconnect Hermes Agent.' }], profiles: [] }),
      model_map: block('model_map', 'options'), profile_routes: block('profile_routes', 'profiles') }
  }

  private async selectDelegationBackend(profileHome: string, backend: string): Promise<void> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) throw new ConfigUnavailable('Delegation settings are unavailable')
    await sidecar.call('aux.delegation_backend', { profile_home: profileHome, config_path: this.path(profileHome), backend })
    this.invalidate(profileHome)
  }

  /** Shares the existing per-config write queue with every model and settings edit. */
  async setDelegation(profileHome: string, write: DelegationWrite): Promise<void> {
    await this.update(profileHome, async (config) => {
      const sidecar = this.deps.sidecar()
      if (!sidecar) throw new ConfigUnavailable('Delegation settings are unavailable')
      if (write.action === 'backend') {
        await this.selectDelegationBackend(profileHome, write.backend)
        return false
      }
      const section = dict(config.delegation)
      const blocks = dict(section.backends)
      const block = { ...write.block, ...(write.block.options ? { options: write.block.options.map((row) => {
        const [provider, model] = auxiliarySelection(row.provider ?? '', row.model ?? '')
        return { ...row, provider, model }
      }) } : {}) }
      const validated = await sidecar.call('aux.delegation_routes', { profile_home: profileHome, backend: write.backend, block, current: dict(blocks[write.backend]) })
      config.delegation = { ...section, backends: { ...blocks, [write.backend]: validated.block } }
    })
  }

  /** Selects the default delegation backend natively; true when it did, so the caller's document keeps `backend: default`. */
  async resetDelegation(profileHome: string, config: Config): Promise<boolean> {
    const state = await this.delegation(profileHome, config)
    if (!state.supported) {
      if ((str(dict(config.delegation).backend) || 'default') !== 'default') throw new ConfigUnavailable('Update Hermes Agent to restore the saved delegation backend')
      return false
    }
    await this.selectDelegationBackend(profileHome, 'default')
    return true
  }

  /** TAL-901: the personalities the profile's Agent offers for its config; throws when the Agent cannot list them. */
  async agentPersonalities(profileHome: string): Promise<PersonalityRow[]> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) throw new ConfigUnavailable('Hermes Agent sidecar is not running; personalities are unavailable')
    const config = await this.read(profileHome)
    try {
      return (await sidecar.call('personalities.list', { config })).personalities
    } catch (error) {
      throw new ConfigUnavailable(`Personalities are unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** A restarted sidecar can resolve what its predecessor could not; the raw documents it read stay valid. */
  invalidateResolved(): void {
    for (const entry of this.cache.values()) entry.resolved.clear()
  }

  invalidate(profileHome?: string): void {
    if (profileHome) this.cache.delete(this.path(profileHome))
    else this.cache.clear()
  }
}

/** Settings `provider_cost_budget` → positive number or null. */
export function coerceProviderCostBudgetValue(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : Number(str(raw).trim())
  return Number.isFinite(n) && n > 0 ? n : null
}

// ── model section helpers ──────────────────────────────────────────────

export function resolveProviderAlias(name: unknown): string {
  const raw = str(name).trim().toLowerCase()
  if (!raw) return ''
  return PROVIDER_ALIASES[raw] ?? raw
}

/** Python `_canonicalise_provider_id`: fold case/underscores, then aliases that land on a known id. */
/**
 * Python `_provider_identity`: one comparable identity for "do these names mean the same provider?" (`x-ai` and `xai`
 * agree). Never used as a card id — `canonicaliseProviderId` keeps `x-ai` because cards are keyed by it.
 */
export function providerIdentity(name: unknown): string {
  const slug = canonicaliseProviderId(name)
  if (!slug) return ''
  return resolveProviderAlias(slug) || slug
}

export function canonicaliseProviderId(name: unknown): string {
  const raw = str(name).trim().toLowerCase().replaceAll('_', '-')
  if (!raw) return ''
  if (raw in PROVIDER_DISPLAY || raw in PROVIDER_MODELS) return raw
  const resolved = resolveProviderAlias(raw)
  if (resolved && (resolved in PROVIDER_DISPLAY || resolved in PROVIDER_MODELS || resolved === LOCAL_RUNTIME_PROVIDER)) return resolved
  return raw
}

export function customProviderSlug(name: unknown): string {
  const raw = str(name).trim().toLowerCase()
  if (!raw) return ''
  if (raw.startsWith('custom:')) return raw
  const slug = raw.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-')
  return slug ? `custom:${slug}` : ''
}

function slugRestLooksLikeHostPort(rest: string): boolean {
  const idx = rest.lastIndexOf(':')
  if (idx <= 0) return false
  return /^\d{1,5}$/.test(rest.slice(idx + 1))
}

/** Python `_parse_provider_qualified_model_id`: `@provider:model` → `[model, provider]`. */
export function parseProviderQualifiedModel(modelId: unknown): [string, string] | null {
  const candidate = str(modelId).trim()
  if (!candidate.startsWith('@') || !candidate.includes(':')) return null
  const inner = candidate.slice(1)
  const cut = inner.lastIndexOf(':')
  let providerHint = inner.slice(0, cut)
  let bareModel = inner.slice(cut + 1)
  if (providerHint.startsWith('custom:') && (providerHint.split(':').length - 1) >= 2) {
    const rest = providerHint.slice('custom:'.length)
    if (!slugRestLooksLikeHostPort(rest)) {
      const at = providerHint.lastIndexOf(':')
      bareModel = `${providerHint.slice(at + 1)}:${bareModel}`
      providerHint = providerHint.slice(0, at)
    }
  } else if (!(providerHint in PROVIDER_MODELS) && !(providerHint in PROVIDER_DISPLAY) && !providerHint.startsWith('custom:')) {
    const first = inner.indexOf(':')
    providerHint = inner.slice(0, first)
    bareModel = inner.slice(first + 1)
  }
  return [bareModel, providerHint]
}

/**
 * Agent `custom_provider_aliases`: every provider id the Agent routes to one record. Each of its name and key, lower-cased,
 * in its space-to-hyphen form and as a `custom:` slug, plus a `custom:` name's suffix.
 */
function providerRecordAliases(displayName: string, providerKey = ''): string[] {
  const aliases: string[] = []
  for (const value of [displayName, providerKey]) {
    const raw = value.trim().toLowerCase()
    if (!raw) continue
    const normalized = raw.replaceAll(' ', '-')
    aliases.push(raw, normalized, normalized.startsWith('custom:') ? normalized : `custom:${normalized}`)
    const suffix = normalized.startsWith('custom:') ? normalized.slice('custom:'.length) : ''
    if (suffix) aliases.push(suffix, `custom:${normalized}`)
  }
  return aliases
}

/**
 * Provider ids a config declares, disabled records included: a disabled record still owns its id, so a save keeps it and
 * the Agent refuses it, never rerouting to the built-in its prefix names. A legacy entry routes by its `name` alone.
 */
function declaredProviderIds(config: Config): string[] {
  const native = Object.entries(dict(config.providers)).flatMap(([key, record]) => providerRecordAliases(str(dict(record).name).trim() || key, key))
  const legacy = Array.isArray(config.custom_providers) ? config.custom_providers.filter(isDict).flatMap((entry) => providerRecordAliases(str(entry.name))) : []
  return [...native, ...legacy]
}

/**
 * TAL-2738: `@<provider>:<model>` whose provider id has its own colon (`openrouter:eu`) and is declared by one of the
 * saved profile's config views. The longest declared prefix owns the route, before `parseProviderQualifiedModel` splits
 * an unknown prefix at its first colon. The provider is kept as written, which the Agent normalises the same way.
 * Each declared id is compared once against the id's own prefix, so the work grows with the config, never with the typed id.
 */
function declaredQualifiedModel(modelId: string, views: Config[]): [string, string] | null {
  if (!modelId.startsWith('@')) return null
  const inner = modelId.slice(1)
  let cut = 0
  for (const id of new Set(views.flatMap(declaredProviderIds))) {
    if (id.length <= cut || !id.includes(':') || inner[id.length] !== ':' || id.length + 1 >= inner.length) continue
    if (inner.slice(0, id.length).toLowerCase().replaceAll(' ', '-') === id) cut = id.length
  }
  return cut ? [inner.slice(cut + 1), inner.slice(0, cut)] : null
}

const DISABLED_WORDS = new Set(['false', '0', 'no', 'off'])
/** A config switch that is on unless it says `false`, `0`, `no` or `off`, as a word or a value. */
const flagOn = (flag: unknown): boolean => (typeof flag === 'string' ? !DISABLED_WORDS.has(flag.trim().toLowerCase()) : Boolean(flag))

/** Agent `is_provider_enabled`: a `providers.<key>` block is on unless `enabled` says otherwise. */
export function providerRecordEnabled(record: unknown): boolean {
  return !isDict(record) || !('enabled' in record) || flagOn(record.enabled)
}

/** Agent `_pick_provider_base_url`: the first non-empty of `base_url`, `url` and `api`. */
function recordBaseUrl(record: Dict): string {
  for (const key of ['base_url', 'url', 'api']) { const v = str(record[key]).trim(); if (v) return v }
  return ''
}

function isReservedProviderId(raw: string, plugins?: ReadonlySet<string>): boolean {
  const canonical = canonicaliseProviderId(raw)
  // A registered alias (`grok`, `local`) names its built-in even when the target has no table row of its own.
  const builtIn = (id: string): boolean => id === 'custom' || id === LOCAL_RUNTIME_PROVIDER || id in PROVIDER_DISPLAY || id in PROVIDER_MODELS || id in PROVIDER_ENV_VAR || OAUTH_PROVIDERS.has(id)
  return raw.replaceAll('_', '-') in PROVIDER_ALIASES || raw in PROVIDER_ALIASES || builtIn(canonical) || Boolean(plugins?.has(raw) || plugins?.has(canonical))
}

/**
 * Whether `providers.<key>` names a custom endpoint rather than a built-in's or plugin's settings (TAL-1654): every
 * `custom:` key, and a bare key that is no built-in, alias, local runtime or plugin id and declares its endpoint with
 * the Agent's v12 custom-endpoint fields (`api`, `url`). A bare `base_url` stays a provider override, because the Agent
 * ships built-ins (`kilocode`) these tables do not list.
 */
export function isNativeCustomProviderKey(key: string, record: unknown, plugins?: ReadonlySet<string>): boolean {
  const raw = key.trim().toLowerCase()
  if (!raw || !isDict(record)) return false
  if (raw.startsWith('custom:')) return true
  if (isReservedProviderId(raw, plugins)) return false
  return Boolean(str(record.api).trim() || str(record.url).trim())
}

/** One legacy-shaped read of a custom record: `api`/`url`, `default_model` and `api_key_env` under their legacy names. */
function customEntry(record: Dict, name: string, displayName: string): Dict {
  const entry: Dict = { ...structuredClone(record), name }
  if (displayName && displayName !== name) entry.display_name = displayName
  const baseUrl = recordBaseUrl(record)
  if (baseUrl) entry.base_url = baseUrl
  const model = str(record.model).trim() || str(record.default_model).trim()
  if (model) entry.model = model
  const keyEnv = str(record.key_env).trim() || str(record.api_key_env).trim()
  if (keyEnv) entry.key_env = keyEnv
  return entry
}

export interface CustomProviderOwner { entry: Dict | null; refused: 'disabled' | 'ambiguous' | null }

/** Native custom keys grouped by the identity they own, in one pass over `providers` (TAL-1654). */
function nativeCustomIdentities(config: Config, plugins?: ReadonlySet<string>): Map<string, [string, Dict][]> {
  const providers = dict(config.providers)
  const groups = new Map<string, [string, Dict][]>()
  for (const [key, record] of Object.entries(providers)) {
    if (!isNativeCustomProviderKey(key, record, plugins)) continue
    const identity = customProviderSlug(key)
    if (!identity) continue
    const group = groups.get(identity) ?? []
    group.push([key, record as Dict])
    groups.set(identity, group)
  }
  return groups
}

/**
 * The native record owning `identity`. The exact `custom:<slug>` key outranks aliases, its disable included; without it
 * one enabled alias owns the identity, several are ambiguous, and only disabled ones refuse it.
 */
function nativeCustomOwner(identity: string, group: [string, Dict][] | undefined): CustomProviderOwner {
  if (!group?.length) return { entry: null, refused: null }
  // `provider_key`: the mapping key the Agent knows this record by, for its live model catalog.
  const own = ([key, record]: [string, Dict]): Dict => ({ ...customEntry(record, key.trim().toLowerCase() === identity ? identity : key.trim(), str(record.name).trim() || key.trim()), provider_key: key.trim() })
  const exact = group.find(([key]) => key.trim().toLowerCase() === identity)
  if (exact) return providerRecordEnabled(exact[1]) ? { entry: own(exact), refused: null } : { entry: null, refused: 'disabled' }
  const enabled = group.filter(([, record]) => providerRecordEnabled(record))
  if (enabled.length > 1) return { entry: null, refused: 'ambiguous' }
  if (enabled.length === 1) return { entry: own(enabled[0]!), refused: null }
  return { entry: null, refused: 'disabled' }
}

function legacyCustomEntries(config: Config): Dict[] {
  const entries = config.custom_providers
  return Array.isArray(entries) ? entries.filter(isDict).map((e) => customEntry(e, str(e.name), '')) : []
}

/**
 * Read-only, legacy-shaped view of the configured custom providers: `custom_providers` entries, then each native
 * `providers` identity they do not already own. Native mapping keys are identities and their `name` is a label
 * (`display_name`). An empty or malformed legacy store has no winners. Disabled and ambiguous native identities
 * are left out. Never written back into config (TAL-1654, TAL-1757).
 */
export function customProviderEntries(config: Config, plugins?: ReadonlySet<string>): Dict[] {
  const entries = legacyCustomEntries(config)
  const seen = new Set(entries.map((e) => customProviderSlug(e.name)))
  for (const [identity, group] of nativeCustomIdentities(config, plugins)) {
    if (seen.has(identity)) continue
    const { entry } = nativeCustomOwner(identity, group)
    if (entry) entries.push(entry)
  }
  return entries
}

/**
 * Whether a read-view entry is a native `providers` record (it carries `provider_key`). Only its own identity selects
 * it; unlike a legacy entry, it never lends metadata to another provider that shares its URL (TAL-1976).
 */
export const isNativeCustomEntry = (entry: Dict): boolean => Boolean(str(entry.provider_key).trim())

/**
 * The record owning one `custom:<slug>` route, for credential, endpoint, context and default lookups: a legacy entry
 * wins, else the native owner. A selected native owner keeps its key and metadata (TAL-1654).
 */
export function customProviderOwner(config: Config, provider: unknown, plugins?: ReadonlySet<string>): CustomProviderOwner {
  const identity = customProviderSlug(provider)
  if (!identity) return { entry: null, refused: null }
  const legacy = legacyCustomEntries(config).find((e) => customProviderSlug(e.name) === identity)
  if (legacy) return { entry: legacy, refused: null }
  return nativeCustomOwner(identity, nativeCustomIdentities(config, plugins).get(identity))
}

/** Markers older Agents wrote inside a `models` mapping; never model ids (Agent `_declared_model_ids`). */
const MODEL_LIST_SENTINELS = new Set(['__explicit_model_allowlist__', '__discovered_model_catalog__'])
const PY_STRING_ITEM = /\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")\s*(?:,|$)/y

/**
 * A `models` string as `hermes config set` and the JSON editor save a list (Agent `parse_config_string_list`): a JSON
 * array, a Python literal list of strings, else one id. A string that opens a list but does not decode lists nothing.
 */
function decodedModelList(raw: string): unknown[] {
  const text = raw.trim()
  if (!text.startsWith('[')) return [text]
  try { const parsed: unknown = JSON.parse(text); return Array.isArray(parsed) ? parsed : [] } catch { /* a Python literal */ }
  const inner = text.endsWith(']') ? text.slice(1, -1) : null
  if (inner === null) return []
  const items: string[] = []
  PY_STRING_ITEM.lastIndex = 0
  while (PY_STRING_ITEM.lastIndex < inner.length && inner.slice(PY_STRING_ITEM.lastIndex).trim()) {
    const match = PY_STRING_ITEM.exec(inner)
    if (!match) return []
    items.push((match[1] ?? match[2] ?? '').replace(/\\(.)/g, '$1'))
  }
  return items
}

export function configuredModelIds(raw: unknown): string[] {
  const list = typeof raw === 'string' ? decodedModelList(raw) : raw
  const candidates: unknown[] = isDict(list) ? Object.keys(list) : Array.isArray(list) ? list : []
  const ids: string[] = []
  for (const item of candidates) {
    const candidate = isDict(item) ? (item.id ?? item.model ?? item.name) : item
    const id = str(candidate).trim()
    if (id && !MODEL_LIST_SENTINELS.has(id) && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * TAL-1132 (Python `_custom_provider_allowlist_ids`): the ids a custom record's `models` pins. A discovery snapshot and a
 * per-model metadata mapping pin nothing, because the live catalog may serve more; `discover_models: false` pins either.
 */
export function pinnedModelIds(entry: Dict): string[] {
  const discovers = !('discover_models' in entry) || flagOn(entry.discover_models)
  if (discovers && (entry.models_discovered === true || isDict(entry.models))) return []
  return configuredModelIds(entry.models)
}

export function configuredModelOptions(raw: unknown): { id: string; label: string }[] {
  const labels = new Map<string, string>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isDict(item)) continue
      const id = str(item.id ?? item.model ?? item.name).trim()
      if (!id || labels.has(id)) continue
      labels.set(id, str(item.label).trim() || id)
    }
  }
  return configuredModelIds(raw).map((id) => ({ id, label: labels.get(id) ?? id }))
}

export function effectiveDefaultModel(config: Config, env: Record<string, string | undefined>): string {
  let model = (env.TALARIA_WEB_DEFAULT_MODEL ?? '').trim()
  const modelCfg = config.model
  if (typeof modelCfg === 'string') model = modelCfg.trim()
  else if (isDict(modelCfg)) {
    const d = str(modelCfg.default).trim()
    if (d) model = d
  }
  for (const name of ['HERMES_MODEL', 'OPENAI_MODEL', 'LLM_MODEL']) {
    const v = (env[name] ?? '').trim()
    if (v) return v
  }
  return model
}

export function modelSection(config: Config): Dict {
  return dict(config.model)
}

/** The model fields of either config form: the mapping, or a bare `model: <id>`. */
const modelFields = (config: Config): Dict => (typeof config.model === 'string' ? { default: config.model } : modelSection(config))

const customEntryNamed = (entry: Dict, provider: string): boolean => customProviderSlug(entry.name) === customProviderSlug(provider) || str(entry.name).trim().toLowerCase() === provider

/**
 * TAL-1940: each name a plugin declares for itself → that plugin's id. A built-in (id or alias), another plugin's id and
 * a custom endpoint keep a name they share with an alias; two plugins declaring one alias resolve as the Agent's registry
 * does, to the later one.
 */
export function pluginAliasTargets(config: Config, plugins: readonly { name: string; aliases?: string[] | undefined }[]): ReadonlyMap<string, string> {
  const ids = new Set(plugins.map((p) => p.name))
  const custom = customProviderEntries(config, ids)
  const targets = new Map<string, string>()
  for (const plugin of plugins) {
    for (const alias of plugin.aliases ?? []) {
      if (!isReservedProviderId(alias, ids) && !custom.some((e) => customEntryNamed(e, alias))) targets.set(alias, plugin.name)
    }
  }
  return targets
}

/** Python `_resolve_configured_provider_id` (simplified): heal `local`, keep custom slugs, alias the rest. */
export function activeProviderFromConfig(config: Config, plugins?: ReadonlySet<string>, pluginAliases?: ReadonlyMap<string, string>): string | null {
  const model = modelSection(config)
  let provider = str(model.provider).trim().toLowerCase()
  if (!provider) return null
  if (provider === 'local') provider = 'custom'
  if (provider.startsWith('custom:')) return provider
  // Only a legacy name can claim a bare built-in or plugin selector; native records need their explicit custom id.
  const entries = isReservedProviderId(provider, plugins) ? legacyCustomEntries(config) : customProviderEntries(config, plugins)
  const named = entries.find((e) => customEntryNamed(e, provider))
  if (named) return customProviderSlug(named.name) || 'custom'
  return pluginAliases?.get(provider) ?? (canonicaliseProviderId(provider) || provider)
}

// ── max_tokens ────────────────────────────────────────────────────────

/** A config count such as `max_tokens` or `goals.max_turns`: a positive integer, else `null` (unset). */
export function positiveInt(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  const n = typeof raw === 'number' ? Math.trunc(raw) : Number.parseInt(str(raw), 10)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** TAL-2160: `max_tokens_source` names where the turn's limit comes from: the profile's root key, the Agent's `agent.max_tokens`, or neither. */
export interface MaxTokensStatus { max_tokens: number | null; max_tokens_effective: number | null; max_tokens_fallback: number | null; max_tokens_source: 'profile' | 'agent' | 'none' }
export const MAX_TOKENS_UNAVAILABLE: MaxTokensStatus = { max_tokens: null, max_tokens_effective: null, max_tokens_fallback: null, max_tokens_source: 'none' }

export function maxTokensStatus(config: Config): MaxTokensStatus {
  const root = positiveInt(config.max_tokens)
  const fallback = config.max_tokens === undefined || config.max_tokens === null ? positiveInt(dict(config.agent).max_tokens) : null
  return { max_tokens: root, max_tokens_effective: root ?? fallback, max_tokens_fallback: fallback, max_tokens_source: root !== null ? 'profile' : fallback !== null ? 'agent' : 'none' }
}

export async function setMaxTokens(store: AgentConfig, home: string, value: unknown): Promise<MaxTokensStatus> {
  const raw = typeof value === 'string' ? value.trim() : value
  const clear = raw === null || raw === undefined || raw === ''
  const parsed = positiveInt(raw)
  if (!clear && parsed === null) return maxTokensStatus(await store.read(home))
  const config = await store.update(home, (c) => {
    if (clear) {
      if (!('max_tokens' in c)) return false
      Reflect.deleteProperty(c, 'max_tokens')
    } else c.max_tokens = parsed
  })
  return maxTokensStatus(config)
}

// ── compression ───────────────────────────────────────────────────────

export const configBoolean = (value: unknown): boolean => typeof value === 'string' ? truthy(value) : pyBool(value)

/** TAL-2852: the Agent's `VOICE_DEFAULTS` (`hermes_cli/config_defaults_voice.py`) for each `voice.*` key a profile leaves out. */
const VOICE_DEFAULTS = { barge_in: true, barge_in_grace_seconds: 0.5, barge_in_threshold_multiplier: 3.0, stop_phrases: ['stop'] }
const voiceNumber = (value: unknown, fallback: number): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback

/** TAL-2908: Talk mode's own end-of-speech silence; the Agent's `voice.silence_duration` tunes its local microphone loop, not Talaria's. */
export const TALK_END_OF_SPEECH_MS = 1200

/**
 * TAL-2852: the profile's Talk mode timing from its `voice` block; each missing or malformed key takes the Agent default.
 * End of speech (TAL-2908) and the thinking tone (TAL-2915, the `talk_thinking_sound` setting) are Talaria's.
 */
export function talkTiming(config: Config, thinkingSound: boolean): TalkTiming {
  const voice = dict(config.voice)
  return {
    end_of_speech_ms: TALK_END_OF_SPEECH_MS,
    barge_in: 'barge_in' in voice && voice.barge_in !== null ? configBoolean(voice.barge_in) : VOICE_DEFAULTS.barge_in,
    barge_in_grace_ms: Math.round(voiceNumber(voice.barge_in_grace_seconds, VOICE_DEFAULTS.barge_in_grace_seconds) * 1000),
    barge_in_threshold_multiplier: voiceNumber(voice.barge_in_threshold_multiplier, VOICE_DEFAULTS.barge_in_threshold_multiplier),
    thinking_sound: thinkingSound,
  }
}

/** Agent `_load_voice_stop_phrases`: lowercased, trimmed `voice.stop_phrases`; a bare string is one phrase, `[]` disables, anything malformed is the default. */
export function voiceStopPhrases(config: Config): string[] {
  let raw = dict(config.voice).stop_phrases ?? VOICE_DEFAULTS.stop_phrases
  if (typeof raw === 'string') raw = [raw]
  if (!Array.isArray(raw)) return VOICE_DEFAULTS.stop_phrases
  return raw.filter((p) => typeof p === 'string' || typeof p === 'number').map((p) => String(p).trim().toLowerCase()).filter(Boolean)
}

/** Agent `is_voice_stop_phrase`: the whole utterance, lowercased with surrounding punctuation and whitespace stripped, is a phrase. */
export const isVoiceStopPhrase = (text: string, phrases: readonly string[]): boolean => {
  const cleaned = text.trim().toLowerCase().replace(/^[.,!?;:\s"']+|[.,!?;:\s"']+$/g, '')
  return cleaned !== '' && phrases.includes(cleaned)
}

export const PREPARE_AHEAD_KEY = 'compression.prepare_ahead'

/**
 * TAL-1825: the profile's prepared compaction choice, by the Agent's `is_truthy_value`; null when the Agent does not
 * offer it or the config is unavailable. TAL-3178: an unset key is the Agent's own default, which v1.0.3 turned on.
 */
export async function compressionPrepareAhead(store: AgentConfig, home: string): Promise<boolean | null> {
  const { declared, default: agentDefault } = await store.declaredKey(PREPARE_AHEAD_KEY)
  if (!declared) return null
  try {
    const value = dict((await store.read(home)).compression).prepare_ahead
    return configBoolean(value ?? agentDefault)
  } catch {
    return null
  }
}

// ── skill index width ─────────────────────────────────────────────────

export const SKILL_INDEX_DESC_LIMIT_KEY = 'skills.index_desc_limit'
/** TAL-2728: the clamp of the Agent's `get_skill_desc_limit` (`agent/skill_utils.py`), whose `DEFAULT_CONFIG` holds its low end. */
export const SKILL_INDEX_DESC_LIMIT_RANGE = { min: 60, max: 1024 }

/** `skills.index_desc_limit` as `get_skill_desc_limit` reads it: an integer or integer string, clamped; null (the default) otherwise. */
export function skillIndexDescLimit(value: unknown): number | null {
  const n = typeof value === 'string' && /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : value
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) return null
  return Math.max(SKILL_INDEX_DESC_LIMIT_RANGE.min, Math.min(n, SKILL_INDEX_DESC_LIMIT_RANGE.max))
}

export interface SkillIndexDescLimitBounds { default: number; min: number; max: number }

/**
 * TAL-2728: the profile's skill index width and the bounds an edit may use; bounds are null when the Agent does not offer the key or
 * the config is unavailable. The Agent reads `skills.*` raw from the profile's own config.yaml, so no managed overlay or
 * `HERMES_CONFIG_PATH` applies, as with skill toggles.
 */
export async function skillIndexDescLimitStatus(store: AgentConfig, home: string): Promise<{ skill_index_desc_limit: number | null; skill_index_desc_limit_bounds: SkillIndexDescLimitBounds | null }> {
  const unavailable = { skill_index_desc_limit: null, skill_index_desc_limit_bounds: null }
  const { declared, default: agentDefault } = await store.declaredKey(SKILL_INDEX_DESC_LIMIT_KEY)
  if (!declared) return unavailable
  try {
    const value = dict((await store.read(home, { profileFile: true })).skills).index_desc_limit
    return { skill_index_desc_limit: skillIndexDescLimit(value), skill_index_desc_limit_bounds: { default: skillIndexDescLimit(agentDefault) ?? SKILL_INDEX_DESC_LIMIT_RANGE.min, ...SKILL_INDEX_DESC_LIMIT_RANGE } }
  } catch {
    return unavailable
  }
}

/** A saveable width: null or empty resets to the Agent default; anything else must be an integer in range. Undefined when invalid. */
export function parseSkillIndexDescLimit(value: unknown): number | null | undefined {
  if (value === null || value === '') return null
  const { min, max } = SKILL_INDEX_DESC_LIMIT_RANGE
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined
}

/** Writes the width into the profile's own `skills` section, or removes it to reset; the section's other keys stay. */
export async function setSkillIndexDescLimit(store: AgentConfig, home: string, value: number | null): Promise<void> {
  await store.update(home, (c) => {
    const skills = dict(c.skills)
    if (value === null) {
      if (!('index_desc_limit' in skills)) return false
      Reflect.deleteProperty(skills, 'index_desc_limit')
    } else skills.index_desc_limit = value
    c.skills = skills
  }, { profileFile: true })
}

// ── x_search credential provider ──────────────────────────────────────

export const X_SEARCH_PROVIDER_KEY = 'x_search.provider'

/**
 * TAL-3128: `x_search.provider` as the Agent reads it (`plugins/web/xai/x_search.py`): `null`/unset/empty is `auto`
 * (prefers `XAI_API_KEY`, falls back to OAuth), `"xai"` selects the API key, and `"xai-oauth"` selects xAI OAuth.
 */
export function normalizeXSearchProvider(value: unknown): XSearchProvider {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (raw === 'xai' || raw === 'xai-oauth') return raw
  return 'auto'
}

/** TAL-3128: an administrator's pin of `x_search.provider`, when the managed config sets it. */
export function managedXSearchProvider(managed: Config): XSearchProvider | undefined {
  const xSearch = dict(managed.x_search)
  return 'provider' in xSearch ? normalizeXSearchProvider(xSearch.provider) : undefined
}

/** TAL-3128: the active profile's `x_search.provider`; null when the Agent does not declare it or the config is unavailable. */
export async function xSearchProvider(store: AgentConfig, home: string): Promise<XSearchProvider | null> {
  if (!(await store.declaresKey(X_SEARCH_PROVIDER_KEY))) return null
  try {
    return normalizeXSearchProvider(dict((await store.read(home)).x_search).provider)
  } catch {
    return null
  }
}

/** TAL-3128: persist `x_search.provider` (`null` for `auto`, `'xai'`, or `'xai-oauth'`) while keeping sibling `x_search` keys. */
export async function setXSearchProvider(store: AgentConfig, home: string, value: XSearchProvider): Promise<void> {
  const stored = value === 'auto' ? null : value
  await store.update(home, (c) => { c.x_search = { ...dict(c.x_search), provider: stored } })
}

// ── security switches ─────────────────────────────────────────────────

/** A boolean `security.<field>` key the Settings view offers as a switch, when the installed Agent reads it. */
export interface SecuritySwitch {
  /** The Settings view field and the key's name under `security`. */
  readonly field: 'redact_phone_numbers' | 'require_https_downloads'
  /** The key's value as the Agent reads it from a config. */
  readonly read: (config: Config) => boolean
  /** The 409 message when the installed Agent does not read the key. */
  readonly unavailable: string
}

/**
 * TAL-2651: `security.redact_phone_numbers` as the Agent reads it (`agent/redact_phone_policy.py`): only a YAML `false`
 * keeps phone numbers in assistant replies; anything else, absent and malformed included, masks them.
 */
const PHONE_REDACTION: SecuritySwitch = { field: 'redact_phone_numbers', read: (config) => dict(config.security).redact_phone_numbers !== false, unavailable: 'This Agent does not offer keeping phone numbers in chat.' }

/** TAL-3226: `security.require_https_downloads` as the Agent's package manager reads it (`pm/downloader.py`): only a YAML `true` refuses a plain-http npm mirror. */
const HTTPS_DOWNLOADS: SecuritySwitch = { field: 'require_https_downloads', read: (config) => dict(config.security).require_https_downloads === true, unavailable: 'This Agent does not offer requiring HTTPS for package downloads.' }

export const SECURITY_SWITCHES = [PHONE_REDACTION, HTTPS_DOWNLOADS] as const

export const securitySwitchKey = (sw: SecuritySwitch): string => `security.${sw.field}`

/** An administrator's pin of the switch's key, when the managed config sets it. */
export function managedSecuritySwitch(sw: SecuritySwitch, managed: Config): boolean | undefined {
  return sw.field in dict(managed.security) ? sw.read(managed) : undefined
}

/** The switch's effective value: the Agent lays administrator policy over the profile file. Throws when either is unreadable. */
async function effectiveSecuritySwitch(sw: SecuritySwitch, store: AgentConfig, home: string): Promise<boolean> {
  const { config, managed } = await store.readWithManaged(home)
  return managedSecuritySwitch(sw, managed) ?? sw.read(config)
}

/**
 * TAL-2651: the profile, or an administrator pin over it, opted out of masking phone numbers in assistant replies, on
 * an Agent that offers it. Anything unknown keeps the mask.
 */
export async function chatKeepsPhoneNumbers(store: AgentConfig, home: string): Promise<boolean> {
  try {
    // Every transcript read asks. A profile that masks, under a last-read administrator overlay that pins no opt-out,
    // costs only the cached config read; a pin added since is honoured from the next config read, masked until then.
    if (PHONE_REDACTION.read(await store.read(home)) && managedSecuritySwitch(PHONE_REDACTION, store.peekManaged(home) ?? {}) !== false) return false
    return !(await effectiveSecuritySwitch(PHONE_REDACTION, store, home)) && await store.declaresKey(securitySwitchKey(PHONE_REDACTION))
  } catch {
    return false
  }
}

/** The Settings value of a security switch; null when the Agent does not read its key or the config cannot be read. */
export async function securitySwitch(sw: SecuritySwitch, store: AgentConfig, home: string): Promise<boolean | null> {
  if (!(await store.declaresKey(securitySwitchKey(sw)))) return null
  try {
    return await effectiveSecuritySwitch(sw, store, home)
  } catch {
    return null
  }
}

export async function setSecuritySwitch(sw: SecuritySwitch, store: AgentConfig, home: string, enabled: boolean): Promise<void> {
  await store.update(home, (c) => { c.security = { ...dict(c.security), [sw.field]: enabled } })
}

// ── agent approvals ───────────────────────────────────────────────────

export function managedAgentApprovals(managed: Config): boolean | undefined {
  const talaria = dict(managed.talaria)
  return 'agent_approvals' in talaria ? configBoolean(talaria.agent_approvals) : undefined
}

/**
 * TAL-1169: the profile's `talaria.agent_approvals`, a Talaria key the Agent ignores: whether an agent with the talaria
 * toolset may approve once or deny another session's pending command. Off unless set, read as `compression.prepare_ahead`
 * is. Administrator policy wins over the profile value. An unreadable config is treated as off.
 */
export async function agentApprovals(store: AgentConfig, home: string): Promise<boolean | null> {
  try {
    const { config, managed } = await store.readWithManaged(home)
    return managedAgentApprovals(managed) ?? configBoolean(dict(config.talaria).agent_approvals)
  } catch {
    return null
  }
}

export async function setAgentApprovals(store: AgentConfig, home: string, enabled: boolean): Promise<void> {
  await store.update(home, (c) => { c.talaria = { ...dict(c.talaria), agent_approvals: enabled } })
}

// ── group discussion limits ───────────────────────────────────────────

/** TAL-1828: the key whose presence means the Agent reads both limits; they arrived together in v0.22.6. */
export const DISCUSSION_LIMITS_KEY = 'hosted_rooms.discussion.max_rounds'
const DISCUSSION_LIMIT_DEFAULTS = { max_rounds: 3, max_messages: 10 }
export type DiscussionLimits = typeof DISCUSSION_LIMIT_DEFAULTS

/** The limits a gateway loads from this config. Agent `_discussion_limits`: one malformed value drops both to the defaults. */
export function discussionLimits(config: Config): DiscussionLimits {
  const limits = { ...DISCUSSION_LIMIT_DEFAULTS, ...dict(dict(config.hosted_rooms).discussion) }
  const valid = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0
  return valid(limits.max_rounds) && valid(limits.max_messages) ? { max_rounds: limits.max_rounds, max_messages: limits.max_messages } : { ...DISCUSSION_LIMIT_DEFAULTS }
}

// ── reasoning ─────────────────────────────────────────────────────────

export interface ReasoningStatus { show_reasoning: boolean; reasoning_effort: string; supported_efforts: string[]; effort_options: string[]; supports_reasoning_effort: boolean; supports_thinking_toggle: boolean; supports_session_scope: boolean }

export const PERSISTENT_REASONING_EFFORT = 'persistent'

export interface RouteEfforts { efforts: string[]; persistent_rejection?: string | null | undefined }

export type EffortsResolver = (model: string, provider: string, baseUrl: string) => Promise<string[]>

/** TAL-3247: Agent's refusal text when `persistent` is picked on an incapable route, with a server fallback for older Agents without `hermes_cli.reasoning_persistent`. */
export const persistentRejectionMessage = (model: string, agentMessage?: string | null): string => {
  const msg = str(agentMessage).trim()
  return msg || `Persistent reasoning is only available for GPT-6.3 Astra on OpenAI or ChatGPT/Codex routes (current model: ${str(model).trim() || 'unknown'}).`
}

/** Python `_KNOWN_REASONING_PROVIDERS`: providers whose models take supra-`xhigh` levels even when unresolved. */
const KNOWN_REASONING_PROVIDERS = new Set(['anthropic', 'claude', 'anthropic-claude', 'openai', 'openai-api', 'openai-codex', 'azure', 'azure-openai', 'azure-foundry', 'bedrock', 'aws-bedrock', 'vertex', 'google-vertex', 'gemini', 'google', 'google-gemini', 'deepseek', 'x-ai', 'xai', 'grok', 'copilot', 'github-copilot', 'openrouter'])

/**
 * Python `coerce_reasoning_effort_for_model` (ceiling ladder, `none` passthrough). With no resolved capability list a
 * `max`/`ultra` level degrades to `xhigh` unless the provider is known reasoning-capable, so an unknown or custom
 * endpoint never receives a supra-ceiling level. TAL-3247: `persistent` is route-gated (not on the ladder), so it is
 * kept only when `supported` lists it and otherwise resolves to the provider default (`''`).
 */
export function coerceReasoningEffort(effort: string, supported: string[], provider = ''): string {
  const raw = effort.trim().toLowerCase()
  if (!raw) return ''
  if (raw === 'none') return 'none'
  if (!(VALID_REASONING_EFFORTS as readonly string[]).includes(raw)) return ''
  const levels = supported.filter((e) => e !== 'none')
  if (raw === PERSISTENT_REASONING_EFFORT) return levels.includes(PERSISTENT_REASONING_EFFORT) ? PERSISTENT_REASONING_EFFORT : ''
  const ladder = (VALID_REASONING_EFFORTS as readonly string[]).filter((e) => e !== PERSISTENT_REASONING_EFFORT)
  if (!levels.length) {
    const supra = ladder.slice(ladder.indexOf('xhigh') + 1)
    if (supra.includes(raw) && !KNOWN_REASONING_PROVIDERS.has(resolveProviderAlias(provider))) return 'xhigh'
    return raw
  }
  if (levels.includes(raw)) return raw
  for (let i = ladder.indexOf(raw) - 1; i >= 0; i -= 1) {
    const level = ladder[i]
    if (level && levels.includes(level)) return level
  }
  return raw
}

/** TAL-2529: a picker's levels: the route's own, then the current effort when it is set and not one of them (a saved `none`). */
export function pickerEfforts(supported: string[], effort: string | null): string[] {
  return effort && !supported.includes(effort) ? [...supported, effort] : supported
}

/** The Web display preference, shared by the settings response and native-owner watches. */
export function showReasoning(config: Config): boolean {
  const display = dict(config.display)
  const webui = dict(dict(display.platforms).webui).show_reasoning
  const boolean = (value: unknown): boolean | undefined => {
    if (typeof value === 'boolean') return value
    if (typeof value !== 'string') return undefined
    const normalized = value.trim().toLowerCase()
    if (['true', 'on', 'yes', '1'].includes(normalized)) return true
    if (['false', 'off', 'no', '0'].includes(normalized)) return false
    return undefined
  }
  return boolean(webui) ?? boolean(display.show_reasoning) ?? true
}

/** TAL-1647: a chat's own effort wins; `null` (a legacy chat, or no chat) inherits the profile's `agent.reasoning_effort`. */
export function effectiveReasoningEffort(config: Config, chosen: string | null = null): string {
  return chosen ?? str(dict(config.agent).reasoning_effort)
}

// ── speed ─────────────────────────────────────────────────────────────

export type ServiceTier = SpeedTier['service_tier']
const SERVICE_TIERS: readonly string[] = ['default', 'priority', 'ultrafast'] satisfies ServiceTier[]
export const validServiceTier = (raw: unknown): raw is ServiceTier => typeof raw === 'string' && SERVICE_TIERS.includes(raw)

/**
 * TAL-1423: the profile's `model.service_tier` for a turn on `model`/`provider`. It applies only to the configured main
 * model, as the sidecar's `_main_model_request_overrides` matched it: the same model id, and the same provider unless the
 * main one is unset or `auto`, which resolves at runtime.
 */
export function profileServiceTier(config: Config, model: string | null, provider: string | null): ServiceTier {
  const main = modelSection(config)
  const mainModel = str(main.default || main.name).trim()
  const mainProvider = str(main.provider).trim().toLowerCase()
  if (!mainModel || mainModel !== str(model).trim()) return 'default'
  if (mainProvider && mainProvider !== 'auto' && canonicaliseProviderId(mainProvider) !== canonicaliseProviderId(str(provider).trim().toLowerCase())) return 'default'
  const tier = str(main.service_tier).trim().toLowerCase()
  return validServiceTier(tier) ? tier : 'default'
}

/** TAL-1423: the speed a chat's turns ask for: its own pick, else the profile's main-model tier. The Agent's resolver decides what is sent. */
export const chatServiceTier = (config: Config, chosen: string | null, model: string | null, provider: string | null): ServiceTier =>
  validServiceTier(chosen) ? chosen : profileServiceTier(config, model, provider)

/** TAL-1423: the speed a chat runs at, given the tiers its route offers: what it asks for when offered, else `default`. */
export const effectiveServiceTier = (asked: ServiceTier, tiers: SpeedTier[]): ServiceTier => tiers.some((t) => t.service_tier === asked) ? asked : 'default'

/** TAL-1647: the profile default a new chat keeps as its own; `''` (none set) is the provider default. */
export function profileReasoningEffort(config: Config): string {
  const raw = str(dict(config.agent).reasoning_effort).trim().toLowerCase()
  return validReasoningEffort(raw) ? raw : ''
}

/** Shared route resolution for reasoning capability checks, including the effective endpoint URL (TAL-3247). */
export function resolvedReasoningRoute(config: Config, opts: { model?: string | null; provider?: string | null; baseUrl?: string | null } = {}): { model: string; provider: string; baseUrl: string } {
  let model = str(opts.model).trim()
  let provider = str(opts.provider).trim()
  let baseUrl = str(opts.baseUrl).trim()
  if (!model) {
    const m = modelSection(config)
    model = str(m.default ?? m.name).trim()
    if (!provider && m.provider) provider = str(m.provider).trim()
    if (!baseUrl && m.base_url) baseUrl = str(m.base_url).trim()
  }
  if (!baseUrl && provider) baseUrl = modelBaseUrl(config, provider)
  return { model, provider, baseUrl }
}

export async function reasoningStatus(config: Config, resolve: EffortsResolver, opts: { model?: string | null; provider?: string | null; baseUrl?: string | null; effort?: string | null } = {}): Promise<ReasoningStatus> {
  const { model, provider, baseUrl } = resolvedReasoningRoute(config, opts)
  const supported = model ? await resolve(model, provider, baseUrl) : []
  const effort = coerceReasoningEffort(effectiveReasoningEffort(config, opts.effort ?? null), supported, provider)
  return {
    show_reasoning: showReasoning(config),
    reasoning_effort: effort,
    supported_efforts: supported,
    effort_options: pickerEfforts(supported, effort),
    supports_reasoning_effort: supported.length > 0,
    supports_thinking_toggle: supported.length > 0,
    supports_session_scope: true,
  }
}

export function validReasoningEffort(effort: string): boolean {
  const raw = effort.trim().toLowerCase()
  return !raw || raw === 'none' || (VALID_REASONING_EFFORTS as readonly string[]).includes(raw)
}

// ── personalities ─────────────────────────────────────────────────────

export type PersonalityRow = SidecarResult<'personalities.list'>['personalities'][number]

/** The personality `name` selects, compared case-folded as the Agent does; undefined when there is none. */
export function findPersonality(rows: PersonalityRow[], name: string): PersonalityRow | undefined {
  const key = name.trim().toLowerCase()
  return key ? rows.find((row) => row.name.toLowerCase() === key) : undefined
}

// ── advanced model options / auxiliary slots ──────────────────────────

function coerceOptionalPositiveInt(value: unknown, field: string): number | '' | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' && !value.trim()) return ''
  const n = typeof value === 'number' ? value : Number(str(value).trim())
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${field} must be a positive integer`)
  return n
}

/** TAL-1958: the Agent expands `${VAR}` when it loads config.yaml, so a caller's value here must not name a secret to send out. */
function refuseReference(field: string, value: unknown): void {
  if (hasReference(value)) throw new Error(`${field} cannot contain a \${...} reference`)
}

/** Python `_apply_advanced_model_options` (in place). */
export function applyAdvancedModelOptions(target: Dict, advanced: unknown): void {
  if (advanced === null || advanced === undefined) return
  if (!isDict(advanced)) throw new Error('advanced model options must be an object')
  if ('base_url' in advanced) {
    refuseReference('base_url', advanced.base_url)
    const base = str(advanced.base_url).trim().replace(/\/+$/, '')
    if (base) target.base_url = base
    else Reflect.deleteProperty(target, 'base_url')
  }
  for (const field of ['timeout', 'download_timeout', 'max_concurrency']) {
    if (!(field in advanced)) continue
    const coerced = coerceOptionalPositiveInt(advanced[field], field)
    if (coerced === '') Reflect.deleteProperty(target, field)
    else if (coerced !== null) target[field] = coerced
  }
  if ('extra_body' in advanced) {
    let extra: unknown = advanced.extra_body
    if (typeof extra === 'string') {
      const text = extra.trim()
      try { extra = text ? JSON.parse(text) : {} } catch { throw new Error('extra_body must be valid JSON') }
    }
    refuseReference('extra_body', extra)
    if (extra === null || extra === undefined || extra === '') Reflect.deleteProperty(target, 'extra_body')
    else if (isDict(extra)) {
      if (Object.keys(extra).length) target.extra_body = extra
      else Reflect.deleteProperty(target, 'extra_body')
    } else throw new Error('extra_body must be a JSON object')
  }
  if ('service_tier' in advanced) {
    const tier = str(advanced.service_tier).trim().toLowerCase()
    if (!tier || tier === 'default') Reflect.deleteProperty(target, 'service_tier')
    else if (tier === 'priority' || tier === 'ultrafast') target.service_tier = tier
    else throw new Error('service_tier must be one of: default, priority, ultrafast')
  }
  if (advanced.api_key_clear) Reflect.deleteProperty(target, 'api_key')
  refuseReference('api_key', advanced.api_key)
  const apiKey = str(advanced.api_key).trim()
  if (apiKey) target.api_key = apiKey
}

/** Agent `clear_model_endpoint_credentials`: a route block's inline keys, key pointers and transport, all bound to its endpoint. */
const ROUTE_CREDENTIAL_KEYS = ['api_key', 'api', 'key_env', 'api_key_env', 'api_mode']

/** Agent `normalize_route_base_url`: one spelling per endpoint (host case, default port, trailing slash, fragment). */
function routeUrl(raw: unknown): string {
  const text = str(raw).trim()
  try {
    const url = new URL(text)
    if (!url.hostname) return text
    url.hash = ''
    url.pathname = url.pathname.replace(/\/+$/, '')
    return url.href
  } catch { return text }
}

const routeOrigin = (url: string): string => { try { return new URL(url).origin } catch { return 'null' } }

/**
 * TAL-2294: Agent `clear_aux_credentials_on_route_change`, applied to a route block after a writer re-points it. A new
 * provider or endpoint drops the old endpoint's keys, key pointers and `api_mode`, so the Agent never hands them to the
 * new route; only a key this write entered stays. A model-only edit, a re-spelt URL, and a bare `custom` path change on
 * one origin (its key binds to the origin) keep them; any other writer that re-points a block calls this too. Empty values carry nothing and stay as written.
 */
export function bindCredentialsToRoute(previous: Dict, route: Dict, advanced: unknown): Dict {
  const identity = (block: Dict): [string, string] => { const p = str(block.provider).trim().toLowerCase(); return [p === 'auto' ? '' : p, routeUrl(block.base_url)] }
  const [[oldProvider, oldUrl], [provider, url]] = [identity(previous), identity(route)]
  if (oldProvider === provider && oldUrl === url) return route
  if (provider === 'custom' && oldProvider === 'custom' && routeOrigin(url) !== 'null' && routeOrigin(url) === routeOrigin(oldUrl)) return route
  const entered = isDict(advanced) && Boolean(str(advanced.api_key).trim())
  for (const key of ROUTE_CREDENTIAL_KEYS) if (!(key === 'api_key' && entered) && key in route && route[key] !== '') Reflect.deleteProperty(route, key)
  return route
}

export function publicAdvancedModelOptions(modelCfg: Dict): Dict {
  return {
    base_url: str(modelCfg.base_url).trim(),
    timeout: modelCfg.timeout ?? '',
    download_timeout: modelCfg.download_timeout ?? '',
    max_concurrency: modelCfg.max_concurrency ?? '',
    extra_body: isDict(modelCfg.extra_body) ? modelCfg.extra_body : {},
    api_key_set: Boolean(str(modelCfg.api_key).trim()),
  }
}

/** Effective configured endpoint, shared by speed display and validation after model selection. */
export function modelBaseUrl(config: Config, provider: string): string {
  const pid = canonicaliseProviderId(provider)
  const model = modelSection(config)
  if (canonicaliseProviderId(model.provider) === pid && str(model.base_url).trim()) return str(model.base_url).trim()
  // The owner lookup keeps the slug as written: canonicalising folds `custom:my_box` into another identity.
  if (pid.startsWith('custom:')) return str(customProviderOwner(config, provider).entry?.base_url).trim()
  const providers = dict(config.providers)
  const key = Object.keys(providers).find((k) => canonicaliseProviderId(k) === pid)
  return str(dict(key ? providers[key] : null).base_url).trim()
}

function auxTaskPayload(slot: AuxSlot, entry: unknown, reasoning: AuxReasoning | undefined): Dict {
  const e = dict(entry)
  return {
    task: slot.key,
    provider: str(e.provider).trim() || 'auto',
    model: str(e.model).trim(),
    base_url: str(e.base_url).trim(),
    timeout: e.timeout ?? '',
    download_timeout: e.download_timeout ?? '',
    max_concurrency: e.max_concurrency ?? '',
    extra_body: isDict(e.extra_body) ? e.extra_body : {},
    api_key_set: Boolean(str(e.api_key).trim()),
    label: slot.label,
    description: slot.description,
    inherit_from: slot.inherit_from,
    reasoning_effort: slot.reasoning_effort,
    reasoning: reasoning ?? auxiliaryReasoningState(slot, e, { options: [], unavailable: 'agent' }),
    effective: slot.effective,
  }
}

// ── auxiliary reasoning (TAL-1285) ────────────────────────────────────

/** The levels the Agent offers for a model on a provider; null when it could not say. */
export type AuxEfforts = (model: string, provider: string, baseUrl: string) => Promise<RouteEfforts | null>
export interface AuxReasoning { saved: string | null; effective: string | null; inherited: boolean; default_source: 'provider' | 'parent'; options: string[]; unavailable: 'slot' | 'model' | 'agent' | null }

const defaultSource = (task: string): AuxReasoning['default_source'] => (task === DELEGATION_TASK ? 'parent' : 'provider')
/** A slot's block: the top-level `delegation` section for the subagent slot (TAL-1273), else `auxiliary.<task>`. */
const auxEntry = (config: Config, task: string): Dict => dict(task === DELEGATION_TASK ? config.delegation : dict(config.auxiliary)[task])
/** The effort saved in a slot's block (YAML `false` is `none`); null when none is saved and the slot inherits its default. */
const savedEffort = (entry: Dict): string | null => (entry.reasoning_effort === false ? 'none' : str(entry.reasoning_effort).trim().toLowerCase() || null)
const isAutoRoute = (route: Dict): boolean => (str(route.provider).trim() || 'auto') === 'auto' && !str(route.model).trim()
const auxiliarySlotForRoute = (slot: AuxSlot, entry: Dict): AuxSlot => isAutoRoute(entry) ? slot : { ...slot, effective: null }

/**
 * The route a slot's effort applies to: its pin, else the route the Agent resolved for it (TAL-800), else the pin of the
 * slot it inherits, else the main chat model. A write that changes the slot's own route passes `effective: null`, since
 * the Agent resolved it before the write.
 */
function effortRoute(config: Config, slot: AuxSlot): { provider: string; model: string; base_url: string } {
  const pick = (route: Dict) => {
    const provider = str(route.provider).trim()
    const base_url = str(route.base_url).trim() || (provider && provider !== 'auto' ? modelBaseUrl(config, provider) : '')
    return { provider, model: str(route.model).trim(), base_url }
  }
  const entry = auxEntry(config, slot.key)
  if (!isAutoRoute(entry)) return pick(entry)
  if (slot.effective && !isAutoRoute(slot.effective)) return pick(slot.effective)
  const base = slot.inherit_from ? auxEntry(config, slot.inherit_from) : {}
  if (!isAutoRoute(base)) return pick(base)
  const main = modelSection(config)
  return pick({ provider: main.provider, model: main.default ?? main.name, base_url: main.base_url })
}

type AuxEffortCapability = Pick<AuxReasoning, 'options' | 'unavailable'> & { persistentRejection?: string | null | undefined }

/** What a slot may save: the Agent's levels for its route plus `none`, or why it may save nothing. Unknown fails closed. */
async function effortOptions(config: Config, slot: AuxSlot, resolve: AuxEfforts): Promise<AuxEffortCapability> {
  if (slot.takes_reasoning === false) return { options: [], unavailable: 'slot' }
  if (slot.takes_reasoning !== true) return { options: [], unavailable: 'agent' }
  const route = effortRoute(config, slot)
  if (!route.model) return { options: [], unavailable: 'model' }
  const result = await resolve(route.model, route.provider === 'auto' ? '' : route.provider, route.base_url)
  if (result === null) return { options: [], unavailable: 'agent' }
  const levels = [...new Set(result.efforts.map((e) => e.trim().toLowerCase()).filter((e) => e && e !== 'none'))]
  return levels.length
    ? { options: [...levels, 'none'], unavailable: null, persistentRejection: result.persistent_rejection }
    : { options: [], unavailable: 'model', persistentRejection: result.persistent_rejection }
}

function auxiliaryReasoningState(slot: AuxSlot, entry: Dict, capability: AuxEffortCapability): AuxReasoning {
  const saved = savedEffort(entry)
  return { saved, effective: slot.reasoning_effort, inherited: saved === null, default_source: defaultSource(slot.key), options: capability.options, unavailable: capability.unavailable }
}

/** Every slot's reasoning control, reading each distinct route's capability once. */
export async function auxiliaryReasoning(config: Config, slots: AuxSlot[], resolve: AuxEfforts): Promise<Map<string, AuxReasoning>> {
  const reads = new Map<string, Promise<RouteEfforts | null>>()
  const once: AuxEfforts = (model, provider, baseUrl) => {
    const key = [model, provider, baseUrl].join('\0')
    const read = reads.get(key) ?? resolve(model, provider, baseUrl)
    reads.set(key, read)
    return read
  }
  return new Map(await Promise.all(slots.map(async (slot): Promise<[string, AuxReasoning]> => {
    return [slot.key, auxiliaryReasoningState(slot, auxEntry(config, slot.key), await effortOptions(config, slot, once))]
  })))
}

/**
 * Applies a write's effort to the slot's (already re-routed) block. `requested` undefined: a route change keeps a
 * still-supported effort, steps it down the ladder where it can, and clears it otherwise; a slot that ignores efforts or
 * an Agent that cannot say leaves it alone. null clears the override. A level outside the route's options throws, so
 * the caller's update writes nothing.
 */
async function applyAuxEffort(config: Config, slot: AuxSlot, requested: string | null | undefined, resolve: AuxEfforts): Promise<void> {
  const saved = savedEffort(auxEntry(config, slot.key))
  if (requested === undefined && saved === null) return
  if (requested === null) {
    Reflect.deleteProperty(auxEntry(config, slot.key), 'reasoning_effort')
    return
  }
  const { options, unavailable, persistentRejection } = await effortOptions(config, slot, resolve)
  const block = (): Dict => {
    if (slot.key === DELEGATION_TASK) return (config.delegation = auxEntry(config, slot.key))
    const aux = (config.auxiliary = dict(config.auxiliary))
    return (aux[slot.key] = dict(aux[slot.key]))
  }
  if (requested === undefined) {
    if (unavailable === 'slot' || unavailable === 'agent' || saved === null) return
    const next = coerceReasoningEffort(saved, options)
    if (options.includes(next)) block().reasoning_effort = next
    else Reflect.deleteProperty(block(), 'reasoning_effort')
    return
  }
  if (!options.includes(requested)) {
    if (requested === PERSISTENT_REASONING_EFFORT && unavailable !== 'slot' && unavailable !== 'agent') {
      throw new Error(persistentRejectionMessage(effortRoute(config, slot).model, persistentRejection))
    }
    throw new Error(unavailable ? `${slot.label} cannot use a reasoning effort here` : `Reasoning effort '${requested}' is not supported for ${slot.label}. Valid: ${options.join(', ')}`)
  }
  block().reasoning_effort = requested
}

export function auxiliaryModels(config: Config, tiers: SpeedTier[], slots: AuxSlot[], reasoning: Map<string, AuxReasoning>): { tasks: Dict[]; main: Dict } {
  const modelCfg = modelSection(config)
  const aux = dict(config.auxiliary)
  const mainProvider = str(modelCfg.provider).trim()
  const mainModel = str(modelCfg.default ?? modelCfg.name).trim()
  return {
    tasks: slots.map((slot) => auxTaskPayload(slot, slot.key === DELEGATION_TASK ? config.delegation : aux[slot.key], reasoning.get(slot.key))),
    main: {
      provider: mainProvider,
      model: mainModel,
      supports_fast_tier: tiers.some((t) => t.service_tier === 'priority'),
      supported_speed_tiers: tiers,
      service_tier: tiers.find((t) => t.service_tier === str(modelCfg.service_tier).trim().toLowerCase())?.service_tier ?? 'default',
      ...publicAdvancedModelOptions(modelCfg),
    },
  }
}

/** Route blocks the Agent neither lists nor owns: disabled or removed plugins' tasks. Unknown ownership (no listing) names none. */
const auxiliaryOrphans = (aux: Dict, slots: string[], reserved: string[] | null): string[] =>
  reserved ? Object.keys(aux).filter((key) => isDict(aux[key]) && !slots.includes(key) && !reserved.includes(key)) : []

/** TAL-2137: whether such an orphan still holds a pin or a saved effort, which Reset All clears though no listed task shows it. */
export function unlistedAuxiliaryOverrides(config: Config, slots: AuxSlot[], reserved: string[] | null): boolean {
  const aux = dict(config.auxiliary)
  return auxiliaryOrphans(aux, slots.map((slot) => slot.key), reserved).some((key) => { const route = dict(aux[key]); return !isAutoRoute(route) || !!str(route.reasoning_effort).trim() })
}

/** A picked `/api/models` id (`@provider:model`) splits into its provider and bare model; a qualified id must agree with an explicit provider. */
function auxiliarySelection(providerRaw: string, modelRaw: string): [string, string] {
  const provider = providerRaw.trim() || 'auto'
  const model = modelRaw.trim()
  if (!model.startsWith('@')) return [provider, model]
  const parsed = parseProviderQualifiedModel(model)
  if (!parsed?.[0] || !parsed[1] || (provider !== 'auto' && canonicaliseProviderId(provider) !== canonicaliseProviderId(parsed[1]))) {
    throw new Error('provider-qualified auxiliary model must match the selected provider and include a model name')
  }
  return [provider === 'auto' ? parsed[1] : provider, parsed[0]]
}

const isCustomProvider = (provider: unknown): boolean => { const p = str(provider).trim(); return p === 'custom' || p.startsWith('custom:') }

/**
 * TAL-1273: the Agent's subagent slot. `delegate_task` reads top-level `delegation`, where Auto (inherit the parent) is
 * stored as empty strings, and a `base_url` outranks `provider`. Only `custom` keeps a direct endpoint; any other pick
 * clears its `base_url` and `api_mode` so the child really runs on the picked provider.
 */
const DELEGATION_TASK = 'delegation'
function delegationRoute(entry: unknown, provider: string, model: string, advanced: unknown): Dict {
  const route: Dict = { ...dict(entry), provider: provider === 'auto' ? '' : provider, model }
  if (provider !== 'custom') Object.assign(route, { base_url: '', api_mode: '' })
  if (isDict(advanced)) {
    // The section has no timeout, concurrency, extra_body, or speed keys; only the endpoint and its key apply.
    applyAdvancedModelOptions(route, Object.fromEntries(['base_url', 'api_key', 'api_key_clear'].filter((k) => k in advanced).map((k) => [k, advanced[k]])))
  }
  return bindCredentialsToRoute(dict(entry), route, advanced)
}

function autoAuxiliarySlot(entry: unknown): Dict {
  const slot: Dict = { ...dict(entry), provider: 'auto', model: '' }
  Reflect.deleteProperty(slot, 'base_url')
  return bindCredentialsToRoute(dict(entry), slot, null)
}

/** The shared route builder for persisted writes and read-only capability previews. */
function auxiliaryRoute(config: Config, saved: unknown, provider: string, model: string, advanced: unknown): Dict {
  const entry = provider === 'auto' && !model ? autoAuxiliarySlot(saved) : { ...dict(saved) }
  if (isCustomProvider(entry.provider) && !isCustomProvider(provider)) Reflect.deleteProperty(entry, 'base_url')
  entry.provider = provider
  entry.model = model
  if (isCustomProvider(provider)) {
    let base: string | null = null
    if (provider.startsWith('custom:')) {
      const match = customProviderOwner(config, provider).entry
      base = match ? str(match.base_url).trim() || null : null
      if (!base) Reflect.deleteProperty(entry, 'base_url')
    }
    if (base) entry.base_url = base.replace(/\/+$/, '')
  }
  if (advanced !== null && advanced !== undefined) {
    try {
      applyAdvancedModelOptions(entry, advanced)
    } catch (error) {
      throw new Error((error as Error).message.replace('advanced model options', 'advanced auxiliary options'))
    }
  }
  return bindCredentialsToRoute(dict(saved), entry, advanced)
}

/**
 * One slot's route and reasoning effort, written together (TAL-1285). Without `provider` and `model`, a write that names
 * a `reasoning_effort` changes only the effort and keeps the route; otherwise an omitted provider/model means Auto.
 * Reset All returns every slot to Auto and clears every saved effort, as the Agent's picker does.
 */
export interface AuxWrite { provider?: string | undefined; model?: string | undefined; reasoning_effort?: string | null | undefined; advanced?: unknown }

/** Resolves only a proposed task's reasoning control; no config update or catalog discovery is performed. */
export async function previewAuxiliaryReasoning(store: AgentConfig, home: string, task: string, write: Pick<AuxWrite, 'provider' | 'model'>, resolve: AuxEfforts): Promise<AuxReasoning> {
  const [loaded, { slots }] = await Promise.all([store.read(home), store.auxiliarySlots(home)])
  const listed = slots.find((slot) => slot.key === task)
  if (!listed || task === '__reset__') throw new Error(`Unknown auxiliary task slot: '${task}'`)
  const config = structuredClone(loaded)
  const current = auxEntry(config, task)
  if (task === DELEGATION_TASK && !(await store.delegation(home, config)).fixed_model_active) {
    return auxiliaryReasoningState(listed, current, { options: [], unavailable: 'slot' })
  }
  const changesRoute = write.model !== undefined || write.provider !== undefined
  const slot = changesRoute ? auxiliarySlotForRoute(listed, current) : listed
  if (changesRoute) {
    const [provider, model] = auxiliarySelection(write.provider ?? '', write.model ?? '')
    if (task === DELEGATION_TASK) config.delegation = delegationRoute(config.delegation, provider, model, undefined)
    else config.auxiliary = { ...dict(config.auxiliary), [task]: auxiliaryRoute(config, current, provider, model, undefined) }
  }
  return auxiliaryReasoningState(slot, current, await effortOptions(config, slot, resolve))
}

export async function setAuxiliaryModel(store: AgentConfig, home: string, task: string, write: AuxWrite, resolve: AuxEfforts): Promise<{ ok: true; task: string; provider: string; model: string }> {
  const listing = await store.auxiliarySlots(home)
  const slots = listing.slots.map((slot) => slot.key)
  if (task !== '__reset__' && !slots.includes(task)) throw new Error(`Unknown auxiliary task slot: '${task}'. Valid: [${slots.map((s) => `'${s}'`).join(', ')}]`)
  const requested = write.reasoning_effort === undefined ? undefined : str(write.reasoning_effort).trim().toLowerCase() || null
  if (requested && !validReasoningEffort(requested)) throw new Error(`Unknown reasoning effort '${requested}'. Valid: none, ${VALID_REASONING_EFFORTS.join(', ')}.`)
  const keepRoute = task !== '__reset__' && write.provider === undefined && write.model === undefined && requested !== undefined
  let [provider, model] = task === '__reset__' || keepRoute ? ['auto', ''] : auxiliarySelection(write.provider ?? '', write.model ?? '')
  const advanced = write.advanced
  // TAL-3209: Reset All's native delegation backend write moves config.yaml's version, so it runs as its own queued step,
  // never inside the document write below, whose read would otherwise be stale against its own change.
  let backendReset = false
  if (task === '__reset__') await store.update(home, async (config) => { backendReset = await store.resetDelegation(home, config); return false })
  await store.update(home, async (config) => {
    const aux = dict(config.auxiliary)
    const listed = listing.slots.find((s) => s.key === task)
    // The listing resolved the slot's route before this write; a slot leaving its pin re-resolves its inheritance from the written config.
    const slot = listed && auxiliarySlotForRoute(listed, auxEntry(config, task))
    if (keepRoute && slot) {
      if (task === DELEGATION_TASK && !(await store.delegation(home, config)).fixed_model_active) throw new ConfigUnavailable('The selected delegation mode does not use the fixed model')
      const route = auxEntry(config, task)
      ;[provider, model] = [str(route.provider).trim() || 'auto', str(route.model).trim()]
      await applyAuxEffort(config, slot, requested, resolve)
      return
    }
    if (task === '__reset__') {
      if (backendReset) config.delegation = { ...dict(config.delegation), backend: 'default' }
      for (const retired of RETIRED_AUX_TASK_SLOTS) Reflect.deleteProperty(aux, retired)
      // A route block the Agent neither lists nor owns is a disabled or removed plugin's task: Reset All clears it too, so
      // re-enabling the plugin does not bring back a pin the user reset. Unknown ownership (no listing) leaves it alone.
      const orphans = auxiliaryOrphans(aux, slots, listing.reserved)
      const reset = (entry: Dict): Dict => { Reflect.deleteProperty(entry, 'reasoning_effort'); return entry }
      for (const key of [...slots, ...orphans]) if (key !== DELEGATION_TASK) aux[key] = reset(autoAuxiliarySlot(aux[key]))
      config.auxiliary = aux
      if (slots.includes(DELEGATION_TASK)) config.delegation = reset(delegationRoute(config.delegation, 'auto', '', null))
      return
    }
    if (task === DELEGATION_TASK) {
      const state = await store.delegation(home, config)
      if (!state.fixed_model_active) throw new ConfigUnavailable(state.blocked_reason ?? 'The selected delegation mode does not use the fixed model')
      config.delegation = delegationRoute(config.delegation, provider, model, advanced)
      if (slot) await applyAuxEffort(config, slot, requested, resolve)
      return
    }
    aux[task] = auxiliaryRoute(config, aux[task], provider, model, advanced)
    config.auxiliary = aux
    if (slot) await applyAuxEffort(config, slot, requested, resolve)
  })
  return { ok: true, task, provider, model }
}

/** Python `set_hermes_default_model`: persist the bare model + provider (never `@provider:` or `local`). */
export async function setDefaultModel(store: AgentConfig, home: string, modelId: unknown, providerRaw: unknown, advanced: unknown): Promise<{ ok: true; model: string; provider: string | null }> {
  const selected = str(modelId).trim()
  if (!selected) throw new Error('model is required')
  let persistedModel = selected
  let persistedProvider = ''
  await store.update(home, async (config) => {
    const modelCfg = modelSection(config)
    const written = { ...modelFields(config) }
    const resolved = await store.readResolved(home)
    const shown = modelFields(resolved)
    const previousProvider = str(shown.provider).trim()
    const requested = str(providerRaw).trim()
    // The Agent resolves providers from this profile's file, `${VAR}`-expanded, with the administrator overlay merged over it.
    const parsed = declaredQualifiedModel(selected, [config, resolved, store.peekManaged(home) ?? {}]) ?? parseProviderQualifiedModel(selected)
    let resolvedModel = selected
    let resolvedProvider = ''
    let resolvedBase: string | null = null
    // Python `_get_provider_base_url`: `providers.<id>.base_url`, else the model block's base_url for the same provider.
    const providerBaseUrl = (pid: string): string | null => {
      const explicit = str(dict(dict(config.providers)[pid]).base_url).trim().replace(/\/+$/, '')
      if (explicit) return explicit
      if (previousProvider.toLowerCase() === pid.trim().toLowerCase()) return str(modelCfg.base_url).trim().replace(/\/+$/, '') || null
      return null
    }
    if (parsed) {
      resolvedModel = parsed[0]
      resolvedProvider = parsed[1]
      if (resolvedProvider.startsWith('custom:')) {
        const entry = customProviderOwner(config, resolvedProvider).entry
        resolvedBase = entry ? str(entry.base_url).trim() || null : providerBaseUrl(resolvedProvider)
      } else {
        resolvedBase = providerBaseUrl(resolvedProvider)
      }
    } else {
      const entry = customProviderEntries(config).find((e) => str(e.model).trim() === selected || configuredModelIds(e.models).includes(selected))
      if (entry) {
        resolvedProvider = customProviderSlug(entry.name) || 'custom'
        resolvedBase = str(entry.base_url).trim() || null
      } else if (selected.includes('/')) {
        // Python `_resolve_model_provider` for a `vendor/model` id under a configured provider: OpenRouter keeps the
        // full path, portals keep the namespaced id, a prefix equal to the provider is stripped, and a foreign known
        // vendor prefix routes through OpenRouter (never for a custom proxy provider).
        const prefix = selected.slice(0, selected.indexOf('/'))
        const bare = selected.slice(selected.indexOf('/') + 1)
        const canonPrev = canonicaliseProviderId(previousProvider)
        const isCustomPrev = previousProvider.toLowerCase() === 'custom' || previousProvider.toLowerCase().startsWith('custom:')
        if (previousProvider === 'openrouter') {
          resolvedProvider = 'openrouter'
        } else if (canonPrev && PORTAL_PROVIDERS.has(canonPrev)) {
          resolvedProvider = previousProvider
        } else if (previousProvider && prefix === previousProvider) {
          resolvedModel = bare
          resolvedProvider = previousProvider
        } else if (canonicaliseProviderId(prefix) in PROVIDER_MODELS && canonicaliseProviderId(prefix) !== canonPrev && !isCustomPrev) {
          resolvedProvider = 'openrouter'
        }
      }
    }
    persistedModel = resolvedModel.trim() || selected
    persistedProvider = (requested || resolvedProvider || previousProvider).trim()
    const overrideWon = Boolean(requested && requested !== resolvedProvider)
    if (persistedProvider.toLowerCase() === 'local') persistedProvider = 'custom'
    modelCfg.default = persistedModel
    if (persistedProvider) modelCfg.provider = persistedProvider
    if (resolvedBase && !overrideWon) modelCfg.base_url = resolvedBase.replace(/\/+$/, '')
    else if (persistedProvider !== previousProvider) {
      if (persistedProvider === 'openai') modelCfg.base_url = 'https://api.openai.com/v1'
      else Reflect.deleteProperty(modelCfg, 'base_url')
    }
    applyAdvancedModelOptions(modelCfg, advanced)
    // TAL-1833: clients show the resolved value, so saving it again leaves the reference in the file.
    for (const field of ['default', 'provider', 'base_url']) {
      if (isReference(written[field]) && shown[field] !== undefined && modelCfg[field] === shown[field]) modelCfg[field] = written[field]
    }
    bindCredentialsToRoute(written, modelCfg, advanced)
    config.model = modelCfg
    if (modelCfg.service_tier) {
      const [tiers] = await store.speedTiers(home, config, [{ model: persistedModel, provider: persistedProvider }])
      if (!tiers!.some((t) => t.service_tier === modelCfg.service_tier)) {
        if (dict(advanced).service_tier) throw new Error('service_tier is not supported for this model and route')
        Reflect.deleteProperty(modelCfg, 'service_tier')
      }
    }
  })
  return { ok: true, model: persistedModel, provider: persistedProvider || null }
}
