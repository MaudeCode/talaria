import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider, focusManager, onlineManager } from '@tanstack/react-query'
import type { ContextDetail } from '@maudecode/talaria-web-contracts'
import { unavailableContextDetail } from '@maudecode/talaria-web-contracts'
import { ContextRing, ContextRow } from './chips'
import { fetchContextDetail } from '../../api/endpoints'
import { keys } from '../../api/queryKeys'
import { invalidateSessionQueries } from '../../api/sessionQueries'

vi.mock('../../api/endpoints', () => ({ fetchContextDetail: vi.fn() }))
const detail: ContextDetail = { ...unavailableContextDetail(), available: true, reason: null, source: 'local_estimate', estimated: true,
  used_tokens: 3790, window_tokens: 256000, estimated_total: 3500,
  categories: [{ id: 'rules', tokens: 1000, percent: 0.390625, estimated: true }, { id: 'conversation', tokens: 0, percent: 0, estimated: true }],
  files: [{ label: 'AGENTS.md', characters: 4000, tokens: 1000, status: 'loaded', loaded: true }], last_turn_output_tokens: 12 }
const props = { sessionId: 'context-chat', detailKey: 'owner-a', used: 3790, window: 256000, percent: 1 }
const wrapper = (qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => {
  return ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
}

describe('context details in the existing inspector', () => {
  it('uses the server cache state when the browser wall clock is ahead', () => {
    const deadline = 1_800_000_010
    vi.useFakeTimers({ now: (deadline + 600) * 1000 })
    const figures = { ...props, promptCacheWarmUntil: deadline, promptCache: { state: 'live' as const, warm_until: deadline, remaining_seconds: 80 } }
    const view = render(<ContextRing {...figures} />, { wrapper: wrapper() })
    try {
      expect(screen.getByRole('button', { name: /Prompt cache live for 1m/ })).toBeVisible()
    } finally { view.unmount(); vi.useRealTimers() }
  })
  it('shows a known cold cache on the closed context chip without reading context details', () => {
    vi.mocked(fetchContextDetail).mockClear()
    const figures = { ...props, promptCacheWarmUntil: 0, promptCache: { state: 'cold' as const } }
    render(<ContextRing {...figures} />, { wrapper: wrapper() })
    expect(screen.getByRole('button', { name: /Context window usage.*Prompt cache cold/i })).toBeVisible()
    expect(fetchContextDetail).not.toHaveBeenCalled()
  })

  it('refreshes the countdown when its chip comes into view and stops it offscreen', () => {
    const start = 1_800_000_000_000
    vi.useFakeTimers({ now: start })
    let visibility: ((visible: boolean) => void) | undefined
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe() {
        visibility = (visible) => { this.callback([{ isIntersecting: visible } as IntersectionObserverEntry], this as unknown as IntersectionObserver) }
      }
      disconnect() { visibility = undefined }
    })
    const figures = { ...props, promptCache: { state: 'live' as const, warm_until: start / 1000 + 122, remaining_seconds: 122 } }
    const view = render(<ContextRing {...figures} />, { wrapper: wrapper() })
    try {
      act(() => { visibility!(true) })
      expect(screen.getByRole('button', { name: /Prompt cache live for 2m/ })).toBeVisible()
      act(() => { visibility!(false) })
      act(() => { vi.advanceTimersByTime(122_001) })
      expect(screen.getByRole('button', { name: /Prompt cache live for 2m/ })).toBeVisible()
      act(() => { visibility!(true) })
      expect(screen.getByRole('button', { name: /Prompt cache live for <1m/ })).toBeVisible()
    } finally { view.unmount(); vi.unstubAllGlobals(); vi.useRealTimers() }
  })

  it('shows categories without a provenance line when the read has no occupancy source', async () => {
    vi.mocked(fetchContextDetail).mockResolvedValue({ ...detail, source: null, estimated: null, used_tokens: null, window_tokens: null, files: [], last_turn_output_tokens: null })
    render(<ContextRow {...props} detailKey="stored-read" />, { wrapper: wrapper() })
    expect(await screen.findByText('Estimated tokens by category')).toBeVisible()
    expect(screen.queryByText('Unknown')).not.toBeInTheDocument()
  })

  it('shows the prompt-cache window the server classified, with only its times, tiers and countdown formatted (TAL-2647)', async () => {
    const fixtures = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../../../contracts/fixtures/context-detail.json'), 'utf8')) as Record<string, ContextDetail>
    const show = async (fixture: string) => {
      vi.mocked(fetchContextDetail).mockResolvedValue(fixtures[fixture]!)
      const view = render(<ContextRow {...props} detailKey={fixture} />, { wrapper: wrapper() })
      expect(await screen.findByText('AGENTS.md')).toBeVisible()
      return view
    }
    let view = await show('cache_proven_warm')
    expect(screen.getByText(/^Warm until .+ · 41m left$/)).toBeVisible()
    expect(screen.getByText('Proven by the provider · 1h')).toBeVisible()
    view.unmount()
    view = await show('cache_declared_mixed_maybe_warm')
    expect(screen.getByText(/^May still be warm until /)).toBeVisible()
    expect(screen.getByText('Declared by the request · 5m')).toBeVisible()
    expect(screen.getAllByRole('listitem').map((row) => row.textContent?.split(' until ')[0])).toEqual(expect.arrayContaining(['5m', '1h']))
    view.unmount()
    view = await show('cache_unknown_compacted')
    expect(screen.getByText('Unknown after compression')).toBeVisible()
    expect(screen.queryByText(/Proven|Declared|Assumed/)).not.toBeInTheDocument()
    view.unmount()
    for (const absent of ['available', 'older_server']) {
      view = await show(absent)
      expect(screen.queryByText('Prompt cache')).not.toBeInTheDocument()
      view.unmount()
    }
  })

  it('drops delayed details on context identity changes and never reuses a prior result', async () => {
    let resolve!: (value: ContextDetail) => void
    vi.mocked(fetchContextDetail).mockReturnValueOnce(new Promise((done) => { resolve = done })).mockResolvedValue(unavailableContextDetail('not_built'))
    const view = render(<ContextRow {...props} />, { wrapper: wrapper() })
    await waitFor(() => expect(resolve).toBeDefined())
    view.rerender(<ContextRow {...props} detailKey="owner-b-new-model-compressed" />)
    expect(await screen.findByText('Context details unavailable before the first turn')).toBeVisible()
    resolve(detail)
    await waitFor(() => expect(screen.queryByText('AGENTS.md')).not.toBeInTheDocument())
    view.rerender(<ContextRow {...props} sessionId="foreign-session" detailKey="foreign-profile" />)
    expect(await screen.findByText('Context details unavailable before the first turn')).toBeVisible()
    expect(screen.queryByText('AGENTS.md')).not.toBeInTheDocument()
  })

  it('reads once per opening: session refreshes, focus and reconnect leave the open inspector alone (TAL-1672)', async () => {
    vi.mocked(fetchContextDetail).mockResolvedValue(detail)
    vi.mocked(fetchContextDetail).mockClear()
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<ContextRow {...props} />, { wrapper: wrapper(qc) })
    expect(await screen.findByText('AGENTS.md')).toBeVisible()
    // An id-less sessions_changed frame, the session's own refresh, a tab refocus and a reconnect.
    await qc.invalidateQueries({ queryKey: keys.sessions.all })
    await invalidateSessionQueries(qc, props.sessionId)
    focusManager.setFocused(false); focusManager.setFocused(true); focusManager.setFocused(undefined)
    onlineManager.setOnline(false); onlineManager.setOnline(true)
    await waitFor(() => expect(qc.isFetching()).toBe(0))
    expect(fetchContextDetail).toHaveBeenCalledOnce()
  })

  it('reads again when the popover reopens before its close finishes (TAL-1672)', async () => {
    vi.mocked(fetchContextDetail).mockResolvedValue(detail)
    vi.mocked(fetchContextDetail).mockClear()
    render(<ContextRing {...props} />, { wrapper: wrapper() })
    const ring = screen.getByRole('button', { name: /Context window usage/ })
    await userEvent.click(ring)
    expect(await screen.findByText('AGENTS.md')).toBeVisible()
    // A running exit transition: Base UI keeps the popup, and its details, mounted until this finishes.
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', { configurable: true, value: () => [{ finished: new Promise(() => undefined), pending: true }] })
    try {
      await userEvent.keyboard('{Escape}')
      await waitFor(() => { expect(document.getElementById('ctxPopup')).toHaveAttribute('data-ending-style') })
      await userEvent.click(ring)
      await waitFor(() => expect(fetchContextDetail).toHaveBeenCalledTimes(2))
    } finally {
      delete (HTMLElement.prototype as { getAnimations?: unknown }).getAnimations
    }
  })
})
