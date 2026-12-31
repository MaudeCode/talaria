import { expect, test } from './fixtures'
import { sessionFixture } from '../src/test/fixtures'
import type { Message } from '@maudecode/talaria-web-contracts'

// TAL-3608: the start's response never reaches the page. Browser ownership: a real page reload, and one prompt on screen.
test.use({ serviceWorkers: 'block' })
const sid = 'lost-send'
const earlier: Message[] = [{ role: 'user', message_id: '1', content: 'Earlier question' }, { role: 'assistant', message_id: '2', content: 'Earlier answer' }]
const text = 'Restart the backup job'

interface Start { message: string; request_id: string }
/** The aborted requests are the point of these tests. */
const forgive = (errors: string[]) => { errors.splice(0, errors.length, ...errors.filter((e) => !/api\/chat\/(start|queue)|ERR_FAILED/.test(e))) }

test('a send that never arrived survives a reload and resends as the same request', async ({ page, errors }, info) => {
  const starts: Start[] = []
  let messages = earlier
  let reachable = false
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: sessionFixture({ session_id: sid, title: 'Backups', messages }) } }))
  await page.route('**/api/chat/start', async (route) => {
    const start = route.request().postDataJSON() as Start
    starts.push(start)
    if (!reachable) return route.abort()
    messages = [...earlier, { role: 'user', message_id: '3', content: start.message, request_id: start.request_id }, { role: 'assistant', message_id: '4', content: 'Restarted.' }]
    return route.fulfill({ json: { ok: true, status: 'settled', session_id: sid, user_message_id: '3' } })
  })
  await page.goto(`/session/${sid}`)
  await expect(page.getByText('Earlier answer', { exact: true })).toBeVisible()
  await page.locator('#msg').fill(text)
  await page.locator('#btnSend').click()
  const prompt = page.locator('#messages').getByText(text, { exact: true })
  const chip = page.locator('[data-notice="send"]')
  await expect(chip).toContainText('Send not confirmed')
  await expect(chip.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(prompt).toHaveCount(1)
  await expect(page.locator('[data-notice="queue"]')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('unconfirmed.png') })

  await page.reload()
  await expect(chip.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(prompt).toHaveCount(1)
  await expect(page.locator('#msg')).toHaveValue('')
  await page.screenshot({ path: info.outputPath('after-reload.png') })
  expect(starts).toHaveLength(1)

  reachable = true
  await chip.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText('Restarted.', { exact: true })).toBeVisible()
  await expect(prompt).toHaveCount(1)
  await expect(chip).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('resent.png') })
  expect(starts).toHaveLength(2)
  expect(starts[1]).toEqual(starts[0])
  expect(starts[0]).toMatchObject({ message: text, request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) })
  forgive(errors)
})

test('a queued message that never arrived is added again after a reload, as the same request', async ({ page, errors }, info) => {
  const adds: Start[] = []
  let reachable = false
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: sessionFixture({ session_id: sid, title: 'Backups', messages: earlier }) } }))
  await page.route('**/api/chat/queue/add', (route) => {
    const add = route.request().postDataJSON() as Start
    adds.push(add)
    return reachable ? route.fulfill({ json: { session_id: sid, queue: { revision: 1, refused: null, entries: [{ id: add.request_id, request_id: add.request_id, text, attachments: [], interrupt: false }] } } }) : route.abort()
  })
  await page.goto(`/session/${sid}`)
  await expect(page.getByText('Earlier answer', { exact: true })).toBeVisible()
  // Web 1.27 kept its queue in the browser; this opening moves it to the server, whose answer never comes.
  await page.evaluate(({ id, queued }) => { localStorage.setItem(`hermes-queue:${id}`, JSON.stringify([{ id: 'queued', text: queued, attachments: [], request: { profile: 'default' } }])) }, { id: sid, queued: text })
  await page.reload()
  const queue = page.locator('[data-notice="queue"]')
  await expect(queue).toHaveText('1 queued')
  await expect.poll(() => adds.length).toBeGreaterThan(0)
  reachable = true
  await page.reload()
  await expect(queue).toHaveText('1 queued')
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((key) => /^hermes-(send|queue):/.test(key)))).toEqual([])
  await expect(page.locator('[data-notice="send"]')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('added-again.png') })
  expect(new Set(adds.map((add) => add.request_id)).size).toBe(1)
  forgive(errors)
})

test('a new chat\'s first send whose response is lost shows its admitted prompt once and never starts again', async ({ page, errors }, info) => {
  const starts: Start[] = []
  const session = () => sessionFixture({ session_id: sid, title: 'Backups', messages: starts.flatMap((start): Message[] => [{ role: 'user', message_id: '1', content: start.message, request_id: start.request_id }, { role: 'assistant', message_id: '2', content: 'Restarted.' }]) })
  await page.route('**/api/session/new', (route) => route.fulfill({ json: { session: session() } }))
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: session() } }))
  await page.route('**/api/chat/start', (route) => { starts.push(route.request().postDataJSON() as Start); return route.abort() })
  await page.goto('/')
  await page.locator('#msg').fill(text)
  await page.locator('#btnSend').click()
  await expect(page.getByText('Restarted.', { exact: true })).toBeVisible()
  await expect(page.locator('#messages').getByText(text, { exact: true })).toHaveCount(1)
  await expect(page.locator('[data-notice="send"]')).toHaveCount(0)
  await expect(page.locator('#msg')).toHaveValue('')
  await page.screenshot({ path: info.outputPath('admitted.png') })
  expect(starts).toHaveLength(1)
  forgive(errors)
})
