import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { openChatStream, SSE_CLOSED, type ChatStreamCallbacks } from '../../api/sse'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { BootstrapContext } from '../../app/bootstrap'
import { DEFAULT_BOOTSTRAP } from '../../schemas/adapters/memory'
import type { Command, CommandDecision, Session, Settings } from '@maudecode/talaria-web-contracts'
import * as api from '../../api/endpoints'
import { ApiError } from '../../schemas/common'
import { dispatch, getStreamState, resetStreamStoreForTests, getTurnIntent } from '../../stream/store'
import { isTerminal, type LiveTurn } from '../../stream/reducer'
import { deferred, IME_ENTERS, testQueryClient } from '../../test/fixtures'
import { resetConnectionsForTests } from '../../stream/connection'
import { endFirstSend, getFirstSend } from '../chat/firstSend'
import { returnToComposer } from './composerReturn'
import { showToast } from '../toast/toast'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DelegationStatus } from '@maudecode/talaria-web-contracts'
import { keys } from '../../api/queryKeys'

vi.mock(import('../../api/endpoints'), async (importOriginal) => ({ ...(await importOriginal()), cancelChat: vi.fn(), fetchStreamStatus: vi.fn(), fetchSession: vi.fn(), uploadFile: vi.fn(), rollbackUpload: vi.fn(), saveDraft: vi.fn(), fetchDraft: vi.fn(), steerChat: vi.fn(), startChat: vi.fn(), startBackground: vi.fn(), fetchBackgroundTasks: vi.fn(), fetchBotDeliveries: vi.fn(() => Promise.reject(new Error('offline'))), fetchBackgroundResult: vi.fn(), askBtw: vi.fn(), fetchCommands: vi.fn(), completePaths: vi.fn(), classifyCommand: vi.fn(), fetchModels: vi.fn(() => Promise.reject(new Error('offline'))), fetchProviderQuotas: vi.fn(() => Promise.reject(new Error('offline'))), execCommand: vi.fn(), fetchTranscribeCapability: vi.fn(), fetchExecutionModes: vi.fn(() => Promise.resolve({ modes: [{ mode: 'normal', available: true, reason: null, can_attach: true }, { mode: 'ignore_config', available: true, reason: null, can_attach: false }, { mode: 'safe', available: true, reason: null, can_attach: false }], selectable: true } satisfies ExecutionModes)) }))
// jsdom has no EventSource: a followed turn opens a stream handle that does nothing.
vi.mock(import('../toast/toast'), async (importOriginal) => ({ ...(await importOriginal()), showToast: vi.fn() }))
vi.mock(import('../../api/sse'), async (importOriginal) => ({ ...(await importOriginal()), openChatStream: vi.fn(() => ({ close: () => undefined, readyState: () => 0 })) }))
vi.mock(import('../voice/liveDictation'), async (importOriginal) => ({ ...(await importOriginal()), dictateLive: vi.fn(), liveDictationSupported: vi.fn(() => true) }))
const renders = vi.hoisted(() => ({ controls: 0, model: 0, attachments: 0, notices: 0 }))
vi.mock('./ComposerControls', async (original) => {
  const controls = await original<typeof import('./ComposerControls')>()
  const { countRenders } = await import('../../test/countRenders')
  return { ...controls, ComposerControls: countRenders(controls.ComposerControls, () => renders.controls++) }
})
vi.mock('./chips', async (original) => {
  const chips = await original<typeof import('./chips')>()
  const { countRenders } = await import('../../test/countRenders')
  return { ...chips, ModelChip: countRenders(chips.ModelChip, () => renders.model++) }
})
vi.mock('./Attachments', async (original) => {
  const attachments = await original<typeof import('./Attachments')>()
  const { countRenders } = await import('../../test/countRenders')
  return { ...attachments, AttachmentTray: countRenders(attachments.AttachmentTray, () => renders.attachments++) }
})
vi.mock('./ComposerNotices', async (original) => {
  const notices = await original<typeof import('./ComposerNotices')>()
  const { countRenders } = await import('../../test/countRenders')
  return { ...notices, ComposerNotices: countRenders(notices.ComposerNotices, () => renders.notices++) }
})
import { Composer, type ComposerProps } from './Composer'
import type { ExecutionModes, PathCompletions, QueuedMessage } from '@maudecode/talaria-web-contracts'
import { dictateLive, NoSpeechError } from '../voice/liveDictation'
import * as browserDictation from '../voice/dictation'

const noop = (): void => undefined
/** TAL-1927: the server's decisions for synthetic text, as its own test pins them; other text decides as `extra` says, else `text`. */
const fixtureDecisions = (JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/command-decisions.json'), 'utf8')) as { cases: { text: string; decision: CommandDecision }[] }).cases
const decide = (extra: Record<string, CommandDecision> = {}) => vi.mocked(api.classifyCommand).mockReset().mockImplementation((text) => Promise.resolve(extra[text] ?? fixtureDecisions.find((c) => c.text.trim() === text)?.decision ?? { kind: 'text' }))
const client = (name: string, args = ''): CommandDecision => ({ kind: 'client', name, args })
function renderComposer(session: Session | null, live: LiveTurn | null = null, onQueue: (entry: QueuedMessage) => void = noop, settings?: Settings, onEnsureSession: () => Promise<Session> = () => Promise.resolve(session!), onLocalCommand: ComposerProps['onLocalCommand'] = () => Promise.resolve(false), overrides: Partial<ComposerProps> = {}, bootstrap = DEFAULT_BOOTSTRAP) {
  const qc = testQueryClient()
  const accept: ComposerProps['onQueue'] = (entry) => { onQueue(entry); return Promise.resolve(true) }
  const tree = (turn: LiveTurn | null, record = session, shown = settings, chat?: string) => (
    <QueryClientProvider client={qc}>
      <BootstrapContext.Provider value={bootstrap}>
        <Composer key={chat}
          sessionId={record?.session_id ?? null} session={record} busy={!!turn && !isTerminal(turn.status)} streamId={turn?.streamId ?? null} settings={shown} onEnsureSession={onEnsureSession} onLocalCommand={onLocalCommand}
          terminalOpen={false} onToggleTerminal={noop} onModelChange={noop} onWorkspaceChange={noop} onToolsetsChange={noop} onReasoningChange={noop} reasoning={null}
          yolo={false} onToggleYolo={noop} queued={[]} onQueue={accept} onQueueChange={noop} {...overrides}
        />
      </BootstrapContext.Provider>
    </QueryClientProvider>
  )
  const view = render(tree(live))
  return { ...view, qc, rerenderWith: (turn: LiveTurn | null) => view.rerender(tree(turn)), rerenderSession: (record: Session) => view.rerender(tree(live, record)), rerenderSettings: (next: Settings) => view.rerender(tree(live, session, next)),
    // ChatPage mounts one view per chat, so a switch remounts the composer.
    switchChat: (record: Session | null) => view.rerender(tree(null, record, settings, record?.session_id ?? 'new')) }
}

describe('Composer', () => {
  // Each platform, send key and held modifier set, for each of the three busy defaults: the busy button names the mode a
  // send would take, from the real composer.
  const BUSY_LABEL = { steer: 'Steer current response', queue: 'Queue message', interrupt: 'Interrupt and send' } as const
  const MODIFIER_KEY = { ctrlKey: 'Control', altKey: 'Alt', shiftKey: 'Shift' } as const
  it.each(([
    ['MacIntel', 'enter', {}, ['steer', 'queue', 'interrupt']],
    ['Linux x86_64', 'enter', {}, ['steer', 'queue', 'interrupt']],
    ['MacIntel', 'enter', { ctrlKey: true }, ['queue', 'steer', 'queue']],
    ['Linux x86_64', 'enter', { ctrlKey: true }, ['queue', 'steer', 'queue']],
    ['MacIntel', 'enter', { altKey: true, ctrlKey: true }, ['interrupt', 'interrupt', 'interrupt']],
    ['Linux x86_64', 'enter', { altKey: true }, ['interrupt', 'interrupt', 'interrupt']],
    ['MacIntel', 'enter', { shiftKey: true }, ['steer', 'queue', 'interrupt']],
    ['MacIntel', 'ctrl+enter', {}, ['steer', 'queue', 'interrupt']],
    ['MacIntel', 'ctrl+enter', { ctrlKey: true }, ['queue', 'steer', 'queue']],
    ['MacIntel', 'ctrl+enter', { altKey: true }, ['interrupt', 'interrupt', 'interrupt']],
    ['Win32', 'ctrl+enter', { ctrlKey: true }, ['steer', 'queue', 'interrupt']],
    ['Linux x86_64', 'ctrl+enter', { ctrlKey: true, shiftKey: true }, ['queue', 'steer', 'queue']],
    ['Win32', 'ctrl+enter', { ctrlKey: true, altKey: true, shiftKey: true }, ['interrupt', 'interrupt', 'interrupt']],
    ['Linux x86_64', 'ctrl+enter', { shiftKey: true }, ['steer', 'queue', 'interrupt']],
  ] as const).flatMap(([platform, sendKey, held, expected]) => (['steer', 'queue', 'interrupt'] as const).map((mode, i) => [platform, sendKey, mode, held, expected[i]!] as const)))('resolves %s %s with default %s and %j to %s (TAL-1796)', (platform, sendKey, mode, held, shown) => {
    const platformGetter = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    renderComposer(writable, running(), noop, { send_key: sendKey, default_message_mode: mode })
    platformGetter.mockRestore()
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Next step' } })
    for (const key of Object.keys(held) as (keyof typeof MODIFIER_KEY)[]) fireEvent.keyDown(box, { key: MODIFIER_KEY[key], ...held })
    expect(screen.getByRole('button', { name: BUSY_LABEL[shown] })).toBeInTheDocument()
  })

  it.each([
    ['MacIntel', 'ctrl+enter', 'queue', { metaKey: true }, 'queue'],
    ['MacIntel', 'ctrl+enter', 'queue', { ctrlKey: true }, 'steer'],
    ['MacIntel', 'ctrl+enter', 'queue', { altKey: true, metaKey: true }, 'interrupt'],
    ['Win32', 'ctrl+enter', 'queue', { ctrlKey: true }, 'queue'],
    ['Linux x86_64', 'ctrl+enter', 'queue', { ctrlKey: true, shiftKey: true }, 'steer'],
    ['Win32', 'ctrl+enter', 'queue', { altKey: true, ctrlKey: true }, 'interrupt'],
    ['MacIntel', 'enter', 'steer', { ctrlKey: true }, 'queue'],
    ['MacIntel', 'enter', 'queue', { ctrlKey: true }, 'steer'],
    ['MacIntel', 'enter', 'steer', { altKey: true }, 'interrupt'],
  ] as const)('routes %s %s with default %s and %j to %s (TAL-1796)', async (platform, sendKey, defaultMode, held, mode) => {
    const platformGetter = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    const queue = vi.fn()
    vi.mocked(api.steerChat).mockResolvedValue({ accepted: true, steer_id: 'ignored' })
    vi.mocked(api.cancelChat).mockResolvedValue({ ok: true, cancelled: true })
    renderComposer(writable, running(), queue, { send_key: sendKey, default_message_mode: defaultMode })
    platformGetter.mockRestore()
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Next step' } })
    fireEvent.keyDown(box, { key: 'Enter', ...held })
    await waitFor(() => expect(box).toHaveValue(''))
    if (mode === 'steer') expect(api.steerChat).toHaveBeenCalledWith(expect.objectContaining({ text: 'Next step' }))
    else expect(queue).toHaveBeenCalledWith(expect.objectContaining({ text: 'Next step' }))
    expect(api.cancelChat).toHaveBeenCalledTimes(mode === 'interrupt' ? 1 : 0)
  })

  it('keeps Shift+Enter as a newline and modifiers out of idle send presentation (TAL-1796)', () => {
    renderComposer(writable)
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Draft' } })
    fireEvent.keyDown(box, { key: 'Alt', altKey: true })
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Interrupt and send' })).toBeNull()
    expect(fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })).toBe(true)
    expect(box).toHaveValue('Draft')
    expect(api.startChat).not.toHaveBeenCalled()
  })

  it.each([false, true])('does not render unrelated controls, attachments or notices while typing ten characters, busy: %s', async (busy) => {
    renderComposer(writable, busy ? running() : null)
    const box = screen.getByRole('textbox')
    await userEvent.click(box)
    await act(() => Promise.resolve())
    const before = { ...renders }
    await userEvent.type(box, 'abcdefghij', { skipClick: true })
    expect(Object.fromEntries(Object.keys(before).map((key) => [key, renders[key as keyof typeof renders] - before[key as keyof typeof before]]))).toEqual({ controls: 0, model: 0, attachments: 0, notices: 0 })
    expect(box).toHaveValue('abcdefghij')
  })

  it('offers no attachment before a fresh chat starts in a mode the server says cannot attach (TAL-1040)', async () => {
    const onEnsureSession = vi.fn(() => Promise.reject(new Error('must not create')))
    const view = renderComposer(null, null, noop, undefined, onEnsureSession, undefined, { onExecutionModeChange: vi.fn(), pendingChoices: { execution_mode: 'safe' } })
    await waitFor(() => { expect(view.container.querySelector('#btnAttach')).toBeNull() })
    view.unmount()
    renderComposer(null, null, noop, undefined, onEnsureSession, undefined, { onExecutionModeChange: vi.fn(), pendingChoices: { execution_mode: 'normal' } })
    await waitFor(() => { expect(document.querySelector('#btnAttach')).not.toBeNull() })
    expect(onEnsureSession).not.toHaveBeenCalled()
  })

  it('drops a control the settings hide and brings it back when they show it, without remounting (TAL-2076)', () => {
    const view = renderComposer(writable, null, noop, { hide_composer_attach: false })
    const attach = () => view.container.querySelector('#btnAttach')
    expect(attach()).not.toBeNull()
    view.rerenderSettings({ hide_composer_attach: true })
    expect(attach()).toBeNull()
    view.rerenderSettings({ hide_composer_attach: false })
    expect(attach()).not.toBeNull()
  })

  it('offers Take photo on a touch device, uploads each same-name camera shot, and closes the menu for another chat until reopened (TAL-1124)', async () => {
    window.matchMedia = vi.fn((query: string) => ({ matches: query === '(pointer: coarse)', addEventListener: noop, removeEventListener: noop })) as unknown as typeof window.matchMedia
    vi.mocked(api.uploadFile).mockImplementation((_id, file) => Promise.resolve({ filename: file.name, path: `/synthetic/${String(file.size)}`, size: file.size, mime: file.type }))
    const view = renderComposer(writable)
    const attach = screen.getByRole('button', { name: 'Attach files' })
    await userEvent.click(attach)
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Take photo' }))
    // Every camera shot is named image.jpg; each one is its own attachment.
    const shots = [new File(['a'], 'image.jpg', { type: 'image/jpeg', lastModified: 1 }), new File(['bb'], 'image.jpg', { type: 'image/jpeg', lastModified: 2 })]
    for (const shot of shots) fireEvent.change(document.querySelector<HTMLInputElement>('#cameraInput')!, { target: { files: [shot] } })
    await waitFor(() => { expect(vi.mocked(api.uploadFile).mock.calls).toEqual(shots.map((shot) => ['s1', shot])) })
    await userEvent.click(attach)
    await screen.findByRole('menu')
    view.rerenderSession({ ...writable, session_id: 's2' })
    await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
    await userEvent.click(attach)
    expect(await screen.findByRole('menuitem', { name: 'Choose files' })).toBeInTheDocument()
  })

  // TAL-2613: hiding the YOLO control drops only its Turn off action; active YOLO always warns, since approvals are skipped.
  it.each([
    [true, false, true, true],
    [true, true, true, false],
    [false, false, false, false],
    [false, true, false, false],
  ])('YOLO %s with the control hidden %s: warning %s, Turn off action %s', async (yolo, hidden, warning, action) => {
    const onToggleYolo = vi.fn()
    renderComposer(writable, null, noop, { hide_composer_yolo: hidden }, undefined, undefined, { yolo, onToggleYolo })
    const chip = document.querySelector<HTMLElement>('[data-notice="yolo"]')
    expect(chip?.textContent?.includes('YOLO: approvals off') ?? false).toBe(warning)
    const turnOff = chip && within(chip).queryByRole('button', { name: 'Turn off' })
    expect(!!turnOff).toBe(action)
    if (turnOff) { await userEvent.click(turnOff); expect(onToggleYolo).toHaveBeenCalledOnce() }
  })

  it('keeps the fresh-chat Agent mode reachable when the other strip controls are hidden (TAL-1040)', async () => {
    const settings: Settings = { hide_composer_workspace: true, hide_composer_toolsets: true, hide_composer_profile: true }
    renderComposer(null, null, noop, settings, undefined, undefined, { onExecutionModeChange: vi.fn() })
    expect(await screen.findByRole('button', { name: 'Agent mode: Normal' })).toBeInTheDocument()
  })

  it.each([false, true])('keeps an early attachment when its upload completes before transcript load: %s', async (completedBeforeLoad) => {
    const upload = deferred<Awaited<ReturnType<typeof api.uploadFile>>>()
    const receipt = { filename: 'early.png', path: '/synthetic/early.png', size: 1, mime: 'image/png', rollback_token: 'early-receipt' }
    vi.mocked(api.uploadFile).mockReturnValue(upload.promise)
    const view = renderComposer(null, null, noop, undefined, undefined, undefined, { sessionId: 'loading' })
    const file = new File(['x'], 'early.png', { type: 'image/png', lastModified: 1 })
    fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: [file] } })
    await waitFor(() => expect(api.uploadFile).toHaveBeenCalledWith('loading', file))
    expect(screen.getByRole('button', { name: 'Remove early.png' })).toBeVisible()
    if (completedBeforeLoad) await act(async () => { upload.resolve(receipt); await upload.promise })
    view.rerenderSession({ ...writable, session_id: 'loading' })
    if (!completedBeforeLoad) {
      expect(document.querySelector('.attach-tray [data-status="uploading"]')).not.toBeNull()
      await act(async () => { upload.resolve(receipt); await upload.promise })
    }
    expect(document.querySelector('.attach-tray [data-status="done"]')).not.toBeNull()
    expect(api.uploadFile).toHaveBeenCalledOnce()
    expect(api.rollbackUpload).not.toHaveBeenCalled()
  })

  it('keeps an early attachment failure retryable after transcript load', async () => {
    const receipt = { filename: 'early.png', path: '/synthetic/early.png', size: 1, mime: 'image/png' }
    vi.mocked(api.uploadFile).mockRejectedValueOnce(new Error('synthetic upload failure')).mockResolvedValue(receipt)
    const view = renderComposer(null, null, noop, undefined, undefined, undefined, { sessionId: 'loading' })
    fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: [new File(['x'], 'early.png', { type: 'image/png', lastModified: 1 })] } })
    await screen.findByRole('button', { name: 'Retry early.png' })
    view.rerenderSession({ ...writable, session_id: 'loading' })
    await userEvent.click(screen.getByRole('button', { name: 'Retry early.png' }))
    await waitFor(() => expect(document.querySelector('.attach-tray [data-status="done"]')).not.toBeNull())
    expect(api.uploadFile).toHaveBeenCalledTimes(2)
    expect(vi.mocked(api.uploadFile).mock.calls.map(([id]) => id)).toEqual(['loading', 'loading'])
  })

  it('does not restore a removed early attachment when transcript and upload finish', async () => {
    const upload = deferred<Awaited<ReturnType<typeof api.uploadFile>>>()
    vi.mocked(api.uploadFile).mockReturnValue(upload.promise)
    const view = renderComposer(null, null, noop, undefined, undefined, undefined, { sessionId: 'loading' })
    fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: [new File(['x'], 'early.png', { type: 'image/png', lastModified: 1 })] } })
    await userEvent.click(screen.getByRole('button', { name: 'Remove early.png' }))
    view.rerenderSession({ ...writable, session_id: 'loading' })
    await act(async () => { upload.resolve({ filename: 'early.png', path: '/synthetic/early.png', size: 1, mime: 'image/png', rollback_token: 'removed-receipt' }); await upload.promise })
    expect(document.querySelector('.attach-tray')).toBeNull()
    expect(api.rollbackUpload).toHaveBeenCalledExactlyOnceWith('loading', ['removed-receipt'])
  })

  it('keeps each chat\'s failed, pending and completed files with its text across A -> B -> A (TAL-1074)', async () => {
    const pending = deferred<Awaited<ReturnType<typeof api.uploadFile>>>()
    const receipt = (name: string) => ({ filename: name, path: `/synthetic/${name}`, size: 1, mime: 'text/plain', rollback_token: `receipt-${name}` })
    vi.mocked(api.uploadFile).mockImplementation((_id, file) => file.name === 'failed.txt' ? Promise.reject(new Error('synthetic offline')) : file.name === 'pending.txt' ? pending.promise : Promise.resolve(receipt(file.name)))
    const a = { ...writable, session_id: 'a', is_streaming: false }
    const b = { ...writable, session_id: 'b', is_streaming: false }
    const view = renderComposer(a)
    const box = screen.getByRole('textbox')
    await userEvent.type(box, 'Text for A')
    const picked = ['failed.txt', 'pending.txt', 'done.txt'].map((name) => new File(['x'], name, { type: 'text/plain', lastModified: 1 }))
    fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: picked } })
    await screen.findByRole('button', { name: 'Retry failed.txt' })
    await waitFor(() => expect(document.querySelectorAll('.attach-tray [data-status="done"]')).toHaveLength(1))
    view.rerenderSession(b)
    await waitFor(() => expect(box).toHaveValue(''))
    expect(document.querySelector('.attach-tray')).toBeNull()
    // A's upload finishes while B is shown: B never receives it, and A keeps it.
    await act(async () => { pending.resolve(receipt('pending.txt')); await pending.promise })
    expect(document.querySelector('.attach-tray')).toBeNull()
    view.rerenderSession(a)
    await waitFor(() => expect(box).toHaveValue('Text for A'))
    const tray = screen.getByRole('list', { name: 'Attachments' })
    expect([...tray.querySelectorAll('li')].map((li) => `${li.querySelector('span')?.textContent}:${li.getAttribute('data-status')}`)).toEqual(['failed.txt:error', 'pending.txt:done', 'done.txt:done'])
    expect(screen.getByText('synthetic offline')).toBeInTheDocument()
    // The failed file uploads again from the same File, without picking it again.
    vi.mocked(api.uploadFile).mockResolvedValueOnce(receipt('failed.txt'))
    await userEvent.click(screen.getByRole('button', { name: 'Retry failed.txt' }))
    await waitFor(() => expect(tray.querySelectorAll('[data-status="done"]')).toHaveLength(3))
    expect(vi.mocked(api.uploadFile).mock.calls.at(-1)).toEqual(['a', picked[0]])
    expect(api.rollbackUpload).not.toHaveBeenCalled()
    vi.mocked(api.startChat).mockResolvedValueOnce({ stream_id: 'run-a', session_id: 'a' })
    await userEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(api.startChat).toHaveBeenCalledOnce())
    expect(vi.mocked(api.startChat).mock.calls[0]?.[0]).toMatchObject({ message: 'Text for A', attachments: ['failed.txt', 'pending.txt', 'done.txt'].map(receipt) })
    // A sent tray is released: leaving and returning shows nothing.
    view.rerenderSession(b)
    view.rerenderSession(a)
    expect(document.querySelector('.attach-tray')).toBeNull()
  })

  it('returns a send refused while another chat is shown to its own chat with its files, next to files staged since (TAL-1074)', async () => {
    const start = deferred<Awaited<ReturnType<typeof api.startChat>>>()
    vi.mocked(api.startChat).mockReturnValueOnce(start.promise)
    vi.mocked(api.uploadFile).mockImplementation((_id, file) => Promise.resolve({ filename: file.name, path: `/synthetic/${file.name}`, size: 1, mime: 'text/plain', rollback_token: `receipt-${file.name}` }))
    const a = { ...writable, session_id: 'a', is_streaming: false }
    const b = { ...writable, session_id: 'b', is_streaming: false }
    const view = renderComposer(a)
    const box = screen.getByRole('textbox')
    const input = document.querySelector<HTMLInputElement>('#fileInput')!
    fireEvent.change(input, { target: { files: [new File(['x'], 'sent.txt', { type: 'text/plain', lastModified: 1 })] } })
    await waitFor(() => expect(document.querySelector('.attach-tray [data-status="done"]')).not.toBeNull())
    await userEvent.type(box, 'Refused{Enter}')
    expect(document.querySelector('.attach-tray')).toBeNull()
    fireEvent.change(input, { target: { files: [new File(['y'], 'newer.txt', { type: 'text/plain', lastModified: 1 })] } })
    await waitFor(() => expect(document.querySelector('.attach-tray [data-status="done"]')).not.toBeNull())
    view.rerenderSession(b)
    await act(async () => { start.resolve({ ok: false, reason: 'Admission refused' }); await start.promise })
    expect(document.querySelector('.attach-tray')).toBeNull()
    expect(box).toHaveValue('')
    view.rerenderSession(a)
    await waitFor(() => expect(box).toHaveValue('Refused'))
    expect([...screen.getByRole('list', { name: 'Attachments' }).querySelectorAll('li span:first-of-type')].map((span) => span.textContent)).toEqual(['newer.txt', 'sent.txt'])
    expect(api.rollbackUpload).not.toHaveBeenCalled()
  })

  it('restores an attachment-only draft after the composer unmounts, keeps an offscreen completion, and fences a newer removal (TAL-1074)', async () => {
    const first = deferred<Awaited<ReturnType<typeof api.uploadFile>>>()
    const second = deferred<Awaited<ReturnType<typeof api.uploadFile>>>()
    vi.mocked(api.uploadFile).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const a = { ...writable, session_id: 'a', is_streaming: false }
    const view = renderComposer(a)
    fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: ['shot.png', 'later.png'].map((name) => new File(['x'], name, { type: 'image/png', lastModified: 1 })) } })
    await waitFor(() => expect(api.uploadFile).toHaveBeenCalledTimes(2))
    view.unmount()
    await act(async () => { first.resolve({ filename: 'shot.png', path: '/synthetic/shot.png', size: 1, mime: 'image/png', rollback_token: 'shot-receipt' }); await first.promise })
    const back = renderComposer(a)
    await waitFor(() => expect(document.querySelectorAll('.attach-tray [data-status]')).toHaveLength(2))
    expect(document.querySelector('.attach-tray [data-status="done"]')).not.toBeNull()
    expect(document.querySelector('.attach-tray [data-status="uploading"]')).not.toBeNull()
    // Removed after returning: the late receipt is rolled back exactly once and never brings the chip back.
    await userEvent.click(screen.getByRole('button', { name: 'Remove later.png' }))
    await act(async () => { second.resolve({ filename: 'later.png', path: '/synthetic/later.png', size: 1, mime: 'image/png', rollback_token: 'later-receipt' }); await second.promise })
    expect(api.rollbackUpload).toHaveBeenCalledExactlyOnceWith('a', ['later-receipt'])
    expect(document.querySelectorAll('.attach-tray [data-status]')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled()
    // Logout or a profile switch discards the page's staged files.
    back.unmount()
    resetConnectionsForTests()
    renderComposer(a)
    expect(document.querySelector('.attach-tray')).toBeNull()
  })

  it('addresses the chat composer to the assistant name and a discussion composer to its room', () => {
    const chat = renderComposer(null, null, noop, undefined, undefined, undefined, {}, { ...DEFAULT_BOOTSTRAP, bot_name: 'Synthetic Aide' })
    expect(screen.getByRole('textbox', { name: 'Message Synthetic Aide…' })).toHaveAttribute('placeholder', 'Message Synthetic Aide…')
    chat.unmount()
    const room = { identity: 'room-a', name: 'Synthetic Room', maxUploadBytes: 1_000_000, maxAttachments: 4, canSend: true, onSend: vi.fn(() => Promise.resolve(true)), onUpload: vi.fn() }
    render(<QueryClientProvider client={testQueryClient()}><BootstrapContext.Provider value={DEFAULT_BOOTSTRAP}><Composer room={room} settings={undefined} /></BootstrapContext.Provider></QueryClientProvider>)
    expect(screen.getByRole('textbox', { name: 'Message Synthetic Room…' })).toHaveAttribute('placeholder', 'Message Synthetic Room…')
  })

  it('does not bring back a discussion send refused after auth or profile teardown (TAL-1074)', async () => {
    const sent = deferred<boolean>()
    const room = { identity: 'room-a', name: 'Room A', maxUploadBytes: 1_000_000, maxAttachments: 4, canSend: true, onSend: vi.fn(() => sent.promise), onUpload: vi.fn((file: File) => Promise.resolve({ attachment_id: file.name } as never)) }
    const tree = () => (
      <QueryClientProvider client={testQueryClient()}>
        <BootstrapContext.Provider value={DEFAULT_BOOTSTRAP}><Composer room={room} settings={undefined} /></BootstrapContext.Provider>
      </QueryClientProvider>
    )
    const view = render(tree())
    fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: [new File(['x'], 'kept.txt', { type: 'text/plain', lastModified: 1 })] } })
    await waitFor(() => expect(document.querySelector('.attach-tray [data-status="done"]')).not.toBeNull())
    await userEvent.click(screen.getByRole('button', { name: 'Send message' }))
    expect(room.onSend).toHaveBeenCalledOnce()
    view.unmount()
    resetConnectionsForTests()
    await act(async () => { sent.resolve(false); await sent.promise })
    render(tree())
    expect(document.querySelector('.attach-tray')).toBeNull()
  })

  it.each(['session', 'owner', 'attachment refusal', 'capability refusal'].flatMap((replacement) => [false, true].map((completedBeforeReplacement) => ({ replacement, completedBeforeReplacement }))))('leaves attachment identity on $replacement (completed: $completedBeforeReplacement), rolling back only a refused receipt', async ({ replacement, completedBeforeReplacement }) => {
    const upload = deferred<Awaited<ReturnType<typeof api.uploadFile>>>()
    const receipt = { filename: 'early.png', path: '/synthetic/early.png', size: 1, mime: 'image/png', rollback_token: 'obsolete-receipt' }
    vi.mocked(api.uploadFile).mockReturnValue(upload.promise)
    const initial = replacement === 'attachment refusal' ? null : { ...writable, session_id: 'loading', composer_state_key: 'original-owner' }
    const view = renderComposer(initial, null, noop, undefined, undefined, undefined, initial ? {} : { sessionId: 'loading' })
    if (replacement === 'capability refusal') await userEvent.type(screen.getByRole('textbox'), 'Keep newer text')
    fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: [new File(['x'], 'early.png', { type: 'image/png', lastModified: 1 })] } })
    await waitFor(() => expect(api.uploadFile).toHaveBeenCalled())
    if (completedBeforeReplacement) await act(async () => { upload.resolve(receipt); await upload.promise })
    view.rerenderSession({ ...writable, session_id: replacement === 'session' ? 'other' : 'loading', composer_state_key: replacement === 'capability refusal' ? 'original-owner' : 'replacement-owner',
      ...(replacement.endsWith('refusal') ? { owner_attachment: { state: 'attached' as const, reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 1, execution_generation: 1, admissions: [], queued_input_count: 0 } } : {}) })
    if (!completedBeforeReplacement) await act(async () => { upload.resolve(receipt); await upload.promise })
    expect(document.querySelector('.attach-tray')).toBeNull()
    // Another chat or owner never shows the file; it stays staged for its own identity (TAL-1074). A refusal drops it.
    if (replacement.endsWith('refusal')) expect(api.rollbackUpload).toHaveBeenCalledExactlyOnceWith('loading', ['obsolete-receipt'])
    else expect(api.rollbackUpload).not.toHaveBeenCalled()
    expect(api.uploadFile).toHaveBeenCalledOnce()
    if (replacement === 'capability refusal') expect(screen.getByRole('textbox')).toHaveValue('Keep newer text')
  })

  it('rolls back all completed early attachments and separately fences a pending upload on refusal', async () => {
    const late = deferred<Awaited<ReturnType<typeof api.uploadFile>>>()
    vi.mocked(api.uploadFile)
      .mockResolvedValueOnce({ filename: 'one.png', path: '/synthetic/one.png', size: 1, mime: 'image/png', rollback_token: 'completed-one' })
      .mockResolvedValueOnce({ filename: 'two.png', path: '/synthetic/two.png', size: 1, mime: 'image/png', rollback_token: 'completed-two' })
      .mockReturnValueOnce(late.promise)
    const view = renderComposer({ ...writable, session_id: 'loading', composer_state_key: 'same-owner' })
    fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: ['one.png', 'two.png', 'three.png'].map((name) => new File(['x'], name, { type: 'image/png', lastModified: 1 })) } })
    await waitFor(() => expect(document.querySelectorAll('.attach-tray [data-status="done"]')).toHaveLength(2))
    view.rerenderSession({ ...writable, session_id: 'loading', composer_state_key: 'same-owner', owner_attachment: { state: 'attached', reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 1, execution_generation: 1, admissions: [], queued_input_count: 0 } })
    expect(api.rollbackUpload).toHaveBeenCalledExactlyOnceWith('loading', ['completed-one', 'completed-two'])
    await act(async () => { late.resolve({ filename: 'three.png', path: '/synthetic/three.png', size: 1, mime: 'image/png', rollback_token: 'late-three' }); await late.promise })
    expect(api.rollbackUpload).toHaveBeenNthCalledWith(2, 'loading', ['late-three'])
    expect(api.rollbackUpload).toHaveBeenCalledTimes(2)
    expect(api.uploadFile).toHaveBeenCalledTimes(3)
    expect(document.querySelector('.attach-tray')).toBeNull()
  })

  it('shows pending images as thumbnails in a strip on the card\'s top edge, files in the card, and revokes each preview (TAL-1552)', async () => {
    const created: string[] = []
    const createObjectURL = vi.fn((file: Blob) => { const url = `blob:synthetic/${(file as File).name}`; created.push(url); return url })
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }))
    try {
      vi.mocked(api.uploadFile).mockImplementation((_id, file) => Promise.resolve({ filename: file.name, path: `/synthetic/${file.name}`, size: 1, mime: file.type }))
      const view = renderComposer({ ...writable, session_id: 'thumbs' })
      const files = [new File(['x'], 'shot.png', { type: 'image/png', lastModified: 1 }), new File(['y'], 'other.png', { type: 'image/png', lastModified: 1 }), new File(['z'], 'notes.txt', { type: 'text/plain', lastModified: 1 })]
      fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files } })
      const card = document.querySelector<HTMLElement>('#composerBox')!
      await waitFor(() => expect(document.querySelectorAll('.composer-strip--top img')).toHaveLength(2))
      const strip = document.querySelector<HTMLElement>('.composer-strip--top')!
      expect(card.contains(strip)).toBe(false)
      expect(strip.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect([...strip.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual(['blob:synthetic/shot.png', 'blob:synthetic/other.png'])
      expect(within(card).queryByText('shot.png')).toBeNull()
      expect(within(card).getByText('notes.txt')).toBeVisible()
      await waitFor(() => expect(strip.querySelectorAll('[data-status="done"]')).toHaveLength(2))
      await userEvent.click(screen.getByRole('button', { name: 'Enlarge other.png' }))
      expect(await screen.findByRole('dialog', { name: 'other.png' })).toBeVisible()
      await userEvent.keyboard('{Escape}')
      await userEvent.click(screen.getByRole('button', { name: 'Remove shot.png' }))
      expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:synthetic/shot.png')
      expect(strip.querySelectorAll('img')).toHaveLength(1)
      // The strip takes drops like the card does.
      fireEvent.drop(strip, { dataTransfer: { files: [new File(['w'], 'dropped.png', { type: 'image/png', lastModified: 1 })] } })
      await waitFor(() => expect(strip.querySelectorAll('img')).toHaveLength(2))
      view.unmount()
      expect(revokeObjectURL.mock.calls.map(([url]) => url as string).sort()).toEqual([...created].sort())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps the enlarged pending image open when an earlier one finishes uploading (TAL-1552)', async () => {
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: (file: Blob) => `blob:synthetic/${(file as File).name}`, revokeObjectURL: vi.fn() }))
    try {
      const first = deferred<Awaited<ReturnType<typeof api.uploadFile>>>()
      vi.mocked(api.uploadFile).mockImplementation((_id, file) => file.name === 'first.png' ? first.promise : Promise.resolve({ filename: file.name, path: `/synthetic/${file.name}`, size: 1, mime: file.type }))
      renderComposer({ ...writable, session_id: 'enlarged' })
      fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: ['first.png', 'second.png'].map((name) => new File(['x'], name, { type: 'image/png', lastModified: 1 })) } })
      await userEvent.click(await screen.findByRole('button', { name: 'Enlarge second.png' }))
      expect(await screen.findByRole('dialog', { name: 'second.png' })).toBeVisible()
      await act(async () => { first.resolve({ filename: 'first.png', path: '/synthetic/first.png', size: 1, mime: 'image/png' }); await first.promise })
      expect(screen.getByRole('dialog', { name: 'second.png' })).toBeVisible()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('loads the saved draft before persisting a newly resolved identity', async () => {
    const session_id = 'loading-draft'
    localStorage.setItem(`hermes-draft:${session_id}`, JSON.stringify({ text: 'Draft 日本', updatedAt: Date.now() }))
    const view = renderComposer(null, null, noop, undefined, undefined, undefined, { sessionId: session_id })
    view.rerenderSession({ ...writable, session_id })
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('Draft 日本'))
  })

  it('persists text typed before the owner identity arrives on the resolved scope', async () => {
    const session_id = 'loading-owner'
    const view = renderComposer(null, null, noop, undefined, undefined, undefined, { sessionId: session_id })
    await userEvent.type(screen.getByRole('textbox'), 'Early typing')
    view.rerenderSession({ ...writable, session_id, composer_state_key: 'owner-complete-identity', owner_attachment: {
      state: 'attached', reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 1, execution_generation: 1, admissions: [], queued_input_count: 0 } })
    expect(screen.getByRole('textbox')).toHaveValue('Early typing')
    fireEvent(window, new Event('pagehide'))
    expect(JSON.parse(localStorage.getItem('hermes-draft:owner-complete-identity')!).text).toBe('Early typing')
    expect(localStorage.getItem(`hermes-draft:${session_id}`)).toBeNull()
  })

  it('continues an attached owner without offering unsupported local controls or file uploads', async () => {
    const owner = { state: 'attached' as const, reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 2, execution_generation: 1, admissions: [], queued_input_count: 0 }
    const native = { ...writable, read_only: true, owner_attachment: owner }
    vi.mocked(api.startChat).mockResolvedValue({ session: native, owner_attachment: owner })
    renderComposer(native)
    expect(screen.queryByRole('button', { name: /attach files/i })).not.toBeInTheDocument()
    await userEvent.type(screen.getByRole('textbox'), 'Continue with the same Agent{Enter}')
    await waitFor(() => expect(api.startChat).toHaveBeenCalledWith(expect.objectContaining({ session_id: native.session_id, message: 'Continue with the same Agent', request_id: expect.stringMatching(/^[a-f0-9-]{36}$/) })))
  })

  it('offers an image-staging owner only the kinds its server lists, and keeps a long paste as text (TAL-1344)', () => {
    const owner = { state: 'attached' as const, reason: null, can_submit: true, can_interrupt: false, can_attach: true, attachment_mimes: ['image/png' as const, 'image/webp' as const],
      restarting: false, revision: 2, execution_generation: 1, admissions: [], queued_input_count: 0 }
    const view = renderComposer({ ...writable, read_only: true, owner_attachment: owner })
    expect(screen.getByRole('button', { name: /attach files/i })).toBeInTheDocument()
    expect(view.container.querySelector('#fileInput')).toHaveAttribute('accept', 'image/png,image/webp')
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { items: [], getData: () => 'x'.repeat(9000) } })
    expect(api.uploadFile).not.toHaveBeenCalled()
  })

  it('shows an attached owner\'s background work behind the chip, counted by the server (TAL-1336, TAL-1531)', async () => {
    const owner = { state: 'attached' as const, reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 2, execution_generation: 1, admissions: [], queued_input_count: 0 }
    // A count unlike the rows sent: the chip shows the server's number, never a recount.
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 's1', agent_available: true, owner_work: 'available', pinned_count: 3, tasks: [{ task_id: 'owner-work-1', kind: 'process', status: 'running', title: 'npm run dev', started_at: 1, updated_at: 1, completed_at: null, result_available: true, child_sessions: [], exit_code: null, agents: null, pinned: true, dismissible: false, can_stop: true, active: true }] })
    renderComposer({ ...writable, is_streaming: false, read_only: true, owner_attachment: owner })
    await waitFor(() => expect(api.fetchBackgroundTasks).toHaveBeenCalledWith('s1'))
    expect(await screen.findByRole('button', { name: 'Background work · 3' })).toBeInTheDocument()
  })

  it.each([
    ['running', '2 running'],
    ['awaiting_delivery', '1 awaiting delivery'],
    ['unknown', 'Delivery status unavailable'],
    ['unsupported', 'This chat’s owner doesn’t report delivery status'],
    ['available_zero', null],
  ])('uses the server’s %s delegation summary for the unpinned background entry (TAL-2251)', async (state, label) => {
    const states = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/delegation-status.json'), 'utf8')) as Record<string, DelegationStatus>
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 's1', agent_available: true, pinned_count: 0, tasks: [], delegation_status: states[state] })
    const view = renderComposer(writable)
    await waitFor(() => expect(view.qc.getQueryState(keys.background('s1'))?.status).toBe('success'))
    view.rerenderSession({ ...writable })
    const chip = document.querySelector('[data-notice="background"]')
    if (label) expect(chip).toHaveTextContent(label)
    else expect(chip).toBeNull()
  })

  it('counts an owner\'s queued inputs as the server does (TAL-1531)', async () => {
    const admission = { admission_id: 'a1', sequence: 1, status: 'queued' as const, outcome: null, authority_epoch: 1, text: 'next', execution_generation: 1, actions: ['cancel' as const] }
    const owner = { state: 'attached' as const, reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 2, execution_generation: 1, admissions: [admission], queued_input_count: 3 }
    renderComposer({ ...writable, read_only: true, owner_attachment: owner })
    expect(await screen.findByRole('button', { name: '3 queued' })).toBeInTheDocument()
  })

  it.each([
    ['offers', ['set', 'reset'], true],
    ['hides', [], false],
  ] as const)('%s the reasoning picker as the owner\'s server-sent actions allow (TAL-1319)', (_, actions, shown) => {
    const owner = { state: 'attached' as const, reason: null, can_submit: true, can_interrupt: false, can_attach: false, restarting: false, revision: 2, execution_generation: 1, admissions: [], queued_input_count: 0,
      reasoning_control: { reasoning_effort: 'high', supported_efforts: ['low', 'high'], effort_options: ['low', 'high'], supports_reasoning_effort: true, supports_thinking_toggle: true, actions: [...actions], deferred: null } }
    renderComposer({ ...writable, read_only: true, owner_attachment: owner })
    expect(document.querySelector('#composerReasoningChip') !== null).toBe(shown)
  })

  it('explains an unverified served profile without offering a send', () => {
    renderComposer({ ...writable, read_only: true, owner_attachment: { state: 'incompatible', reason: 'served_profile_sessions_unavailable', can_submit: false, can_interrupt: false, can_attach: false, restarting: false, revision: null, execution_generation: null, admissions: [], queued_input_count: 0 } })
    expect(screen.getByText(/shared-profile execution cannot be verified/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })
  beforeEach(() => {
    resetConnectionsForTests()
    resetStreamStoreForTests()
    vi.mocked(api.startChat).mockReset()
    vi.mocked(api.cancelChat).mockReset()
    vi.mocked(api.uploadFile).mockReset()
    vi.mocked(api.rollbackUpload).mockReset().mockResolvedValue({ ok: true, rolled_back: 1, failed: 0 })
    vi.mocked(api.fetchSession).mockReset().mockResolvedValue({ session: { ...writable, is_streaming: false, messages: [] } })
    vi.mocked(api.fetchStreamStatus).mockReset().mockResolvedValue({ active: false, stream_id: 'run', blocking_stream_id: null })
    vi.mocked(api.fetchBackgroundTasks).mockReset().mockResolvedValue({ session_id: 's1', agent_available: true, tasks: [], pinned_count: 0 })
    vi.mocked(api.fetchCommands).mockReset().mockResolvedValue({ commands: [] })
    decide({ '/background summarize repo': client('background', 'summarize repo'), '/retry': client('retry'), '/undo': client('undo'), '/clear': client('clear') })
    vi.mocked(api.saveDraft).mockReset().mockResolvedValue({ ok: true, draft: { text: '', files: [] }, draft_version: null })
    vi.mocked(api.fetchDraft).mockReset().mockResolvedValue({ draft: { text: '', files: [] }, draft_version: null })
    vi.mocked(api.fetchTranscribeCapability).mockReset().mockResolvedValue({ ok: true, available: true, provider: 'openai', streaming: false, warm_supported: false })
    vi.mocked(dictateLive).mockReset()
    // jsdom has no matchMedia; the composer asks whether it is on a phone-width viewport.
    window.matchMedia = vi.fn(() => ({ matches: false, addEventListener: noop, removeEventListener: noop })) as unknown as typeof window.matchMedia
    globalThis.ResizeObserver = class { observe = noop; unobserve = noop; disconnect = noop }
  })

  describe('provider quota chip (TAL-2151)', () => {
    const catalog = { default_model: 'claude-opus-4.7', default_option_id: 'claude-opus-4.7', groups: [
      { provider: 'Anthropic', provider_id: 'anthropic', models: [{ id: 'claude-opus-4.7', label: 'Claude Opus 4.7', provider_id: 'anthropic', bare_id: 'claude-opus-4.7' }] },
      { provider: 'DeepSeek', provider_id: 'deepseek', models: [{ id: '@deepseek:deepseek-chat', label: 'DeepSeek Chat', provider_id: 'deepseek', bare_id: 'deepseek-chat' }] },
    ] }
    const quotas = (composer: Awaited<ReturnType<typeof api.fetchProviderQuotas>>['composer']) => ({ version: 1, computed_at: '2026-11-10T00:00:00Z', scope_id: 's', profile_id: 'default', active_provider: 'anthropic', requested_source_id: null, missing_source: false, sources: [], composer })
    const chat = (optionId: string): Session => ({ ...writable, is_streaming: false, model: optionId, model_option_id: optionId })
    beforeEach(() => {
      vi.mocked(api.fetchModels).mockResolvedValue(catalog)
      vi.mocked(api.fetchProviderQuotas).mockReset().mockImplementation((_refresh, provider) => Promise.resolve(quotas(provider === 'anthropic' ? { source_id: 'qsrc_a', name: 'Anthropic', label: '21% left', percent_remaining: 21, level: 'warning', reset_at: null, windows: [] } : null)))
    })

    it('shows the server\'s label and level for the chat\'s provider while the setting is on', async () => {
      renderComposer(chat('claude-opus-4.7'), null, noop, { show_quota_chip: true })
      const chip = await screen.findByRole('button', { name: 'Provider quota: 21% left' })
      expect(chip).toHaveAttribute('data-level', 'warning')
      expect(chip.querySelector('svg')).toHaveClass('text-warning')
      expect(api.fetchProviderQuotas).toHaveBeenCalledWith(false, 'anthropic')
    })

    it('renders nothing and reads no quota while the setting is off', async () => {
      renderComposer(chat('claude-opus-4.7'), null, noop, { show_quota_chip: false })
      await waitFor(() => expect(api.fetchModels).toHaveBeenCalled())
      await act(async () => { await Promise.resolve() })
      expect(document.getElementById('composerQuotaChip')).toBeNull()
      expect(api.fetchProviderQuotas).not.toHaveBeenCalled()
    })

    it('leaves no chip and no gap for a provider the server has no quota for', async () => {
      renderComposer(chat('@deepseek:deepseek-chat'), null, noop, { show_quota_chip: true })
      await waitFor(() => expect(api.fetchProviderQuotas).toHaveBeenCalledWith(false, 'deepseek'))
      await act(async () => { await Promise.resolve() })
      expect(document.getElementById('composerQuotaChip')).toBeNull()
      // The ring and send button are the right-hand group's only entries: the chip adds no empty element to its flex gap.
      expect(Array.from(document.querySelector('.composer-right')?.children ?? []).map((e) => e.className.split(' ')[0])).not.toContain('')
    })
  })

  it('clears an existing submitted draft before start resolves and preserves newer typing', async () => {
    const start = deferred<Awaited<ReturnType<typeof api.startChat>>>()
    vi.mocked(api.startChat).mockReturnValue(start.promise)
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    await userEvent.type(box, 'Plan the release{Enter}')
    expect(box).toHaveValue('')
    await userEvent.type(box, 'Next draft{Enter}')
    expect(api.startChat).toHaveBeenCalledOnce()
    await act(async () => { start.resolve({ stream_id: 'started', session_id: 's1' }); await start.promise })
    expect(box).toHaveValue('Next draft')
  })

  it('queues an interrupt and clears its draft while cancel is unresolved', async () => {
    const cancel = deferred<Awaited<ReturnType<typeof api.cancelChat>>>()
    vi.mocked(api.cancelChat).mockReturnValue(cancel.promise)
    const queue = vi.fn()
    renderComposer(writable, running(), queue, { default_message_mode: 'interrupt' })
    await userEvent.type(screen.getByRole('textbox'), 'Replacement{Enter}')
    expect(queue).toHaveBeenCalledOnce()
    expect(queue.mock.calls[0]?.[0].text).toBe('Replacement')
    expect(screen.getByRole('textbox')).toHaveValue('')
    await act(async () => { cancel.resolve({ ok: true, cancelled: true }); await cancel.promise })
  })

  it('shows Stopping immediately and sends only one cancellation', async () => {
    const cancel = deferred<Awaited<ReturnType<typeof api.cancelChat>>>()
    vi.mocked(api.cancelChat).mockReturnValue(cancel.promise)
    renderComposer(writable, running())
    await userEvent.click(screen.getByRole('button', { name: 'Stop response' }))
    const stopping = screen.getByRole('button', { name: 'Stopping' })
    expect(stopping).toBeDisabled()
    await userEvent.click(stopping)
    expect(api.cancelChat).toHaveBeenCalledOnce()
    await act(async () => { cancel.resolve({ ok: true, cancelled: true }); await cancel.promise })
  })

  it('restores a refused submitted draft after newer text and retries its exact attachment receipt', async () => {
    const start = deferred<Awaited<ReturnType<typeof api.startChat>>>()
    vi.mocked(api.startChat).mockReturnValueOnce(start.promise)
    const receipt = { filename: 'plan.txt', path: '/synthetic/plan.txt', rollback_token: 'receipt-1', size: 4, mime: 'text/plain' }
    vi.mocked(api.uploadFile).mockResolvedValue(receipt)
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    const file = new File(['plan'], 'plan.txt', { type: 'text/plain', lastModified: 1 })
    fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: [file] } })
    await waitFor(() => expect(api.uploadFile).toHaveBeenCalled())
    await waitFor(() => expect(document.querySelector('.attach-tray [data-status="done"]')).not.toBeNull())
    await userEvent.type(box, 'Submitted{Enter}')
    expect(document.querySelector('.attach-tray')).toBeNull()
    expect(getTurnIntent('s1').send?.attachments).toEqual([receipt])
    await userEvent.type(box, 'Newer')
    const newerReceipt = { ...receipt, path: '/synthetic/new-plan.txt', rollback_token: 'receipt-2' }
    vi.mocked(api.uploadFile).mockResolvedValueOnce(newerReceipt)
    fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: [file] } })
    await waitFor(() => expect(api.uploadFile).toHaveBeenCalledTimes(2))
    await act(async () => { start.resolve({ ok: false, reason: 'Admission refused' }); await start.promise })
    await waitFor(() => expect(box).toHaveValue('Newer\n\nSubmitted'))
    expect(screen.getByRole('list', { name: 'Attachments' })).toHaveTextContent('plan.txt')
    expect(api.rollbackUpload).toHaveBeenCalledExactlyOnceWith('s1', ['receipt-1'])
    vi.mocked(api.startChat).mockResolvedValueOnce({ stream_id: 'retry', session_id: 's1' })
    await userEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(api.startChat).toHaveBeenCalledTimes(2))
    expect(vi.mocked(api.startChat).mock.calls[1]?.[0].attachments).toEqual([newerReceipt])
    expect(box).toHaveValue('')
  })

  it('shows an attachment-only send while start is held and preserves a newly attached file on success', async () => {
    const start = deferred<Awaited<ReturnType<typeof api.startChat>>>()
    vi.mocked(api.startChat).mockReturnValue(start.promise)
    vi.mocked(api.uploadFile).mockImplementation((_sid, file) => Promise.resolve({ filename: file.name, path: `/synthetic/${file.name}`, size: file.size, mime: file.type }))
    renderComposer({ ...writable, is_streaming: false })
    const input = document.querySelector<HTMLInputElement>('#fileInput')!
    fireEvent.change(input, { target: { files: [new File(['one'], 'one.txt', { type: 'text/plain' })] } })
    await waitFor(() => expect(api.uploadFile).toHaveBeenCalled())
    await waitFor(() => expect(document.querySelector('.attach-tray [data-status="done"]')).not.toBeNull())
    await userEvent.click(screen.getByRole('button', { name: 'Send message' }))
    expect(getTurnIntent('s1').send).toMatchObject({ text: '', attachments: [{ filename: 'one.txt' }] })
    expect(document.querySelector('.attach-tray')).toBeNull()
    fireEvent.change(input, { target: { files: [new File(['two'], 'two.txt', { type: 'text/plain' })] } })
    await act(async () => { start.resolve({ stream_id: 'started', session_id: 's1' }); await start.promise })
    expect(screen.getByRole('list', { name: 'Attachments' })).toHaveTextContent('two.txt')
    expect(screen.getByRole('list', { name: 'Attachments' })).not.toHaveTextContent('one.txt')
  })

  it('gives a refused queued message its own file back, which removing still deletes on the server', async () => {
    vi.mocked(api.uploadFile).mockResolvedValue({ filename: 'plan.txt', path: '/synthetic/plan.txt', size: 4, mime: 'text/plain', rollback_token: 'plan-receipt' })
    vi.mocked(api.rollbackUpload).mockResolvedValue({ ok: true, rolled_back: 1, failed: 0 })
    const queue = vi.fn<(entry: QueuedMessage) => void>()
    const { container } = renderComposer(writable, running(), queue, { default_message_mode: 'queue' })
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(['plan'], 'plan.txt', { type: 'text/plain' })] } })
    await waitFor(() => expect(api.uploadFile).toHaveBeenCalled())
    await userEvent.type(screen.getByRole('textbox'), 'Read this{Enter}')
    await waitFor(() => expect(queue).toHaveBeenCalledOnce())
    act(() => { returnToComposer('s1', 'Read this', 'return', queue.mock.calls[0]![0].attachments) })
    await userEvent.click(await screen.findByRole('button', { name: /Remove.*plan\.txt/ }))
    expect(api.rollbackUpload).toHaveBeenCalledExactlyOnceWith('s1', ['plan-receipt'])
  })

  it('keeps Stopping through an early terminal event and leaves a failed Stop retryable', async () => {
    const cancel = deferred<Awaited<ReturnType<typeof api.cancelChat>>>()
    vi.mocked(api.cancelChat).mockReturnValue(cancel.promise)
    const queue = vi.fn()
    const { rerenderWith } = renderComposer(writable, running(), queue)
    await userEvent.click(screen.getByRole('button', { name: 'Stop response' }))
    act(() => dispatch({ type: 'event', sessionId: 's1', streamId: 'run', event: { event: 'cancel', data: {} }, lastEventId: 'run:1', now: 1 }))
    rerenderWith(getStreamState().turns.s1!)
    expect(screen.getByRole('button', { name: 'Stopping' })).toBeDisabled()
    await userEvent.type(screen.getByRole('textbox'), 'After the terminal event{Enter}')
    expect(queue).toHaveBeenCalledOnce()
    expect(api.startChat).not.toHaveBeenCalled()
    await act(async () => { cancel.resolve({ ok: false, cancelled: false, error: 'Cancellation refused' }); await cancel.promise })
    expect(screen.getByRole('button', { name: 'Stop response' })).toBeEnabled()
    expect(getTurnIntent('s1').stop?.failed).toBe(true)
    vi.mocked(api.cancelChat).mockResolvedValueOnce({ ok: true, cancelled: true })
    await userEvent.click(screen.getByRole('button', { name: 'Stop response' }))
    await waitFor(() => expect(getTurnIntent('s1').stop).toBeUndefined())
    expect(api.cancelChat).toHaveBeenCalledTimes(2)
  })

  it('dictates through the live stream when the server reports streaming: partials, then the final (TAL-802)', async () => {
    vi.mocked(api.fetchTranscribeCapability).mockResolvedValue({ ok: true, available: true, provider: 'openai', streaming: true, warm_supported: false })
    const stop = vi.fn()
    let onText: (text: string) => void = noop
    let onEnd: (error: unknown) => void = noop
    vi.mocked(dictateLive).mockImplementation((text, end) => { onText = text; onEnd = end; return { stop, cancel: vi.fn() } })
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    await userEvent.type(box, 'Note:')
    // jsdom has no SpeechRecognition: the control exists only because the server offers the stream.
    await userEvent.click(await screen.findByRole('button', { name: 'Dictate' }))
    act(() => { onText('Ship the') })
    expect(box).toHaveValue('Note: Ship the')
    await userEvent.click(screen.getByRole('button', { name: 'Stop dictation' }))
    expect(stop).toHaveBeenCalledOnce()
    act(() => { onText('Ship the release notes.'); onEnd(null) })
    expect(box).toHaveValue('Note: Ship the release notes.')
    expect(screen.getByRole('button', { name: 'Dictate' })).toHaveAttribute('aria-pressed', 'false')
  })

  it.each([true, false])('a no-speech recording restores the starting draft and says so, append: %s (TAL-1608)', async (append) => {
    vi.mocked(api.fetchTranscribeCapability).mockResolvedValue({ ok: true, available: true, provider: 'openai', streaming: true, warm_supported: false })
    let onText: (text: string) => void = noop
    let onEnd: (error: unknown) => void = noop
    vi.mocked(dictateLive).mockImplementation((text, end) => { onText = text; onEnd = end; return { stop: vi.fn(), cancel: vi.fn() } })
    vi.mocked(showToast).mockClear()
    renderComposer({ ...writable, is_streaming: false }, null, noop, { dictation_append: append })
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Note:' } })
    await userEvent.click(await screen.findByRole('button', { name: 'Dictate' }))
    act(() => { onText('Ship the') })
    await userEvent.click(screen.getByRole('button', { name: 'Stop dictation' }))
    act(() => { onEnd(new NoSpeechError()) })
    expect(box).toHaveValue('Note:')
    expect(showToast).toHaveBeenCalledWith('No speech detected. Try again.', 3000, 'error')
    expect(api.startChat).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Dictate' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('a no-speech result before any partial leaves text typed during the recording alone (TAL-1608)', async () => {
    vi.mocked(api.fetchTranscribeCapability).mockResolvedValue({ ok: true, available: true, provider: 'openai', streaming: true, warm_supported: false })
    let onEnd: (error: unknown) => void = noop
    vi.mocked(dictateLive).mockImplementation((_text, end) => { onEnd = end; return { stop: vi.fn(), cancel: vi.fn() } })
    vi.mocked(showToast).mockClear()
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Dictate' }))
    fireEvent.change(box, { target: { value: 'typed meanwhile' } })
    act(() => { onEnd(new NoSpeechError()) })
    expect(box).toHaveValue('typed meanwhile')
    expect(showToast).toHaveBeenCalledWith('No speech detected. Try again.', 3000, 'error')
  })

  it('a no-speech result keeps edits made after a partial (TAL-1608)', async () => {
    vi.mocked(api.fetchTranscribeCapability).mockResolvedValue({ ok: true, available: true, provider: 'openai', streaming: true, warm_supported: false })
    let onText: (text: string) => void = noop
    let onEnd: (error: unknown) => void = noop
    vi.mocked(dictateLive).mockImplementation((text, end) => { onText = text; onEnd = end; return { stop: vi.fn(), cancel: vi.fn() } })
    vi.mocked(showToast).mockClear()
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Note:' } })
    await userEvent.click(await screen.findByRole('button', { name: 'Dictate' }))
    act(() => { onText('Ship the') })
    await userEvent.click(screen.getByRole('button', { name: 'Stop dictation' }))
    fireEvent.change(box, { target: { value: 'Note: Ship the docs' } })
    act(() => { onEnd(new NoSpeechError()) })
    expect(box).toHaveValue('Note: Ship the docs')
    expect(showToast).toHaveBeenCalledWith('No speech detected. Try again.', 3000, 'error')
  })

  it('a genuine dictation failure stays a visible error and keeps the partial text (TAL-1608)', async () => {
    vi.mocked(api.fetchTranscribeCapability).mockResolvedValue({ ok: true, available: true, provider: 'openai', streaming: true, warm_supported: false })
    let onText: (text: string) => void = noop
    let onEnd: (error: unknown) => void = noop
    vi.mocked(dictateLive).mockImplementation((text, end) => { onText = text; onEnd = end; return { stop: vi.fn(), cancel: vi.fn() } })
    vi.mocked(showToast).mockClear()
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    await userEvent.click(await screen.findByRole('button', { name: 'Dictate' }))
    act(() => { onText('Ship the') })
    act(() => { onEnd(new Error("STT command provider 'x' exited with code 3")) })
    expect(box).toHaveValue('Ship the')
    expect(showToast).toHaveBeenCalledWith("Voice input error: STT command provider 'x' exited with code 3", 3000, 'error')
  })

  async function withDictation(backend: 'live' | 'browser', append: boolean, check: (capture: {
    box: HTMLTextAreaElement
    result: (text: string, isFinal?: boolean) => void
    end: (error: unknown) => void
    retire: ReturnType<typeof vi.fn>
  }) => Promise<void>) {
    let onText: (text: string, isFinal?: boolean) => void = noop
    let onEnd: (error: unknown) => void = noop
    const cancel = vi.fn()
    const stop = vi.fn()
    const recognizer: NonNullable<ReturnType<typeof browserDictation.createRecognition>> = {
      lang: 'en', interimResults: true, continuous: false, onresult: null, onerror: null, onend: null, start: vi.fn(), stop,
    }
    const supported = vi.spyOn(browserDictation, 'dictationSupported').mockReturnValue(backend === 'browser')
    const create = vi.spyOn(browserDictation, 'createRecognition').mockReturnValue(recognizer)
    if (backend === 'live') {
      vi.mocked(api.fetchTranscribeCapability).mockResolvedValue({ ok: true, available: true, provider: 'openai', streaming: true, warm_supported: false })
      vi.mocked(dictateLive).mockImplementation((text, end) => { onText = (said) => { text(said) }; onEnd = end; return { stop, cancel } })
    }
    const view = renderComposer(writable, null, noop, { dictation_append: append })
    try {
      const box = screen.getByRole<HTMLTextAreaElement>('textbox')
      fireEvent.change(box, { target: { value: 'Note:' } })
      await userEvent.click(await screen.findByRole('button', { name: 'Dictate' }))
      if (backend === 'browser') {
        const result = recognizer.onresult!
        const end = recognizer.onend!
        onText = (text, isFinal = false) => result({ results: [Object.assign([{ transcript: text }], { isFinal })] })
        onEnd = () => end()
      }
      await check({ box, result: onText, end: onEnd, retire: backend === 'live' ? cancel : stop })
    } finally { view.unmount(); supported.mockRestore(); create.mockRestore() }
  }

  it.each([
    ['live', true], ['live', false], ['browser', true], ['browser', false],
  ] as const)('keeps quotes after late %s dictation results, append: %s', async (backend, append) => {
    await withDictation(backend, append, async ({ box, result, end, retire }) => {
      act(() => { result('spoken') })
      const expected = `${append ? 'Note: spoken' : 'spoken'}\n\n> Selected\n\n`
      act(() => { returnToComposer('s1', 'Selected', 'quote') })
      act(() => { result('late speech'); end(null) })
      expect(box).toHaveValue(expected)
      expect(retire).toHaveBeenCalledOnce()
      expect(screen.getByRole('button', { name: 'Dictate' })).toHaveAttribute('aria-pressed', 'false')
      await userEvent.click(screen.getByRole('button', { name: 'Dictate' }))
      act(() => { result('older capture'); end(null) })
      expect(box).toHaveValue(expected)
      expect(screen.getByRole('button', { name: 'Stop dictation' })).toHaveAttribute('aria-pressed', 'true')
    })
  })

  it.each(['live', 'browser'] as const)('keeps keyboard edits after partial and final %s dictation results', async (backend) => {
    await withDictation(backend, true, async ({ box, result, end }) => {
      act(() => { result('Ship it') })
      expect(box).toHaveValue('Note: Ship it')
      await userEvent.click(box)
      box.setSelectionRange(6, 10)
      await userEvent.keyboard('Hold')
      expect(box).toHaveValue('Note: Hold it')
      act(() => { result('Ship it now') })
      expect(box).toHaveValue('Note: Hold it')
      if (backend === 'live') await userEvent.click(screen.getByRole('button', { name: 'Stop dictation' }))
      act(() => { result('Ship it tomorrow', true); end(null) })
      expect(box).toHaveValue('Note: Hold it')
      expect(screen.getByRole('button', { name: 'Dictate' })).toHaveAttribute('aria-pressed', 'false')
    })
  })

  it('inserts the final browser transcript when the draft was not edited', async () => {
    await withDictation('browser', false, ({ box, result, end }) => {
      act(() => { result('Ship it') })
      expect(box).toHaveValue('Ship it')
      act(() => { result('Ship it tomorrow', true); end(null) })
      expect(box).toHaveValue('Ship it tomorrow')
      expect(screen.getByRole('button', { name: 'Dictate' })).toHaveAttribute('aria-pressed', 'false')
      return Promise.resolve()
    })
  })

  it('keeps the browser recognizer path when the server reports no streaming (TAL-802)', async () => {
    renderComposer({ ...writable, is_streaming: false })
    await waitFor(() => { expect(api.fetchTranscribeCapability).toHaveBeenCalled() })
    // jsdom has no SpeechRecognition, so without the stream there is no dictation control at all.
    expect(screen.queryByRole('button', { name: 'Dictate' })).toBeNull()
    expect(dictateLive).not.toHaveBeenCalled()
  })

  it.each([
    ['streaming dictation', true, false, true],
    ['the composer setting hiding it', true, true, false],
    ['no way to hear', false, false, false],
  ] as const)('offers Talk mode in Send\'s place only when the browser can hear and the setting allows it: %s (TAL-2855)', async (_, streaming, hidden, offered) => {
    vi.mocked(api.fetchTranscribeCapability).mockResolvedValue({ ok: true, available: true, provider: 'openai', streaming, warm_supported: false })
    const { qc } = renderComposer({ ...writable, is_streaming: false }, null, noop, { hide_composer_voice_mode: hidden, talk: { end_of_speech_ms: 1200, barge_in: false, barge_in_grace_ms: 500, barge_in_threshold_multiplier: 3, thinking_sound: true } })
    await waitFor(() => { expect(api.fetchTranscribeCapability).toHaveBeenCalled() })
    await waitFor(() => { expect(qc.isFetching()).toBe(0) })
    expect(screen.queryByRole('button', { name: 'Talk mode' }) !== null).toBe(offered)
  })

  it('offers no send, command or session controls for a session the server marks read-only (TAL-312)', () => {
    renderComposer({ session_id: 'child', title: 'Delegated child', is_streaming: false, read_only: true, can_branch: false, can_pin: false, can_archive: false, can_delete: false, can_duplicate: false, can_share: true, source_tag: 'subagent', source_kind: 'subagent', is_messaging_session: false, sort_ts: 0 })
    expect(screen.getByRole('note')).toHaveTextContent('read-only')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Send message' })).toBeNull()
  })

  const writable: Session = { session_id: 's1', title: 'Mine', is_streaming: true, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_duplicate: true, can_share: true, source_kind: 'webui', is_messaging_session: false, sort_ts: 0 }
  const running = (): LiveTurn => {
    resetStreamStoreForTests()
    dispatch({ type: 'start', sessionId: 's1', streamId: 'run', turnId: 'turn', userMessageId: 'u', userText: 'Inspect', now: 0 })
    return getStreamState().turns.s1!
  }

  it('runs /background through the server and shows its record in the background card, not as a message (TAL-372)', async () => {
    vi.mocked(api.startBackground).mockResolvedValue({ ok: true, task_id: 'bg1', stream_id: 'bgs', session_id: 'hidden' })
    renderComposer({ ...writable, is_streaming: false })
    await waitFor(() => expect(api.fetchBackgroundTasks).toHaveBeenCalled())
    expect(screen.queryByRole('region', { name: 'Background work' })).not.toBeInTheDocument()
    // The server records the task once it starts; the refresh after the start shows it.
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 's1', agent_available: true, pinned_count: 1, tasks: [{ task_id: 'bg1', kind: 'background_command', status: 'running', title: 'summarize repo', started_at: 1, updated_at: 1, completed_at: null, result_available: false, child_sessions: [], exit_code: null, agents: null, pinned: true, dismissible: false, active: true }] })
    await userEvent.type(screen.getByRole('textbox'), '/background summarize repo{Enter}')
    await waitFor(() => expect(api.startBackground).toHaveBeenCalledWith('s1', 'summarize repo'))
    expect(api.startChat).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox')).toHaveValue('')
    await userEvent.click(await screen.findByRole('button', { name: 'Background work · 1' }))
    expect(within(await screen.findByRole('dialog', { name: 'Background work' })).getByRole('region', { name: 'Background work' })).toHaveTextContent('summarize repo')
  })

  it.each(['http', 'failed', 'unsupported'] as const)('shows a /background launch at once and puts the prompt back on a %s refusal (TAL-1384, TAL-1340)', async (verdict) => {
    let refuse!: (error: unknown) => void
    vi.mocked(api.startBackground).mockReturnValue(new Promise((resolve, reject) => { refuse = verdict === 'http' ? reject : () => resolve({ ok: true, task_id: 'launch', stream_id: 'side', session_id: 's1', launch: { state: verdict, task_id: null } }) }))
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 's1', agent_available: true, tasks: [], pinned_count: 0 })
    renderComposer({ ...writable, is_streaming: false })
    await waitFor(() => expect(api.fetchBackgroundTasks).toHaveBeenCalled())
    await userEvent.type(screen.getByRole('textbox'), '/background summarize repo{Enter}')
    expect(await screen.findByRole('button', { name: 'Background work · 1' })).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('')
    await act(async () => { refuse(new ApiError({ kind: 'http', status: 409, path: '/x', message: 'Background work is off' })); await Promise.resolve() })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Background work · 1' })).toBeNull())
    expect(screen.getByRole('textbox')).toHaveValue('/background summarize repo')
    expect(api.startBackground).toHaveBeenCalledOnce()
  })

  it.each([
    ['started', true],
    ['never started', false],
  ] as const)('rereads background work after a lost /background answer and restores the prompt only if nothing started: %s (TAL-1384)', async (_, started) => {
    vi.mocked(api.startBackground).mockRejectedValue(new ApiError({ kind: 'network', path: '/x', message: 'Network down' }))
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 's1', agent_available: true, tasks: [], pinned_count: 0 })
    renderComposer({ ...writable, is_streaming: false })
    await waitFor(() => expect(api.fetchBackgroundTasks).toHaveBeenCalled())
    const reads = vi.mocked(api.fetchBackgroundTasks).mock.calls.length
    if (started) vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 's1', agent_available: true, pinned_count: 1, tasks: [{ task_id: 'bg9', kind: 'background_command', status: 'running', title: 'summarize repo', started_at: 1, updated_at: 1, completed_at: null, result_available: false, child_sessions: [], exit_code: null, agents: null, pinned: true, dismissible: false, active: true }] })
    await userEvent.type(screen.getByRole('textbox'), '/background summarize repo{Enter}')
    await waitFor(() => expect(vi.mocked(api.fetchBackgroundTasks).mock.calls.length).toBeGreaterThan(reads))
    if (started) {
      expect(await screen.findByRole('button', { name: 'Background work · 1' })).toBeInTheDocument()
      expect(screen.getByRole('textbox')).toHaveValue('')
    } else {
      await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('/background summarize repo'))
      expect(screen.queryByRole('button', { name: /Background work/ })).toBeNull()
    }
    expect(api.startBackground).toHaveBeenCalledOnce()
  })

  it('adopts the started background task in place of its provisional chip, without a duplicate (TAL-1384)', async () => {
    let start!: (value: { ok: true; task_id: string; stream_id: string; session_id: string }) => void
    vi.mocked(api.startBackground).mockReturnValue(new Promise((resolve) => { start = resolve }))
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 's1', agent_available: true, tasks: [], pinned_count: 0 })
    renderComposer({ ...writable, is_streaming: false })
    await waitFor(() => expect(api.fetchBackgroundTasks).toHaveBeenCalled())
    await userEvent.type(screen.getByRole('textbox'), '/background summarize repo{Enter}')
    expect(await screen.findByRole('button', { name: 'Background work · 1' })).toBeInTheDocument()
    const reads = vi.mocked(api.fetchBackgroundTasks).mock.calls.length
    vi.mocked(api.fetchBackgroundTasks).mockResolvedValue({ session_id: 's1', agent_available: true, pinned_count: 1, tasks: [{ task_id: 'bg1', kind: 'background_command', status: 'running', title: 'summarize repo', started_at: 1, updated_at: 1, completed_at: null, result_available: false, child_sessions: [], exit_code: null, agents: null, pinned: true, dismissible: false, active: true }] })
    await act(async () => { start({ ok: true, task_id: 'bg1', stream_id: 'bgs', session_id: 'hidden' }); await Promise.resolve() })
    await waitFor(() => expect(vi.mocked(api.fetchBackgroundTasks).mock.calls.length).toBeGreaterThan(reads))
    await userEvent.click(await screen.findByRole('button', { name: 'Background work · 1' }))
    const card = within(await screen.findByRole('dialog', { name: 'Background work' })).getByRole('region', { name: 'Background work' })
    expect(within(card).getAllByText('summarize repo')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Background work · 2' })).toBeNull()
    expect(api.startBackground).toHaveBeenCalledOnce()
  })

  it.each(IME_ENTERS)('keeps the message on an Enter committing a composition (%s), and a plain Enter then sends it', async (_, ime) => {
    vi.mocked(api.startChat).mockResolvedValue({ stream_id: 'run', session_id: 's1' })
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    await userEvent.type(box, 'こんにちは')
    fireEvent.keyDown(box, { key: 'Enter', ...ime })
    await act(() => Promise.resolve())
    expect(api.startChat).not.toHaveBeenCalled()
    expect(box).toHaveValue('こんにちは')
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(api.startChat).toHaveBeenCalledOnce())
  })

  it.each(IME_ENTERS)('keeps a parked clarify answer on an Enter committing a composition (%s), and a plain Enter then answers', async (_, ime) => {
    const step = { qid: 'q0', question: 'Which env?', choices: [], multi_select: false }
    const send = vi.fn()
    renderComposer(writable, null, noop, undefined, undefined, undefined, { clarify: { pending: { clarify_id: 'c1', question: step.question, steps: [step] }, step, index: 0, total: 1, inputRevision: 0, clearSelection: noop, selected: [], choose: noop, send } })
    const box = screen.getByRole('textbox')
    await userEvent.type(box, '本番')
    fireEvent.keyDown(box, { key: 'Enter', ...ime })
    expect(send).not.toHaveBeenCalled()
    expect(box).toHaveValue('本番')
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(send).toHaveBeenCalledWith('本番')
  })

  it.each(IME_ENTERS)('leaves the command palette alone on an Enter committing a composition (%s), and a plain Enter then picks', async (_, ime) => {
    vi.mocked(api.fetchCommands).mockResolvedValue({ commands: [{ name: 'branch', aliases: [], handler: 'client', clients: ['web', 'ios'], exec: false }] })
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    await userEvent.type(box, '/bra')
    await screen.findByRole('option', { name: /\/branch/ })
    fireEvent.keyDown(box, { key: 'Enter', ...ime })
    expect(box).toHaveValue('/bra')
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(box).toHaveValue('/branch ')
  })

  // TAL-1342: an owner chat completes the path before the caret from its owner's frozen workspace.
  const owned = (session_id: string): Session => ({ ...writable, is_streaming: false, session_id, owner_attachment: { state: 'attached', reason: null, can_submit: true,
    can_interrupt: false, can_attach: false, restarting: false, revision: 1, execution_generation: 1, admissions: [], queued_input_count: 0 } })
  const pathRows = (before: string, ...rows: [label: string, insert: string, kind: 'file' | 'folder'][]): PathCompletions => ({ available: true, reason: null,
    replace_from: before.lastIndexOf(' ') + 1, items: rows.map(([label, insert, kind]) => ({ label, detail: '', kind, insert })) })
  const noPath: PathCompletions = { available: true, reason: null, replace_from: null, items: [] }

  it('inserts only the picked server text at the caret, keeping the rest of the draft, and Escape closes the list (TAL-1342)', async () => {
    vi.mocked(api.completePaths).mockReset().mockImplementation((_sid, before) => Promise.resolve(
      ['read src/ma', 'read src/mai'].includes(before) ? pathRows(before, ['main.py', 'src/main.py', 'file'], ['mail/', 'src/mail/', 'folder']) : noPath))
    renderComposer(owned('owner-chat'))
    const box = screen.getByRole('textbox')
    await userEvent.type(box, 'read src/ma please')
    await userEvent.keyboard('{ArrowLeft>7/}')
    const list = await screen.findByRole('listbox', { name: 'Files' })
    await waitFor(() => expect(list).not.toHaveAttribute('aria-busy', 'true'))
    expect(api.completePaths).toHaveBeenLastCalledWith('owner-chat', 'read src/ma', expect.anything())
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
    // A changed draft asks again.
    await userEvent.keyboard('i')
    await waitFor(() => expect(screen.getByRole('listbox', { name: 'Files' })).not.toHaveAttribute('aria-busy', 'true'))
    await userEvent.keyboard('{ArrowDown}{Tab}')
    expect(box).toHaveValue('read src/mail/ please')
    await waitFor(() => expect((box as HTMLTextAreaElement).selectionStart).toBe('read src/mail/'.length))
  })

  it('starts each completed word at its first row, so moving the caret never strands the selection (TAL-1342)', async () => {
    vi.mocked(api.completePaths).mockReset().mockImplementation((_sid, before) => Promise.resolve(
      before === 'a/x' ? pathRows(before, ['x1', 'a/x1', 'file'], ['x2', 'a/x2', 'file'], ['x3', 'a/x3', 'file'])
        : before === 'a/x b/y' ? pathRows(before, ['y1', 'b/y1', 'file'], ['y2', 'b/y2', 'file']) : noPath))
    renderComposer(owned('owner-chat'))
    const box = screen.getByRole('textbox')
    await userEvent.type(box, 'a/x b/y')
    await userEvent.keyboard('{ArrowLeft>4/}')
    await screen.findByRole('option', { name: 'x3' })
    await waitFor(() => expect(screen.getByRole('listbox', { name: 'Files' })).not.toHaveAttribute('aria-busy', 'true'))
    await userEvent.keyboard('{ArrowDown}{ArrowDown}')
    expect(screen.getByRole('option', { name: 'x3' })).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{ArrowRight>4/}')
    await screen.findByRole('option', { name: 'y2' })
    await waitFor(() => expect(screen.getByRole('listbox', { name: 'Files' })).not.toHaveAttribute('aria-busy', 'true'))
    expect(screen.getByRole('option', { name: 'y1' })).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{Tab}')
    expect(box).toHaveValue('a/x b/y1')
  })

  it('hides one chat\'s settled rows the moment another chat opens (TAL-1342)', async () => {
    vi.mocked(api.completePaths).mockReset().mockImplementation((sid, before) => Promise.resolve(sid === 'chat-a' ? pathRows(before, ['main.py', 'src/main.py', 'file']) : noPath))
    const view = renderComposer(owned('chat-a'))
    await userEvent.type(screen.getByRole('textbox'), 'src/')
    await waitFor(() => expect(screen.getByRole('listbox', { name: 'Files' })).not.toHaveAttribute('aria-busy', 'true'))
    view.rerenderSession(owned('chat-b'))
    // Chat B's draft has not settled yet, so chat A's answer is still the newest settled one: it never shows here.
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('never shows one chat\'s completions in another, shown or arriving late (TAL-1342)', async () => {
    const late = deferred<PathCompletions>()
    vi.mocked(api.completePaths).mockReset().mockImplementation((sid, before) => sid !== 'chat-a' ? new Promise<PathCompletions>(() => undefined)
      : before === 'src/' ? Promise.resolve(pathRows(before, ['main.py', 'src/main.py', 'file'])) : late.promise)
    const view = renderComposer(owned('chat-a'))
    await userEvent.type(screen.getByRole('textbox'), 'src/')
    await screen.findByRole('option', { name: /main\.py/ })
    await userEvent.keyboard('m')
    await waitFor(() => expect(api.completePaths).toHaveBeenCalledWith('chat-a', 'src/m', expect.anything()))
    view.rerenderSession(owned('chat-b'))
    await userEvent.type(screen.getByRole('textbox'), 'src/')
    await waitFor(() => expect(api.completePaths).toHaveBeenCalledWith('chat-b', 'src/', expect.anything()))
    expect(screen.queryByRole('listbox')).toBeNull()
    await act(async () => { late.resolve(pathRows('src/m', ['main.py', 'src/main.py', 'file'])); await late.promise })
    expect(screen.queryByRole('listbox')).toBeNull()
  })


  it("asks for the open chat's palette rows, which list its native owner's quick commands (TAL-1338)", async () => {
    vi.mocked(api.fetchCommands).mockResolvedValue({ commands: [{ name: 'deploy', aliases: [], handler: 'agent', clients: ['web', 'ios'], exec: true }] })
    renderComposer({ ...writable, is_streaming: false })
    await userEvent.type(screen.getByRole('textbox'), '/dep')
    await screen.findByRole('option', { name: /\/deploy/ })
    expect(api.fetchCommands).toHaveBeenLastCalledWith('dep', writable.session_id, expect.any(AbortSignal))
  })

  // TAL-2314: the server answers each typed prefix with its ranked rows; without a prefix it returns the whole catalog.
  const commandRows = (...names: string[]) => ({ commands: names.map((name): Command => ({ name, aliases: [], handler: 'client', clients: ['web', 'ios'], exec: false })) })
  const settled = () => waitFor(() => expect(screen.getByRole('listbox')).not.toHaveAttribute('aria-busy', 'true'))

  it.each(['Enter', 'Tab'])('%s picks the exact /mod the server ranks ahead of /model, and /mo keeps /model first (TAL-2314)', async (key) => {
    const ranked: Record<string, string[]> = { mo: ['model', 'mod'], mod: ['mod', 'model'] }
    vi.mocked(api.fetchCommands).mockImplementation((prefix?: unknown) => Promise.resolve(commandRows(...typeof prefix === 'string' ? ranked[prefix] ?? [] : ['model', 'mod'])))
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    for (const [typed, picked] of [['/mo', '/model '], ['/mod', '/mod ']] as const) {
      await userEvent.clear(box)
      await userEvent.type(box, typed)
      await screen.findByRole('option', { name: picked.trim() })
      await settled()
      fireEvent.keyDown(box, { key })
      expect(box).toHaveValue(picked)
    }
  })

  it('a slow answer never picks from another prefix, changes the typed text or runs anything (TAL-2314)', async () => {
    const mo = deferred<ReturnType<typeof commandRows>>()
    const mod = deferred<ReturnType<typeof commandRows>>()
    vi.mocked(api.fetchCommands).mockImplementation((prefix?: unknown) => prefix === 'mo' ? mo.promise : prefix === 'mod' ? mod.promise : Promise.resolve(commandRows('model', 'mod')))
    vi.mocked(api.startChat).mockClear()
    const onLocalCommand = vi.fn(() => Promise.resolve(true))
    renderComposer({ ...writable, is_streaming: false }, null, noop, undefined, undefined, onLocalCommand)
    const box = screen.getByRole('textbox')
    await userEvent.type(box, '/m')
    await screen.findByRole('option', { name: '/model' })
    await settled()
    // `/m`'s rows stay on screen, marked busy, while the newer prefixes load; no key, hover or click picks from them.
    await userEvent.type(box, 'od')
    expect(screen.getByRole('listbox')).toHaveAttribute('aria-busy', 'true')
    for (const key of ['ArrowDown', 'Tab']) fireEvent.keyDown(box, { key })
    fireEvent.mouseEnter(screen.getByRole('option', { name: '/mod' }))
    fireEvent.mouseDown(screen.getByRole('option', { name: '/model' }))
    expect(box).toHaveValue('/mod')
    // `/mo`'s answer arriving after `/mod`'s leaves the newer rows in place.
    await act(async () => { mod.resolve(commandRows('mod', 'model')); await mod.promise })
    await act(async () => { mo.resolve(commandRows('model', 'mod')); await mo.promise })
    await settled()
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['/mod', '/model'])
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(box).toHaveValue('/mod ')
    expect(onLocalCommand).not.toHaveBeenCalled()
    expect(api.startChat).not.toHaveBeenCalled()
  })

  it('closes slash suggestions on blur without changing the draft, drops combobox ARIA, and ignores stale Enter on refocus (TAL-3098)', async () => {
    vi.mocked(api.fetchCommands).mockResolvedValue(commandRows('help', 'history'))
    vi.mocked(api.startChat).mockResolvedValue({ stream_id: 'run-blur', session_id: 's1' })
    renderComposer({ ...writable, is_streaming: false })
    const outside = document.body.appendChild(document.createElement('button'))
    try {
      const box = document.querySelector<HTMLTextAreaElement>('#msg')!
      await userEvent.type(box, '/he')
      await screen.findByRole('option', { name: '/help' })
      await settled()
      expect(box).toHaveAttribute('role', 'combobox')
      expect(box).toHaveAttribute('aria-expanded', 'true')
      expect(box).toHaveAttribute('aria-controls')
      expect(box).toHaveAttribute('aria-activedescendant')
      expect(box).toHaveAttribute('aria-autocomplete', 'list')

      await userEvent.click(outside)
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(box).toHaveValue('/he')
      expect(box).not.toHaveAttribute('role')
      expect(box).not.toHaveAttribute('aria-expanded')
      expect(box).not.toHaveAttribute('aria-controls')
      expect(box).not.toHaveAttribute('aria-activedescendant')
      expect(box).not.toHaveAttribute('aria-autocomplete')

      await userEvent.click(box)
      expect(screen.queryByRole('listbox')).toBeNull()
      await userEvent.keyboard('{Enter}')
      await waitFor(() => expect(api.startChat).toHaveBeenCalledWith(expect.objectContaining({ message: '/he' })))
    } finally {
      outside.remove()
    }
  })

  it('reopens slash suggestions on edit after blur dismissal, including backspacing back to the dismissed draft (TAL-3098)', async () => {
    vi.mocked(api.fetchCommands).mockResolvedValue(commandRows('help'))
    renderComposer({ ...writable, is_streaming: false })
    const outside = document.body.appendChild(document.createElement('button'))
    try {
      const box = document.querySelector<HTMLTextAreaElement>('#msg')!
      await userEvent.type(box, '/he')
      await screen.findByRole('option', { name: '/help' })
      await settled()
      await userEvent.click(outside)
      expect(screen.queryByRole('listbox')).toBeNull()

      await userEvent.type(box, 'l')
      await screen.findByRole('listbox', { name: 'Commands' })
      await settled()
      await userEvent.keyboard('{Backspace}')
      expect(box).toHaveValue('/he')
      expect(screen.getByRole('listbox', { name: 'Commands' })).toBeInTheDocument()
      await settled()
      expect(screen.getByRole('option', { name: '/help' })).toBeInTheDocument()
    } finally {
      outside.remove()
    }
  })

  it('does not open slash suggestions when a late fetchCommands response resolves after blur (TAL-3098)', async () => {
    const pending = deferred<ReturnType<typeof commandRows>>()
    vi.mocked(api.fetchCommands).mockImplementation((prefix?: unknown) => prefix === 'he' ? pending.promise : Promise.resolve(commandRows('help')))
    renderComposer({ ...writable, is_streaming: false })
    const outside = document.body.appendChild(document.createElement('button'))
    try {
      const box = document.querySelector<HTMLTextAreaElement>('#msg')!
      await userEvent.type(box, '/he')
      await waitFor(() => expect(api.fetchCommands).toHaveBeenCalledWith('he', writable.session_id, expect.any(AbortSignal)))
      await userEvent.click(outside)
      await act(async () => { pending.resolve(commandRows('help')); await pending.promise })
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(box).toHaveValue('/he')
      expect(box).not.toHaveAttribute('role')
    } finally {
      outside.remove()
    }
  })

  it('closes owner path completions on blur and ignores a late completePaths response for that draft (TAL-3098)', async () => {
    const late = deferred<PathCompletions>()
    vi.mocked(api.completePaths).mockReset().mockImplementation((_sid, before) =>
      before === 'src/ma' ? Promise.resolve(pathRows(before, ['main.py', 'src/main.py', 'file']))
        : before === 'src/mai' ? late.promise : Promise.resolve(noPath))
    renderComposer(owned('owner-chat'))
    const outside = document.body.appendChild(document.createElement('button'))
    try {
      const box = document.querySelector<HTMLTextAreaElement>('#msg')!
      await userEvent.type(box, 'src/ma')
      await screen.findByRole('listbox', { name: 'Files' })
      await settled()
      await userEvent.click(outside)
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(box).toHaveValue('src/ma')
      expect(box).not.toHaveAttribute('role')
      expect(box).not.toHaveAttribute('aria-expanded')

      await userEvent.type(box, 'i')
      await waitFor(() => expect(api.completePaths).toHaveBeenCalledWith('owner-chat', 'src/mai', expect.anything()))
      await userEvent.click(outside)
      await act(async () => { late.resolve(pathRows('src/mai', ['main.py', 'src/main.py', 'file'])); await late.promise })
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(box).toHaveValue('src/mai')
    } finally {
      outside.remove()
    }
  })

  it('keeps suggestions open when blur happens because the browser tab or window lost focus (TAL-3098)', async () => {
    vi.mocked(api.fetchCommands).mockResolvedValue(commandRows('help'))
    renderComposer({ ...writable, is_streaming: false })
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    try {
      const box = document.querySelector<HTMLTextAreaElement>('#msg')!
      await userEvent.type(box, '/he')
      await screen.findByRole('option', { name: '/help' })
      await settled()
      act(() => box.blur())
      expect(screen.getByRole('listbox', { name: 'Commands' })).toBeInTheDocument()
      expect(box).toHaveValue('/he')
    } finally {
      hasFocus.mockRestore()
    }
  })

  it('keeps focus when picking a suggestion, leaves the list open on scrollbar press without blocking scroll, and closes on outside press (TAL-3098)', async () => {
    vi.mocked(api.fetchCommands).mockResolvedValue(commandRows('help', 'history'))
    renderComposer({ ...writable, is_streaming: false })
    const outside = document.body.appendChild(document.createElement('button'))
    try {
      const box = document.querySelector<HTMLTextAreaElement>('#msg')!
      await userEvent.type(box, '/he')
      await screen.findByRole('option', { name: '/help' })
      await settled()
      const list = screen.getByRole('listbox', { name: 'Commands' })
      fireEvent.pointerDown(list)
      expect(fireEvent.mouseDown(list)).toBe(true)
      act(() => box.blur())
      fireEvent.pointerUp(list)
      expect(screen.getByRole('listbox', { name: 'Commands' })).toBeInTheDocument()

      fireEvent.pointerDown(outside)
      expect(screen.queryByRole('listbox')).toBeNull()

      await userEvent.type(box, 'l')
      const help = await screen.findByRole('option', { name: '/help' })
      await settled()
      fireEvent.mouseDown(help)
      expect(box).toHaveValue('/help ')
      expect(document.activeElement).toBe(box)
    } finally {
      outside.remove()
    }
  })

  it('closes slash suggestions on Escape without altering the draft and reopens on edit (TAL-3098)', async () => {
    vi.mocked(api.fetchCommands).mockResolvedValue(commandRows('help'))
    renderComposer({ ...writable, is_streaming: false })
    const box = document.querySelector<HTMLTextAreaElement>('#msg')!
    await userEvent.type(box, '/he')
    await screen.findByRole('option', { name: '/help' })
    await settled()

    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(box).toHaveValue('/he')
    expect(box).not.toHaveAttribute('role')
    expect(box).not.toHaveAttribute('aria-expanded')
    expect(box).not.toHaveAttribute('aria-controls')
    expect(box).not.toHaveAttribute('aria-activedescendant')
    expect(box).not.toHaveAttribute('aria-autocomplete')

    await userEvent.type(box, 'l')
    await screen.findByRole('listbox', { name: 'Commands' })
    await settled()
    expect(screen.getByRole('option', { name: '/help' })).toBeInTheDocument()
  })

  it.each([
    ['/agents', false],
    ['/agents foo', false],
    ['/agents/notes.md summarize', true],
    ['/tmp/example.js explain', true],
  ])('routes slash-looking text by the server\'s decision, with no browser catalog (TAL-1926, TAL-1927): %s', async (text, sendAsText) => {
    vi.mocked(api.startChat).mockClear().mockResolvedValue({ stream_id: 'path-message', session_id: 's1' })
    vi.mocked(showToast).mockClear()
    const onLocalCommand = vi.fn(() => Promise.resolve(false))
    renderComposer(writable, null, noop, undefined, undefined, onLocalCommand)
    await act(async () => { await Promise.resolve() })
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: text } })
    fireEvent.keyDown(box, { key: 'Enter' })
    if (sendAsText) {
      await waitFor(() => expect(api.startChat).toHaveBeenCalledWith(expect.objectContaining({ session_id: 's1', message: text })))
      expect(showToast).not.toHaveBeenCalled()
    } else {
      await waitFor(() => expect(showToast).toHaveBeenCalledWith('/agents runs only in the Hermes CLI.', 3000))
      expect(box).toHaveValue(text)
      expect(onLocalCommand).not.toHaveBeenCalled()
      expect(api.startChat).not.toHaveBeenCalled()
    }
  })

  // TAL-314, TAL-1927: the server resolves a typed alias and says which client runs each command; the catalog only suggests.
  it('runs a typed alias as the server decides and refuses a command Web cannot run', async () => {
    vi.mocked(api.fetchCommands).mockImplementation((prefix) => Promise.resolve({ commands: ['f', 'fo', 'for', 'fork'].includes(prefix) ? [{ name: 'branch', aliases: ['fork'], handler: 'client', clients: ['web', 'ios'], exec: false }] : [] }))
    decide({ '/fork Copy': client('branch', 'Copy'), '/history': { kind: 'unsupported', name: 'history', message: '/history runs only in the Hermes CLI.' } })
    vi.mocked(api.startBackground).mockResolvedValue({ ok: true, task_id: 'bg1', stream_id: 'bgs', session_id: 'hidden' })
    vi.mocked(api.startChat).mockClear()
    const onLocalCommand = vi.fn((name: string) => Promise.resolve(name === 'branch'))
    renderComposer({ ...writable, is_streaming: false }, null, noop, undefined, undefined, onLocalCommand)
    const box = screen.getByRole('textbox')
    // The palette shows the server's entry for the typed alias once it arrives.
    await userEvent.type(box, '/fo')
    expect(await screen.findByRole('option', { name: /\/branch/ })).toBeInTheDocument()
    await userEvent.clear(box)
    await userEvent.type(box, '/fork Copy{Enter}')
    await waitFor(() => expect(onLocalCommand).toHaveBeenCalledWith('branch', 'Copy', expect.anything()))
    await userEvent.type(box, '/bg summarize repo{Enter}')
    await waitFor(() => expect(api.startBackground).toHaveBeenCalledWith('s1', 'summarize repo'))
    onLocalCommand.mockClear()
    vi.mocked(showToast).mockClear()
    await userEvent.type(box, '/history{Enter}')
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('/history runs only in the Hermes CLI.', 3000))
    expect(box).toHaveValue('/history')
    expect(onLocalCommand).not.toHaveBeenCalled()
    expect(api.startChat).not.toHaveBeenCalled()
  })

  // TAL-1927: a decision that arrives late acts only on the draft and chat it was asked for, and only once.
  it.each([
    ['nothing', 1, '/reload_skills'],
    ['the draft', 0, '/reload_skills now'],
    ['the chat', 0, '/reload_skills'],
    ['the attachments', 0, '/reload_skills'],
  ] as const)('runs a late decision once, and not at all after %s changed', async (changed, runs, left) => {
    const decision = deferred<CommandDecision>()
    vi.mocked(api.classifyCommand).mockReturnValue(decision.promise)
    vi.mocked(api.execCommand).mockReset().mockResolvedValue({ output: 'Reloaded.' })
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '/reload_skills' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.keyDown(box, { key: 'Enter' })
    if (changed === 'the draft') fireEvent.change(box, { target: { value: left } })
    if (changed === 'the chat') act(() => resetConnectionsForTests())
    if (changed === 'the attachments') {
      vi.mocked(api.uploadFile).mockResolvedValue({ filename: 'late.txt', path: '/synthetic/late.txt', size: 1, mime: 'text/plain' })
      fireEvent.change(document.querySelector<HTMLInputElement>('#fileInput')!, { target: { files: [new File(['x'], 'late.txt', { type: 'text/plain' })] } })
      await waitFor(() => expect(document.querySelector('.attach-tray [data-status="done"]')).not.toBeNull())
    }
    await act(async () => { decision.resolve({ kind: 'exec', name: 'reload-skills', args: '' }); await decision.promise })
    await waitFor(() => expect(api.execCommand).toHaveBeenCalledTimes(runs))
    expect(box).toHaveValue(runs ? '' : left)
    if (changed === 'the attachments') expect(screen.getByRole('button', { name: 'Remove late.txt' })).toBeVisible()
  })

  // TAL-2922: the unsaved chat sends a command, then another chat sends while it is classified. `reopened` returns to New
  // Chat before or after the classification is answered; the exec answer would run it if anything still acted on it.
  async function leaveNewChatMidClassification(reopened: 'before' | 'after') {
    const classified = deferred<CommandDecision>()
    vi.mocked(api.classifyCommand).mockReset().mockImplementation((text) => text === '/reload-skills' ? classified.promise : Promise.resolve({ kind: 'text' }))
    vi.mocked(api.execCommand).mockReset().mockResolvedValue({ output: 'Reloaded.' })
    const start = deferred<Awaited<ReturnType<typeof api.startChat>>>()
    vi.mocked(api.startChat).mockReturnValueOnce(start.promise)
    vi.mocked(showToast).mockClear()
    const ensure = vi.fn(() => new Promise<Session>(noop))
    const onQueue = vi.fn()
    // Slash text turns the box into the palette's combobox; the id names it in every state.
    const box = () => document.querySelector<HTMLTextAreaElement>('#msg')!
    const view = renderComposer(null, null, onQueue, undefined, ensure, undefined, { newChatKey: 'default\0' })
    fireEvent.change(box(), { target: { value: '/reload-skills' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    view.switchChat({ ...writable, is_streaming: false })
    await userEvent.type(box(), 'Hello there{Enter}')
    await waitFor(() => expect(api.startChat).toHaveBeenCalledWith(expect.objectContaining({ session_id: 's1', message: 'Hello there' })))
    await userEvent.type(box(), 'newer draft')
    if (reopened === 'before') {
      view.switchChat(null)
      await waitFor(() => expect(box()).toHaveValue('/reload-skills'))
      await userEvent.type(box(), ' now')
    }
    await act(async () => { classified.resolve({ kind: 'exec', name: 'reload-skills', args: '' }); await classified.promise })
    if (reopened === 'after') {
      expect(box()).toHaveValue('newer draft')
      view.switchChat(null)
    }
    await act(async () => { start.resolve({ stream_id: 'run', session_id: 's1' }); await start.promise })
    return { view, box, ensure, onQueue }
  }

  it.each(['after', 'before'] as const)('returns a New Chat command to that New Chat, reopened %s its late decision, and runs nothing (TAL-2922)', async (reopened) => {
    const { box, ensure, onQueue } = await leaveNewChatMidClassification(reopened)
    await waitFor(() => expect(box()).toHaveValue(reopened === 'after' ? '/reload-skills' : '/reload-skills now'))
    expect(api.execCommand).not.toHaveBeenCalled()
    expect(api.startChat).toHaveBeenCalledOnce()
    expect(ensure).not.toHaveBeenCalled()
    expect(onQueue).not.toHaveBeenCalled()
    expect(showToast).not.toHaveBeenCalled()
  })

  it('sends a returned New Chat command once through the normal path, and returns it no more (TAL-2922)', async () => {
    const { view, box } = await leaveNewChatMidClassification('after')
    await waitFor(() => expect(box()).toHaveValue('/reload-skills'))
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(api.execCommand).toHaveBeenCalledOnce())
    expect(box()).toHaveValue('')
    view.switchChat({ ...writable, is_streaming: false })
    view.switchChat(null)
    expect(box()).toHaveValue('')
  })

  // TAL-2922: a chat left mid-classification keeps its stored draft and shows no error for the classification it cancelled.
  it('shows no error when a chat closes while its text is being classified (TAL-2922)', async () => {
    vi.mocked(api.classifyCommand).mockReset().mockReturnValue(new Promise<CommandDecision>(noop))
    vi.mocked(showToast).mockClear()
    const view = renderComposer({ ...writable, is_streaming: false })
    const box = () => document.querySelector<HTMLTextAreaElement>('#msg')!
    fireEvent.change(box(), { target: { value: '/reload-skills' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(api.classifyCommand).toHaveBeenCalled())
    view.switchChat({ ...writable, session_id: 's2', is_streaming: false })
    view.switchChat({ ...writable, is_streaming: false })
    await waitFor(() => expect(box()).toHaveValue('/reload-skills'))
    expect(showToast).not.toHaveBeenCalled()
  })

  it('keeps the draft when classifying fails, and never replays a start whose outcome is unknown (TAL-1927)', async () => {
    let classified = 0
    vi.mocked(api.classifyCommand).mockImplementation(() => ++classified === 1 ? Promise.reject(new Error('Network down')) : Promise.resolve({ kind: 'text' }))
    vi.mocked(api.startChat).mockClear().mockRejectedValue(new ApiError({ kind: 'network', path: '/api/chat/start', message: 'Connection lost' }))
    vi.mocked(showToast).mockClear()
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Ship it' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Network down', 4000, 'error'))
    expect(box).toHaveValue('Ship it')
    expect(box).toBeEnabled()
    expect(screen.queryByText(/Pending/)).toBeNull()
    expect(api.startChat).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(api.startChat).toHaveBeenCalledOnce())
    await act(async () => { await Promise.resolve() })
    expect(api.startChat).toHaveBeenCalledOnce()
  })

  it('offers Reload while an unconfirmed send cannot be checked, then only Retry once the server lacks it (TAL-3095, TAL-3608)', async () => {
    vi.mocked(api.startChat).mockClear().mockRejectedValue(new ApiError({ kind: 'timeout', path: '/api/chat/start', message: 'Timed out' }))
    vi.mocked(api.fetchSession).mockReset().mockRejectedValueOnce(new ApiError({ kind: 'timeout', path: '/api/session', message: 'Timed out' })).mockResolvedValue({ session: { ...writable, is_streaming: false } })
    renderComposer({ ...writable, is_streaming: false })
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Ship it' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByText('Send not confirmed')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.getByText('Send not confirmed')).toBeInTheDocument()
    expect(screen.queryByText(/Pending/)).toBeNull()
    expect(box).toHaveValue('')
    expect(api.startChat).toHaveBeenCalledOnce()
    // The first request may still be under way, so the text cannot be taken back and sent as another message.
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
  })

  it('names a busy send by the server\'s decision for the draft (TAL-1927)', async () => {
    decide({ '/aside how big is it?': client('btw', 'how big is it?') })
    renderComposer(writable, running())
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '/aside how big is it?' } })
    expect(await screen.findByRole('button', { name: 'Send message' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'how big is it?' } })
    expect(await screen.findByRole('button', { name: 'Steer current response' })).toBeInTheDocument()
  })

  // TAL-882: a refused local command (`/goal gate add` without a goal) shows the server's reason and keeps the text.
  it('shows why a local command was refused and keeps the typed command', async () => {
    decide({ '/goal gate add true': client('goal', 'gate add true') })
    vi.mocked(showToast).mockClear()
    const onLocalCommand = vi.fn(() => Promise.reject(new Error('/goal gate add: no active goal')))
    renderComposer({ ...writable, is_streaming: false }, null, noop, undefined, undefined, onLocalCommand)
    const box = screen.getByRole('textbox')
    await userEvent.type(box, '/goal gate add true{Enter}')
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('/goal gate add: no active goal', 5000, 'error'))
    expect(onLocalCommand).toHaveBeenCalledWith('goal', 'gate add true', expect.anything())
    expect(box).toHaveValue('/goal gate add true')
  })

  it.each(['retry', 'undo', 'clear'])('restores a refused /%s after newer text', async (command) => {
    const decision = deferred<boolean | 'refused'>()
    renderComposer({ ...writable, is_streaming: false }, null, noop, undefined, undefined, () => decision.promise)
    const box = screen.getByRole('textbox')
    await userEvent.type(box, `/${command}{Enter}`)
    await waitFor(() => expect(box).toHaveValue(''))
    await userEvent.type(box, 'Newer draft')
    await act(async () => { decision.resolve('refused'); await decision.promise })
    expect(box).toHaveValue(`Newer draft\n\n/${command}`)
  })

  it('restores a history command after a thrown failure but fences an auth change', async () => {
    const decision = deferred<boolean>()
    renderComposer({ ...writable, is_streaming: false }, null, noop, undefined, undefined, () => decision.promise.then(() => { throw new Error('Refused') }))
    const box = screen.getByRole('textbox')
    await userEvent.type(box, '/retry{Enter}')
    await waitFor(() => expect(box).toHaveValue(''))
    await userEvent.type(box, 'Newer identity')
    act(() => resetConnectionsForTests())
    await act(async () => { decision.resolve(false); await decision.promise })
    expect(box).toHaveValue('Newer identity')
  })

  // TAL-561: an entry the server marks `exec` runs through the exec route; its output shows above the composer.
  it('runs a server command through exec and shows its output, never starting a turn', async () => {
    decide({ '/reload-skills': { kind: 'exec', name: 'reload-skills', args: '' } })
    vi.mocked(api.execCommand).mockReset().mockResolvedValue({ output: 'Reloaded skills from disk.\nTotal skills: 5' })
    vi.mocked(api.startChat).mockClear()
    const onLocalCommand = vi.fn(() => Promise.resolve(false))
    renderComposer({ ...writable, is_streaming: false }, null, noop, undefined, undefined, onLocalCommand)
    const box = screen.getByRole('textbox')
    await userEvent.type(box, '/reload_skills {Enter}')
    await waitFor(() => expect(api.execCommand).toHaveBeenCalledWith('/reload_skills', 's1', expect.any(AbortSignal)))
    const openOutput = async () => { await userEvent.click(await screen.findByRole('button', { name: /^Command output: \/reload/ })); return screen.findByRole('region', { name: 'Command output' }) }
    await waitFor(() => expect(screen.getByRole('button', { name: /^Command output:/ })).not.toHaveTextContent('Running'))
    // Screen readers hear the output without opening it.
    expect(within(document.querySelector<HTMLElement>('[data-notice="command"]')!).getByRole('status')).toHaveTextContent('Total skills: 5')
    const output = await openOutput()
    await waitFor(() => { expect(output).toHaveTextContent('Total skills: 5') })
    await userEvent.keyboard('{Escape}')
    expect(box).toHaveValue('')
    expect(onLocalCommand).not.toHaveBeenCalled()
    expect(api.startChat).not.toHaveBeenCalled()

    vi.mocked(api.execCommand).mockRejectedValue(new Error('Hermes Agent sidecar is not running'))
    await userEvent.type(box, '/reload-skills {Enter}')
    await waitFor(() => expect(document.querySelector('[data-notice="command"]')).toHaveAttribute('data-tone', 'error'))
    expect(await openOutput()).toHaveTextContent('Command failed: Hermes Agent sidecar is not running')
    expect(api.startChat).not.toHaveBeenCalled()
  })

  // TAL-518, TAL-1340: `/btw` asks the server's side-question route; a native launch whose outcome is unknown keeps its question and recovers the answer.
  const askUnknownSideQuestion = async (disconnected: boolean) => {
    vi.mocked(api.steerChat).mockClear()
    vi.mocked(api.startChat).mockClear()
    vi.mocked(api.askBtw).mockReset().mockResolvedValue({ stream_id: 'side', session_id: 'hidden', parent_session_id: 's1', task_id: 'side-native', launch: { state: 'accepted' as const, task_id: 'side-native' } })
    let side: ChatStreamCallbacks | null = null
    const closed = vi.fn()
    vi.mocked(openChatStream).mockImplementation((streamId, _replay, cb) => { if (streamId === 'side') side = cb; return { close: streamId === 'side' ? closed : noop, readyState: () => 1 } })
    renderComposer({ ...writable, is_streaming: false }, null)
    await userEvent.type(screen.getByRole('textbox'), '/btw how big is it?{Enter}')
    await waitFor(() => expect(vi.mocked(api.askBtw).mock.calls.length + vi.mocked(api.steerChat).mock.calls.length + vi.mocked(api.startChat).mock.calls.length).toBeGreaterThan(0))
    expect(api.steerChat).not.toHaveBeenCalled()
    expect(api.startChat).not.toHaveBeenCalled()
    expect(api.askBtw).toHaveBeenCalledWith('s1', 'how big is it?')
    expect(screen.getByRole('textbox')).toHaveValue('')
    await userEvent.click(await screen.findByRole('button', { name: 'Side question — not in history: how big is it?' }))
    const panel = await screen.findByRole('region', { name: 'Side question — not in history' })
    expect(panel).toHaveTextContent('how big is it?')
    await waitFor(() => expect(side).not.toBeNull())
    act(() => {
      if (disconnected) side!.onError!(SSE_CLOSED)
      else side!.onEvent({ event: 'apperror', data: { message: 'Reopen the owner before sending again.', launch_state: 'unknown' } }, 'side:2')
    })
    expect(panel).toHaveTextContent('Outcome unknown')
    if (!disconnected) expect(panel).toHaveTextContent('Reopen the owner before sending again.')
    vi.mocked(api.fetchBackgroundResult).mockResolvedValue({ task_id: 'side-native', text: 'Recovered answer.', launch_state: 'accepted' })
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(api.fetchBackgroundResult).toHaveBeenCalledWith('s1', 'side-native'))
    await userEvent.click(screen.getByRole('button', { name: 'Side question — not in history: how big is it?' }))
    expect(await screen.findByRole('region', { name: 'Side question — not in history' })).toHaveTextContent('Recovered answer.')
    expect(closed).toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Side question — not in history' })).toBeNull())
  }

  it.each([false, true])('preserves an unknown native side-question outcome without resending, disconnected=%s (TAL-1340)', async (disconnected) => {
    resetStreamStoreForTests()
    await askUnknownSideQuestion(disconnected)
    expect(api.askBtw).toHaveBeenCalledOnce()
    expect(api.startChat).not.toHaveBeenCalled()
  })

  it.each(['Check the backup logs too', '/steer Check the backup logs too'])('sends a steer with its id and shows it as sending until the server has it: %s (TAL-425)', async (typed) => {
    vi.mocked(api.steerChat).mockResolvedValue({ accepted: true, steer_id: 'ignored' })
    renderComposer(writable, running())
    await userEvent.type(screen.getByRole('textbox'), `${typed}{Enter}`)
    await waitFor(() => expect(api.steerChat).toHaveBeenCalled())
    expect(getStreamState().turns.s1!.pendingSteers).toMatchObject([{ text: 'Check the backup logs too', state: 'sending' }])
    const steerId = getStreamState().turns.s1!.pendingSteers[0]!.steerId
    expect(api.steerChat).toHaveBeenCalledWith({ session_id: 's1', text: 'Check the backup logs too', steer_id: steerId })
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it.each([
    ['accepts it', () => Promise.resolve({ accepted: true, steer_id: 'ignored' }), true],
    ['refuses it', () => Promise.resolve({ accepted: false, fallback: 'not_running' as const, stream_id: null }), false],
    ['refuses it with an error', () => Promise.reject(new ApiError({ kind: 'http', status: 409, path: '/api/chat/steer', message: 'Steer refused' })), false],
  ])('keeps a steer with a lost response shown and asks again under its id until the server %s (TAL-3608)', async (_name, answer, delivered) => {
    const again = deferred<undefined>()
    vi.mocked(api.steerChat).mockReset()
      .mockRejectedValueOnce(new ApiError({ kind: 'network', path: '/api/chat/steer', message: 'Connection lost' }))
      // A proxy's 502 on the repeat does not say what became of the first request either.
      .mockRejectedValueOnce(new ApiError({ kind: 'http', status: 502, path: '/api/chat/steer', message: 'Bad gateway' }))
      .mockImplementationOnce(async () => { await again.promise; return answer() })
    renderComposer(writable, running())
    await userEvent.type(screen.getByRole('textbox'), 'Check the backup logs too{Enter}')
    await waitFor(() => expect(api.steerChat).toHaveBeenCalledTimes(3))
    const bodies = vi.mocked(api.steerChat).mock.calls.map(([body]) => body)
    expect(bodies).toEqual(Array(3).fill(bodies[0]))
    const shown = [{ text: 'Check the backup logs too', state: 'sending' }]
    expect(getStreamState().turns.s1!.pendingSteers).toMatchObject(shown)
    expect(screen.getByRole('textbox')).toHaveValue('')
    await act(async () => { again.resolve(undefined); await again.promise })
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(delivered ? '' : 'Check the backup logs too'))
    expect(getStreamState().turns.s1!.pendingSteers).toMatchObject(delivered ? shown : [])
    expect(api.steerChat).toHaveBeenCalledTimes(3)
  })

  it('follows the turn the server started when a message lands during a background turn (TAL-460)', async () => {
    vi.mocked(api.steerChat).mockResolvedValue({ accepted: true, fallback: null, stream_id: 'mine', steer_id: 'ignored', started_turn: { stream_id: 'mine', session_id: 's1', turn_id: 'mine' } })
    renderComposer({ ...writable, active_stream_id: 'run', active_turn_origin: 'background' }, running())
    expect(screen.getByRole('status')).toHaveTextContent('Working on background results')
    await userEvent.type(screen.getByRole('textbox'), 'What about my question?{Enter}')
    await waitFor(() => expect(getStreamState().turns.s1).toMatchObject({ streamId: 'mine', turnId: 'mine', userText: 'What about my question?', pendingSteers: [] }))
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('renders the context ring from the server figures alone (TAL-299)', () => {
    const idle = { ...writable, is_streaming: false }
    // Raw counters without the server percent (a cumulative total, no window) show no percentage: no guessed window, never over 100.
    const { unmount } = renderComposer({ ...idle, input_tokens: 900_000, last_prompt_tokens: 900_000, context_usage_percent: null, context_used_tokens: 900_000, context_window_tokens: null })
    expect(document.getElementById('ctxIndicator')).toBeNull()
    unmount()
    const second = renderComposer({ ...idle, last_prompt_tokens: 120_000, post_compression_context_tokens_estimate: 10_347, context_length: 128_000, context_used_tokens: 10_347, context_window_tokens: 128_000, context_usage_percent: 8, context_threshold_percent: 78 })
    expect(document.getElementById('ctxPercent')).toHaveTextContent('8')
    expect(document.getElementById('ctxIndicator')?.getAttribute('aria-label')).toMatch(/: 8% \(10,347 \/ 128,000\) · .*: 78%$/)
    second.unmount()
    // A threshold under half a percent of a large window is the server's 0, still shown.
    renderComposer({ ...idle, context_used_tokens: 10_000, context_window_tokens: 1_000_000, context_usage_percent: 1, context_threshold_percent: 0 })
    expect(document.getElementById('ctxIndicator')?.getAttribute('aria-label')).toMatch(/ · .*: 0%$/)
  })

  it('labels the window only when the server says it is a pin or a default (TAL-1908)', async () => {
    const figures = { ...writable, is_streaming: false, context_used_tokens: 3_790, context_window_tokens: 256_000, context_usage_percent: 1 }
    for (const [context_window_source, shown] of [['fallback', '3,790 / 256,000 (fallback)'], ['pinned', '3,790 / 256,000 (pinned)'], [null, '3,790 / 256,000']] as const) {
      const { unmount } = renderComposer({ ...figures, context_window_source })
      expect(document.getElementById('ctxIndicator')?.getAttribute('aria-label')).toContain(`(${shown})`)
      await userEvent.click(document.getElementById('ctxIndicator')!)
      expect(within(await screen.findByRole('dialog')).getByText(shown)).toBeInTheDocument()
      unmount()
    }
  })

  it('offers Compress now only when the server says it would start, and shows a zero cost (TAL-614)', async () => {
    renderComposer({ ...writable, is_streaming: false, context_used_tokens: 900, context_window_tokens: 128_000, context_usage_percent: 1, estimated_cost: 0, can_compress: false })
    await userEvent.click(document.getElementById('ctxIndicator')!)
    const popup = await screen.findByRole('dialog')
    expect(popup).toHaveTextContent('Estimated cost: $0.00')
    expect(within(popup).queryByRole('button', { name: 'Compress now' })).toBeNull()
  })

  it('updates the busy action for held modifiers and clears it on release or blur (TAL-1796)', () => {
    renderComposer(writable, running())
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Next step' } })
    fireEvent.keyDown(box, { key: 'Control', ctrlKey: true })
    expect(screen.getByRole('button', { name: 'Queue message' })).toHaveAttribute('title', 'Queue message')
    expect(document.querySelector('.send-mode-icon[data-active="true"] svg')).toHaveClass('lucide-list-plus')
    expect(document.querySelector('.send-mode-label')).toHaveTextContent('Queue message')
    fireEvent.keyUp(box, { key: 'Control' })
    expect(screen.getByRole('button', { name: 'Steer current response' })).toBeInTheDocument()
    fireEvent.keyDown(box, { key: 'Alt', altKey: true })
    expect(screen.getByRole('button', { name: 'Interrupt and send' })).toBeInTheDocument()
    expect(document.querySelector('.send-mode-icon[data-active="true"] svg')).toHaveClass('lucide-skip-forward')
    fireEvent.blur(window)
    expect(screen.getByRole('button', { name: 'Steer current response' })).toBeInTheDocument()
    fireEvent.keyDown(box, { key: 'Control', ctrlKey: true })
    fireEvent.blur(box)
    expect(screen.getByRole('button', { name: 'Steer current response' })).toBeInTheDocument()
  })

  it('keeps Send and Stop in one cell with only the active action accessible (TAL-1796)', () => {
    const view = renderComposer(writable)
    const stop = document.querySelector('#btnStop')!
    expect(stop).toHaveAttribute('inert')
    expect(stop).toHaveAttribute('aria-hidden', 'true')
    view.rerenderWith(running())
    expect(document.querySelector('#btnStop')).toBe(stop)
    expect(screen.getByRole('button', { name: 'Stop response' }).parentElement).toHaveClass('send-primary')
    expect(stop.parentElement?.querySelector('.send-btn:not(.stop)')).toHaveAttribute('inert')
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Draft' } })
    expect(document.querySelector('.send-busy')).toHaveAttribute('data-visible', 'true')
    fireEvent.change(box, { target: { value: '' } })
    expect(document.querySelector('.send-busy')).toHaveAttribute('data-visible', 'false')
    expect(screen.queryByRole('button', { name: 'Steer current response' })).toBeNull()
    view.rerenderWith(null)
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
    expect(stop).toHaveAttribute('inert')
  })

  it('names the busy action in the placeholder only while the busy hint is on, and follows the switch without a reload (TAL-2148)', () => {
    const view = renderComposer(writable, running(), noop, { default_message_mode: 'queue', show_busy_placeholder_hint: false })
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', expect.stringMatching(/^Message /))
    view.rerenderSettings({ default_message_mode: 'queue', show_busy_placeholder_hint: true })
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Enter = queue | Ctrl+Enter = steer | Alt+Enter = interrupt')
  })

  // Each chord shown is one the routing table above sends with; a phone keeps the slash commands (TAL-2284).
  it.each([
    ['MacIntel', 'enter', 'steer', false, 'Enter = steer | ⌃Enter = queue | ⌥Enter = interrupt'],
    ['Linux x86_64', 'enter', 'steer', false, 'Enter = steer | Ctrl+Enter = queue | Alt+Enter = interrupt'],
    ['Win32', 'ctrl+enter', 'queue', false, 'Ctrl+Enter = queue | Ctrl+Shift+Enter = steer | Ctrl+Alt+Enter = interrupt'],
    ['MacIntel', 'ctrl+enter', 'interrupt', false, '⌘Enter = interrupt | ⌃Enter = queue'],
    ['Linux x86_64', 'enter', 'steer', true, 'Enter = steer | /queue | /background | /interrupt'],
  ] as const)('hints %s %s busy %s chords (phone %s) as %s (TAL-2284)', (platform, sendKey, mode, phone, hint) => {
    window.matchMedia = vi.fn(() => ({ matches: phone, addEventListener: noop, removeEventListener: noop })) as unknown as typeof window.matchMedia
    const platformGetter = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    renderComposer(writable, running(), noop, { send_key: sendKey, default_message_mode: mode })
    platformGetter.mockRestore()
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', hint)
  })

  it('labels the mid-turn arrow by the queue busy mode and queues on click', async () => {
    const onQueue = vi.fn()
    renderComposer(writable, running(), onQueue, { default_message_mode: 'queue' })
    await userEvent.type(screen.getByRole('textbox'), 'Then do z')
    await userEvent.click(screen.getByRole('button', { name: 'Queue message' }))
    expect(onQueue).toHaveBeenCalledWith(expect.objectContaining({ text: 'Then do z' }))
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('takes back a steer\'s text after the draft, with a blank line between, and focuses the box', async () => {
    renderComposer(writable, running())
    await userEvent.type(screen.getByRole('textbox'), 'Draft so far')
    act(() => { returnToComposer('s1', 'Check b too') })
    expect(screen.getByRole('textbox')).toHaveValue('Draft so far\n\nCheck b too')
    expect(screen.getByRole('textbox')).toHaveFocus()
    act(() => { returnToComposer('other-session', 'not here') })
    expect(screen.getByRole('textbox')).toHaveValue('Draft so far\n\nCheck b too')
  })

  it('quotes multi-line selected text after the exact draft and preserves its cursor and attachments', async () => {
    vi.mocked(api.uploadFile).mockResolvedValue({ filename: 'notes.txt', path: '/synthetic/notes.txt', size: 1, mime: 'text/plain' })
    const view = renderComposer(writable)
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(box, { target: { value: 'Draft  ' } })
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')!
    fireEvent.change(input, { target: { files: [new File(['x'], 'notes.txt', { type: 'text/plain' })] } })
    await screen.findByText('notes.txt')
    box.setSelectionRange(2, 4, 'backward')
    act(() => { returnToComposer('s1', '**Markdown**\n\n```ts\nconst café = "🦜"\n```', 'quote') })
    expect(box).toHaveValue('Draft  \n\n> **Markdown**\n> \n> ```ts\n> const café = "🦜"\n> ```\n\n')
    expect([box.selectionStart, box.selectionEnd, box.selectionDirection]).toEqual([2, 4, 'backward'])
    expect(screen.getByText('notes.txt')).toBeInTheDocument()
    expect(api.startChat).not.toHaveBeenCalled()
    expect(api.steerChat).not.toHaveBeenCalled()
  })

  it('ignores empty, oversized, wrong-chat and unmounted selection quotes without buffering them', () => {
    const view = renderComposer(writable)
    const box = screen.getByRole('textbox')
    for (const selected of ['', '  \n', 'x'.repeat(16_001)]) act(() => { returnToComposer('s1', selected, 'quote') })
    act(() => { returnToComposer('other-session', 'wrong chat', 'quote') })
    expect(box).toHaveValue('')
    view.unmount()
    act(() => { returnToComposer('s1', 'after unmount', 'quote') })
    renderComposer(writable)
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('does not deliver a quote across a chat switch', () => {
    const view = renderComposer(writable)
    view.rerenderSession({ ...writable, session_id: 'other-session' })
    act(() => { returnToComposer('s1', 'old selection', 'quote') })
    view.rerenderSession(writable)
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('preserves the last composer cursor when browser selection resets the inactive textarea', () => {
    renderComposer(writable, null, noop, undefined, undefined, undefined, { locked: true })
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(box, { target: { value: 'My draft' } })
    act(() => { box.focus(); box.setSelectionRange(2, 4, 'backward') })
    fireEvent.select(box)
    act(() => { box.blur(); box.setSelectionRange(0, 0) })
    act(() => { returnToComposer('s1', 'Selected', 'quote') })
    expect(box).toHaveValue('My draft\n\n> Selected\n\n')
    expect([box.selectionStart, box.selectionEnd, box.selectionDirection]).toEqual([2, 4, 'backward'])
    expect(api.startChat).not.toHaveBeenCalled()
  })

  describe('clipboard attachments', () => {
    beforeEach(() => { vi.mocked(showToast).mockClear() })

    const paste = (files: (File | null)[], text = '') => fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        items: files.map((file) => ({ kind: 'file', type: file?.type ?? 'image/png', getAsFile: () => file })),
        getData: (type: string) => type === 'text/plain' ? text : '',
      },
    })
    const emptyImage = () => new File([], 'empty.png', { type: 'image/png' })

    it.each(['empty', 'unavailable'] as const)('rejects an %s clipboard image with an error and no attachment', (kind) => {
      vi.mocked(api.uploadFile).mockResolvedValue({ filename: 'empty.png', path: '/synthetic/empty.png', size: 0, mime: 'image/png' })
      renderComposer(writable)

      paste([kind === 'empty' ? emptyImage() : null])

      expect(api.uploadFile).not.toHaveBeenCalled()
      expect(screen.queryByRole('list', { name: 'Attachments' })).not.toBeInTheDocument()
      expect(showToast).toHaveBeenCalledWith("Couldn't paste an image. Copy it again.", expect.any(Number), 'error')
    })

    it('does not create a chat for an empty clipboard image', () => {
      const ensureSession = vi.fn(() => Promise.resolve(writable))
      renderComposer(null, null, noop, undefined, ensureSession)

      paste([emptyImage()])

      expect(ensureSession).not.toHaveBeenCalled()
      expect(screen.queryByRole('list', { name: 'Attachments' })).not.toBeInTheDocument()
    })

    it('keeps a valid clipboard image and accompanying native text paste', async () => {
      const image = new File(['image'], 'photo.png', { type: 'image/png' })
      vi.mocked(api.uploadFile).mockResolvedValue({ filename: image.name, path: '/synthetic/photo.png', size: image.size, mime: image.type })
      renderComposer(writable)

      expect(paste([emptyImage(), image], 'caption')).toBe(true)

      expect(vi.mocked(api.uploadFile).mock.calls).toEqual([['s1', image]])
      expect(await screen.findByRole('button', { name: 'Remove photo.png' })).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Remove empty.png' })).not.toBeInTheDocument()
      expect(showToast).not.toHaveBeenCalled()
    })

    it('keeps a non-image clipboard file when the image is unavailable', async () => {
      const file = new File(['text'], 'notes.txt', { type: 'text/plain' })
      vi.mocked(api.uploadFile).mockResolvedValue({ filename: file.name, path: '/synthetic/notes.txt', size: file.size, mime: file.type })
      renderComposer(writable)

      paste([null, file])

      expect(showToast).toHaveBeenCalledWith("Couldn't paste an image. Copy it again.", expect.any(Number), 'error')
      expect(vi.mocked(api.uploadFile).mock.calls).toEqual([['s1', file]])
      expect(await screen.findByRole('button', { name: 'Remove notes.txt' })).toBeVisible()
    })
  })

  describe('a long paste back in the composer (TAL-1915)', () => {
    const LONG = 'long paste '.repeat(800)
    const pasteLong = () => fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { items: [], getData: () => LONG } })
    const edit = () => screen.findByRole('button', { name: /^Edit pasted-\d+\.txt$/ })
    const idle = { ...writable, is_streaming: false }

    it('offers Edit on the chip a paste made, not on a file that only shares its name', async () => {
      vi.mocked(api.uploadFile).mockResolvedValue({ filename: 'f.txt', path: '/synthetic/f.txt', size: 1, mime: 'text/plain' })
      const view = renderComposer(idle)
      fireEvent.change(view.container.querySelector<HTMLInputElement>('input[type="file"]')!, { target: { files: [new File(['x'], 'pasted-1.txt', { type: 'text/plain' })] } })
      await screen.findByText('pasted-1.txt')
      pasteLong()
      await edit()
      expect(screen.queryByRole('button', { name: 'Edit pasted-1.txt' })).toBeNull()
    })

    it('inserts the text at the cursor, rolls its upload back, and sends the edit without the attachment', async () => {
      vi.mocked(api.uploadFile).mockResolvedValue({ filename: 'f.txt', path: '/synthetic/f.txt', size: 1, mime: 'text/plain', rollback_token: 'paste-receipt' })
      vi.mocked(api.startChat).mockResolvedValue({ stream_id: 'run', session_id: 's1' })
      renderComposer(idle)
      const box = screen.getByRole<HTMLTextAreaElement>('textbox')
      fireEvent.change(box, { target: { value: 'Before after' } })
      act(() => { box.focus(); box.setSelectionRange(7, 7) })
      fireEvent.select(box)
      pasteLong()
      await waitFor(() => expect(document.querySelector('.attach-tray li[data-status="done"]')).not.toBeNull())
      await userEvent.click(await edit())
      expect(box).toHaveValue(`Before ${LONG}after`)
      expect(box).toHaveFocus()
      expect(box.selectionStart).toBe(7 + LONG.length)
      expect(document.querySelector('.attach-tray')).toBeNull()
      expect(api.rollbackUpload).toHaveBeenCalledWith('s1', ['paste-receipt'])
      fireEvent.change(box, { target: { value: `Edited ${LONG}after` } })
      await userEvent.click(screen.getByRole('button', { name: 'Send message' }))
      await waitFor(() => expect(api.startChat).toHaveBeenCalledOnce())
      const sent = vi.mocked(api.startChat).mock.calls[0]?.[0]
      expect(sent?.message).toBe(`Edited ${LONG}after`.trim())
      expect(sent?.attachments).toBeUndefined()
    })

    it('keeps the inserted text when a dictation already running reports again', async () => {
      vi.mocked(api.uploadFile).mockResolvedValue({ filename: 'f.txt', path: '/synthetic/f.txt', size: 1, mime: 'text/plain' })
      vi.mocked(api.fetchTranscribeCapability).mockResolvedValue({ ok: true, available: true, provider: 'openai', streaming: true, warm_supported: false })
      let onText: (text: string) => void = noop
      vi.mocked(dictateLive).mockImplementation((text) => { onText = text; return { stop: vi.fn(), cancel: vi.fn() } })
      renderComposer(idle)
      await userEvent.click(await screen.findByRole('button', { name: 'Dictate' }))
      pasteLong()
      await userEvent.click(await edit())
      act(() => { onText('late partial') })
      expect(screen.getByRole('textbox')).toHaveValue(LONG)
    })

    it('opens from the chip\'s right-click menu too', async () => {
      vi.mocked(api.uploadFile).mockResolvedValue({ filename: 'f.txt', path: '/synthetic/f.txt', size: 1, mime: 'text/plain' })
      renderComposer(idle)
      pasteLong()
      fireEvent.contextMenu((await edit()).closest('li')!)
      await userEvent.click(await screen.findByRole('menuitem', { name: /^Edit pasted-/ }))
      expect(screen.getByRole('textbox')).toHaveValue(LONG)
    })
  })

  it('keeps the composer for a writable session', () => {
    renderComposer({ session_id: 'mine', title: 'Mine', is_streaming: false, read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_duplicate: true, can_share: true, source_kind: 'webui', is_messaging_session: false, sort_ts: 0 })
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    expect(screen.queryByRole('note')).toBeNull()
  })
  it("shows a new chat's first send at once, sends it once, and hands the text back when it fails (TAL-429)", async () => {
    endFirstSend()
    let fail!: (e: Error) => void
    const ensure = vi.fn(() => new Promise<Session>((_, reject) => { fail = reject }))
    renderComposer(null, null, noop, undefined, ensure)
    const box = screen.getByRole('textbox')
    await userEvent.type(box, 'Plan the release{Enter}')
    expect(getFirstSend()).toEqual({ text: 'Plan the release', sessionId: null, failed: false })
    expect(box).toHaveValue('')
    await userEvent.type(box, 'again{Enter}')
    expect(ensure).toHaveBeenCalledTimes(1)
    await userEvent.clear(box)
    fail(new Error('synthetic failure'))
    await waitFor(() => expect(box).toHaveValue('Plan the release'))
    expect(getFirstSend()).toBeNull()
  })
  it('shows the running turn as a floating chip and fades it out when the turn ends (TAL-1078)', async () => {
    const { container, rerenderWith } = renderComposer(writable, running())
    expect(container.querySelector('.composer-notices .live-run-status')).toHaveTextContent('Working')
    dispatch({ type: 'event', sessionId: 's1', streamId: 'run', event: { event: 'done', data: {} }, lastEventId: 'run:1', now: 1 })
    rerenderWith(getStreamState().turns.s1!)
    // The ended chip stays inert for its exit fade, then the row is gone and leaves no space.
    expect(container.querySelector('[data-notice="live"]')).toHaveClass('is-leaving')
    expect(container.querySelector('[data-notice="live"]')).toHaveAttribute('inert')
    await waitFor(() => expect(container.querySelector('.composer-notices')).toBeNull())
  })
  it('keeps the phone settings panel open for presses inside a menu it opened, and closes it for presses elsewhere (TAL-1131)', async () => {
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener: noop, removeEventListener: noop })) as unknown as typeof window.matchMedia
    // jsdom lays nothing out; a measured footer lets the phone fit pass move the chips into the panel.
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320)
    renderComposer({ ...writable, is_streaming: false })
    act(() => screen.getByRole('textbox').focus())
    const toggle = document.querySelector<HTMLElement>('#composerMobileConfigBtn')!
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(within(document.querySelector<HTMLElement>('#composerMobileConfigPanel')!).getByRole('button', { name: /^Reasoning effort:/ }))
    // The menu is portaled outside the composer box, yet a press in it belongs to the panel that opened it.
    fireEvent.pointerDown(await screen.findByRole('menuitemradio', { name: 'High' }))
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.pointerDown(document.body)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    width.mockRestore()
  })

  it('keeps a phone composer\'s empty strip while its chips take focus or a tap, and folds it once focus leaves (TAL-698)', async () => {
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener: noop, removeEventListener: noop })) as unknown as typeof window.matchMedia
    renderComposer({ ...writable, is_streaming: false })
    const strip = () => document.querySelector('.composer-strip')
    const outside = document.body.appendChild(document.createElement('button'))
    expect(strip()).toBeNull()
    act(() => screen.getByRole('textbox').focus())
    const chip = document.querySelector<HTMLElement>('.composer-toolsets-chip')!
    act(() => chip.focus())
    expect(strip()).not.toBeNull()
    // iOS focuses nothing on a tapped button: the blur lands on no element, but the tap began in the strip.
    fireEvent.pointerDown(chip)
    act(() => chip.blur())
    expect(strip()).not.toBeNull()
    fireEvent.click(chip)
    // Once the tap has run its course, the chip's open menu still holds the strip.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(chip).toHaveAttribute('aria-expanded', 'true')
    expect(strip()).not.toBeNull()
    act(() => outside.focus())
    expect(strip()).toBeNull()
    // A tap on a bare part of the strip moves focus nowhere and opens nothing, so the composer folds when it ends.
    act(() => screen.getByRole('textbox').focus())
    fireEvent.pointerDown(strip()!)
    act(() => screen.getByRole('textbox').blur())
    fireEvent.click(strip()!)
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(strip()).toBeNull()
    // Focus leaving for nowhere without a tap in the composer (a dismissed keyboard) folds it too.
    act(() => screen.getByRole('textbox').focus())
    expect(strip()).not.toBeNull()
    act(() => screen.getByRole('textbox').blur())
    expect(strip()).toBeNull()
    outside.remove()
  })
})
