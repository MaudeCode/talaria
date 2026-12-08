// TAL-2979: the one tool-call markup stripper. The server applies it to settled text and the browser to live-streamed
// text, so a streamed reply reads the same once its turn settles.

const DSML = '(?:\\s*｜\\s*DSML\\s*[｜|]\\s*)?'

const CODE_FENCE = / {0,3}(`{3,}|~{3,})[^\n]*/y

/**
 * Markdown code (fenced blocks, an unclosed one running to the end, and inline spans): markup written there is literal.
 * One pass in linear time, whatever the input (TAL-2903: reply text and `/api/speech/prepare` reach it). A fence opens at
 * a line start and closes at a later line that starts with it. An inline span opens at a backtick run, or at the rest of
 * one when the whole run finds no closer, and closes at the next run of exactly its length before a blank line.
 */
export function codeRanges(text: string): [number, number][] {
  if (!text.includes('`') && !text.includes('~~~')) return []
  const runs = new Map<number, { starts: number[]; next: number }>()
  const runEnd = new Map<number, number>()
  for (const m of text.matchAll(/`+/g)) {
    const run = runs.get(m[0].length) ?? { starts: [], next: 0 }
    run.starts.push(m.index)
    runs.set(m[0].length, run)
    runEnd.set(m.index, m.index + m[0].length)
  }
  const code: [number, number][] = []
  const found = (at: number): number => (at < 0 ? text.length : at)
  let blank = -1
  for (let i = 0; i < text.length;) {
    CODE_FENCE.lastIndex = i
    const fence = i === 0 || text[i - 1] === '\n' ? CODE_FENCE.exec(text) : null
    if (fence) {
      const opener = i + fence[0].length
      const close = opener < text.length ? closingFence(text, fence[1] ?? '', opener + 1) : -1
      const end = close < 0 ? text.length : found(text.indexOf('\n', close + 1))
      code.push([i, end])
      i = end
      continue
    }
    const after = runEnd.get(i)
    if (after === undefined) { i += 1; continue }
    if (blank !== -1 && blank < after) blank = -1
    if (blank === -1) blank = found(text.indexOf('\n\n', after))
    let span: [number, number] | null = null
    for (let length = after - i; length > 0 && !span; length -= 1) {
      const run = runs.get(length)
      if (!run) continue
      while ((run.starts[run.next] ?? Infinity) < after) run.next += 1
      const closer = run.starts[run.next]
      if (closer !== undefined && blank + 1 >= closer) span = [after - length, closer + length]
    }
    if (span) code.push(span)
    i = span ? span[1] : after
  }
  return code
}

/** Where a fence's closing line starts (its newline), searching from `from`, or -1. */
function closingFence(text: string, fence: string, from: number): number {
  const close = new RegExp(`\\n {0,3}${fence}`, 'g')
  close.lastIndex = from
  return close.exec(text)?.index ?? -1
}

export const inCode = (code: [number, number][], at: number): boolean => code.some(([from, to]) => at >= from && at < to)

/** `re` matches removed, except the ones that start inside Markdown code. */
function removeOutsideCode(text: string, re: RegExp): string {
  const code = codeRanges(text)
  return text.replace(re, (match: string, ...rest: unknown[]) => (inCode(code, rest.find((x): x is number => typeof x === 'number') ?? 0) ? match : ''))
}

/** Remove provider tool-call XML (`<function_calls>…`, DSML variants, `<tool_call>`), closed or cut off, that leaks into text. */
export function stripToolCallXml(text: string): string {
  const lo = text.toLowerCase()
  if (!lo.includes('function_calls') && !lo.includes('dsml') && !lo.includes('<tool_call')) return text
  return [
    new RegExp(`<${DSML}function_calls>[\\s\\S]*?<\\/${DSML}function_calls>`, 'gi'),
    new RegExp(`<${DSML}function_calls(?:>|$)[\\s\\S]*$`, 'i'),
    /<tool_call>[\s\S]*?<\/tool_call>/gi,
    /<tool_call>[\s\S]*$/i,
    /<\s*｜\s*DSML\s*[｜|]\s*/gi,
  ].reduce(removeOutsideCode, text).replace(/^\s+/, '').trimEnd()
}
