import { useEffect, useRef, useState } from 'react'

/**
 * The seconds left of a server countdown (`seconds` as of the `source` response that carried it), advanced on the monotonic
 * clock once a minute only while `node` is on screen and the page is visible; undefined until then, so a caller shows the
 * server's figure. `onDone` runs when a countdown that started above zero reaches it while visible, so the caller can read the
 * server again instead of working out what comes next.
 */
export function useVisibleCountdown(source: object | undefined, seconds: number | null | undefined, node: Element | null, onDone?: () => void): number | undefined {
  const [sample, setSample] = useState<{ source: object; seconds: number }>()
  const done = useRef(onDone)
  useEffect(() => { done.current = onDone })
  useEffect(() => {
    if (!source || seconds == null || !node) return
    const started = performance.now()
    let onscreen = typeof IntersectionObserver === 'undefined'
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      clearTimeout(timer)
      if (!onscreen || document.visibilityState === 'hidden') return
      const remaining = Math.max(0, seconds * 1000 - (performance.now() - started))
      setSample({ source, seconds: remaining / 1000 })
      if (remaining > 0) timer = setTimeout(refresh, remaining % 60_000 + 1)
      else if (seconds > 0) done.current?.()
    }
    const observer = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(([entry]) => {
      onscreen = entry?.isIntersecting === true
      refresh()
    })
    observer?.observe(node)
    document.addEventListener('visibilitychange', refresh)
    refresh()
    return () => {
      clearTimeout(timer)
      observer?.disconnect()
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [source, seconds, node])
  return sample && sample.source === source ? sample.seconds : undefined
}
