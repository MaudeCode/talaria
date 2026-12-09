import type { Page } from '@playwright/test'
import { expect, sseFrame, test, type StartLiveStream } from './fixtures'

test.use({ serviceWorkers: 'block' })


/** A running chat, a fixture SSE server for its streams, and the side-question route; records steers and sends. Composer.test.tsx owns the idle chat's `/btw`. */
async function sideQuestionChat(page: Page, liveStream: StartLiveStream, sid: string) {
  const run = `${sid}-run`
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: {
    session_id: sid, title: 'Back up the cluster', active_stream_id: run, is_streaming: true, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_rename: true, can_move: true, can_duplicate: true, can_share: true,
    transcript_seq: null, messages: [{ role: 'user', id: 1, content: 'Back up the cluster', _turn_id: run }],
  } } }))
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: true, stream_id: run, replay_available: false } }))
  await liveStream(page, { open: (request) => request.searchParams.get('stream_id') !== 'side'
    ? sseFrame('token', { text: 'Running the backup.' }, `${run}:1`)
    : sseFrame('token', { text: 'Three' }, 'side:1') + sseFrame('done', { ephemeral: true, answer: 'Three **nodes**.', terminal_state: 'completed' }, 'side:2') + sseFrame('stream_end', {}, 'side:3') })
  const asked: unknown[] = []
  await page.route('**/api/btw', (route) => { asked.push(route.request().postDataJSON()); return route.fulfill({ json: { stream_id: 'side', session_id: 'hidden', parent_session_id: sid } }) })
  const sent: string[] = []
  await page.route('**/api/chat/{steer,start}', (route) => { sent.push(route.request().url()); return route.fulfill({ status: 500, json: { error: 'not expected' } }) })
  return { asked, sent }
}

test('/btw during a run answers beside the chat and leaves the transcript alone (TAL-518)', async ({ page, liveStream }, testInfo) => {
  const sid = 'btw-running'
  const chat = await sideQuestionChat(page, liveStream, sid)
  await page.goto(`/session/${sid}`)
  await expect(page.locator('#messages')).toContainText('Back up the cluster')
  await page.locator('#msg').fill('/btw how many nodes?')
  await expect(page.locator('#btnSend')).toHaveAccessibleName('Send message')
  await page.locator('#btnSend').click()
  // TAL-1078: the question is a chip over the composer; its answer opens in a dialog.
  const chip = page.locator('[data-notice="btw"]')
  await expect(chip).toContainText('how many nodes?')
  await chip.getByRole('button', { name: 'Side question — not in history: how many nodes?' }).click()
  const panel = page.getByRole('dialog', { name: 'Side question — not in history' }).getByRole('region', { name: 'Side question — not in history' })
  await expect(panel).toContainText('how many nodes?')
  await expect(panel).toContainText('Three nodes.')
  expect(chat.asked).toEqual([{ session_id: sid, question: 'how many nodes?' }])
  expect(chat.sent).toEqual([])
  await expect(page.locator('#msg')).toHaveValue('')
  await expect(page.locator('#messages')).not.toContainText('how many nodes?')
  if (process.env.TAL518_SHOTS) await page.screenshot({ path: `${process.env.TAL518_SHOTS}/btw-running-${testInfo.project.name}.png` })

  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(chip.getByRole('button', { name: /^Side question/ })).toBeFocused()
  await chip.getByRole('button', { name: 'Dismiss' }).click()
  await expect(chip).toHaveCount(0)
})
