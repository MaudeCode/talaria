import { expect, settle, test } from './fixtures'

test('TAL-1826: a Grok Bot export previews through the file input and an unavailable source stays disabled', async ({ page }) => {
  const row = { available: true, input: 'none', detail: null, export_prompt: null }
  const base = { status: 'available', items: [], stripped_secrets: [], receipt: null, can_apply: false, message: null, sources: [
    { ...row, agent: 'cursor', label: 'Cursor' },
    { ...row, agent: 'grok-bot', label: 'Grok Bot', input: 'file', export_prompt: 'Write your setup as one grok-bot-export JSON document.' },
    { ...row, agent: 'openbot', label: 'OpenBot', available: false, detail: 'Not found on this computer' },
  ] }
  const preview = { ...base, sources: [], status: 'preview', receipt: 'bound-fixture', can_apply: true, stripped_secrets: ['grok-bot-export.json: 1 token-like value(s) redacted'], items: [
    { kind: 'role', status: 'imported', label: 'Instructions' },
    { kind: 'memories', status: 'imported', label: 'Memories' },
    { kind: 'skill', status: 'imported', label: 'Skill' },
    { kind: 'routine', status: 'imported', label: 'Routine (paused task)' },
    { kind: 'event-routines', status: 'imported', label: 'Event routines (saved as notes)' },
  ] }
  const calls: unknown[] = []
  await page.route('**/api/profile/import', (route) => route.fulfill({ json: base }))
  await page.route('**/api/profile/import/preview', (route) => {
    calls.push(route.request().postDataJSON())
    return route.fulfill({ json: preview })
  })
  await page.goto('/settings/profiles')
  await settle(page)
  await page.getByRole('button', { name: 'Import agent setup' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('combobox', { name: 'Source' }).click()
  await expect(page.getByRole('option', { name: 'OpenBot: Not found on this computer' })).toHaveAttribute('aria-disabled', 'true')
  await page.getByRole('option', { name: 'Grok Bot', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Preview', exact: true })).toBeDisabled()
  await dialog.getByLabel('Export file').setInputFiles({ name: 'grok-bot-export-account-health.json', mimeType: 'application/json', buffer: Buffer.from('{"format":"grok-bot-export"}') })
  await dialog.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect(dialog.getByText('Routine (paused task)', { exact: true })).toBeVisible()
  await expect.poll(() => calls).toEqual([{ agent: 'grok-bot', export_text: '{"format":"grok-bot-export"}' }])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
