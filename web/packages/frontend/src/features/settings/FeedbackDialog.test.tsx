import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FeedbackSubmitSchema } from '@maudecode/talaria-web-contracts'
import * as api from '../../api/endpoints'
import { resetIdentityCache } from '../../api/queryClient'
import { keys } from '../../api/queryKeys'
import { BootstrapContext } from '../../app/bootstrap'
import { DEFAULT_BOOTSTRAP } from '../../schemas/adapters/memory'
import { ApiError } from '../../schemas/common'
import * as toasts from '../toast/toast'
import { AboutSection } from './AboutSection'
import { FeedbackDialog, resetFeedbackForTests } from './FeedbackDialog'
import * as media from './feedbackMedia'
import { deferred, IME_ENTERS, testQueryClient } from '../../test/fixtures'

vi.mock(import('../../api/endpoints'), () => ({ fetchSettings: vi.fn(() => Promise.resolve({})), fetchWhatsNew: vi.fn(() => Promise.resolve({ announcement: null, presentation: null, eligible: false, observation: null, acknowledgement: null })), submitFeedback: vi.fn(), fetchFeedbackDiagnostics: vi.fn(), fetchFeedbackOptions: vi.fn(), uploadFeedbackAttachment: vi.fn() }))
vi.mock('../toast/toast', () => ({ showToast: vi.fn(), showRichToast: vi.fn(), dismissToast: vi.fn() }))
// jsdom has no canvas or WebCodecs; the real compression runs in Playwright (e2e/feedback-media.spec.ts).
vi.mock('./feedbackMedia', () => ({ compressImage: vi.fn(), compressVideo: vi.fn() }))

const ALL_TYPES = ['image/png', 'image/jpeg', 'image/heic', 'image/webp', 'video/mp4', 'video/quicktime', 'video/webm'] as const
const OPTIONS = { attachments: { enabled: true, videoAllowed: true, maxCount: 5, maxVideoCount: 1, maxImageBytes: 10_000_000, maxVideoBytes: 20_000_000, maxVideoSeconds: 120, acceptedTypes: [...ALL_TYPES] } }
type Options = typeof OPTIONS

function setup(options?: Options) {
  const qc = testQueryClient()
  // Seed explicit limits before render so absence checks see the server decision, never the loading state.
  if (options) qc.setQueryData(keys.feedbackOptions, options)
  else vi.mocked(api.fetchFeedbackOptions).mockResolvedValue(OPTIONS)
  // Compression is identity here: a picked file is "compressed" to itself.
  vi.mocked(media.compressImage).mockImplementation((file) => Promise.resolve({ ok: true, file, contentType: file.type as (typeof ALL_TYPES)[number] }))
  vi.mocked(media.compressVideo).mockImplementation((file) => Promise.resolve({ ok: true, file, contentType: file.type as (typeof ALL_TYPES)[number] }))
  // The shell owns the single dialog mount (TAL-1588); Help only opens it.
  const view = render(<QueryClientProvider client={qc}><BootstrapContext.Provider value={DEFAULT_BOOTSTRAP}><AboutSection /><FeedbackDialog /></BootstrapContext.Provider></QueryClientProvider>)
  return { upload: vi.mocked(api.uploadFeedbackAttachment), compressImage: vi.mocked(media.compressImage), submit: vi.mocked(api.submitFeedback), diagnostics: vi.mocked(api.fetchFeedbackDiagnostics), toast: vi.mocked(toasts.showToast), sentToast: vi.mocked(toasts.showRichToast), dismiss: vi.mocked(toasts.dismissToast), ...view }
}
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }))
const title = () => screen.getByRole('textbox', { name: /^Title/ })
const details = () => screen.getByRole('textbox', { name: 'Details' })
const send = () => screen.getByRole('button', { name: 'Send' })
function fill(kind = 'Feature request') {
  fireEvent.click(screen.getByRole('button', { name: kind }))
  fireEvent.change(title(), { target: { value: 'Composer loses text' } })
  fireEvent.change(details(), { target: { value: 'After reconnecting the composer is empty.' } })
}
const picker = () => document.querySelector<HTMLInputElement>('input[data-feedback-picker]')
const attach = () => screen.findByRole('button', { name: 'Attach' })
const synthetic = (name: string, type: string, bytes = 64) => new File([new Uint8Array(bytes)], name, { type, lastModified: 1 })
const pick = (...files: File[]) => fireEvent.change(picker()!, { target: { files } })
const staged = (n: number) => ({ attachmentId: `00000000-0000-4000-8000-00000000000${String(n)}`, contentType: 'image/png' as const, bytes: 64 })
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
const limited = () => new ApiError({ kind: 'http', status: 429, body: { error: 'rate_limited', retryAfterSeconds: 42 }, path: 'api/feedback/submit', message: 'rate_limited' })
const unreachable = () => new ApiError({ kind: 'http', status: 502, body: { error: 'relay_unreachable' }, path: 'api/feedback/submit', message: 'relay_unreachable' })
const invalid = () => new ApiError({ kind: 'http', status: 400, body: { error: 'invalid' }, path: 'api/feedback/submit', message: 'invalid' })
const lost = () => new ApiError({ kind: 'network', path: 'api/feedback/submit', message: 'Failed to fetch' })

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: (file: Blob) => `blob:synthetic/${(file as File).name}`, revokeObjectURL: vi.fn() }))
})
afterEach(() => { vi.unstubAllGlobals() })

it.each(['Bug', 'Feature request', 'Other'])('sends %s with details and an optional title', async (kind) => {
  const { submit } = setup()
  submit.mockResolvedValue({ status: 'sent', reportId: 'synthetic-report-1', attachments: [] })
  open()
  expect(screen.getByRole('dialog', { name: 'Send feedback' })).toBeVisible()
  expect(screen.getByRole('group', { name: 'Type' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Bug' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('checkbox', { name: 'Include diagnostics' })).toBeChecked()
  expect(title()).toHaveAttribute('maxLength', '120')
  expect(details()).toHaveAttribute('maxLength', '8000')
  expect(send()).toBeDisabled()
  fireEvent.change(title(), { target: { value: 'Only a title' } })
  expect(send()).toBeDisabled()
  fireEvent.change(details(), { target: { value: '   ' } })
  expect(send()).toBeDisabled()
  fireEvent.change(details(), { target: { value: 'And details' } })
  expect(send()).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: kind }))
  fireEvent.change(title(), { target: { value: '' } })
  expect(send()).toBeEnabled()
  fireEvent.change(title(), { target: { value: '   ' } })
  expect(send()).toBeEnabled()
  expect(title()).toHaveAccessibleName('Title (optional)')
  fireEvent.click(send())
  await closed()
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ title: '   ', body: 'And details' }))
})

it('fetches the diagnostics only when the disclosure opens and shows the server text verbatim', async () => {
  const { diagnostics } = setup()
  diagnostics.mockResolvedValue({ text: 'Web: 1.4.0\nRelay registered: no', bytes: 31 })
  open()
  expect(diagnostics).not.toHaveBeenCalled()
  const disclosure = screen.getByText('Show diagnostics').closest('details')!
  disclosure.open = true
  fireEvent(disclosure, new Event('toggle'))
  await waitFor(() => expect(document.querySelector('[data-feedback-diagnostics]')?.textContent).toBe('Web: 1.4.0\nRelay registered: no'))
  expect(diagnostics).toHaveBeenCalledTimes(1)
})

it.each(['ctrlKey', 'metaKey'] as const)('submits once with %s+Enter and no title from any feedback form control', async (modifier) => {
  const { submit, sentToast } = setup()
  submit.mockReturnValue(new Promise(() => undefined))
  for (const control of [title, details, () => screen.getByRole('checkbox', { name: 'Include diagnostics' }), () => screen.getByRole('button', { name: 'Cancel' })]) {
    open()
    fill()
    fireEvent.change(title(), { target: { value: '' } })
    const before = submit.mock.calls.length
    const uncancelled = fireEvent.keyDown(control(), { key: 'Enter', [modifier]: true })
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(before + 1))
    expect(uncancelled).toBe(false)
    await closed()
    expect(submit).toHaveBeenLastCalledWith({ requestId: expect.any(String) as string, kind: 'feature', title: '', body: 'After reconnecting the composer is empty.', includeDiagnostics: true, client: { platform: 'web' } })
    expect(sentToast).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'feedback-sent', text: 'Feedback sent' }))
  }
})

it.each(['ctrlKey', 'metaKey'] as const)('does not submit with %s+Enter when details are blank', (modifier) => {
  const { submit } = setup()
  open()
  fill()
  for (const value of ['', ' \n ']) {
    fireEvent.change(details(), { target: { value } })
    for (const control of [title, details]) {
      fireEvent.keyDown(control(), { key: 'Enter', [modifier]: true })
      expect(submit).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog', { name: 'Send feedback' })).toBeVisible()
    }
  }
})

it('leaves plain Enter in details to the browser and ignores IME Enter with either modifier', () => {
  const { submit } = setup()
  open()
  fill()
  expect(fireEvent.keyDown(details(), { key: 'Enter' })).toBe(true)
  for (const [, ime] of IME_ENTERS) {
    for (const modifier of ['ctrlKey', 'metaKey']) {
      expect(fireEvent.keyDown(details(), { key: 'Enter', [modifier]: true, ...ime })).toBe(true)
    }
  }
  expect(submit).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog', { name: 'Send feedback' })).toBeVisible()
})

it('closes and confirms before the response, then clears the draft once the server accepts it', async () => {
  const { submit, sentToast, dismiss } = setup()
  const held = deferred<{ status: 'sent'; reportId: string; attachments: [] }>()
  submit.mockReturnValue(held.promise)
  open()
  fill()
  fireEvent.click(send())
  await closed()
  expect(sentToast).toHaveBeenCalledWith(expect.objectContaining({ id: 'feedback-sent', text: 'Feedback sent', kind: 'info' }))
  expect(submit).toHaveBeenCalledWith({ requestId: expect.any(String) as string, kind: 'feature', title: 'Composer loses text', body: 'After reconnecting the composer is empty.', includeDiagnostics: true, client: { platform: 'web' } })
  expect(FeedbackSubmitSchema.safeParse(submit.mock.calls[0]![0]).success).toBe(true)
  expect(localStorage.getItem('hermes-feedback-draft')).toContain('Composer loses text')
  held.resolve({ status: 'sent', reportId: 'synthetic-report-1', attachments: [] })
  await waitFor(() => expect(localStorage.getItem('hermes-feedback-draft')).toBeNull())
  expect(dismiss).not.toHaveBeenCalled()
  open()
  expect(title()).toHaveValue('')
  expect(details()).toHaveValue('')
})

it('reopens with the same draft and the error when a held send is rate limited; a retry reuses its requestId', async () => {
  const { submit, toast, dismiss } = setup()
  const held = deferred<never>()
  submit.mockReturnValueOnce(held.promise)
  open()
  fill('Other')
  fireEvent.click(send())
  await closed()
  held.reject(limited())
  await screen.findByRole('dialog', { name: 'Send feedback' })
  expect(title()).toHaveValue('Composer loses text')
  expect(details()).toHaveValue('After reconnecting the composer is empty.')
  expect(screen.getByRole('button', { name: 'Other' })).toHaveAttribute('aria-pressed', 'true')
  expect(dismiss).toHaveBeenCalledWith('feedback-sent')
  expect(toast).toHaveBeenLastCalledWith(expect.stringMatching(/^Feedback limit reached\. Try again in 42\s?s\.$/), 4000, 'error')
  expect(submit).toHaveBeenCalledTimes(1)
  submit.mockResolvedValueOnce({ status: 'sent', reportId: 'synthetic-report-1', attachments: [] })
  fireEvent.click(send())
  await closed()
  expect(submit).toHaveBeenCalledTimes(2)
  expect(submit.mock.calls[1]![0].requestId).toBe(submit.mock.calls[0]![0].requestId)
})

it.each([['a lost connection', lost], ['Relay unreachable', unreachable]])('retries %s once with the same requestId, then rolls back', async (_name, failure) => {
  const { submit, toast } = setup()
  submit.mockRejectedValue(failure())
  open()
  fill()
  fireEvent.click(send())
  await screen.findByRole('dialog', { name: 'Send feedback' })
  expect(submit).toHaveBeenCalledTimes(2)
  expect(submit.mock.calls[1]![0].requestId).toBe(submit.mock.calls[0]![0].requestId)
  expect(title()).toHaveValue('Composer loses text')
  expect(toast).toHaveBeenLastCalledWith("Couldn't reach the feedback service.", 4000, 'error')
})

it('sends includeDiagnostics false when unchecked and keeps the draft across a reload', async () => {
  const first = setup()
  open()
  fill('Bug')
  fireEvent.click(screen.getByRole('checkbox', { name: 'Include diagnostics' }))
  first.unmount()
  resetFeedbackForTests()
  const { submit } = setup()
  submit.mockResolvedValue({ status: 'sent', reportId: 'synthetic-report-1', attachments: [] })
  open()
  expect(title()).toHaveValue('Composer loses text')
  expect(screen.getByRole('checkbox', { name: 'Include diagnostics' })).not.toBeChecked()
  fireEvent.click(send())
  await closed()
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'bug', includeDiagnostics: false }))
})

it('drops an unsent draft when the signed-in identity changes', () => {
  const first = setup()
  open()
  fill()
  first.unmount()
  // Login, logout and an expired session reset the identity, then navigate.
  resetIdentityCache()
  resetFeedbackForTests()
  setup()
  open()
  expect(title()).toHaveValue('')
  expect(details()).toHaveValue('')
})

it('keeps a report written while another is in flight when the first is refused', async () => {
  const { submit } = setup()
  const held = deferred<never>()
  submit.mockReturnValueOnce(held.promise)
  open()
  fill()
  fireEvent.click(send())
  await closed()
  open()
  expect(title()).toHaveValue('')
  fireEvent.change(title(), { target: { value: 'Second report' } })
  fireEvent.change(details(), { target: { value: 'Written while the first was in flight.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await closed()
  held.reject(limited())
  await screen.findByRole('dialog', { name: 'Send feedback' })
  expect(title()).toHaveValue('Composer loses text')
  submit.mockResolvedValueOnce({ status: 'sent', reportId: 'synthetic-report-1', attachments: [] })
  fireEvent.click(send())
  await closed()
  expect(submit.mock.calls[1]![0].requestId).toBe(submit.mock.calls[0]![0].requestId)
  open()
  expect(title()).toHaveValue('Second report')
  expect(details()).toHaveValue('Written while the first was in flight.')
})

// TAL-1596: attachments, bounded by the server's feedback.options.
it('reports an empty clipboard image inline without compressing or staging it', async () => {
  const { upload, compressImage } = setup()
  open()
  await attach()
  const image = new File([], 'empty.png', { type: 'image/png' })

  fireEvent.paste(details(), {
    clipboardData: { items: [{ kind: 'file', type: image.type, getAsFile: () => image }], getData: () => '' },
  })

  expect(compressImage).not.toHaveBeenCalled()
  expect(upload).not.toHaveBeenCalled()
  expect(screen.queryByRole('list', { name: 'Attachments' })).not.toBeInTheDocument()
  expect(screen.getByRole('alert')).toHaveTextContent("Couldn't paste an image. Copy it again.")
})

it('offers Attach with the accept list from feedback.options', async () => {
  setup()
  open()
  await attach()
  expect(picker()).toHaveAttribute('accept', ALL_TYPES.join(','))
  expect(picker()).toHaveAttribute('multiple')
})

it('offers only images at the video limit and offers videos again after removal', async () => {
  const { upload } = setup()
  upload.mockResolvedValue({ ...staged(1), contentType: 'video/mp4' })
  open()
  await attach()
  pick(synthetic('clip.mp4', 'video/mp4'))
  expect(picker()).toHaveAttribute('accept', 'image/png,image/jpeg,image/heic,image/webp')
  const remove = await screen.findByRole('button', { name: 'Remove clip.mp4' })
  await waitFor(() => expect(remove.closest('li')).toHaveAttribute('data-status', 'done'))
  expect(picker()).toHaveAttribute('accept', 'image/png,image/jpeg,image/heic,image/webp')
  fireEvent.click(remove)
  expect(picker()).toHaveAttribute('accept', ALL_TYPES.join(','))
})

it('hides Attach when the server disables attachments', () => {
  setup({ attachments: { ...OPTIONS.attachments, enabled: false, videoAllowed: false, maxCount: 0, maxVideoCount: 0, acceptedTypes: [] } })
  open()
  expect(send()).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Attach' })).toBeNull()
  expect(picker()).toBeNull()
})

it('offers no video types when videoAllowed is false and refuses a dropped video', async () => {
  const { upload } = setup({ attachments: { ...OPTIONS.attachments, videoAllowed: false, maxVideoCount: 0 } })
  open()
  await attach()
  expect(picker()).toHaveAttribute('accept', 'image/png,image/jpeg,image/heic,image/webp')
  fireEvent.drop(screen.getByRole('textbox', { name: 'Details' }).closest('form')!, { dataTransfer: { files: [synthetic('clip.mp4', 'video/mp4')] } })
  expect(screen.getByRole('alert')).toHaveTextContent("clip.mp4 can't be attached.")
  expect(upload).not.toHaveBeenCalled()
})

it('enforces maxCount and one video per report', async () => {
  const { upload } = setup({ attachments: { ...OPTIONS.attachments, maxCount: 2 } })
  upload.mockImplementation(() => new Promise(() => undefined))
  open()
  await attach()
  pick(synthetic('a.png', 'image/png'), synthetic('b.png', 'image/png'), synthetic('c.png', 'image/png'))
  expect(screen.getByRole('alert')).toHaveTextContent('Attach up to 2 files.')
  expect(screen.queryByRole('list', { name: 'Attachments' })).toBeNull()
  pick(synthetic('one.mp4', 'video/mp4'), synthetic('two.webm', 'video/webm'))
  expect(screen.getByRole('alert')).toHaveTextContent('Attach up to 1 video.')
  pick(synthetic('a.png', 'image/png'), synthetic('b.png', 'image/png'))
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole('alert')).toBeNull()
  pick(synthetic('c.png', 'image/png'))
  expect(screen.getByRole('alert')).toHaveTextContent('Attach up to 2 files.')
  expect(upload).toHaveBeenCalledTimes(2)
})

it('removes a chip, and its file stays out of the report', async () => {
  const { upload, submit } = setup()
  upload.mockResolvedValue(staged(1))
  submit.mockResolvedValue({ status: 'sent', reportId: 'synthetic-report-1', attachments: [] })
  open()
  await attach()
  fill()
  pick(synthetic('a.png', 'image/png'))
  await screen.findByRole('button', { name: 'Enlarge a.png' })
  fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }))
  expect(screen.queryByRole('button', { name: 'Enlarge a.png' })).toBeNull()
  fireEvent.click(send())
  await closed()
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
  expect(submit.mock.calls[0]![0]).not.toHaveProperty('attachmentIds')
})

it('shows the server limit inline and uploads nothing when a file is still over it after compression', async () => {
  const { upload, compressImage } = setup()
  open()
  await attach()
  compressImage.mockResolvedValueOnce({ ok: false, reason: 'too_large' })
  pick(synthetic('huge.png', 'image/png'))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('huge.png is larger than 10 MB'))
  expect(screen.queryByRole('list', { name: 'Attachments' })).toBeNull()
  expect(upload).not.toHaveBeenCalled()
})

it('closes at once, sends once the upload finishes with its attachmentIds, and says when Relay refused them', async () => {
  const { upload, submit, sentToast } = setup()
  const held = deferred<ReturnType<typeof staged>>()
  upload.mockReturnValue(held.promise)
  submit.mockResolvedValue({ status: 'sent', reportId: 'synthetic-report-1', attachments: [{ attachmentId: staged(1).attachmentId, status: 'refused', reason: 'quota' }] })
  open()
  await attach()
  fill()
  pick(synthetic('a.png', 'image/png'))
  await screen.findByRole('button', { name: 'Uploading… a.png' })
  fireEvent.click(send())
  await closed()
  expect(sentToast).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'feedback-sent', text: 'Feedback sent' }))
  expect(submit).not.toHaveBeenCalled()
  held.resolve(staged(1))
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
  expect(submit.mock.calls[0]![0].attachmentIds).toEqual([staged(1).attachmentId])
  expect(FeedbackSubmitSchema.safeParse(submit.mock.calls[0]![0]).success).toBe(true)
  await waitFor(() => expect(sentToast).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'feedback-sent', text: 'Sent without attachments' })))
})

it('rolls back to the draft with its attachments when the send is refused; the retry reuses requestId and attachmentIds', async () => {
  const { upload, submit, toast } = setup()
  upload.mockResolvedValue(staged(1))
  submit.mockRejectedValueOnce(limited())
  open()
  await attach()
  fill()
  pick(synthetic('a.png', 'image/png'))
  await screen.findByRole('button', { name: 'Enlarge a.png' })
  fireEvent.click(send())
  await screen.findByRole('dialog', { name: 'Send feedback' })
  expect(screen.getByRole('button', { name: 'Enlarge a.png' })).toBeVisible()
  expect(toast).toHaveBeenLastCalledWith(expect.stringMatching(/^Feedback limit reached/), 4000, 'error')
  submit.mockResolvedValueOnce({ status: 'sent', reportId: 'synthetic-report-1', attachments: [{ attachmentId: staged(1).attachmentId, status: 'sent' }] })
  fireEvent.click(send())
  await closed()
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2))
  expect(submit.mock.calls[1]![0]).toEqual(submit.mock.calls[0]![0])
  expect(upload).toHaveBeenCalledTimes(1)
})

it('rolls back without sending when an attachment fails to upload, and Send waits for its retry', async () => {
  const { upload, submit, toast } = setup()
  const held = deferred<never>()
  upload.mockReturnValueOnce(held.promise)
  open()
  await attach()
  fill()
  fireEvent.change(title(), { target: { value: '' } })
  pick(synthetic('a.png', 'image/png'))
  fireEvent.click(send())
  await closed()
  held.reject(new Error('Failed to fetch'))
  await screen.findByRole('dialog', { name: 'Send feedback' })
  expect(submit).not.toHaveBeenCalled()
  expect(toast).toHaveBeenLastCalledWith('Upload failed: a.png', 4000, 'error')
  expect(screen.getByRole('button', { name: 'Retry a.png' })).toBeVisible()
  expect(send()).toBeDisabled()
  for (const modifier of ['ctrlKey', 'metaKey']) {
    fireEvent.keyDown(details(), { key: 'Enter', [modifier]: true })
    expect(submit).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Send feedback' })).toBeVisible()
  }
  upload.mockResolvedValueOnce(staged(2))
  fireEvent.click(screen.getByRole('button', { name: 'Retry a.png' }))
  await screen.findByRole('button', { name: 'Enlarge a.png' })
  expect(send()).toBeEnabled()
})

it('stages the attachments again when a refused report is edited, since its old request may still hold them', async () => {
  const { upload, submit } = setup()
  upload.mockResolvedValueOnce(staged(1)).mockResolvedValueOnce(staged(2))
  submit.mockRejectedValueOnce(unreachable()).mockRejectedValueOnce(unreachable())
  open()
  await attach()
  fill()
  pick(synthetic('a.png', 'image/png'))
  await screen.findByRole('button', { name: 'Enlarge a.png' })
  fireEvent.click(send())
  await screen.findByRole('dialog', { name: 'Send feedback' })
  expect(submit).toHaveBeenCalledTimes(2)
  fireEvent.change(title(), { target: { value: 'Composer loses text after reconnecting' } })
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
  await screen.findByRole('button', { name: 'Enlarge a.png' })
  submit.mockResolvedValueOnce({ status: 'sent', reportId: 'synthetic-report-1', attachments: [] })
  fireEvent.click(send())
  await closed()
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(3))
  expect(submit.mock.calls[2]![0].requestId).not.toBe(submit.mock.calls[0]![0].requestId)
  expect(submit.mock.calls[2]![0].attachmentIds).toEqual([staged(2).attachmentId])
})

it('keeps the attachmentIds a send carried across a reload, so the retry repeats the same envelope', async () => {
  const first = setup()
  first.upload.mockResolvedValue(staged(1))
  first.submit.mockReturnValue(new Promise(() => undefined))
  open()
  await attach()
  fill()
  pick(synthetic('a.png', 'image/png'))
  await screen.findByRole('button', { name: 'Enlarge a.png' })
  fireEvent.click(send())
  await waitFor(() => expect(first.submit).toHaveBeenCalledTimes(1))
  const before = first.submit.mock.calls[0]![0]
  first.unmount()
  resetFeedbackForTests()
  const { submit } = setup()
  submit.mockResolvedValue({ status: 'sent', reportId: 'synthetic-report-1', attachments: [] })
  open()
  expect(title()).toHaveValue('Composer loses text')
  fireEvent.click(send())
  await closed()
  // The endpoint mock outlives the reload, so the retry is its second call.
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2))
  expect(submit.mock.calls[1]![0]).toEqual(before)
  expect(before.attachmentIds).toEqual([staged(1).attachmentId])
})

it('stages the files again and sends a new request when staged attachments were refused as invalid (expired)', async () => {
  const { upload, submit } = setup()
  upload.mockResolvedValueOnce(staged(1)).mockResolvedValueOnce(staged(2))
  submit.mockRejectedValueOnce(invalid()).mockResolvedValueOnce({ status: 'sent', reportId: 'synthetic-report-1', attachments: [] })
  open()
  await attach()
  fill()
  pick(synthetic('a.png', 'image/png'))
  await screen.findByRole('button', { name: 'Enlarge a.png' })
  fireEvent.click(send())
  await closed()
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2))
  expect(upload).toHaveBeenCalledTimes(2)
  expect(submit.mock.calls[0]![0].attachmentIds).toEqual([staged(1).attachmentId])
  expect(submit.mock.calls[1]![0].attachmentIds).toEqual([staged(2).attachmentId])
  expect(submit.mock.calls[1]![0].requestId).not.toBe(submit.mock.calls[0]![0].requestId)
  await waitFor(() => expect(localStorage.getItem('hermes-feedback-draft')).toBeNull())
  expect(screen.queryByRole('dialog')).toBeNull()
})
