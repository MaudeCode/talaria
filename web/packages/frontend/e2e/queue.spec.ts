import type { Page } from '@playwright/test'
import { expect, longPress, painted, serverQueue, sseFrame, test, watchNativeMenu, type StartLiveStream } from './fixtures'

test.use({ serviceWorkers: 'block' })

/** TAL-562, TAL-3609: queued messages can be edited, deleted and reordered. The server holds and sends them; no page does. */

const transcript = (sid: string) => [
  { role: 'user', message_id: '1', content: `${sid} question` },
  { role: 'assistant', message_id: '2', content: `${sid} answer` },
]

/** A session whose run streams from a local SSE server until the test settles it; every `chat.start` body is recorded. */
async function runningSession(page: Page, sid: string, liveStream: StartLiveStream) {
  const state = { running: true, messages: transcript(sid) }
  const waiting = await serverQueue(page, sid)
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: { session_id: sid, title: sid, messages: state.messages, message_queue: waiting.queue, ...(state.running ? { active_stream_id: `${sid}-run`, is_streaming: true } : {}) } } }))
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: state.running, stream_id: new URL(route.request().url()).searchParams.get('stream_id'), replay_available: false } }))
  const live = await liveStream(page, { open: (request) => sseFrame('token', { text: 'Working.' }, `${request.searchParams.get('stream_id') ?? ''}:1`) })
  const run = (request: URL) => request.searchParams.get('stream_id') === `${sid}-run`
  // Whether the run's stream connected after the stand-in's first `after` requests.
  const attached = (after = 0) => live.requests.slice(after).some(run)
  await page.route('**/api/session/draft', (route) => route.fulfill({ json: { ok: true } }))
  const starts: string[] = []
  await page.route('**/api/chat/start', async (route) => { starts.push((route.request().postDataJSON() as { message: string }).message); await route.fulfill({ json: { status: 'suppressed' } }) })
  /** The run ends, and the server sends everything that waited before the page reads the chat again. */
  const settle = () => {
    state.running = false
    state.messages = [...state.messages, ...waiting.queue.entries.flatMap((entry, i) => [{ role: 'user', message_id: `sent-${String(i)}`, content: entry.text, request_id: entry.request_id }, { role: 'assistant', message_id: `answer-${String(i)}`, content: `Answer ${String(i)}` }])]
    waiting.replace([])
    live.send(sseFrame('done', { session: { session_id: sid, title: sid, messages: state.messages, message_queue: waiting.queue }, terminal_state: 'completed' }, `${sid}-run:2`), run)
  }
  return { live, attached, starts, settle, waiting }
}

// TAL-1078: the queue is a count chip over the composer; its rows open in a dialog.
const chip = (page: Page) => page.locator('[data-notice="queue"]')
async function queue(page: Page, text: string, count: number) {
  await page.locator('#msg').fill(`/queue ${text}`)
  await page.locator('#btnSend').click()
  await expect(chip(page)).toHaveText(`${String(count)} queued`)
}
async function openQueue(page: Page) {
  await chip(page).getByRole('button').click()
  await expect(page.getByRole('dialog')).toBeVisible()
}

const rows = (page: Page) => page.locator('.queue-card-list > *')
const row = (page: Page, text: string) => rows(page).filter({ hasText: text })

test('queued messages can be edited, deleted and reordered, and a page reloaded while they are sent shows each once', async ({ page, liveStream }) => {
  const sid = 'queue-edit'
  const run = await runningSession(page, sid, liveStream)
  await page.goto(`/session/${sid}`)
  await expect.poll(() => run.attached()).toBe(true)
  await queue(page, 'First', 1)
  await queue(page, 'Second', 2)
  await queue(page, 'Third', 3)
  await expect(rows(page)).toHaveCount(0)
  await openQueue(page)
  await expect(page.getByRole('dialog', { name: '3 queued' })).toBeVisible()

  const cancel = row(page, 'Second').getByRole('button', { name: 'Cancel queued message' })
  await expect(cancel).toBeVisible()
  await cancel.click()
  await expect(rows(page)).toHaveText(['First', 'Third'])
  await expect(chip(page)).toHaveText('2 queued')

  await row(page, 'Third').getByRole('button', { name: 'Edit queued message' }).click()
  const editor = page.getByRole('textbox', { name: 'Edit queued message' })
  await editor.fill('Third, edited')
  await editor.press('Enter')
  await expect(rows(page)).toHaveText(['First', 'Third, edited'])

  await row(page, 'Third, edited').getByRole('button', { name: 'Reorder queued message' }).dragTo(row(page, 'First'))
  await expect(rows(page)).toHaveText(['Third, edited', 'First'])
  // The keyboard moves a row too, and Escape closes the dialog onto its chip without sending anything.
  await row(page, 'First').getByRole('button', { name: 'Reorder queued message' }).focus()
  await page.keyboard.press('ArrowUp')
  await expect(rows(page)).toHaveText(['First', 'Third, edited'])
  await page.keyboard.press('ArrowDown')
  await expect(rows(page)).toHaveText(['Third, edited', 'First'])
  // The drag sent the one move it ended on.
  await expect.poll(() => run.waiting.requests).toEqual(['add', 'add', 'add', 'remove', 'edit', 'move', 'move', 'move'])
  expect(run.waiting.texts()).toEqual(['Third, edited', 'First'])
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(chip(page).getByRole('button')).toBeFocused()
  expect(run.starts).toEqual([])

  // The reloaded tab reattaches on a new connection; the run settles on that one. Ending the old one here would
  // settle the turn before the reload.
  const reloaded = run.live.requests.length
  await page.reload()
  await expect.poll(() => run.attached(reloaded)).toBe(true)
  await openQueue(page)
  await expect(rows(page)).toHaveText(['Third, edited', 'First'])
  expect(run.starts).toEqual([])

  // The sent queue empties the open dialog: it closes, the chip goes, and focus returns to the composer.
  run.settle()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(chip(page)).toHaveCount(0)
  await expect(page.locator('#msg')).toBeFocused()
  for (const text of ['Third, edited', 'First']) await expect(page.locator('#messages').getByText(text, { exact: true })).toHaveCount(1)
  expect(run.starts).toEqual([])
})

test('two pages on one chat show the same queue, and neither sends it (TAL-3609)', async ({ context, page, liveStream }, info) => {
  const sid = 'queue-shared'
  const other = await context.newPage()
  const events = await liveStream(context, { urls: ['**/api/session/stream?**'], open: () => sseFrame('initial', { session_id: sid }) })
  const waiting = await serverQueue(context, sid, [], (queue) => { events.send(sseFrame('message_queue', { session_id: sid, queue })) })
  let running = true
  await context.route('**/api/session?**', (route) => route.fulfill({ json: { session: { session_id: sid, title: sid, messages: transcript(sid), message_queue: waiting.queue, ...(running ? { active_stream_id: `${sid}-run`, is_streaming: true } : {}) } } }))
  await context.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: running, stream_id: `${sid}-run`, replay_available: false } }))
  const live = await liveStream(context, { open: () => sseFrame('token', { text: 'Working.' }, `${sid}-run:1`) })
  await context.route('**/api/session/draft', (route) => route.fulfill({ json: { ok: true } }))
  let starts = 0
  await context.route('**/api/chat/start', (route) => { starts++; return route.fulfill({ json: { status: 'suppressed' } }) })
  for (const viewer of [page, other]) await viewer.goto(`/session/${sid}`)
  await expect.poll(() => live.connected()).toBe(2)
  await expect.poll(() => events.connected()).toBe(2)

  await queue(page, 'From one page', 1)
  await expect(chip(other)).toHaveText('1 queued')
  await queue(other, 'From the other', 2)
  await openQueue(page)
  await openQueue(other)
  for (const viewer of [page, other]) await expect(rows(viewer)).toHaveText(['From one page', 'From the other'])
  await page.screenshot({ path: info.outputPath('queue.png') })
  await row(other, 'From one page').getByRole('button', { name: 'Cancel queued message' }).click()
  for (const viewer of [page, other]) await expect(rows(viewer)).toHaveText(['From the other'])

  running = false
  waiting.replace([])
  live.send(sseFrame('done', { session: { session_id: sid, title: sid, messages: transcript(sid) }, terminal_state: 'completed' }, `${sid}-run:2`))
  for (const viewer of [page, other]) await expect(chip(viewer)).toHaveCount(0)
  expect(starts).toBe(0)
})

test('right-click on a queued message offers its buttons, and its edit field keeps the native menu (TAL-1155)', async ({ page, liveStream }, info) => {
  test.skip(info.project.name !== 'desktop', 'right-click is the desktop route')
  const sid = 'queue-menu'
  const run = await runningSession(page, sid, liveStream)
  await page.goto(`/session/${sid}`)
  await expect.poll(() => run.attached()).toBe(true)
  await queue(page, 'First', 1)
  await queue(page, 'Second', 2)
  await queue(page, 'Third', 3)
  await openQueue(page)
  const menu = page.getByRole('menu')
  const openOn = async (text: string) => {
    await row(page, text).locator('.queue-card-text').click({ button: 'right' })
    await expect(menu).toBeVisible()
  }

  await openOn('Second')
  await expect(menu.getByRole('menuitem')).toHaveText(['Edit queued message', 'Cancel queued message'])
  await menu.getByRole('menuitem', { name: 'Cancel queued message' }).click()
  await expect(rows(page)).toHaveText(['First', 'Third'])
  await expect(menu).toHaveCount(0)
  await expect(page.getByRole('dialog')).toBeVisible()

  await openOn('Third')
  await menu.getByRole('menuitem', { name: 'Edit queued message' }).click()
  await expect(menu).toHaveCount(0)
  const editor = page.getByRole('textbox', { name: 'Edit queued message' })
  await expect(editor).toBeFocused()

  // The open editor keeps the browser's menu, and its row offers no second Edit.
  const nativeMenus = await watchNativeMenu(page)
  await editor.click({ button: 'right' })
  await expect.poll(nativeMenus).toEqual([true])
  await expect(menu).toHaveCount(0)
  await editor.fill('Third, edited')
  await editor.press('Enter')
  await expect(rows(page)).toHaveText(['First', 'Third, edited'])
})

test('a long-press on a queued message opens its menu, but holding its drag handle does not (TAL-1155)', async ({ page, liveStream }, info) => {
  test.skip(info.project.name !== 'mobile', 'long-press is the touch route')
  const sid = 'queue-touch'
  const run = await runningSession(page, sid, liveStream)
  // The handle's hold must outlast the context menu's long-press timer, which the page's clock fires on demand.
  await page.clock.install()
  await page.goto(`/session/${sid}`)
  await expect.poll(() => run.attached()).toBe(true)
  await queue(page, 'First', 1)
  await queue(page, 'Second', 2)
  await openQueue(page)
  const menu = page.getByRole('menu')

  await longPress(page, row(page, 'Second').getByRole('button', { name: 'Reorder queued message' }), undefined, () => page.clock.runFor(800))
  // A menu the expired timer opened has rendered by the next painted frame.
  await painted(page)
  await expect(menu).toHaveCount(0)

  await longPress(page, row(page, 'Second').locator('.queue-card-text'))
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: 'Cancel queued message' }).click()
  await expect(rows(page)).toHaveText(['First'])
})
