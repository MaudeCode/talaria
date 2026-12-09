import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import fixture from '../../../../../../contracts/fixtures/web-native-todos.json'
import { ChatTaskList, TodosPage } from './TodosPage'
import { TodoStateSchema, type Session } from '@maudecode/talaria-web-contracts'
import { sessionFixture } from '../../test/fixtures'

// The slice of the transcript hook the page reads.
const useTranscript = vi.hoisted(() => vi.fn<(sessionId: string | null) => { session: Session | null | undefined; query: { isError: boolean; isPending: boolean } }>())
vi.mock('../chat/useTranscript', () => ({ useTranscript }))
vi.mock('../../shell/AppShell', () => ({ HubPage: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }))
vi.mock(import('@tanstack/react-router'), async (original) => ({
  ...await original(),
  Link: (({ to, params, children, className }: { to: string; params?: { sessionId: string }; children: React.ReactNode; className?: string }) => <a href={to.replace('$sessionId', params?.sessionId ?? '')} className={className}>{children}</a>) as never,
}))

const loaded = (session: Session) => useTranscript.mockReturnValue({ session, query: { isError: false, isPending: false } })

// TAL-2090: the page names the chat its list comes from, and says what to do when there is none.
it('names the chat whose server display items it lists, in server order', () => {
  loaded(sessionFixture({ session_id: 'native', title: 'Owner plan', todo_state: TodoStateSchema.parse({ ...fixture.owner, ...fixture.public, todos: [{ id: 'wrong', content: 'Private raw variant', status: 'pending' }] }) }))
  render(<TodosPage sessionId="native" />)
  expect(screen.getByRole('link', { name: 'Owner plan' })).toHaveAttribute('href', '/session/native')
  const rows = within(screen.getByRole('list', { name: 'Current task list' })).getAllByRole('listitem')
  expect(rows.map((r) => r.textContent)).toEqual(['Owner taskWorking', '✓Finished taskDone'])
  expect(screen.getByText('Finished task')).toHaveClass('line-through')
  expect(screen.queryByText('Private raw variant')).not.toBeInTheDocument()
})

it('names the chat and says it has no list when the server sends no display items', () => {
  loaded(sessionFixture({ session_id: 'native', title: 'Owner plan', todo_state: TodoStateSchema.parse({ ...fixture.public, display_items: [], total_count: 0 }) }))
  render(<TodosPage sessionId="native" />)
  expect(screen.getByRole('link', { name: 'Owner plan' })).toHaveAttribute('href', '/session/native')
  expect(screen.getByText('This chat has no task list yet.')).toBeVisible()
  expect(screen.queryByRole('list')).not.toBeInTheDocument()
})

it('points to the chat page when no chat is stored', () => {
  useTranscript.mockReturnValue({ session: undefined, query: { isError: false, isPending: true } })
  render(<TodosPage sessionId={null} />)
  expect(screen.getByRole('link', { name: 'Open a chat to see its task list.' })).toHaveAttribute('href', '/')
})

// TAL-1122: the chat strip names the server's progress, opens its rows from the keyboard, and goes when the list is cleared.
it('shows the chat strip closed with the server progress, opens it from the keyboard, and drops it when the list empties', async () => {
  const state = TodoStateSchema.parse(fixture.public)
  const { rerender } = render(<ChatTaskList state={state} />)
  const header = screen.getByRole('button', { name: 'Todos 1 of 2 done' })
  expect(header).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('list')).not.toBeInTheDocument()
  header.focus()
  await userEvent.keyboard('{Enter}')
  expect(header).toHaveAttribute('aria-expanded', 'true')
  expect(within(screen.getByRole('list', { name: 'Current task list' })).getAllByRole('listitem').map((r) => r.textContent)).toEqual(['Owner taskWorking', '✓Finished taskDone'])
  rerender(<ChatTaskList state={{ ...state, display_items: [], total_count: 0 }} />)
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
})
