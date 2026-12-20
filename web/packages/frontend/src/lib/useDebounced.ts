import { useEffect, useState } from 'react'

export function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    // A settled value schedules nothing: React renders the owner again for a same-value update while another is in flight (TAL-3256).
    if (Object.is(value, debounced)) return
    const timer = window.setTimeout(() => setDebounced(value), ms)
    return () => window.clearTimeout(timer)
  }, [value, debounced, ms])
  return debounced
}
