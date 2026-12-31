import { isDict, str } from '../util.js'
/** Bounded transcript windows for display payloads (Python `api/message_window.py` and `_parse_msg_limit`). */
import { isEmptyPartialActivityMessage, type Message } from './session.js'

export const MAX_MSG_LIMIT = 500


export function parseMsgLimit(raw: string | null | undefined): number | null {
  if (!raw) return null
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value)) return null
  return Math.max(1, Math.min(value, MAX_MSG_LIMIT))
}

export function messageCountsAsRenderable(message: unknown): boolean {
  if (!isDict(message)) return false
  // A row classified hidden (the Agent's hidden and scaffold rows, TAL-815) takes no visible slot.
  if (isEmptyPartialActivityMessage(message) || message.display_kind === 'hidden' || message._background_silent === true) return false
  const role = str(message.role).trim().toLowerCase()
  return Boolean(role) && role !== 'tool'
}

/** The tool calls a row makes. */
function toolCallIds(msg: unknown): string[] {
  if (!isDict(msg)) return []
  const ids: string[] = []
  for (const key of ['tool_calls', '_partial_tool_calls']) {
    const calls = msg[key]
    if (!Array.isArray(calls)) continue
    for (const call of calls) {
      if (!isDict(call)) continue
      const cid = call.id ?? call.tool_call_id
      if (cid) ids.push(str(cid))
    }
  }
  if (Array.isArray(msg.content)) for (const part of msg.content) if (isDict(part) && part.type === 'tool_use' && part.id) ids.push(str(part.id))
  return ids
}

/** The tool calls a row answers. */
function toolResultIds(message: unknown): string[] {
  if (!isDict(message)) return []
  if (str(message.role).toLowerCase() === 'tool') return [str(message.tool_call_id ?? message.tool_use_id)].filter(Boolean)
  return Array.isArray(message.content) ? message.content.flatMap((part) => isDict(part) && part.type === 'tool_result' && part.tool_use_id ? [str(part.tool_use_id)] : []) : []
}

/** For each row, the index of the earliest call it answers, or its own: a page that holds the row starts no later. */
export function callStarts(messages: readonly unknown[]): number[] {
  const calls = new Map<string, number>()
  return messages.map((message, index) => {
    for (const id of toolCallIds(message)) calls.set(id, index)
    return Math.min(index, ...toolResultIds(message).map((id) => calls.get(id) ?? index))
  })
}

/** Where a page ends: before the row with this `message_id` (TAL-3605), or before this position for a client that counts rows. Null: the tail. */
export type PageBefore = string | number | null

/** The position `before` names; undefined when no row has that id. */
export function pageEnd(messages: readonly unknown[], before: PageBefore): number | undefined {
  if (typeof before !== 'string') return before === null ? messages.length : Math.max(0, Math.min(before, messages.length))
  const at = messages.findIndex((message) => isDict(message) && message.message_id === before)
  return at < 0 ? undefined : at
}

/**
 * The rows of one page that ends before `end`, and the position of its first row. A page ends exactly there, so pages
 * meet without a gap, and starts early enough to hold `limit` renderable rows, the call of every result it holds and,
 * when given, row `from`.
 */
export function transcriptPage(messages: unknown[], limit: number | null, before: PageBefore, end: number, from = end): [unknown[], number] {
  if (typeof before === 'number') return messageWindowForDisplay(messages, limit, end)
  if (!limit) return [messages.slice(0, end), 0]
  let start = end
  for (let renderable = 0; start > 0 && renderable < limit;) if (messageCountsAsRenderable(messages[--start])) renderable += 1
  start = Math.min(start, from)
  const calls = callStarts(messages)
  for (let index = end - 1; index >= start; index -= 1) start = Math.min(start, calls[index]!)
  return [messages.slice(start, end), start]
}

/** TAL-3605: what a client pages by, from the rows the reply shows. `revision` is set where the whole transcript is read. */
export function withPageCursor<T extends Record<string, unknown>>(session: T): T & { first_id: string | null; last_id: string | null; has_older: boolean } {
  const rows: unknown[] = Array.isArray(session.messages) ? session.messages : []
  const idOf = (row: unknown): string | null => isDict(row) ? str(row.message_id) || null : null
  return { ...session, first_id: idOf(rows[0]), last_id: idOf(rows.at(-1)), has_older: Number(session._messages_offset) > 0 }
}

/** The window of a client that pages by position (`msg_before`): it ends at the last renderable row, so it can end early. */
export function messageWindowForDisplay(messages: unknown[], msgLimit: number | null, beforeIdx: number): [unknown[], number] {
  const source = messages
  if (!beforeIdx) return [[], 0]
  if (!msgLimit) return [source.slice(0, beforeIdx), 0]
  const limit = Math.max(1, msgLimit)
  let endIdx = beforeIdx
  let lastRenderable: number | null = null
  for (let idx = endIdx - 1; idx >= 0; idx -= 1) {
    if (messageCountsAsRenderable(source[idx])) { lastRenderable = idx; break }
  }
  if (lastRenderable === null) {
    const start = Math.max(0, endIdx - limit)
    return [source.slice(start, endIdx), start]
  }
  endIdx = lastRenderable + 1
  let startIdx = 0
  let renderable = 0
  for (let idx = lastRenderable; idx >= 0; idx -= 1) {
    if (!messageCountsAsRenderable(source[idx])) continue
    renderable += 1
    if (renderable >= limit) { startIdx = idx; break }
  }
  const windowIds = new Set(source.slice(startIdx, lastRenderable + 1).flatMap(toolCallIds))
  while (endIdx < beforeIdx && !messageCountsAsRenderable(source[endIdx])) {
    if (toolResultIds(source[endIdx]).some((id) => windowIds.has(id))) endIdx += 1
    else break
  }
  return [source.slice(startIdx, endIdx), startIdx]
}

/** Rebase session-level tool calls into a window. */
export function toolCallsForMessageWindow(toolCalls: unknown, startIdx: number, messageCount: number): Record<string, unknown>[] {
  if (!Array.isArray(toolCalls) || messageCount <= 0) return []
  const endIdx = startIdx + messageCount
  const out: Record<string, unknown>[] = []
  for (const call of toolCalls) {
    if (!isDict(call)) continue
    const idx = call.assistant_msg_idx
    if (typeof idx !== 'number' || !Number.isInteger(idx)) continue
    if (startIdx <= idx && idx < endIdx) out.push({ ...call, assistant_msg_idx: idx - startIdx })
  }
  return out
}

const LIMITED_TOOL_CONTENT_MAX_CHARS = 4096
const LIMITED_TOOL_CONTENT_NOTICE = '\n\n[Tool output truncated in paginated session response; load the full transcript to inspect the complete result.]'

export function toolMessageForLimitedPayload(message: unknown): unknown {
  if (!isDict(message) || str(message.role).toLowerCase() !== 'tool') return message
  const content = message.content
  if (content === null || content === undefined || content === '') return message
  let text: string
  if (typeof content === 'string') text = content
  else {
    try { text = JSON.stringify(content) } catch { text = str(content) }
  }
  if (text.length <= LIMITED_TOOL_CONTENT_MAX_CHARS) return message
  const clipped: Record<string, unknown> = { ...message }
  const preview = text.slice(0, LIMITED_TOOL_CONTENT_MAX_CHARS) + LIMITED_TOOL_CONTENT_NOTICE
  if (typeof content === 'string') clipped.content = preview
  else if (Array.isArray(content)) clipped.content = [{ type: 'text', text: preview }]
  else if (isDict(content)) clipped.content = { _truncated: true, preview }
  else clipped.content = preview
  clipped._content_truncated = true
  clipped._content_original_chars = text.length
  return clipped
}

export function messagesForLimitedPayload(messages: unknown[]): Message[] {
  return messages.map((m) => toolMessageForLimitedPayload(m)) as Message[]
}
