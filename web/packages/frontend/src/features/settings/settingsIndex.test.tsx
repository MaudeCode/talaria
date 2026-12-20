import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'

// Every endpoint stays pending unless a section needs its answer to show every static row.
vi.mock(import('../../api/endpoints'), async (importOriginal) => {
  const { contractOutput, pendingEndpoints } = await import('../../test/responses')
  const mediaModels = (await import('../../../../../../contracts/fixtures/media-models.json')).default
  return {
    ...pendingEndpoints(await importOriginal()),
    fetchModels: vi.fn(() => Promise.resolve(contractOutput('models.list', { groups: [] }))),
    // TAL-3243: the generation model rows show only with an active provider.
    fetchMediaModels: vi.fn(() => Promise.resolve(contractOutput('mediaModels.list', mediaModels.fal.view as never))),
    fetchAuxiliaryModels: vi.fn(() => Promise.resolve(contractOutput('models.auxiliary', { main: { model: 'gpt-6-astra', provider: 'openai-codex', supported_speed_tiers: [{ id: 'standard', service_tier: 'default' }] }, tasks: [] }))),
    fetchReasoning: vi.fn(() => Promise.resolve(contractOutput('reasoning.get', { show_reasoning: true, reasoning_effort: '', effort_options: ['low'], supports_reasoning_effort: true, supports_thinking_toggle: true }))),
    fetchConnectorsAvailable: vi.fn(() => Promise.resolve(contractOutput('connectors.available', { available: false }))),
    fetchPlugins: vi.fn(() => Promise.resolve(contractOutput('plugins', { read_only: false, total: 0, empty: true, plugins: [], auto_update: { auto_apply: false, check_hours: 24, inactive_reason: null } }))),
    fetchWebPushStatus: vi.fn(() => Promise.resolve(contractOutput('webPush.status', { public_key: 'key', subscription: { preferences: { notify_on_approval: true, notify_on_input: true, notify_on_completion: true, notify_on_failure: true, notify_on_update_available: false } } }))),
  }
})
import { SETTINGS_SECTION_GROUPS, SettingsSectionSchema } from '@maudecode/talaria-web-contracts'
import { keys } from '../../api/queryKeys'
import { BootstrapContext } from '../../app/bootstrap'
import { DEFAULT_BOOTSTRAP } from '../../schemas/adapters/memory'
import { AUDIO_KEY, DEFAULT_AUDIO } from '../voice/completionAudio'
import { SettingsSection } from './SettingsSection'
import { SETTINGS_INDEX, searchSettings, type SettingScope } from './settingsIndex'
import { FIXED_TABS, NAV_ITEMS } from '../../shell/nav'
import { renderRouted } from '../../test/router'
import { testQueryClient } from '../../test/fixtures'

/** Rows whose settings fields the server sends, so each conditional row shows. */
const SETTINGS = {
  compression_prepare_ahead: false, x_search_provider: 'auto', redact_phone_numbers: true, require_https_downloads: false, skill_index_desc_limit: null, skill_index_desc_limit_bounds: { default: 60, min: 60, max: 1024 }, group_discussion_max_rounds: 3, group_discussion_max_messages: 10, agent_approvals: false, hidden_tabs: [], trusted_link_hosts: [], auth_enabled: false,
  provider_quota_thresholds: { warning_remaining_percent: 20, critical_remaining_percent: 5, pace_tolerance_percent: 5, pace_warning_burn_rate_percent: 120, pace_critical_burn_rate_percent: 150, pace_minimum_elapsed_hours: 6 },
}
const GROUP_OF_SCOPE: Record<SettingScope, string> = { device: 'interface', interface: 'interface', profile: 'profile', server: 'server' }

beforeAll(() => {
  // jsdom has no matchMedia or Push API; a custom sound in quiet hours shows every completion sound row.
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }))
  vi.stubGlobal('PushManager', {})
  vi.stubGlobal('Notification', { requestPermission: vi.fn() })
  const subscription = { endpoint: 'https://push.example/browser' }
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve({ pushManager: { getSubscription: () => Promise.resolve(subscription) } }) } })
  localStorage.setItem(AUDIO_KEY, JSON.stringify({ ...DEFAULT_AUDIO, sound: 'custom', quiet: true }))
})
afterAll(() => {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'serviceWorker')
  localStorage.removeItem(AUDIO_KEY)
})

/**
 * The id of every labelled control, picker grid and headline action (TAL-2137) inside a Settings group: the rows the page renders. A page with tabs
 * counts its tab panel's rows under that tab and the rest under the page.
 */
const renderedRows = (page: HTMLElement, tab: string | undefined) => {
  const rows = [
    ...[...page.querySelectorAll<HTMLLabelElement>('[data-group] label[for]')].map((label) => page.ownerDocument.getElementById(label.htmlFor)),
    ...page.querySelectorAll<HTMLElement>('[data-group] [id][aria-label]:is([role="group"], [role="radiogroup"], [role="combobox"], [role="switch"], input, select, textarea, button[aria-pressed])'),
    ...page.querySelectorAll<HTMLElement>('[data-group] [data-setting-headline] [id]'),
    ...page.querySelectorAll<HTMLElement>('[data-group] [data-setting-link][id]'),
  ]
  return [...new Set(rows.filter((row): row is HTMLElement => !!row && !!row.closest('[role="tabpanel"]') === !!tab).map((row) => row.id))]
}

/** A row's group title: its `SettingsGroup`, else the Tools tab it sits on. */
const groupTitle = (row: HTMLElement) => row.closest('section[data-group]')?.getAttribute('aria-label') ?? (row.closest('[role="tabpanel"]') ? row.ownerDocument.querySelector('[role="tab"][aria-selected="true"]')?.textContent : null)

it('indexes every Settings row once, each where it renders, under its group, in the group its scope belongs to (TAL-2086)', async () => {
  const ids = SETTINGS_INDEX.map((entry) => entry.id)
  expect(ids.filter((id, i) => ids.indexOf(id) !== i), 'duplicate index ids').toEqual([])
  // Each section, each Tools tab, and each page under a section (TAL-2136, TAL-2138).
  const pages = SettingsSectionSchema.options.flatMap((section) => [
    ...[undefined, ...new Set(SETTINGS_INDEX.filter((e) => e.section === section && e.tab).map((e) => e.tab))].map((tab) => ({ section, tab, page: undefined })),
    ...[...new Set(SETTINGS_INDEX.filter((e) => e.section === section && e.page).map((e) => e.page))].map((page) => ({ section, tab: undefined, page })),
  ])
  const pageOf = (e: { section: string; tab?: string | undefined; page?: string | undefined }) => e.page ? `${e.section}/${e.page}` : e.tab ? `${e.section}?tab=${e.tab}` : e.section
  const rendered: Record<string, string[]> = {}
  const placed: Record<string, string | null | undefined> = {}
  for (const { section, tab, page } of pages) {
    const qc = testQueryClient()
    qc.setQueryData(keys.settings, SETTINGS)
    const view = await renderRouted(<QueryClientProvider client={qc}><BootstrapContext.Provider value={DEFAULT_BOOTSTRAP}><SettingsSection section={section} tab={tab} page={page} /></BootstrapContext.Provider></QueryClientProvider>)
    const expected = SETTINGS_INDEX.filter((e) => e.section === section && e.tab === tab && e.page === page && !e.item)
    // Each page's indexed rows load lazily and wait for their data.
    await waitFor(() => {
      expect(view.container.querySelector(`[data-section="${section}"]`)).not.toBeNull()
      for (const entry of expected) expect(document.getElementById(entry.id), `${section} ${entry.id}`).not.toBeNull()
    })
    rendered[pageOf({ section, tab, page })] = renderedRows(view.container, tab).sort()
    for (const entry of expected) placed[entry.id] = groupTitle(document.getElementById(entry.id)!)
    view.unmount()
  }
  const indexed = Object.fromEntries(Object.keys(rendered).map((page) => [page, SETTINGS_INDEX.filter((e) => !e.item && pageOf(e) === page).map((e) => e.id).sort()]))
  // (a) Drift: a row on a page without an entry, or an entry for a row its page does not render.
  expect(indexed).toEqual(rendered)
  // Each entry's group is the title of the group its row renders in.
  expect(placed).toEqual(Object.fromEntries(SETTINGS_INDEX.filter((e) => !e.item).map((e) => [e.id, e.group()])))
  // A hidden row lands on a row of its own page.
  expect(SETTINGS_INDEX.filter((e) => e.shownWith && !SETTINGS_INDEX.some((o) => o.id === e.shownWith && pageOf(o) === pageOf(e))).map((e) => e.id)).toEqual([])
  // (b) Placement (design-system §11): a section's contract group matches the scope of every row on it.
  expect(SETTINGS_INDEX.filter((e) => SETTINGS_SECTION_GROUPS[e.section] !== GROUP_OF_SCOPE[e.scope]).map((e) => `${e.id}: ${e.scope} on ${e.section}`)).toEqual([])
}, 30_000)

it('leads quota and sidebar searches to Providers, where each provider pins its quota (TAL-2135)', () => {
  for (const query of ['quota', 'sidebar']) expect(searchSettings(query).find((e) => e.id === 'providerSidebarQuota')).toMatchObject({ section: 'providers', item: true })
  // TAL-2136: the thresholds lead to Providers › Quota alerts.
  expect(searchSettings('burn rate').map((e) => [e.id, e.page])).toEqual([['quotaThreshold-pace_warning_burn_rate_percent', 'quota-alerts'], ['quotaThreshold-pace_critical_burn_rate_percent', 'quota-alerts']])
  expect(searchSettings('quota').filter((e) => e.section === 'navigation')).toEqual([])
})

it('matches the localized label or group title, ignoring case and surrounding space (TAL-2086)', () => {
  expect(searchSettings('  ')).toEqual([])
  expect(searchSettings('SEND WITH').map((e) => e.id)).toEqual(['settingsSendKey'])
  expect(searchSettings('voice on this').map((e) => e.id)).toEqual(['settingsTtsEngine', 'settingsTtsVoice', 'settingsTtsRate', 'settingsTtsPitch'])
  expect(searchSettings('no such setting')).toEqual([])
  // TAL-2343: the sidebar drawing's items are found by their own group's title.
  expect(searchSettings('sidebar items').map((e) => [e.id, e.group()])).toEqual(SETTINGS_INDEX.filter((e) => e.drawing === 'sidebar').map((e) => [e.id, 'Sidebar items']))
})

/** TAL-2138: every row Chat, Navigation and Tools showed before Chat's sub-pages, by control id; a composer control kept its switch's id on the drawing. */
const PREVIOUS_ROWS = [
  'settingsSendKey', 'settingsDefaultMessageMode', 'settings-large_text_paste_as_attachment', 'settings-show_busy_placeholder_hint', 'settings-show_quota_chip',
  ...['model', 'reasoning', 'profile', 'workspace', 'toolsets', 'attach', 'mic', 'context', 'yolo'].map((c) => `settings-hide_composer_${c}`),
  'settingsChatActivityDisplayMode', 'settings-transparent_stream_event_timestamps', 'settings-worklog_details_expanded_default', 'settings-render_user_markdown',
  'settings-fade_text_effect', 'settings-show_token_usage', 'settings-show_tps', 'settings-auto_scroll_follow', 'settings-virtualize_transcript', 'settings-session_endless_scroll',
  'settings-session_jump_buttons', 'settings-show_conversation_outline', 'settingsMaxTokens', 'settings-compression_prepare_ahead', 'settingsAutoTitleRefresh',
  'settings-group_discussion_max_rounds', 'settings-group_discussion_max_messages',
  'settingsPinnedLimit', 'settingsSidebarDensity', 'settings-project_quick_create_buttons', 'settings-show_cli_sessions', 'settings-show_claude_code_sessions',
  'settings-show_cron_sessions', 'settings-show_webhook_sessions', 'settings-show_kanban_sessions', 'settings-show_previous_messaging_sessions',
  ...NAV_ITEMS.filter((n) => !FIXED_TABS.has(n.id)).map((n) => `settingsHiddenTab-${n.id}`), 'settings-show_sidebar_feedback', 'settings-show_titlebar_profile',
  'settings-workspace_panel_open', 'settings-workspace_todos_tab', 'settings-new_chat_on_workspace_switch', 'settings-terminal_auto_expand_on_output', 'settings-screen_reader_mode',
  'settings-agent_approvals', 'plugins-auto-update',
]

it('keeps one home in the index for every row Chat, Navigation and Tools showed before (TAL-2138)', () => {
  expect(PREVIOUS_ROWS.filter((id) => SETTINGS_INDEX.filter((e) => e.id === id).length !== 1)).toEqual([])
  const home = (id: string) => { const e = SETTINGS_INDEX.find((entry) => entry.id === id); return [e?.section, e?.page, e?.tab] }
  expect(home('settings-hide_composer_model')).toEqual(['chat', undefined, undefined])
  expect(home('settings-screen_reader_mode')).toEqual(['chat', 'workspace-panel', undefined])
  expect(home('settings-show_tps')).toEqual(['chat', 'advanced', undefined])
  expect(home('settings-agent_approvals')).toEqual(['tools', undefined, undefined])
})

it('opens a hidden row at the control that shows it, then at the row once it appears (TAL-2086)', async () => {
  localStorage.setItem(AUDIO_KEY, JSON.stringify(DEFAULT_AUDIO))
  const qc = testQueryClient()
  qc.setQueryData(keys.settings, SETTINGS)
  render(<QueryClientProvider client={qc}><BootstrapContext.Provider value={DEFAULT_BOOTSTRAP}><SettingsSection section="notifications" row="completionStart" visit="1" /></BootstrapContext.Provider></QueryClientProvider>)
  const quiet = await screen.findByRole('switch', { name: 'Quiet period' })
  await waitFor(() => expect(quiet).toHaveFocus())
  await userEvent.keyboard(' ')
  await waitFor(() => expect(document.getElementById('completionStart')).toHaveFocus())
  localStorage.setItem(AUDIO_KEY, JSON.stringify({ ...DEFAULT_AUDIO, sound: 'custom', quiet: true }))
})
