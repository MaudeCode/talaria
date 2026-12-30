import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, expectPromptReachable, sseFrame, test } from './fixtures'

test.use({ serviceWorkers: 'block', video: 'on' })

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../contracts/fixtures/vault-prompts.json'), 'utf8')) as Record<'unlock' | 'save_login' | 'code' | 'skill_secret', { pending: Record<string, unknown> }>

/** TAL-887: the Agent's password-manager prompt renders from the server's queue head, masked, and answers once. */
for (const kind of ['unlock', 'skill_secret'] as const) {
test(`${kind} takes a masked answer and sends it only to the respond route`, async ({ page, liveStream }, testInfo) => {
  const sid = 'vault-prompt'
  let head: Record<string, unknown> | null = { ...fixture[kind].pending, timeout_seconds: 120, vault: { ...(fixture[kind].pending.vault as object), timeout_at: Date.now() / 1000 + 120 } }
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: {
    session_id: sid, title: 'Log in', active_stream_id: 'vault-run', is_streaming: true, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_rename: true, can_move: true, can_duplicate: true, can_share: true,
    transcript_seq: null, messages: [{ role: 'user', message_id: '1', content: 'Log in to example', _turn_id: 'vault-run' }],
  } } }))
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active: true, stream_id: 'vault-run', replay_available: false } }))
  await page.route('**/api/clarify/pending?**', (route) => route.fulfill({ json: { pending: head, pending_count: head ? 1 : 0 } }))
  const responses: unknown[] = []
  await page.route('**/api/clarify/respond', async (route) => {
    responses.push(route.request().postDataJSON())
    head = null
    await route.fulfill({ json: { ok: true } })
  })

  // The turn stays open while the Agent waits on the prompt.
  await liveStream(page, { open: () => sseFrame('token', { text: 'Opening the login page.' }, 'vault-run:1') })
  await page.goto(`/session/${sid}`)
  const prompt = page.getByRole('dialog', { name: kind === 'unlock' ? 'Unlock Bitwarden' : 'Set up example' })
  await expect(prompt).toBeVisible()
  const password = prompt.getByLabel(kind === 'unlock' ? 'Master password' : 'EXAMPLE_API_KEY')
  await expect(password).toHaveAttribute('type', 'password')
  await page.screenshot({ path: testInfo.outputPath('prompt-empty.png'), fullPage: true })
  await page.setViewportSize({ width: 594, height: 368 })
  await expectPromptReachable(page, prompt, [prompt.getByText(kind === 'unlock' ? 'Unlock Bitwarden' : 'Set up example'), password, prompt.getByRole('button', { name: kind === 'unlock' ? 'Unlock' : 'Save', exact: true }), prompt.getByRole('button', { name: 'Skip', exact: true })])
  await page.screenshot({ path: testInfo.outputPath('prompt-short.png') })
  await password.fill('correct horse battery')
  await page.screenshot({ path: testInfo.outputPath('prompt-masked.png'), fullPage: true })
  await prompt.getByRole('button', { name: kind === 'unlock' ? 'Unlock' : 'Save', exact: true }).click()
  await expect(prompt).toHaveCount(0)
  await expect.poll(() => responses).toEqual([{ session_id: sid, clarify_id: kind === 'unlock' ? 'contract-vault-unlock' : 'contract-skill-secret', answers: { [kind === 'unlock' ? 'master_password' : 'secret']: 'correct horse battery' } }])
  await page.screenshot({ path: testInfo.outputPath('prompt-saved.png'), fullPage: true })
  if (kind === 'skill_secret') {
    head = { ...fixture[kind].pending, clarify_id: 'skip-skill-secret', vault: { ...(fixture[kind].pending.vault as object), timeout_at: Date.now() / 1000 + 120 } }
    await page.reload()
    await expect(prompt).toBeVisible()
    await prompt.getByRole('button', { name: 'Skip', exact: true }).click()
    await expect(prompt).toHaveCount(0)
    await expect.poll(() => responses[1]).toEqual({ session_id: sid, clarify_id: 'skip-skill-secret', decline: true })
  }
})
}
