import { beforeEach, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
vi.mock(import('../../api/endpoints'), async (original) => ({ ...(await original()), updateSession: vi.fn(), ownerAction: vi.fn() }))
vi.mock(import('../toast/toast'), async (original) => ({ ...(await original()), showToast: vi.fn() }))
import * as api from '../../api/endpoints'
import { sessionFixture, testQueryClient } from '../../test/fixtures'
import { ApiError } from '../../schemas/common'
import { teardownAll } from '../../stream/connection'
import type { OwnerAttachment } from '@maudecode/talaria-web-contracts'
import { chosenFields, useSessionUpdate } from './useSessionUpdate'
import { showToast } from '../toast/toast'
import { useResourceEffects } from '../sessions/useResourceMutation'
import { QueryClientProvider } from '@tanstack/react-query'
const refresh = vi.fn(() => Promise.resolve())
const body = { model: 'contributor', model_provider: 'custom' }
const nativeOwner: OwnerAttachment = { state: 'attached', reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 8, execution_generation: 3, admissions: [], queued_input_count: 0 }
const refusal = (token: string, message = 'This model may train on your conversation.') => new ApiError({ kind: 'http', status: 409, path: '/api/session/update', message, body: { error: message, type: 'model_confirmation_required', confirm_token: token, warnings: [{ kind: 'data_policy', title: 'Warning', model: 'contributor', provider: 'custom', message }] } })
let client = testQueryClient()
function Chat(props: { sid?: string; owner?: OwnerAttachment; change?: Parameters<typeof api.updateSession>[1]; ownerPayload?: { model: string; provider?: string; reasoning?: string } }) {
  return <QueryClientProvider client={client}><Picker {...props} /></QueryClientProvider>
}
function Picker({ sid = 's1', owner, change = body, ownerPayload }: { sid?: string; owner?: OwnerAttachment; change?: Parameters<typeof api.updateSession>[1]; ownerPayload?: { model: string; provider?: string; reasoning?: string } }) {
  const { updateSession, updateReasoning, dialog, notice } = useSessionUpdate(sid, refresh, owner)
  const shown = useResourceEffects()[`session:${sid}`]?.fields
  return <><button onClick={() => { updateSession(change, ownerPayload) }}>Pick model</button>
    <button onClick={() => { updateReasoning('low') }}>Pick level</button><button onClick={() => { updateReasoning(null) }}>Reset level</button>
    <output>{shown && 'reasoning_effort' in shown ? `shown:${String(shown.reasoning_effort)}` : ''}</output><span>{notice?.content}</span>{dialog}</>
}
beforeEach(() => { client = testQueryClient(); vi.mocked(api.updateSession).mockReset(); vi.mocked(api.ownerAction).mockReset(); refresh.mockClear() })
it('Cancel leaves the selection unchanged, Confirm sends the exact server token', async () => {
  vi.mocked(api.updateSession).mockRejectedValueOnce(refusal('one')).mockRejectedValueOnce(refusal('two')).mockResolvedValueOnce({ session: sessionFixture({ session_id: 's1', model: 'contributor' }) })
  render(<Chat />)
  await userEvent.click(screen.getByText('Pick model'))
  expect(await screen.findByRole('alertdialog')).toHaveTextContent('This model may train on your conversation.')
  await userEvent.click(screen.getByText('Cancel'))
  expect(api.updateSession).toHaveBeenCalledOnce(); expect(refresh).not.toHaveBeenCalled()
  await userEvent.click(screen.getByText('Pick model'))
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByText('Confirm'))
  expect(api.updateSession).toHaveBeenLastCalledWith('s1', { ...body, confirm_token: 'two' })
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
})
it('a stale confirmation displays the fresh server warning and requires another confirmation', async () => {
  vi.mocked(api.updateSession).mockRejectedValueOnce(refusal('one')).mockRejectedValueOnce(refusal('two', 'Context has grown. Switching rereads it uncached.')).mockResolvedValueOnce({ session: sessionFixture({ session_id: 's1' }) })
  render(<Chat />)
  await userEvent.click(screen.getByText('Pick model'))
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByText('Confirm'))
  await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent('Context has grown.'))
  expect(refresh).not.toHaveBeenCalled()
  await userEvent.click(screen.getByText('Confirm'))
  expect(api.updateSession).toHaveBeenLastCalledWith('s1', { ...body, confirm_token: 'two' })
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
})
it('fences late refusals after navigation, unmount and authentication changes', async () => {
  let reject!: (error: unknown) => void
  vi.mocked(api.updateSession).mockImplementation(() => new Promise((_, r) => { reject = r }))
  const view = render(<Chat />)
  await userEvent.click(screen.getByText('Pick model'))
  view.rerender(<Chat sid="other" />)
  await act(() => { reject(refusal('foreign')); return Promise.resolve() })
  expect(screen.queryByRole('alertdialog')).toBeNull()
  await userEvent.click(screen.getByText('Pick model'))
  teardownAll()
  await act(() => { reject(refusal('foreign')); return Promise.resolve() })
  expect(screen.queryByRole('alertdialog')).toBeNull(); expect(refresh).not.toHaveBeenCalled()
  view.unmount()
})
it('does not restore an old prompt when navigating away and back', async () => {
  vi.mocked(api.updateSession).mockRejectedValueOnce(refusal('old'))
  const view = render(<Chat />)
  await userEvent.click(screen.getByText('Pick model'))
  expect(await screen.findByRole('alertdialog')).toBeVisible()
  view.rerender(<Chat sid="other" />)
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  view.rerender(<Chat />)
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(api.updateSession).toHaveBeenCalledOnce()
})

it('routes native model changes through the existing update flow with the owner fences', async () => {
  vi.mocked(api.ownerAction).mockResolvedValue({ ok: true, session: sessionFixture({ session_id: 's1' }) })
  render(<Chat owner={{ ...nativeOwner }} />)
  await userEvent.click(screen.getByText('Pick model'))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(api.ownerAction).toHaveBeenCalledWith({ session_id: 's1', action: 'mutate', request_id: expect.any(String),
    expected_revision: 8, execution_generation: 3, operation: 'model', payload: { model: 'contributor', provider: 'custom' } })
  expect(api.updateSession).not.toHaveBeenCalled()
})

it('sends an owner-run chat the server\'s own request while showing the resulting model (TAL-1814)', async () => {
  vi.mocked(api.ownerAction).mockResolvedValue({ ok: true, session: sessionFixture({ session_id: 's1' }) })
  render(<Chat owner={{ ...nativeOwner }} ownerPayload={{ model: 'reset' }} />)
  await userEvent.click(screen.getByText('Pick model'))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(api.ownerAction).toHaveBeenCalledWith(expect.objectContaining({ operation: 'model', payload: { model: 'reset' } }))
})

it.each([['Pick level', 'low'], ['Reset level', null]])('%s writes the chat\'s own level through its owner fences (TAL-1319)', async (button, effort) => {
  vi.mocked(api.ownerAction).mockResolvedValue({ ok: true, session: sessionFixture({ session_id: 's1' }) })
  render(<Chat owner={{ ...nativeOwner }} />)
  await userEvent.click(screen.getByText(button))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(api.ownerAction).toHaveBeenCalledOnce()
  expect(api.ownerAction).toHaveBeenCalledWith({ session_id: 's1', action: 'mutate', request_id: expect.any(String),
    expected_revision: 8, execution_generation: 3, operation: 'reasoning', payload: { effort } })
})

it('shows the chosen level at once and sends a level picked behind a model against the revision the model produced (TAL-1319)', async () => {
  let answer!: (value: Awaited<ReturnType<typeof api.ownerAction>>) => void
  vi.mocked(api.ownerAction).mockReturnValueOnce(new Promise((resolve) => { answer = resolve })).mockResolvedValue({ ok: true, session: sessionFixture({ session_id: 's1' }) })
  render(<Chat owner={{ ...nativeOwner }} />)
  await userEvent.click(screen.getByText('Pick model'))
  await userEvent.click(screen.getByText('Pick level'))
  expect(screen.getByRole('status')).toHaveTextContent('shown:low')
  expect(api.ownerAction).toHaveBeenCalledOnce()
  await act(() => { answer({ ok: true, session: sessionFixture({ session_id: 's1', owner_attachment: { ...nativeOwner, revision: 9 } }) }); return Promise.resolve() })
  await waitFor(() => expect(api.ownerAction).toHaveBeenCalledTimes(2))
  expect(api.ownerAction).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'reasoning', expected_revision: 9 }))
})

it('commits a model and level chosen together once, and a confirmation keeps both (TAL-1319)', async () => {
  const payload = { model: 'contributor', provider: 'custom', reasoning: 'high' }
  vi.mocked(api.ownerAction).mockResolvedValueOnce({ ok: true, model_change: { state: 'confirmation_required', confirm: 'native-token', message: 'Native guard warning', model: 'contributor', provider: 'custom', reasoning: 'high' }, session: sessionFixture({ session_id: 's1' }) })
    .mockResolvedValueOnce({ ok: true, session: sessionFixture({ session_id: 's1' }) })
  render(<Chat owner={{ ...nativeOwner }} ownerPayload={payload} />)
  await userEvent.click(screen.getByText('Pick model'))
  const dialog = await screen.findByRole('alertdialog')
  expect(api.ownerAction).toHaveBeenCalledOnce()
  expect(api.ownerAction).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'model', payload }))
  await userEvent.click(within(dialog).getByText('Confirm'))
  expect(api.ownerAction).toHaveBeenCalledTimes(2)
  expect(api.ownerAction).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'model', payload: { ...payload, confirm: 'native-token' } }))
})

it('says a level waits for the turn when the owner holds it for the next one (TAL-1319)', () => {
  const control = { reasoning_effort: 'high', supported_efforts: ['low', 'high'], effort_options: ['low', 'high'], supports_reasoning_effort: true, supports_thinking_toggle: true, actions: ['set' as const, 'reset' as const] }
  const view = render(<Chat owner={{ ...nativeOwner, reasoning_control: { ...control, deferred: null } }} />)
  expect(screen.queryByText('Applies after this turn')).toBeNull()
  view.rerender(<Chat owner={{ ...nativeOwner, reasoning_control: { ...control, deferred: { effort: 'low' } } }} />)
  expect(screen.getByText('Applies after this turn')).toBeVisible()
})

it('preserves an explicit null provider in a native model selection', async () => {
  vi.mocked(api.ownerAction).mockResolvedValue({ ok: true, session: sessionFixture({ session_id: 's1' }) })
  render(<Chat change={{ model: 'automatic', model_provider: null }} owner={{ ...nativeOwner }} />)
  await userEvent.click(screen.getByText('Pick model'))
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(api.ownerAction).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'model', payload: { model: 'automatic', provider: null } }))
})

it('opens the existing dialog for a native confirmation and resends the owner token', async () => {
  vi.mocked(api.ownerAction).mockResolvedValueOnce({ ok: true, model_change: { state: 'confirmation_required', confirm: 'native-token', message: 'Native guard warning', model: 'contributor', provider: 'custom' }, session: sessionFixture({ session_id: 's1' }) })
    .mockResolvedValueOnce({ ok: true, session: sessionFixture({ session_id: 's1' }) })
  render(<Chat owner={{ ...nativeOwner }} />)
  await userEvent.click(screen.getByText('Pick model'))
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog).toHaveTextContent('Native guard warning')
  await userEvent.click(within(dialog).getByText('Confirm'))
  expect(api.ownerAction).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'model', payload: { model: 'contributor', provider: 'custom', confirm: 'native-token' } }))
})

it('renders later owner decisions, keeps a cancelled token closed, and confirms with current fences', async () => {
  const owner: OwnerAttachment = { ...nativeOwner, model_change: { state: 'deferred', model: 'picked' } }
  const view = render(<Chat owner={owner} />)
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(screen.getByText('Applies after this turn')).toBeVisible()
  const guarded: OwnerAttachment = { ...owner, revision: 11, execution_generation: 4, model_change: { state: 'confirmation_required', model: 'picked', provider: null, confirm: 'later', message: 'Later guard' } }
  view.rerender(<Chat owner={guarded} />)
  expect(await screen.findByRole('alertdialog')).toHaveTextContent('Later guard')
  await userEvent.click(screen.getByText('Cancel'))
  view.rerender(<Chat owner={{ ...guarded, model_change: { ...guarded.model_change! } }} />)
  expect(screen.queryByRole('alertdialog')).toBeNull()
  view.rerender(<Chat owner={{ ...guarded, model_change: { ...guarded.model_change!, confirm: 'new-token' } }} />)
  vi.mocked(api.ownerAction).mockResolvedValue({ ok: true, model_change: { state: 'applied' }, session: sessionFixture({ session_id: 's1' }) })
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByText('Confirm'))
  expect(api.ownerAction).toHaveBeenLastCalledWith(expect.objectContaining({ expected_revision: 11, execution_generation: 4, payload: { model: 'picked', provider: null, confirm: 'new-token' } }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  view.rerender(<Chat owner={{ ...guarded, model_change: { state: 'refused', message: 'model_resolution_failed' } }} />)
  expect(screen.getByText('model_resolution_failed')).toBeVisible()
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

it('asks again for an intentional native pick after cancelling the same owner token', async () => {
  vi.mocked(api.ownerAction).mockResolvedValue({ ok: true, model_change: { state: 'confirmation_required', confirm: 'same-token', message: 'Guard warning', model: 'contributor', provider: 'custom' }, session: sessionFixture({ session_id: 's1' }) })
  render(<Chat owner={{ ...nativeOwner }} />)
  await userEvent.click(screen.getByText('Pick model'))
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByText('Cancel'))
  await userEvent.click(screen.getByText('Pick model'))
  expect(await screen.findByRole('alertdialog')).toHaveTextContent('Guard warning')
})

it('keeps a cancelled native confirmation closed when a workspace response repeats it', async () => {
  const owner: OwnerAttachment = { ...nativeOwner }
  const change: NonNullable<OwnerAttachment['model_change']> = { state: 'confirmation_required', confirm: 'cached-token', message: 'Guard warning', model: 'contributor', provider: 'custom' }
  vi.mocked(api.ownerAction).mockResolvedValue({ ok: true, model_change: change, session: sessionFixture({ session_id: 's1', owner_attachment: { ...owner, model_change: change } }) })
  const view = render(<Chat owner={owner} />)
  await userEvent.click(screen.getByText('Pick model'))
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByText('Cancel'))
  view.rerender(<Chat owner={{ ...owner, model_change: change }} change={{ workspace: '/trusted-workspace' }} />)
  await userEvent.click(screen.getByText('Pick model'))
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(api.ownerAction).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'workspace', payload: { cwd: '/trusted-workspace' } }))
  expect(api.ownerAction).toHaveBeenCalledTimes(2)
})

function Shown() {
  const { updateSession, dialog, confirming } = useSessionUpdate('s1', refresh)
  const effect = useResourceEffects()['session:s1']
  const model = confirming?.model ?? effect?.fields?.model
  return <><button onClick={() => { updateSession(body) }}>Pick model</button><output aria-label="chip">{typeof model === 'string' ? model : 'old'}</output>{dialog}</>
}
it('shows the picked model at once, keeps it while confirming, and Cancel rolls it back (TAL-1384)', async () => {
  let refuse!: (error: unknown) => void
  vi.mocked(api.updateSession).mockReturnValueOnce(new Promise<never>((_, reject) => { refuse = reject }))
  render(<QueryClientProvider client={client}><Shown /></QueryClientProvider>)
  await userEvent.click(screen.getByText('Pick model'))
  await waitFor(() => expect(screen.getByLabelText('chip')).toHaveTextContent('contributor'))
  await act(async () => { refuse(refusal('one')); await Promise.resolve() })
  expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
  expect(screen.getByLabelText('chip')).toHaveTextContent('contributor')
  await userEvent.click(screen.getByText('Cancel'))
  await waitFor(() => expect(screen.getByLabelText('chip')).toHaveTextContent('old'))
})

it('shows no fallback route while the pick is pending or confirming (TAL-978)', async () => {
  let refuse!: (error: unknown) => void
  vi.mocked(api.updateSession).mockReturnValueOnce(new Promise<never>((_, reject) => { refuse = reject }))
  function Served() {
    const { updateSession, dialog, confirming } = useSessionUpdate('s1', refresh)
    const effect = useResourceEffects()['session:s1']
    const fields = confirming ? chosenFields(confirming) : effect?.fields
    return <><button onClick={() => { updateSession(body) }}>Pick model</button><output aria-label="served">{fields && 'served_model' in fields ? String(fields.served_model) : 'fallback-model'}</output>{dialog}</>
  }
  render(<QueryClientProvider client={client}><Served /></QueryClientProvider>)
  await userEvent.click(screen.getByText('Pick model'))
  await waitFor(() => expect(screen.getByLabelText('served')).toHaveTextContent('null'))
  await act(async () => { refuse(refusal('one')); await Promise.resolve() })
  expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
  expect(screen.getByLabelText('served')).toHaveTextContent('null')
})

function WorkspaceChip() {
  const { updateSession } = useSessionUpdate('s1', refresh)
  const workspace = useResourceEffects()['session:s1']?.fields?.workspace
  return <><button onClick={() => { updateSession({ workspace: '/srv/beta' }) }}>Pick workspace</button><output aria-label="chip">{typeof workspace === 'string' ? workspace : '/srv/alpha'}</output></>
}
it('shows the picked workspace at once and rolls a refusal back with the error (TAL-1384)', async () => {
  let refuse!: (error: unknown) => void
  vi.mocked(api.updateSession).mockReturnValueOnce(new Promise<never>((_, reject) => { refuse = reject }))
  render(<QueryClientProvider client={client}><WorkspaceChip /></QueryClientProvider>)
  await userEvent.click(screen.getByText('Pick workspace'))
  await waitFor(() => expect(screen.getByLabelText('chip')).toHaveTextContent('/srv/beta'))
  expect(api.updateSession).toHaveBeenCalledWith('s1', { workspace: '/srv/beta', accept_switched_to: true })
  await act(async () => { refuse(new ApiError({ kind: 'http', status: 400, path: '/api/session/update', message: 'Workspace is not allowed' })); await Promise.resolve() })
  await waitFor(() => expect(screen.getByLabelText('chip')).toHaveTextContent('/srv/alpha'))
  expect(showToast).toHaveBeenCalledWith('Workspace is not allowed', 4000, 'error')
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

it('sends a pick queued behind another against the owner revision the first one produced (TAL-1384)', async () => {
  let first!: (value: Awaited<ReturnType<typeof api.ownerAction>>) => void
  vi.mocked(api.ownerAction)
    .mockReturnValueOnce(new Promise((resolve) => { first = resolve }))
    .mockResolvedValueOnce({ ok: true, session: sessionFixture({ session_id: 's1', owner_attachment: { ...nativeOwner, revision: 10 } }) })
  render(<Chat owner={{ ...nativeOwner }} />)
  await userEvent.click(screen.getByText('Pick model'))
  await userEvent.click(screen.getByText('Pick model'))
  expect(api.ownerAction).toHaveBeenCalledTimes(1)
  await act(async () => { first({ ok: true, session: sessionFixture({ session_id: 's1', owner_attachment: { ...nativeOwner, revision: 9 } }) }); await Promise.resolve() })
  await waitFor(() => expect(api.ownerAction).toHaveBeenCalledTimes(2))
  expect(vi.mocked(api.ownerAction).mock.calls.map(([request]) => (request as { expected_revision: number }).expected_revision)).toEqual([8, 9])
})
