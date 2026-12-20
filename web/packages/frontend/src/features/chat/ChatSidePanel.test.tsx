import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { BackgroundTask } from '@maudecode/talaria-web-contracts'
import type { Session } from '@maudecode/talaria-web-contracts'

vi.mock(import('../../api/endpoints'), () => ({
  fetchBackgroundTasks: vi.fn(),
  listDir: vi.fn(),
  fetchGitInfo: vi.fn(),
  readFile: vi.fn(),
  saveFile: vi.fn(),
  rawFileUrl: (sid: string, path: string) => `api/file/raw?session_id=${sid}&path=${path}`,
  mediaFileUrl: (sid: string, path: string) => `api/media?path=${encodeURIComponent(path)}&session_id=${encodeURIComponent(sid)}`,
  folderDownloadUrl: (sid: string, path: string) => `api/folder?session_id=${sid}&path=${path}`,
  fetchCheckpoints: vi.fn(),
  fetchCheckpointDiff: vi.fn(),
  restoreCheckpoint: vi.fn(),
  fetchSettings: vi.fn(),
}))
// The slice of the transcript hook the panel's children read.
const useTranscript = vi.hoisted(() => vi.fn<(sessionId: string | null) => { session: Session | null | undefined; query: { isError: boolean; isPending: boolean } }>())
vi.mock('./useTranscript', () => ({ useTranscript }))
vi.mock('../toast/toast', () => ({ showToast: vi.fn(), showRichToast: vi.fn() }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, params, className }: { children: ReactNode; params: { sessionId: string }; className?: string }) => <a href={`/session/${params.sessionId}`} className={className}>{children}</a>,
}))
import * as api from '../../api/endpoints'
import { showRichToast, showToast } from '../toast/toast'
import { ChatSidePanel } from './ChatSidePanel'
import { requestOpenFile } from '../workspace/openFileRequest'
import { peekOpenCheckpointsRequest, requestOpenCheckpoints } from '../workspace/openCheckpointsRequest'
import { setSidePanelOpen, useShellState } from '../../shell/useShellState'
import todosFixture from '../../../../../../contracts/fixtures/web-native-todos.json'
import { testQueryClient } from '../../test/fixtures'

const agent = (overrides: Partial<BackgroundTask>): BackgroundTask => ({
  task_id: 'd', kind: 'delegation', status: 'running', title: 'Fix CI', started_at: 1, updated_at: Date.now() / 1000, completed_at: null,
  result_available: false, child_sessions: [], exit_code: null, agents: null, pinned: true, dismissible: false, active: true, ...overrides,
})
const tasks = (list: BackgroundTask[], agent_available = true) => ({ session_id: 's1', agent_available, tasks: list, pinned_count: list.filter((t) => t.pinned).length, agents_working: list.some((t) => t.status === 'running' || t.status === 'attention') })

let qc: QueryClient
function Panel({ workspace = '/repo', sessionId = 's1', open = true, todoState }: { workspace?: string | null; sessionId?: string; open?: boolean; todoState?: Session['todo_state'] }) {
  return <QueryClientProvider client={qc}><ChatSidePanel key={sessionId} sessionId={sessionId} workspace={workspace} todoState={todoState} open={open} onToggle={() => undefined} onClose={() => undefined} /></QueryClientProvider>
}

beforeEach(() => {
  document.body.innerHTML = '<div id="rightpanelSlot"></div>'
  localStorage.clear()
  qc = testQueryClient()
  vi.mocked(api.fetchBackgroundTasks).mockReset().mockResolvedValue(tasks([]))
  vi.mocked(api.listDir).mockReset().mockResolvedValue({ source: 'workspace' as const, entries: [{ name: 'src', is_dir: true }, { name: 'README.md', size: 10 }] })
  vi.mocked(api.fetchGitInfo).mockReset().mockResolvedValue({ git: null })
  vi.mocked(api.fetchSettings).mockReset().mockResolvedValue({})
  useTranscript.mockReset().mockReturnValue({ session: null, query: { isError: false, isPending: true } })
})

describe('chat side panel (TAL-373)', () => {
  it('opens on Agents when agents are running, and a later status change never moves the tab', async () => {
    // The app's stale time: the Agents page shown after the first answer reuses it rather than asking again.
    qc = testQueryClient({ staleTime: 15_000 })
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue(tasks([agent({ task_id: 'd1' })]))
    render(<Panel />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'Agents' })).toHaveAttribute('aria-selected', 'true') })
    expect(api.fetchBackgroundTasks).toHaveBeenCalledWith('s1', 'delegation')
    await userEvent.click(screen.getByRole('tab', { name: 'Files' }))
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue(tasks([agent({ task_id: 'd1' }), agent({ task_id: 'd2', status: 'attention' })]))
    await qc.invalidateQueries()
    await waitFor(() => { expect(api.fetchBackgroundTasks).toHaveBeenCalledTimes(2) })
    expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true')
  })

  it('picks the first page from this visit\'s answer, never from a snapshot cached on an earlier visit', async () => {
    // An earlier visit cached a running agent; it finished while the chat was closed.
    qc.setQueryData(['sessions', 'background', 's1', 'agents'], tasks([agent({ task_id: 'd1' })]))
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue(tasks([agent({ task_id: 'd1', status: 'completed', active: false, pinned: false })]))
    render(<Panel />)
    await waitFor(() => { expect(api.fetchBackgroundTasks).toHaveBeenCalled() })
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true') })
  })

  it('asks again on every visit, even within the app\'s stale time, before picking the first page', async () => {
    qc = testQueryClient({ staleTime: 15_000 })
    qc.setQueryData(['sessions', 'background', 's1', 'agents'], tasks([agent({ task_id: 'd1' })]))
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue(tasks([agent({ task_id: 'd1' })]))
    render(<Panel />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'Agents' })).toHaveAttribute('aria-selected', 'true') })
    expect(api.fetchBackgroundTasks).toHaveBeenCalledWith('s1', 'delegation')
  })

  it('asks for agents only once the panel opens, then picks the first page from that answer (TAL-1388)', async () => {
    // A snapshot still fresh from an earlier visit must not stand in for this visit's answer when the panel opens later.
    qc = testQueryClient({ staleTime: 15_000 })
    qc.setQueryData(['sessions', 'background', 's1', 'agents'], tasks([]))
    localStorage.setItem('talaria-right-panel-page', 'agents')
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue(tasks([agent({ task_id: 'd1' })]))
    const { rerender } = render(<Panel open={false} />)
    await screen.findByRole('tab', { name: 'Agents' })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(api.fetchBackgroundTasks).not.toHaveBeenCalled()
    localStorage.setItem('talaria-right-panel-page', 'files')
    rerender(<Panel />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'Agents' })).toHaveAttribute('aria-selected', 'true') })
    expect(api.fetchBackgroundTasks).toHaveBeenCalledWith('s1', 'delegation')
  })

  it('opens on the last chosen page when no agent is running, and remembers a choice', async () => {
    const { unmount } = render(<Panel />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true') })
    await userEvent.click(screen.getByRole('tab', { name: 'Agents' }))
    unmount()
    render(<Panel sessionId="s2" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'Agents' })).toHaveAttribute('aria-selected', 'true') })
  })

  it('lists each agent unit apart with its status, progress and transcript link, and says when there are none or the Agent is unreachable', async () => {
    localStorage.setItem('talaria-right-panel-page', 'agents')
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue(tasks([
      agent({ task_id: 'call-1-1', title: 'Write docs', status: 'completed', active: false, pinned: false, child_sessions: [{ goal: 'Write docs', session_id: 'child-1' }] }),
      agent({ task_id: 'call-1-2', title: '2 subagents: Tests; Run', agents: { total: 2, completed: 1, failed: 0, running: 1 } }),
      agent({ task_id: 'call-1-3', title: '2 subagents: Lint; Format', child_sessions: [{ goal: 'Lint', session_id: 'child-lint' }, { goal: 'Format', session_id: 'child-format' }] }),
    ]))
    const { unmount } = render(<Panel />)
    const list = within(await screen.findByRole('list', { name: 'Agents' }))
    const entries = list.getAllByRole('listitem')
    expect(entries.map((e) => e.getAttribute('data-task-id'))).toEqual(['call-1-1', 'call-1-2', 'call-1-3'])
    // TAL-494: a unit that ran several subagents links each one by its goal.
    expect(within(entries[2]!).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['Transcript: Lint', '/session/child-lint'], ['Transcript: Format', '/session/child-format']])
    expect(within(entries[0]!).getByText('Done')).toBeInTheDocument()
    expect(within(entries[0]!).getByRole('link', { name: 'Open transcript' })).toHaveAttribute('href', '/session/child-1')
    expect(within(entries[1]!).getByText('1 of 2 done')).toBeInTheDocument()
    expect(within(entries[1]!).queryByRole('link')).toBeNull()
    unmount()

    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue(tasks([], false))
    qc = testQueryClient()
    render(<Panel />)
    expect(await screen.findByText('The agent can’t report status right now.')).toBeInTheDocument()
    expect(screen.getByText('No agents have run in this chat.')).toBeInTheDocument()
  })

  it('keeps Agents open in a chat without a workspace, where Files says so', async () => {
    render(<Panel workspace={null} />)
    await userEvent.click(await screen.findByRole('tab', { name: 'Files' }))
    expect(within(screen.getByRole('tabpanel')).getByText('This chat has no workspace.')).toBeInTheDocument()
    expect(api.listDir).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('tab', { name: 'Agents' }))
    expect(await screen.findByText('No agents have run in this chat.')).toBeInTheDocument()
  })

  it('keeps the Files folder while Agents is shown, and fetches files only while Files is shown', async () => {
    render(<Panel />)
    await userEvent.click(await screen.findByRole('treeitem', { name: /src/ }))
    await waitFor(() => { expect(api.listDir).toHaveBeenLastCalledWith('s1', 'src', false) })
    const calls = vi.mocked(api.listDir).mock.calls.length
    await userEvent.click(screen.getByRole('tab', { name: 'Agents' }))
    await qc.invalidateQueries()
    await userEvent.click(screen.getByRole('tab', { name: 'Files' }))
    expect(screen.getByText('src', { selector: 'span.font-mono' })).toBeInTheDocument()
    expect(vi.mocked(api.listDir).mock.calls.slice(calls).every(([, dir]) => dir === 'src')).toBe(true)
  })
  it('keeps an unsaved Files draft when the panel closes and reopens or another page is shown, without saving (TAL-1576)', async () => {
    vi.mocked(api.readFile).mockReset().mockResolvedValue({ source: 'workspace' as const, content: 'original', binary: false, size: 8, preview: 'markdown', preview_too_large: false, download_allowed: true, open_allowed: true })
    const view = render(<Panel />)
    await userEvent.click(await screen.findByRole('treeitem', { name: /^README\.md,/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Preview' }), ' draft')
    view.rerender(<Panel open={false} />)
    view.rerender(<Panel />)
    await userEvent.click(screen.getByRole('tab', { name: 'Agents' }))
    await userEvent.click(screen.getByRole('tab', { name: 'Files' }))
    expect(screen.getByRole('textbox', { name: 'Preview' })).toHaveValue('original draft')
    expect(api.saveFile).not.toHaveBeenCalled()
  })
  it('shows the file a transcript block opens on Files, in its folder, from another page (TAL-1968)', async () => {
    vi.mocked(api.readFile).mockReset().mockResolvedValue({ source: 'workspace' as const, content: '# Notes', binary: false, size: 7, preview: 'markdown', preview_too_large: false, download_allowed: true, open_allowed: true })
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue(tasks([agent({ task_id: 'd1' })]))
    render(<Panel />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'Agents' })).toHaveAttribute('aria-selected', 'true') })
    act(() => { requestOpenFile({ sessionId: 'other', path: 'x.md' }); requestOpenFile({ sessionId: 's1', path: 'docs/notes.md' }) })
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true') })
    await waitFor(() => { expect(api.readFile).toHaveBeenCalledWith('s1', 'docs/notes.md') })
    expect(vi.mocked(api.listDir).mock.calls.at(-1)?.[1]).toBe('docs')
    expect(vi.mocked(api.readFile).mock.calls.map(([sid]) => sid)).toEqual(['s1'])
  })
  it('selects the line a read or search result opens the file at (TAL-2323)', async () => {
    vi.mocked(api.readFile).mockReset().mockResolvedValue({ source: 'workspace' as const, content: 'one\ntwo\nthree', binary: false, size: 13, preview: 'text', preview_too_large: false, download_allowed: true, open_allowed: true })
    render(<Panel />)
    act(() => { requestOpenFile({ sessionId: 's1', path: 'src/app.ts', line: 2 }) })
    const preview = await screen.findByRole('textbox', { name: 'Preview' })
    await waitFor(() => { expect([(preview as HTMLTextAreaElement).selectionStart, (preview as HTMLTextAreaElement).selectionEnd]).toEqual([4, 7]) })
  })
  it('shows a rendered file\'s text to select the line a result opens it at (TAL-2323)', async () => {
    vi.mocked(api.readFile).mockReset().mockResolvedValue({ source: 'workspace' as const, content: '# One\n\nTwo', binary: false, size: 11, preview: 'markdown', preview_too_large: false, download_allowed: true, open_allowed: true })
    render(<Panel />)
    act(() => { requestOpenFile({ sessionId: 's1', path: 'docs/notes.md', line: 3 }) })
    const preview = await screen.findByRole('textbox', { name: 'Preview' })
    await waitFor(() => { expect([(preview as HTMLTextAreaElement).selectionStart, (preview as HTMLTextAreaElement).selectionEnd]).toEqual([7, 10]) })
  })
})

describe('chat side panel Checkpoints (TAL-571)', () => {
  const checkpoints = { checkpoints: [{ id: 'c1', commit: 'abc', message: 'before edit', date: '', date_display: '', files: 1, path: '/ck/c1' }], workspace: '/repo', checkpoint_dir: '/ck' }
  const restored = (errors: { file: string; error: string }[] = [], kept: Partial<Record<'kept_user_edits' | 'skipped_oversize' | 'failed_deletes', string[]>> = {}) => ({
    ok: true as const, checkpoint: 'c1', workspace: '/repo', files_restored: errors.length ? [] : ['notes.txt'], files_restored_count: errors.length ? 0 : 1, errors,
    kept_user_edits: [], skipped_oversize: [], failed_deletes: [], ...kept,
  })
  beforeEach(() => {
    vi.mocked(showToast).mockReset()
    vi.mocked(showRichToast).mockReset()
    vi.mocked(api.fetchCheckpoints).mockReset().mockResolvedValue(checkpoints)
    vi.mocked(api.listDir).mockResolvedValue({ source: 'workspace' as const, entries: [{ name: 'notes.txt', size: 10 }] })
  })
  const restore = async (action = 'Restore') => {
    await userEvent.click(screen.getByRole('tab', { name: 'Checkpoints' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Restore' }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: action }))
    await waitFor(() => { expect(api.restoreCheckpoint).toHaveBeenCalledWith('s1', 'c1', action === 'Restore everything') })
  }

  it('shows Checkpoints for this chat when an Undo asks, and only then (TAL-2069)', async () => {
    render(<Panel />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true') })
    act(() => { requestOpenCheckpoints({ sessionId: 'other' }) })
    expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true')
    act(() => { requestOpenCheckpoints({ sessionId: 's1' }) })
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'Checkpoints' })).toHaveAttribute('aria-selected', 'true') })
    expect(await screen.findByText('before edit')).toBeInTheDocument()
    expect(peekOpenCheckpointsRequest('s1')).toBeNull()
  })

  it('replaces an open checkpoint diff when the same chat workspace changes', async () => {
    let workspace = '/repo-a'
    vi.mocked(api.fetchCheckpoints).mockImplementation(() => Promise.resolve({ ...checkpoints,
      workspace, checkpoints: [{ ...checkpoints.checkpoints[0]!, message: `before ${workspace}` }],
    }))
    vi.mocked(api.fetchCheckpointDiff).mockImplementation(() => Promise.resolve({
      checkpoint: 'c1', workspace, diff: workspace, files_changed: [{ file: `${workspace.slice(1)}.txt`, status: 'modified' }], total_changes: 1,
    }))
    const { rerender } = render(<Panel workspace={workspace} />)
    await userEvent.click(await screen.findByRole('tab', { name: 'Checkpoints' }))
    await userEvent.click(await screen.findByRole('button', { name: 'View diff' }))
    expect(await screen.findByText('repo-a.txt')).toBeInTheDocument()
    workspace = '/repo-b'
    rerender(<Panel workspace={workspace} />)
    expect(await screen.findByText('before /repo-b')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Changes in checkpoint' })).not.toBeInTheDocument()
    expect(screen.queryByText('before /repo-a')).not.toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'View diff' }))
    expect(await screen.findByText('repo-b.txt')).toBeInTheDocument()
    expect(screen.queryByText('repo-a.txt')).not.toBeInTheDocument()
    expect(api.fetchCheckpoints).toHaveBeenCalledTimes(2)
    expect(api.fetchCheckpointDiff).toHaveBeenCalledTimes(2)
  })

  it('keeps native checkpoint reads available without a workspace path', async () => {
    vi.mocked(api.fetchCheckpoints).mockResolvedValue({ checkpoints: [], workspace: '', checkpoint_dir: '', session_diff: {
      checkpoint: 'earliest-retained', workspace: '', diff: '', files_changed: [], total_changes: 0,
      comparison: { provenance: 'native_owner', baseline: 'earliest_retained_project_checkpoint', available: false, reason: 'no_baseline', truncated: false },
    } })
    render(<Panel workspace={null} />)
    await userEvent.click(await screen.findByRole('tab', { name: 'Checkpoints' }))
    expect(await screen.findByRole('button', { name: 'View diff' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Restore' })).not.toBeInTheDocument()
    expect(api.fetchCheckpoints).toHaveBeenCalledWith('s1')
  })

  it('drops an unsaved Files draft of a file the restore rewrote', async () => {
    vi.mocked(api.readFile).mockReset().mockResolvedValue({ source: 'workspace' as const, content: 'agent text', binary: false, size: 10, preview: 'text', preview_too_large: false, download_allowed: true, open_allowed: true })
    vi.mocked(api.restoreCheckpoint).mockReset().mockResolvedValue(restored())
    render(<Panel />)
    await userEvent.click(await screen.findByRole('treeitem', { name: /^notes\.txt,/ }))
    await userEvent.type(await screen.findByRole('textbox', { name: 'Preview' }), ' plus my edit')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    vi.mocked(api.readFile).mockResolvedValue({ source: 'workspace' as const, content: 'saved text', binary: false, size: 10, preview: 'text', preview_too_large: false, download_allowed: true, open_allowed: true })
    await restore()
    await userEvent.click(screen.getByRole('tab', { name: 'Files' }))
    await waitFor(() => { expect(screen.getByRole('textbox', { name: 'Preview' })).toHaveValue('saved text') })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('restores keeping hand-edits by default and names the files it kept (TAL-1260)', async () => {
    vi.mocked(api.restoreCheckpoint).mockReset().mockResolvedValue(restored([], { kept_user_edits: ['notes.txt', 'src/app.ts'], skipped_oversize: ['big.bin'] }))
    render(<Panel />)
    await screen.findByRole('tab', { name: 'Checkpoints' })
    await restore()
    await waitFor(() => { expect(showRichToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Checkpoint restored', text: 'Kept your edits: notes.txt, src/app.ts · Too large to restore: big.bin', dismissible: true })) })
    expect(showToast).not.toHaveBeenCalled()
  })

  it('restores everything, hand-edits included, only through its own confirmation action (TAL-1260)', async () => {
    vi.mocked(api.restoreCheckpoint).mockReset().mockResolvedValue(restored())
    render(<Panel />)
    await screen.findByRole('tab', { name: 'Checkpoints' })
    await restore('Restore everything')
    expect(api.restoreCheckpoint).toHaveBeenCalledTimes(1)
    await waitFor(() => { expect(showToast).toHaveBeenCalledWith('Checkpoint restored') })
  })

  it('names the kept files beside the errors of a failed restore (TAL-1260)', async () => {
    vi.mocked(api.restoreCheckpoint).mockReset().mockResolvedValue(restored([{ file: 'new.txt', error: 'could not be deleted' }], { failed_deletes: ['new.txt'], kept_user_edits: ['notes.txt'] }))
    render(<Panel />)
    await screen.findByRole('tab', { name: 'Checkpoints' })
    await restore()
    await waitFor(() => { expect(showToast).toHaveBeenCalledWith('Restore: new.txt: could not be deleted; Kept your edits: notes.txt', 6000, 'error') })
    expect(showRichToast).not.toHaveBeenCalled()
  })

  it('reports a restore with per-file errors as a failure, never as restored', async () => {
    vi.mocked(api.restoreCheckpoint).mockReset().mockResolvedValue(restored([{ file: 'notes.txt', error: 'Permission denied' }]))
    render(<Panel />)
    await screen.findByRole('tab', { name: 'Checkpoints' })
    await restore()
    await waitFor(() => { expect(showToast).toHaveBeenCalledWith('Restore: notes.txt: Permission denied', 6000, 'error') })
    expect(showToast).not.toHaveBeenCalledWith('Checkpoint restored')
  })
})

describe('chat side panel settings (TAL-2154)', () => {
  const settings = (values: Record<string, boolean>) => qc.setQueryData(['settings'], values)
  // The panel reads its open state from the shell, as ChatView passes it.
  function ShellPanel({ sessionId }: { sessionId: string }) {
    const { sidePanelOpen } = useShellState()
    return <QueryClientProvider client={qc}><ChatSidePanel key={sessionId} sessionId={sessionId} workspace="/repo" todoState={undefined} open={sidePanelOpen} onToggle={() => undefined} onClose={() => undefined} /></QueryClientProvider>
  }
  const panelOpen = () => document.documentElement.dataset.workspacePanel === 'open'

  it('opens the panel on a chat\'s first visit while "Keep open by default" is on, and restores each chat\'s own choice on return', async () => {
    act(() => { setSidePanelOpen(false) })
    settings({ workspace_panel_open: true })
    const { rerender } = render(<ShellPanel sessionId="first" />)
    await waitFor(() => { expect(panelOpen()).toBe(true) })
    act(() => { setSidePanelOpen(false) })
    rerender(<ShellPanel sessionId="first" />)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(panelOpen()).toBe(false)
    // A new chat opens it, and returning to the first chat without touching the second restores the first chat's close.
    rerender(<ShellPanel sessionId="second" />)
    await waitFor(() => { expect(panelOpen()).toBe(true) })
    rerender(<ShellPanel sessionId="first" />)
    await waitFor(() => { expect(panelOpen()).toBe(false) })
    rerender(<ShellPanel sessionId="second" />)
    await waitFor(() => { expect(panelOpen()).toBe(true) })
  })

  it('leaves the panel as it was while "Keep open by default" is off', async () => {
    act(() => { setSidePanelOpen(false) })
    settings({ workspace_panel_open: false })
    render(<ShellPanel sessionId="off" />)
    await screen.findByRole('tab', { name: 'Files' })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(panelOpen()).toBe(false)
  })

  it('adds a Todos tab listing the chat\'s todos only while the setting is on, without opening a transcript reader of its own', async () => {
    settings({ workspace_todos_tab: false })
    const { unmount } = render(<Panel />)
    await screen.findByRole('tab', { name: 'Files' })
    expect(screen.queryByRole('tab', { name: 'Todos' })).not.toBeInTheDocument()
    unmount()
    settings({ workspace_todos_tab: true })
    render(<Panel todoState={todosFixture.public as Session['todo_state']} />)
    await userEvent.click(await screen.findByRole('tab', { name: 'Todos' }))
    // A second transcript reader would tear down the chat's live stream when its tab is hidden.
    expect(useTranscript).not.toHaveBeenCalled()
    const rows = within(screen.getByRole('list', { name: 'Current task list' })).getAllByRole('listitem')
    expect(rows.map((r) => r.textContent)).toEqual(['Owner taskWorking', '✓Finished taskDone'])
  })
})
