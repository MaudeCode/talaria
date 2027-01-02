import { readFileSync } from 'node:fs'
import { expect, test } from './fixtures'

test.use({ serviceWorkers: 'block', video: 'on' })
const fixture = JSON.parse(readFileSync(new URL('../../../../contracts/fixtures/native-captured-command.json', import.meta.url), 'utf8')) as {
  target: { session_id: string; workspace: string; target_key: string }; command: Record<string, unknown>; result: { stdout: string; stderr: string; code: number }
}

test('native terminal requires Run, displays captured output, and never opens a host PTY or retries', async ({ page }, testInfo) => {
  const calls: string[] = []
  const sid = fixture.target.session_id
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: {
    session_id: sid, title: 'Native workspace', workspace: fixture.target.workspace, messages: [],
    owner_attachment: { state: 'attached', reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 1, execution_generation: 1, admissions: [], queued_input_count: 0 },
  } } }))
  await page.route('**/api/terminal/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    calls.push(path)
    if (path.endsWith('/start')) return route.fulfill({ json: fixture.target })
    if (path.endsWith('/exec')) {
      expect(route.request().postDataJSON()).toEqual(fixture.command)
      return route.fulfill({ json: fixture.result })
    }
    throw new Error(`Unexpected host terminal call ${path}`)
  })
  await page.goto(`/session/${sid}`)
  await page.locator('#msg').fill('/terminal')
  await page.locator('#btnSend').click()
  const panel = page.locator('#composerTerminalPanel')
  await expect(panel.getByRole('textbox', { name: 'Captured command' })).toBeVisible()
  await expect(panel.locator('#terminalWorkspaceLabel')).toHaveText(fixture.target.workspace)
  await expect(panel.getByText('Native owner · captured command', { exact: true })).toBeInViewport()
  await expect(panel.getByRole('separator', { name: 'Resize terminal' })).toBeInViewport()
  expect(calls).toEqual(['/api/terminal/start'])
  await page.screenshot({ path: testInfo.outputPath('native-terminal-ready.png') })
  await panel.getByRole('textbox', { name: 'Captured command' }).fill('pwd')
  await panel.getByRole('button', { name: 'Run', exact: true }).click()
  // xterm's accessibility tree exposes the actual painted output.
  await expect(panel.locator('.xterm-accessibility-tree')).toContainText('Exit code 7')
  await expect(panel.locator('.xterm-accessibility-tree')).toContainText('/workspace/native')
  await expect(panel.locator('.xterm-accessibility-tree')).toContainText('diagnostic')
  await page.screenshot({ path: testInfo.outputPath('native-terminal-output.png') })
  await expect(panel.getByRole('button', { name: 'Restart', exact: true })).toHaveCount(0)
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect.poll(() => calls).toEqual(['/api/terminal/start', '/api/terminal/exec'])
})
