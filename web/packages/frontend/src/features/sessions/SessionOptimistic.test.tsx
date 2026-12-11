import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import type { ComponentProps, ReactNode } from 'react'
import type { SessionRow } from '@maudecode/talaria-web-contracts'
import { ApiError } from '../../schemas/common'

vi.mock(import('../../api/endpoints'), () => ({
  fetchSessions: vi.fn(), searchSessions: vi.fn(), fetchProjects: vi.fn(), archiveSession: vi.fn(), createProject: vi.fn(), importSession: vi.fn(),
  renameSession: vi.fn(), pinSession: vi.fn(), deleteSession: vi.fn(), moveSession: vi.fn(), revokeShare: vi.fn(), removeWorktree: vi.fn(), fetchWorktreeStatus: vi.fn(),
  renameProject: vi.fn(), deleteProject: vi.fn(), bindProject: vi.fn(), fetchModels: vi.fn(() => Promise.resolve({ groups: [] })),
  fetchSettings: vi.fn(), saveSettings: vi.fn(),
  fetchWorkspaces: vi.fn(() => Promise.resolve({ workspaces: [{ path: '/w/alpha', name: 'Alpha space' }, { path: '/w/beta', name: 'Beta space' }], last: '/w/alpha' })), duplicateSession: vi.fn(), regenerateTitle: vi.fn(), createShare: vi.fn(), exportSessionUrl: vi.fn(() => ''),
}))
vi.mock('../../api/sse', () => ({ SSE_OPEN: 1, openSessionListStream: () => ({ close: () => undefined, readyState: () => 1 }) }))
const newChat = vi.hoisted(() => vi.fn())
vi.mock('./useNewChat', () => ({ useNewChat: () => newChat }))
const router = vi.hoisted(() => ({ navigate: vi.fn(), active: undefined as string | undefined }))
const toast = vi.hoisted(() => vi.fn())
vi.mock('../toast/toast', () => ({ showToast: toast }))
vi.mock('@tanstack/react-router', () => ({
  useParams: () => (router.active ? { sessionId: router.active } : {}),
  useNavigate: () => router.navigate,
  Link: ({ children, className, draggable, onDragStart, onDragEnd, ...rest }: ComponentProps<'a'> & { children: ReactNode; 'data-sid'?: string }) => <a href="/" className={className} data-sid={rest['data-sid']} draggable={draggable} onDragStart={onDragStart} onDragEnd={onDragEnd}>{children}</a>,
}))
import * as api from '../../api/endpoints'
import { SessionListPanel } from './SessionListPanel'
import { keys } from '../../api/queryKeys'
import { teardownAll } from '../../stream/connection'
import { partialSetting, useSaveSettings } from '../../app/settings'
import { testQueryClient } from '../../test/fixtures'
import { projectsList, sessionRow, sessionRowResult, sessionsList, worktreeStatus } from '../../test/responses'

const now = Date.now() / 1000
const row = (session_id: string, title: string, extra: Partial<SessionRow> = {}) => sessionRow({ session_id, title, last_message_at: now, sort_ts: now, ...extra })
const alpha = row('alpha', 'Alpha', { project_id: 'p1', share_url: '/share/abc', worktree_branch: 'wt/alpha' })
const beta = row('beta', 'Beta')
const held = () => new Promise<never>(() => undefined)
const refusal = (message: string) => new ApiError({ kind: 'http', status: 409, path: '/x', message })
const shown = () => [...document.querySelectorAll('[data-sid]')].map((el) => el.getAttribute('data-sid'))
const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-sid="${id}"]`)!

async function panel() {
  const qc = testQueryClient()
  render(<QueryClientProvider client={qc}><SessionListPanel /></QueryClientProvider>)
  await screen.findByText('Alpha')
  return qc
}
async function menu(id: string, item: string | RegExp) {
  await userEvent.click(within(rowOf(id)).getByRole('button', { name: 'Conversation actions' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: item }))
}

beforeEach(() => {
  router.active = undefined
  router.navigate.mockReset()
  toast.mockReset()
  vi.mocked(api.fetchSessions).mockReset().mockResolvedValue(sessionsList({ sessions: [alpha, beta] }))
  vi.mocked(api.fetchProjects).mockReset().mockResolvedValue(projectsList([{ project_id: 'p1', name: 'Proj', color: '#7cb9ff' }, { project_id: 'p2', name: 'Other' }]))
  vi.mocked(api.pinSession).mockReset()
  vi.mocked(api.fetchSettings).mockReset().mockResolvedValue({ show_messaging_sessions: true })
  vi.mocked(api.saveSettings).mockReset()
  vi.mocked(api.fetchWorktreeStatus).mockResolvedValue(worktreeStatus({ path: '/wt' }))
})

function drag(id: string) {
  const values = new Map<string, string>()
  const dataTransfer = { clearData: () => values.clear(), setData: (type: string, value: string) => values.set(type, value), getData: (type: string) => values.get(type) ?? '', get types() { return [...values.keys()] }, effectAllowed: 'none', dropEffect: 'none' }
  fireEvent.dragStart(rowOf(id), { dataTransfer })
  return dataTransfer
}

describe('sidebar pin drag/drop (TAL-1498)', () => {
  it('offers an empty Pinned target and accepts a collapsed target', async () => {
    vi.mocked(api.pinSession).mockReturnValue(held())
    await panel()
    expect(screen.queryByText('Pinned')).toBeNull()
    const dataTransfer = drag('beta')
    await userEvent.click(screen.getByText('Pinned'))
    fireEvent.drop(screen.getByText('Pinned'), { dataTransfer })
    await waitFor(() => expect(api.pinSession).toHaveBeenCalledWith('beta', true))
    expect(rowOf('beta').closest('.session-date-body')).toHaveStyle({ display: 'none' })
  })

  it('unpins to the ordinary group immediately, including when every row is pinned', async () => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [{ ...alpha, pinned: true, sidebar_group: 'pinned' }] }))
    vi.mocked(api.pinSession).mockReturnValue(held())
    await panel()
    const dataTransfer = drag('alpha')
    fireEvent.drop(screen.getByText('Unpin conversation'), { dataTransfer })
    await waitFor(() => expect(api.pinSession).toHaveBeenCalledWith('alpha', false))
    expect(screen.queryByText('Pinned')).toBeNull()
    expect(screen.getByText('Today').closest('.session-date-group')).toContainElement(rowOf('alpha'))
  })

  it.each(['same zone', 'cancel', 'outside'])('%s never issues a write', async (exit) => {
    await panel()
    const dataTransfer = drag('beta')
    if (exit === 'cancel') { fireEvent.dragEnd(rowOf('beta')); fireEvent.drop(screen.getByText('Today'), { dataTransfer }) }
    else fireEvent.drop(exit === 'same zone' ? screen.getByText('Today') : document.body, { dataTransfer })
    expect(api.pinSession).not.toHaveBeenCalled()
    fireEvent.dragEnd(rowOf('beta'))
    expect(screen.queryByText('Pinned')).toBeNull()
  })

  it('does not treat a drop inside Pinned as reordering or unpinning', async () => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [{ ...alpha, pinned: true, sidebar_group: 'pinned' }, { ...beta, pinned: true, sidebar_group: 'pinned' }] }))
    await panel()
    fireEvent.drop(rowOf('alpha'), { dataTransfer: drag('beta') })
    expect(api.pinSession).not.toHaveBeenCalled()
  })

  it.each([{ read_only: true }, { can_pin: false }, { profile: 'foreign' }])('rejects an unavailable source %j', async (extra) => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha, { ...beta, ...extra }], active_profile: 'default' }))
    await panel()
    const dataTransfer = drag('beta')
    fireEvent.drop(screen.getByText('Today'), { dataTransfer })
    expect(dataTransfer.types).toEqual([])
    expect(api.pinSession).not.toHaveBeenCalled()
  })

  it.each(['text/plain', 'Files', 'application/x-talaria-session-pin'])('rejects an external %s drag', async (type) => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [{ ...alpha, pinned: true, sidebar_group: 'pinned' }, beta] }))
    await panel()
    fireEvent.drop(screen.getByText('Pinned'), { dataTransfer: { types: [type], getData: () => 'beta' } })
    expect(api.pinSession).not.toHaveBeenCalled()
  })

  it('rejects changed payloads, even with a genuine local drag in progress', async () => {
    await panel()
    const dataTransfer = drag('beta')
    dataTransfer.setData(dataTransfer.types[0]!, '{"session_id":"alpha"}')
    fireEvent.drop(screen.getByText('Pinned'), { dataTransfer })
    expect(api.pinSession).not.toHaveBeenCalled()
  })

  it('checks the current cache again when replacement precedes its render', async () => {
    const qc = await panel()
    const dataTransfer = drag('beta')
    act(() => {
      qc.setQueryData(keys.sessions.list({ sidebar_source: 'webui' }), { sessions: [alpha, { ...beta, read_only: true }] })
      fireEvent.drop(screen.getByText('Pinned'), { dataTransfer })
    })
    expect(api.pinSession).not.toHaveBeenCalled()
  })

  it.each(['context', 'snapshot', 'filter'])('retires the drag on %s replacement', async (replacement) => {
    const qc = await panel()
    const dataTransfer = drag('beta')
    if (replacement === 'context') act(() => teardownAll())
    else if (replacement === 'snapshot') await act(async () => { qc.setQueryData(keys.sessions.list({ sidebar_source: 'webui' }), { sessions: [{ ...alpha, title: 'Replaced Alpha' }, beta] }); await Promise.resolve() })
    else {
      vi.mocked(api.searchSessions).mockResolvedValue({ sessions: [beta], sidebar_filtered: true, all_profiles: false, active_profile: 'default' })
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Beta' } })
    }
    await waitFor(() => expect(screen.queryByText('Pinned')).toBeNull())
    fireEvent.drop(await screen.findByText('Today'), { dataTransfer })
    expect(api.pinSession).not.toHaveBeenCalled()
  })

  it('rolls a refused drop back and keeps the current pin error', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.pinSession).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    await panel()
    rowOf('beta').focus()
    const dataTransfer = drag('beta')
    fireEvent.drop(screen.getByText('Pinned'), { dataTransfer })
    await waitFor(() => expect(api.pinSession).toHaveBeenCalledWith('beta', true))
    expect(rowOf('beta')).toHaveFocus()
    refuse(refusal('Pin refused'))
    await waitFor(() => expect(screen.queryByText('Pinned')).toBeNull())
    expect(screen.getByText('Today').closest('.session-date-group')).toContainElement(rowOf('beta'))
    expect(rowOf('beta')).toHaveFocus()
    expect(toast).toHaveBeenCalledWith('Pin failed: Pin refused', 4000, 'error')
  })

  it('reconciles an unknown drop outcome without replaying the write', async () => {
    let read!: (value: Awaited<ReturnType<typeof api.fetchSessions>>) => void
    vi.mocked(api.pinSession).mockRejectedValue(new ApiError({ kind: 'network', path: '/x', message: 'lost' }))
    await panel()
    vi.mocked(api.fetchSessions).mockReturnValue(new Promise((resolve) => { read = resolve }))
    const dataTransfer = drag('beta')
    fireEvent.drop(screen.getByText('Pinned'), { dataTransfer })
    await waitFor(() => expect(api.fetchSessions).toHaveBeenCalledTimes(2))
    expect(screen.getByText('Pinned').closest('.session-date-group')).toContainElement(rowOf('beta'))
    read(sessionsList({ sessions: [alpha, beta] }))
    await waitFor(() => expect(screen.queryByText('Pinned')).toBeNull())
    expect(api.pinSession).toHaveBeenCalledTimes(1)
  })
})

describe('session writes show their result while the server is held (TAL-1179)', () => {
  it('rolls a refused rename back to the confirmed title and shows the error', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.renameSession).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    await panel()
    await menu('alpha', 'Rename conversation')
    const input = screen.getByRole('textbox', { name: 'Rename conversation' })
    await userEvent.clear(input)
    await userEvent.type(input, 'Renamed{Enter}')
    expect(api.renameSession).toHaveBeenCalledWith('alpha', 'Renamed')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(rowOf('alpha')).getByText('Renamed')).toBeInTheDocument()
    refuse(refusal('Title refused'))
    await waitFor(() => expect(within(rowOf('alpha')).getByText('Alpha')).toBeInTheDocument())
    expect(toast).toHaveBeenCalledWith('Title refused', 4000, 'error')
    expect(within(rowOf('beta')).getByText('Beta')).toBeInTheDocument()
  })

  it('moves a pinned row into the Pinned group at once', async () => {
    vi.mocked(api.pinSession).mockReturnValue(held())
    await panel()
    await menu('beta', 'Pin conversation')
    expect(api.pinSession).toHaveBeenCalledWith('beta', true)
    const pinned = screen.getByText('Pinned').closest('.session-date-group')!
    expect(within(pinned as HTMLElement).getByText('Beta')).toBeInTheDocument()
  })

  it('a second toggle replaces the first and runs after it (last write wins)', async () => {
    let first!: (value: Awaited<ReturnType<typeof api.pinSession>>) => void
    vi.mocked(api.pinSession).mockReturnValueOnce(new Promise((resolve) => { first = resolve })).mockReturnValueOnce(held())
    await panel()
    await menu('beta', 'Pin conversation')
    await menu('beta', 'Unpin conversation')
    expect(screen.queryByText('Pinned')).toBeNull()
    expect(api.pinSession).toHaveBeenCalledTimes(1)
    first(sessionRowResult('session.pin', { ...beta, pinned: true, sidebar_group: 'pinned' }))
    await waitFor(() => expect(api.pinSession).toHaveBeenLastCalledWith('beta', false))
    expect(screen.queryByText('Pinned')).toBeNull()
  })

  it('deletes at once after confirmation, leaving the open chat; Cancel changes nothing', async () => {
    vi.mocked(api.deleteSession).mockReturnValue(held())
    router.active = 'alpha'
    await panel()
    await menu('alpha', 'Delete conversation')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(shown()).toEqual(['alpha', 'beta'])
    expect(api.deleteSession).not.toHaveBeenCalled()
    await menu('alpha', 'Delete conversation')
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(shown()).toEqual(['beta'])
    expect(router.navigate).toHaveBeenCalledWith({ to: '/', search: { action: 'new-chat' } })
  })

  it('brings a refused delete back with the error', async () => {
    vi.mocked(api.deleteSession).mockRejectedValue(refusal('Session is running'))
    await panel()
    await menu('alpha', 'Delete conversation')
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Session is running', 4000, 'error'))
    expect(shown()).toEqual(['alpha', 'beta'])
  })

  it('keeps an unknown-outcome delete hidden until a fresh read decides', async () => {
    let read!: (value: Awaited<ReturnType<typeof api.fetchSessions>>) => void
    vi.mocked(api.deleteSession).mockRejectedValue(new ApiError({ kind: 'network', path: '/x', message: 'connection lost' }))
    await panel()
    vi.mocked(api.fetchSessions).mockReturnValue(new Promise((resolve) => { read = resolve }))
    await menu('alpha', 'Delete conversation')
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(toast).toHaveBeenCalled())
    expect(shown()).toEqual(['beta'])
    read(sessionsList({ sessions: [alpha, beta] }))
    await waitFor(() => expect(shown()).toEqual(['alpha', 'beta']))
    expect(api.deleteSession).toHaveBeenCalledTimes(1)
  })

  it('moves a session to another project at once and closes the dialog', async () => {
    vi.mocked(api.moveSession).mockReturnValue(held())
    await panel()
    await menu('beta', 'Move to project')
    await userEvent.click(screen.getByRole('combobox', { name: 'Move to project' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Other' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(api.moveSession).toHaveBeenCalledWith('beta', 'p2')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rowOf('beta').querySelector('.session-project-dot')?.getAttribute('title')).toBe('Other')
  })

  it('revokes a public link at once', async () => {
    vi.mocked(api.revokeShare).mockReturnValue(held())
    await panel()
    await menu('alpha', 'Revoke public link')
    await userEvent.click(screen.getByRole('button', { name: 'Revoke public link' }))
    expect(api.revokeShare).toHaveBeenCalledWith('alpha')
    await userEvent.click(within(rowOf('alpha')).getByRole('button', { name: 'Conversation actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Revoke public link' })).toBeNull()
  })

  it('clears the worktree badge at once and closes the dialog', async () => {
    vi.mocked(api.removeWorktree).mockReturnValue(held())
    await panel()
    expect(within(rowOf('alpha')).getByRole('img', { name: 'Worktree: wt/alpha' })).toBeInTheDocument()
    await menu('alpha', 'Remove worktree')
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    expect(api.removeWorktree).toHaveBeenCalledWith('alpha', false)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(rowOf('alpha')).queryByRole('img', { name: 'Worktree: wt/alpha' })).toBeNull()
  })
})

describe('project writes show their result while the server is held (TAL-1179)', () => {
  const openFilters = async () => {
    await userEvent.click(screen.getByRole('button', { name: /^Chat filters/ }))
    return screen.findByRole('menu', { name: /^Chat filters/ })
  }
  const closed = () => waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
  async function projectMenu(item: string | RegExp, role: 'menuitem' | 'menuitemradio' = 'menuitem') {
    await userEvent.click(await within(await openFilters()).findByRole('menuitemradio', { name: 'Proj' }))
    await closed()
    await userEvent.click(await within(await openFilters()).findByRole('menuitem', { name: 'Selected project' }))
    await userEvent.click(await screen.findByRole(role, { name: item }))
    await closed()
  }

  it('renames a project at once', async () => {
    vi.mocked(api.renameProject).mockReturnValue(held())
    await panel()
    await projectMenu('Rename')
    const input = screen.getByRole('textbox')
    await userEvent.clear(input)
    await userEvent.type(input, 'Renamed project{Enter}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.querySelector('[data-chats-detail]')).toHaveTextContent('Renamed project')
  })

  it('recolors a project at once', async () => {
    vi.mocked(api.renameProject).mockReturnValue(held())
    await panel()
    await projectMenu('Gold', 'menuitemradio')
    expect(api.renameProject).toHaveBeenCalledWith('p1', 'Proj', '#f5c542')
    expect(within(await openFilters()).getByRole('menuitemradio', { name: 'Proj' }).querySelector<HTMLElement>('.session-project-dot')?.style.background).toBe('rgb(245, 197, 66)')
  })

  it('quick-creates a chat in the project (TAL-1032)', async () => {
    await panel()
    await projectMenu('New chat')
    expect(newChat).toHaveBeenCalledWith('p1')
  })

  it('saves project defaults at once, keeps an unavailable model, and reopens the draft on refusal (TAL-1032)', async () => {
    vi.mocked(api.fetchProjects).mockResolvedValue(projectsList([{ project_id: 'p1', name: 'Proj', workspaces: ['/w/alpha', '/w/beta'], default_workspace: '/w/beta', model: 'retired-model', model_provider: 'custom:backup', model_option_id: null }]))
    let refuse!: (error: unknown) => void
    vi.mocked(api.bindProject).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    await panel()
    await projectMenu('Chat defaults')
    const dialog = await screen.findByRole('dialog', { name: 'Chat defaults' })
    expect(within(dialog).getByRole('combobox', { name: 'Default model' })).toHaveTextContent('retired-model · custom:backup · Temporarily unavailable')
    expect(within(dialog).getByRole('combobox', { name: 'Default workspace' })).toHaveTextContent('Beta space')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove Beta space' }))
    expect(within(dialog).getByRole('combobox', { name: 'Default workspace' })).toHaveTextContent('Profile default')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.bindProject).toHaveBeenCalledWith({ project_id: 'p1', workspaces: ['/w/alpha'], default_workspace: null, model: 'retired-model', model_provider: 'custom:backup' })
    refuse(new ApiError({ kind: 'http', status: 400, path: '/x', message: 'Path does not exist: /w/alpha' }))
    const reopened = await screen.findByRole('dialog', { name: 'Chat defaults' })
    expect(within(reopened).getByRole('button', { name: 'Remove Alpha space' })).toBeInTheDocument()
    expect(within(reopened).queryByRole('button', { name: 'Remove Beta space' })).toBeNull()
    expect(toast).toHaveBeenCalledWith('Path does not exist: /w/alpha', 4000, 'error')
  })

  it('removes a deleted project at once and restores it on refusal', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.deleteProject).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    await panel()
    await projectMenu('Delete')
    await userEvent.click(screen.getByRole('button', { name: 'Delete project' }))
    const menu = await openFilters()
    expect(within(menu).queryByRole('menuitemradio', { name: 'Proj' })).toBeNull()
    refuse(refusal('Project in use'))
    await within(menu).findByRole('menuitemradio', { name: 'Proj' })
    expect(toast).toHaveBeenCalledWith('Project in use', 4000, 'error')
  })
})

describe('a source\'s display mode files its chats while its save is held (TAL-3121)', () => {
  const cow = Array.from({ length: 6 }, (_, i) => row(`cow-${String(i)}`, `Cowtail run ${String(i)}`, { source_kind: 'other', sidebar_group: 'source:cowtail', source_display_id: 'source:cowtail', sort_ts: now - i }))
  const telegram = row('tg', 'Telegram chat', { source_kind: 'messaging', sidebar_group: 'recent', source_display_id: 'messaging', visibility_setting: 'show_messaging_sessions' })
  const groups = [{ kind: 'recent', title: 'Recents' }, { kind: 'source:cowtail', title: 'Cowtail', collapsible: true, count: 6, truncated: true, source_id: 'source:cowtail' }]
  /** Rows a collapsed disclosure keeps mounted are hidden; this lists what the user sees. */
  const visible = () => [...document.querySelectorAll<HTMLElement>('[data-sid]')].filter((el) => el.closest<HTMLElement>('.session-date-body')?.style.display !== 'none').map((el) => el.dataset.sid)
  function Switcher() {
    const save = useSaveSettings()
    return <>{(['hidden', 'grouped', 'inline'] as const).flatMap((mode) => ['source:cowtail', 'messaging'].map((id) =>
      <button key={id + mode} type="button" onClick={() => { save.mutate({ sidebar_source_display: partialSetting({ [id]: mode }) }) }}>{`${id} ${mode}`}</button>))}</>
  }
  async function listed() {
    vi.mocked(api.fetchSettings).mockResolvedValue({ sidebar_source_display: { messaging: 'inline', 'source:cowtail': 'grouped' } })
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha, telegram, ...cow], sidebar_groups: groups }))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /><Switcher /></QueryClientProvider>)
    await screen.findByText('Telegram chat')
    await waitFor(() => expect(api.fetchSettings).toHaveBeenCalled())
  }

  it('keeps the server\'s filing when another client changed the source and this tab has no write in flight', async () => {
    // This tab's settings still say Section; the server's fresh list already files Cowtail in Recents.
    vi.mocked(api.fetchSettings).mockResolvedValue({ sidebar_source_display: { messaging: 'inline', 'source:cowtail': 'grouped' } })
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha, ...cow.map((r) => ({ ...r, sidebar_group: 'recent' as const }))], sidebar_groups: [{ kind: 'recent', title: 'Recents' }] }))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Cowtail run 5')
    await waitFor(() => expect(api.fetchSettings).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /Cowtail/ })).toBeNull()
    expect(visible()).toEqual(['alpha', 'cow-0', 'cow-1', 'cow-2', 'cow-3', 'cow-4', 'cow-5'])
  })

  it('keeps a confirmed move shown until the chat list reread files it', async () => {
    let confirm!: (value: Awaited<ReturnType<typeof api.saveSettings>>) => void
    vi.mocked(api.saveSettings).mockReturnValue(new Promise((resolve) => { confirm = resolve }))
    await listed()
    let reread!: () => void
    const inRecents = sessionsList({ sessions: [alpha, telegram, ...cow.map((r) => ({ ...r, sidebar_group: 'recent' as const }))], sidebar_groups: [{ kind: 'recent', title: 'Recents' }] })
    vi.mocked(api.fetchSessions).mockReturnValue(new Promise((resolve) => { reread = () => resolve(inRecents) }))
    await userEvent.click(screen.getByRole('button', { name: 'source:cowtail inline' }))
    const all = ['alpha', 'tg', 'cow-0', 'cow-1', 'cow-2', 'cow-3', 'cow-4', 'cow-5']
    await waitFor(() => expect(visible()).toEqual(all))
    vi.mocked(api.fetchSettings).mockResolvedValue({ sidebar_source_display: { messaging: 'inline', 'source:cowtail': 'inline' } })
    act(() => { confirm({ sidebar_source_display: { messaging: 'inline', 'source:cowtail': 'inline' } }) })
    await waitFor(() => expect(api.fetchSessions).toHaveBeenCalledTimes(2))
    expect(visible()).toEqual(all)
    act(() => { reread() })
    await waitFor(() => expect(screen.queryByRole('button', { name: /Cowtail/ })).toBeNull())
    expect(visible()).toEqual(all)
  })

  it('moves its chats into Recents at once and back into its group when the server refuses', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.saveSettings).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    await listed()
    await userEvent.click(screen.getByRole('button', { name: 'source:cowtail inline' }))
    await waitFor(() => expect(visible()).toEqual(['alpha', 'tg', 'cow-0', 'cow-1', 'cow-2', 'cow-3', 'cow-4', 'cow-5']))
    expect(screen.queryByRole('button', { name: /Cowtail/ })).toBeNull()
    expect(api.saveSettings).toHaveBeenLastCalledWith({ sidebar_source_display: { 'source:cowtail': 'inline' } })
    act(() => { refuse(refusal('Settings are read-only')) })
    await waitFor(() => expect(visible()).toEqual(['alpha', 'tg']))
    expect(screen.getByRole('button', { name: /Cowtail/ })).toHaveTextContent('6+')
  })

  it('hides a hidden source\'s chats and files a grouped built-in under its own section at once', async () => {
    vi.mocked(api.saveSettings).mockReturnValue(held())
    await listed()
    await userEvent.click(screen.getByRole('button', { name: 'source:cowtail hidden' }))
    await waitFor(() => expect(shown()).toEqual(['alpha', 'tg']))
    expect(screen.queryByRole('button', { name: /Cowtail/ })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'messaging grouped' }))
    const messaging = await screen.findByRole('button', { name: /Messaging apps/ })
    expect(messaging).toHaveAttribute('aria-expanded', 'false')
    expect(messaging).toHaveTextContent('1')
    expect(visible()).toEqual(['alpha'])
  })
})

describe('an outside-chats switch hides its chats while its save is held (TAL-2159)', () => {
  const telegram = row('tg', 'Telegram chat', { source_kind: 'messaging', is_messaging_session: true, visibility_setting: 'show_messaging_sessions' })
  function Switcher() {
    const save = useSaveSettings()
    return <button type="button" onClick={() => { save.mutate({ show_messaging_sessions: false }) }}>Hide messaging</button>
  }
  async function switched() {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha, telegram] }))
    const qc = testQueryClient()
    render(<QueryClientProvider client={qc}><SessionListPanel /><Switcher /></QueryClientProvider>)
    await screen.findByText('Telegram chat')
    await waitFor(() => expect(api.fetchSettings).toHaveBeenCalled())
    return qc
  }

  it('drops the messaging chat at once and keeps it gone once the server confirms', async () => {
    let confirm!: (value: Awaited<ReturnType<typeof api.saveSettings>>) => void
    vi.mocked(api.saveSettings).mockReturnValue(new Promise((resolve) => { confirm = resolve }))
    await switched()
    await userEvent.click(screen.getByRole('button', { name: 'Hide messaging' }))
    await waitFor(() => expect(shown()).toEqual(['alpha']))
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha] }))
    vi.mocked(api.fetchSettings).mockResolvedValue({ show_messaging_sessions: false })
    act(() => { confirm({ show_messaging_sessions: false }) })
    await waitFor(() => expect(api.fetchSessions).toHaveBeenCalledTimes(2))
    expect(shown()).toEqual(['alpha'])
  })

  it('shows the messaging chat again when the server refuses', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.saveSettings).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    await switched()
    await userEvent.click(screen.getByRole('button', { name: 'Hide messaging' }))
    await waitFor(() => expect(shown()).toEqual(['alpha']))
    act(() => { refuse(refusal('Settings are read-only')) })
    await waitFor(() => expect(shown()).toEqual(['alpha', 'tg']))
  })
})
