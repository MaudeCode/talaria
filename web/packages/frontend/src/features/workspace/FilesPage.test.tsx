import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { ApiError } from '../../schemas/common'

vi.mock(import('../../api/endpoints'), () => ({
  listDir: vi.fn(), fetchGitInfo: vi.fn(), readFile: vi.fn(), saveFile: vi.fn(), createFile: vi.fn(), createDir: vi.fn(), renameEntry: vi.fn(),
  deleteEntry: vi.fn(), moveEntry: vi.fn(), exportReport: vi.fn(), revealEntry: vi.fn(), openInVsCode: vi.fn(), fileAccess: vi.fn(),
  rawFileUrl: vi.fn((sid: string, path: string, inline?: boolean) => `api/file/raw?session_id=${sid}&path=${encodeURIComponent(path)}${inline ? '&inline=1' : ''}`), mediaFileUrl: vi.fn((sid: string, path: string, inline?: boolean) => `api/media?path=${encodeURIComponent(path)}&session_id=${encodeURIComponent(sid)}${inline ? '&inline=1' : ''}`), folderDownloadUrl: vi.fn(() => '/zip'),
}))
const toast = vi.hoisted(() => vi.fn())
vi.mock('../toast/toast', () => ({ showToast: toast }))
import * as api from '../../api/endpoints'
import { FilesPage } from './FilesPage'
import { requestOpenFile } from './openFileRequest'
import { testQueryClient } from '../../test/fixtures'
import { contractOutput } from '../../test/responses'

const tree = { source: 'workspace' as const, entries: [{ name: 'docs', path: 'docs', is_dir: true, workspace_sort_rank: 1 }, { name: 'a.txt', path: 'a.txt', is_dir: false, size: 3, workspace_sort_rank: 2 }, { name: 'b.txt', path: 'b.txt', is_dir: false, size: 3, workspace_sort_rank: 2 }] }
const held = () => new Promise<never>(() => undefined)
/** A text file as `files.read` answers it. */
/** TAL-2652: a workspace or local read the server serves as raw bytes too. */
const served = { download_allowed: true, open_allowed: true } as const
const text = (content: string, size = content.length) => contractOutput('files.read', { source: 'workspace', content, size, preview: 'text', preview_too_large: false, ...served })
/** `files.save` confirming a write of `path`. */
const saved = (path = 'a.txt') => contractOutput('files.save', { ok: true, path, size: 1 })
type Saved = Awaited<ReturnType<typeof api.saveFile>>
/** A row's accessible name starts with its file name; kind and size follow (TAL-1606). */
const row = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(,|$)`)
const names = () => screen.getAllByRole('treeitem').map((item) => item.getAttribute('aria-label')?.split(', ')[0])
function renderFiles() {
  const qc = testQueryClient()
  render(<QueryClientProvider client={qc}><FilesPage workspace="/w" sessionId="s1" active /></QueryClientProvider>)
  return qc
}
async function menu(name: string, item: string) {
  const line = (await screen.findByRole('treeitem', { name: row(name) })).parentElement!
  await userEvent.click(within(line).getByRole('button', { name: 'More actions' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: item }))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.listDir).mockResolvedValue(tree)
  vi.mocked(api.fetchGitInfo).mockResolvedValue({ git: null })
  vi.mocked(api.readFile).mockImplementation((_sid, path) => Promise.resolve(text(path === 'a.txt' ? 'Original A' : 'Original B')))
})

it('offers the binary download view for a document without an Office text preview', async () => {
  vi.mocked(api.listDir).mockResolvedValue({ ...tree, entries: [{ name: 'guide.rtf', path: 'guide.rtf', size: 12, workspace_sort_rank: 2 }] })
  vi.mocked(api.readFile).mockResolvedValue({ source: 'workspace', size: 12, preview: 'document', preview_too_large: false, ...served })

  renderFiles()
  await userEvent.click(await screen.findByRole('treeitem', { name: row('guide.rtf') }))

  expect(await screen.findByText('Binary file (12 B)')).toBeVisible()
  expect(screen.getByRole('link', { name: 'Download guide.rtf' })).toBeVisible()
  expect(screen.queryByRole('textbox', { name: 'Preview' })).not.toBeInTheDocument()
})

it('appends the server page in order and starts over when opening a directory', async () => {
  const firstPage = { ...tree, next_cursor: '2:Yi50eHQ' }
  const lastPage = { ...tree, entries: [{ name: 'z.txt', path: 'z.txt', workspace_sort_rank: 2 }] }
  const folder = { ...tree, entries: [{ name: 'inside.txt', path: 'docs/inside.txt', workspace_sort_rank: 2 }] }
  vi.mocked(api.listDir).mockResolvedValue(firstPage)
    .mockResolvedValueOnce(firstPage)
    .mockResolvedValueOnce(lastPage)
    .mockResolvedValueOnce(folder)

  renderFiles()
  await userEvent.click(await screen.findByRole('button', { name: 'Load more files' }))
  expect(await screen.findByRole('treeitem', { name: row('z.txt') })).toHaveFocus()
  expect(api.listDir).toHaveBeenLastCalledWith('s1', '.', false, undefined, expect.objectContaining({ cursor: firstPage.next_cursor }))
  expect(names()).toEqual(['docs', 'a.txt', 'b.txt', 'z.txt'])
  expect(screen.queryByRole('button', { name: 'Load more files' })).not.toBeInTheDocument()

  await userEvent.click(screen.getByRole('treeitem', { name: row('docs') }))
  expect(await screen.findByRole('treeitem', { name: row('inside.txt') })).toBeInTheDocument()
  expect(names()).toEqual(['inside.txt'])
  await userEvent.click(screen.getByRole('button', { name: 'Up one level' }))
  expect(await screen.findByRole('button', { name: 'Load more files' })).toBeInTheDocument()
  expect(names()).toEqual(['docs', 'a.txt', 'b.txt'])
})

it('opens a transcript file at its line once when the workspace mounts late (TAL-2756)', async () => {
  vi.mocked(api.readFile).mockResolvedValue({ source: 'workspace', content: 'one\ntwo\nthree', binary: false, size: 13, preview: 'text', preview_too_large: false, ...served })
  const client = testQueryClient()
  const page = (workspace: string | undefined) => (
    <QueryClientProvider client={client}><FilesPage workspace={workspace} sessionId="late-workspace" active /></QueryClientProvider>
  )
  const { rerender } = render(page(undefined))
  act(() => requestOpenFile({ sessionId: 'late-workspace', path: 'b.txt', line: 2 }))
  expect(screen.getByRole('status')).toHaveTextContent('This chat has no workspace.')

  rerender(page('/w'))
  const preview = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Preview' })
  expect(preview).toHaveValue('one\ntwo\nthree')
  expect(preview.value.slice(preview.selectionStart, preview.selectionEnd)).toBe('two')
  expect(screen.getByRole('link', { name: 'Download b.txt' })).toBeInTheDocument()

  preview.setSelectionRange(0, 0)
  rerender(page('/w'))
  expect(preview.selectionEnd).toBe(0)

  for (const workspace of ['/other', '/w']) {
    rerender(page(workspace))
    expect(await screen.findByRole('treeitem', { name: row('b.txt') })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Preview' })).toBeNull()
  }
})

describe('file tree writes show their result at once (TAL-1384)', () => {
  it('deletes an entry at once and restores it with the server refusal inline', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.deleteEntry).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    renderFiles()
    await menu('a.txt', 'Delete')
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    expect(names()).toEqual(['docs', 'b.txt'])
    refuse(new ApiError({ kind: 'http', status: 409, path: '/x', message: 'File is locked' }))
    await waitFor(() => expect(names()).toEqual(['docs', 'a.txt', 'b.txt']))
    expect(screen.getByRole('alert')).toHaveTextContent('File is locked')
  })

  it('renames at once, closing the dialog on submit', async () => {
    vi.mocked(api.renameEntry).mockReturnValue(held())
    renderFiles()
    await menu('b.txt', 'Rename')
    const input = screen.getByRole('textbox', { name: 'New name:' })
    await userEvent.clear(input)
    await userEvent.type(input, 'aa.txt{Enter}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.renameEntry).toHaveBeenCalledWith('s1', 'b.txt', 'aa.txt')
    expect(names()).toEqual(['docs', 'a.txt', 'aa.txt'])
  })

  it('makes an action on a renamed row wait for its rename instead of racing it', async () => {
    vi.mocked(api.renameEntry).mockReturnValue(held())
    renderFiles()
    await menu('b.txt', 'Rename')
    const input = screen.getByRole('textbox', { name: 'New name:' })
    await userEvent.clear(input)
    await userEvent.type(input, 'aa.txt{Enter}')
    expect(names()).toEqual(['docs', 'a.txt', 'aa.txt'])
    await menu('aa.txt', 'Delete')
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(api.deleteEntry).not.toHaveBeenCalled()
    expect(names()).toEqual(['docs', 'a.txt', 'aa.txt'])
  })

  it('reads a preview opened on a renamed row only after the rename and the listing have answered (TAL-1935)', async () => {
    let finish!: (value: Awaited<ReturnType<typeof api.renameEntry>>) => void
    vi.mocked(api.renameEntry).mockReturnValue(new Promise((resolve) => { finish = resolve }))
    renderFiles()
    await menu('b.txt', 'Rename')
    const input = screen.getByRole('textbox', { name: 'New name:' })
    await userEvent.clear(input)
    await userEvent.type(input, 'aa.txt{Enter}')
    await userEvent.click(screen.getByRole('treeitem', { name: row('aa.txt') }))
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument()
    expect(api.readFile).not.toHaveBeenCalled()
    vi.mocked(api.listDir).mockResolvedValue({ source: 'workspace' as const, entries: [tree.entries[0]!, tree.entries[1]!, { name: 'aa.txt', path: 'aa.txt', is_dir: false, size: 3, workspace_sort_rank: 2 }] })
    finish(contractOutput('files.rename', { ok: true, old_path: 'b.txt', new_path: 'aa.txt' }))
    await waitFor(() => expect(api.readFile).toHaveBeenCalledWith('s1', 'aa.txt'))
    expect(await screen.findByRole('textbox', { name: 'Preview' })).toBeInTheDocument()
  })

  it('shows a new file at once', async () => {
    vi.mocked(api.createFile).mockReturnValue(held())
    renderFiles()
    await screen.findByRole('treeitem', { name: row('a.txt') })
    await userEvent.click(screen.getByRole('button', { name: 'New File' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'New file name (e.g. notes.md):' }), 'notes.md{Enter}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.createFile).toHaveBeenCalledWith('s1', 'notes.md')
    expect(names()).toEqual(['docs', 'a.txt', 'b.txt', 'notes.md'])
  })

  it('moves an entry dropped on a folder into that folder at once', async () => {
    vi.mocked(api.moveEntry).mockReturnValue(held())
    renderFiles()
    const folder = (await screen.findByRole('treeitem', { name: row('docs') })).parentElement!
    const dataTransfer = { types: ['application/x-talaria-workspace-path'], getData: () => 'a.txt', dropEffect: 'move' }
    fireEvent.dragOver(folder, { dataTransfer })
    fireEvent.drop(folder, { dataTransfer })
    await waitFor(() => expect(names()).toEqual(['docs', 'b.txt']))
    expect(api.moveEntry).toHaveBeenCalledWith('s1', 'a.txt', 'docs')
  })
})

describe('file tree writes roll back only themselves on refusal (TAL-1384)', () => {
  const refusal = (message: string) => new ApiError({ kind: 'http', status: 409, path: '/x', message })

  it('restores a refused rename with the error inline', async () => {
    vi.mocked(api.renameEntry).mockRejectedValue(refusal('Name is taken'))
    renderFiles()
    await menu('b.txt', 'Rename')
    const input = screen.getByRole('textbox', { name: 'New name:' })
    await userEvent.clear(input)
    await userEvent.type(input, 'aa.txt{Enter}')
    await waitFor(() => expect(names()).toEqual(['docs', 'a.txt', 'b.txt']))
    expect(screen.getByRole('alert')).toHaveTextContent('Name is taken')
  })

  it('drops a refused new file with the error inline', async () => {
    vi.mocked(api.createFile).mockRejectedValue(refusal('File already exists'))
    renderFiles()
    await screen.findByRole('treeitem', { name: row('a.txt') })
    await userEvent.click(screen.getByRole('button', { name: 'New File' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'New file name (e.g. notes.md):' }), 'notes.md{Enter}')
    await waitFor(() => expect(names()).toEqual(['docs', 'a.txt', 'b.txt']))
    expect(screen.getByRole('alert')).toHaveTextContent('File already exists')
  })

  it('returns from a preview opened on a new file the server refuses, with the error inline (TAL-1935)', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.createFile).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    renderFiles()
    await screen.findByRole('treeitem', { name: row('a.txt') })
    await userEvent.click(screen.getByRole('button', { name: 'New File' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'New file name (e.g. notes.md):' }), 'notes.md{Enter}')
    await userEvent.click(screen.getByRole('treeitem', { name: row('notes.md') }))
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument()
    refuse(refusal('Name is not allowed'))
    await waitFor(() => expect(names()).toEqual(['docs', 'a.txt', 'b.txt']))
    expect(screen.getByRole('alert')).toHaveTextContent('Name is not allowed')
    expect(api.readFile).not.toHaveBeenCalled()
  })

  it('puts a refused move back with the error inline', async () => {
    vi.mocked(api.moveEntry).mockRejectedValue(refusal('Target is read-only'))
    renderFiles()
    const folder = (await screen.findByRole('treeitem', { name: row('docs') })).parentElement!
    const dataTransfer = { types: ['application/x-talaria-workspace-path'], getData: () => 'a.txt', dropEffect: 'move' }
    fireEvent.dragOver(folder, { dataTransfer })
    fireEvent.drop(folder, { dataTransfer })
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Target is read-only'))
    expect(names()).toEqual(['docs', 'a.txt', 'b.txt'])
  })
})

describe('the open file', () => {
  it('names its download link for the file it downloads', async () => {
    renderFiles()
    await userEvent.click(await screen.findByRole('treeitem', { name: row('a.txt') }))
    expect(await screen.findByRole('link', { name: 'Download a.txt' })).toHaveAttribute('href', expect.stringMatching(/\/api\/file\/raw\?session_id=s1&path=a\.txt$/))
    expect(api.rawFileUrl).toHaveBeenCalledWith('s1', 'a.txt', undefined)
  })

  it.each([{ allowed: true }, { allowed: false }])('uses the server download permission for an oversized preview ($allowed)', async ({ allowed }) => {
    const message = 'File is too large to preview (400,000-byte limit).'
    vi.mocked(api.readFile).mockRejectedValue(new ApiError({ kind: 'http', status: 413, path: '/api/file', message,
      body: { error: message, condition: 'file_too_large', max_bytes: 400_000, ...(allowed ? { download_allowed: true } : {}) },
    }))
    renderFiles()
    await userEvent.click(await screen.findByRole('treeitem', { name: row('a.txt') }))
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(!!screen.queryByRole('link', { name: 'Download a.txt' })).toBe(allowed)
  })

  it('exports a Markdown report in an available format and links the written file (TAL-3242)', async () => {
    const revision = 'a'.repeat(64)
    vi.mocked(api.listDir).mockResolvedValue({ ...tree, entries: [{ name: 'report.md', path: 'report.md', size: 10, workspace_sort_rank: 2 }] })
    vi.mocked(api.readFile).mockImplementation((_sid, path) => Promise.resolve(contractOutput('files.read', { source: 'workspace', content: '# Findings', size: 10, preview: path === 'report.md' ? 'markdown' : 'text', preview_too_large: false, download_allowed: true, open_allowed: true, revision,
      export: { supported: true, formats: [{ format: 'md', available: true, reason: null }, { format: 'docx', available: false, reason: 'documents_env_missing' }, { format: 'pdf', available: false, reason: 'libreoffice_missing' }] } })))
    vi.mocked(api.exportReport).mockResolvedValue(contractOutput('files.exportReport', { ok: true, folder: 'report-export', files: [{ format: 'md', path: 'report-export/report.md', name: 'report.md' }] }))

    renderFiles()
    await userEvent.click(await screen.findByRole('treeitem', { name: row('report.md') }))
    await userEvent.click(await screen.findByRole('button', { name: 'Export report' }))
    expect(await screen.findByRole('menuitem', { name: /Word \(\.docx\)/ })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('menuitem', { name: /Word/ })).toHaveTextContent("Needs the Agent's documents environment")
    expect(screen.getByRole('menuitem', { name: /PDF/ })).toHaveTextContent('Needs LibreOffice')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Markdown (.md)' }))

    expect(api.exportReport).toHaveBeenCalledWith('s1', 'report.md', ['md'], revision)
    expect(await screen.findByRole('status')).toHaveTextContent('Exported to report-export')
    await userEvent.click(screen.getByRole('button', { name: 'report.md' }))
    await waitFor(() => expect(api.readFile).toHaveBeenCalledWith('s1', 'report-export/report.md'))
  })
})

describe('server-owned file access (TAL-2652)', () => {
  const refusal = (status: 403 | 404, access_error: 'forbidden' | 'not_found') => new ApiError({ kind: 'http', status, path: '/api/file', message: 'refused',
    body: { error: 'refused', access_error, download_allowed: false, open_allowed: false } })
  const image = contractOutput('files.read', { source: 'workspace', size: 10, mime: 'image/png', preview: 'image', preview_too_large: false, download_allowed: true, open_allowed: true })
  const pictures = { ...tree, entries: [{ name: 'a.png', path: 'a.png', size: 10, workspace_sort_rank: 2 }, { name: 'b.png', path: 'b.png', size: 10, workspace_sort_rank: 2 }] }
  const verdict = (access_error: 'forbidden' | 'not_found' | null) => contractOutput('files.access', { access_error, download_allowed: access_error === null, open_allowed: access_error === null })
  async function openImage(name: string) {
    await userEvent.click(await screen.findByRole('treeitem', { name: row(name) }))
    return screen.findByRole('img', { name })
  }
  beforeEach(() => {
    vi.mocked(api.listDir).mockResolvedValue(pictures)
    vi.mocked(api.readFile).mockResolvedValue(image)
  })

  it.each([
    { status: 403 as const, kind: 'forbidden' as const, says: "Talaria can't read a.png" },
    { status: 404 as const, kind: 'not_found' as const, says: 'a.png was moved or deleted' },
  ])('offers no download of a file the read refuses with $status, and says how to recover', async ({ status, kind, says }) => {
    vi.mocked(api.readFile).mockRejectedValue(refusal(status, kind))
    renderFiles()
    await userEvent.click(await screen.findByRole('treeitem', { name: row('a.png') }))
    expect(await screen.findByRole('alert')).toHaveTextContent(says)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Download a.png' })).not.toBeInTheDocument()
  })

  it('offers no download while a failed read has no server verdict, only Retry', async () => {
    vi.mocked(api.readFile).mockRejectedValueOnce(new ApiError({ kind: 'network', path: '/api/file', message: 'Failed to fetch' }))
    renderFiles()
    await userEvent.click(await screen.findByRole('treeitem', { name: row('a.png') }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch')
    expect(screen.queryByRole('link', { name: 'Download a.png' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('img', { name: 'a.png' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Download a.png' })).toBeVisible()
  })

  it('drops the last read\'s preview and download when a reread finds the file gone', async () => {
    const qc = renderFiles()
    expect(await openImage('a.png')).toBeVisible()
    vi.mocked(api.readFile).mockRejectedValue(refusal(404, 'not_found'))
    await act(() => qc.refetchQueries())
    expect(await screen.findByRole('alert')).toHaveTextContent('a.png was moved or deleted')
    expect(screen.queryByRole('img', { name: 'a.png' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Download a.png' })).not.toBeInTheDocument()
  })

  it('asks the server why an image failed to load and drops the actions it refuses', async () => {
    vi.mocked(api.fileAccess).mockResolvedValue(verdict('not_found'))
    renderFiles()
    const img = await openImage('a.png')
    expect(screen.getByRole('link', { name: 'Download a.png' })).toBeVisible()
    fireEvent.error(img)
    expect(await screen.findByRole('alert')).toHaveTextContent('a.png was moved or deleted')
    expect(api.fileAccess).toHaveBeenCalledWith('api/file/raw?session_id=s1&path=a.png', expect.any(AbortSignal))
    expect(screen.queryByRole('img', { name: 'a.png' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Download a.png' })).not.toBeInTheDocument()
  })

  it('keeps the server-approved download when only the browser cannot decode the file, until a reread refuses it', async () => {
    vi.mocked(api.fileAccess).mockResolvedValue(verdict(null))
    const qc = renderFiles()
    fireEvent.error(await openImage('a.png'))
    expect(await screen.findByText("This browser can't show a.png.")).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: 'Download a.png' }).length).toBeGreaterThan(0)

    vi.mocked(api.readFile).mockRejectedValue(refusal(403, 'forbidden'))
    await act(() => qc.refetchQueries())
    expect(await screen.findByRole('alert')).toHaveTextContent("Talaria can't read a.png")
    expect(screen.queryByText("This browser can't show a.png.")).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Download a.png' })).not.toBeInTheDocument()
  })

  it('applies a late verdict only to the file that failed, and Retry loads the file again', async () => {
    let answer!: (value: ReturnType<typeof verdict>) => void
    vi.mocked(api.fileAccess).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    renderFiles()
    fireEvent.error(await openImage('a.png'))
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(await openImage('b.png')).toBeVisible()
    await act(async () => { answer(verdict('forbidden')); await Promise.resolve() })
    expect(screen.getByRole('img', { name: 'b.png' })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    vi.mocked(api.fileAccess).mockResolvedValue(verdict('forbidden'))
    fireEvent.error(screen.getByRole('img', { name: 'b.png' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('img', { name: 'b.png' })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('drops a pending verdict when the session or workspace is replaced', async () => {
    vi.mocked(api.fileAccess).mockImplementation(held)
    const qc = testQueryClient()
    const page = (workspace: string, sessionId: string) => <QueryClientProvider client={qc}><FilesPage workspace={workspace} sessionId={sessionId} active /></QueryClientProvider>
    const { rerender } = render(page('/w', 's1'))
    fireEvent.error(await openImage('a.png'))
    await waitFor(() => expect(api.fileAccess).toHaveBeenCalledTimes(1))
    const signal = vi.mocked(api.fileAccess).mock.calls[0]?.[1]

    // Another session in the same workspace names the same path through its own URL: its image loads.
    rerender(page('/w', 's2'))
    expect(await screen.findByRole('img', { name: 'a.png' })).toHaveAttribute('src', expect.stringContaining('session_id=s2'))
    rerender(page('/other', 's2'))
    expect(await screen.findByRole('treeitem', { name: row('a.png') })).toBeVisible()
    expect(screen.queryByRole('img', { name: 'a.png' })).not.toBeInTheDocument()
    await waitFor(() => expect(signal?.aborted).toBe(true))
  })
})

describe('file save keeps the user\'s edits (TAL-1384)', () => {
  async function openFile(name: string) {
    await userEvent.click(await screen.findByRole('treeitem', { name: row(name) }))
    return screen.findByRole('textbox', { name: 'Preview' })
  }

  it('keeps edits typed while the save is held, showing the saved text meanwhile', async () => {
    let answer!: (value: Saved) => void
    vi.mocked(api.saveFile).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    renderFiles()
    const editor = await openFile('a.txt')
    await waitFor(() => expect(editor).toHaveValue('Original A'))
    await userEvent.clear(editor)
    await userEvent.type(editor, 'Submitted A')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(api.saveFile).toHaveBeenCalledWith('s1', 'a.txt', 'Submitted A', { base_revision: undefined })
    await userEvent.type(editor, ' and newer')
    vi.mocked(api.readFile).mockResolvedValue(text('Submitted A'))
    await act(async () => { answer(saved()); await Promise.resolve() })
    await waitFor(() => expect(toast).toHaveBeenCalledWith('File saved'))
    expect(editor).toHaveValue('Submitted A and newer')
  })

  it('uses the confirmed revision for a draft started after cancelling during a save', async () => {
    const base = 'a'.repeat(64)
    const committed = 'b'.repeat(64)
    const original = { source: 'workspace' as const, content: 'Original A', size: 10, preview: 'text' as const, preview_too_large: false, revision: base, ...served }
    let saved = original
    vi.mocked(api.readFile).mockImplementation(() => Promise.resolve(saved))
    let finish!: (response: Saved) => void
    vi.mocked(api.saveFile)
      .mockReturnValueOnce(new Promise<Saved>((resolve) => { finish = resolve }))
      .mockImplementationOnce((_session, path, text, options) => {
        if (options?.base_revision !== saved.revision) return Promise.reject(new ApiError({ kind: 'http', status: 409, path, message: 'Changed on disk' }))
        saved = { ...saved, content: text, size: text.length, revision: 'c'.repeat(64) }
        return Promise.resolve({ ok: true, path, size: saved.size, revision: saved.revision })
      })
    try {
      renderFiles()
      const editor = await openFile('a.txt')
      await waitFor(() => expect(editor).toHaveValue(original.content))
      await userEvent.type(editor, ' submitted')
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(editor).toHaveValue('Original A submitted')
      await userEvent.type(editor, ' revised')

      saved = { ...original, content: 'Original A submitted', size: 20, revision: committed }
      await act(async () => { finish({ ok: true, path: 'a.txt', size: saved.size, revision: committed }); await Promise.resolve() })
      expect(editor).toHaveValue('Original A submitted revised')
      const save = screen.getByRole('button', { name: 'Save' })
      await waitFor(() => expect(save).toBeEnabled())
      await userEvent.click(save)
      expect(api.saveFile).toHaveBeenNthCalledWith(2, 's1', 'a.txt', 'Original A submitted revised', { base_revision: committed })
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(2))
      expect(toast).toHaveBeenLastCalledWith('File saved')
    } finally {
      await act(async () => { finish({ ok: true, path: 'a.txt', size: saved.size, revision: saved.revision }); await Promise.resolve() })
    }
  })

  it('keeps the draft and shows the error when the save is refused', async () => {
    vi.mocked(api.saveFile).mockRejectedValue(new ApiError({ kind: 'http', status: 413, path: '/x', message: 'File too large' }))
    renderFiles()
    const editor = await openFile('a.txt')
    await waitFor(() => expect(editor).toHaveValue('Original A'))
    await userEvent.type(editor, ' edited')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('File too large', 4000, 'error'))
    expect(editor).toHaveValue('Original A edited')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('rereads the saved file, not the one open when the save answers', async () => {
    let answer!: (value: Saved) => void
    vi.mocked(api.saveFile).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    renderFiles()
    const first = await openFile('a.txt')
    await waitFor(() => expect(first).toHaveValue('Original A'))
    await userEvent.type(first, '!')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    const second = await openFile('b.txt')
    await waitFor(() => expect(second).toHaveValue('Original B'))
    const reads = (path: string) => vi.mocked(api.readFile).mock.calls.filter(([, p]) => p === path).length
    const [readsA, readsB] = [reads('a.txt'), reads('b.txt')]
    await act(async () => { answer(saved()); await Promise.resolve() })
    await waitFor(() => expect(reads('a.txt')).toBeGreaterThan(readsA))
    expect(reads('b.txt')).toBe(readsB)
  })

  it('never clears another file\'s draft when an earlier save finishes', async () => {
    let answer!: (value: Saved) => void
    vi.mocked(api.saveFile).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    renderFiles()
    const first = await openFile('a.txt')
    await waitFor(() => expect(first).toHaveValue('Original A'))
    await userEvent.type(first, '!')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    const second = await openFile('b.txt')
    await waitFor(() => expect(second).toHaveValue('Original B'))
    await userEvent.clear(second)
    await userEvent.type(second, 'New unsaved B')
    await act(async () => { answer(saved()); await Promise.resolve() })
    await waitFor(() => expect(toast).toHaveBeenCalledWith('File saved'))
    expect(second).toHaveValue('New unsaved B')
  })
})

describe('managed source in the existing Files editor (TAL-1367)', () => {
  async function selectManaged() {
    await userEvent.click(screen.getByRole('combobox', { name: 'File source' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Session buffers' }))
  }
  function managedMocks() {
    vi.mocked(api.listDir).mockImplementation((_sid, _path, _hidden, source) => Promise.resolve(source === 'managed' ? { source: 'managed' as const, entries: [{ name: 'draft.txt', path: 'buffer-one', size: 8 }], write_semantics: 'unconditional' } : tree))
    vi.mocked(api.readFile).mockResolvedValue({ source: 'managed' as const, content: 'original', name: 'draft.txt', size: 8, preview: 'text', preview_too_large: false, read_only: false, write_semantics: 'unconditional', download_allowed: false, open_allowed: false })
  }
  it.each([409, 503])('retains the draft after a refused or unknown save (%s) and reconciles without replay', async (status) => {
    managedMocks()
    vi.mocked(api.saveFile).mockRejectedValue(new ApiError({ kind: 'http', status, path: '/x', message: 'Save could not be confirmed' }))
    renderFiles()
    await selectManaged()
    await userEvent.click(await screen.findByRole('treeitem', { name: row('draft.txt') }))
    const editor = await screen.findByRole('textbox', { name: 'Preview' })
    await userEvent.type(editor, ' unsaved')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Save could not be confirmed', 4000, 'error'))
    expect(editor).toHaveValue('original unsaved')
    expect(api.saveFile).toHaveBeenCalledTimes(1)
    if (status === 503) await waitFor(() => expect(vi.mocked(api.readFile).mock.calls.length).toBeGreaterThan(1))
  })
  it('keeps a new selection and its draft when an older read or save completes', async () => {
    managedMocks()
    let finish!: (value: Awaited<ReturnType<typeof api.readFile>>) => void
    vi.mocked(api.listDir).mockResolvedValue({ source: 'workspace' as const, entries: [{ name: 'a.txt', path: 'one' }, { name: 'b.txt', path: 'two' }] })
    vi.mocked(api.readFile).mockImplementation((_sid, path) => path === 'one' ? new Promise((resolve) => { finish = resolve }) : Promise.resolve({ source: 'workspace' as const, content: 'second', size: 6, preview: 'text', preview_too_large: false, ...served, read_only: false }))
    renderFiles()
    await selectManaged()
    await userEvent.click(await screen.findByRole('treeitem', { name: row('a.txt') }))
    await waitFor(() => expect(finish).toBeTypeOf('function'))
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    await userEvent.click(await screen.findByRole('treeitem', { name: row('b.txt') }))
    const editor = await screen.findByRole('textbox', { name: 'Preview' })
    await userEvent.type(editor, ' draft')
    await act(async () => { finish({ source: 'workspace' as const, content: 'late first', size: 10, preview: 'text', preview_too_large: false, ...served, read_only: false }); await Promise.resolve() })
    expect(editor).toHaveValue('second draft')
  })
})

describe('file tree keeps the server order (TAL-1303)', () => {
  const dir = (name: string) => ({ name, path: name, type: 'dir', workspace_sort_rank: 1 })
  const file = (name: string) => ({ name, path: name, type: 'file', workspace_sort_rank: 2, size: 3 })

  it('keeps symlinks, directories, files and mixed-case names exactly as sent', async () => {
    const link = { name: 'Zlink', path: 'Zlink', type: 'symlink', target: 'docs', is_dir: true, workspace_sort_rank: 0, target_outside_workspace: false }
    const order = [link, dir('beta'), dir('Alpha'), file('b.TXT'), file('A.txt'), file('.hidden')]
    vi.mocked(api.listDir).mockResolvedValue({ source: 'workspace' as const, entries: order })
    renderFiles()
    await screen.findByRole('treeitem', { name: row('beta') })
    expect(names()).toEqual(['Zlink', 'beta', 'Alpha', 'b.TXT', 'A.txt', '.hidden'])
  })

  it('still opens a server directory, previews a file and asks for hidden files', async () => {
    vi.mocked(api.listDir).mockImplementation((_sid, path) => Promise.resolve(contractOutput('files.list', { source: 'workspace', entries: path === 'z-folder' ? [{ ...file('inner.txt'), path: 'z-folder/inner.txt' }] : [dir('z-folder'), file('a.txt')] })))
    renderFiles()
    await userEvent.click(await screen.findByRole('treeitem', { name: row('z-folder') }))
    await screen.findByRole('treeitem', { name: row('inner.txt') })
    expect(api.listDir).toHaveBeenLastCalledWith('s1', 'z-folder', false)
    await userEvent.click(screen.getByRole('button', { name: 'Up one level' }))
    await userEvent.click(await screen.findByRole('treeitem', { name: row('a.txt') }))
    expect(await screen.findByRole('textbox', { name: 'Preview' })).toHaveValue('Original A')
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    await userEvent.click(screen.getByRole('button', { name: 'Show hidden files' }))
    await waitFor(() => expect(api.listDir).toHaveBeenLastCalledWith('s1', '.', true))
  })
})

describe('unsaved edits survive workspace and file navigation (TAL-1576)', () => {
  interface Props { workspace?: string | null; sessionId?: string; restored?: { seq: number; paths: string[]; workspace: string } | null }
  function renderAt(initial: Props = {}) {
    const qc = testQueryClient()
    const page = (props: Props) => <QueryClientProvider client={qc}><FilesPage workspace="/a" sessionId="s1" active {...props} /></QueryClientProvider>
    const view = render(page(initial))
    return (props: Props) => view.rerender(page({ ...initial, ...props }))
  }
  async function openFile(name: string) {
    await userEvent.click(await screen.findByRole('treeitem', { name: row(name) }))
    return screen.findByRole('textbox', { name: 'Preview' })
  }
  const back = () => userEvent.click(screen.getByRole('button', { name: 'Back' }))
  beforeEach(() => {
    vi.mocked(api.readFile).mockImplementation((_sid, path) => new Promise((resolve) => {
      queueMicrotask(() => resolve(text(`Original ${path}`, 10)))
    }))
  })

  it('keeps the exact unsaved text after switching to another workspace and back', async () => {
    const rerender = renderAt()
    const editor = await openFile('a.txt')
    await waitFor(() => expect(editor).toHaveValue('Original a.txt'))
    await userEvent.clear(editor)
    await userEvent.type(editor, 'Unsaved A')
    rerender({ workspace: '/b' })
    await screen.findByRole('treeitem', { name: row('a.txt') })
    rerender({ workspace: '/a' })
    expect(await openFile('a.txt')).toHaveValue('Unsaved A')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    expect(api.saveFile).not.toHaveBeenCalled()
  })

  it('keeps the draft through Back, opening another file and returning', async () => {
    renderAt()
    const editor = await openFile('a.txt')
    await waitFor(() => expect(editor).toHaveValue('Original a.txt'))
    await userEvent.type(editor, ' edited')
    await back()
    const other = await openFile('b.txt')
    await waitFor(() => expect(other).toHaveValue('Original b.txt'))
    await back()
    expect(await openFile('a.txt')).toHaveValue('Original a.txt edited')
    expect(api.saveFile).not.toHaveBeenCalled()
  })

  it('never shows or saves the draft for the same name in another workspace, session or source', async () => {
    vi.mocked(api.listDir).mockImplementation((_sid, _path, _hidden, source) => Promise.resolve(source === 'managed' ? { source: 'managed' as const, entries: [{ name: 'a.txt', path: 'a.txt', size: 3 }] } : tree))
    vi.mocked(api.saveFile).mockResolvedValue(saved())
    const rerender = renderAt()
    const editor = await openFile('a.txt')
    await waitFor(() => expect(editor).toHaveValue('Original a.txt'))
    await userEvent.type(editor, ' only in A')
    await userEvent.click(screen.getByRole('combobox', { name: 'File source' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Session buffers' }))
    const managed = await openFile('a.txt')
    await waitFor(() => expect(managed).toHaveValue('Original a.txt'))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await userEvent.click(screen.getByRole('combobox', { name: 'File source' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Workspace' }))
    rerender({ workspace: '/b' })
    const inB = await openFile('a.txt')
    await waitFor(() => expect(inB).toHaveValue('Original a.txt'))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await userEvent.type(inB, ' in B')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.saveFile).toHaveBeenCalledWith('s1', 'a.txt', 'Original a.txt in B', { base_revision: undefined }))
    rerender({ workspace: '/a', sessionId: 's2' })
    const otherSession = await openFile('a.txt')
    await waitFor(() => expect(otherSession).toHaveValue('Original a.txt'))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    rerender({ workspace: '/a', sessionId: 's1' })
    await back()
    expect(await openFile('a.txt')).toHaveValue('Original a.txt only in A')
    expect(api.saveFile).toHaveBeenCalledTimes(1)
  })

  it('clears only the saved text: newer edits and a refused save keep the draft across navigation', async () => {
    let answer!: (value: Saved) => void
    vi.mocked(api.saveFile).mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const rerender = renderAt()
    const editor = await openFile('a.txt')
    await waitFor(() => expect(editor).toHaveValue('Original a.txt'))
    await userEvent.type(editor, ' saved')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await userEvent.type(editor, ' newer')
    rerender({ workspace: '/b' })
    await screen.findByRole('treeitem', { name: row('a.txt') })
    await act(async () => { answer(saved()); await Promise.resolve() })
    await waitFor(() => expect(toast).toHaveBeenCalledWith('File saved'))
    rerender({ workspace: '/a' })
    const again = await openFile('a.txt')
    expect(again).toHaveValue('Original a.txt saved newer')
    vi.mocked(api.saveFile).mockRejectedValueOnce(new ApiError({ kind: 'http', status: 409, path: '/x', message: 'Changed on disk' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Changed on disk', 4000, 'error'))
    await back()
    expect(await openFile('a.txt')).toHaveValue('Original a.txt saved newer')
  })

  it('Cancel discards only that file\'s draft', async () => {
    renderAt()
    const a = await openFile('a.txt')
    await waitFor(() => expect(a).toHaveValue('Original a.txt'))
    await userEvent.type(a, ' keep')
    await back()
    const b = await openFile('b.txt')
    await waitFor(() => expect(b).toHaveValue('Original b.txt'))
    await userEvent.type(b, ' drop')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(b).toHaveValue('Original b.txt')
    await back()
    expect(await openFile('a.txt')).toHaveValue('Original a.txt keep')
    await back()
    expect(await openFile('b.txt')).toHaveValue('Original b.txt')
  })

  it('a checkpoint restore drops the drafts of rewritten files in its workspace, even when not open', async () => {
    vi.mocked(api.saveFile).mockResolvedValue(saved())
    const rerender = renderAt()
    const a = await openFile('a.txt')
    await waitFor(() => expect(a).toHaveValue('Original a.txt'))
    await userEvent.type(a, ' pre-restore')
    await back()
    const b = await openFile('b.txt')
    await waitFor(() => expect(b).toHaveValue('Original b.txt'))
    await userEvent.type(b, ' kept')
    await back()
    rerender({ restored: { seq: 1, paths: ['a.txt'], workspace: '/a' } })
    expect(await openFile('a.txt')).toHaveValue('Original a.txt')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await back()
    expect(await openFile('b.txt')).toHaveValue('Original b.txt kept')
  })

  it('a restore that answers after a workspace switch clears the restored workspace\'s drafts, not the shown one\'s', async () => {
    const rerender = renderAt()
    const inA = await openFile('a.txt')
    await waitFor(() => expect(inA).toHaveValue('Original a.txt'))
    await userEvent.type(inA, ' pre-restore')
    rerender({ workspace: '/b' })
    const inB = await openFile('a.txt')
    await waitFor(() => expect(inB).toHaveValue('Original a.txt'))
    await userEvent.type(inB, ' unrelated B edit')
    rerender({ workspace: '/b', restored: { seq: 1, paths: ['a.txt'], workspace: '/a' } })
    expect(screen.getByRole('textbox', { name: 'Preview' })).toHaveValue('Original a.txt unrelated B edit')
    rerender({ workspace: '/a', restored: { seq: 1, paths: ['a.txt'], workspace: '/a' } })
    expect(await openFile('a.txt')).toHaveValue('Original a.txt')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('a renamed or moved file takes its draft to the new path; a deleted file drops it', async () => {
    vi.mocked(api.renameEntry).mockResolvedValue(contractOutput('files.rename', { ok: true, old_path: 'b.txt', new_path: 'c.txt' }))
    vi.mocked(api.deleteEntry).mockResolvedValue(contractOutput('files.delete', { ok: true, path: 'c.txt' }))
    vi.mocked(api.moveEntry).mockResolvedValue(contractOutput('files.move', { ok: true, old_path: 'a.txt', new_path: 'docs/a.txt' }))
    vi.mocked(api.listDir).mockImplementation((_sid, path) => Promise.resolve(path === 'docs'
      ? { source: 'workspace' as const, entries: [{ name: 'a.txt', path: 'docs/a.txt', size: 3 }] }
      : { source: 'workspace' as const, entries: [...tree.entries, { name: 'c.txt', path: 'c.txt', size: 3 }] }))
    renderAt()
    for (const name of ['a.txt', 'b.txt']) {
      const editor = await openFile(name)
      await waitFor(() => expect(editor).toHaveValue(`Original ${name}`))
      await userEvent.type(editor, ' draft')
      await back()
    }
    await menu('b.txt', 'Rename')
    const input = screen.getByRole('textbox', { name: 'New name:' })
    await userEvent.clear(input)
    await userEvent.type(input, 'c.txt{Enter}')
    await waitFor(() => expect(api.renameEntry).toHaveBeenCalled())
    expect(await openFile('c.txt')).toHaveValue('Original b.txt draft')
    await back()
    expect(await openFile('b.txt')).toHaveValue('Original b.txt')
    await back()
    const folder = (await screen.findByRole('treeitem', { name: row('docs') })).parentElement!
    const dataTransfer = { types: ['application/x-talaria-workspace-path'], getData: () => 'a.txt', dropEffect: 'move' }
    fireEvent.dragOver(folder, { dataTransfer })
    fireEvent.drop(folder, { dataTransfer })
    await waitFor(() => expect(api.moveEntry).toHaveBeenCalledWith('s1', 'a.txt', 'docs'))
    await userEvent.click(await screen.findByRole('treeitem', { name: row('docs') }))
    await waitFor(async () => expect(await openFile('a.txt')).toHaveValue('Original a.txt draft'))
    await back()
    await userEvent.click(screen.getByRole('button', { name: 'Up one level' }))
    await menu('c.txt', 'Delete')
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deleteEntry).toHaveBeenCalledWith('s1', 'c.txt', false))
    expect(await openFile('c.txt')).toHaveValue('Original c.txt')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })
})

describe('file tree keyboard navigation and row names (TAL-1606)', () => {
  const focused = () => document.activeElement?.getAttribute('aria-label')
  const tabStops = () => screen.getAllByRole('treeitem').filter((item) => item.tabIndex === 0).map((item) => item.getAttribute('aria-label'))
  async function focusRow(name: string) {
    const item = await screen.findByRole('treeitem', { name: row(name) })
    act(() => item.focus())
    return item
  }

  it('names each row by file name first, then its kind and visible size', async () => {
    renderFiles()
    expect(await screen.findByRole('treeitem', { name: 'a.txt, file, 3 B' })).toHaveTextContent('3 B')
    expect(screen.getByRole('treeitem', { name: 'docs, folder' })).toBeInTheDocument()
  })

  it('moves focus among rows with ArrowUp, ArrowDown, Home and End, keeping one tab stop', async () => {
    renderFiles()
    await focusRow('docs')
    await userEvent.keyboard('{ArrowDown}')
    expect(focused()).toBe('a.txt, file, 3 B')
    await userEvent.keyboard('{ArrowDown}{ArrowDown}')
    expect(focused()).toBe('b.txt, file, 3 B')
    await userEvent.keyboard('{ArrowUp}')
    expect(focused()).toBe('a.txt, file, 3 B')
    expect(tabStops()).toEqual(['a.txt, file, 3 B'])
    await userEvent.keyboard('{End}')
    expect(focused()).toBe('b.txt, file, 3 B')
    await userEvent.keyboard('{Home}')
    expect(focused()).toBe('docs, folder')
  })

  it('keeps More actions reachable from the focused row only', async () => {
    renderFiles()
    const item = await focusRow('a.txt')
    await userEvent.tab()
    expect(document.activeElement).toBe(within(item.parentElement!).getByRole('button', { name: 'More actions' }))
    const others = screen.getAllByRole('button', { name: 'More actions' }).filter((button) => button !== document.activeElement)
    expect(others.map((button) => button.tabIndex)).toEqual([-1, -1])
    await userEvent.tab({ shift: true })
    expect(focused()).toBe('a.txt, file, 3 B')
  })

  it('opens a folder with Enter, focuses its first row, and returns focus to that folder on Up', async () => {
    vi.mocked(api.listDir).mockImplementation((_sid, path) => Promise.resolve(path === 'docs' ? { source: 'workspace' as const, entries: [{ name: 'inner.txt', path: 'docs/inner.txt', size: 2048 }] } : tree))
    renderFiles()
    await focusRow('docs')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(focused()).toBe('inner.txt, file, 2.0 KB'))
    await userEvent.click(screen.getByRole('button', { name: 'Up one level' }))
    await screen.findByRole('treeitem', { name: row('docs') })
    expect(tabStops()).toEqual(['docs, folder'])
  })

  it('keeps focus on a surviving row through a refresh and moves it to the neighbor when the row goes', async () => {
    const qc = renderFiles()
    await focusRow('b.txt')
    vi.mocked(api.listDir).mockResolvedValue({ source: 'workspace' as const, entries: [{ name: 'new.txt', path: 'new.txt', size: 1 }, ...tree.entries] })
    await act(() => qc.invalidateQueries())
    await waitFor(() => expect(names()).toEqual(['new.txt', 'docs', 'a.txt', 'b.txt']))
    expect(focused()).toBe('b.txt, file, 3 B')
    await userEvent.keyboard('{ArrowUp}')
    vi.mocked(api.listDir).mockResolvedValue({ source: 'workspace' as const, entries: tree.entries.filter((e) => e.name !== 'a.txt') })
    await act(() => qc.invalidateQueries())
    await waitFor(() => expect(names()).toEqual(['docs', 'b.txt']))
    expect(focused()).toBe('b.txt, file, 3 B')
    expect(tabStops()).toEqual(['b.txt, file, 3 B'])
  })

  it('hands focus to the row now at a removed row\'s index after an earlier refresh moved it', async () => {
    const qc = renderFiles()
    await focusRow('a.txt')
    const added = { name: 'new.txt', path: 'new.txt', size: 1 }
    vi.mocked(api.listDir).mockResolvedValue({ source: 'workspace' as const, entries: [added, ...tree.entries] })
    await act(() => qc.invalidateQueries())
    await waitFor(() => expect(names()).toEqual(['new.txt', 'docs', 'a.txt', 'b.txt']))
    vi.mocked(api.listDir).mockResolvedValue({ source: 'workspace' as const, entries: [added, ...tree.entries.filter((e) => e.name !== 'a.txt')] })
    await act(() => qc.invalidateQueries())
    await waitFor(() => expect(names()).toEqual(['new.txt', 'docs', 'b.txt']))
    expect(focused()).toBe('b.txt, file, 3 B')
  })

  it('never takes focus back from a control the user moved to', async () => {
    renderFiles()
    await focusRow('a.txt')
    vi.mocked(api.listDir).mockResolvedValue({ source: 'workspace' as const, entries: tree.entries.filter((e) => e.name !== 'a.txt') })
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    await userEvent.click(refresh)
    await waitFor(() => expect(names()).toEqual(['docs', 'b.txt']))
    expect(document.activeElement).toBe(refresh)
    expect(tabStops()).toEqual(['b.txt, file, 3 B'])
  })

  it('navigates managed session buffers the same way', async () => {
    vi.mocked(api.listDir).mockImplementation((_sid, _path, _hidden, source) => Promise.resolve(source === 'managed' ? { source: 'managed' as const, entries: [{ name: 'one.txt', path: 'buffer-one', size: 8 }, { name: 'two.txt', path: 'buffer-two', size: 9 }] } : tree))
    renderFiles()
    await userEvent.click(screen.getByRole('combobox', { name: 'File source' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Session buffers' }))
    await focusRow('one.txt')
    await userEvent.keyboard('{ArrowDown}')
    expect(focused()).toBe('two.txt, file, 9 B')
  })

  it('opens source=local previews read-only with line reveal, media download URL, and clean Back return even without a workspace (TAL-3093)', async () => {
    vi.mocked(api.readFile).mockResolvedValue(contractOutput('files.read', {
      source: 'local',
      read_only: true,
      path: '/home/.hermes/SOUL.md',
      name: 'SOUL.md',
      display_path: '~/.hermes/SOUL.md',
      content: 'line one\nline two\nline three',
      size: 28,
      preview: 'markdown',
      preview_too_large: false,
      ...served,
    }))
    const client = testQueryClient()
    render(<QueryClientProvider client={client}><FilesPage workspace={null} sessionId="no-ws" active /></QueryClientProvider>)
    expect(screen.getByRole('status')).toHaveTextContent('This chat has no workspace.')

    act(() => requestOpenFile({ sessionId: 'no-ws', path: '/home/.hermes/SOUL.md', line: 2, source: 'local' }))
    const preview = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Preview' })
    expect(api.readFile).toHaveBeenCalledWith('no-ws', '/home/.hermes/SOUL.md', 'local')
    expect(preview).toHaveValue('line one\nline two\nline three')
    expect(preview).toHaveAttribute('readonly')
    expect(preview.value.slice(preview.selectionStart, preview.selectionEnd)).toBe('line two')
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.getByText('Read-only')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Download SOUL.md' })).toHaveAttribute('href', expect.stringContaining('/api/media?path=%2Fhome%2F.hermes%2FSOUL.md&session_id=no-ws'))

    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('status')).toHaveTextContent('This chat has no workspace.')
  })

  it('opens source=local from managed source without altering the workspace tree and switches back for workspace links (TAL-3093)', async () => {
    vi.mocked(api.listDir).mockImplementation((_sid, _path, _hidden, source) => Promise.resolve(source === 'managed' ? { source: 'managed' as const, entries: [{ name: 'buf.txt', path: 'buf.txt', size: 4 }] } : tree))
    vi.mocked(api.readFile).mockImplementation((_sid, path, source) => Promise.resolve(
      source === 'local'
        ? contractOutput('files.read', { source: 'local', read_only: true, path, name: 'SOUL.md', display_path: '~/.hermes/SOUL.md', content: '# Soul', size: 6, preview: 'markdown', preview_too_large: false, ...served })
        : text('ws line 1\nws line 2'),
    ))
    renderFiles()
    await userEvent.click(screen.getByRole('combobox', { name: 'File source' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Session buffers' }))
    await screen.findByRole('treeitem', { name: row('buf.txt') })

    act(() => requestOpenFile({ sessionId: 's1', path: '/home/.hermes/SOUL.md', source: 'local' }))
    expect(await screen.findByRole('heading', { name: 'Soul' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()

    // Clicking a workspace file link clears the local preview, switches to workspace, and opens at its line.
    act(() => requestOpenFile({ sessionId: 's1', path: 'a.txt', line: 2 }))
    const preview = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Preview' })
    expect(preview).toHaveValue('ws line 1\nws line 2')
    expect(preview.value.slice(preview.selectionStart, preview.selectionEnd)).toBe('ws line 2')
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
  })
})
