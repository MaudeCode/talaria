import { expect, sseFrame, test } from './fixtures'

test.use({ serviceWorkers: 'block', video: 'on' })

for (const order of ['before', 'after'] as const) {
  test(`terminal session replaces the live reply with sidebar ${order} done`, async ({ page, liveStream }, info) => {
    const sid = 'terminal-cache-fixture'
    const run = 'terminal-cache-run'
    const prompt = { role: 'user', message_id: '1', content: 'Summarize the result.', _turn_id: run }
    const session = { session_id: sid, title: 'Terminal cache', read_only: false, messages: [prompt], active_stream_id: run, transcript_seq: { stream_id: run, seq: 0 } }
    const settled = { ...session, title: 'Result summary', active_stream_id: null, messages: [prompt, { role: 'assistant', message_id: '2', content: 'The final reply stays in place.', _turn_id: run }] }
    let done = false
    let detailFetches = 0
    await page.route('**/api/session?**', (route) => {
      if (done) detailFetches += 1
      return route.fulfill({ json: { session: done ? settled : session } })
    })
    await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: true, stream_id: run, replay_available: true, blocking_stream_id: null } }))
    const live = await liveStream(page, { urls: ['**/api/chat/stream?**', '**/api/sessions/events*', '**/api/session/stream?**'], open: () => ': connected\n\n' })
    const emit = (path: string, event: string, data: unknown) => live.send(sseFrame(event, data), (request) => request.pathname === path)
    const initialList = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sessions' && response.ok())
    await page.goto(`/session/${sid}`)
    await initialList
    await expect.poll(() => new Set(live.requests.map((r) => r.pathname)).size).toBe(3)
    emit('/api/chat/stream', 'token', { text: 'The final reply stays in place.' })
    await expect(page.locator('.live-turn')).toContainText('The final reply stays in place.')
    await page.screenshot({ path: info.outputPath('live.png') })
    done = true
    if (order === 'before') {
      const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sessions' && response.ok())
      emit('/api/sessions/events', 'sessions_changed', { reason: 'session_done', session_id: sid, stream_id: run })
      await refreshed
      expect(detailFetches).toBe(0)
    }
    emit('/api/chat/stream', 'done', { session: settled })
    await expect(page.locator('.live-turn')).toHaveCount(0)
    emit('/api/chat/stream', 'title', { title: settled.title })
    if (order === 'after') emit('/api/sessions/events', 'sessions_changed', { reason: 'session_done', session_id: sid, stream_id: run })
    emit('/api/chat/stream', 'stream_end', {})
    await expect(page.locator('[data-role="assistant"]')).toContainText('The final reply stays in place.')
    await page.screenshot({ path: info.outputPath('settled.png') })
    // Cross a rendering frame and the detail endpoint's request/response turn before counting.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    expect(detailFetches).toBe(0)
  })
}
