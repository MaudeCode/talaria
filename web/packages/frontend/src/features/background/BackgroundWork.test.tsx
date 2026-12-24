import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import type { BackgroundTask } from '@maudecode/talaria-web-contracts'

vi.mock(import('../../api/endpoints'), () => ({
  fetchBackgroundTasks: vi.fn(),
  fetchBackgroundResult: vi.fn(),
  dismissBackgroundTask: vi.fn(),
  stopBackgroundTask: vi.fn(),
  steerBackgroundTask: vi.fn(),
}))
import * as api from '../../api/endpoints'
import { AgentsPage } from './AgentsPage'
import { BackgroundWorkCard, useBackgroundTasks } from './BackgroundWork'
import { ApiError } from '../../schemas/common'
import { ToolCard, type ToolCardData } from '../chat/blocks/ToolCard'
import { testQueryClient } from '../../test/fixtures'

const task = (overrides: Partial<BackgroundTask>): BackgroundTask => ({
  task_id: 't', kind: 'background_command', status: 'running', title: 'summarize repo', started_at: 1, updated_at: 2, completed_at: null,
  result_available: false, child_sessions: [], exit_code: null, agents: null, pinned: true, dismissible: false, active: true, ...overrides,
})

function Card({ sessionId }: { sessionId: string }) {
  const tasks = useBackgroundTasks(sessionId).data?.tasks ?? []
  return <BackgroundWorkCard sessionId={sessionId} tasks={tasks} />
}

function renderCard() {
  const qc = testQueryClient()
  render(<QueryClientProvider client={qc}><Card sessionId="sess-1" /></QueryClientProvider>)
}

beforeEach(() => {
  vi.mocked(api.fetchBackgroundTasks).mockReset()
  vi.mocked(api.fetchBackgroundResult).mockReset()
  vi.mocked(api.dismissBackgroundTask).mockReset()
})

describe('Background work card (TAL-372)', () => {
  it('lists only the work the server pins, with each status and the subagent counts', async () => {
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 'sess-1', agent_available: true, pinned_count: 4, tasks: [
      task({ task_id: 'd1', kind: 'delegation', status: 'attention', title: 'Fix CI' }),
      task({ task_id: 'd2', kind: 'delegation', status: 'running', title: '2 subagents: Docs; Tests', agents: { total: 2, completed: 1, failed: 0, running: 1 } }),
      task({ task_id: 'p1', kind: 'process', status: 'unknown', title: 'make test' }),
      task({ task_id: 'f1', kind: 'process', status: 'failed', title: 'Broke' }),
      task({ task_id: 'old', kind: 'delegation', status: 'completed', title: 'Done long ago', pinned: false }),
    ] })
    renderCard()
    const card = within(await screen.findByRole('region', { name: 'Background work' }))
    expect(card.getByText('Fix CI').closest('li')).toHaveAttribute('data-status', 'attention')
    expect(card.getByText('Needs attention')).toBeInTheDocument()
    expect(card.getByText('1 of 2 done')).toBeInTheDocument()
    expect(card.getByText('Status unknown')).toBeInTheDocument()
    expect(card.getByText('Failed')).toBeInTheDocument()
    expect(card.queryByText('Done long ago')).not.toBeInTheDocument()
    expect(card.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument()
  })

})

describe('Subagent waiting for a slot (TAL-3370)', () => {
  it('reads as waiting, not running, and can be stopped from the card and the Agents page', async () => {
    const tasks = [
      task({ task_id: 'queued', kind: 'delegation', title: 'Read the docs', waiting: true, started_at: null, can_stop: true }),
      task({ task_id: 'live', kind: 'delegation', title: 'Read the logs', can_stop: true }),
    ]
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 'sess-1', agent_available: true, pinned_count: 2, tasks })
    render(<QueryClientProvider client={testQueryClient()}><Card sessionId="sess-1" /><AgentsPage sessionId="sess-1" active /></QueryClientProvider>)
    for (const list of [await screen.findByRole('region', { name: 'Background work' }), await screen.findByRole('list', { name: 'Agents' })]) {
      const row = (title: string) => within(within(list).getByText(title).closest('li')!)
      expect(row('Read the docs').getByText('Waiting')).toBeInTheDocument()
      expect(row('Read the docs').queryByText('Running')).not.toBeInTheDocument()
      expect(row('Read the docs').getByRole('button', { name: 'Stop' })).toBeEnabled()
      expect(row('Read the logs').getByText('Running')).toBeInTheDocument()
    }
  })
})

describe('Delegation row (TAL-372)', () => {
  const call: ToolCardData = { id: 'c1', name: 'delegate_task', kind: 'delegate', target: '', args: {}, preview: null, done: true, isError: false, duration: null, costUsd: null, resultView: null }
  it('shows the server\'s counts for the work it started, in place', () => {
    const { rerender } = render(<ToolCard call={{ ...call, background: { task_ids: ['a-1', 'a-2'], status: 'running', agents: { total: 3, completed: 0, failed: 0, running: 3 } } }} />)
    expect(screen.getByText('0 of 3 done')).toHaveAttribute('data-background-status', 'running')
    rerender(<ToolCard call={{ ...call, background: { task_ids: ['a-1', 'a-2'], status: 'completed', agents: { total: 3, completed: 2, failed: 1, running: 0 } } }} />)
    expect(screen.getByText('2 of 3 done · 1 failed')).toBeInTheDocument()
    rerender(<ToolCard call={{ ...call, background: { task_ids: ['a-1'], status: 'unknown', agents: { total: 1, completed: 0, failed: 0, running: 1 } } }} />)
    expect(screen.getByText('Status unknown · 0 of 1 done')).toBeInTheDocument()
  })
})


it('shows Stop failures without inventing a terminal state', async () => {
  vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 'sess-1', agent_available: true, pinned_count: 1, tasks: [task({ kind: 'delegation', can_stop: true })] })
  vi.mocked(api.stopBackgroundTask).mockRejectedValue(new Error('Could not interrupt subagent'))
  renderCard()
  await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not interrupt subagent')
  expect(document.querySelector('[data-task-id="t"]')).toHaveAttribute('data-status', 'running')
})

describe('Background dismiss (TAL-1179)', () => {
  it('removes a dismissed result at once and brings it back when refused', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 'sess-1', agent_available: true, pinned_count: 1, tasks: [task({ task_id: 'done', status: 'completed', title: 'Finished work', active: false, dismissible: true })] })
    vi.mocked(api.dismissBackgroundTask).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    renderCard()
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Finished work')).toBeNull()
    refuse(new ApiError({ kind: 'http', status: 409, path: '/x', message: 'Busy' }))
    expect(await screen.findByText('Finished work')).toBeInTheDocument()
  })
})

describe('Steer an owner subagent (TAL-1336)', () => {
  beforeEach(() => {
    vi.mocked(api.steerBackgroundTask).mockReset()
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 'sess-1', agent_available: true, owner_work: 'available', pinned_count: 2, tasks: [
      task({ task_id: 'resident', kind: 'delegation', title: 'Read the logs', can_stop: true, can_steer: true }),
      task({ task_id: 'rebuilt', kind: 'delegation', title: 'Check the tests', can_stop: false, can_steer: false }),
    ] })
  })

  it('offers exactly the row\'s controls on right-click, and nothing on a row without any', async () => {
    renderCard()
    const row = (await screen.findByText('Read the logs')).closest('li')!
    fireEvent.contextMenu(row)
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual(['Stop', 'Steer'])
    await userEvent.click(screen.getByRole('menuitem', { name: 'Steer' }))
    expect(await screen.findByRole('textbox', { name: 'Message for this agent' })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    fireEvent.contextMenu(screen.getByText('Check the tests').closest('li')!)
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0)
  })

  it('keeps the message and says so when the agent did not take it', async () => {
    vi.mocked(api.steerBackgroundTask).mockResolvedValue({ outcome: 'rejected' })
    renderCard()
    await userEvent.click(await screen.findByRole('button', { name: 'Steer' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Message for this agent' }), 'Stop early')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The agent didn’t take the message.')
    expect(screen.getByRole('textbox', { name: 'Message for this agent' })).toHaveValue('Stop early')
  })
})
