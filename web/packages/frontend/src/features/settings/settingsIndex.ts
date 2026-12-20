import { m } from '../../paraglide/messages.js'
import type { ChatPage, SettingsSection, ToolsTab } from '../../schemas/url'
import { SIDEBAR_DESTINATIONS } from '../../shell/nav'
import { COMPOSER_CONTROLS, composerControlId } from './composerControls'

/**
 * Where a setting is stored (`docs/design-system.md` §11): `device` in this browser, `interface` in the server's
 * `settings.json`, `profile` in the active profile's home or a per-profile setting, `server` for every profile.
 */
export type SettingScope = 'device' | 'interface' | 'profile' | 'server'

/**
 * TAL-2086: one Settings row. `label` and `group` are the message functions the row and its `SettingsGroup` render; `id` is
 * its control's. A row shown only under a condition names in `shownWith` the control on its page that shows it, or the
 * nearest row beside it, so a jump to it while hidden lands there.
 */
/** TAL-2136, TAL-2138: a page under a section with its own route: Providers › Quota alerts, and Chat's sub-pages. */
export type SettingsPage = 'quota-alerts' | ChatPage

export interface SettingsIndexEntry { section: SettingsSection; tab?: ToolsTab; group: () => string; id: string; label: () => string; scope: SettingScope; shownWith?: string; /** TAL-2135: the row sits on each listed item's own page (a provider's), so a jump lands on the group that lists them. */ item?: true; /** TAL-2136, TAL-2138: the row sits on this page under its section. */ page?: SettingsPage; /** TAL-2343: the row is a toggle on this component's drawing, which counts as one row of its group (design-system §11). */ drawing?: 'composer' | 'sidebar' }

type Row = readonly [id: string, label: () => string, shownWith?: string]
const rows = (section: SettingsSection, group: () => string, scope: SettingScope, list: readonly Row[], tab?: ToolsTab): SettingsIndexEntry[] =>
  list.map(([id, label, shownWith]) => ({ section, group, id, label, scope, ...(tab ? { tab } : {}), ...(shownWith ? { shownWith } : {}) }))
/** TAL-2136, TAL-2138: each page's title, which the link that opens it and its rows' search results name. */
export const PAGE_TITLE: Record<SettingsPage, () => string> = { 'quota-alerts': m.providers_quota_alerts, 'workspace-panel': m.settings_group_workspace_panel, 'tool-calls': m.settings_page_tool_calls, advanced: m.settings_page_advanced }
const onPage = (page: SettingsPage, entries: SettingsIndexEntry[]) => entries.map((entry) => ({ ...entry, page }))
const drawn = (drawing: NonNullable<SettingsIndexEntry['drawing']>, entries: SettingsIndexEntry[]) => entries.map((entry) => ({ ...entry, drawing }))
/** TAL-3243: the image or video generation model row's control id. */
export const mediaModelRowId = (kind: 'image' | 'video') => `media-model-${kind}`
/** A `SettingToggle`'s default control id. */
const key = (settingKey: string) => `settings-${settingKey}`

/** TAL-2086: every static Settings row, in page order. Rows that belong to one listed item (a provider, plugin, MCP server, quota source, profile) are not settings of the page and are left out. */
export const SETTINGS_INDEX: readonly SettingsIndexEntry[] = [
  ...rows('appearance', m.settings_label_theme, 'device', [['themePickerGrid', m.settings_label_theme]]),
  ...rows('appearance', m.settings_label_skin, 'device', [['skinPickerGrid', m.settings_label_skin]]),
  ...rows('appearance', m.settings_group_text_layout, 'interface', [['fontSizePickerGrid', m.settings_label_font_size], ['chatWidthPickerGrid', m.settings_label_chat_width]]),
  ...rows('appearance', m.settings_label_language, 'interface', [['settingsLanguage', m.settings_label_language]]),
  ...rows('appearance', m.settings_label_language, 'device', [['settingsRtl', m.settings_label_rtl]]),
  // TAL-2138: the composer controls are toggles on the drawing of the composer, in its order.
  ...drawn('composer', rows('chat', m.settings_group_composer, 'interface', COMPOSER_CONTROLS.map((c) => [composerControlId(c.key), c.name] as const))),
  ...rows('chat', m.settings_group_composer, 'interface', [
    ['settingsSendKey', m.settings_label_send_key], ['settingsDefaultMessageMode', m.settings_label_default_message_mode],
    [key('large_text_paste_as_attachment'), m.settings_label_large_text_paste_as_attachment],
  ]),
  ...rows('chat', m.settings_group_transcript, 'interface', [
    ['settingsChatActivityDisplayMode', m.settings_label_chat_activity_display_mode], [key('worklog_details_expanded_default'), m.settings_label_worklog_details_expanded_default],
    [key('render_user_markdown'), m.settings_label_render_user_markdown], [key('show_token_usage'), m.settings_label_token_usage],
    [key('auto_scroll_follow'), m.settings_label_auto_scroll_follow], [key('show_conversation_outline'), m.settings_label_conversation_outline],
    [key('chat_task_list'), m.settings_label_chat_task_list],    [key('session_jump_buttons'), m.settings_label_session_jump_buttons],
  ]),
  ...onPage('workspace-panel', [
    ...rows('chat', m.settings_group_panel, 'interface', [
      [key('workspace_panel_open'), m.settings_label_workspace_panel_open], [key('workspace_todos_tab'), m.settings_label_workspace_todos_tab],
      [key('new_chat_on_workspace_switch'), m.settings_label_new_chat_on_workspace_switch],
    ]),
    ...rows('chat', m.terminal_title, 'interface', [[key('terminal_auto_expand_on_output'), m.settings_label_terminal_auto_expand], [key('screen_reader_mode'), m.settings_label_terminal_screen_reader]]),
  ]),
  // TAL-2341: how tool calls show, which the server applies.
  ...onPage('tool-calls', [
    ...rows('chat', m.settings_group_tool_rows, 'interface', [
      [key('formatted_tool_results'), m.settings_label_formatted_tool_results], [key('inline_tool_media'), m.settings_label_inline_tool_media],
      [key('tool_row_outcomes'), m.settings_label_tool_row_outcomes], [key('merge_repeated_tool_calls'), m.settings_label_merge_repeated_tool_calls],
      [key('live_tool_progress'), m.settings_label_live_tool_progress], [key('show_tool_lookups'), m.settings_label_show_tool_lookups],
    ]),
    ...rows('chat', m.settings_group_around_chat, 'interface', [[key('status_chip_current_action'), m.settings_label_status_chip_current_action], [key('turn_summary'), m.settings_label_turn_summary], [key('explain_approvals'), m.settings_label_explain_approvals]]),
  ]),
  ...onPage('advanced', [
    ...rows('chat', m.settings_group_transcript, 'interface', [
      [key('show_busy_placeholder_hint'), m.settings_label_busy_placeholder_hint], [key('transparent_stream_event_timestamps'), m.settings_label_transparent_stream_event_timestamps],
      [key('fade_text_effect'), m.settings_label_fade_text_effect], [key('show_tps'), m.settings_label_token_speed],
      [key('virtualize_transcript'), m.settings_label_virtualize_transcript], [key('session_endless_scroll'), m.settings_label_session_endless_scroll],
      ['settingsAutoTitleTiming', m.settings_label_auto_title_timing], ['settingsAutoTitleRefresh', m.settings_label_auto_title_refresh],
    ]),
  ]),
  // TAL-2145, TAL-2343: the sidebar's items are toggles on the drawing of the sidebar, in its order; its other rows follow in their own group.
  ...drawn('sidebar', rows('navigation', m.settings_group_sidebar_items, 'interface', [
    ...SIDEBAR_DESTINATIONS.map((n) => [`settingsHiddenTab-${n.id}`, n.label] as const),
    [key('show_sidebar_feedback'), m.feedback_rail_label], [key('show_titlebar_profile'), m.settings_label_profile_switcher],
  ])),
  ...rows('navigation', m.settings_group_sidebar, 'interface', [
    ['settingsSidebarDensity', m.settings_label_density], ['settingsPinnedLimit', m.settings_label_pinned_shown], [key('project_quick_create_buttons'), m.settings_label_project_new_chat],
  ]),
  ...rows('navigation', m.settings_group_outside_chats, 'interface', [
    [key('show_cli_sessions'), m.settings_label_external_sessions], [key('show_claude_code_sessions'), m.settings_label_claude_code_sessions],
    [key('show_messaging_sessions'), m.settings_label_messaging_sessions], [key('show_previous_messaging_sessions'), m.settings_label_latest_messaging_only],
    [key('show_cron_sessions'), m.settings_label_cron_sessions],
    [key('show_webhook_sessions'), m.settings_label_webhook_sessions], [key('show_kanban_sessions'), m.settings_label_kanban_sessions],
  ]),
  ...rows('notifications', m.settings_group_while_open, 'interface', [
    [key('notifications_enabled'), m.settings_label_notifications], [key('sound_enabled'), m.settings_label_sound],
  ]),
  // TAL-2341: whether Live Activities and push alerts name the current call.
  ...rows('notifications', m.settings_group_live_activities, 'interface', [[key('live_activity_current_tool'), m.settings_label_live_activity_current_tool]]),
  ...rows('notifications', m.settings_group_reply_finishes, 'device', [
    ['completionSound', m.settings_audio_sound], ['completionVolume', m.settings_audio_volume], ['completionFile', m.settings_audio_file, 'completionSound'], ['completionQuiet', m.settings_audio_quiet],
    ['completionStart', m.settings_audio_start, 'completionQuiet'], ['completionEnd', m.settings_audio_end, 'completionQuiet'], ['completionQuietSound', m.settings_audio_quiet_sound, 'completionQuiet'],
  ]),
  ...rows('notifications', m.settings_group_web_push, 'interface', [
    [key('web_push'), m.settings_label_web_push], [key('notify_on_approval'), m.settings_label_notify_approval, key('web_push')], [key('notify_on_input'), m.settings_label_notify_input, key('web_push')],
    [key('notify_on_completion'), m.settings_label_notify_completion, key('web_push')], [key('notify_on_failure'), m.settings_label_notify_failure, key('web_push')],
    // TAL-2665: shown to a login that can manage the server.
    [key('notify_on_update_available'), m.settings_label_notify_update_available, key('web_push')],
  ]),
  ...rows('speech', m.settings_group_read_aloud, 'interface', [[key('tts_enabled'), m.settings_label_tts], [key('tts_auto_read'), m.settings_label_tts_auto_read]]),
  ...rows('speech', m.talk_mode, 'interface', [[key('talk_thinking_sound'), m.settings_label_talk_thinking_sound]]),
  ...rows('speech', m.settings_group_voice_device, 'device', [
    ['settingsTtsEngine', m.settings_label_tts_engine], ['settingsTtsVoice', m.settings_label_tts_voice, 'settingsTtsEngine'], ['settingsTtsRate', m.settings_label_tts_rate], ['settingsTtsPitch', m.settings_label_tts_pitch],
  ]),
  ...rows('models', m.settings_group_main_model, 'profile', [
    ['settingsModel', m.settings_label_model], ['settingsModelSpeed', m.settings_model_speed, 'settingsModel'], ['settingsReasoningEffort', m.settings_reasoning_effort, 'settingsModel'], ['settingsShowThinking', m.settings_show_thinking, 'settingsModel'],
  ]),
  // TAL-2160: the profile's limits, from its config.yaml.
  ...rows('models', m.settings_group_limits, 'profile', [['settingsMaxTokens', m.settings_label_max_tokens], [key('compression_prepare_ahead'), m.settings_label_compression_prepare_ahead, 'settingsMaxTokens'], ['settingsSkillIndexDescLimit', m.settings_label_skill_index_desc_limit, 'settingsMaxTokens']]),
  // TAL-2135: each provider's page pins its quota to the sidebar; the search leads to the providers that have one.
  { section: 'providers', group: m.providers_group_yours, id: 'providerSidebarQuota', label: m.providers_quota_in_sidebar, scope: 'profile', item: true },
  // TAL-2136: the quota thresholds sit on Providers › Quota alerts.
  ...onPage('quota-alerts', [...rows('providers', m.providers_quota_group_remaining, 'profile', [
    ['quotaThreshold-warning_remaining_percent', m.providers_quota_warning_remaining], ['quotaThreshold-critical_remaining_percent', m.providers_quota_critical_remaining],
  ]), ...rows('providers', m.providers_quota_group_pace, 'profile', [
    ['quotaThreshold-pace_tolerance_percent', m.providers_quota_pace_tolerance], ['quotaThreshold-pace_warning_burn_rate_percent', m.providers_quota_pace_warning_burn],
    ['quotaThreshold-pace_critical_burn_rate_percent', m.providers_quota_pace_critical_burn], ['quotaThreshold-pace_minimum_elapsed_hours', m.providers_quota_pace_minimum_hours],
  ])]),
  ...rows('tools', m.settings_group_x_search, 'profile', [[key('x_search_provider'), m.settings_label_x_search_provider]], 'toolsets'),
  // TAL-3243: shown while the profile has an active provider of that kind.
  ...rows('tools', m.settings_group_media_models, 'profile', [
    [mediaModelRowId('image'), m.settings_label_image_model, key('x_search_provider')], [mediaModelRowId('video'), m.settings_label_video_model, key('x_search_provider')],
  ], 'toolsets'),
  ...rows('tools', m.settings_section_plugins_title, 'profile', [['plugins-auto-update', m.plugins_auto_update]], 'plugins'),
  ...rows('tools', m.settings_group_agent_permissions, 'profile', [[key('agent_approvals'), m.settings_label_agent_approvals]]),
  ...rows('access', m.settings_group_sign_in, 'server', [['settingsPassword', m.settings_label_password], ['settingsAuthAck', m.settings_label_auth_acknowledged, 'settingsPassword']]),
  ...rows('access', m.settings_group_privacy, 'server', [
    [key('sync_to_insights'), m.settings_label_sync_insights], [key('api_redact_enabled'), m.settings_label_api_redact],
    [key('redact_phone_numbers'), m.settings_label_redact_phone_numbers, key('api_redact_enabled')],
    [key('require_https_downloads'), m.settings_label_require_https_downloads],
    [key('activity_call_details'), m.settings_label_activity_call_details],
    [key('confirm_external_links'), m.settings_label_confirm_external_links], ['settingsTrustedLinkHosts', m.settings_label_trusted_link_hosts],
  ]),
  ...rows('system', m.system_software, 'server', [['settingsUpdateChannel', m.settings_label_web_update_channel], ['settingsAgentUpdateChannel', m.settings_label_agent_update_channel]]),
  ...rows('system', m.system_updates, 'server', [
    ['settingsCheckUpdates', m.settings_label_check_updates], ['settingsAutoApplyUpdates', m.settings_label_auto_apply_updates], ['settingsContinueInterruptedChats', m.settings_label_continue_interrupted_chats],
    ['settingsIgnoreAgentUpdates', m.settings_label_ignore_agent_updates], ['settingsSummarizeUpdatesAutomatically', m.settings_label_summarize_updates_automatically],
  ]),
  // TAL-1828, TAL-2160: the root profile's Group discussion limits, sent only to a session that can manage the server.
  ...rows('system', m.settings_group_group_discussions, 'server', [
    [key('group_discussion_max_rounds'), m.settings_label_group_discussion_max_rounds, 'settingsSummarizeUpdatesAutomatically'], [key('group_discussion_max_messages'), m.settings_label_group_discussion_max_messages, 'settingsSummarizeUpdatesAutomatically'],
  ]),
]

/** TAL-3121: the control id of a chat source the server discovered (`source:<raw>`) on Settings › Navigation. */
export const customSourceRowId = (id: string) => `settingsSidebarSource-${id}`

/** TAL-3121: a Settings › Navigation row for each chat source the server discovered, after the built-in sources' rows. */
export function sidebarSourceEntries(sources: readonly { id: string; label: string; builtin: boolean }[] | undefined): SettingsIndexEntry[] {
  return (sources ?? []).filter((s) => !s.builtin).map((s) => ({ section: 'navigation', group: m.settings_group_outside_chats, id: customSourceRowId(s.id), label: () => s.label, scope: 'interface' }))
}

/** Case-insensitive substring match on each row's localized label and group title, in page order; `extra` holds `sidebarSourceEntries`. */
export function searchSettings(query: string, extra: readonly SettingsIndexEntry[] = []): SettingsIndexEntry[] {
  const q = query.trim().toLocaleLowerCase()
  if (!q) return []
  const index = extra.length ? SETTINGS_INDEX.flatMap((entry) => entry.id === key('show_kanban_sessions') ? [entry, ...extra] : [entry]) : SETTINGS_INDEX
  return index.filter((entry) => entry.label().toLocaleLowerCase().includes(q) || entry.group().toLocaleLowerCase().includes(q))
}
