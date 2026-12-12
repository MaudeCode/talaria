import { render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as motion from '../../lib/motion'
import type { TalkSnapshot } from './talk'
import { TalkStrip } from './TalkMode'

const level = vi.fn(() => 0.8)
vi.mock('./talk', async (original) => ({
  ...await original<typeof import('./talk')>(),
  getTalkSession: () => ({ level }),
}))

const listening: TalkSnapshot = {
  size: 'strip', phase: 'listening', muted: false, paused: false, sessionId: 'chat',
  heard: '', question: '', replyText: '',
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
  level.mockClear()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it.each(['listening', 'speaking'] as const)('runs one meter loop only while the %s strip is visible', (phase) => {
  const talk = { ...listening, phase }
  const view = render(<TalkStrip talk={talk} />)
  const bars = () => Array.from(view.container.querySelectorAll<HTMLElement>('.talk-meter i'), bar => bar.style.transform)
  for (const size of ['full', 'strip', 'full', 'strip'] as const) {
    view.rerender(<TalkStrip talk={{ ...talk, size }} />)
    const visible = size === 'strip'
    level.mockClear()
    vi.advanceTimersToNextFrame()
    expect(level).toHaveBeenCalledTimes(visible ? 1 : 0)
    expect(vi.getTimerCount()).toBe(visible ? 1 : 0)
    expect(bars().filter(Boolean)).toHaveLength(visible ? 5 : 0)
  }
  view.unmount()
  expect(vi.getTimerCount()).toBe(0)
})

it.each([{ muted: true }, { phase: 'thinking' }] as const)('stops an active meter on %o', (change) => {
  const view = render(<TalkStrip talk={listening} />)
  expect(vi.getTimerCount()).toBe(1)
  view.rerender(<TalkStrip talk={{ ...listening, ...change }} />)
  expect(vi.getTimerCount()).toBe(0)
})

it('holds a still pose only in the visible strip under reduced motion', () => {
  vi.spyOn(motion, 'prefersReducedMotion').mockReturnValue(true)
  const view = render(<TalkStrip talk={{ ...listening, size: 'full' }} />)
  const bar = view.container.querySelector<HTMLElement>('.talk-meter i')!
  expect(bar.style.transform).toBe('')
  view.rerender(<TalkStrip talk={listening} />)
  expect(bar.style.transform).toMatch(/^scaleY/)
  expect(vi.getTimerCount()).toBe(0)
  expect(level).not.toHaveBeenCalled()
})
