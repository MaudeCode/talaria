import { reasoningProjection } from './reasoning-display.js'
import { groupsOf, withActivityGroups } from './activity-groups.js'
import { stripToolCallXml, TalariaActivitySchema, type ActivityGroup, type TalariaActivity } from '@maudecode/talaria-web-contracts'
import { reasoningDisclosureKey } from './reasoning-titles.js'
/**
 * Anchor activity scenes: the compacted worklog the browser settles onto an
 * assistant message (Python `_handle_session_anchor_scene`,
 * `_hydrate_anchor_activity_scenes`). Scene bodies stay in the sidecar under
 * `anchor_activity_scenes`; responses carry a tail-only transport preview.
 */
import { isDict, str } from '../util.js'
import { createHash } from 'node:crypto'
import { codexCommentary, withoutReasoningParts, hasToolUseBlocks, finalAnswerOf, agentRowKind, agentSteerText, isCompactionRow, isReasoningBlock, joinReasoning, markerKind, messageText, normalizeAssistantDisplay, normalizeUserDisplay, reasoningBlockText, reasoningFieldsText, splitDisplayText, decidedResultView, toolResultView, toolOutcome, approvalAnsweredBy, projectedOutcome, withToolCallOutcomes, withoutImageData, type ProjectedOutcome, type ToolResultView } from './merge.js'
import type { Session } from './session.js'
import { toolMessageForLimitedPayload } from './window.js'
import { decidedEditDiff, toolArgs, toolEditDiff, toolGrouping, toolName } from './tool-display.js'
import { ToolProgressSchema, type ToolProgress, type ToolEditDiff } from '@maudecode/talaria-web-contracts'
import { toolSucceeded, turnFileChanges, turnFilesRecord, withLineCounts } from './file-changes.js'
import { turnSummary } from './turn-summary.js'
import { displaySetting } from './display-settings.js'


export const ANCHOR_SCENE_MAX_BYTES = 18 * 1024 * 1024
export const ANCHOR_SCENE_MAX_ROWS = 20_000
export const ANCHOR_SCENE_PREVIEW_ROWS = 80

export function anchorSceneMessageText(message: unknown): string {
  if (!isDict(message)) return ''
  const content = message.content ?? ''
  if (Array.isArray(content)) return content.map((part) => (isDict(part) ? str(part.text || part.content || part.input_text) : str(part))).join('\n')
  return str(content)
}

export function anchorSceneCleanText(value: unknown): string {
  return str(value).split(/\s+/).filter(Boolean).join(' ').trim()
}

export function anchorSceneTextKey(value: unknown): string {
  return anchorSceneCleanText(value).toLowerCase()
}

/** Canonical JSON digest identical to Python's `json.dumps(sort_keys=True, separators=(',', ':'))`. */
export function anchorSceneMessageRefDigest(payload: Record<string, unknown>): string {
  const canonical = JSON.stringify(Object.fromEntries(Object.keys(payload).sort().map((k) => [k, payload[k]])))
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export function assistantAnchorSceneMessageRef(message: unknown): string {
  if (!isDict(message)) return ''
  const payload = {
    role: str(message.role),
    content: anchorSceneMessageText(message).split(/\s+/).filter(Boolean).join(' '),
    timestamp: message._ts ?? message.timestamp ?? '',
  }
  return anchorSceneMessageRefDigest(payload)
}

export function normalizeAnchorSceneMessageRef(ref: unknown): string {
  const text = str(ref).trim()
  if (!text) return ''
  if (/^[0-9a-fA-F]{64}$/.test(text)) return text.toLowerCase()
  let payload: unknown
  try { payload = JSON.parse(text) } catch { return text }
  if (!isDict(payload)) return text
  return anchorSceneMessageRefDigest({ role: str(payload.role), content: str(payload.content).split(/\s+/).filter(Boolean).join(' '), timestamp: payload.timestamp || '' })
}

export function anchorSceneIntOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : null
}

function textHasLongOverlap(textKey: string, finalKey: string): boolean {
  if (textKey.length < 80 || finalKey.length < 80) return false
  const [shorter, longer] = textKey.length <= finalKey.length ? [textKey, finalKey] : [finalKey, textKey]
  const window = 64
  const scanLimit = Math.min(shorter.length, 1400)
  if (scanLimit < window) return false
  for (let start = 0; start <= scanLimit - window; start += 24) {
    const chunk = shorter.slice(start, start + window).trim()
    if (chunk.length >= 48 && longer.includes(chunk)) return true
  }
  const tokens = (s: string) => new Set(s.match(/[a-z0-9_./:-]{3,}/g) ?? [])
  const a = tokens(textKey)
  const b = tokens(finalKey)
  if (a.size && b.size) {
    const common = [...a].filter((t) => b.has(t)).length
    const shorterCount = Math.min(a.size, b.size)
    if (shorterCount >= 3 && common >= Math.min(5, shorterCount) && common / shorterCount >= 0.5) return true
  }
  const compact = (s: string) => s.replace(/[\s`*_#|[\](){}<>.,;:!?，。；：！？、/\\-]+/g, '')
  const tc = compact(textKey)
  const fc = compact(finalKey)
  if (tc.length >= 40 && fc.length >= 40) {
    const grams = (s: string) => { const g = new Set<string>(); for (let i = 0; i < s.length - 3; i += 1) g.add(s.slice(i, i + 4)); return g }
    const tg = grams(tc)
    const fg = grams(fc)
    const common = [...tg].filter((g) => fg.has(g)).length
    const shorterGrams = Math.min(tg.size, fg.size)
    if (shorterGrams && common >= 12 && common / shorterGrams >= 0.35) return true
  }
  return false
}

export function anchorSceneCandidateMatchesScene(candidate: unknown, scene: unknown): boolean {
  if (!isDict(scene)) return true
  const finalKey = anchorSceneTextKey(scene.final_answer ?? '')
  if (!finalKey) return true
  const candidateKey = anchorSceneTextKey(anchorSceneMessageText(candidate))
  if (!candidateKey) return false
  if (candidateKey === finalKey) return true
  if (finalKey.length >= 16 && candidateKey.includes(finalKey)) return true
  if (candidateKey.length >= 16 && finalKey.includes(candidateKey)) return true
  return textHasLongOverlap(candidateKey, finalKey)
}

export function sanitizeAnchorActivityScene(scene: unknown): Record<string, unknown> {
  if (!isDict(scene)) throw new Error('scene must be an object')
  if (str(scene.version) !== 'activity_scene_v1') throw new Error('scene.version must be activity_scene_v1')
  if (!Array.isArray(scene.activity_rows)) throw new Error('scene.activity_rows must be a list')
  if (scene.activity_rows.length > ANCHOR_SCENE_MAX_ROWS) throw new Error('scene.activity_rows is too large')
  const encoded = JSON.stringify(scene)
  if (Buffer.byteLength(encoded, 'utf8') > ANCHOR_SCENE_MAX_BYTES) throw new Error('scene payload is too large')
  return JSON.parse(encoded) as Record<string, unknown>
}

export function anchorSceneMessageIndexFromRequest(body: Record<string, unknown>): number | null {
  const messageIndex = anchorSceneIntOrNull(body.message_index)
  const offset = anchorSceneIntOrNull(body.message_offset)
  const windowIndex = anchorSceneIntOrNull(body.message_window_index)
  if (windowIndex !== null && offset !== null && offset > 0 && (messageIndex === null || messageIndex === windowIndex)) return windowIndex + offset
  return messageIndex
}

/** Locate the assistant message a scene belongs to: unique ref first, then the explicit index, then the last assistant. */
export function findAnchorSceneMessage(messages: unknown[], opts: { messageIndex?: number | null; messageRef?: string; scene?: unknown }): [number, Record<string, unknown>] | [null, null] {
  const normalizedRef = normalizeAnchorSceneMessageRef(opts.messageRef ?? '')
  let candidate: Record<string, unknown> | null = null
  const idx = opts.messageIndex ?? null
  if (idx !== null && idx >= 0 && idx < messages.length) {
    const maybe = messages[idx]
    if (isDict(maybe) && maybe.role === 'assistant') candidate = maybe
  }
  if (normalizedRef) {
    const matches: [number, Record<string, unknown>][] = []
    messages.forEach((m, i) => { if (isDict(m) && m.role === 'assistant' && assistantAnchorSceneMessageRef(m) === normalizedRef) matches.push([i, m]) })
    if (matches.length === 1 && matches[0] !== undefined) return matches[0]
    if (matches.length > 1) return [null, null]
    if (candidate === null) return [null, null]
  }
  if (candidate !== null && idx !== null) {
    if (normalizedRef && !anchorSceneCandidateMatchesScene(candidate, opts.scene)) return [null, null]
    return [idx, candidate]
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (isDict(m) && m.role === 'assistant') return [i, m]
  }
  return [null, null]
}

export function anchorSceneMessageTurnDuration(message: unknown): number | null {
  if (!isDict(message)) return null
  for (const key of ['_turnDuration', '_turn_duration', 'turn_duration']) {
    const v = message[key]
    if (typeof v === 'number' && v >= 0) return v
  }
  return null
}

export function anchorSceneRecords(session: Session): Record<string, unknown> {
  return isDict(session.anchor_activity_scenes) ? session.anchor_activity_scenes : {}
}

/** TAL-2340: the process a running scene's call started (its live record's), kept when a scene is built or re-read. */
const processIdOf = (tool: Record<string, unknown>): { process_id?: string } => (typeof tool.process_id === 'string' && tool.process_id ? { process_id: tool.process_id } : {})

/** `result_truncated`/`result_chars`: a limited response clipped `result`; `GET /api/session/tool-result` serves it whole. */
export interface SceneTool { progress?: ToolProgress | null; id: string; name: string; args: unknown; preview: string | null; result: unknown; result_view: ToolResultView | null; edit_diff?: ToolEditDiff; done: boolean; is_error: boolean; duration: number | null; cost_usd: number | null; result_truncated?: true; result_chars?: number | null; process_id?: string }
export interface SceneSteering { steer_id: string; consumed: boolean; submitted_at: number | null; consumed_at: number | null; phase_duration?: number | null }
/** The one scene row shape both clients render: every decoding decision is made here. */
export interface SceneRow {
  talaria_activity?: TalariaActivity
  row_id: string
  order_index: number
  role: 'prose' | 'reasoning' | 'tool' | 'steering'
  created_at?: number
  text?: string
  titles?: string[]
  /** TAL-1175: a reasoning row's segment identity, matching its live `reasoning` events; set when the scene leaves. */
  disclosure_key?: string
  tool?: SceneTool
  steering?: SceneSteering
  /** TAL-2332: the activity group, merged-run size and merged row, decided as the scene leaves (`withActivityGroups`). */
  group_id?: string
  merged_count?: number
  merged_into?: string
  /** TAL-2332: on a consumed steer, the activity of the work phase it ends, for that phase's "Worked" header. */
  phase_activity?: ActivityGroup
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const normalizedSceneRows = new WeakMap<unknown[], SceneRow[]>()

/**
 * Stored rows in durable order (numeric `order_index`, else source position), malformed rows dropped, and one explicit
 * shape per role: legacy `thinking` is `reasoning`, a tool is `done` unless still `running`, `failed`/`error` statuses
 * are errors, and steering is consumed only when marked so. A repeated row id keeps its first position, last content.
 * Normalized once per stored row list (TAL-1741): a scene read 2–3× per hydration, and again per page, shares its rows,
 * so callers copy a row before changing it.
 */
export function normalizeSceneRows(value: unknown): SceneRow[] {
  if (!Array.isArray(value)) return []
  const cached = normalizedSceneRows.get(value)
  if (cached) return cached
  const ordered = value.map((raw, index) => {
    const row = isDict(raw) ? raw : {}
    const order = typeof row.order_index === 'number' || (typeof row.order_index === 'string' && /^-?\d+$/.test(row.order_index.trim())) ? Number(row.order_index) : NaN
    return { row, index, order: Number.isFinite(order) ? order : index }
  }).sort((a, b) => a.order - b.order || a.index - b.index)
  const rows: SceneRow[] = []
  const positions = new Map<string, number>()
  const put = (row: Omit<SceneRow, 'order_index'>) => {
    const at = positions.get(row.row_id)
    const next = { ...row, order_index: 0 }
    if (at === undefined) { positions.set(row.row_id, rows.length); rows.push(next) } else rows[at] = next
  }
  for (const { row, index } of ordered) {
    const tool = isDict(row.tool) ? row.tool : {}
    const payload = isDict(row.payload) ? row.payload : {}
    const steering = isDict(row.steering) ? row.steering : {}
    const toolId = str(row.tool_call_id) || str(tool.id)
    const steerId = str(payload.steer_id) || str(steering.steer_id)
    const rowId = row.role === 'tool' && toolId ? `tool:${toolId}` : row.role === 'steering' && steerId ? `steering:${steerId}` : str(row.row_id) || `scene:${String(index)}`
    const createdAt = finite(row.created_at)
    const base = createdAt === null ? { row_id: rowId } : { row_id: rowId, created_at: createdAt }
    if (row.role === 'prose') {
      const [content, reasoning] = splitDisplayText(str(row.text))
      if (reasoning) put({ ...base, row_id: `${rowId}:thinking`, role: 'reasoning', text: reasoning, titles: [] })
      if (content.trim()) put({ ...base, role: 'prose', text: content })
    } else if (row.role === 'reasoning' || row.role === 'thinking') {
      const thinking = isDict(row.thinking) ? row.thinking : {}
      const rawTitles = Array.isArray(thinking.titles) ? thinking.titles : row.titles
      const titles = Array.isArray(rawTitles) ? rawTitles.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())) : []
      const text = stripToolCallXml(str(thinking.text) || str(row.text))
      if (text.trim() || titles.length) put({ ...base, role: 'reasoning', text, titles })
    } else if (row.role === 'steering' && str(row.text).trim()) {
      // Already-normalized rows (built or re-read scenes) keep their fields: normalizing is idempotent.
      const consumed = row.status === 'consumed' || steering.consumed === true
      const activity = TalariaActivitySchema.safeParse(row.talaria_activity ?? payload.talaria_activity).data
      put({ ...base, role: 'steering', text: activity?.summary ?? str(row.text), ...(activity ? { talaria_activity: activity } : {}), steering: { steer_id: steerId || rowId, consumed, submitted_at: finite(payload.created_at) ?? finite(steering.submitted_at), consumed_at: consumed ? finite(payload.consumed_at) ?? finite(steering.consumed_at) ?? createdAt : null, phase_duration: finite(steering.phase_duration) } })
    } else if (row.role === 'tool') {
      const status = str(row.status).toLowerCase()
      const done = typeof tool.done === 'boolean' ? tool.done : status !== 'running'
      const result = tool.result ?? tool.output ?? tool.snippet ?? null
      const editDiff = decidedEditDiff(tool.edit_diff)
      put({ ...base, role: 'tool', tool: {
        id: toolId || rowId, name: str(tool.name) || 'tool', args: tool.args ?? null, preview: str(tool.snippet) || str(tool.preview) || null,
        // A built row keeps the view its full result decided (deciding twice would unescape text kept as written); a row
        // stored without one gets it from its own result.
        result, result_view: isDict(tool.result_view) ? decidedResultView(tool.result_view) : result === null ? null : toolResultView(result, undefined, tool.name, tool.args),
        ...(tool.progress !== undefined ? { progress: done ? null : ToolProgressSchema.safeParse(tool.progress).data ?? null } : {}),
        ...(editDiff ? { edit_diff: editDiff } : {}),
        done,
        is_error: tool.is_error === true || tool.error === true || status === 'error' || status === 'failed',
        duration: finite(tool.duration), cost_usd: finite(tool.cost_usd), ...approvalAnsweredBy(tool.approval_answered_by),
        ...(tool.result_truncated === true ? { result_truncated: true as const, result_chars: finite(tool.result_chars) } : {}),
        ...processIdOf(tool),
      } })
    }
  }
  const normalized = rows.map((row, i) => ({ ...row, order_index: i }))
  normalizedSceneRows.set(value, normalized)
  return normalized
}

/**
 * The rows a client shows under "Worked": normalized, without the final answer's own prose row (it renders below).
 * TAL-1175: each reasoning row of turn `turnId` carries its segment's `disclosure_key`, counted over the whole scene so
 * every page agrees. Inline thinking (`:thinking` rows) streamed as text, not as reasoning segments, so it takes none.
 */
function transportRows(scene: Record<string, unknown>, turnId: string): SceneRow[] {
  const normalized = normalizeSceneRows(scene.activity_rows)
  const finalKey = anchorSceneCleanText(scene.final_answer)
  const at = finalKey ? normalized.findLastIndex((row) => row.role === 'prose' && anchorSceneCleanText(row.text) === finalKey) : -1
  const rows = at === -1 ? normalized : normalized.filter((_, i) => i !== at).map((row, i) => ({ ...row, order_index: i }))
  if (!turnId) return rows
  let segment = 0
  return rows.map((row) => (row.role === 'reasoning' && !row.row_id.endsWith(':thinking') ? { ...row, disclosure_key: reasoningDisclosureKey(turnId, segment++) } : row))
}

/** Tail-only transport preview of a durable scene; `expandWorklog` is the `worklog_details_expanded_default` setting. */
export function anchorActivitySceneTransportPreview(stored: Record<string, unknown>, sceneRef = '', showReasoning = true, turnId = '', expandWorklog = false): Record<string, unknown> {
  // A stored or client-posted answer leaves in the row's display shape too; its excerpt is cut from it afterwards.
  const scene = 'final_answer' in stored ? { ...stored, final_answer: splitDisplayText(str(stored.final_answer))[0] } : stored
  const preview: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(scene)) if (k !== 'activity_rows' && k !== 'final_answer_excerpt') preview[k] = structuredClone(v)
  if ('turn_duration' in scene) preview.turn_duration = finite(Number(scene.turn_duration ?? NaN))
  const { rows, groups, finalPhase } = withActivityGroups(reasoningProjection(transportRows(scene, turnId), showReasoning))
  const total = rows.length
  const offset = Math.max(0, total - ANCHOR_SCENE_PREVIEW_ROWS)
  preview.activity_rows = rows.slice(offset)
  preview.activity_groups = groupsOf(preview.activity_rows as SceneRow[], groups)
  preview.final_phase_activity = finalPhase
  preview.activity_rows_total = total
  preview.activity_rows_offset = offset
  preview.activity_rows_complete = offset === 0
  preview.activity_rows_omitted = offset
  // Over every row, not just the preview: a client settling its local steer hints must see a steer paged out of it.
  preview.has_consumed_steering = rows.some((row) => row.role === 'steering' && row.steering?.consumed === true)
  // An answer that was only thinking or tool-call markup is no answer: the turn reads as one that did not reply.
  const unanswered = preview.terminal_state === 'completed' && Boolean(str(stored.final_answer).trim()) && !str(scene.final_answer)
  if (unanswered) preview.terminal_state = 'no_response'
  if (unanswered || expandWorklog) preview.expanded_by_default = worklogExpandedByDefault(str(preview.terminal_state), total, { expandAll: expandWorklog })
  if (sceneRef) preview.activity_scene_ref = sceneRef
  return preview
}

/** Terminal outcomes whose "Worked" disclosure opens by default, so readable partial work is not hidden. */
const EXPANDED_OUTCOMES = new Set(['error', 'no_response', 'degraded', 'connection_lost', 'tool_limit_reached', 'compression_exhausted'])

/**
 * Whether a turn's "Worked" opens by default: always under the `worklog_details_expanded_default` setting (`expandAll`,
 * TAL-2149), else while it runs, when it holds a result the user must see (`mustShow`), or when its outcome leaves
 * readable partial work. A person's own open or close still wins on the client.
 */
function worklogExpandedByDefault(terminalState: string, rowCount: number, opts: { expandAll?: boolean; mustShow?: boolean } = {}): boolean {
  return opts.expandAll === true || terminalState === 'running' || opts.mustShow === true || (EXPANDED_OUTCOMES.has(terminalState) && rowCount > 0)
}

const isHiddenAssistant = (m: Record<string, unknown>): boolean => m.role === 'assistant' && agentRowKind(m) === 'hidden'
const hasToolCalls = (m: Record<string, unknown>): boolean => (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) || hasToolUseBlocks(m)

/** TAL-1810: what a hidden assistant row (a held turn's text the user never got) adds to its scene: its tool calls alone. */
function hiddenRowToolCalls(m: Record<string, unknown>): Record<string, unknown> {
  return { role: m.role, message_id: m.message_id, id: m.id, timestamp: m.timestamp, tool_calls: m.tool_calls, content: Array.isArray(m.content) ? m.content.filter((part) => isDict(part) && part.type === 'tool_use') : '' }
}

/** The turn's assistant rows that can be its reply; a hidden row never is, so no scene settles on or answers from one. */
const replyRows = (turn: [Record<string, unknown>, number][]): [Record<string, unknown>, number][] => turn.filter(([m]) => m.role === 'assistant' && !isHiddenAssistant(m))

/** The turn's outcome: an explicit terminal state, else its error row's kind, else whether it answered. */
export function terminalStateOf(last: Record<string, unknown>, finalAnswer: string): string {
  const label = str(last.provider_details_label)
  const errorState = last._error === true ? (label === 'Cancellation details' ? 'cancelled' : label === 'Interruption details' ? 'interrupted' : 'error') : ''
  return str(last.terminal_state) || str(last._terminal_state) || (last._max_iteration_summary_fallback === true ? 'tool_limit_reached' : '') || errorState || (finalAnswer.trim() ? 'completed' : 'no_response')
}

/** Each tool call's reply row by call id: `tool` rows, and Anthropic-style `tool_result` blocks in a user row's content. */
export function toolReplies(messages: unknown[]): Map<string, Record<string, unknown>> {
  const results = new Map<string, Record<string, unknown>>()
  for (const m of messages) {
    if (!isDict(m)) continue
    if (m.role === 'tool') results.set(str(m.tool_call_id) || str(m.tool_use_id), m)
    else if (m.role === 'user' && Array.isArray(m.content)) {
      for (const part of m.content) {
        if (isDict(part) && part.type === 'tool_result' && str(part.tool_use_id)) {
          results.set(str(part.tool_use_id), { role: 'tool', tool_use_id: part.tool_use_id, content: part.content ?? '', is_error: part.is_error === true })
        }
      }
    }
  }
  return results
}

/** One tool call's whole result: its text as a full scene row shows it and its uncapped view; null when no reply carries that id. */
export function fullToolResult(messages: unknown[], toolCallId: string): { result: string; result_view: ToolResultView } | null {
  const reply = toolCallId ? toolReplies(messages).get(toolCallId) : undefined
  const call = calledTool(messages, toolCallId)
  return reply ? { result: messageText(reply.content), result_view: toolResultView(reply.content, Infinity, call && toolName(call), call && toolArgs(call)) } : null
}

/** TAL-2322: the call with this id, from an assistant row's `tool_calls` or `tool_use` blocks, so its whole result shows as its capped one did (TAL-2323: with its arguments). */
function calledTool(messages: unknown[], toolCallId: string): Record<string, unknown> | undefined {
  for (const m of messages) {
    if (!isDict(m) || m.role !== 'assistant') continue
    const calls: unknown[] = [...(Array.isArray(m.tool_calls) ? m.tool_calls as unknown[] : []), ...(Array.isArray(m.content) ? m.content as unknown[] : [])]
    const call = calls.find((c) => isDict(c) && str(c.id) === toolCallId)
    if (isDict(call)) return call
  }
  return undefined
}

/**
 * One completed turn's presentation, built from its rows: ordered reasoning / prose / tool rows (the work that folds
 * under "Worked"), the visible final answer, the outcome, and whether "Worked" opens by default. Every decision a
 * client used to make about a settled turn is made here. A `running` turn (TAL-374) has no answer yet: every row stays
 * in the work, which renders open with no outcome.
 */
export function buildTurnScene(turn: [Record<string, unknown>, number][], opts: { clipToolResults?: boolean; running?: boolean } = {}): Record<string, unknown> | null {
  const last = replyRows(turn).at(-1)?.[0]
  if (!last) return null
  const finalAnswer = opts.running ? '' : finalAnswerOf(last)
  const results = toolReplies(turn.map(([m]) => m))
  const rows: SceneRow[] = []
  const seenTools = new Set<string>()
  const push = (row: Omit<SceneRow, 'order_index'>) => rows.push({ ...row, order_index: rows.length })
  for (const [row, index] of turn) {
    const m = isHiddenAssistant(row) ? hiddenRowToolCalls(row) : row
    const steer = isDict(m._steer) ? m._steer : null
    if (m.role === 'user' && steer) {
      // A persisted steer sits at its causal place; it ends one work phase and starts the next.
      const steerId = str(steer.steer_id) || `i${String(index)}`
      const createdAt = finite(m.timestamp)
      const activity = TalariaActivitySchema.safeParse(m._talaria_activity).data
      push({ row_id: `steering:${steerId}`, role: 'steering', text: activity?.summary ?? messageText(m.content), ...(activity ? { talaria_activity: activity } : {}), ...(createdAt === null ? {} : { created_at: createdAt }),
        steering: { steer_id: steerId, consumed: true, submitted_at: finite(steer.submitted_at), consumed_at: finite(steer.consumed_at), phase_duration: finite(steer.phase_duration) } })
      continue
    }
    if (m.role !== 'assistant') continue
    const ref = str(m.message_id ?? m.id) || `i${String(index)}`
    const createdAt = finite(m.timestamp)
    const at = createdAt === null ? {} : { created_at: createdAt }
    const commentary = codexCommentary(m)
    // Structured content with tool_use or reasoning blocks is walked in order below, so its reasoning keeps its place.
    const walked = hasToolUseBlocks(m) || (Array.isArray(m.content) && m.content.some((part) => isDict(part) && isReasoningBlock(part)))
    let reasoning = reasoningFieldsText(m)
    // TAL-1175: inline thinking a settled row folded into `reasoning` (`_inline_thinking`) stays its own `:thinking` row.
    const settledInline = str(m._inline_thinking)
    reasoning = withoutReasoningParts(reasoning, [...commentary, settledInline])
    const titles = Array.isArray(m.reasoning_titles) ? m.reasoning_titles.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())) : []
    if (reasoning || titles.length) push({ row_id: `${ref}:reasoning`, role: 'reasoning', text: reasoning, titles, ...at })
    const [prose, contentThinking] = splitDisplayText(messageText(m.content))
    const inlineThinking = joinReasoning([settledInline, contentThinking])
    if (inlineThinking) push({ row_id: `${ref}:thinking`, role: 'reasoning', text: inlineThinking, titles: [], ...at })
    const pushTool = (raw: unknown, i: number, decided: ProjectedOutcome | undefined = projectedOutcome(raw)) => {
      const call = isDict(raw) ? raw : {}
      const id = str(call.id) || str(call.call_id) || str(call.tool_call_id) || `${ref}-${String(i)}`
      if (seenTools.has(id)) return
      seenTools.add(id)
      const reply = results.get(id)
      // Full results, except in a limited response, which clips them like its raw tool rows (the full detail keeps them).
      const shown = reply && opts.clipToolResults ? toolMessageForLimitedPayload(reply) as Record<string, unknown> : reply
      // TAL-2328: without the image or binary data a result carried, which never reaches a client.
      const result = shown ? messageText(withoutImageData(shown.content)) : call.result ?? call.output ?? null
      const outcomeName = toolName(call)
      // TAL-1718: the projection (withToolCallOutcomes) already decided this exact reply unflagged; its outcome is this one.
      const reuse = reply !== undefined && decided !== undefined && !decided.flagged && decided.name === outcomeName && decided.content === reply.content && decided.display_metadata === reply.display_metadata
      // The view always comes from the full result (TAL-315), with each section capped.
      const outcome = reuse ? decided.outcome : reply ? toolOutcome(reply.content, outcomeName, false, toolArgs(call)) : null
      const resultView = outcome ? { ...outcome.result_view } : isDict(call.result_view) ? call.result_view as ToolResultView : null
      // TAL-331: a clipped result or a capped section is flagged, so a client can fetch the whole from `/api/session/tool-result`.
      const clipped = shown?._content_truncated === true || outcome?.capped === true
      const name = outcomeName || 'tool'
      // TAL-448: a file edit's change, likewise from the full result.
      const editDiff = reuse ? decided.edit_diff : reply ? toolEditDiff(name, reply.content, reply.display_metadata) : decidedEditDiff(call.edit_diff)
      push({ row_id: `tool:${id}`, role: 'tool', ...at, tool: {
        id, name, args: toolArgs(call),
        ...(call.progress !== undefined ? { progress: call.done === false ? ToolProgressSchema.safeParse(call.progress).data ?? null : null } : {}),
        preview: str(call.preview) || null, result, result_view: resultView, ...(editDiff ? { edit_diff: editDiff } : {}), done: typeof call.done === 'boolean' ? call.done : true,
        is_error: call.is_error === true || reply?.is_error === true, duration: finite(call.duration), cost_usd: finite(call.cost_usd), ...approvalAnsweredBy(call.approval_answered_by),
        ...(clipped && reply ? { result_truncated: true as const, result_chars: messageText(reply.content).length } : {}),
        ...processIdOf(call),
      } })
    }
    if (walked) {
      // Text, reasoning and tool_use blocks stay in the order the model wrote them. The final reply's text is its answer,
      // so there only its reasoning is emitted.
      const answering = m === last && Boolean(finalAnswer.trim())
      let chunk: unknown[] = []
      const flush = () => {
        if (answering) { chunk = []; return }
        const text = splitDisplayText(messageText(chunk))[0]
        if (text.trim()) push({ row_id: rows.some((r) => r.row_id === `${ref}:prose`) ? `${ref}:prose:${String(rows.length)}` : `${ref}:prose`, role: 'prose', text, ...at })
        chunk = []
      }
      for (const [i, part] of (m.content as unknown[]).entries()) {
        if (isDict(part) && isReasoningBlock(part)) {
          flush()
          const text = stripToolCallXml(reasoningBlockText(part)).trim()
          if (text) push({ row_id: `${ref}:reasoning:${String(i)}`, role: 'reasoning', text, titles: [], ...at })
          continue
        }
        if (!isDict(part) || part.type !== 'tool_use') { chunk.push(part); continue }
        flush()
        // The server's projection of this call (withToolCallOutcomes) carries its outcome.
        const projected = (Array.isArray(m.tool_calls) ? m.tool_calls as unknown[] : []).find((call) => isDict(call) && str(call.id) === str(part.id))
        pushTool({ ...(isDict(projected) ? projected : {}), id: part.id, name: part.name, args: part.input ?? null }, i, projectedOutcome(projected))
      }
      flush()
      // A call only the session-level list recorded follows the model's own blocks.
      for (const [i, call] of (Array.isArray(m.tool_calls) ? m.tool_calls : []).entries()) pushTool(call, i)
      continue
    }
    // TAL-1810: commentary a held turn withheld stays out of the reasoning above and never shows as prose.
    const shownCommentary = isDict(m.display_metadata) && m.display_metadata.commentary_withheld ? [] : commentary
    const text = prose.trim() ? prose : shownCommentary.join('\n\n')
    if (m !== last || !finalAnswer.trim()) { if (text.trim()) push({ row_id: `${ref}:prose`, role: 'prose', text, ...at }) }
    for (const [i, call] of (Array.isArray(m.tool_calls) ? m.tool_calls : []).entries()) pushTool(call, i)
  }
  const terminalState = opts.running ? 'running' : terminalStateOf(last, finalAnswer)
  const files = turnFilesRecord(last._turn_files)
  return {
    version: 'activity_scene_v1', activity_rows: rows, final_answer: finalAnswer, terminal_state: terminalState,
    expanded_by_default: worklogExpandedByDefault(terminalState, rows.length, { mustShow: rows.some((row) => Boolean(row.tool?.result_view?.outbound_draft ?? row.tool?.result_view?.proposal ?? row.tool?.result_view?.block ?? row.tool?.result_view?.terminal ?? (displaySetting('inline_tool_media') && row.tool?.result_view?.media?.length)) || Boolean(row.tool?.result_view?.rows && toolGrouping(row.tool.name).card)) }), turn_duration: anchorSceneMessageTurnDuration(last),
    file_changes: withLineCounts(turnFileChanges(rows.filter(toolSucceeded)), files), ...(files?.base_revision ? { base_revision: files.base_revision } : {}),
    turn_summary: displaySetting('turn_summary') ? turnSummary(rows) : [],
    ...(typeof last._final_phase_duration === 'number' ? { final_phase_duration: last._final_phase_duration } : {}),
  }
}

/** TAL-2637: a settling turn's reply row, where its scene reads `_turn_files`, and the paths that scene attributes to it. */
export function turnFileTargets(messages: unknown[], turnId: string): { reply: Record<string, unknown>; paths: string[] } | null {
  const turn = turnsOf(messages).get(turnId)
  const reply = turn ? replyRows(turn).at(-1)?.[0] : undefined
  if (!turn || !reply) return null
  const changes = (buildTurnScene(turn)?.file_changes ?? []) as { path: string }[]
  return { reply, paths: changes.map((change) => change.path) }
}

/**
 * A settled turn's outcome by the scene's rules, so its `done` frame reports what the settled scene then shows. TAL-1718:
 * that depends only on the turn's reply row, so it is read from that row alone (the rows `turnsOf` and `replyRows` keep).
 */
export function turnTerminalState(messages: unknown[], turnId: string): string {
  const reply = turnReplyRow(messages, turnId)
  return reply ? terminalStateOf(reply, finalAnswerOf(reply)) : 'no_response'
}

/** TAL-3085: a settled turn's final answer as the voice speaks it (audio tags kept); '' when it ended without one. */
export function turnSpokenAnswer(messages: unknown[], turnId: string): string {
  const reply = turnReplyRow(messages, turnId)
  return reply ? finalAnswerOf(reply, { spoken: true }).trim() : ''
}

/** The turn's reply row: its last assistant row that is no Agent, compaction or marker row. */
function turnReplyRow(messages: unknown[], turnId: string): Record<string, unknown> | null {
  for (let i = turnId ? messages.length - 1 : -1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!isDict(m) || m.role !== 'assistant' || str(m._turn_id) !== turnId || agentRowKind(m) || isCompactionRow(m) || markerKind(m)) continue
    return m
  }
  return null
}

/**
 * A stored scene keeps its rows; the final answer it predates comes from its turn by the same rule, except after a
 * consumed steer (the reply then answers the steer, so the last row is not promoted).
 */
function withStoredFinalAnswer(scene: Record<string, unknown>, built: Record<string, unknown> | null): Record<string, unknown> {
  if (!built || str(scene.final_answer).trim()) return scene
  // An explicit empty answer, so no client takes the reply that answered the steer for the missing field's fallback.
  if (normalizeSceneRows(scene.activity_rows).some((row) => row.steering?.consumed === true)) return { ...scene, final_answer: '' }
  return { ...scene, final_answer: built.final_answer }
}

/**
 * TAL-331: a stored scene's tool rows take the clip flag its rebuilt turn computed, so a capped row of a scene stored
 * before the flag existed still offers the whole result, and only for a call whose reply the transcript holds.
 */
function withBuiltToolFlags(rows: unknown, built: Record<string, unknown> | null): SceneRow[] {
  const flags = new Map(normalizeSceneRows(built?.activity_rows).flatMap((row) => (row.tool?.result_truncated ? [[row.row_id, row.tool.result_chars ?? null] as const] : [])))
  return (rows as SceneRow[]).map((row) => {
    // oxlint-disable-next-line typescript/prefer-optional-chain -- `row.tool?.result_truncated` would drop the missing-tool guard.
    if (!row.tool || row.tool.result_truncated || !flags.has(row.row_id)) return row
    return { ...row, tool: { ...row.tool, result_truncated: true as const, result_chars: flags.get(row.row_id) ?? null } }
  })
}

/** The outcome fields a stored scene predates, from its turn by the same rules as a built one, and the turn's file changes and summary (TAL-2339). */
function withStoredOutcome(preview: Record<string, unknown>, built: Record<string, unknown> | null): Record<string, unknown> {
  // Always the turn's own: a stored scene is client-posted, so its rows never decide what the turn changed.
  const next: Record<string, unknown> = { ...preview, file_changes: built?.file_changes ?? [], turn_summary: built?.turn_summary ?? [], activity_rows: withBuiltToolFlags(preview.activity_rows, built) }
  delete next.base_revision
  if (built?.base_revision) next.base_revision = built.base_revision
  // Only an explicit outcome carries over from the turn; answered or not follows the scene's own final answer.
  const explicit = str(built?.terminal_state)
  if (!str(next.terminal_state)) next.terminal_state = explicit && explicit !== 'completed' && explicit !== 'no_response' ? explicit : str(next.final_answer).trim() ? 'completed' : 'no_response'
  if (typeof next.expanded_by_default !== 'boolean') next.expanded_by_default = worklogExpandedByDefault(str(next.terminal_state), Number(next.activity_rows_total))
  return next
}

/**
 * Rows of the full transcript grouped by `_turn_id` (see withTurnIds), with their absolute indexes. Marker rows render as
 * their own cards, and the Agent's notice and hidden assistant rows are no reply (TAL-815), so no scene is built from or
 * attached to one. TAL-1810: a hidden row that made tool calls stays, for those calls (see replyRows).
 */
export function turnsOf(messages: unknown[]): Map<string, [Record<string, unknown>, number][]> {
  const turns = new Map<string, [Record<string, unknown>, number][]>()
  messages.forEach((m, index) => {
    if (!isDict(m) || markerKind(m) || isCompactionRow(m) || (m.role === 'assistant' && agentRowKind(m) && !(isHiddenAssistant(m) && hasToolCalls(m)))) return
    const id = str(m._turn_id)
    if (!id) return
    const rows = turns.get(id) ?? []
    rows.push([m, index])
    turns.set(id, rows)
  })
  return turns
}

interface SceneLookup { byRef: Map<string, Record<string, unknown>>; byIndex: Map<number, Record<string, unknown>>; refCounts: Pick<Map<string, number>, 'get'> }

/** The stored record for a message (`ref` is its content ref): a unique content ref first, then its absolute index when the content agrees. */
function storedRecordFor(message: Record<string, unknown>, ref: string, index: number, lookup: SceneLookup): Record<string, unknown> | undefined {
  const record = (lookup.refCounts.get(ref) ?? 0) <= 1 ? lookup.byRef.get(ref) : undefined
  if (record) return record
  const candidate = lookup.byIndex.get(index)
  return candidate && anchorSceneCandidateMatchesScene(message, candidate.scene ?? {}) ? candidate : undefined
}

/**
 * Stored records by content ref and by index. Ref counts over the transcript hash every assistant row, so a window that
 * already counted them (the prefix index) supplies its own, and no record at all needs none; `null` says skip lookups.
 */
function sceneLookup(messages: unknown[], records: Record<string, unknown>, refCounts?: Pick<Map<string, number>, 'get'>): SceneLookup | null {
  const byRef = new Map<string, Record<string, unknown>>()
  const byIndex = new Map<number, Record<string, unknown>>()
  for (const [key, record] of Object.entries(records)) {
    if (!isDict(record) || !isDict(record.scene)) continue
    const ref = str(record.message_ref || key)
    if (ref) byRef.set(ref, record)
    const idx = anchorSceneIntOrNull(record.message_index)
    if (idx !== null) byIndex.set(idx, record)
  }
  if (!byRef.size && !byIndex.size) return null
  if (refCounts) return { byRef, byIndex, refCounts }
  const counts = new Map<string, number>()
  for (const m of messages) {
    if (isDict(m) && m.role === 'assistant') {
      const r = assistantAnchorSceneMessageRef(m)
      if (r) counts.set(r, (counts.get(r) ?? 0) + 1)
    }
  }
  return { byRef, byIndex, refCounts: counts }
}

/**
 * Attach every completed turn's scene preview to its last assistant row, over the full `_turn_id`-stamped transcript
 * (before any window, so every window agrees). A stored scene wins and is completed with the turn's outcome fields; a
 * turn without one gets a built scene. The running turn (`activeTurnId`) gets none, because the live stream replays and
 * renders it, unless `runningScene` says its run has no journal to replay (TAL-374): its persisted rows then ship as an
 * open `running` scene that the live rows continue.
 * Before display excerpts are derived, user rows lose recalled-memory fences and assistant rows leave in their
 * one display shape, after each scene is built from the stored rows.
 */
export function hydrateAnchorActivityScenes(messages: unknown[], records: Record<string, unknown>, opts: { activeTurnId?: string | null; runningScene?: boolean; clipToolResults?: boolean; baseIndex?: number; refCounts?: Pick<Map<string, number>, 'get'>; showReasoning?: boolean; expandWorklog?: boolean } = {}): unknown[] {
  if (!messages.length) return messages
  const lookup = sceneLookup(messages, records, opts.refCounts)
  // Any scene carried inline leaves in the one normalized shape, even off a turn's last row.
  const out = messages.map((m) => (isDict(m) && isDict(m._anchor_activity_scene) ? { ...m, _anchor_activity_scene: anchorActivitySceneTransportPreview(m._anchor_activity_scene, str(m._anchor_activity_scene.activity_scene_ref), opts.showReasoning, str(m._turn_id), opts.expandWorklog) } : m))
  for (const [turnId, turn] of turnsOf(messages)) {
    const running = Boolean(opts.activeTurnId) && turnId === opts.activeTurnId
    if (running && opts.runningScene !== true) continue
    const lastEntry = replyRows(turn).at(-1)
    if (!lastEntry) continue
    const [message, index] = lastEntry
    const absoluteTurn: [Record<string, unknown>, number][] = opts.baseIndex ? turn.map(([m, i]) => [m, i + opts.baseIndex!]) : turn
    const built = buildTurnScene(absoluteTurn, { clipToolResults: opts.clipToolResults === true, running })
    // The turn's content ref, hashed at most once: the record lookup key and the scene ref the client pages by.
    let messageRef: string | undefined
    const refOf = (): string => (messageRef ??= assistantAnchorSceneMessageRef(message))
    const record = running || !lookup ? undefined : storedRecordFor(message, refOf(), index + (opts.baseIndex ?? 0), lookup)
    const inline = running ? undefined : message._anchor_activity_scene
    const next: Record<string, unknown> = { ...message }
    if (record && isDict(record.scene)) {
      next._anchor_activity_scene = withStoredOutcome(anchorActivitySceneTransportPreview(withStoredFinalAnswer(record.scene, built), str(record.message_ref) || refOf(), opts.showReasoning, turnId, opts.expandWorklog), built)
      if (record.stream_id) next._anchor_stream_id = str(record.stream_id)
    } else if (isDict(inline)) {
      next._anchor_activity_scene = withStoredOutcome(anchorActivitySceneTransportPreview(withStoredFinalAnswer(inline, built), str(inline.activity_scene_ref), opts.showReasoning, turnId, opts.expandWorklog), built)
    } else if (built) {
      next._anchor_activity_scene = anchorActivitySceneTransportPreview(built, refOf(), opts.showReasoning, turnId, opts.expandWorklog)
    }
    out[index] = next
  }
  return out.map((message) => normalizeUserDisplay(normalizeAssistantDisplay(message)))
}

/** Persist a settled scene onto a session (the POST body semantics). Returns the placement. */
export function storeAnchorScene(session: Session, body: Record<string, unknown>, now: number): { message_index: number; message_ref: string } | null {
  const scene = sanitizeAnchorActivityScene(body.scene)
  const [idx, message] = findAnchorSceneMessage(session.messages, { messageIndex: anchorSceneMessageIndexFromRequest(body), messageRef: str(body.message_ref), scene })
  if (message === null || idx === null) return null
  if (scene.turn_duration === null || scene.turn_duration === undefined) {
    const duration = anchorSceneMessageTurnDuration(message)
    if (duration !== null) scene.turn_duration = duration
  }
  const ref = assistantAnchorSceneMessageRef(message)
  let records: Record<string, unknown> = { ...anchorSceneRecords(session) }
  records[ref || `index:${idx}`] = { version: 'anchor_activity_scene_record_v1', message_index: idx, message_ref: ref, stream_id: str(body.stream_id), scene, updated_at: now }
  if (Object.keys(records).length > 256) {
    const ordered = Object.entries(records).sort((a, b) => Number((isDict(a[1]) ? a[1].updated_at : 0) ?? 0) - Number((isDict(b[1]) ? b[1].updated_at : 0) ?? 0))
    records = Object.fromEntries(ordered.slice(-256))
  }
  session.anchor_activity_scenes = records
  return { message_index: idx, message_ref: ref }
}

/**
 * TAL-1718: one turn's rows (`turnsOf`) with their tool calls' outcomes (withToolCallOutcomes), projected over the turn's
 * own span of the transcript only. A turn's calls and their replies sit inside its span, and the session-level list is
 * matched by absolute index, so the rows equal those of a whole-transcript projection.
 */
function projectedTurn(transcript: unknown[], turnId: string, session: Session): [Record<string, unknown>, number][] | undefined {
  let start = -1
  let end = -1
  transcript.forEach((m, i) => {
    if (!isDict(m) || str(m._turn_id) !== turnId) return
    if (start < 0) start = i
    end = i
  })
  if (start < 0) return undefined
  const span = withToolCallOutcomes(transcript.slice(start, end + 1), session.tool_calls ?? [], session.active_stream_id ?? null, start)
  return turnsOf(span).get(turnId)?.map(([m, i]) => [m, i + start])
}

/** Page through one stored scene's rows (the GET semantics); `transcript` is `_turn_id`-stamped, without call outcomes. */
export function readAnchorSceneRows(session: Session, query: { messageRef: string; messageIndex: number | null; before: number | null; limit: number | null }, transcript: unknown[] = [], showReasoning = true): Record<string, unknown> | null {
  const records = anchorSceneRecords(session)
  let record: Record<string, unknown> | null = null
  if (query.messageRef) {
    const direct = records[query.messageRef]
    if (isDict(direct)) record = direct
    else {
      for (const [key, candidate] of Object.entries(records)) {
        if (isDict(candidate) && normalizeAnchorSceneMessageRef(candidate.message_ref || key) === query.messageRef) { record = candidate; break }
      }
    }
  }
  if (!record && query.messageIndex !== null) {
    for (const candidate of Object.values(records)) {
      if (isDict(candidate) && anchorSceneIntOrNull(candidate.message_index) === query.messageIndex) { record = candidate; break }
    }
  }
  // The turn that ends at the requested message: its built scene, or the one that completes a stored scene.
  const matches = transcript.map((m, i) => [m, i] as const).filter(([m, i]) => isDict(m) && m.role === 'assistant' && (query.messageRef ? assistantAnchorSceneMessageRef(m) === query.messageRef : i === query.messageIndex))
  const target = matches.length === 1 ? matches[0] : matches.find(([, i]) => i === query.messageIndex)
  const turnId = target && isDict(target[0]) ? str(target[0]._turn_id) : ''
  const turn = turnId ? projectedTurn(transcript, turnId, session) : undefined
  const built = turn ? buildTurnScene(turn) : null
  const stored = record && isDict(record.scene) ? withStoredFinalAnswer(record.scene, built) : null
  const scene = stored ?? built
  const sceneRef = record ? str(record.message_ref || query.messageRef) : query.messageRef
  if (!scene || !Array.isArray(scene.activity_rows)) return null
  const { rows, groups } = withActivityGroups(reasoningProjection(stored ? withBuiltToolFlags(transportRows(scene, turnId), built) : transportRows(scene, turnId), showReasoning))
  const total = rows.length
  const before = Math.max(0, Math.min(total, query.before ?? total))
  const limit = Math.max(1, Math.min(200, query.limit ?? 80))
  const start = Math.max(0, before - limit)
  const page = rows.slice(start, before)
  return { scene_ref: sceneRef, rows: page, activity_groups: groupsOf(page, groups), start, end: before, total, complete: start === 0 }
}

/** Where a turn walk stands after a row: its turn, and whether the reply before it stopped with only hidden rows since. */
export interface TurnCursor { readonly id: string; readonly stopped: boolean }
export const TURN_START: TurnCursor = { id: 'legacy:start', stopped: false }

/**
 * A turn opens at a user message the reader sees (text or attachments), and at a hidden prompt the Agent wrote (goal
 * control, inline-preview decisions, kickoffs; TAL-3232) unless it is a `[System:` recovery nudge or continues a
 * `stopped` reply, as Desktop's `startsHiddenTurn` decides. Marker rows, steers and the Agent's other hidden rows do not.
 */
export function opensTurn(m: Record<string, unknown>, stopped = false): boolean {
  if (m.role !== 'user' || markerKind(m) || isDict(m._steer)) return false
  if (m.display_kind === 'hidden') return !stopped && !/^\s*\[System:/.test(messageText(m.content))
  if (agentRowKind(m)) return false
  return messageText(m.content).trim() !== '' || (Array.isArray(m.attachments) && m.attachments.length > 0)
}

/** Shared turn boundary for full builds, the revision index and completion alerts. */
export function nextTurn(message: Record<string, unknown>, index: number, cursor: TurnCursor): TurnCursor {
  const id = str(message._turn_id) || (agentSteerText(message) === null && opensTurn(message, cursor.stopped) ? `legacy:${index}` : cursor.id)
  // A stopped mark lasts through hidden rows only: other output, or a row the reader sees, stands between (Desktop's `stoppedBubble`).
  const stopped = (isDict(message.display_metadata) && message.display_metadata.interrupted === true) || (cursor.stopped && message.display_kind === 'hidden')
  return { id, stopped }
}

/**
 * Every message leaves the server with a `_turn_id`. A turn stamps its rows with its stream id; rows written before
 * that (older files, state.db/CLI rows) take `legacy:<index of their opening user row>`, or `legacy:start`, computed
 * over the full transcript so a window boundary never changes a key. Returns copies; stored rows are untouched.
 */
export function withTurnIds<T>(messages: T[], baseIndex = 0, initialTurn = TURN_START): T[] {
  let current = initialTurn
  return messages.map((raw, index) => {
    if (!isDict(raw)) return raw
    // The Agent's own record of a delivered steer shows as the steer it is, inside its turn, never as a prompt.
    const agentSteer = agentSteerText(raw)
    const m = agentSteer === null ? raw : { ...raw, content: agentSteer, _steer: { steer_id: `agent:${String(baseIndex + index)}` } }
    current = nextTurn(m, baseIndex + index, current)
    if (str(m._turn_id)) return m
    return { ...m, _turn_id: current.id }
  })
}
