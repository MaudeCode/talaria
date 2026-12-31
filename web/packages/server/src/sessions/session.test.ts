import { describe, expect, it } from 'vitest'
import { contextUsage, queuedInstructions, recordAdmittedIds, Session, setQueuedInstructions, withdrawTurn } from './session.js'

type Json = Record<string, unknown>

describe('queued approval instructions (TAL-3603)', () => {
  const instruction = { steer_id: 'told', text: 'use staging', server_owner: false }
  const taken = () => {
    const s = new Session({ session_id: 'queued' }, { workspace: '/tmp', model: 'm' })
    setQueuedInstructions(s, [instruction])
    recordAdmittedIds(s, ['told'], 'its-turn')
    return s
  }

  it('never brings back an instruction a turn took once its admission record has expired', () => {
    const s = taken()
    for (let i = 0; i < 100; i += 1) recordAdmittedIds(s, [`later-${String(i)}`], `turn-${String(i)}`)
    expect(queuedInstructions(s)).toEqual([])
  })

  it('keeps an instruction whose turn was refused before it ran', () => {
    const s = taken()
    expect(queuedInstructions(s)).toEqual([])
    withdrawTurn(s, 'its-turn')
    expect(queuedInstructions(s)).toEqual([instruction])
  })
})

describe('server-computed context ring (TAL-299)', () => {
  it('uses the post-compression estimate, else the last prompt, never the cumulative input, over a known window only', () => {
    const ring = (used: number | null, window: number | null, percent: number | null, threshold: number | null = null) => ({ context_used_tokens: used, context_window_tokens: window, context_usage_percent: percent, context_threshold_percent: threshold, context_window_source: null })
    expect(contextUsage({ last_prompt_tokens: 64_000, context_length: 128_000 })).toEqual(ring(64_000, 128_000, 50))
    expect(contextUsage({ post_compression_context_tokens_estimate: 10_347, last_prompt_tokens: 120_000, context_length: 128_000 })).toEqual(ring(10_347, 128_000, 8))
    expect(contextUsage({ input_tokens: 900_000, last_prompt_tokens: 0, context_length: 200_000 } as Json)).toEqual(ring(null, 200_000, null))
    expect(contextUsage({ last_prompt_tokens: 5_000, context_length: null })).toEqual(ring(5_000, null, null))
    expect(contextUsage({ last_prompt_tokens: 5_000, context_length: 0 }, () => 20_000)).toEqual(ring(5_000, 20_000, 25))
    expect(contextUsage({ last_prompt_tokens: 300_000, context_length: 200_000, threshold_tokens: 160_000 })).toEqual(ring(300_000, 200_000, 100, 80))
    expect(contextUsage({ last_prompt_tokens: 'junk', context_length: '128000', threshold_tokens: -1 })).toEqual(ring(null, 128_000, null))
  })

  it('labels the window with the source that supplied it, never a source without a window (TAL-1908)', () => {
    const source = (...args: Parameters<typeof contextUsage>) => contextUsage(...args).context_window_source
    expect(source({ context_length: 128_000, context_window_source: 'pinned' }, () => 256_000, () => 'fallback')).toBe('pinned')
    expect(source({ context_length: 128_000, context_window_source: null }, () => 256_000, () => 'fallback')).toBeNull()
    expect(source({ context_length: 0, context_window_source: 'pinned' }, () => 256_000, () => 'fallback')).toBe('fallback')
    expect(source({ context_length: 0, context_window_source: 'pinned' }, () => null, () => 'fallback')).toBeNull()
    expect(source({ context_length: 128_000, context_window_source: 'guessed' })).toBeNull()
  })
})
