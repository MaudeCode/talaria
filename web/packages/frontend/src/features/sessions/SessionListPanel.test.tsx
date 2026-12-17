import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { notifyManager, type QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useSyncExternalStore, type ReactNode } from 'react'
import { SessionsListSchema, type SessionRow, type SessionsList } from '@maudecode/talaria-web-contracts'
import { ApiError } from '../../schemas/common'
import { applyLocale } from '../../i18n/runtime'

const settings = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock(import('../../api/endpoints'), () => ({ fetchSettings: () => Promise.resolve({ sound_enabled: false, ...settings.value }), fetchSessions: vi.fn(), searchSessions: vi.fn(), fetchProjects: vi.fn(), archiveSession: vi.fn(), bulkSessions: vi.fn(), createProject: vi.fn() }))
const sessionEvents = vi.hoisted(() => ({ emit: vi.fn<(event: { event: string; data: { session_id?: string; reason?: string } }) => void>() }))
vi.mock('../../api/sse', () => ({ SSE_OPEN: 1, openSessionListStream: ({ onEvent }: { onEvent: typeof sessionEvents.emit }) => { sessionEvents.emit.mockImplementation(onEvent); return { close: () => undefined, readyState: () => 1 } } }))
const newChat = vi.hoisted(() => vi.fn())
vi.mock('./useNewChat', () => ({ useNewChat: () => newChat }))
const rowRender = vi.hoisted(() => vi.fn())
vi.mock('./SessionContextMenu', () => ({ SessionActions: ({ children }: { children: ReactNode }) => children, SessionContextMenu: ({ row }: { row: SessionRow }) => { rowRender(row.session_id); return null }, SessionMenuItems: () => null }))
const navigate = vi.hoisted(() => vi.fn())
const route = vi.hoisted(() => ({ sessionId: undefined as string | undefined, listeners: new Set<() => void>() }))
const toast = vi.hoisted(() => vi.fn())
vi.mock(import('../toast/toast'), async (importOriginal) => ({ ...await importOriginal(), showToast: toast }))
vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ sessionId: useSyncExternalStore((callback) => { route.listeners.add(callback); return () => { route.listeners.delete(callback) } }, () => route.sessionId) }),
  useNavigate: () => navigate,
  Link: ({ children, className, ...rest }: { children: ReactNode; className?: string; 'data-sid'?: string; 'aria-current'?: 'page'; search?: { msg?: string } }) => <a className={className} data-sid={rest['data-sid']} data-msg={rest.search?.msg} aria-current={rest['aria-current']}>{children}</a>,
}))
import * as api from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { groupSessionRows, relativeTime, SessionListItem, SessionListPanel } from './SessionListPanel'
import { Toaster } from '../toast/Toaster'
import { useSessionListStream } from './useSessionListStream'
import { stubAnimate } from '../../test/animate'
import { testQueryClient } from '../../test/fixtures'
import { contractOutput, projectsList, sessionRow, sessionRowResult, sessionSearch, sessionsList } from '../../test/responses'

// Keep relative fixture timestamps on one local date, even just after midnight.
const now = new Date().setHours(12, 0, 0, 0) / 1000
const row = (session_id: string, title: string, extra: Partial<SessionRow> = {}) => sessionRow({ session_id, title, last_message_at: now, sort_ts: now, ...extra })
const alpha = row('alpha', 'Alpha zebra', { project_id: 'p1' })
const delta = row('delta', 'Delta', { project_id: 'p1' })
const other = row('other', 'Other zebra')
const cli = row('cli', 'Cli zebra', { project_id: 'p1', is_cli_session: true, source_kind: 'cli', sidebar_source: 'cli' })
/** The server's selection (TAL-2478): each list request gets the rows of its source tab, project and archive state. */
const answer = (scope: (params: api.SessionListParams) => SessionRow[], extra: Partial<SessionsList> = {}) =>
  vi.mocked(api.fetchSessions).mockImplementation((params = {}) => Promise.resolve(sessionsList({ ...extra, sessions: scope(params) })))
const byProject = (all: SessionRow[], p1: SessionRow[], none: SessionRow[]) => (params: api.SessionListParams) => params.project_id === 'p1' ? p1 : params.project_id === 'none' ? none : all
const shown = () => [...document.querySelectorAll('[data-sid]')].map((el) => el.getAttribute('data-sid'))
const openFilters = async () => {
  await userEvent.click(await screen.findByRole('button', { name: /^Chat filters/ }))
  return screen.findByRole('menu', { name: /^Chat filters/ })
}
/** Picks one filter row; choosing it closes the menu. */
const pick = async (name: string | RegExp) => {
  await userEvent.click(await within(await openFilters()).findByRole('menuitemradio', { name }))
  await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
}

beforeEach(() => {
  route.sessionId = undefined
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('min-width'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }))
  vi.mocked(api.fetchSessions).mockReset()
  answer((params) => params.sidebar_source === 'cli' ? byProject([cli], [cli], [])(params) : byProject([alpha, delta, other], [alpha, delta], [other])(params), { webui_session_count: 3, cli_session_count: 1, has_unprojected: true })
  vi.mocked(api.fetchProjects).mockReset().mockResolvedValue(projectsList([{ project_id: 'p1', name: 'Proj' }]))
  vi.mocked(api.searchSessions).mockReset()
  settings.value = {}
  newChat.mockReset()
})

describe('sidebar list motion (TAL-1756)', () => {
  let motion: ReturnType<typeof stubAnimate>
  beforeEach(() => {
    notifyManager.setScheduler(queueMicrotask)
    motion = stubAnimate()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const link = this.matches('[data-sid]') ? this : this.querySelector('[data-sid]')
      const links = [...document.querySelectorAll('#sessionList [data-sid]')]
      const top = link ? links.indexOf(link) * 40 : 0
      return { top, bottom: top + 40, left: 0, right: 240, width: 240, height: 40, x: 0, y: top, toJSON: () => ({}) }
    })
  })
  afterEach(() => { motion.restore(); vi.restoreAllMocks(); vi.unstubAllGlobals(); notifyManager.setScheduler((callback) => setTimeout(callback, 0)) })
  const mount = async () => {
    const client = testQueryClient()
    render(<QueryClientProvider client={client}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Other zebra')
    return client
  }
  const update = async (client: QueryClient, sessions: SessionRow[]) => {
    await act(async () => { client.setQueryData(keys.sessions.list({ sidebar_source: 'webui' }), sessionsList({ sessions, webui_session_count: sessions.length })); await Promise.resolve() })
  }
  const sid = (el: Element) => (el.matches('[data-sid]') ? el : el.querySelector('[data-sid]'))?.getAttribute('data-sid')

  it.each([false, true])('moves one selection from its current screen position on interrupted chat switches, reduced=%s', async (reduced) => {
    if (reduced) { motion.restore(); motion = stubAnimate({ reduced: true }) }
    route.sessionId = 'alpha'
    await mount()
    expect(motion.calls).toHaveLength(0)
    const highlight = document.querySelector<HTMLElement>('[data-list-selection]')!
    expect(highlight).not.toBeNull()
    const highlightRect = vi.fn(() => ({ top: 0, left: 0, width: 240, height: 40 } as DOMRect))
    Object.defineProperty(highlight, 'getBoundingClientRect', { configurable: true, value: highlightRect })
    act(() => { route.sessionId = 'delta'; route.listeners.forEach((notify) => notify()) })
    expect(document.querySelector('[data-sid="delta"]')).toHaveAttribute('aria-current', 'page')
    const first = motion.calls.find((c) => c.el === highlight)
    if (!reduced) expect(first?.keyframes[0]).toMatchObject({ transform: 'translate(0px, -40px)' })
    highlightRect.mockReturnValue({ top: 20, left: 0, width: 240, height: 40 } as DOMRect)
    act(() => { route.sessionId = 'other'; route.listeners.forEach((notify) => notify()) })
    expect(document.querySelectorAll('[data-list-selection]')).toHaveLength(1)
    expect(document.querySelector('[data-sid="other"]')).toHaveClass('active')
    if (!reduced) {
      expect(first?.animation.cancel).toHaveBeenCalled()
      expect(motion.calls.filter((c) => c.el === highlight).at(-1)?.keyframes[0]).toMatchObject({ transform: 'translate(0px, -60px)' })
    } else expect(motion.calls).toHaveLength(0)
  })

  it('slides server reorders and cross-group pin moves by their old rect, leaving stationary rows alone', async () => {
    const client = await mount()
    expect(motion.calls).toHaveLength(0)
    await update(client, [other, alpha, delta])
    const moves = motion.calls.filter((c) => 'transform' in (c.keyframes[0] ?? {}) && !('height' in (c.keyframes[0] ?? {})))
    expect(moves.find((c) => sid(c.el) === 'other')?.keyframes[0]).toMatchObject({ transform: 'translate(0px, 80px)' })
    expect(moves.find((c) => sid(c.el) === 'alpha')?.keyframes[0]).toMatchObject({ transform: 'translate(0px, -40px)' })
    motion.calls.length = 0
    await update(client, [other, { ...delta, sidebar_group: 'pinned', pinned: true }, alpha])
    expect(motion.calls.some((c) => sid(c.el) === 'delta' && c.keyframes[0]?.transform === 'translate(0px, 80px)')).toBe(true)
    motion.calls.length = 0
    await update(client, [other, alpha, delta])
    expect(motion.calls.some((c) => sid(c.el) === 'delta' && c.keyframes[0]?.transform === 'translate(0px, -80px)')).toBe(true)
    motion.calls.length = 0
    await update(client, [other, alpha, { ...delta, title: 'Renamed' }])
    expect(motion.calls).toHaveLength(0)
  })

  it('lands the selection on the layout position when switching during a row reorder', async () => {
    route.sessionId = 'other'
    const client = await mount()
    await update(client, [other, delta, alpha])
    const rowMove = motion.calls.findLast((c) => c.el.getAttribute('data-motion-key') === 'alpha' && 'transform' in (c.keyframes[0] ?? {}))!
    expect(rowMove).toBeDefined()
    const target = document.querySelector<HTMLElement>('[data-sid="alpha"]')!
    // jsdom does not paint WAAPI: midway the row is at 40px; cancelling its transform exposes layout at 80px.
    Object.defineProperty(target, 'getBoundingClientRect', { configurable: true, value: () => ({ top: vi.mocked(rowMove.animation.cancel).mock.calls.length ? 80 : 40, left: 0, width: 240, height: 40 } as DOMRect) })
    const highlight = document.querySelector<HTMLElement>('[data-list-selection]')!
    Object.defineProperty(highlight, 'getBoundingClientRect', { configurable: true, value: () => ({ top: 20, left: 0, width: 240, height: 40 } as DOMRect) })
    act(() => { route.sessionId = 'alpha'; route.listeners.forEach((notify) => notify()) })
    expect(highlight.style.top).toBe('80px')
    expect(motion.calls.filter((c) => c.el === highlight).at(-1)?.keyframes[0]).toMatchObject({ transform: 'translate(0px, -60px)' })
  })

  it('retains an optimistic archive until its fold finishes and reverses on refusal, then removes a deleted row', async () => {
    let refuse!: (error: Error) => void
    vi.mocked(api.archiveSession).mockImplementation(() => new Promise((_, reject) => { refuse = reject }))
    const client = await mount()
    fireEvent.click(within(screen.getByText('Alpha zebra').closest('[data-sid]')!).getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(motion.reveals().some((c) => sid(c.el) === 'alpha' && c.keyframes.at(-1)?.height === '0px')).toBe(true))
    const closing = motion.reveals().find((c) => sid(c.el) === 'alpha')!
    expect(screen.getByText('Alpha zebra')).toBeInTheDocument()
    expect(closing.el).toHaveAttribute('inert')
    await act(async () => { refuse(new ApiError({ kind: 'http', status: 409, path: '/archive', message: 'refused' })); await Promise.resolve() })
    await waitFor(() => expect(motion.reveals().some((c) => sid(c.el) === 'alpha' && c.keyframes.at(-1)?.height === '40px')).toBe(true))
    expect(screen.getByText('Alpha zebra').closest('[inert]')).toBeNull()
    expect(toast).toHaveBeenCalled()
    motion.calls.length = 0
    await update(client, [alpha, other])
    const exit = motion.reveals().find((c) => sid(c.el) === 'delta')!
    expect(exit).toBeDefined()
    await act(async () => { exit.finish(); await exit.animation.finished })
    expect(screen.queryByText('Delta')).toBeNull()
    expect(exit.animation.cancel).toHaveBeenCalled()
    await update(client, [alpha, delta, other])
    expect(motion.reveals().some((c) => sid(c.el) === 'delta' && c.keyframes[0]?.height === '0px')).toBe(true)
  })

  it.each([false, true])('opens new rows only for an existing list, respecting reduced motion (%s)', async (reduced) => {
    if (reduced) { motion.restore(); motion = stubAnimate({ reduced: true }) }
    const client = await mount()
    await update(client, [row('new', 'New chat'), alpha, delta, other])
    expect(screen.getByText('New chat')).toBeInTheDocument()
    expect(motion.reveals().some((c) => sid(c.el) === 'new')).toBe(!reduced)
    if (reduced) {
      await update(client, [other])
      expect(screen.queryByText('New chat')).toBeNull()
      expect(motion.calls).toHaveLength(0)
    }
  })

  it('changes filters and collapses groups without motion', async () => {
    const scheduled = Array.from({ length: 6 }, (_, i) => row(`cron-${i}`, `Cron run ${i}`, { sidebar_group: 'scheduled' }))
    answer(byProject([alpha, other, ...scheduled], [alpha], []))
    await mount()
    fireEvent.click(screen.getByText('Today'))
    fireEvent.click(screen.getByText('Today'))
    fireEvent.click(screen.getByText('Scheduled sessions'))
    fireEvent.click(screen.getByRole('button', { name: 'View all' }))
    expect(within(screen.getByRole('dialog')).getAllByText(/^Cron run/)).toHaveLength(6)
    await userEvent.keyboard('{Escape}')
    await pick('Proj')
    expect(screen.queryByText('Other zebra')).toBeNull()
    expect(motion.calls).toHaveLength(0)
  })

  it('cross-fades the old time when activity remounts its row in a new date group', async () => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha, { ...other, sort_ts: now - 86400 }] }))
    const client = await mount()
    const oldTime = document.querySelector('[data-sid="other"] .session-time')!.textContent
    await update(client, [other, alpha])
    const slot = document.querySelector('[data-sid="other"] .session-time')!
    expect(slot.querySelector('[data-swap-out]')).toHaveTextContent(oldTime)
    expect(motion.calls.some((c) => c.el === slot.querySelector('[data-swap-in]'))).toBe(true)
  })

  it('resets retained exits and label motion on a profile switch, and never animates search results', async () => {
    const client = await mount()
    await update(client, [alpha, other])
    expect(screen.getByText('Delta')).toBeInTheDocument()
    motion.calls.length = 0
    await act(async () => {
      client.setQueryData(keys.sessions.list({ sidebar_source: 'webui' }), sessionsList({ sessions: [other], active_profile: 'another' }))
      await Promise.resolve()
    })
    expect(screen.queryByText('Delta')).toBeNull()
    expect(motion.calls).toHaveLength(0)
    vi.mocked(api.searchSessions).mockResolvedValue(sessionSearch({ sessions: [other] }))
    fireEvent.change(document.getElementById('sessionSearch')!, { target: { value: 'Other' } })
    await waitFor(() => expect(api.searchSessions).toHaveBeenCalled())
    expect(motion.calls).toHaveLength(0)
  })
})

describe('chat list settings (TAL-2153)', () => {
  const mount = async () => {
    const client = testQueryClient()
    // Settings are read before the panel mounts, so every row and menu renders with them.
    await client.query({ queryKey: keys.settings, queryFn: api.fetchSettings })
    render(<QueryClientProvider client={client}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Other zebra')
  }

  it('shows the server\'s meta parts as one line under the title, formatting only the message count', async () => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [{ ...alpha, meta: ['Claude Opus 5.5', 12, 'CLI', 'work'] }, other] }))
    await mount()
    const line = (sid: string) => document.querySelector(`[data-sid="${sid}"] .session-text`)?.lastElementChild
    expect(line('alpha')).toHaveTextContent(/^Claude Opus 5\.5 · 12 msgs · CLI · work$/)
    expect(line('other')).toHaveClass('session-title-row')
  })

  it.each([false, true])('ends each project filter row in a New chat button only while the setting is on (%s)', async (on) => {
    settings.value = { project_quick_create_buttons: on }
    vi.mocked(api.fetchProjects).mockResolvedValue(projectsList([{ project_id: 'p1', name: 'Proj' }, { project_id: 'p2', name: 'Other' }]))
    await mount()
    const menu = await openFilters()
    await within(menu).findByRole('menuitemradio', { name: 'Other' })
    const buttons = within(menu).queryAllByRole('menuitem', { name: /^New chat in/ })
    if (!on) return expect(buttons).toHaveLength(0)
    expect(buttons).toHaveLength(2)
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'New chat in Other' }))
    expect(newChat).toHaveBeenCalledWith('p2')
    await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
  })
})

describe('SessionListPanel search (TAL-308, TAL-2184)', () => {
  const mount = () => render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
  const input = () => document.getElementById('sessionSearch') as HTMLInputElement
  const glass = () => screen.getByRole('button', { name: 'Search' })
  const isOpen = () => input().closest('.panel-search')!.hasAttribute('data-open')
  const open = async () => {
    await userEvent.click(glass())
    expect(input()).toHaveFocus()
    expect(isOpen()).toBe(true)
    expect(glass()).toHaveAttribute('aria-expanded', 'true')
  }

  it('opens from a glass on the Chats head, just before Chat filters, and leaves the filters usable', async () => {
    vi.mocked(api.searchSessions).mockResolvedValue({ sessions: [alpha], sidebar_filtered: true, all_profiles: false, active_profile: 'default' })
    mount()
    await waitFor(() => expect(shown()).toEqual(['alpha', 'delta', 'other']))
    const head = glass().closest('.panel-head')!
    expect(within(head as HTMLElement).getByRole('heading', { name: 'Chats' })).toBeInTheDocument()
    expect(within(head as HTMLElement).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Search', 'Chat filters'])
    expect(glass()).toHaveAttribute('aria-expanded', 'false')
    expect(glass()).toHaveAttribute('aria-controls', 'sessionSearch')
    expect(isOpen()).toBe(false)
    await open()
    await userEvent.type(input(), 'zebra')
    await waitFor(() => expect(shown()).toEqual(['alpha']))
    await openFilters()
    await userEvent.keyboard('{Escape}')
  })

  it.each([['the x button', 'zebra'], ['the x button', ''], ['Escape', 'zebra'], ['Escape', ''], ['focus leaving', '']])('closes with %s (query %j), clears and returns focus to the glass', async (dismiss, term) => {
    vi.mocked(api.searchSessions).mockResolvedValue({ sessions: [alpha], sidebar_filtered: true, all_profiles: false, active_profile: 'default' })
    mount()
    await waitFor(() => expect(shown()).toEqual(['alpha', 'delta', 'other']))
    await open()
    if (term) {
      await userEvent.type(input(), term)
      await waitFor(() => expect(shown()).toEqual(['alpha']))
    }
    if (dismiss === 'Escape') await userEvent.keyboard('{Escape}')
    else if (dismiss === 'focus leaving') act(() => input().blur())
    else {
      const close = screen.getByRole('button', { name: 'Close' })
      expect(close).toHaveTextContent('')
      await userEvent.click(close)
    }
    expect(isOpen()).toBe(false)
    expect(input()).toHaveValue('')
    expect(glass()).toHaveFocus()
    expect(glass()).toHaveAttribute('aria-expanded', 'false')
    await waitFor(() => expect(shown()).toEqual(['alpha', 'delta', 'other']))
  })

  it('keeps a field with text open when focus leaves it, and leaves focus where the user moved it', async () => {
    mount()
    await open()
    await userEvent.type(input(), 'z')
    act(() => input().blur())
    expect(isOpen()).toBe(true)
    await userEvent.clear(input())
    await userEvent.click(await screen.findByRole('button', { name: /^Chat filters/ }))
    expect(isOpen()).toBe(false)
    expect(glass()).not.toHaveFocus()
    await userEvent.keyboard('{Escape}')
  })

  it('clears the filter without closing search and keeps the input focused', async () => {
    mount()
    await open()
    await userEvent.type(input(), 'z')
    await userEvent.click(screen.getByRole('button', { name: 'Clear conversation filter' }))
    expect(input()).toHaveValue('')
    expect(input()).toHaveFocus()
    expect(isOpen()).toBe(true)
    await waitFor(() => expect(shown()).toEqual(['alpha', 'delta', 'other']))
  })

  it('sends the selected project and source, then shows exactly the server result in its order', async () => {
    let answer: (value: Awaited<ReturnType<typeof api.searchSessions>>) => void = () => undefined
    vi.mocked(api.searchSessions).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await pick('Proj')
    await userEvent.type(screen.getByRole('searchbox'), 'zebra')
    await waitFor(() => { expect(api.searchSessions).toHaveBeenLastCalledWith('zebra', { project_id: 'p1', sidebar_source: 'webui', include_archived: false }, 5, expect.any(AbortSignal)) })
    expect(api.fetchSessions).toHaveBeenLastCalledWith({ sidebar_source: 'webui', project_id: 'p1' }, expect.any(AbortSignal))
    // While the request is in flight, the list waits for the server's matches (TAL-2478).
    expect(shown()).toEqual([])
    expect(screen.getByText('Loading...')).toHaveAttribute('role', 'status')
    answer({ sessions: [{ ...delta, match_type: 'content', match_preview: 'a zebra here' }, { ...alpha, match_type: 'title' }], sidebar_filtered: true, all_profiles: false, active_profile: 'default' })
    await waitFor(() => { expect(shown()).toEqual(['delta', 'alpha']) })
    expect(screen.getByText('a zebra here')).toBeInTheDocument()
  })

  it('opens a content hit at its matched message and a title or metadata hit at the bottom (TAL-1922)', async () => {
    vi.mocked(api.searchSessions).mockResolvedValue({ sessions: [{ ...delta, match_type: 'content', match_preview: 'a zebra here', match_message_idx: 3, match_message_key: '3-user' }, { ...alpha, match_type: 'title' }, { ...other, match_type: 'metadata' }], sidebar_filtered: true, all_profiles: false, active_profile: 'default' })
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await userEvent.type(screen.getByRole('searchbox'), 'zebra')
    await waitFor(() => { expect(shown()).toEqual(['delta', 'alpha', 'other']) })
    const msg = (sid: string) => document.querySelector(`a[data-sid="${sid}"]`)?.getAttribute('data-msg')
    expect([msg('delta'), msg('alpha'), msg('other')]).toEqual(['3-user', null, null])
  })

})

describe('nested subagent rows (TAL-1151)', () => {
  const parent = row('web-parent', 'Plan the release', { project_id: 'p1', sort_ts: now - 100, sidebar_children: ['sub-web'] })
  const child = row('sub-web', 'Subagent Session', { project_id: 'p1', sort_ts: now - 50, source_kind: 'subagent', read_only: true, can_pin: false, can_archive: false, sidebar_parent_session_id: 'web-parent' })
  const host = row('cli-host', 'CLI host', { is_cli_session: true, source_kind: 'cli', sidebar_source: 'cli', sort_ts: now - 200, sidebar_children: ['sub-cli'] })
  const cliChild = row('sub-cli', 'Subagent Session', { sort_ts: now - 20, source_kind: 'subagent', read_only: true, can_pin: false, can_archive: false, sidebar_parent_session_id: 'cli-host', sidebar_source: 'cli' })
  const orphan = row('sub-orphan', 'Subagent Session', { sort_ts: now - 10, source_kind: 'subagent', read_only: true, can_pin: false, can_archive: false, sidebar_parent_session_id: null })
  const nested = () => [...document.querySelectorAll('.session-item-nested')].map((el) => el.getAttribute('data-sid'))

  /** The server lists each tab and project with its nested rows (TAL-2478). */
  const listTabs = () => answer((params) => params.sidebar_source === 'cli' ? [cliChild, host] : byProject([orphan, child, parent], [child, parent], [orphan])(params), { webui_session_count: 3, cli_session_count: 2, has_unprojected: true })

  it('renders the rows a parent lists in sidebar_children under it, for each tab and project the server lists', async () => {
    listTabs()
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Plan the release')
    expect(shown()).toEqual(['sub-orphan', 'web-parent', 'sub-web'])
    expect(nested()).toEqual(['sub-web'])
    await pick('CLI sessions (2)')
    expect(shown()).toEqual(['cli-host', 'sub-cli'])
    expect(nested()).toEqual(['sub-cli'])
    await pick('WebUI sessions (3)')
    await pick('Unassigned')
    expect(shown()).toEqual(['sub-orphan'])
    await pick('Proj')
    expect(shown()).toEqual(['web-parent', 'sub-web'])
  })

  it('shows the server\'s source counts and takes an archived parent\'s nested rows off at once', async () => {
    listTabs()
    vi.mocked(api.archiveSession).mockReturnValue(new Promise<never>(() => undefined))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Plan the release')
    await userEvent.click(screen.getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(api.archiveSession).toHaveBeenCalledWith('web-parent', true))
    expect(shown()).toEqual(['sub-orphan'])
    const menu = await openFilters()
    expect(within(menu).getByRole('menuitemradio', { name: 'WebUI sessions (1)' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitemradio', { name: 'CLI sessions (2)' })).toBeInTheDocument()
  })

  it('nests a search match only under a parent the server matched too', async () => {
    listTabs()
    vi.mocked(api.searchSessions).mockResolvedValue(sessionSearch({ sessions: [{ ...child, match_type: 'title' }, { ...parent, match_type: 'title' }, { ...orphan, match_type: 'title' }], sidebar_filtered: true, all_profiles: false, active_profile: 'default' }))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Plan the release')
    await userEvent.type(screen.getByRole('searchbox'), 'session')
    await waitFor(() => { expect(shown()).toEqual(['web-parent', 'sub-web', 'sub-orphan']) })
    expect(nested()).toEqual(['sub-web'])
  })
})

describe('source tabs read the server verdict (TAL-1863)', () => {
  const subagent = { source_kind: 'subagent', read_only: true, can_pin: false, can_archive: false, is_cli_session: false } as const
  const host = row('cli-host', 'CLI host', { is_cli_session: true, source_kind: 'cli', sidebar_source: 'cli', sort_ts: now - 200, sidebar_children: ['sub-nested'] })
  const nestedChild = row('sub-nested', 'Subagent Session', { ...subagent, sort_ts: now - 20, sidebar_parent_session_id: 'cli-host', sidebar_source: 'cli' })
  const orphanedChild = row('sub-orphaned', 'Subagent Session', { ...subagent, sort_ts: now - 10, sidebar_parent_session_id: null, sidebar_source: 'cli' })
  const renderPanel = () => render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)

  it('files a child of an unlisted CLI parent as a root in the CLI tab, with the count matching the rows', async () => {
    answer((params) => (params.sidebar_source === 'cli' ? [orphanedChild] : [other]), { webui_session_count: 1, cli_session_count: 1 })
    renderPanel()
    await screen.findByText('Other zebra')
    expect(shown()).toEqual(['other'])
    await pick('CLI sessions (1)')
    expect(shown()).toEqual(['sub-orphaned'])
    expect(document.querySelector('.session-item-nested')).toBeNull()
    await pick('WebUI sessions (1)')
    expect(shown()).toEqual(['other'])
  })

  it('takes an archived CLI root and its nested row off the CLI count at once, and leaves the child of an unlisted parent', async () => {
    answer((params) => (params.sidebar_source === 'cli' ? [orphanedChild, nestedChild, host] : [other]), { webui_session_count: 1, cli_session_count: 3 })
    vi.mocked(api.archiveSession).mockReturnValue(new Promise<never>(() => undefined))
    renderPanel()
    await screen.findByText('Other zebra')
    await pick('CLI sessions (3)')
    await userEvent.click(within(document.querySelector<HTMLElement>('[data-sid="cli-host"]')!).getByRole('button', { name: 'Archive' }))
    expect(shown()).toEqual(['sub-orphaned'])
    const menu = await openFilters()
    expect(within(menu).getByRole('menuitemradio', { name: 'CLI sessions (1)' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitemradio', { name: 'WebUI sessions (1)' })).toBeInTheDocument()
  })
})

describe('sidebar search work (TAL-1390)', () => {
  it('debounces a burst into one request and aborts it when the next term settles', async () => {
    vi.mocked(api.searchSessions).mockReturnValue(new Promise(() => undefined))
    const panel = render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Alpha zebra')
    vi.useFakeTimers()
    try {
      for (const value of ['h', 'he', 'hel', 'hell', 'hello']) {
        fireEvent.change(screen.getByRole('searchbox'), { target: { value } })
        await act(() => vi.advanceTimersByTimeAsync(20))
      }
      expect(api.searchSessions).not.toHaveBeenCalled()
      await act(() => vi.advanceTimersByTimeAsync(200))
      expect(api.searchSessions).toHaveBeenCalledTimes(1)
      expect(vi.mocked(api.searchSessions).mock.calls[0]?.[0]).toBe('hello')
      const signal = vi.mocked(api.searchSessions).mock.calls[0]![3]!
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'hello again' } })
      await act(() => vi.advanceTimersByTimeAsync(200))
      expect(signal.aborted).toBe(true)
      expect(api.searchSessions).toHaveBeenCalledTimes(2)
      const nextSignal = vi.mocked(api.searchSessions).mock.calls[1]![3]!
      panel.unmount()
      expect(nextSignal.aborted).toBe(true)
    } finally { vi.useRealTimers() }
  })

  it('keeps server content matches visible while the next term is loading', async () => {
    vi.mocked(api.searchSessions).mockImplementation((q) => q === 'zebra'
      ? Promise.resolve({ sessions: [{ ...delta, match_preview: 'server content preview', match_type: 'content' }], sidebar_filtered: true, all_profiles: false, active_profile: 'default' })
      : new Promise(() => undefined))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Alpha zebra')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zebra' } })
    await waitFor(() => expect(shown()).toEqual(['delta']))
    rowRender.mockClear()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zebras' } })
    await waitFor(() => expect(api.searchSessions).toHaveBeenLastCalledWith('zebras', expect.any(Object), 5, expect.any(AbortSignal)))
    expect(shown()).toEqual(['delta'])
    expect(rowRender).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
    await waitFor(() => expect(shown()).toEqual(['alpha', 'delta', 'other']))
    expect(screen.queryByText('server content preview')).toBeNull()
  })

  it.each(['', 'x'])('does not resurrect old matches after pausing on %j', async (shortTerm) => {
    let answer!: (value: Awaited<ReturnType<typeof api.searchSessions>>) => void
    const pending = new Promise<Awaited<ReturnType<typeof api.searchSessions>>>((resolve) => { answer = resolve })
    vi.mocked(api.searchSessions).mockImplementation((q) => q === 'zebra'
      ? Promise.resolve({ sessions: [delta], sidebar_filtered: true, all_profiles: false, active_profile: 'default' })
      : q === 'alpha' ? pending : new Promise(() => undefined))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Alpha zebra')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zebra' } })
    await waitFor(() => expect(shown()).toEqual(['delta']))
    // Under two characters the server searches nothing, so the whole list shows.
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: shortTerm } })
    await waitFor(() => expect(shown()).toEqual(['alpha', 'delta', 'other']))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'alpha' } })
    await waitFor(() => expect(api.searchSessions).toHaveBeenLastCalledWith('alpha', expect.any(Object), 5, expect.any(AbortSignal)))
    expect(shown()).toEqual([])
    answer({ sessions: [other], sidebar_filtered: true, all_profiles: false, active_profile: 'default' })
    await waitFor(() => expect(shown()).toEqual(['other']))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'alphas' } })
    await waitFor(() => expect(api.searchSessions).toHaveBeenLastCalledWith('alphas', expect.any(Object), 5, expect.any(AbortSignal)))
    expect(shown()).toEqual(['other'])
  })

  it('drops retained matches when the project or source scope changes', async () => {
    vi.mocked(api.searchSessions).mockResolvedValueOnce({ sessions: [other], sidebar_filtered: true, all_profiles: false, active_profile: 'default' })
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Alpha zebra')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zebra' } })
    await waitFor(() => expect(shown()).toEqual(['other']))
    vi.mocked(api.searchSessions).mockReturnValue(new Promise(() => undefined))
    await pick('Proj')
    await waitFor(() => expect(api.searchSessions).toHaveBeenLastCalledWith('zebra', expect.objectContaining({ project_id: 'p1' }), 5, expect.any(AbortSignal)))
    expect(shown()).toEqual([])
    await pick(/CLI/)
    await waitFor(() => expect(api.searchSessions).toHaveBeenLastCalledWith('zebra', expect.objectContaining({ sidebar_source: 'cli' }), 5, expect.any(AbortSignal)))
    expect(shown()).toEqual([])
  })

  it('does not render unchanged visible rows while typing', async () => {
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findAllByTitle('Proj')
    rowRender.mockClear()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'a' } })
    expect(shown()).toEqual(['alpha', 'delta', 'other'])
    expect(rowRender).not.toHaveBeenCalled()
  })
})

describe('SessionListPanel Agent storage notice (TAL-785)', () => {
  const panel = () => render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)

  it('says damaged storage instead of an empty Agent history, with the server reason behind the help tip', async () => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha], agent_storage: { state: 'corrupt', reason: 'state.db is damaged: database disk image is malformed.' } }))
    panel()
    expect(await screen.findByText('Agent session storage is damaged')).toBeInTheDocument()
    expect(screen.queryByText(/upgrade hermes-agent/i)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /Agent session storage is damaged/ }))
    expect(await screen.findByText('state.db is damaged: database disk image is malformed.')).toBeInTheDocument()
  })

  it.each([
    ['outdated', null, 'Upgrade hermes-agent to list Agent sessions'],
    ['unavailable', 'state.db could not be read: database is locked.', 'Agent sessions could not be read'],
  ] as const)('says %s Agent storage instead of an empty Agent history', async (state, reason, notice) => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha], agent_storage: { state, reason } }))
    panel()
    expect(await screen.findByText(notice)).toBeInTheDocument()
  })

  it('shows no storage notice for healthy Agent storage', async () => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha], agent_storage: { state: 'ok', reason: null } }))
    panel()
    await screen.findByText('Alpha zebra')
    expect(screen.queryByText(/Agent session storage|Agent sessions could not|Upgrade hermes-agent/)).toBeNull()
  })
})

describe('session list date groups (TAL-306)', () => {
  const fixture = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/web-session.json'), 'utf8')) as { session_list: { sessions: unknown[] } }
  const rows = SessionsListSchema.shape.sessions.parse(fixture.session_list.sessions)

  it('allocates one group array for 5,000 rows instead of replacing it for every row (TAL-1211)', () => {
    const at = new Date(2026, 9, 22, 12).getTime()
    const many = Array.from({ length: 5_000 }, (_, i) => row(`large-${String(i)}`, 'Large list', { sort_ts: at / 1000 }))
    const allocations = new Set<SessionRow[]>()
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Called with the original Map receiver below.
    const set = Map.prototype.set
    const builder = vi.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, key, value) {
      if (key === 'today' && Array.isArray(value) && value[0] === many[0]) allocations.add(value)
      return set.call(this, key, value)
    })
    let groups: ReturnType<typeof groupSessionRows>
    try { groups = groupSessionRows(many, at) } finally { builder.mockRestore() }
    expect(groups).toEqual([{ id: 'today', rows: many }])
    expect(allocations.size).toBe(1)
  })

  it('groups 1,000 interleaved rows at local day boundaries in server order (TAL-1390)', () => {
    const today = new Date(2026, 9, 22)
    const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1)
    const week = new Date(today); week.setDate(today.getDate() - 7)
    const buckets = ['pinned', 'today', 'yesterday', 'week', 'older'] as const
    const timestamps = [0, today.getTime(), yesterday.getTime(), week.getTime(), week.getTime() - 1]
    const many = Array.from({ length: 1_000 }, (_, i) => row(`group-${String(i)}`, 'Grouped', { pinned: i % 5 === 0, sidebar_group: i % 5 === 0 ? 'pinned' : 'recent', sort_ts: timestamps[i % 5]! / 1000 }))
    const groups = groupSessionRows(many, today.getTime() + 3_600_000)
    expect(groups.map((g) => g.id)).toEqual(buckets)
    groups.forEach((g, index) => expect(g.rows).toEqual(many.filter((_, i) => i % 5 === index)))
  })

  it('keeps the server order inside every group', () => {
    const at = (rows.find((r) => r.session_id === 'tal306-created-only')!.sort_ts + 60) * 1000
    const groups = groupSessionRows(rows, at)
    expect(groups.flatMap((g) => g.rows)).toHaveLength(rows.length)
    for (const group of groups) {
      const ids = new Set(group.rows.map((r) => r.session_id))
      expect(group.rows.map((r) => r.session_id), group.id).toEqual(rows.filter((r) => ids.has(r.session_id)).map((r) => r.session_id))
    }
    expect(groups.find((g) => g.id === 'today')?.rows.map((r) => r.session_id)).toContain('tal306-created-only')
  })

  it('buckets by the server sort_ts, not a client-picked timestamp', () => {
    const at = new Date(2026, 9, 22, 12).getTime()
    const day = 86_400
    const recent = { ...rows.find((r) => r.session_id === 'tal306-newest')!, sort_ts: at / 1000 - 60, last_message_at: at / 1000 - 30 * day, updated_at: at / 1000 - 30 * day }
    expect(groupSessionRows([recent], at).map((g) => g.id)).toEqual(['today'])
  })
})

describe('sidebar chat ages (TAL-2758)', () => {
  beforeEach(() => { vi.stubEnv('TZ', 'America/New_York') })
  afterEach(() => { vi.unstubAllEnvs() })

  it.each([
    ['early on the same older date', '2026-11-25T08:00:00-05:00', 'week', '2d'],
    ['late on the same older date', '2026-11-25T20:00:00-05:00', 'week', '2d'],
    ['just before local midnight', '2026-11-26T23:59:00-05:00', 'yesterday', '1d'],
    ['at the start of the week group', '2026-11-20T00:00:00-05:00', 'week', '7d'],
    ['just outside the week group', '2026-11-19T23:59:00-05:00', 'older', '1w'],
    ['on the other side of fall-back', '2026-11-01T00:00:00-04:00', 'week', '2d', '2026-11-03T12:00:00-05:00'],
    ['earlier this hour', '2026-11-27T11:42:00-05:00', 'today', '18m'],
    ['earlier today', '2026-11-27T09:30:00-05:00', 'today', '2h'],
  ])('formats and groups a chat %s', (_case, timestamp, group, label, clock = '2026-11-27T12:00:00-05:00') => {
    const at = Date.parse(clock)
    const sort_ts = Date.parse(timestamp) / 1000
    expect(groupSessionRows([row('age', 'Chat age', { sort_ts })], at).map(({ id }) => id)).toEqual([group])
    expect(relativeTime(sort_ts, at)).toBe(label)
  })
})

describe('sidebar chat dates follow the app language (TAL-2989)', () => {
  afterEach(async () => { await applyLocale('en', { persist: false }) })

  it('writes an older chat date in German when the app language is German', async () => {
    await applyLocale('de', { persist: false })
    const at = Date.parse('2026-11-27T12:00:00Z')
    expect(relativeTime(Date.parse('2025-03-05T12:00:00Z') / 1000, at)).toBe('5. März 2025')
  })
})

describe('Scheduled and Webhook disclosures (TAL-1639)', () => {
  const cron = Array.from({ length: 6 }, (_, i) => row(`cron-${String(i)}`, `Cron run ${String(i)}`, { source_kind: 'cron', sidebar_group: 'scheduled', sort_ts: now - i }))
  const hook = row('hook', 'Hook run', { source_kind: 'webhook', sidebar_group: 'webhook' })
  // The server's group decides: a cron-sourced row it files under Recents stays there.
  const recentCron = row('recent-cron', 'Recent cron', { source_kind: 'cron', sidebar_group: 'recent' })
  const listed = (sessions: SessionRow[], counts = { scheduled_session_count: 6, scheduled_sessions_truncated: true, webhook_session_count: 1, webhook_sessions_truncated: false }) =>
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ ...counts, sessions }))
  const panel = () => render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
  // A collapsed group keeps its rows mounted but hidden.
  const visible = (scope = '') => [...document.querySelectorAll<HTMLElement>(`${scope} [data-sid]`)].filter((el) => el.closest<HTMLElement>('.session-date-body')?.style.display !== 'none').map((el) => el.dataset.sid)

  it('files server-grouped rows under collapsed disclosures with the server counts, outside the date groups', async () => {
    listed([{ ...alpha, sidebar_group: 'recent' }, recentCron, ...cron, hook])
    panel()
    const scheduled = await screen.findByRole('button', { name: /Scheduled sessions/ })
    const webhook = screen.getByRole('button', { name: /Webhook sessions/ })
    expect(scheduled).toHaveAttribute('aria-expanded', 'false')
    expect(webhook).toHaveAttribute('aria-expanded', 'false')
    expect(scheduled).toHaveTextContent('6+')
    expect(webhook).toHaveTextContent('1')
    expect(visible()).toEqual(['alpha', 'recent-cron'])
    expect(visible('.session-date-group:not(.session-disclosure)')).toEqual(['alpha', 'recent-cron'])

    await userEvent.click(scheduled)
    expect(scheduled).toHaveAttribute('aria-expanded', 'true')
    expect(visible()).toEqual(['alpha', 'recent-cron', 'cron-0', 'cron-1', 'cron-2', 'cron-3', 'cron-4'])
    await userEvent.click(screen.getByRole('button', { name: 'View all' }))
    const dialog = await screen.findByRole('dialog', { name: 'Scheduled sessions' })
    expect([...dialog.querySelectorAll('[data-sid]')].map((el) => el.getAttribute('data-sid'))).toEqual(cron.map((r) => r.session_id))
  })

  it('searches the View all list through the server and keeps only its rows of that group', async () => {
    listed([alpha, ...cron, hook])
    vi.mocked(api.searchSessions).mockResolvedValue(sessionSearch({ sessions: [{ ...cron[4]!, match_type: 'content', match_preview: 'nightly zebra' }, { ...alpha, sidebar_group: 'recent', match_type: 'title' }], sidebar_filtered: true, all_profiles: false, active_profile: 'default' }))
    panel()
    await userEvent.click(await screen.findByRole('button', { name: /Scheduled sessions/ }))
    await userEvent.click(screen.getByRole('button', { name: 'View all' }))
    const dialog = await screen.findByRole('dialog', { name: 'Scheduled sessions' })
    await userEvent.type(within(dialog).getByRole('searchbox'), 'zebra')
    await waitFor(() => { expect([...dialog.querySelectorAll('[data-sid]')].map((el) => el.getAttribute('data-sid'))).toEqual(['cron-4']) })
    expect(api.searchSessions).toHaveBeenLastCalledWith('zebra', { project_id: undefined, sidebar_source: 'webui', include_archived: false }, 5, expect.any(AbortSignal))
    expect(within(dialog).getByText('nightly zebra')).toBeInTheDocument()
  })

  it('says a failed View all search failed and retries it', async () => {
    listed([alpha, ...cron, hook])
    vi.mocked(api.searchSessions).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ sessions: [cron[2]!], sidebar_filtered: true, all_profiles: false, active_profile: 'default' })
    panel()
    await userEvent.click(await screen.findByRole('button', { name: /Scheduled sessions/ }))
    await userEvent.click(screen.getByRole('button', { name: 'View all' }))
    const dialog = await screen.findByRole('dialog', { name: 'Scheduled sessions' })
    await userEvent.type(within(dialog).getByRole('searchbox'), 'digest')
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Retry' }))
    await waitFor(() => { expect([...dialog.querySelectorAll('[data-sid]')].map((el) => el.getAttribute('data-sid'))).toEqual(['cron-2']) })
  })

  it('shows no disclosure the server lists no rows for', async () => {
    listed([alpha, other], { scheduled_session_count: 0, scheduled_sessions_truncated: false, webhook_session_count: 0, webhook_sessions_truncated: false })
    panel()
    await screen.findByText('Alpha zebra')
    expect(screen.queryByRole('button', { name: /Scheduled sessions|Webhook sessions/ })).toBeNull()
  })
})

describe('session row renders (TAL-1211)', () => {
  it('renders only the changed row after a refetch changes one title', async () => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha, delta, other] }))
    const qc = testQueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    // The authenticated layout owns the feed; the panel only renders its shared query cache.
    renderHook(useSessionListStream, { wrapper })
    render(<SessionListPanel />, { wrapper })
    await screen.findAllByTitle('Proj')
    rowRender.mockClear()
    // A fresh wire response has fresh objects; Query's structural sharing preserves unchanged rows.
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [{ ...alpha, title: 'Alpha renamed' }, { ...delta }, { ...other }] }))
    act(() => sessionEvents.emit({ event: 'sessions_changed', data: { session_id: 'alpha', reason: 'title' } }))
    await screen.findByText('Alpha renamed')
    expect(rowRender.mock.calls.map(([id]) => id)).toEqual(['alpha'])

    rowRender.mockClear()
    vi.mocked(api.fetchProjects).mockResolvedValue(projectsList([{ project_id: 'p1', name: 'Renamed project', color: '#50c878' }]))
    await act(() => qc.refetchQueries({ queryKey: ['projects'] }))
    await screen.findAllByTitle('Renamed project')
    // Rows outside the renamed project keep their subtree; the compiled rows in it may skip the unchanged menu.
    expect(rowRender.mock.calls.map(([id]) => id)).not.toContain('other')
    expect(document.querySelector('[data-sid="alpha"] .session-project-dot')).toHaveAttribute('title', 'Renamed project')
    expect(document.querySelector('[data-sid="alpha"] .session-project-dot')).toHaveStyle({ background: '#50c878' })
  })
})

describe('session row archive toggle (TAL-1633)', () => {
  const item = (r: SessionRow, onArchive = vi.fn()) => render(<SessionListItem row={r} active={false} proj={undefined} preview={undefined} timeLabel="now" onArchive={onArchive} />)

  it.each([
    ['a Claude Code import', row('cc', 'Imported', { can_archive: false, read_only: true, source_kind: 'claude_code' })],
    ['an archived subagent child', row('sub', 'Child', { can_archive: false, archived: true })],
  ])('hides the archive and restore toggle on %s the server refuses to archive', (_label, refused) => {
    item(refused)
    expect(screen.queryByRole('button', { name: /Archive|Restore/ })).toBeNull()
    expect(document.querySelector('.session-archive-toggle')).toBeNull()
  })

})

describe('optimistic session and project writes (TAL-1179)', () => {
  it('drops an archived row at once, before the write answers', async () => {
    let answer!: (value: Awaited<ReturnType<typeof api.archiveSession>>) => void
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha, other] }))
    vi.mocked(api.archiveSession).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const qc = testQueryClient()
    render(<QueryClientProvider client={qc}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Alpha zebra')
    await userEvent.click(screen.getAllByRole('button', { name: 'Archive' })[0]!)
    await waitFor(() => expect(api.archiveSession).toHaveBeenCalledWith('alpha', true))
    expect(shown()).toEqual(['other'])
    // The overlay never enters the cached server snapshot.
    expect(qc.getQueryData<{ sessions: SessionRow[] }>(['sessions', 'list', {}])?.sessions[0]?.archived).not.toBe(true)
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [other] }))
    answer(sessionRowResult('session.archive', { ...alpha, archived: true }))
    await waitFor(() => expect(vi.mocked(api.fetchSessions).mock.calls.length).toBeGreaterThan(1))
    expect(shown()).toEqual(['other'])
  })

  it('restores only the refused row and shows the error', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha, other] }))
    vi.mocked(api.archiveSession).mockImplementation((id) => id === 'alpha' ? new Promise<never>((_, reject) => { refuse = reject }) : new Promise<never>(() => undefined))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Alpha zebra')
    const [first, second] = screen.getAllByRole('button', { name: 'Archive' })
    await userEvent.click(first!)
    await userEvent.click(second!)
    expect(shown()).toEqual([])
    refuse(new ApiError({ kind: 'http', status: 409, path: '/x', message: 'Session is busy' }))
    await waitFor(() => expect(shown()).toEqual(['alpha']))
    expect(toast).toHaveBeenCalledWith('Archive failed: Session is busy', 4000, 'error')
  })

  it('shows a new project at once and adopts the server project', async () => {
    let answer!: (value: Awaited<ReturnType<typeof api.createProject>>) => void
    vi.spyOn(window, 'prompt').mockReturnValueOnce('Fresh project')
    vi.mocked(api.createProject).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Alpha zebra')
    await userEvent.click(within(await openFilters()).getByRole('menuitem', { name: 'New project' }))
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('Fresh project'))
    await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
    const menu = await openFilters()
    expect(within(menu).getByRole('menuitemradio', { name: 'Fresh project' })).toHaveAttribute('aria-disabled', 'true')
    vi.mocked(api.fetchProjects).mockResolvedValue(projectsList([{ project_id: 'new-server-id', name: 'Canonical project' }]))
    answer(contractOutput('projects.create', { ok: true, project: { project_id: 'new-server-id', name: 'Canonical project' } }))
    await within(menu).findByRole('menuitemradio', { name: 'Canonical project' })
    expect(within(menu).queryByRole('menuitemradio', { name: 'Fresh project' })).toBeNull()
  })

  it('removes the provisional project when creation is refused', async () => {
    vi.spyOn(window, 'prompt').mockReturnValueOnce('Taken')
    vi.mocked(api.createProject).mockRejectedValue(new ApiError({ kind: 'http', status: 400, path: '/x', message: 'Name taken' }))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Alpha zebra')
    await userEvent.click(within(await openFilters()).getByRole('menuitem', { name: 'New project' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Name taken', 4000, 'error'))
    await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
    expect(within(await openFilters()).queryByRole('menuitemradio', { name: 'Taken' })).toBeNull()
  })
})

describe('Chats filter menu (TAL-1869)', () => {
  const panel = () => render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
  const detail = () => document.querySelector('[data-chats-detail]')

  it('replaces the tabs and chips with one trigger whose label and heading detail follow the filters', async () => {
    panel()
    await screen.findAllByTitle('Proj')
    expect(screen.getByRole('heading', { name: 'Chats' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Chat filters' })).toBeInTheDocument()
    expect(detail()).toBeNull()

    await pick('Proj')
    expect(screen.getByRole('button', { name: 'Chat filters, filtered' })).toBeInTheDocument()
    expect(detail()).toHaveTextContent('Proj')
    await pick('Unassigned')
    expect(detail()).toHaveTextContent('Unassigned')
    await pick('All')
    expect(screen.getByRole('button', { name: 'Chat filters' })).toBeInTheDocument()
    expect(detail()).toBeNull()

    await pick(/CLI/)
    expect(screen.getByRole('button', { name: 'Chat filters, filtered' })).toBeInTheDocument()
    expect(detail()).toBeNull()
  })

  it('offers a source only with CLI sessions and Unassigned only when the server says rows lack a project', async () => {
    vi.mocked(api.fetchSessions).mockResolvedValue(sessionsList({ sessions: [alpha, delta], webui_session_count: 2, cli_session_count: 0, has_unprojected: false }))
    panel()
    await screen.findAllByTitle('Proj')
    const menu = await openFilters()
    expect(within(menu).getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual(['All', 'Proj'])
  })

  it('shows archived rows from the menu and counts as a filter', async () => {
    const hidden = row('hidden', 'Hidden', { archived: true })
    vi.mocked(api.fetchSessions).mockImplementation((params) => Promise.resolve(sessionsList({ sessions: params?.include_archived ? [alpha, hidden] : [alpha] })))
    panel()
    await screen.findByText('Alpha zebra')
    const box = within(await openFilters()).getByRole('menuitemcheckbox', { name: 'Show archived' })
    expect(box).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(box)
    await screen.findByText('Hidden')
    expect(screen.getByRole('button', { name: 'Chat filters, filtered' })).toBeInTheDocument()
    // A checkbox row keeps the menu open.
    expect(box).toHaveAttribute('aria-checked', 'true')
  })
})

describe('select mode (TAL-606)', () => {
  it('selects at most one bulk call of rows: Select all stops at the limit and the next row cannot be checked', async () => {
    const many = Array.from({ length: 201 }, (_, i) => row(`s${i}`, `Chat ${i}`))
    answer(() => many, { webui_session_count: many.length, cli_session_count: 0 })
    vi.mocked(api.bulkSessions).mockReset().mockImplementation((_action, ids) => Promise.resolve({ results: ids.map((session_id) => ({ session_id, ok: true })) }))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Chat 200')
    await userEvent.click(within(await openFilters()).getByRole('menuitem', { name: 'Select' }))
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByText('200 selected')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /Chat 200/ })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Archive' }))
    expect(api.bulkSessions).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.bulkSessions).mock.calls[0]?.[1]).toEqual(many.slice(0, 200).map((r) => r.session_id))
  })

  it('applies a bulk result only to the ids it sent, in the select session that sent them', async () => {
    const held: ((value: Awaited<ReturnType<typeof api.bulkSessions>>) => void)[] = []
    vi.mocked(api.bulkSessions).mockReset().mockImplementation(() => new Promise((resolve) => { held.push(resolve) }))
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /></QueryClientProvider>)
    await screen.findByText('Other zebra')
    const enter = async () => { await userEvent.click(within(await openFilters()).getByRole('menuitem', { name: 'Select' })) }
    const box = (name: RegExp) => screen.getByRole('checkbox', { name })
    await enter()
    await userEvent.click(box(/Alpha zebra/))
    await userEvent.click(screen.getByRole('button', { name: 'Archive' }))
    // A row chosen while the archive is in flight stays chosen when it succeeds.
    await userEvent.click(box(/Delta/))
    await act(async () => { held[0]?.({ results: [{ session_id: 'alpha', ok: true }] }); await Promise.resolve() })
    await waitFor(() => { expect(box(/Delta/)).toHaveAttribute('aria-checked', 'true') })
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    // A result from an earlier select session leaves the current selection alone.
    await userEvent.click(screen.getByRole('button', { name: 'Archive' }))
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    await enter()
    await userEvent.click(box(/Other zebra/))
    await act(async () => { held[1]?.({ results: [{ session_id: 'delta', ok: false, status: 409, error: 'busy' }] }); await Promise.resolve() })
    await waitFor(() => { expect(box(/Delta/)).toHaveAttribute('aria-checked', 'false') })
    expect(box(/Other zebra/)).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })
})

describe('archive undo (TAL-3252)', () => {
  const newer = row('newer', 'Newer chat')
  const older = row('older', 'Older chat', { sort_ts: now - 60 })
  let listed: SessionRow[]
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    listed = [newer, older]
    answer(() => listed)
    vi.mocked(api.archiveSession).mockReset().mockImplementation((id, archived) => Promise.resolve(sessionRowResult('session.archive', { ...(id === 'newer' ? newer : older), archived })))
    toast.mockReset()
  })
  const mount = async () => {
    render(<QueryClientProvider client={testQueryClient()}><SessionListPanel /><Toaster /></QueryClientProvider>)
    await screen.findByText('Older chat')
  }
  /** Archives the newer chat from its row and waits until the server's list, now `rest`, has dropped it. */
  const archiveNewer = async (rest = [older]) => {
    listed = rest
    await userEvent.click(within(document.querySelector<HTMLElement>('[data-sid="newer"]')!).getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(vi.mocked(api.fetchSessions).mock.calls.length).toBeGreaterThan(1))
    await waitFor(() => expect(shown()).toEqual(rest.map((r) => r.session_id)))
  }

  it('brings an archived chat back at its place from the toast\'s Undo, before the server answers', async () => {
    await mount()
    await archiveNewer()
    vi.mocked(api.archiveSession).mockReturnValue(new Promise<never>(() => undefined))
    expect(screen.getByText('Session archived')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(api.archiveSession).toHaveBeenLastCalledWith('newer', false)
    expect(shown()).toEqual(['newer', 'older'])
  })

  it('takes the chat away again with the error when the server refuses the Undo', async () => {
    await mount()
    await archiveNewer()
    let refuse!: (error: unknown) => void
    vi.mocked(api.archiveSession).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(shown()).toEqual(['newer', 'older'])
    await act(async () => { refuse(new ApiError({ kind: 'http', status: 409, path: '/archive', message: 'refused' })); await Promise.resolve() })
    await waitFor(() => expect(shown()).toEqual(['older']))
    expect(toast).toHaveBeenCalledWith('Archive failed: refused', 4000, 'error')
  })

  it('leaves a restored chat out of a project list it does not belong to', async () => {
    const filed = row('filed', 'Filed chat', { project_id: 'p1', sort_ts: now - 30 })
    listed = [newer, filed, older]
    answer((params) => listed.filter((r) => params.project_id !== 'p1' || r.project_id === 'p1'))
    await mount()
    await screen.findByText('Filed chat')
    await archiveNewer([filed, older])
    await pick('Proj')
    await waitFor(() => expect(shown()).toEqual(['filed']))
    vi.mocked(api.archiveSession).mockReturnValue(new Promise<never>(() => undefined))
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(api.archiveSession).toHaveBeenLastCalledWith('newer', false)
    expect(shown()).toEqual(['filed'])
  })

  it('restores every chat a bulk archive took away from one toast, with ⌘Z', async () => {
    vi.mocked(api.bulkSessions).mockReset().mockImplementation((_action, ids) => { listed = []; return Promise.resolve({ results: ids.map((session_id) => ({ session_id, ok: true })) }) })
    await mount()
    await userEvent.click(within(await openFilters()).getByRole('menuitem', { name: 'Select' }))
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }))
    await userEvent.click(screen.getByRole('button', { name: 'Archive' }))
    await screen.findByText('2 conversations archived')
    await waitFor(() => expect(shown()).toEqual([]))
    vi.mocked(api.archiveSession).mockReturnValue(new Promise<never>(() => undefined))
    await userEvent.keyboard('{Meta>}z{/Meta}')
    expect(vi.mocked(api.archiveSession).mock.calls).toEqual([['newer', false], ['older', false]])
    expect(shown()).toEqual(['newer', 'older'])
  })
})
