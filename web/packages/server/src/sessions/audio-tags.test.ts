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

  it('stays linear on long adversarial text, which /api/speech/prepare accepts from any signed-in user', () => {
    const fill = (seg: string, size: number): string => seg.repeat(Math.ceil(size / seg.length)).slice(0, size)
    const ascendingTicks = (size: number): string => {
      let text = ''
      for (let i = 1; text.length < size; i += 1) text += `${'`'.repeat(i)}a`
      return `${text.slice(0, size)} [aa]`
    }
    const inputs = (size: number): string[] => [
      ascendingTicks(size), `${' '.repeat(size)}x[aa]`, fill('[aa] ', size), fill('`a` [aa] ', size), fill('[a', size), fill('x\t[aa]', size),
      `${fill('`a ', size)}[aa]`, `\`\`\`\n${fill('[aa] ', size)}`, `${fill('[ref]: x\n', size / 2)}${fill('[ref] ', size / 2)}`,
    ]
    // This thread's CPU time in milliseconds, compared between a full and a quarter-size input: a linear scan grows about
    // four times, a quadratic one about sixteen, whatever the host's speed (the TAL-1834 pattern in redact.test.ts).
    const cost = (text: string): number => {
      const started = process.threadCpuUsage()
      stripAudioTags(text)
      const { user, system } = process.threadCpuUsage(started)
      return (user + system) / 1000
    }
    const quarters = inputs(50_000)
    inputs(200_000).forEach((text, i) => {
      const quarterCost = cost(quarters[i]!)
      expect(cost(text), text.slice(0, 40)).toBeLessThan(8 * quarterCost + 100)
    })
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
