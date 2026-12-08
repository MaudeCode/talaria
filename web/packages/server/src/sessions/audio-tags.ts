/**
 * TAL-2903: ElevenLabs audio tags (`[whispers]`, `[laughs]`) the assistant may write into a Talk mode reply. The voice
 * performs them; clients never show them. Stored transcripts and Agent history keep them; display text loses them here.
 */
import { codeRanges, inCode } from '@maudecode/talaria-web-contracts'

/**
 * One tag, with the spaces after it: 2–40 lowercase letters, spaces, hyphens or apostrophes in brackets. Never a Markdown
 * link (`[text](url)`, `[text][ref]`, `[ref]: url`), a wiki link (`[[note]]`), an escaped bracket or a task box (`[ ]`, `[x]`).
 * Every part is bounded or anchored, so a scan stays linear in the text (`stripRange` finds the spaces before a tag).
 */
const TAG = /(?<![[\]\\])\[(?=[a-z' -]{0,39}[a-z])([a-z' -]{2,40})\](?![([\]:])([ \t]*)/g
/** Reference-link definitions: their labels stay where the text uses them as `[label]`. */
const DEFINITION = /^ {0,3}\[([^\]\n]+)\]:/gm
/** An indented code line: four spaces or a tab. */
const INDENTED = /^(?: {4}|\t)/
/** The end of a text that could still become a tag once more of it streams in, with the spaces before it. */
const OPEN_TAG = /[ \t]*\[[a-z' -]{0,40}(?:\][ \t]*)?$/
const CLOSING = /[\n.,!?;:)…]/

/**
 * `text` without the audio tags that start in `[from, to)` outside Markdown code (`code`, sorted by start), the spaces they
 * leave collapsed. One pass: tags, code ranges and line starts are all visited in order.
 */
function stripRange(text: string, from: number, to: number, code: [number, number][]): string {
  let out = ''
  let cursor = from
  let range = 0
  let scanned = from
  let lineStart = text.lastIndexOf('\n', from - 1) + 1
  const defined = new Set([...text.matchAll(DEFINITION)].map((d) => d[1]!.toLowerCase()))
  TAG.lastIndex = from
  for (let m = TAG.exec(text); m && m.index + m[0].length <= to; m = TAG.exec(text)) {
    let start = m.index
    while (start > cursor && (text[start - 1] === ' ' || text[start - 1] === '\t')) start -= 1
    for (; scanned < start; scanned += 1) if (text[scanned] === '\n') lineStart = scanned + 1
    while (range < code.length && code[range]![1] <= m.index) range += 1
    const inCode = range < code.length && code[range]![0] <= m.index
    if (inCode || defined.has(m[1]!) || INDENTED.test(text.slice(lineStart, lineStart + 4))) continue
    const lead = text.slice(start, m.index)
    const before = text[start - 1]
    const after = text[m.index + m[0].length]
    // Line start: the indentation stays. Before punctuation, a line end or a space a delta already released: none. Between words: one.
    const gap = before === undefined || before === '\n' ? lead : after === undefined || CLOSING.test(after) || before === ' ' || before === '\t' ? '' : lead || m[2] ? ' ' : ''
    out += text.slice(cursor, start) + gap
    cursor = m.index + m[0].length
  }
  return out + text.slice(cursor, to)
}

/** Display text: `text` without audio tags. Prose without a tag comes back as written. */
export function stripAudioTags(text: string): string {
  return text.includes('[') ? stripRange(text, 0, text.length, codeRanges(text)) : text
}

/** A token frame's display `text`, and its unchanged spoken text in `speech_text` when tags were taken out. */
export interface ProseFrame { text: string; speech_text?: string }

/**
 * A run's streamed prose as clients see it. A delta's text is released without tags; an unclosed `[` (or a tag that ends
 * the text so far, which a `(` could still make a link) waits with the spaces before it for the next delta, at most 42
 * characters of tag. Each frame's spoken text is the received text it releases, tags included.
 */
export class AudioTagStream {
  /** The current prose segment as received; `shown` is how much of it frames carry. */
  private raw = ''
  private shown = 0

  /** The frame `text` releases now, or null when all of it waits. */
  push(text: string): ProseFrame | null {
    this.raw += text
    const pending = this.raw.slice(this.shown)
    const open = pending.includes('[') ? OPEN_TAG.exec(pending) : null
    const tagAt = open ? this.shown + open.index + open[0].indexOf('[') : -1
    return this.release(open && !inCode(this.code(), tagAt) ? this.shown + open.index : this.raw.length)
  }

  /** Everything still waiting, at the end of a prose segment (a tool call, reasoning, the run's end). */
  flush(): ProseFrame | null {
    const frame = this.release(this.raw.length)
    this.raw = ''
    this.shown = 0
    return frame
  }

  /** The segment's Markdown code, and an inline span whose closing backticks have not streamed in yet (it ends at a blank line). */
  private code(): [number, number][] {
    const code = codeRanges(this.raw)
    for (const tick of this.raw.matchAll(/`+/g)) {
      if (!inCode(code, tick.index) && !this.raw.includes('\n\n', tick.index)) return [...code, [tick.index, this.raw.length] as [number, number]].sort((a, b) => a[0] - b[0])
    }
    return code
  }

  private release(end: number): ProseFrame | null {
    if (end <= this.shown) return null
    const speech = this.raw.slice(this.shown, end)
    const text = speech.includes('[') ? stripRange(this.raw, this.shown, end, this.code()) : speech
    this.shown = end
    return text === speech ? { text } : { text, speech_text: speech }
  }

  /**
   * The frames a run publishes for one `event`: a `token` as `push` releases it, any other prose boundary after the
   * waiting text, and `interim_assistant` prose without tags.
   */
  frames(event: string, data: Record<string, unknown>): [string, Record<string, unknown>][] {
    if (event === 'token') {
      const frame = this.push(typeof data.text === 'string' ? data.text : '')
      return frame ? [[event, { ...data, ...frame }]] : []
    }
    if (!PROSE_BOUNDARIES.has(event)) return [[event, data]]
    const rest = this.flush()
    const frames: [string, Record<string, unknown>][] = rest ? [['token', { ...rest }]] : []
    if (event === 'interim_assistant' && typeof data.text === 'string') {
      const text = stripAudioTags(data.text)
      frames.push([event, text === data.text ? data : { ...data, text, speech_text: data.text }])
    } else frames.push([event, data])
    return frames
  }
}

/** Frames that end a run of streamed prose: other content, and the run's terminal frames. */
const PROSE_BOUNDARIES = new Set(['reasoning', 'interim_assistant', 'tool', 'tool_complete', 'done', 'cancel', 'apperror', 'error', 'stream_end'])
