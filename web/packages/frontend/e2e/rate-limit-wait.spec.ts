import { expect, sseFrame, test } from './fixtures'

test.use({ serviceWorkers: 'block' })

/** TAL-821: while the Agent sits out a rate limit, the run status names the provider and reset time; Stop stays. */
test('the run status shows a rate-limit wait until the server clears it, with Stop available', async ({ page, liveStream }, testInfo) => {
  const sid = 'rate-limit-wait'
  const streamId = `${sid}-run`
  let seq = 0
  const frame = (event: string, data: unknown) => sseFrame(event, data, `${streamId}:${String(++seq)}`)
  const messages = [{ role: 'user', id: 1, content: 'Summarize the release notes' }]
  const cancels: string[] = []
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: { session_id: sid, title: 'Release notes', messages, active_stream_id: streamId, is_streaming: true } } }))
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: true, stream_id: streamId, replay_available: false } }))
  const live = await liveStream(page, { open: () => frame('reasoning', { text: 'Thinking about it' }) })
  const send = (event: string, data: unknown) => { live.send(frame(event, data)) }
  await page.route('**/api/chat/cancel?**', async (route) => { cancels.push(new URL(route.request().url()).searchParams.get('stream_id') ?? ''); await route.fulfill({ json: { ok: true } }) })
  await page.route('**/api/session/draft', (route) => route.fulfill({ json: { ok: true } }))
  await page.goto(`/session/${sid}`)
  const status = page.locator('.composer-notices .live-run-status')
  await expect(status).toContainText('Working')
  await expect.poll(() => live.requests[0] ?? null).not.toBeNull()
  const shot = async (name: string) => { if (process.env.TAL821_SHOTS) await page.screenshot({ path: `${process.env.TAL821_SHOTS}/${name}-${testInfo.project.name}.png` }) }
  await shot('before')
  const until = new Date(Date.now() + 17 * 60_000)
  // The browser runs in UTC (playwright.config.ts).
  const time = until.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
  send('run_status', { session_id: sid, status: { phase: 'rate_limit_wait', wait: { provider: 'openrouter', provider_label: 'OpenRouter', until: until.getTime() / 1000, until_kind: 'reset' } } })
  await expect(status).toHaveText(new RegExp(`^OpenRouter rate limit until (\\w{3} )?${time}$`))
  await expect(page.locator('#btnStop')).toBeVisible()
  await shot('waiting')
  send('run_status', { session_id: sid, status: { phase: 'working' } })
  await expect(status).toContainText('Working')
  // No reset from the provider: the time is the Agent's next retry.
  send('run_status', { session_id: sid, status: { phase: 'rate_limit_wait', wait: { provider: 'openrouter', provider_label: 'OpenRouter', until: until.getTime() / 1000, until_kind: 'retry' } } })
  await expect(status).toHaveText(new RegExp(`^OpenRouter rate limit · retry at (\\w{3} )?${time}$`))
  await shot('retry')
  await page.locator('#btnStop').click()
  await expect.poll(() => cancels).toEqual([streamId])
})
