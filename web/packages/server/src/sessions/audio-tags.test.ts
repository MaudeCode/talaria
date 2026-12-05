/** TAL-2903: ElevenLabs audio tags leave every text a client shows, live and stored; Markdown that looks like one stays. */
import { describe, expect, it } from 'vitest'
import { AudioTagStream, stripAudioTags } from './audio-tags.js'
import { splitDisplayText } from './merge.js'

describe('display text without audio tags', () => {
  it.each([
    ['[angry] How dare you!', 'How dare you!'],
    ['I said [laughs] fine.', 'I said fine.'],
    ['That is it [sighs].', 'That is it.'],
    ['Okay [whispers]\nnext line', 'Okay\nnext line'],
    ['- item\n  [sarcastic] Sure', '- item\n  Sure'],
    ["[don't care] fine, [half-hearted] yes", 'fine, yes'],
  ])('%j shows as %j', (text, shown) => {
    expect(stripAudioTags(text)).toBe(shown)
  })

  it.each([
    'See [the docs](https://example.com) first.',
    '- [x] done\n- [ ] open',
    'Write `[tag]` literally.',
    '```\nconst a = [ok]\n[laughs]\n```',
    'Footnote [1] and [Note] and [[wiki page]].',
    String.raw`An escaped \[laughs] bracket.`,
    `A [${'a'.repeat(41)}] long bracket.`,
    'See [docs][ref], [docs][] and [ref].\n\n[ref]: https://example.com',
    'Code:\n\n    const a = [foo]\n\tlet b = [bar]',
  ])('keeps %j as written', (text) => {
    expect(stripAudioTags(text)).toBe(text)
  })

  it('keeps the indentation of code that opens a reply when a tag elsewhere goes', () => {
    expect(splitDisplayText('[sighs]\n\n    const a = [ok]\n\nThere.')[0]).toBe('    const a = [ok]\n\nThere.')
  })
})

describe('streamed prose without audio tags', () => {
  const stream = (deltas: string[]): { shown: string; spoken: string; frames: number } => {
    const tags = new AudioTagStream()
    const frames = [...deltas.map((delta) => tags.push(delta)), tags.flush()].filter((frame) => frame !== null)
    return { shown: frames.map((f) => f.text).join(''), spoken: frames.map((f) => f.speech_text ?? f.text).join(''), frames: frames.length }
  }

  it.each([
    [['[an', 'gry] Hi'], 'Hi'],
    ['Well, [la|ughs] that is| funny.'.split('|'), 'Well, that is funny.'],
    [['Read [the docs', '](https://example.com).'], 'Read [the docs](https://example.com).'],
    [['Done [sighs]'], 'Done'],
    [['I said ', '[laughs] fine.'], 'I said fine.'],
    [['Box: [', 'x] ok'], 'Box: [x] ok'],
    [['```\n[an', 'gry]\n```'], '```\n[angry]\n```'],
    [['Use `[la', 'ughs] here', '`.'], 'Use `[laughs] here`.'],
  ])('%j shows as %j and speaks every tag', (deltas, shown) => {
    const result = stream(deltas)
    expect(result.shown).toBe(shown)
    expect(result.spoken).toBe(deltas.join(''))
  })

  it('never sends a split tag or the text it waits on, and lets go once a bracket cannot be a tag', () => {
    const tags = new AudioTagStream()
    expect(tags.push('Hello [an')).toEqual({ text: 'Hello' })
    expect(tags.push('gry')).toBeNull()
    expect(tags.push('] you.')).toEqual({ text: ' you.', speech_text: ' [angry] you.' })
    expect(tags.push(` [${'b'.repeat(41)}`)).toEqual({ text: ` [${'b'.repeat(41)}` })
  })

  it('ends a prose segment at another frame, which follows the waiting text', () => {
    const tags = new AudioTagStream()
    expect(tags.frames('token', { text: 'Wait [laughs]' })).toEqual([['token', { text: 'Wait' }]])
    expect(tags.frames('tool', { id: 't1' })).toEqual([['token', { text: '', speech_text: ' [laughs]' }], ['tool', { id: 't1' }]])
    expect(tags.frames('interim_assistant', { text: '[sighs] Fine.' })).toEqual([['interim_assistant', { text: 'Fine.', speech_text: '[sighs] Fine.' }]])
    expect(tags.frames('metering', { tps: 1 })).toEqual([['metering', { tps: 1 }]])
  })
})
