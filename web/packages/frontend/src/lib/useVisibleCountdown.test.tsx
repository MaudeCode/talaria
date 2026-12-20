import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useVisibleCountdown } from './useVisibleCountdown'

const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('useVisibleCountdown (TAL-1357)', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
  afterEach(() => {
    vi.useRealTimers()
    setVisibility('visible')
  })

  it('counts down once a minute while visible, holds while hidden, and reports the end once', () => {
    const onDone = vi.fn()
    const source = {}
    const { result } = renderHook(() => useVisibleCountdown(source, 90, document.body, onDone))
    expect(result.current).toBe(90)
    act(() => { vi.advanceTimersByTime(30_001) })
    expect(Math.ceil(result.current ?? 0)).toBe(60)
    act(() => { setVisibility('hidden') })
    act(() => { vi.advanceTimersByTime(120_000) })
    expect(Math.ceil(result.current ?? 0)).toBe(60)
    expect(onDone).not.toHaveBeenCalled()
    // The server's clock kept running while hidden: showing the page again shows the end and asks for a new reading.
    act(() => { setVisibility('visible') })
    expect(result.current).toBe(0)
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it('shows the server figure for a new response and never reports the end of a countdown that started at zero', () => {
    const onDone = vi.fn()
    const { result, rerender } = renderHook(({ source, seconds }) => useVisibleCountdown(source, seconds, document.body, onDone), { initialProps: { source: {}, seconds: 0 } })
    expect(result.current).toBe(0)
    rerender({ source: {}, seconds: 300 })
    expect(result.current).toBe(300)
    expect(onDone).not.toHaveBeenCalled()
  })
})
