import { readFileSync } from 'node:fs'
import { expect, sseFrame, test } from './fixtures'

test.use({ serviceWorkers: 'block' })
const fixture = JSON.parse(readFileSync(new URL('../../../../contracts/fixtures/native-cron-refusal.json', import.meta.url), 'utf8')) as { event: { event: string; data: { message: string } } }

test('a scheduled-chat refusal shows its recovery instruction without Retry or resend', async ({ page, liveStream }) => {
  const sid = 'scheduled-refusal', stream = 'scheduled-turn'
  const error = fixture.event.data
  let finished = false
  const session = () => ({ session_id: sid, title: 'Scheduled chat', messages: [{ role: 'user', message_id: '1', content: 'Summarize this report', _turn_id: stream }], active_stream_id: finished ? null : stream })
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: session() } }))
  await page.route('**/api/health/agent', (route) => route.fulfill({ json: { alive: true, chat: { available: true, condition: null } } }))
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: !finished, stream_id: stream, replay_available: true } }))
  const starts: string[] = []
  await page.route('**/api/chat/start', (route) => { starts.push(route.request().url()); return route.fulfill({ status: 500, json: { error: 'Unexpected resend' } }) })
  const live = await liveStream(page, { open: () => ': attached\n\n' })
  await page.goto(`/session/${sid}`)
  await expect.poll(() => live.requests.length > 0).toBe(true)
  finished = true
  live.end(sseFrame('apperror', { ...error, session: session() }))
  await expect(page.locator('[role="alert"]').filter({ hasText: error.message })).toBeVisible()
  const notice = page.locator('[data-notice="runtime:thread_error"]')
  await expect(notice).toBeVisible()
  await expect(notice.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0)
  await notice.getByRole('button').first().click()
  await expect(page.getByRole('dialog')).toContainText(error.message)
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0)
  expect(starts).toEqual([])
})
