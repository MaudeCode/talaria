import { writeFileSync } from 'node:fs'
import { expect, test } from './fixtures'
import { FakeSidecar } from '../../server/dist/sidecar/fake.js'
import { bootTestServer } from '../../server/dist/test/harness.js'

test('Agent-home restore asks before publishing and displays the recovery action', async ({ page }) => {
  const sidecar = new FakeSidecar()
  sidecar.respond('backup.restore_available', () => ({ available: true }))
  sidecar.respond('backup.restore', ({ output }) => {
    writeFileSync(output, 'disposable recovery bytes', { mode: 0o600 })
    return { status: 'partial' }
  })
  const server = await bootTestServer({ sidecar, env: { TALARIA_WEB_SKIP_ONBOARDING: '1' } })
  try {
    await page.goto(`${server.base}/settings/system`)
    const upload = page.getByRole('button', { name: 'Upload restore archive' })
    await expect(upload).toBeVisible()
    await upload.scrollIntoViewIfNeeded()
    const picker = page.waitForEvent('filechooser')
    await upload.click()
    await (await picker).setFiles({ name: 'fixture.zip', mimeType: 'application/zip', buffer: Buffer.from('disposable archive') })
    const dialog = page.getByRole('alertdialog', { name: 'Restore Agent home' })
    await expect(dialog).toContainText('fixture.zip')
    expect(sidecar.calls.some(({ method }) => method === 'backup.restore')).toBe(false)
    await dialog.getByRole('button', { name: 'Restore Agent home' }).click()
    await expect(page.getByText('Some data may have changed. Download the recovery backup.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Download recovery backup' })).toBeVisible()
    await page.getByText('Agent home restore', { exact: true }).click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: 'Download recovery backup' })).toBeVisible()
    await page.keyboard.press('Escape')
    expect(sidecar.calls.filter(({ method }) => method === 'backup.restore')).toHaveLength(1)
  } finally {
    await server.close()
  }
})
