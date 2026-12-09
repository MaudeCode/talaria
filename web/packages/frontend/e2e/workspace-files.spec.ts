import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { expect, longPress, test } from './fixtures'

test.use({ serviceWorkers: 'block' })

/** A row's accessible name is its file name, then its kind and size (TAL-1606). */
const row = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},`)

/** A synthetic workspace (the `docs` folder, `plan.txt`, `seed.txt`, and what `seed` adds) open on the Files page. */
const start = async (page: Page, projectName: string, seed?: (workspace: string) => void) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'tal1935-')))
  mkdirSync(join(workspace, 'docs'))
  writeFileSync(join(workspace, 'plan.txt'), 'plan')
  writeFileSync(join(workspace, 'seed.txt'), 'seed')
  seed?.(workspace)
  expect((await page.request.post('/api/workspaces/add', { data: { path: workspace } })).ok()).toBe(true)
  const created = (await (await page.request.post('/api/session/new', { data: { workspace } })).json()) as { session: { session_id: string } }
  await page.goto(`/session/${created.session.session_id}`)
  if (projectName === 'mobile') await page.locator('#btnTitlebarSidePanel').click()
  else await page.getByRole('button', { name: 'Show workspace panel' }).click()
  await page.getByRole('tablist', { name: 'Side panel' }).getByRole('tab', { name: 'Files' }).click()
  const tree = page.getByRole('tree', { name: 'Files' })
  const item = (name: string) => tree.getByRole('treeitem', { name: row(name) })
  await expect(item('seed.txt')).toBeVisible()
  const newFile = async () => {
    await page.getByRole('button', { name: 'New File' }).click()
    await page.getByRole('textbox', { name: 'New file name (e.g. notes.md):' }).fill('notes.txt')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(item('notes.txt')).toBeVisible()
  }
  const finish = async () => {
    await page.request.post('/api/workspaces/remove', { data: { path: workspace } })
    rmSync(workspace, { recursive: true, force: true })
  }
  return { workspace, tree, item, newFile, finish }
}

/** TAL-519: the Files page creates, renames, moves and deletes entries in a real synthetic workspace and shows the server's refusals. */
test.describe('the Files page', () => {
  test('shows and hides a real dotfile with the hidden files button', async ({ page }, testInfo) => {
    const { item, finish } = await start(page, testInfo.project.name, (workspace) => {
      writeFileSync(join(workspace, '.hidden.txt'), 'hidden')
    })
    try {
      const toggle = page.getByRole('button', { name: 'Show hidden files' })
      await expect(item('.hidden.txt')).toHaveCount(0)
      await expect(toggle).toHaveAttribute('aria-pressed', 'false')
      await toggle.click()
      await expect(item('.hidden.txt')).toBeVisible()
      await expect(toggle).toHaveAttribute('aria-pressed', 'true')
      await toggle.click()
      await expect(item('.hidden.txt')).toHaveCount(0)
      await expect(toggle).toHaveAttribute('aria-pressed', 'false')
      await expect(item('seed.txt')).toBeVisible()
    } finally {
      await finish()
    }
  })

  /** Runs `action` from the row menu of `name`. */
  const rowAction = async (page: Page, item: (name: string) => Locator, name: string, action: string) => {
    await item(name).click({ button: 'right' })
    await page.getByRole('menu').getByRole('menuitem', { name: action }).click()
  }
  /** The server answers a refused create or delete with a 400, which the page shows as the refusal under test. */
  const dropRefusals = (errors: string[]) => { errors.splice(0, errors.length, ...errors.filter((e) => !/400 POST .*\/api\/file\/(create|delete)$|status of 400/.test(e))) }

  test('creates a folder and a file and saves the file', async ({ page }, testInfo) => {
    const { workspace, item, finish } = await start(page, testInfo.project.name)
    try {
      await page.getByRole('button', { name: 'New Folder' }).click()
      await page.getByRole('textbox', { name: 'New folder name:' }).fill('drafts')
      await page.getByRole('button', { name: 'Create' }).click()
      await expect(item('drafts')).toBeVisible()
      await page.getByRole('button', { name: 'New File' }).click()
      await page.getByRole('textbox', { name: 'New file name (e.g. notes.md):' }).fill('notes.txt')
      await page.getByRole('button', { name: 'Create' }).click()
      await expect(item('notes.txt')).toBeVisible()
      await item('notes.txt').click()
      await page.getByRole('textbox', { name: 'Preview' }).fill('saved text')
      const saved = page.waitForResponse('**/api/file/save')
      await page.getByRole('button', { name: 'Save' }).click()
      expect((await saved).ok()).toBe(true)
      await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled()
      // The workspace on disk holds what the page saved.
      expect(statSync(join(workspace, 'drafts')).isDirectory()).toBe(true)
      expect(readFileSync(join(workspace, 'notes.txt'), 'utf8')).toBe('saved text')
    } finally {
      await finish()
    }
  })

  // The dialog closes on Create, then the server's refusal shows above the tree and the entry the page showed goes away (TAL-1384).
  test('a new file whose name exists shows the server refusal and keeps one row', async ({ page, errors }, testInfo) => {
    const { item, finish } = await start(page, testInfo.project.name)
    await page.getByRole('button', { name: 'New File' }).click()
    await page.getByRole('textbox', { name: 'New file name (e.g. notes.md):' }).fill('plan.txt')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('alert').filter({ hasText: 'File already exists' })).toBeVisible()
    await expect(item('plan.txt')).toHaveCount(1)
    dropRefusals(errors)
    await finish()
  })

  test('renames a row at once, and a new file at the old path opens empty, not with the cached text', async ({ page }, testInfo) => {
    const { item, finish } = await start(page, testInfo.project.name)
    await item('plan.txt').click()
    await expect(page.getByRole('textbox', { name: 'Preview' })).toHaveValue('plan')
    await page.getByRole('button', { name: 'Back' }).click()
    await rowAction(page, item, 'plan.txt', 'Rename')
    await page.getByRole('textbox', { name: 'New name:' }).fill('final.txt')
    // The row renames at once; the old path is only free to reuse when the server has answered.
    const renamed = page.waitForResponse('**/api/file/rename')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(item('final.txt')).toBeVisible()
    await expect(item('plan.txt')).toHaveCount(0)
    await renamed
    await page.getByRole('button', { name: 'New File' }).click()
    await page.getByRole('textbox', { name: 'New file name (e.g. notes.md):' }).fill('plan.txt')
    await page.getByRole('button', { name: 'Create' }).click()
    await item('plan.txt').click()
    await expect(page.getByRole('textbox', { name: 'Preview' })).toHaveValue('')
    await finish()
  })

  test('moves a file into a folder by dragging it there', async ({ page }, testInfo) => {
    const { item, finish } = await start(page, testInfo.project.name)
    await item('plan.txt').dragTo(item('docs'))
    await expect(item('plan.txt')).toHaveCount(0)
    if (process.env.TAL519_SHOTS) {
      await item('docs').click({ button: 'right' })
      await page.screenshot({ path: `${process.env.TAL519_SHOTS}/menu-${testInfo.project.name}.png` })
      await page.keyboard.press('Escape')
    }
    await item('docs').click()
    await expect(item('plan.txt')).toBeVisible()
    await finish()
  })

  // Reveal and Open in VS Code launch desktop apps on the server's machine; record their requests instead.
  test('Reveal and Open in VS Code ask the server to open the row path', async ({ page }, testInfo) => {
    const launched: { route: string; path: string }[] = []
    for (const name of ['reveal', 'open-vscode']) {
      await page.route(`**/api/file/${name}`, (route) => {
        const body = route.request().postDataJSON() as { path: string }
        launched.push({ route: name, path: body.path })
        return route.fulfill({ json: { ok: true, path: body.path } })
      })
    }
    const { item, finish } = await start(page, testInfo.project.name)
    await rowAction(page, item, 'docs', 'Reveal in file manager')
    await rowAction(page, item, 'docs', 'Open in VS Code')
    await expect.poll(() => launched).toEqual([{ route: 'reveal', path: 'docs' }, { route: 'open-vscode', path: 'docs' }])
    await finish()
  })

  test('Delete asks first, shows the server refusal for a symlink, and removes a confirmed folder', async ({ page, errors }, testInfo) => {
    const { item, finish } = await start(page, testInfo.project.name, (workspace) => { symlinkSync('seed.txt', join(workspace, 'link')) })
    await expect(item('link')).toBeVisible()
    await rowAction(page, item, 'docs', 'Delete')
    const confirm = page.getByRole('alertdialog')
    await expect(confirm).toContainText('Delete folder "docs" and all its contents?')
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await expect(item('docs')).toBeVisible()
    await rowAction(page, item, 'link', 'Delete')
    await confirm.getByRole('button', { name: 'Delete' }).click()
    await expect(page.getByRole('alert').filter({ hasText: 'Cannot delete a symlinked entry' })).toBeVisible()
    await expect(item('link')).toBeVisible()
    if (process.env.TAL519_SHOTS) await page.screenshot({ path: `${process.env.TAL519_SHOTS}/refusal-${testInfo.project.name}.png` })
    await rowAction(page, item, 'docs', 'Delete')
    await confirm.getByRole('button', { name: 'Delete' }).click()
    await expect(item('docs')).toHaveCount(0)
    dropRefusals(errors)
    await finish()
  })
})

/** TAL-1935: a new file's row can be opened at once, however late the server answers the create and the reread after it. */
test.describe('a just-created file', () => {
  test('opens its preview when opened before the server has created it', async ({ page }, testInfo) => {
    const { item, newFile, finish } = await start(page, testInfo.project.name)
    const create = Promise.withResolvers<undefined>()
    const listed = Promise.withResolvers<undefined>()
    const reads: string[] = []
    await page.route('**/api/file/create', async (route) => { await create.promise; await route.continue() })
    await page.route('**/api/list?**', async (route) => {
      const answer = await route.fetch()
      await route.fulfill({ response: answer })
      if (((await answer.json()) as { entries: { name: string }[] }).entries.some((entry) => entry.name === 'notes.txt')) listed.resolve(undefined)
    })
    // A read the server answers before it has created the file finds nothing, and that answer can arrive after the create's.
    await page.route('**/api/file?**', async (route) => {
      const answer = await route.fetch()
      reads.push(String(answer.status()))
      await listed.promise
      await route.fulfill({ response: answer }).catch(() => undefined)
    })

    await newFile()
    await item('notes.txt').click()
    await expect(page.getByRole('button', { name: 'Back' })).toBeVisible()
    create.resolve(undefined)
    await expect(page.getByRole('textbox', { name: 'Preview' })).toHaveValue('')
    expect(reads).toEqual(['200'])
    await finish()
  })

  test('keeps a press on its row when the listing arrives before the release', async ({ page }, testInfo) => {
    const { tree, item, newFile, finish } = await start(page, testInfo.project.name)
    const reread = Promise.withResolvers<undefined>()
    await page.route('**/api/list?**', async (route) => { await reread.promise; await route.continue() })
    const created = page.waitForResponse('**/api/file/create')
    await newFile()
    await created

    const box = await item('notes.txt').boundingBox()
    if (!box) throw new Error('the new row has no box')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    reread.resolve(undefined)
    // The server's listing has arrived and settled: its rows, once each, in its order.
    await expect.poll(() => tree.getByRole('treeitem').evaluateAll((rows) => rows.map((el) => el.getAttribute('aria-label')?.split(',')[0]))).toEqual(['docs', 'notes.txt', 'plan.txt', 'seed.txt'])
    await expect(item('notes.txt')).toHaveAccessibleName('notes.txt, file, 0 B')
    await page.mouse.up()
    await expect(page.getByRole('textbox', { name: 'Preview' })).toHaveValue('')
    await finish()
  })
})

/** TAL-1156: a row's menu has the kebab's items and opens at the pointer; the tree's empty area creates in the current folder. */
test.describe('the Files tree context menus', () => {
  const ROW_ITEMS = ['Rename', 'Reveal in file manager', 'Open in VS Code', 'Delete']

  /** Right-clicks `target` at `at` and checks that a corner of the menu is there; the menu flips when it lacks room. */
  const rightClick = async (page: Page, target: Locator, at: (box: { width: number; height: number }) => { x: number; y: number }) => {
    const box = await target.boundingBox()
    if (!box) throw new Error('right-click target is not visible')
    const position = at(box)
    await target.click({ button: 'right', position })
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    const opened = await menu.boundingBox()
    if (!opened) throw new Error('the menu is not visible')
    const fromEdge = (pointer: number, start: number, size: number) => Math.min(Math.abs(pointer - start), Math.abs(pointer - start - size))
    expect(fromEdge(box.x + position.x, opened.x, opened.width)).toBeLessThan(8)
    expect(fromEdge(box.y + position.y, opened.y, opened.height)).toBeLessThan(8)
    return menu
  }

  test('a right-click on a row opens its menu at the pointer, the same list as its kebab', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'right-click is the desktop route')
    const { tree, item, finish } = await start(page, testInfo.project.name)
    const menu = await rightClick(page, item('seed.txt'), () => ({ x: 30, y: 8 }))
    await expect(menu.getByRole('menuitem')).toHaveText(ROW_ITEMS)
    await menu.getByRole('menuitem', { name: 'Rename' }).click()
    await page.getByRole('textbox', { name: 'New name:' }).fill('renamed.txt')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(item('renamed.txt')).toBeVisible()

    await item('plan.txt').hover()
    await tree.locator('.group').filter({ has: page.getByRole('treeitem', { name: row('plan.txt') }) }).getByRole('button', { name: 'More actions' }).click()
    await expect(menu.getByRole('menuitem')).toHaveText(ROW_ITEMS)
    await finish()
  })

  test('a right-click on the empty area creates in the current folder', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'right-click is the desktop route')
    const { workspace, tree, item, finish } = await start(page, testInfo.project.name)
    await item('docs').click()
    await expect(tree.getByRole('status')).toBeVisible()
    const menu = await rightClick(page, tree, ({ width, height }) => ({ x: width / 2, y: height / 2 }))
    await expect(menu.getByRole('menuitem')).toHaveText(['New File', 'New Folder'])
    await menu.getByRole('menuitem', { name: 'New Folder' }).click()
    await page.getByRole('textbox', { name: 'New folder name:' }).fill('made')
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(item('made')).toBeVisible()
    await expect.poll(() => existsSync(join(workspace, 'docs', 'made'))).toBe(true)
    await finish()
  })

  test('a long-press opens the row menu alone, without opening the row', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'long-press is the touch route')
    const { item, finish } = await start(page, testInfo.project.name)
    await longPress(page, item('seed.txt'))
    await expect(page.getByRole('menu').getByRole('menuitem')).toHaveText(ROW_ITEMS)
    await expect(page.getByRole('button', { name: 'Back' })).toHaveCount(0)
    await finish()
  })
})

/** TAL-639: until an existing chat's record loads, the Files page names no workspace, so the session's workspace arriving never remounts it. */
test('the Files page waits for the session record instead of showing the default workspace', async ({ page }, testInfo) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'tal639-')))
  writeFileSync(join(workspace, 'seed.txt'), 'seed text')
  expect((await page.request.post('/api/workspaces/add', { data: { path: workspace } })).ok()).toBe(true)
  const created = (await (await page.request.post('/api/session/new', { data: { workspace } })).json()) as { session: { session_id: string } }
  const { promise: loaded, resolve: release } = Promise.withResolvers<undefined>()
  await page.route('**/api/session?**', async (route) => { await loaded; await route.continue() })

  await page.goto(`/session/${created.session.session_id}`)
  if (testInfo.project.name === 'mobile') await page.locator('#btnTitlebarSidePanel').click()
  else await page.getByRole('button', { name: 'Show workspace panel' }).click()
  await page.getByRole('tablist', { name: 'Side panel' }).getByRole('tab', { name: 'Files' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'This chat has no workspace.' })).toBeVisible()
  await expect(page.locator('[data-files-toolbar]')).toHaveCount(0)

  release(undefined)
  await expect(page.locator('[data-files-toolbar]')).toContainText(workspace)
  await page.getByRole('tree', { name: 'Files' }).getByRole('treeitem', { name: row('seed.txt') }).click()
  await expect(page.getByRole('textbox', { name: 'Preview' })).toHaveValue('seed text')

  await page.request.post('/api/workspaces/remove', { data: { path: workspace } })
  rmSync(workspace, { recursive: true, force: true })
})
