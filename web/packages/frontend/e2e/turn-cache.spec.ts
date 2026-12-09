import { mkdir } from 'node:fs/promises'
import { expect, sseFrame, test } from './fixtures'
import { sessionFixture } from '../src/test/fixtures'

test.use({ serviceWorkers: 'block', video: 'on' })

test('turn boundaries keep the transcript supplied by the terminal frame', async ({ page, liveStream }, info) => {
  const sid = 'turn-cache'
  const baseline = process.env.TAL1210_BASELINE === '1'
  let session = sessionFixture({ session_id: sid, title: 'Turn cache', messages: [{ role: 'user', id: 1, content: 'Earlier question' }, { role: 'assistant', id: 2, content: 'Earlier answer' }] })
  let reads = 0
  await page.route('**/api/session?**', (route) => { reads++; return route.fulfill({ json: { session } }) })
  await page.route('**/api/chat/start', (route) => {
    session = { ...session, is_streaming: true, active_stream_id: 'cache-run', messages: [...session.messages!, { role: 'user', id: 3, content: 'Check the cache' }] }
    return route.fulfill({ json: { stream_id: 'cache-run', user_message_id: 3 } })
  })
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: true, stream_id: 'cache-run', blocking_stream_id: 'cache-run' } }))
  const live = await liveStream(page, { open: () => 'event: token\ndata: {"text":"Checking the cache."}\n\n' })
  await page.goto(`/session/${sid}`)
  await expect(page.getByText('Earlier answer', { exact: true })).toBeVisible()
  const initialReads = reads
  await page.locator('#msg').fill('Check the cache')
  await page.locator('#btnSend').click()
  await expect(page.getByText('Checking the cache.', { exact: true })).toBeVisible()
  expect(reads).toBe(initialReads + (baseline ? 1 : 0))
  session = { ...session, is_streaming: false, active_stream_id: null, messages: [...session.messages!, { role: 'assistant', id: 4, content: 'The settled reply is ready.' }] }
  live.send(sseFrame('done', { session }))
  await expect(page.getByRole('button').and(page.locator('#btnStop'))).toHaveCount(0)
  if (baseline) await expect.poll(() => reads).toBe(initialReads + 2)
  else {
    await expect(page.getByText('The settled reply is ready.', { exact: true })).toBeVisible()
    await expect(page.locator('[data-live-user]')).toHaveCount(0)
    expect(reads).toBe(initialReads)
  }
  if (process.env.TAL1210_EVIDENCE) {
    await mkdir(process.env.TAL1210_EVIDENCE, { recursive: true })
    await page.screenshot({ path: `${process.env.TAL1210_EVIDENCE}/${baseline ? 'before' : 'after'}-${info.project.name}.png` })
  }
})
