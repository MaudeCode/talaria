import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TalkCheckins } from './talk-checkins.js'

const advance = (milliseconds: number) => vi.advanceTimersByTimeAsync(milliseconds)

beforeEach(() => { vi.useFakeTimers({ now: 1_000 }) })
afterEach(() => { vi.useRealTimers() })

it('continues at 5, 20 and 35 seconds and keeps only five previous check-ins for the prompt', async () => {
  let number = 0
  const generate = vi.fn(() => Promise.resolve(`Checking sample ${String(++number)} now.`))
  const publish = vi.fn()
  const checkins = new TalkCheckins((profile) => profile, generate, publish)
  const leave = checkins.join('chat', 'default')
  checkins.start('chat', 'default', 'work', 'Read logs', 'Check the logs')
  checkins.progress('chat', 'default', 'work', 'Reading replica logs')

  for (let index = 0; index < 12; index++) {
    const delay = index === 0 ? 5_000 : 15_000
    await advance(delay - 1)
    expect(publish).toHaveBeenCalledTimes(index)
    await advance(1)
    expect(publish).toHaveBeenCalledTimes(index + 1)
    expect(generate).toHaveBeenLastCalledWith('chat', 'default', {
      title: 'Read logs', last_user_message: 'Check the logs', progress: 'Reading replica logs', elapsed_seconds: 5 + index * 15,
      earlier_checkins: Array.from({ length: Math.min(index, 5) }, (_, offset) => `Checking sample ${String(Math.max(1, index - 4) + offset)} now.`),
    }, expect.any(Function))
  }
  checkins.stop('chat', 'default', 'work', true)
  leave()
})

it('requires listeners in the work profile and starts a fresh silence window when one returns', async () => {
  const generate = vi.fn(() => Promise.resolve('I’m checking those files.'))
  const checkins = new TalkCheckins((profile) => profile, generate, vi.fn())
  const other = checkins.join('chat', 'other-profile')
  checkins.start('chat', 'work-profile', 'background', 'Compare schedules')
  await advance(60_000)
  expect(generate).not.toHaveBeenCalled()

  const leave = checkins.join('chat', 'work-profile')
  const leaveTwin = checkins.join('chat', 'work-profile')
  leave()
  await advance(5_000)
  expect(generate).toHaveBeenCalledOnce()
  leaveTwin()
  await advance(60_000)
  expect(generate).toHaveBeenCalledOnce()

  const leaveAgain = checkins.join('chat', 'work-profile')
  await advance(4_999)
  expect(generate).toHaveBeenCalledOnce()
  await advance(1)
  expect(generate).toHaveBeenCalledTimes(2)
  checkins.stop('chat', 'work-profile', 'background', true)
  await advance(60_000)
  expect(generate).toHaveBeenCalledTimes(2)
  leaveAgain()
  other()
})

it('discards old in-flight text on speech activity and skips failed or empty generation', async () => {
  let resolve = (_text: string): void => undefined
  const pending = new Promise<string>((next) => { resolve = next })
  const generate = vi.fn<() => Promise<string>>()
    .mockReturnValueOnce(pending)
    .mockRejectedValueOnce(new Error('voice model unavailable'))
    .mockResolvedValueOnce(' ')
    .mockResolvedValueOnce('Still reviewing the logs.')
  const publish = vi.fn()
  const checkins = new TalkCheckins((profile) => profile, generate, publish)
  const leave = checkins.join('chat', 'default')
  checkins.start('chat', 'default', 'run', 'Check logs')
  await advance(5_000)
  expect(generate).toHaveBeenCalledOnce()
  await advance(45_000)
  expect(generate).toHaveBeenCalledOnce()
  checkins.reset('chat', 'default')
  resolve('This old line should stay quiet.')
  await advance(4_999)
  expect(publish).not.toHaveBeenCalled()
  expect(generate).toHaveBeenCalledOnce()
  await advance(30_001)
  expect(generate).toHaveBeenCalledTimes(4)
  expect(publish).toHaveBeenCalledExactlyOnceWith('default', { session_id: 'chat', work_id: 'run', text: 'Still reviewing the logs.' })
  checkins.stop('chat', 'default', 'run', true)
  leave()
})

it('speaks the first sentence of a longer reply, accepts up to 16 words and logs a failed generation', async () => {
  const generate = vi.fn<() => Promise<string>>()
    .mockResolvedValueOnce('Still checking the logs. Almost done.')
    .mockRejectedValueOnce(new Error('voice model unavailable'))
    .mockResolvedValueOnce('I am still reading through every replica log file and comparing the error counts now.')
  const publish = vi.fn()
  const log = vi.fn()
  const checkins = new TalkCheckins((profile) => profile, generate, publish, log)
  const leave = checkins.join('chat', 'default')
  checkins.start('chat', 'default', 'run', 'Check logs')
  await advance(5_000)
  expect(publish).toHaveBeenLastCalledWith('default', { session_id: 'chat', work_id: 'run', text: 'Still checking the logs.' })
  await advance(15_000)
  expect(log).toHaveBeenCalledExactlyOnceWith('[webui] Talk check-in failed for chat: Error')
  await advance(15_000)
  expect(publish).toHaveBeenLastCalledWith('default', { session_id: 'chat', work_id: 'run', text: 'I am still reading through every replica log file and comparing the error counts now.' })
  expect(checkins.hasListeners('chat', 'default')).toBe(true)
  expect(checkins.hasListeners('chat', 'other')).toBe(false)
  checkins.stop('chat', 'default', 'run', true)
  leave()
  expect(checkins.hasListeners('chat', 'default')).toBe(false)
})
