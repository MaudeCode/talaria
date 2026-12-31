import { ApprovalAnsweredBySchema, codeRanges, inCode, stripToolCallXml, DecisionReviewRefSchema, DisplayMediaSchema, FileExcerptSchema, OutboundDraftRefSchema, ProposalRefSchema, ResultLinksSchema, ResultPageSchema, SearchMatchesSchema, ShowBlockRefSchema, TerminalRefSchema, ToolFieldSchema, ToolOutcomeSchema, ToolRowsSchema, type ApprovalAnsweredBy, type FileExcerpt, type ResultLinks, type ResultPage, type SearchMatches, type ToolField, type ToolResultView, type ToolRows } from '@maudecode/talaria-web-contracts'
import { isAbsolute } from 'node:path'
/**
 * Transcript settlement after an Agent turn (the core of Python
 * `_merge_display_messages_after_agent_result`, `_message_identity`,
 * `_extract_tool_calls_from_messages`, `_build_partial_message`).
 */
import { buildActiveTurnToken, completedToolIndex } from '../redact.js'
import { laterTerminalEvent, type JournalEvent } from './journal.js'
import { isDict, oneLine, sortKeys, str } from '../util.js'
import { agentMessageId, promptMessageId } from './transcript-row.js'
import { stateDbMessageBucket, stateDbMessageKey, stateDbKeyFingerprint, stateDbRowId, stateDbIdentityKeys, stateDbMessageRepresented, stateDbUids } from './state-db-identity.js'
import type { Message } from './session.js'
import { escapeWorkspacePrefixPath, splitImageNotes, stripWorkspacePrefix, userPromptText } from './prompt-text.js'

export { escapeWorkspacePrefixPath, WORKSPACE_PREFIX_RE, stripWorkspacePrefix } from './prompt-text.js'
import { toolResultMedia, toolScreenshotMedia, type MediaProjection, type MediaRefResolver } from '../workspace/media-refs.js'
import { attachmentKind } from '../workspace/upload.js'
import { codeExcerpt, DATA_URL_RE, decidedEditDiff, decisionReviewRef, humanControlRows, outboundDraftRef, outcomeValue, pageExcerpt, proposalRef, readFileView, resultAnalysisView, resultLinksView, resultPagesView, searchFilesView, showBlockRef, terminalRef, toolArgs, toolCallOutcome, toolEditDiff, toolName, toolPresentation, toolRowsView, toolTextRows } from './tool-display.js'
import { sourceKind } from './source-kind.js'
import { stripAudioTags } from './audio-tags.js'

const TOOL_RESULT_SNIPPET_MAX = 4000
// Python `_TOOL_ARG_CONTENT_KEYS`: file bodies, commands, and patch text keep up to the content cap; incidental args cut at 120.
export const TOOL_ARG_CONTENT_KEYS = new Set(['command', 'cmd', 'script', 'code', 'patch', 'diff', 'old_string', 'new_string', 'content', 'path', 'file_path'])
export const TOOL_ARG_CONTENT_CAP = TOOL_RESULT_SNIPPET_MAX


/**
 * Codex (Responses API) narration between tool calls: `phase: 'commentary'` message items. The Agent routes that text
 * into `reasoning` and leaves `content` empty, so the scene reads it here (`analysis` stays hidden).
 */
export function codexCommentary(message: Record<string, unknown>): string[] {
  if (!Array.isArray(message.codex_message_items)) return []
  return message.codex_message_items.flatMap((item) => isDict(item) && item.type === 'message' && str(item.phase).trim().toLowerCase() === 'commentary' && Array.isArray(item.content)
    ? [item.content.map((part) => (isDict(part) && part.type === 'output_text' ? str(part.text) : '')).join('').trim()]
    : []).filter(Boolean)
}

/** `reasoning` without text shown or withheld elsewhere (the commentary the Agent flattens into it). */
export function withoutReasoningParts(reasoning: string, parts: string[]): string {
  for (const part of parts) if (part) reasoning = reasoning.replace(part, '')
  return reasoning.replace(/\n{3,}/g, '\n\n').trim()
}


/** Python `_message_text`: flatten string or multimodal content to text. */
export function isReasoningBlock(part: Record<string, unknown>): boolean {
  return part.type === 'reasoning' || part.type === 'thinking'
}

/** The text of a structured reasoning or thinking content block. */
export function reasoningBlockText(part: Record<string, unknown>): string {
  return str(part.text || part.thinking || part.reasoning)
}

export function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (isDict(part)) {
        // Structured reasoning is never reply text; the scene reads it as reasoning.
        if (isReasoningBlock(part)) return ''
        if (part.type === 'text' || 'text' in part) return str(part.text)
        // Responses-style parts may carry their text under their own type name.
        if (part.type === 'output_text' || part.type === 'input_text') return str(part[part.type])
        return ''
      }
      return str(part)
    }).filter(Boolean).join('\n')
  }
  return str(content)
}

/** Agent-injected memory is model context, never typed user text. Match the Agent's fence, including an unclosed tail. */
function withoutMemoryContext(text: string): string {
  const stripped = text.replace(/(?:\r?\n)?<memory-context>[\s\S]*?(?:<\/memory-context>|$)/gi, '')
  // Remove the fence's line separator, not the prompt's indentation or trailing whitespace.
  return stripped !== text && !stripped.trim() ? '' : stripped
}

/**
 * TAL-2946: the user row the Agent's compactor writes for the model when no human turn is left (`session_rules/turns.py`
 * `COMPRESSION_CONTINUATION_USER_CONTENT`, then its legacy wording). Nobody typed it, so no transcript shows it.
 */
const CONTINUATION_MARKERS = [
  'Continue from the compressed conversation context above. This marker exists because no human user turn was available.',
  'Continue from the compressed conversation context above. This marker exists because the compacted transcript contained no preserved user turn.',
]

/**
 * `text` without a continuation marker an alternation repair merged in front of the prompt (Agent
 * `_without_merged_continuation_marker`): only the merge separator goes, so the prompt's own indentation stays.
 */
function withoutMergedContinuationMarker(text: string): string {
  const start = text.trimStart()
  const marker = CONTINUATION_MARKERS.find((m) => start.startsWith(`${m}\n`))
  return marker ? start.slice(marker.length).replace(/^\n+/, '') : text
}

/** A user row's `display_metadata[key]` when it is a string. */
function userDisplayString(message: unknown, key: string): string | null {
  if (!isDict(message) || message.role !== 'user' || !isDict(message.display_metadata)) return null
  const value = message.display_metadata[key]
  return typeof value === 'string' ? value : null
}

/** What the user typed on a turn a `pre_llm_call` hook vetoed (TAL-1824); the row's content is the Agent's placeholder for the model. */
export function withheldPromptText(message: unknown): string | null {
  return userDisplayString(message, 'withheld_prompt') || null
}

/**
 * The ask of a multimodal turn (TAL-2061): the Agent stamps it before appending injected context (recalled memory,
 * plugin and gateway notes) as another text part, which the stored row flattens into its content.
 */
function typedAskText(message: unknown): string | null {
  return userDisplayString(message, 'typed_ask')
}

/** `content` showing `typed` as its only text, keeping its other parts (images) in place. */
function withTypedAsk(content: unknown, typed: string): unknown {
  if (!Array.isArray(content)) return typed
  let placed = false
  const parts = content.flatMap((part: unknown) => {
    if (!isDict(part) || part.type !== 'text') return [part]
    if (placed) return []
    placed = true
    return typed ? [{ ...part, text: typed }] : []
  })
  return placed || !typed ? parts : [{ type: 'text', text: typed }, ...parts]
}

/**
 * A display row as the model may read it (TAL-1878): a withheld prompt holds the Agent's placeholder. `display_metadata`
 * stays, so the row keeps its transcript identity; `sanitizeMessagesForApi` drops it before a turn.
 */
export function withheldRowForModel(row: Message): Message {
  return withheldPromptText(row) === null ? row : { ...row, content: '[Message withheld: a pre_llm_call policy hook blocked it.]' }
}

/** Display-only user projection shared by transcript hydration and turn identity; model history stays untouched. */
export function normalizeUserDisplay<T>(message: T): T {
  if (!isDict(message) || message.role !== 'user') return message
  const typed = typedAskText(message)
  const content = withheldPromptText(message) ?? (typed === null ? message.content : withTypedAsk(message.content, typed))
  // ponytail: the Agent merges only plain-text rows, so a multimodal row never carries a merged marker.
  if (typeof content === 'string') return { ...message, content: withoutMemoryContext(withoutMergedContinuationMarker(content)) }
  if (!Array.isArray(content)) return message
  return { ...message, content: content.flatMap((part: unknown) => {
    if (!isDict(part) || part.type !== 'text' || typeof part.text !== 'string') return [part]
    const text = withoutMemoryContext(part.text)
    return text === part.text ? [part] : text ? [{ ...part, text }] : []
  }) }
}

export function messageIdentity(msg: unknown, textLimit = 500): string | null {
  if (!isDict(msg)) return null
  const role = str(msg.role)
  let text = messageText(normalizeUserDisplay(msg).content)
  if (role === 'user') {
    const typed = userPromptText(text)
    // An attachment-only prompt has no typed text; its whole attached-files line (never truncated) tells one such turn
    // from the next.
    const line = typed ? '' : stripWorkspacePrefix(text, true)
    if (line) return JSON.stringify([role, line, '', '[]'])
    text = typed
  }
  if (!text && !msg.tool_call_id && !msg.tool_calls) {
    if (msg._partial) return JSON.stringify([role, '', '', `__partial__${str(msg.reasoning).split(/\s+/).join(' ').slice(0, 200)}`])
    return null
  }
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
  return JSON.stringify([role, collapsedPrefix(text, textLimit), str(msg.tool_call_id), JSON.stringify(sortKeys(toolCalls))])
}

/** `text` with whitespace runs collapsed and trimmed, cut to `limit`, reading only the words that reach the limit. */
function collapsedPrefix(text: string, limit: number): string {
  let out = ''
  for (const [word] of text.matchAll(/\S+/g)) {
    out += out ? ` ${word}` : word
    if (out.length >= limit) break
  }
  return out.slice(0, limit)
}

const PRESERVED_TASK_LIST_PREFIX = '[your active task list was preserved across context compression]'
const hasPrefix = (text: string, prefix: string): boolean => text.slice(0, prefix.length).toLowerCase() === prefix

export type MarkerKind = 'context_compaction' | 'preserved_task_list'

/**
 * TAL-2057: the notice on a user's ask the provider's safety filter refused, which the Agent (v0.23.1+, its owners and its
 * legacy repair) and Web's own settlement keep for display only (`display_kind: 'content_refused'`, `active = 0` in
 * state.db): `display_metadata.content_refused.notice`, or '' when absent. Null for any other row.
 */
export function refusedNotice(msg: unknown): string | null {
  if (!isDict(msg) || msg.role !== 'user' || msg.display_kind !== 'content_refused') return null
  const refused = isDict(msg.display_metadata) ? msg.display_metadata.content_refused : undefined
  return isDict(refused) && typeof refused.notice === 'string' ? refused.notice : ''
}

// The Agent's cron prompt (`cron/scheduler_prompt.py` `_build_job_prompt`): its `_CRON_HINT` and run-time line before the
// job's text, after any skill scaffold, which ends with the slash-skill instruction line (`session_rules/turns.py`).
const CRON_HINT = '[IMPORTANT: You are running as a scheduled cron job.'
const CRON_RUN_TIME = /^\[CURRENT RUN TIME: [^\]\n]*\]\n\n/
const SKILL_INSTRUCTION = `\nThe user has provided the following instruction alongside the skill invocation: ${CRON_HINT}`
const SKILL_SCAFFOLD = /^\[IMPORTANT: (?:The user has invoked the "|The following skill\(s\) were listed for this job but could not be found)/
// ponytail: a fixed cap on names shown; no cron job lists more, a crafted row lists millions.
const MAX_SKILLS = 50
const LOADED_SKILLS = /^\[IMPORTANT: The user has invoked the "([^"\n]*)" skill, indicating [^\n]*\]$|^\[IMPORTANT: The user has invoked the "[^"\n]*" skill bundle, [^\n]*\]\n\n(?:Bundle: [^\n]*\n)?Skills loaded: ([^\n]*)$/gm

/**
 * TAL-2638: a cron run's prompt as the job's own text and the skills it loaded, parsed from the Agent's prompt shape; null
 * for any other row. A missing skill's notice names no loaded skill.
 */
function scheduledTaskPrompt(msg: unknown): { body: string; skills: string[] } | null {
  if (!isDict(msg) || msg.role !== 'user') return null
  const text = messageText(msg.content).trimStart()
  let hint = 0
  let scaffold = ''
  if (!text.startsWith(CRON_HINT)) {
    const at = SKILL_SCAFFOLD.test(text) ? text.indexOf(SKILL_INSTRUCTION) : -1
    if (at < 0) return null
    scaffold = text.slice(0, at)
    hint = at + SKILL_INSTRUCTION.length - CRON_HINT.length
  }
  const end = text.indexOf(']\n\n', hint)
  if (end < 0) return null
  const body = text.slice(end + 3).replace(CRON_RUN_TIME, '').trim()
  // A stored row is untrusted: an imported prompt can list millions of names, so collection stops at the cap.
  const skills: string[] = []
  for (const [, skill, bundle] of scaffold.matchAll(LOADED_SKILLS)) {
    for (const name of skill === undefined ? bundle!.split(',', MAX_SKILLS) : [skill]) {
      if (name.trim()) skills.push(name.trim())
      if (skills.length === MAX_SKILLS) return { body, skills }
    }
  }
  return { body, skills }
}

/** `row` marked as an ask the safety filter refused, with `notice`, as the Agent's retention marks its own copy. */
export function asRefusedAsk(row: Message, notice: string): void {
  row.display_kind = 'content_refused'
  row.display_metadata = { ...(isDict(row.display_metadata) ? row.display_metadata : {}), content_refused: { notice } }
}

/**
 * TAL-305: the one rule for the marker rows the Agent writes around context compaction. A flagged row, or a user or
 * assistant row starting `[context compaction`, is a compaction summary; a user row starting with the preserved-task-list
 * line is that list. Both ignore case and leading whitespace; prose that merely mentions compaction is no marker.
 */
export function markerKind(msg: unknown): MarkerKind | null {
  if (!isDict(msg)) return null
  if (msg._context_compression_marker || msg._compression_marker || msg._compaction_marker) return 'context_compaction'
  const role = str(msg.role)
  const text = messageText(msg.content).trimStart()
  if (role === 'user' && hasPrefix(text, PRESERVED_TASK_LIST_PREFIX)) return 'preserved_task_list'
  if ((role === 'user' || role === 'assistant') && hasPrefix(text, '[context compaction')) return 'context_compaction'
  return null
}

export function isContextCompressionMarker(msg: unknown): boolean {
  return markerKind(msg) === 'context_compaction'
}

/**
 * TAL-1566: one compaction's transcript row: the summary, display-only in its own `marker` role, so no rule treats it as a
 * turn or an Agent marker, and the model never receives it.
 */
export function compactionRow(summary: string, timestamp: unknown, id: string): Message {
  return { role: 'marker', content: summary, message_id: `compaction:${id}`, timestamp, _marker_kind: 'context_compaction' }
}

export function isCompactionRow(msg: unknown): boolean {
  return isDict(msg) && msg.role === 'marker'
}

/** The Agent's compaction marker as a compaction row, keeping its identity. */
function compactionRowFromMarker(m: Message): Message {
  return { ...compactionRow(messageText(m.content).trim(), m.timestamp, ''), message_id: m.message_id }
}


// The Agent's failed-turn boundary copy (`agent/turn_failure_copy.py`): an older row carries it without its kind.
const FAILED_TURN_NOTICES = new Set([
  'Your request was not processed. Send it again if you still want me to carry it out.',
  'This turn did not complete. Some actions may already have run; verify their effects before resending.',
])

/**
 * TAL-2620: the closing row the Agent writes when a stop lands after a tool result (`agent/message_sanitization.py`):
 * every line is one of its interrupt notices (`agent/conversation_loop.py`, `turn_api_error.py`, `turn_empty_response.py`,
 * `turn_response_check.py`, `turn_recovery_autorecover.py`), including a compaction copy with the bare placeholder
 * prepended. A partial reply the Agent also marks `display_metadata.interrupted` carries model text, so it is not one.
 */
const INTERRUPT_NOTICE = /^Operation interrupted(?:\.|(?:: (?:waiting for model response|handling API error|retrying API call after error|retrying empty response from model|waiting for the provider to recover)| during retry) \(.*\)\.)$/
const isInterruptNotice = (msg: Record<string, unknown>): boolean => {
  if (msg.role !== 'assistant' || typeof msg.content !== 'string' || (Array.isArray(msg.tool_calls) && msg.tool_calls.length)) return false
  const lines = msg.content.split('\n').map((line) => line.trim()).filter(Boolean)
  return lines.length > 0 && lines.every((line) => INTERRUPT_NOTICE.test(line))
}

/**
 * TAL-815: rows the Agent writes outside the conversation, by its `display_kind` and its own read-side rules.
 * `failed_turn`: the assistant boundary closing a turn that failed, never the model's reply. `hidden`: a row the Agent
 * never renders, such as the empty interrupt placeholder or an untyped `[System:` scaffold notice in a user row, or the
 * late language-server `[System note:` (TAL-1261, `agent/turn_stop_gates.py`), its interrupt notice (TAL-2620), or a
 * compaction continuation marker (TAL-2946).
 */
export function agentRowKind(msg: unknown): 'failed_turn' | 'hidden' | null {
  if (!isDict(msg)) return null
  if (msg.display_kind === 'hidden' || isInterruptNotice(msg)) return 'hidden'
  if (msg.role === 'assistant' && (msg.display_kind === 'failed_turn' || (!msg.display_kind && typeof msg.content === 'string' && FAILED_TURN_NOTICES.has(msg.content.trim())))) return 'failed_turn'
  if (msg.role === 'user' && CONTINUATION_MARKERS.includes(messageText(msg.content).trim())) return 'hidden'
  return msg.role === 'user' && !msg.display_kind && typeof msg.content === 'string' && /^\[System( note)?:/.test(msg.content.trimStart()) ? 'hidden' : null
}

export interface DeliveryNotice { kind: 'webhook' | 'cron'; name: string; body: string }

const DELIVERY_PREFIXES = [['webhook', '[Webhook delivery: '], ['cron', '[Cron delivery: ']] as const

/**
 * TAL-816: the user row the Agent's gateway mirrors into a chat's transcript after a webhook or cron delivery
 * (`gateway/mirror.py` callers): exactly `[Webhook delivery: <route>]` or `[Cron delivery: <job>]`, a newline, then the
 * delivered text. Only meaningful in a messaging session; anyone can type the same prefix elsewhere.
 */
export function deliveryNotice(msg: unknown): DeliveryNotice | null {
  if (!isDict(msg) || msg.role !== 'user' || typeof msg.content !== 'string') return null
  const newline = msg.content.indexOf('\n')
  const label = newline < 0 ? '' : msg.content.slice(0, newline)
  const match = DELIVERY_PREFIXES.find(([, prefix]) => label.startsWith(prefix))
  if (!match || !label.endsWith(']') || label.length <= match[1].length + 1) return null
  return { kind: match[0], name: label.slice(match[1].length, -1), body: msg.content.slice(newline + 1) }
}

/**
 * TAL-816: `session`'s rows for a copy that is no longer a messaging session (duplicate, branch), each mirrored delivery
 * marked with the Agent's own mirror metadata (`mirror_source`, which it drops at the SQLite boundary) so the copy still
 * shows it as a delivery. Returns copies; stored rows are untouched.
 */
export function withMirrorSources<T>(messages: T[], session: object): T[] {
  if (sourceKind(session as Record<string, unknown>) !== 'messaging') return messages
  return messages.map((m) => {
    const delivery = deliveryNotice(m)
    return delivery ? { ...(m as Record<string, unknown>), mirror_source: delivery.kind } as T : m
  })
}

/**
 * TAL-305: stamps `_marker_kind` on marker rows, and `_marker_body` (the list without its marker line) on a preserved
 * task list, so clients render a marker card instead of a message. TAL-2638: a cron run's prompt gets `scheduled_task`
 * with the job's own text in `_marker_body` and its loaded skills in `_marker_skills`. TAL-815: a failed turn's boundary gets
 * `_notice_kind`, unless the turn (`_turn_id`) already carries Web's own error row; that copy and every other row the
 * Agent hides leave as `display_kind: 'hidden'`. TAL-816: a mirrored delivery in a messaging `session`, or one a copy
 * marked with its `mirror_source`, gets `_delivery`. Returns copies; stored rows are untouched.
 */
export function withMarkerKinds<T>(messages: T[], session: object): T[] {
  const erroredTurns = new Set(messages.flatMap((m) => (isDict(m) && m._error ? [str(m._turn_id)] : [])))
  // TAL-1566: one compaction shows once; the Agent's own marker for a compaction Web's row already shows stays hidden.
  const shownCompactions = messages.flatMap((m) => (isCompactionRow(m) ? [oneLine(messageText((m as Message).content))] : [])).filter(Boolean)
  const messaging = sourceKind(session as Record<string, unknown>) === 'messaging'
  return messages.map((m) => {
    if (!isDict(m)) return m
    const delivery = deliveryNotice(m)
    if (delivery && (messaging || m.mirror_source === delivery.kind)) return { ...m, _delivery: delivery }
    const notice = refusedNotice(m)
    if (notice !== null) return { ...m, _marker_kind: 'content_refused', _refused_notice: notice }
    const task = scheduledTaskPrompt(m)
    if (task) return { ...m, _marker_kind: 'scheduled_task', _marker_body: task.body, _marker_skills: task.skills }
    const kind = markerKind(m)
    if (!kind) {
      const agentKind = agentRowKind(m)
      if (!agentKind) return m
      return agentKind === 'failed_turn' && !erroredTurns.has(str(m._turn_id)) ? { ...m, _notice_kind: agentKind } : { ...m, display_kind: 'hidden' }
    }
    if (kind === 'context_compaction') {
      const text = oneLine(messageText(m.content))
      return shownCompactions.some((summary) => text.includes(summary)) ? { ...m, display_kind: 'hidden' } : { ...m, _marker_kind: kind }
    }
    const body = messageText(m.content).trim().slice(PRESERVED_TASK_LIST_PREFIX.length).trim()
    return { ...m, _marker_kind: kind, _marker_body: body }
  })
}

const normalizeUserText = (text: string): string => userPromptText(text).split(/\s+/).join(' ').trim()

export function looksLikeCurrentUserTurn(msg: unknown, msgText: string): boolean {
  // A persisted steer is display-only: it is never the prompt that opened a turn.
  if (!isDict(msg) || str(msg.role) !== 'user' || isDict(msg._steer)) return false
  const candidate = normalizeUserText(messageText(normalizeUserDisplay(msg).content))
  const target = normalizeUserText(msgText)
  // An attachment-only prompt (TAL-276) has no text: the Agent's row for it carries none either.
  if (!target) return !candidate
  if (!candidate) return false
  return candidate === target || candidate.startsWith(`${target}\n`) || candidate.endsWith(target)
}

export function findCurrentUserTurn(messages: unknown[], msgText: string): number | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (looksLikeCurrentUserTurn(messages[i], msgText)) return i
  return null
}

/** `attachments`: the turn's files, which let an attachment-only prompt (no text) open its own user row (TAL-276). */
export interface MergeOptions {
  turnId: string; source?: string; activeTurnToken?: string | null; now?: number; attachments?: unknown[]
  /** TAL-3598: the turn's rows hold no prompt row, so a user row that opens them is one of its own. */
  promptless?: boolean
  /** TAL-3598: given when the Agent compacted during the turn: the source of the rows it summarized. */
  compacted?: CompactedRun
}

/** TAL-3598: a compacted turn's journal, and how many calls it had started when its last announced compaction finished. */
export interface CompactedRun { events: JournalEvent[]; calls: number }

/** Python `_assistant_message_has_final_visible_text`: a non-error assistant row carrying visible answer text. */
function assistantHasFinalVisibleText(msg: Message): boolean {
  // The Agent's failed-turn boundary is no answer (TAL-815).
  if (msg.role !== 'assistant' || msg._error || agentRowKind(msg)) return false
  return messageText(msg.content).trim().length > 0
}

/**
 * TAL-3597: where a turn's own rows start in the transcript the Agent returned: at the turn's prompt when the Agent proved
 * its `index`, else past the `sent` history rows. Row text never decides: an identical prompt or reply is a row of its own.
 * TAL-3598: a compaction that summarized the prompt leaves no index, and the Agent names its first remaining row of the
 * turn instead (`output`). Without either, a transcript that no longer starts with that history (compacted, or shorter
 * than it) shows only assistant and tool rows as the turn's; anything else in it could be an earlier row, so none is
 * taken as new.
 */
export function turnRowsStart(rows: Message[], turn: { index?: number | undefined; output?: number | undefined; sent: number; compressed: boolean }): number {
  const proved = turn.index ?? turn.output
  if (proved !== undefined) return proved
  if (!turn.compressed && rows.length >= turn.sent) return turn.sent
  return rows.every((m) => m.role === 'assistant' || m.role === 'tool' || isContextCompressionMarker(m)) ? 0 : rows.length
}

/** Python `_assistant_reply_added_after_current_turn`: only the just-finished turn's rows count, never replayed history. */
export const assistantReplyAdded = (turnRows: Message[]): boolean => turnRows.some(assistantHasFinalVisibleText)

/** Python `_session_lacks_final_assistant_answer`: the transcript ends on tool activity instead of an answer. */
export function sessionLacksFinalAssistantAnswer(messages: Message[]): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!msg) continue
    if (msg._error) return false
    if (isContextCompressionMarker(msg) || isDict(msg._steer)) continue
    if (msg.role === 'tool') return true
    if (msg.role === 'assistant') {
      if (assistantHasFinalVisibleText(msg)) return false
      continue
    }
    if (msg.role === 'user') return true
  }
  return true
}

/**
 * A completed result's final row wins; recover an omitted answer only from this turn's own output, the rows from
 * `turnStart` on. Returns the rows with the index its own then start at.
 */
export function withFinalAssistantAnswer(messages: Message[], finalResponse: string, opts: { turnStart: number; previousContext: Message[]; prompt: Message; streamedText: string; toolLimitReached: boolean }): { rows: Message[]; turnStart: number } {
  const { turnStart } = opts
  const ownRows = messages.slice(turnStart)
  const last = ownRows.findLast((m) => !isContextCompressionMarker(m) && !isDict(m._steer) && !agentRowKind(m))
  if (last && assistantHasFinalVisibleText(last) && finalAnswerOf(last).trim()) return { rows: messages, turnStart }
  const content = splitDisplayText(finalResponse)[0].trim() ? finalResponse : opts.streamedText
  if (!splitDisplayText(content)[0].trim()) return { rows: messages, turnStart }
  const answer: Message = { role: 'assistant', content, ...(opts.toolLimitReached ? { _max_iteration_summary_fallback: true } : {}) }
  // An empty or history-only result still needs its prompt in the next model request.
  return ownRows.length ? { rows: [...messages, answer], turnStart } : { rows: [...opts.previousContext, opts.prompt, answer], turnStart: opts.previousContext.length }
}

/**
 * TAL-537: the user row the Agent appends to ask for that summary is its own prompt, neither shown nor sent back. It is
 * the exhausted turn's last user row; any other row with the same text (one the user typed) stays. TAL-739: a Stop's
 * checkpoint has no `tool_limit_reached`, so `after` (the index of the turn's prompt) places the row instead: only one
 * after the prompt can be the request.
 */
export function withoutMaxIterationSummaryRequest(messages: Message[], request: string, msgText: string, after?: number): Message[] {
  const at = messages.findLastIndex((m) => m.role === 'user')
  const row = messages[at]
  if (!request || row?.content !== request || agentSteerText(row) !== null) return messages
  if (after === undefined ? looksLikeCurrentUserTurn(row, msgText) : at <= after) return messages
  return messages.filter((_, i) => i !== at)
}

/**
 * Python `_merge_display_messages_after_agent_result`: the transcript with a settled turn's own rows (`turnRows`, the
 * Agent's from `turnRowsStart` on) appended. TAL-3597: rows match by `message_id` alone. The prompt is the first of
 * `turnRows`; it folds into the row an eager save checkpointed for the turn. Any other row is new unless the transcript
 * already holds its id. TAL-3598: after a compaction the turn's work before it comes first, from its journal.
 */
export function mergeDisplayMessagesAfterAgentResult(previousDisplay: Message[], turnRows: Message[], msgText: string, opts: MergeOptions): Message[] {
  // TAL-1566: compactions keep their rows where they are; the Agent's own markers among them become compaction rows.
  const merged = previousDisplay.map((m) => (isContextCompressionMarker(m) ? compactionRowFromMarker(m) : m))
  const held = new Set(merged.map((m) => str(m.message_id)).filter(Boolean))
  const rows = turnRows.filter((m) => !isContextCompressionMarker(m))
  const promptId = promptMessageId(opts.turnId)
  const checkpoint = merged.find((m) => m.message_id === promptId)
  const agentPrompt = !opts.promptless && rows[0]?.role === 'user' && !isDict(rows[0]._steer) && agentSteerText(rows[0]) === null ? rows.shift() : undefined
  const { kept, rest } = opts.compacted ? compactedTurnRows(opts.compacted, rows, opts.turnId) : { kept: [], rest: rows }
  const source = opts.source && opts.source !== 'webui' ? { _source: opts.source } : {}
  if (checkpoint) {
    if (agentPrompt?.id !== undefined && checkpoint.id === undefined) checkpoint.id = agentPrompt.id
    // TAL-1878: the row shown records the veto of the Agent's own.
    if (agentPrompt && withheldPromptText(agentPrompt) !== null && withheldPromptText(checkpoint) === null) checkpoint.display_metadata = structuredClone(agentPrompt.display_metadata)
  } else if (agentPrompt) {
    merged.push({ ...structuredClone(agentPrompt), content: msgText, message_id: promptId, ...source, _turn_id: opts.turnId })
  } else if ((rows.length || kept.length) && (msgText.trim() || opts.attachments?.length)) {
    merged.push({
      role: 'user', content: msgText, timestamp: opts.now ?? Date.now() / 1000, message_id: promptId, ...(msgText.trim() ? {} : { attachments: [...opts.attachments!] }),
      ...(opts.activeTurnToken ? { _active_turn_token: opts.activeTurnToken } : {}), ...source, _turn_id: opts.turnId,
    })
  }
  merged.push(...kept)
  for (const row of rest) if (!held.has(rowId(row))) merged.push({ ...structuredClone(row), _turn_id: opts.turnId })
  return merged
}

/**
 * TAL-3598: a compacted turn's rows. `kept` is its work before its last compaction, rebuilt from the run's journal, so the
 * transcript keeps every call it showed with the output it showed; `rest` is what the Agent added after it. The Agent may
 * still hold the newest of that work, often with its output cut: those rows leave `rest`, and `kept` takes their ids so no
 * later state.db read adds them back. A call the Agent no longer holds was summarized, announced or not. Prose no call
 * followed is not kept: it is the Agent's newest reply, which it still holds, or an attempt it discarded.
 */
function compactedTurnRows(run: CompactedRun, agentRows: Message[], turnId: string): { kept: Message[]; rest: Message[] } {
  const held = new Set(agentRows.flatMap(rowCallIds))
  const calls = run.events.filter((e) => e.event === 'tool')
  const last = calls[Math.max(Math.min(run.calls, calls.length) - 1, calls.findLastIndex((e) => isDict(e.payload) && !held.has(str(e.payload.id))))]
  if (!last) return { kept: [], rest: agentRows }
  const at = run.events.indexOf(last)
  const kept = journalOutputRows(run.events.filter((e, i) => i <= at || e.event === 'tool_complete'), turnId).rows
  const own = new Set(kept.flatMap(rowCallIds))
  const end = agentRows.findLastIndex((m) => [...rowCallIds(m), ...rowAnsweredIds(m)].some((id) => own.has(id))) + 1
  const rest = agentRows.slice(end)
  const uids = agentRows.slice(0, end).flatMap((m) => stateDbUids(m))
  if (uids.length) kept.at(-1)!._absorbed_message_uids = uids
  // The reply shows that work in its own activity, so it is no reply of its own.
  if (rest.some((m) => m.role === 'assistant')) for (const row of kept) row._before_compaction = true
  return { kept, rest }
}

/** The id a row has, or takes from the Agent's own identity; '' for a row not named yet. */
const rowId = (m: Message): string => str(m.message_id) || (agentMessageId(m) ?? '')

export function toolResultSnippet(raw: unknown, limit = TOOL_RESULT_SNIPPET_MAX): string {
  let text: string
  if (isDict(raw) || Array.isArray(raw)) {
    try { text = JSON.stringify(raw) } catch { text = str(raw) }
  } else text = str(raw)
  return text.length <= limit ? text : `${text.slice(0, limit)}...`
}

export function truncateToolArgs(args: unknown, limit = 6): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isDict(args)) return out
  for (const [k, v] of Object.entries(args).slice(0, limit)) {
    const s = str(v)
    const cap = TOOL_ARG_CONTENT_KEYS.has(k.toLowerCase()) ? TOOL_ARG_CONTENT_CAP : 120
    out[k] = s.length > cap ? `${s.slice(0, cap)}...` : s
  }
  return out
}

/** An `error` that says something: non-blank text, `true`, or a non-empty object or list. */
function presentError(v: unknown): boolean {
  if (typeof v === 'string') return v.trim() !== ''
  if (Array.isArray(v)) return v.length > 0
  return isDict(v) ? Object.keys(v).length > 0 : v === true
}

/** A tool result's display sections (TAL-315); clients label and render the fields present, in this order. */
export type { ToolResultView } from '@maudecode/talaria-web-contracts'

const RESULT_TEXT_KEYS = ['result', 'results', 'preview', 'content', 'text', 'message', 'summary', 'data', 'items']
const RESULT_VIEW_MAX_DEPTH = 8

const tryJson = (text: string): unknown => { try { return JSON.parse(text) as unknown } catch { return undefined } }
const prettyJson = (value: unknown): string => { try { return JSON.stringify(value, null, 2) } catch { return str(value) } }
/** Line breaks and tabs a JSON-encoded result left escaped (`\n`, `\\n`), as the characters they stand for. */
const unescapeResultText = (text: string): string => text.replace(/\r\n/g, '\n').replace(/\\{1,2}r\\{1,2}n|\\{1,2}n/g, '\n').replace(/\\{1,2}t/g, '\t')

/** The JSON a result string holds: as written, else with its escaped quotes undone; nested JSON strings unwrap three levels. */
function resultJson(text: string): unknown {
  const trimmed = text.trim()
  let value = tryJson(trimmed)
  if (value === undefined && trimmed.includes('\\"')) value = tryJson(trimmed.replaceAll('\\"', '"'))
  for (let i = 0; i < 3 && typeof value === 'string'; i += 1) {
    const inner = tryJson(value.trim())
    if (inner === undefined) break
    value = inner
  }
  return value
}

/** A section's text: a string unescaped, a scalar as written, a structure as pretty JSON; `undefined` when blank. */
function sectionText(value: unknown): string | undefined {
  const text = typeof value === 'string' ? unescapeResultText(value) : typeof value === 'number' || typeof value === 'boolean' ? String(value) : value === null || value === undefined ? '' : prettyJson(value)
  return text.trim() || undefined
}

/** An exit code: an integer, or a string of one; anything else is dropped. */
function exitCodeOf(value: unknown): number | undefined {
  const n = typeof value === 'number' ? Math.trunc(value) : typeof value === 'string' && /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(n) ? n : undefined
}

/** A terminal result's sections, with the Agent's approval note; the exit code only when it is non-zero or nothing else would show. */
function terminalView(data: Record<string, unknown>): ToolResultView {
  const view: ToolResultView = {}
  const stdout = sectionText(data.output) ?? sectionText(data.stdout)
  const stderr = sectionText(data.stderr)
  const error = sectionText(data.error)
  if (stdout) view.stdout = stdout
  if (stderr) view.stderr = stderr
  if (error) view.error = error
  const approval = typeof data.approval === 'string' ? sectionText(data.approval) : undefined
  if (approval) view.approval_note = approval
  const exit = exitCodeOf(data.exit_code ?? data.exitCode)
  if (exit !== undefined && (exit !== 0 || !Object.keys(view).length)) view.exit_code = exit
  return view
}

/** Every item of a list is a text part (`text`, `content` or `message`): their texts, one per line. */
function textParts(items: unknown[]): string | undefined {
  const texts = items.map((item) => (isDict(item) ? sectionText(item.text) ?? sectionText(item.content) ?? sectionText(item.message) : undefined))
  return texts.length && texts.every(Boolean) ? texts.join('\n') : undefined
}

const isEmptyView = (view: ToolResultView): boolean => Object.keys(view).length === 0

/** Nesting below this renders as compact JSON on one line, so a hostile depth never grows the indentation without bound. */
const FIELD_MAX_DEPTH = 32

/** A value that fits on its key's line, else undefined: a non-empty object or list, or a string with a line break. */
function inlineField(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const text = unescapeResultText(value)
    return text.includes('\n') ? undefined : text
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return value.length ? undefined : '[]'
  return isDict(value) && Object.keys(value).length ? undefined : '{}'
}

/** A field value as lines: `key: value` for an object's entries, `- item` for a list's, nested ones indented two spaces. */
function fieldText(value: unknown, depth = 0): string {
  const inline = inlineField(value)
  const indent = '  '.repeat(depth)
  if (inline !== undefined) return indent + inline
  if (typeof value === 'string') return unescapeResultText(value).split('\n').map((line) => indent + line).join('\n')
  if (depth >= FIELD_MAX_DEPTH) return indent + toolResultSnippet(value, Infinity)
  const line = (label: string, item: unknown): string => {
    const text = inlineField(item)
    return text !== undefined ? `${indent}${label} ${text}` : `${indent}${label}\n${fieldText(item, depth + 1)}`
  }
  // A nested list item starts on its `- ` line, its later lines under its first: `- id: a` / `  title: T`.
  const item = (entry: unknown): string => {
    const text = inlineField(entry)
    return text !== undefined ? `${indent}- ${text}` : `${indent}- ${fieldText(entry, depth + 1).slice(indent.length + 2)}`
  }
  return Array.isArray(value) ? value.map(item).join('\n') : Object.entries(value as Record<string, unknown>).map(([key, entry]) => line(`${key}:`, entry)).join('\n')
}

/**
 * TAL-2318: an object's top-level keys as display rows, in order (the iOS formatter's `toolDisplayText`, moved to the
 * server), for a call's arguments and a JSON-object result.
 */
export function toolFields(value: Record<string, unknown>): ToolField[] {
  return Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => {
    const text = fieldText(item)
    return { key, value: text, multiline: text.includes('\n') }
  })
}

/** Each value cut at `limit` like a snippet, and the rows after `total` characters of keys and values dropped. */
export function cappedFields(fields: readonly ToolField[], limit: number, total = Infinity): ToolField[] {
  const out: ToolField[] = []
  let left = total
  for (const field of fields) {
    if (left <= 0) break
    const value = toolResultSnippet(field.value, Math.min(limit, left))
    out.push({ key: field.key, value, multiline: value.includes('\n') })
    left -= field.key.length + field.value.length
  }
  return out
}

const fieldChars = (fields: readonly ToolField[] | undefined): number => (fields ?? []).reduce((sum, field) => sum + field.key.length + field.value.length, 0)

/** An object result's view: its pretty JSON for copy and older clients, and its rows. */
const objectView = (value: Record<string, unknown>): ToolResultView => ({ text: prettyJson(value), fields: toolFields(value) })

function resultView(value: unknown, depth: number): ToolResultView {
  if (typeof value === 'string') {
    const parsed = depth < RESULT_VIEW_MAX_DEPTH ? resultJson(value) : undefined
    if (parsed !== undefined && typeof parsed !== 'string') {
      const view = resultView(parsed, depth + 1)
      if (!isEmptyView(view)) return view
    }
    // Top-level text that is not JSON shows exactly as written; strings inside JSON are unescaped.
    const text = depth === 0 && parsed === undefined ? value.trim() : sectionText(typeof parsed === 'string' ? parsed : value)
    return text ? { text } : {}
  }
  if (Array.isArray(value)) {
    const text = textParts(value) ?? sectionText(value)
    return text ? { text } : {}
  }
  if (!isDict(value)) {
    const text = sectionText(value)
    return text ? { text } : {}
  }
  if (depth >= RESULT_VIEW_MAX_DEPTH) return objectView(value)
  // A process result: its output streams, error and exit code.
  if (sectionText(value.output) ?? sectionText(value.stdout) ?? sectionText(value.stderr)) return terminalView(value)
  for (const key of RESULT_TEXT_KEYS) {
    const view = resultView(value[key], depth + 1)
    if (!isEmptyView(view)) return view
  }
  const terminal = terminalView(value)
  if (!isEmptyView(terminal)) return terminal
  return Object.keys(value).length ? objectView(value) : {}
}

/**
 * The server's one result view rule (TAL-315), ported from the iOS formatter so every client renders the same sections:
 * a JSON result (nested JSON strings unwrapped, escaped line breaks undone) with `output`/`stdout`/`stderr` maps to its
 * terminal sections; any other object shows the first readable `result`, `results`, `preview`, `content`, `text`,
 * `message`, `summary`, `data` or `items`, else its `error` and exit code, else pretty JSON. A list of text parts joins
 * by line; a scalar shows as text, and a result that is not JSON exactly as written. Each field is capped like the snippet
 * (`limit`; TAL-331's whole-result read passes `Infinity`).
 */
export function toolResultView(raw: unknown, limit = TOOL_RESULT_SNIPPET_MAX, name?: unknown, args?: unknown): ToolResultView {
  return cappedView(uncappedResultView(raw, name, args), limit)
}

const IMAGE_PART_TYPES = new Set(['image', 'image_url', 'input_image'])

/**
 * TAL-2325: a tool result without the image data a model was handed: a multimodal result (`_multimodal`) as the text the
 * Agent persists for it, its `text_summary`, else its text parts; a content list (the Agent's history keeps one) without
 * its image parts. TAL-2328: and every run of base64 too long to be text (a `browser_cdp` screenshot's `data`, a response
 * body) as `[binary data]`, in a text result or any string of a structured one. Any other result as it is.
 */
export function withoutImageData(raw: unknown): unknown {
  if (Array.isArray(raw)) return withoutBinary(raw.some((part) => isDict(part) && IMAGE_PART_TYPES.has(str(part.type))) ? raw.filter((part) => !(isDict(part) && IMAGE_PART_TYPES.has(str(part.type)))) : raw)
  const data = typeof raw === 'string' && raw.includes('"_multimodal"') ? resultJson(raw) : raw
  if (!isDict(data) || data._multimodal !== true) return withoutBinary(raw)
  return withoutBinaryText(str(data.text_summary).trim() || (Array.isArray(data.content) ? messageText(data.content) : ''))
}

/** TAL-2328: a run of base64 characters this long, mixing cases and digits, is image or file data, never text a person reads. */
const BINARY_RUN_RE = /[A-Za-z0-9+/]{256,}={0,2}/g
const isBinaryRun = (run: string): boolean => /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run)
/** TAL-2328: text without its `data:` URLs (TAL-2325) and with each other run of base64 data as `[binary data]`. */
export const withoutBinaryText = (text: string): string => (text.length < 256 ? text : text.replace(DATA_URL_RE, '').replace(BINARY_RUN_RE, (run) => (isBinaryRun(run) ? '[binary data]' : run)))
/** TAL-2328: a value with every string's base64 runs replaced, its shape kept; unchanged parts stay the same objects. */
function withoutBinary(value: unknown): unknown {
  if (typeof value === 'string') return withoutBinaryText(value)
  if (Array.isArray(value)) {
    const items = value.map(withoutBinary)
    return items.every((item, i) => item === value[i]) ? value : items
  }
  if (!isDict(value)) return value
  const entries = Object.entries(value).map(([key, item]) => [key, withoutBinary(item)] as const)
  return entries.every(([key, item]) => item === value[key]) ? value : Object.fromEntries(entries)
}

/**
 * TAL-2322: a `terminal`-presented Agent tool's object result shows its terminal sections when it has any; every other result the rule above.
 * TAL-2323: a `file_excerpt` or `matches` presented one adds that section (a `read_file` excerpt names the file its call's
 * `args` read) in place of the generic key/value rows; `text` stays for older clients.
 * TAL-2324: `links` and `pages` presented ones likewise add their `links` or `pages` section.
 * TAL-2325: `media` and `analysis` presented ones add the `media` a tool made (a failed one shows its `error` alone) or the
 * `analysis` it gave.
 * TAL-2326: `rows` and `clarify` presented ones add their `rows` (a failed one shows its `error` alone); a connection's
 * connect URLs leave its text too.
 */
function uncappedResultView(input: unknown, name?: unknown, args?: unknown): ToolResultView {
  const raw = withoutImageData(input)
  // Content parts read as their text; a list with no text (`[{ title }]`) is the result itself.
  const flat = Array.isArray(raw) ? messageText(raw) : raw
  const value = Array.isArray(raw) && !str(flat).trim() ? raw : flat
  const presentation = toolPresentation(name)
  if (presentation === 'terminal') {
    const data = typeof value === 'string' ? resultJson(value) : value
    const terminal = isDict(data) ? terminalView(data) : {}
    if (!isEmptyView(terminal)) return terminal
  }
  // TAL-2328: the code a `browser_exec` call ran, its output streams and the screenshot it saved; a failed call its error.
  if (presentation === 'code') {
    // A native-vision result's text part is its JSON line, then a note that the screenshot is attached.
    const data = typeof value === 'string' ? resultJson(value) ?? resultJson(value.split('\n', 1)[0]!) : value
    const terminal = isDict(data) ? terminalView(data) : {}
    const excerpt = codeExcerpt(args)
    const media = toolScreenshotMedia(value)
    if (!isEmptyView(terminal) || excerpt) return { ...(excerpt ? { file_excerpt: excerpt } : {}), ...terminal, ...(media.length ? { media } : {}) }
  }
  if (presentation === 'file_excerpt' || presentation === 'matches' || presentation === 'links' || presentation === 'pages' || presentation === 'media' || presentation === 'analysis' || presentation === 'rows' || presentation === 'clarify') {
    const parsed = typeof value === 'string' ? resultJson(value) : value
    // TAL-2328: a live completion's nested values arrive as the JSON text the sidecar forwards them as; rows read them whole.
    const data = (presentation === 'rows' || presentation === 'clarify') && isDict(parsed) ? withNestedJson(parsed) : parsed
    // TAL-2325: an analysis the Agent kept as text (a multimodal result's summary) is the analysis itself. TAL-2328: and a
    // `computer_use` capture kept as text its capture summary.
    const typed = isDict(data) ? typedResultView(presentation, data, args, name) : presentation === 'analysis' && typeof value === 'string' ? wrapped('analysis', resultAnalysisView({ analysis: value })) : presentation === 'rows' && typeof value === 'string' ? wrapped('rows', toolTextRows(name, value)) : undefined
    // TAL-2328: the screenshot a `computer_use` capture saved shows above its rows.
    const screenshot = typed?.rows ? toolScreenshotMedia(value) : []
    if (typed && screenshot.length) typed.media = screenshot
    // A section joins the generic text, never its key/value rows (but media, which shows above its call's details, keeps the
    // rows that name its prompt and model); a one-line outcome (a repeat read, not found) replaces it.
    if (typed?.file_excerpt || typed?.matches || typed?.links || typed?.pages || typed?.media || typed?.analysis !== undefined || typed?.rows) {
      const generic = resultView(typed.rows && isDict(data) && Array.isArray(data.targets) ? { ...data, targets: (data.targets as unknown[]).map((t): unknown => (isDict(t) ? Object.fromEntries(Object.entries(t).filter(([key]) => key !== 'connect_url')) : t)) } : value, 0)
      if (!typed.media || typed.rows) delete generic.fields
      return { ...generic, ...typed }
    }
    if (typed) return typed
  }
  return resultView(value, 0)
}

/** TAL-2323/TAL-2324: the typed section a presentation's parser reads from an object result; undefined for a shape it does not know. */
function typedResultView(presentation: 'file_excerpt' | 'matches' | 'links' | 'pages' | 'media' | 'analysis' | 'rows' | 'clarify', data: Record<string, unknown>, args: unknown, name: unknown): ToolResultView | undefined {
  if (presentation === 'file_excerpt') return readFileView(data, args)
  // TAL-2326: a failed call is its error on one line, as a media one is. TAL-2328: but one refused because the user took
  // control of the browser or computer is that, as a warning.
  if (presentation === 'rows' || presentation === 'clarify') return wrapped('rows', humanControlRows(name, data)) ?? (data.success === false || data.error ? wrapped('error', str(data.error).trim() || undefined) : wrapped('rows', toolRowsView(name, data, args)))
  if (presentation === 'analysis') return wrapped('analysis', resultAnalysisView(data))
  // A failed media call is its error on one line.
  if (presentation === 'media') return data.success === false || data.error ? wrapped('error', str(data.error).trim() || undefined) : wrapped('media', toolResultMedia(data))
  if (presentation === 'matches') return wrapped('matches', searchFilesView(data))
  if (presentation === 'links') return wrapped('links', resultLinksView(data))
  return wrapped('pages', resultPagesView(data))
}
/**
 * TAL-2328: a result whose top-level values the sidecar's `_raw_result` forwarded as JSON text (every non-empty nested object
 * or list) with each one parsed back; text that is not a whole JSON object or list (or that the sidecar cut) stays text.
 */
export function withNestedJson(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).map(([key, item]) => {
    if (typeof item !== 'string' || !/^\s*[[{]/.test(item)) return [key, item]
    const nested = tryJson(item)
    return [key, nested !== null && typeof nested === 'object' ? nested : item]
  }))
}

const wrapped = <K extends keyof ToolResultView>(key: K, section: ToolResultView[K] | undefined): ToolResultView | undefined => (section ? { [key]: section } : undefined)

/**
 * TAL-2324: a list's rows while characters of `limit` are left, each row's text cut to what is left. A URL is never cut (a
 * cut URL would open the wrong page): a row whose URL no longer fits ends the list. TAL-2326: a row without one (a tool row,
 * whose link is no string) counts only its text, and a row's `status` is never cut either: it is an enum, not text.
 */
function cappedRows<T extends object>(rows: readonly T[], limit: number): T[] {
  const out: T[] = []
  let left = limit
  for (const row of rows) {
    left -= ('url' in row && typeof row.url === 'string' ? row.url.length : 0) + 1
    if (left <= 0) break
    const cut = { ...row }
    for (const [key, field] of Object.entries(row)) {
      if (key === 'url' || key === 'status' || typeof field !== 'string') continue
      const text = field.length > left ? toolResultSnippet(field, Math.max(left, 0)) : field
      ;(cut as Record<string, unknown>)[key] = text
      left -= text.length + 1
    }
    out.push(cut)
  }
  return out
}
/** TAL-2324: each page's excerpt (the whole page on the whole-result read, `limit` Infinity), then the rows that fit. */
const cappedPages = (pages: readonly ResultPage[], limit: number): ResultPage[] => cappedRows(Number.isFinite(limit) ? pages.map((page) => ({ ...page, excerpt: pageExcerpt(page.excerpt) })) : pages, limit)
/** TAL-2324: whether a display cut a page's text to its excerpt, so the whole page is one request away. */
const pagesCut = (pages: readonly ResultPage[] | undefined): boolean => (pages ?? []).some((page) => pageExcerpt(page.excerpt) !== page.excerpt)
const rowChars = (row: Record<string, unknown>): number => Object.values(row).reduce<number>((sum, field) => sum + (typeof field === 'string' ? field.length + 1 : 0), 0)
/** TAL-2324: a links section's answer and the links that fit after it in `limit` characters. */
function cappedLinks(links: ResultLinks, limit: number): ResultLinks {
  const answer = links.answer === undefined ? undefined : toolResultSnippet(links.answer, limit)
  return { ...(answer !== undefined ? { answer } : {}), items: cappedRows(links.items, limit - (links.answer?.length ?? 0)) }
}
const linksChars = (links: ResultLinks | undefined): number => (links ? (links.answer?.length ?? 0) + links.items.reduce((sum, item) => sum + rowChars(item), 0) : 0)
const pagesChars = (pages: ResultPage[] | undefined): number => (pages ?? []).reduce((sum, page) => sum + rowChars(page), 0)
/** TAL-2326: a rows section's title, the rows that fit `limit` characters after it (a row's link is never cut) and its Markdown. */
function cappedToolRows(rows: ToolRows, limit: number): ToolRows {
  const title = rows.title === undefined ? undefined : toolResultSnippet(rows.title, limit)
  return { ...(title !== undefined ? { title } : {}), rows: cappedRows(rows.rows, limit - (title?.length ?? 0)), ...(rows.markdown !== undefined ? { markdown: toolResultSnippet(rows.markdown, limit) } : {}) }
}
const toolRowsChars = (rows: ToolRows | undefined): number => (rows ? Math.max((rows.title?.length ?? 0) + rows.rows.reduce((sum, row) => sum + rowChars(row), 0), rows.markdown?.length ?? 0) : 0)

/** TAL-2323: an excerpt's whole lines while their text fits `limit` characters, the last one cut to fit. */
function cappedExcerpt(excerpt: FileExcerpt, limit: number): FileExcerpt {
  const lines: FileExcerpt['lines'] = []
  let left = limit
  for (const line of excerpt.lines) {
    if (left <= 0) break
    lines.push(left < line.text.length ? { n: line.n, text: toolResultSnippet(line.text, left) } : line)
    left -= line.text.length + 1
  }
  return { ...excerpt, lines }
}

/** TAL-2323: the files and matches whose paths and text fit `limit` characters; a count or file search's paths count alike. */
function cappedMatches(matches: SearchMatches, limit: number): SearchMatches {
  const files: SearchMatches['files'] = []
  let left = limit
  for (const file of matches.files) {
    if (left <= 0) break
    left -= file.path.length + 1
    const kept: SearchMatches['files'][number]['matches'] = []
    for (const match of file.matches) {
      if (left <= 0) break
      kept.push(left < match.text.length ? { line: match.line, text: toolResultSnippet(match.text, left) } : match)
      left -= match.text.length + 1
    }
    files.push({ ...file, matches: kept })
  }
  return { ...matches, files }
}

const excerptChars = (excerpt: FileExcerpt | undefined): number => (excerpt?.lines ?? []).reduce((sum, line) => sum + line.text.length + 1, 0)
const matchesChars = (matches: SearchMatches | undefined): number => (matches?.files ?? []).reduce((sum, file) => file.matches.reduce((chars, match) => chars + match.text.length + 1, sum + file.path.length + 1), 0)

const cappedView = (view: ToolResultView, limit: number): ToolResultView => Object.fromEntries(Object.entries(view).map(([key, field]) => [key, typeof field === 'string' ? toolResultSnippet(field, limit) : key === 'fields' ? cappedFields(field as ToolField[], limit, limit) : key === 'file_excerpt' ? cappedExcerpt(field as FileExcerpt, limit) : key === 'matches' ? cappedMatches(field as SearchMatches, limit) : key === 'links' ? cappedLinks(field as ResultLinks, limit) : key === 'pages' ? cappedPages(field as ResultPage[], limit) : key === 'rows' ? cappedToolRows(field as ToolRows, limit) : field]))

/** A view the server already decided (a built scene row, or one stored with its scene): its known fields, capped. */
export function decidedResultView(value: Record<string, unknown>): ToolResultView {
  const view: ToolResultView = {}
  for (const key of ['text', 'stdout', 'stderr', 'error', 'approval_note'] as const) {
    const field = value[key]
    if (typeof field === 'string' && field) view[key] = toolResultSnippet(field)
  }
  const ref = OutboundDraftRefSchema.safeParse(value.outbound_draft).data
  if (ref) view.outbound_draft = ref
  const review = DecisionReviewRefSchema.safeParse(value.decision_review).data
  if (review) view.decision_review = review
  const proposal = ProposalRefSchema.safeParse(value.proposal).data
  if (proposal) view.proposal = proposal
  const block = ShowBlockRefSchema.safeParse(value.block).data
  if (block) view.block = block
  const terminal = TerminalRefSchema.safeParse(value.terminal).data
  if (terminal) view.terminal = terminal
  if (typeof value.exit_code === 'number' && Number.isSafeInteger(value.exit_code)) view.exit_code = value.exit_code
  const fields = ToolFieldSchema.array().safeParse(value.fields).data
  if (fields) view.fields = cappedFields(fields, TOOL_RESULT_SNIPPET_MAX, TOOL_RESULT_SNIPPET_MAX)
  const excerpt = FileExcerptSchema.safeParse(value.file_excerpt).data
  if (excerpt) view.file_excerpt = cappedExcerpt(excerpt, TOOL_RESULT_SNIPPET_MAX)
  const matches = SearchMatchesSchema.safeParse(value.matches).data
  if (matches) view.matches = cappedMatches(matches, TOOL_RESULT_SNIPPET_MAX)
  const links = ResultLinksSchema.safeParse(value.links).data
  if (links) view.links = cappedLinks(links, TOOL_RESULT_SNIPPET_MAX)
  const pages = ResultPageSchema.array().safeParse(value.pages).data
  if (pages) view.pages = cappedPages(pages, TOOL_RESULT_SNIPPET_MAX)
  const media = DisplayMediaSchema.array().safeParse(value.media).data
  if (media) view.media = media
  if (typeof value.analysis === 'string') view.analysis = toolResultSnippet(value.analysis)
  const rows = ToolRowsSchema.safeParse(value.rows).data
  if (rows) view.rows = cappedToolRows(rows, TOOL_RESULT_SNIPPET_MAX)
  const outcome = ToolOutcomeSchema.safeParse(value.outcome).data
  if (outcome) {
    const { value: text, ...rest } = outcome
    const value = outcomeValue(text)
    view.outcome = { ...rest, ...(value ? { value } : {}) }
  }
  return view
}

// Agent v0.22.3 `agent/tool_result_classification.py` `shape_failure_error`: a failed status, or a non-empty `results`
// batch of objects that all carry an error (`delegate_task` with every child interrupted).
const FAILED_STATUSES = new Set(['failed', 'error'])
const failedByShape = (data: Record<string, unknown>): boolean => FAILED_STATUSES.has(str(data.status).toLowerCase())
  || (Array.isArray(data.results) && data.results.length > 0 && data.results.every((item) => isDict(item) && presentError(item.error)))

/** One parse of a tool result and the outcome rule below; `failed` ignores the `skill_manage` neutral case, `is_error` does not. */
function classifyTool(raw: unknown, toolName: unknown, flagged: boolean): { value: unknown; data: unknown; failed: boolean; is_error: boolean } {
  const value = Array.isArray(raw) ? messageText(raw) : raw
  let data: unknown = value
  if (typeof value === 'string') { try { data = JSON.parse(value) } catch { data = null } }
  const exit = isDict(data) ? data.exit_code ?? data.exitCode : undefined
  const failed = flagged || isDict(data) && (presentError(data.error) || (typeof exit === 'number' && exit !== 0) || data.success === false || failedByShape(data))
  // Only the error text: a refused patch also returns a preview of the skill, whose prose may mention the marker.
  const error = isDict(data) ? data.error : value
  const neutral = toolName === 'skill_manage' && !(typeof error === 'string' ? error : JSON.stringify(error ?? '')).includes('ROLLBACK FAILED')
  return { value, data, failed, is_error: failed && !neutral }
}

/** TAL-1718: `toolOutcome(...).is_error` without building the display view, for callers that keep only the outcome. */
const toolIsError = (raw: unknown, toolName?: unknown, flagged = false): boolean => classifyTool(raw, toolName, flagged).is_error

/**
 * The server's one tool outcome rule (TAL-313), for a live `raw_result` and a persisted tool-role content alike: a result
 * is an error when it parses to an object with a non-empty `error`, a non-zero numeric `exit_code` / `exitCode`,
 * `success: false`, a failed shape (TAL-1261), or `flagged` by its provider. A `skill_manage` refusal is the Agent's own
 * retry loop and never an error unless its `error` reports `ROLLBACK FAILED` (Agent `agent/display.py`
 * `is_neutral_failure`). `result_text` is the result's display snippet; `result_view` its display sections (TAL-315);
 * `capped` whether any section was cut short (TAL-331). TAL-2335: `result_view.outcome` reads `outcomeArgs`, the call's whole
 * arguments where `args` is a live display snapshot.
 */
export function toolOutcome(input: unknown, toolName?: unknown, flagged = false, args?: unknown, outcomeArgs: unknown = args): { is_error: boolean; result_text: string; result_view: ToolResultView; capped: boolean } {
  const raw = withoutImageData(input)
  const { value, data, failed, is_error } = classifyTool(raw, toolName, flagged)
  const ref = !failed ? outboundDraftRef(toolName, raw) : undefined
  // TAL-1963: a review the agent made or revised links its transcript card.
  const review = !failed ? decisionReviewRef(toolName, data) : undefined
  // TAL-1967: a proposal the agent made links its transcript card.
  const proposal = !failed ? proposalRef(toolName, data) : undefined
  // TAL-1968: a block the agent showed renders in the transcript.
  const block = !failed ? showBlockRef(toolName, data) : undefined
  // TAL-1974: a terminal the agent opened links the session's terminal pane.
  const terminal = !failed ? terminalRef(toolName, data) : undefined
  // The whole view once: capped for display, and whether any section was cut (TAL-331's whole-result offer).
  const full = uncappedResultView(raw, toolName, args)
  const capped = Object.values(full).some((field) => typeof field === 'string' && field.length > TOOL_RESULT_SNIPPET_MAX) || [fieldChars(full.fields), excerptChars(full.file_excerpt), matchesChars(full.matches), linksChars(full.links), pagesChars(full.pages), toolRowsChars(full.rows)].some((chars) => chars > TOOL_RESULT_SNIPPET_MAX) || pagesCut(full.pages)
  // TAL-2335: what the call did, which its collapsed row shows, from `outcomeArgs` (a live call's whole `raw_args`); nested JSON a
  // live completion forwards as text read whole.
  const outcome = toolCallOutcome(toolName, isDict(outcomeArgs) ? withNestedJson(outcomeArgs) : outcomeArgs, isDict(data) ? withNestedJson(data) : data, full, failed, is_error)
  return { is_error, capped, result_text: toolResultSnippet(value), result_view: { ...cappedView(full, TOOL_RESULT_SNIPPET_MAX), ...(ref ? { outbound_draft: ref } : {}), ...(review ? { decision_review: review } : {}), ...(proposal ? { proposal } : {}), ...(block ? { block } : {}), ...(terminal ? { terminal } : {}), ...(outcome ? { outcome } : {}) } }
}

const finiteOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
/** TAL-1169: a recorded `approval_answered_by`, or nothing when it is absent or malformed. */
export const approvalAnsweredBy = (v: unknown): { approval_answered_by: ApprovalAnsweredBy } | Record<string, never> => {
  const answered = ApprovalAnsweredBySchema.safeParse(v).data
  return answered ? { approval_answered_by: answered } : {}
}

function nearestAssistantIdx(messages: unknown[], msgIdx: number): number {
  for (let i = msgIdx; i >= 0; i -= 1) if (isDict(messages[i]) && (messages[i] as Record<string, unknown>).role === 'assistant') return i
  return -1
}

/**
 * Python `_extract_tool_calls_from_messages`, plus each call's outcome (TAL-313): `is_error` by `toolOutcome` of its
 * result, and the `duration` the live stream recorded for its id (this turn's `liveToolCalls`, else an earlier turn's
 * entry in `recorded`, the session's previous list), `null` when none did; from the same record, the agent that
 * answered its approval (TAL-1169). TAL-1718: a row before `settledBefore` (an earlier turn's) keeps its recorded
 * `is_error` while that record still matches its call and snippet, so a settlement classifies only its own turn's rows.
 */
export function extractToolCallsFromMessages(messages: unknown[], liveToolCalls: Record<string, unknown>[] = [], recorded: unknown[] = [], settledBefore = 0): Record<string, unknown>[] {
  // An id may repeat across responses: an earlier turn's duration belongs to the row that made the call, and this turn's
  // live durations, in order, to the latest calls with each id.
  const earlier = new Map<string, Record<string, unknown>>()
  for (const tc of recorded) if (isDict(tc) && str(tc.tid)) earlier.set(`${String(tc.assistant_msg_idx)}\0${str(tc.tid)}`, tc)
  const liveRecords = new Map<string, Record<string, unknown>[]>()
  for (const tc of liveToolCalls) if (isDict(tc) && str(tc.tid)) liveRecords.set(str(tc.tid), [...(liveRecords.get(str(tc.tid)) ?? []), tc])
  const call = (msgIdx: number, name: string, tid: string, asstIdx: number, args: Record<string, string>, raw: unknown, flagged = false): Record<string, unknown> => {
    // TAL-2328: without image or binary data, which never reaches a client.
    const snippet = toolResultSnippet(withoutImageData(raw))
    const prior = msgIdx < settledBefore ? earlier.get(`${String(asstIdx)}\0${tid}`) : undefined
    const kept = prior?.name === name && prior.snippet === snippet && typeof prior.is_error === 'boolean' ? prior.is_error : undefined
    return { name, snippet, tid, assistant_msg_idx: asstIdx, args, is_error: kept ?? toolIsError(raw, name, flagged) }
  }
  const toolCalls: Record<string, unknown>[] = []
  const pendingNames = new Map<string, string>()
  const pendingArgs = new Map<string, unknown>()
  const pendingAsst = new Map<string, number>()
  const toolSeq: { msgIdx: number; raw: unknown; resolved: boolean }[] = []
  messages.forEach((m, msgIdx) => {
    if (!isDict(m)) return
    if (m.role === 'assistant') {
      if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (isDict(part) && part.type === 'tool_use' && str(part.id)) {
            pendingNames.set(str(part.id), str(part.name))
            pendingArgs.set(str(part.id), part.input ?? {})
            pendingAsst.set(str(part.id), msgIdx)
          }
        }
      }
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        if (!isDict(tc)) continue
        const tid = str(tc.id) || str(tc.call_id)
        // Only the OpenAI `function` shape names a stored call here; a bridged one by the call it carries (TAL-2316).
        const fn = { function: isDict(tc.function) ? tc.function : {} }
        const name = toolName(fn)
        const parsed = toolArgs(fn)
        const args = isDict(parsed) || Array.isArray(parsed) ? parsed : {}
        if (tid && name) {
          pendingNames.set(tid, name)
          pendingArgs.set(tid, args)
          pendingAsst.set(tid, msgIdx)
        }
      }
    } else if (m.role === 'tool') {
      const tid = str(m.tool_call_id) || str(m.tool_use_id)
      const seq = { msgIdx, raw: m.content, resolved: false }
      if (tid) {
        const name = pendingNames.get(tid) ?? ''
        if (name && name !== 'tool') {
          toolCalls.push(call(msgIdx, name, tid, pendingAsst.get(tid) ?? -1, truncateToolArgs(pendingArgs.get(tid) ?? {}), m.content))
          seq.resolved = true
        }
      }
      toolSeq.push(seq)
    } else if (m.role === 'user' && Array.isArray(m.content)) {
      // Anthropic-style results: `tool_result` blocks in a user row, each naming its call.
      for (const part of m.content) {
        const tid = isDict(part) && part.type === 'tool_result' ? str(part.tool_use_id) : ''
        const name = pendingNames.get(tid) ?? ''
        if (!tid || !name || name === 'tool' || !isDict(part)) continue
        const raw = part.content ?? ''
        toolCalls.push(call(msgIdx, name, tid, pendingAsst.get(tid) ?? -1, truncateToolArgs(pendingArgs.get(tid) ?? {}), raw, part.is_error === true))
      }
    }
  })
  const live = liveToolCalls.filter((tc) => isDict(tc) && str(tc.name) && toolPresentation(tc.name) !== 'clarify')
  if (live.length) {
    toolSeq.forEach((seq, i) => {
      if (seq.resolved || i >= live.length) return
      const tc = live[i]!
      toolCalls.push(call(seq.msgIdx, str(tc.name) || 'tool', str(tc.tid), nearestAssistantIdx(messages, seq.msgIdx), truncateToolArgs(tc.args ?? {}, 4), seq.raw))
    })
  }
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const tc = toolCalls[i]!
    const tid = str(tc.tid)
    const source = liveRecords.get(tid)?.pop() ?? earlier.get(`${String(tc.assistant_msg_idx)}\0${tid}`)
    tc.duration = finiteOrNull(source?.duration)
    Object.assign(tc, approvalAnsweredBy(source?.approval_answered_by))
  }
  return toolCalls
}

/** What `withToolCallOutcomes` decided for a projected call from its reply, so a scene built from the same reply reuses it. */
export interface ProjectedOutcome { content: unknown; name: string; flagged: boolean; display_metadata: unknown; outcome: ReturnType<typeof toolOutcome>; edit_diff: ReturnType<typeof toolEditDiff> }
const projectedOutcomes = new WeakMap<object, ProjectedOutcome>()
/** TAL-1718: the outcome `withToolCallOutcomes` decided for this projected call, if it did. */
export const projectedOutcome = (call: unknown): ProjectedOutcome | undefined => (isDict(call) ? projectedOutcomes.get(call) : undefined)

/**
 * TAL-313: every assistant row's tool calls as they leave the server, over the full `_turn_id`-stamped transcript (before
 * any window, so every window agrees). Anthropic `tool_use` parts join `tool_calls` in the OpenAI shape (content stays),
 * a call only the session-level list recorded joins the row at its `assistant_msg_idx`, a failed or cancelled turn's
 * partial snapshot shows the live calls it kept, and every call carries `done`
 * (answered, or outside the running turn), `is_error` (`toolOutcome` of its result, else the recorded value), `duration`
 * (recorded live, else `null`), `result` (the result snippet, else `null`) and `result_view` (its display sections, TAL-315,
 * else `null`). Returns copies; stored rows are untouched.
 */
export function withToolCallOutcomes<T>(messages: T[], sessionToolCalls: unknown[], activeTurnId: string | null, baseIndex = 0): T[] {
  // Every identifier a stored call may carry (`ToolCallSchema`).
  const callId = (tc: unknown): string => (isDict(tc) ? toolCallId(tc) || str(tc.tool_call_id) : '')
  // Providers may reuse an id (`call_1` in every response), so a reply answers the latest earlier assistant row that
  // declared its id, and everything is keyed by that row's index and the id.
  const key = (row: number, id: string) => `${String(row)}\0${id}`
  const replies = new Map<string, { content: unknown; is_error: boolean; display_metadata?: unknown }>()
  const declared = new Map<string, number>()
  const answer = (id: string, reply: { content: unknown; is_error: boolean; display_metadata?: unknown }) => {
    const row = declared.get(id)
    if (id && row !== undefined) replies.set(key(row, id), reply)
  }
  messages.forEach((m, index) => {
    if (!isDict(m)) return
    if (m.role === 'tool') answer(str(m.tool_call_id) || str(m.tool_use_id), { content: m.content, is_error: false, display_metadata: m.display_metadata })
    else if (m.role === 'user' && Array.isArray(m.content)) {
      // Anthropic-style results: `tool_result` blocks in a user row, each naming its call.
      for (const part of m.content) if (isDict(part) && part.type === 'tool_result') answer(str(part.tool_use_id), { content: part.content ?? '', is_error: part.is_error === true })
    } else if (m.role === 'assistant') {
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) if (callId(tc)) declared.set(callId(tc), index)
      for (const part of Array.isArray(m.content) ? m.content : []) if (isDict(part) && part.type === 'tool_use' && str(part.id)) declared.set(str(part.id), index)
    }
  })
  // The session-level list's entries, by the assistant row that made each call.
  const recordedByRow = new Map<number, Record<string, unknown>[]>()
  for (const tc of sessionToolCalls) {
    const idx = isDict(tc) ? tc.assistant_msg_idx : undefined
    if (isDict(tc) && typeof idx === 'number') recordedByRow.set(idx, [...(recordedByRow.get(idx) ?? []), tc])
  }
  return messages.map((m, index) => {
    if (!isDict(m) || m.role !== 'assistant') return m
    const calls: unknown[] = Array.isArray(m.tool_calls) ? Array.from(m.tool_calls as unknown[]) : []
    const ids = new Set(calls.map(callId).filter(Boolean))
    for (const part of Array.isArray(m.content) ? m.content : []) {
      if (!isDict(part) || part.type !== 'tool_use' || !str(part.id) || ids.has(str(part.id))) continue
      ids.add(str(part.id))
      calls.push({ id: str(part.id), type: 'function', function: { name: str(part.name), arguments: JSON.stringify(part.input ?? {}) } })
    }
    // Calls known only from a record: the session-level list's, and the live calls a failed or cancelled turn's partial
    // snapshot kept (`_partial_tool_calls`).
    const records: Record<string, unknown>[] = []
    const rowRecords = recordedByRow.get(baseIndex + index) ?? []
    const recorded = new Map(rowRecords.filter((tc) => str(tc.tid)).map((tc) => [str(tc.tid), tc]))
    for (const tc of [...rowRecords, ...(Array.isArray(m._partial_tool_calls) ? m._partial_tool_calls as unknown[] : [])]) {
      if (!isDict(tc)) continue
      const tid = str(tc.tid)
      if (tid && ids.has(tid)) continue
      if (tid) ids.add(tid)
      records.push(tc)
    }
    if (!calls.length && !records.length) return m
    const running = Boolean(activeTurnId) && m._turn_id === activeTurnId
    const resolve = (base: Record<string, unknown>, id: string, name: unknown, rec: Record<string, unknown> | undefined, answered: boolean) => {
      const reply = id ? replies.get(key(index, id)) : undefined
      const args = toolArgs(base)
      const outcome = reply ? toolOutcome(reply.content, name, reply.is_error, args) : null
      // TAL-448: a file edit's change, from its full reply, else the one its live record decided.
      const editDiff = reply ? toolEditDiff(name, reply.content, reply.display_metadata) : decidedEditDiff(rec?.edit_diff)
      const out = {
        ...base,
        ...(editDiff ? { edit_diff: editDiff } : {}),
        done: Boolean(reply) || answered || !running, is_error: outcome ? outcome.is_error : rec?.is_error === true,
        ...approvalAnsweredBy(rec?.approval_answered_by),
        duration: finiteOrNull(rec?.duration), result: outcome ? outcome.result_text : typeof rec?.snippet === 'string' ? rec.snippet : null,
        // TAL-2340: the process a live call started, decided when it completed, until its stored result names it.
        ...(typeof rec?.process_id === 'string' ? { process_id: rec.process_id } : {}),
        result_view: outcome ? outcome.result_view : isDict(rec?.result_view) ? decidedResultView(rec.result_view) : typeof rec?.snippet === 'string' ? toolResultView(rec.snippet, undefined, name, args) : null,
      }
      if (reply && outcome) projectedOutcomes.set(out, { content: reply.content, name: str(name), flagged: reply.is_error, display_metadata: reply.display_metadata, outcome, edit_diff: editDiff })
      return out
    }
    const projected = [
      ...calls.map((call) => (isDict(call) ? resolve(call, callId(call), toolName(call), recorded.get(callId(call)), false) : call)),
      // A session-level entry was answered; a live call says whether it completed.
      ...records.map((tc) => resolve({
        ...(str(tc.tid) ? { id: str(tc.tid) } : {}), type: 'function', function: { name: str(tc.name), arguments: JSON.stringify(tc.args ?? {}) },
      }, str(tc.tid), tc.name, tc, typeof tc.done === 'boolean' ? tc.done : true)),
    ]
    return { ...m, tool_calls: projected }
  })
}

/** The prompt text naming every attached file by path after it (TAL-276), so an attachment-only turn still asks something. */
export function attachedFilesPrompt(text: string, attachments: readonly unknown[]): string {
  const named = attachments.map((att) => (isDict(att) ? str(att.path).trim() : '')).filter(Boolean).map(escapeWorkspacePrefixPath)
  return named.length ? `${text}\n\n[Attached files: ${named.join(', ')}]` : text
}

const TOOL_IMAGE_PART_TYPES = new Set(['image', 'image_url', 'input_image'])

/**
 * TAL-544, Python `_compact_image_parts_for_persistence`: a settled turn's tool-result images (browser and vision
 * screenshots) become `[screenshot]` text, so saves, loads and later turns stop carrying the base64. A result is a `tool`
 * row or an Anthropic-style `tool_result` block in a user row; the user's own attachments stay.
 */
export function withoutToolImages(messages: Message[]): Message[] {
  const isImage = (p: unknown): boolean => isDict(p) && TOOL_IMAGE_PART_TYPES.has(p.type as string)
  const hasImage = (parts: unknown): parts is unknown[] => Array.isArray(parts) && (parts as unknown[]).some(isImage)
  const compact = (parts: unknown[]): unknown[] => parts.map((p) => (isImage(p) ? { type: 'text', text: '[screenshot]' } : p))
  const isImageResult = (p: unknown): p is Record<string, unknown> => isDict(p) && p.type === 'tool_result' && hasImage(p.content)
  const out = messages.map((m) => {
    const content: unknown = m.content
    if (m.role === 'tool' && hasImage(content)) return { ...m, content: compact(content) }
    if (m.role === 'user' && Array.isArray(content) && (content as unknown[]).some(isImageResult)) {
      return { ...m, content: (content as unknown[]).map((p) => (isImageResult(p) ? { ...p, content: compact(p.content as unknown[]) } : p)) }
    }
    return m
  })
  // The same array when nothing changed, so a caller can tell whether its rows were rewritten.
  return out.some((m, i) => m !== messages[i]) ? out : messages
}

/** A settled model context without an assistant row held twice back to back (the same id, TAL-3597), and without tool-result images. */
export function dedupeContext(messages: Message[]): Message[] {
  return withoutToolImages(messages).filter((m, i, rows) => m.role !== 'assistant' || !i || !rowId(m) || rowId(m) !== rowId(rows[i - 1]!))
}

/** Python `_build_partial_message`. */
export function buildPartialMessage(contentText: string, reasoningText: string, toolCalls: unknown[], now = Date.now() / 1000): Message | null {
  let stripped = ''
  const partial = contentText.trim()
  if (partial) {
    stripped = partial.replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '').trim()
    stripped = stripped.replace(/<think(?:ing)?\b[^>]*>[\s\S]*/i, '').trim()
  }
  const hasReasoning = Boolean(reasoningText.trim())
  const hasTools = toolCalls.length > 0
  if (!stripped && !hasReasoning && !hasTools) return null
  const msg: Message = { role: 'assistant', content: stripped, _partial: true, timestamp: Math.trunc(now) }
  if (hasReasoning) msg.reasoning = reasoningText.trim()
  if (hasTools) msg._partial_tool_calls = toolCalls.map((call) => {
    if (!isDict(call)) return call
    const stored = { ...call }
    delete stored.progress
    return stored
  })
  return msg
}

/**
 * TAL-536: a dead run's journaled output as partial rows, in order: each row is a stretch of reasoning and prose with the
 * tool calls that followed it, the shape a Stop's snapshot keeps. A run that ended in `done` gets its answer as a settled
 * row: its last prose row, else the one the `done` frame's session carries (an answer that never streamed, like the
 * tool-limit summary). `answered` says the run finished with one. TAL-3599: a run whose worker still holds what it received
 * passes it as `live`, calls in the order they started: those records carry each result, also one that landed after a Stop
 * closed the journal. Whatever the journal never got ends the rows, like an open `[` its audio tag filter still held.
 * TAL-3603: each row is named by its place in the run, so a steer placed while it streamed finds it in the saved turn.
 */
export function journalOutputRows(events: JournalEvent[], turnId: string, live?: LiveRunOutput): JournalOutput {
  const output = journalOutput(turnId, live)
  for (const event of events) output.add(event)
  return output.finish()
}
interface LiveRunOutput { text: string; reasoning: string; calls: Record<string, unknown>[] }
interface JournalOutput { rows: Message[]; answered: boolean }
/** `last` names the newest of the run's calls and prose shown so far, else its prompt. */
export interface JournalOutputReader { add: (event: OutputEvent) => void; last: () => string; finish: () => JournalOutput }
type OutputEvent = Pick<JournalEvent, 'event' | 'payload' | 'created_at' | 'terminal'>
/** `journalOutputRows` fed one event at a time, so a reader of a long run holds its rows and never its whole journal. */
export function journalOutput(turnId: string, live: LiveRunOutput = { text: '', reasoning: '', calls: [] }): JournalOutputReader {
  const rows: Message[] = []
  const calls: Record<string, unknown>[] = []
  let text = ''
  const journaled = { text: 0, reasoning: 0 }
  let reasoning = ''
  let tools: Record<string, unknown>[] = []
  let at = 0
  let interim = false
  let done: OutputEvent | null = null
  const nextId = (): string => `${OUTPUT_PLACE}${turnId}:${String(rows.length)}`
  const last = (): string => {
    if (!tools.length && (text.trim() || reasoning.trim())) return nextId()
    const row = tools.length ? null : rows.at(-1)
    const call = (row ? row._partial_tool_calls as Record<string, unknown>[] | undefined : tools)?.at(-1)
    return call ? `${TOOL_PLACE}${str(call.tid)}` : row ? str(row.message_id) : promptMessageId(turnId)
  }
  const flush = (): void => {
    const row = buildPartialMessage(text, reasoning, tools, at)
    if (row) rows.push({ ...row, message_id: nextId(), ...(interim ? { _interim: true } : {}), _turn_id: turnId })
    text = ''
    interim = false
    reasoning = ''
    tools = []
  }
  const add: JournalOutputReader['add'] = (e) => {
    done = laterTerminalEvent(done, e)
    const p = isDict(e.payload) ? e.payload : {}
    // Prose that never streamed; a copy of streamed text or reasoning adds nothing.
    const said = e.event === 'interim_assistant' && p.already_streamed !== true && p.reasoning_echo !== true ? str(p.text).trim() : ''
    const streamed = e.event === 'token' || e.event === 'reasoning'
    // A steer sits right after the call or prose it followed, which ends its row. What streams after interim prose is not
    // part of it (TAL-3616).
    if ((interim && streamed) || e.event === 'steer_consumed' || (tools.length && (said || streamed))) flush()
    if (e.event === 'token') {
      // As received, audio tags included: a stored row keeps them, and the display drops them.
      const token = str(p.speech_text ?? p.text)
      text += token
      journaled.text += token.length
    } else if (said) { text = [text.trim(), said].filter(Boolean).join('\n\n'); interim = true }
    else if (e.event === 'reasoning') {
      reasoning += str(p.text)
      journaled.reasoning += str(p.text).length
    } else if (e.event === 'tool') {
      const own = live.calls[calls.length]
      const call = { ...(own ?? { name: p.name, args: p.args ?? {}, done: false }), tid: str(own?.tid) || str(p.id) }
      calls.push(call)
      tools.push(call)
    } else if (e.event === 'tool_complete') {
      // The record is shared with the row that holds it, so a completion after its row closed still lands.
      const call = calls[completedToolIndex(calls, str(p.id), p.name)]
      if (call && !live.calls.length) Object.assign(call, { done: true, snippet: p.preview, is_error: p.is_error === true, duration: p.duration ?? null, ...(isDict(p.result_view) ? { result_view: p.result_view } : {}), ...(isDict(p.edit_diff) ? { edit_diff: p.edit_diff } : {}) })
    } else return
    at = e.created_at || at
  }
  const finish = (): JournalOutput => {
    if (at) {
      const rest = { text: live.text.slice(journaled.text), reasoning: live.reasoning.slice(journaled.reasoning) }
      if ((rest.text || rest.reasoning) && (tools.length || interim)) flush()
      text += rest.text
      reasoning += rest.reasoning
      tools.push(...live.calls.slice(calls.length))
    }
    flush()
    if (done?.event !== 'done') return { rows, answered: false }
    // The last row answers only with visible prose and no calls after it (a reasoning-only segment is no answer).
    const last = rows[rows.length - 1]
    if (last && !last._partial_tool_calls && !last._interim && str(last.content)) {
      delete last._partial
      return { rows, answered: true }
    }
    const settled = isDict(done.payload) && isDict(done.payload.session) && Array.isArray(done.payload.session.messages) ? done.payload.session.messages : []
    const answer = settled.findLast((m): m is Message => isDict(m) && m.role === 'assistant' && m._turn_id === turnId)
    // Its visible prose, from string or structured content, as the scene's final answer reads it.
    const content = answer && !answer._error && !(Array.isArray(answer.tool_calls) && answer.tool_calls.length) ? splitDisplayText(messageText(answer.content))[0] : ''
    if (!content) return { rows, answered: false }
    rows.push({ role: 'assistant', message_id: nextId(), content, timestamp: Math.trunc(done.created_at), _turn_id: turnId })
    return { rows, answered: true }
  }
  return { add, last, finish }
}

/** A steer's `after_message_id` names a call by its `id`, or a stretch of prose by its place in the run. */
export const TOOL_PLACE = 'tool:'
const OUTPUT_PLACE = 'output:'

/**
 * TAL-3603: puts a consumed steer's row after the row its `after_message_id` names, and never ahead of a steer the turn took
 * earlier. The Agent settles prose that streamed under ids of its own: there it is the turn's next reply row past the last
 * call before it (`callId`).
 */
export function insertSteerRow(messages: Message[], row: Message, callId: string | null = null): void {
  const own = (m: Message): boolean => m._turn_id === row._turn_id
  const after = str(isDict(row._steer) ? row._steer.after_message_id : '')
  const call = after.startsWith(TOOL_PLACE) ? after.slice(TOOL_PLACE.length) : callId
  let at = messages.findIndex((m) => own(m) && m.message_id === after)
  if (at < 0) {
    if (call) {
      at = messages.findIndex((m) => own(m) && rowAnsweredIds(m).includes(call))
      if (at < 0) {
        at = messages.findIndex((m) => own(m) && m.role === 'assistant' && rowCallIds(m).includes(call))
        while (at >= 0 && messages[at + 1]?.role === 'tool' && own(messages[at + 1]!)) at += 1
      }
    }
    at = Math.max(at, messages.findIndex((m) => own(m) && m.role === 'user' && !m._steer), messages.findLastIndex((m) => own(m) && isDict(m._steer)))
    if (at < 0) at = messages.length
    else if (after.startsWith(OUTPUT_PLACE)) at = Math.max(at, messages.findIndex((m, i) => i > at && own(m) && m.role === 'assistant'))
  }
  messages.splice(at + 1, 0, row)
}

/** Inline thinking openers: `<think>`/`<thinking>` in any case and with attributes (as the Agent's own split), and the channel forms. */
const THINK_OPEN = /<think(?:ing)?(?:\s[^>]*)?>|<\|channel\|>thought|<\|turn\|>thinking/gi

function thinkClose(open: string): RegExp {
  if (open.toLowerCase().startsWith('<|channel|>')) return /<channel\|>/gi
  if (open.toLowerCase().startsWith('<|turn|>')) return /<turn\|>/gi
  return /<\/think(?:ing)?\s*>/gi
}

/**
 * Split assistant text into its visible prose and its inline thinking (`splitInlineThinking`), the prose without
 * ElevenLabs audio tags (TAL-2903): what every client shows of a reply.
 */
export function splitDisplayText(text: string): [string, string] {
  const [prose, thinking] = splitInlineThinking(text)
  const shown = stripAudioTags(prose)
  return [shown === prose ? prose : shown.replace(/^\s*\n/, '').trimEnd(), thinking]
}

/**
 * Split assistant text into its prose and its inline thinking: every `<think>`, `<thinking>`,
 * `<|channel|>thought` and `<|turn|>thinking` block anywhere in the text, an unterminated one running to the end.
 * A tag written inside Markdown code is prose. Tool-call XML leaves both halves; both come back trimmed. The stored
 * prose a settled turn keeps: audio tags stay for the voice.
 */
export function splitInlineThinking(text: string): [string, string] {
  const code = codeRanges(text)
  let content = ''
  const reasoning: string[] = []
  let cursor = 0
  while (cursor < text.length) {
    THINK_OPEN.lastIndex = cursor
    let open = THINK_OPEN.exec(text)
    while (open && inCode(code, open.index)) open = THINK_OPEN.exec(text)
    if (!open) { content += text.slice(cursor); break }
    content += text.slice(cursor, open.index)
    const body = open.index + open[0].length
    const closer = thinkClose(open[0])
    closer.lastIndex = body
    const close = closer.exec(text)
    reasoning.push(text.slice(body, close?.index))
    if (!close) break
    cursor = close.index + close[0].length
  }
  return [stripToolCallXml(content).replace(/^\s+/, '').trimEnd(), joinReasoning(reasoning)]
}

/**
 * Reasoning parts as one display string: tool-call XML removed, blank-line joined, each part once. A part that is
 * whole paragraphs of another (a settled row's `reasoning` that already took in its `reasoning_content`) is dropped.
 */
export function joinReasoning(parts: string[]): string {
  const clean = parts.map((part) => stripToolCallXml(part).trim()).filter(Boolean)
  const within = (outer: string, inner: string) => `\n\n${outer}\n\n`.includes(`\n\n${inner}\n\n`)
  return clean.filter((p, i) => !clean.some((q, j) => j !== i && (q === p ? j < i : within(q, p)))).join('\n\n')
}

/** A message's reasoning fields as one string: `reasoning_content`, `reasoning` (text or a list of text parts), `thinking`. */
export function reasoningFieldsText(m: Record<string, unknown>): string {
  const listed = Array.isArray(m.reasoning) ? m.reasoning.map((part) => (isDict(part) ? reasoningBlockText(part) : str(part))) : [str(m.reasoning)]
  return joinReasoning([str(m.reasoning_content), ...listed, str(m.thinking)])
}

/**
 * The one display shape of an assistant row: `content` without inline thinking or tool-call XML (typed `thinking` /
 * `reasoning` parts leave a list), and every piece of reasoning in one `reasoning` string. `reasoning_content` and
 * `thinking` are not sent. Idempotent; other rows pass through. A copy: stored rows and model history are untouched.
 */
export function normalizeAssistantDisplay<T>(message: T): T {
  if (!isDict(message) || message.role !== 'assistant') return message
  const m: Record<string, unknown> = { ...message }
  delete m.reasoning_content
  delete m.thinking
  delete m.reasoning
  // Settlement bookkeeping for the scene (TAL-1175); its text is already in `reasoning`.
  delete m._inline_thinking
  const parts = [reasoningFieldsText(message)]
  if (typeof m.content === 'string') {
    const [content, inline] = splitDisplayText(m.content)
    // Only text something was taken out of is rewritten: plain prose keeps its exact whitespace (an indented code block).
    if (content !== m.content.trim()) m.content = content
    parts.push(inline)
  } else if (Array.isArray(m.content)) {
    m.content = m.content.flatMap((part: unknown) => {
      if (!isDict(part)) return [part]
      if (isReasoningBlock(part)) { parts.push(reasoningBlockText(part)); return [] }
      if (typeof part.text !== 'string') return [part]
      const [text, inline] = splitDisplayText(part.text)
      parts.push(inline)
      return text === part.text.trim() ? [part] : text ? [{ ...part, text }] : []
    })
  }
  const reasoning = joinReasoning(parts)
  return (reasoning ? { ...m, reasoning } : m) as T
}

/**
 * Python `merge_session_messages_append_only`, bounded to its load-bearing rules: state.db rows never delete a local
 * row; rows the transcript holds are skipped; a truncation watermark hides rows the user cut (0 blocks every replay):
 * rows at or before it, and, for a truncation cut, rows after it until the sidecar advances past it (TAL-504). A
 * compression watermark only covers the compressed rows. The rest are appended in state.db order.
 * TAL-998: a cut's `truncationCutAt` (when it ran) bounds the deleted suffix: a row stamped after it was committed after
 * the cut and is appended even past the watermark before the sidecar advances.
 * TAL-493: a seen marker (`stateDbSeenId`: the highest state.db id a boundary or settled turn read) covers every row up to
 * it, and every newer row not already in the sidecar is appended, whatever its timestamp and the watermark.
 * TAL-3604: a session without one gets it from the rows its transcript holds; no row's timestamp covers it.
 * Direct and absorbed durable identities cover merged Agent prompts even when their text and timestamp changed.
 */
export function mergeSessionMessagesAppendOnly(sidecar: Message[], state: Message[], opts: { truncationWatermark?: unknown; compressedWatermark?: boolean; truncationCutAt?: number | null; stateDbSeenId?: number | null; stateDbGeneration?: string | null } = {}): Message[] {
  const watermark = Number(opts.truncationWatermark)
  const hasWatermark = opts.truncationWatermark !== null && opts.truncationWatermark !== undefined && Number.isFinite(watermark)
  if (!state.length) return sidecar
  const ts = (m: Message): number | null => { const n = Number(m.timestamp); return Number.isFinite(n) ? n : null }
  // TAL-1740: content keys serialise whole messages, so each row gets at most one, and a local row only when a state.db
  // row shares its role and timestamp (no other local row can match one).
  const keys = new Map<Message, string>()
  const key = (m: Message): string => { let k = keys.get(m); if (k === undefined) { k = stateDbMessageKey(m); keys.set(m, k) } return k }
  const stateBuckets = new Set(state.map(stateDbMessageBucket))
  const keyable = (m: Message): boolean => stateBuckets.has(stateDbMessageBucket(m))
  const seenId = opts.stateDbSeenId
  const generation = opts.stateDbGeneration ?? null
  const includeUids = state.some((m) => stateDbIdentityKeys(m).some((id) => id.startsWith('uid:')))
  const identities = (m: Message): string[] => stateDbIdentityKeys(m, includeUids, generation)
  if (typeof seenId === 'number' && Number.isFinite(seenId) && state.some((m) => stateDbRowId(m) !== null)) {
    const localKeys = new Map<string, number>()
    for (const m of sidecar) if (keyable(m) && !identities(m).length) { const k = key(m); localKeys.set(k, (localKeys.get(k) ?? 0) + 1) }
    return [...sidecar, ...appendStateDbIdentityRows(state, seenId, new Set(sidecar.flatMap(identities)), localKeys, generation, includeUids)]
  }
  // TAL-3604: without a marker, the rows the transcript holds place it: every state.db row up to the newest one it holds
  // is covered, and every later one is appended whatever its timestamp. A row is held by its own identity, by its archived
  // source's key (a compaction copy), or by the exact role/timestamp/content key of a local row that names no row of this
  // database: an older release saved it without an identity, or the database was replaced since.
  const cutAt = opts.truncationCutAt
  const afterCut = (m: Message): boolean => { const t = ts(m); return typeof cutAt === 'number' && Number.isFinite(cutAt) && opts.compressedWatermark !== true && t !== null && t > cutAt }
  const newest = sidecar.reduce<number | null>((max, m) => { const t = ts(m); return t !== null && (max === null || t > max) ? t : max }, null)
  // Until a new turn lands in the sidecar, every state.db row past the watermark is the deleted suffix.
  const advanced = opts.compressedWatermark === true || (newest !== null && newest > watermark)
  const admitted = (m: Message): boolean => {
    if (!hasWatermark || afterCut(m)) return true
    const t = ts(m)
    if (sidecar.length) return t === null || (t > watermark && advanced)
    return watermark !== 0 && t !== null && (opts.compressedWatermark === true ? t > watermark : t <= watermark)
  }
  // Only a state.db row's archived source key is ever looked up here, so without one no row is fingerprinted.
  const sourced = state.some((message) => typeof message._state_db_source_key === 'string')
  const stateGeneration = state.find((m) => typeof m._state_db_generation === 'string')?._state_db_generation ?? null
  const unidentified = (m: Message): boolean => !identities(m).length || ('_state_db_generation' in m ? m._state_db_generation ?? null : generation) !== stateGeneration
  // Where the transcript holds each identity, archived source and unidentified key; -1 for a row appended here.
  const ids = new Map<string, number>(), sources = new Map<string, number>(), localKeys = new Map<string, number[]>()
  const hold = (m: Message, at: number): void => {
    for (const id of identities(m)) ids.set(id, at)
    if (sourced) sources.set(stateDbKeyFingerprint(key(m)), at)
    if (typeof m._state_db_source_key === 'string') sources.set(m._state_db_source_key, at)
  }
  const localBuckets = new Set<string>()
  sidecar.forEach((m, at) => {
    hold(m, at)
    if (!keyable(m) || !unidentified(m)) return
    localBuckets.add(stateDbMessageBucket(m))
    const holders = localKeys.get(key(m))
    if (holders) holders.push(at)
    else localKeys.set(key(m), [at])
  })
  /** The index of the row that holds `m`; undefined when none does. A key holds one state.db row for each local row that has it. */
  const holder = (m: Message): number | undefined => {
    if (stateDbMessageRepresented(m, ids, includeUids, generation)) return Math.max(...identities(m).map((id) => ids.get(id) ?? -1))
    const source = typeof m._state_db_source_key === 'string' ? sources.get(m._state_db_source_key) : undefined
    return source ?? (localBuckets.has(stateDbMessageBucket(m)) ? localKeys.get(key(m))?.shift() : undefined)
  }
  let covered = -1, lastHeld = -1
  const open = state.map((m, index) => ({ m, at: stateDbRowId(m) ?? index })).filter(({ m, at }) => {
    const local = holder(m)
    if (local === undefined) return true
    covered = Math.max(covered, at)
    lastHeld = Math.max(lastHeld, local)
    return false
  })
  // An older release stamped its own turn's rows itself: past the last held row, one committed by the newest local row's
  // time matches its copy by its text. The first and last matches bound the turn, whose other rows it did not copy.
  let from = Infinity, to = -1
  if (open.some(({ at }) => at > covered)) {
    const left = new Map<string, number>()
    for (const m of sidecar.slice(lastHeld + 1)) if (unidentified(m)) { const text = settledIdentity(m); left.set(text, (left.get(text) ?? 0) + 1) }
    if (left.size) for (const { m, at } of open) {
      const t = ts(m)
      if (at <= covered || (t !== null && newest !== null && t > newest)) continue
      const text = settledIdentity(m), count = left.get(text) ?? 0
      if (count) { left.set(text, count - 1); from = Math.min(from, at); to = Math.max(to, at) }
    }
  }
  const appended: Message[] = []
  for (const { m, at } of open) {
    // A kept-message compaction summary shares its reply's place, but is new history.
    if (((at <= covered || (at >= from && at <= to)) && m._context_compression_marker !== true) || !admitted(m) || holder(m) !== undefined) continue
    hold(m, -1)
    appended.push(m)
  }
  return [...sidecar, ...appended]
}

/** TAL-493: a row's full-text identity; one with no text (reasoning or media only) by its raw role, content, and reasoning. */
export function settledIdentity(m: Message): string {
  return messageIdentity(m, Infinity) ?? JSON.stringify([m.role ?? null, m.content ?? null, reasoningFieldsText(m)])
}

/** Shared identity-mode append step; an indexed prefix supplies the same witnesses without visiting its rows. */
export function appendStateDbIdentityRows(state: Message[], seenId: number, represented: ReadonlySet<string>, localKeys: ReadonlyMap<string, number>, generation: string | null, includeUids: boolean): Message[] {
  const added = new Set<string>()
  const consumed = new Map<string, number>()
  const witnesses = { has: (id: string) => represented.has(id) || added.has(id) }
  const appended: Message[] = []
  for (const m of state) {
    if (stateDbMessageRepresented(m, witnesses, includeUids, generation)) continue
    const id = stateDbRowId(m), key = stateDbMessageKey(m)
    const used = consumed.get(key) ?? 0
    const left = (localKeys.get(key) ?? 0) - used
    if (left > 0 && (m._state_db_authored_change !== true || id === null || id <= seenId)) consumed.set(key, used + 1)
    else if (id !== null && id > seenId) appended.push(m)
    else continue
    for (const identity of stateDbIdentityKeys(m, includeUids, generation)) added.add(identity)
  }
  return appended
}

/** TAL-493: the `state_db_seen_id` after reading `rows`: their highest id, or null when they carry none. */
export function stateDbSeenId(rows: Message[]): number | null {
  let max: number | null = null
  for (const m of rows) { const id = stateDbRowId(m); if (id !== null && (max === null || id > max)) max = id }
  return max
}

/** A Web turn still running: the state.db row uids its Agent reported (TAL-3604), and the highest row id it started from, when known. */
export interface RunningTurn { turnId: string; activeTurnToken: string; ownUids: ReadonlySet<string>; startId: number | null }
/** `RunningTurn` in a merged transcript whose first `localCount` rows are the session's own. */
type PlacedTurn = RunningTurn & { localCount: number }

/** TAL-3604: a state.db row the turn's Agent wrote. It reports none of the summaries its compaction inserts. */
export function isOwnStateDbRow(m: Message, turn: Pick<RunningTurn, 'ownUids' | 'startId'>): boolean {
  return turn.ownUids.has(str(m._state_db_message_uid)) || (turn.ownUids.size > 0 && isLaterStateDbRow(m, turn) && isContextCompressionMarker(m))
}

/** A state.db row committed after the turn's starting read. */
export function isLaterStateDbRow(m: Message, turn: Pick<RunningTurn, 'startId'>): boolean {
  const id = stateDbRowId(m)
  return turn.startId !== null && id !== null && id > turn.startId
}

function isRunningTurnRow(m: Message, i: number, turn: PlacedTurn): boolean {
  return m._turn_id === turn.turnId || m._active_turn_token === turn.activeTurnToken || (i >= turn.localCount && isOwnStateDbRow(m, turn))
}

/** The prompt that opened a turn, among its rows. */
export const isPromptRow = (m: Message): boolean => m.role === 'user' && !m._steer && agentSteerText(m) === null && !isContextCompressionMarker(m)

/** TAL-316: the index of the first row in the merged transcript from after the running turn began, or -1 when none is there yet. */
export function runningTurnStart(rows: Message[], turn: PlacedTurn): number {
  return rows.findIndex((m, i) => isRunningTurnRow(m, i, turn) || (i >= turn.localCount && isLaterStateDbRow(m, turn)))
}

/** TAL-3604: a row another writer committed while the turn ran, once its Agent has reported which rows are its own. */
export function isOthersStateDbRow(m: Message, turn: Pick<RunningTurn, 'turnId' | 'ownUids' | 'startId'>): boolean {
  return turn.ownUids.size > 0 && m._turn_id !== turn.turnId && isLaterStateDbRow(m, turn) && !isOwnStateDbRow(m, turn)
}

/**
 * TAL-3604: the merged transcript with the state.db rows of other writers where the turn's settlement keeps them: those
 * from before the turn ahead of it, and those committed while it runs between its prompt and its output.
 */
export function withRunningTurnPlaced(rows: Message[], turn: PlacedTurn): Message[] {
  const first = runningTurnStart(rows, turn)
  if (first < 0) return rows
  const others = new Set(rows.filter((m, i) => i >= Math.max(first, turn.localCount) && !isRunningTurnRow(m, i, turn)))
  if (!others.size) return rows
  const earlier = [...others].filter((m) => turn.startId !== null && stateDbRowId(m) !== null && !isLaterStateDbRow(m, turn))
  for (const m of earlier) others.delete(m)
  const rest = rows.slice(first).filter((m) => !others.has(m) && !earlier.includes(m))
  const output = rest.findIndex(isPromptRow) + 1
  return [...rows.slice(0, first), ...earlier, ...rest.slice(0, output), ...others, ...rest.slice(output)]
}

/**
 * TAL-316: the merged transcript without the running turn's output, which the run journal replays from its start. The turn's
 * prompt and the server's consumed-steer rows stay; everything else of the turn goes, so the transcript holds nothing the
 * journal delivers after sequence 0. TAL-3604: only the rows its Agent reported are its output.
 */
export function withoutRunningTurnOutput(rows: Message[], turn: PlacedTurn): Message[] {
  let prompt = false
  return rows.filter((m, i) => {
    if (!isRunningTurnRow(m, i, turn) || m._steer) return true
    if (prompt || !isPromptRow(m)) return false
    prompt = true
    return true
  })
}

/**
 * Attachments as a client receives them: in a transcript, as pending files, and in a retry or edit reply.
 * TAL-277: the Python server stored attachments as bare filenames. Ship each as a filename-only object; it gets no `path`,
 * so clients never build a file URL from an untrusted name. Anything else passes through for output validation to judge.
 * TAL-2507: each object carries the server-classified display `kind`. Admission drops it when a client sends one back.
 */
export function attachmentViews(items: unknown[]): unknown[] {
  return items.map((a) => (typeof a === 'string' ? { name: a, filename: a } : a)).map((a) => (isDict(a) ? { ...a, kind: attachmentKind(a) } : a))
}

/** `attachmentViews` over every message's attachments. Returns copies; stored rows are untouched. */
export function withAttachmentObjects<T>(messages: T[]): T[] {
  return messages.map((m) => (isDict(m) && Array.isArray(m.attachments) && m.attachments.length ? { ...m, attachments: attachmentViews(m.attachments) } : m))
}

/** A scene's prose rows with `display_text` and `media` where `project` rewrites their text; the same array when none does. */
export function withSceneRowMedia(rows: unknown, project: (text: string) => MediaProjection | null): unknown {
  if (!Array.isArray(rows)) return rows
  let changed = false
  const out = (rows as unknown[]).map((row) => {
    if (!isDict(row) || row.role !== 'prose' || typeof row.text !== 'string') return row
    const projected = project(row.text)
    if (!projected) return row
    changed = true
    return { ...row, display_text: projected.text, media: projected.media }
  })
  return changed ? out : rows
}

/**
 * TAL-2682: a user row whose text carries the Agent's image notes shows only its typed text as `_display_content`, and
 * each photo the notes name as an image attachment, with `download_url` when `/api/media` serves its path here.
 */
function withLiftedImageNotes(m: Record<string, unknown>, mediaUrl: MediaRefResolver['localMedia']): Record<string, unknown> {
  // Already projected: a second pass would add each photo again.
  if (typeof m._display_content === 'string') return m
  const notes = splitImageNotes(messageText(m.content))
  if (!notes.paths.length) return m
  const lifted = notes.paths.map((path) => {
    // A path this host cannot read as absolute, such as a Windows host's on POSIX, would resolve against the cwd.
    const served = isAbsolute(path) ? mediaUrl(path) : null
    return { name: path.split(/[\\/]/).pop() || path, kind: 'image', ...(served ? { download_url: served.url, ...(served.size === null ? {} : { size: served.size }) } : {}) }
  })
  return { ...m, _display_content: notes.text.trim(), attachments: [...(Array.isArray(m.attachments) ? (m.attachments as unknown[]) : []), ...lifted] }
}

/** TAL-2682: `withLiftedImageNotes` over every user row, for the pages that skip `withDisplayMedia` (state.db and owner chats). */
export function withUserImageNotes<T>(messages: T[], mediaUrl: MediaRefResolver['localMedia']): T[] {
  return messages.map((m) => (isDict(m) && m.role === 'user' ? withLiftedImageNotes(m, mediaUrl) as T : m))
}

/**
 * TAL-186: assistant rows with `_display_content` and `_media`, and their scenes with `final_answer_display` /
 * `final_answer_media` and prose rows' `display_text` / `media`, wherever `project` rewrites media references in the
 * text. Runs after scene hydration and before body excerpts, which are cut from the display text. Returns copies.
 * TAL-2682: user rows lift the Agent's image notes (`withLiftedImageNotes`), served through `project.localMedia`.
 */
export function withDisplayMedia<T>(messages: T[], project: ((text: string) => MediaProjection | null) & { localMedia?: MediaRefResolver['localMedia'] }): T[] {
  const mediaUrl = project.localMedia ?? (() => null)
  return messages.map((m) => {
    if (isDict(m) && m.role === 'user') return withLiftedImageNotes(m, mediaUrl) as T
    if (!isDict(m) || m.role !== 'assistant') return m
    let out: Record<string, unknown> = m
    const projected = project(messageText(m.content))
    if (projected) out = { ...out, _display_content: projected.text, _media: projected.media }
    const scene = m._anchor_activity_scene
    if (isDict(scene)) {
      const final = typeof scene.final_answer === 'string' ? project(scene.final_answer) : null
      const rows = withSceneRowMedia(scene.activity_rows, project)
      if (final || rows !== scene.activity_rows) {
        out = { ...out, _anchor_activity_scene: { ...scene, activity_rows: rows, ...(final ? { final_answer_display: final.text, final_answer_media: final.media } : {}) } }
      }
    }
    return out as T
  })
}

/**
 * TAL-2481: each non-tool row whose `content` is a list of parts carries `_display_text`, the text of those parts as
 * `messageText` joins them, so clients never join parts themselves; a row whose `content` is a string is its own text. A
 * tool row's result shows through its call, never as row text. Assistant bodies and their turn scenes control footer Copy eligibility.
 * Returns copies for rows with projected fields.
 */
export function withDisplayText<T>(messages: T[]): T[] {
  return messages.map((m) => {
    if (!isDict(m)) return m
    const displayParts = m.role !== 'tool' && Array.isArray(m.content)
    const text = displayParts || m.role === 'assistant' ? messageText(m.content) : ''
    const scene = m._anchor_activity_scene
    const sceneHasCopyText = isDict(scene) && scene.version === 'activity_scene_v1' && Array.isArray(scene.activity_rows)
      && (str(scene.final_answer) ? str(scene.final_answer).trim().length > 0
        : scene.activity_rows.some((row) => isDict(row) && row.role === 'prose' && str(row.text).trim().length > 0))
    const copyButton = m.role === 'assistant' && (text.trim().length > 0 || sceneHasCopyText)
    if (!displayParts && !copyButton && !('_copy_button' in m)) return m
    const out: Record<string, unknown> = { ...m }
    if (displayParts) out._display_text = text
    if (copyButton) out._copy_button = true
    else delete out._copy_button
    return out as T
  })
}

/** Anthropic-style tool calls: `tool_use` blocks in the content array, interleaved with the text around them. */
export function hasToolUseBlocks(message: Record<string, unknown>): boolean {
  return Array.isArray(message.content) && message.content.some((part) => isDict(part) && part.type === 'tool_use')
}

/**
 * The final answer rule: the turn's last assistant row, with visible content, no tool calls, not interim or partial.
 * A Stop row is no answer: its outcome is the status (TAL-364; older rows still carry English copy).
 */
export function finalAnswerOf(last: Record<string, unknown>, opts: { spoken?: boolean } = {}): string {
  if ((Array.isArray(last.tool_calls) && last.tool_calls.length > 0) || hasToolUseBlocks(last) || last._interim === true || last._partial === true) return ''
  if (last._error === true && (last._terminal_state === 'cancelled' || last.provider_details_label === 'Cancellation details')) return ''
  // TAL-3085: `spoken` keeps the audio tags (TAL-2903) the voice performs and display text drops.
  const text = messageText(last.content)
  return opts.spoken ? splitInlineThinking(text)[0] : splitDisplayText(text)[0]
}

/** Conversation classification shared by the indexed selector and the hydrated projection. */
export function isConversationalAssistant(message: unknown): message is Record<string, unknown> {
  return isDict(message) && message.role === 'assistant' && !agentRowKind(message) && !markerKind(message)
    && !message._marker_kind && !message._notice_kind && !message._background_silent && !message._background_update && !message._delivery && !message._talaria_activity
}

/** Absolute coordinate of the newest settled visible answer; running and answerless turns never displace it. */
export function newestSettledReply(messages: unknown[], activeTurnId: string | null, offset = 0): number | null {
  const visited = new Set<string>()
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!isConversationalAssistant(m)) continue
    const turn = typeof m._turn_id === 'string' ? m._turn_id : `row:${offset + i}`
    if (turn === activeTurnId || visited.has(turn)) continue
    visited.add(turn)
    const scene = m._anchor_activity_scene
    const answer = isDict(scene) ? str(scene.final_answer) : finalAnswerOf(m)
    if (!m._error && !m._partial && !m._interim && splitDisplayText(answer)[0].trim()) return offset + i
  }
  return null
}

/** TAL-456: a settled user or assistant body longer than this ships a collapsed excerpt for clients to render. */
export const BODY_EXCERPT_LIMIT = 3000

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** The first `limit` characters, never splitting a grapheme, cut back to a line break (else a space) in the second half. */
export function bodyExcerpt(text: string, limit = BODY_EXCERPT_LIMIT): string {
  let end = 0
  for (const { segment } of graphemes.segment(text.slice(0, limit + 16))) {
    if (end + segment.length > limit) break
    end += segment.length
  }
  const head = text.slice(0, end)
  const floor = limit / 2
  const lineBreak = head.lastIndexOf('\n')
  const space = head.lastIndexOf(' ')
  const cut = lineBreak >= floor ? lineBreak : space >= floor ? space : end
  return head.slice(0, cut).trimEnd()
}

const FENCE = /^ {0,3}(```|~~~)/
/** Lines whose URL is code, a log, a shell command or JSON, never something the writer meant to share. */
const CODE_OR_LOG_LINES = [
  /^[{}]/,
  /^\[.*"/,
  /^"[^"]+"\s*:/,
  /^[$%]\s+/,
  /^(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|NOTICE)\b/i,
  /^\d{4}-\d{2}-\d{2}[T\s]/,
  /^(\d{2}:\d{2}:\d{2}|\[\d{2}:\d{2}:\d{2}\])/,
  /^(at\s+\S+|#\d+\s+|Thread\s+\d+|Caused by:|Traceback\b|File\s+"[^"]+",\s+line\s+\d+)/i,
  /^(let|var|const|final|static|private|public|return)\b/i,
  /^[A-Za-z_][A-Za-z0-9_.<>]*\s+[A-Za-z_][A-Za-z0-9_]*\s*=/,
  /^(curl|wget|git|ssh|scp)\b/i,
]

/** A line's text outside inline code spans, as segments; a backtick run closes only on a run of the same length. */
function outsideInlineCode(line: string): string[] {
  const runs = [...line.matchAll(/`+/g)]
  const segments: string[] = []
  let textStart = 0
  for (let i = 0; i < runs.length; i += 1) {
    const open = runs[i]!
    const close = runs.findIndex((run, j) => j > i && run[0].length === open[0].length)
    if (close < 0) continue
    segments.push(line.slice(textStart, open.index))
    textStart = runs[close]!.index + runs[close]![0].length
    i = close
  }
  segments.push(line.slice(textStart))
  return segments
}

/** A Markdown link's destination, kept whole (one level of parentheses, an optional title), or a bare URL in prose, which
 * ends at a square bracket so `[https://a](https://b)` is not one URL. */
const WEB_URL = /\]\((https?:\/\/[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+"[^"]*")?\)|https?:\/\/[^\s<>"`[\]]+/gi

/** The first http(s) URL: a link destination as written, or a bare URL without trailing punctuation or an unopened bracket. */
function firstWebUrl(segment: string): string | undefined {
  for (const [match, destination] of segment.matchAll(WEB_URL)) {
    const url = destination ?? trimProseUrl(match)
    if (URL.canParse(url) && new URL(url).hostname) return url
  }
  return undefined
}

/** One pass from the end (TAL-2504: linear on any input): drops trailing punctuation and each unopened `)`. */
function trimProseUrl(url: string): string {
  let opens = 0
  let closes = 0
  for (const char of url) {
    if (char === '(') opens += 1
    else if (char === ')') closes += 1
  }
  let end = url.length
  for (; end > 0; end -= 1) {
    const last = url[end - 1]!
    if (last === ')' && opens < closes) closes -= 1
    else if (!/[.,;:!?'*_~]/.test(last)) break
  }
  return url.slice(0, end)
}

/**
 * TAL-2504: the URL a message's link preview shows: the first http(s) URL outside fenced, indented and inline code, and
 * outside JSON, log, stack-trace, shell, declaration and curl/wget/git lines.
 */
export function linkPreviewUrl(markdown: string): string | undefined {
  let fence: string | null = null
  for (const line of markdown.split(/\r\n?|\n|\u2028|\u2029/)) {
    const marker = FENCE.exec(line)?.[1] ?? null
    if (fence) {
      if (marker?.[0] === fence[0]) fence = null
      continue
    }
    if (marker) { fence = marker; continue }
    if (/^( {4}|\t)/.test(line)) continue
    const trimmed = line.trim()
    if (CODE_OR_LOG_LINES.some((pattern) => pattern.test(trimmed))) continue
    for (const segment of outsideInlineCode(line)) {
      const url = firstWebUrl(segment)
      if (url) return url
    }
  }
  return undefined
}

/**
 * TAL-456: stamps `_display_excerpt` and `_display_truncated` on settled user and assistant rows whose display text is longer than
 * `BODY_EXCERPT_LIMIT`, and `final_answer_excerpt` on a settled scene whose final answer is, so clients render a bounded
 * excerpt instead of laying out the whole body. The newest settled answer and running turn stay full; copy and edit retain full text.
 * TAL-2504: a settled row without an excerpt carries `_link_preview_url` when its text has one; a collapsed body gets no preview.
 * Runs after scene hydration. Returns copies; stored rows are untouched.
 */
export function withBodyExcerpts<T>(messages: T[], activeTurnId: string | null, newestReplyIndex = newestSettledReply(messages, activeTurnId), offset = 0): T[] {
  return messages.map((m, index) => {
    if (!isDict(m) || (m.role !== 'user' && m.role !== 'assistant')) return m
    let out: Record<string, unknown> = { ...m }
    delete out._display_excerpt
    delete out._display_truncated
    delete out._link_preview_url
    if (isDict(out._anchor_activity_scene)) {
      const scene = { ...out._anchor_activity_scene }
      delete scene.final_answer_excerpt
      out._anchor_activity_scene = scene
    }
    if (activeTurnId && m._turn_id === activeTurnId) return out as T
    const newest = index + offset === newestReplyIndex
    // A delivery (TAL-816) and a scheduled task (TAL-2638) show their body under their own label, so the excerpt is the body's.
    const text = isDict(m._delivery) ? str(m._delivery.body) : m._marker_kind === 'scheduled_task' ? str(m._marker_body) : typeof m._display_content === 'string' ? m._display_content : messageText(m.content)
    if (!newest && text.length > BODY_EXCERPT_LIMIT) {
      out = { ...out, _display_excerpt: bodyExcerpt(text), _display_truncated: true }
    } else {
      const preview = linkPreviewUrl(messageText(m.content))
      if (preview) out._link_preview_url = preview
    }
    if (newest) return out as T
    const scene = out._anchor_activity_scene
    const finalAnswer = isDict(scene) ? (typeof scene.final_answer_display === 'string' ? scene.final_answer_display : scene.final_answer) : null
    if (isDict(scene) && typeof finalAnswer === 'string' && finalAnswer.length > BODY_EXCERPT_LIMIT) {
      out = { ...out, _anchor_activity_scene: { ...scene, final_answer_excerpt: bodyExcerpt(finalAnswer) } }
    }
    return out as T
  })
}

/** The running turn's prompt as eager save checkpoints it (Python `_checkpoint_user_message_for_eager_session_save`). */
export function pendingUserRow(msg: string, attachments: unknown[], startedAt: number | null, source: string, turnId: string, requestId?: string): Message {
  const user: Message = { role: 'user', content: msg, message_id: promptMessageId(turnId), ...(requestId ? { request_id: requestId } : {}), _turn_id: turnId }
  const token = buildActiveTurnToken(turnId, startedAt)
  if (token) user._active_turn_token = token
  if (source !== 'webui') user._source = source
  if (typeof startedAt === 'number' && startedAt > 0) user.timestamp = startedAt
  if (attachments.length) user.attachments = [...attachments]
  return user
}

/**
 * TAL-368: the merged transcript with the running turn's prompt, which deferred save keeps out of the sidecar until
 * settlement. A prompt already persisted for the turn (its checkpoint, a row stamped with its id, or the state.db prompt
 * its Agent reported) stays the only one, carrying the turn's identity and pending attachments; otherwise `prompt` opens
 * the turn. Turn identity, never text, decides, so a repeated prompt stays a turn of its own. Read-only: settlement writes
 * the canonical row.
 */
export function withPendingUserTurn(rows: Message[], turn: PlacedTurn & { prompt: Message }): Message[] {
  const persisted = rows.findIndex((m, i) => isPromptRow(m) && isRunningTurnRow(m, i, turn))
  if (persisted >= 0) {
    const row = rows[persisted]!
    if (row._active_turn_token === turn.activeTurnToken) return rows
    // A state.db prompt has neither the turn's identity nor its attachments, and its text is the Agent's (workspace
    // prefix and all): take them from the pending turn, as settlement will.
    const { content, message_id, request_id, _turn_id, _active_turn_token, _source, attachments } = turn.prompt
    const stamped: Message = { ...row, content, _turn_id, _active_turn_token, ...(persisted < turn.localCount ? {} : { message_id }) }
    if (_source !== undefined) stamped._source = _source
    if (request_id !== undefined) stamped.request_id = request_id
    if (!row.attachments && attachments) stamped.attachments = attachments
    return rows.map((m, i) => (i === persisted ? stamped : m))
  }
  const first = runningTurnStart(rows, turn)
  const at = first < 0 ? rows.length : first
  return [...rows.slice(0, at), turn.prompt, ...rows.slice(at)]
}

/**
 * TAL-364: where a checkpoint's current-turn prompt sits, or null when it has none. The Agent's rows start with the
 * `historyLength` rows it was sent, so the prompt comes after them; a repeated prompt matching an earlier turn does not
 * count. A compressed checkpoint is shorter than that history, so there the last matching row stands.
 */
export function checkpointTurnStart(checkpoint: unknown[], msgText: string, historyLength: number): number | null {
  const at = findCurrentUserTurn(checkpoint, msgText)
  if (at === null) return null
  return at >= historyLength || checkpoint.some((m) => isContextCompressionMarker(m)) ? at : null
}

/**
 * TAL-364: the model context a stopped turn leaves. The Agent's checkpoint (its canonical transcript at the stop
 * boundary) when it holds this turn's prompt, else the turn's starting context plus that prompt; then the prose that
 * streamed past the last assistant row the Agent committed. A completed tool result gets the Agent's own closing row, so
 * the next prompt never follows a tool row. Reasoning never enters. Null when nothing the model can use was captured:
 * the prompt then stays a recovered row the next request does not replay. `summaryRequest` is the Agent's max-iterations
 * summary request, which never enters.
 */
export function stoppedTurnContext(previousContext: Message[], checkpoint: unknown[] | null, prompt: string | Record<string, unknown>[], msgText: string, streamedText: string, historyLength: number, summaryRequest = ''): Message[] | null {
  const agentRows = (checkpoint ?? []).filter((m): m is Message => isDict(m))
  const at = checkpointTurnStart(agentRows, msgText, historyLength)
  // TAL-739: a Stop during the Agent's max-iterations summary leaves its request at the checkpoint's tail.
  const rows: Message[] = at === null ? [...structuredClone(previousContext), { role: 'user', content: prompt }] : withoutMaxIterationSummaryRequest(structuredClone(agentRows), summaryRequest, msgText, at)
  let unsettled = messageText(buildPartialMessage(streamedText, '', [])?.content)
  for (const m of rows.slice((at ?? previousContext.length) + 1)) {
    const text = m.role === 'assistant' ? messageText(m.content).trim() : ''
    if (text && unsettled.includes(text)) unsettled = unsettled.replace(text, '').trim()
  }
  // A tool result is a `tool` row or an Anthropic-style user row of `tool_result` blocks. A steer the Agent applied is
  // neither a prompt nor a result: the boundary goes after it, and it never makes the turn look unanswered.
  const toolResult = (m: Message | undefined): boolean => m?.role === 'tool' || (m?.role === 'user' && Array.isArray(m.content) && m.content.some((part) => isDict(part) && part.type === 'tool_result'))
  // The next turn's own history projection, so an answer the Agent replays from `api_content` counts.
  const tail = (): Message | undefined => sanitizeMessagesForApi(rows.filter((m) => agentSteerText(m) === null), { preserveApiContent: true }).at(-1)
  if (toolResult(tail())) rows.push({ role: 'assistant', content: unsettled || 'Operation interrupted.' })
  else if (unsettled) rows.push({ role: 'assistant', content: unsettled })
  return tail()?.role === 'user' ? null : rows
}

function toolCallId(tc: unknown): string {
  if (!isDict(tc)) return ''
  return str(tc.id) || str(tc.call_id)
}

/** The ids of the calls a row made: OpenAI-style `tool_calls`, Anthropic-style `tool_use` blocks, or a partial row's live calls. */
export function rowCallIds(m: Message): string[] {
  const parts: unknown[] = Array.isArray(m.content) ? m.content : []
  return [
    ...(Array.isArray(m.tool_calls) ? m.tool_calls as unknown[] : []).map((tc) => toolCallId(tc) || (isDict(tc) ? str(tc.tool_call_id) : '')),
    ...parts.map((part) => (isDict(part) && part.type === 'tool_use' ? str(part.id) : '')),
    ...(Array.isArray(m._partial_tool_calls) ? m._partial_tool_calls as unknown[] : []).map((tc) => (isDict(tc) ? str(tc.tid) : '')),
  ].filter(Boolean)
}

/** The ids of the calls a row holds results of: a `tool` row, or a user row of `tool_result` blocks. */
export function rowAnsweredIds(m: Message): string[] {
  if (m.role === 'tool') return [str(m.tool_call_id) || str(m.tool_use_id)].filter(Boolean)
  const parts: unknown[] = m.role === 'user' && Array.isArray(m.content) ? m.content : []
  return parts.map((part) => (isDict(part) && part.type === 'tool_result' ? str(part.tool_use_id) : '')).filter(Boolean)
}

const API_SAFE_MSG_KEYS = new Set(['role', 'content', 'tool_calls', 'tool_call_id', 'tool_use_id', 'name', 'refusal', 'reasoning_content'])

function messageDataUse(msg: Message): unknown {
  return msg.data_use ?? (isDict(msg.display_metadata) ? msg.display_metadata.data_use : undefined)
}

/** Derived prompts inherit the source session's requirements even when tool rows are outside the selected window. */
export function withDataUseRequirements(prompt: Message[], source: Message[]): Message[] {
  const requirements = new Set<string>()
  for (const msg of source) {
    const value = messageDataUse(msg)
    if (value == null) continue
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new Error('Invalid connector privacy requirements')
    for (const requirement of value as string[]) requirements.add(requirement)
  }
  const dataUse = [...requirements].sort()
  return dataUse.length ? prompt.map((msg) => msg.role === 'user' ? { ...msg, data_use: dataUse } : msg) : prompt
}
// TAL-927: the Agent's reload projection (`_rows_to_conversation`) restores these on assistant rows so prior reasoning
// replays and keeps its signatures; turn history keeps them too. Persistence-only: the Agent strips them per route.
const AGENT_ASSISTANT_REPLAY_KEYS = new Set(['reasoning', 'reasoning_details', 'codex_reasoning_items', 'codex_message_items', 'finish_reason'])
// The opaque ones are bound to the provider that issued them.
const PROVIDER_ISSUED_REASONING_KEYS = new Set(['reasoning_details', 'codex_reasoning_items', 'codex_message_items'])
const OOB_USER_MESSAGE_BLOCK_RE = /\[OUT-OF-BAND\s+USER\s+MESSAGE(?:\s*(?:—|-)\s*[\s\S]*?)?\]\s*?[\s\S]*?\[\/OUT-OF-BAND\s+USER\s+MESSAGE\]/gi
const OOB_DELIVERY_RE = /^\s*\[OUT-OF-BAND\s+USER\s+MESSAGE[^\]]*\]\s*([\s\S]*?)\s*\[\/OUT-OF-BAND\s+USER\s+MESSAGE\]\s*$/i

/** Agent `steer_marker_text`: the words inside the first steer marker in `text`, else null. One forward scan. */
function steerMarkerText(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const lead = text.indexOf('[OUT-OF-BAND USER MESSAGE')
  const open = lead < 0 ? -1 : text.indexOf(']', lead)
  const end = open < 0 ? -1 : text.indexOf('[/OUT-OF-BAND USER MESSAGE]', open)
  return end < 0 ? null : text.slice(open + 1, end).trim() || null
}

/**
 * The Agent's own record of a steer it delivered (`display_kind: 'steer'`, an out-of-band block): its text, else null.
 * Agent `steer_display_text`: a steer row's marker words from its content, else from its `api_content` sidecar (a steer
 * written while the turn's anchor sat on it holds the opening prompt in `content`, TAL-2947), else its content.
 */
export function agentSteerText(m: Message): string | null {
  if (m.role !== 'user' || isDict(m._steer)) return null
  const content = messageText(m.content)
  const inner = OOB_DELIVERY_RE.exec(content)?.[1]
  if (inner !== undefined) return inner.trim()
  if (m.display_kind !== 'steer') return null
  return steerMarkerText(content) ?? steerMarkerText(m.api_content) ?? content.trim()
}

/** The Agent's `api_content` replay sidecar: the exact bytes a user/assistant row was sent as, else undefined. */
function apiContent(msg: Message): string | undefined {
  return (msg.role === 'user' || msg.role === 'assistant') && typeof msg.api_content === 'string' && msg.api_content ? msg.api_content : undefined
}

/** Python `_is_reasoning_only_assistant_message`: a display-only Thinking card with no visible reply. */
function isReasoningOnlyAssistant(msg: Message): boolean {
  if (msg.role !== 'assistant' || (Array.isArray(msg.tool_calls) && msg.tool_calls.length)) return false
  if (messageText(msg.content).trim()) return false
  if (str(msg.reasoning ?? msg.reasoning_content).trim()) return true
  return Array.isArray(msg.content) && msg.content.length > 0 && msg.content.every((part) => part && typeof part === 'object' && ['reasoning', 'thinking'].includes(String((part as { type?: unknown }).type)))
}

function stripOobBlocks(content: unknown): unknown {
  if (typeof content === 'string') return content.replaceAll(OOB_USER_MESSAGE_BLOCK_RE, '')
  if (Array.isArray(content)) return content.map(stripOobBlocks)
  if (content && typeof content === 'object') return Object.fromEntries(Object.entries(content as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' || Array.isArray(v) || (v && typeof v === 'object') ? stripOobBlocks(v) : v]))
  return content
}

/**
 * Python `_sanitize_messages_for_api`: the model-facing history. Drops display-only rows (`_error`, empty `_partial`,
 * reasoning-only assistants), orphaned tool rows and unanswered tool calls, keeps only API-safe keys, strips consumed
 * out-of-band blocks, and keeps a cancelled (`_recovered`) user prompt only where it separates two assistant turns —
 * otherwise the neighbours fuse cleanly or the prompt is stale, and replaying it would answer it again.
 * `preserveApiContent` (Python `_sanitize_messages_for_agent`) keeps the Agent's `api_content` replay sidecar on
 * user/assistant rows, every row's `timestamp`, and the assistant reasoning carriers the Agent replays (TAL-927) for
 * turn history; compression and other projections strip those replay fields. Tool `data_use` routing requirements stay
 * in both histories, lifted from durable `display_metadata` when needed. Provider-issued carriers stay only on rows stamped at
 * or after `issuedReasoningSince`, the turn provider's start; without one they stay home too.
 */
export function sanitizeMessagesForApi(messages: Message[], { preserveApiContent = false, issuedReasoningSince = null, maxMessages = Infinity }: { preserveApiContent?: boolean; issuedReasoningSince?: number | null; maxMessages?: number } = {}): Message[] {
  // Calls are OpenAI `tool_calls` or Anthropic-style `tool_use` content blocks; results name them by `tool_call_id`,
  // `tool_use_id`, or a user row's `tool_result` blocks.
  const toolUseIds = (msg: Message): string[] => (Array.isArray(msg.content) ? msg.content.flatMap((part) => (isDict(part) && part.type === 'tool_use' && str(part.id) ? [str(part.id)] : [])) : [])
  const validToolCallIds = new Set<string>()
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) { const id = toolCallId(tc); if (id) validToolCallIds.add(id) }
    for (const id of toolUseIds(msg)) validToolCallIds.add(id)
  }
  const clean: Message[] = []
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    // A reasoning-only clean stop the Agent answered from `api_content` is a reply, not a Thinking card.
    const replay = preserveApiContent ? apiContent(msg) : undefined
    if (isReasoningOnlyAssistant(msg) && !replay) continue
    // The Agent already received a steer mid-turn; its persisted row is display-only.
    // TAL-2057: an ask the safety filter refused would refuse every later turn.
    if (msg._error || isDict(msg._steer) || msg._notice_kind === 'session_finalize' || isCompactionRow(msg) || refusedNotice(msg) !== null) continue
    if (msg._partial && !messageText(msg.content).trim()) continue
    const recovered = Boolean(msg._recovered) && msg.role === 'user'
    if (msg.role === 'tool') { const tid = str(msg.tool_call_id) || str(msg.tool_use_id); if (!tid || !validToolCallIds.has(tid)) continue }
    const replayCarriers = preserveApiContent && msg.role === 'assistant'
    const issuedHere = issuedReasoningSince !== null && Number(msg.timestamp) >= issuedReasoningSince
    const replayKey = (k: string): boolean => replayCarriers && AGENT_ASSISTANT_REPLAY_KEYS.has(k) && (issuedHere || !PROVIDER_ISSUED_REASONING_KEYS.has(k))
    const sanitized = Object.fromEntries(Object.entries(msg).filter(([k]) => API_SAFE_MSG_KEYS.has(k) || replayKey(k)))
    // Agent routing metadata survives both turn and compression history; the Agent strips it before provider calls.
    if (msg.role === 'tool') {
      const dataUse = messageDataUse(msg)
      if (dataUse !== undefined) sanitized.data_use = dataUse
    }
    if (Array.isArray(sanitized.tool_calls) && !sanitized.tool_calls.length) Reflect.deleteProperty(sanitized, 'tool_calls')
    if (replay) sanitized.api_content = replay
    // TAL-681: the Agent re-inserts turn history when it prunes and keys display dedupe on the row timestamp, so turn
    // history keeps it (persistence-only: the Agent strips it before the provider call).
    if (preserveApiContent && msg.timestamp != null) sanitized.timestamp = msg.timestamp
    if (recovered) sanitized._recovered = true
    if ('content' in sanitized) sanitized.content = stripOobBlocks(sanitized.content)
    if (sanitized.role) clean.push(sanitized)
  }
  const answered = new Set(clean.flatMap((m) => {
    if (m.role === 'tool') return [str(m.tool_call_id) || str(m.tool_use_id)]
    if (m.role === 'user' && Array.isArray(m.content)) return m.content.flatMap((part) => (isDict(part) && part.type === 'tool_result' ? [str(part.tool_use_id)] : []))
    return []
  }).filter(Boolean))
  const filtered: Message[] = []
  for (let msg of clean) {
    if (msg.role === 'assistant' && toolUseIds(msg).length && Array.isArray(msg.content)) {
      const parts = msg.content.filter((part) => !(isDict(part) && part.type === 'tool_use' && !answered.has(str(part.id))))
      if (!parts.length) continue
      msg = { ...msg, content: parts }
      // Reasoning left behind by a dropped call is not an answer either.
      if (isReasoningOnlyAssistant(msg) && !apiContent(msg)) continue
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const kept = msg.tool_calls.filter((tc) => answered.has(toolCallId(tc)))
      if (!kept.length) {
        msg = Object.fromEntries(Object.entries(msg).filter(([k]) => k !== 'tool_calls'))
        if (!messageText(msg.content).trim()) continue
      } else msg = { ...msg, tool_calls: kept }
    }
    filtered.push(msg)
  }
  const final: Message[] = []
  for (let i = 0; i < filtered.length; i += 1) {
    let msg = filtered[i]!
    if (msg._recovered && msg.role === 'user') {
      const prevRole = final.length ? final[final.length - 1]!.role : null
      const nextRole = filtered[i + 1]?.role ?? null
      if (!(prevRole === 'assistant' && nextRole === 'assistant')) continue
      msg = Object.fromEntries(Object.entries(msg).filter(([k]) => k !== '_recovered'))
    }
    final.push(msg)
    if (final.length >= maxMessages) break
  }
  return final
}

/** A revision's compression threshold, using the sanitizer itself and stopping once four retained rows prove it. */
export class ApiMessageSummary {
  readonly rows: Message[] = []
  readonly unidentified = [new Map<string, number>(), new Map<string, number>()] as const
  enough = false
  marker = false
  private nextCheck = 4
  constructor(readonly excludeTurn: string | null = null, private readonly displayHistory = true) {}
  add(row: Message): void {
    if (this.enough) return
    if (this.displayHistory && (row._error || row._partial)) return
    this.marker ||= isContextCompressionMarker(row)
    if (this.enough || (this.excludeTurn && row._turn_id === this.excludeTurn)) return
    this.rows.push(row)
    for (const [mode, includeUids] of [false, true].entries()) if (!stateDbIdentityKeys(row, includeUids).length) {
      const key = stateDbMessageKey(row); this.unidentified[mode]!.set(key, (this.unidentified[mode]!.get(key) ?? 0) + 1)
    }
    if (this.rows.length >= this.nextCheck) { this.finish(); this.nextCheck *= 2 }
  }
  finish(): void { if (!this.enough) this.enough = sanitizeMessagesForApi(this.rows, { maxMessages: 4 }).length >= 4 }
}

const isNativeImagePart = (part: unknown): boolean => isDict(part) && (part.type === 'image_url' || 'image_url' in part)

/** True when any row's content carries a native `image_url` part. */
export function hasNativeImages(messages: Message[]): boolean {
  return messages.some((msg) => Array.isArray(msg.content) && msg.content.some(isNativeImagePart))
}

/**
 * Python `_strip_native_image_parts_from_content` (TAL-545): the history for a turn whose image mode resolved to text.
 * Native `image_url` parts are dropped and the text kept; a lone text part collapses to its string, as a text-only
 * provider rejects a replayed image before the Agent's own strip-and-retry guard can recover.
 */
export function withoutNativeImages(messages: Message[]): Message[] {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content) || !msg.content.some(isNativeImagePart)) return msg
    const parts = msg.content.filter((part) => isDict(part) && !isNativeImagePart(part)) as Record<string, unknown>[]
    const content = !parts.length ? '' : parts.length === 1 && parts[0]!.type === 'text' ? str(parts[0]!.text) : parts
    return { ...msg, content }
  })
}

/**
 * TAL-545: the image-free history is one request's projection, never the session's. The Agent hands the history it got
 * back ahead of its own rows, so each row it returned exactly as sent (`sent[i]`, stripped from `original[i]`) is swapped
 * back for the original; a row the Agent rewrote stays its own.
 */
export function withNativeImagesRestored<T extends Record<string, unknown>>(rows: T[], sent: Message[], original: Message[]): T[] {
  if (sent === original) return rows
  return rows.map((row, i) => (i < sent.length && sent[i] !== original[i] && JSON.stringify(row) === JSON.stringify(sent[i]) ? original[i] as T : row))
}
