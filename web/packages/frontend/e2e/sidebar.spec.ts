import type { SettingsSectionId } from '@maudecode/talaria-web-contracts'
import type { Page } from '@playwright/test'
import { DUO_VIEWPORTS, SETTINGS_MENU, expect, settle, test } from './fixtures'
import { routeProviders } from './providers'

/** TAL-1867: one left column on every page, expanded or as an icon rail, tiled from 641px and a drawer below. */
test.use({ serviceWorkers: 'block' })

const sidebar = (page: Page) => page.locator('aside.sidebar')
const row = (page: Page, name: string) => sidebar(page).getByRole('link', { name, exact: true })
const button = (page: Page, name: string) => sidebar(page).getByRole('button', { name, exact: true })
const left = (page: Page, selector: string) => page.locator(selector).evaluate((el) => el.getBoundingClientRect().left)
const width = (page: Page, selector: string) => page.locator(selector).evaluate((el) => el.getBoundingClientRect().width)
const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key)
/** The destinations and footer controls in DOM order, which is also the tab order. */
const controls = (page: Page) => page.locator('nav[aria-label="Primary navigation"]').locator('a[aria-label]:visible, button[aria-label]:visible').evaluateAll((nodes) => nodes.filter((node) => !node.closest('#panelChat, #panelSettings')).map((node) => node.getAttribute('aria-label')))
const desktopOnly = (name: string) => { test.skip(name !== 'desktop', 'the tiled column is desktop chrome') }
// A reload restores the boot snapshot as stale, so it asks the server again and reads this route (TAL-2271).
const feedbackSettings = (page: Page, enabled: boolean) => page.route('**/api/settings', async (route) => {
  const response = await route.fetch()
  await route.fulfill({ response, json: { ...await response.json(), show_sidebar_feedback: enabled } })
})
/** Clicks the edge tab and measures every animation frame until the motion has settled. */
const framesOfToggle = (page: Page) => page.evaluate(async () => {
  const aside = document.querySelector('aside.sidebar') as HTMLElement
  const frames: { aside: number; icon: number | null; rowOpacity: number | null; list: number | null; opacity: number | null; handle: string | null }[] = []
  const tasks = aside.querySelector('[data-panel="tasks"]')
  // What the eye gets: a parent's fade or hiding counts against the row.
  const shownOpacity = (el: Element) => {
    let shown = getComputedStyle(el).visibility === 'visible' ? 1 : 0
    for (let node: Element | null = el; node && node !== aside; node = node.parentElement) shown *= Number(getComputedStyle(node).opacity)
    return shown
  }
  // The column's own record that its width animates: a transition only starts with a nonzero duration (TAL-2531).
  const transitions: string[] = []
  const record = (event: TransitionEvent) => { if (event.target === aside) transitions.push(event.propertyName) }
  aside.addEventListener('transitionrun', record)
  document.getElementById('btnSidebarEdgeToggle')!.click()
  // Sample every frame until no transition runs in the column; the frame cap only stops a runaway loop.
  const moving = () => aside.getAnimations({ subtree: true }).some((animation) => animation.playState === 'running')
  for (let frame = 0; frame < 2 || (moving() && frame < 600); frame++) {
    await new Promise(requestAnimationFrame)
    const panel = document.querySelector('.sidebar-panel')
    const handle = aside.querySelector('.resize-handle')
    frames.push({
      aside: aside.getBoundingClientRect().width,
      icon: tasks?.querySelector('svg')?.getBoundingClientRect().left ?? null,
      rowOpacity: tasks ? shownOpacity(tasks) : null,
      list: panel?.firstElementChild?.getBoundingClientRect().width ?? null,
      opacity: panel ? Number(getComputedStyle(panel).opacity) : null,
      handle: handle ? getComputedStyle(handle).visibility : null,
    })
  }
  aside.removeEventListener('transitionrun', record)
  return { frames, transitions }
})
/** Records every layout or fade transition the column starts, from the very first paint. */
const recordTransitions = (page: Page) => page.addInitScript(() => {
  const runs: string[] = []
  Object.assign(window, { sidebarTransitions: runs })
  document.addEventListener('transitionrun', (event) => {
    if ((event.target as Element).closest('aside.sidebar') && !event.pseudoElement && ['width', 'min-width', 'opacity', 'visibility', 'translate', 'clip-path'].includes(event.propertyName)) runs.push(event.propertyName)
  }, true)
})
const transitions = (page: Page) => page.evaluate(() => (window as unknown as { sidebarTransitions: string[] }).sidebarTransitions)

async function collapsedOn(page: Page, path: string) {
  await page.goto(path)
  await page.evaluate(() => { localStorage.setItem('hermes-webui-sidebar-collapsed', '1') })
  await page.reload()
  await settle(page)
}

test('every route has the one column, and the page starts at its stored width', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.route('**/api/extensions/manifests', (route) => route.fulfill({ json: { protocol_version: 1, manifests: [{ id: 'demo', name: 'Demo Extension', version: '1.0.0', enabled: false, can_toggle: true, source: 'manifest', panel: null, nav: null, capabilities: [], permissions: {}, settings_schema: [], theme: null, tts: null, sidecar: null, legacy_injection: false, warnings: [] }] } }))
  const moreRows = ['Discussions', 'Todos', 'Decisions']
  for (const [path, more] of [['/', []], ['/skills', []], ['/tasks', []], ['/groups', moreRows], ['/ext/demo', moreRows]] as const) {
    await page.goto(path)
    await settle(page)
    await expect(sidebar(page), path).toHaveCount(1)
    await expect(page.locator('nav[aria-label="Primary navigation"]'), path).toHaveCount(1)
    await expect(sidebar(page).locator('#sessionList'), path).toBeVisible()
    expect(await left(page, '#main'), path).toBe(300)
    expect(await controls(page), path).toEqual(['New conversation', 'New chat', 'Tasks', 'Kanban', 'Skills', 'Memory', 'Insights', 'More', ...more, 'No password', 'Settings', 'Notifications'])
  }
  await page.goto('/settings')
  await settle(page)
  await expect(sidebar(page).locator('#panelSettings')).toBeVisible()
  await expect(page.locator('#sessionList')).toHaveCount(0)
  expect(await left(page, '#main')).toBe(300)

  await page.evaluate(() => { localStorage.setItem('hermes-webui-sidebar-width', '360') })
  await page.goto('/skills')
  await settle(page)
  expect(await left(page, '#main')).toBe(360)
})

test('collapsed, the column is the labelled icon rail, and first paint draws the same width', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.setViewportSize({ width: 1440, height: 900 })
  await collapsedOn(page, '/skills')
  expect(await width(page, 'aside.sidebar')).toBe(64)
  expect(await left(page, '#main')).toBe(64)
  expect(await controls(page)).toEqual(['New conversation', 'Chat', 'Tasks', 'Kanban', 'Skills', 'Memory', 'Insights', 'Discussions', 'Todos', 'Decisions', 'No password', 'Settings', 'Notifications'])
  for (const name of ['Chat', 'Discussions', 'Tasks', 'Kanban', 'Todos', 'Decisions', 'Skills', 'Memory', 'Insights', 'No password', 'Settings']) await expect(row(page, name), name).toBeInViewport({ ratio: 1 })
  await expect(button(page, 'Notifications')).toBeInViewport({ ratio: 1 })
  // TAL-2184: search lives on the Chats head, which the rail hides.
  await expect(sidebar(page).locator('button[aria-label="Search"]:visible')).toHaveCount(0)
  await expect(sidebar(page).locator('[aria-current="page"]:visible')).toHaveAttribute('aria-label', 'Skills')
  await page.locator('aside.sidebar').screenshot({ path: info.outputPath('rail.png') })

  // A short window scrolls the destinations and keeps the footer on screen.
  await page.setViewportSize({ width: 1440, height: 480 })
  await expect(row(page, 'Settings')).toBeInViewport({ ratio: 1 })
  await expect(button(page, 'Notifications')).toBeInViewport({ ratio: 1 })

  const frame = () => page.evaluate(() => {
    const probe = document.createElement('div')
    probe.id = 'app'
    document.body.append(probe)
    const measured = getComputedStyle(probe, '::before').width
    probe.remove()
    return measured
  })
  expect(await frame()).toBe('300px')
  await page.evaluate(() => { document.documentElement.dataset.sidebarCollapsed = '1' })
  expect(await frame()).toBe('64px')
})

test('the edge tab and the shortcut persist the choice', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await collapsedOn(page, '/skills')
  await page.keyboard.press('ControlOrMeta+b')
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(300)
  expect(await stored(page, 'hermes-webui-sidebar-collapsed')).toBe('0')

  await page.locator('#btnSidebarEdgeToggle').click()
  expect(await stored(page, 'hermes-webui-sidebar-collapsed')).toBe('1')
  await expect(sidebar(page).locator('#sessionList')).toBeHidden()
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur() })
  await page.keyboard.press('ControlOrMeta+b')
  await expect(sidebar(page).locator('#sessionList')).toBeVisible()
  expect(await stored(page, 'hermes-webui-sidebar-collapsed')).toBe('0')
})

async function seedSidebarSessions(page: Page) {
  const now = Math.floor(Date.now() / 1000)
  const sessions = Array.from({ length: 40 }, (_, i) => ({
    session_id: `rail-${String(i)}`, title: `Row ${String(i)}`, is_streaming: false, attention: null, last_message_at: now - i * 60, updated_at: now - i * 60, sort_ts: now - (i < 30 ? i : 86_400 + i) * 60, pinned: false, archived: false, project_id: null,
    is_cli_session: false, source_kind: 'webui', is_messaging_session: false, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_rename: true, can_move: true, can_duplicate: true, can_share: true,
  }))
  await page.route(/\/api\/sessions(\?|$)/, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json() as object), sessions } })
  })
}

test('the chat list keeps its filter, groups and scroll across pages and is out of reach while collapsed', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await seedSidebarSessions(page)
  await page.goto('/')
  await settle(page)
  const list = page.locator('#sessionList')
  const scroll = sidebar(page).locator('.sidebar-scroll')
  const header = page.locator('.session-date-header').last()
  await button(page, 'Search').click()
  await page.locator('#sessionSearch').fill('R')
  await header.click()
  await expect(header).toHaveAttribute('aria-expanded', 'false')
  // Leave Skills in view so activating it does not first scroll the shared column.
  await scroll.evaluate((el) => { el.scrollTop = 60 })

  await row(page, 'Skills').click()
  await expect(page).toHaveURL(/\/skills$/)
  await page.goBack()
  await expect(page.locator('#sessionSearch')).toHaveValue('R')
  await expect(header).toHaveAttribute('aria-expanded', 'false')
  expect(await scroll.evaluate((el) => el.scrollTop)).toBe(60)

  await page.locator('#btnSidebarEdgeToggle').click()
  await expect(list).toBeHidden()
  await expect(page.locator('#sessionSearch')).toBeHidden()
  await page.locator('#sessionSearch').evaluate((el) => { (el as HTMLElement).focus() })
  await expect(page.locator('#sessionSearch')).not.toBeFocused()
  await page.locator('.session-item').first().evaluate((el) => { (el as HTMLElement).focus() })
  await expect(page.locator('.session-item').first()).not.toBeFocused()
  await page.locator('#btnSidebarEdgeToggle').click()
  await expect(list).toBeVisible()
  expect(await scroll.evaluate((el) => el.scrollTop)).toBe(60)
  await expect(page.locator('#sessionSearch')).toHaveValue('R')
})

for (const viewport of [
  { width: 390, height: 844 }, { width: 390, height: 480 },
  { width: 382, height: 580 }, { width: 594, height: 368 },
  { width: 385, height: 571 }, { width: 669, height: 867 },
  { width: 951, height: 585 }, { width: 1280, height: 480 },
]) {
  test(`destinations scroll away so chats fill the column at ${String(viewport.width)}x${String(viewport.height)}`, async ({ page }, info) => {
    test.skip(info.project.name !== 'mobile', 'one responsive scroll matrix on the mobile project')
    await page.setViewportSize(viewport)
    await seedSidebarSessions(page)
    await page.goto('/skills')
    await settle(page)
    if (viewport.width <= 900) await page.locator('#btnHamburger').click()
    const list = page.locator('#sessionList')
    const destinations = sidebar(page).locator('.sidebar-rows')
    const visibleHeight = () => list.evaluate((el) => {
      const list = el.getBoundingClientRect()
      const content = el.closest('.sidebar-primary')!
      const brand = content.querySelector('.sidebar-brand')!.getBoundingClientRect()
      const footer = content.querySelector('.sidebar-footer')!.getBoundingClientRect()
      return Math.max(0, Math.min(list.bottom, footer.top) - Math.max(list.top, brand.bottom))
    })
    for (const more of [false, true]) {
      if (more) await button(page, 'More').click()
      await page.screenshot({ path: info.outputPath(`destinations-${more ? 'more' : 'primary'}.png`) })
      if (more) {
        for (const name of ['Discussions', 'Todos', 'Decisions']) {
          await row(page, name).scrollIntoViewIfNeeded()
          await expect(row(page, name)).toBeInViewport({ ratio: 1 })
        }
      }
      await list.locator('.session-item').first().scrollIntoViewIfNeeded()
      await list.locator('.session-item').first().hover()
      await page.mouse.wheel(0, 1000)
      await expect(destinations, 'destinations leave the viewport when scrolling chats').not.toBeInViewport()
      await expect.poll(visibleHeight, { message: 'chats use most of the column after destinations scroll away' }).toBeGreaterThan(viewport.height * 0.6)
      expect(await visibleHeight()).toBeGreaterThanOrEqual(160)
      await expect(row(page, 'Settings')).toBeInViewport({ ratio: 1 })
      await expect(button(page, 'Notifications')).toBeInViewport({ ratio: 1 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await page.screenshot({ path: info.outputPath(`chats-${more ? 'more' : 'primary'}.png`) })
      await page.mouse.wheel(0, -5000)
      await expect(button(page, 'New chat')).toBeInViewport({ ratio: 1 })
    }
  })
}

test('More holds the rest and opens itself on a page inside it', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.goto('/skills')
  await settle(page)
  const more = button(page, 'More')
  await expect(more).toHaveAttribute('aria-expanded', 'false')
  await expect(row(page, 'Todos')).toBeHidden()
  await more.click()
  for (const name of ['Discussions', 'Todos', 'Decisions']) await expect(row(page, name), name).toBeVisible()
  for (const name of ['Spaces', 'Profiles', 'Logs']) await expect(row(page, name), name).toHaveCount(0)
  expect(await stored(page, 'hermes-webui-sidebar-more-open')).toBe('1')
  await more.click()
  await expect(row(page, 'Todos')).toBeHidden()
  expect(await stored(page, 'hermes-webui-sidebar-more-open')).toBe('0')

  await page.goto('/todos')
  await settle(page)
  await expect(more).toHaveAttribute('aria-expanded', 'true')
  await expect(row(page, 'Todos')).toHaveAttribute('aria-current', 'page')
  await page.goto('/skills')
  await settle(page)
  await expect(more).toHaveAttribute('aria-expanded', 'false')

})

test('hidden tabs leave both states', async ({ page, errors }, info) => {
  desktopOnly(info.project.name)
  // TAL-2101: `logs`, `profiles` and `workspaces` are Settings sections now; a stored entry naming one is ignored and kept.
  const hidden = ['logs', 'kanban', 'decisions', 'profiles', 'workspaces']
  expect((await page.request.post('/api/settings', { data: { hidden_tabs: hidden } })).ok()).toBe(true)
  try {
    await page.goto('/skills')
    await settle(page)
    await button(page, 'More').click()
    await expect(row(page, 'Todos')).toBeVisible()
    for (const name of ['Kanban', 'Decisions', 'Logs', 'Profiles', 'Spaces']) await expect(row(page, name), name).toHaveCount(0)
    await page.locator('#btnSidebarEdgeToggle').click()
    await expect(row(page, 'Chat')).toBeVisible()
    await expect(row(page, 'Todos')).toBeVisible()
    for (const name of ['Kanban', 'Decisions', 'Logs', 'Profiles', 'Spaces']) await expect(row(page, name), name).toHaveCount(0)
    await page.goto('/settings/navigation')
    await settle(page)
    const drawing = page.locator('[data-section="navigation"] [data-sidebar-preview]')
    await expect(drawing.getByRole('button', { name: 'Show Todos', exact: true })).toHaveAttribute('aria-pressed', 'true')
    for (const name of ['Kanban', 'Decisions']) await expect(drawing.getByRole('button', { name: `Show ${name}`, exact: true }), name).toHaveAttribute('aria-pressed', 'false')
    for (const name of ['Logs', 'Profiles', 'Spaces']) await expect(drawing.getByRole('button', { name: `Show ${name}`, exact: true }), name).toHaveCount(0)
    expect((await (await page.request.get('/api/settings')).json() as { hidden_tabs?: string[] }).hidden_tabs).toEqual(hidden)
    expect(errors).toEqual([])
  } finally {
    await page.request.post('/api/settings', { data: { hidden_tabs: [] } })
  }
})

test('at tablet width the rail stays tiled and the hamburger overlays the panel without touching the stored choice', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.setViewportSize({ width: 800, height: 900 })
  await page.goto('/skills')
  await settle(page)
  const hamburger = page.locator('#btnHamburger')
  const scrim = page.locator('.sidebar-scrim')
  const list = sidebar(page).locator('#sessionList')
  const open = async () => {
    await hamburger.click()
    await expect(list).toBeVisible()
    await expect.poll(() => width(page, 'aside.sidebar')).toBe(300)
    expect(await left(page, '#main')).toBe(64)
  }
  expect(await width(page, 'aside.sidebar')).toBe(64)
  expect(await left(page, '#main')).toBe(64)
  await expect(hamburger).toHaveCount(1)
  await open()
  await page.screenshot({ path: info.outputPath('tablet-open.png') })
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await open()
  await scrim.click({ position: { x: 700, y: 400 } })
  await expect(list).toBeHidden()
  await open()
  await row(page, 'Memory').click()
  await expect(page).toHaveURL(/\/memory$/)
  await expect(list).toBeHidden()
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(64)

  await expect(sidebar(page).locator('button[aria-label="Search"]:visible')).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+b')
  await expect(list).toBeVisible()
  await expect(page.locator('#btnNewChat')).toBeFocused()
  await page.keyboard.press('ControlOrMeta+b')
  await expect(list).toBeHidden()
  expect(await stored(page, 'hermes-webui-sidebar-collapsed')).toBeNull()
})

test('the phone drawer has the expanded content and no icon strip, and the tab bar is unchanged', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'the drawer is phone chrome')
  await page.goto('/skills')
  await settle(page)
  const drawer = page.locator('aside.sidebar.mobile-open')
  await expect(drawer).toHaveCount(0)
  await expect(page.locator('.tabbar [data-tab]')).toHaveText(['Chat', 'Tasks', 'Kanban', 'Agent', 'More'])
  await page.locator('#btnHamburger').click()
  await expect(drawer).toBeInViewport({ ratio: 1 })
  expect(await width(page, 'aside.sidebar')).toBe(390)
  expect(await controls(page)).toEqual(['New conversation', 'New chat', 'Tasks', 'Kanban', 'Skills', 'Memory', 'Insights', 'More', 'No password', 'Settings', 'Notifications'])
  await expect(page.locator('#sessionList')).toBeVisible()
  await page.screenshot({ path: info.outputPath('drawer.png') })
  await row(page, 'Memory').click()
  await expect(page).toHaveURL(/\/memory$/)
  await expect(drawer).toHaveCount(0)
  await page.locator('#btnHamburger').click()
  await expect(drawer).toBeInViewport({ ratio: 1 })
  await page.locator('.mobile-sidebar-close').click()
  await expect(drawer).toHaveCount(0)
})

test('tab order follows the column, and J and K stay inert on a page with no active session', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.goto('/skills')
  await settle(page)
  const walked: (string | null)[] = []
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Tab')
    walked.push(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null))
  }
  expect(walked).toEqual(['New conversation', 'New chat', 'Tasks', 'Kanban'])
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur() })
  await page.keyboard.press('j')
  await page.keyboard.press('k')
  await expect(page).toHaveURL(/\/skills$/)
})

test('a hub keeps its page beside the widest panel with no page-level horizontal overflow', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.setViewportSize({ width: 960, height: 800 })
  await page.goto('/kanban')
  await page.evaluate(() => { localStorage.setItem('hermes-webui-sidebar-width', '480') })
  await page.reload()
  await settle(page)
  expect(await width(page, '#main')).toBeGreaterThanOrEqual(420)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

/** TAL-1870: synthetic sources; the server owns `display_level` (`api/settings.test.ts`), and each surface must render the same one. */
const quotaWindow = (label: string, used: number, level: string, expectedUsed: number | null) => ({
  label, used_percent: used, remaining_percent: 100 - used, reset_at: '2030-01-03T12:00:00Z', detail: null, window_seconds: label === 'Weekly' ? 604800 : 18000, display_level: level,
  pace: expectedUsed === null ? null : { expected_remaining_percent: 100 - expectedUsed, expected_used_percent: expectedUsed, pace_delta_percent: expectedUsed - used, burn_rate: 1.1, minutes_to_reset: 3600, projected_minutes_to_empty: 3270, elapsed_minutes: 6480, valid_until: '2030-01-03T12:00:00Z', status: 'over' }, forecast: null,
})
const quotas = {
  version: 1, computed_at: '2030-01-01T00:00:00Z', scope_id: 'qscope_e2e', profile_id: 'default', active_provider: 'anthropic', requested_source_id: null, missing_source: false,
  sources: [
    { source_id: 'qsrc_weekly', provider_id: 'anthropic', provider_label: 'Claude', display_name: 'Claude', status: 'available', display_level: 'warning', pace_window_index: 1, headline_window_index: 1, windows: [quotaWindow('Session', 25, 'healthy', 40), quotaWindow('Weekly', 70, 'warning', 64)] },
    { source_id: 'qsrc_stale', provider_id: 'openai-codex', provider_label: 'Codex', account_label: 'Work', display_name: 'Codex · Work', status: 'stale', status_message: 'Last known usage', display_level: 'stale', pace_window_index: 0, headline_window_index: 0, windows: [quotaWindow('Weekly', 40, 'stale', null)] },
    { source_id: 'qsrc_down', provider_id: 'zai', provider_label: 'Z.ai', display_name: 'Z.ai', status: 'unavailable', status_message: 'Sign in again', display_level: 'unavailable', pace_window_index: 0, headline_window_index: 0, windows: [quotaWindow('Weekly', 90, 'unavailable', null)] },
    { source_id: 'qsrc_credits', provider_id: 'openrouter', provider_label: 'OpenRouter', display_name: 'OpenRouter', status: 'available', quota: { limit_remaining: 12.5, usage: null, limit: null, currency: 'USD', is_capped: false, percent_used: null, percent_remaining: null, over_limit: false }, display_level: 'healthy', pace_window_index: null, headline_window_index: null, windows: [] },
  ],
}
const pin = (page: Page, sources: string[]) => page.request.post('/api/settings', { data: { sidebar_quota_sources: sources } })
/** TAL-2135: each provider's page pins its own sources; here every source is one provider's account, so one page holds all four pins. */
const accounts = { ...quotas, sources: quotas.sources.map((s) => ({ ...s, provider_id: 'anthropic' })) }
const routeAccounts = (page: Page) => routeProviders(page, () => ({ active_provider: 'anthropic', providers: [{ id: 'anthropic', display_name: 'Claude', has_key: true, configured: true, setup: 'key' }], groups: [{ id: 'configured', provider_ids: ['anthropic'] }] }))
const pinSwitch = (page: Page, name: string) => page.locator('[data-provider-detail] [data-group="quota"]').getByRole('switch', { name: `Show ${name} in sidebar` })
const quotaGroup = (page: Page) => sidebar(page).locator('[data-section="sidebar-quotas"]')
const quotaRow = (page: Page, source: string) => quotaGroup(page).locator(`[data-quota-source="${source}"]`)

/** Pin before the first load: the shell restores settings from its snapshot, so a later write would not show on a reload. The server's projection is owned by `api/settings.test.ts`. */
async function withPins(page: Page, sources: string[], run: () => Promise<void>) {
  await page.route('**/api/provider/quotas**', (route) => route.fulfill({ json: { ...quotas, sidebar_source_ids: sources, sidebar_can_pin: sources.length < 2 } }))
  await pin(page, sources)
  try {
    await page.goto('/skills')
    await settle(page)
    await run()
  } finally {
    await pin(page, [])
  }
}
const insightsLevel = (page: Page, source: string) => page.locator(`[data-section="insights-quotas"] [data-quota-source="${source}"] [data-quota-window="Weekly"]`).getAttribute('data-level')
const openInsightsFrom = async (page: Page, source: string) => {
  await quotaRow(page, source).click()
  await expect(page).toHaveURL(/\/insights\?tab=quotas$/)
  await expect(page.getByRole('tab', { name: 'Quotas' })).toHaveAttribute('aria-selected', 'true')
}

test('pinned quotas show the pace window figures in pinned order and open Insights at the same levels', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await withPins(page, ['qsrc_stale', 'qsrc_weekly'], async () => {
    await expect(quotaGroup(page).getByRole('heading', { level: 3, name: 'Quotas' })).toBeVisible()
    await expect(quotaGroup(page).locator('[data-quota-source]').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-quota-source')))).resolves.toEqual(['qsrc_stale', 'qsrc_weekly'])
    await expect(quotaRow(page, 'qsrc_weekly')).toHaveAttribute('aria-label', 'Claude: 70% Used')
    await expect(quotaRow(page, 'qsrc_weekly')).toContainText('70%')
    const meter = quotaRow(page, 'qsrc_weekly').getByRole('meter')
    await expect(meter).toHaveAttribute('aria-valuenow', '70')
    await expect(meter.locator('div').first()).toHaveAttribute('style', /width: 70%/)
    await expect(meter.locator('div').first()).toHaveClass(/bg-warning/)
    await expect(meter.locator('div').nth(1)).toHaveAttribute('style', /left: 64%/)
    await expect(quotaRow(page, 'qsrc_stale')).toHaveAttribute('aria-label', 'Codex · Work: 40% Used, Last known usage')
    await expect(quotaRow(page, 'qsrc_stale')).toContainText('Last known usage')
    await expect(quotaRow(page, 'qsrc_stale').locator('[role="meter"] > div').first()).toHaveClass(/bg-muted/)
    await page.locator('aside.sidebar').screenshot({ path: info.outputPath('quotas-expanded.png') })

    await openInsightsFrom(page, 'qsrc_weekly')
    await expect(quotaRow(page, 'qsrc_weekly')).toHaveAttribute('data-level', 'warning')
    expect(await insightsLevel(page, 'qsrc_weekly')).toBe('warning')
    await expect(quotaRow(page, 'qsrc_stale')).toHaveAttribute('data-level', 'stale')
    expect(await insightsLevel(page, 'qsrc_stale')).toBe('stale')
  })
})

test('an unavailable source shows its server status at its Insights level', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await withPins(page, ['qsrc_down'], async () => {
    await expect(quotaRow(page, 'qsrc_down')).toContainText('Sign in again')
    await expect(quotaRow(page, 'qsrc_down')).toHaveAttribute('data-level', 'unavailable')
    await openInsightsFrom(page, 'qsrc_down')
    expect(await insightsLevel(page, 'qsrc_down')).toBe('unavailable')
  })
})

test('a credit source shows its amount without a meter, and the rail has no quota element', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await withPins(page, ['qsrc_credits'], async () => {
    await expect(quotaRow(page, 'qsrc_credits')).toContainText('12.5')
    await expect(quotaRow(page, 'qsrc_credits').getByRole('meter')).toHaveCount(0)
    await page.locator('#btnSidebarEdgeToggle').click()
    await expect(row(page, 'Chat')).toBeVisible()
    await expect(page.locator('[data-section="sidebar-quotas"]')).toBeHidden()
    await expect(quotaGroup(page)).toBeHidden()
  })
})

test('with nothing pinned the sidebar has no group and reads no quotas', async ({ page }, info) => {
  desktopOnly(info.project.name)
  let reads = 0
  await page.route('**/api/provider/quotas**', (route) => { reads++; return route.fulfill({ json: quotas }) })
  await page.goto('/skills')
  await settle(page)
  await expect(row(page, 'Skills')).toBeVisible()
  await expect(quotaGroup(page)).toHaveCount(0)
  expect(reads).toBe(0)
})

test('A provider page pins from the server projection, shows a choice at once and rolls a refusal back', async ({ page, errors }, info) => {
  desktopOnly(info.project.name)
  let projection = { sidebar_source_ids: [] as string[], sidebar_can_pin: true }
  await routeAccounts(page)
  await page.route('**/api/provider/quotas**', (route) => route.fulfill({ json: { ...accounts, ...projection } }))
  // Synthetic quota IDs need the same projection on successful saves and reads.
  await page.route(/\/api\/settings$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), ...projection } })
  })
  await page.goto('/settings/providers/anthropic')
  await settle(page)
  const picker = page.locator('[data-provider-detail] [data-group="quota"]')
  const source = (name: string) => pinSwitch(page, name)
  // A write settles on its own quota reread. Moving `projection` on before that read lands would show the next step's pins, so the next click undoes them.
  const reread = () => page.waitForResponse((r) => new URL(r.url()).pathname === '/api/provider/quotas')
  const toggle = async (name: string) => { const read = reread(); await source(name).click(); await read }
  await expect(picker.getByRole('switch')).toHaveCount(4)
  try {
    // The choice shows while the write is still held, before the server has answered.
    let release!: () => void
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() === 'POST') await new Promise<void>((resolve) => { release = resolve })
      await route.fallback()
    })
    await source('Claude').click()
    await expect(source('Claude')).toBeChecked()
    projection = { sidebar_source_ids: ['qsrc_weekly'], sidebar_can_pin: true }
    const read = reread()
    release()
    await expect.poll(async () => (await (await page.request.get('/api/settings')).json() as { sidebar_quota_sources: string[] }).sidebar_quota_sources).toEqual(['qsrc_weekly'])
    await read
    await page.unroute('**/api/settings')

    // The server's `sidebar_can_pin` closes the picker at two, and removing one reopens it.
    projection = { sidebar_source_ids: ['qsrc_weekly', 'qsrc_credits'], sidebar_can_pin: false }
    await toggle('OpenRouter')
    await expect(source('OpenRouter')).toBeChecked()
    await expect(source('Z.ai')).toBeDisabled()
    await expect(source('Claude')).toBeEnabled()
    projection = { sidebar_source_ids: ['qsrc_credits'], sidebar_can_pin: true }
    await toggle('Claude')
    await expect(source('Claude')).not.toBeChecked()
    await expect(source('Z.ai')).toBeEnabled()
    await expect(source('OpenRouter')).toBeChecked()

    // Overlapping refusals restore the confirmed projection without a read, across a remount, even when the read also fails.
    let refuse!: () => void
    const refused = new Promise<void>((resolve) => { refuse = resolve })
    await page.route('**/api/provider/quotas**', (route) => route.fulfill({ status: 500, json: { error: 'Down' } }))
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      await refused
      return route.fulfill({ status: 400, json: { error: 'Refused' } })
    })
    await source('Z.ai').click()
    await expect(source('Z.ai')).toBeChecked()
    // Leaving the page unmounts the pins while the write is still held.
    await sidebar(page).getByRole('link', { name: 'Appearance' }).click()
    await expect(picker).toHaveCount(0)
    await sidebar(page).getByRole('link', { name: 'Providers', exact: true }).click()
    await page.locator('[data-provider="anthropic"]').getByRole('link', { name: 'Claude' }).click()
    await source('OpenRouter').click()
    await expect(source('OpenRouter')).not.toBeChecked()
    refuse()
    await expect(page.getByText('Refused').first()).toBeVisible()
    await expect(source('Z.ai')).not.toBeChecked()
    await expect(source('OpenRouter')).toBeChecked()

    // A write that succeeded survives a later refusal, even with the reread failing.
    await page.unroute('**/api/settings')
    let settle!: () => void
    const held = new Promise<void>((resolve) => { settle = resolve })
    let posts = 0
    // The save's own projection decides the rollback state, not the stored pins, which still hold a source no longer listed.
    const saved = { sidebar_quota_sources: ['qsrc_gone', 'qsrc_weekly'], sidebar_source_ids: ['qsrc_credits', 'qsrc_weekly'], sidebar_can_pin: false }
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      await held
      return ++posts === 1 ? route.fulfill({ json: saved }) : route.fulfill({ status: 400, json: { error: 'Refused' } })
    })
    await source('Claude').click()
    await expect(source('Claude')).toBeChecked()
    await source('OpenRouter').click()
    await expect(source('OpenRouter')).not.toBeChecked()
    const refusal = page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.status() === 400)
    settle()
    await refusal
    await expect(source('OpenRouter')).toBeChecked()
    await expect(source('Claude')).toBeChecked()

    // Settings has no destinations column, so the rows show on leaving it.
    await sidebar(page).getByRole('button', { name: 'Back', exact: true }).click()
    await expect(quotaRow(page, 'qsrc_credits')).toBeVisible()
    await expect(quotaRow(page, 'qsrc_down')).toHaveCount(0)
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await pin(page, [])
    errors.splice(0, errors.length, ...errors.filter((e) => !/POST .*\/api\/settings|GET .*\/api\/provider\/quotas|status of (400|500)/.test(e)))
  }
})

test('a confirmed first pin stays in the sidebar when a later choice is refused and the settings reread fails', async ({ page, errors }, info) => {
  desktopOnly(info.project.name)
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let posts = 0
  let readsFail = false
  await routeAccounts(page)
  await page.route('**/api/provider/quotas**', (route) => route.fulfill({ json: { ...accounts, sidebar_source_ids: posts ? ['qsrc_weekly'] : [], sidebar_can_pin: true } }))
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'POST') return readsFail ? route.fulfill({ status: 500, json: { error: 'Down' } }) : route.fallback()
    await held
    return ++posts === 1 ? route.fulfill({ json: { sidebar_quota_sources: ['qsrc_weekly'], sidebar_source_ids: ['qsrc_weekly'], sidebar_can_pin: true } }) : route.fulfill({ status: 400, json: { error: 'Refused' } })
  })
  await page.goto('/settings/providers/anthropic')
  await settle(page)
  const source = (name: string) => pinSwitch(page, name)
  await source('Claude').click()
  await expect(source('Claude')).toBeChecked()
  await source('Z.ai').click()
  await expect(source('Z.ai')).toBeChecked()
  readsFail = true
  const refusal = page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.status() === 400)
  release()
  await refusal
  await sidebar(page).getByRole('button', { name: 'Back', exact: true }).click()
  await expect(quotaRow(page, 'qsrc_weekly')).toBeVisible()
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  errors.splice(0, errors.length, ...errors.filter((e) => !/\/api\/settings|status of (400|500)/.test(e)))
})

test('the phone drawer shows pinned quotas and a row closes it into Insights', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'the drawer is phone chrome')
  await withPins(page, ['qsrc_weekly', 'qsrc_stale'], async () => {
    await page.locator('#btnHamburger').click()
    await expect(quotaRow(page, 'qsrc_weekly')).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath('quotas-drawer.png') })
    await quotaRow(page, 'qsrc_weekly').click()
    await expect(page).toHaveURL(/\/insights\?tab=quotas$/)
    await expect(page.locator('aside.sidebar.mobile-open')).toHaveCount(0)
  })
})

/** Desktop Settings at 1440x900, opened from Skills through the sidebar's Settings row. */
async function settingsFromSkills(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/skills')
  await settle(page)
  await sidebar(page).evaluate((el) => { el.dataset.shellMarker = 'kept' })
  await row(page, 'Settings').click()
  await expect(page).toHaveURL(/\/settings\/appearance$/)
}

/** Settings swaps only the destinations for its sections; the brand and footer stay available. */
test('Settings keeps the brand and footer around its sections', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await feedbackSettings(page, true)
  await settingsFromSkills(page)
  await expect(sidebar(page)).toHaveAttribute('data-shell-marker', 'kept')
  await expect(page.locator('#themePickerGrid')).toBeVisible()
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(300)
  expect(await left(page, '#main')).toBe(300)
  expect(await controls(page)).toEqual(['New conversation', 'No password', 'Back', 'Send feedback', 'Notifications'])
  await expect(page.locator('nav[aria-label="Primary navigation"]')).toHaveCount(1)
  await expect(sidebar(page).locator('#settingsMenu [data-settings-section="system"]')).toBeVisible()
  await expect(sidebar(page).locator('[data-panel="tasks"], [data-panel="settings"], #sessionList')).toHaveCount(0)
  const footer = sidebar(page).locator('.sidebar-footer')
  await expect(footer.getByRole('button', { name: 'Back', exact: true })).toBeVisible()
  await footer.getByRole('button', { name: 'Notifications', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Notifications', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await footer.getByRole('button', { name: 'Send feedback', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Send feedback', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.locator('#main .settings-section-title').click()
  await settle(page)
  await expect(page.locator('main#main')).toHaveClass(/showing-settings/)
  await expect(page.locator('html')).not.toHaveClass(/hub-active/)
  await page.screenshot({ path: info.outputPath('settings-desktop.png') })
  await button(page, 'New conversation').click()
  await expect(page).toHaveURL(/\/$/)
})

test('at short and phone sizes only the Settings section list scrolls; the shared controls keep their own space', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await feedbackSettings(page, true)
  await settingsFromSkills(page)
  for (const viewport of [{ name: 'mobile', width: 390, height: 844 }, ...DUO_VIEWPORTS]) {
    await page.setViewportSize(viewport)
    await settle(page)
    if (viewport.width <= 640) await page.locator('#btnHamburger').click()
    await expect(button(page, 'New conversation')).toBeInViewport({ ratio: 1 })
    for (const name of ['Back', 'Send feedback', 'Notifications']) await expect(button(page, name), viewport.name).toBeInViewport({ ratio: 1 })
    const last = sidebar(page).locator('[data-settings-section="about"]')
    await sidebar(page).locator('#panelSettings .sidebar-scroll').evaluate((el) => { el.scrollTop = el.scrollHeight })
    await expect(last).toBeInViewport({ ratio: 1 })
    const bounds = await sidebar(page).evaluate((el) => {
      const brand = el.querySelector('.sidebar-brand')!.getBoundingClientRect()
      const panel = el.querySelector('#panelSettings')!
      const menu = panel.getBoundingClientRect()
      const footer = el.querySelector('.sidebar-footer')!.getBoundingClientRect()
      return { fits: brand.bottom <= menu.top && menu.bottom <= footer.top, overflow: document.documentElement.scrollWidth > innerWidth || panel.scrollWidth > panel.clientWidth }
    })
    expect(bounds, viewport.name).toEqual({ fits: true, overflow: false })
    await page.screenshot({ path: info.outputPath(`settings-${viewport.name}.png`) })
    if (viewport.width <= 640) await button(page, 'Close menu').click()
  }
})

test('turning off Show Feedback saves it and removes Send feedback from the Settings footer', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await feedbackSettings(page, true)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/settings/navigation')
  await settle(page)
  const feedbackToggle = page.getByRole('button', { name: 'Show Feedback', exact: true })
  await expect(feedbackToggle).toHaveAttribute('aria-pressed', 'true')
  await feedbackSettings(page, false)
  const saved = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/api/settings'))
  await feedbackToggle.click()
  const response = await saved
  expect(response.request().postDataJSON()).toMatchObject({ show_sidebar_feedback: false })
  expect(response.ok()).toBe(true)
  await sidebar(page).locator('[data-settings-section="appearance"]').click()
  await expect(button(page, 'Send feedback')).toHaveCount(0)
})

/** The rail's visible rows by name and its separators as `|`, top to bottom. */
const railItems = (page: Page) => sidebar(page).locator('.sidebar-row:visible, .sidebar-rail-separator:visible').evaluateAll((nodes) => nodes.map((node) => (node.classList.contains('sidebar-rail-separator') ? '|' : node.getAttribute('aria-label'))))
// Each section keeps its accessible name even when the caption has to be shorter.
const railLabels: Record<SettingsSectionId, [name: string, caption?: string]> = {
  appearance: ['Appearance', 'Appear.'], chat: ['Chat'], navigation: ['Navigation', 'Nav'],
  notifications: ['Notifications', 'Notifs'], speech: ['Speech'], models: ['Models'], providers: ['Providers'],
  keys: ['Environment keys', 'Keys'], tools: ['Tools'], profiles: ['Profiles'], workspaces: ['Spaces'],
  extensions: ['Extensions'], access: ['Access'], system: ['System'], logs: ['Logs'], about: ['About'],
}
const SETTINGS_RAIL = [
  ...SETTINGS_MENU.flatMap(([, ids]) => ['|', ...ids.map((id) => railLabels[id][0])]),
  'No password', 'Back', 'Send feedback', 'Notifications',
]

/** The stored rail choice applies on Settings too; the sections scroll between the brand and footer. */
test('Settings collapses to a rail of Back and its sections by the one stored choice', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await feedbackSettings(page, true)
  await page.setViewportSize({ width: 1440, height: 900 })
  await collapsedOn(page, '/skills')
  await row(page, 'Settings').click()
  await expect(page).toHaveURL(/\/settings\/appearance$/)
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(64)
  expect(await left(page, '#main')).toBe(64)
  expect(await railItems(page)).toEqual(SETTINGS_RAIL)
  await expect(button(page, 'New conversation')).toBeInViewport({ ratio: 1 })
  for (const section of await sidebar(page).locator('[data-settings-section]').all()) {
    await section.scrollIntoViewIfNeeded()
    await expect(section).toBeInViewport({ ratio: 1 })
  }
  for (const name of ['Back', 'Send feedback', 'Notifications']) await expect(button(page, name)).toBeInViewport({ ratio: 1 })
  const captions = SETTINGS_MENU.flatMap(([, ids]) => ids.map((id) => {
    const [name, caption] = railLabels[id]
    return caption ?? name
  }))
  expect(await sidebar(page).locator('[data-settings-section] .sidebar-row-caption').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-caption')))).toEqual(captions)
  const appearance = sidebar(page).locator('[data-settings-section="appearance"]')
  await expect(appearance).toHaveAttribute('aria-current', 'page')
  await expect(appearance).toHaveClass(/\bactive\b/)
  // One list in both states: the head, the field, the group headers and the profile link fold away and are inert.
  await expect(sidebar(page).locator('[data-settings-section="system"]')).toHaveCount(1)
  for (const selector of ['#panelSettings .panel-head', '#settingsSearch', '[data-settings-group] h3', '[data-settings-profile-link]']) {
    const part = sidebar(page).locator(selector).first()
    await expect(part, selector).toBeHidden()
    expect(await part.evaluate((el) => el.closest('[inert]') !== null), selector).toBe(true)
  }
  await page.locator('aside.sidebar').screenshot({ path: info.outputPath('settings-rail.png') })

  // A section row keeps the rail.
  await sidebar(page).getByRole('link', { name: 'System', exact: true }).click()
  await expect(page).toHaveURL(/\/settings\/system$/)
  await expect(sidebar(page).locator('[data-settings-section="system"]')).toHaveAttribute('aria-current', 'page')
  expect(await width(page, 'aside.sidebar')).toBe(64)

  // The edge tab and the shortcut write the one stored choice.
  const edge = page.locator('#btnSidebarEdgeToggle')
  await edge.click()
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(300)
  expect(await stored(page, 'hermes-webui-sidebar-collapsed')).toBe('0')
  await expect(button(page, 'Search')).toBeVisible()
  await expect(sidebar(page).locator('[data-settings-group] h3')).toHaveText(['Interface', 'Profile', 'Server'])
  await edge.click()
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(64)
  expect(await stored(page, 'hermes-webui-sidebar-collapsed')).toBe('1')
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur() })
  await page.keyboard.press('ControlOrMeta+b')
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(300)
  expect(await stored(page, 'hermes-webui-sidebar-collapsed')).toBe('0')
  await page.keyboard.press('ControlOrMeta+b')
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(64)
  expect(await stored(page, 'hermes-webui-sidebar-collapsed')).toBe('1')

  // Leaving keeps the stored rail.
  await button(page, 'Back').click()
  await expect(page).toHaveURL(/\/skills$/)
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(64)
  expect(await stored(page, 'hermes-webui-sidebar-collapsed')).toBe('1')
})

/** TAL-2183: no container clips a rail caption, so one wider than the rail ends in its own ellipsis, on Settings' rail and every other page's. */
test('a rail caption wider than the rail is never clipped and ends in an ellipsis', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.setViewportSize({ width: 1440, height: 900 })
  for (const path of ['/skills', '/settings/system']) {
    await collapsedOn(page, path)
    expect(await width(page, 'aside.sidebar'), path).toBe(64)
    const fit = await sidebar(page).locator('.sidebar-row:visible').evaluateAll((rows) => rows.flatMap((row) => {
      const caption = row.querySelector('.sidebar-row-caption')
      if (!caption) return []
      caption.setAttribute('data-caption', 'Benachrichtigungseinstellungen')
      const box = caption.getBoundingClientRect()
      // Every ancestor that clips must hold the whole caption box, or both its ends (the ellipsis included) are cut.
      let unclipped = true
      for (let node = row.parentElement; node && node.tagName !== 'ASIDE'; node = node.parentElement) {
        if (getComputedStyle(node).overflowX === 'visible') continue
        const left = node.getBoundingClientRect().left + node.clientLeft
        if (box.left < left - 0.5 || box.right > left + node.clientWidth + 0.5) unclipped = false
      }
      const style = getComputedStyle(caption)
      return [{ name: row.getAttribute('aria-label'), unclipped, overflows: caption.scrollWidth > caption.clientWidth, ellipsis: style.textOverflow === 'ellipsis' && style.overflow === 'hidden' }]
    }))
    expect(fit.length, path).toBeGreaterThan(5)
    for (const caption of fit) expect(caption, `${path} ${String(caption.name)}`).toMatchObject({ unclipped: true, overflows: true, ellipsis: true })
  }
})

test('Back keeps the query of the page it returns to, and goes to the chat after a direct load of Settings', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.goto('/insights?tab=usage')
  await settle(page)
  await row(page, 'Settings').click()
  await expect(page).toHaveURL(/\/settings\/appearance$/)
  await expect(button(page, 'Back')).toBeVisible()
  await button(page, 'Back').click()
  await expect(page).toHaveURL(/\/insights\?tab=usage$/)

  await page.goto('/settings/about')
  await settle(page)
  await button(page, 'Back').click()
  await expect(page).not.toHaveURL(/settings/)
  await expect(sidebar(page).locator('#sessionList')).toBeVisible()
  await expect(page.locator('main#main')).not.toHaveClass(/showing-/)
})

test('at tablet width Settings tiles its section list, and an open overlay does not follow it there', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.setViewportSize({ width: 800, height: 900 })
  await page.goto('/skills')
  await settle(page)
  await page.locator('#btnHamburger').click()
  await expect(sidebar(page).locator('#sessionList')).toBeVisible()
  await page.keyboard.press('ControlOrMeta+,')
  await expect(page).toHaveURL(/\/settings\/appearance$/)
  await expect(page.locator('.sidebar-scrim')).toHaveCount(0)
  await expect(page.locator('#btnHamburger')).toHaveCount(0)
  await expect(page.locator('#btnSidebarEdgeToggle')).toHaveCount(0)
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(300)
  expect(await left(page, '#main')).toBe(300)
  await page.keyboard.press('ControlOrMeta+b')
  await expect(page.locator('.sidebar-scrim')).toHaveCount(0)
  expect(await width(page, 'aside.sidebar')).toBe(300)
  await page.screenshot({ path: info.outputPath('settings-tablet.png') })
  await button(page, 'Back').click()
  await expect(page).toHaveURL(/\/skills$/)
  await expect.poll(() => width(page, 'aside.sidebar')).toBe(64)
  await expect(page.locator('.sidebar-scrim')).toHaveCount(0)
})

test('first paint on Settings draws the stored state like any other page', async ({ page }, info) => {
  desktopOnly(info.project.name)
  // Only the pre-paint script runs, so the frame is what the page shows before the module entry mounts.
  await page.route(/\.js(\?|$)/, (route) => (route.request().url().includes('prepaint') ? route.continue() : route.fulfill({ contentType: 'text/javascript', body: '' })))
  const frame = () => page.locator('#app').evaluate((el) => (el.childElementCount === 0 ? getComputedStyle(el, '::before').width : 'mounted'))
  await page.setViewportSize({ width: 1440, height: 900 })
  for (const [collapsed, path, expected] of [['1', '/settings/appearance', '64px'], ['1', '/skills', '64px'], ['0', '/settings/appearance', '300px'], ['0', '/skills', '300px']] as const) {
    await page.goto('/skills')
    await page.evaluate((value) => { localStorage.setItem('hermes-webui-sidebar-collapsed', value) }, collapsed)
    await page.goto(path)
    expect(await frame(), `${path} stored ${collapsed}`).toBe(expected)
  }
})

test('the phone drawer on Settings has Back and the sections, and Back closes it on the page the user came from', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'the drawer is phone chrome')
  await page.goto('/skills')
  await settle(page)
  const drawer = page.locator('aside.sidebar.mobile-open')
  await page.locator('#btnHamburger').click()
  await row(page, 'Settings').click()
  await expect(page).toHaveURL(/\/settings\/appearance$/)
  await expect(drawer).toHaveCount(0)
  await page.locator('#btnHamburger').click()
  await expect(drawer).toBeInViewport({ ratio: 1 })
  expect(await width(page, 'aside.sidebar')).toBe(390)
  expect(await controls(page)).toEqual(['New conversation', 'No password', 'Back', 'Notifications'])
  await expect(sidebar(page).locator('#settingsMenu [data-settings-section="system"]')).toBeVisible()
  await expect(sidebar(page).locator('#sessionList')).toHaveCount(0)
  await expect(sidebar(page).locator('.sidebar-footer').getByRole('button', { name: 'Back', exact: true })).toBeVisible()
  await page.screenshot({ path: info.outputPath('settings-drawer.png') })
  await page.locator('[data-settings-section="system"]').click()
  await expect(page).toHaveURL(/\/settings\/system$/)
  await expect(drawer).toHaveCount(0)
  await page.locator('#btnHamburger').click()
  await button(page, 'Back').click()
  await expect(page).toHaveURL(/\/skills$/)
  await expect(drawer).toHaveCount(0)
  await expect(page.locator('.tabbar [data-tab]')).toHaveText(['Chat', 'Tasks', 'Kanban', 'Agent', 'More'])
})

test('collapsing and expanding morph one set of rows: icons stay put, nothing blanks and the list never squeezes', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.evaluate(() => { localStorage.setItem('hermes-webui-sidebar-width', '360'); localStorage.setItem('hermes-webui-sidebar-collapsed', '1') })
  await page.reload()
  await settle(page)

  const assertMorph = ({ frames, transitions }: Awaited<ReturnType<typeof framesOfToggle>>) => {
    const widths = frames.map((frame) => frame.aside)
    expect(transitions, 'the width animates').toContain('width')
    const direction = Math.sign(widths.at(-1)! - widths[0]!)
    expect(widths.filter((w, i) => i > 0 && (w - widths[i - 1]!) * direction < 0), 'the width never reverses').toEqual([])
    expect(frames.filter((frame) => frame.rowOpacity !== 1), 'the destination rows never fade').toEqual([])
    const icons = frames.map((frame) => frame.icon ?? 0)
    expect(Math.max(...icons) - Math.min(...icons), 'the icon stays put').toBeLessThanOrEqual(12)
    expect(frames.filter((frame) => (frame.list ?? 0) < 344), 'the list holds its stored width').toEqual([])
  }

  const expanding = await framesOfToggle(page)
  assertMorph(expanding)
  expect(expanding.frames.at(-1)?.aside).toBe(360)
  expect(expanding.frames.at(-1)?.opacity).toBe(1)
  expect(expanding.frames.filter((frame) => frame.aside < 360 && frame.handle === 'visible'), 'the resize handle takes no hover as it sweeps past a pointer on the edge tab').toEqual([])

  const collapsing = await framesOfToggle(page)
  assertMorph(collapsing)
  expect(collapsing.frames.at(-1)?.aside).toBe(64)
  expect(collapsing.frames.at(-1)?.opacity).toBe(0)
})

test('once the motion settles, rows the state hides take no focus', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await collapsedOn(page, '/skills')
  const newChat = page.locator('#btnNewChat')
  const chat = page.locator('aside.sidebar [data-panel="chat"]')
  const logs = page.locator('aside.sidebar [data-panel="todos"]')
  const takesFocus = (control: typeof chat) => control.evaluate((el) => { (el as HTMLElement).focus(); return document.activeElement === el })
  await expect(newChat).toBeHidden()
  expect(await takesFocus(newChat)).toBe(false)
  expect(await takesFocus(chat)).toBe(true)
  expect(await takesFocus(logs)).toBe(true)

  await page.locator('#btnSidebarEdgeToggle').click()
  await expect(chat).toBeHidden()
  await expect(logs).toBeHidden()
  expect(await takesFocus(chat)).toBe(false)
  expect(await takesFocus(logs)).toBe(false)
  expect(await takesFocus(newChat)).toBe(true)
})

test('reduced motion toggles at once with no fade', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.goto('/')
  await settle(page)
  const instant = ({ frames }: Awaited<ReturnType<typeof framesOfToggle>>) => frames.filter((frame) => (frame.aside !== 300 && frame.aside !== 64) || frame.opacity !== (frame.aside === 64 ? 0 : 1))
  const collapsing = await framesOfToggle(page)
  expect(instant(collapsing)).toEqual([])
  expect(collapsing.frames.at(-1)?.aside).toBe(64)
  const expanding = await framesOfToggle(page)
  expect(instant(expanding)).toEqual([])
  expect(expanding.frames.at(-1)?.aside).toBe(300)
})

test('a stored collapse paints on load with no transition', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await recordTransitions(page)
  await collapsedOn(page, '/')
  expect(await width(page, 'aside.sidebar')).toBe(64)
  expect(await transitions(page)).toEqual([])
})

test('dragging the edge resizes the column and its content with the pointer, with no transition lag', async ({ page }, info) => {
  desktopOnly(info.project.name)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/')
  await settle(page)
  const box = await page.locator('#sidebarResize').boundingBox()
  if (!box) throw new Error('no resize handle')
  await page.mouse.move(box.x + 3, box.y + 100)
  await page.mouse.down()
  await page.mouse.move(box.x + 103, box.y + 100)
  expect(await width(page, 'aside.sidebar')).toBe(400)
  expect(await width(page, '.sidebar-panel > *')).toBe(384)
  await page.mouse.up()
  expect(await stored(page, 'hermes-webui-sidebar-width')).toBe('400')
})

/** TAL-2184: the Chats and Settings heads open their search in the row, on the column's own surface, at every width. */
test('a panel head opens its search in the row with no surface behind it', async ({ page }, info) => {
  const coarse = info.project.name === 'mobile'
  for (const [path, panel, field] of [['/', '#panelChat', '#sessionSearch'], ['/settings/system', '#panelSettings', '#settingsSearch']] as const) {
    await page.goto(path)
    await settle(page)
    const hamburger = page.locator('#btnHamburger')
    if (await hamburger.isVisible()) await hamburger.click()
    const head = sidebar(page).locator(`${panel} .panel-search`)
    const glass = head.getByRole('button', { name: 'Search', exact: true })
    await expect(sidebar(page).locator(field), path).toBeHidden()
    await expect(glass, path).toHaveAttribute('aria-expanded', 'false')
    if (coarse) expect(await width(page, `${panel} .panel-search-trigger`), path).toBe(44)
    await glass.click()
    await expect(sidebar(page).locator(field), path).toBeFocused()
    // Nothing is painted behind the field: the title and the glass hide instead of being covered.
    expect(await head.locator('.panel-search-bar').evaluate((el) => getComputedStyle(el).backgroundColor), path).toBe('rgba(0, 0, 0, 0)')
    await expect.poll(() => head.locator('.panel-head > :first-child').evaluate((el) => getComputedStyle(el).visibility), path).toBe('hidden')
    await expect(glass, path).toBeHidden()
    if (panel === '#panelChat') await expect(head.getByRole('button', { name: /^Chat filters/ })).toBeVisible()
    const close = head.getByRole('button', { name: 'Close', exact: true })
    if (coarse) expect(await close.evaluate((el) => el.getBoundingClientRect().width), path).toBe(44)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), path).toBe(true)
    await page.screenshot({ path: info.outputPath(`${panel.slice(1)}-search-open.png`) })
    await close.click()
    await expect(glass, path).toBeFocused()
    await expect(sidebar(page).locator(field), path).toBeHidden()
  }
})
