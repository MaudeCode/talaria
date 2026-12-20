/**
 * Provider cards, the model picker catalog, live model lists, quotas and cost
 * history (Python `api/providers.py`, the `/api/models` parts of
 * `api/config.py`, `_handle_live_models`).
 *
 * The Agent's own primitives (registry, auth status, live model ids, account
 * usage) come through the sidecar; the static tables and key detection live
 * here. ponytail: one live-id cache with a 24h TTL replaces the Python
 * publisher/provenance machinery; `refresh()` evicts it.
 */
import type { DocumentBackend } from '../sessions/storage/backend.js'
import { updateDocument } from '../sessions/storage/document.js'
import { homeDotenvKeys } from '../cli/dotenv.js'
import { readFileSync, statSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { atomicWriteText } from '../fs/atomic.js'
import { mkdirUnderHome } from '../profiles/home.js'
import type { SidecarLike } from '../sidecar/client.js'
import { providerIcon } from './icons.js'
import type { CatalogAvailability, ConfiguredModelRole, OffPeakStatus, QuotaChipWindow, QuotaCredits, ModelAllowance, ModelFavorite, SettingsModelPicker, SettingsModelPickerQuery, PlanUsage, ProviderIcon, KeySourceKind, ResetCreditRedemption, ResetCredits, SidecarParams, SidecarResult } from '@maudecode/talaria-web-contracts'
import { BALANCE_PROVIDERS, ModelsLiveSchema, SettingsModelPickerSchema } from '@maudecode/talaria-web-contracts'
import { isDict, str } from '../util.js'
import { QUOTA_THRESHOLD_DEFAULTS, type QuotaThresholds } from '../settings.js'
import { loadEnvFile } from './env-file.js'
import { resetCreditsView } from './reset-credits.js'
import { OFF_PEAK_FRESH_S, OFF_PEAK_SOURCES, offPeakReading, offPeakView, type OffPeakReading } from './off-peak.js'
import {
  ACCOUNT_USAGE_PROVIDERS, FALLBACK_MODELS, OAUTH_PROVIDERS, PORTAL_PROVIDERS, PROVIDER_DISPLAY, PROVIDER_ENV_VAR, PROVIDER_ENV_VAR_ALIASES, PROVIDER_MODELS, SELF_HOSTED_PROVIDER_IDS,
} from './tables.js'
import { activeProviderFromConfig, canonicaliseProviderId, configuredModelIds, configuredModelOptions, customProviderEntries, customProviderOwner, customProviderSlug, dict, isNativeCustomEntry, isNativeCustomProviderKey, effectiveDefaultModel, isReference, modelSection, parseProviderQualifiedModel, pinnedModelIds, pluginAliasTargets, providerIdentity, resolveProviderAlias, type AgentConfig, type Config, type Dict, type SpeedTier } from '../config/agent-config.js'

export interface ModelEntry { id: string; label: string; favorite?: boolean; hidden?: boolean; preferences_editable?: boolean; supports_fast_tier?: boolean; supported_speed_tiers?: SpeedTier[]; provider_id?: string; bare_id?: string; allowance?: ModelAllowance; limit?: { scope: 'model'; resets_at: string }; configured_role?: ConfiguredModelRole }
type PluginProvider = SidecarResult<'plugins.providers'>['providers'][number]
export interface QuotaSourceRow extends Dict { source_id: string; provider_id: string; account_label: string }
interface CatalogLookup<T> { value: T | null; authoritative: boolean }
export interface ModelGroup {
  availability?: CatalogAvailability
  plan_usage?: PlanUsage | null; plan_stale?: boolean; sections?: { kind: 'recommended' | 'other'; model_ids: string[] }[]
  provider: string; provider_id: string; models: ModelEntry[]
  limit?: { scope: 'account'; resets_at: string } | { scope: 'models'; models: Record<string, string> }; quota_level?: QuotaLevel
  icon?: ProviderIcon
}

const NATURAL_ORDER = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/**
 * TAL-301: every entry names its routing provider and bare id, split once by `parseProviderQualifiedModel`.
 * TAL-1130: a `custom`/`custom:<name>` list arrives in gateway insertion order, so it is sorted whole by bare id in
 * case-insensitive natural order (model-2 before model-10); the exact bare id, routing provider and id break ties, so
 * picker groups, provider cards and the live list agree whether or not an id carries its route. Built-in lists keep
 * their curated order.
 */
function stampModelEntries(models: ModelEntry[], providerId: string): ModelEntry[] {
  const stamped = models.map((m) => {
    const [bare, provider] = parseProviderQualifiedModel(m.id) ?? [m.id, providerId]
    return { ...m, bare_id: bare, provider_id: provider }
  })
  if (providerId !== 'custom' && !providerId.startsWith('custom:')) return stamped
  const exact = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  return stamped.sort((a, b) => NATURAL_ORDER.compare(a.bare_id, b.bare_id) || exact(a.bare_id, b.bare_id) || exact(a.provider_id, b.provider_id) || exact(a.id, b.id))
}

interface ConfiguredModel { provider: string; model: string; role: ConfiguredModelRole }
/** The profile's main model, then its `fallback_providers` in order, each with the role it holds there. */
function configuredModels(active: string | null, defaultModel: string, fallback: Dict[]): ConfiguredModel[] {
  const entries: ConfiguredModel[] = []
  if (active && defaultModel) entries.push({ provider: active, model: defaultModel, role: { kind: 'main' } })
  fallback.forEach((entry, i) => {
    const provider = resolveProviderAlias(entry.provider)
    const model = str(entry.model).trim()
    if (provider && model) entries.push({ provider, model, role: { kind: 'fallback', position: i + 1 } })
  })
  return entries
}

const roleKey = (provider: string, bare: string): string => `${provider.toLowerCase()}\0${bare}`

/**
 * TAL-2258: each configured canonical `provider_id`/`bare_id` pair's role. The first role listed wins, so Main beats a
 * fallback naming the same pair and a repeated fallback keeps its first position.
 */
function configuredRoles(configured: ConfiguredModel[]): Map<string, ConfiguredModelRole> {
  const roles = new Map<string, ConfiguredModelRole>()
  for (const { provider, model, role } of configured) {
    const [bare, pid] = parseProviderQualifiedModel(model) ?? [model, provider]
    if (!roles.has(roleKey(pid, bare))) roles.set(roleKey(pid, bare), role)
  }
  return roles
}

/** TAL-2258: marks each entry whose pair is configured with that pair's role; same bare ids on other providers stay unmarked. */
function stampConfiguredRoles(models: ModelEntry[], roles: Map<string, ConfiguredModelRole>): ModelEntry[] {
  return models.map((m) => {
    const role = roles.get(roleKey(str(m.provider_id), m.bare_id ?? m.id))
    return role ? { ...m, configured_role: role } : m
  })
}

/** TAL-301: the catalog entry a stored `(model, provider)` pair selects, so clients render the pairing instead of computing it. */
export function catalogOptionId(catalog: ModelsCatalog, model: string | null, provider: string | null): string | null {
  const bare = str(model).trim()
  const pid = str(provider).trim().toLowerCase()
  if (!bare || !pid) return null
  for (const g of catalog.groups) for (const e of g.models) if (e.bare_id === bare && str(e.provider_id).toLowerCase() === pid) return e.id
  return null
}

/** TAL-542: the vendor a first-party provider serves, or a model id names by prefix; '' when neither says. */
const PROVIDER_VENDOR: Record<string, string> = { openai: 'openai', 'openai-api': 'openai', 'openai-codex': 'openai', anthropic: 'anthropic', gemini: 'google', google: 'google' }
function modelVendor(model: string): string {
  const m = model.trim().toLowerCase()
  if (m.includes('/')) return ({ openai: 'openai', anthropic: 'anthropic', google: 'google', gemini: 'google' } as Record<string, string>)[m.slice(0, m.indexOf('/'))] ?? ''
  return m.startsWith('gpt') ? 'openai' : m.startsWith('claude') ? 'anthropic' : m.startsWith('gemini') ? 'google' : ''
}

/**
 * TAL-542 (Python `_resolve_compatible_session_model_state` + `_repair_foreign_session_model_provider`): the pair a
 * session's stale model starts on. A model its provider's catalog group does not list moves to the one other provider
 * that lists it; else, when the model names another vendor than a first-party provider, to the profile default. No
 * evidence (no group for the provider, a group built from a failed live lookup in `unlisted`, which never names an owner either) keeps the pair, and so does a stored
 * provider that is the profile's own unless the model names another vendor. `null` keeps the pair.
 */
export function repairSessionModel(catalog: ModelsCatalog, model: string, provider: string | null, unlisted: ReadonlySet<string> = new Set()): [string, string] | null {
  const active = canonicaliseProviderId(catalog.active_provider)
  const pid = canonicaliseProviderId(provider) || active
  if (!model.trim() || !pid || unlisted.has(pid) || !catalog.groups.some((g) => canonicaliseProviderId(g.provider_id) === pid)) return null
  const loose = (id: string): string => id.trim().toLowerCase().replaceAll('-', '.')
  const want = loose(model)
  const entries = catalog.groups.flatMap((g) => g.models)
  const tail = (id: string): string => loose(id.slice(id.indexOf('/') + 1))
  const own = entries.filter((e) => canonicaliseProviderId(e.provider_id) === pid).map((e) => str(e.bare_id))
  if (own.some((bare) => loose(bare) === want)) return null
  // Equivalence across ids only drops a recognised vendor prefix; another namespace is no evidence. A match starts on the
  // matching entry's own id, so the turn runs on the id that provider advertises.
  const vendorless = (id: string): string => loose(id.replace(/^(openai|anthropic|google|gemini)\//i, ''))
  const same = (bare: string): boolean => vendorless(bare) === vendorless(model)
  const here = own.find(same)
  if (here) return [here, pid]
  // Python `_catalog_model_id_matches`: a model the provider lists under another namespace is kept, never moved.
  if (own.some((bare) => tail(bare) === want)) return null
  if (!provider || pid !== active) {
    const owners = new Map(entries.filter((e) => same(str(e.bare_id)) && !unlisted.has(canonicaliseProviderId(e.provider_id))).map((e) => [canonicaliseProviderId(e.provider_id), str(e.bare_id)] as const))
    const [only] = owners.size === 1 ? [...owners] : []
    if (only) return [only[1], only[0]]
  }
  const vendor = PROVIDER_VENDOR[pid] ?? ''
  const named = modelVendor(model)
  // Python: Codex takes bare ids, so an `openai/` id on it is stale too.
  if (!vendor || !named || (named === vendor && !(pid === 'openai-codex' && model.includes('/')))) return null
  const defaultModel = str(catalog.default_bare_id).trim()
  const defaultProvider = canonicaliseProviderId(catalog.default_provider_id) || active
  return defaultModel && defaultProvider && (defaultModel !== model || defaultProvider !== pid) ? [defaultModel, defaultProvider] : null
}

/**
 * TAL-1132 (Python `_repair_removed_qualified_custom_provider_model`): a named custom provider's removed model starts on
 * that provider's default when its `models` list pins the default, else on the first pinned id. Only that list proves a
 * removal, and a model it pins (also under a namespace) or the provider's singular default stays. `config` is the session's
 * own profile file; the default is read from `resolved`, its references expanded in that profile's scope, so an unresolved
 * one falls back to the list. `undefined`: no evidence (no pinned list, an unresolved entry, an ambiguous slug).
 */
export function pinnedCustomRepair(config: Config, resolved: Config, model: string, provider: string | null): [string, string] | null | undefined {
  const pid = str(provider).trim().toLowerCase()
  if (!pid.startsWith('custom:') || !model.trim()) return undefined
  const legacy = Array.isArray(config.custom_providers) ? config.custom_providers.filter((e) => isDict(e) && customProviderSlug(e.name) === pid) : []
  const entry = legacy.length > 1 ? null : customProviderOwner(config, pid).entry
  const listed = entry ? pinnedModelIds(entry) : []
  if (!listed.length || listed.some(isReference)) return undefined
  // Only this provider's own `@custom:<slug>:` wrapper is unwrapped; any other id stays verbatim.
  const own = (id: string): string => { const parsed = parseProviderQualifiedModel(id); return parsed && customProviderSlug(parsed[1]) === pid ? parsed[0] : id }
  const pinned = listed.map(own)
  if (pinned.some((id) => id === model || id.endsWith(`/${model}`))) return null
  const fallbackDefault = own(str(customProviderOwner(resolved, pid).entry?.model).trim())
  if (fallbackDefault === model) return null
  return [pinned.includes(fallbackDefault) ? fallbackDefault : pinned[0]!, pid]
}

export interface ModelsCatalog { availability?: CatalogAvailability; active_provider: string | null; default_model: string; default_provider_id?: string | null; default_bare_id?: string; default_option_id?: string | null; groups: ModelGroup[]; aliases: Record<string, string>; configured_model_badges: Record<string, { role: string; label: string; provider: string }>; favorites?: ModelFavorite[] | null; favorite_option_ids?: string[]; favorite_models?: ModelEntry[]; hidden_models?: ModelFavorite[] }

/** TAL-2193, TAL-2481: a picker search hit: the row's label, id or provider label holds `needle` (lower-cased), or no needle. */
function modelMatches(entry: ModelEntry, providerLabel: string, needle: string): boolean {
  return !needle || [entry.label, entry.id, providerLabel].some((text) => text.toLocaleLowerCase().includes(needle))
}

/**
 * TAL-2481: the composer catalog searched by `q`: each group keeps its matching rows, in order, and its sections only those
 * rows; a group with none drops out. `offer_custom_id` offers the trimmed query as a custom id when no catalog id is it.
 */
export function searchedCatalog(catalog: ModelsCatalog, q: string): ModelsCatalog & { offer_custom_id: boolean } {
  const query = q.trim()
  const needle = query.toLocaleLowerCase()
  const groups = catalog.groups.flatMap((group) => {
    const models = group.models.filter((entry) => modelMatches(entry, group.provider, needle))
    if (!models.length) return []
    const ids = new Set(models.map((entry) => entry.id))
    return [{ ...group, models, ...(group.sections ? { sections: group.sections.map((section) => ({ ...section, model_ids: section.model_ids.filter((id) => ids.has(id)) })).filter((section) => section.model_ids.length) } : {}) }]
  })
  return { ...catalog, groups, offer_custom_id: query !== '' && !catalog.groups.some((group) => group.models.some((entry) => entry.id === query)) }
}

/**
 * TAL-388: stamp each auxiliary slot with its display value and the catalog entry whose provider/model pair equals the
 * saved one, so clients tick exactly one option (a bare id listed under two providers matches only its own provider).
 * TAL-2161: `changed` marks a slot Reset All would change: a pinned model, a saved effort, or a delegation mode other than
 * `default` (`delegationMode`) on the `delegation` slot.
 */
export function stampAuxiliarySelections(aux: { tasks: Dict[]; main: Dict }, catalog: ModelsCatalog, delegationMode = 'default'): { tasks: Dict[]; main: Dict } {
  const options = catalog.groups.flatMap((g) => g.models.map((m) => {
    const parsed = parseProviderQualifiedModel(m.id)
    return { id: m.id, label: m.label, group: g.provider, provider: canonicaliseProviderId(parsed?.[1] ?? g.provider_id), bare: parsed?.[0] ?? m.id }
  }))
  const describe = (providerRaw: unknown, modelRaw: unknown): { value_label: string | null; provider_label: string | null; option_id: string | null } => {
    const provider = str(providerRaw).trim() || 'auto'
    const model = str(modelRaw).trim()
    const key = canonicaliseProviderId(provider)
    const match = provider === 'auto' ? undefined : options.find((o) => o.provider === key && o.bare === model)
    if (match) return { value_label: match.label || match.bare, provider_label: match.group, option_id: match.id }
    return { value_label: model || null, provider_label: provider === 'auto' ? null : providerLabel(catalog, provider), option_id: null }
  }
  // Auto falls back to the main chat model; name the effective one the catalog resolved (a legacy string `model` or a
  // `HERMES_MODEL`-style override never reaches `aux.main`).
  const mainParsed = parseProviderQualifiedModel(catalog.default_model)
  const main = describe(mainParsed?.[1] ?? catalog.active_provider ?? aux.main.provider, mainParsed?.[0] ?? (catalog.default_model || aux.main.model))
  const isAuto = (route: Dict): boolean => (str(route.provider).trim() || 'auto') === 'auto' && !str(route.model).trim()
  const tasks = aux.tasks.map(({ effective, ...t }) => {
    if (isAuto(t)) {
      // TAL-800: an Auto task that inherits another slot runs on that slot's route, the main model only when it is Auto too.
      const base = isDict(effective) && !isAuto(effective) ? describe(effective.provider, effective.model) : main
      const changed = (isDict(t.reasoning) && t.reasoning.inherited === false) || (t.task === 'delegation' && delegationMode !== 'default')
      return { ...t, is_auto: true, changed, value_label: base.value_label, provider_label: base.provider_label, selected_option_id: null, in_catalog: true }
    }
    const pinned = describe(t.provider, t.model)
    return { ...t, is_auto: false, changed: true, value_label: pinned.value_label, provider_label: pinned.provider_label, selected_option_id: pinned.option_id, in_catalog: pinned.option_id !== null }
  })
  return { ...aux, tasks }
}

export interface CatalogDeps {
  sidecar: () => SidecarLike | null
  /** TAL-2833: why the loaded Agent is unsupported (older than the verified window), else null. */
  unsupportedAgent?: () => string | null
  config: AgentConfig
  env: Record<string, string | undefined>
  now: () => number
  log: (line: string) => void
  /** Settings `provider_cost_budget` (monthly). */
  costBudget: () => number | null
  /** Whether `profileHome` is the default profile's home (`$HERMES_HOME`). */
  isRootProfileHome: (profileHome: string) => boolean
  /** WebUI state directory; holds `.quota_scope_id`, the stable public identity namespace for quota sources. */
  documents?: DocumentBackend
  /** Settings `provider_quota_thresholds` for a profile; defaults when absent. */
  quotaThresholds?: (profile: string) => Promise<QuotaThresholds>
  /** TAL-1857: a profile's starred models, `null` while it has never saved any. */
  modelFavorites?: (profile: string) => Promise<ModelFavorite[] | null>
  hiddenModels?: (profile: string) => Promise<ModelFavorite[]>
  /** TAL-3045: applies root `.env` credential edits made outside Web to the process and sidecar (`rootDotenvSync`). */
  syncRootDotenv?: () => Promise<void>
}

/** Python `_BESPOKE_CATALOG_PROVIDERS`: cards whose catalog is resolved by their own rule, never the generic live probe. */
const BESPOKE_CATALOG_PROVIDERS = new Set(['openai-codex', 'nous', 'xai-oauth', 'lmstudio', 'opencode-go'])
/** A provider's configured endpoint: its `providers.<id>.base_url` (alias-aware), else the active model's `base_url`. */
const configuredBaseUrl = (pid: string, config: Config): string => {
  const providers = dict(config.providers)
  const cfg = dict(providers[pid] ?? providers[Object.keys(providers).find((k) => providerIdentity(k) === providerIdentity(pid)) ?? ''])
  return str(cfg.base_url).trim() || (activeProviderFromConfig(config) === pid ? str(modelSection(config).base_url).trim() : '')
}
/** TAL-603: the credential family a card's badge names; `null` when the card holds no credential. */
const KEY_SOURCE_KINDS: Record<string, KeySourceKind> = { env_file: 'env', env_var: 'env', env: 'env', oauth: 'oauth', token: 'oauth', config_yaml: 'config', config: 'config', credential_pool: 'pool', plugin: 'plugin' }
const keySourceKind = (row: Dict): KeySourceKind | null => row.has_key === true && row.key_source !== 'none' ? KEY_SOURCE_KINDS[str(row.key_source)] ?? 'other' : null
/** TAL-570: Ollama and LM Studio run keyless, so a configured endpoint makes them ready the way a key does. */
const selfHostedEndpoint = (pid: string, config: Config): boolean => SELF_HOSTED_PROVIDER_IDS.has(pid) && Boolean(configuredBaseUrl(pid, config))
/** Python `_unqualified_model_id`: strip a picker routing hint (`@provider:`). */
const unqualifiedModelId = (id: string): string => parseProviderQualifiedModel(id)?.[0] ?? id.trim()
const ACCOUNT_USAGE_CACHE_TTL_S = 45
/** TAL-1533: how long a quota snapshot stays fresh after its provider read. */
const QUOTA_FRESH_S = 15 * 60
/** TAL-807: the oldest account-usage read the picker still shows a quota level from. */
const PICKER_USAGE_MAX_AGE_S = 600
/** TAL-807: how long a picker read waits for a provider's first account-usage read. */
const PICKER_USAGE_WAIT_MS = 2_000
const LIVE_TTL_S = 86_400
/** TAL-799: the Agent's `_PROVIDER_MODELS_FALLBACK_TTL`; its placeholder for an unreachable catalog is re-probed soon. */
const FALLBACK_TTL_S = 60
const PROVIDERS_TTL_S = 30
/** The sidecar reads a balance endpoint with a 15 s timeout of its own. */
const BALANCE_TIMEOUT_MS = 20_000
const PLUGIN_LIST_TIMEOUT_MS = 15_000
/** TAL-1357: a plugin's off-peak status reads the clock and its queue file. */
const OFF_PEAK_TIMEOUT_MS = 5_000
/** TAL-288: the card text for a plugin provider the Agent does not report ready. */
const PLUGIN_SETUP_ERRORS: Record<Exclude<PluginProvider['setup'], 'ready'>, string> = {
  missing_cli: "This provider's CLI was not found on the server. Install it and sign in, then refresh.",
  needs_setup: "This provider is not set up yet. Finish its setup in Hermes, then refresh.",
  not_loaded: 'This provider is installed but could not be loaded. Check it with hermes plugins doctor, then restart Talaria Web.',
  not_installed: 'This provider is now a plugin. Install it, then sign in.',
  unavailable: "This provider's setup status is unavailable.",
}
const PLUGIN_NO_MODELS = 'This provider listed no models.'
const BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set([...Object.keys(PROVIDER_DISPLAY), ...Object.keys(PROVIDER_MODELS), ...OAUTH_PROVIDERS])
/** A plugin never stands in for a built-in provider, by id or alias: that would route to the built-in's billing. */
const ownPlugins = (plugins: PluginProvider[]): PluginProvider[] => plugins.filter((p) => !BUILTIN_PROVIDER_IDS.has(p.name) && !BUILTIN_PROVIDER_IDS.has(providerIdentity(p.name)))
const COST_SNAPSHOT_MAX_DAYS = 365

interface CostSnapshot { date: string; used: number | null; limit: number | null }

/**
 * The last `days` daily snapshots with their spend deltas, bar heights, monthly pace, and budget standing (the legacy
 * Web chart's formulas). A drop in `used` is a credit reset, so that day's delta is its `used`.
 */
function costHistoryView(rows: CostSnapshot[], days: number, budget: number | null): Dict {
  const window = rows.slice(-days)
  const deltas = window.map((e, i) => {
    const prev = window[i - 1]
    if (i === 0 || e.used === null || prev?.used === null || prev?.used === undefined) return null
    // Finite readings near the largest number can still difference, sum or scale past it; `finite` leaves no value then.
    const delta = finite(e.used - prev.used < 0 ? e.used : e.used - prev.used)
    return delta === null ? null : Math.abs(delta) < 1e-9 ? 0 : finite(Math.round(delta * 1e6) / 1e6) ?? delta
  })
  const known = deltas.filter((d): d is number => d !== null)
  const maxDelta = Math.max(...deltas.map((d) => d ?? 0), 1e-9)
  const pace = known.length ? finite((known.reduce((a, b) => a + b, 0) / known.length) * 30) : null
  const budgetPercent = pace !== null && pace > 0 && budget !== null && budget > 0 ? finite(Math.round((pace / budget) * 100)) : null
  const spent = window.map((e, i) => ({ date: e.date, spend: deltas[i] ?? null })).filter((d): d is { date: string; spend: number } => d.spend !== null)
  // TAL-2479: the first of the equal largest spends is the peak a spend chart names.
  const peak = spent.reduce<{ date: string; spend: number } | null>((best, d) => (best === null || d.spend > best.spend ? d : best), null)
  return {
    latest_day: spent.at(-1) ?? null,
    peak_day: peak,
    snapshots: window.map((e, i) => {
      const delta = deltas[i] ?? null
      return { date: e.date, used: e.used, delta, bar_percent: delta === null ? 0 : Number(Math.max((delta / maxDelta) * 100, delta > 0 ? 2 : 0).toFixed(1)) }
    }),
    monthly_pace: pace === null ? null : Math.round(pace * 100) / 100,
    has_enough_data: known.length > 0,
    budget_percent: budgetPercent,
    budget_level: budgetPercent === null ? null : budgetPercent >= 100 ? 'over' : budgetPercent >= 80 ? 'warn' : 'ok',
  }
}

/** TAL-2135: the spend of the UTC month `month` (`YYYY-MM`): the sum of its days' deltas, null when none is known. */
function monthSpend(rows: CostSnapshot[], month: string): number | null {
  const deltas = (costHistoryView(rows, rows.length, null).snapshots as { date: string; delta: number | null }[])
    .flatMap((s) => (s.date.startsWith(month) && s.delta !== null ? [s.delta] : []))
  return deltas.length ? finite(Math.round(deltas.reduce((a, b) => a + b, 0) * 100) / 100) : null
}

/**
 * TAL-2135: Settings › Providers' figures: how many providers are configured, the quota window with the least left across
 * every source (its meter level), the month's OpenRouter spend, and the name of the provider serving the default.
 */
export function quotaSummary(providers: Dict[], defaultProvider: string | null, sources: QuotaSourceRow[], spend: number | null) {
  let lowest: { source_id: string; percent_remaining: number; level: QuotaLevel } | null = null
  for (const s of sources) {
    for (const w of (s.windows ?? []) as (ClassifiedQuotaWindow & { display_level?: QuotaLevel })[]) {
      const left = finite(w.remaining_percent)
      if (left !== null && (lowest === null || left < lowest.percent_remaining)) lowest = { source_id: s.source_id, percent_remaining: left, level: w.display_level ?? w.urgency.remaining }
    }
  }
  const current = providers.find((p) => p.id === defaultProvider)
  return {
    connected: providers.filter((p) => p.configured === true).length, lowest, spend_month: spend, spend_currency: spend === null ? null : 'USD',
    default_provider_name: defaultProvider ? str(current?.display_name) || displayName(defaultProvider) : null,
  }
}

type ChipWindow = ClassifiedQuotaWindow & { display_level?: QuotaLevel }

/**
 * TAL-2513: the window the chip headlines. Account windows with a finite remaining share are eligible, else model-only
 * ones (an Opus weekly cap never outranks the account's own limit). `shortest`/`longest` pick by `window_seconds`, and
 * fall back to the most constrained when any eligible window's length is unknown; ties keep the provider's order.
 */
function chipWindow(windows: ChipWindow[], pick: QuotaChipWindow): ChipWindow | undefined {
  const figured = windows.filter((w) => finite(w.remaining_percent) !== null)
  const account = figured.filter((w) => w.scope !== 'model')
  const eligible = account.length ? account : figured
  const by = (key: (w: ChipWindow) => number) => eligible.reduce<ChipWindow | undefined>((a, w) => (a === undefined || key(w) < key(a) ? w : a), undefined)
  if (pick !== 'most_constrained' && eligible.every((w) => w.window_seconds !== null)) return by((w) => (pick === 'shortest' ? 1 : -1) * w.window_seconds!)
  return by((w) => w.remaining_percent!)
}

/**
 * TAL-2151, TAL-2513: the composer chip's quota for `provider`: its `provider_headline` source, headlined by the window
 * `pick` selects as "21% left", else the headline window's own detail, else its credit balance, at the level that
 * window's meter shows. `windows` is the detail the chip opens: each window with a figure or detail, account before
 * model-only, shortest first and unknown lengths last. Null when the provider has no source, or its source has no figure
 * (an unsupported provider, or an unavailable read with nothing cached).
 */
export function composerQuota(rows: QuotaSourceRow[], provider: string, pick: QuotaChipWindow = 'most_constrained') {
  const id = canonicaliseProviderId(provider)
  const s = rows.find((r) => r.provider_headline === true && canonicaliseProviderId(r.provider_id) === id)
  if (!s) return null
  const all = (s.windows as ChipWindow[] | undefined) ?? []
  const chosen = chipWindow(all, pick)
  const i = s.headline_window_index as number | null | undefined
  const w = chosen ?? (i == null ? undefined : all[i])
  const left = finite(w?.remaining_percent)
  const credits = finite(dict(s.quota).limit_remaining)
  const label = left !== null ? `${String(Math.round(left))}% left` : str(w?.detail) || (credits !== null ? `${credits.toLocaleString('en-US', { maximumFractionDigits: 2 })} credits left` : '')
  if (!label) return null
  const sourceLevel = (s.display_level as QuotaLevel | undefined) ?? 'unavailable'
  const rank = (x: ChipWindow) => (x.scope === 'model' ? 2 : 0) + (x.window_seconds === null ? 1 : 0)
  const order = (a: ChipWindow, b: ChipWindow) => rank(a) - rank(b) || (a.window_seconds ?? 0) - (b.window_seconds ?? 0)
  const windows = all.filter((x) => finite(x.remaining_percent) !== null || str(x.detail)).toSorted(order).map((x) => ({
    label: x.label, percent_remaining: finite(x.remaining_percent), detail: str(x.detail) || null, reset_at: x.reset_at,
    level: x.display_level ?? sourceLevel, headline: x === w,
  }))
  return { source_id: s.source_id, name: str(s.display_name) || s.source_id, label, percent_remaining: left, level: w?.display_level ?? sourceLevel, reset_at: w?.reset_at ?? null, windows }
}

/**
 * TAL-45: OpenRouter's credits as clients show them: the reported amounts, kept past the cap, null when missing or
 * nonfinite; a positive limit caps them; the percent of the cap left comes from the remaining amount, else the cap less
 * usage, clamped to 0–100, and null without a cap or an amount, so an uncapped account never reads exhausted.
 */
export function openRouterCredits(raw: unknown): QuotaCredits {
  const q = dict(raw)
  const remaining = finite(q.limit_remaining)
  const usage = finite(q.usage)
  const limit = finite(q.limit)
  const cap = limit !== null && limit > 0 ? limit : null
  const left = cap === null ? null : remaining ?? (usage === null ? null : cap - usage)
  const percentRemaining = left === null || cap === null ? null : roundTo(Math.min(Math.max((left / cap) * 100, 0), 100), 2)
  return {
    limit_remaining: remaining, usage, limit, currency: 'USD', is_capped: cap !== null,
    percent_used: percentRemaining === null ? null : roundTo(100 - percentRemaining, 2), percent_remaining: percentRemaining,
    over_limit: cap !== null && ((usage !== null && usage > cap) || (remaining !== null && remaining < 0)),
  }
}

/** TAL-2135: marks each provider's `provider_headline` source: the one whose headline window has the least remaining, else its first. */
export function withProviderHeadlines<T extends QuotaSourceRow>(rows: T[]): (T & { provider_headline: boolean })[] {
  const left = (s: T) => {
    const i = s.headline_window_index as number | null | undefined
    return finite((i == null ? undefined : (s.windows as { remaining_percent?: unknown }[] | undefined)?.[i])?.remaining_percent) ?? Infinity
  }
  const best = new Map<string, T>()
  for (const s of rows) {
    const current = best.get(s.provider_id)
    if (!current || left(s) < left(current)) best.set(s.provider_id, s)
  }
  return rows.map((s) => ({ ...s, provider_headline: best.get(s.provider_id) === s }))
}

const FIVE_HOUR_WINDOW_S = 18_000
const WEEK_WINDOW_S = 604_800

/** Swift `rounded()`: half away from zero. */
function roundTo(value: number, digits: number): number {
  const scale = 10 ** digits
  return (Math.sign(value) * Math.round(Math.abs(value) * scale)) / scale
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/**
 * TAL-1125: the provider-published window length, `window_seconds` else the Agent/Codex `limit_window_seconds`: a
 * finite positive number, truncated like the Agent's label lookup (`int(seconds)`). Anything else is unknown.
 */
function providerWindowSeconds(entry: Dict): number | null {
  for (const value of [entry.window_seconds, entry.limit_window_seconds]) {
    const seconds = finite(value)
    if (seconds !== null && seconds >= 1) return Math.trunc(seconds)
  }
  return null
}

/** The label for a window length the generic "Session"/"Weekly" label contradicts. */
function durationLabel(seconds: number): string {
  if (seconds === FIVE_HOUR_WINDOW_S) return 'Session'
  if (seconds === WEEK_WINDOW_S) return 'Weekly'
  if (seconds % 3600 === 0 && seconds < 48 * 3600) return `${seconds / 3600}-hour`
  if (seconds % 86_400 === 0) return `${seconds / 86_400}-day`
  return 'Usage limit'
}

/** ISO-8601 UTC for epoch seconds, without a `.000` fraction. */
export const isoAt = (seconds: number): string => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z')
/** Python `_quota_source_id(profile, provider, credential_id)`: a pool account's id, or "provider" for the provider's own key. */
const quotaSourceId = (scopeId: string, pid: string, credential: string): string => `qsrc_${createHash('sha256').update(`${scopeId}\0${pid}\0${credential}`).digest('hex').slice(0, 32)}`
/** TAL-2681: the provider whose accounts bank usage-limit resets. */
const CODEX = 'openai-codex'

/** ISO-8601 UTC (`…Z`) or null. Accepts the pre-TAL-409 sidecar's `str(datetime)` space form; a zone-less stamp is UTC. */
export function isoUtc(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  let text = value.trim().replace(' ', 'T')
  if (text.includes('T') && !/(Z|[+-]\d{2}:?\d{2})$/i.test(text)) text += 'Z'
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? isoAt(ms / 1000) : null
}

export interface QuotaPace { expected_remaining_percent: number; expected_used_percent: number; pace_delta_percent: number; burn_rate: number; minutes_to_reset: number; projected_minutes_to_empty: number | null; elapsed_minutes: number; valid_until: string }
export interface QuotaForecast { outcome: 'safe' | 'warning'; budget_unit: 'hour' | 'day'; budget_percent: number | null; depletion_margin_minutes: number | null }
export interface QuotaWindow { label: string; used_percent: number | null; remaining_percent: number | null; reset_at: string | null; detail: string | null; window_seconds: number | null; scope: 'account' | 'model'; pace: QuotaPace | null; forecast: QuotaForecast | null; short_label: QuotaShortLabel | null; compact: boolean }
/** TAL-2967: the short form a compact surface words in its own language; null when the label has none. */
export type QuotaShortLabel = '5h' | 'week' | 'month'
/** TAL-2967: how many windows, first in display order, a compact surface (a widget) shows. */
const COMPACT_WINDOWS = 3

/** TAL-2967: the App's former `ProviderQuotaPresentation.shortLabel`: the length first, then the label's words. */
function quotaShortLabel(seconds: number | null, label: string): QuotaShortLabel | null {
  if (seconds === FIVE_HOUR_WINDOW_S) return '5h'
  if (seconds === WEEK_WINDOW_S) return 'week'
  const lower = label.toLowerCase()
  return lower.includes('month') ? 'month' : lower.includes('week') ? 'week' : lower.includes('5h') ? '5h' : null
}
export interface QuotaWindows { windows: QuotaWindow[]; pace_window_index: number | null; session_window_index: number | null; weekly_window_index: number | null }

/** The forecast a pace implies: per-hour or per-day budget until reset, and whether the projection empties the window first. */
export function quotaForecast(pace: QuotaPace, remaining: number | null): QuotaForecast {
  const daily = pace.minutes_to_reset >= 24 * 60
  const margin = pace.projected_minutes_to_empty === null ? null : pace.projected_minutes_to_empty - pace.minutes_to_reset
  return {
    outcome: margin === null || margin >= 0 ? 'safe' : 'warning',
    budget_unit: daily ? 'day' : 'hour',
    budget_percent: remaining !== null && pace.minutes_to_reset > 0 ? remaining / (pace.minutes_to_reset / (daily ? 24 * 60 : 60)) : null,
    depletion_margin_minutes: margin,
  }
}

/**
 * TAL-409: the one normaliser for account-usage windows (Python `_snapshot_windows_payload` plus the pace math the
 * App used to run). Blank labels drop; `reset_at` becomes ISO `Z`; each window gets its duration, pace and forecast
 * as of `nowSeconds`; the indexes name the windows the App shows for pace, session and weekly selections.
 * TAL-2967: display order is shortest first when every length is known, else the provider's; the first three are `compact`.
 */
export function normalizeQuotaWindows(raw: unknown, nowSeconds: number): QuotaWindows {
  const nowMs = nowSeconds * 1000
  const read: Omit<QuotaWindow, 'compact'>[] = []
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!isDict(entry)) continue
    const providedSeconds = providerWindowSeconds(entry)
    const rawLabel = str(entry.label).trim()
    if (!rawLabel) continue
    // A positional "Session"/"Weekly" (Codex labels an unrecognised length by position) names the actual length.
    const generic = rawLabel.toLowerCase() === 'session' ? FIVE_HOUR_WINDOW_S : rawLabel.toLowerCase() === 'weekly' ? WEEK_WINDOW_S : null
    const label = generic !== null && providedSeconds !== null && providedSeconds !== generic ? durationLabel(providedSeconds) : rawLabel
    const usedRaw = finite(entry.used_percent)
    const remainingRaw = finite(entry.remaining_percent)
    const clamp = (v: number): number => Math.min(Math.max(v, 0), 100)
    const used = usedRaw !== null ? clamp(usedRaw) : remainingRaw !== null ? clamp(100 - remainingRaw) : null
    const remaining = used === null ? null : 100 - used
    const resetAt = isoUtc(entry.reset_at)
    const resetMs = resetAt === null ? null : Date.parse(resetAt)
    const minutesToReset = resetMs === null ? null : Math.max(0, roundTo((resetMs - nowMs) / 60_000, 0))
    const lower = label.toLowerCase()
    const windowSeconds = providedSeconds
      ?? (lower.includes('week') ? WEEK_WINDOW_S
        : lower.includes('5h') ? FIVE_HOUR_WINDOW_S
          // A "Session" window is 5h, or the weekly window a provider collapsed into one session bucket.
          : lower.includes('session') && minutesToReset !== null ? (minutesToReset > 5 * 60 ? WEEK_WINDOW_S : FIVE_HOUR_WINDOW_S)
            : null)
    let pace: QuotaPace | null = null
    if (resetAt !== null && resetMs !== null && minutesToReset !== null && resetMs > nowMs && used !== null && remaining !== null
      && (windowSeconds === FIVE_HOUR_WINDOW_S || windowSeconds === WEEK_WINDOW_S)) {
      const windowMinutes = windowSeconds / 60
      const elapsed = Math.max(0, windowMinutes - minutesToReset)
      const expectedRemaining = roundTo(Math.min(Math.max((minutesToReset / windowMinutes) * 100, 0), 100), 1)
      const expectedUsed = roundTo(100 - expectedRemaining, 1)
      const usagePerMinute = elapsed > 0 ? used / elapsed : 0
      pace = {
        expected_remaining_percent: expectedRemaining,
        expected_used_percent: expectedUsed,
        pace_delta_percent: roundTo(remaining - expectedRemaining, 1),
        burn_rate: expectedUsed > 0 ? roundTo(used / expectedUsed, 2) : 0,
        minutes_to_reset: minutesToReset,
        projected_minutes_to_empty: usagePerMinute > 0 ? roundTo(remaining / usagePerMinute, 0) : null,
        elapsed_minutes: elapsed,
        valid_until: resetAt,
      }
    }
    read.push({
      // Both percents are the normalized pair, so a client in Used mode never derives one from the other (TAL-1782).
      label, used_percent: used, remaining_percent: remaining, reset_at: resetAt, detail: typeof entry.detail === 'string' ? entry.detail : null,
      // TAL-2513: the Agent marks a window that caps only a model family (Opus or Sonnet weekly); anything else caps the account.
      window_seconds: windowSeconds, scope: entry.scope === 'model' ? 'model' : 'account', pace, forecast: pace ? quotaForecast(pace, remaining) : null,
      short_label: quotaShortLabel(windowSeconds, label),
    })
  }
  // Array sort is stable, so equal lengths keep the provider's order.
  if (read.every((w) => w.window_seconds !== null)) read.sort((a, b) => a.window_seconds! - b.window_seconds!)
  const windows: QuotaWindow[] = read.map((w, i) => ({ ...w, compact: i < COMPACT_WINDOWS }))
  const index = (match: (w: QuotaWindow) => boolean): number | null => { const i = windows.findIndex(match); return i < 0 ? null : i }
  // A window whose known length is neither 5h nor weekly is never the session, weekly or pace window, whatever its label.
  const pacedLength = (w: QuotaWindow): boolean => w.window_seconds === null || w.window_seconds === FIVE_HOUR_WINDOW_S || w.window_seconds === WEEK_WINDOW_S
  const labelHas = (needle: string) => (w: QuotaWindow): boolean => pacedLength(w) && w.label.toLowerCase().includes(needle)
  const knownPace = (w: QuotaWindow): boolean => w.window_seconds === FIVE_HOUR_WINDOW_S || w.window_seconds === WEEK_WINDOW_S || ['week', 'session', '5h'].some((n) => labelHas(n)(w))
  return {
    windows,
    pace_window_index: index(labelHas('week')) ?? index(knownPace),
    session_window_index: index(labelHas('session')) ?? index(labelHas('5h')),
    weekly_window_index: index(labelHas('week')),
  }
}

export type QuotaLevel = 'healthy' | 'warning' | 'critical' | 'stale' | 'unavailable'
export interface QuotaUrgency { remaining: QuotaLevel; pace: QuotaLevel }

/** The burn-rate breakpoints apply once the window is old and used enough and the projection empties it before reset. */
function projectionEligible(pace: QuotaPace, usedPercent: number, minimumElapsedHours: number): boolean {
  return pace.elapsed_minutes >= Math.max(0, minimumElapsedHours) * 60 && usedPercent >= 5 && pace.minutes_to_reset > 20
    && (pace.projected_minutes_to_empty ?? Infinity) < pace.minutes_to_reset
}

/** The App's former `ProviderQuotaUrgencyCalculator.urgency` for one colour basis; a pace basis without a pace falls back to remaining. */
function quotaLevel(window: QuotaWindow | undefined, status: string, basis: keyof QuotaUrgency, t: QuotaThresholds): QuotaLevel {
  if (status === 'stale') return 'stale'
  const remaining = window?.remaining_percent ?? null
  if (status !== 'available' || remaining === null) return status === 'available' ? 'healthy' : 'unavailable'
  const pace = window?.pace ?? null
  if (basis === 'pace' && pace) {
    const eligible = projectionEligible(pace, 100 - remaining, t.pace_minimum_elapsed_hours)
    if (eligible && pace.burn_rate >= Math.max(0, t.pace_critical_burn_rate_percent) / 100) return 'critical'
    if (eligible && pace.burn_rate >= Math.max(0, t.pace_warning_burn_rate_percent) / 100) return 'warning'
    return pace.pace_delta_percent <= -Math.max(0, t.pace_tolerance_percent) ? 'warning' : 'healthy'
  }
  if (remaining <= Math.max(0, t.critical_remaining_percent)) return 'critical'
  if (remaining <= Math.max(0, t.warning_remaining_percent)) return 'warning'
  return 'healthy'
}

/**
 * TAL-411: each window's `projection_eligible`, `urgency` per colour basis, and `pace.status` (over/on/under the
 * tolerance), and the source's `urgency` on the windows a widget shows by default (the first; the pace window for pace).
 */
export interface ClassifiedQuotaWindow extends Omit<QuotaWindow, 'pace'> { pace: (QuotaPace & { status: 'over' | 'on' | 'under' }) | null; projection_eligible: boolean; urgency: QuotaUrgency }
export function classifyQuotaSource<T extends { status: string; windows: QuotaWindow[]; pace_window_index: number | null }>(source: T, t: QuotaThresholds): Omit<T, 'windows'> & { windows: ClassifiedQuotaWindow[]; urgency: QuotaUrgency; headline_window_index: number | null } {
  const urgency = (w: QuotaWindow | undefined): QuotaUrgency => ({ remaining: quotaLevel(w, source.status, 'remaining', t), pace: quotaLevel(w, source.status, 'pace', t) })
  // TAL-45: a source without windows is classified on its capped credits, so the colour follows the percent it shows.
  const creditsLeft = finite(dict((source as Dict).quota).percent_remaining)
  const first = source.windows[0] ?? (creditsLeft === null ? undefined : { remaining_percent: creditsLeft, pace: null } as QuotaWindow)
  return {
    ...source,
    windows: source.windows.map((w) => ({
      ...w,
      pace: w.pace && { ...w.pace, status: w.pace.pace_delta_percent <= -Math.max(0, t.pace_tolerance_percent) ? 'over' : w.pace.pace_delta_percent > 1 ? 'under' : 'on' },
      projection_eligible: w.pace !== null && w.remaining_percent !== null && projectionEligible(w.pace, 100 - w.remaining_percent, t.pace_minimum_elapsed_hours),
      urgency: urgency(w),
    })),
    urgency: { remaining: urgency(first).remaining, pace: urgency(source.windows[source.pace_window_index ?? 0] ?? first).pace },
    headline_window_index: source.windows.length === 0 ? null : source.pace_window_index ?? 0,
  }
}

/**
 * TAL-1870: what a quota row renders, applied to the final rows so stale copies are covered. A source the server marks
 * stale or unavailable outranks its cached windows' levels; otherwise the window's pace level, which already falls back
 * to its remaining classification without a pace (TAL-411). The App's `ProviderQuotaPresentation.state` orders them the same way.
 * TAL-1533: `is_stale` (the server's own stale decision, as the Web shows it), `stale_since` (when a cached copy of
 * this data turns stale), and, as of `at`, each window's `pace_needs_refresh`.
 */
function withQuotaDisplay<T extends QuotaSourceRow>(source: T, at: number): T {
  const urgency = source.urgency as QuotaUrgency | undefined
  // The data's own time: the provider read, else this source's reference time (retained by a stale copy).
  const freshMs = Date.parse(isoUtc(source.fetched_at) ?? str(source.computed_at))
  const staleSince = Number.isNaN(freshMs) ? null : freshMs / 1000 + QUOTA_FRESH_S
  const level = (w?: ClassifiedQuotaWindow): QuotaLevel => source.status !== 'available' ? urgency?.pace ?? 'unavailable' : w?.urgency.pace ?? urgency?.pace ?? 'healthy'
  const name = str(source.provider_label) || source.provider_id || source.source_id
  return {
    ...source,
    display_name: source.account_label && source.account_label !== name ? `${name} · ${source.account_label}` : name,
    // TAL-3235: a rate-limited source leaves the wording to the client, which says until when from `retry_after`.
    status_message: source.retry_after && !source.unavailable_reason ? null : str(source.unavailable_reason) || str(source.message) || null,
    display_level: level(),
    is_stale: source.status === 'stale',
    stale_since: staleSince === null ? null : isoAt(staleSince),
    windows: (source.windows as ClassifiedQuotaWindow[] | undefined ?? []).map((w) => ({
      ...w, display_level: level(w), pace_needs_refresh: w.pace !== null && at * 1000 >= Date.parse(w.pace.valid_until),
    })),
  }
}

/** A provider's name as the catalog lists it (a named custom endpoint's configured name, a plugin's display name), else its static display name. */
export function providerLabel(catalog: ModelsCatalog | undefined, provider: string): string {
  const key = canonicaliseProviderId(provider)
  return catalog?.groups.find((g) => canonicaliseProviderId(g.provider_id) === key)?.provider ?? displayName(provider)
}

export function displayName(pid: string): string {
  if (Object.hasOwn(PROVIDER_DISPLAY, pid)) return PROVIDER_DISPLAY[pid]!
  return pid.split('-').map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(' ')
}

/** Python `_format_ollama_label`, plus dotted versions (`opus-5-5` → `Opus 5.5`) and ISO snapshot dates. */
export function formatOllamaLabel(mid: string): string {
  const [name, variant] = mid.includes(':') ? [mid.slice(0, mid.indexOf(':')), mid.slice(mid.indexOf(':') + 1)] : [mid, '']
  const fmt = (s: string): string => {
    const tokens = s.replaceAll('-', ' ').replaceAll('_', ' ').split(/\s+/).filter(Boolean)
    // A trailing YYYYMMDD snapshot reads as an ISO date; a run of 1–2 digit segments (`4-5`) is a dotted version.
    const date = tokens.length > 1 && /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(tokens.at(-1) ?? '') ? tokens.pop()! : ''
    const words: string[] = []
    for (let i = 0; i < tokens.length; ) {
      let j = i
      while (j < tokens.length && /^\d+$/.test(tokens[j]!)) j++
      const run = tokens.slice(i, j)
      if (run.length > 1 && run.every((t) => t.length <= 2)) words.push(run.join('.'))
      else words.push(...(run.length ? run : [tokens[j++]!]))
      i = j
    }
    const label = words.map((t) => {
      const alpha = t.replaceAll('.', '')
      if (/^[A-Za-z]+$/.test(alpha) && t.length <= 3) return t.toUpperCase()
      if (/^[A-Za-z0-9]+$/.test(alpha) && /^\d/.test(alpha)) return t.toUpperCase()
      return t[0]!.toUpperCase() + t.slice(1)
    }).join(' ')
    return date ? `${label} (${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)})` : label
  }
  const label = fmt(name)
  return variant ? `${label} (${fmt(variant)})` : label
}

/** Python `_get_label_for_model`: reuse a known label, else prettify the bare id. */
export function labelForModel(modelId: string, groups: ModelGroup[]): string {
  const lookup = unqualifiedModelId(modelId)
  const hasScheme = (s: string): boolean => s.includes('://')
  const norm = (s: string): string => (s.includes('/') && !hasScheme(s) ? s.slice(s.indexOf('/') + 1) : s).replaceAll('-', '.').toLowerCase()
  const target = norm(lookup)
  for (const g of groups) for (const m of g.models) if (m.label && norm(m.id) === target) return m.label
  const bare = lookup.includes('/') && !hasScheme(lookup) ? lookup.slice(lookup.indexOf('/') + 1) : lookup
  return formatOllamaLabel(bare)
}

function looksLikeCodexOauthToken(value: string): boolean {
  const token = value.trim()
  if (!token || token.startsWith('sk-')) return false
  const parts = token.split('.')
  if (parts.length < 2) return false
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<string, unknown>
    const auth = claims['https://api.openai.com/auth']
    if (isDict(auth) && Object.keys(auth).length) return true
    return 'chatgpt_account_id' in claims || 'https://api.openai.com/profile' in claims
  } catch {
    return false
  }
}

function isBalanceProvider(pid: string): pid is SidecarParams<'usage.balance'>['provider'] {
  return BALANCE_PROVIDERS.some((provider) => provider === pid)
}

function valueCountsAsApiKey(pid: string, value: unknown): boolean {
  const text = str(value).trim()
  if (!text) return false
  if (pid === 'openai' && looksLikeCodexOauthToken(text)) return false
  return true
}

export function providerEnvVar(pid: string): string | null {
  return PROVIDER_ENV_VAR[pid] ?? PROVIDER_ENV_VAR[resolveProviderAlias(pid)] ?? null
}

/** Python `_apply_provider_prefix`. */
export function applyProviderPrefix(models: ModelEntry[], pid: string, active: string | null): ModelEntry[] {
  const act = (active ?? '').toLowerCase()
  if (pid === act) return [...models]
  if (!act && !PORTAL_PROVIDERS.has(pid)) return [...models]
  return models.map((m) => (m.id.startsWith('@') || (m.id.includes('/') && !PORTAL_PROVIDERS.has(pid)) ? { ...m } : { ...m, id: `@${pid}:${m.id}` }))
}

/** Python `_deduplicate_model_ids`: later duplicate ids (by provider-id order) gain an `@provider:` prefix. */
export function deduplicateModelIds(groups: ModelGroup[]): void {
  const order = groups.map((_, i) => i).sort((a, b) => (groups[a]!.provider_id < groups[b]!.provider_id ? -1 : groups[a]!.provider_id > groups[b]!.provider_id ? 1 : 0))
  const seen = new Map<string, ModelEntry[]>()
  for (const gi of order) for (const m of groups[gi]!.models) {
    const id = m.id.trim()
    if (!id || id.startsWith('@')) continue
    const list = seen.get(id) ?? []
    list.push(m)
    seen.set(id, list)
  }
  for (const gi of order) for (const m of groups[gi]!.models) {
    const list = seen.get(m.id)
    if (list && list.length > 1 && list[0] !== m) m.id = `@${groups[gi]!.provider_id}:${m.id}`
  }
}

/** TAL-548: one credential-pool account's local state, as the sidecar reads it without probing. */
type PoolEntry = SidecarResult<'usage.pool'>['entries'][number]

/** Usage-API windows by key: their label and length (Python `_sanitize_opencode_go_account_limits`, `_sanitize_commandcode_quota`). */
const USAGE_API_WINDOWS = { rolling: ['5-hour', FIVE_HOUR_WINDOW_S], five_hour: ['5-hour', FIVE_HOUR_WINDOW_S], weekly: ['Weekly', WEEK_WINDOW_S], monthly: ['Monthly', null] } as const
/** A usage API's dollar figure, as CommandCode's billing page words it. */
const usd = (amount: number): string => `$${amount.toLocaleString('en-US', { maximumFractionDigits: 2 })}`

/** One pool account's local state as account limits; `status` is the account's, which its quota source shows. */
function poolEntryLimits(entry: PoolEntry, at: number): Dict {
  return {
    source: 'local_pool', title: 'Credential pool', status: entry.status, available: entry.status === 'available', plan: null, details: [],
    unavailable_reason: entry.unavailable_reason, retry_after: entry.retry_after, fetched_at: null, ...normalizeQuotaWindows([], at),
  }
}

/** Python `_local_pool_snapshot`: a provider's pool accounts summarised as account limits. */
function poolLimits(entries: PoolEntry[], at: number): Dict {
  const count = (status: PoolEntry['status']): number => entries.filter((e) => e.status === status).length
  const [available, exhausted, dead] = [count('available'), count('exhausted'), count('dead')]
  const details = [`${String(available)}/${String(entries.length)} credentials available`, ...(exhausted ? [`${String(exhausted)} exhausted`] : []), ...(dead ? [`${String(dead)} dead`] : [])]
  return {
    source: 'local_pool', title: 'Credential pool', available: available > 0, plan: null, details, unavailable_reason: available ? null : 'All pool credentials are unavailable.', fetched_at: null,
    ...normalizeQuotaWindows([], at),
  }
}

/** Quota sources keep the first row per source id, ordered by provider id, account label, then source id (TAL-272). */
export function uniqueQuotaSources<T extends { source_id: string; provider_id: string; account_label: string }>(sources: T[]): T[] {
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  return sources.filter((q, i) => sources.findIndex((o) => o.source_id === q.source_id) === i)
    .sort((a, b) => cmp(a.provider_id, b.provider_id) || cmp(a.account_label, b.account_label) || cmp(a.source_id, b.source_id))
}

/** `removable` (TAL-641): `setProviderKey(…, null)` would leave the provider keyless: its own `.env` var holds the only key. */
interface KeyProbe { authoritative: boolean; hasKey: boolean; keySource: string; authError: string | null; isOauth: boolean; removable: boolean }

/** TAL-2136: how a provider is set up, first match winning; `cli` when only the Agent CLI can set it up. */
function providerSetup(row: Dict): 'key' | 'oauth' | 'self_hosted' | 'plugin' | 'cli' {
  if (row.install_hint) return 'plugin'
  if (row.is_self_hosted === true) return 'self_hosted'
  if (row.device_login === true || row.id === 'nous') return 'oauth'
  return row.configurable !== false && row.is_oauth !== true ? 'key' : 'cli'
}

/** TAL-2127: Settings › Providers' name filter (display name, else id; case-insensitive) and its configured/available groups. */
export function providerListing<T extends { providers: Dict[] }>(payload: T, q = ''): T & { groups: { id: 'configured' | 'available'; provider_ids: string[] }[] } {
  const needle = q.trim().toLowerCase()
  const providers = (needle ? payload.providers.filter((row) => str(row.display_name || row.id).toLowerCase().includes(needle)) : payload.providers)
    .map((row): Dict => ({ ...row, setup: providerSetup(row) }))
  const groups = (['configured', 'available'] as const)
    .map((id) => ({ id, provider_ids: providers.filter((row) => (row.configured === true) === (id === 'configured')).map((row) => str(row.id)) }))
    .filter((group) => group.provider_ids.length > 0)
  return { ...payload, providers, groups }
}

export class ProviderCatalog {
  private readonly scopedKeyRevisions = new Map<string, string>()
  /** TAL-1357: each profile's last off-peak read by plugin: when it was answered, whether the plugin is there, its last good reading, and whether that read gave it. */
  private readonly offPeakReadings = new Map<string, { checked: number; present: boolean; reading: OffPeakReading | null; current: boolean }>()
  private readonly scopedKeyAuthority = new Map<string, boolean>()
  private readonly modelGenerations = new Map<string, number>()
  private readonly modelReads = new Map<string, Promise<ModelsCatalog>>()
  private readonly credentialReads = new Map<string, Promise<CatalogLookup<SidecarResult<'usage.pool_providers'>>>>()
  /** Failed live lookups by home, provider, and the `sourceFingerprint` they ran under (TAL-542). */
  private readonly liveFailed = new Set<string>()
  /** The `sourceFingerprint` last seen per home; first sight of another retires the failed lookups of the old one (TAL-1715). */
  private readonly liveFailedSources = new Map<string, string>()
  /** `source`: the `sourceFingerprint` the ids were fetched under; another one makes them stale (TAL-542). `ttl`: seconds they stay fresh. */
  private readonly liveIds = new Map<string, { at: number; ids: string[]; source: string; ttl: number; confirmed: boolean; snapshot?: SidecarResult<'providers.model_ids'> }>()
  private readonly liveInflight = new Map<string, Promise<string[]>>()
  /** `pooled`: the fill's `poolProviders` answer, null when unknown (TAL-638). */
  private readonly providersCache = new Map<string, { at: number; key: string; payload: { providers: Dict[]; active_provider: string | null; availability: CatalogAvailability }; pooled: string[] | null; pluginAliases: ReadonlyMap<string, string> }>()
  /** TAL-301: the last catalog served per profile home, for the sync session payloads' `model_option_id`. */
  private readonly lastModels = new Map<string, ModelsCatalog>()
  /** TAL-542: per `lastModels` catalog, the `sourceFingerprint` and generation it was built from, when, and the providers whose group came from a failed live lookup. */
  private readonly lastModelsMeta = new Map<string, { source: string; generation: number; unconfirmed: ReadonlySet<string>; at: number }>()
  /** TAL-1715: the last confirmed `poolProviders` answer per home. Its scoped revisions are an output of the read, so the file-only source keys it. */
  private readonly lastPoolProviders = new Map<string, { source: string; generation: number; at: number; read: CatalogLookup<SidecarResult<'usage.pool_providers'>> }>()

  constructor(private readonly deps: CatalogDeps) {}

  /** Python `models_cache` diagnostics: live-id groups held, ids across them, and the oldest snapshot's age. */
  diagnosticSnapshot(): { groups: number; models: number; age_seconds: number | null } {
    let models = 0
    let oldest: number | null = null
    for (const { at, ids } of this.liveIds.values()) { models += ids.length; oldest = oldest === null ? at : Math.min(oldest, at) }
    return { groups: this.liveIds.size, models, age_seconds: oldest === null ? null : Math.max(0, Math.round(this.deps.now() - oldest)) }
  }

  invalidate(profileHome?: string, provider?: string, opts: { preserveConfirmed?: boolean } = {}): void {
    // Explicit refresh retires builds without changing the credential identity of confirmed live ids.
    if (profileHome) this.modelGenerations.set(profileHome, (this.modelGenerations.get(profileHome) ?? 0) + 1)
    else for (const [home, generation] of this.modelGenerations) this.modelGenerations.set(home, generation + 1)
    for (const key of [...this.liveIds.keys()]) {
      if (profileHome && !key.startsWith(`${profileHome}\0`)) continue
      if (provider && !key.endsWith(`\0${provider}`)) continue
      if (opts.preserveConfirmed) this.liveIds.get(key)!.ttl = 0
      else this.liveIds.delete(key)
    }
    this.providersCache.clear()
    for (const key of this.pickerLimitsCache.keys()) if (!profileHome || key === profileHome) this.pickerLimitsCache.delete(key)
    if (opts.preserveConfirmed) return
    for (const key of [...this.lastQuotaSources.keys()]) if (!profileHome || key.startsWith(`${profileHome}\0`)) this.lastQuotaSources.delete(key)
    // Credentials changed: the last pool answers no longer stand in for a failed lookup.
    for (const key of [...this.lastPoolAnswers.keys()]) if (!profileHome || key.startsWith(`${profileHome}\0`)) this.lastPoolAnswers.delete(key)
    // The picker catalog changed: option ids rebuild on the next read rather than pairing against the old one.
    if (profileHome) { this.lastModels.delete(profileHome); this.lastModelsMeta.delete(profileHome) } else { this.lastModels.clear(); this.lastModelsMeta.clear() }
  }

  /** TAL-301: the entry id a stored `(model, provider)` pair selects in the last catalog built for this home; a cold home starts building one. */
  modelOptionFor(profileHome: string, model: string | null, provider: string | null): string | null {
    const catalog = this.lastModels.get(profileHome)
    if (!catalog) { void this.warmModelOptions(profileHome); return null }
    return catalogOptionId(catalog, model, provider)
  }

  /** TAL-2505: the `(model, provider)` pair a new chat naming only `provider` starts on: its group's first model; null when the catalog has no such group. */
  async firstModelFor(profileHome: string, provider: string): Promise<[string, string] | null> {
    let groups: ModelGroup[]
    try { groups = (await this.models(profileHome)).groups } catch { return null }
    // The exact catalog id first: alias normalisation rewrites `_` to `-`, which a custom provider's slug keeps.
    const pid = canonicaliseProviderId(provider)
    const group = groups.find((g) => g.provider_id === provider.trim()) ?? groups.find((g) => g.provider_id === pid)
    const entry = group?.models[0]
    return group && entry ? [entry.bare_id ?? entry.id, entry.provider_id ?? group.provider_id] : null
  }

  /** TAL-821: `providerLabel` against the last catalog built for this home; a cold home starts building one. */
  providerLabel(profileHome: string, provider: string): string {
    const catalog = this.lastModels.get(profileHome)
    if (!catalog) void this.warmModelOptions(profileHome)
    return providerLabel(catalog, provider)
  }

  /**
   * TAL-542: the identity of the files a catalog and its live ids derive from: config.yaml, `.env`, the Agent's sign-in
   * store (`auth.json`, rewritten by an account switch), and the installed plugins directory, so a change outside Web
   * makes both stale. Opaque scoped-key revisions cover external secret sources without exposing their keys.
   */
  private sourceFingerprint(profileHome: string, includeScoped = true): string {
    const stamp = (name: string): string => {
      try { const st = statSync(join(profileHome, name), { bigint: true }); return `${String(st.mtimeNs)}:${String(st.ctimeNs)}:${String(st.size)}:${String(st.ino)}` } catch { return 'missing' }
    }
    const names = new Set([...Object.values(PROVIDER_ENV_VAR), ...Object.values(PROVIDER_ENV_VAR_ALIASES).flat()])
    const config = this.deps.config.peek(profileHome, { refresh: false }) ?? {}
    for (const cp of [modelSection(config), ...Object.values(dict(config.providers)).filter(isDict), ...customProviderEntries(config)]) {
      for (const name of [str(cp.key_env).trim(), str(cp.api_key_env).trim(), /^\$\{([^}]+)\}$/.exec(str(cp.api_key).trim())?.[1]]) if (name) names.add(name)
    }
    const credentials = [...names].sort().map((name) => [name, this.processEnv(name, profileHome)])
    const models = ['HERMES_MODEL', 'OPENAI_MODEL', 'LLM_MODEL'].map((name) => [name, this.deps.env[name]])
    const environment = createHash('sha256').update(JSON.stringify([credentials, models, includeScoped ? this.scopedKeyRevisions.get(profileHome) ?? '[]' : '[]'])).digest('hex')
    const source = [profileHome, environment, this.deps.config.fingerprint(profileHome), ...['.env', 'auth.json', 'plugins'].map(stamp)].join('|')
    if (includeScoped && this.liveFailedSources.get(profileHome) !== source) this.retireFailedLookups(profileHome, source)
    return source
  }

  /** TAL-1715: a failed lookup answers only for its own source, so a home's new source retires the rest. A placeholder list goes too: only its entry marks it failed, and a source can come back. */
  private retireFailedLookups(profileHome: string, source: string): void {
    this.liveFailedSources.set(profileHome, source)
    const prefix = `${profileHome}\0`
    for (const key of this.liveFailed) if (key.startsWith(prefix) && !key.endsWith(`\0${source}`)) this.liveFailed.delete(key)
    for (const [key, hit] of this.liveIds) if (key.startsWith(prefix) && !hit.confirmed && hit.source !== source) this.liveIds.delete(key)
  }

  /** Records a failed lookup. One under a source already replaced is dropped: whoever started it discards its result at its own source check. */
  private markLiveFailed(profileHome: string, pid: string, source: string): void {
    if (this.liveFailedSources.get(profileHome) === source) this.liveFailed.add(`${profileHome}\0${pid}\0${source}`)
  }

  /** The generation `invalidate` bumps, registering a home it has not seen so that a global invalidate reaches it. */
  private modelGeneration(profileHome: string): number {
    const generation = this.modelGenerations.get(profileHome) ?? 0
    this.modelGenerations.set(profileHome, generation)
    return generation
  }

  /** The last catalog built for this home, younger than `maxAgeS`, while its source files are unchanged since (TAL-542). */
  private currentModels(profileHome: string, maxAgeS = Infinity): ModelsCatalog | undefined {
    const meta = this.lastModelsMeta.get(profileHome)
    return this.scopedKeyAuthority.get(profileHome) !== false && meta?.source === this.sourceFingerprint(profileHome) && this.deps.now() - meta.at < maxAgeS ? this.lastModels.get(profileHome) : undefined
  }

  /**
   * TAL-542: `repairSessionModel` against this home's catalog. Agent-owned sign-in and plugin state has no file to
   * fingerprint, so the repair also needs a catalog no older than the providers listing it read (`PROVIDERS_TTL_S`);
   * a cold or stale one keeps the pair and starts a rebuild.
   */
  sessionModelRepair(profileHome: string, model: string, provider: string | null, qualified = false): [string, string] | null {
    const catalog = this.currentModels(profileHome, PROVIDERS_TTL_S)
    const pid = canonicaliseProviderId(provider) || canonicaliseProviderId(catalog?.active_provider)
    const unconfirmed = this.lastModelsMeta.get(profileHome)?.unconfirmed
    if (!catalog || unconfirmed?.has(pid)) void this.models(profileHome).catch(() => undefined)
    if (!catalog || unconfirmed?.has(pid)) return null
    // TAL-1132: the catalog's own config read, whose fingerprint `currentModels` just matched.
    const config = this.deps.config.peek(profileHome, { refresh: false })
    const resolved = this.deps.config.peekResolved(profileHome)
    const pinned = config && resolved ? pinnedCustomRepair(config, resolved, model, provider) : undefined
    if (pinned !== undefined) return pinned
    // A provider-qualified id names its route: only pinned evidence moves it.
    return qualified ? null : repairSessionModel(catalog, model, provider, unconfirmed)
  }

  /**
   * Explicitly await discovery, or start it in the background from `sessionModelRepair`. Admission never awaits it.
   * A source that changed while the build awaited makes that build stale, so it is rebuilt once.
   */
  async warmSessionModelRepair(profileHome: string): Promise<void> {
    await this.poolProviders(profileHome)
    for (let attempt = 0; attempt < 2 && !this.currentModels(profileHome, PROVIDERS_TTL_S); attempt += 1) {
      try { await this.models(profileHome) } catch { return /* fail closed: the pair is kept */ }
    }
  }

  /** TAL-1381: warms this home's catalog once, then answers `modelOptionFor` synchronously for every row of a batch. */
  async modelOptionResolver(profileHome: string): Promise<(model: string | null, provider: string | null) => string | null> {
    await this.warmModelOptions(profileHome)
    return (model, provider) => this.modelOptionFor(profileHome, model, provider)
  }

  /** Builds the catalog `modelOptionFor` reads once per home, again after config.yaml or `.env` changes; an unavailable catalog leaves every option id null. */
  async warmModelOptions(profileHome: string): Promise<void> {
    await this.poolProviders(profileHome)
    if (this.currentModels(profileHome)) return
    try { await this.models(profileHome) } catch { /* fail closed: no option ids */ }
  }

  /**
   * The process-environment value of `name` as a named profile may see it: values `loadStartupEnv` copied from the
   * default profile's `.env` belong to that profile only, so they never count for another profile.
   */
  /** `cleared`: the variable a key delete clears, which also retires its `.env`-owned startup copy (TAL-641). */
  private processEnv(name: string, profileHome: string, cleared?: string): string | undefined {
    if ((name === cleared || !this.deps.isRootProfileHome(profileHome)) && homeDotenvKeys(this.deps.env).has(name)) return undefined
    return this.deps.env[name]
  }

  /**
   * TAL-2975: a provider's API key and the slot it lives in, the one walk every key lookup uses. The env var, then each
   * alias, where the profile's `.env` entry owns the slot over the process environment (the Agent's `.env` overrides
   * shell exports); then `model.api_key` and the `providers:` block; with `customEntries`, a custom record named for it.
   * `cleared` (TAL-641) answers for after `setProviderKey(…, null)`: that variable's `.env` entry and startup copy are gone.
   */
  providerApiKey(pid: string, config: Config, envValues: Record<string, string>, profileHome: string, opts: { cleared?: string | undefined; customEntries?: boolean } = {}): { value: string; source: 'env_file' | 'env_var' | 'config_yaml' } | null {
    const envVar = providerEnvVar(pid)
    if (envVar) for (const name of [envVar, ...(PROVIDER_ENV_VAR_ALIASES[pid] ?? [])]) {
      const inFile = name !== opts.cleared && Object.hasOwn(envValues, name)
      const value = inFile ? envValues[name] : this.processEnv(name, profileHome, opts.cleared)
      if (valueCountsAsApiKey(pid, value)) return { value: str(value).trim(), source: inFile ? 'env_file' : 'env_var' }
    }
    const config_yaml = (value: unknown) => ({ value: str(value).trim(), source: 'config_yaml' as const })
    const model = modelSection(config)
    if (canonicaliseProviderId(model.provider) === canonicaliseProviderId(pid) && valueCountsAsApiKey(pid, model.api_key)) return config_yaml(model.api_key)
    for (const [key, value] of Object.entries(dict(config.providers))) {
      if (providerIdentity(key) === providerIdentity(pid) && isDict(value) && valueCountsAsApiKey(pid, value.api_key)) return config_yaml(value.api_key)
    }
    if (opts.customEntries) for (const cp of customProviderEntries(config)) {
      const name = str(cp.name).trim().toLowerCase()
      if (name && (pid === name || pid === `custom:${name}` || pid === customProviderSlug(name)) && valueCountsAsApiKey(pid, cp.api_key)) return config_yaml(cp.api_key)
    }
    return null
  }

  /** Python `_provider_has_key` minus the credential pool, which `probeKey` reads from the sidecar. */
  providerHasKey(pid: string, config: Config, envValues: Record<string, string>, profileHome: string, cleared?: string): boolean {
    return this.providerApiKey(pid, config, envValues, profileHome, { cleared, customEntries: true }) !== null
  }

  /** TAL-1654: the Agent's live ids for a native custom record, probed under its mapping key; legacy entries have none. */
  private async nativeCustomLiveIds(profileHome: string, entry: Dict, source: string): Promise<string[]> {
    const key = str(entry.provider_key).trim()
    return key ? this.liveModelIds(profileHome, key, { source }) : []
  }

  /**
   * The credential a custom record declares, resolved inside this profile: a literal `api_key`, else its `${VAR}`
   * reference or `key_env`, read from the profile's `.env` before the process environment (TAL-1654).
   */
  private customCredential(entry: Dict, envValues: Record<string, string>, profileHome: string): { value: string; source: 'config_yaml' | 'env_file' | 'env_var' } | null {
    const literal = str(entry.api_key).trim()
    const ref = /^\$\{([^}]+)\}$/.exec(literal)?.[1]
    if (literal && !ref) return { value: literal, source: 'config_yaml' }
    const name = ref ?? str(entry.key_env).trim()
    if (!name) return null
    const fromFile = str(envValues[name]).trim()
    if (fromFile) return { value: fromFile, source: 'env_file' }
    const fromEnv = str(this.processEnv(name, profileHome)).trim()
    return fromEnv ? { value: fromEnv, source: 'env_var' } : null
  }

  private async authStatus(profileHome: string, pid: string): Promise<CatalogLookup<Dict>> {
    return this.poolLookup(profileHome, `auth\0${pid}`, async (sidecar) => {
      const { status } = await sidecar.call('providers.auth_status', { profile_home: profileHome, provider: pid })
      return { logged_in: status.logged_in, key_source: str(status.key_source), error: str(status.error) }
    })
  }

  /** `pooled`: the providers whose persisted credential pool holds an added account (TAL-638). */
  private async probeKey(profileHome: string, pid: string, config: Config, envValues: Record<string, string>, pooled: ReadonlySet<string>, scopedKeys: SidecarResult<'usage.pool_providers'>['keys']): Promise<KeyProbe> {
    let authoritative = true
    let hasKey = this.providerHasKey(pid, config, envValues, profileHome)
    let isOauth = OAUTH_PROVIDERS.has(pid)
    let keySource = 'none'
    let authError: string | null = null
    let removable = false
    if (isOauth) {
      keySource = 'oauth'
      const lookup = await this.authStatus(profileHome, pid)
      authoritative = lookup.authoritative
      const status = lookup.value
      if (status?.logged_in) {
        hasKey = true
        keySource = str(status.key_source) || 'oauth'
      } else if (hasKey) {
        keySource = 'config_yaml'
        authError = status ? str(status.error) || null : null
      } else if (status) {
        hasKey = false
        authError = str(status.error) || null
      }
    } else if (hasKey) {
      keySource = this.providerApiKey(pid, config, envValues, profileHome)?.source ?? 'config_yaml'
      const envVar = providerEnvVar(pid)
      if (envVar && valueCountsAsApiKey(pid, envValues[envVar])) removable = !pooled.has(pid) && !this.providerHasKey(pid, config, envValues, profileHome, envVar)
    } else if (pooled.has(pid)) {
      // Python `_has_explicit_pool_credentials`: keys added with `hermes auth add` live only in the Agent's pool.
      hasKey = true
      keySource = 'credential_pool'
    } else if (isBalanceProvider(pid)) {
      if (scopedKeys[pid]?.present) { hasKey = true; keySource = 'env' }
    } else if (!providerEnvVar(pid) && /^[a-z][a-z0-9_-]{0,63}$/.test(pid)) {
      const lookup = await this.authStatus(profileHome, pid)
      authoritative = lookup.authoritative
      const status = lookup.value
      if (status?.logged_in) {
        hasKey = true
        const raw = str(status.key_source)
        keySource = ['oauth', 'env', 'config', 'token'].includes(raw) ? raw : 'oauth'
        isOauth = true
      }
    }
    return { authoritative, hasKey, keySource, authError, isOauth, removable }
  }

  /** Live model ids from the Agent for one provider, cached per profile home. */
  async liveModelIds(profileHome: string, pid: string, opts: { force?: boolean; source?: string } = {}): Promise<string[]> {
    // A build passes its own source and discards its result if that source moved; every other caller revalidates here.
    let source = opts.source
    if (!source) {
      const inputSource = this.sourceFingerprint(profileHome, false)
      await this.poolProviders(profileHome)
      source = inputSource === this.sourceFingerprint(profileHome, false) ? this.sourceFingerprint(profileHome) : inputSource
    }
    const key = `${profileHome}\0${pid}`
    const hit = this.liveIds.get(key)
    if (this.scopedKeyAuthority.get(profileHome) === false) {
      this.markLiveFailed(profileHome, pid, source)
      return hit?.source === source ? hit.ids : []
    }
    if (hit?.source === source && !opts.force && this.deps.now() - hit.at < hit.ttl) return hit.ids
    // A lookup started under another source answers for the old endpoint or credential; this one starts its own.
    const flightKey = `${key}\0${source}`
    const inflight = this.liveInflight.get(flightKey)
    if (inflight && !opts.force) return inflight
    const sidecar = this.deps.sidecar()
    // No sidecar is a failed lookup for this source: the ids it keeps showing never confirm a stale-model repair (TAL-542).
    if (!sidecar) { this.markLiveFailed(profileHome, pid, source); return hit?.source === source && source === this.sourceFingerprint(profileHome) ? hit.ids : [] }
    const run = sidecar.call('providers.model_ids', { profile_home: profileHome, provider: pid, ...(opts.force ? { force_refresh: true } : {}) }, { timeoutMs: 30_000 })
      .then((r) => {
        if (source !== this.sourceFingerprint(profileHome)) return []
        if (r.fallback && hit?.source === source && hit.confirmed) { this.markLiveFailed(profileHome, pid, source); return hit.ids }
        const retaining = ['pending', 'stale', 'error'].includes(r.metadata_status ?? '') || r.allowance_pending
        const prior = hit?.source === source ? hit.snapshot : undefined
        const plan = r.plan_usage && prior?.plan_usage && retaining ? { ...r.plan_usage,
          featured_model_ids: r.plan_usage.featured_model_ids.length ? r.plan_usage.featured_model_ids : prior.plan_usage.featured_model_ids,
          subscription_model_ids: r.plan_usage.subscription_model_ids.length ? r.plan_usage.subscription_model_ids : prior.plan_usage.subscription_model_ids,
        } : r.plan_usage ?? (retaining ? prior?.plan_usage : undefined)
        const snapshot = retaining && prior ? { ...r, plan_usage: plan, usage_levels: { ...prior.usage_levels, ...r.usage_levels } } : r
        const ids = retaining && !r.model_ids.length && hit?.source === source ? hit.ids : r.model_ids
        this.liveIds.set(key, { at: this.deps.now(), ids, source, ttl: r.fallback ? FALLBACK_TTL_S : pid === 'nous' ? ACCOUNT_USAGE_CACHE_TTL_S : LIVE_TTL_S, confirmed: !r.fallback, snapshot })
        // TAL-799: the Agent's curated placeholder for an unreachable catalog is a failed lookup that still lists models.
        if (r.fallback) this.markLiveFailed(profileHome, pid, source)
        else this.liveFailed.delete(flightKey)
        return ids
      })
      .catch((error: unknown) => { this.deps.log(`[catalog] live model ids for ${pid} failed: ${str((error as Error).message)}`); this.markLiveFailed(profileHome, pid, source); if (hit?.source === source && hit.snapshot) hit.snapshot.metadata_status = 'error'; return hit?.source === source && source === this.sourceFingerprint(profileHome) ? hit.ids : [] })
      .finally(() => { this.liveInflight.delete(flightKey) })
    this.liveInflight.set(flightKey, run)
    return run
  }

  /** Whether the last live lookup for this provider under `source` failed or answered with the Agent's placeholder list. */
  private liveLookupFailed(profileHome: string, pid: string, source = this.sourceFingerprint(profileHome)): boolean {
    return this.liveFailed.has(`${profileHome}\0${pid}\0${source}`)
  }

  /**
   * TAL-288: the model-provider plugins installed and enabled in this profile, as the sidecar reads them from the Agent.
   * A failed lookup lists none, so every other provider stays usable; an id that cannot be a provider routing hint is dropped.
   */
  private async pluginProviders(profileHome: string, maxAgeS?: number): Promise<CatalogLookup<PluginProvider[]>> {
    return this.poolLookup(profileHome, 'plugins', async (sidecar) => {
      const { providers } = await sidecar.call('plugins.providers', { profile_home: profileHome }, { timeoutMs: PLUGIN_LIST_TIMEOUT_MS })
      return providers.filter((p, i, all) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(p.name) && all.findIndex((q) => q.name === p.name) === i)
    }, maxAgeS)
  }

  /**
   * TAL-2187: this profile's own plugins whose loaded provider overrides the Agent's account-usage hook. `usage.account`
   * reads each under its own plugin identity, signed in or not. Empty while the listing is unknown.
   */
  private async usagePlugins(profileHome: string): Promise<Set<string>> {
    return new Set(ownPlugins((await this.pluginProviders(profileHome, PROVIDERS_TTL_S)).value ?? []).filter((p) => p.account_usage === true).map((p) => p.name))
  }

  /**
   * TAL-798: the GGUFs staged for the Agent's managed llama.cpp provider, selectable before its server runs (a turn boots
   * it). Null when none are staged or the listing failed, so every other provider stays usable.
   */
  private async localModels(profileHome: string): Promise<CatalogLookup<SidecarResult<'providers.local_models'>>> {
    return this.poolLookup(profileHome, 'local-models', async (sidecar) => sidecar.call('providers.local_models', { profile_home: profileHome }, { timeoutMs: PLUGIN_LIST_TIMEOUT_MS }))
  }

  /** Python `get_providers`. */
  async providers(profileHome: string): Promise<{ providers: Dict[]; active_provider: string | null; availability: CatalogAvailability }> {
    const payload = structuredClone((await this.providerRows(profileHome)).payload)
    // Read native state on every refresh; the existing source-fenced lookup retains display data on failure.
    const account = await this.poolLookup(profileHome, 'nous-account', (sidecar) => sidecar.call('providers.nous_account', { profile_home: profileHome }))
    const confirmed = structuredClone(account.value?.nous_account ?? null)
    const nous = payload.providers.find((row) => row.id === 'nous')
    if (nous) {
      nous.nous_account = confirmed && !account.authoritative ? { ...confirmed, state: 'unavailable', reconnect: [], poll_after: 5 } : confirmed
      nous.nous_account_error = account.authoritative ? null : 'Connected-app transfer status is unavailable.'
    }
    return payload
  }

  /** The cached `providers` answer, shared with `quotas`; callers never mutate it. */
  private async providerRows(profileHome: string, pool?: CatalogLookup<SidecarResult<'usage.pool_providers'>>): Promise<{ payload: { providers: Dict[]; active_provider: string | null; availability: CatalogAvailability }; pooled: string[] | null; pluginAliases: ReadonlyMap<string, string> }> {
    const config = await this.deps.config.read(profileHome)
    const envValues = loadEnvFile(join(profileHome, '.env'))
    pool ??= await this.poolProviders(profileHome, PROVIDERS_TTL_S)
    const source = this.sourceFingerprint(profileHome)
    const cacheKey = source
    const hit = this.providersCache.get(profileHome)
    if (pool.authoritative && hit?.key === cacheKey && this.deps.now() - hit.at < PROVIDERS_TTL_S) return hit
    const pooledIds = pool.value?.providers ?? null
    const pluginLookup = await this.pluginProviders(profileHome)
    let authoritative = pool.authoritative && pluginLookup.authoritative
    const pooled = new Set(pooledIds ?? [])
    const known = new Set<string>(BUILTIN_PROVIDER_IDS)
    // A plugin does own a `providers.<id>` config entry.
    const plugins = ownPlugins(pluginLookup.value ?? [])
    const pluginIds = new Set(plugins.map((p) => p.name))
    const pluginAliases = pluginAliasTargets(config, plugins)
    const active = activeProviderFromConfig(config, pluginIds, pluginAliases)
    const providersCfg = dict(config.providers)
    for (const key of Object.keys(providersCfg)) {
      const identity = canonicaliseProviderId(key)
      // Named custom cards come from the read view below, never from the raw (maybe disabled or shadowed) record.
      if (identity.startsWith('custom:') || isNativeCustomProviderKey(key, providersCfg[key], pluginIds)) continue
      const id = known.has(identity) ? identity : key
      if (!pluginIds.has(id) && !pluginAliases.has(key.trim().toLowerCase())) known.add(id)
    }
    const probed: { pid: string; probe: KeyProbe; configured: boolean; lookup: boolean }[] = []
    const pids = [...known].sort()
    const probes = await Promise.all(pids.map((pid) => this.probeKey(profileHome, pid, config, envValues, pooled, pool.value?.keys ?? {})))
    for (const [i, pid] of pids.entries()) {
      const probe = probes[i]!
      authoritative &&= probe.authoritative
      if (pid === 'openai' && !probe.hasKey && looksLikeCodexOauthToken(str(envValues[providerEnvVar('openai') ?? ''] ?? this.deps.env.OPENAI_API_KEY))) continue
      const configured = probe.hasKey || selfHostedEndpoint(pid, config)
      // Python: the card prefers the live catalog for every keyed provider (exactly like the picker), keeping the
      // static list as the cold/failed-probe fallback. TAL-981: an unkeyed card lists the Agent's curated ids, as the
      // picker does since TAL-799. Every lookup starts before any is awaited, so a cold cache costs one round trip.
      const lookup = !configured || probe.isOauth || pid === 'lmstudio' || pid === 'nous' || !BESPOKE_CATALOG_PROVIDERS.has(pid)
      probed.push({ pid, probe, configured, lookup })
    }
    const lives = await Promise.all(probed.map((p) => (p.lookup ? this.liveModelIds(profileHome, p.pid, { source }) : Promise.resolve([]))))
    const rows: Dict[] = []
    for (const [i, { pid, probe, configured }] of probed.entries()) {
      const live = lives[i]!
      let models: ModelEntry[] = pid === 'openrouter' ? FALLBACK_MODELS.map((m) => ({ id: m.id, label: m.label })) : [...(PROVIDER_MODELS[pid] ?? [])]
      let modelsTotal = models.length
      // Nous renders a featured subset with the full count.
      if (live.length) {
        models = pid === 'nous' ? live.slice(0, 25).map((id) => ({ id: `@nous:${id}`, label: `${formatOllamaLabel(id.includes('/') ? id.slice(id.indexOf('/') + 1) : id)} (via Nous)` })) : live.map((id) => ({ id, label: labelForModel(id, []) }))
        modelsTotal = live.length
      }
      const providerCfg = dict(providersCfg[pid] ?? providersCfg[Object.keys(providersCfg).find((k) => providerIdentity(k) === providerIdentity(pid)) ?? ''])
      // Python: `providers.<id>.models` from config.yaml reach the card (alias-aware), minus ids already published.
      if ('models' in providerCfg) {
        const seen = new Set(models.map((m) => unqualifiedModelId(m.id)))
        const added = configuredModelIds(providerCfg.models).filter((id) => !seen.has(unqualifiedModelId(id))).map((id) => ({ id, label: id }))
        models = [...models, ...added]
        if (pid !== 'nous') modelsTotal += added.length
      }
      const baseUrl = configuredBaseUrl(pid, config) || null
      rows.push({
        id: pid,
        display_name: displayName(pid),
        has_key: probe.hasKey,
        configured,
        configurable: !probe.isOauth && Boolean(providerEnvVar(pid)),
        is_oauth: probe.isOauth,
        is_plugin_provider: false,
        is_self_hosted: SELF_HOSTED_PROVIDER_IDS.has(pid),
        is_custom: false,
        key_source: probe.keySource,
        removable: probe.removable && !SELF_HOSTED_PROVIDER_IDS.has(pid),
        base_url: baseUrl,
        auth_error: probe.authError,
        env_var: providerEnvVar(pid),
        models,
        models_total: modelsTotal,
      })
    }
    // TAL-288: a plugin is selectable only once the Agent reports its setup ready; it never borrows a built-in's key.
    for (const plugin of plugins) {
      const ready = plugin.setup === 'ready'
      const live = ready ? await this.liveModelIds(profileHome, plugin.name, { source }) : []
      rows.push({
        id: plugin.name, display_name: plugin.display_name || plugin.name, has_key: ready, configured: ready,
        configurable: false, is_oauth: false, is_plugin_provider: true, is_self_hosted: false, is_custom: false, key_source: ready ? 'plugin' : 'none', removable: false,
        base_url: null, auth_error: plugin.setup === 'ready' ? (live.length ? null : PLUGIN_NO_MODELS) : PLUGIN_SETUP_ERRORS[plugin.setup], env_var: null,
        models: live.map((id) => ({ id, label: labelForModel(id, []) })), models_total: live.length,
        ...(plugin.install_hint ? { install_hint: plugin.install_hint } : {}),
        ...(plugin.device_login ? { device_login: true } : {}),
      })
    }
    for (const cp of customProviderEntries(config, pluginIds)) {
      const name = str(cp.name).trim()
      if (!name) continue
      const slug = customProviderSlug(name) || 'custom'
      const ids = [str(cp.model).trim(), ...configuredModelIds(cp.models)].filter((v, i, a) => v && a.indexOf(v) === i)
      // Python: an `api_key: ${VAR}` reference or `key_env` counts when the variable resolves; else a key added with
      // `hermes auth add` for this identity (TAL-603, TAL-1654).
      const credential = this.customCredential(cp, envValues, profileHome)
      const hasKey = Boolean(credential) || pooled.has(slug)
      // A curated list pins the card as it pins the picker group; otherwise a keyed native record lists the Agent's live
      // catalog for its mapping key, configured ids as the fallback (TAL-1654).
      if (hasKey && (!configuredModelIds(cp.models).length || cp.models_discovered === true)) {
        const live = await this.nativeCustomLiveIds(profileHome, cp, source)
        ids.unshift(...live.filter((id) => !ids.includes(id)))
      }
      const keySource = credential ? credential.source : hasKey ? 'credential_pool' : str(cp.api_key).trim() ? 'config_yaml' : 'none'
      rows.push({
        id: slug, display_name: str(cp.display_name).trim() || name, has_key: hasKey, configured: hasKey,
        configurable: false, is_oauth: false, is_plugin_provider: false, is_self_hosted: false, is_custom: true, key_source: keySource, removable: false,
        base_url: str(cp.base_url).trim() || null, auth_error: null, env_var: null, models: ids.map((id) => ({ id, label: labelForModel(id, []) })), models_total: ids.length,
      })
    }
    // Python `_provider_sort_key`: active first, then `custom:*`, then keyed providers, then the rest (alphabetical within).
    const rank = (p: Dict): number => (str(p.id) === active ? 0 : str(p.id).startsWith('custom:') ? 1 : p.has_key ? 2 : 3)
    rows.sort((a, b) => rank(a) - rank(b) || (str(a.id) < str(b.id) ? -1 : str(a.id) > str(b.id) ? 1 : 0))
    for (const row of rows) {
      row.models = stampModelEntries(row.models as ModelEntry[], str(row.id))
      // TAL-603: the server decides the Active badge, the key badge and the count; a featured list never outnumbers its total.
      row.is_active = str(row.id) === active
      row.key_source_kind = keySourceKind(row)
      row.models_total = Math.max(Number(row.models_total), (row.models as ModelEntry[]).length)
    }
    authoritative &&= source === this.sourceFingerprint(profileHome)
    const availability = this.availability(source, authoritative, Boolean(pool.value))
    const entry = { at: this.deps.now(), key: cacheKey, payload: { providers: rows, active_provider: active, availability }, pooled: pooledIds, pluginAliases }
    if (authoritative) this.providersCache.set(profileHome, entry)
    return entry
  }

  /** Python `get_available_models` (static catalog + live ids for keyed providers). */
  async models(profileHome: string, attempt = 0): Promise<ModelsCatalog> {
    const generation = this.modelGeneration(profileHome)
    // TAL-1715: a complete catalog answers until its sources change, an invalidate, or the TTL; an incomplete one (a failed lookup, an unknown pool) retries on every read.
    const current = this.lastModelsMeta.get(profileHome)?.generation === generation ? this.currentModels(profileHome, PROVIDERS_TTL_S) : undefined
    if (current?.availability?.authoritative) return structuredClone(current)
    const inputSource = this.sourceFingerprint(profileHome, false)
    const pool = await this.poolProviders(profileHome)
    if (generation !== this.modelGenerations.get(profileHome) || inputSource !== this.sourceFingerprint(profileHome, false)) {
      if (attempt === 0) return this.models(profileHome, 1)
      throw new Error('Provider configuration changed during catalog lookup. Try again.')
    }
    const source = this.sourceFingerprint(profileHome)
    const key = `${source}\0${generation}`
    const pending = this.modelReads.get(key)
    if (pending) return structuredClone(await pending)
    const read = this.buildModels(profileHome, pool, source, generation, attempt).finally(() => { this.modelReads.delete(key) })
    this.modelReads.set(key, read)
    return structuredClone(await read)
  }

  private async buildModels(profileHome: string, pool: CatalogLookup<SidecarResult<'usage.pool_providers'>>, source: string, generation: number, attempt: number): Promise<ModelsCatalog> {
    const { payload: providerState, pluginAliases } = await this.providerRows(profileHome, pool)
    const pluginNamed = (name: unknown): string | undefined => pluginAliases.get(str(name).trim().toLowerCase())
    const unconfirmed = new Set<string>()
    const config = await this.deps.config.read(profileHome)
    const envValues = loadEnvFile(join(profileHome, '.env'))
    const model = modelSection(config)
    const resolved = await this.deps.config.readResolved(profileHome)
    const defaultModel = effectiveDefaultModel(resolved, this.deps.env)
    const cfgBaseUrl = str(model.base_url).trim()
    const localLookup = await this.localModels(profileHome)
    const local = localLookup.value?.models.length ? localLookup.value : null
    const pluginIds = new Set(providerState.providers.filter((row) => row.is_plugin_provider === true).map((row) => str(row.id)))
    const configured = activeProviderFromConfig(resolved, pluginIds, pluginAliases)
    // A `custom` main model at the running local server's endpoint is that server: its Local group owns the selection.
    const atLocalServer = configured === 'custom' && Boolean(cfgBaseUrl) && cfgBaseUrl.replace(/\/+$/, '') === str(local?.current_endpoint).replace(/\/+$/, '')
    const active = local && atLocalServer ? local.provider_id : configured
    const detected = new Set<string>()
    const configuredIds = new Map<string, string[]>()
    const append = (pid: string, id: unknown): void => {
      const m = str(id).trim()
      if (!m) return
      const list = configuredIds.get(pid) ?? []
      if (!list.includes(m)) list.push(m)
      configuredIds.set(pid, list)
    }
    if (active) detected.add(active)
    if (local) detected.add(local.provider_id)
    const providersCfg = dict(config.providers)
    const rawKeyFor = new Map<string, string>()
    for (const [key, value] of Object.entries(providersCfg)) {
      const canonical = pluginNamed(key) ?? canonicaliseProviderId(key)
      // Named custom groups come from the read view below.
      if (!canonical || canonical.startsWith('custom:') || isNativeCustomProviderKey(key, value, pluginIds)) continue
      if (!rawKeyFor.has(canonical)) rawKeyFor.set(canonical, key)
      if (!isDict(value)) continue
      let signal = ['api_key', 'key_env', 'base_url'].some((k) => str(value[k]).trim())
      for (const id of configuredModelIds(value.models)) { append(canonical, id); signal = true }
      if (signal) detected.add(canonical)
    }
    for (const pid of new Set([...Object.keys(PROVIDER_MODELS), ...Object.keys(PROVIDER_DISPLAY)])) {
      const canonical = canonicaliseProviderId(pid)
      if (canonical && this.providerHasKey(canonical, config, envValues, profileHome)) detected.add(canonical)
    }
    // Python: OAuth providers the Agent reports as logged in join the picker with their live catalog (#1567, #2545); so do
    // ready plugin providers (TAL-288), under their own name, and providers keyed only through the credential pool (TAL-638).
    const signedIn = new Set<string>()
    const pluginNames = new Map<string, string>()
    for (const row of providerState.providers) {
      if (row.has_key !== true || (row.is_oauth !== true && row.is_plugin_provider !== true && row.key_source !== 'credential_pool' && row.key_source !== 'env')) continue
      signedIn.add(str(row.id))
      if (row.is_plugin_provider === true) pluginNames.set(str(row.id), str(row.display_name) || str(row.id))
    }
    for (const pid of signedIn) detected.add(pid)
    const fallbackCfg = (Array.isArray(config.fallback_providers) ? config.fallback_providers.filter(isDict) : []).map((entry): Dict => ({ ...entry, provider: pluginNamed(entry.provider) ?? entry.provider }))
    for (const entry of fallbackCfg) {
      const p = resolveProviderAlias(entry.provider)
      if (p) { detected.add(p); append(p, entry.model) }
    }
    const namedCustom = new Map<string, { name: string; models: ModelEntry[] }>()
    const customModels: ModelEntry[] = []
    const customEntries = customProviderEntries(config, pluginIds)
    const keyedCustom = new Set(providerState.providers.filter((row) => row.is_custom === true && row.has_key === true).map((row) => str(row.id)))
    for (const entry of customEntries) {
      const name = str(entry.name).trim()
      const slug = customProviderSlug(name) || 'custom'
      if (slug !== 'custom' && !namedCustom.has(slug)) namedCustom.set(slug, { name: str(entry.display_name).trim() || name, models: [] })
      detected.add(slug)
      let ids = [str(entry.model).trim(), ...configuredModelIds(entry.models)].filter((v, i, a) => v && a.indexOf(v) === i)
      // A curated list pins the group; otherwise a keyed native record lists its live catalog, configured ids as the fallback.
      if ((!configuredModelIds(entry.models).length || entry.models_discovered === true) && keyedCustom.has(slug)) {
        const live = await this.nativeCustomLiveIds(profileHome, entry, source)
        ids = [...live, ...ids.filter((id) => !live.includes(id))]
      }
      for (const id of ids) {
        const row = { id, label: labelForModel(id, []) }
        if (slug === 'custom') customModels.push(row)
        else namedCustom.get(slug)!.models.push(row)
        append(slug, id)
      }
    }
    if (cfgBaseUrl) {
      const named = customEntries.map((e) => customProviderSlug(e.name)).find((slug, i) => namedCustom.has(slug) && str(customEntries[i]!.base_url).trim().replace(/\/+$/, '') === cfgBaseUrl.replace(/\/+$/, ''))
      detected.add(named ?? active ?? 'custom')
    }
    // TAL-911: Agent pickers drop `model_catalog.excluded_providers` under any of their aliases, the active provider included.
    const excludedCfg = dict(config.model_catalog).excluded_providers
    const excluded = new Set(Array.isArray(excludedCfg) ? excludedCfg.map(providerIdentity).filter(Boolean) : [])
    const isExcluded = (pid: unknown): boolean => excluded.has(providerIdentity(pid))
    const pickerDefault = isExcluded(active) || isExcluded(parseProviderQualifiedModel(defaultModel)?.[1]) ? '' : defaultModel
    const groups: ModelGroup[] = []
    for (const pid of [...detected].map((p) => (p.startsWith('custom') || pluginNames.has(p) ? p : canonicaliseProviderId(p) || p)).filter((v, i, a) => v && a.indexOf(v) === i).sort()) {
      if (isExcluded(pid)) continue
      if (pid.startsWith('custom:')) {
        const g = namedCustom.get(pid)
        const models = [...(g?.models ?? [])]
        if (models.length || pid === active) groups.push({ provider: g?.name ?? pid.replace('custom:', ''), provider_id: pid, models: applyProviderPrefix(models, pid, active) })
        continue
      }
      if (pid === local?.provider_id) {
        // A GGUF's id is its file name, quant tag included (`Q4_K_M`); prettifying would mangle it.
        groups.push({ provider: 'Local', provider_id: pid, models: applyProviderPrefix(local.models.map((id) => ({ id, label: id })), pid, active) })
        continue
      }
      if (pid === 'custom') {
        const models = [...customModels]
        for (const id of configuredIds.get(pid) ?? []) if (!models.some((m) => m.id === id)) models.push({ id, label: labelForModel(id, []) })
        if (models.length || cfgBaseUrl || pid === active) groups.push({ provider: PROVIDER_DISPLAY.custom ?? 'Custom', provider_id: pid, models: applyProviderPrefix(models, pid, active) })
        continue
      }
      const providerCfg = dict(providersCfg[rawKeyFor.get(pid) ?? pid])
      let raw: ModelEntry[] = []
      let allowFallback = false
      if ('models' in providerCfg && providerCfg.models_discovered !== true) raw = configuredModelOptions(providerCfg.models)
      if (!raw.length) {
        // TAL-799: a provider without credentials lists the Agent's curated catalog too; the static tables only cover a missing sidecar.
        const keyed = this.providerHasKey(pid, config, envValues, profileHome) || selfHostedEndpoint(pid, config) || signedIn.has(pid)
        const live = await this.liveModelIds(profileHome, pid, { source })
        const failed = this.liveLookupFailed(profileHome, pid, source)
        // TAL-542: a failed lookup, or a curated list no account confirmed, leaves this group unconfirmed, so the stale-model repair never trusts it.
        allowFallback = failed || !keyed
        if (allowFallback) unconfirmed.add(pid)
        if (live.length) raw = live.map((id) => ({ id, label: pid === 'nous' ? `${formatOllamaLabel(id.includes('/') ? id.slice(id.indexOf('/') + 1) : id)} (via Nous)` : labelForModel(id, []) }))
        // Python (#1567): an authenticated Nous account with an empty live catalog shows no group; only a failed lookup falls back to the curated list.
        else if (keyed && pid === 'nous' && !failed) continue
      }
      if (!raw.length && allowFallback) raw = pid === 'openrouter' ? FALLBACK_MODELS.map((m) => ({ id: m.id, label: m.label })) : [...(PROVIDER_MODELS[pid] ?? [])]
      for (const id of configuredIds.get(pid) ?? []) if (!raw.some((m) => m.id === id)) raw.push({ id, label: labelForModel(id, groups) })
      if (raw.length) groups.push({ provider: pluginNames.get(pid) ?? displayName(pid), provider_id: pid, models: applyProviderPrefix(raw, pid, active) })
    }
    if (pickerDefault) {
      const all = new Set(groups.flatMap((g) => g.models.map((m) => m.id)))
      if (!all.has(defaultModel) && !all.has(`@${active ?? ''}:${defaultModel}`)) {
        const label = labelForModel(defaultModel, groups)
        const target = groups.find((g) => g.provider_id === active)
        if (target) target.models.unshift({ id: defaultModel, label })
        else if (groups.length) groups.push({ provider: 'Default', provider_id: active ?? 'default', models: [{ id: defaultModel, label }] })
      }
    }
    for (const g of groups) if (g.provider_id === 'nous') {
      await this.liveModelIds(profileHome, g.provider_id, { source })
      this.applyPlanAllowance(profileHome, g, source)
    }
    deduplicateModelIds(groups)
    const kept = groups.filter((g) => g.models.length || g.provider_id.startsWith('custom:'))
    const withKeys = new Set<string>()
    for (const [k, v] of Object.entries(providersCfg)) if (isDict(v) && (v.api_key || v.key_env || v.base_url)) { const c = canonicaliseProviderId(k); if (c) withKeys.add(c) }
    const rank = (g: ModelGroup): number => (g.provider_id === active ? 0 : g.provider_id.startsWith('custom:') ? 1 : withKeys.has(g.provider_id) ? 2 : 3)
    kept.sort((a, b) => rank(a) - rank(b) || (a.provider_id < b.provider_id ? -1 : a.provider_id > b.provider_id ? 1 : 0))
    const aliases: Record<string, string> = {}
    const rawAliases = model.aliases
    if (isDict(rawAliases)) for (const [k, v] of Object.entries(rawAliases)) if (k && v) aliases[k.trim()] = str(v).trim()
    const [defaultBare, defaultProvider] = parseProviderQualifiedModel(defaultModel) ?? [defaultModel, active]
    if (source !== this.sourceFingerprint(profileHome)) {
      if (attempt === 0) return this.models(profileHome, 1)
      throw new Error('Provider configuration changed during catalog lookup. Try again.')
    }
    if (!providerState.availability.authoritative || !localLookup.authoritative) for (const g of kept) unconfirmed.add(g.provider_id)
    const previous = this.currentModels(profileHome)
    const availability = this.availability(source, providerState.availability.authoritative && localLookup.authoritative && !unconfirmed.size && source === this.sourceFingerprint(profileHome), previous?.availability?.status === 'available' || previous?.availability?.status === 'stale')
    for (const g of kept) g.availability = this.availability(source, !unconfirmed.has(g.provider_id) && providerState.availability.authoritative, Boolean(previous?.groups.some((old) => old.provider_id === g.provider_id && old.availability?.status !== 'unavailable')))
    const defaults = { availability, active_provider: active, default_model: defaultModel, default_provider_id: defaultProvider, default_bare_id: defaultBare }
    const configuredPairs = configuredModels(active, defaultModel, fallbackCfg)
    const roles = configuredRoles(configuredPairs)
    if (!kept.length && pickerDefault) {
      const providerId = active ?? 'default'
      return this.remember(profileHome, { source, generation, unconfirmed, attempt }, { ...defaults, groups: [{ provider: 'Default', provider_id: providerId, models: stampConfiguredRoles(stampModelEntries([{ id: defaultModel, label: labelForModel(defaultModel, []) }], providerId), roles) }], aliases: {}, configured_model_badges: {} })
    }
    const stamped = kept.map((g) => ({ ...g, models: stampConfiguredRoles(stampModelEntries(g.models, g.provider_id), roles) }))
    for (const g of stamped) if (g.plan_usage) {
      const featured = new Set(g.plan_usage.featured_model_ids)
      g.sections = (['recommended', 'other'] as const).map((kind) => ({ kind,
        model_ids: g.models.filter((m) => featured.has(m.bare_id ?? m.id) === (kind === 'recommended')).map((m) => m.id),
      })).filter((section) => section.model_ids.length)
    }
    return this.remember(profileHome, { source, generation, unconfirmed, attempt }, { ...defaults, groups: stamped, aliases, configured_model_badges: this.badges(kept, configuredPairs) })
  }

  private applyPlanAllowance(profileHome: string, group: ModelGroup, source = this.sourceFingerprint(profileHome)): void {
    const hit = this.liveIds.get(`${profileHome}\0${group.provider_id}`)
    const snapshot = hit?.source === source ? hit.snapshot : undefined
    if (!snapshot || snapshot.metadata_status === 'unsupported') return
    const plan = snapshot.plan_usage
    group.plan_usage = plan ?? null
    const stale = this.liveLookupFailed(profileHome, group.provider_id, source) || this.deps.now() - hit!.at > ACCOUNT_USAGE_CACHE_TTL_S
      || ['pending', 'stale', 'error'].includes(snapshot.metadata_status ?? '') || snapshot.allowance_pending === true
      || plan?.gauges.some((g) => g.resets_at_ms !== null && g.resets_at_ms <= this.deps.now() * 1000) === true
    group.plan_stale = stale
    if (!stale && snapshot.plan_usage === null && !Object.keys(snapshot.usage_levels ?? {}).length && !snapshot.unavailable_model_ids?.length) return
    const windowModels = snapshot.usage_window_model_ids && new Set(snapshot.usage_window_model_ids)
    for (const entry of group.models) {
      const id = parseProviderQualifiedModel(entry.id)?.[0] ?? entry.id
      const level = snapshot.usage_levels?.[id] ?? (plan?.top_tier_model_ids.includes(id) ? 'top_tier' : null)
      const unavailable = snapshot.unavailable_model_ids?.includes(id)
      const eligible = windowModels ? windowModels.has(id) && level !== 'free' && !unavailable : level !== null
      const gauges = plan?.gauges.filter((g) => windowModels ? eligible && g.scope === 'all' : g.scope === 'all' || g.scope === 'top_tier' && level === 'top_tier') ?? []
      const expired = gauges.some((g) => g.resets_at_ms !== null && g.resets_at_ms <= this.deps.now() * 1000)
      const exhausted = gauges.filter((g) => g.left_fraction <= 0)
      const reset = exhausted.length && exhausted.every((g) => g.resets_at_ms !== null) ? Math.max(...exhausted.map((g) => g.resets_at_ms!)) : null
      let state: ModelAllowance['state'] = 'unknown'
      if (!stale && !expired) {
        if (level === 'free') state = 'free'
        else if (unavailable || eligible && plan?.paused_reason) state = 'blocked'
        else if (plan && eligible && gauges.some((g) => g.scope === 'all')) state = exhausted.length
          ? plan.credits_pay === true ? 'credits' : plan.credits_pay === false ? 'blocked' : 'unknown'
          : 'included'
      }
      // A subscription-billed row keeps its native level for the state above, but "Free" would read as free of charge.
      entry.allowance = { state, usage_level: plan?.subscription_model_ids.includes(id) ? null : level, resets_at_ms: stale || expired ? null : reset }
      const comparison = state === 'included' && windowModels ? snapshot.usage_comparison : undefined
      const multiplier = comparison?.multipliers[id]
      if (comparison && typeof multiplier === 'number') entry.allowance.cost_comparison = { multiplier, basis: comparison.basis }
    }
    if (plan) {
      const rank = new Map(plan.featured_model_ids.map((id, i) => [id, i]))
      group.models.sort((a, b) => (rank.get(parseProviderQualifiedModel(a.id)?.[0] ?? a.id) ?? Infinity) - (rank.get(parseProviderQualifiedModel(b.id)?.[0] ?? b.id) ?? Infinity))
    }
  }

  private readonly pickerLimitsCache = new Map<string, { source: string; at?: number; limits: SidecarResult<'usage.limits'>['limits']; read?: Promise<void> }>()

  /** Bounded, shared pool-limit reads; a warm picker serves its snapshot during refresh. */
  private async pickerLimits(profileHome: string, providers: SidecarParams<'usage.limits'>['providers']): Promise<SidecarResult<'usage.limits'>['limits']> {
    const fingerprint = this.sourceFingerprint(profileHome)
    const source = JSON.stringify([fingerprint, providers])
    let cached = this.pickerLimitsCache.get(profileHome)
    if (cached?.source !== source) {
      cached = { source, limits: {} }
      this.pickerLimitsCache.set(profileHome, cached)
    }
    const entry = cached
    if ((entry.at === undefined || this.deps.now() - entry.at >= ACCOUNT_USAGE_CACHE_TTL_S) && !entry.read) {
      entry.read = (async () => {
        try {
          const sidecar = this.deps.sidecar()
          entry.limits = sidecar ? (await sidecar.call('usage.limits', { profile_home: profileHome, providers }, { timeoutMs: 3_000 })).limits : {}
        } catch (error) {
          entry.limits = {}
          this.deps.log(`[catalog] pool limits failed: ${str((error as Error).message)}`)
        }
        entry.at = this.deps.now()
      })().finally(() => { delete entry.read })
    }
    if (entry.at === undefined) await entry.read
    return fingerprint === this.sourceFingerprint(profileHome) && this.pickerLimitsCache.get(profileHome) === entry ? entry.limits : {}
  }

  /** TAL-807: the picker adds pool limits and quota levels without storing them in the model catalog. */
  async pickerModels(profileHome: string, profile: string): Promise<ModelsCatalog> {
    const catalog = await this.models(profileHome)
    const entries = (g: ModelGroup): ModelEntry[] => g.models
    const providers = catalog.groups.map((g) => ({ slug: g.provider_id, models: entries(g).map((e) => e.bare_id ?? e.id) }))
    const limits = await this.pickerLimits(profileHome, providers)
    const active = (resetsAt: string): boolean => Date.parse(resetsAt) / 1000 > this.deps.now()
    for (const g of catalog.groups) {
      const limit = limits[g.provider_id]
      if (limit?.scope === 'account' && active(limit.resets_at)) g.limit = limit
      if (limit?.scope === 'models') {
        // The sidecar answers by bare id; the picker names entries by id.
        const cooled: Record<string, string> = {}
        for (const e of entries(g)) {
          const resetsAt = limit.models[e.bare_id ?? e.id]
          if (resetsAt && active(resetsAt)) { e.limit = { scope: 'model', resets_at: resetsAt }; cooled[e.id] = resetsAt }
        }
        if (Object.keys(cooled).length) g.limit = { scope: 'models', models: cooled }
      }
    }
    const thresholds = (await this.deps.quotaThresholds?.(profile)) ?? QUOTA_THRESHOLD_DEFAULTS
    // An account limit already says the login is out; the quota level would only repeat it.
    const levels = await Promise.all(catalog.groups.map((g) => (g.limit?.scope === 'account' ? Promise.resolve(null) : this.pickerQuotaLevel(profileHome, g.provider_id, thresholds))))
    catalog.groups.forEach((g, i) => { const level = levels[i]; if (level) g.quota_level = level })
    await this.stampModelPreferences(catalog, profile)
    for (const g of catalog.groups) g.icon = providerIcon(g.provider_id, g.provider)
    return catalog
  }

  private async stampModelPreferences(catalog: ModelsCatalog, profile: string): Promise<void> {
    // TAL-1857: a favorite whose model left the catalog stays in `favorites` and marks no row.
    catalog.favorites = (await this.deps.modelFavorites?.(profile)) ?? null
    catalog.hidden_models = (await this.deps.hiddenModels?.(profile)) ?? []
    const hidden = new Set(catalog.hidden_models.map((entry) => `${entry.provider_id}\0${entry.model}`))
    const rank = new Map((catalog.favorites ?? []).map((f, i) => [`${f.provider_id}\0${f.model}`, i]))
    const starred: [number, string][] = []
    for (const g of catalog.groups) {
      for (const e of g.models) {
        const at = rank.get(`${str(e.provider_id).toLowerCase()}\0${e.bare_id ?? e.id}`)
        e.preferences_editable = Boolean(e.provider_id && e.bare_id)
        e.favorite = at !== undefined
        e.hidden = hidden.has(`${str(e.provider_id).toLowerCase()}\0${e.bare_id ?? e.id}`)
        if (at !== undefined) starred.push([at, e.id])
      }
    }
    // TAL-1858: the starred rows' ids in starred order; a stable sort keeps catalog order between rows of one favorite.
    catalog.favorite_option_ids = starred.sort((a, b) => a[0] - b[0]).map(([, id]) => id)
    const options = new Map(catalog.groups.flatMap((group) => group.models).map((entry) => [`${entry.provider_id}\0${entry.bare_id ?? entry.id}`, entry]))
    catalog.favorite_models = (catalog.favorites ?? []).map((favorite) => options.get(`${favorite.provider_id}\0${favorite.model}`) ?? {
      id: `@${favorite.provider_id}:${favorite.model}`, label: favorite.model, provider_id: favorite.provider_id,
      bare_id: favorite.model, favorite: true, hidden: hidden.has(`${favorite.provider_id}\0${favorite.model}`), preferences_editable: true,
    })
  }

  async settingsModelPicker(profileHome: string, profile: string, query: SettingsModelPickerQuery): Promise<SettingsModelPicker> {
    const catalog = await this.pickerModels(profileHome, profile)
    if (query.live === 'true') {
      const live = ModelsLiveSchema.safeParse(await this.liveModels(profileHome, '').catch(() => null))
      if (live.success && live.data.models.length && live.data.availability?.authoritative !== false && !['fallback', 'static'].includes(live.data.source ?? '')) {
        const group = catalog.groups.find((entry) => entry.provider_id === live.data.provider)
        if (group) {
          const previousModels = new Map(group.models.map((entry) => [entry.bare_id ?? entry.id, entry]))
          group.models = live.data.models.map((entry) => {
            const previous = previousModels.get(entry.bare_id ?? entry.id)
            const model: ModelEntry = { ...previous, id: previous?.id ?? entry.id, label: entry.label ?? entry.id }
            if (entry.provider_id !== undefined) model.provider_id = entry.provider_id
            if (entry.bare_id !== undefined) model.bare_id = entry.bare_id
            if (entry.supported_speed_tiers !== undefined) model.supported_speed_tiers = entry.supported_speed_tiers
            if (entry.supports_fast_tier !== undefined) model.supports_fast_tier = entry.supports_fast_tier
            if (entry.allowance !== undefined) model.allowance = entry.allowance
            if (entry.limit !== undefined) model.limit = entry.limit
            return model
          })
          // New live rows follow the complete catalog's prefix/collision rules; matched rows retain their option IDs.
          group.models = applyProviderPrefix(group.models, group.provider_id, catalog.active_provider)
          deduplicateModelIds(catalog.groups)
          catalog.default_option_id = catalogOptionId(catalog, catalog.default_bare_id ?? catalog.default_model, catalog.default_provider_id ?? catalog.active_provider)
          await this.stampModelPreferences(catalog, profile)
        }
      }
    }
    const providers = catalog.groups.map((group) => ({ id: group.provider_id, label: group.provider }))
    const needle = (query.q ?? '').trim().toLocaleLowerCase()
    const matches = (entry: ModelEntry, providerLabel: string): boolean =>
      (!query.provider || entry.provider_id === query.provider)
      && (query.show_hidden === 'true' || !entry.hidden)
      && (query.favorites !== 'true' || Boolean(entry.favorite))
      && modelMatches(entry, providerLabel, needle)
    const groups = catalog.groups.flatMap((group) => {
      if (query.provider && group.provider_id !== query.provider) return []
      const models = group.models.filter((entry) => matches(entry, group.provider))
      return models.length ? [{ ...group, models, model_count: models.length }] : []
    })
    const visible_favorite_models = (catalog.favorite_models ?? []).filter((entry) => matches(entry, providers.find((provider) => provider.id === entry.provider_id)?.label ?? entry.provider_id ?? ''))
    return SettingsModelPickerSchema.parse({ ...catalog, groups, providers, visible_favorite_models, profile, preferences_supported: true, hidden_models: catalog.hidden_models ?? [], total_count: groups.reduce((count, group) => count + group.models.length, 0) })
  }

  /** TAL-807: account-usage reads the picker started, by `accountUsageCache` key. */
  private readonly pickerUsageReads = new Map<string, Promise<void>>()

  /**
   * TAL-807: the TAL-411 `remaining` level of the tightest account-scope window in the provider's cached account-usage
   * read; a model-family window (Opus or Sonnet weekly) never counts. A read past the cache TTL starts a new one, which
   * the picker waits for only when it has no read at all, and then for at most `PICKER_USAGE_WAIT_MS`; one past
   * `PICKER_USAGE_MAX_AGE_S` shows nothing.
   */
  private async pickerQuotaLevel(profileHome: string, pid: string, t: QuotaThresholds): Promise<QuotaLevel | null> {
    if (!ACCOUNT_USAGE_PROVIDERS.has(pid)) return null
    const key = `${profileHome}\0${pid}\0`
    let cached = this.accountUsageCache.get(key)
    if (cached?.source !== this.sourceFingerprint(profileHome)) cached = undefined
    if (!cached || this.deps.now() - cached.at > ACCOUNT_USAGE_CACHE_TTL_S) {
      let read = this.pickerUsageReads.get(key)
      if (!read) {
        read = this.quota(profileHome, pid).then(() => undefined, () => undefined).finally(() => this.pickerUsageReads.delete(key))
        this.pickerUsageReads.set(key, read)
      }
      if (!cached) {
        let timer: NodeJS.Timeout | undefined
        await Promise.race([read, new Promise<void>((resolve) => { timer = setTimeout(resolve, PICKER_USAGE_WAIT_MS) })])
        clearTimeout(timer)
        cached = this.accountUsageCache.get(key)
      }
    }
    const limits = cached?.limits
    if (cached?.source !== this.sourceFingerprint(profileHome) || !limits?.available || this.deps.now() - cached.at > PICKER_USAGE_MAX_AGE_S) return null
    const raw = (Array.isArray(limits.windows) ? limits.windows : []).filter((w) => isDict(w) && w.scope !== 'model')
    const tightest = normalizeQuotaWindows(raw, this.deps.now()).windows
      .reduce<QuotaWindow | undefined>((a, w) => (w.remaining_percent !== null && w.remaining_percent < (a?.remaining_percent ?? Infinity) ? w : a), undefined)
    return tightest ? quotaLevel(tightest, limits.stale ? 'stale' : 'available', 'remaining', t) : null
  }

  /** Stamps the default's entry id and keeps the catalog for `modelOptionFor`. */
  private async remember(profileHome: string, meta: { source: string; generation: number; unconfirmed: ReadonlySet<string>; attempt: number }, catalog: ModelsCatalog): Promise<ModelsCatalog> {
    if (catalog.availability) for (const group of catalog.groups) group.availability ??= catalog.availability
    await this.stampSpeedTiers(profileHome, catalog.groups.flatMap((g) => g.models))
    if (meta.generation !== this.modelGenerations.get(profileHome) || meta.source !== this.sourceFingerprint(profileHome)) {
      if (meta.attempt === 0) return this.models(profileHome, 1)
      throw new Error('Provider configuration changed during catalog lookup. Try again.')
    }
    catalog.default_option_id = catalogOptionId(catalog, catalog.default_bare_id ?? null, catalog.default_provider_id ?? null)
    this.lastModels.set(profileHome, catalog)
    this.lastModelsMeta.set(profileHome, { source: meta.source, generation: meta.generation, unconfirmed: meta.unconfirmed, at: this.deps.now() })
    return catalog // `models` hands each caller its own copy.
  }

  /** Python `_configured_model_badges_from_static_catalog`: which picker rows are the main/fallback selections. */
  private badges(groups: ModelGroup[], configured: ConfiguredModel[]): ModelsCatalog['configured_model_badges'] {
    const entries = configured.map(({ provider, model, role }) => ({ provider, model, role: role.kind, label: role.kind === 'main' ? 'Main' : `Fallback ${String(role.position)}` }))
    const providerOf = new Map<string, string>()
    for (const g of groups) for (const m of g.models) providerOf.set(m.id, g.provider_id)
    const badges: ModelsCatalog['configured_model_badges'] = {}
    for (const e of entries) {
      const candidates = [e.model, `${e.provider}/${e.model}`, `@${e.provider}:${e.model}`]
      const payload = { role: e.role, label: e.label, provider: e.provider }
      for (const c of candidates) {
        const p = providerOf.get(c)
        if (p && p !== e.provider) continue
        badges[c] = payload
      }
    }
    return badges
  }

  /** Python `_handle_live_models`. */
  async liveModels(profileHome: string, providerRaw: string, attempt = 0): Promise<Dict> {
    const fingerprint = this.sourceFingerprint(profileHome)
    const config = await this.deps.config.read(profileHome)
    let provider = providerRaw.trim().toLowerCase() || str(modelSection(config).provider).trim().toLowerCase()
    if (!provider) return { error: 'no_provider', models: [] }
    provider = resolveProviderAlias(provider)
    let ids = await this.liveModelIds(profileHome, provider)
    if (fingerprint !== this.sourceFingerprint(profileHome)) return attempt === 0 ? this.liveModels(profileHome, providerRaw, 1) : { availability: this.availability(this.sourceFingerprint(profileHome), false, false), provider, source: 'unavailable', models: [], count: 0 }
    let source = this.liveLookupFailed(profileHome, provider, fingerprint) ? 'fallback' : 'live'
    if (!ids.length) {
      const fromConfig: string[] = []
      if (provider === 'custom' || provider.startsWith('custom:')) {
        for (const cp of customProviderEntries(config)) {
          const slug = customProviderSlug(cp.name)
          if ((provider.startsWith('custom:') && slug === provider) || (provider === 'custom' && !slug)) fromConfig.push(...[str(cp.model).trim(), ...configuredModelIds(cp.models)].filter(Boolean))
        }
      }
      if (fromConfig.length) { ids = [...new Set(fromConfig)]; source = 'config' }
      else if (source === 'fallback') { ids = (PROVIDER_MODELS[provider] ?? []).map((m) => m.id); source = 'static' }
    }
    const models = stampModelEntries(ids.filter(Boolean).map((id) => ({ id, label: labelForModel(id, []) })), provider)
    await this.stampSpeedTiers(profileHome, models)
    if (fingerprint !== this.sourceFingerprint(profileHome)) return attempt === 0 ? this.liveModels(profileHome, providerRaw, 1) : { availability: this.availability(this.sourceFingerprint(profileHome), false, false), provider, source: 'unavailable', models: [], count: 0 }
    return { availability: this.availability(fingerprint, source === 'live' || source === 'config', source === 'fallback' && models.length > 0), provider, source, models, count: models.length }
  }

  private async stampSpeedTiers(profileHome: string, entries: ModelEntry[]): Promise<void> {
    if (!entries.length) return
    const config = await this.deps.config.read(profileHome)
    // An unavailable Agent offers no paid tier; writes still require a successful lookup.
    const tiers = await this.deps.config.speedTiers(profileHome, config, entries.map((e) => ({ model: e.bare_id ?? e.id, provider: e.provider_id ?? '' }))).catch(() => [])
    entries.forEach((entry, i) => {
      entry.supported_speed_tiers = tiers[i] ?? []
      entry.supports_fast_tier = entry.supported_speed_tiers.some((t) => t.service_tier === 'priority')
    })
  }

  /**
   * Python `_resolve_model_context_length` inputs: the keyless fallback URL and any configured window for this
   * model under this profile (`model.context_length`, `providers.<p>.models[].context_length`, custom providers).
   */
  async contextLengthInputs(profileHome: string, model: string, provider: string | null): Promise<{ base_url?: string; config_context_length?: number | null }> {
    // An unreadable config is an error (the caller answers with no context length), never "no custom endpoint".
    const config = await this.deps.config.read(profileHome)
    const section = modelSection(config)
    const pid = canonicaliseProviderId(provider ?? section.provider) || null
    // A custom identity keeps its slug as written (`custom:my_box`); canonicalising would fold it into another one.
    const rawProvider = str(provider ?? section.provider).trim().toLowerCase()
    const customId = rawProvider.startsWith('custom:') ? rawProvider : null
    const bare = unqualifiedModelId(model)
    const positive = (v: unknown): number | null => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n > 0 ? n : null }
    const fromModels = (models: unknown): number | null => {
      if (isDict(models)) { for (const key of [model, bare]) { const e = models[key]; const n = positive(isDict(e) ? e.context_length : e); if (n !== null) return n } }
      if (Array.isArray(models)) for (const e of models) if (isDict(e) && [model, bare].includes(str(e.id || e.model || e.name).trim())) { const n = positive(e.context_length); if (n !== null) return n }
      return null
    }
    let baseUrl = ''
    let configContextLength: number | null = null
    const sectionModel = str(section.default || (typeof config.model === 'string' ? config.model : '')).trim()
    if (sectionModel && [model, bare].includes(unqualifiedModelId(sectionModel))) configContextLength = positive(section.context_length)
    if (!pid || canonicaliseProviderId(section.provider) === pid) baseUrl = str(section.base_url).trim()
    if (customId) {
      // The selected owner alone, even when the catalog view is suppressed; a refused identity contributes nothing (TAL-1654).
      const owner = customProviderOwner(config, customId).entry
      if (owner) {
        if (!baseUrl) baseUrl = str(owner.base_url).trim()
        configContextLength ??= fromModels(owner.models) ?? positive(owner.context_length)
      }
    } else if (pid) {
      const providersCfg = dict(config.providers)
      const key = Object.keys(providersCfg).find((k) => canonicaliseProviderId(k) === pid)
      const providerCfg = key ? dict(providersCfg[key]) : {}
      if (!baseUrl) baseUrl = str(providerCfg.base_url).trim()
      configContextLength ??= fromModels(providerCfg.models)
    }
    if (!customId) for (const cp of customProviderEntries(config)) {
      const name = str(cp.name).trim().toLowerCase()
      if (!name || !(pid === name || pid === `custom:${name}` || pid === customProviderSlug(name) || (Boolean(baseUrl) && !isNativeCustomEntry(cp) && str(cp.base_url).trim().replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '')))) continue
      if (!baseUrl) baseUrl = str(cp.base_url).trim()
      configContextLength ??= fromModels(cp.models)
    }
    return { ...(baseUrl ? { base_url: baseUrl } : {}), config_context_length: configContextLength }
  }

  private apiKeyFor(pid: string, profileHome: string, config: Config): string | null {
    const envValues = loadEnvFile(join(profileHome, '.env'))
    if (pid.startsWith('custom:')) {
      // Only the identity's own record answers, so a key never reaches another owner's endpoint (TAL-1654).
      const owner = customProviderOwner(config, pid).entry
      const value = owner ? this.customCredential(owner, envValues, profileHome)?.value ?? null : null
      return value && !value.startsWith('op://') ? value : null
    }
    // A reference owns its slot; only the Agent can resolve it before lower-priority keys.
    const key = this.providerApiKey(pid, config, envValues, profileHome)?.value ?? null
    return key?.startsWith('op://') ? null : key
  }

  /** A raw key or the names the Agent resolves inside the profile's secret scope. */
  private usageKey(pid: string, apiKey: string | null): Pick<SidecarParams<'usage.pool'>, 'api_key' | 'env_vars'> {
    const envVar = providerEnvVar(pid)
    return apiKey ? { api_key: apiKey } : { env_vars: envVar ? [envVar, ...(PROVIDER_ENV_VAR_ALIASES[pid] ?? [])] : [] }
  }

  /** Account-usage snapshots by profile home, provider, and pool account. */
  private readonly accountUsageCache = new Map<string, { at: number; limits: Dict | null; source: string; sequence: number }>()
  private quotaReadSequence = 0

  /**
   * Python `get_provider_quota`. `credential` scopes the read to one credential-pool account (TAL-548): a benched account
   * answers with its local pool state, and every other read uses that account's key.
   */
  async quota(profileHome: string, providerRaw: string | null, opts: { refresh?: boolean; at?: number; credential?: PoolEntry | null; sequence?: number } = {}): Promise<Dict> {
    const sequence = opts.sequence ?? ++this.quotaReadSequence
    const at = opts.at ?? this.deps.now()
    const computed_at = isoAt(at)
    const config = await this.deps.config.read(profileHome)
    const plugins = providerRaw === null ? (await this.pluginProviders(profileHome)).value : null
    const provider = (providerRaw ?? activeProviderFromConfig(config, new Set(plugins?.map((p) => p.name)), pluginAliasTargets(config, plugins ?? [])) ?? '').trim().toLowerCase()
    if (!provider) return { computed_at, ok: false, provider: null, display_name: null, supported: false, status: 'unavailable', quota: null, message: 'No active provider is configured.' }
    // A custom identity is named by its own record's label, as on its card (TAL-1654).
    const owner = provider.startsWith('custom:') ? customProviderOwner(config, provider).entry : null
    const name = owner ? str(owner.display_name).trim() || str(owner.name).trim() || displayName(provider) : displayName(provider)
    const credential = opts.credential ?? null
    const answer = (ok: boolean, status: string, message: string, extra: Dict = {}): Dict => ({ computed_at, ok, provider, display_name: name, supported: true, status, quota: null, ...extra, message })
    if (credential && credential.status !== 'available') {
      return answer(false, 'unavailable', `${name} credential is unavailable. ${str(credential.unavailable_reason)}`.trim(), { account_limits: poolEntryLimits(credential, at) })
    }
    if (provider === 'nous' && !credential) {
      await this.liveModelIds(profileHome, provider)
      const group: ModelGroup = { provider: name, provider_id: provider, models: [] }
      this.applyPlanAllowance(profileHome, group)
      if (group.plan_usage) {
        const windows = group.plan_usage.gauges.map((g) => ({ label: g.title || g.label, used_percent: (1 - g.left_fraction) * 100,
          remaining_percent: g.left_fraction * 100, reset_at: g.resets_at_ms === null ? null : new Date(g.resets_at_ms).toISOString(), scope: g.scope === 'all' ? 'account' : 'model' }))
        const limits = { available: true, title: group.plan_usage.plan ?? 'Plan allowance', plan_usage: group.plan_usage, plan_stale: group.plan_stale,
          fetched_at: null, ...normalizeQuotaWindows(windows, at) }
        return answer(true, group.plan_stale ? 'stale' : 'available', '', { account_limits: limits })
      }
    }
    if (ACCOUNT_USAGE_PROVIDERS.has(provider) || (!BUILTIN_PROVIDER_IDS.has(provider) && (await this.usagePlugins(profileHome)).has(provider))) {
      const sidecar = this.deps.sidecar()
      let limits: Dict | null = null
      // Python `_ACCOUNT_USAGE_CACHE_TTL_SECONDS`: a snapshot answers repeat polls for 45 s unless `refresh` is set.
      const cacheKey = `${profileHome}\0${provider}\0${credential?.credential_id ?? ''}`
      const hit = this.accountUsageCache.get(cacheKey)
      const source = this.sourceFingerprint(profileHome)
      const cached = hit?.source === source ? hit : undefined
      // A rate-limited answer lasts only until its deadline (TAL-3235).
      const until = Date.parse(str(cached?.limits?.retry_at)) / 1000
      if (cached && !opts.refresh && this.deps.now() - cached.at <= ACCOUNT_USAGE_CACHE_TTL_S && !(until <= this.deps.now())) limits = cached.limits
      else if (sidecar) {
        try {
          const params = { profile_home: profileHome, provider, ...(opts.refresh ? { refresh: true } : {}), ...(credential ? { credential_id: credential.credential_id } : {}) }
          const snapshot = (await sidecar.call('usage.account', params, { timeoutMs: 35_000 })).snapshot
          if (snapshot) limits = { ...snapshot, title: str(snapshot.title) || 'Account limits', available: snapshot.available && !str(snapshot.unavailable_reason) }
        } catch (error) {
          limits = { available: false, unavailable_reason: str((error as Error).message), windows: [], details: [] }
        }
        if (source === this.sourceFingerprint(profileHome)) {
          if ((this.accountUsageCache.get(cacheKey)?.sequence ?? -1) <= sequence) this.accountUsageCache.set(cacheKey, { at: this.deps.now(), limits, source, sequence })
        }
        else limits = null
      }
      // The cache keeps the Agent's raw windows; pace is recomputed as of every response.
      if (limits) limits = { ...limits, ...normalizeQuotaWindows(limits.windows, at), fetched_at: isoUtc(limits.fetched_at) }
      if (limits?.available) return answer(true, limits.stale ? 'stale' : 'available', limits.stale ? `${name} refresh failed; showing last-known account limits.` : `${name} account limits loaded.`, { label: limits.title, account_limits: limits })
      // TAL-3235: inside the provider's 429 deadline the sidecar answers the deadline instead of asking the provider again.
      const retryAfter = isoUtc(limits?.retry_at)
      if (retryAfter) return answer(false, 'rate_limited', `${name} is rate-limiting account limit reads.`, { account_limits: { ...limits, unavailable_reason: null, retry_after: retryAfter } })
      const reason = str(limits?.unavailable_reason).trim()
      return answer(false, 'unavailable', reason ? `${name} account limits are unavailable. ${reason}` : `${name} account limits are unavailable. Confirm provider authentication and try again.`, { account_limits: limits })
    }
    if (isBalanceProvider(provider)) {
      const apiKey = this.apiKeyFor(provider, profileHome, config)
      const key = credential ? { credential_id: credential.credential_id } : this.usageKey(provider, apiKey)
      const read = await this.balance(profileHome, provider, key)
      const status = read?.status === 'no_key' ? 'no_key' : read?.status === 'ok' ? 'ok' : read?.status === 'http_error' ? read.http_status : null
      // TAL-2188: a key the provider reports expired needs a replacement, which signing in again never issues.
      const rejected = (message: string) => read?.error_code === 'api_key_expired' ? `${name} API key has expired. Create a replacement API key; signing in again does not renew it.` : message
      if (provider === 'openrouter') {
        if (status === 'no_key') return answer(false, 'no_key', 'OpenRouter quota status needs an OPENROUTER_API_KEY configured on the server.')
        if (status === 'ok' && read?.quota) {
          // The cost chart follows the configured key, so another pool account's spend never lands in it.
          if (!credential || credential.matches_api_key) this.recordCostSnapshot(profileHome, read.quota, at)
          return answer(true, 'available', 'OpenRouter quota status loaded.', { label: 'OpenRouter credits', quota: openRouterCredits(read.quota) })
        }
        return status === 401 || status === 403 ? answer(false, 'invalid_key', rejected('OpenRouter rejected the configured API key.')) : answer(false, 'unavailable', 'OpenRouter quota status is temporarily unavailable.')
      }
      if (provider === 'deepseek') {
        if (status === 'no_key') return answer(false, 'no_key', 'DeepSeek balance needs a DEEPSEEK_API_KEY configured on the server.', { balances: [] })
        if (status === 'ok' && read) {
          const available = read.is_available === true
          return answer(available, available ? 'available' : 'exhausted', available ? 'DeepSeek balance loaded.' : 'DeepSeek balance is exhausted.', { label: 'DeepSeek balance', balances: read.balances })
        }
        return status === 401 || status === 403 ? answer(false, 'invalid_key', rejected('DeepSeek rejected the configured API key.'), { balances: [] }) : answer(false, 'unavailable', 'DeepSeek balance is temporarily unavailable.', { balances: [] })
      }
      // OpenCode Go, and CommandCode under either provider: one account's usage windows. Both CommandCode providers bill the CommandCode account.
      const account = provider === 'opencode-go' ? name : displayName('commandcode')
      if (status === 'no_key') return answer(false, 'no_key', `${account} account limits need an API key configured on the server.`, { account_limits: null })
      if (status === 'ok' && read?.windows.length) {
        const windows = read.windows.map((w) => ({ label: USAGE_API_WINDOWS[w.key][0], window_seconds: USAGE_API_WINDOWS[w.key][1], used_percent: w.used_percent, reset_at: w.reset_at,
          detail: w.used !== null && w.limit !== null ? `${usd(w.used)} used of ${usd(w.limit)}` : w.rate_limited ? 'Rate limited' : null }))
        const details = read.credits_remaining === null ? [] : [`Credits remaining: ${usd(read.credits_remaining)}`]
        const limits = { provider, source: 'usage_api', title: 'Account limits', plan: provider === 'opencode-go' ? 'Go' : null, details, available: true, unavailable_reason: null, fetched_at: isoAt(at), ...normalizeQuotaWindows(windows, at) }
        return answer(true, 'available', `${account} account limits loaded.`, { label: `${account} usage`, account_limits: limits })
      }
      if (status === 401) return answer(false, 'invalid_key', rejected(`${account} rejected the configured API key.`), { account_limits: null })
      // A 403 is the subscription's answer, or for CommandCode also its firewall's; neither says the key is wrong.
      const refused = provider === 'opencode-go' ? 'require an active subscription.' : 'require an active subscription, or the provider blocked the request.'
      return answer(false, 'unavailable', status === 403 ? `${account} account limits ${refused}` : `${account} account limits are temporarily unavailable.`, { account_limits: null })
    }
    // Python `_local_pool_snapshot`: any other provider with a credential pool shows its accounts' local state.
    const entries = credential ? [credential] : (await this.poolEntries(profileHome, provider, null)).value?.entries ?? []
    if (entries.length) {
      const limits = credential ? poolEntryLimits(credential, at) : poolLimits(entries, at)
      return limits.available ? answer(true, 'available', `${name} credential pool status loaded.`, { label: 'Credential pool', account_limits: limits }) : answer(false, 'unavailable', `${name} credential pool: all credentials are unavailable.`, { account_limits: limits })
    }
    return { computed_at, ok: false, provider, display_name: name, supported: false, status: 'unsupported', quota: null, message: `No verified server-side quota or balance endpoint is available for ${name}.` }
  }

  /**
   * TAL-548: the provider's credential-pool accounts as the sidecar reads them locally. Each says whether it holds
   * `apiKey`, the provider's configured key. Null when the pool is unknown (see `poolLookup`).
   */
  private poolEntries(profileHome: string, pid: string, apiKey: string | null, maxAgeS?: number): Promise<CatalogLookup<SidecarResult<'usage.pool'>>> {
    // The answer says whether each account holds `apiKey`, so a read with the key never answers for one without it.
    return this.poolLookup(profileHome, `${apiKey === null ? 'pool' : 'keyed-pool'}\0${pid}`, (sidecar) => sidecar.call('usage.pool', { profile_home: profileHome, provider: pid, ...this.usageKey(pid, apiKey) }), maxAgeS)
  }

  /** The last answer of each credential-pool lookup, by profile home and lookup. */
  private readonly lastPoolAnswers = new Map<string, { source: string; generation: number; at: number; value: unknown }>()

  /**
   * TAL-548: one credential-pool lookup through the sidecar. A failed lookup answers with the last answer to the same
   * lookup, else null: an unknown pool, never an empty one, so no pool account is ever reported as removed.
   * `maxAgeS` (TAL-1715) lets an answer that young under this source and generation stand without a read.
   */
  private async poolLookup<T>(profileHome: string, lookup: string, call: (sidecar: SidecarLike) => Promise<T>, maxAgeS?: number): Promise<CatalogLookup<T>> {
    const source = this.sourceFingerprint(profileHome)
    const key = `${profileHome}\0${lookup}`
    const generation = this.modelGeneration(profileHome)
    const fresh = maxAgeS === undefined ? undefined : this.lastPoolAnswers.get(key)
    if (fresh?.source === source && fresh.generation === generation && this.deps.now() - fresh.at < maxAgeS!) return { value: fresh.value as T, authoritative: true }
    try {
      const sidecar = this.deps.sidecar()
      if (!sidecar) throw new Error('the sidecar is not running')
      const answer = await call(sidecar)
      if (source !== this.sourceFingerprint(profileHome)) return { value: null, authoritative: false }
      this.lastPoolAnswers.set(key, { source, generation, at: this.deps.now(), value: answer })
      return { value: answer, authoritative: true }
    } catch (error) {
      this.deps.log(`[catalog] credential pool lookup ${lookup.replace('\0', ' ')} failed: ${str((error as Error).message)}`)
      const hit = this.lastPoolAnswers.get(key)
      return { value: hit?.source === source && source === this.sourceFingerprint(profileHome) ? hit.value as T : null, authoritative: false }
    }
  }

  /**
   * One shared read of pool membership and scoped key revisions before reusing catalog data. `maxAgeS` (TAL-1715) lets a
   * confirmed answer that young stand; a caller reusing an account's catalog omits it, so a rotated external key shows at once.
   */
  private async poolProviders(profileHome: string, maxAgeS?: number): Promise<CatalogLookup<SidecarResult<'usage.pool_providers'>>> {
    await this.deps.syncRootDotenv?.()
    const inputSource = this.sourceFingerprint(profileHome, false)
    const generation = this.modelGeneration(profileHome)
    const fresh = maxAgeS === undefined || this.scopedKeyAuthority.get(profileHome) === false ? undefined : this.lastPoolProviders.get(profileHome)
    if (fresh?.source === inputSource && fresh.generation === generation && this.deps.now() - fresh.at < maxAgeS!) return fresh.read
    const readKey = this.sourceFingerprint(profileHome)
    const pending = this.credentialReads.get(readKey)
    if (pending) return pending
    const read = (async () => {
      const config = await this.deps.config.read(profileHome)
      const key_envs = Object.fromEntries(BALANCE_PROVIDERS.filter((pid) => this.apiKeyFor(pid, profileHome, config) === null).map((pid) => [pid, this.usageKey(pid, null).env_vars ?? []]))
      const result = await this.poolLookup(profileHome, 'providers', (sidecar) => sidecar.call('usage.pool_providers', { profile_home: profileHome, key_envs }))
      if (inputSource !== this.sourceFingerprint(profileHome, false)) return { value: null, authoritative: false }
      this.scopedKeyAuthority.set(profileHome, result.authoritative)
      if (result.authoritative) {
        this.scopedKeyRevisions.set(profileHome, JSON.stringify(Object.entries(result.value?.keys ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([pid, state]) => [pid, state.revision])))
        this.lastPoolProviders.set(profileHome, { source: inputSource, generation, at: this.deps.now(), read: result })
      }
      return result
    })().catch(() => {
      if (inputSource === this.sourceFingerprint(profileHome, false)) this.scopedKeyAuthority.set(profileHome, false)
      return { value: null, authoritative: false }
    }).finally(() => { this.credentialReads.delete(readKey) })
    this.credentialReads.set(readKey, read)
    return read
  }

  /** TAL-548: one key-based balance read through the sidecar, which resolves a pool account's key itself; null when it fails. */
  private async balance(profileHome: string, provider: SidecarParams<'usage.balance'>['provider'], key: Pick<SidecarParams<'usage.balance'>, 'credential_id' | 'api_key' | 'env_vars'>): Promise<SidecarResult<'usage.balance'> | null> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return null
    try {
      return await sidecar.call('usage.balance', { profile_home: profileHome, provider, ...key }, { timeoutMs: BALANCE_TIMEOUT_MS })
    } catch (error) {
      this.deps.log(`[catalog] ${provider} balance failed: ${str((error as Error).message)}`)
      return null
    }
  }

  private quotaScopeCache: string | null = null

  /** Python `_quota_server_scope_id`: a 32-hex id persisted at `<state>/.quota_scope_id` (created atomically once). */
  private async quotaServerScopeId(): Promise<string> {
    if (this.quotaScopeCache) return this.quotaScopeCache
    const documents = this.deps.documents
    if (!documents) { this.quotaScopeCache = randomUUID().replaceAll('-', ''); return this.quotaScopeCache }
    const stored = await updateDocument(documents, 'catalog', 'quota-scope', (value) => {
      const previous = typeof value === 'string' ? value.trim().toLowerCase() : ''
      if (/^[0-9a-f]{32}$/.test(previous)) return { value, result: previous }
      const id = randomUUID().replaceAll('-', '')
      return { value: `${id}\n`, result: id }
    })
    this.quotaScopeCache = stored
    return stored
  }

  /** Python `_quota_profile_scope_id`. */
  async quotaProfileScopeId(profile: string): Promise<string> {
    return `qscope_${createHash('sha256').update(`${(await this.quotaServerScopeId())}\0${profile}`).digest('hex').slice(0, 32)}`
  }

  /**
   * TAL-1357: `provider`'s off-peak hours in `profileHome`, read from the enabled plugin that reports them through the sidecar
   * at most once a minute, and again as soon as the window it reported has changed. Null when no plugin reports them for the
   * provider, or the plugin is not enabled. A plugin known to be there that fails, or a sidecar that fails, shows its last
   * reading as stale or an unknown status, never nothing. An answer older than the kept one is dropped. `refresh` reads now.
   */
  async offPeak(profileHome: string, provider: string, refresh = false): Promise<OffPeakStatus | null> {
    const source = OFF_PEAK_SOURCES[canonicaliseProviderId(provider)]
    if (!source) return null
    const at = this.deps.now()
    const key = `${profileHome}\0${source.plugin}`
    let entry = this.offPeakReadings.get(key)
    if (refresh || !entry || at - entry.checked >= OFF_PEAK_FRESH_S || (entry.reading !== null && at >= entry.reading.next_change_s)) {
      const sidecar = this.deps.sidecar()
      const answer = sidecar ? await sidecar.call('plugins.off_peak_status', { profile_home: profileHome, plugin: source.plugin }, { timeoutMs: OFF_PEAK_TIMEOUT_MS }).catch(() => null) : null
      const reading = answer?.state === 'ok' && answer.status ? offPeakReading(answer.status, at) : null
      const latest = this.offPeakReadings.get(key)
      entry = latest && latest.checked > at ? latest
        : answer?.state === 'absent' ? { checked: at, present: false, reading: null, current: false }
        : { checked: at, present: answer !== null || latest?.present === true, reading: reading ?? latest?.reading ?? null, current: reading !== null }
      this.offPeakReadings.set(key, entry)
    }
    return entry.present ? offPeakView(source, entry.reading, entry.current, at) : null
  }

  /**
   * Python `get_provider_quotas`: the stable-identity envelope the iOS widget persists. A keyed provider is one source per
   * credential-pool account, else one for its own key (Python `_quota_source_descriptors`, TAL-548). Each source id appears
   * once (two custom providers can share a slug), ordered by provider, account label, then source id.
   */
  async quotas(profileHome: string, profile: string, opts: { sourceId?: string | null; refresh?: boolean } = {}, attempt = 0): Promise<Dict> {
    const sequence = ++this.quotaReadSequence
    const source = this.sourceFingerprint(profileHome)
    const at = this.deps.now()
    const { payload: status, pooled: pooledIds } = await this.providerRows(profileHome, opts.refresh ? await this.poolProviders(profileHome) : undefined)
    const active = status.active_provider
    const scopeId = (await this.quotaProfileScopeId(profile))
    const sourceId = (pid: string, credential: string): string => quotaSourceId(scopeId, pid, credential)
    // A provider configured only through `hermes auth add` has no key in .env or config.yaml, yet its pool accounts are
    // sources, including a signed-out OAuth provider's. An unknown pool (a failed lookup with no earlier answer) never
    // reports a requested source as missing.
    let poolUnknown = !status.availability.authoritative
    const pooled = new Set(pooledIds ?? [])
    const config = await this.deps.config.read(profileHome)
    const usagePlugins = await this.usagePlugins(profileHome)
    // TAL-2187: a usage-capable plugin stays a source while signed out, so its own read can say why.
    const reportsUsage = (p: Dict): boolean => p.is_plugin_provider === true && usagePlugins.has(str(p.id))
    const perProvider = await Promise.all(status.providers.filter((p) => p.has_key || p.is_custom || pooled.has(str(p.id)) || reportsUsage(p)).map(async (p) => {
      const pid = str(p.id)
      const label = str(p.display_name) || pid
      const apiKey = this.apiKeyFor(pid, profileHome, config)
      const found = await this.poolEntries(profileHome, pid, apiKey, opts.refresh ? undefined : PROVIDERS_TTL_S)
      if (!found.authoritative) poolUnknown = true
      const entries = found.value?.entries ?? []
      const accounts = entries.map((e) => ({ source_id: sourceId(pid, e.credential_id), provider_id: pid, provider_label: label, account_label: e.label, credential: e }))
      // The provider's own key is a source unless a pool account already holds it.
      const ownKey = found.authoritative && ((pid === 'nous' && p.has_key === true && !entries.some((e) => e.matches_api_key)) || (!entries.length && (p.has_key === true || p.is_custom === true || reportsUsage(p)) && !pooled.has(pid)) || ((apiKey !== null || found.value?.has_api_key === true) && !entries.some((e) => e.matches_api_key)))
      return ownKey ? [{ source_id: sourceId(pid, 'provider'), provider_id: pid, provider_label: label, account_label: label, credential: null }, ...accounts] : accounts
    }))
    let descriptors = uniqueQuotaSources(perProvider.flat())
    const membership = new Set(descriptors.map((d) => d.source_id))
    const requested = str(opts.sourceId).trim() || null
    if (requested) descriptors = descriptors.filter((d) => d.source_id === requested)
    const thresholds = (await this.deps.quotaThresholds?.(profile)) ?? QUOTA_THRESHOLD_DEFAULTS
    let sources: QuotaSourceRow[] = await Promise.all(descriptors.map(async (d) => {
      const q = await this.quota(profileHome, d.provider_id, { refresh: opts.refresh ?? false, at, credential: d.credential, sequence })
      const limits = dict(q.account_limits)
      return classifyQuotaSource({
        computed_at: isoAt(at), source_id: d.source_id, provider_id: d.provider_id, provider_label: d.provider_label, account_label: d.account_label,
        is_active_provider: d.provider_id === active, supported: q.supported === true, status: str(limits.status) || str(q.status) || 'unavailable',
        ...(limits.plan_usage !== undefined ? { plan_usage: limits.plan_usage, plan_stale: limits.plan_stale ?? false } : {}),
        plan: limits.plan ?? null, windows: (limits.windows ?? []) as QuotaWindow[], pace_window_index: (limits.pace_window_index ?? null) as number | null, session_window_index: limits.session_window_index ?? null, weekly_window_index: limits.weekly_window_index ?? null, quota: q.quota ?? null, balances: q.balances ?? [], details: limits.details ?? [],
        unavailable_reason: limits.unavailable_reason ?? null, retry_after: limits.retry_after ?? null, fetched_at: limits.fetched_at ?? null, message: q.message ?? null,
        ...(d.provider_id === CODEX ? { reset_credits: true } : {}),
      }, thresholds)
    }))
    if (source !== this.sourceFingerprint(profileHome) && attempt === 0) return this.quotas(profileHome, profile, opts, 1)
    poolUnknown ||= source !== this.sourceFingerprint(profileHome)
    const cacheKey = `${profileHome}\0${scopeId}`
    const cached = source === this.sourceFingerprint(profileHome) ? this.lastQuotaSources.get(cacheKey) : undefined
    const prior = cached?.source === source ? cached : undefined
    const previous = prior?.sources ?? []
    if (!poolUnknown) {
      sources = sources.map((s) => {
        const old = previous.find((p) => p.source_id === s.source_id)
        // TAL-3235: a rate-limited read keeps the last reading it has, as stale until the deadline.
        if (s.status === 'rate_limited') return old && ((old.windows as unknown[] | undefined)?.length || old.quota) ? this.staleQuotaSource(old, str(s.message), s.retry_after) : s
        return s.status === 'unavailable' && old ? this.staleQuotaSource(old, str(s.unavailable_reason || s.message)) : s
      })
      const latestMembership = prior && prior.sequence > sequence ? prior.membership : membership
      const sourceSequences = new Map(prior?.sourceSequences)
      const merged = new Map(previous.filter((s) => latestMembership.has(str(s.source_id))).map((s) => [str(s.source_id), s]))
      for (const value of sources) {
        const id = str(value.source_id)
        if (!latestMembership.has(id) || (sourceSequences.get(id) ?? -1) > sequence) continue
        merged.set(id, value)
        sourceSequences.set(id, sequence)
      }
      for (const id of sourceSequences.keys()) if (!latestMembership.has(id)) sourceSequences.delete(id)
      const snapshot = uniqueQuotaSources([...merged.values()])
      this.lastQuotaSources.set(cacheKey, { source, sequence: Math.max(sequence, prior?.sequence ?? -1), membership: latestMembership, sources: snapshot, sourceSequences })
      // A delayed read answers with the newest confirmed projection, including confirmed removals.
      sources = snapshot.filter((s) => !requested || s.source_id === requested)

    } else {
      sources = previous.filter((s) => !requested || s.source_id === requested).map((s) => this.staleQuotaSource(s))
      // TAL-1973: a cached read answers the same stale projection until a confirmed read replaces it.
      if (prior && prior.sequence <= sequence) this.lastQuotaSources.set(cacheKey, { ...prior, sequence, unconfirmed: true })
    }
    const currentSource = this.sourceFingerprint(profileHome)
    if (currentSource !== source) { poolUnknown = true; sources = [] }
    const latestMembership = this.lastQuotaSources.get(cacheKey)?.membership
    const availability = this.availability(currentSource, !poolUnknown, sources.length > 0)
    const rows = withProviderHeadlines(sources.map((row) => withQuotaDisplay(row, at)))
    // A `?source=` read answers one row, so only a full read carries the page's figures.
    const openRouter = status.providers.some((p) => p.id === 'openrouter' && p.configured === true)
    // The provider the default model routes to, resolved as `buildModels` resolves `default_provider_id`.
    const defaultProvider = requested ? null : parseProviderQualifiedModel(effectiveDefaultModel(await this.deps.config.readResolved(profileHome), this.deps.env))?.[1] ?? active
    const summary = requested ? undefined : quotaSummary(status.providers, defaultProvider, rows, openRouter ? monthSpend(this.readCostSnapshots(profileHome), isoAt(at).slice(0, 7)) : null)
    return { availability, version: 1, ...(summary ? { summary } : {}), computed_at: isoAt(at), scope_id: scopeId, profile_id: profile, active_provider: active, requested_source_id: requested, missing_source: Boolean(requested && !poolUnknown && !latestMembership?.has(requested)), retained_display_level: availability.authoritative ? null : availability.status === 'stale' ? 'stale' : 'unavailable', sources: rows }
  }

  /**
   * TAL-1973: the sources the last `quotas` read of this profile confirmed, as `/api/provider/quotas` shows them, without
   * reading any provider; null when no read has run since the provider configuration last changed.
   */
  async cachedQuotaSources(profileHome: string, profile: string): Promise<QuotaSourceRow[] | null> {
    const cached = this.lastQuotaSources.get(`${profileHome}\0${await this.quotaProfileScopeId(profile)}`)
    if (cached?.source !== this.sourceFingerprint(profileHome)) return null
    return cached.sources.map((row) => withQuotaDisplay(cached.unconfirmed ? this.staleQuotaSource(row) : row, this.deps.now()))
  }

  /** `unconfirmed` marks a snapshot the latest read could not confirm, which `quotas` answered stale. */
  private readonly lastQuotaSources = new Map<string, { source: string; sequence: number; membership: Set<string>; sources: QuotaSourceRow[]; sourceSequences: Map<string, number>; unconfirmed?: boolean }>()

  /** `retryAfter`: a rate-limited read (TAL-3235) keeps the last reading until then, with no reason of its own. */
  private staleQuotaSource(source: QuotaSourceRow, reason = 'Provider data is temporarily unavailable. Showing last-confirmed data.', retryAfter: unknown = null): QuotaSourceRow {
    // TAL-2188: a refused or missing key confirmed no data to go stale, so its row keeps its actionable reason.
    if (source.status === 'invalid_key' || source.status === 'no_key') return source
    return { ...source, ...(source.plan_usage ? { plan_stale: true } : {}), status: 'stale', ...(retryAfter ? { unavailable_reason: null, retry_after: retryAfter } : { unavailable_reason: reason }), message: reason, urgency: { remaining: 'stale', pace: 'stale' } }
  }

  private availability(source: string, authoritative: boolean, cached: boolean): CatalogAvailability {
    const unsupported = authoritative ? null : this.deps.unsupportedAgent?.() ?? null
    return { authoritative, status: authoritative ? 'available' : cached ? 'stale' : 'unavailable',
      unavailable_reason: authoritative ? null : unsupported ? (cached ? `${unsupported} Showing last-confirmed data.` : unsupported)
        : cached ? 'Provider data is temporarily unavailable. Showing last-confirmed data.' : 'Provider data is temporarily unavailable. Try again.',
      generation: createHash('sha256').update(source).digest('hex') }
  }

  /**
   * TAL-2681: the Codex account a quota source names, as `quotas` derives its id: a pool account, else the account the
   * Agent's usage resolver picks for the provider's own source (`credential_id` null). Null for any other source.
   */
  private async codexAccount(profileHome: string, profile: string, sourceId: string): Promise<{ credential_id: string | null } | null> {
    const scopeId = await this.quotaProfileScopeId(profile)
    if (sourceId === quotaSourceId(scopeId, CODEX, 'provider')) return { credential_id: null }
    const config = await this.deps.config.read(profileHome)
    const entries = (await this.poolEntries(profileHome, CODEX, this.apiKeyFor(CODEX, profileHome, config))).value?.entries ?? []
    const entry = entries.find((e) => quotaSourceId(scopeId, CODEX, e.credential_id) === sourceId)
    return entry ? { credential_id: entry.credential_id } : null
  }

  private async readResetCredits(profileHome: string, account: { credential_id: string | null }): Promise<SidecarResult<'usage.reset_credits'> | null> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return null
    try {
      return await sidecar.call('usage.reset_credits', { profile_home: profileHome, ...(account.credential_id ? { credential_id: account.credential_id } : {}) }, { timeoutMs: 35_000 })
    } catch (error) {
      this.deps.log(`[catalog] Codex reset credits failed: ${str((error as Error).message)}`)
      return null
    }
  }

  /** TAL-2681: a quota source's banked usage-limit resets; null when the source is not a Codex account of this profile. A read never redeems. */
  async resetCredits(profileHome: string, profile: string, sourceId: string): Promise<ResetCredits | null> {
    const account = await this.codexAccount(profileHome, profile, sourceId)
    if (!account) return null
    const read = await this.readResetCredits(profileHome, account)
    const at = this.deps.now()
    return resetCreditsView(sourceId, read, at, isoAt(at))
  }

  /** Accounts with a redemption running, by profile home and source: a second one waits for the first's outcome. */
  private readonly resetRedemptions = new Set<string>()

  /**
   * TAL-2681: spend exactly `creditId` of the source's account, then reread its grants and usage, so the quota rows show
   * the provider's value after the reset rather than an assumed 0%. `requestId` is the caller's attempt id. A sidecar call
   * that fails leaves the spend unknown, so the grants are reread before answering. Null for an unknown source.
   */
  async redeemResetCredit(profileHome: string, profile: string, sourceId: string, creditId: string, requestId: string): Promise<ResetCreditRedemption | null> {
    const account = await this.codexAccount(profileHome, profile, sourceId)
    if (!account) return null
    const key = `${profileHome}\0${sourceId}`
    if (this.resetRedemptions.has(key)) return { outcome: 'in_progress', windows_reset: null, credit: null, reset_credits: null }
    this.resetRedemptions.add(key)
    try {
      const attempt = async (): Promise<SidecarResult<'usage.redeem_reset_credit'>> => {
        const sidecar = this.deps.sidecar()
        if (!sidecar) return { outcome: 'unavailable', http_status: null, windows_reset: null, credits: null }
        try {
          return await sidecar.call('usage.redeem_reset_credit', { profile_home: profileHome, ...(account.credential_id ? { credential_id: account.credential_id } : {}), credit_id: creditId, redeem_request_id: requestId }, { timeoutMs: 60_000 })
        } catch (error) {
          this.deps.log(`[catalog] Codex reset redemption failed: ${str((error as Error).message)}`)
          return { outcome: 'unknown', http_status: null, windows_reset: null, credits: null }
        }
      }
      const answer = await attempt()
      const read = answer.credits ? { status: 'ok' as const, http_status: null, ...answer.credits } : await this.readResetCredits(profileHome, account)
      const at = this.deps.now()
      const view = resetCreditsView(sourceId, read, at, isoAt(at))
      const listed = view.status === 'available' ? view : null
      const credit = listed ? [...listed.credits, ...listed.history].find((c) => c.id === creditId) ?? null : null
      const recovered = answer.outcome === 'unknown' && credit?.state === 'redeemed'
      // A lost answer whose grant this reread shows spent is this reset. Replaying the same attempt id cannot spend another
      // grant; the sidecar's confirmation of it lifts the account's pool cooldown as a confirmed reset does.
      if (recovered) await attempt()
      const outcome = answer.outcome === 'no_credentials' ? 'unsupported' : recovered ? 'reset' : answer.outcome
      if (outcome !== 'unsupported') await this.refreshCodexUsage(profileHome, account)
      return { outcome, windows_reset: answer.windows_reset, credit, reset_credits: listed }
    } finally {
      this.resetRedemptions.delete(key)
    }
  }

  /** Reread one Codex account's pool state and usage past every cache, so the next quota read shows the provider's values. */
  private async refreshCodexUsage(profileHome: string, account: { credential_id: string | null }): Promise<void> {
    const config = await this.deps.config.read(profileHome)
    const entries = (await this.poolEntries(profileHome, CODEX, this.apiKeyFor(CODEX, profileHome, config))).value?.entries ?? []
    const credential = account.credential_id === null ? null : entries.find((e) => e.credential_id === account.credential_id) ?? null
    await this.quota(profileHome, CODEX, { refresh: true, credential })
  }

  /** Python `get_provider_cost_history` (OpenRouter only; daily snapshots under `<home>/cost-snapshots`). */
  async costHistory(profileHome: string, providerRaw: string | null, days: number): Promise<Dict> {
    const provider = str(providerRaw).trim().toLowerCase()
    if (!provider) return { ok: false, provider: null, status: 'missing_provider', message: 'Provider parameter is required.  Use ?provider=openrouter' }
    if (provider !== 'openrouter') return { ok: false, provider, display_name: displayName(provider), supported: false, status: 'unsupported', message: `Cost history is not available for ${displayName(provider)}. Only openrouter is supported in this release.` }
    const name = displayName('openrouter')
    const budget = this.deps.costBudget()
    const config = await this.deps.config.read(profileHome)
    const apiKey = this.apiKeyFor('openrouter', profileHome, config)
    const info = await this.balance(profileHome, 'openrouter', this.usageKey('openrouter', apiKey))
    if (info?.status === 'no_key') return { ok: false, provider, display_name: name, supported: true, status: 'no_key', monthly_budget: budget, message: 'OpenRouter cost history needs an OPENROUTER_API_KEY configured on the server.' }
    if (info?.status !== 'ok' || !info.quota) {
      return { ok: false, provider, display_name: name, supported: true, status: 'unavailable', window_days: days, ...costHistoryView(this.readCostSnapshots(profileHome), days, budget), limit: null, label: null, monthly_budget: budget, message: 'OpenRouter cost history is temporarily unavailable. Showing last known data.' }
    }
    const snapshots = this.recordCostSnapshot(profileHome, info.quota, this.deps.now())
    return { ok: true, provider, display_name: name, supported: true, status: 'available', window_days: days, ...costHistoryView(snapshots, days, budget), limit: info.quota.limit, label: info.label ?? 'OpenRouter credits', monthly_budget: budget, message: 'OpenRouter cost history loaded.' }
  }

  private readCostSnapshots(profileHome: string): CostSnapshot[] {
    try {
      const data = JSON.parse(readFileSync(join(profileHome, 'cost-snapshots', 'openrouter.json'), 'utf8')) as { snapshots?: unknown }
      return (Array.isArray(data.snapshots) ? data.snapshots : []).filter(isDict).map((e) => ({ date: str(e.date).trim(), used: typeof e.used === 'number' ? e.used : null, limit: typeof e.limit === 'number' ? e.limit : null })).filter((e) => e.date).sort((a, b) => (a.date < b.date ? -1 : 1))
    } catch {
      return []
    }
  }

  /** Writes or updates the UTC day's OpenRouter usage snapshot; every successful key read (quota or cost history) records one, except under a retired profile home (TAL-3105). */
  private recordCostSnapshot(profileHome: string, quota: Dict, at: number): CostSnapshot[] {
    let snapshots = this.readCostSnapshots(profileHome)
    try {
      const today = isoAt(at).slice(0, 10)
      const used = finite(quota.usage)
      const limit = finite(quota.limit)
      const existing = snapshots.find((e) => e.date === today)
      if (existing) { existing.used = used; existing.limit = limit } else snapshots.push({ date: today, used, limit })
      snapshots.sort((a, b) => (a.date < b.date ? -1 : 1))
      if (snapshots.length > COST_SNAPSHOT_MAX_DAYS) snapshots = snapshots.slice(-COST_SNAPSHOT_MAX_DAYS)
      mkdirUnderHome(profileHome, join(profileHome, 'cost-snapshots'))
      atomicWriteText(join(profileHome, 'cost-snapshots', 'openrouter.json'), JSON.stringify({ provider: 'openrouter', snapshots }, null, 2))
      return snapshots
    } catch {
      return this.readCostSnapshots(profileHome)
    }
  }
}
