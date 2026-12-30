import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from './fixtures'
import { openServerState } from './server'

test.use({ serviceWorkers: 'block' })

test('settled chat file:// links open workspace and authorized local files in the right sidebar without [blocked] (TAL-3093)', async ({ page }, testInfo) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'tal3093-ws-')))
  const hermesHome = realpathSync(openServerState())
  const soulPath = join(hermesHome, 'SOUL.md')
  const configPath = join(hermesHome, 'config.yaml')
  const appPath = join(workspace, 'src', 'app.ts')
  try {
    mkdirSync(join(workspace, 'src'), { recursive: true })
    writeFileSync(appPath, 'export const first = 1\nexport const targetLine = 2\nexport const third = 3\n')
    writeFileSync(soulPath, '# Hermes Soul\nSecond line of soul\n')
    writeFileSync(configPath, 'api_key: should-never-expose\n')

    expect((await page.request.post('/api/workspaces/add', { data: { path: workspace } })).ok()).toBe(true)
    const imported = await page.request.post('/api/session/import', {
      data: {
        title: 'File Links E2E',
        workspace,
        messages: [
          { role: 'user', message_id: 'm1', content: 'Show the relevant files.' },
          {
            role: 'assistant', message_id: 'm2',
            content: `Inspect [app.ts](file://${appPath}#L2-L3), [SOUL.md](file://${soulPath}), and [config.yaml](file://${configPath}).`,
          },
        ],
      },
    })
    expect(imported.ok()).toBe(true)
    const { session } = (await imported.json()) as { session: { session_id: string } }
    await page.goto(`/session/${session.session_id}`)

    const answer = page.locator('[data-final-answer="1"]')
    await expect(answer).toContainText('app.ts')
    await expect(answer).toContainText('SOUL.md')
    await expect(answer).toContainText('config.yaml')
    await expect(answer).not.toContainText('[blocked]')
    await expect(answer.getByRole('button', { name: 'config.yaml' })).toHaveCount(0)
    await expect(answer.getByRole('link', { name: 'config.yaml' })).toHaveCount(0)

    // 1. Clicking the projected workspace file link opens the Files panel to the file at line 2 with no external link dialog.
    await answer.getByRole('button', { name: 'app.ts' }).click()
    await expect(page.getByRole('dialog', { name: 'Open external link?' })).toHaveCount(0)
    const preview = page.getByRole('textbox', { name: 'Preview' })
    await expect(preview).toHaveValue('export const first = 1\nexport const targetLine = 2\nexport const third = 3\n')
    await expect.poll(() => preview.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe('export const targetLine = 2')
    await page.screenshot({ path: testInfo.outputPath(`file-links-workspace-${testInfo.project.name}.png`) })

    // 2. Clicking the authorized Hermes home file link opens a read-only preview (no Save button).
    if (testInfo.project.name === 'mobile') {
      await page.getByRole('button', { name: 'Close' }).first().click()
    }
    await answer.getByRole('button', { name: 'SOUL.md' }).click()
    await expect(page.getByRole('dialog', { name: 'Open external link?' })).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Hermes Soul' })).toBeVisible()
    await expect(page.getByText('Read-only')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath(`file-links-local-${testInfo.project.name}.png`) })

    // 3. Clicking Back closes the local preview and returns cleanly to the workspace Files panel.
    await page.getByRole('button', { name: 'Back' }).click()
    await expect(page.getByRole('textbox', { name: 'Preview' })).toBeVisible()
  } finally {
    rmSync(soulPath, { force: true })
    rmSync(configPath, { force: true })
    rmSync(workspace, { recursive: true, force: true })
  }
})
