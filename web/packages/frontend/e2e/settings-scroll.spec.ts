import { expect, settle, test } from './fixtures'

test('Settings leaves both scrollbars native on touch and themes them for a mouse', async ({ page, hasTouch }) => {
  // Keep both panes overflowing, including the desktop section list.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 368 })
  await page.goto('/settings/chat')
  await settle(page)
  await expect(page.getByRole('region', { name: 'Composer' })).toBeVisible()

  const checkPane = async (selector: string) => {
    const pane = page.locator(selector)
    await expect(pane).toBeInViewport()
    const style = await pane.evaluate((el) => {
      const css = getComputedStyle(el)
      return {
        scrollable: css.overflowY === 'auto' && el.scrollHeight > el.clientHeight,
        width: css.scrollbarWidth,
        color: css.scrollbarColor,
        webkitWidth: getComputedStyle(el, '::-webkit-scrollbar').width,
      }
    })
    expect.soft(style, selector).toEqual(hasTouch
      ? { scrollable: true, width: 'auto', color: 'auto', webkitWidth: 'auto' }
      : { scrollable: true, width: 'thin', color: expect.stringMatching(/^rgba?\(/), webkitWidth: '8px' })
  }
  await checkPane('[data-scroll-restoration-id="settings-main"]')
  if (hasTouch) await page.locator('#btnHamburger').click()
  await checkPane('#panelSettings .sidebar-scroll')
})
