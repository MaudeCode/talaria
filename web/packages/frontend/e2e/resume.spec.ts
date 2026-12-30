import { expect, painted, sseFrame, test } from './fixtures'

test.use({ serviceWorkers: 'block' })

/** A reload mid-run resumes from the server's transcript cursor and renders each segment of the running turn once (TAL-316). */
test('reloading a running session renders its turn once from the transcript cursor', async ({ page, liveStream }) => {
  const sid = 'resume-fixture'
  // The server leaves the running turn's output to the journal replay: the transcript ends at the turn's prompt.
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: {
    session_id: sid, title: 'Read the file', active_stream_id: 'resume-run', transcript_seq: { stream_id: 'resume-run', seq: 0 },
    messages: [{ role: 'user', message_id: '1', content: 'Read the file', _turn_id: 'resume-run' }],
  } } }))
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: true, stream_id: 'resume-run', replay_available: true } }))
  const journal: [string, Record<string, unknown>][] = [
    ['token', { text: 'Reading the file.' }],
    ['tool', { id: 't1', name: 'read_file', args: { path: 'a.txt' } }],
    ['tool_complete', { id: 't1', name: 'read_file', result_view: { text: 'A' } }],
    ['token', { text: 'Checked once.' }],
  ]
  const { requests } = await liveStream(page, { open: (request) => {
    const afterSeq = Number(request.searchParams.get('after_seq') ?? journal.length)
    return journal.map(([event, data], i) => (i + 1 > afterSeq ? sseFrame(event, data, `resume-run:${i + 1}`) : '')).join('')
  } })
  const once = async (): Promise<void> => {
    const turn = page.locator('.live-turn')
    await expect(turn).toContainText('Checked once.')
    const text = await turn.innerText()
    expect(text.split('Reading the file.').length - 1).toBe(1)
    expect(text.split('Checked once.').length - 1).toBe(1)
    await expect(page.locator('[data-tool-id="t1"]')).toHaveCount(1)
  }
  await page.goto(`/session/${sid}`)
  await once()
  await page.reload()
  await once()
  expect(requests.map((url) => new URL(url, 'http://x').searchParams.get('after_seq'))).toEqual(['0', '0'])
})

/**
 * A run whose journal cannot replay it keeps its persisted rows: the live turn attaches at the live tail (TAL-2644), so it
 * neither hides them nor repeats the frames the run buffered before the reload.
 */
test('a running session without a transcript cursor keeps its persisted output visible, then only live frames', async ({ page, liveStream }) => {
  const sid = 'resume-degraded'
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: {
    session_id: sid, title: 'Read the file', active_stream_id: 'degraded-run', transcript_seq: null,
    messages: [
      { role: 'user', message_id: '1', content: 'Read the file', _turn_id: 'degraded-run' },
      { role: 'assistant', message_id: '2', content: 'Persisted before the journal failed.', _turn_id: 'degraded-run' },
    ],
  } } }))
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: true, stream_id: 'degraded-run', replay_available: false } }))
  const { requests } = await liveStream(page, { open: () => `: connected\n\nevent: token\ndata: ${JSON.stringify({ text: 'Live after attach.' })}\n\n` })
  await page.goto(`/session/${sid}`)
  await expect.poll(() => requests.length).toBeGreaterThan(0)
  const attach = new URL(requests[0]!, 'http://x').searchParams
  expect([attach.get('tail'), attach.get('after_seq')]).toEqual(['1', null])
  await expect(page.locator('.live-turn')).toContainText('Live after attach.')
  await expect(page.getByText('Persisted before the journal failed.')).toHaveCount(1)
})

/** The server's detail carries a running turn's deferred prompt as its user row, so reopening keeps it before the activity (TAL-368). */
test('reopening a running session keeps its pending prompt before the activity, once', async ({ page, liveStream }) => {
  const sid = 'pending-prompt-fixture'
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: {
    session_id: sid, title: 'Pending prompt', active_stream_id: 'pending-run', transcript_seq: { stream_id: 'pending-run', seq: 0 },
    pending_user_message: 'Unique pending follow-up', pending_started_at: 1000, message_count: 3,
    messages: [
      { role: 'user', message_id: 'm1', content: 'Earlier question', timestamp: 900, _turn_id: 'earlier-run' },
      { role: 'assistant', message_id: 'm2', content: 'Earlier answer', timestamp: 901, _turn_id: 'earlier-run' },
      { role: 'user', message_id: 'm3', content: 'Unique pending follow-up', timestamp: 1000, _turn_id: 'pending-run', _active_turn_user: true },
    ],
  } } }))
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: true, stream_id: 'pending-run', replay_available: true } }))
  await liveStream(page, { open: () => sseFrame('token', { text: 'Agent is still working.' }, 'pending-run:1') })
  const promptOnceBeforeActivity = async (): Promise<void> => {
    await expect(page.locator('.live-turn')).toContainText('Agent is still working.')
    await expect(page.getByText('Unique pending follow-up')).toBeVisible()
    await expect(page.locator('[data-role="user"]', { hasText: 'Unique pending follow-up' })).toHaveCount(1)
    const [prompt, activity] = await Promise.all([page.getByText('Unique pending follow-up').boundingBox(), page.locator('.live-turn').boundingBox()])
    expect(prompt!.y).toBeLessThan(activity!.y)
  }
  await page.goto(`/session/${sid}`)
  await promptOnceBeforeActivity()
  await page.reload()
  await promptOnceBeforeActivity()
})

/** Real hook/router/HTTP SSE regression for passive navigation, including first paint before both delayed replies. */
test('navigation keeps a live scene and requests only its unseen suffix (TAL-1050)', async ({ page, liveStream }, testInfo) => {
  const sid = 'navigation-fixture-a'
  const run = 'navigation-run-a'
  let detailReads = 0
  let statusReads = 0
  let releaseDetail!: () => void
  let releaseStatus!: () => void
  const detailGate = new Promise<void>((resolve) => { releaseDetail = resolve })
  const statusGate = new Promise<void>((resolve) => { releaseStatus = resolve })
  // The page may abandon the held read when it leaves the chat, so the late reply is the handler having answered it.
  let detailAnswered!: () => void
  const lateDetail = new Promise<void>((resolve) => { detailAnswered = resolve })
  await page.route('**/api/session?**', async (route) => {
    const id = new URL(route.request().url()).searchParams.get('session_id')!
    const late = id === sid && ++detailReads > 1
    if (late) await detailGate
    await route.fulfill({ json: { session: {
      session_id: id, title: id === sid ? 'Navigation proof' : 'Other chat',
      ...(id === sid ? { active_stream_id: run, transcript_seq: { stream_id: run, seq: 0 } } : {}),
      messages: [{ role: 'user', message_id: '1', content: id === sid ? 'Read the file' : 'Other question', _turn_id: id === sid ? run : 'other' }],
    } } })
    if (late) detailAnswered()
  })
  await page.route('**/api/chat/stream/status?**', async (route) => {
    if (++statusReads > 1) await statusGate
    await route.fulfill({ json: { active: true, stream_id: run, replay_available: true } })
  })
  const journal: [string, Record<string, unknown>][] = [
    ['token', { text: 'Reading the file.' }],
    ['reasoning', { text: 'Checking the contents.' }],
    ['tool', { id: 'navigation-tool', name: 'read_file', kind: 'read', target: 'fixture.txt' }],
    ['tool_complete', { id: 'navigation-tool', name: 'read_file', result_view: { text: 'Fixture contents' } }],
  ]
  await liveStream(page, { open: (request) => {
    const seq = Number(request.searchParams.get('after_seq') ?? journal.length)
    // Include the cursor boundary to prove identity-based overlap handling as well as suffix resume.
    return ': connected\n\n' + journal.map(([event, data], index) => index + 1 >= Math.max(1, seq) ? sseFrame(event, data, `${run}:${index + 1}`) : '').join('')
  } })
  const requests: URL[] = []
  // A stream request counts when the page sends it, before it reaches the stand-in.
  await page.route('**/api/chat/stream?**', (route) => {
    requests.push(new URL(route.request().url()))
    return route.fallback()
  })
  const enter = async (id: string) => {
    await page.evaluate((path) => { history.pushState({}, '', path); dispatchEvent(new PopStateEvent('popstate')) }, `/session/${id}`)
    await expect(page).toHaveURL(new RegExp(`/session/${id}$`))
  }
  try {
    // The page's clock lets the detail go stale on demand.
    await page.clock.install()
    await page.goto(`/session/${sid}`)
    await expect(page.locator('.live-turn')).toContainText('Reading the file.')
    await expect(page.locator('[data-tool-id="navigation-tool"]')).toHaveCount(1)
    await enter('navigation-fixture-b')
    await expect(page.getByText('Other question')).toBeVisible()
    await expect(page.getByText('Reading the file.')).toHaveCount(0)
    journal.push(['token', { text: ' Unseen suffix.' }])
    // Detail is stale on return, so the first paint must survive its outstanding refresh too.
    await page.clock.runFor(5100)
    await enter(sid)
    await expect.poll(() => detailReads).toBeGreaterThan(1)
    await expect.poll(() => statusReads).toBe(2)
    await page.screenshot({ path: testInfo.outputPath('return-held.png') })
    await expect(page.locator('.live-turn')).toContainText('Reading the file.')
    expect(requests).toHaveLength(1)
    // Navigate again with status still pending. Its late reply must not reconnect a hidden chat.
    await enter('navigation-fixture-b')
    await expect(page.getByText('Other question')).toBeVisible()
    const lateReplies = Promise.all([page.waitForResponse((response) => new URL(response.url()).pathname === '/api/chat/stream/status'), lateDetail])
    releaseStatus()
    releaseDetail()
    // A reconnect the late replies caused has been sent once they have rendered.
    await lateReplies
    await painted(page)
    expect(requests).toHaveLength(1)
    await enter(sid)
    await expect(page.locator('.live-turn')).toContainText('Unseen suffix.')
    expect(requests).toHaveLength(2)
    expect(requests[1]!.searchParams.get('after_seq')).toBe('4')
    expect(requests[1]!.searchParams.get('after_event_id')).toBe(`${run}:4`)
    await expect(page.locator('[data-tool-id="navigation-tool"]')).toHaveCount(1)
    expect((await page.locator('.live-turn').innerText()).split('Reading the file.')).toHaveLength(2)
    await page.screenshot({ path: testInfo.outputPath('resumed.png') })
    await enter('navigation-fixture-b')
    await expect(page.getByText('Other question')).toBeVisible()
    await enter(sid)
    await expect.poll(() => requests.length).toBe(3)
    expect(requests[2]!.searchParams.get('after_seq')).toBe('5')
    expect((await page.locator('.live-turn').innerText()).split('Unseen suffix.')).toHaveLength(2)
  } finally {
    releaseDetail()
    releaseStatus()
    await page.goto('about:blank')
  }
})
