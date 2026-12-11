import { expect, settle, test } from './fixtures'

test.use({ serviceWorkers: 'block' })

const COWTAIL = { id: 'source:cowtail', label: 'Cowtail', builtin: false, mode: 'grouped', session_count: 6 }

// TAL-3121: Settings › Navigation shows Hidden, Section and In Recents for every source the server lists, a discovered
// plugin source included; the desktop and mobile projects run it at 1280px and 390px.
test('Settings › Navigation switches built-in and discovered chat sources between Hidden, Section and In Recents', async ({ page }, info) => {
  let stored: Record<string, unknown> = {}
  const saves: unknown[] = []
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() === 'POST') {
      const patch = route.request().postDataJSON() as { sidebar_source_display?: Record<string, string> }
      saves.push(patch)
      const display = { ...(stored.sidebar_source_display as Record<string, string>), ...patch.sidebar_source_display }
      const sources = (stored.sidebar_sources as { id: string; mode: string }[]).map((s) => ({ ...s, mode: display[s.id] ?? s.mode }))
      stored = { ...stored, sidebar_source_display: display, sidebar_sources: sources, outside_chats_shown: sources.filter((s) => s.mode !== 'hidden').length }
      return route.fulfill({ json: stored })
    }
    const response = await route.fetch()
    const real = await response.json() as { sidebar_sources: unknown[]; sidebar_source_display: Record<string, string> }
    const sources = [...real.sidebar_sources, COWTAIL] as { mode: string }[]
    if (!stored.sidebar_sources) stored = { ...real, sidebar_sources: sources, sidebar_source_display: { ...real.sidebar_source_display, [COWTAIL.id]: 'grouped' }, outside_chats_shown: sources.filter((s) => s.mode !== 'hidden').length, outside_chats_total: sources.length }
    return route.fulfill({ response, json: stored })
  })
  await page.goto('/settings/navigation')
  await settle(page)
  const outside = page.getByRole('region', { name: 'Chats from outside Talaria' })
  const cowtail = outside.getByRole('radiogroup', { name: 'Cowtail' })
  await expect(cowtail.getByRole('radio', { checked: true })).toHaveText('Section')
  await expect(outside.getByRole('radiogroup')).toHaveCount(7)
  const shownAtStart = stored.outside_chats_shown as number
  await expect(outside.getByText(`${String(shownAtStart)} of 7 shown`)).toBeVisible()
  // The row fits the phone: nothing scrolls sideways and the control stays on screen.
  const box = await cowtail.boundingBox()
  expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await cowtail.scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath('navigation-sources.png') })

  await cowtail.getByRole('radio', { name: 'Hidden' }).click()
  await expect(cowtail.getByRole('radio', { checked: true })).toHaveText('Hidden')
  await expect.poll(() => saves.at(-1)).toEqual({ sidebar_source_display: { 'source:cowtail': 'hidden' } })
  const cron = outside.getByRole('radiogroup', { name: 'Scheduled tasks' })
  await expect(cron.getByRole('radio', { checked: true })).toHaveText('Hidden')
  await cron.getByRole('radio', { name: 'In Recents' }).click()
  await expect(cron.getByRole('radio', { checked: true })).toHaveText('In Recents')
  await expect.poll(() => saves.at(-1)).toEqual({ sidebar_source_display: { cron: 'inline' } })
  // The header counts what the server answered: the shown count it started with, less Cowtail, plus Scheduled tasks.
  await expect(outside.getByText(`${String(shownAtStart)} of 7 shown`)).toBeVisible()
  await page.screenshot({ path: info.outputPath('navigation-sources-switched.png') })
})
