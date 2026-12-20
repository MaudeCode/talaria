import { useState } from 'react'
import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useDebounced } from './useDebounced'

afterEach(() => { vi.useRealTimers() })

// TAL-3256: the composer's mount debounce landed after a draft edit and rendered the composer a second time.
it('never renders its owner again for a value that has not changed', () => {
  vi.useFakeTimers()
  const renders = vi.fn()
  const { result } = renderHook(() => { renders(); const [, setOther] = useState(0); return { debounced: useDebounced('same', 150), setOther } })
  // Another update of the owner turns off React's same-value shortcut until the owner renders again.
  act(() => { result.current.setOther(1) })
  renders.mockClear()
  act(() => { vi.advanceTimersByTime(150) })
  expect(renders).not.toHaveBeenCalled()
  expect(result.current.debounced).toBe('same')
})
