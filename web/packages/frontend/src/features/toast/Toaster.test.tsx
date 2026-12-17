import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Toaster } from './Toaster'
import { dismissToast, removeToast, showRichToast } from './toast'

/** A dismissed toast animates out for 480 ms before it unmounts. */
const TOAST_EXIT_MS = 480

describe('notification toasts', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
  })

  it('uses an accessible body control and updates an existing popup without replaying its entrance', async () => {
    const frame = vi.fn((callback: FrameRequestCallback) => { callback(0); return 1 })
    vi.stubGlobal('requestAnimationFrame', frame)
    const select = vi.fn()
    act(() => showRichToast({ id: 'body-select', title: 'Notice', text: 'Open it', ttl: 0, kind: 'warning', dismissible: false, actions: [], onBodySelect: select, bodyLabel: 'Open notice' }))
    const { container } = render(<Toaster />)
    await userEvent.click(screen.getByRole('button', { name: 'Open notice' }))
    expect(select).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-visible="true"]')).not.toBeNull()

    act(() => showRichToast({ id: 'body-select', title: 'Notice updated', text: 'Still open', ttl: 0, kind: 'warning', dismissible: false, actions: [], onBodySelect: select, bodyLabel: 'Open notice' }))
    expect(container.querySelector('[data-visible="true"]')).not.toBeNull()
    expect(screen.getByText('Notice updated')).toBeInTheDocument()
    expect(frame).toHaveBeenCalledOnce()
  })

  it('keeps a new lifecycle revision visible when it arrives during the prior exit', async () => {
    act(() => showRichToast({ id: 'lifecycle', revision: '1', title: 'Update', text: 'Installing', ttl: 0, kind: 'info', dismissible: true, actions: [] }))
    const { container } = render(<Toaster />)
    expect(container.querySelector('[data-visible="true"]')).not.toBeNull()

    act(() => dismissToast('lifecycle'))
    expect(container.querySelector('[data-visible="false"]')).not.toBeNull()
    act(() => showRichToast({ id: 'lifecycle', revision: '2', title: 'Update', text: 'Installed', ttl: 0, kind: 'info', dismissible: true, actions: [] }))
    expect(screen.getByText('Installed')).toBeInTheDocument()
    expect(container.querySelector('[data-visible="true"]')).not.toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(TOAST_EXIT_MS))
    expect(screen.getByText('Installed')).toBeInTheDocument()
    expect(container.querySelector('[data-visible="true"]')).not.toBeNull()
  })

  it('expires an unpainted transient without read side effects or a late resurrection', async () => {
    let paint: FrameRequestCallback | undefined
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { paint = callback; return 1 })
    const read = vi.fn()
    act(() => showRichToast({ id: 'background-arrival', revision: '1', title: 'Background', text: 'Transient', ttl: 10, kind: 'info', dismissible: true, actions: [], onDismiss: read }))
    const { container } = render(<Toaster />)
    expect(container.querySelector('[data-visible="false"]')).not.toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(20))
    expect(screen.queryByText('Transient')).not.toBeInTheDocument()
    expect(read).not.toHaveBeenCalled()
    act(() => paint?.(20))
    expect(screen.queryByText('Transient')).not.toBeInTheDocument()
  })

  it.each([['error', 'border-error/60'], ['warning', 'border-warning/60'], ['info', 'border-border']] as const)('renders %s toasts as rooms whose surface layer is apart from their content', (kind, border) => {
    let paint: FrameRequestCallback | undefined
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { paint = callback; return 1 })
    act(() => showRichToast({ id: `room-${kind}`, text: `Room ${kind}`, ttl: 0, kind, dismissible: false, actions: [] }))
    render(<Toaster />)

    const text = screen.getByText(`Room ${kind}`)
    const room = text.closest('.notification-toast-room')
    expect(room).not.toBeNull()
    expect(room).toHaveAttribute('data-visible', 'false')
    const surface = room!.querySelector('.notification-toast-surface')
    expect(surface).toHaveClass(border)
    expect(surface).not.toContainElement(text)
    expect(text.closest('.notification-toast-content')).not.toBeNull()

    act(() => paint?.(0))
    expect(room).toHaveAttribute('data-visible', 'true')
    act(() => removeToast(`room-${kind}`))
  })

  it('keeps a dismissed toast mounted and closed for its 480 ms exit, then removes it', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    act(() => showRichToast({ id: 'exit', text: 'Leaving', ttl: 0, kind: 'info', dismissible: true, actions: [] }))
    render(<Toaster />)

    act(() => dismissToast('exit'))
    await act(() => vi.advanceTimersByTimeAsync(TOAST_EXIT_MS - 1))
    expect(screen.getByText('Leaving').closest('[data-visible]')).toHaveAttribute('data-visible', 'false')
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(screen.queryByText('Leaving')).not.toBeInTheDocument()
  })

  describe('action shortcuts (TAL-3252)', () => {
    const undoToast = (onSelect: () => void, ttl = 0) => act(() => showRichToast({ id: 'undo', text: 'Archived', ttl, kind: 'info', dismissible: false, actions: [{ id: 'undo', label: 'Undo', style: 'default', icon: <svg />, shortcut: 'z', onSelect }] }))

    it.each([['⌘Z', '{Meta>}z{/Meta}'], ['Ctrl+Z', '{Control>}z{/Control}']])('runs a shown toast\'s icon action from %s', async (_name, keys) => {
      const select = vi.fn()
      undoToast(select)
      render(<Toaster />)
      expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('data-icon-button', 'default')
      await userEvent.keyboard(keys)
      expect(select).toHaveBeenCalledOnce()
    })

    it('leaves the shortcut to a focused text field', async () => {
      const select = vi.fn()
      undoToast(select)
      render(<><textarea aria-label="Draft" /><Toaster /></>)
      await userEvent.click(screen.getByRole('textbox', { name: 'Draft' }))
      await userEvent.keyboard('{Meta>}z{/Meta}')
      expect(select).not.toHaveBeenCalled()
    })

    it('ignores the shortcut once its toast has gone', async () => {
      const select = vi.fn()
      undoToast(select, 5000)
      render(<Toaster />)
      await act(() => vi.advanceTimersByTimeAsync(5000))
      await userEvent.keyboard('{Meta>}z{/Meta}')
      expect(select).not.toHaveBeenCalled()
    })
  })
})
