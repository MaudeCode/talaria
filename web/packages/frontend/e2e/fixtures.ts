import { readFileSync } from 'node:fs'
import type { MessageQueue, QueuedMessage, SettingsSectionId, SettingsSectionGroup } from '@maudecode/talaria-web-contracts'
import { createServer, type ServerResponse } from 'node:http'
import { test as base, expect, type ConsoleMessage, type Locator, type Page, type Route } from '@playwright/test'

// The contracts suite pins this fixture to the section schema. Both menu layouts must render that order.
const settings = JSON.parse(readFileSync(new URL('../../../../contracts/fixtures/settings-sections.json', import.meta.url), 'utf8')) as {
  sections: SettingsSectionId[]
  groups: Record<SettingsSectionId, SettingsSectionGroup>
}
export const SETTINGS_MENU = ['Interface', 'Profile', 'Server'].map((title) =>
  [title, settings.sections.filter((id) => settings.groups[id] === title.toLowerCase())] as const)

/** Console errors and page exceptions fail the test; the allowlist is deliberately tiny. */
const BENIGN = [
  /favicon/i,
  /service worker/i,
  /sw\.js/i,
  /the server responded with a status of (40[134]|503)/i,
  // A deliberately wrong password in auth.spec.ts.
  /\/api\/auth\/login$/,
  // Server-side backpressure: the per-client SSE cap (server api/sse-routes.ts) counts
  // streams from earlier tests until their disconnect is noticed; EventSource
  // reconnects on 503 by specification, so the UI self-heals.
  /503 GET .*\/api\/sessions\/events$/,
  // Kanban needs the Agent sidecar; without it the server answers 503 "kanban unavailable" by
  // design (server tools/kanban.ts) and the page shows its unavailable state.
  /503 GET .*\/api\/kanban\/(boards?|tasks?(\/[^/?]+)?|stats)(\?|$)/,
]

/** TAL-1712: the bootstrap's `shell` stands in for these reads, so a spec that mocks one must get a bootstrap without it. */
const SHELL_READS = ['settings', 'profiles', 'workspaces', 'projects'].map((name) => new URL(`http://127.0.0.1/api/${name}`))
const BOOTSTRAP = new URL('http://127.0.0.1/api/bootstrap')
type RouteUrl = Parameters<Page['route']>[0]

/** Playwright's URL glob (`**` any characters, `*` any but `/`), enough for the patterns specs pass. */
function routeMatches(pattern: RouteUrl, url: URL): boolean {
  if (typeof pattern === 'function') return pattern(url)
  if (pattern instanceof RegExp) return new RegExp(pattern.source, pattern.flags.replace('g', '')).test(url.href)
  if (typeof pattern !== 'string') return pattern.test(url.href)
  const source = pattern.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replaceAll('\u0000', '.*')
  return new RegExp(`^${source}$`).test(url.href)
}

/**
 * TAL-2599: `route.fetch()` pools keep-alive sockets, and the Web server closes one idle for 30 s. A busy worker can
 * write its next fetch on a pooled socket as the server closes it (`socket hang up`), so every routed fetch opens its own.
 */
function freshConnection(route: Route): void {
  const fetch = route.fetch.bind(route)
  route.fetch = (options = {}) => fetch({ ...options, headers: { ...(options.headers ?? route.request().headers()), connection: 'close' } })
}

export interface LiveStreamOptions {
  /** The page requests the stand-in answers, each with its own path and query. Default: the chat run stream. */
  urls?: RouteUrl[]
  /** The frames a new connection gets first; `null` turns the request away with a 404. */
  open?: (request: URL) => string | null | undefined
}

/** A stand-in SSE server the page's live streams reach, held open until the test writes or ends them. */
export interface LiveStream {
  /** Every request the stand-in took, in order, with the page's own path and query. */
  readonly requests: URL[]
  /** Writes `frame` to each open connection whose request `to` matches, by default every open one. */
  send(frame: string, to?: (request: URL) => boolean): void
  /** Ends each open connection `to` matches, after writing `frame` when given. */
  end(frame?: string, to?: (request: URL) => boolean): void
  /** How many connections `to` matches are open now, by default all of them. */
  connected(to?: (request: URL) => boolean): number
}

/** The `liveStream` fixture: starts a stand-in for `targets` (a page, a context, or several). */
export type StartLiveStream = (targets: Pick<Page, 'route'> | Pick<Page, 'route'>[], options?: LiveStreamOptions) => Promise<LiveStream>

/** One SSE frame: `event` with `data` as JSON, after `id` when given. */
export const sseFrame = (event: string, data: unknown, id?: string) => `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

/** Starts a stand-in on its own port and routes `targets`' matching requests to it (`liveStream` fixture). */
async function startLiveStream(targets: Pick<Page, 'route'> | Pick<Page, 'route'>[], { urls = ['**/api/chat/stream?**'], open }: LiveStreamOptions = {}) {
  const requests: URL[] = []
  const connections = new Map<ServerResponse, URL>()
  const server = createServer((incoming, response) => {
    const request = new URL(incoming.url ?? '/', 'http://stand-in')
    requests.push(request)
    const first = open?.(request)
    if (first === null) return void response.writeHead(404).end()
    // The page's own origin: a spec may load the app from `localhost` as well as the base URL.
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': incoming.headers.origin ?? new URL(process.env.HERMES_E2E_BASE_URL!).origin, 'Access-Control-Allow-Credentials': 'true' })
    connections.set(response, request)
    response.on('close', () => connections.delete(response))
    if (first) response.write(first)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing live stream port')
  for (const target of Array.isArray(targets) ? targets : [targets]) {
    for (const url of urls) {
      await target.route(url, (route) => {
        const { pathname, search } = new URL(route.request().url())
        return route.continue({ url: `http://127.0.0.1:${String(address.port)}${pathname}${search}` })
      })
    }
  }
  const matching = (to: (request: URL) => boolean) => [...connections].filter(([, request]) => to(request)).map(([response]) => response)
  const stream: LiveStream = {
    requests,
    send: (frame, to = () => true) => { for (const response of matching(to)) response.write(frame) },
    end: (frame, to = () => true) => { for (const response of matching(to)) response.end(frame) },
    connected: (to = () => true) => matching(to).length,
  }
  const close = async () => {
    stream.end()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => { resolve() }))
  }
  return { stream, close }
}

export const test = base.extend<{ errors: string[]; shellMocks: undefined; liveStream: StartLiveStream }>({
  /**
   * A spec that mocks a shell read keeps reading it through its mock: once it routes one, every bootstrap the page gets
   * drops `shell`, including one a spec's own `/api/bootstrap` route fulfills from `route.fetch()`. Every page and
   * context route's `route.fetch()` opens a fresh connection (`freshConnection`).
   */
  shellMocks: [async ({ context, page }, use) => {
    let mocked = false
    const withoutShell = (json: unknown): unknown => {
      if (!mocked || !json || typeof json !== 'object') return json
      const copy = { ...json }
      Reflect.deleteProperty(copy, 'shell')
      return copy
    }
    // Page and context routes alike: a spec may mock a shell read on either.
    for (const target of [page, context] as Pick<Page, 'route'>[]) {
      const route = target.route.bind(target)
      target.route = async (url, routeHandler, options) => {
        const handler: typeof routeHandler = (routed, request) => { freshConnection(routed); return routeHandler(routed, request) }
        if (!mocked && SHELL_READS.some((read) => routeMatches(url, read))) {
          mocked = true
          await page.route('**/api/bootstrap', async (bootstrap) => {
            const response = await bootstrap.fetch()
            await bootstrap.fulfill({ response, json: withoutShell(await response.json()) })
          })
        }
        if (!routeMatches(url, BOOTSTRAP)) return route(url, handler, options)
        return route(url, (bootstrap, request) => {
          const fulfill = bootstrap.fulfill.bind(bootstrap)
          bootstrap.fulfill = (fulfilled) => fulfill(fulfilled && 'json' in fulfilled ? { ...fulfilled, json: withoutShell(fulfilled.json) } : fulfilled)
          return handler(bootstrap, request)
        }, options)
      }
    }
    await use(undefined)
    // A boot or profile switch can still be reading the bootstrap when the test ends; its route must not fail the test then.
    // A spec may already have closed its page or context, which leaves no route running there.
    const closed = (error: unknown) => { if (!String(error).includes('has been closed')) throw error }
    if (mocked) await Promise.all([page.unrouteAll({ behavior: 'ignoreErrors' }).catch(closed), context.unrouteAll({ behavior: 'ignoreErrors' }).catch(closed)])
  }, { auto: true }],
  errors: [async ({ page }, use) => {
    const errors: string[] = []
    const onConsole = (msg: ConsoleMessage) => {
      if (msg.type() === 'error' && !BENIGN.some((re) => re.test(msg.text()))) errors.push(msg.text())
    }
    // TAL-372: specs that mock their session in the page have no server record of it, so the composer's background card
    // gets an empty list by default; a spec that tests background work routes its own (later routes win).
    // TAL-567: the Kanban page holds an event stream; by default it says hello and reconnects each second, so the page
    // still reaches network idle. A spec that tests live refresh routes its own.
    await page.route('**/api/kanban/events/stream**', (route) => route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: 'retry: 1000\n\nevent: hello\ndata: {}\n\n' }))
    await page.route('**/api/background/tasks?**', (route) => route.fulfill({ json: { session_id: new URL(route.request().url()).searchParams.get('session_id') ?? '', agent_available: true, tasks: [], pinned_count: 0 } }))
    // TAL-564: likewise the composer's server draft reads empty and accepts saves; draft-sync.spec.ts unroutes this.
    await page.route('**/api/session/draft**', (route) => route.fulfill({ json: { ok: true, draft: { text: '', files: [] }, draft_version: null } }))
    page.on('console', onConsole)
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`))
    page.on('response', (res) => {
      // Name the failing request: the console only says "Failed to load resource".
      const line = `${res.status()} ${res.request().method()} ${res.url()}`
      if (res.status() >= 400 && !BENIGN.some((re) => re.test(line))) errors.push(line)
    })
    await use(errors)
    expect(errors, 'no console errors or uncaught exceptions').toEqual([])
  }, { auto: true }],
  /**
   * `liveStream(page, options)` starts a stand-in SSE server for this test alone. Teardown ends its connections and closes
   * it whether the test passed or threw, before `errors` checks the console, so no port outlives the test.
   */
  liveStream: async ({ errors }, provide) => {
    // Depending on `errors` makes Playwright tear this fixture down first, so a stand-in's close runs before the console check.
    void errors
    const started: (() => Promise<void>)[] = []
    await provide(async (targets, options) => {
      const { stream, close } = await startLiveStream(targets, options)
      started.push(close)
      return stream
    })
    await Promise.all(started.map((close) => close()))
  },
})

export { expect }

/** One chat's queue on a stand-in server (TAL-3609). `queue` is what its session reads and events carry. */
export interface ServerQueue { readonly queue: MessageQueue; texts: () => string[]; /** The queue actions requested, in order. */ requests: string[]; replace: (entries: QueuedMessage[], refused?: MessageQueue['refused']) => MessageQueue }
/** Answers `target`'s queue requests for `sid` from one list, which starts with a message per `texts` entry. */
export async function serverQueue(target: Pick<Page, 'route'>, sid: string, texts: string[] = [], onChange: (queue: MessageQueue) => void = () => undefined): Promise<ServerQueue> {
  const message = (request_id: string, text: string): QueuedMessage => ({ id: request_id, request_id, text, attachments: [], interrupt: false })
  let queue: MessageQueue = { revision: 1, entries: texts.map((text, i) => message(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, text)), refused: null }
  const requests: string[] = []
  const replace = (entries: QueuedMessage[], refused: MessageQueue['refused'] = null) => { queue = { revision: queue.revision + 1, entries, refused }; onChange(queue); return queue }
  await target.route('**/api/chat/queue/*', async (route) => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1)!
    const body = route.request().postDataJSON() as { id: string; request_id: string; text: string; interrupt?: boolean; before_id?: string | null }
    requests.push(action)
    const rest = queue.entries.filter((entry) => entry.id !== body.id)
    const moved = queue.entries.filter((entry) => entry.id === body.id)
    if (action === 'add') replace([...queue.entries, { ...message(body.request_id, body.text), interrupt: body.interrupt === true }])
    else if (action === 'edit') replace(queue.entries.map((entry) => entry.id === body.id ? { ...entry, text: body.text } : entry))
    else if (action === 'remove') replace(rest)
    else if (action === 'move') replace(rest.toSpliced(body.before_id === null ? rest.length : rest.findIndex((entry) => entry.id === body.before_id), 0, ...moved))
    await route.fulfill({ json: { session_id: sid, queue } })
  })
  return { get queue() { return queue }, texts: () => queue.entries.map((entry) => entry.text), requests, replace }
}

/** TAL-2099: the titlebar shows its profile chip only with Settings > Navigation's Profile switcher shown. */
export async function showTitlebarProfile(page: Page): Promise<void> {
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch()
    return route.fulfill({ response, json: { ...await response.json(), show_titlebar_profile: true } })
  })
}

/** Settings stays tiled on tablets. Chats uses a rail there and both use a drawer on phones. */
export async function openSidebar(page: Page) {
  const sidebar = page.locator('aside.sidebar')
  const settings = new URL(page.url()).pathname.startsWith('/settings')
  if (page.viewportSize()!.width <= (settings ? 640 : 900)) {
    if (await sidebar.getAttribute('data-mobile-open') !== '1') await page.locator('#btnHamburger').click()
    await expect(sidebar).toHaveAttribute('data-mobile-open', '1')
  }
  await expect(sidebar).toBeInViewport()
}

/** Open the workspace from a closed chat using its phone, tablet or desktop control. */
export async function openWorkspacePanel(page: Page) {
  const width = page.viewportSize()!.width
  await page.locator(width <= 640 ? '#btnTitlebarSidePanel' : width <= 900 ? '#btnSidePanelInline' : '#btnWorkspacePanelEdgeToggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-workspace-panel', 'open')
}

/** Opens the Chats filter menu; on a phone the drawer must already be open. */
export async function openChatFilters(page: Page) {
  await page.getByRole('button', { name: /^Chat filters/ }).click()
  const menu = page.getByRole('menu', { name: /^Chat filters/ })
  await expect(menu).toBeVisible()
  return menu
}

/** Opens the selected project's actions through the filter menu (TAL-1869). */
export async function openProjectActions(page: Page) {
  await (await openChatFilters(page)).getByRole('menuitem', { name: 'Selected project' }).click()
  const menu = page.getByRole('menu', { name: 'Selected project' })
  await expect(menu).toBeVisible()
  return menu
}

export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle')
  // Wait for the router to render the shell (the titlebar is hidden in desktop browsers, so wait for the layout or a full-page route).
  await expect(page.locator('#app :visible').first()).toBeVisible()
}

/** A 1×1 PNG for synthetic image attachments and uploads. */
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

/**
 * An image the page encodes from a canvas of filled rectangles (`[color, x, y, width, height]`). It needs no compositor
 * frame, so it never captures a page that has not painted yet: a fresh page's screenshot can fail with "Unable to
 * capture screenshot" (TAL-2609).
 */
export async function canvasImage(page: Page, { width, height, fills, type = 'image/png', quality }: { width: number, height: number, fills: [string, number, number, number, number][], type?: string, quality?: number }): Promise<Buffer> {
  return Buffer.from(await page.evaluate(async ({ width, height, fills, type, quality }) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')!
    for (const [color, x, y, w, h] of fills) {
      ctx.fillStyle = color
      ctx.fillRect(x, y, w, h)
    }
    const blob = await new Promise<Blob>((resolve) => { canvas.toBlob((b) => { resolve(b!) }, type, quality) })
    return Array.from(new Uint8Array(await blob.arrayBuffer()))
  }, { width, height, fills, type, quality }))
}

/** A request held until the test releases it, so the page can be inspected while it is in flight. */
export function hold() {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  return { gate, release }
}

/** Resolves once the page has painted two more frames, so work its last event scheduled has rendered and run its effects. */
export async function painted(page: Page): Promise<void> {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

/** Records whether the page cancelled each contextmenu event, which is what suppresses the browser's own menu. */
export async function watchNativeMenu(page: Page): Promise<() => Promise<boolean[]>> {
  await page.evaluate(() => {
    const seen: boolean[] = []
    ;(window as unknown as { nativeMenus: boolean[] }).nativeMenus = seen
    window.addEventListener('contextmenu', (event) => { setTimeout(() => seen.push(!event.defaultPrevented)) }, true)
  })
  return () => page.evaluate(() => (window as unknown as { nativeMenus: boolean[] }).nativeMenus)
}

/**
 * Holds one touch point `across` the way over the target's width until `held` resolves: by default until a menu has opened
 * and painted, so its effects run before the lift's click arrives, as a finger waits for Base UI's 500 ms long-press. A
 * press that must open nothing installs `page.clock` and passes `() => page.clock.runFor(800)`, so the long-press timer has
 * fired before the finger lifts.
 */
export async function longPress(page: Page, target: Locator, across = 1 / 2, held = async () => { await expect(page.getByRole('menu')).toBeVisible(); await painted(page) }): Promise<void> {
  const box = await target.boundingBox()
  if (!box) throw new Error('long-press target is not visible')
  const point = { x: box.x + box.width * across, y: box.y + box.height / 2 }
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
  await held()
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await cdp.detach()
}

/** 127.0.0.1 is a secure context, so hide the API the way http://<lan-ip> does. The returned reader keeps a private handle on the real clipboard. */
export async function hideClipboardApi(page: Page): Promise<() => Promise<string>> {
  await page.addInitScript(() => {
    ;(window as unknown as { realClipboard: Clipboard }).realClipboard = navigator.clipboard
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
  })
  return () => page.evaluate(() => (window as unknown as { realClipboard: Clipboard }).realClipboard.readText())
}

/** The iPhone Duo's Safari viewports in CSS px (foldable-web skill): each display in both orientations, and split view. */
export const DUO_VIEWPORTS = [
  { name: 'outer-portrait', width: 382, height: 580 },
  { name: 'outer-landscape', width: 594, height: 368 },
  { name: 'inner-portrait', width: 669, height: 867 },
  { name: 'inner-landscape', width: 951, height: 585 },
  { name: 'inner-split', width: 385, height: 571 },
] as const

/**
 * Sizes the page to each Duo viewport and asserts the document has no sideways scroll there, then restores the original
 * size. `pane`, for a page whose content scrolls inside its own element (Settings), is held to the same rule, since its
 * overflow never widens the document. `shot`, when given, is called with `<name>-<viewport>` at each viewport.
 */
export async function expectNoOverflow(page: Page, name: string, shot?: (name: string) => Promise<void>, pane?: Locator): Promise<void> {
  const original = page.viewportSize()
  try {
    for (const { name: viewport, width, height } of DUO_VIEWPORTS) {
      await page.setViewportSize({ width, height })
      // Two frames: media-query listeners re-render after the resize before the width is read.
      await painted(page)
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} has no horizontal scroll at ${viewport}`).toBe(true)
      if (pane) await expect.poll(() => pane.evaluate((el) => el.scrollWidth <= el.clientWidth), `${name} has no horizontal scroll in its pane at ${viewport}`).toBe(true)
      await shot?.(`${name}-${viewport}`)
    }
  } finally {
    if (original) await page.setViewportSize(original)
  }
}

/** TAL-1943: the prompt card starts below the chat header, each control is on screen and uncovered once scrolled to, and the page has no sideways scroll. */
export async function expectPromptReachable(page: Page, card: Locator, controls: Locator[]): Promise<void> {
  // --composer-h is a whole pixel, so the card's edge can land a fraction of one past the stage's.
  await expect.poll(async () => (await card.boundingBox())!.y + 1).toBeGreaterThanOrEqual((await page.locator('.chat-stage').boundingBox())!.y)
  for (const control of controls) {
    await control.scrollIntoViewIfNeeded()
    await expect(control).toBeInViewport({ ratio: 1 })
    await expect.poll(() => control.evaluate((el) => {
      const box = el.getBoundingClientRect()
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      return !!hit && el.contains(hit)
    })).toBe(true)
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
}

/** The task list's URL may carry a tab or profile query. Its child routes own their own fixtures. */
export const CRONS_LIST_URL = (url: URL): boolean => url.pathname === '/api/crons'

/** `/api/models` with or without its search (TAL-2481), never `/api/models/<route>`. */
export const MODELS_URL = /\/api\/models(\?.*)?$/

/**
 * TAL-2481: a fake catalog route's answer, searched by the request's `q` as the server does: each group's rows whose label,
 * id or provider label holds it, groups with none left out, and `offer_custom_id` when no catalog id is the query.
 */
export function modelsAnswer<T extends { groups: { provider: string; models: { id: string; label?: string }[] }[] }>(catalog: T, url: string) {
  const q = new URL(url).searchParams.get('q')?.trim() ?? ''
  if (!q) return catalog
  const needle = q.toLowerCase()
  const groups = catalog.groups.flatMap((group) => {
    const models = group.models.filter((entry) => [entry.label ?? '', entry.id, group.provider].some((text) => text.toLowerCase().includes(needle)))
    return models.length ? [{ ...group, models }] : []
  })
  return { ...catalog, groups, offer_custom_id: !catalog.groups.some((group) => group.models.some((entry) => entry.id === q)) }
}
