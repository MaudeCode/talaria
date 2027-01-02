import type { Page } from '@playwright/test'
import { expect, hold, serverQueue, sseFrame, test } from './fixtures'

test.use({ serviceWorkers: 'block', video: 'on' })

/** Switching sessions leaves nothing of the previous one behind: its queue, YOLO state, or compression (TAL-517). */

const transcript = (sid: string) => [
  { role: 'user', message_id: '1', content: `${sid} question` },
  { role: 'assistant', message_id: '2', content: `${sid} answer` },
]

/** Sidebar-style entry: the router changes the session without reloading the page. */
async function enter(page: Page, sid: string): Promise<void> {
  await page.evaluate((path) => { history.pushState({}, '', path); dispatchEvent(new PopStateEvent('popstate')) }, `/session/${sid}`)
  await expect(page.locator('#messages').getByText(`${sid} question`)).toBeAttached()
}

/**
 * Two painted frames, one request round trip, then two more frames: the last render's effects have run, every request
 * they issued has reached its route (the page issues requests in order), and the answers have rendered.
 */
async function settled(page: Page): Promise<void> {
  await page.route('**/e2e-settled', (route) => route.fulfill({ status: 204 }), { times: 1 })
  await page.evaluate(async () => {
    const frames = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    await frames()
    await fetch('/e2e-settled')
    await frames()
  })
}


const yoloTab = '.composer-notices [data-notice="yolo"]'

test('a message queued in one session never sends into the next', async ({ page, liveStream }) => {
  let bDone = false
  await page.route('**/api/session?**', (route) => {
    const sid = new URL(route.request().url()).searchParams.get('session_id') ?? ''
    const running = sid === 'switch-queue-a' || (sid === 'switch-queue-b' && !bDone)
    return route.fulfill({ json: { session: { session_id: sid, title: sid, messages: transcript(sid), ...(running ? { active_stream_id: `${sid}-run`, is_streaming: true } : {}) } } })
  })
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: true, stream_id: new URL(route.request().url()).searchParams.get('stream_id'), replay_available: false } }))
  const live = await liveStream(page, { open: (request) => sseFrame('token', { text: 'Working.' }, `${request.searchParams.get('stream_id') ?? ''}:1`) })
  const run = (id: string) => (request: URL) => request.searchParams.get('stream_id') === id
  await page.route('**/api/session/draft', (route) => route.fulfill({ json: { ok: true } }))
  const starts: unknown[] = []
  await page.route('**/api/chat/start', async (route) => { starts.push(route.request().postDataJSON()); await route.fulfill({ json: { status: 'suppressed' } }) })
  await serverQueue(page, 'switch-queue-a')
  await page.goto('/session/switch-queue-a')
  await expect.poll(() => live.requests.some(run('switch-queue-a-run'))).toBe(true)
  await page.locator('#msg').fill('/queue Follow up in A')
  await page.locator('#btnSend').click()
  await expect(page.locator('[data-notice="queue"]')).toHaveText('1 queued')

  await enter(page, 'switch-queue-b')
  await expect.poll(() => live.requests.some(run('switch-queue-b-run'))).toBe(true)
  // B's own turn settles: a queue carried over from A would drain into B now.
  bDone = true
  live.send(sseFrame('done', { session: { session_id: 'switch-queue-b', title: 'switch-queue-b', messages: transcript('switch-queue-b') }, terminal_state: 'completed' }, 'switch-queue-b-run:2'), run('switch-queue-b-run'))
  await expect(page.locator('.live-turn')).toHaveCount(0)
  await settled(page)
  expect(starts).toEqual([])
  await expect(page.locator('[data-notice="queue"]')).toHaveCount(0)
})

test("a session's YOLO state is its own, however late the previous session's answer arrives", async ({ page }) => {
  const yolo: Record<string, boolean> = { 'switch-yolo-a': true, 'switch-yolo-b': false }
  const held = new Map<string, ReturnType<typeof hold>>()
  const answered = new Map<string, ReturnType<typeof hold>>()
  await page.route('**/api/session?**', (route) => {
    const sid = new URL(route.request().url()).searchParams.get('session_id') ?? ''
    return route.fulfill({ json: { session: { session_id: sid, title: sid, messages: transcript(sid) } } })
  })
  await page.route('**/api/session/draft', (route) => route.fulfill({ json: { ok: true } }))
  await page.route('**/api/session/yolo?**', async (route) => {
    const sid = new URL(route.request().url()).searchParams.get('session_id') ?? ''
    await held.get(sid)?.gate
    await route.fulfill({ json: { yolo_enabled: yolo[sid] } })
    answered.get(sid)?.release()
  })

  await page.goto('/session/switch-yolo-a')
  await expect(page.locator(yoloTab)).toBeVisible()

  // B's answer is slow: until it arrives B does not show A's setting.
  held.set('switch-yolo-b', hold())
  await enter(page, 'switch-yolo-b')
  await settled(page)
  await expect(page.locator(yoloTab)).toHaveCount(0)
  held.get('switch-yolo-b')!.release()

  // A's answer lands after the switch to B: it does not apply to B.
  await enter(page, 'switch-yolo-a')
  await expect(page.locator(yoloTab)).toBeVisible()
  held.set('switch-yolo-b', hold())
  await enter(page, 'switch-yolo-b')
  held.get('switch-yolo-b')!.release()
  await expect(page.locator(yoloTab)).toHaveCount(0)
  held.set('switch-yolo-a', hold())
  answered.set('switch-yolo-a', hold())
  held.set('switch-yolo-b', hold())
  await enter(page, 'switch-yolo-a')
  await enter(page, 'switch-yolo-b')
  held.get('switch-yolo-a')!.release()
  await answered.get('switch-yolo-a')!.gate
  await settled(page)
  await expect(page.locator(yoloTab)).toHaveCount(0)
  held.get('switch-yolo-b')!.release()
  await expect(page.locator(yoloTab)).toHaveCount(0)
})

test('leaving a session mid-compression stops it: the next session stays unlocked and is never navigated away from', async ({ page }) => {
  let polls = 0
  let finished = false
  await page.route('**/api/session?**', (route) => {
    const sid = new URL(route.request().url()).searchParams.get('session_id') ?? ''
    return route.fulfill({ json: { session: { session_id: sid, title: sid, messages: transcript(sid) } } })
  })
  await page.route('**/api/session/draft', (route) => route.fulfill({ json: { ok: true } }))
  await page.route('**/api/session/compress/start', (route) => route.fulfill({ json: { status: 'running' } }))
  await page.route('**/api/session/compress/status?**', (route) => {
    polls += 1
    return route.fulfill({ json: finished ? { status: 'done', session_id: 'switch-compress-fork' } : { status: 'running' } })
  })
  // The job is polled on a one-second timer.
  await page.clock.install()
  await page.goto('/session/switch-compress-a')
  await page.locator('#msg').fill('/compress')
  await page.locator('#btnSend').click()
  await expect(page.locator('.composer-notices [data-notice="runtime:compressing"]')).toBeVisible()
  await expect.poll(() => polls).toBeGreaterThan(0)

  await enter(page, 'switch-compress-b')
  await expect(page.locator('.composer-notices [data-notice="runtime:compressing"]')).toHaveCount(0)
  // A's compression finishes into a fork; B is not navigated to it, and A's job is no longer polled.
  finished = true
  const seen = polls
  await page.clock.runFor(2_500)
  await settled(page)
  await expect(page).toHaveURL(/\/session\/switch-compress-b$/)
  expect(polls - seen).toBeLessThanOrEqual(1)
})


test.describe('viewed-session cache', () => {
  test('cached entry and tab focus avoid reloads while reconnect resyncs once', async ({ page, liveStream }, testInfo) => {
    const detailCalls: string[] = []
    await page.route('**/api/session?**', (route) => {
      const sid = new URL(route.request().url()).searchParams.get('session_id') ?? ''
      detailCalls.push(sid)
      return route.fulfill({ json: { session: { session_id: sid, title: 'Cached conversation', message_count: 2, revision: `${sid}-r1`, messages: transcript(sid) } } })
    })
    const live = await liveStream(page, { urls: ['**/api/session/stream?**'], open: () => 'retry: 50\n\n: connected\n\n' })
    const feeds = live.requests
    const initial = (feed: URL) => live.send(sseFrame('initial', { session_id: feed.searchParams.get('session_id') ?? '' }), (request) => request === feed)
    try {
      // The cached detail goes stale on the page's clock.
      await page.clock.install()
      await page.goto('/session/cache-a')
      await expect(page.locator('#messages').getByText('cache-a answer')).toBeVisible()
      await expect.poll(() => feeds.length).toBe(1)
      initial(feeds[0]!)
      await enter(page, 'cache-b')
      await expect.poll(() => feeds.length).toBe(2)
      initial(feeds[1]!)
      const beforeReturn = detailCalls.filter((sid) => sid === 'cache-a').length
      await enter(page, 'cache-a')
      await expect.poll(() => feeds.length).toBe(3)
      initial(feeds[2]!)
      await settled(page)
      const path = testInfo.outputPath(`cached-entry-${testInfo.project.name}.png`)
      await page.screenshot({ path })
      await testInfo.attach('Cached entry', { path, contentType: 'image/png' })
      expect(detailCalls.filter((sid) => sid === 'cache-a')).toHaveLength(beforeReturn)
      expect(feeds[2]!.searchParams.get('known_revision')).toBe('cache-a-r1')
      // Make the detail stale, then exercise the browser event TanStack uses for window focus; it listens on window, so
      // the event bubbles there as a real one does.
      await page.clock.runFor(5_100)
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })))
      await settled(page)
      expect(detailCalls.filter((sid) => sid === 'cache-a')).toHaveLength(beforeReturn)
      live.end(undefined, (request) => request === feeds[2])
      await expect.poll(() => feeds.length).toBe(4)
      initial(feeds[3]!)
      await expect.poll(() => detailCalls.filter((sid) => sid === 'cache-a').length).toBe(beforeReturn + 1)
      await expect(page.locator('#messages').getByText('cache-a answer')).toBeVisible()
      const reconnected = testInfo.outputPath(`reconnected-${testInfo.project.name}.png`)
      await page.screenshot({ path: reconnected })
      await testInfo.attach('Reconnected', { path: reconnected, contentType: 'image/png' })
    } finally {
      await page.close()
    }
  })
})
