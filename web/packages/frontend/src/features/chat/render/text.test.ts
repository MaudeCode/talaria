import { describe, expect, it } from 'vitest'
import { extractInlineThinking } from './text'

describe('extractInlineThinking', () => {
  it('splits closed think blocks out of content', () => {
    expect(extractInlineThinking('<think>plan</think>Answer')).toEqual({ reasoning: 'plan', content: 'Answer', inThinking: false })
  })
  it('treats an open block as in-progress thinking while streaming', () => {
    expect(extractInlineThinking('<think>still', true)).toEqual({ reasoning: 'still', content: '', inThinking: true })
    expect(extractInlineThinking('<think>still', false).inThinking).toBe(false)
  })
  it('supports channel and turn markers', () => {
    expect(extractInlineThinking('<|channel|>thought\nhmm<channel|>Yes')).toEqual({ reasoning: 'hmm', content: 'Yes', inThinking: false })
  })
})
