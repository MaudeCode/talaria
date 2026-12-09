import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState, type ReactNode } from 'react'
import { teardownAll } from '../../stream/connection'
import { ApiError } from '../../schemas/common'

vi.mock('../../shell/AppShell', () => ({ HubPage: ({ title, actions, toolbar, children }: { title: string; actions: ReactNode; toolbar: ReactNode; children: ReactNode }) => <main><h1>{title}</h1>{actions}{toolbar}{children}</main> }))
const toast = vi.hoisted(() => vi.fn())
vi.mock('../toast/toast', () => ({ showToast: toast }))
vi.mock('../../api/sse', () => ({ SSE_CLOSED: 2, openKanbanEventStream: vi.fn(() => ({ close: vi.fn(), readyState: () => 1 })) }))
vi.mock(import('../../api/endpoints'), () => ({ saveSettings: vi.fn(), fetchKanbanInspection: vi.fn(), fetchKanbanBoards: vi.fn(), fetchKanbanBoard: vi.fn(), fetchKanbanStats: vi.fn(), fetchKanbanTask: vi.fn(), fetchKanbanTaskLog: vi.fn(), kanbanTaskAction: vi.fn(), linkKanbanTasks: vi.fn(), unlinkKanbanTasks: vi.fn(), bulkKanbanStatus: vi.fn(), switchKanbanBoard: vi.fn(), updateKanbanConfig: vi.fn(), createKanbanTask: vi.fn(), archiveKanbanBoard: vi.fn() }))
import * as api from '../../api/endpoints'
import { openKanbanEventStream } from '../../api/sse'
import { KanbanPage, KanbanRoute } from './KanbanPage'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router'
import { KanbanSearchSchema } from '../../schemas/url'
import { stubAnimate } from '../../test/animate'
import { testQueryClient } from '../../test/fixtures'
import { contractOutput } from '../../test/responses'

/** `PATCH /api/kanban/config`'s answer; the page reads only that the write landed. */
const kanbanConfig = (lane_by_profile: boolean) => contractOutput('kanban.updateConfig', { columns: ['todo', 'ready', 'done'], assignees: [], default_tenant: '', lane_by_profile, include_archived_by_default: false, render_markdown: true, read_only: false })

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const task = (id = 'A', status = 'todo') => ({ id, title: `Task ${id}`, status, session_id: null as string | null, priority: 0, claim_live: false, has_completion_evidence: false, current_run_started_at: null, available_actions: { block: true, unblock: false, complete: true, archive: true, move_to: ['ready', 'done'] }, requires_running_exit_confirmation: status === 'running', selected_age_seconds: null as number | null, staleness: 'none' as 'none' | 'warning' | 'critical' })
const STATUSES = ['todo', 'ready', 'running', 'blocked', 'done']
const byStatus = (tasks: ReturnType<typeof task>[]) => STATUSES.map((name) => ({ name, label: name, tasks: tasks.filter((t) => t.status === name) }))
const snapshot = (tasks = [task(), task('B')], lanes = false) => ({ columns: byStatus(tasks), bulk_move_targets: ['done'], create_statuses: ['todo'], lane_by_profile: lanes, latest_event_id: 7, read_only: false, ...(lanes ? { lanes: [{ assignee: 'scout', count: tasks.length, columns: byStatus(tasks) }] } : {}) })
/** The page with its open task in state, as the route keeps it in the address. */
function Page() {
  const [open, setOpen] = useState<string | null>(null)
  return <KanbanPage openTaskId={open} onOpenTask={(id) => setOpen(id)} />
}
function renderPage() {
  const qc = testQueryClient()
  return { qc, ...render(<QueryClientProvider client={qc}><Page /></QueryClientProvider>) }
}
async function choose(label: string, value: string) {
  await userEvent.click(screen.getByRole('combobox', { name: label }))
  await userEvent.click(await screen.findByRole('option', { name: value }))
}
/** The Lanes by profile row of the toolbar's filter menu, opening the menu when it is closed. */
async function lanesItem() {
  if (!screen.queryByRole('menu')) await userEvent.click(screen.getByRole('button', { name: /^Task filters/ }))
  return within(await screen.findByRole('menu')).getByRole('menuitemcheckbox', { name: 'Lanes by profile' })
}
async function archiveCurrentBoard() {
  await userEvent.click(screen.getByRole('button', { name: 'Board actions' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Archive board' }))
}
async function openTask(id = 'A') {
  await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^Task ${id}\\b`) }))
  return within(screen.getByRole('dialog'))
}
beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(openKanbanEventStream).mockReturnValue({ close: vi.fn(), readyState: () => 1 })
  vi.mocked(api.fetchKanbanBoards).mockResolvedValue({ current: 'default', pinned: [], boards: [{ slug: 'default', name: 'Default', removable: false }, { slug: 'other', name: 'Other', removable: true }], read_only: false })
  vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot())
  vi.mocked(api.fetchKanbanStats).mockResolvedValue({ total: 2, by_status: { todo: 2 }, status_counts: [{ status: 'todo', count: 2 }] })
  vi.mocked(api.fetchKanbanTaskLog).mockResolvedValue({ log: [] })
  vi.mocked(api.fetchKanbanTask).mockResolvedValue({ task: task(), links: { parents: [], children: [] }, link_tasks: [], last_card_action: null })
})

const refusal = (message: string) => new ApiError({ kind: 'http', status: 409, path: '/x', message })
/** The task ids each column shows, in order. */
const columnIds = (status: string) => [...document.querySelectorAll('section.kanban-column')[STATUSES.indexOf(status)]!.querySelectorAll('[data-task-id]')].map((el) => el.getAttribute('data-task-id'))

describe('Kanban board motion (TAL-1754)', () => {
  let motion: ReturnType<typeof stubAnimate>
  beforeEach(() => {
    motion = stubAnimate()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const col = this.closest('.kanban-column')
      const x = col ? [...document.querySelectorAll('.kanban-column')].indexOf(col) * 300 : 0
      const y = col ? [...col.querySelectorAll('[data-task-id]')].indexOf(this) * 70 + (document.querySelector('.kanban-stats') ? 26 : 0) : 0
      return { left: x, top: y, width: 260, height: 60, right: x + 260, bottom: y + 60 } as DOMRect
    })
  })
  afterEach(() => { motion.restore(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('keeps the first board still when its stats arrive after its cards', async () => {
    const read = deferred<Awaited<ReturnType<typeof api.fetchKanbanStats>>>()
    vi.mocked(api.fetchKanbanStats).mockReturnValue(read.promise)
    renderPage()
    await screen.findByRole('button', { name: /^Task A\b/ })
    await act(async () => { read.resolve({ total: 2, by_status: { todo: 2 }, status_counts: [{ status: 'todo', count: 2 }] }); await Promise.resolve() })
    await screen.findByRole('group', { name: 'Stats' })
    expect(motion.calls).toHaveLength(0)
  })

  it('lets card travel finish when a move shrinks the tallest column', async () => {
    const resized = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(el: Element) { resized.set(el, this.callback) }
      unobserve(el: Element) { resized.delete(el) }
      disconnect = vi.fn()
    })
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task(), task('B'), task('C')]))
    vi.mocked(api.kanbanTaskAction).mockReturnValue(new Promise(() => undefined))
    renderPage()
    await openTask()
    await choose('Column', 'done')
    const travel = motion.calls.find(c => c.el.getAttribute('data-task-id') === 'A' && 'transform' in c.keyframes[0]!)!
    expect(travel).toBeDefined()
    expect(travel.cancel).not.toHaveBeenCalled()
    act(() => { for (const [el, callback] of resized) if (el.id === 'kanbanMotion') callback() })
    expect(travel.cancel).not.toHaveBeenCalled()
  })

  it.each(['menu', 'dialog', 'bulk', 'dispatch', 'refetch'])('animates the moved card and both columns\' shifted cards after a %s move', async (trigger) => {
    const target = trigger === 'dispatch' || trigger === 'refetch' ? 'running' : 'done'
    const write = deferred<Awaited<ReturnType<typeof api.kanbanTaskAction>>>()
    vi.mocked(api.kanbanTaskAction).mockReturnValue(write.promise)
    vi.mocked(api.bulkKanbanStatus).mockReturnValue(new Promise(() => undefined))
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task(), task('B'), task('C', target)]))
    const { qc } = renderPage()
    await screen.findByRole('button', { name: /^Task A\b/ })
    expect(motion.calls).toHaveLength(0)
    if (trigger === 'menu') {
      fireEvent.contextMenu(screen.getByRole('button', { name: /^Task A\b/ }))
      await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Done' }))
    } else if (trigger === 'dialog') {
      await openTask()
      await choose('Column', 'done')
    } else if (trigger === 'bulk') {
      await userEvent.click(screen.getByRole('checkbox', { name: 'Select Task A' }))
      await choose('Status', 'done')
      await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
    } else {
      if (trigger === 'dispatch') {
        const dialog = await openTask()
        await userEvent.click(dialog.getByRole('button', { name: 'Dispatch to agent' }))
        expect(dialog.getByRole('button', { name: 'Dispatch to agent' })).toBeDisabled()
        expect(columnIds('todo')).toEqual(['A', 'B'])
        expect(motion.calls).toHaveLength(0)
        await userEvent.keyboard('{Escape}')
      }
      vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task('B'), { ...task('A', target), session_id: 'session-A' }, task('C', target)]))
      if (trigger === 'dispatch') await act(async () => { write.resolve({ task: task('A', target), read_only: false }); await Promise.resolve() })
      else await act(async () => { await qc.invalidateQueries({ queryKey: ['kanban'] }) })
    }
    await waitFor(() => expect(columnIds(target)).toEqual(['A', 'C']))
    const travel = motion.calls.filter(c => c.el.hasAttribute('data-task-id') && 'transform' in c.keyframes[0]! && !('height' in c.keyframes[0]))
    expect(travel.map(c => c.el.getAttribute('data-task-id')).sort()).toEqual(['A', 'B', 'C'])
    expect(travel.find(c => c.el.getAttribute('data-task-id') === 'A')!.keyframes[0]!.transform).toContain(`translate(${-STATUSES.indexOf(target) * 300}px, 0px)`)
    expect(travel.find(c => c.el.getAttribute('data-task-id') === 'B')!.keyframes[0]!.transform).toBe('translate(0px, 70px)')
    expect(travel.find(c => c.el.getAttribute('data-task-id') === 'C')!.keyframes[0]!.transform).toBe('translate(0px, -70px)')
    if (trigger === 'dispatch' || trigger === 'refetch') expect(motion.calls.some(c => c.el.getAttribute('data-dot') === 'changed')).toBe(true)
  })

  it('rolls column and server stats counts, reveals arrivals, and retains an inert archive until its fold ends', async () => {
    const { qc } = renderPage()
    await screen.findByRole('button', { name: /^Task A\b/ })
    vi.mocked(api.fetchKanbanStats).mockResolvedValue({ total: 3, by_status: { todo: 1, done: 2 }, status_counts: [{ status: 'todo', count: 1 }, { status: 'done', count: 2 }] })
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task('B'), task('C', 'done'), task('D', 'done')]))
    await act(async () => { await qc.invalidateQueries({ queryKey: ['kanban'] }) })
    await screen.findByRole('button', { name: /^Task D\b/ })
    expect(motion.calls.some(c => c.el.closest('.kanban-stats') && c.el.closest('[data-rolling-number]'))).toBe(true)
    expect(motion.calls.some(c => c.el.closest('.kanban-column') && c.el.closest('[data-rolling-number]'))).toBe(true)
    const exit = motion.reveals().find(c => c.el.getAttribute('data-task-id') === 'A')
    expect(exit).toBeDefined()
    expect(exit!.el).toHaveAttribute('inert')
    expect(exit!.el).toHaveAttribute('aria-hidden', 'true')
    expect(motion.reveals().filter(c => ['C', 'D'].includes(c.el.getAttribute('data-task-id') ?? ''))).toHaveLength(2)
    await act(async () => { for (const c of [...motion.calls]) c.finish(); await Promise.resolve() })
    await waitFor(() => expect(columnIds('todo')).toEqual(['B']))
    expect(screen.getByRole('group', { name: 'Stats' })).toHaveTextContent('3 total')
  })

  it.each(['board', 'search', 'filter', 'lanes', 'reduced'])('renders the end state without motion for a %s change', async (change) => {
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([{ ...task(), session_id: 'existing' }, task('B')]))
    const { qc } = renderPage()
    await screen.findByRole('button', { name: /^Task A\b/ })
    expect(motion.calls).toHaveLength(0)
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task('C', 'done')], change === 'lanes'))
    vi.mocked(api.fetchKanbanStats).mockResolvedValue({ total: 1, by_status: { done: 1 }, status_counts: [{ status: 'done', count: 1 }] })
    if (change === 'board') {
      vi.mocked(api.switchKanbanBoard).mockReturnValue(new Promise(() => undefined))
      await choose('Board', 'Other')
    } else if (change === 'search') await userEvent.type(screen.getByRole('searchbox', { name: 'Search tasks' }), 'C')
    else if (change === 'filter') {
      await userEvent.click(screen.getByRole('button', { name: /^Task filters/ }))
      await userEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Only mine' }))
    } else if (change === 'lanes') {
      vi.mocked(api.updateKanbanConfig).mockResolvedValue(kanbanConfig(true))
      await userEvent.click(await lanesItem())
    } else {
      vi.stubGlobal('matchMedia', () => ({ matches: true }))
      await act(async () => { await qc.invalidateQueries({ queryKey: ['kanban'] }) })
    }
    await screen.findByRole('button', { name: /^Task C\b/ })
    expect(columnIds('done')).toEqual(['C'])
    expect(motion.calls).toHaveLength(0)
  })
})

describe('Kanban writes show their result while the server is held (TAL-1179)', () => {
  it('moves the card to the top of its target column at once, keeps controls usable, and settles on the server board', async () => {
    const write = deferred<Awaited<ReturnType<typeof api.kanbanTaskAction>>>()
    vi.mocked(api.kanbanTaskAction).mockReturnValue(write.promise)
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task(), task('B'), task('C', 'done')]))
    renderPage()
    const dialog = await openTask()
    await choose('Column', 'done')
    expect(dialog.getByRole('combobox', { name: 'Column' })).toHaveTextContent('done')
    expect(columnIds('todo')).toEqual(['B'])
    expect(columnIds('done')).toEqual(['A', 'C'])
    expect(dialog.getByRole('button', { name: 'Complete' })).toBeEnabled()
    expect(screen.queryByText(/Pending/)).toBeNull()
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task('B'), task('C', 'done'), task('A', 'done')]))
    await act(async () => { write.resolve({ task: task('A', 'done'), read_only: false }); await Promise.resolve() })
    await waitFor(() => expect(columnIds('done')).toEqual(['C', 'A']))
  })

  it('rolls a refused move back to the confirmed column with the error', async () => {
    vi.mocked(api.kanbanTaskAction).mockRejectedValue(refusal('Task changed'))
    renderPage()
    const dialog = await openTask()
    await choose('Column', 'done')
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Task changed', 4000, 'error'))
    expect(columnIds('todo')).toEqual(['A', 'B'])
    expect(dialog.getByRole('combobox', { name: 'Column' })).toHaveTextContent('todo')
  })

  it('blocks and unblocks at once', async () => {
    vi.mocked(api.kanbanTaskAction).mockReturnValue(new Promise(() => undefined))
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task(), { ...task('B', 'blocked'), available_actions: { block: false, unblock: true, complete: true, archive: true, move_to: ['ready'] } }]))
    renderPage()
    const dialog = await openTask()
    await userEvent.click(dialog.getByRole('button', { name: 'Block' }))
    expect(columnIds('blocked')).toEqual(['A', 'B'])
    await userEvent.keyboard('{Escape}')
    const other = await openTask('B')
    await userEvent.click(other.getByRole('button', { name: 'Unblock' }))
    expect(columnIds('ready')).toEqual(['B'])
  })

  it('keeps Dispatch busy on its own button only', async () => {
    const write = deferred<Awaited<ReturnType<typeof api.kanbanTaskAction>>>()
    vi.mocked(api.kanbanTaskAction).mockReturnValue(write.promise)
    renderPage()
    const dialog = await openTask()
    await userEvent.click(dialog.getByRole('button', { name: 'Dispatch to agent' }))
    expect(dialog.getByRole('button', { name: 'Dispatch to agent' })).toBeDisabled()
    expect(dialog.getByRole('button', { name: 'Complete' })).toBeEnabled()
    expect(dialog.queryByRole('status')).toBeNull()
    await act(async () => { write.resolve({ task: task(), read_only: false }); await Promise.resolve() })
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Dispatch to agent' })).toBeEnabled())
  })

  it('shows an added dependency at once and removes it when the server refuses it', async () => {
    const reason = 'cycle refused'
    const write = deferred<Awaited<ReturnType<typeof api.linkKanbanTasks>>>()
    vi.mocked(api.linkKanbanTasks).mockReturnValue(write.promise)
    renderPage()
    const dialog = await openTask()
    const input = dialog.getByRole('textbox', { name: 'Parent task ID' })
    await userEvent.type(input, 'P1')
    await userEvent.click(dialog.getByRole('button', { name: 'Add dependency' }))
    expect(dialog.getByRole('listitem')).toHaveTextContent('P1')
    expect(input).toHaveValue('')
    await userEvent.type(input, 'P2')
    await act(async () => { write.reject(refusal(reason)); await Promise.resolve() })
    await waitFor(() => expect(dialog.queryByRole('listitem')).not.toBeInTheDocument())
    expect(toast).toHaveBeenCalledWith(reason, 4000, 'error')
    expect(input).toHaveValue('P2')
  })

  it('drops an unlinked dependency at once and keeps it gone through a stale detail read', async () => {
    const write = deferred<Awaited<ReturnType<typeof api.unlinkKanbanTasks>>>()
    vi.mocked(api.unlinkKanbanTasks).mockReturnValue(write.promise)
    vi.mocked(api.fetchKanbanTask).mockResolvedValue({ task: task(), links: { parents: ['P1'], children: [] }, link_tasks: [{ id: 'P1', title: 'Parent', status: 'done' }], last_card_action: null })
    const { qc } = renderPage()
    const dialog = await openTask()
    await userEvent.click(await dialog.findByRole('button', { name: 'Remove dependency Parent (P1)' }))
    expect(dialog.queryByRole('listitem')).not.toBeInTheDocument()
    await act(async () => { await qc.invalidateQueries({ queryKey: ['kanban'] }) })
    expect(dialog.queryByRole('listitem')).not.toBeInTheDocument()
    vi.mocked(api.fetchKanbanTask).mockResolvedValue({ task: task(), links: { parents: [], children: [] }, link_tasks: [], last_card_action: null })
    await act(async () => { write.resolve(contractOutput('kanban.unlink', { ok: true, changed: true, parent_id: 'P1', child_id: 'T', read_only: false })); await Promise.resolve() })
    await waitFor(() => expect(api.fetchKanbanTask).toHaveBeenCalledTimes(3))
    expect(dialog.queryByRole('listitem')).not.toBeInTheDocument()
  })

  it('moves every bulk card at once and lets the server reread settle refused items', async () => {
    const write = deferred<Awaited<ReturnType<typeof api.bulkKanbanStatus>>>()
    vi.mocked(api.bulkKanbanStatus).mockReturnValue(write.promise)
    renderPage()
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select Task A' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Task B' }))
    await choose('Status', 'done')
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(columnIds('done')).toEqual(['A', 'B'])
    expect(columnIds('todo')).toEqual([])
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task('A', 'done'), task('B')]))
    await act(async () => { write.resolve({ results: [{ id: 'A', ok: true }, { id: 'B', ok: false, error: 'permission denied' }], read_only: false }); await Promise.resolve() })
    await waitFor(() => expect(columnIds('todo')).toEqual(['B']))
    expect(columnIds('done')).toEqual(['A'])
  })

  it('shows the destination board at once and lets its cards be used before the switch confirms', async () => {
    const write = deferred<Awaited<ReturnType<typeof api.switchKanbanBoard>>>()
    const read = deferred<Awaited<ReturnType<typeof api.fetchKanbanBoard>>>()
    vi.mocked(api.switchKanbanBoard).mockReturnValue(write.promise)
    vi.mocked(api.fetchKanbanBoard).mockImplementation((slug) => slug === 'other' ? read.promise : Promise.resolve(snapshot()))
    renderPage()
    await screen.findByRole('button', { name: /^Task A\b/ })
    await choose('Board', 'Other')
    expect(screen.getByRole('combobox', { name: 'Board' })).toHaveTextContent('Other')
    expect(screen.queryByRole('button', { name: /^Task A\b/ })).not.toBeInTheDocument()
    await act(async () => { read.resolve(snapshot([task('C')])); await Promise.resolve() })
    await screen.findByRole('button', { name: /^Task C\b/ })
    expect(screen.getByRole('checkbox', { name: 'Select Task C' })).toBeEnabled()
    expect(screen.getByRole('combobox', { name: 'Board' })).toBeEnabled()
  })

  it('keeps the lanes switch busy until the server brings lanes, and turns them off at once', async () => {
    const write = deferred<Awaited<ReturnType<typeof api.updateKanbanConfig>>>()
    vi.mocked(api.updateKanbanConfig).mockReturnValueOnce(write.promise).mockReturnValue(new Promise(() => undefined))
    renderPage()
    await screen.findByRole('button', { name: /^Task A\b/ })
    let toggle = await lanesItem()
    await userEvent.click(toggle)
    // Lanes are grouped by the server, so the switch waits for them rather than claiming a layout it cannot show.
    expect(toggle).not.toBeChecked()
    expect(toggle).toHaveAttribute('aria-busy', 'true')
    expect(toggle).toHaveAttribute('aria-disabled', 'true')
    await userEvent.keyboard('{Escape}')
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot(undefined, true))
    await act(async () => { write.resolve(kanbanConfig(true)); await Promise.resolve() })
    await screen.findByRole('region', { name: 'scout' })
    toggle = await lanesItem()
    expect(toggle).toBeChecked()
    expect(toggle).not.toHaveAttribute('aria-busy')
    await userEvent.click(toggle)
    // A checkbox row keeps the menu open.
    expect(toggle).not.toBeChecked()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('region', { name: 'scout' })).toBeNull()
    expect(columnIds('todo')).toEqual(['A', 'B'])
  })

  it('changes nothing when leaving Running is cancelled, and moves at once after Continue', async () => {
    vi.mocked(api.kanbanTaskAction).mockReturnValue(new Promise(() => undefined))
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task('A', 'running')]))
    renderPage()
    // The card menu's Complete asks the same question as the dialog's (TAL-1157).
    fireEvent.contextMenu(await screen.findByRole('button', { name: /^Task A\b/ }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Complete' }))
    await userEvent.click(within(await screen.findByRole('alertdialog', { name: 'Leave Running?' })).getByRole('button', { name: 'Cancel' }))
    expect(api.kanbanTaskAction).not.toHaveBeenCalled()
    expect(columnIds('running')).toEqual(['A'])
    const dialog = await openTask()
    await userEvent.click(dialog.getByRole('button', { name: 'Complete' }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    expect(api.kanbanTaskAction).not.toHaveBeenCalled()
    expect(dialog.getByRole('combobox', { name: 'Column' })).toHaveTextContent('running')
    await userEvent.click(dialog.getByRole('button', { name: 'Complete' }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Continue' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(api.kanbanTaskAction).toHaveBeenCalledWith('default', 'A', 'patch', { status: 'done', confirm_running_exit: true })
    expect(dialog.getByRole('combobox', { name: 'Column' })).toHaveTextContent('done')
  })

  it('keeps an unknown-outcome move shown until a later read decides it, without resending', async () => {
    vi.mocked(api.kanbanTaskAction).mockRejectedValue(new ApiError({ kind: 'network', path: '/x', message: 'connection lost' }))
    const { qc } = renderPage()
    const dialog = await openTask()
    vi.mocked(api.fetchKanbanBoard).mockRejectedValue(new Error('offline'))
    await choose('Column', 'done')
    await waitFor(() => expect(toast).toHaveBeenCalledWith('connection lost', 4000, 'error'))
    expect(dialog.getByRole('combobox', { name: 'Column' })).toHaveTextContent('done')
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot())
    await act(async () => { await qc.invalidateQueries({ queryKey: ['kanban'] }) })
    await waitFor(() => expect(dialog.getByRole('combobox', { name: 'Column' })).toHaveTextContent('todo'))
    expect(api.kanbanTaskAction).toHaveBeenCalledTimes(1)
  })

  it('fences an old-profile completion from a replacement board and its write', async () => {
    const old = deferred<Awaited<ReturnType<typeof api.kanbanTaskAction>>>()
    const next = deferred<Awaited<ReturnType<typeof api.kanbanTaskAction>>>()
    vi.mocked(api.kanbanTaskAction).mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    const { qc, rerender } = renderPage()
    await openTask()
    await choose('Column', 'done')
    act(() => { teardownAll(); qc.clear() })
    // The profile owner rerenders the shell after replacing its connection context and cache.
    rerender(<QueryClientProvider client={qc}><Page /></QueryClientProvider>)
    await screen.findByRole('dialog')
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Column' })).toHaveTextContent('todo'))
    await choose('Column', 'ready')
    await act(async () => { old.resolve({ task: task('A', 'done'), read_only: false }); await Promise.resolve() })
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('combobox', { name: 'Column' })).toHaveTextContent('ready')
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task('A', 'ready'), task('B')]))
    await act(async () => { next.resolve({ task: task('A', 'ready'), read_only: false }); await Promise.resolve() })
    await waitFor(() => expect(columnIds('ready')).toEqual(['A']))
  })

  it('keeps a held move over stale board/detail refreshes and preserves the live cursor', async () => {
    const write = deferred<Awaited<ReturnType<typeof api.kanbanTaskAction>>>()
    vi.mocked(api.kanbanTaskAction).mockReturnValue(write.promise)
    const { qc } = renderPage()
    const dialog = await openTask()
    await choose('Column', 'done')
    await act(async () => { await qc.invalidateQueries({ queryKey: ['kanban'] }) })
    expect(dialog.getByRole('combobox', { name: 'Column' })).toHaveTextContent('done')
    expect(columnIds('done')).toEqual(['A'])
    expect(openKanbanEventStream).toHaveBeenCalledWith('default', 7, expect.any(Function))
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task('A', 'done'), task('B')]))
    await act(async () => { write.resolve({ task: task('A', 'done'), read_only: false }); await Promise.resolve() })
    await waitFor(() => expect(api.fetchKanbanBoard).toHaveBeenCalledTimes(3))
    expect(columnIds('done')).toEqual(['A'])
  })

  it('keeps source-board bulk completion away from destination selection', async () => {
    const write = deferred<Awaited<ReturnType<typeof api.bulkKanbanStatus>>>()
    vi.mocked(api.bulkKanbanStatus).mockReturnValue(write.promise)
    vi.mocked(api.switchKanbanBoard).mockResolvedValue({ current: 'other', read_only: false })
    renderPage()
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument()
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select Task A' }))
    await choose('Status', 'done')
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(api.bulkKanbanStatus).toHaveBeenCalledWith('default', ['A'], 'done')
    vi.mocked(api.fetchKanbanBoards).mockResolvedValue({ current: 'other', pinned: [], boards: [{ slug: 'other', name: 'Other', removable: true }] })
    await choose('Board', 'Other')
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Select Task A' })).toBeEnabled())
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Task B' }))
    await act(async () => { write.resolve({ results: [{ id: 'A', ok: false, error: 'stale' }], read_only: false }); await Promise.resolve() })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Select Task B' })).toBeChecked())
    expect(screen.getByRole('checkbox', { name: 'Select Task A' })).not.toBeChecked()
  })

  it('preserves selection edits made while a bulk request is unresolved', async () => {
    const write = deferred<Awaited<ReturnType<typeof api.bulkKanbanStatus>>>()
    vi.mocked(api.bulkKanbanStatus).mockReturnValue(write.promise)
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([task(), task('B'), task('C')]))
    renderPage()
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select Task A' }))
    await choose('Status', 'done')
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await userEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Task C' }))
    await act(async () => { write.resolve({ results: [{ id: 'A', ok: false, error: 'stale' }], read_only: false }); await Promise.resolve() })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Select Task C' })).toBeChecked())
    expect(screen.getByRole('checkbox', { name: 'Select Task A' })).not.toBeChecked()
  })

  it('returns to the confirmed board when a switch is refused, leaving later card and view writes usable', async () => {
    const switching = deferred<Awaited<ReturnType<typeof api.switchKanbanBoard>>>()
    vi.mocked(api.switchKanbanBoard).mockReturnValue(switching.promise)
    vi.mocked(api.fetchKanbanBoard).mockImplementation((slug) => slug === 'other' ? Promise.reject(new Error('board deleted')) : Promise.resolve(snapshot()))
    const { qc } = renderPage()
    await screen.findByRole('button', { name: /^Task A/ })
    await choose('Board', 'Other')
    expect(screen.getByRole('combobox', { name: 'Board' })).toHaveTextContent('Other')
    vi.mocked(api.fetchKanbanBoards).mockResolvedValue({ current: 'default', pinned: [], boards: [{ slug: 'default', name: 'Default', removable: false }] })
    await act(async () => { switching.reject(refusal('board deleted')); await Promise.resolve() })
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Board' })).toHaveTextContent('Default'))
    expect(screen.getByRole('button', { name: 'New task' })).toBeEnabled()

    // A previously closed, deleted task is unrelated to the next card's reconciliation.
    await qc.query({ queryKey: ['kanban', 'board', 'default', 'task', 'deleted'], queryFn: () => Promise.reject(new Error('task deleted')) }).catch(() => undefined)
    const write = deferred<Awaited<ReturnType<typeof api.kanbanTaskAction>>>()
    vi.mocked(api.kanbanTaskAction).mockReturnValue(write.promise)
    const dialog = await openTask()
    await choose('Column', 'done')
    vi.mocked(api.fetchKanbanBoard).mockImplementation((slug) => slug === 'other' ? Promise.reject(new Error('board deleted')) : Promise.resolve(snapshot([task('A', 'done'), task('B')])))
    await act(async () => { write.resolve({ task: task('A', 'done'), read_only: false }); await Promise.resolve() })
    expect(dialog.getByRole('combobox', { name: 'Column' })).toHaveTextContent('done')
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    const view = deferred<Awaited<ReturnType<typeof api.updateKanbanConfig>>>()
    vi.mocked(api.updateKanbanConfig).mockReturnValue(view.promise)
    await userEvent.click(await lanesItem())
    vi.mocked(api.fetchKanbanBoard).mockImplementation((slug) => slug === 'other' ? Promise.reject(new Error('board deleted')) : Promise.resolve(snapshot([task('A', 'done')], true)))
    await act(async () => { view.resolve(kanbanConfig(true)); await Promise.resolve() })
    await screen.findByRole('region', { name: 'scout' })
    expect(await lanesItem()).not.toHaveAttribute('aria-disabled')
  })

  it('adds a comment to the log at once and keeps a refused one with Retry', async () => {
    const first = deferred<Awaited<ReturnType<typeof api.kanbanTaskAction>>>()
    vi.mocked(api.kanbanTaskAction).mockReturnValueOnce(first.promise).mockResolvedValueOnce({ task: task(), read_only: false })
    renderPage()
    const dialog = await openTask()
    await userEvent.type(dialog.getByRole('textbox', { name: 'Add comment' }), 'Looks good{Enter}')
    expect(dialog.getByText('Looks good')).toBeInTheDocument()
    expect(dialog.getByRole('textbox', { name: 'Add comment' })).toHaveValue('')
    await act(async () => { first.reject(refusal('Comment refused')); await Promise.resolve() })
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Comment refused', 4000, 'error'))
    expect(dialog.getByText('Looks good')).toBeInTheDocument()
    vi.mocked(api.fetchKanbanTaskLog).mockResolvedValue({ log: [{ text: 'Looks good', ts: 1 }] })
    await userEvent.click(dialog.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.kanbanTaskAction).toHaveBeenLastCalledWith('default', 'A', 'comments', { body: 'Looks good', text: 'Looks good' }))
    await waitFor(() => expect(dialog.queryByRole('button', { name: 'Retry' })).toBeNull())
    await waitFor(() => expect(dialog.getAllByText('Looks good')).toHaveLength(1))
  })

  it('shows a card\'s text from the body the Agent stores and sends New task\'s text as that body (TAL-3025)', async () => {
    const card = { ...task('A'), body: 'Draft the notes from the fragments.' }
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue(snapshot([card, task('B')]))
    vi.mocked(api.fetchKanbanTask).mockResolvedValue({ task: card, links: { parents: [], children: [] }, link_tasks: [], last_card_action: null })
    vi.mocked(api.createKanbanTask).mockReturnValue(new Promise<never>(() => undefined))
    renderPage()
    const dialog = await openTask()
    expect(await dialog.findByText('Draft the notes from the fragments.')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await userEvent.click(await screen.findByRole('button', { name: 'New task' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Title' }), 'Fresh task')
    await userEvent.type(screen.getByRole('textbox', { name: /^Optional — what needs to happen/ }), 'Collect every fragment.')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createKanbanTask).toHaveBeenCalledWith('default', { title: 'Fresh task', body: 'Collect every fragment.', status: 'todo' }))
  })

  it('closes New task on Create and shows the card at once; a refusal removes it with the error', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.createKanbanTask).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'New task' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Title' }), 'Fresh task{Enter}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(columnIds('todo')).toHaveLength(3)
    expect(screen.getByRole('button', { name: /^Fresh task/ })).toBeDisabled()
    await act(async () => { refuse(refusal('Board is full')); await Promise.resolve() })
    await waitFor(() => expect(columnIds('todo')).toEqual(['A', 'B']))
    expect(toast).toHaveBeenCalledWith('Board is full', 4000, 'error')
  })

  it('archives the current board at once, showing the board that cannot be removed', async () => {
    vi.mocked(api.archiveKanbanBoard).mockReturnValue(new Promise(() => undefined))
    vi.mocked(api.fetchKanbanBoards).mockResolvedValue({ current: 'other', pinned: [], boards: [{ slug: 'default', name: 'Default', removable: false }, { slug: 'other', name: 'Other', removable: true }], read_only: false })
    renderPage()
    await screen.findByRole('button', { name: /^Task A\b/ })
    await archiveCurrentBoard()
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Archive' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(api.archiveKanbanBoard).toHaveBeenCalledWith('other')
    expect(screen.getByRole('combobox', { name: 'Board' })).toHaveTextContent('Default')
    await userEvent.click(screen.getByRole('combobox', { name: 'Board' }))
    expect(screen.queryByRole('option', { name: 'Other' })).toBeNull()
  })

  it('shows a new task once when the board is laid out in lanes (TAL-1383)', async () => {
    vi.mocked(api.createKanbanTask).mockReturnValue(new Promise<never>(() => undefined))
    const lanes = snapshot(undefined, true)
    vi.mocked(api.fetchKanbanBoard).mockResolvedValue({ ...lanes, lanes: [{ assignee: 'scout', count: 2, columns: byStatus([task(), task('B')]) }, { assignee: null, count: 0, columns: byStatus([]) }] })
    renderPage()
    await screen.findByRole('region', { name: 'scout' })
    await userEvent.click(screen.getByRole('button', { name: 'New task' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Title' }), 'Fresh task{Enter}')
    expect(screen.getAllByRole('button', { name: /^Fresh task/ })).toHaveLength(1)
  })
})


it('shares the inspection read across modes, opens the qualified board detail, and reconciles optimistic writes', async () => {
  const node = { key: 'other/A', board: 'other', board_name: 'Other', task: task(), ancestors: [], descendants: [], cycle: false, running_lineage: false, timing: { start: null, end: null, duration_seconds: null, offset: null, width: null } }
  const view = { nodes: [node], edges: [], window: { start: null, end: null }, generated_at: 200, truncated: false, read_only: false }
  vi.mocked(api.fetchKanbanInspection).mockResolvedValue(view)
  const write = deferred<Awaited<ReturnType<typeof api.kanbanTaskAction>>>()
  vi.mocked(api.kanbanTaskAction).mockReturnValue(write.promise)
  const { qc } = renderPage()
  await choose('View', 'Timeline')
  await choose('Inspection scope', 'All boards')
  expect(await screen.findAllByText('Actual timing unknown')).toHaveLength(1)
  await choose('View', 'Relationships')
  expect(screen.getByRole('button', { name: /^Task A/ })).toHaveAccessibleDescription(/Other.*Todo/)
  await userEvent.click(screen.getByRole('button', { name: /^Task A/ }))
  await waitFor(() => expect(api.fetchKanbanTask).toHaveBeenCalledWith('other', 'A'))
  await choose('Column', 'done')
  expect(screen.getByRole('dialog')).toHaveTextContent('done')
  vi.mocked(api.fetchKanbanInspection).mockResolvedValue({ ...view, nodes: [{ ...node, task: task('A', 'done') }] })
  await act(async () => { write.resolve({ task: task('A', 'done'), read_only: false }); await Promise.resolve() })
  await waitFor(() => expect(qc.getQueryData(['kanban', 'inspection', undefined, { include_archived: false, assignee: '', tenant: '', only_mine: false, search: '', running_only: false }])).toMatchObject({ nodes: [{ task: { status: 'done' } }] }))
  act(() => { teardownAll(); qc.clear() })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('shows a task created from inspection immediately and removes a refused creation', async () => {
  vi.mocked(api.fetchKanbanInspection).mockResolvedValue({ nodes: [], edges: [], window: { start: null, end: null }, generated_at: 200, truncated: false, read_only: false })
  const write = deferred<Awaited<ReturnType<typeof api.createKanbanTask>>>()
  vi.mocked(api.createKanbanTask).mockReturnValue(write.promise)
  renderPage()
  await choose('View', 'Timeline')
  await userEvent.click(screen.getByRole('button', { name: 'New task' }))
  await userEvent.type(screen.getByRole('textbox', { name: 'Title' }), 'Fresh inspection task{Enter}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByRole('button', { name: 'Fresh inspection task' })).toBeDisabled()
  await act(async () => { write.reject(refusal('Creation refused')); await Promise.resolve() })
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Fresh inspection task' })).toBeNull())
})

const inspectionNode = (board: string, id: string, ancestors: string[] = [], descendants: string[] = []) => ({ key: `${board}/${id}`, board, board_name: board, task: task(id), ancestors, descendants, cycle: false, running_lineage: false, timing: { start: null, end: null, duration_seconds: null, offset: null, width: null } })
const inspectionSnapshot = (nodes: ReturnType<typeof inspectionNode>[]) => ({ nodes, edges: [], window: { start: null, end: null }, generated_at: 200, truncated: false, read_only: false })
const inspectionRow = (key: string) => within(document.querySelector<HTMLLIElement>(`[data-inspection-key="${key}"]`)!)

describe('inspection optimistic relationships and board removal', () => {
  it.each(['add', 'remove'] as const)('reflects a held dependency %s in both relationship rows and rolls back a refusal', async (operation) => {
    const linked = operation === 'remove'
    vi.mocked(api.fetchKanbanInspection).mockResolvedValue(inspectionSnapshot([inspectionNode('other', 'A', linked ? ['other/B'] : []), inspectionNode('other', 'B', [], linked ? ['other/A'] : []), inspectionNode('default', 'A')]))
    vi.mocked(api.fetchKanbanTask).mockResolvedValue({ task: task(), links: { parents: linked ? ['B'] : [], children: [] }, link_tasks: [{ id: 'B', title: 'Task B', status: 'todo' }], last_card_action: null })
    const write = deferred<Awaited<ReturnType<typeof api.unlinkKanbanTasks>>>()
    vi.mocked(api.linkKanbanTasks).mockReturnValue(write.promise)
    vi.mocked(api.unlinkKanbanTasks).mockReturnValue(write.promise)
    renderPage()
    await choose('View', 'Relationships')
    await choose('Inspection scope', 'All boards')
    const child = inspectionRow('other/A'), parent = inspectionRow('other/B')
    if (linked) { await userEvent.click(child.getByText('Relationships')); await userEvent.click(parent.getByText('Relationships')) }
    await userEvent.click(child.getByRole('button', { name: 'Task A' }))
    const dialog = within(screen.getByRole('dialog'))
    if (linked) await userEvent.click(await dialog.findByRole('button', { name: 'Remove dependency Task B (B)' }))
    else {
      await userEvent.type(dialog.getByRole('textbox', { name: 'Parent task ID' }), 'B')
      await userEvent.click(dialog.getByRole('button', { name: 'Add dependency' }))
    }
    await userEvent.keyboard('{Escape}')
    if (!linked) { await userEvent.click(child.getByText('Relationships')); await userEvent.click(parent.getByText('Relationships')) }
    if (linked) {
      expect(child.queryByRole('button', { name: 'other/B' })).toBeNull()
      expect(parent.queryByRole('button', { name: 'other/A' })).toBeNull()
    } else {
      expect(child.getByRole('button', { name: 'other/B' })).toBeVisible()
      expect(parent.getByRole('button', { name: 'other/A' })).toBeVisible()
    }
    expect(inspectionRow('default/A').queryByText('other/B')).toBeNull()
    await act(async () => { write.reject(refusal('Link refused')); await Promise.resolve() })
    await waitFor(() => {
      if (linked) expect(child.getByRole('button', { name: 'other/B' })).toBeVisible()
      else expect(child.queryByRole('button', { name: 'other/B' })).toBeNull()
    })
  })

  it('hides an archived board from a held all-board snapshot and restores it on refusal', async () => {
    vi.mocked(api.fetchKanbanBoards).mockResolvedValue({ current: 'other', pinned: [], boards: [{ slug: 'default', name: 'Default', removable: false }, { slug: 'other', name: 'Other', removable: true }], read_only: false })
    vi.mocked(api.fetchKanbanInspection).mockResolvedValue(inspectionSnapshot([inspectionNode('other', 'A'), inspectionNode('default', 'D')]))
    const write = deferred<Awaited<ReturnType<typeof api.archiveKanbanBoard>>>()
    vi.mocked(api.archiveKanbanBoard).mockReturnValue(write.promise)
    renderPage()
    await choose('View', 'Relationships')
    await choose('Inspection scope', 'All boards')
    await archiveCurrentBoard()
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Archive' }))
    expect(screen.queryByRole('button', { name: 'Task A' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Task D' })).toBeVisible()
    expect(screen.getByRole('combobox', { name: 'Board' })).toHaveTextContent('Default')
    await act(async () => { write.reject(refusal('Archive refused')); await Promise.resolve() })
    expect(await screen.findByRole('button', { name: 'Task A' })).toBeVisible()
    expect(screen.getByRole('combobox', { name: 'Board' })).toHaveTextContent('Other')
  })

  it('does not reread a deleted board detail after a confirmed archive', async () => {
    vi.mocked(api.fetchKanbanBoards).mockResolvedValue({ current: 'other', pinned: [], boards: [{ slug: 'default', name: 'Default', removable: false }, { slug: 'other', name: 'Other', removable: true }], read_only: false })
    vi.mocked(api.fetchKanbanInspection).mockResolvedValue(inspectionSnapshot([inspectionNode('other', 'A'), inspectionNode('default', 'D')]))
    const write = deferred<Awaited<ReturnType<typeof api.archiveKanbanBoard>>>()
    vi.mocked(api.archiveKanbanBoard).mockReturnValue(write.promise)
    const { qc } = renderPage()
    await choose('View', 'Relationships')
    await choose('Inspection scope', 'All boards')
    await userEvent.click(screen.getByRole('button', { name: 'Task A' }))
    await waitFor(() => expect(api.fetchKanbanTask).toHaveBeenCalledWith('other', 'A'))
    await userEvent.keyboard('{Escape}')
    const reads = vi.mocked(api.fetchKanbanTask).mock.calls.length
    await archiveCurrentBoard()
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Archive' }))
    vi.mocked(api.fetchKanbanBoards).mockResolvedValue({ current: 'default', pinned: [], boards: [{ slug: 'default', name: 'Default', removable: false }], read_only: false })
    vi.mocked(api.fetchKanbanInspection).mockResolvedValue(inspectionSnapshot([inspectionNode('default', 'D')]))
    await act(async () => { write.resolve({ current: 'default', result: {}, read_only: false }); await Promise.resolve() })
    expect(api.fetchKanbanTask).toHaveBeenCalledTimes(reads)
    expect(qc.getQueriesData({ queryKey: ['kanban', 'board', 'other'] })).toEqual([])
    expect(qc.getQueriesData({ queryKey: ['kanban', 'inspection', 'other'] })).toEqual([])
  })

})

describe('TAL-1851: pinned board tabs', () => {
  it('pins at once, rolls a refused save back, switches via a tab, and reorders without switching', async () => {
    const confirmed = { current: 'default', boards: [{ slug: 'default', name: 'Default', removable: false }, { slug: 'other', name: 'Other', removable: true }], pinned: ['other'], read_only: false }
    vi.mocked(api.fetchKanbanBoards).mockResolvedValue(confirmed)
    const write = deferred<Awaited<ReturnType<typeof api.saveSettings>>>()
    vi.mocked(api.saveSettings).mockReturnValue(write.promise)
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Board actions' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Pin board' }))
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['Other', 'Default'])
    await act(async () => { write.reject(refusal('Pins refused')); await Promise.resolve() })
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Default' })).toBeNull())
    expect(toast).toHaveBeenCalledWith('Pins refused', 4000, 'error')

    vi.mocked(api.saveSettings).mockImplementation(patch => { confirmed.pinned = patch.kanban_pinned_boards ?? []; return Promise.resolve({}) })
    await userEvent.click(screen.getByRole('button', { name: 'Board actions' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Pin board' }))
    await waitFor(() => expect(confirmed.pinned).toEqual(['other', 'default']))
    vi.mocked(api.switchKanbanBoard).mockImplementation(slug => { confirmed.current = slug; return Promise.resolve({ current: slug, read_only: false }) })
    await userEvent.click(screen.getByRole('tab', { name: 'Other' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Other' })).toHaveAttribute('aria-selected', 'true'))
    expect(api.switchKanbanBoard).toHaveBeenCalledWith('other')
    vi.mocked(api.switchKanbanBoard).mockClear()
    await userEvent.keyboard('{Alt>}{ArrowRight}{/Alt}')
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['Default', 'Other'])
    expect(screen.getByRole('tab', { name: 'Other' })).toHaveFocus()
    expect(screen.getByRole('tab', { name: 'Other' })).toHaveAttribute('aria-selected', 'true')
    expect(api.switchKanbanBoard).not.toHaveBeenCalled()
    await waitFor(() => expect(confirmed.pinned).toEqual(['default', 'other']))
    const data = new Map<string, string>()
    const dataTransfer = { setData: (key: string, value: string) => data.set(key, value), getData: (key: string) => data.get(key) ?? '' }
    fireEvent.dragStart(screen.getByRole('tab', { name: 'Other' }), { dataTransfer })
    fireEvent.drop(screen.getByRole('tab', { name: 'Default' }), { dataTransfer })
    await waitFor(() => expect(confirmed.pinned).toEqual(['other', 'default']))
    expect(api.switchKanbanBoard).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Board actions' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Unpin board' }))
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Other' })).toBeNull())
  })
})

describe('a task has an address (TAL-2327)', () => {
  /** The Kanban route at `path`, as the app mounts it under its layout. */
  async function renderRoute(path: string) {
    const qc = testQueryClient()
    const root = createRootRoute({ component: () => <QueryClientProvider client={qc}><Outlet /></QueryClientProvider> })
    const app = createRoute({ getParentRoute: () => root, id: '_app' })
    const kanban = createRoute({ getParentRoute: () => app, path: 'kanban', validateSearch: KanbanSearchSchema, component: KanbanRoute })
    const router = createRouter({ routeTree: root.addChildren([app.addChildren([kanban])]), history: createMemoryHistory({ initialEntries: [path] }) })
    await router.load()
    render(<RouterProvider router={router} />)
    return router
  }

  it('opens the task the address names, and closing it removes it from the address', async () => {
    const router = await renderRoute('/kanban?task=B')
    expect(await within(await screen.findByRole('dialog')).findByText('Task B')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(router.state.location.search).toEqual({})
  })

  it('writes an opened task and its board to the address', async () => {
    const router = await renderRoute('/kanban')
    await openTask('A')
    expect(router.state.location.search).toEqual({ board: 'default', task: 'A' })
  })

  it('switches to the board a task link names before opening its task', async () => {
    let current = 'default'
    vi.mocked(api.fetchKanbanBoards).mockImplementation(() => Promise.resolve({ current, pinned: [], boards: [{ slug: 'default', name: 'Default', removable: false }, { slug: 'other', name: 'Other', removable: true }], read_only: false }))
    vi.mocked(api.switchKanbanBoard).mockImplementation((slug) => { current = slug; return Promise.resolve({ current: slug, read_only: false }) })
    vi.mocked(api.fetchKanbanBoard).mockImplementation((slug) => Promise.resolve(slug === 'other' ? snapshot([task('C')]) : snapshot()))
    await renderRoute('/kanban?board=other&task=C')
    expect(await within(await screen.findByRole('dialog')).findByText('Task C')).toBeInTheDocument()
    expect(api.switchKanbanBoard).toHaveBeenCalledTimes(1)
    expect(api.switchKanbanBoard).toHaveBeenCalledWith('other')
  })

  it('opens a linked task the board does not show, such as an archived one, by reading it on its own', async () => {
    vi.mocked(api.fetchKanbanTask).mockImplementation((_board, id) => Promise.resolve({ task: task(String(id), 'archived'), links: { parents: [], children: [] }, link_tasks: [], last_card_action: null }))
    await renderRoute('/kanban?task=Z')
    expect(await within(await screen.findByRole('dialog')).findByText('Task Z')).toBeInTheDocument()
  })

  it('switches back to a task link\'s board after the page left it for another board', async () => {
    let current = 'default'
    vi.mocked(api.fetchKanbanBoards).mockImplementation(() => Promise.resolve({ current, pinned: [], boards: [{ slug: 'default', name: 'Default', removable: false }, { slug: 'other', name: 'Other', removable: true }], read_only: false }))
    vi.mocked(api.switchKanbanBoard).mockImplementation((slug) => { current = slug; return Promise.resolve({ current: slug, read_only: false }) })
    vi.mocked(api.fetchKanbanBoard).mockImplementation((slug) => Promise.resolve(slug === 'other' ? snapshot([task('C')]) : snapshot()))
    const router = await renderRoute('/kanban?board=other&task=C')
    await within(await screen.findByRole('dialog')).findByText('Task C')
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await choose('Board', 'Default')
    await screen.findByRole('button', { name: /^Task A\b/ })
    await act(async () => { await router.navigate({ to: '/kanban', search: { board: 'other', task: 'C' } }) })
    expect(await within(await screen.findByRole('dialog')).findByText('Task C')).toBeInTheDocument()
    expect(vi.mocked(api.switchKanbanBoard).mock.calls.map(([slug]) => slug)).toEqual(['other', 'default', 'other'])
  })
})
