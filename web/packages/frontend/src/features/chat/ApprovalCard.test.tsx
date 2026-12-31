import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ReactElement } from 'react'
import { act, fireEvent, render as renderView, screen, waitFor, within } from '@testing-library/react'
import { deferred, queryWrapper } from '../../test/fixtures'
import userEvent from '@testing-library/user-event'

vi.mock(import('../../api/endpoints'), () => ({ respondApproval: vi.fn(() => Promise.resolve({ ok: true })), fetchApprovalPending: vi.fn() }))
vi.mock('../toast/toast', () => ({ showToast: vi.fn() }))
import * as api from '../../api/endpoints'
import { ApprovalCard, ApprovalCards } from './ApprovalCard'
import { Menu, MenuItem } from '../../ui/Menu'
import { onReturnToComposer, returnStoppedSteer } from '../composer/composerReturn'
import { showToast } from '../toast/toast'
import { ApiError } from '../../schemas/common'
import type { ApprovalPending } from '@maudecode/talaria-web-contracts'

/** Every choice, as the server writes them for an approval that names none (TAL-2481). */
const ALL: ApprovalPending['allowed_choices'] = ['once', 'session', 'always', 'deny']
const render = (ui: ReactElement) => renderView(ui, { wrapper: queryWrapper() })
/** TAL-974: approvals with each server scope and the shared sentence. The App still uses the generic fallback for browser code. */
const sharedFixture = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/tool-approval-and-agents.json'), 'utf8')) as { approval_scopes: { pending: ApprovalPending; sentence: string | null; web_sentence?: string }[]; approval_explanations: ApprovalPending[] }
const scopeFixture = sharedFixture.approval_scopes

describe('ApprovalCard', () => {
  it('heads the card with the held call\'s icon and label as its tool row shows them, its arguments as rows (TAL-2333)', () => {
    const { container, unmount } = render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'w1', command: 'write /etc/hosts', description: 'Protected path', question: 'Allow?', reason: 'Dangerous', tool: { name: 'write_file', kind: 'write', target: '/etc/hosts', args_fields: [{ key: 'path', value: '/etc/hosts', multiline: false }, { key: 'content', value: '127.0.0.1 example', multiline: false }] } }} onResolved={() => undefined} />)
    expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Approval required: Editing /etc/hosts')
    expect(container.querySelector('.approval-header svg.lucide-file-pen')).not.toBeNull()
    expect(container.querySelector('.approval-desc')).toHaveTextContent(/^Protected path$/)
    expect(container.querySelector('.approval-args')).toHaveTextContent('path/etc/hostscontent127.0.0.1 example')
    expect(container.querySelector('.approval-cmd')).toBeNull()
    unmount()
    // A shell call keeps its command in the code block; an app's call reads as its app and action.
    const shell = render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 's1', command: 'git push', tool: { name: 'terminal', kind: 'shell', target: 'git push' } }} onResolved={() => undefined} />)
    expect(shell.container.querySelector('.approval-cmd')).toHaveTextContent('git push')
    expect(shell.container.querySelector('.approval-args')).toBeNull()
    shell.unmount()
    render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'm1', tool: { name: 'mcp__linear__create_issue', kind: 'mcp', target: 'Create issue', app: { name: 'Linear', logo_url: null } } }} onResolved={() => undefined} />)
    expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Approval required: Linear · Create issue')
  })
  it('shows only the server\'s description, never a question or reason it did not pick (TAL-2333)', () => {
    const { container } = render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'q1', command: 'ls', question: 'Allow?', reason: 'Dangerous' }} onResolved={() => undefined} />)
    expect(container.querySelector('.approval-desc')).toBeNull()
  })
  it('says what Allow session and Always allow cover behind its help (TAL-974)', async () => {
    for (const { pending, sentence: shared, web_sentence: sentence = shared } of scopeFixture) {
      const { unmount } = render(<ApprovalCard sessionId="s1" pending={pending} onResolved={() => undefined} />)
      const help = screen.queryByRole('button', { name: 'What Allow session and Always allow cover' })
      if (sentence) {
        expect(screen.queryByText(sentence), String(pending.approval_id)).toBeNull()
        fireEvent.click(help!)
        expect(await screen.findByText(sentence)).toBeVisible()
      } else expect(help).toBeNull()
      unmount()
    }
  })
  it('shows the server\'s plain-words line under the command, busy only while it is written (TAL-2022)', () => {
    const line = (pending: ApprovalPending) => {
      const { container, unmount } = render(<ApprovalCard sessionId="s1" pending={pending} onResolved={() => undefined} />)
      const shown = container.querySelector('.approval-explanation')
      const result = { text: shown?.textContent, busy: shown?.querySelector('.animate-spin') !== null && shown !== null, afterCommand: container.querySelector('.approval-cmd + .approval-explanation') !== null }
      unmount()
      return result
    }
    const [pending, ready, unavailable] = sharedFixture.approval_explanations
    expect(line(pending!)).toEqual({ text: 'In plain words (AI summary): Summarizing…', busy: true, afterCommand: true })
    expect(line(ready!)).toEqual({ text: 'In plain words (AI summary): Deletes every .log file older than seven days in this folder and its subfolders.', busy: false, afterCommand: true })
    expect(line(unavailable!)).toEqual({ text: 'In plain words (AI summary): No summary available.', busy: false, afterCommand: true })
    // An older server, or the setting off, sends no explanation and the card shows no line.
    expect(line({ ...ready!, explanation: undefined })).toEqual({ text: undefined, busy: false, afterCommand: false })
  })
  it('saves the ticked jobs, and none ticked leaves only Deny (TAL-3324)', async () => {
    const pending: ApprovalPending = { allowed_choices: ALL, can_enable_yolo: false, approval_id: 'jobs', approval_kind: 'schedule', description: 'Schedule these 2 jobs', jobs: [{ index: 1, name: 'Pay rent', summary: 'monthly' }, { index: 2, name: 'Water plants', summary: 'daily' }] }
    const card = () => render(<ApprovalCard sessionId="s1" pending={pending} onResolved={() => undefined} />)
    const sent = () => vi.mocked(api.respondApproval).mock.calls.map(([body]) => ({ choice: body.choice, include: body.include }))
    vi.mocked(api.respondApproval).mockClear()
    const first = card()
    const [rent, plants] = within(screen.getByRole('group', { name: 'Scheduled jobs' })).getAllByRole('checkbox')
    expect(rent).toBeChecked()
    expect(plants).toBeChecked()
    await userEvent.click(screen.getByRole('checkbox', { name: 'Pay rent' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Water plants' }))
    expect(screen.getByRole('button', { name: /allow once/i })).toBeDisabled()
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Enter' }); await Promise.resolve() })
    await userEvent.click(screen.getByRole('button', { name: 'More options' }))
    expect(await screen.findByRole('menuitem', { name: 'Always allow' })).toHaveAttribute('aria-disabled', 'true')
    await userEvent.keyboard('{Escape}')
    expect(sent()).toEqual([])
    await userEvent.click(plants!)
    await userEvent.click(screen.getByRole('button', { name: /allow once/i }))
    await waitFor(() => { expect(sent()).toEqual([{ choice: 'once', include: [2] }]) })
    first.unmount()
    card()
    await userEvent.click(screen.getByRole('button', { name: /^deny$/i }))
    await waitFor(() => { expect(sent().at(-1)).toEqual({ choice: 'deny', include: undefined }) })
  })
  it('offers only owner-approved choices and never offers native YOLO', () => {
    render(<ApprovalCard sessionId="native" pending={{ approval_id: 'native-control', command: 'echo fixture', allowed_choices: ['once', 'deny'], can_enable_yolo: false }} onResolved={() => undefined} />)
    expect(screen.getByRole('button', { name: /allow once/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /deny/i })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /more/i })).not.toBeInTheDocument()
  })
  it('offers no answer when the server publishes none, and Enter does not allow it (TAL-1414)', async () => {
    render(<ApprovalCard sessionId="native" pending={{ approval_id: 'none-offered', command: 'echo fixture', allowed_choices: [], can_enable_yolo: false }} onResolved={() => undefined} />)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    for (const name of [/allow once/i, /^deny$/i, /more/i]) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    expect(screen.getByText("This approval can't be answered here.")).toBeInTheDocument()
    vi.mocked(api.respondApproval).mockClear()
    await userEvent.keyboard('{Enter}')
    expect(api.respondApproval).not.toHaveBeenCalled()
  })

  it('offers Deny alone when that is the only published choice (TAL-1414)', async () => {
    render(<ApprovalCard sessionId="native" pending={{ approval_id: 'deny-only', command: 'echo fixture', allowed_choices: ['deny'], can_enable_yolo: false }} onResolved={() => undefined} />)
    expect(screen.queryByRole('button', { name: /allow once/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^deny$/i })).toBeEnabled()
    vi.mocked(api.respondApproval).mockClear()
    await userEvent.keyboard('{Enter}')
    expect(api.respondApproval).not.toHaveBeenCalled()
  })

  it('renders the command with alertdialog semantics and answers "allow once"', async () => {
    const onResolved = vi.fn()
    render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'a1', command: 'rm -rf build', pending_count: 2 }} onResolved={onResolved} />)
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveAccessibleName()
    expect(screen.getByText('rm -rf build')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /allow once/i }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(api.respondApproval).toHaveBeenCalledWith(expect.objectContaining({ session_id: 's1', choice: 'once', approval_id: 'a1' }))
  })

  it('answers "allow once" on Enter when focus is outside a text field, and denies on Deny', async () => {
    const onResolved = vi.fn()
    const first = render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'a2', command: 'ls' }} onResolved={onResolved} />)
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(api.respondApproval).toHaveBeenCalledWith(expect.objectContaining({ choice: 'once', approval_id: 'a2' })))
    first.unmount()
    render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'a4', command: 'ls' }} onResolved={onResolved} />)
    await userEvent.click(screen.getByRole('button', { name: /deny/i }))
    await waitFor(() => expect(api.respondApproval).toHaveBeenCalledWith(expect.objectContaining({ choice: 'deny', approval_id: 'a4' })))
  })

  it('leaves as soon as it is answered and comes back when the answer is refused (TAL-1384)', async () => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.respondApproval).mockReturnValueOnce(new Promise<never>((_, reject) => { refuse = reject }))
    const onResolved = vi.fn()
    render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'a5', command: 'rm -rf build' }} onResolved={onResolved} />)
    await userEvent.click(screen.getByRole('button', { name: /deny/i }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await act(async () => { refuse(new ApiError({ kind: 'http', status: 400, path: '/api/approval/respond', message: 'Approval expired' })); await Promise.resolve() })
    expect(await screen.findByRole('alertdialog')).toHaveClass('visible')
    expect(screen.getByRole('alertdialog')).not.toHaveClass('leaving')
    expect(onResolved).not.toHaveBeenCalled()
    expect(showToast).toHaveBeenLastCalledWith('Approval expired', 4000, 'error')
    expect(api.fetchApprovalPending).not.toHaveBeenCalled()
  })

  it('brings the card back when the relay to the run is unavailable and the approval still waits (TAL-1384)', async () => {
    const onResolved = vi.fn()
    vi.mocked(api.respondApproval).mockClear().mockRejectedValueOnce(new ApiError({ kind: 'http', status: 409, code: 'gateway_run_unavailable', path: '/api/approval/respond', message: 'The run is not reachable from Web' }))
    vi.mocked(api.fetchApprovalPending).mockResolvedValueOnce({ pending: { allowed_choices: ALL, approval_id: 'a7', command: 'deploy', run_id: 'r1' }, pending_count: 1 })
    render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'a7', command: 'deploy', run_id: 'r1' }} onResolved={onResolved} />)
    await userEvent.click(screen.getByRole('button', { name: /deny/i }))
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
    expect(showToast).toHaveBeenLastCalledWith('The run is not reachable from Web', 4000, 'error')
    expect(onResolved).not.toHaveBeenCalled()
    expect(api.respondApproval).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['still waits', { allowed_choices: ALL, approval_id: 'a6', command: 'rm -rf build' }, true],
    ['has moved on', null, false],
  ] as const)('asks the server whether the approval still waits after an unknown outcome: it %s (TAL-1384)', async (_, head, back) => {
    const onResolved = vi.fn(() => { view.rerender(<></>) })
    vi.mocked(api.respondApproval).mockClear().mockRejectedValueOnce(new ApiError({ kind: 'network', path: '/api/approval/respond', message: 'Network down' }))
    vi.mocked(api.fetchApprovalPending).mockResolvedValueOnce({ pending: head, pending_count: head ? 1 : 0 })
    // ChatView drops the card when the stream's approval clears.
    const view = render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'a6', command: 'rm -rf build' }} onResolved={onResolved} />)
    await userEvent.click(screen.getByRole('button', { name: /deny/i }))
    await waitFor(() => { expect(api.fetchApprovalPending).toHaveBeenCalledWith('s1') })
    if (back) {
      expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
      expect(showToast).toHaveBeenLastCalledWith('Network down', 4000, 'error')
    } else {
      await waitFor(() => { expect(onResolved).toHaveBeenCalled() })
      expect(screen.queryByRole('alertdialog')).toBeNull()
    }
    expect(api.respondApproval).toHaveBeenCalledTimes(1)
  })

  it('does not treat Enter inside a text field as an approval', async () => {
    render(<><input aria-label="other" /><ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'a3', command: 'ls' }} onResolved={() => undefined} /></>)
    vi.mocked(api.respondApproval).mockClear()
    await userEvent.click(screen.getByLabelText('other'))
    await userEvent.keyboard('{Enter}')
    expect(api.respondApproval).not.toHaveBeenCalled()
  })

})

describe('ApprovalCard exit (TAL-1783)', () => {
  const pending = { allowed_choices: ALL, approval_id: 'exit', command: 'git push' }
  const shell = () => document.querySelector('.approval-card')
  /** jsdom has no TransitionEvent: the bare event carries the property React reads. */
  const transitionEnd = (el: Element, propertyName: string) => { act(() => { el.dispatchEvent(Object.assign(new Event('transitionend', { bubbles: true }), { propertyName })) }) }
  const finishExit = () => { transitionEnd(shell()!.querySelector('.approval-inner')!, 'transform') }
  beforeEach(() => { vi.mocked(api.respondApproval).mockReset().mockResolvedValue({ ok: true }) })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  it.each([
    ['Allow once', 'once', async () => { await userEvent.click(screen.getByRole('button', { name: /allow once/i })) }],
    ['Deny', 'deny', async () => { await userEvent.click(screen.getByRole('button', { name: /^deny$/i })) }],
    ['Allow session', 'session', async () => { await userEvent.click(screen.getByRole('button', { name: 'More options' })); await userEvent.click(await screen.findByRole('menuitem', { name: /session/i })) }],
    ['Always allow', 'always', async () => { await userEvent.click(screen.getByRole('button', { name: 'More options' })); await userEvent.click(await screen.findByRole('menuitem', { name: 'Always allow' })) }],
  ])('%s keeps the card mounted for its exit, then resolves it', async (_, choice, answer) => {
    const onResolved = vi.fn()
    render(<ApprovalCard sessionId="s1" pending={pending} onResolved={onResolved} />)
    await answer()
    await waitFor(() => { expect(api.respondApproval).toHaveBeenCalledWith(expect.objectContaining({ choice })) })
    expect(shell()).toHaveClass('leaving')
    expect(shell()).not.toHaveClass('visible')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(onResolved).not.toHaveBeenCalled()
    // A button's own hover transition ending is not the card's exit.
    transitionEnd(screen.getByText('git push'), 'transform')
    expect(shell()).toBeInTheDocument()
    finishExit()
    expect(shell()).toBeNull()
    await waitFor(() => { expect(onResolved).toHaveBeenCalledTimes(1) })
  })

  it('leaves on the fallback when no transition reports its end', async () => {
    vi.useFakeTimers()
    const onResolved = vi.fn()
    render(<ApprovalCard sessionId="s1" pending={pending} onResolved={onResolved} />)
    fireEvent.click(screen.getByRole('button', { name: /^deny$/i }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(shell()).toHaveClass('leaving')
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(shell()).toBeNull()
    expect(onResolved).toHaveBeenCalledTimes(1)
  })

  it('resolves only once the server confirms a card that has already left', async () => {
    const response = deferred<{ ok: boolean }>()
    vi.mocked(api.respondApproval).mockReturnValueOnce(response.promise)
    const onResolved = vi.fn()
    render(<ApprovalCard sessionId="s1" pending={pending} onResolved={onResolved} />)
    await userEvent.click(screen.getByRole('button', { name: /^deny$/i }))
    finishExit()
    expect(shell()).toBeNull()
    expect(onResolved).not.toHaveBeenCalled()
    await act(async () => { response.resolve({ ok: true }); await Promise.resolve() })
    await waitFor(() => { expect(onResolved).toHaveBeenCalledTimes(1) })
    expect(shell()).toBeNull()
  })

  it('unmounts at once under reduced motion', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    const onResolved = vi.fn()
    render(<ApprovalCard sessionId="s1" pending={pending} onResolved={onResolved} />)
    await userEvent.click(screen.getByRole('button', { name: /^deny$/i }))
    expect(shell()).toBeNull()
    await waitFor(() => { expect(onResolved).toHaveBeenCalledTimes(1) })
  })

  it('finishes the exit after the stream clears the card, beside the approval queued behind it', async () => {
    const onResolved = vi.fn()
    const view = render(<ApprovalCards sessionId="s1" pending={pending} onResolved={onResolved} />)
    await userEvent.click(screen.getByRole('button', { name: /^deny$/i }))
    view.rerender(<ApprovalCards sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'next', command: 'git tag' }} onResolved={onResolved} />)
    expect(document.querySelectorAll('.approval-card')).toHaveLength(2)
    expect(screen.getByRole('alertdialog')).toHaveTextContent('git tag')
    view.rerender(<ApprovalCards sessionId="s1" pending={null} onResolved={onResolved} />)
    expect(shell()).toHaveClass('leaving')
    finishExit()
    await waitFor(() => { expect(onResolved).toHaveBeenCalledWith('exit') })
    expect(shell()).toBeNull()
  })
})

describe('ApprovalCard deny with an instruction (TAL-1912)', () => {
  const tellRow = { name: 'No, and tell Hermes instead' }
  const pending = { allowed_choices: ALL, approval_id: 'told', command: 'rm -rf build', can_deny_with_instruction: true }
  const openBox = async () => {
    await userEvent.click(screen.getByRole('button', tellRow))
    return screen.getByRole('textbox', { name: 'What should Hermes do instead?' })
  }
  beforeEach(() => { vi.mocked(api.respondApproval).mockClear() })

  it.each([
    ['the server says so', { can_deny_with_instruction: true }, true],
    ['the server refuses it', { can_deny_with_instruction: false }, false],
    ['an older server omits it', {}, false],
    ['a Group Chat approval', { allowed_choices: ['once', 'deny'] as ('once' | 'deny')[], can_enable_yolo: false, can_deny_with_instruction: false }, false],
  ])('shows the row only when %s', (_, fields, shown) => {
    render(<ApprovalCard sessionId="s1" pending={{ allowed_choices: ALL, approval_id: 'row', command: 'ls', ...fields }} onResolved={() => undefined} />)
    expect(screen.queryAllByRole('button', tellRow)).toHaveLength(shown ? 1 : 0)
  })

  it('keeps the command held while typing, and Esc returns to the choices with the text kept', async () => {
    render(<ApprovalCard sessionId="s1" pending={pending} onResolved={() => undefined} />)
    const box = await openBox()
    expect(box).toHaveFocus()
    expect(screen.getByText('rm -rf build')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /allow once/i })).toBeNull()
    await userEvent.type(box, 'use the staging copy')
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Enter' }); await Promise.resolve() })
    expect(api.respondApproval).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('button', tellRow)).toHaveFocus()
    expect(api.respondApproval).not.toHaveBeenCalled()
    expect(await openBox()).toHaveValue('use the staging copy')
  })

  it('sends nothing for a blank instruction', async () => {
    render(<ApprovalCard sessionId="s1" pending={pending} onResolved={() => undefined} />)
    await userEvent.type(await openBox(), '   {Enter}')
    expect(screen.getByRole('button', { name: 'Deny and send' })).toBeDisabled()
    expect(api.respondApproval).not.toHaveBeenCalled()
  })

  it('leaves on submit and comes back with the text when the server refuses, sending nothing twice', async () => {
    const response = deferred<never>()
    vi.mocked(api.respondApproval).mockReturnValueOnce(response.promise)
    vi.mocked(api.fetchApprovalPending).mockResolvedValue({ pending: pending, pending_count: 1 })
    render(<ApprovalCard sessionId="s1" pending={pending} onResolved={() => undefined} />)
    await userEvent.type(await openBox(), '  use the staging copy {Enter}')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(api.respondApproval).toHaveBeenCalledTimes(1)
    expect(api.respondApproval).toHaveBeenCalledWith(expect.objectContaining({ session_id: 's1', choice: 'deny', approval_id: 'told', instruction: 'use the staging copy' }))
    await act(async () => { response.reject(new ApiError({ kind: 'http', status: 409, path: '/api/approval/respond', message: 'This approval is already being denied' })); await Promise.resolve() })
    expect(await screen.findByRole('textbox', { name: 'What should Hermes do instead?' })).toHaveValue('  use the staging copy ')
    expect(api.fetchApprovalPending).toHaveBeenCalledWith('s1')
    expect(api.respondApproval).toHaveBeenCalledTimes(1)
  })

  it('owns the instruction, so its text comes back here even before the deny is answered (TAL-3603)', async () => {
    vi.mocked(api.respondApproval).mockImplementationOnce(({ steer_id }) => {
      returnStoppedSteer('s1', steer_id ?? null, 'use staging')
      return Promise.resolve({ ok: true, choice: 'deny', instruction_outcome: 'queued' as const })
    })
    const onResolved = vi.fn(), returned = vi.fn()
    onTestFinished(onReturnToComposer('s1', returned))
    render(<ApprovalCard sessionId="s1" pending={pending} onResolved={onResolved} />)
    await userEvent.type(await openBox(), 'use staging{Enter}')
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(returned).toHaveBeenCalledExactlyOnceWith('use staging', 'return', undefined)
  })

  it('says so when the server cannot confirm the instruction arrived', async () => {
    vi.mocked(api.respondApproval).mockResolvedValueOnce({ ok: true, choice: 'deny', instruction_outcome: 'unconfirmed' })
    const onResolved = vi.fn()
    render(<ApprovalCard sessionId="s1" pending={pending} onResolved={onResolved} />)
    await userEvent.type(await openBox(), 'use staging{Enter}')
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(showToast).toHaveBeenLastCalledWith('Denied. Hermes may not have received your instruction.', 4000, 'error')
  })
})

describe('ApprovalCard keyboard ownership', () => {
  beforeEach(() => { vi.clearAllMocks() })
  const card = (sessionId = 'keyboard', approvalId = 'keyboard-approval') => <ApprovalCard sessionId={sessionId} pending={{ allowed_choices: ALL, approval_id: approvalId, command: 'echo fixture' }} onResolved={() => undefined} />

  it('sends only always when Enter activates the actual shared menu item', async () => {
    render(card())
    await userEvent.click(screen.getByRole('button', { name: 'More options' }))
    const always = await screen.findByRole('menuitem', { name: 'Always allow' })
    always.focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(api.respondApproval).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.respondApproval).mock.calls.map(([request]) => request.choice)).toEqual(['always'])
  })

  it('lets an unrelated shared menu handle Enter without answering the approval', async () => {
    const rename = vi.fn()
    render(<>{card()}<Menu trigger={<button>Chat actions</button>}><MenuItem onClick={rename}>Rename chat</MenuItem></Menu></>)
    await userEvent.click(screen.getByRole('button', { name: 'Chat actions' }))
    const item = await screen.findByRole('menuitem', { name: 'Rename chat' })
    item.focus()
    await userEvent.keyboard('{Enter}')
    expect(rename).toHaveBeenCalledTimes(1)
    expect(api.respondApproval).not.toHaveBeenCalled()
  })

  it('leaves an already consumed Enter alone', async () => {
    render(<>{card()}<div onKeyDown={(event) => event.preventDefault()}>Other shortcut</div></>)
    await act(async () => { fireEvent.keyDown(screen.getByText('Other shortcut'), { key: 'Enter' }); await Promise.resolve() })
    expect(api.respondApproval).not.toHaveBeenCalled()
  })

  it.each([
    ['button descendant', <button><span>Target</span></button>],
    ['link descendant', <a href="#fixture"><span>Target</span></a>],
    ['textarea', <textarea aria-label="Target" />],
    ['input', <input aria-label="Target" />],
    ['select', <select aria-label="Target"><option>Fixture</option></select>],
    ['summary descendant', <details><summary><span>Target</span></summary></details>],
    ['editable descendant', <div contentEditable suppressContentEditableWarning><span>Target</span></div>],
    ['plaintext editable', <div contentEditable="plaintext-only" suppressContentEditableWarning><span>Target</span></div>],
    ['focusable descendant', <div tabIndex={0}><span>Target</span></div>],
    ...['button', 'link', 'checkbox', 'combobox', 'grid', 'gridcell', 'listbox', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'scrollbar', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'tablist', 'textbox', 'tree', 'treegrid', 'treeitem'].map((role) => [role, <div role={role}><span>Target</span></div>] as const),
  ] as const)('preserves Enter ownership for %s', async (_, control) => {
    render(<>{card()}{control}</>)
    const target = screen.queryByText('Target') ?? screen.getByLabelText('Target')
    await act(async () => { fireEvent.keyDown(target, { key: 'Enter' }); await Promise.resolve() })
    expect(api.respondApproval).not.toHaveBeenCalled()
  })

  it.each([{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { isComposing: true }, { keyCode: 229 }, { repeat: true }])('ignores Enter with %o', async (init) => {
    render(card())
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Enter', ...init }); await Promise.resolve() })
    expect(api.respondApproval).not.toHaveBeenCalled()
  })

  it('keeps native Deny and More single-action keyboard behavior', async () => {
    render(card())
    screen.getByRole('button', { name: 'More options' }).focus()
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByRole('menu')).toBeInTheDocument()
    expect(api.respondApproval).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    screen.getByRole('button', { name: 'Deny' }).focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(api.respondApproval).toHaveBeenCalledTimes(1))
    expect(api.respondApproval).toHaveBeenCalledWith(expect.objectContaining({ choice: 'deny' }))
  })

  it('allows unhandled Enter on ordinary content and sends once through repeated pending presses', async () => {
    const response = deferred<{ ok: boolean }>()
    vi.mocked(api.respondApproval).mockReturnValueOnce(response.promise)
    render(<>{card()}<p>Ordinary content</p></>)
    act(() => {
      const content = screen.getByText('Ordinary content')
      fireEvent.keyDown(content, { key: 'Enter' })
      fireEvent.keyDown(content, { key: 'Enter' })
      fireEvent.keyDown(content, { key: 'Enter', repeat: true })
    })
    await waitFor(() => expect(api.respondApproval).toHaveBeenCalledTimes(1))
    fireEvent.keyDown(document.body, { key: 'Enter' })
    expect(api.respondApproval).toHaveBeenCalledTimes(1)
    await act(async () => { response.resolve({ ok: true }); await Promise.resolve() })
    expect(api.respondApproval).toHaveBeenCalledWith(expect.objectContaining({ choice: 'once' }))
  })

  it('replaces approval and session listeners, and removes the listener on unmount', async () => {
    const view = render(card('old-session', 'old-approval'))
    view.rerender(card('old-session', 'new-approval'))
    view.rerender(card('new-session', 'new-approval'))
    fireEvent.keyDown(document.body, { key: 'Enter' })
    await waitFor(() => expect(api.respondApproval).toHaveBeenCalledTimes(1))
    expect(api.respondApproval).toHaveBeenCalledWith(expect.objectContaining({ session_id: 'new-session', approval_id: 'new-approval' }))
    view.rerender(card('unmount-session', 'active-approval'))
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    view.unmount()
    vi.mocked(api.respondApproval).mockClear()
    fireEvent.keyDown(document.body, { key: 'Enter' })
    expect(api.respondApproval).not.toHaveBeenCalled()
  })
})
