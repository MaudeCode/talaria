import type { Page } from '@playwright/test'
import { expect, longPress, painted, sseFrame, test, watchNativeMenu, type StartLiveStream } from './fixtures'

test.use({ serviceWorkers: 'block' })

/** TAL-562: queued messages can be edited, deleted and reordered, survive a reload, and drain in the shown order. */

const transcript = (sid: string) => [
  { role: 'user', message_id: '1', content: `${sid} question` },
  { role: 'assistant', message_id: '2', content: `${sid} answer` },
]

/** A session whose run streams from a local SSE server until the test settles it; every `chat.start` body is recorded. */
async function runningSession(page: Page, sid: string, liveStream: StartLiveStream) {
  const state = { running: true }
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: { session_id: sid, title: sid, messages: transcript(sid), ...(state.running ? { active_stream_id: `${sid}-run`, is_streaming: true } : {}) } } }))
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: state.running, stream_id: new URL(route.request().url()).searchParams.get('stream_id'), replay_available: false } }))
  const live = await liveStream(page, { open: (request) => sseFrame('token', { text: 'Working.' }, `${request.searchParams.get('stream_id') ?? ''}:1`) })
  const run = (request: URL) => request.searchParams.get('stream_id') === `${sid}-run`
  // Whether the run's stream connected after the stand-in's first `after` requests.
  const attached = (after = 0) => live.requests.slice(after).some(run)
  await page.route('**/api/session/draft', (route) => route.fulfill({ json: { ok: true } }))
  const starts: string[] = []
  await page.route('**/api/chat/start', async (route) => { starts.push((route.request().postDataJSON() as { message: string }).message); await route.fulfill({ json: { status: 'suppressed' } }) })
  const settle = () => {
    state.running = false
    live.send(sseFrame('done', { session: { session_id: sid, title: sid, messages: transcript(sid) }, terminal_state: 'completed' }, `${sid}-run:2`), run)
  }
  return { state, live, attached, starts, settle }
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

test('queued messages can be edited, deleted and reordered, and drain in the shown order after a reload', async ({ page, liveStream }) => {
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

  // Draining empties the open dialog: it closes, the chip goes, and focus returns to the composer.
  run.settle()
  await expect.poll(() => run.starts).toEqual(['Third, edited', 'First'])
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(chip(page)).toHaveCount(0)
  await expect(page.locator('#msg')).toBeFocused()
})

test('a queue restored on a session whose run ended meanwhile drains at once', async ({ page, liveStream }) => {
  const sid = 'queue-idle'
  const run = await runningSession(page, sid, liveStream)
  await page.goto(`/session/${sid}`)
  await expect.poll(() => run.attached()).toBe(true)
  await queue(page, 'After the run', 1)
  // The run ends while this tab is gone, so no live turn settles to start the drain.
  await page.goto('about:blank')
  run.state.running = false
  await page.goto(`/session/${sid}`)
  await expect.poll(() => run.starts).toEqual(['After the run'])
  await expect(chip(page)).toHaveCount(0)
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
