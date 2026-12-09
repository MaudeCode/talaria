import { expect, sseFrame, test } from './fixtures'

test.use({ serviceWorkers: 'block', reducedMotion: 'no-preference', video: 'on' })

/** TAL-1058: real built composer and stream reducer, with only the provider and HTTP state replaced. */
test('prompt-reading progress uses the existing status and survives a cold attach until Stop', async ({ page, liveStream }, testInfo) => {
  const sid = 'prompt-reading'
  const streamId = `${sid}-run`
  let status: unknown = { phase: 'working' }
  let snapshotStatus: unknown
  let seq = 0
  const send = (value: unknown) => {
    status = value
    live.send(sseFrame('run_status', { session_id: sid, status }, `${streamId}:${String(++seq)}`))
  }
  await page.route('**/api/session?**', (route) => {
    const requestedSid = new URL(route.request().url()).searchParams.get('session_id') ?? sid
    return route.fulfill({ json: { session: { session_id: requestedSid, title: 'Local model', messages: [{ role: 'user', id: 1, content: 'Summarize the release notes' }], active_stream_id: stopped || requestedSid !== sid ? null : streamId, is_streaming: !stopped && requestedSid === sid, run_status: snapshotStatus ?? status } } })
  })
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: !stopped, blocking_stream_id: null, stream_id: streamId, replay_available: false } }))
  const live = await liveStream(page, { open: () => 'event: hello\ndata: {}\n\n' })
  let stopped = false
  await page.route('**/api/chat/cancel?**', async (route) => {
    stopped = true
    send(null)
    live.send('event: cancel\ndata: {}\n\n')
    await route.fulfill({ json: { ok: true } })
  })
  const shot = async (name: string) => {
    if (process.env.TAL1058_SHOTS) await page.screenshot({ path: `${process.env.TAL1058_SHOTS}/${name}-${testInfo.project.name}.png`, animations: 'disabled' })
  }
  await page.goto(`/session/${sid}`)
  const pill = page.locator('.composer-notices .live-run-status')
  await expect(pill).toContainText('Working')
  await expect.poll(() => live.requests.length > 0).toBe(true)
  await shot('before')
  for (const progress_percent of [0, 42, 100, null]) {
    send({ phase: 'prompt_reading', progress_percent })
    await expect(pill).toHaveText(progress_percent === null ? 'Reading prompt' : `Reading prompt · ${String(progress_percent)}%`)
    await expect(pill.locator('.live-laurel')).toHaveCount(1)
    await expect(page.locator('#btnStop')).toBeVisible()
    if (progress_percent === 42) await shot('after')
  }
  send({ phase: 'prompt_reading', progress_percent: 42 })
  await expect(pill).toHaveText('Reading prompt · 42%')
  // Returning with a retained SSE cursor must preserve progress newer than the cached HTTP snapshot.
  snapshotStatus = { phase: 'prompt_reading', progress_percent: 0 }
  const previous = live.requests.length
  for (const next of ['prompt-idle', sid]) {
    await page.evaluate((path) => { history.pushState({}, '', path); dispatchEvent(new PopStateEvent('popstate')) }, `/session/${next}`)
    await expect(page).toHaveURL(new RegExp(`/session/${next}$`))
    if (next !== sid) await expect(pill).toHaveCount(0)
  }
  await expect(pill).toHaveText('Reading prompt · 42%')
  await expect.poll(() => live.requests.length > previous).toBe(true)
  await shot('retained')
  snapshotStatus = undefined
  send({ phase: 'compressing' })
  await expect(pill).toHaveText('Compressing context')
  send({ phase: 'prompt_reading', progress_percent: 42 })
  live.end()
  const ended = live.requests.length
  await page.reload()
  await expect(pill).toHaveText('Reading prompt · 42%')
  await expect.poll(() => live.requests.length > ended).toBe(true)
  await shot('reconnect')
  await page.locator('#btnStop').click()
  await expect.poll(() => stopped).toBe(true)
  await expect(pill).toHaveCount(0)
  await expect(page.getByRole('button').and(page.locator('#btnStop'))).toHaveCount(0)
  await shot('stopped')
})
