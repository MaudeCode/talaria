import { readFileSync } from 'node:fs'
import { bootTestServer } from '../../server/dist/test/harness.js'
import { FakeSidecar } from '../../server/dist/sidecar/fake.js'
import { expect, openChatFilters, settle, test } from './fixtures'
import { openStateDb } from './server'

test.use({ serviceWorkers: 'block', video: 'on' })

test('a healthy sidebar skips polling and resyncs on reconnect', async ({ page, liveStream }, testInfo) => {
  // A preceding test can enable sound; loading that preference legitimately replaces the feed once.
  await page.route('**/api/settings', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), sound_enabled: false } })
  })
  let title = 'Before reconnect'
  let listReads = 0
  const now = Math.floor(Date.now() / 1000)
  const live = await liveStream(page, { urls: ['**/api/sessions/events*'], open: () => 'retry: 100\n\nevent: initial\ndata: {"stream":"sessions"}\n\n' })
  await page.route(/\/api\/sessions(\?|$)/, (route) => {
    listReads++
    return route.fulfill({ json: { sessions: [{
      session_id: 'reconnect-sidebar', title, updated_at: now, sort_ts: now, last_message_at: now,
      pinned: false, archived: false, project_id: null, is_streaming: false, attention: null,
      is_cli_session: false, source_kind: 'webui', is_messaging_session: false, read_only: false,
      can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_rename: true, can_move: true, can_duplicate: true, can_share: true,
    }] } })
  })
  try {
    await page.goto('/')
    await settle(page)
    const hamburger = page.locator('#btnHamburger')
    if (await hamburger.isVisible()) await hamburger.click()
    const row = page.locator('.session-item[data-sid="reconnect-sidebar"] .session-title')
    await expect(row).toHaveText('Before reconnect')
    await expect.poll(() => live.requests.length).toBe(1)
    await page.screenshot({ path: testInfo.outputPath('before-reconnect.png') })
    await page.clock.install()
    const before = listReads
    await page.clock.runFor(300_000)
    expect(listReads).toBe(before)
    title = 'Caught up after reconnect'
    live.end()
    await expect.poll(() => live.requests.length).toBe(2)
    await expect(row).toHaveText('Caught up after reconnect')
    expect(listReads).toBe(before + 1)
    await page.screenshot({ path: testInfo.outputPath('after-reconnect.png') })
  } finally {
    await page.close()
  }
})

test('external Agent session updates reach the sidebar without polling', async ({ page }, testInfo) => {
  const fixture = JSON.parse(readFileSync(new URL('../../server/src/test/fixtures/canonical-ownership.json', import.meta.url), 'utf8')) as { sessions: { cli: string }; schema: string[]; inserts: string[] }
  const server = await bootTestServer({ sidecar: new FakeSidecar(), env: { TALARIA_WEB_SKIP_ONBOARDING: '1' }, gatewayPollMs: 100 })
  const db = openStateDb(server.state)
  const sid = fixture.sessions.cli
  let listReads = 0
  page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/sessions') listReads++ })
  try {
    db.exec(fixture.schema.join('\n'))
    for (const sql of fixture.inserts) db.exec(sql)
    db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('Before Agent update', sid)
    await server.deps.settings.save({ show_cli_sessions: true })
    server.deps.gatewayWatchers.get('default')
    await page.goto(server.base)
    await settle(page)
    const hamburger = page.locator('#btnHamburger')
    if (await hamburger.isVisible()) await hamburger.click()
    await (await openChatFilters(page)).getByRole('menuitemradio', { name: /^CLI sessions/ }).click()
    const row = page.locator(`.session-item[data-sid="${sid}"] .session-title`)
    await expect(row).toHaveText('Before Agent update')
    await page.screenshot({ path: testInfo.outputPath('before-agent-update.png') })
    const before = listReads
    db.prepare('UPDATE sessions SET title = ?, message_count = message_count + 1 WHERE id = ?').run('Updated by the Agent', sid)
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(sid, 'user', 'An external update', Date.now() / 1000)
    await expect(row).toHaveText('Updated by the Agent', { timeout: 5000 })
    expect(listReads).toBeGreaterThan(before)
    await page.screenshot({ path: testInfo.outputPath('after-agent-update.png') })
  } finally {
    await page.goto('about:blank')
    db.close()
    await server.close()
  }
})
