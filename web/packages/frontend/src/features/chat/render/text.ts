/** Live-stream text normalisation: tool-call XML removal and inline thinking split. */
import type { Message } from '@maudecode/talaria-web-contracts'

/** Live-streamed text runs the server's stripper (TAL-2979), so it reads the same once the turn settles. */
export { stripToolCallXml } from '@maudecode/talaria-web-contracts'

const THINK_PAIRS: { open: string; close: string }[] = [
  { open: '<think>', close: '</think>' },
  { open: '<thinking>', close: '</thinking>' },
  { open: '<|channel|>thought', close: '<channel|>' },
  { open: '<|turn|>thinking', close: '<turn|>' },
]

export interface ThinkingSplit { reasoning: string; content: string; inThinking: boolean }

/** Split inline thinking blocks out of assistant content. In streaming mode an unterminated opener is treated as still thinking. */
export function extractInlineThinking(raw: string, streaming = false): ThinkingSplit {
  const text = raw
  if (!THINK_PAIRS.some((p) => text.includes(p.open))) return { reasoning: '', content: text, inThinking: false }
  let content = ''
  let reasoning = ''
  let inThinking = false
  let cursor = 0
  while (cursor < text.length) {
    let nextOpen = -1
    let pair: { open: string; close: string } | null = null
    for (const p of THINK_PAIRS) {
      const i = text.indexOf(p.open, cursor)
      if (i !== -1 && (nextOpen === -1 || i < nextOpen)) { nextOpen = i; pair = p }
    }
    if (nextOpen === -1 || !pair) { content += text.slice(cursor); break }
    content += text.slice(cursor, nextOpen)
    const bodyStart = nextOpen + pair.open.length
    const close = text.indexOf(pair.close, bodyStart)
    if (close === -1) {
      reasoning += text.slice(bodyStart)
      inThinking = streaming
      break
    }
    reasoning += text.slice(bodyStart, close)
    cursor = close + pair.close.length
  }
  return { reasoning: reasoning.trim(), content: content.replace(/^\s+/, ''), inThinking }
}

/** TAL-2481: a stored row's text: the server's `_display_text` for a row of content parts, else its string `content`. */
export function rowText(message: Pick<Message, 'content' | '_display_text'>): string {
  return message._display_text ?? (typeof message.content === 'string' ? message.content : '')
}
