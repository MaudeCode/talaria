import type { FunctionComponent, MemoExoticComponent } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { configureClient, resetClientForTests } from '../../api/client'
import { createMemoryAdapter } from '../../schemas/adapters/memory'
import * as toast from '../toast/toast'
import { keys } from '../../api/queryKeys'
import { deferred, sessionFixture, testQueryClient } from '../../test/fixtures'
import type { ChatEvent } from '@maudecode/talaria-web-contracts'
import { contractOutput } from '../../test/responses'
import { dispatch, resetStreamStoreForTests } from '../../stream/store'
import { resetConnectionsForTests } from '../../stream/connection'

const { composerRenders, statusRenders, navigate } = vi.hoisted(() => ({ composerRenders: vi.fn(), statusRenders: vi.fn(), navigate: vi.fn() }))
vi.mock('@tanstack/react-router', async (original) => ({ ...await original(), useNavigate: () => navigate, useSearch: () => ({}) }))
vi.mock('../../shell/AppShell', () => ({ MAIN_VIEW: '' }))
vi.mock('../../app/bootstrap', async (original) => {
  const { DEFAULT_BOOTSTRAP } = await import('../../schemas/adapters/memory')
  return { ...await original(), useBootstrap: () => DEFAULT_BOOTSTRAP }
})
vi.mock('../../app/queries', async (original) => {
  const settings = { auto_scroll_follow: false, show_tps: true }
  return { ...await original(), useSettingsQuery: () => ({ data: settings }), useSetting: (key: keyof typeof settings) => settings[key], useWorkspacesQuery: () => ({ data: { workspaces: [] } }) }
})
vi.mock('./ChatSidePanel', () => ({ ChatSidePanel: () => null }))
vi.mock('./useMarkViewed', () => ({ useMarkViewed: () => undefined }))
vi.mock('../../shell/ProfileMenu', () => ({ ProfileMenu: () => null }))
vi.mock(import('../../api/endpoints'), async (original) => {
  const { agentHealth, clarifyPending, contractOutput: out } = await import('../../test/responses')
  return {
    ...await original(), fetchSession: vi.fn(),
    fetchSessionYolo: () => Promise.resolve(out('session.yoloGet', { yolo_enabled: false })),
    fetchReasoning: () => Promise.resolve(out('reasoning.get', { reasoning_effort: null })),
    fetchClarifyPending: () => Promise.resolve(clarifyPending()),
    fetchAgentHealth: () => Promise.resolve(agentHealth()),
    fetchTranscribeCapability: () => Promise.resolve(out('transcribeCapability', { ok: true, available: false, provider: '', streaming: false, warm_supported: false })),
    fetchBackgroundTasks: () => Promise.resolve(out('background.tasks', { session_id: 's1', tasks: [], pinned_count: 0, agent_available: false })),
    fetchBotDeliveries: () => Promise.resolve(out('session.botDeliveries', { session_id: 's1', state: 'not_bot_chat', reason: null, deliveries: [] })),
    fetchCommands: () => Promise.resolve(out('commands.list', { commands: [] })),
    classifyCommand: vi.fn(() => Promise.resolve(out('commands.classify', { kind: 'text' }))),
    fetchModels: () => Promise.resolve(out('models.list', { groups: [] })),
    fetchToolsetsCatalog: () => Promise.resolve(out('toolsetsCatalog', { toolsets: [], selected_toolsets: [], using_defaults: false, default_toolsets: [] })),
    fetchDraft: () => Promise.resolve(out('session.draftGet', { draft: { text: '', files: [] }, draft_version: '0' })),
    saveDraft: () => Promise.resolve(out('session.draftSave', { ok: true, draft: { text: '', files: [] }, draft_version: '1' })),
  }
})
// Count the real body, retaining React.memo when present. No production test props.
vi.mock('../composer/Composer', async (original) => {
  const module = await original<typeof import('../composer/Composer')>()
  const component = module.Composer
  if (typeof component === 'function') return { ...module, Composer: (props: Parameters<typeof component>[0]) => { composerRenders(); return component(props) } }
  const memo = component as MemoExoticComponent<FunctionComponent<import('../composer/Composer').ComposerProps>>
  return { ...module, Composer: { ...memo, type: (props: import('../composer/Composer').ComposerProps) => { composerRenders(); return memo.type(props) } } }
})
vi.mock('./LiveTurnView', async (original) => {
  const module = await original<typeof import('./LiveTurnView')>()
  return { ...module, LiveStatusPill: (props: Parameters<typeof module.LiveStatusPill>[0]) => { statusRenders(); return module.LiveStatusPill(props) } }
})

const { ChatView } = await import('./ChatView')
const api = await import('../../api/endpoints')

beforeEach(() => {
  vi.clearAllMocks()
  resetStreamStoreForTests()
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia
  globalThis.ResizeObserver = class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterEach(() => { resetClientForTests(); resetConnectionsForTests(); vi.restoreAllMocks() })

it.each([
  ['fades', false],
  ['hides at once under reduced motion', true],
])('the live status chip steps aside while an approval card is up and comes back after: %s (TAL-1783)', async (_, reduced) => {
  window.matchMedia = vi.fn(() => ({ matches: reduced, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia
  const session = sessionFixture({ session_id: 'approval-chat', messages: [{ message_id: '1', role: 'user', content: 'Question' }] })
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  dispatch({ type: 'start', sessionId: session.session_id, streamId: 'approval-run', turnId: null, userMessageId: null, userText: 'Next question', now: Date.now() })
  const view = render(<QueryClientProvider client={qc}><ChatView sessionId={session.session_id} /></QueryClientProvider>)
  await waitFor(() => expect(qc.isFetching()).toBe(0))
  const chip = () => view.container.querySelector('[data-notice="live"]')
  const shown = () => { expect(chip()).toBeInTheDocument(); expect(chip()).not.toHaveClass('is-leaving') }
  await waitFor(shown)
  let seq = 0
  const emit = (event: ChatEvent) => act(() => dispatch({ type: 'event', sessionId: session.session_id, streamId: 'approval-run', event, lastEventId: `approval-run:${++seq}`, now: Date.now() }))
  const faded = vi.fn()
  const fades = new MutationObserver(() => { if (view.container.querySelector('[data-notice="live"].is-leaving')) faded() })
  fades.observe(view.container, { subtree: true, childList: true, attributes: true })
  emit({ event: 'approval', data: { allowed_choices: ['once', 'session', 'always', 'deny'], approval_id: 'chip-1', command: 'git push', pending_count: 1 } })
  await waitFor(() => { expect(chip()).toBeNull() })
  fades.disconnect()
  expect(faded.mock.calls.length > 0).toBe(!reduced)
  emit({ event: 'approval_cleared', data: { pending_count: 0 } })
  await waitFor(shown)
  // A card the user dismissed is no longer up, whatever the stream still holds.
  emit({ event: 'approval', data: { allowed_choices: ['once', 'session', 'always', 'deny'], approval_id: 'chip-2', command: 'git tag', pending_count: 1 } })
  await waitFor(() => { expect(view.container.querySelector('.approval-card')).toBeInTheDocument() })
  fireEvent.click(screen.getByRole('button', { name: /dismiss approval/i }))
  await waitFor(shown)
})

it('replaces a withdrawn approval with the server reason', async () => {
  const session = sessionFixture({ session_id: 'withdrawn-chat', messages: [{ message_id: '1', role: 'user', content: 'Question' }] })
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  const sessionId = session.session_id
  const streamId = 'withdrawal-run'
  dispatch({ type: 'start', sessionId, streamId, turnId: null, userMessageId: null, userText: 'Next question', now: Date.now() })
  render(<QueryClientProvider client={qc}><ChatView sessionId={sessionId} /></QueryClientProvider>)
  const emit = (event: ChatEvent, sequence: number) => act(() => dispatch({ type: 'event', sessionId, streamId, event, lastEventId: `${streamId}:${sequence}`, now: Date.now() }))
  emit({ event: 'approval', data: { allowed_choices: ['once', 'deny'], approval_id: 'test', command: 'pwd' } }, 1)
  await screen.findByRole('alertdialog')
  emit({ event: 'approval_cleared', data: { pending_count: 0, withdrawn: { kind: 'approval', reason: 'timeout' } } }, 2)
  expect(await screen.findByText('Approval timed out, so the action did not run.')).toBeVisible()
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

it('renders the composer once for a draft while only its status pill follows three token frames', async () => {
  const session = sessionFixture({ session_id: 'composer-chat', worktree_branch: 'synthetic-worktree', messages: [{ message_id: '1', role: 'user', content: 'Question' }] })
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  dispatch({ type: 'start', sessionId: session.session_id, streamId: 'live-run', turnId: null, userMessageId: null, userText: 'Next question', now: Date.now() })
  const view = render(<QueryClientProvider client={qc}><ChatView sessionId={session.session_id} /></QueryClientProvider>)
  await waitFor(() => expect(qc.isFetching()).toBe(0))
  composerRenders.mockClear()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Check the logs too' } })
  expect(composerRenders).toHaveBeenCalledOnce()
  statusRenders.mockClear()
  for (const [index, text] of ['First', ' second', ' third'].entries()) {
    act(() => dispatch({ type: 'event', sessionId: session.session_id, streamId: 'live-run', event: { event: 'token', data: { text } }, lastEventId: `live-run:${index + 1}`, now: Date.now() }))
    await screen.findByText(['First', 'First second', 'First second third'][index]!)
  }
  expect(composerRenders).toHaveBeenCalledOnce()
  expect(statusRenders).toHaveBeenCalledTimes(3)
  expect(screen.getByRole('textbox')).toHaveValue('Check the logs too')
  expect(view.container.querySelector('#btnStop')).toBeInTheDocument()

  let seq = 3
  const emit = (event: ChatEvent) => act(() => dispatch({ type: 'event', sessionId: session.session_id, streamId: 'live-run', event, lastEventId: `live-run:${++seq}`, now: Date.now() }))
  emit({ event: 'metering', data: { tps: 42 } })
  await screen.findByText('42.0 tok/s')
  expect(composerRenders).toHaveBeenCalledOnce()
  act(() => dispatch({ type: 'connection', sessionId: session.session_id, streamId: 'live-run', status: 'reconnecting' }))
  expect(view.container.querySelector('.live-run-label')).toHaveTextContent('Reconnecting')
  expect(composerRenders).toHaveBeenCalledOnce()

  emit({ event: 'warning', data: { message: 'Synthetic provider warning' } })
  await waitFor(() => expect(view.container.querySelector('[data-notice="runtime:provider_failure"]')).toBeInTheDocument())
  const withWarning = composerRenders.mock.calls.length
  emit({ event: 'token', data: { text: ' fourth' } })
  await screen.findByText('First second third fourth')
  expect(composerRenders).toHaveBeenCalledTimes(withWarning)

  // Real metadata and terminal transitions must still cross the memo boundary.
  act(() => qc.setQueryData(keys.sessions.detail(session.session_id), { session: { ...session, model: 'updated-model' } }))
  await waitFor(() => expect(view.container.querySelector('#composerModelChip')).toHaveTextContent('updated-model'))
  emit({ event: 'done', data: {} })
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop response' })).toBeNull())
  expect(screen.getByRole('textbox')).toHaveValue('Check the logs too')
  view.unmount()
  qc.clear()
})

it.each(['high', 'default'])('routes native /reasoning %s with the current conversation and never retries globally', async (effort) => {
  const session = sessionFixture({ session_id: 'native-reasoning', model: 'native-model', model_provider: 'openai', read_only: true,
    owner_attachment: { state: 'attached', reason: null, restarting: false, can_submit: true, can_interrupt: false, can_attach: false, revision: 1, execution_generation: 1, admissions: [], queued_input_count: 0 } })
  const adapter = createMemoryAdapter({ routes: { 'POST /api/reasoning': () => [409, { error: 'Reasoning changes are unavailable for this conversation', code: 'reasoning_unsupported' }] } })
  configureClient({ transport: adapter })
  const ownerAction = vi.spyOn(api, 'ownerAction')
  const showToast = vi.spyOn(toast, 'showToast').mockImplementation(() => undefined)
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  const view = render(<QueryClientProvider client={qc}><ChatView sessionId={session.session_id} /></QueryClientProvider>)
  await waitFor(() => expect(qc.isFetching()).toBe(0))
  expect(view.container.querySelector('.composer-reasoning-wrap')).not.toBeInTheDocument()
  vi.mocked(api.classifyCommand).mockResolvedValue({ kind: 'client', name: 'reasoning', args: effort })
  fireEvent.change(screen.getByRole('textbox'), { target: { value: `/reasoning ${effort}` } })
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' })
  await waitFor(() => expect(adapter.calls.filter((call) => call.url.pathname.endsWith('/api/reasoning'))).toHaveLength(1))
  expect(JSON.parse(adapter.calls.find((call) => call.url.pathname.endsWith('/api/reasoning'))!.body as string)).toEqual({ effort: effort === 'default' ? '' : effort, model: session.model, provider: session.model_provider, session_id: session.session_id })
  await waitFor(() => expect(showToast).toHaveBeenCalledWith('Reasoning changes are unavailable for this conversation', 4000, 'error'))
  expect(screen.getByRole('textbox')).toHaveValue('')
  expect(ownerAction).not.toHaveBeenCalled()
  expect(adapter.calls.filter((call) => call.url.pathname.endsWith('/api/reasoning'))).toHaveLength(1)
  view.unmount()
  qc.clear()
})

it.each([
  ['hide', 200, null],
  ['hide', 400, 'Reasoning display is locked'],
  ['show', 200, null],
] as const)('finishes /reasoning %s at once and reports only a refusal: %i (TAL-1384)', async (display, status, error) => {
  const shown = display === 'show'
  let answer!: () => void
  const held = new Promise<void>((resolve) => { answer = resolve })
  const adapter = createMemoryAdapter({ routes: { 'POST /api/reasoning': async () => { await held; return status === 200 ? [200, { show_reasoning: shown }] : [status, { error }] } } })
  configureClient({ transport: adapter })
  const showToast = vi.spyOn(toast, 'showToast').mockImplementation(() => undefined)
  const session = sessionFixture({ session_id: 'display-chat', model: 'shared-model', show_reasoning: !shown })
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  const view = render(<QueryClientProvider client={qc}><ChatView sessionId={session.session_id} /></QueryClientProvider>)
  await waitFor(() => expect(qc.isFetching()).toBe(0))
  expect(view.container.querySelector('#mainChat')).toHaveAttribute('data-show-reasoning', String(!shown))
  vi.mocked(api.classifyCommand).mockResolvedValue({ kind: 'client', name: 'reasoning', args: display })
  fireEvent.change(screen.getByRole('textbox'), { target: { value: `/reasoning ${display}` } })
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' })
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''))
  await waitFor(() => expect(adapter.calls.filter((call) => call.url.pathname.endsWith('/api/reasoning'))).toHaveLength(1))
  expect(JSON.parse(adapter.calls.find((call) => call.url.pathname.endsWith('/api/reasoning'))!.body as string)).toEqual({ display })
  expect(view.container.querySelector('#mainChat')).toHaveAttribute('data-show-reasoning', String(shown))
  if (!error) vi.mocked(api.fetchSession).mockResolvedValue({ session: { ...session, show_reasoning: shown } })
  answer()
  if (error) {
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(error, 4000, 'error'))
    await waitFor(() => expect(view.container.querySelector('#mainChat')).toHaveAttribute('data-show-reasoning', String(!shown)))
  }
  else { await waitFor(() => expect(qc.isMutating()).toBe(0)); expect(showToast).not.toHaveBeenCalledWith(expect.anything(), 4000, 'error') }
  view.unmount()
  qc.clear()
})

it('routes picker effort and reset through the current direct-chat identity after navigation', async () => {
  const adapter = createMemoryAdapter({ routes: { 'POST /api/reasoning': () => [200, { show_reasoning: false, reasoning_effort: 'high' }] } })
  configureClient({ transport: adapter })
  const qc = testQueryClient({ staleTime: Infinity })
  const first = sessionFixture({ session_id: 'first-direct', model: 'shared-model' })
  const second = sessionFixture({ session_id: 'second-direct', model: 'shared-model' })
  for (const session of [first, second]) qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  vi.mocked(api.fetchSession).mockImplementation((id) => Promise.resolve({ session: id === first.session_id ? first : second }))
  const view = render(<QueryClientProvider client={qc}><ChatView sessionId={first.session_id} /></QueryClientProvider>)
  await waitFor(() => expect(qc.isFetching()).toBe(0))
  fireEvent.click(view.container.querySelector('#composerReasoningChip')!)
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'High' }))
  await waitFor(() => expect(adapter.calls).toHaveLength(1))
  expect(JSON.parse(adapter.calls[0]!.body as string)).toEqual({ effort: 'high', model: 'shared-model', session_id: first.session_id })
  await waitFor(() => expect(view.container.querySelector('#composerReasoningChip')).toHaveAttribute('aria-expanded', 'false'))
  view.rerender(<QueryClientProvider client={qc}><ChatView sessionId={second.session_id} /></QueryClientProvider>)
  await waitFor(() => expect(qc.isFetching()).toBe(0))
  fireEvent.click(view.container.querySelector('#composerReasoningChip')!)
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Default' }))
  await waitFor(() => expect(adapter.calls).toHaveLength(2))
  expect(JSON.parse(adapter.calls[1]!.body as string)).toEqual({ effort: '', model: 'shared-model', session_id: second.session_id })
  view.unmount()
  qc.clear()
})

// TAL-1423: synthetic statuses the server ships for one chat on the Codex route.
const SPEED_TIERS = [{ id: 'standard', service_tier: 'default' }, { id: 'priority', service_tier: 'priority' }, { id: 'ultrafast', service_tier: 'ultrafast' }] as const
const speedChat = sessionFixture({ session_id: 'speed-chat', model: 'gpt-6-astra', model_provider: 'openai-codex' })
const renderSpeedChat = (status: Record<string, unknown>) => {
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session: speedChat })
  vi.spyOn(api, 'fetchReasoning').mockResolvedValue(status)
  qc.setQueryData(keys.sessions.detail(speedChat.session_id), { session: speedChat })
  qc.setQueryData(keys.reasoning(speedChat.session_id, speedChat.model, speedChat.model_provider), status)
  return { qc, view: render(<QueryClientProvider client={qc}><ChatView sessionId={speedChat.session_id} /></QueryClientProvider>) }
}

it('shows a speed pick at once and rolls it back to the server value on refusal (TAL-1423)', async () => {
  let refuse!: () => void
  const held = new Promise<void>((resolve) => { refuse = resolve })
  const adapter = createMemoryAdapter({ routes: { 'POST /api/reasoning': async () => { await held; return [409, { error: 'This speed is not available for the conversation\'s model', code: 'speed_unsupported' }] } } })
  configureClient({ transport: adapter })
  const showToast = vi.spyOn(toast, 'showToast').mockImplementation(() => undefined)
  const { qc, view } = renderSpeedChat({ reasoning_effort: 'high', effort_options: ['low', 'high'], supports_reasoning_effort: true, service_tier: 'default', supported_speed_tiers: SPEED_TIERS })
  await waitFor(() => expect(qc.isFetching()).toBe(0))
  fireEvent.click(screen.getByRole('button', { name: 'Reasoning effort: High' }))
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Fast' }))
  expect(await screen.findByRole('button', { name: 'Reasoning effort: High, Speed: Fast' })).toBeInTheDocument()
  await waitFor(() => expect(adapter.calls).toHaveLength(1))
  expect(JSON.parse(adapter.calls[0]!.body as string)).toEqual({ service_tier: 'priority', session_id: speedChat.session_id })
  refuse()
  await waitFor(() => expect(showToast).toHaveBeenCalledWith('This speed is not available for the conversation\'s model', 4000, 'error'))
  expect(await screen.findByRole('button', { name: 'Reasoning effort: High' })).toBeInTheDocument()
  expect(adapter.calls).toHaveLength(1)
  view.unmount()
  qc.clear()
})

it.each([
  ['an older server shows effort alone', { reasoning_effort: 'high', effort_options: ['high'], supports_reasoning_effort: true }, 'Reasoning effort: High', false],
  ['a model with speed alone shows its speed', { reasoning_effort: '', supports_reasoning_effort: false, supports_thinking_toggle: false, service_tier: 'ultrafast', supported_speed_tiers: SPEED_TIERS }, 'Speed: Ultrafast', true],
  ['a model with neither shows no chip', { reasoning_effort: '', supports_reasoning_effort: false, supports_thinking_toggle: false, service_tier: 'default', supported_speed_tiers: [] }, null, false],
] as const)('%s (TAL-1423)', async (_, status, chip, speedRows) => {
  const { qc, view } = renderSpeedChat(status)
  await waitFor(() => expect(qc.isFetching()).toBe(0))
  if (!chip) { expect(view.container.querySelector('#composerReasoningChip')).toBeNull(); view.unmount(); return }
  fireEvent.click(screen.getByRole('button', { name: chip }))
  await screen.findByRole('menu')
  expect(!!screen.queryByRole('menuitemradio', { name: 'Standard' })).toBe(speedRows)
  view.unmount()
  qc.clear()
})

const ID_A = '00000000-0000-4000-8000-00000000000a'
it.each([
  ['the interrupt busy mode', { chat: 'interrupt-mode', interrupt: (text: string) => ({ value: text, keys: { altKey: true } }) }],
  ['/interrupt', { chat: 'interrupt-command', interrupt: (text: string) => ({ value: `/interrupt ${text}`, keys: {} }) }],
] as const)('%s reaches the server\'s queue before it stops the turn, and this client starts nothing (TAL-3264, TAL-3609)', async (_, send) => {
  const waiting = [{ id: ID_A, request_id: ID_A, text: 'A', attachments: [], interrupt: false }]
  const session = sessionFixture({ session_id: send.chat, messages: [{ message_id: '1', role: 'user', content: 'Question' }], message_queue: { revision: 1, entries: waiting, refused: null } })
  const qc = testQueryClient({ staleTime: Infinity })
  vi.mocked(api.fetchSession).mockResolvedValue({ session })
  qc.setQueryData(keys.sessions.detail(session.session_id), { session })
  const cancelChat = vi.spyOn(api, 'cancelChat').mockReturnValue(new Promise(() => undefined))
  const startChat = vi.spyOn(api, 'startChat').mockReturnValue(new Promise(() => undefined))
  const added = deferred<Awaited<ReturnType<typeof api.queueMessage>>>()
  const queueMessage = vi.spyOn(api, 'queueMessage').mockReturnValue(added.promise)
  vi.mocked(api.classifyCommand).mockImplementation((text) => {
    const [, name, args = ''] = /^\/(interrupt|queue) (.*)$/.exec(text) ?? []
    return Promise.resolve(contractOutput('commands.classify', name ? { kind: 'client', name, args } : { kind: 'text' }))
  })
  dispatch({ type: 'start', sessionId: session.session_id, streamId: 'interrupted-run', turnId: null, userMessageId: null, userText: 'Question', now: Date.now() })
  const view = render(<QueryClientProvider client={qc}><ChatView sessionId={session.session_id} /></QueryClientProvider>)
  await waitFor(() => expect(qc.isFetching()).toBe(0))
  const { value, keys: held } = send.interrupt('B')
  fireEvent.change(screen.getByRole('textbox'), { target: { value } })
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter', ...held })
  // Shown at once, ahead of the ordinary message, while the server has not answered.
  fireEvent.click(await screen.findByRole('button', { name: '2 queued' }))
  expect((await screen.findAllByRole('listitem')).map((row) => row.textContent)).toEqual(['B', 'A'])
  await waitFor(() => expect(queueMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ session_id: send.chat, text: 'B', interrupt: true })))
  expect(cancelChat).not.toHaveBeenCalled()
  const request_id = queueMessage.mock.calls[0]![0].request_id
  added.resolve({ session_id: send.chat, queue: { revision: 2, entries: [{ id: request_id, request_id, text: 'B', attachments: [], interrupt: true }, ...waiting], refused: null } })
  await waitFor(() => expect(cancelChat).toHaveBeenCalledExactlyOnceWith('interrupted-run'))
  act(() => dispatch({ type: 'event', sessionId: session.session_id, streamId: 'interrupted-run', event: { event: 'cancel', data: {} }, lastEventId: 'interrupted-run:1', now: Date.now() }))
  expect(startChat).not.toHaveBeenCalled()
  view.unmount()
  qc.clear()
})
