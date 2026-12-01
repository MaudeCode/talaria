import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page, TestInfo } from '@playwright/test'
import { docx, xlsx } from '../../server/dist/test/office-fixtures.js'
import { expect, test } from './fixtures'

test.use({ serviceWorkers: 'block' })

/** Half a second of a 440 Hz tone as 8 kHz mono 8-bit PCM. */
function wav(): Buffer {
  const samples = Buffer.from(Array.from({ length: 4000 }, (_, i) => 128 + Math.round(100 * Math.sin((2 * Math.PI * 440 * i) / 8000))))
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + samples.length, 4); header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(8000, 24); header.writeUInt32LE(8000, 28); header.writeUInt16LE(1, 32); header.writeUInt16LE(8, 34)
  header.write('data', 36); header.writeUInt32LE(samples.length, 40)
  return Buffer.concat([header, samples])
}

/** A session in `workspace`, added as a space first. */
async function workspaceSession(page: Page, workspace: string): Promise<string> {
  expect((await page.request.post('/api/workspaces/add', { data: { path: workspace } })).ok()).toBe(true)
  const created = (await (await page.request.post('/api/session/new', { data: { workspace } })).json()) as { session: { session_id: string } }
  return created.session.session_id
}

/** Opens the side panel's Files page on the session's workspace; `open` shows a file from the tree, `back` returns to it. */
async function filesPanel(page: Page, testInfo: TestInfo, workspace: string): Promise<{ open: (name: string) => Promise<void>; back: () => Promise<void> }> {
  if (testInfo.project.name === 'mobile') await page.locator('#btnTitlebarSidePanel').click()
  else await page.getByRole('button', { name: 'Show workspace panel' }).click()
  await page.getByRole('tablist', { name: 'Side panel' }).getByRole('tab', { name: 'Files' }).click()
  // Until the session record loads the panel has no workspace to list; it then mounts the session's own.
  await expect(page.locator('[data-files-workspace]')).toHaveAttribute('title', workspace)
  const tree = page.getByRole('tree', { name: 'Files' })
  const open = async (name: string) => {
    await tree.getByRole('treeitem', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},`) }).click()
    await expect(page.getByRole('button', { name: 'Back' })).toBeVisible()
  }
  return { open, back: () => page.getByRole('button', { name: 'Back' }).click() }
}

/** TAL-566: the Files page renders each server-named preview kind from a synthetic workspace. */
test('the Files page previews images, PDF, audio, video, HTML, CSV, Markdown and binary files', async ({ page, errors }, testInfo) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'tal566-')))
  const put = (name: string, data: string | Buffer) => writeFileSync(join(workspace, name), data)
  put('pixel.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'))
  put('logo.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="teal"/></svg>')
  put('doc.pdf', '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n')
  put('tone.wav', wav())
  // Relative assets load from the page's signed preview URL.
  mkdirSync(join(workspace, 'assets'))
  put('assets/style.css', 'h1 { color: rgb(0, 128, 128) }')
  put('assets/app.js', 'document.getElementById("js").textContent = "script ran"')
  put('page.html', '<link rel="stylesheet" href="assets/style.css"><h1>Hello from HTML</h1><p id="js"></p><script src="assets/app.js"></script>')
  put('table.csv', 'name,note\n"Ada","said ""hi"", twice"\nGrace,compilers\n')
  put('notes.md', '# Notes heading\n')
  put('blob.bin', Buffer.from([0x68, 0, 0xff]))
  const sid = await workspaceSession(page, workspace)
  await page.goto(`/session/${sid}`)
  // A real VP8 clip, recorded from a canvas so the workspace stays synthetic.
  const webm = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 48
    const ctx = canvas.getContext('2d')
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/webm;codecs=vp8' })
    const chunks: Blob[] = []
    recorder.ondataavailable = (e) => chunks.push(e.data)
    const stopped = new Promise((resolve) => { recorder.onstop = resolve })
    recorder.start()
    for (let i = 0; i < 10; i++) {
      if (ctx) { ctx.fillStyle = i % 2 ? 'teal' : 'orange'; ctx.fillRect(0, 0, 64, 48) }
      // The stream captures a canvas frame when it paints.
      await new Promise((r) => requestAnimationFrame(r))
    }
    recorder.stop()
    await stopped
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()))
  })
  put('clip.webm', Buffer.from(webm))

  const { open, back } = await filesPanel(page, testInfo, workspace)

  for (const name of ['pixel.png', 'logo.svg']) {
    await open(name)
    const img = page.getByRole('img', { name })
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBeGreaterThan(0)
    await back()
  }

  await open('doc.pdf')
  const pdf = page.locator('iframe[title="doc.pdf"]')
  await expect(pdf).toBeVisible()
  // The PDF frame loads the frameable inline response; the viewer itself is the browser's.
  const pdfRes = await page.request.get(new URL((await pdf.getAttribute('src')) ?? '', page.url()).href)
  expect(pdfRes.status()).toBe(200)
  expect(pdfRes.headers()['content-type']).toBe('application/pdf')
  expect(pdfRes.headers()['x-frame-options']).toBeUndefined()
  await back()

  await open('tone.wav')
  const audio = page.getByLabel('tone.wav', { exact: true })
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.duration)).toBeGreaterThan(0.4)
  // A hidden Files page unmounts its player, so playback stops; the open file comes back with the page.
  const tabs = page.getByRole('tablist', { name: 'Side panel' })
  await tabs.getByRole('tab', { name: 'Agents' }).click()
  await expect(page.locator('audio')).toHaveCount(0)
  await tabs.getByRole('tab', { name: 'Files' }).click()
  await expect(audio).toBeVisible()
  await back()

  await open('clip.webm')
  const video = page.getByLabel('clip.webm', { exact: true })
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(64)
  await back()

  await open('page.html')
  const frame = page.frameLocator('iframe[title="page.html"]')
  await expect(frame.getByRole('heading', { name: 'Hello from HTML' })).toBeVisible()
  await expect(frame.getByText('script ran')).toBeVisible()
  await expect(frame.getByRole('heading', { name: 'Hello from HTML' })).toHaveCSS('color', 'rgb(0, 128, 128)')
  // Edit swaps the preview for the source text.
  await page.getByRole('button', { name: 'Edit' }).click()
  await expect(page.getByRole('textbox', { name: 'Preview' })).toHaveValue(/Hello from HTML/)
  await page.getByRole('button', { name: 'Cancel' }).click()
  await back()

  await open('table.csv')
  const table = page.getByRole('table')
  await expect(table.getByRole('columnheader')).toHaveText(['name', 'note'])
  await expect(table.getByRole('row')).toHaveCount(3)
  await expect(table.getByRole('cell', { name: 'said "hi", twice' })).toBeVisible()
  await back()

  await open('notes.md')
  await expect(page.getByRole('heading', { name: 'Notes heading' })).toBeVisible()
  await back()

  await open('blob.bin')
  await expect(page.getByText('Binary file (3 B)')).toBeVisible()
  await back()

  await page.request.post('/api/workspaces/remove', { data: { path: workspace } })
  rmSync(workspace, { recursive: true, force: true })
  // `serviceWorkers: 'block'` injects a script that reads `navigator.serviceWorker`, which throws in the opaque-origin HTML frame.
  errors.splice(0, errors.length, ...errors.filter((e) => !/serviceWorker.*context is sandboxed/.test(e)))
})

/** TAL-262: Office files show their server-extracted text; a plain Word document saves, a workbook stays read-only. */
test('the Files page previews Office files and saves an edited Word document', async ({ page }, testInfo) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'tal262-')))
  writeFileSync(join(workspace, 'plan.docx'), await docx('Goals', 'Ship it'))
  writeFileSync(join(workspace, 'budget.xlsx'), await xlsx([{ name: 'Q1', rows: [{ A1: { v: '42' } }] }]))
  const sid = await workspaceSession(page, workspace)
  await page.goto(`/session/${sid}`)
  const { open, back } = await filesPanel(page, testInfo, workspace)
  const text = page.getByRole('textbox', { name: 'Preview' })
  const save = page.getByRole('button', { name: 'Save', exact: true })

  await open('plan.docx')
  await expect(text).toHaveValue('Goals\nShip it')
  await text.fill('Goals\nShipped')
  await save.click()
  await expect(page.getByText('File saved')).toBeVisible()
  await back()
  const reread = await page.request.get(`/api/file?session_id=${sid}&path=plan.docx`)
  expect(await reread.json()).toMatchObject({ preview: 'document', content: 'Goals\nShipped', editable: true })
  await open('plan.docx')
  await expect(text).toHaveValue('Goals\nShipped')
  await back()

  await open('budget.xlsx')
  await expect(text).toHaveValue('Sheet: Q1\n42')
  await expect(text).not.toBeEditable()
  await expect(save).toHaveCount(0)
  await expect(page.getByText('xlsx preview is read-only')).toBeVisible()
  await back()

  await page.request.post('/api/workspaces/remove', { data: { path: workspace } })
  rmSync(workspace, { recursive: true, force: true })
})

test('a workspace save keeps the editor draft after another editor saves and Files refreshes', async ({ page, errors }, testInfo) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'tal2746-')))
  const path = 'draft.txt'
  let sid: string | undefined
  try {
    writeFileSync(join(workspace, path), 'Original draft')
    sid = await workspaceSession(page, workspace)
    const fileUrl = `/api/file?session_id=${sid}&path=${path}`
    await page.goto(`/session/${sid}`)
    const { open } = await filesPanel(page, testInfo, workspace)
    await open(path)
    const editor = page.getByRole('textbox', { name: 'Preview' })
    await expect(editor).toHaveValue('Original draft')
    await editor.fill('My unsaved draft')

    const baseRead = await page.request.get(fileUrl, { headers: { Connection: 'close' } })
    expect(baseRead.ok()).toBe(true)
    const { revision } = await baseRead.json() as { revision?: string }
    const otherSave = await page.request.post('/api/file/save', {
      data: { session_id: sid, path, content: 'Saved by another editor', base_revision: revision },
      headers: { Connection: 'close' },
    })
    expect(otherSave.ok()).toBe(true)
    const refreshed = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/file' && r.request().method() === 'GET')
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    expect(await (await refreshed).json()).toMatchObject({ content: 'Saved by another editor' })

    const result = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/file/save')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    expect((await result).status()).toBe(409)
    await expect(page.getByText(/File changed since you started editing/)).toBeVisible()
    await expect(editor).toHaveValue('My unsaved draft')
    errors.splice(0, errors.length, ...errors.filter((line) => !/^409 POST .*\/api\/file\/save$|status of 409/.test(line)))
  } finally {
    if (sid) await page.request.post('/api/workspaces/remove', { data: { path: workspace }, headers: { Connection: 'close' } })
    rmSync(workspace, { recursive: true, force: true })
  }
})
