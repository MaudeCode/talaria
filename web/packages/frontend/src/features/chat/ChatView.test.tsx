import type { FunctionComponent, MemoExoticComponent, NamedExoticComponent } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OwnerAttachment } from '@maudecode/talaria-web-contracts'
import type { VisibleMessage } from './useTranscript'
import { keys } from '../../api/queryKeys'
import { sessionFixture, testQueryClient } from '../../test/fixtures'
import { dispatch, resetStreamStoreForTests } from '../../stream/store'
import { resetConnectionsForTests } from '../../stream/connection'
import { ApiError } from '../../schemas/common'
import { stubAnimate } from '../../test/animate'
import { ChatPage } from './ChatPage'
import { Toaster } from '../toast/Toaster'
import { takeOpenCheckpointsRequest } from '../workspace/openCheckpointsRequest'
import { setSidePanelOpen } from '../../shell/useShellState'

const { renders, navigate, composer, chatRenders, sidePanel, references, search, projects } = vi.hoisted(() => ({ renders: vi.fn(), navigate: vi.fn(), composer: vi.fn(), chatRenders: vi.fn(), sidePanel: vi.fn(), references: vi.fn(), search: vi.fn((): Record<string, string> => ({})), projects: vi.fn((): { data?: unknown } => ({})) }))
vi.mock('@tanstack/react-router', async (original) => ({ ...await original(), useNavigate: () => navigate, useSearch: () => search() }))
vi.mock('../../shell/AppShell', () => ({ MAIN_VIEW: '' }))
vi.mock('../../app/bootstrap', async (original) => {
  const bootstrap = { profile: { name: 'default' }, assistant_name: 'Assistant', features: {}, auth: { can_manage_server: true } }
  // ChatView is the only caller here (the Composer is mocked), so each call is one ChatView render.
  return { ...await original(), useBootstrap: () => { chatRenders(); return bootstrap } }
})
vi.mock('../../app/queries', () => ({ useSettingsQuery: () => ({ data: { auto_scroll_follow: false } }), useProjectsQuery: () => projects(), useWorkspacesQuery: () => ({ data: { workspaces: [] } }), useExecutionModesQuery: () => ({ data: { modes: [{ mode: 'normal', can_reference: true }, { mode: 'safe', can_reference: false }, { mode: 'ignore_config', can_reference: false }] } }) }))
vi.mock('../composer/Composer', () => ({ Composer: (props: unknown) => { composer(props); return null } }))
vi.mock('../sessions/SessionReferences', () => ({ SessionReferences: (props: { onChange?: (refs: unknown[]) => void }) => { references(props); return props.onChange ? <button>Reference selector</button> : null } }))
// Count side panel renders inside the real export's memo boundary, if it has one.
vi.mock('./ChatSidePanel', async (original) => {
  const { ChatSidePanel } = await original<typeof import('./ChatSidePanel')>()
  const body = () => { sidePanel(); return null }
  return { ChatSidePanel: typeof ChatSidePanel === 'function' ? body : { ...(ChatSidePanel as object), type: body } }
})
vi.mock('./useMarkViewed', () => ({ useMarkViewed: () => undefined }))
vi.mock('../presence/presence', () => ({ setWatchingRun: vi.fn() }))
vi.mock('../toast/toast', async (original) => ({ ...await original(), showToast: vi.fn() }))
vi.mock(import('../../api/endpoints'), async (original) => {
  const { agentHealth, clarifyPending, contractOutput: out } = await import('../../test/responses')
  return {
    ...await original(),
    fetchSession: vi.fn(),
    newSession: vi.fn(),
    fetchSessionYolo: vi.fn(() => Promise.resolve(out('session.yoloGet', { yolo_enabled: false }))),
    fetchReasoning: vi.fn(() => Promise.resolve(out('reasoning.get', { reasoning_effort: null }))),
    fetchClarifyPending: () => Promise.resolve(clarifyPending()),
    fetchAgentHealth: () => Promise.resolve(agentHealth()),
    branchSession: vi.fn(() => Promise.resolve(out('session.branch', { session_id: 'branched', title: 'Branched', parent_session_id: 'memo-chat' }))),
    clearSession: vi.fn(), undoSession: vi.fn(), setSessionToolsets: vi.fn(), setSessionYolo: vi.fn(), setReasoningEffort: vi.fn(), setPersonality: vi.fn(), fetchPersonalities: vi.fn(), ownerAction: vi.fn(), updateSession: vi.fn(), modelCommand: vi.fn(),
  }
})
// Probe the real row bodies inside their existing React.memo boundary, without a production test prop.
vi.mock('./MessageRow', async (original) => {
  const rows = await original<typeof import('./MessageRow')>()
  function probe<P extends { row: VisibleMessage }>(row: NamedExoticComponent<P>) {
    const component = row as unknown as MemoExoticComponent<FunctionComponent<P>>
    const body = component.type
    return { ...component, type: (props: P) => { renders(props.row.key); return body(props) } }
  }
  return { ...rows, UserMessageRow: probe(rows.UserMessageRow), AssistantMessageRow: probe(rows.AssistantMessageRow) }
})

const { ChatView } = await import('./ChatView')
const { showToast } = await import('../toast/toast')
const api = await import('../../api/endpoints')
const { setWatchingRun } = await import('../presence/presence')

beforeEach(() => {
  vi.clearAllMocks()
  search.mockReturnValue({})
  projects.mockReturnValue({})
  resetStreamStoreForTests()
})
afterEach(() => { resetConnectionsForTests() })

function chat(streaming = true) {
  const session = sessionFixture({ session_id: 'memo-chat', messages: [
    { message_id: '1', role: 'user', content: 'Persisted question' },
    { message_id: '2', role: 'assistant', content: 'Persisted answer' },
  ] })
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  if (streaming) dispatch({ type: 'start', sessionId: session.session_id, streamId: 'live-run', turnId: null, userMessageId: null, userText: 'Next question', now: Date.now() })
  const view = render(<QueryClientProvider client={qc}><ChatView sessionId={session.session_id} /></QueryClientProvider>)
  return { ...view, qc, session }
}

it.each([{ cached: true, reduced: false }, { cached: false, reduced: false }, { cached: true, reduced: true }])('settles only switched transcripts, cached=$cached reduced=$reduced', async ({ cached, reduced }) => {
  const motion = stubAnimate({ reduced })
  const qc = testQueryClient({ staleTime: Infinity })
  const make = (id: string) => sessionFixture({ session_id: id, title: id, messages: Array.from({ length: 6 }, (_, i) => ({ message_id: String(i), role: 'user' as const, content: `${id} message ${i}` })) })
  qc.setQueryData(keys.sessions.detail('first'), { session: make('first') })
  qc.setQueryData(keys.sessions.detail('third'), { session: make('third') })
  if (cached) qc.setQueryData(keys.sessions.detail('second'), { session: make('second') })
  let resolve!: (value: { session: ReturnType<typeof make> }) => void
  vi.mocked(api.fetchSession).mockImplementation(() => new Promise((done) => { resolve = done }))
  const rects = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 100, left: 0, right: 500, width: 500, height: 100 } as DOMRect)
  const renderPage = (id: string | null) => <QueryClientProvider client={qc}><ChatPage sessionId={id} /></QueryClientProvider>
  const view = render(renderPage('first'))
  try {
    await screen.findByText('first message 5')
    expect(motion.calls).toHaveLength(0)
    view.rerender(renderPage('second'))
    if (!cached) {
      expect(view.container.querySelector('[data-message-key]')).toBeNull()
      expect(view.container.querySelector('.transcript-skeleton')).not.toBeNull()
      // The skeleton's loading status sits inside the transcript, where the rows will land.
      expect(within(view.container.querySelector<HTMLElement>('#messages')!).getByRole('status')).toHaveTextContent('Loading conversation…')
      await act(async () => { resolve({ session: make('second') }); await Promise.resolve() })
    }
    await screen.findByText('second message 5')
    const enters = motion.calls.filter((c) => c.el.matches('.msg-row') && 'transform' in (c.keyframes[0] ?? {}))
    if (reduced) expect(motion.calls).toHaveLength(0)
    else {
      expect(enters.map((c) => c.el.textContent)).toEqual([2, 3, 4, 5].map((i) => expect.stringContaining(`second message ${i}`)))
      expect(enters.map((c) => c.options.delay)).toEqual([40, 80, 120, 160])
      expect(enters[0]?.keyframes).toEqual([{ transform: 'translateY(10px)' }, { transform: 'none' }])
      expect(motion.calls.filter((c) => c.el.matches('.msg-row') && 'opacity' in (c.keyframes[0] ?? {}))).toHaveLength(4)
    }
    view.rerender(renderPage('third'))
    await screen.findByText('third message 5')
    expect(screen.queryByText('second message 5')).toBeNull()
    for (const enter of enters) expect(enter.animation.cancel).toHaveBeenCalled()
    view.rerender(renderPage(null))
    const count = motion.calls.length
    view.rerender(renderPage('first'))
    expect(motion.calls).toHaveLength(count)
  } finally { view.unmount(); rects.mockRestore(); motion.restore(); vi.unstubAllGlobals() }
})

it.each(['safe', 'ignore_config'])('clears draft references and hides selection when switching to %s', async (mode) => {
  const qc = testQueryClient()
  render(<QueryClientProvider client={qc}><ChatView sessionId={null} /></QueryClientProvider>)
  await screen.findByRole('button', { name: 'Reference selector' })
  act(() => { references.mock.lastCall![0].onChange([{ session_id: 'earlier', tip_session_id: 'earlier', profile: 'default', title: 'Earlier chat' }]) })
  expect(composer.mock.lastCall![0].pendingChoices.source_references).toHaveLength(1)
  act(() => { composer.mock.lastCall![0].onExecutionModeChange(mode) })
  expect(composer.mock.lastCall![0].pendingChoices.source_references).toEqual([])
  expect(screen.queryByRole('button', { name: 'Reference selector' })).not.toBeInTheDocument()
})

it('starts a project quick-create on the project defaults and sends only the user picks (TAL-1032)', async () => {
  search.mockReturnValue({ project: 'p1' })
  projects.mockReturnValue({ data: { projects: [{ project_id: 'p1', name: 'Proj', workspaces: ['/w/beta'], default_workspace: '/w/beta', model: 'gemini-2.5-flash', model_provider: 'gemini', model_option_id: '@gemini:gemini-2.5-flash' }] } })
  vi.mocked(api.newSession).mockImplementation(() => Promise.resolve({ session: sessionFixture({ session_id: 'created' }) }))
  const qc = testQueryClient()
  render(<QueryClientProvider client={qc}><ChatView sessionId={null} /></QueryClientProvider>)
  await waitFor(() => expect(composer).toHaveBeenCalled())
  expect(composer.mock.lastCall![0].pendingChoices).toMatchObject({ workspace: '/w/beta', model: '@gemini:gemini-2.5-flash', model_provider: 'gemini' })
  // The shown defaults are the server's; the request names the project and leaves its defaults to the server.
  await act(() => composer.mock.lastCall![0].onEnsureSession())
  expect(api.newSession).toHaveBeenLastCalledWith({ project_id: 'p1', profile: 'default', worktree: false })
  act(() => { composer.mock.lastCall![0].onModelChange('@google:gemini-2.5-flash', 'google') })
  expect(composer.mock.lastCall![0].pendingChoices).toMatchObject({ workspace: '/w/beta', model: '@google:gemini-2.5-flash', model_provider: 'google' })
})

it('renders each persisted message once while three token frames update the live turn', async () => {
  const { container } = chat()
  await screen.findByText('Persisted answer')
  const persistedKeys = [...container.querySelectorAll('[data-message-key]:not([data-live-user])')].map((row) => row.getAttribute('data-message-key'))
  expect(persistedKeys).toHaveLength(2)
  for (const [index, text] of ['First', ' second', ' third'].entries()) {
    act(() => dispatch({ type: 'event', sessionId: 'memo-chat', streamId: 'live-run', event: { event: 'token', data: { text } }, lastEventId: `live-run:${index + 1}`, now: Date.now() }))
    await screen.findByText(['First', 'First second', 'First second third'][index]!)
  }
  expect(Object.fromEntries(persistedKeys.map((key) => [key, renders.mock.calls.filter(([rendered]) => rendered === key).length]))).toEqual(Object.fromEntries(persistedKeys.map((key) => [key, 1])))
})

const token = (text: string, seq: number) => act(() => dispatch({ type: 'event', sessionId: 'memo-chat', streamId: 'live-run', event: { event: 'token', data: { text } }, lastEventId: `live-run:${seq}`, now: Date.now() }))

it('streams 20 token frames into the live row alone, rendering neither ChatView, the side panel nor a settled row (TAL-1388)', async () => {
  chat()
  await screen.findByText('Persisted answer')
  token('First', 1)
  await screen.findByText('First')
  for (const probe of [chatRenders, sidePanel, renders]) probe.mockClear()
  let text = 'First'
  for (let seq = 2; seq <= 21; seq++) {
    token(` t${seq}`, seq)
    text += ` t${seq}`
    await screen.findByText(text)
  }
  expect(chatRenders).not.toHaveBeenCalled()
  expect(sidePanel).not.toHaveBeenCalled()
  expect(renders).not.toHaveBeenCalled()
})

it('renders ChatView for a turn-state frame without rendering the side panel again (TAL-1388)', async () => {
  chat()
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(sidePanel).toHaveBeenCalled())
  for (const probe of [chatRenders, sidePanel]) probe.mockClear()
  act(() => dispatch({ type: 'event', sessionId: 'memo-chat', streamId: 'live-run', event: { event: 'tool', data: { id: 'call-1', name: 'terminal' } }, lastEventId: 'live-run:1', now: Date.now() }))
  await waitFor(() => expect(chatRenders).toHaveBeenCalled())
  expect(sidePanel).not.toHaveBeenCalled()
})

it('re-renders no settled row when a notices frame updates the cached session (TAL-1388)', async () => {
  const { qc, session } = chat(false)
  await screen.findByText('Persisted answer')
  renders.mockClear()
  chatRenders.mockClear()
  // The cache write the stream's `notices` frame makes (stream/connection.ts).
  const notices = [{ key: 'n1', level: 'info' as const, text: 'Heads up', expires_at: null }]
  act(() => { qc.setQueryData<{ session: typeof session }>(keys.sessions.detail(session.session_id), (old) => (old ? { ...old, session: { ...old.session, notices } } : old)) })
  await waitFor(() => expect(chatRenders).toHaveBeenCalled())
  expect(renders).not.toHaveBeenCalled()
})

it('locks sending and shows the server restart state on a gateway-owned session', async () => {
  const owner = { state: 'attached' as const, reason: null, restarting: true, can_submit: false, can_interrupt: true, can_attach: false, revision: 1, execution_generation: 1, admissions: [], queued_input_count: 0 }
  const session = sessionFixture({ session_id: 'owner-chat', read_only: true, owner_attachment: owner })
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  render(<QueryClientProvider client={qc}><ChatView sessionId={session.session_id} /></QueryClientProvider>)
  await waitFor(() => { expect(composer).toHaveBeenLastCalledWith(expect.objectContaining({ locked: true, notices: expect.arrayContaining([expect.objectContaining({ id: 'owner-restarting' })]) })) })
  act(() => { qc.setQueryData(keys.sessions.detail(session.session_id), { session: { ...session, owner_attachment: { ...owner, restarting: false, can_submit: true } } }) })
  await waitFor(() => { expect(composer).toHaveBeenLastCalledWith(expect.objectContaining({ locked: false })) })
  expect((composer.mock.lastCall?.[0] as { notices: { id: string }[] }).notices.some((notice) => notice.id === 'owner-restarting')).toBe(false)
})

it('updates row controls when the server changes read-only and branching capabilities', async () => {
  const { qc, session } = chat(false)
  expect(screen.getByRole('button', { name: 'Edit message' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Regenerate response' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Branch from here' }))
  await waitFor(() => expect(api.branchSession).toHaveBeenCalledWith('memo-chat', '1'))
  act(() => { qc.setQueryData(keys.sessions.detail(session.session_id), { session: { ...session, read_only: true, can_branch: false } }) })
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Edit message' })).not.toBeInTheDocument())
  expect(screen.queryByRole('button', { name: 'Regenerate response' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Branch from here' })).not.toBeInTheDocument()
  act(() => { qc.setQueryData(keys.sessions.detail(session.session_id), { session }) })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Edit message' })).toBeInTheDocument())
  expect(screen.getByRole('button', { name: 'Regenerate response' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Branch from here' })).toBeInTheDocument()
})

it('says why a branch was refused and reads the chat again', async () => {
  chat(false)
  vi.mocked(api.branchSession).mockRejectedValueOnce(new ApiError({ kind: 'http', status: 409, path: '/api/session/branch', message: 'This message is no longer in the chat.', body: {} }))
  const reads = vi.mocked(api.fetchSession).mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: 'Branch from here' }))
  await waitFor(() => expect(showToast).toHaveBeenCalledWith('This message is no longer in the chat.', 4000, 'error'))
  await waitFor(() => expect(vi.mocked(api.fetchSession).mock.calls.length).toBeGreaterThan(reads))
})

interface ComposerProps { onModelChange: (model: string, provider: string | null) => void; session: { model?: string | null; enabled_toolsets?: string[] | null; personality?: string | null; owner_attachment?: { admissions: { admission_id: string }[]; queued_input_count?: number } } | null; yolo: boolean; reasoning: string | null
  onToolsetsChange: (t: string[] | null) => void; onToggleYolo: () => void; onReasoningChange: (level: string | null) => void
  onLocalCommand: (name: string, args: string) => Promise<boolean | 'refused'>; onOwnerAction: (request: object) => Promise<void> }
const lastComposer = () => composer.mock.calls.at(-1)![0] as ComposerProps

it('reads and writes reasoning per chat, and a late answer never reaches the next chat (TAL-1647)', async () => {
  const chats = Object.fromEntries(['chat-a', 'chat-b'].map((id) => [id, sessionFixture({ session_id: id, model: 'claude-sonnet-4-6', model_provider: 'anthropic', messages: [{ message_id: '1', role: 'user', content: 'Persisted question' }, { message_id: '2', role: 'assistant', content: `Answer ${id}` }] })]))
  const stored: Record<string, string> = { 'chat-a': 'low', 'chat-b': 'high' }
  vi.mocked(api.fetchReasoning).mockImplementation((sid) => Promise.resolve({ reasoning_effort: stored[sid ?? ''] ?? null }))
  vi.mocked(api.fetchSession).mockImplementation((sid) => Promise.resolve({ session: chats[sid]! }))
  let answer!: (status: Awaited<ReturnType<typeof api.setReasoningEffort>>) => void
  vi.mocked(api.setReasoningEffort).mockReturnValue(new Promise((resolve) => { answer = resolve }))
  const qc = testQueryClient({ staleTime: Infinity })
  for (const session of Object.values(chats)) qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  try {
    const view = render(<QueryClientProvider client={qc}><ChatView sessionId="chat-a" /></QueryClientProvider>)
    await screen.findByText('Answer chat-a')
    await waitFor(() => expect(lastComposer().reasoning).toBe('low'))
    act(() => { lastComposer().onReasoningChange('medium') })
    await waitFor(() => expect(lastComposer().reasoning).toBe('medium'))
    expect(api.fetchReasoning).toHaveBeenCalledWith('chat-a', 'claude-sonnet-4-6', 'anthropic')
    expect(api.setReasoningEffort).toHaveBeenCalledWith('medium', 'claude-sonnet-4-6', 'anthropic', 'chat-a')
    view.rerender(<QueryClientProvider client={qc}><ChatView sessionId="chat-b" /></QueryClientProvider>)
    await screen.findByText('Answer chat-b')
    await waitFor(() => expect(lastComposer().reasoning).toBe('high'))
    stored['chat-a'] = 'medium'
    await act(async () => { answer({ reasoning_effort: 'medium' }); await Promise.resolve() })
    expect(lastComposer().reasoning).toBe('high')
    view.rerender(<QueryClientProvider client={qc}><ChatView sessionId="chat-a" /></QueryClientProvider>)
    await waitFor(() => expect(lastComposer().reasoning).toBe('medium'))
  } finally {
    vi.mocked(api.fetchReasoning).mockImplementation(() => Promise.resolve({ reasoning_effort: null }))
  }
})

it('shows a chat not created yet the profile default, under the key Settings writes (TAL-2078)', async () => {
  vi.mocked(api.fetchReasoning).mockResolvedValue({ reasoning_effort: 'high', effort_options: ['low', 'high'], supports_reasoning_effort: true })
  const qc = testQueryClient()
  try {
    render(<QueryClientProvider client={qc}><ChatView sessionId={null} /></QueryClientProvider>)
    await waitFor(() => expect(lastComposer().reasoning).toBe('high'))
    expect(api.fetchReasoning).toHaveBeenCalledWith(undefined, undefined, undefined)
    act(() => { qc.setQueryData(keys.reasoning(null, null, null), { reasoning_effort: 'low', effort_options: ['low', 'high'], supports_reasoning_effort: true }) })
    await waitFor(() => expect(lastComposer().reasoning).toBe('low'))
  } finally {
    vi.mocked(api.fetchReasoning).mockImplementation(() => Promise.resolve({ reasoning_effort: null }))
  }
})

it('reads a chat not created yet for the model it will start on, and follows a model pick (TAL-2078)', async () => {
  search.mockReturnValue({ project: 'p1' })
  projects.mockReturnValue({ data: { projects: [{ project_id: 'p1', name: 'Proj', workspaces: [], model: 'gemini-2.5-flash', model_provider: 'gemini', model_option_id: '@gemini:gemini-2.5-flash' }] } })
  vi.mocked(api.fetchReasoning).mockImplementation((_sid, model) => Promise.resolve(model === '@openai:gpt-6' ? { reasoning_effort: 'low', effort_options: ['low', 'xhigh'] } : { reasoning_effort: 'medium', effort_options: ['minimal', 'medium'] }))
  const qc = testQueryClient()
  try {
    render(<QueryClientProvider client={qc}><ChatView sessionId={null} /></QueryClientProvider>)
    await waitFor(() => expect(composer.mock.lastCall![0].reasoningLevels).toEqual(['minimal', 'medium']))
    expect(api.fetchReasoning).toHaveBeenCalledWith(undefined, '@gemini:gemini-2.5-flash', 'gemini')
    act(() => { composer.mock.lastCall![0].onModelChange('@openai:gpt-6', 'openai') })
    await waitFor(() => expect(composer.mock.lastCall![0].reasoningLevels).toEqual(['low', 'xhigh']))
    expect(lastComposer().reasoning).toBe('low')
  } finally {
    vi.mocked(api.fetchReasoning).mockImplementation(() => Promise.resolve({ reasoning_effort: null }))
  }
})

describe('an owner chat\'s reasoning level (TAL-1319)', () => {
  const owner: OwnerAttachment = { state: 'attached', reason: null, restarting: false, can_submit: true, can_interrupt: false, can_attach: false, revision: 2, execution_generation: 1, admissions: [], queued_input_count: 0 }
  const control = { reasoning_effort: 'high', supported_efforts: ['low', 'medium', 'high'], effort_options: ['low', 'medium', 'high'], supports_reasoning_effort: true, supports_thinking_toggle: true, actions: ['set' as const, 'reset' as const], deferred: null }
  const open = (attachment: OwnerAttachment) => {
    const session = sessionFixture({ session_id: 'owner-chat', read_only: true, owner_attachment: attachment, messages: [{ message_id: '1', role: 'assistant', content: 'Owner answer' }] })
    const qc = testQueryClient({ staleTime: Infinity })
    vi.mocked(api.fetchSession).mockResolvedValue({ session })
    qc.setQueryData(keys.sessions.detail(session.session_id), { session })
    render(<QueryClientProvider client={qc}><ChatView sessionId="owner-chat" /></QueryClientProvider>)
    return session
  }
  beforeEach(() => { vi.mocked(api.ownerAction).mockReset(); vi.mocked(api.setReasoningEffort).mockReset(); vi.mocked(api.fetchReasoning).mockClear() })
  const composerProps = () => lastComposer() as unknown as ComposerProps & { reasoning: string | null; reasoningLevels?: string[] }

  it('/reasoning takes the same path, and default resets', async () => {
    open({ ...owner, reasoning_control: control })
    vi.mocked(api.ownerAction).mockReturnValue(new Promise<never>(() => undefined))
    await waitFor(() => expect(composerProps().reasoning).toBe('high'))
    await act(async () => { await composerProps().onLocalCommand('reasoning', 'default') })
    await waitFor(() => expect(composerProps().reasoning).toBeNull())
    expect(api.ownerAction).toHaveBeenCalledWith(expect.objectContaining({ operation: 'reasoning', payload: { effort: null } }))
    expect(api.setReasoningEffort).not.toHaveBeenCalled()
  })

  it('rolls a refused pick back to the actual level', async () => {
    open({ ...owner, reasoning_control: control })
    let refuse!: (error: unknown) => void
    vi.mocked(api.ownerAction).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
    await waitFor(() => expect(composerProps().reasoning).toBe('high'))
    act(() => { composerProps().onReasoningChange('low') })
    await waitFor(() => expect(composerProps().reasoning).toBe('low'))
    await act(async () => { refuse(new ApiError({ kind: 'http', status: 409, path: '/api/chat/owner-action', message: 'The owning Agent refused the action', body: {} })); await Promise.resolve() })
    await waitFor(() => expect(composerProps().reasoning).toBe('high'))
    expect(showToast).toHaveBeenCalledWith('The owning Agent refused the action', 4000, 'error')
    expect(api.setReasoningEffort).not.toHaveBeenCalled()
  })

  it('an owner without the control leaves the server to refuse, and shows no profile level', async () => {
    open(owner)
    await waitFor(() => expect(lastComposer().session).not.toBeNull())
    expect(composerProps().reasoning).toBeNull()
    vi.mocked(api.setReasoningEffort).mockRejectedValue(new ApiError({ kind: 'http', status: 409, path: '/api/reasoning', message: 'Reasoning changes are unavailable for this conversation', body: {} }))
    act(() => { composerProps().onReasoningChange('low') })
    await waitFor(() => expect(api.setReasoningEffort).toHaveBeenCalled())
    expect(api.ownerAction).not.toHaveBeenCalled()
  })
})

it('rolls a refused YOLO change back and finishes /personality without waiting (TAL-1384)', async () => {
  let refuse!: (error: unknown) => void
  vi.mocked(api.setSessionYolo).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
  vi.mocked(api.setPersonality).mockReturnValue(new Promise<never>(() => undefined))
  chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(lastComposer().session).not.toBeNull())
  act(() => { lastComposer().onToggleYolo() })
  await waitFor(() => expect(lastComposer().yolo).toBe(true))
  expect(api.setSessionYolo).toHaveBeenCalledWith('memo-chat', true)
  await act(async () => { refuse(new ApiError({ kind: 'http', status: 403, path: '/x', message: 'Not allowed' })); await Promise.resolve() })
  await waitFor(() => expect(lastComposer().yolo).toBe(false))
  await expect(lastComposer().onLocalCommand('personality', 'pirate')).resolves.toBe(true)
  expect(api.setPersonality).toHaveBeenCalledWith('memo-chat', 'pirate')
})

const refusal = () => new ApiError({ kind: 'http', status: 400, path: '/x', message: 'Refused by the server' })

it.each([
  ['toolsets', () => vi.mocked(api.setSessionToolsets), (c: ComposerProps) => { c.onToolsetsChange(['web']) }, (c: ComposerProps) => c.session?.enabled_toolsets ?? null, ['web'], null, ['memo-chat', ['web']]],
  ['reasoning effort', () => vi.mocked(api.setReasoningEffort), (c: ComposerProps) => { c.onReasoningChange('high') }, (c: ComposerProps) => c.reasoning, 'high', null, null],
  ['/personality', () => vi.mocked(api.setPersonality), (c: ComposerProps) => { void c.onLocalCommand('personality', 'pirate') }, (c: ComposerProps) => c.session?.personality ?? null, 'pirate', null, ['memo-chat', 'pirate']],
] as const)('rolls a refused %s change back with the error (TAL-1384)', async (_, write, act_, shown, chosen, confirmed, sent) => {
  let refuse!: (error: unknown) => void
  write().mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
  chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(lastComposer().session).not.toBeNull())
  act(() => { act_(lastComposer()) })
  await waitFor(() => expect(shown(lastComposer())).toEqual(chosen))
  if (sent) expect(write()).toHaveBeenCalledWith(...sent)
  await act(async () => { refuse(refusal()); await Promise.resolve() })
  await waitFor(() => expect(shown(lastComposer())).toEqual(confirmed))
  expect(showToast).toHaveBeenCalledWith('Refused by the server', 4000, 'error')
})

it.each([
  ['listed', [{ name: 'pirate', description: 'Talk like a pirate' }, { name: 'calm', description: 'Calm helper' }], 'pirate · calm'],
  ['none configured', [], null],
] as const)('/personality alone lists the personalities and changes nothing: %s (TAL-612)', async (_, personalities, listed) => {
  vi.mocked(api.fetchPersonalities).mockResolvedValue({ personalities: [...personalities], autocomplete_names: personalities.map((p) => p.name) })
  const toasts = within(render(<Toaster />).container)
  chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(lastComposer().session).not.toBeNull())
  await expect(lastComposer().onLocalCommand('personality', '')).resolves.toBe(true)
  if (listed) expect(await toasts.findByText(listed)).toBeInTheDocument()
  else expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/^No personalities found/), 4000)
  expect(api.setPersonality).not.toHaveBeenCalled()
})

it('/model shows the server\'s parsed result at once and rolls a refused write back, never pinning its raw arguments (TAL-1814)', async () => {
  let refuse!: (error: unknown) => void
  vi.mocked(api.updateSession).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
  vi.mocked(api.modelCommand).mockResolvedValue({ model: 'profile-model', model_provider: 'profile-provider', owner_payload: { model: 'reset' } })
  chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(lastComposer().session).not.toBeNull())
  const before = lastComposer().session?.model
  await expect(lastComposer().onLocalCommand('model', 'reset')).resolves.toBe(true)
  await waitFor(() => expect(api.updateSession).toHaveBeenCalled())
  expect(api.updateSession).toHaveBeenCalledWith('memo-chat', { model: 'profile-model', model_provider: 'profile-provider' })
  expect(api.modelCommand).toHaveBeenCalledWith({ session_id: 'memo-chat', args: 'reset', current_model: before ?? null })
  await waitFor(() => expect(lastComposer().session?.model).toBe('profile-model'))
  await act(async () => { refuse(refusal()); await Promise.resolve() })
  await waitFor(() => expect(lastComposer().session?.model).toBe(before))
  expect(showToast).toHaveBeenCalledWith('Refused by the server', 4000, 'error')
})

it('/model on an unsaved chat asks about the chosen model and shows the answer (TAL-1814)', async () => {
  const qc = testQueryClient()
  render(<QueryClientProvider client={qc}><ChatView sessionId={null} /></QueryClientProvider>)
  await waitFor(() => expect(composer).toHaveBeenCalled())
  act(() => { lastComposer().onModelChange('chosen-model', 'first-provider') })
  await waitFor(() => expect(composer.mock.lastCall![0].pendingChoices).toMatchObject({ model: 'chosen-model' }))
  vi.mocked(api.modelCommand).mockResolvedValue({ model: 'chosen-model', model_provider: 'second-provider' })
  await act(async () => { await lastComposer().onLocalCommand('model', '--provider second-provider') })
  expect(api.modelCommand).toHaveBeenCalledWith({ args: '--provider second-provider', current_model: 'chosen-model' })
  await waitFor(() => expect(composer.mock.lastCall![0].pendingChoices).toMatchObject({ model: 'chosen-model', model_provider: 'second-provider' }))
  expect(api.updateSession).not.toHaveBeenCalled()
})

it('/model leaves the chat alone and hands the server\'s refusal to the composer (TAL-1814)', async () => {
  vi.mocked(api.modelCommand).mockRejectedValue(refusal())
  chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(lastComposer().session).not.toBeNull())
  await expect(lastComposer().onLocalCommand('model', 'reset --provider x')).rejects.toThrow('Refused by the server')
  expect(api.updateSession).not.toHaveBeenCalled()
})

it('rereads YOLO after an unknown outcome and shows what the server kept, without resending (TAL-1384)', async () => {
  vi.mocked(api.setSessionYolo).mockRejectedValue(new ApiError({ kind: 'network', path: '/x', message: 'Network down' }))
  chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(lastComposer().session).not.toBeNull())
  await waitFor(() => expect(api.fetchSessionYolo).toHaveBeenCalledTimes(1))
  vi.mocked(api.fetchSessionYolo).mockResolvedValue({ yolo_enabled: true })
  act(() => { lastComposer().onToggleYolo() })
  await waitFor(() => expect(api.fetchSessionYolo).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(lastComposer().yolo).toBe(true))
  expect(api.setSessionYolo).toHaveBeenCalledTimes(1)
  vi.mocked(api.fetchSessionYolo).mockResolvedValue({ yolo_enabled: false })
})

const yoloUnknown = "Couldn't confirm YOLO mode for this chat"

it.each([
  ['failed', new ApiError({ kind: 'network', path: '/x', message: 'Network down' })],
  ['was refused', new ApiError({ kind: 'http', status: 500, path: '/api/session/yolo', message: 'Agent unavailable', retryable: false })],
] as const)('/yolo sends nothing when the YOLO read %s (TAL-2551)', async (_, error) => {
  vi.mocked(api.fetchSessionYolo).mockRejectedValue(error)
  const { qc } = chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(qc.getQueryState(keys.yolo('memo-chat'))?.status).not.toBe('pending'))
  await expect(lastComposer().onLocalCommand('yolo', '')).resolves.toBe(true)
  expect(api.setSessionYolo).not.toHaveBeenCalled()
  expect(showToast).toHaveBeenCalledWith(yoloUnknown, 4000, 'error')
})

it('/yolo turns off a session the server reads as on (TAL-2551)', async () => {
  vi.mocked(api.fetchSessionYolo).mockResolvedValue({ yolo_enabled: true })
  vi.mocked(api.setSessionYolo).mockResolvedValue({ ok: true, yolo_enabled: false })
  chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(lastComposer().yolo).toBe(true))
  await expect(lastComposer().onLocalCommand('yolo', '')).resolves.toBe(true)
  expect(api.setSessionYolo).toHaveBeenCalledWith('memo-chat', false)
})

it('a late YOLO read of the previous session cannot toggle the next one (TAL-2551)', async () => {
  let answer!: (value: { yolo_enabled: boolean }) => void
  vi.mocked(api.fetchSessionYolo).mockImplementation((sid) => new Promise((done) => { if (sid === 'memo-chat') answer = done }))
  const { qc, rerender } = chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(api.fetchSessionYolo).toHaveBeenCalledWith('memo-chat'))
  qc.setQueryData(keys.sessions.detail('next-chat'), { session: sessionFixture({ session_id: 'next-chat', messages: [] }) })
  rerender(<QueryClientProvider client={qc}><ChatView sessionId="next-chat" /></QueryClientProvider>)
  await waitFor(() => expect(api.fetchSessionYolo).toHaveBeenCalledWith('next-chat'))
  act(() => { answer({ yolo_enabled: false }) })
  await waitFor(() => expect(qc.getQueryData(keys.yolo('memo-chat'))).toEqual({ yolo_enabled: false }))
  await expect(lastComposer().onLocalCommand('yolo', '')).resolves.toBe(true)
  expect(api.setSessionYolo).not.toHaveBeenCalled()
  expect(showToast).toHaveBeenCalledWith(yoloUnknown, 4000, 'error')
})

it('brings a refused owner-input discard back with the error, its count with it (TAL-1384, TAL-1531)', async () => {
  // The server's count differs from the rows it sent, so the composer can only show it by trusting the field.
  const owner: OwnerAttachment = { state: 'attached', reason: null, restarting: false, can_submit: true, can_interrupt: true, can_attach: false, revision: 1, execution_generation: 1,
    admissions: [{ admission_id: 'a1', sequence: 1, text: 'first', status: 'unknown', outcome: null, authority_epoch: 1, actions: ['retry', 'discard'], execution_generation: 1 }, { admission_id: 'a2', sequence: 2, text: 'second', status: 'queued', outcome: null, authority_epoch: 1, actions: ['cancel'], execution_generation: 1 }], queued_input_count: 5 }
  const session = sessionFixture({ session_id: 'owner-chat', owner_attachment: owner })
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  let refuse!: (error: unknown) => void
  vi.mocked(api.ownerAction).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
  render(<QueryClientProvider client={qc}><ChatView sessionId={session.session_id} /></QueryClientProvider>)
  await waitFor(() => expect(lastComposer().session?.owner_attachment?.admissions).toHaveLength(2))
  const result = lastComposer().onOwnerAction({ session_id: 'owner-chat', action: 'discard', admission_id: 'a1', execution_generation: 1 }).catch(() => 'refused')
  await waitFor(() => expect(lastComposer().session?.owner_attachment?.admissions.map((a) => a.admission_id)).toEqual(['a2']))
  expect(lastComposer().session?.owner_attachment?.queued_input_count).toBe(4)
  await act(async () => { refuse(refusal()); await Promise.resolve() })
  await waitFor(() => expect(lastComposer().session?.owner_attachment?.admissions.map((a) => a.admission_id)).toEqual(['a1', 'a2']))
  expect(lastComposer().session?.owner_attachment?.queued_input_count).toBe(5)
  await expect(result).resolves.toBe('refused')
  expect(showToast).toHaveBeenCalledWith('Refused by the server', 4000, 'error')
})

it('brings the last exchange back when /undo is refused (TAL-1384)', async () => {
  let refuse!: (error: unknown) => void
  vi.mocked(api.undoSession).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
  chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(lastComposer().session).not.toBeNull())
  const result = lastComposer().onLocalCommand('undo', '')
  await waitFor(() => expect(screen.queryByText('Persisted answer')).toBeNull())
  await act(async () => { refuse(refusal()); await Promise.resolve() })
  expect(await screen.findByText('Persisted answer')).toBeInTheDocument()
  expect(screen.getByText('Persisted question')).toBeInTheDocument()
  await expect(result).resolves.toBe('refused')
  expect(showToast).toHaveBeenCalledWith('Refused by the server', 4000, 'error')
})

/** TAL-2069: runs `/undo` against an answer naming `changed_files`, and returns the toasts it left. */
async function undoNaming(changed: string[]) {
  vi.mocked(api.undoSession).mockResolvedValue({ ok: true, removed_count: 2, removed_preview: 'Persisted question', changed_files: changed })
  act(() => { setSidePanelOpen(false) })
  const toasts = within(render(<Toaster />).container)
  chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(lastComposer().session).not.toBeNull())
  await act(async () => { await expect(lastComposer().onLocalCommand('undo', '')).resolves.toBe(true) })
  return toasts
}

it('names the files an /undo of a turn that wrote them left changed, with a way to Checkpoints (TAL-2069)', async () => {
  const toasts = await undoNaming(['notes.txt', 'src/app.ts'])
  expect(await toasts.findByText('The undone turns changed these files')).toBeInTheDocument()
  expect(toasts.getByText('notes.txt · src/app.ts')).toBeInTheDocument()
  fireEvent.click(toasts.getByRole('button', { name: 'Checkpoints' }))
  // The toast outlives the chat it names, so it opens that chat before asking for its Checkpoints page.
  await waitFor(() => expect(takeOpenCheckpointsRequest('memo-chat')).toEqual({ sessionId: 'memo-chat' }))
  expect(navigate).toHaveBeenCalledWith({ to: '/session/$sessionId', params: { sessionId: 'memo-chat' } })
  expect(screen.getByRole('button', { name: 'Side panel' })).toHaveAttribute('aria-pressed', 'true')
})

it('shows nothing extra after an /undo of a chat-only turn (TAL-2069)', async () => {
  const toasts = await undoNaming([])
  expect(toasts.queryByText('The undone turns changed these files')).toBeNull()
  expect(toasts.queryByRole('button', { name: 'Checkpoints' })).toBeNull()
})

it('brings the transcript back when /clear is refused (TAL-1384)', async () => {
  let refuse!: (error: unknown) => void
  vi.mocked(api.clearSession).mockReturnValue(new Promise<never>((_, reject) => { refuse = reject }))
  chat(false)
  await screen.findByText('Persisted answer')
  await waitFor(() => expect(lastComposer().session).not.toBeNull())
  const result = lastComposer().onLocalCommand('clear', '')
  await waitFor(() => expect(screen.queryByText('Persisted answer')).toBeNull())
  await act(async () => { refuse(new ApiError({ kind: 'http', status: 409, path: '/x', message: 'Busy' })); await Promise.resolve() })
  expect(await screen.findByText('Persisted answer')).toBeInTheDocument()
  await expect(result).resolves.toBe('refused')
})

it('reports a running turn in the open chat as watched, and clears it when the turn ends or the chat closes (TAL-1554)', async () => {
  const { unmount } = chat()
  await screen.findByText('Persisted answer')
  expect(vi.mocked(setWatchingRun).mock.lastCall).toEqual([true])
  act(() => dispatch({ type: 'event', sessionId: 'memo-chat', streamId: 'live-run', event: { event: 'cancel', data: {} }, lastEventId: 'live-run:1', now: Date.now() }))
  expect(vi.mocked(setWatchingRun).mock.lastCall).toEqual([false])
  vi.mocked(setWatchingRun).mockClear()
  dispatch({ type: 'start', sessionId: 'memo-chat', streamId: 'live-run-2', turnId: null, userMessageId: null, userText: 'Again', now: Date.now() })
  await waitFor(() => expect(vi.mocked(setWatchingRun).mock.lastCall).toEqual([true]))
  unmount()
  expect(vi.mocked(setWatchingRun).mock.lastCall).toEqual([false])
})

it.each([['fallback-model', 'fallback-model'], [null, 'configured-model']])('names the answering model in the header meta when served_model is %s (TAL-978)', async (served, shown) => {
  const session = sessionFixture({ session_id: 'served-chat', model: 'configured-model', served_model: served, message_count: 2, messages: [] })
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  const { container } = render(<QueryClientProvider client={qc}><ChatView sessionId={session.session_id} /></QueryClientProvider>)
  await waitFor(() => expect(container.querySelector('#topbarMeta')?.textContent).toMatch(new RegExp(`^${shown} · `)))
  expect(container.querySelector('#topbarMeta')?.textContent).not.toContain(served === null ? 'fallback-model' : 'configured-model')
})

it.each([[true, 1], [false, 0]] as const)('shows the Screen button in the header only while the server offers a screen (TAL-2380): available=%s', (available, count) => {
  const session = sessionFixture({ session_id: 'screen-chat', screen: { available, state: available ? 'running' : 'unsupported', control: 'agent', install_command: null } })
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  render(<QueryClientProvider client={qc}><ChatView sessionId={session.session_id} /></QueryClientProvider>)
  expect(screen.queryAllByRole('button', { name: 'Screen' })).toHaveLength(count)
})
