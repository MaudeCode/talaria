/**
 * `settings.json` store: defaults, legacy-key migrations, allowlist and range
 * validation on save, and the atomic writer (Python `api/config.py`
 * `_SETTINGS_*`, `load_settings`, `save_settings`).
 *
 * `default_model` / `default_model_provider` come from the Agent config.yaml
 * and are supplied by hooks the config domain wires in; the store itself never
 * reads config.yaml.
 */
import { InvalidDocument, RevisionConflict, type DocumentBackend } from './sessions/storage/backend.js'
import { withDocumentQueue } from './sessions/storage/document.js'
import { resolveDefaultWorkspace, type Env } from './config.js'
import { normalizeTrustedLinkHosts } from './links.js'
import { DISPLAY_SETTING_DEFAULTS } from './sessions/display-settings.js'
import { AgentUpdateChannelSchema, AutoTitleTimingSchema, KanbanPinnedBoardsSchema, MODEL_FAVORITES_MAX, ModelFavoritesSchema, HiddenModelsSchema, QuotaChipWindowSchema, SidebarSourceDisplayModeSchema, WebUpdateChannelSchema, normalizeAgentChannel, parseAgentChannelInput, type AgentUpdateChannel, type BuiltinSidebarSourceId, type CustomSidebarSourceId, type ModelFavorite, type OutsideSourceSettingKey, type SidebarGroupKind, type SidebarSourceDisplayMode, type SidebarSourceId, type SidebarSourceSetting } from '@maudecode/talaria-web-contracts'
import { isBuiltinSidebarSourceId, isValidSidebarSourceId } from './sessions/source-kind.js'
import { normalizeAgentSessionSource, type DiscoveredCustomSource } from './sessions/state-db.js'

export type Settings = Record<string, unknown>

export const SETTINGS_SPEECH_KEYS = new Set([
  'tts_enabled', 'tts_auto_read', 'tts_engine', 'tts_voice', 'tts_rate', 'tts_pitch',
  'raw_audio_mode',
])
const PERSISTED_SPEECH_KEYS_FIELD = 'persisted_speech_keys'
/**
 * Keys written to `settings.json` only once stored or chosen, so their merged default never becomes a saved
 * choice: the speech keys, and `language` (TAL-1031: absent means the browser language applies).
 */
const CHOSEN_ONLY_KEYS = new Set([...SETTINGS_SPEECH_KEYS, 'language'])
/**
 * Stored keys dropped on read, so the next save removes them. `default_model` is the Agent's, read live. TAL-2852: the
 * pre-rewrite voice mode keys, last written by web-v1.27.0; Talk mode reads `talk` from the Agent config and
 * `hide_composer_voice_mode`. TAL-2998: the opt-in and default-on markers, which only `stableCompatMarkers` writes.
 */
const LEGACY_DROP_KEYS = new Set(['default_model', 'voice_mode_button', 'voice_continuous', 'voice_silence_ms', 'virtualize_transcript_optin', 'chat_switches_migrated', 'stream_fade_migrated'])
/**
 * TAL-2998: Stable web-v1.27 resets `virtualize_transcript` without its opt-in marker and turns the busy hint,
 * load-on-scroll and streamed fade on without their default-on markers, so every save keeps writing them for a switch
 * back to Stable (TAL-343). This server never reads them; delete this once no Stable release reads them.
 */
function stableCompatMarkers(settings: Settings): Settings {
  return { virtualize_transcript_optin: settings.virtualize_transcript === true, chat_switches_migrated: true, stream_fade_migrated: true }
}
/**
 * TAL-3125: additive persisted Agent update track (`stable` | `canary` | `main`), while `agent_update_channel`
 * keeps writing the `web-v1.27.0`-readable value (`experimental` for `main`, `stable` otherwise) so switching Web
 * channels back to Stable preserves the user's development-track choice (TAL-343). Delete once Stable reads `main`/`canary`.
 */
const AGENT_UPDATE_TRACK_KEY = 'agent_update_track'
function legacyStableAgentChannel(track: AgentUpdateChannel): 'stable' | 'experimental' {
  return track === 'main' ? 'experimental' : 'stable'
}
function resolveAgentUpdateChannel(stored: Settings): AgentUpdateChannel {
  const rawTrack = stored[AGENT_UPDATE_TRACK_KEY]
  const rawLegacy = stored.agent_update_channel
  const parsedTrack = AgentUpdateChannelSchema.safeParse(rawTrack)
  if (parsedTrack.success) {
    // If Stable (`web-v1.27.0`) changed `agent_update_channel` away from the legacy mirror of `track`, honor that edit.
    if ((rawLegacy === 'stable' || rawLegacy === 'experimental') && rawLegacy !== legacyStableAgentChannel(parsedTrack.data)) {
      return normalizeAgentChannel(rawLegacy)
    }
    return parsedTrack.data
  }
  // TAL-3125: legacy 'experimental' (last written by web-v1.27.0) reads as 'main'.
  return normalizeAgentChannel(rawLegacy)
}
export const SETTINGS_THEME_VALUES = new Set(['light', 'dark', 'system'])
export const SETTINGS_SKIN_VALUES = new Set([
  'default', 'ares', 'mono', 'graphite', 'slate', 'poseidon', 'sisyphus', 'charizard', 'sienna', 'catppuccin', 'nous',
  'geist-contrast', 'zeus', 'verdigris', 'neon-soft', 'neon-paint',
])

export interface BuiltinSidebarSourceSpec {
  id: BuiltinSidebarSourceId
  label: string
  groupKind: SidebarGroupKind
  groupTitle: string
  legacySetting: OutsideSourceSettingKey
  defaultShownMode: Exclude<SidebarSourceDisplayMode, 'hidden'>
}

/** TAL-3120: the six built-in outside sources in canonical Settings › Navigation order. */
export const BUILTIN_SIDEBAR_SOURCES: readonly BuiltinSidebarSourceSpec[] = [
  { id: 'cli', label: 'Terminal and desktop apps', groupKind: 'cli', groupTitle: 'Terminal and desktop apps', legacySetting: 'show_cli_sessions', defaultShownMode: 'inline' },
  { id: 'claude_code', label: 'Claude Code', groupKind: 'claude_code', groupTitle: 'Claude Code', legacySetting: 'show_claude_code_sessions', defaultShownMode: 'inline' },
  { id: 'messaging', label: 'Messaging apps', groupKind: 'messaging', groupTitle: 'Messaging apps', legacySetting: 'show_messaging_sessions', defaultShownMode: 'inline' },
  { id: 'cron', label: 'Scheduled tasks', groupKind: 'scheduled', groupTitle: 'Scheduled sessions', legacySetting: 'show_cron_sessions', defaultShownMode: 'grouped' },
  { id: 'webhook', label: 'Webhooks', groupKind: 'webhook', groupTitle: 'Webhook sessions', legacySetting: 'show_webhook_sessions', defaultShownMode: 'grouped' },
  { id: 'kanban', label: 'Kanban', groupKind: 'kanban', groupTitle: 'Kanban', legacySetting: 'show_kanban_sessions', defaultShownMode: 'inline' },
] as const

export const BUILTIN_SIDEBAR_SOURCE_BY_ID: Readonly<Record<BuiltinSidebarSourceId, BuiltinSidebarSourceSpec>> =
  Object.fromEntries(BUILTIN_SIDEBAR_SOURCES.map((spec) => [spec.id, spec])) as Record<BuiltinSidebarSourceId, BuiltinSidebarSourceSpec>

/** TAL-3120: internal settings key remembering each built-in's last non-hidden mode across legacy boolean toggles. */
export const SIDEBAR_SOURCE_PRIOR_MODE_KEY = 'sidebar_source_prior_mode'

const SIDEBAR_DISPLAY_MODES: ReadonlySet<string> = new Set(SidebarSourceDisplayModeSchema.options)

function isSidebarDisplayMode(value: unknown): value is SidebarSourceDisplayMode {
  return typeof value === 'string' && SIDEBAR_DISPLAY_MODES.has(value)
}

/** TAL-3120: keep only valid canonical source ids and display modes from a stored or patched map. */
export function normalizeSidebarSourceDisplay(value: unknown): Record<string, SidebarSourceDisplayMode> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, SidebarSourceDisplayMode> = {}
  for (const [key, mode] of Object.entries(value as Record<string, unknown>)) {
    if (!isValidSidebarSourceId(key) || !isSidebarDisplayMode(mode)) continue
    out[key] = mode
  }
  return out
}

function normalizePriorShownModes(value: unknown): Partial<Record<BuiltinSidebarSourceId, Exclude<SidebarSourceDisplayMode, 'hidden'>>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Partial<Record<BuiltinSidebarSourceId, Exclude<SidebarSourceDisplayMode, 'hidden'>>> = {}
  for (const [key, mode] of Object.entries(value as Record<string, unknown>)) {
    if (isBuiltinSidebarSourceId(key) && (mode === 'grouped' || mode === 'inline')) out[key] = mode
  }
  return out
}

/** TAL-3120: the shown mode a built-in restores when turned on by a legacy boolean (`prior` if remembered, else default). */
export function priorShownModeForBuiltin(settings: Settings, id: BuiltinSidebarSourceId): Exclude<SidebarSourceDisplayMode, 'hidden'> {
  return normalizePriorShownModes(settings[SIDEBAR_SOURCE_PRIOR_MODE_KEY])[id] ?? BUILTIN_SIDEBAR_SOURCE_BY_ID[id].defaultShownMode
}

/**
 * TAL-3120: resolved per-source display map with built-ins reconciled against legacy `show_*_sessions` booleans
 * (handles missing keys and channel-switch edits made by older servers that only write `show_*_sessions`).
 */
export function resolveSidebarSourceDisplay(settings: Settings): Record<string, SidebarSourceDisplayMode> {
  const stored = normalizeSidebarSourceDisplay(settings.sidebar_source_display)
  const resolved: Record<string, SidebarSourceDisplayMode> = { ...stored }
  for (const spec of BUILTIN_SIDEBAR_SOURCES) {
    const storedMode = resolved[spec.id]
    if (typeof settings[spec.legacySetting] === 'boolean') {
      if (!settings[spec.legacySetting]) {
        resolved[spec.id] = 'hidden'
      } else if (storedMode !== 'grouped' && storedMode !== 'inline') {
        resolved[spec.id] = priorShownModeForBuiltin(settings, spec.id)
      }
    } else if (!storedMode) {
      resolved[spec.id] = Boolean(settings[spec.legacySetting]) ? priorShownModeForBuiltin(settings, spec.id) : 'hidden'
    }
  }
  return resolved
}

/** TAL-3120: effective display mode for any canonical outside-source id (newly discovered custom sources default to `'grouped'`). */
export function effectiveSidebarSourceMode(settings: Settings, id: SidebarSourceId): SidebarSourceDisplayMode {
  const display = resolveSidebarSourceDisplay(settings)
  if (id in display) return display[id]!
  return isBuiltinSidebarSourceId(id) ? (Boolean(settings[BUILTIN_SIDEBAR_SOURCE_BY_ID[id].legacySetting]) ? BUILTIN_SIDEBAR_SOURCE_BY_ID[id].defaultShownMode : 'hidden') : 'grouped'
}

/** TAL-3120: build `sidebar_sources` for `GET/POST /api/settings`: 6 built-ins in canonical order + custom sources sorted by label. */
export function buildSidebarSources(
  settings: Settings,
  counts: { builtins?: Partial<Record<BuiltinSidebarSourceId, number>>; custom?: readonly DiscoveredCustomSource[] } = {},
): SidebarSourceSetting[] {
  const display = resolveSidebarSourceDisplay(settings)
  const builtins: SidebarSourceSetting[] = BUILTIN_SIDEBAR_SOURCES.map((spec) => ({
    id: spec.id,
    label: spec.label,
    builtin: true,
    mode: display[spec.id] ?? (Boolean(settings[spec.legacySetting]) ? spec.defaultShownMode : 'hidden'),
    session_count: counts.builtins?.[spec.id] ?? 0,
    legacy_setting: spec.legacySetting,
  }))
  const customById = new Map<CustomSidebarSourceId, SidebarSourceSetting>()
  for (const entry of counts.custom ?? []) {
    customById.set(entry.id, {
      id: entry.id,
      label: entry.label,
      builtin: false,
      mode: display[entry.id] ?? 'grouped',
      session_count: entry.session_count,
    })
  }
  for (const [id, mode] of Object.entries(display)) {
    if (isBuiltinSidebarSourceId(id) || customById.has(id as CustomSidebarSourceId)) continue
    const raw = id.slice('source:'.length)
    const customId = id as CustomSidebarSourceId
    customById.set(customId, {
      id: customId,
      label: normalizeAgentSessionSource(raw).source_label,
      builtin: false,
      mode,
      session_count: 0,
    })
  }
  const custom = [...customById.values()].sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id))
  return [...builtins, ...custom]
}

/** TAL-2159, TAL-3120: whether any built-in or discovered/configured custom outside source is visible; the gateway live stream runs only then. */
export function outsideSourcesShown(settings: Settings, discoveredCustomSources: readonly DiscoveredCustomSource[] = []): boolean {
  return buildSidebarSources(settings, { custom: discoveredCustomSources }).some((entry) => entry.mode !== 'hidden')
}

/** The `bot_name` setting as clients show it: trimmed, "Hermes" when unset or blank. */
export function displayBotName(value: unknown): string {
  return (typeof value === 'string' ? value.trim() : '') || 'Hermes'
}

export function settingsDefaults(opts: { defaultWorkspace: string; botName: string }): Settings {
  return {
    default_workspace: opts.defaultWorkspace,
    onboarding_completed: false,
    send_key: 'enter',
    show_token_usage: false,
    show_quota_chip: false,
    quota_chip_window: 'most_constrained',
    show_sidebar_feedback: false,
    sidebar_quota_sources: [],
    show_conversation_outline: false,
    show_busy_placeholder_hint: true,
    new_chat_on_workspace_switch: false,
    virtualize_transcript: false,
    show_tps: false,
    fade_text_effect: true,
    // TAL-2331, TAL-2341: the Settings › Chat › Tool calls switches and the Live Activity's.
    ...DISPLAY_SETTING_DEFAULTS,
    show_cli_sessions: true,
    show_claude_code_sessions: true,
    show_messaging_sessions: true,
    show_cron_sessions: false,
    show_webhook_sessions: false,
    show_kanban_sessions: false,
    show_previous_messaging_sessions: false,
    sidebar_source_display: {},
    sync_to_insights: false,
    check_for_updates: true,
    summarize_updates_automatically: true,
    auto_apply_updates: false,
    update_channel: 'stable',
    agent_update_channel: 'stable',
    ignore_agent_updates: false,
    continue_interrupted_chats: false,
    tts_enabled: false,
    tts_auto_read: false,
    tts_engine: 'browser',
    tts_voice: '',
    tts_rate: 1.0,
    tts_pitch: 1.0,
    raw_audio_mode: false,
    // TAL-2915: Talk mode's thinking tone; Talaria's own, never the Agent's `voice.thinking_sound`.
    talk_thinking_sound: true,
    theme: 'dark',
    skin: 'default',
    font_size: 'default',
    full_width_chat: false,
    chat_width: 'comfortable',
    session_jump_buttons: false,
    render_user_markdown: false,
    large_text_paste_as_attachment: true,
    project_quick_create_buttons: false,
    structured_code_default_view: 'auto',
    structured_code_auto_tree_lines: 10,
    session_endless_scroll: true,
    chat_activity_display_mode: 'compact_worklog',
    transparent_stream_event_timestamps: true,
    auto_scroll_follow: true,
    worklog_details_expanded_default: false,
    hide_composer_attach: false,
    hide_composer_saved_prompts: false,
    hide_composer_mic: false,
    show_titlebar_profile: false,
    hide_composer_voice_mode: false,
    hide_composer_yolo: false,
    hide_composer_profile: false,
    hide_composer_workspace: false,
    hide_composer_mobile_config: false,
    hide_composer_model: false,
    hide_composer_reasoning: false,
    hide_composer_toolsets: false,
    hide_composer_status: false,
    hide_composer_context: false,
    hide_composer_bg_badge: false,
    pinned_sessions_limit: 3,
    inflight_state_max_sessions: 8,
    inflight_state_max_messages: 24,
    inflight_state_max_tool_calls: 48,
    inflight_state_max_string_chars: 60000,
    inflight_state_max_json_chars: 1500000,
    hidden_tabs: [],
    tab_order: [],
    composer_control_order: [],
    language: 'en',
    bot_name: opts.botName,
    sound_enabled: false,
    rtl: false,
    notifications_enabled: false,
    show_thinking: true,
    simplified_tool_calling: true,
    terminal_auto_expand_on_output: false,
    screen_reader_mode: false,
    workspace_panel_open: false,
    workspace_todos_tab: false,
    chat_task_list: false,
    api_redact_enabled: true,
    dashboard_plugins: {},
    sidebar_density: 'compact',
    auto_title_refresh_every: '0',
    auto_title_timing: 'both',
    default_message_mode: 'steer',
    password_hash: null,
    auth_disabled_acknowledged: false,
    provider_cost_budget: null,
    confirm_external_links: true,
    activity_call_details: true,
    trusted_link_hosts: [],
  }
}

const ENUM_VALUES: Record<string, Set<string>> = {
  // TAL-2160: `shift+enter` sent like `enter`, so new writes of it are refused.
  send_key: new Set(['enter', 'ctrl+enter']),
  sidebar_density: new Set(['compact', 'detailed']),
  quota_chip_window: new Set(QuotaChipWindowSchema.options),
  update_channel: new Set(WebUpdateChannelSchema.options),
  agent_update_channel: new Set(AgentUpdateChannelSchema.options),
  font_size: new Set(['small', 'default', 'large', 'xlarge']),
  chat_width: new Set(['comfortable', 'wide', 'full']),
  auto_title_refresh_every: new Set(['0', '5', '10', '20']),
  auto_title_timing: new Set(AutoTitleTimingSchema.options),
  default_message_mode: new Set(['queue', 'interrupt', 'steer']),
  chat_activity_display_mode: new Set(['compact_worklog', 'transparent_stream', 'hide_all_activity']),
  structured_code_default_view: new Set(['auto', 'on', 'off']),
}
/**
 * TAL-2160: how many pinned chats the sidebar may show; the settings read ships the maximum as `pinned_sessions_limit_max`.
 * A save outside it is refused for every client, like any out-of-range integer.
 */
export const PINNED_SESSIONS_LIMIT_RANGE: [number, number] = [1, 99]
const INT_RANGES: Record<string, [number, number]> = {
  pinned_sessions_limit: PINNED_SESSIONS_LIMIT_RANGE,
  inflight_state_max_sessions: [1, 25],
  inflight_state_max_messages: [1, 100],
  inflight_state_max_tool_calls: [1, 200],
  inflight_state_max_string_chars: [1000, 500000],
  inflight_state_max_json_chars: [100000, 4000000],
  structured_code_auto_tree_lines: [1, 1000],
}
const FLOAT_RANGES: Record<string, [number, number]> = { tts_rate: [0.5, 2.0], tts_pitch: [0.0, 2.0] }
const LANG_RE = /^[a-zA-Z]{2,10}(-[a-zA-Z0-9]{2,8})?$/
const TTS_ENGINE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const LIST_KEYS = new Set(['hidden_tabs', 'tab_order', 'composer_control_order'])

const SIDEBAR_QUOTA_PIN_LIMIT = 2

/** TAL-1870: at most two unique trimmed source ids, in the order given; anything but a list is no pins. */
function normalizeSidebarQuotaSources(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids = value.flatMap((id: unknown) => (typeof id === 'string' && id.trim() ? [id.trim()] : []))
  return [...new Set(ids)].slice(0, SIDEBAR_QUOTA_PIN_LIMIT)
}

/** TAL-1870: the pins a quota read lists, in pinned order, and whether another fits. An unlisted pin neither shows nor counts, unless the read cannot vouch for its list. */
export function sidebarQuotaProjection(pins: unknown, sources: unknown, authoritative: boolean): { sidebar_source_ids: string[]; sidebar_can_pin: boolean } {
  const listed = new Set((Array.isArray(sources) ? sources as { source_id?: unknown }[] : []).map((s) => s.source_id))
  const sidebar_source_ids = normalizeSidebarQuotaSources(pins).filter((id) => !authoritative || listed.has(id))
  return { sidebar_source_ids, sidebar_can_pin: sidebar_source_ids.length < SIDEBAR_QUOTA_PIN_LIMIT }
}

/**
 * TAL-2172: the composer controls Settings › Chat draws, each with the value of its key that shows it: a `hide_composer_*`
 * key shows its control while false, `show_quota_chip` (off by default, TAL-2151) while true.
 */
const COMPOSER_CONTROL_SHOWN_WHEN: Readonly<Record<string, boolean>> = {
  hide_composer_attach: false, hide_composer_model: false, hide_composer_reasoning: false, hide_composer_profile: false, hide_composer_workspace: false,
  hide_composer_toolsets: false, show_quota_chip: true, hide_composer_context: false, hide_composer_mic: false, hide_composer_yolo: false,
}

/** TAL-2172: how many of those controls the composer shows, for the Composer group's header. */
export function composerControlCount(settings: Record<string, unknown>): { composer_controls_shown: number; composer_controls_total: number } {
  const keys = Object.entries(COMPOSER_CONTROL_SHOWN_WHEN)
  return { composer_controls_shown: keys.filter(([key, shows]) => (settings[key] === true) === shows).length, composer_controls_total: keys.length }
}

/** TAL-2175: the sidebar destinations `hidden_tabs` can hide; Chat and Settings are fixed, and other ids (legacy `logs`, `profiles`, `workspaces`) hide nothing. */
const SIDEBAR_HIDEABLE_DESTINATIONS: ReadonlySet<string> = new Set(['tasks', 'kanban', 'skills', 'memory', 'insights', 'groups', 'todos', 'decisions'])
/** TAL-2175: the sidebar's buttons a setting shows while true (TAL-1588 Feedback, TAL-2099 profile switcher). */
const SIDEBAR_BUTTON_KEYS = ['show_sidebar_feedback', 'show_titlebar_profile'] as const

/** TAL-2175, TAL-3120: how many sidebar items and outside chats are shown, for Settings › Navigation's Sidebar and Chats from outside Talaria headers. */
export function navigationCounts(settings: Record<string, unknown>, sidebarSources?: readonly SidebarSourceSetting[]): { sidebar_items_shown: number; sidebar_items_total: number; outside_chats_shown: number; outside_chats_total: number } {
  const hidden = new Set(Array.isArray(settings.hidden_tabs) ? settings.hidden_tabs.filter((id) => SIDEBAR_HIDEABLE_DESTINATIONS.has(id as string)) : [])
  const buttonsShown = SIDEBAR_BUTTON_KEYS.filter((key) => settings[key] === true).length
  const sources = sidebarSources ?? buildSidebarSources(settings)
  return {
    sidebar_items_shown: SIDEBAR_HIDEABLE_DESTINATIONS.size - hidden.size + buttonsShown,
    sidebar_items_total: SIDEBAR_HIDEABLE_DESTINATIONS.size + SIDEBAR_BUTTON_KEYS.length,
    outside_chats_shown: sources.filter((entry) => entry.mode !== 'hidden').length,
    outside_chats_total: sources.length,
  }
}

/** Python `int(v)`: ints, whole floats, and decimal strings; booleans count as 0/1. */
function pyInt(v: unknown): number | null {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null
  if (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v)) return Number.parseInt(v, 10)
  return null
}
function pyFloat(v: unknown): number | null {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') return v
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v)
  return null
}
/** Python truthiness for the `bool(v)` coercion. */
export function pyBool(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === 'object') return Object.keys(v).length > 0
  return Boolean(v)
}

function normalizeAppearance(theme: unknown, skin: unknown): [string, string] {
  const rawTheme = typeof theme === 'string' ? theme.trim().toLowerCase() : ''
  const rawSkin = typeof skin === 'string' ? skin.trim().toLowerCase() : ''
  return [SETTINGS_THEME_VALUES.has(rawTheme) ? rawTheme : 'dark', SETTINGS_SKIN_VALUES.has(rawSkin) ? rawSkin : 'default']
}

export function coerceProviderCostBudget(value: unknown): number | null {
  const f = pyFloat(value)
  if (f === null || !Number.isFinite(f)) return null
  const rounded = Math.round(f * 100) / 100
  if (!(rounded > 0 && rounded < 1e9)) return null
  return rounded
}

/** TAL-411: the quota urgency thresholds, one set per profile; the App's former defaults and stepper ranges. */
export interface QuotaThresholds {
  warning_remaining_percent: number
  critical_remaining_percent: number
  pace_tolerance_percent: number
  pace_warning_burn_rate_percent: number
  pace_critical_burn_rate_percent: number
  pace_minimum_elapsed_hours: number
}
export const QUOTA_THRESHOLD_DEFAULTS: QuotaThresholds = {
  warning_remaining_percent: 25, critical_remaining_percent: 10, pace_tolerance_percent: 3,
  pace_warning_burn_rate_percent: 125, pace_critical_burn_rate_percent: 175, pace_minimum_elapsed_hours: 12,
}
const QUOTA_THRESHOLD_RANGES: Record<keyof QuotaThresholds, [number, number]> = {
  warning_remaining_percent: [1, 99], critical_remaining_percent: [0, 99], pace_tolerance_percent: [0, 25],
  pace_warning_burn_rate_percent: [100, 300], pace_critical_burn_rate_percent: [100, 400], pace_minimum_elapsed_hours: [0, 72],
}
/** settings.json key of the per-profile sets; `/api/settings` answers the request profile's set as `provider_quota_thresholds`. */
export const QUOTA_THRESHOLDS_BY_PROFILE_KEY = 'provider_quota_thresholds_by_profile'
export const KANBAN_PINS_BY_PROFILE_KEY = 'kanban_pinned_boards_by_profile'
/** TAL-1857: settings.json key of each profile's model favorites; a profile without an entry has never saved any. */
export const MODEL_FAVORITES_BY_PROFILE_KEY = 'model_favorites_by_profile'
export const HIDDEN_MODELS_BY_PROFILE_KEY = 'model_hidden_by_profile'
/** TAL-2854: settings.json key of the ElevenLabs voice names search showed, by voice ID (IDs are global, not per profile). */
export const TTS_VOICE_NAMES_KEY = 'tts_voice_names'
const TTS_VOICE_NAMES_MAX = 50
const sameFavorite = (a: ModelFavorite, b: ModelFavorite): boolean => a.provider_id === b.provider_id && a.model === b.model

/**
 * `patch`'s numbers over `base`, each rounded and clamped to its range (TAL-2136); anything but a finite number keeps `base`'s.
 * Critical never sits below warning (remaining) or under it (burn rate).
 */
export function mergeQuotaThresholds(base: QuotaThresholds, patch: unknown): QuotaThresholds {
  const next = { ...base }
  if (typeof patch === 'object' && patch !== null && !Array.isArray(patch)) {
    for (const [key, [min, max]] of Object.entries(QUOTA_THRESHOLD_RANGES) as [keyof QuotaThresholds, [number, number]][]) {
      const value = (patch as Settings)[key]
      if (typeof value === 'number' && Number.isFinite(value)) next[key] = Math.min(max, Math.max(min, Math.round(value)))
    }
  }
  next.critical_remaining_percent = Math.min(next.critical_remaining_percent, next.warning_remaining_percent)
  next.pace_critical_burn_rate_percent = Math.max(next.pace_critical_burn_rate_percent, next.pace_warning_burn_rate_percent)
  return next
}

function settingsByProfile(settings: Settings, key: string): Settings {
  const stored = settings[key]
  return typeof stored === 'object' && stored !== null && !Array.isArray(stored) ? { ...(stored as Settings) } : {}
}

export interface SettingsHooks {
  hashPassword?: (password: string) => Promise<string>
  /** Awaited before the save resolves; `sessionCookie` is the saving request's session, which stays signed in. */
  onPasswordChanged?: (sessionCookie: string | null) => void | Promise<void>
  defaultModel?: () => string
  defaultModelProvider?: () => string | undefined
}

interface SaveOptions {
  profile?: string
  /** The saving request's session cookie, kept when a password change signs out every other session (TAL-2209). */
  sessionCookie?: string | null
}

export interface SettingsStoreOptions {
  documents: DocumentBackend
  env: Env
  stateDir: string
  defaultWorkspace: string
  botName: string
  hooks?: SettingsHooks
  log?: (line: string) => void
}

export class SettingsStore {
  private readonly documents: DocumentBackend
  hooks: SettingsHooks
  /** Incremented on every successful save so callers can detect changes cheaply. */
  writeVersion = 0
  private readonly env: Env
  private readonly stateDir: string
  defaultWorkspace: string
  private readonly botName: string
  private cache: Settings = {}
  private cacheVersion = 0
  private snapshot?: { raw: Settings; version: number; workspace: string; value: Settings }

  constructor(opts: SettingsStoreOptions) {
    this.documents = opts.documents
    this.env = opts.env
    this.stateDir = opts.stateDir
    this.defaultWorkspace = opts.defaultWorkspace
    this.botName = opts.botName
    this.hooks = opts.hooks ?? {}
  }

  defaults(): Settings {
    return settingsDefaults({ defaultWorkspace: this.defaultWorkspace, botName: this.botName })
  }

  /** The profile's quota thresholds, defaults filled in. */
  async quotaThresholds(profile: string): Promise<QuotaThresholds> {
    return mergeQuotaThresholds(QUOTA_THRESHOLD_DEFAULTS, settingsByProfile(await this.readRaw(), QUOTA_THRESHOLDS_BY_PROFILE_KEY)[profile])
  }

  /** Each request reads its profile's saved order; older Stable versions ignore the additive map. */
  async kanbanPins(profile: string): Promise<string[]> {
    const stored = settingsByProfile(await this.readRaw(), KANBAN_PINS_BY_PROFILE_KEY)[profile]
    const parsed = KanbanPinnedBoardsSchema.safeParse(stored)
    return parsed.success ? [...new Set(parsed.data)] : []
  }

  /** TAL-1857: the profile's favorites in starred order, or `null` while it has never saved any. */
  async modelFavorites(profile: string): Promise<ModelFavorite[] | null> {
    return this.favoritesIn(await this.readRaw(), profile)
  }

  /** TAL-1857: star or unstar one model; concurrent writes for other models all persist. Returns the profile's list. */
  async setModelFavorite(profile: string, favorite: ModelFavorite, on: boolean): Promise<ModelFavorite[]> {
    return this.updateModelPreferences(profile, MODEL_FAVORITES_BY_PROFILE_KEY, (list) => {
      const current = list ?? []
      if (!on) return current.filter((f) => !sameFavorite(f, favorite))
      if (current.some((f) => sameFavorite(f, favorite))) return current
      if (current.length >= MODEL_FAVORITES_MAX) throw new RangeError(`A profile keeps at most ${String(MODEL_FAVORITES_MAX)} favorite models`)
      return [...current, { provider_id: favorite.provider_id, model: favorite.model }]
    })
  }

  /** TAL-1857: write `favorites` only while the profile has never saved any; a later import changes nothing. */
  async importModelFavorites(profile: string, favorites: ModelFavorite[]): Promise<{ imported: boolean; favorites: ModelFavorite[] }> {
    let imported = false
    const result = await this.updateModelPreferences(profile, MODEL_FAVORITES_BY_PROFILE_KEY, (list) => {
      // Set per attempt: a revision retry that finds another server's list reports that import as not ours.
      imported = list === null
      if (list !== null) return list
      return favorites.reduce<ModelFavorite[]>((out, f) => (out.some((o) => sameFavorite(o, f)) ? out : [...out, { provider_id: f.provider_id, model: f.model }]), [])
    })
    return { imported, favorites: result }
  }

  async hiddenModels(profile: string): Promise<ModelFavorite[]> {
    return this.favoritesIn(await this.readRaw(), profile, HIDDEN_MODELS_BY_PROFILE_KEY) ?? []
  }

  async setModelHidden(profile: string, model: ModelFavorite, hidden: boolean): Promise<ModelFavorite[]> {
    return this.updateModelPreferences(profile, HIDDEN_MODELS_BY_PROFILE_KEY, (list) => {
      const current = list ?? []
      if (!hidden) return current.filter((entry) => !sameFavorite(entry, model))
      if (current.some((entry) => sameFavorite(entry, model))) return current
      if (current.length >= MODEL_FAVORITES_MAX) throw new RangeError(`A profile keeps at most ${String(MODEL_FAVORITES_MAX)} hidden models`)
      return [...current, { provider_id: model.provider_id, model: model.model }]
    })
  }

  /** TAL-2854: the name voice search showed for `voiceId`, or null when it was never picked from search. */
  async voiceName(voiceId: string): Promise<string | null> {
    const name = settingsByProfile(await this.readRaw(), TTS_VOICE_NAMES_KEY)[voiceId]
    return typeof name === 'string' ? name : null
  }

  /** TAL-2854: remember (or, with `null`, forget) a picked voice's name; the newest 50 are kept. */
  rememberVoiceName(voiceId: string, name: string | null): Promise<void> {
    return withDocumentQueue(this.documents, 'settings', 'settings', async () => {
      for (let attempt = 0; ; attempt += 1) {
        const record = await this.documents.get('settings', 'settings')
        const raw = record?.value && typeof record.value === 'object' && !Array.isArray(record.value) ? { ...(record.value as Settings) } : {}
        const names = settingsByProfile(raw, TTS_VOICE_NAMES_KEY)
        if ((names[voiceId] ?? null) === name) return
        Reflect.deleteProperty(names, voiceId)
        if (name !== null) names[voiceId] = name
        raw[TTS_VOICE_NAMES_KEY] = Object.fromEntries(Object.entries(names).slice(-TTS_VOICE_NAMES_MAX))
        try { await this.writeSettings(raw, record?.revision ?? null); return }
        catch (error) { if (error instanceof RevisionConflict && attempt < 1) continue; throw error }
      }
    })
  }

  private favoritesIn(raw: Settings, profile: string, key = MODEL_FAVORITES_BY_PROFILE_KEY): ModelFavorite[] | null {
    const byProfile = settingsByProfile(raw, key)
    if (!Object.hasOwn(byProfile, profile)) return null
    const parsed = (key === HIDDEN_MODELS_BY_PROFILE_KEY ? HiddenModelsSchema : ModelFavoritesSchema).safeParse(byProfile[profile])
    return parsed.success ? parsed.data ?? [] : []
  }

  /** One profile's favorites, read and rewritten under the settings queue so no other key or profile changes. */
  private updateModelPreferences(profile: string, key: string, next: (list: ModelFavorite[] | null) => ModelFavorite[]): Promise<ModelFavorite[]> {
    return withDocumentQueue(this.documents, 'settings', 'settings', async () => {
      for (let attempt = 0; ; attempt += 1) {
        const record = await this.documents.get('settings', 'settings')
        const raw = record?.value && typeof record.value === 'object' && !Array.isArray(record.value) ? { ...(record.value as Settings) } : {}
        const before = this.favoritesIn(raw, profile, key)
        const list = next(before)
        if (before !== null && list === before) return list
        raw[key] = { ...settingsByProfile(raw, key), [profile]: list }
        try { await this.writeSettings(raw, record?.revision ?? null) }
        catch (error) { if (error instanceof RevisionConflict && attempt < 1) continue; throw error }
        return list
      }
    })
  }

  /** Sync policies use the last loaded server snapshot; request handlers and writes refresh through the async port. */
  peek(): Settings {
    if (this.snapshot?.raw !== this.cache || this.snapshot.version !== this.cacheVersion || this.snapshot.workspace !== this.defaultWorkspace) {
      this.snapshot = { raw: this.cache, version: this.cacheVersion, workspace: this.defaultWorkspace, value: this.fromRaw(this.cache, false) }
    }
    return this.snapshot.value
  }

  /** Read one normalized policy without resolving the Agent's model defaults. */
  peekValue(key: string): unknown { return this.peek()[key] }

  async readRaw(opts: { strict?: boolean } = {}): Promise<Settings> {
    try {
      const record = await this.documents.get('settings', 'settings')
      const loaded = record ? record.value : {}
      if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded)) throw new Error('Settings must contain an object')
      this.cache = loaded as Settings
      this.cacheVersion += 1
      return structuredClone(this.cache)
    } catch (error) {
      this.cache = {}
      this.cacheVersion += 1
      if (opts.strict) throw error
      return {}
    }
  }

  async load(): Promise<Settings> { return this.fromRaw(await this.readRaw()) }

  private fromRaw(stored: Settings, modelDefaults = true): Settings {
    const settings = this.defaults()
    for (const [k, v] of Object.entries(stored)) {
      if (LEGACY_DROP_KEYS.has(k) || k === PERSISTED_SPEECH_KEYS_FIELD || k === AGENT_UPDATE_TRACK_KEY) continue
      settings[k] = v
    }
    settings.trusted_link_hosts = normalizeTrustedLinkHosts(settings.trusted_link_hosts)
    settings.sidebar_quota_sources = normalizeSidebarQuotaSources(settings.sidebar_quota_sources)
    settings.sidebar_source_display = resolveSidebarSourceDisplay(settings)
    settings.agent_update_channel = resolveAgentUpdateChannel(stored)
    const hasStoredAppearance = 'theme' in stored || 'skin' in stored
    ;[settings.theme, settings.skin] = normalizeAppearance(
      hasStoredAppearance ? stored.theme : settings.theme,
      hasStoredAppearance ? stored.skin : settings.skin,
    )
    if (modelDefaults) {
      settings.default_model = this.hooks.defaultModel?.() ?? ''
      const provider = this.hooks.defaultModelProvider?.()
      if (provider) settings.default_model_provider = provider
    } else {
      // Hooks remain live across profile/config changes, but policy readers never invoke them.
      Object.defineProperties(settings, {
        default_model: { enumerable: true, configurable: true, get: () => this.hooks.defaultModel?.() ?? '' },
        default_model_provider: { enumerable: true, configurable: true, get: () => this.hooks.defaultModelProvider?.() || stored.default_model_provider },
      })
    }
    return settings
  }

  private storedChosenKeys(stored: Settings): Set<string> {
    return new Set([...CHOSEN_ONLY_KEYS].filter((k) => k in stored))
  }

  private payloadForWrite(settings: Settings, chosenKeys: Set<string>): Settings {
    const persisted: Settings = {}
    for (const [k, v] of Object.entries(settings)) if (k !== 'default_model' && k !== PERSISTED_SPEECH_KEYS_FIELD && k !== AGENT_UPDATE_TRACK_KEY) persisted[k] = v
    for (const key of CHOSEN_ONLY_KEYS) if (!chosenKeys.has(key)) Reflect.deleteProperty(persisted, key)
    const agentTrack = normalizeAgentChannel(persisted.agent_update_channel)
    persisted.agent_update_channel = legacyStableAgentChannel(agentTrack)
    if (agentTrack !== 'stable') persisted[AGENT_UPDATE_TRACK_KEY] = agentTrack
    return { ...persisted, ...stableCompatMarkers(persisted) }
  }

  private async writeSettings(persisted: Settings, expected: string | null): Promise<void> {
    await this.documents.put('settings', 'settings', persisted, expected)
    this.cache = structuredClone(persisted)
    this.cacheVersion += 1
    this.writeVersion += 1
  }

  /** Save a patch, ignoring unknown keys and invalid values. `provider_quota_thresholds` patches `profile`'s set. Returns the merged settings. */
  async save(input: Settings, opts: SaveOptions = {}): Promise<Settings> {
    const settings: Settings = { ...input }
    // Preserve request intent and hash once before retrying revisioned reads and writes.
    const rawPw = settings._set_password
    delete settings._set_password
    const clearPw = settings._clear_password
    delete settings._clear_password
    let newPasswordHash: string | null = null
    if (typeof rawPw === 'string' && rawPw.trim()) {
      if (!this.hooks.hashPassword) throw new Error('password hashing is not wired')
      newPasswordHash = await this.hooks.hashPassword(rawPw.trim())
    }
    // Hash first: a slow password hash holds no other save behind the document queue.
    return withDocumentQueue(this.documents, 'settings', 'settings', () => this.applySave(settings, clearPw, newPasswordHash, opts))
  }

  private async applySave(settings: Settings, clearPw: unknown, newPasswordHash: string | null, opts: SaveOptions): Promise<Settings> {
    for (let attempt = 0; ; attempt += 1) {
      let record
      try { record = await this.documents.get('settings', 'settings') }
      catch (error) { if (!(error instanceof InvalidDocument)) throw error; record = { value: {}, revision: error.revision } }
      const raw = record?.value && typeof record.value === 'object' && !Array.isArray(record.value) ? record.value as Settings : {}
      const storedChosenKeys = this.storedChosenKeys(raw)
      const current = this.fromRaw(raw)
      const appliedChosenKeys = new Set<string>()
      const allowed = new Set(Object.keys(this.defaults()))
      for (const k of ['password_hash', 'default_model', 'simplified_tool_calling']) allowed.delete(k)
      const composerKeys = new Set([...allowed].filter((k) => k.startsWith('hide_composer_')))

      if (!('worklog_details_expanded_default' in settings) && 'activity_feed_expanded_default' in settings) {
        settings.worklog_details_expanded_default = settings.activity_feed_expanded_default
      }
      delete settings.activity_feed_expanded_default
      if (!('default_message_mode' in settings) && 'busy_input_mode' in settings) settings.default_message_mode = settings.busy_input_mode
      delete settings.busy_input_mode
      delete settings.simplified_tool_calling

      let pendingTheme = current.theme
      let pendingSkin = current.skin
      let passwordChanged = false
      if (newPasswordHash !== null) {
        current.password_hash = newPasswordHash
        passwordChanged = true
      }
      if (pyBool(clearPw)) {
        current.password_hash = null
        passwordChanged = true
      }
      const dashboardPlugins = settings.dashboard_plugins
      if (dashboardPlugins && typeof dashboardPlugins === 'object' && !Array.isArray(dashboardPlugins)) {
        const currentDash = current.dashboard_plugins
        // A malformed stored value (null, string, array) is replaced, so the patch is never silently dropped.
        const merged = (currentDash && typeof currentDash === 'object' && !Array.isArray(currentDash) ? currentDash : {}) as Record<string, boolean>
        for (const [k, v] of Object.entries(dashboardPlugins as Record<string, unknown>)) merged[k] = pyBool(v)
        current.dashboard_plugins = merged
      }
      // TAL-3120: two-way sync between `sidebar_source_display` and legacy `show_*_sessions` booleans.
      const storedSourceDisplay = normalizeSidebarSourceDisplay(current.sidebar_source_display)
      const nextSourceDisplay = resolveSidebarSourceDisplay(current)
      const priorShownModes = normalizePriorShownModes(raw[SIDEBAR_SOURCE_PRIOR_MODE_KEY])
      for (const spec of BUILTIN_SIDEBAR_SOURCES) {
        const existingMode = nextSourceDisplay[spec.id]
        const storedMode = storedSourceDisplay[spec.id]
        if (existingMode === 'grouped' || existingMode === 'inline') priorShownModes[spec.id] = existingMode
        else if (storedMode === 'grouped' || storedMode === 'inline') priorShownModes[spec.id] = storedMode
      }
      const explicitSourceDisplayKeys = new Set<string>()
      const sourceDisplayPatch = settings.sidebar_source_display
      if (sourceDisplayPatch && typeof sourceDisplayPatch === 'object' && !Array.isArray(sourceDisplayPatch)) {
        for (const [k, v] of Object.entries(sourceDisplayPatch as Record<string, unknown>)) {
          if (!isValidSidebarSourceId(k) || !isSidebarDisplayMode(v)) continue
          nextSourceDisplay[k] = v
          explicitSourceDisplayKeys.add(k)
          if (isBuiltinSidebarSourceId(k)) {
            current[BUILTIN_SIDEBAR_SOURCE_BY_ID[k].legacySetting] = v !== 'hidden'
            if (v !== 'hidden') priorShownModes[k] = v
          }
        }
      }
      const legacySourceSpecByKey = new Map<string, BuiltinSidebarSourceSpec>(BUILTIN_SIDEBAR_SOURCES.map((spec) => [spec.legacySetting, spec]))
      for (const [k, rawValue] of Object.entries(settings)) {
        let v: unknown = rawValue
        if (['auto_apply_updates', 'summarize_updates_automatically', 'continue_interrupted_chats'].includes(k) && typeof v !== 'boolean') continue
        if (k === 'kanban_pinned_boards' && opts.profile !== undefined) {
          const parsed = KanbanPinnedBoardsSchema.safeParse(v)
          if (parsed.success) current[KANBAN_PINS_BY_PROFILE_KEY] = { ...settingsByProfile(current, KANBAN_PINS_BY_PROFILE_KEY), [opts.profile]: [...new Set(parsed.data)] }
          continue
        }
        if (k === 'provider_quota_thresholds' && opts.profile !== undefined) {
          const byProfile = settingsByProfile(current, QUOTA_THRESHOLDS_BY_PROFILE_KEY)
          byProfile[opts.profile] = mergeQuotaThresholds(mergeQuotaThresholds(QUOTA_THRESHOLD_DEFAULTS, byProfile[opts.profile]), v)
          current[QUOTA_THRESHOLDS_BY_PROFILE_KEY] = byProfile
          continue
        }
        // TAL-1828: no default, so `settings.json` gains the key only once Group Chat limits are edited.
        if (k === 'group_discussion_restart_baseline') { current[k] = v; continue }
        if (k === 'dashboard_plugins' || k === 'sidebar_source_display' || !allowed.has(k)) continue
        const legacySourceSpec = legacySourceSpecByKey.get(k)
        if (legacySourceSpec) {
          if (explicitSourceDisplayKeys.has(legacySourceSpec.id)) continue
          const on = pyBool(v)
          current[k] = on
          if (!on) {
            nextSourceDisplay[legacySourceSpec.id] = 'hidden'
          } else {
            const currentMode = nextSourceDisplay[legacySourceSpec.id]
            const restored = currentMode === 'grouped' || currentMode === 'inline'
              ? currentMode
              : (priorShownModes[legacySourceSpec.id] ?? legacySourceSpec.defaultShownMode)
            nextSourceDisplay[legacySourceSpec.id] = restored
            priorShownModes[legacySourceSpec.id] = restored
          }
          continue
        }
        if (k === 'theme') {
          if (typeof v === 'string' && v.trim()) pendingTheme = v
          continue
        }
        if (k === 'skin') {
          if (typeof v === 'string' && v.trim()) pendingSkin = v
          continue
        }
        if (k === 'agent_update_channel') {
          const normalized = parseAgentChannelInput(v)
          if (normalized === null) continue
          v = normalized
        }
        const enumValues = ENUM_VALUES[k]
        if (enumValues && !(typeof v === 'string' && enumValues.has(v))) continue
        const intRange = INT_RANGES[k]
        if (intRange) {
          const n = pyInt(v)
          if (n === null || n < intRange[0] || n > intRange[1]) continue
          v = n
        }
        const floatRange = FLOAT_RANGES[k]
        if (floatRange) {
          const f = pyFloat(v)
          if (f === null || !Number.isFinite(f) || f < floatRange[0] || f > floatRange[1]) continue
          v = f
        }
        if (k === 'tts_engine') {
          if (typeof v !== 'string') continue
          v = v.trim()
          if (!TTS_ENGINE_RE.test(v as string)) continue
        }
        if (k === 'tts_voice' && (typeof v !== 'string' || v.length > 200 || v.includes('\0'))) continue
        if (k === 'language' && (typeof v !== 'string' || !LANG_RE.test(v))) continue
        if (LIST_KEYS.has(k)) {
          if (!Array.isArray(v)) continue
          const seen = new Set<string>()
          const cleaned: string[] = []
          for (const item of v) {
            if (typeof item !== 'string') continue
            const s = item.trim()
            if (!s || seen.has(s)) continue
            if ((k === 'hidden_tabs' || k === 'tab_order') && (s === 'chat' || s === 'settings')) continue
            if (k === 'composer_control_order' && !composerKeys.has(s)) continue
            seen.add(s)
            cleaned.push(s)
          }
          v = cleaned
        }
        if (k === 'trusted_link_hosts') {
          if (!Array.isArray(v)) continue
          v = normalizeTrustedLinkHosts(v)
        }
        if (k === 'sidebar_quota_sources') {
          if (!Array.isArray(v)) continue
          v = normalizeSidebarQuotaSources(v)
        }
        if (k === 'provider_cost_budget') {
          if (v === null || v === undefined || v === '') { current[k] = null; continue }
          const budget = coerceProviderCostBudget(v)
          if (budget === null) continue
          current[k] = budget
          continue
        }
        if (typeof this.defaults()[k] === 'boolean') v = pyBool(v)
        current[k] = v
        if (CHOSEN_ONLY_KEYS.has(k)) appliedChosenKeys.add(k)
      }
      current.sidebar_source_display = nextSourceDisplay
      if (Object.keys(priorShownModes).length) current[SIDEBAR_SOURCE_PRIOR_MODE_KEY] = priorShownModes
      ;[current.theme, current.skin] = normalizeAppearance(pendingTheme, pendingSkin)
      current.default_workspace = resolveDefaultWorkspace(typeof current.default_workspace === 'string' ? current.default_workspace : null, { env: this.env, stateDir: this.stateDir })
      const chosenKeys = new Set([...storedChosenKeys, ...appliedChosenKeys])
      try { await this.writeSettings(this.payloadForWrite(current, chosenKeys), record?.revision ?? null) }
      catch (error) { if (error instanceof RevisionConflict && attempt < 1) continue; throw error }
      if (passwordChanged) await this.hooks.onPasswordChanged?.(opts.sessionCookie ?? null)
      this.defaultWorkspace = current.default_workspace as string
      current.default_model = this.hooks.defaultModel?.() ?? ''
      return current
    }
  }

  /**
   * Startup reconciliation (Python module-level block): a stored
   * `default_workspace` wins over discovery unless the env override is set, and
   * a stale stored value is rewritten once.
   */
  async applyStartupWorkspace(): Promise<void> {
    const record = await this.documents.get('settings', 'settings').catch(() => null)
    if (!record) return
    const startup = await this.load()
    if (!this.env.TALARIA_WEB_DEFAULT_WORKSPACE) {
      this.defaultWorkspace = resolveDefaultWorkspace(typeof startup.default_workspace === 'string' ? startup.default_workspace : null, { env: this.env, stateDir: this.stateDir })
    }
    delete startup.default_model
    if (startup.default_workspace !== this.defaultWorkspace) {
      startup.default_workspace = this.defaultWorkspace
      try {
        await this.writeSettings(this.payloadForWrite(startup, this.storedChosenKeys(await this.readRaw())), record.revision)
      } catch {
        /* best effort, matches Python */
      }
    }
  }
}
