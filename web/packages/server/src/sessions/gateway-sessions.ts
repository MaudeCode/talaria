import { PERSISTENT_REASONING_EFFORT, persistentRejectionMessage, pickerEfforts, validReasoningEffort } from '../config/agent-config.js'
import { applyPlanGauge } from './session.js'
import { reasoningProjection } from './reasoning-display.js'
import { CHECKPOINT_DIFF_MAX_BYTES, HandoffRefusalSchema, stripToolCallXml, PromptCacheDeadlineSchema, ReactionEmojiSchema, unavailableContextDetail, type ReactionState, type MessageReactionView, type CheckpointDiff, type SessionActivityPhase, type ContextDetail, type ApprovalInstructionOutcome } from '@maudecode/talaria-web-contracts'
import { checkpointDiffFiles } from '../workspace/rollback.js'
/** One native-owner seam. Talaria observes its history and never settles it into a local Session. */
import type { QueueAdmissionFence } from './admission.js'
import type { StartupTiming } from '../startup-timing.js'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ConnectorOperationSnapshotSchema, GatewayApprovalModeSchema, OWNER_EXPORT_MAX_BYTES, SessionNoticeSchema, GatewayClarifyBatchSchema, GatewaySessionResultSchema, type ConnectorOperationSnapshot, type ConnectorOperationView, type GatewayApprovalMode, type OwnerReasoning, type ClarifyAnswers, type ClarifyStep, type ExecutionModes, type GatewayClarifyBatch, type GatewayCreateParams, type GatewaySessionParams, type GatewaySessionResult, type GatewaySnapshot, type OwnerAttachment, type ModelChange, type OwnerWork, type SessionHandoff, type SessionHandoffRequest } from '@maudecode/talaria-web-contracts'
import type { SidecarLike, StreamFrame } from '../sidecar/client.js'
import type { SidecarResult } from '@maudecode/talaria-web-contracts/sidecar'
import { QUICK_COMMAND_CATEGORY, QUICK_COMMAND_OWNER_MESSAGE } from '../tools/commands.js'
import { redactNestedMessageContainers, publicToolFrame, redactString } from '../redact.js'
import { isDict, keepRecent, str } from '../util.js'
import { agentMessageId, ensureMessageIds, transcriptRevision } from './transcript-row.js'
import { CHILD_CANCELLED, CHILD_QUEUED, taskView, taskTitle, isTerminal, startsBackgroundWork, type BackgroundTaskStore, type Receipt } from './background-tasks.js'
import type { BackgroundTask, BackgroundTaskResult, PathCompletions, SideLaunch } from '@maudecode/talaria-web-contracts'
import { PendingPrompts } from './pending.js'
import { OWNER_IMAGE_MIMES, ownerImages } from './owner-images.js'
import { wrapExportHtml, renderSessionHtml, renderSessionMarkdown } from './export.js'
import { approvalAllows, approvalInclude, clarifyReply } from './pending.js'
import type { SessionGateReads, SessionService } from './service.js'
import { HttpFailure, refuseClosedClient, staleCursor } from './service.js'
import type { SessionChannels, StreamRegistry } from './streams.js'
import { SessionNotices } from './notices.js'
import type { RunJournal, RunJournalWriter } from './journal.js'
import { SessionEventBus } from './events.js'
import { callStarts, messageCountsAsRenderable, messagesForLimitedPayload, pageEnd, transcriptPage, withPageCursor, type PageBefore } from './window.js'
import { compactionRow, isCompactionRow, messageText, pendingUserRow, withDisplayText, withUserImageNotes } from './merge.js'
import { withTurnIds } from './anchor.js'
import { TalariaActivitySchema, type TalariaActivity } from '@maudecode/talaria-web-contracts'
import type { DocumentBackend } from './storage/backend.js'
import { updateDocument } from './storage/document.js'
import { ReasoningTitleTracker, reasoningEventPayload } from './reasoning-titles.js'
import { LiveActivityGroups } from './activity-groups.js'
import { CANONICAL_READ_ONLY_REASON, WEB_DIAGNOSTIC_REQUEST_PREFIX } from './state-db.js'
import { toolProgress } from './tool-display.js'
import { outsideWorkspace, pathCompletionItems, pathCompletionWord } from './path-completion.js'
import { deriveTodoState, normalizeTodoSnapshot, type PlanProgress } from './todo.js'
import { catalogNames, moveRequiresOwner, offeredMove, ownerConnection, settledConnection, type ConnectorMove } from '../tools/connectors.js'
import type { OwnerCompletionRun } from './notify/alerts.js'
import { AudioTagStream } from './audio-tags.js'

type Row = Record<string, unknown>
interface Target { sid: string; profile: string; home: string; key: string }
/** An owner clarify batch and the question ids the owner still waits on, from its last `clarify.lock` reply. */
type Batch = GatewayClarifyBatch & { remaining: string[] }
interface Watch { stream: string; controller: AbortController; snapshot: GatewaySnapshot; batch: Batch | null; restarting: boolean; reconcile?: () => void }
/** The attach-only transport outlives individual run projections while a viewer holds it. */
interface Observation { controller: AbortController; snapshot: GatewaySnapshot; todoSequence: number; connectionSequence: number; cacheSequence: number; infoSequence: number; cacheHint: number | undefined; cacheCold: boolean; replaying: boolean; completion: StreamFrame | null; listeners: Set<(frame: StreamFrame, parsed?: GatewaySessionResult) => void>; leases: number; ended: Promise<GatewaySessionResult>; ready: Promise<boolean>; sideResults: Map<string, { sequence: number; text: string }> }

const SESSION_INFO_KEYS = [
  'title', 'model', 'cwd', 'source', 'provider', 'config_warning',
  'reasoning_effort', 'reasoning_effort_wire', 'terminal_backend', 'approval_mode',
] as const

function normalizeTerminalBackend(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return normalized || undefined
}

function normalizeApprovalMode(value: unknown): GatewayApprovalMode | undefined {
  if (typeof value !== 'string') return undefined
  return GatewayApprovalModeSchema.safeParse(value.trim().toLowerCase()).data
}

/**
 * TAL-3118: apply a local `session.info` push (`publish_local_session_info`, which omits `authority_epoch` and
 * `running`/`pending`) to `snapshot.info` without touching turn/CAS state. Fences session, replay epoch, optional
 * outer authority epoch, execution generation, and sequence monotonicity.
 */
function mergeLocalSessionInfo(snap: GatewaySnapshot, targetSid: string, event: Row, data: Row, minSeq: number): GatewaySnapshot | null {
  if (event.session_id !== undefined && event.session_id !== targetSid) return null
  if (event.replay_epoch !== undefined && event.replay_epoch !== snap.replay_epoch) return null
  if (event.authority_epoch !== undefined && event.authority_epoch !== snap.authority_epoch) return null
  if (data.execution_generation !== undefined && (!Number.isSafeInteger(data.execution_generation) || Number(data.execution_generation) < snap.execution_generation)) return null
  if (Number.isSafeInteger(event.seq) && Number(event.seq) <= minSeq) return null
  const patch: Row = {}
  let found = false
  for (const key of SESSION_INFO_KEYS) {
    if (Object.hasOwn(data, key)) { patch[key] = data[key]; found = true }
  }
  return found ? { ...snap, info: { ...snap.info, ...patch } } : null
}

const ownerStreamPrefix = (home: string): string => `owner-${createHash('sha256').update(home).digest('hex').slice(0, 16)}-`
const ownerStateId = (identity: string): string => `owner-${createHash('sha256').update(identity).digest('hex')}`
/** The scope remains verifiable after a server restart, before a journal lookup or stream subscription. */
export const gatewayStreamVisible = (stream: string, home: string): boolean => !stream.startsWith('owner-') || stream.startsWith(ownerStreamPrefix(home))

type Unavailable = NonNullable<ExecutionModes['modes'][number]['reason']>
/** The server's one classification of why an owner cannot start a diagnostic chat; clients word the code. */
function unavailableReason(result: GatewaySessionResult): Unavailable {
  if (result.state === 'stopped') return 'gateway_stopped'
  if (result.reason === 'served_profile_sessions_unavailable') return 'served_profile'
  if (result.state === 'incompatible') return 'agent_unsupported'
  return 'gateway_unavailable'
}

/** A preview can be absent in a valid native receipt; only original nonblank text can become a retry draft. */
function retryText(admission: GatewaySnapshot['pending'][number]): string | null {
  const text = admission.text
  return typeof text === 'string' && text.trim() ? text : null
}

/** Steering belongs to the current turn; it must never replace that turn's transcript anchor. */
const runningAdmission = (snapshot: GatewaySnapshot) => snapshot.pending.find((p) => p.status === 'started' && !p.steering)
/** TAL-2817: a snapshot's rows in the resume shape. A chat past one resume reply ships its stored rows, which name no admission. */
const attachRows = (snapshot: GatewaySnapshot): Row[] => snapshot.stored_rows ? storedRows(snapshot.messages) : snapshot.messages

/** A row shown before its owner stored it: the id it was shown under, and what tells its stored row. */
interface UnstoredRow { id: string; role: string; text: string }
/** TAL-3595: a chat's rows as shown so far: the newest stored one, the ids stored rows were first shown under, and the unstored. */
interface OwnerRowIds { seen: number; stored: Record<string, string>; unstored: UnstoredRow[] }
/** TAL-3595: unstored rows one chat keeps; one that an undo or a refusal dropped leaves as newer ones come. */
const UNSTORED_ROWS = 50

/**
 * TAL-3595: the `message_id` of each of an owner's `rows`, and whether they hold the running `prompt`. The owner names a
 * row only once it is stored, by its row id, so a row shown before that (the prompt, by its admission id; output, by a
 * random one) passes its id to the first new stored row with its role and text, or for a prompt the owner rewrote, to
 * the next new user row. A tool result is its call, which both of the owner's reads name.
 */
function ownerRowIds(rows: Row[], held: OwnerRowIds, prompt: { id: string; text: string } | null): { ids: (string | null)[]; prompted: boolean; next: OwnerRowIds } {
  const stored = { ...held.stored }
  const known = new Set(Object.values(stored))
  let unstored = held.unstored
  const digest = (content: unknown): string => createHash('sha256').update(JSON.stringify(content ?? '')).digest('hex').slice(0, 16)
  const fresh = (row: Row): boolean => typeof row.row_id === 'number' && row.row_id > held.seen && !stored[row.row_id]
  const shown = new Set<string>()
  const wait = (id: string, role: string, text: string): string => {
    if (!known.has(id) && !unstored.some((row) => row.id === id)) unstored = [...unstored, { id, role, text }]
    shown.add(id)
    return id
  }
  // A prompt stored before its first view is the newest user row with its text among those not shown yet.
  const first = prompt && !known.has(prompt.id) && !unstored.some((row) => row.id === prompt.id)
    ? rows.findLastIndex((row) => row.role === 'user' && fresh(row) && row.content === prompt.text) : -1
  const ids = rows.map((row, index): string | null => {
    const role = str(row.role), rowId = row.row_id
    if (role === 'tool' && row.tool_call_id) return `owner:call-${str(row.tool_call_id)}`
    if (typeof rowId === 'number' && !fresh(row)) return stored[rowId] ?? agentMessageId(row)
    const given = str(row.message_id) || (index === first ? prompt!.id : '')
    if (role === 'marker') return given || null
    const text = digest(row.content)
    const at = unstored.findIndex((waiting) => waiting.role === role && waiting.text === text && !shown.has(waiting.id))
    if (typeof rowId !== 'number') return wait(given || (unstored[at]?.id ?? randomUUID()), role, text)
    const rewritten = at < 0 && role === 'user' && !row.display_kind ? unstored.findLastIndex((waiting) => waiting.role === 'user' && !shown.has(waiting.id)) : at
    const id = given || unstored[rewritten]?.id
    if (!id) return agentMessageId(row)
    // The owner stores in order: a prompt shown before this one was dropped.
    unstored = unstored.filter((waiting, slot) => waiting.id !== id && !(role === 'user' && waiting.role === 'user' && slot < rewritten))
    known.add(id)
    return stored[rowId] = id
  })
  const prompted = prompt === null || ids.includes(prompt.id)
  if (!prompted) wait(prompt.id, 'user', digest(prompt.text))
  const seen = rows.reduce((last, row) => Math.max(last, typeof row.row_id === 'number' ? row.row_id : 0), held.seen)
  return { ids, prompted, next: { seen, stored, unstored: unstored.slice(-UNSTORED_ROWS) } }
}
const sameExecution = (a: GatewaySnapshot, b: GatewaySnapshot): boolean => a.authority_epoch === b.authority_epoch && a.replay_epoch === b.replay_epoch && a.execution_generation === b.execution_generation
/** Todo revisions belong to a single owner execution; sequence also fences explicit null clears. */
const newerTodo = (a: GatewaySnapshot, b: GatewaySnapshot): boolean => Object.hasOwn(a, 'todo_state') && sameExecution(a, b)
  && (a.last_sequence > b.last_sequence || !Object.hasOwn(b, 'todo_state') || a.todo_state != null && b.todo_state != null && (a.todo_state.revision ?? 0) > (b.todo_state.revision ?? 0))

/** Native counters and the owner's compact turn-end usage share one existing Web usage shape. */
function ownerUsage(payload: Row, complete = false): Row {
  const data = payload.usage && typeof payload.usage === 'object' ? { ...payload, ...payload.usage as Row } : payload
  const fields: Record<string, string[]> = {
    input_tokens: ['prompt_tokens', 'prompt', 'input_tokens', 'input'], output_tokens: ['completion_tokens', 'completion', 'output_tokens', 'output'],
    cache_read_tokens: ['cache_read_tokens'], cache_write_tokens: ['cache_write_tokens'],
    estimated_cost: ['estimated_cost_usd'], last_prompt_tokens: ['last_prompt_tokens', 'context_used'],
    context_length: ['context_length', 'context_max'], cache_hit_percent: ['cache_hit_pct'], tps: ['tokens_per_s', 'avg_tps'],
  }
  const usage: Row = {}
  applyPlanGauge(usage, data, complete || typeof data.calls === 'number' || typeof data.api_calls === 'number')
  for (const [field, keys] of Object.entries(fields)) {
    const value = keys.map((key) => data[key]).find((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    if (value !== undefined) usage[field] = value
  }
  return usage
}

const EFFORT_LIST_SECONDS = 30
/** TAL-1338: how long an owner's quick-command list serves the palette and classification before it is read again. */
const QUICK_COMMANDS_SECONDS = 30
/** TAL-1338: the longest argument the owner dispatch accepts (`GatewaySessionParams.arg`). */
const OWNER_COMMAND_ARG_MAX = 8192
/** TAL-1338: how long a review summary stays above the composer. */
const REVIEW_SUMMARY_TTL_MS = 5 * 60_000

/** An owner event that changes the chat's notices. TAL-3324: of its status lines, only what a job approval saved. */
function isNoticeEvent(event: Row, data: Row): boolean {
  return event.type === 'notification.show' || event.type === 'notification.clear' || event.type === 'review.summary'
    || event.type === 'status.update' && data.kind === 'schedule_outcome'
}

/** TAL-1338: the owner's refusals of a command it did not run, as the command output shows them. */
const COMMAND_REFUSALS: Record<string, string> = {
  unsupported_command: 'This command is not available in this chat.', command_unavailable: 'This command is not available in this chat.',
  permission_denied: 'The owning Agent denied this command.', profile_mismatch: 'The owning Agent denied this command.',
  read_only: 'This chat is read-only on its owning Agent.', not_found: 'This chat is not open on its owning Agent.', invalid_params: 'The owning Agent rejected this command.',
  cwd_unavailable: 'The chat\'s workspace no longer exists.', owner_changed: 'The owning Agent changed. Run the command again.',
  runtime_draining: 'The owning gateway is restarting. Try again once it is back.', gateway_restarting: 'The owning gateway is restarting. Try again once it is back.',
  runtime_retired: 'The owning gateway is restarting. Try again once it is back.',
  mcp_servers_unavailable: 'No MCP server changed: the configured servers did not connect.',
}

/** Translate only owner-confirmed outcomes; an unknown receipt never means applied. */
function modelChange(receipt: Row, selection: Row = {}): ModelChange {
  const payload = receipt.payload && typeof receipt.payload === 'object' ? receipt.payload as Row : selection
  const model = str(receipt.target_model) || str(payload.model) || str(receipt.model)
  const provider = Object.hasOwn(receipt, 'target_provider') ? receipt.target_provider : payload.provider
  const target = { ...(model ? { model } : {}), ...(provider === null || typeof provider === 'string' ? { provider } : {}), ...(typeof payload.reasoning === 'string' ? { reasoning: payload.reasoning } : {}) }
  if (receipt.operation !== 'model') return { state: 'refused', message: 'The owner did not confirm the model change' }
  if (receipt.status === 'deferred') return { state: 'deferred', ...target }
  if (receipt.status === 'confirmation_required' && typeof receipt.confirm === 'string' && receipt.confirm && model)
    return { state: 'confirmation_required', message: str(receipt.confirm_message), confirm: receipt.confirm, ...target }
  // A `/model reset` on a chat already running its default changes nothing and is not a refusal.
  if (receipt.status === 'noop' || receipt.status === undefined && Number.isInteger(receipt.revision)) return { state: 'applied' }
  return { state: 'refused', message: str(receipt.reason || receipt.message) || 'The owner did not confirm the model change' }
}

/** The owner's bounded refusal as the connector condition clients already handle; any other reason reads as the generic refusal. */
const CONNECTION_REFUSALS: Record<string, [status: number, code: string, message: string]> = {
  UNKNOWN_OPERATION: [404, 'operation_not_found', 'No connection operation with that id.'],
  not_found: [404, 'operation_not_found', 'No connection operation with that id.'],
  owner_changed: [404, 'operation_not_found', 'The owner of this connection changed.'],
  CONNECTORS_UNAVAILABLE: [404, 'connectors_unavailable', 'Connectors are not available in this session.'],
  NEEDS_NOUS_AUTH: [403, 'connectors_sign_in', 'Sign in to Nous Portal to use connectors.'],
  FORBIDDEN_SCOPE: [403, 'connectors_forbidden', 'This account cannot manage connectors.'],
  ORG_ACCESS_DENIED: [403, 'connectors_forbidden', 'This account cannot manage connectors for this organization.'],
  permission_denied: [403, 'connectors_forbidden', 'This connection cannot be changed from here.'],
  profile_mismatch: [403, 'connectors_forbidden', 'This connection cannot be changed from here.'],
  LINK_STILL_VALID: [409, 'operation_refused', 'The authorization link is still valid. Open it instead.'],
  gateway_restarting: [409, 'operation_refused', 'The owning gateway is restarting. Try again once it is back.'],
  CONNECTOR_REQUEST_FAILED: [502, 'connectors_failed', 'Connector request failed. Try again explicitly.'],
}
const connectionRefused = (reason: string | null): HttpFailure => {
  const [status, code, message] = (reason !== null && Object.hasOwn(CONNECTION_REFUSALS, reason) ? CONNECTION_REFUSALS[reason] : undefined) ?? [409, 'operation_refused', 'That move is not open on this connection.']
  return new HttpFailure(status, message, { code })
}

/**
 * Redaction masks a token-shaped query value, which breaks an authorization link. `ownerConnection` already vetted the
 * link and redacted the view's text, so that one trusted view rejoins the redacted session whole.
 */
const keepConnection = (safe: Row, source: Row): Row => {
  const connection = (source.owner_attachment as Row | undefined)?.connection
  return connection === undefined ? safe : { ...safe, owner_attachment: { ...safe.owner_attachment as Row, connection } }
}

/** The owner names the opening tool call only on its request and resume payloads; later frames of that operation keep it. */
const keepToolCall = (operation: ConnectorOperationSnapshot, held: GatewaySnapshot['pending_connection']): ConnectorOperationSnapshot =>
  ({ ...operation, tool_call_id: operation.tool_call_id ?? (held?.op_id === operation.op_id ? held.tool_call_id : null) })

/**
 * TAL-1723: `transcriptPage` over `project(0)` without projecting rows that page cannot reach. `project(start)` projects
 * `rows` from `start` on, one output per row, reading whole turns only; so it starts at a turn boundary: where `limit`
 * renderable rows before `before` reach, widened until no turn, and no call and its result, straddle the cut. The reach
 * doubles until the projected tail holds `limit` renderable rows there, which makes its window the full one.
 */
function projectedWindow(rows: Row[], project: (start: number) => unknown[], limit: number | null, before: PageBefore): [unknown[], number] {
  const end = pageEnd(rows, before)
  if (end === undefined) throw staleCursor()
  if (!limit) return transcriptPage(project(0), limit, before, end)
  const calls = callStarts(rows)
  const turns = withTurnIds(rows).map((row, index) => str(row._turn_id) || `row:${String(index)}`)
  const first = new Map<string, number>()
  turns.forEach((turn, index) => { if (!first.has(turn)) first.set(turn, index) })
  // A Web compaction row hides the Agent's marker for the same compaction anywhere in the transcript (TAL-1566).
  const compaction = rows.findIndex(isCompactionRow)
  for (let reach = limit; ; reach *= 2) {
    let start = end
    for (let seen = 0; start > 0 && seen < reach;) if (messageCountsAsRenderable(rows[--start])) seen++
    for (let index = rows.length - 1; index >= start; index--) start = Math.min(start, first.get(turns[index]!)!, calls[index]!)
    if (compaction >= 0 && compaction < start) start = 0
    const projected = project(start)
    const [window, offset] = transcriptPage(projected, limit, before, end - start)
    if (start === 0 || projected.slice(0, end - start).filter(messageCountsAsRenderable).length >= limit) return [window, offset + start]
  }
}

/** TAL-2072: stored rows per page while looking for where a chat's attach rows begin. */
const STORED_PAGE_ROWS = 500
/** TAL-2072: owner chats whose older stored rows, and finished children, this server keeps; the least recent goes first. */
const STORED_CHATS = 32
/** TAL-2072: serialized bytes of older stored rows one chat keeps (its newest ones), and all chats together. */
const STORED_CHAT_BYTES = 8 * 1024 * 1024
const STORED_BYTES = 32 * 1024 * 1024
/** TAL-2072: finished children kept per chat once the owner's roster drops them. */
const FINISHED_CHILDREN = 50

/**
 * TAL-2072: an owner's stored-read rows (its display projection) as a snapshot's rows: `text` is the content, each tool
 * row's call joins the assistant row before it, and a compaction handoff is Web's compaction marker (TAL-1566). The
 * read keeps a tool's output only for edits; any other tool row shows its argument preview.
 */
export function storedRows(rows: Row[]): Row[] {
  const out: Row[] = []
  let caller: Row | null = null
  for (const row of rows) {
    if (row.row_kind === 'compaction') {
      out.push(compactionRow(str(row.text).trim(), row.timestamp, `owner-${str(row.row_id)}`))
      caller = null
      continue
    }
    const { row_kind: _kind, text, context, args, ...rest } = row
    if (row.role !== 'tool') {
      const shown: Row = { ...rest, content: str(text) }
      out.push(shown)
      caller = row.role === 'assistant' ? shown : null
      continue
    }
    if (!caller) out.push(caller = { role: 'assistant', content: '', message_id: `owner:caller-${str(row.tool_call_id)}`, timestamp: row.timestamp })
    caller.tool_calls = [...(caller.tool_calls as Row[] | undefined ?? []), { id: str(row.tool_call_id), type: 'function', function: { name: str(row.name), arguments: JSON.stringify(args ?? {}) } }]
    out.push({ ...rest, content: typeof row.content === 'string' ? row.content : str(context) })
  }
  return out
}

/** TAL-2072: a child's stored rows as Background Work's result text: who said what, oldest first. */
function transcriptText(rows: Row[]): string {
  return rows.flatMap((row) => {
    const text = (row.row_kind === 'compaction' ? str(row.text) : str(row.text) || messageText(row.content) || str(row.context)).trim()
    const who = row.row_kind === 'compaction' ? 'compaction' : row.role === 'tool' ? `tool ${str(row.name)}` : str(row.role)
    return text ? [`${who}: ${text}`] : []
  }).join('\n\n')
}

/** TAL-1336: owner events after which the session's processes or subagents read differently. */
const OWNER_WORK_EVENTS: ReadonlySet<string> = new Set(['subagent.spawn_requested', 'subagent.start', 'subagent.complete', 'background.complete'])
const MESSAGE_REFUSED = 'The owning Agent refused this message'
export type OwnerWorkOutcome = NonNullable<GatewaySessionResult['work_outcome']>
/** `transcript`: the owner serves this child's stored transcript (TAL-2072). */
export interface OwnerWorkRef { kind: 'process' | 'subagent'; id: string; epoch: number; transcript?: boolean }
export interface OwnerWorkRead { home: string; state: 'available' | 'unsupported' | 'unavailable'; work: OwnerWork | null }

export class GatewaySessions {
  private readonly activityAdmissions = new Map<string, Set<Promise<void>>>()
  private readonly watches = new Map<string, Watch>()
  private readonly runWorkers = new Set<Promise<void>>()
  private readonly observations = new Map<string, Observation>()
  private readonly launchSettlers = new Map<string, { observation: Observation; settle: (state: SideLaunch['state'], text?: string) => Promise<void> }>()
  private readonly noticeEpochs = new Map<string, { identity: string; sequence: number }>()
  private readonly notices: SessionNotices
  private readonly modelMutations = new Map<string, number>()
  private readonly modelChanges = new Map<string, { epoch: number; replay: string; change: ModelChange }>()
  private readonly deferredReasoning = new Map<string, { epoch: number; replay: string; effort: string | null }>()
  private readonly effortLists = new Map<string, { at: number; efforts: string[]; persistent_rejection: string | null }>()
  private readonly quickLists = new Map<string, { at: number; commands: NonNullable<GatewaySessionResult['quick_commands']> }>()
  /** TAL-2072: each chat's stored rows before its attach rows, for the attach identity they were read against. */
  private readonly olderRows = new Map<string, { key: string; rows: Row[]; bytes: number }>()
  /** TAL-2072: the stored read filling a chat's older rows now; a concurrent view of the same attach joins it. */
  private readonly olderReads = new Map<string, { key: string; read: Promise<Row[]> }>()
  /** TAL-2072: children whose `subagent.complete` this server observed, by chat; the owner's roster drops them as they end. */
  private readonly finishedChildren = new Map<string, Map<string, { epoch: number; goal: string; status: string; completed_at: number; started_at: number | null }>>()

  private rememberModelChange(target: Target, snapshot: GatewaySnapshot, change: ModelChange): void {
    this.modelChanges.set(target.key, { epoch: snapshot.authority_epoch, replay: snapshot.replay_epoch, change })
  }

  private currentModelChange(target: Target, snapshot: GatewaySnapshot | null): ModelChange | undefined {
    const saved = this.modelChanges.get(target.key)
    if (!saved || !snapshot) return undefined
    if (saved.epoch === snapshot.authority_epoch && saved.replay === snapshot.replay_epoch) return saved.change
    this.modelChanges.delete(target.key)
    return undefined
  }
  constructor(private readonly deps: {
    onWebCompletion?: (profile: string, sessionId: string, run: OwnerCompletionRun, session: Row | null) => void;
    service: SessionService; sidecar: () => SidecarLike | null; registry: StreamRegistry;
    launchStore?: BackgroundTaskStore;
    activityDocuments?: DocumentBackend;
    journal: RunJournal; events: SessionEventBus; channels: SessionChannels; profileHome: (profile: string) => string;
    activeProfile: () => string; showReasoning: (home: string) => Promise<boolean>; configFingerprint?: (home: string) => string; redactEnabled: () => boolean; now: () => number; log: (line: string) => void;
  }) { this.notices = new SessionNotices(deps.now) }

  private addNativeNotice(target: Target, key: string, frame: Row): void {
    const text = typeof frame.text === 'string' ? frame.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '') : ''
    this.notices.add(target.key, { ...frame, key, text, lapses_with_agent: frame.lapses_with_agent !== false })
  }

  private noticeState(target: Target, snapshot: GatewaySnapshot, reset = false) {
    const identity = ownerStateId(JSON.stringify([target.key, snapshot.authority_epoch, snapshot.replay_epoch]))
    let state = this.noticeEpochs.get(target.key)
    if (state?.identity !== identity || reset) {
      this.notices.reset(target.key)
      state = { identity, sequence: reset ? snapshot.last_sequence : 0 }
      this.noticeEpochs.set(target.key, state)
    }
    const warning = typeof snapshot.info.config_warning === 'string' ? snapshot.info.config_warning : ''
    if (warning.trim()) this.addNativeNotice(target, `${identity}:config-warning`, { text: warning, level: 'warn' })
    return state
  }

  private nativeNotices(target: Target, snapshot: GatewaySnapshot) {
    const observed = this.observations.get(target.key)?.snapshot
    this.noticeState(target, observed && observed.authority_epoch >= snapshot.authority_epoch ? observed : snapshot)
    // A detail row may already contain our projection. Read the direct layer itself so
    // retained transport bases cannot duplicate warnings or resurrect cleared notices.
    const direct = SessionNoticeSchema.array().safeParse(this.deps.service.deps.runtime.sessionNotices?.(target.sid) ?? [])
    return [...(direct.success ? direct.data : []), ...this.notices.list(target.key)]
  }

  private changed(target: Target): void {
    this.deps.channels.emit(target.sid, 'session-updated', { session_id: target.sid, source: 'native_owner' }, target.profile)
  }

  private observePromptCache(target: Target, observation: Observation, event: Row, data: Row): void {
    const snap = observation.snapshot
    // Idle frames have no execution stamp. The authenticated attachment and replay cursor still own them.
    if (observation.replaying || event.session_id !== target.sid || event.replay_epoch !== snap.replay_epoch
        || event.authority_epoch !== undefined && event.authority_epoch !== snap.authority_epoch
        || event.execution_generation !== undefined && event.execution_generation !== snap.execution_generation
        || !Number.isSafeInteger(event.seq) || Number(event.seq) <= observation.cacheSequence) return
    observation.cacheSequence = Number(event.seq)
    const deadline = PromptCacheDeadlineSchema.safeParse(data.prompt_cache_warm_until).data
    const cold = deadline === 0 && Object.keys(data).length === 1
    if (observation.cacheHint === deadline && observation.cacheCold === cold) return
    observation.cacheHint = deadline
    observation.cacheCold = cold
    // A renewal is an invalidation, so a delayed callback cannot install its obsolete route's deadline.
    this.changed(target)
  }

  /** TAL-1422: the plan an owner run's Live Activity shows, from the same resolved todo state the chat shows. */
  private ownerPlan(target: Target, snapshot: GatewaySnapshot): PlanProgress {
    return (this.nativeTodo(target, snapshot) ?? normalizeTodoSnapshot({ todos: [] }))!.plan_progress as PlanProgress
  }

  private nativeTodo(target: Target, snapshot: GatewaySnapshot): Row | null {
    const observed = this.observations.get(target.key)?.snapshot
    const current = observed && (newerTodo(observed, snapshot) || observed.authority_epoch > snapshot.authority_epoch
      || observed.authority_epoch === snapshot.authority_epoch && observed.replay_epoch === snapshot.replay_epoch && observed.execution_generation > snapshot.execution_generation) ? observed : snapshot
    return Object.hasOwn(current, 'todo_state')
      ? normalizeTodoSnapshot(current.todo_state ?? { todos: [] }) : deriveTodoState(current.messages)
  }

  /** One shared connection, acquired by viewers and run projections, with no local Agent admission. */
  private transport(target: Target, base: Row, snapshot: GatewaySnapshot): Observation {
    const prior = this.observations.get(target.key)
    if (prior && !prior.controller.signal.aborted) return prior
    let readyResolve!: (ready: boolean) => void
    const ready = new Promise<boolean>((resolve) => { readyResolve = resolve })
    const observation: Observation = { controller: new AbortController(), snapshot, todoSequence: 0, connectionSequence: snapshot.last_sequence, cacheSequence: snapshot.last_sequence, infoSequence: snapshot.last_sequence, cacheHint: snapshot.prompt_cache_warm_until, cacheCold: false, replaying: true, completion: null, listeners: new Set(), leases: 0, ready, sideResults: new Map(), ended: Promise.resolve({ state: 'unavailable', reason: 'owner_connection_lost', snapshot: null, receipt: null }) }
    this.observations.set(target.key, observation)
    this.noticeState(target, snapshot)
    observation.ended = (async () => {
      const sidecar = this.deps.sidecar()
      if (!sidecar || observation.controller.signal.aborted) return { state: 'unavailable' as const, reason: 'sidecar_unavailable', snapshot: null, receipt: null }
      // Keep reasoning available when Show changes during this observation; delivery applies the current preference.
      return sidecar.call('gateway.session', { profile_home: target.home, session_id: target.sid, action: 'watch', show_reasoning: true }, {
        signal: observation.controller.signal, timeoutMs: 0,
        onStream: (frame) => {
          if (observation.controller.signal.aborted || this.observations.get(target.key) !== observation) return
          // TAL-1723: listeners take this one parse of the snapshot frame instead of parsing it again.
          let parsed: GatewaySessionResult | undefined
          if (frame.event === 'snapshot') {
            const result = parsed = GatewaySessionResultSchema.parse(frame.data)
            if (result.snapshot?.session_id !== target.sid) { readyResolve(false); observation.controller.abort(); return }
            // Reaction readback invalidates display data only. Queued native turn events still own settlement.
            if ((frame.data as Row).reaction_only === true) { this.changed(target); return }
            const completed = observation.completion?.data as Row | undefined
            if (result.replay_gap || completed && (completed.authority_epoch !== result.snapshot.authority_epoch || completed.replay_epoch !== result.snapshot.replay_epoch)) observation.completion = null
            const prior = observation.snapshot
            if (prior.authority_epoch !== result.snapshot.authority_epoch || prior.replay_epoch !== result.snapshot.replay_epoch) observation.sideResults.clear()
            if (!sameExecution(prior, result.snapshot)) observation.todoSequence = 0
            // The snapshot's open operation already holds every event up to its sequence.
            observation.connectionSequence = result.snapshot.last_sequence
            observation.cacheSequence = result.snapshot.last_sequence
            observation.infoSequence = result.snapshot.last_sequence
            observation.cacheHint = result.snapshot.prompt_cache_warm_until
            observation.cacheCold = false
            observation.snapshot = newerTodo(prior, result.snapshot) ? { ...result.snapshot, todo_state: prior.todo_state, last_sequence: prior.last_sequence } : result.snapshot
            observation.replaying = (frame.data as Row).replaying === true
            readyResolve(true)
            void this.completeSideLaunch(target, observation, undefined, undefined, result.replay_gap === true).catch(() => { observation.controller.abort() })
            this.noticeState(target, result.snapshot, result.replay_gap === true)
            if ((result.snapshot.running || result.snapshot.pending.some((p) => p.status === 'queued' || p.status === 'started')) && !this.watches.has(target.key)) this.watch(target, base, result.snapshot)
            this.changed(target)
          } else if (frame.event === 'replay_complete') {
            observation.replaying = false
          } else if (frame.event === 'event') {
            const event = frame.data as Row
            const data = (event.payload ?? {}) as Row
            if (event.type === 'subagent.complete' && event.session_id === target.sid) this.rememberFinished(target, observation.snapshot.authority_epoch, data)
            // Preserve roster invalidation even when the completed side work was launched by another client.
            if (event.session_id === target.sid && (OWNER_WORK_EVENTS.has(str(event.type))
                || event.type === 'tool.complete' && startsBackgroundWork(data.name, data.result))) this.deps.events.publish('background_task', { profile: target.profile, sessionId: target.sid })
            if (event.type === 'background.complete' || event.type === 'btw.complete') {
              const snap = observation.snapshot
              if (event.session_id !== target.sid || event.replay_epoch !== snap.replay_epoch
                  || event.authority_epoch !== undefined && event.authority_epoch !== snap.authority_epoch
                  || !Number.isSafeInteger(event.seq) || typeof data.task_id !== 'string' || !data.task_id || typeof data.text !== 'string') return
              const key = `${str(event.type).split('.')[0]}:${data.task_id}`
              if (observation.sideResults.has(key)) return
              // Completion events have no turn stamp. They belong to the owner's replay epoch, not a parent turn.
              const text = redactString(stripToolCallXml(data.text.slice(0, 64_000)), this.deps.redactEnabled()).slice(0, 64_000)
              const result = { sequence: Number(event.seq), text }
              observation.sideResults.set(key, result)
              if (observation.sideResults.size > 200) observation.sideResults.delete(observation.sideResults.keys().next().value!)
              void this.completeSideLaunch(target, observation, key, result).catch(() => { observation.controller.abort() })
            } else if (event.type === 'todo.updated') {
              const snap = observation.snapshot
              if (event.session_id !== target.sid || event.replay_epoch !== snap.replay_epoch
                  || event.authority_epoch !== snap.authority_epoch || event.execution_generation !== snap.execution_generation
                  || !Number.isSafeInteger(event.seq) || Number(event.seq) <= observation.todoSequence
                  || !Array.isArray(data.todos) || !Number.isSafeInteger(data.revision) || Number(data.revision) < 0
                  || snap.todo_state != null && Number(data.revision) <= (snap.todo_state.revision ?? -1)) return
              // A retained event may be newer than the transcript-derived plan in an attach snapshot.
              // Explicit null still fences all events at or before that snapshot's sequence.
              if (Number(event.seq) <= snap.last_sequence && snap.todo_state === null) return
              observation.todoSequence = Number(event.seq)
              observation.snapshot = { ...snap, todo_state: { todos: data.todos as Row[], revision: Number(data.revision) }, last_sequence: Math.max(snap.last_sequence, Number(event.seq)) }
              this.changed(target)
            } else if (isNoticeEvent(event, data)) {
              const snap = observation.snapshot
              const state = this.noticeState(target, snap)
              if (event.session_id !== target.sid || event.replay_epoch !== snap.replay_epoch
                  || event.authority_epoch !== undefined && event.authority_epoch !== snap.authority_epoch
                  || !Number.isSafeInteger(event.seq) || Number(event.seq) <= state.sequence) return
              state.sequence = Number(event.seq)
              const key = typeof data.key === 'string' ? data.key : typeof data.id === 'string' ? data.id : ''
              // TAL-1338: a review's summary (a /refine or a turn's own) has no turn; the latest one shows, for a while.
              // An empty summary means the review changed nothing. TAL-3324: so does what a job approval saved.
              if (event.type === 'review.summary' || event.type === 'status.update') {
                if (typeof data.text !== 'string' || !data.text.trim()) return
                this.addNativeNotice(target, `${state.identity}:${event.type === 'review.summary' ? 'review' : 'schedule'}`, { text: redactString(data.text, this.deps.redactEnabled()), level: 'info', kind: 'ttl', ttl_ms: REVIEW_SUMMARY_TTL_MS })
              } else {
                if (!key) return
                const scopedKey = `${state.identity}:plugin:${ownerStateId(key)}`
                if (event.type === 'notification.clear') this.notices.clear(target.key, scopedKey)
                else this.addNativeNotice(target, scopedKey, data)
              }
              this.changed(target)
            } else if (event.type === 'connection.request' || event.type === 'connection.update') {
              const snap = observation.snapshot
              const operation = ConnectorOperationSnapshotSchema.safeParse(data)
              if (!operation.success || event.session_id !== target.sid || event.replay_epoch !== snap.replay_epoch
                  || event.authority_epoch !== undefined && event.authority_epoch !== snap.authority_epoch
                  || !Number.isSafeInteger(event.seq) || Number(event.seq) <= observation.connectionSequence) return
              observation.connectionSequence = Number(event.seq)
              const held = snap.pending_connection
              // The owner holds one open operation. Its own counter orders frames; a closed operation never reopens.
              if (held?.op_id === operation.data.op_id ? (operation.data.seq ?? 0) <= (held.seq ?? 0) : operation.data.settled) return
              observation.snapshot = { ...snap, pending_connection: operation.data.settled ? null : keepToolCall(operation.data, held) }
              this.changed(target)
            } else if (event.type === 'session.usage') {
              this.observePromptCache(target, observation, event, data)
            } else if (event.type === 'session.info') {
              if (data.authority_epoch === undefined) {
                const next = mergeLocalSessionInfo(observation.snapshot, target.sid, event, data, observation.infoSequence)
                if (!next) return
                if (Number.isSafeInteger(event.seq)) observation.infoSequence = Number(event.seq)
                observation.snapshot = next
                this.changed(target)
              } else {
                if (data.authority_epoch !== observation.snapshot.authority_epoch || Number(data.execution_generation) < observation.snapshot.execution_generation) return
                const nextGeneration = Number(data.execution_generation) > observation.snapshot.execution_generation
                if (nextGeneration) observation.todoSequence = 0
                if (nextGeneration) { observation.cacheHint = undefined; observation.cacheCold = false }
                observation.snapshot = { ...observation.snapshot, ...data,
                  ...(nextGeneration && observation.snapshot.todo_state ? { todo_state: { ...observation.snapshot.todo_state, revision: 0 } } : {}),
                }
                if ((observation.snapshot.running || observation.snapshot.pending.some((p) => p.status === 'queued' || p.status === 'started')) && !this.watches.has(target.key)) this.watch(target, base, observation.snapshot)
                this.changed(target)
              }
            } else if (event.type === 'message.complete' && event.session_id === target.sid
                && event.authority_epoch === observation.snapshot.authority_epoch && event.replay_epoch === observation.snapshot.replay_epoch
                && Number.isSafeInteger(event.execution_generation) && Number(event.execution_generation) >= observation.snapshot.execution_generation) {
              observation.completion = frame
            } else if (event.type === 'session.updated') this.changed(target)
          }
          for (const listener of observation.listeners) listener(frame, parsed)
        },
      })
    })().catch(() => ({ state: 'unavailable' as const, reason: 'owner_connection_lost', snapshot: null, receipt: null })).finally(() => {
      readyResolve(false)
      observation.controller.abort()
      // Completed launches leave no closure on a long-lived observation. Only its still-active work loses certainty.
      for (const launch of this.launchSettlers.values()) if (launch.observation === observation) void launch.settle('unknown').catch(() => { this.deps.log('[webui] native side result could not be persisted') })
      if (this.observations.get(target.key) === observation) this.observations.delete(target.key)
      this.changed(target)
    })
    return observation
  }

  private lease(observation: Observation): () => void {
    observation.leases++
    let held = true
    return () => { if (!held) return; held = false; if (--observation.leases === 0) observation.controller.abort() }
  }

  private launchChanged(target: Target): void {
    this.changed(target)
    this.deps.events.publish('background_task', { profile: target.profile, sessionId: target.sid })
  }

  private async completeSideLaunch(target: Target, observation: Observation, key?: string, result?: { sequence: number; text: string }, gap = false): Promise<void> {
    const store = this.deps.launchStore
    if (!store) return
    const scope = ownerStateId(target.key)
    for (const receipt of await store.list(scope)) {
      const native = receipt.native
      if (!native || native.scope !== scope || isTerminal(receipt.status)) continue
      const changedOwner = gap || native.authority_epoch !== observation.snapshot.authority_epoch || native.replay_epoch !== observation.snapshot.replay_epoch
      if (!changedOwner && (!result || `${native.kind}:${native.task_id}` !== key || result.sequence <= native.sequence)) continue
      const answer = changedOwner ? undefined : result?.text
      const state = changedOwner ? 'unknown' : answer?.startsWith('error:') ? 'failed' : 'accepted'
      const settle = this.launchSettlers.get(receipt.task_id)?.settle
      if (settle) await settle(state, answer)
      else {
        const changed = await store.update(scope, [{ task_id: receipt.task_id, kind: receipt.kind, status: changedOwner ? 'unknown' : state === 'failed' ? 'failed' : 'completed', launch_state: state, ...(answer === undefined ? {} : { result: answer || '(no answer produced)' }) }], { notify: false })
        if (changed) this.launchChanged(target)
      }
    }
  }

  /** Native side work shares the viewed parent's observation, never its turn or a Web-owned Agent. */
  async launch(sid: string, kind: 'background' | 'btw', text: string): Promise<{ task_id: string; stream_id: string; session_id: string; launch: SideLaunch } | null> {
    const target = await this.target(sid, this.deps.activeProfile(), true)
    if (!target) return null
    const store = this.deps.launchStore
    if (!store) throw new HttpFailure(503, 'Native launch storage is unavailable')
    const current = await this.call(target, { action: 'snapshot' })
    if (current.state !== 'attached' || current.snapshot?.session_id !== sid || !this.attachment(current).can_submit) throw new HttpFailure(409, 'The owning Agent cannot launch side work')
    const base = await this.deps.service.detail(sid, { messages: '0' })
    const observation = this.transport(target, base, current.snapshot)
    const release = this.lease(observation)
    if (!await observation.ready) { release(); throw new HttpFailure(503, 'The owning Agent could not be observed; nothing was launched') }
    const snap = observation.snapshot
    const scope = ownerStateId(target.key)
    const taskId = `owner-launch-${randomUUID()}`
    const streamId = `${ownerStreamPrefix(target.home)}side-${randomUUID()}`
    const native: NonNullable<Receipt['native']> = { scope, kind, task_id: null, authority_epoch: snap.authority_epoch, replay_epoch: snap.replay_epoch, sequence: snap.last_sequence }
    const channel = this.deps.registry.create(streamId, sid)
    const writer = await this.deps.journal.writer(scope, streamId).catch((error: unknown) => {
      release(); this.deps.registry.retire(streamId); throw error
    })
    try {
      await store.update(scope, [{ task_id: taskId, kind: 'background_command', title: taskTitle(redactString(text, this.deps.redactEnabled())), started_at: this.deps.now(), status: 'running', launch_state: 'pending', stream_id: streamId, native }], { notify: false })
    } catch (error) { release(); this.deps.registry.retire(streamId); await writer.close(); throw error }
    this.launchChanged(target)
    let finished = false
    let finishWorker!: () => void
    const ended = new Promise<void>((resolve) => { finishWorker = resolve })
    const worker = ended.finally(() => { this.runWorkers.delete(worker) })
    this.runWorkers.add(worker)
    const settle = async (state: SideLaunch['state'], answer?: string): Promise<void> => {
      if (finished) return
      finished = true
      this.launchSettlers.delete(taskId)
      try {
        const completed = answer !== undefined
        const status = completed ? state === 'failed' ? 'failed' : 'completed' : state === 'unknown' ? 'unknown' : 'failed'
        if (!completed && (state === 'failed' || state === 'unsupported')) await store.forget(scope, taskId)
        else await store.update(scope, [{ task_id: taskId, kind: 'background_command', launch_state: state, status, ...(completed ? { result: answer || '(no answer produced)' } : {}) }], { notify: false })
        const event = completed && state !== 'failed' ? 'done' : 'apperror'
        const data: Row = event === 'done' ? { answer: answer ?? '', ephemeral: true, terminal_state: answer ? 'completed' : 'no_response' }
          : { message: state === 'unknown' ? 'Check the Agent for the result before sending again.' : state === 'unsupported' ? 'The owning Agent does not support this launch.' : answer ?? 'The owning Agent refused the launch.', terminal_state: 'error', launch_state: state }
        const record = await writer.appendSseEvent(event, data)
        channel.put([event, data, record.event_id])
        const end = await writer.appendSseEvent('stream_end', {})
        channel.put(['stream_end', {}, end.event_id])
      } finally {
        release()
        try { await writer.close() } finally {
          this.deps.registry.retire(streamId)
          this.launchChanged(target)
          finishWorker()
        }
      }
    }
    this.launchSettlers.set(taskId, { observation, settle })
    const result = observation.controller.signal.aborted ? { state: 'unavailable' as const, reason: 'owner_connection_lost', snapshot: null, receipt: null } : await this.call(target, { action: kind === 'background' ? 'launch_background' : 'launch_btw', text, authority_epoch: native.authority_epoch, replay_epoch: native.replay_epoch })
    const launch: SideLaunch = result.launch ?? { state: result.state === 'incompatible' ? 'unsupported' : result.state === 'unavailable' ? 'unknown' : 'failed', task_id: null }
    if (launch.state === 'accepted' && launch.task_id) {
      native.task_id = launch.task_id
      await store.update(scope, [{ task_id: taskId, kind: 'background_command', native, launch_state: finished ? 'unknown' : 'accepted' }], { notify: false })
      const key = `${kind}:${native.task_id}`
      const completed = observation.sideResults.get(key)
      if (completed) await this.completeSideLaunch(target, observation, key, completed)
    } else await settle(launch.state === 'accepted' || launch.state === 'pending' ? 'unknown' : launch.state)
    const saved = await store.get(scope, taskId)
    return { task_id: taskId, stream_id: streamId, session_id: sid, launch: { state: saved?.launch_state ?? (launch.state === 'accepted' || launch.state === 'pending' ? 'unknown' : launch.state), task_id: native.task_id ? taskId : null } }
  }

  /**
   * TAL-1338: a registered command (a quick or plugin command, an Agent command, `/refine`) run by the session's own owner
   * under its policy and workspace; null when no native owner holds `sid`. Talaria never builds an Agent or runs the command
   * itself for an owner chat, and an outcome it cannot confirm is reported, never dispatched again.
   */
  async command(sid: string, name: string, arg: string, { serverOwner }: { serverOwner: boolean }): Promise<string | null> {
    // Unknown ownership is not an owner: the local path's own gate then refuses the chat.
    const target = await this.target(sid, this.deps.activeProfile())
    if (!target) return null
    if (arg.length > OWNER_COMMAND_ARG_MAX) throw new HttpFailure(400, 'The command is too long.')
    // A quick command runs outside the Agent's approval flow: only the server owner runs one, and a requester who is not
    // the owner runs nothing while the owner's quick commands cannot be read. The owner resolves `_` and `-` alike.
    if (!serverOwner) {
      const quick = await this.quickRows(target)
      if (!quick) throw new HttpFailure(503, 'The owning Agent\'s commands could not be checked. Try again.')
      const spelling = (n: string) => n.toLowerCase().replace(/-/g, '_')
      if (quick.some((c) => spelling(c.name) === spelling(name))) throw new HttpFailure(403, QUICK_COMMAND_OWNER_MESSAGE)
    }
    const current = await this.fences(target)
    const snap = current.snapshot
    if (current.state !== 'attached' || snap?.session_id !== sid) throw new HttpFailure(409, 'The owning Agent cannot run commands now. Check its gateway.', { code: 'owner_command_unavailable' })
    const result = await this.call(target, { action: 'command_dispatch', name, arg, authority_epoch: snap.authority_epoch, replay_epoch: snap.replay_epoch })
    const outcome = result.command_result
    if (result.state === 'attached' && outcome?.kind === 'output') return redactString(outcome.output, this.deps.redactEnabled())
    if (result.state === 'attached' && outcome?.kind === 'prompt') throw new HttpFailure(409, `/${name} starts a turn on its owning Agent; send it as a message.`, { code: 'owner_command_refused' })
    const refusal = result.state === 'refused' || result.state === 'incompatible' ? COMMAND_REFUSALS[result.reason ?? ''] : undefined
    if (refusal) throw new HttpFailure(409, refusal, { code: 'owner_command_refused' })
    throw new HttpFailure(409, 'The command outcome is unknown. Check the chat before running it again.', { code: 'owner_command_unknown' })
  }

  /**
   * TAL-1338: the quick commands the owner of `sid` registers, as Agent registry rows that only that owner runs; null when no
   * native owner holds `sid` or it cannot list them now. Read at most every QUICK_COMMANDS_SECONDS per chat.
   */
  async quickCommands(sid: string): Promise<SidecarResult<'commands.registry'>['commands'] | null> {
    const target = await this.target(sid, this.deps.activeProfile())
    const quick = target && await this.quickRows(target)
    return quick ? quick.map((c) => ({ name: c.name, description: c.description, category: QUICK_COMMAND_CATEGORY, aliases: [], args_hint: '', subcommands: [], cli_only: false, gateway_only: false, exec: true, prompt: null })) : null
  }

  private async quickRows(target: Target): Promise<NonNullable<GatewaySessionResult['quick_commands']> | null> {
    const now = this.deps.now()
    let cached = this.quickLists.get(target.key)
    if (!cached || now - cached.at >= QUICK_COMMANDS_SECONDS) {
      const result = await this.call(target, { action: 'command_catalog' })
      if (result.state !== 'attached' || !result.quick_commands) return null
      cached = { at: now, commands: result.quick_commands }
      this.quickLists.set(target.key, cached)
      if (this.quickLists.size > 256) this.quickLists.delete(this.quickLists.keys().next().value!)
    }
    return cached.commands
  }

  async launchTasks(sid: string, profile?: string): Promise<BackgroundTask[]> {
    const target = await this.target(sid, profile)
    const store = this.deps.launchStore
    if (!target || !store) return []
    const scope = ownerStateId(target.key)
    const receipts = (await store.list(scope)).filter((r) => r.native?.scope === scope && r.native.kind === 'background')
    const stale = receipts.filter((r) => r.status === 'running' && (!r.stream_id || !this.deps.registry.liveIds.has(r.stream_id)))
    if (stale.length) await store.update(scope, stale.map((r) => ({ task_id: r.task_id, kind: r.kind, status: 'unknown' as const, launch_state: 'unknown' as const })), { notify: false })
    return (await store.list(scope)).filter((r) => r.native?.scope === scope && r.native.kind === 'background').map((r) => taskView(r, { redact: this.deps.redactEnabled() }))
  }

  async launchResult(sid: string, profile: string | undefined, taskId: string): Promise<BackgroundTaskResult | null> {
    const target = await this.target(sid, profile)
    const receipt = target ? await this.deps.launchStore?.get(ownerStateId(target.key), taskId) : undefined
    return target && receipt?.native?.scope === ownerStateId(target.key) && receipt.result !== null ? { task_id: taskId, text: redactString(receipt.result, this.deps.redactEnabled()), launch_state: receipt.launch_state ?? 'unknown' } : null
  }

  async dismissLaunch(sid: string, profile: string | undefined, taskId: string): Promise<BackgroundTask | null> {
    const target = await this.target(sid, profile)
    const store = this.deps.launchStore
    if (!target || !store) return null
    const scope = ownerStateId(target.key)
    const receipt = await store.get(scope, taskId)
    if (receipt?.native?.scope !== scope || !taskView(receipt).dismissible) return null
    const marked = await store.mark(scope, taskId, { dismissed_at: this.deps.now() }, { notify: false })
    this.launchChanged(target)
    return marked ? taskView(marked, { redact: this.deps.redactEnabled() }) : null
  }

  /** Called only after the existing HTTP owner has authorized and claimed a viewer's stream slot. */
  async observe(sid: string, profile: string, signal: AbortSignal): Promise<{ release: () => void; ended: Promise<GatewaySessionResult> } | null> {
    const target = await this.target(sid, profile)
    if (!target || signal.aborted) return null
    const base = await this.deps.service.detail(sid, {})
    const result = await this.call(target, { action: 'snapshot' }, signal)
    if (signal.aborted) return null
    if (!result.snapshot || result.state !== 'attached') return { release: () => undefined, ended: Promise.resolve(result) }
    const observation = this.transport(target, base, result.snapshot)
    const release = this.lease(observation)
    signal.addEventListener('abort', release, { once: true })
    return { release: () => { signal.removeEventListener('abort', release); release() }, ended: observation.ended }
  }

  private async target(sid: string, profile = this.deps.activeProfile(), requireKnownOwnership = false, reads?: SessionGateReads): Promise<Target | null> {
    if (sid.length === 0 || sid !== sid.trim()) return null
    const sources = await (reads?.sid === sid ? reads.owners(profile) : this.deps.service.stateDbSources([sid], profile))
    if (requireKnownOwnership && !sources) throw new HttpFailure(503, 'Agent session ownership could not be verified')
    const owner = sources?.get(sid)
    if (typeof owner !== 'object') return null
    if (owner.reason) {
      if (requireKnownOwnership) throw new HttpFailure(403, owner.reason)
      return null
    }
    const home = this.deps.profileHome(profile)
    return { sid, profile, home, key: JSON.stringify([home, sid]) }
  }

  async contextDetail(sid: string, expectedKey: string): Promise<ContextDetail> {
    const profile = this.deps.activeProfile()
    const target = await this.target(sid, profile)
    if (!target) return unavailableContextDetail()
    const result = await this.call(target, { action: 'context_detail' })
    return profile === this.deps.activeProfile() && result.state === 'attached' && this.contextDetailKey(target, result.snapshot) === expectedKey ? result.context_detail ?? unavailableContextDetail('unsupported') : unavailableContextDetail('changed')
  }

  private activityPhaseFor(result: GatewaySessionResult, target: Target): SessionActivityPhase | null {
    if (result.state !== 'attached' || !result.snapshot) return 'stale'
    const pending = this.prompts(result.snapshot, target.sid, this.batch(target))
    if (pending.approvalPending(target.sid).pending) return 'waiting_for_approval'
    if (pending.clarifyPending(target.sid).pending) return 'waiting_for_input'
    if (result.snapshot.running || result.snapshot.pending.some((entry) => entry.status === 'queued' || entry.status === 'started')) return 'running'
    return result.snapshot.pending.some((entry) => entry.status === 'unknown') ? 'stale' : null
  }

  async activityPhase(sid: string, profile: string): Promise<SessionActivityPhase | null | undefined> {
    const target = await this.target(sid, profile)
    return target ? this.activityPhaseFor(await this.fences(target), target) : undefined
  }

  /** TAL-1168: the sessions of `profile` whose owner snapshot, as this server watches or observes it, holds a prompt. */
  promptedSessions(profile: string): string[] {
    const home = this.deps.profileHome(profile)
    const ids = new Set<string>()
    for (const held of [this.watches, this.observations]) for (const [key, { snapshot }] of held) {
      const [keyHome, sid] = JSON.parse(key) as [string, string]
      if (keyHome === home && snapshot.prompts.length) ids.add(sid)
    }
    return [...ids]
  }

  /** `reads` shares this owner read with the gate sequence that follows it (TAL-3092). */
  async isOwned(sid: string, reads?: SessionGateReads): Promise<boolean> { return (await this.target(sid, undefined, false, reads)) !== null }
  /**
   * TAL-1579: whether a native owner holds the session in `profile`: any canonical source, usable here or not, since its
   * work never runs in this server's Agent. null when ownership could not be read, which `isOwned` reports as false.
   */
  async ownership(sid: string, profile?: string): Promise<boolean | null> {
    const sources = await this.deps.service.stateDbSources([sid], profile)
    return sources ? typeof sources.get(sid) === 'object' : null
  }

  /** Exact native receipt lookup for a durable queue step, never another submit. */
  async queueReceipt(sid: string, admissionId?: string): Promise<GatewaySessionResult | null> {
    const target = await this.target(sid)
    return target ? this.call(target, admissionId ? { action: 'receipt', admission_id: admissionId } : { action: 'snapshot' }) : null
  }

  async checkpointDiff(sid: string): Promise<CheckpointDiff | null> {
    const profile = this.deps.activeProfile()
    const target = await this.target(sid, profile)
    if (!target) return null
    const result = await this.call(target, { action: 'checkpoint_diff' })
    const read = profile === this.deps.activeProfile() && result.state === 'attached' ? result.checkpoint_diff : undefined
    const comparison: NonNullable<CheckpointDiff['comparison']> = read ? { ...read.comparison } : { provenance: 'native_owner', baseline: 'earliest_retained_project_checkpoint', available: false, reason: 'owner_unavailable', truncated: false }
    if (read && (Buffer.byteLength(JSON.stringify(read.diff), 'utf8') + Buffer.byteLength(JSON.stringify(read.stat), 'utf8') - 4 > CHECKPOINT_DIFF_MAX_BYTES)) {
      comparison.available = false
      comparison.reason = 'payload_too_large'
    }
    const diff = comparison.available ? read?.diff ?? '' : ''
    const files = checkpointDiffFiles(diff)
    return { checkpoint: 'earliest-retained', workspace: '', diff: diff.trimEnd(), files_changed: files, total_changes: files.length, comparison }
  }

  private terminalKey(target: Target, snap: GatewaySnapshot): string {
    return ownerStateId(JSON.stringify([target.key, snap.session_id, snap.authority_epoch, snap.replay_epoch, snap.info.cwd]))
  }

  /**
   * TAL-3118: a gateway-owned session's frozen `terminal_backend` (`local`, `docker`, `ssh`, ...), read from its
   * live observation/watch or a lightweight fence snapshot. Returns `null` for direct sessions, older owners without
   * `terminal_backend` (v0.23.6, v1.0.0), or when the owner cannot be queried, so callers fall back to profile config.
   */
  async terminalBackend(sid: string, profile: string | null = null): Promise<string | null> {
    const target = await this.target(sid, profile?.trim() || this.deps.activeProfile())
    if (!target) return null
    const live = (this.observations.get(target.key) ?? this.watches.get(target.key))?.snapshot
    const snap = live ?? (await this.fences(target)).snapshot
    return normalizeTerminalBackend(snap?.info.terminal_backend) ?? null
  }

  async terminal(sid: string) {
    const target = await this.target(sid, this.deps.activeProfile(), true)
    if (!target) return null
    const result = await this.call(target, { action: 'terminal_info' })
    const snap = result.snapshot
    if (target.profile !== this.deps.activeProfile() || result.state !== 'attached' || snap?.session_id !== sid)
      throw new HttpFailure(409, 'The native owner cannot run captured commands. Reopen the terminal after checking the gateway.', { code: 'owner_shell_unavailable' })
    return { target, snap, key: this.terminalKey(target, snap) }
  }

  async capturedCommand(sid: string, key: string, command: string): Promise<NonNullable<GatewaySessionResult['shell']>> {
    const selected = await this.terminal(sid)
    if (key !== selected?.key) throw new HttpFailure(409, 'The native owner changed. Reopen the terminal before running a command.')
    const { target, snap } = selected
    const result = await this.call(target, { action: 'shell_exec', command, authority_epoch: snap.authority_epoch, replay_epoch: snap.replay_epoch })
    if (result.state !== 'attached' || !result.shell) {
      // Only allowlisted native policy refusals are safe to show. A transport failure may have executed.
      const messages: Record<string, string> = {
        unsupported_terminal_backend: 'Captured commands require the native owner’s local terminal backend.',
        cwd_unavailable: 'The native workspace no longer exists.', dangerous_command: 'The native owner refused this command.',
        permission_denied: 'The native owner denied this command.', command_timeout: 'The command timed out on the native owner.',
        owner_changed: 'The native owner changed. Reopen the terminal.',
      }
      throw new HttpFailure(409, messages[result.reason ?? ''] ?? 'The command outcome is unknown. Check the native workspace before running it again.', { code: 'owner_shell_failed' })
    }
    return { stdout: redactString(result.shell.stdout, true), stderr: redactString(result.shell.stderr, true), code: result.shell.code }
  }

  /**
   * TAL-2641: one native handoff verb on the chat's own owner, in the active profile. The owner authorizes it and fences
   * durable work; its watcher moves the route. A request or cancel is sent once: an unknown outcome is read back, never
   * resent. A chat of another profile, or with no canonical owner, is `not_owned` and reaches no owner.
   */
  async handoff(input: SessionHandoffRequest): Promise<SessionHandoff> {
    const profile = this.deps.activeProfile()
    const target = await this.target(input.session_id, profile)
    if (!target) return sessionHandoffView(input.session_id, profile, null, input.action)
    const params = input.action === 'request' ? { action: 'handoff_request' as const, platform: input.platform }
      : { action: input.action === 'cancel' ? 'handoff_fail' as const : 'handoff_state' as const }
    const view = sessionHandoffView(input.session_id, profile, await this.call(target, params), input.action)
    if (input.action !== 'read' && view.outcome !== 'refused') this.deps.events.publish('owner_changed', { profile, sessionId: input.session_id })
    return view
  }

  async export(sid: string, format: NonNullable<GatewaySessionParams['format']>): Promise<NonNullable<GatewaySessionResult['export']> | null> {
    const target = await this.target(sid)
    if (!target) return null
    const redact = this.deps.redactEnabled()
    const show = await this.deps.showReasoning(target.home).catch(() => false)
    const requestedFormat = show ? format : 'json'
    const result = await this.call(target, { action: 'export', format: requestedFormat, redact })
    const value = result.export
    if (result.reason === 'export_too_large') throw new HttpFailure(413, 'The owner transcript exceeds the export limit')
    if (result.state !== 'attached' || value?.format !== requestedFormat) {
      throw new HttpFailure(409, 'The Agent owner cannot export this chat. Check that its gateway is running and supports transcript export.', { code: 'owner_export_unavailable' })
    }
    if (Buffer.byteLength(value.content, 'utf8') > OWNER_EXPORT_MAX_BYTES) throw new HttpFailure(413, 'The owner transcript exceeds the export limit')
    let content: string
    try {
      // The owner redacts HTML's structured transcript before rendering. A shell/text redactor corrupts its markup.
      if (!show) {
        const document = reasoningProjection(redactNestedMessageContainers(JSON.parse(value.content) as unknown, redact), false) as Row
        content = format === 'html' ? renderSessionHtml(document) : format === 'markdown' ? renderSessionMarkdown(document) : JSON.stringify(document, null, 2)
      } else content = format === 'html' ? wrapExportHtml(value.content) : format === 'json'
        ? JSON.stringify(redactNestedMessageContainers(JSON.parse(value.content) as unknown, redact), null, 2)
        : redactString(value.content, redact)
    } catch {
      throw new HttpFailure(409, 'The Agent owner returned an invalid transcript export', { code: 'owner_export_invalid' })
    }
    if (Buffer.byteLength(content, 'utf8') > OWNER_EXPORT_MAX_BYTES) throw new HttpFailure(413, 'The owner transcript exceeds the export limit')
    return { ...value, format, content }
  }

  private async createCall(params: GatewayCreateParams): Promise<GatewaySessionResult> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return { state: 'unavailable', reason: 'sidecar_unavailable', snapshot: null, receipt: null }
    try {
      return await sidecar.call('gateway.create', params, { timeoutMs: 35_000 })
    } catch {
      return { state: 'unavailable', reason: 'owner_connection_lost', snapshot: null, receipt: null }
    }
  }

  /** TAL-1040: normal always runs; the bypass modes need an owner that freezes them before any Agent import. */
  async modes(profile: string): Promise<ExecutionModes> {
    const result = await this.createCall({ profile_home: this.deps.profileHome(profile), probe: true })
    const reason = result.state === 'attached' ? null : unavailableReason(result)
    // A fresh chat in either bypass mode has no inbox before its owner creates it, so it cannot attach.
    const modes = [{ mode: 'normal' as const, available: true, reason: null, can_attach: true, can_reference: true }, ...(['ignore_config', 'safe'] as const).map((mode) => ({ mode, available: reason === null, reason, can_attach: false, can_reference: false }))]
    // TAL-2097: with one available mode a fresh chat has nothing to choose, so clients hide the mode control.
    return { modes, selectable: modes.filter((option) => option.available).length > 1 }
  }

  /**
   * TAL-1040: the owner mints a diagnostic chat, freezes its bypass in the creation receipt and runs each turn in a fresh
   * private worker. Talaria keeps no local Session and never falls back to an ordinary chat; no credential is sent.
   */
  async create(profile: string, creationId: string | null, params: Omit<GatewayCreateParams, 'profile_home' | 'probe' | 'request_id'>): Promise<string> {
    // The client's creation id survives a lost response, so a retry recovers the owner's committed session, never a second one.
    const result = await this.createCall({ ...params, profile_home: this.deps.profileHome(profile), request_id: WEB_DIAGNOSTIC_REQUEST_PREFIX + (creationId ?? randomUUID()) })
    if (result.state !== 'attached' || !result.snapshot) {
      throw new HttpFailure(409, 'The Agent cannot start a chat in this mode', { code: 'execution_mode_unavailable', reason: unavailableReason(result) })
    }
    return result.snapshot.session_id
  }

  /** TAL-2817: the owner's fences, pending work and prompts without the transcript rows, which can exceed one native frame. */
  private fences(target: Target): Promise<GatewaySessionResult> {
    return this.call(target, { action: 'snapshot', rows: false })
  }

  private async call(target: Target, params: Omit<GatewaySessionParams, 'session_id' | 'profile_home'>, signal?: AbortSignal): Promise<GatewaySessionResult> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return { state: 'unavailable', reason: 'sidecar_unavailable', snapshot: null, receipt: null }
    const before = this.modelChanges.get(target.key)
    const modelMutation = params.action === 'mutate' && params.operation === 'model'
    if (modelMutation) this.modelMutations.set(target.key, (this.modelMutations.get(target.key) ?? 0) + 1)
    try {
      const result = await sidecar.call('gateway.session', { ...params, profile_home: target.home, session_id: target.sid }, { timeoutMs: params.action === 'mutate' ? 675_000 : params.action === 'command_dispatch' ? 125_000 : params.action === 'shell_exec' ? 40_000 : 35_000, ...(signal ? { signal } : {}) })
      if (params.action === 'mutate' && params.operation === 'model' && result.snapshot) {
        const change = modelChange(result.receipt ?? {}, params.payload)
        // The stream can resolve a deferred pick before its HTTP ACK returns. Keep the later observation.
        if (change.state !== 'deferred' || this.modelChanges.get(target.key) === before
            || !this.currentModelChange(target, result.snapshot)) this.rememberModelChange(target, result.snapshot, change)
      }
      const change = this.currentModelChange(target, result.snapshot)
      return { ...result, ...(change ? { model_change: change } : {}) }
    } catch {
      return { state: 'unavailable', reason: 'owner_connection_lost', snapshot: null, receipt: null }
    } finally {
      if (modelMutation) {
        const remaining = (this.modelMutations.get(target.key) ?? 1) - 1
        if (remaining) this.modelMutations.set(target.key, remaining)
        else {
          this.modelMutations.delete(target.key)
          this.watches.get(target.key)?.reconcile?.()
        }
      }
    }
  }

  private attachment(result: GatewaySessionResult): OwnerAttachment {
    const snapshot = result.snapshot
    const unknown = snapshot?.pending.some((p) => p.status === 'unknown') ?? false
    const restarting = result.restarting === true
    // TAL-1344: an owner that stages images takes them while attached; sending still waits on `can_submit`.
    const can_attach = result.state === 'attached' && snapshot?.image_attachments === true
    const active = snapshot && runningAdmission(snapshot)
    const publicAdmission = (pending: GatewaySnapshot['pending'][number]) => {
      const { display_kind: _, ...admission } = pending
      return admission
    }
    // Hidden work still needs an explicit recovery decision when its outcome is unknown.
    const admissions = (snapshot?.pending ?? [])
      .filter((p) => p.status === 'unknown' || (p.status === 'queued' && p.display_kind !== 'hidden'))
      .map((p) => ({
        ...publicAdmission(p),
        actions: p.status === 'queued' ? ['cancel' as const, ...(p.controls?.includes('steer') ? ['steer' as const] : []), ...(p.controls?.includes('replace') ? ['edit' as const] : [])]
          : p.execution_generation === null ? []
          : retryText(p) === null ? ['discard' as const] : ['retry' as const, 'discard' as const],
      }))
    const terminal_backend = normalizeTerminalBackend(snapshot?.info.terminal_backend)
    const approval_mode = normalizeApprovalMode(snapshot?.info.approval_mode)
    const value: OwnerAttachment = {
      state: result.state, reason: result.reason, restarting, can_submit: result.state === 'attached' && snapshot !== null && !unknown && !restarting,
      can_interrupt: result.state === 'attached' && snapshot?.running === true, can_attach,
      attachment_mimes: can_attach ? [...OWNER_IMAGE_MIMES] : [],
      revision: snapshot?.revision ?? null, execution_generation: snapshot?.execution_generation ?? null,
      ...(result.model_change ? { model_change: result.model_change } : {}),
      active_admission: active ? publicAdmission(active) : null,
      admissions, queued_input_count: admissions.length,
      ...(terminal_backend ? { terminal_backend } : {}),
      ...(approval_mode ? { approval_mode } : {}),
    }
    return redactNestedMessageContainers(value, this.deps.redactEnabled()) as OwnerAttachment
  }

  /** The route's levels, kept as long as a direct chat's read (every session view asks). A failed read is not kept. */
  private async routeEffortDetails(target: Target, model: string, provider: string, baseUrl = ''): Promise<{ efforts: string[]; persistent_rejection: string | null }> {
    const key = JSON.stringify([target.home, model, provider, baseUrl])
    const held = this.effortLists.get(key)
    if (held && this.deps.now() - held.at < EFFORT_LIST_SECONDS) return { efforts: held.efforts, persistent_rejection: held.persistent_rejection }
    try {
      const result = await this.deps.sidecar()?.call('models.reasoning_efforts', {
        profile_home: target.home,
        model,
        provider,
        ...(baseUrl ? { base_url: baseUrl } : {}),
      })
      if (!result?.efforts) return { efforts: [], persistent_rejection: null }
      const entry = { efforts: result.efforts, persistent_rejection: result.persistent_rejection ?? null }
      this.effortLists.set(key, { at: this.deps.now(), ...entry })
      return entry
    } catch { return { efforts: [], persistent_rejection: null } }
  }

  private async routeEfforts(target: Target, model: string, provider: string, baseUrl = ''): Promise<string[]> {
    return (await this.routeEffortDetails(target, model, provider, baseUrl)).efforts
  }

  /** A held pick lands at the owner's next idle boundary, and only on the owner that took it. */
  private heldReasoning(target: Target, snapshot: GatewaySnapshot): OwnerReasoning['deferred'] {
    const held = this.deferredReasoning.get(target.key)
    if (!held) return null
    if (held.epoch === snapshot.authority_epoch && held.replay === snapshot.replay_epoch && (snapshot.running || snapshot.pending.some((p) => p.status === 'queued' || p.status === 'started'))) return { effort: held.effort }
    this.deferredReasoning.delete(target.key)
    return null
  }

  /** TAL-1319: the level the owner reports for this chat. An owner that reports none offers no control, and the profile never stands in. */
  private async reasoningControl(target: Target, result: GatewaySessionResult): Promise<OwnerReasoning | undefined> {
    const snapshot = result.snapshot
    if (!snapshot || !Object.hasOwn(snapshot.info, 'reasoning_effort')) return undefined
    const supported = await this.routeEfforts(target, str(snapshot.info.model), str(snapshot.info.provider), str(snapshot.info.base_url).trim())
    const effort = str(snapshot.info.reasoning_effort_wire) || str(snapshot.info.reasoning_effort) || null
    const canChange = this.attachment(result).can_submit
    return {
      reasoning_effort: effort,
      supported_efforts: supported, effort_options: pickerEfforts(supported, effort), settable_efforts: canChange ? supported : [],
      supports_reasoning_effort: supported.length > 0, supports_thinking_toggle: supported.length > 0,
      actions: canChange ? ['set', 'reset'] : [],
      deferred: this.heldReasoning(target, snapshot),
    }
  }

  private connectionView(target: Target, epoch: number, operation: ConnectorOperationSnapshot): ConnectorOperationView {
    return ownerConnection(keepToolCall(operation, this.observations.get(target.key)?.snapshot.pending_connection), { session_id: target.sid, authority_epoch: epoch }, catalogNames(target.home))
  }

  private snapshotConnection(target: Target, snapshot: GatewaySnapshot): ConnectorOperationView | null {
    return snapshot.pending_connection ? this.connectionView(target, snapshot.authority_epoch, snapshot.pending_connection) : null
  }

  private contextDetailKey(target: Target, snapshot: GatewaySnapshot | null): string | null {
    return snapshot ? ownerStateId(JSON.stringify([target.key, snapshot.authority_epoch, snapshot.replay_epoch, snapshot.revision, snapshot.execution_generation, snapshot.info, snapshot.last_sequence])) : null
  }

  private reactionView(row: Row, allowed: boolean): MessageReactionView | undefined {
    if (!Number.isSafeInteger(row.row_id) || Number(row.row_id) <= 0 || !['user', 'assistant'].includes(str(row.role))) return undefined
    const authors = new Map<string, typeof ReactionEmojiSchema.options[number]>()
    for (const raw of Array.isArray(row.reactions) ? row.reactions : []) {
      const reaction = raw as Row
      const emoji = ReactionEmojiSchema.safeParse(reaction?.emoji)
      if (emoji.success && (reaction.author === 'user' || reaction.author === 'agent')) authors.set(reaction.author, emoji.data)
    }
    const state = (selected: ReactionState['selected']): ReactionState => {
      const values = [authors.get('agent'), selected].filter((emoji) => emoji !== undefined && emoji !== null)
      return { selected, items: ReactionEmojiSchema.options.flatMap((emoji) => {
        const count = values.filter((value) => value === emoji).length
        return count ? [{ emoji, count, mine: selected === emoji }] : []
      }) }
    }
    const selected = authors.get('user') ?? null
    return { row_id: Number(row.row_id), state: state(selected), actions: allowed
      ? [...ReactionEmojiSchema.options, ...(selected ? [null] : [])].map((emoji) => ({ emoji, result: state(emoji === selected ? null : emoji) })) : [] }
  }

  private async view(base: Row, result: GatewaySessionResult, stream: string | null, target: Target, limit: number | null = 120, before: PageBefore = null, withMessages = true): Promise<Row> {
    if (withMessages && result.snapshot?.messages_omitted) {
      // TAL-2817: a control's observation carries no rows; the chat's rows come from a snapshot read.
      const read = await this.call(target, { action: 'snapshot' })
      if (read.state === 'attached' && read.snapshot) result = { ...result, snapshot: read.snapshot }
    }
    const snapshot = result.snapshot
    const showReasoning = await this.deps.service.deps.showReasoning?.(target.profile) ?? true
    const reasoningControl = await this.reasoningControl(target, result)
    // TAL-1908: the owner's RPC does not report how it got its window, so no route's label applies to it.
    const fields: Row = { ...base, context_window_source: null, plan_gauge: snapshot?.plan_gauge ?? null, show_reasoning: showReasoning, owner_attachment: { ...this.attachment({ ...result, model_change: this.currentModelChange(target, snapshot) }), ...(snapshot ? { connection: this.snapshotConnection(target, snapshot) } : {}), ...(reasoningControl ? { reasoning_control: reasoningControl } : {}) }, composer_state_key: ownerStateId(target.key), context_detail_key: this.contextDetailKey(target, snapshot), active_stream_id: stream, is_streaming: Boolean(stream) }
    delete fields.prompt_cache
    if (snapshot) {
      const attachment = this.observations.get(target.key)
      const cold = attachment?.cacheCold && sameExecution(attachment.snapshot, snapshot)
      const deadline = cold && (snapshot.prompt_cache_warm_until === undefined || snapshot.last_sequence <= attachment.cacheSequence) ? 0 : snapshot.prompt_cache_warm_until
      Object.assign(fields, this.deps.service.promptCacheFields(target.sid, target.profile, deadline))
      fields.notices = this.nativeNotices(target, snapshot)
      fields.todo_state = this.nativeTodo(target, snapshot) ?? normalizeTodoSnapshot({ todos: [] })
      const observed = this.watches.get(target.key)?.snapshot
      const canReact = snapshot.reactions_supported === true && this.attachment(result).can_submit
      // An owner may publish its prompt before submit acknowledges it, without echoing input_id on the row.
      const pendingActivities = this.activityAdmissions.get(target.key)
      if (pendingActivities) await Promise.all([...pendingActivities])
      const activities = await this.activityReceipts(target, snapshot)
      const owner = fields.owner_attachment as OwnerAttachment
      const activeActivity = owner.active_admission ? TalariaActivitySchema.safeParse(activities[owner.active_admission.admission_id]).data : undefined
      fields.owner_attachment = { ...owner,
        ...(activeActivity && owner.active_admission ? { active_admission: { ...owner.active_admission, text: activeActivity.summary } } : {}),
        admissions: owner.admissions.map((admission) => {
          const activity = TalariaActivitySchema.safeParse(activities[admission.admission_id]).data
          return activity ? { ...admission, text: activity.summary, actions: admission.actions.filter((action) => action !== 'edit' && action !== 'retry') } : admission
        }),
      }
      // TAL-2072: the stored rows before the attach rows lead in every projection of this chat (a page, an admission
      // reply, a run's snapshot frames), so each numbers the same history alike; only an attach row can take a reaction.
      const older = withMessages && snapshot.transcripts ? await this.storedBefore(target, snapshot) : []
      const active = stream ? runningAdmission(snapshot) : null
      const nativeRows: Row[] = [...older, ...attachRows(snapshot)]
      const attached = nativeRows.length
      const prompt = active ? { id: active.admission_id, text: active.text ?? '' } : null
      const prompted = await this.nameRows(target, nativeRows, prompt)
      if (active && stream && !prompted) nativeRows.push({ ...pendingUserRow(active.text ?? '', [], null, str(snapshot.info.source) || 'gateway', stream, active.input_id), message_id: active.admission_id, ...(activities[active.admission_id] ? { _talaria_activity: activities[active.admission_id] } : {}) })
      const start = active ? nativeRows.findIndex((m) => m.role === 'user' && m.message_id === active.admission_id) : -1
      const turnRow = (row: Row, index: number): Row => start >= 0 && index >= start ? { ...row, _turn_id: stream } : row
      // Reaction views and the turn projection cost per row, so only the rows the requested page can reach get them.
      const project = (from: number) => this.deps.service.foreignMessages(nativeRows.slice(from).map((message, slot) => {
        const index = from + slot
        if (index >= attached) return turnRow(message, index)
        const { reactions, _talaria_activity: _untrusted, ...row } = message
        const activity = row.role === 'user' ? TalariaActivitySchema.safeParse(activities[str(row.message_id)]).data : undefined
        return turnRow({ ...row, ...(activity ? { _talaria_activity: activity } : {}), reaction_view: this.reactionView({ ...row, reactions }, canReact && index >= older.length) }, index)
      }), base, showReasoning, { baseIndex: from })
      const [rows, offset] = withMessages ? projectedWindow(nativeRows.map(turnRow), project, limit, before) : [[], 0]
      const model = str(snapshot.info.model) || str(base.model) || null
      const provider = Object.hasOwn(snapshot.info, 'provider')
        ? str(snapshot.info.provider) || null : str(base.model_provider) || null
      // TAL-2682: the owner's photo notes as typed text and attachments, served under this chat's media access.
      const photos = withMessages ? (await this.deps.service.mediaProjector({ session_id: str(base.session_id), profile: str(base.profile) || null, workspace: str(snapshot.info.cwd) || str(base.workspace), messages: nativeRows, sidecarLoadedSignature: null })).localMedia : null
      const page = withDisplayText(limit === null ? rows : messagesForLimitedPayload(rows))
      Object.assign(fields, { messages: photos ? withUserImageNotes(page, photos) : page, message_count: Math.max(snapshot.message_count, nativeRows.length), _messages_offset: offset, _messages_truncated: offset > 0, ...(withMessages ? { revision: transcriptRevision(nativeRows) } : {}),
        title: str(snapshot.info.title) || base.title, model: str(snapshot.info.model) || base.model,
        model_provider: provider, model_option_id: this.deps.service.deps.modelOptionFor?.(model, provider) ?? null,
        // TAL-978: the owner runs this session's turns; a route the Web copy recorded says nothing about them.
        served_model: null, served_model_provider: null,
        workspace: str(snapshot.info.cwd) || base.workspace, active_stream_id: stream, is_streaming: Boolean(stream), agent_running: snapshot.running,
        transcript_seq: stream ? { stream_id: stream, seq: 0 } : null,
        tool_calls: withMessages && before === null && stream && snapshot.running && observed && sameExecution(snapshot, observed)
          ? this.deps.service.deps.runtime.liveToolProgress?.(stream) ?? [] : [],
      })
      fields.workspace_name = (await this.deps.service.workspaceNames([fields]))(fields)
    }
    const shown = keepConnection(redactNestedMessageContainers(fields, this.deps.redactEnabled()) as Row, fields)
    return snapshot && withMessages ? withPageCursor(shown) : shown
  }

  async project(base: Row, limit: number | null = 120, before: PageBefore = null, withMessages = true): Promise<Row> {
    // The wire's existing owner lock already classified ordinary sessions, including cached pages.
    if (base.read_only_reason !== CANONICAL_READ_ONLY_REASON) return base
    const target = await this.target(str(base.session_id), str(base.profile) || this.deps.activeProfile())
    if (!target) return base
    const result = await this.call(target, { action: 'snapshot' })
    let watch = this.watches.get(target.key)
    if (result.state !== 'attached') { watch?.controller.abort(); watch = undefined }
    if (result.snapshot && (result.snapshot.running || result.snapshot.pending.some((p) => p.status === 'queued' || p.status === 'started')) && !watch) watch = this.watch(target, base, result.snapshot)
    return this.view(base, result, watch?.stream ?? null, target, limit, before, withMessages)
  }

  /**
   * TAL-2072: the chat's stored rows older than its attach rows, which an attach leaves out past its byte budget or
   * `sessions.max_resume_messages`. Read from the owner's stored read, never an attach, and kept while the attach starts
   * at the same row of the same owner. Empty when the owner cannot serve the read or the attach already starts at the
   * first row.
   */
  private async storedBefore(target: Target, snapshot: GatewaySnapshot): Promise<Row[]> {
    const ids = new Set(snapshot.messages.map((row) => Number(row.row_id)).filter((id) => Number.isSafeInteger(id)))
    const first = snapshot.messages.find((row) => Number.isSafeInteger(row.row_id))
    if (!first) return []
    const key = JSON.stringify([snapshot.authority_epoch, first.row_id, first.archived_truncated === true])
    const held = this.olderRows.get(target.key)
    if (held?.key === key) return held.rows
    const pending = this.olderReads.get(target.key)
    if (pending?.key === key) return pending.read
    const read = this.readStoredBefore(target, ids).then((found) => {
      // A read the owner refused now is tried again by the next view, never kept as "nothing older".
      if (!found) return []
      const { rows, bytes } = found
      keepRecent(this.olderRows, target.key, { key, rows, bytes }, STORED_CHATS)
      // The least recently read chats leave first, never the one just read.
      let total = [...this.olderRows.values()].reduce((sum, entry) => sum + entry.bytes, 0)
      for (const [chat, entry] of this.olderRows) {
        if (total <= STORED_BYTES || chat === target.key) break
        this.olderRows.delete(chat)
        total -= entry.bytes
      }
      return rows
    }, () => []).finally(() => { if (this.olderReads.get(target.key)?.read === read) this.olderReads.delete(target.key) })
    this.olderReads.set(target.key, { key, read })
    return read
  }

  /**
   * TAL-2072: the stored rows before the first attach row in `ids`, at most `STORED_CHAT_BYTES` of the newest of them;
   * null when the owner cannot serve the read now. Pages back from the newest row until the attach's first row, however
   * deep that is, then until the budget is full (TAL-3604). When the read holds no attach row, the rows stored before
   * the attach's oldest one.
   */
  private async readStoredBefore(target: Target, ids: ReadonlySet<number>): Promise<{ rows: Row[]; bytes: number } | null> {
    const first = Math.min(...ids)
    let older: Row[] = [], bytes = 0, found = false, full = false, cursor: string | null = null
    do {
      const { transcript }: GatewaySessionResult = await this.call(target, { action: 'transcript', order: 'latest', limit: STORED_PAGE_ROWS, ...(cursor ? { cursor } : {}) })
      if (!transcript) return null
      const boundary = transcript.rows.findIndex((row) => row.row_kind !== 'compaction' && ids.has(Number(row.row_id)))
      // The rows read so far follow an attach row, or a compaction replaced them.
      if (boundary >= 0 || transcript.reset) { older = []; bytes = 0; full = false; found = boundary >= 0 }
      for (const row of (boundary < 0 ? transcript.rows : transcript.rows.slice(0, boundary)).reverse()) {
        if (full) break
        if (!found && !older.length && !(Number(row.row_id) < first)) continue
        const size = JSON.stringify(row).length
        full = bytes + size > STORED_CHAT_BYTES
        if (!full) { older.push(row); bytes += size }
      }
      cursor = transcript.rows.length ? transcript.next_cursor : null
    } while (cursor && !(found && full))
    return { rows: storedRows(older.reverse()), bytes }
  }

  /** Called before the direct-chat admission path, including for an already materialized foreign session. */
  async submit(sid: string, body: Row, timing?: StartupTiming, fence?: QueueAdmissionFence, activity?: TalariaActivity, signal?: AbortSignal): Promise<Row | null> {
    const admitted = await this.admit(sid, body, timing, fence, activity, signal)
    if (activity && admitted?.receipt && 'admission_id' in admitted.receipt && admitted.receipt.status === 'terminal' && admitted.receipt.outcome === 'failed') throw new HttpFailure(409, MESSAGE_REFUSED)
    return admitted?.row ?? null
  }

  /** Native sessions have no Web Session document. Input receipts bind presentation before dispatch. */
  private async activityReceipts(target: Target, snapshot?: GatewaySnapshot, issued?: { input: string; activity: TalariaActivity }, receipt?: GatewaySessionResult['receipt']): Promise<Record<string, unknown>> {
    const documents = this.deps.activityDocuments
    if (!documents) {
      if (issued) throw new HttpFailure(503, 'Activity storage is unavailable')
      return {}
    }
    return updateDocument(documents, 'talaria-activities', ownerStateId(target.key), (raw) => {
      const value = isDict(raw) ? raw : {}
      const inputs = { ...(isDict(value.inputs) ? value.inputs : {}), ...(issued ? { [issued.input]: issued.activity } : {}) }
      const admissions = { ...(isDict(value.admissions) ? value.admissions : {}) }
      for (const input of [...(snapshot?.pending ?? []), ...(receipt && 'admission_id' in receipt ? [receipt] : [])]) {
        const inputId = str(input.input_id), admissionId = str(input.admission_id)
        if (inputId && admissionId && inputs[inputId]) admissions[admissionId] = inputs[inputId]
      }
      if (issued && receipt && 'admission_id' in receipt && str(receipt.admission_id)) admissions[str(receipt.admission_id)] = issued.activity
      return { value: { ...value, inputs, admissions }, result: admissions, skip: !raw && !issued }
    })
  }

  /**
   * TAL-3595: gives a view's `rows` their `message_id`s, replacing each row, and remembers them past a restart. Returns
   * whether the rows hold the running `prompt`. `peek` names them by what views remembered, and remembers nothing.
   */
  private async nameRows(target: Target, rows: Row[], prompt: { id: string; text: string } | null, peek = false): Promise<boolean> {
    let named!: ReturnType<typeof ownerRowIds>
    const name = (raw: unknown) => {
      const value = isDict(raw) ? raw : {}
      named = ownerRowIds(rows, { seen: 0, stored: {}, unstored: [], ...(isDict(value.rows) ? value.rows : {}) }, prompt)
      return { value: { ...value, rows: named.next }, result: undefined, skip: peek || !raw && !rows.length && !prompt }
    }
    name(null)
    // Best effort: a chat still opens when its document cannot be read or saved.
    if (this.deps.activityDocuments) await updateDocument(this.deps.activityDocuments, 'talaria-activities', ownerStateId(target.key), name).catch(() => undefined)
    const { ids, prompted } = named
    ids.forEach((message_id, index) => { rows[index] = { ...rows[index], message_id } })
    ensureMessageIds(rows)
    return prompted
  }

  private async admit(sid: string, body: Row, timing?: StartupTiming, fence?: QueueAdmissionFence, activity?: TalariaActivity, signal?: AbortSignal): Promise<{ row: Row; receipt: GatewaySessionResult['receipt'] } | null> {
    const target = await this.target(sid)
    if (!target) return null
    const text = str(body.message).trim()
    const paths = (Array.isArray(body.attachments) ? body.attachments : []).map((att) => isDict(att) ? str(att.path).trim() : '')
    if (!text && !paths.length) throw new HttpFailure(400, 'message is required')
    // Native policy is frozen by its owner. Changing model/workspace travels through session.mutate,
    // never through a hidden per-turn override or the local Agent setup path.
    const closeSnapshot = timing?.begin('owner_snapshot')
    const before = await this.fences(target)
    closeSnapshot?.(before.state === 'unavailable' ? 'unknown' : before.state === 'attached' ? 'ok' : 'refused')
    if (!this.attachment(before).can_submit) throw new HttpFailure(before.state === 'attached' ? 409 : 403, 'The owning Agent is unavailable or needs an explicit recovery decision', { owner_attachment: this.attachment(before) })
    // TAL-3596: the owner admits an input once by this id, so a repeated `request_id` is the owner's own duplicate.
    const requestId = str(body.request_id)
    const submissionId = requestId || str(body.submission_id)
    if (!submissionId || submissionId.length > 128) throw new HttpFailure(400, 'A stable submission_id is required for an owner chat')
    if (paths.length && !this.attachment(before).can_attach) throw new HttpFailure(409, 'This chat\'s Agent cannot take images', { code: 'owner_attachments_unavailable' })
    // Resolve display state before admission; a failed post-ACK read must never turn accepted work into a refusal.
    const base = await (timing ? timing.measure('owner_detail', () => this.deps.service.detail(sid, {})) : this.deps.service.detail(sid, {}))
    if (fence && (!this.deps.service.deps.profilesMatch(str(base.profile) || null, fence.profile) || (str(base.project_id) || null) !== fence.project_id || before.snapshot?.authority_epoch !== fence.authority_epoch || before.snapshot.running || before.snapshot.pending.some((p) => p.status !== 'terminal'))) throw new HttpFailure(409, 'Queue target changed or is busy')
    // TAL-1344: each file is read from this chat's own inbox and verified before the owner stages it; its bytes stay
    // reserved until the owner answers, and every exit before that call releases them.
    const staged = paths.length ? await ownerImages(this.deps.service.deps.blobs, sid, paths) : null
    // TAL-3094: the last point before this input is recorded and sent to the owner.
    try { refuseClosedClient(signal) } catch (error) { staged?.release(); throw error }
    const images = staged?.images
    const closeSubmit = timing?.begin('owner_submit')
    if (activity) await this.activityReceipts(target, before.snapshot ?? undefined, { input: submissionId, activity }).catch((error: unknown) => { staged?.release(); throw error })
    let settled: () => void = () => undefined
    const pending = this.activityAdmissions.get(target.key) ?? new Set<Promise<void>>()
    const barrier = activity ? new Promise<void>((resolve) => { settled = resolve }) : null
    if (barrier) { pending.add(barrier); this.activityAdmissions.set(target.key, pending) }
    let result: GatewaySessionResult
    try {
      // Images are staged on the owner this snapshot read; a replaced owner refuses them before staging.
      result = await this.call(target, { action: 'submit', request_id: submissionId, text, ...(images ? { images, authority_epoch: before.snapshot!.authority_epoch } : {}) })
        .finally(() => { staged?.release() })
      if (activity && result.receipt && 'admission_id' in result.receipt) {
        if (str(result.receipt.input_id) && str(result.receipt.input_id) !== submissionId) throw new HttpFailure(409, 'The owner returned a receipt for another input. Reconcile before resending.', { outcome_unknown: true })
        const refused = result.receipt.status === 'terminal' && result.receipt.outcome === 'failed'
        const presentation = refused ? { ...activity, kind: 'delivery_refused', summary: 'Message delivery refused' } : activity
        try { await this.activityReceipts(target, result.snapshot ?? undefined, { input: submissionId, activity: presentation }, result.receipt) }
        catch {
          if (refused) throw new HttpFailure(409, MESSAGE_REFUSED)
          throw new HttpFailure(503, 'The owner accepted this message, but its presentation could not be saved. Reconcile before resending.', { outcome_unknown: true, admission_id: result.receipt.admission_id })
        }
      }
    } finally {
      settled()
      if (barrier) pending.delete(barrier)
      if (!pending.size && this.activityAdmissions.get(target.key) === pending) this.activityAdmissions.delete(target.key)
    }
    closeSubmit?.(result.receipt ? 'ok' : result.state === 'unavailable' ? 'unknown' : 'refused')
    if (result.state === 'attached' && result.snapshot && result.receipt?.voice_stopped === true) {
      const watch = this.watches.get(target.key)
      return { receipt: result.receipt, row: { ok: true, status: 'suppressed', reason: 'voice_stopped', session_id: sid,
        owner_attachment: this.attachment(result), session: await this.view(base, result, watch?.stream ?? null, target) } }
    }
    // The owner staged nothing it admitted: a refused image leaves no turn, and the client restores its draft.
    if (!result.receipt && ['owner_image_refused', 'owner_images_unsupported', 'owner_changed'].includes(str(result.reason))) throw new HttpFailure(409, 'The Agent could not take these images. Nothing was sent.', { code: 'owner_image_refused', owner_attachment: this.attachment(result) })
    if (!result.receipt || !('admission_id' in result.receipt)) throw new HttpFailure(409, 'The owner did not confirm this admission. Reconcile it before resending.', { owner_attachment: this.attachment(result), outcome_unknown: result.state === 'unavailable' })
    const snapshot = result.snapshot
    // A fast refusal can settle before submit returns; its retained completion still belongs to this input.
    const refused = result.receipt.status === 'terminal' && result.receipt.outcome === 'failed'
    const watch = snapshot && (refused || snapshot.running || snapshot.pending.some((p) => p.status === 'queued' || p.status === 'started'))
      ? this.watches.get(target.key) ?? this.watch(target, base, snapshot, refused ? str(result.receipt.admission_id) : undefined) : null
    this.deps.events.publish('owner_admission', { profile: target.profile, sessionId: sid })
    try {
      const session = await this.view(base, result, watch?.stream ?? null, target)
      // TAL-3596: an ended input names its own saved row, never the stream of another turn that runs now.
      const settled = requestId && result.receipt.status === 'terminal' && !refused
      const saved = (from: Row) => (Array.isArray(from.messages) ? from.messages as Row[] : []).find((m) => m.request_id === requestId)
      const prompt = settled ? saved(session) ?? saved(await this.view(base, result, watch?.stream ?? null, target, null)) : null
      const outcome = settled ? { ok: true, status: 'settled', user_message_id: prompt?.message_id ?? null }
        : watch ? { stream_id: watch.stream, turn_id: watch.stream } : {}
      return { receipt: result.receipt, row: { session_id: sid, ...outcome, owner_attachment: session.owner_attachment, admission_id: result.receipt.admission_id, session } }
    } catch (error) {
      if (activity && refused) throw new HttpFailure(409, MESSAGE_REFUSED)
      if (activity) throw new HttpFailure(503, 'The owner accepted this message, but its display could not be read. Reconcile before resending.', { outcome_unknown: true, admission_id: result.receipt.admission_id })
      throw error
    }
  }

  /** A deleted chat leaves no retained sender text in presentation receipts. */
  async forgetActivities(sid: string, profile: string | null): Promise<void> {
    const home = this.deps.profileHome(profile || this.deps.activeProfile())
    await this.deps.activityDocuments?.delete('talaria-activities', ownerStateId(JSON.stringify([home, sid])))
  }

  /** Whether this chat runs on a canonical owner: the classification no client derives. */
  async owns(sid: string): Promise<boolean> {
    return await this.target(sid) !== null
  }

  async action(sid: string, params: Omit<GatewaySessionParams, 'session_id' | 'profile_home'>, serverOwner: boolean): Promise<GatewaySessionResult> {
    const target = await this.target(sid)
    if (!target) throw new HttpFailure(403, 'This session has no canonical owner')
    if (params.action === 'mutate' && params.operation === 'workspace') {
      try {
        const cwd = await this.deps.service.deps.workspaces.resolveTrusted(str(params.payload?.cwd), target.profile, serverOwner)
        params = { ...params, payload: { ...params.payload, cwd } }
      } catch { throw new HttpFailure(400, 'The workspace must be trusted before selecting it') }
    }
    const reasoningPick = params.action === 'mutate' && params.operation === 'reasoning'
    const effort = params.payload?.effort
    if (reasoningPick && effort !== null && (typeof effort !== 'string' || !effort || !validReasoningEffort(effort))) throw new HttpFailure(400, `Unknown reasoning effort '${str(effort)}'`)
    if (reasoningPick && typeof effort === 'string' && effort.trim().toLowerCase() === PERSISTENT_REASONING_EFFORT) {
      const snap = this.observations.get(target.key)?.snapshot ?? (await this.call(target, { action: 'snapshot' })).snapshot
      const model = str(snap?.info.model).trim()
      const provider = str(snap?.info.provider).trim()
      const baseUrl = str(snap?.info.base_url).trim()
      const details = model ? await this.routeEffortDetails(target, model, provider, baseUrl) : { efforts: [], persistent_rejection: null }
      if (!details.efforts.includes(PERSISTENT_REASONING_EFFORT)) {
        throw new HttpFailure(400, persistentRejectionMessage(model, details.persistent_rejection))
      }
    }
    if (params.action === 'react') {
      const current = await this.call(target, { action: 'snapshot' })
      const row = current.snapshot?.messages.find((row) => row.row_id === params.row_id)
      if (!row || current.snapshot?.reactions_supported !== true || !this.attachment(current).can_submit
          || !['user', 'assistant'].includes(str(row.role))) throw new HttpFailure(409, 'Reactions are unavailable for this message')
    }
    let result = await this.call(target, params)
    if ((params.action === 'react' || reasoningPick) && result.state === 'unavailable') {
      // Read the owner after a lost ACK; never replay the write.
      result = await this.call(target, { action: 'snapshot' })
      if (result.state !== 'attached' || !result.snapshot) throw new HttpFailure(503, 'Could not confirm the change. Reconnect to read its current value.', { outcome_unknown: true })
    }
    if (result.state !== 'attached' || !result.snapshot) throw new HttpFailure(409, 'The owning Agent refused the action', { owner_attachment: this.attachment(result) })
    if (reasoningPick && result.receipt) {
      const status = (result.receipt as Row).status
      // An unknown receipt never means applied.
      if (status !== undefined && status !== 'deferred') throw new HttpFailure(409, 'The owning Agent refused the action', { owner_attachment: this.attachment(result) })
      if (status === 'deferred') this.deferredReasoning.set(target.key, { epoch: result.snapshot.authority_epoch, replay: result.snapshot.replay_epoch, effort: effort as string | null })
      else this.deferredReasoning.delete(target.key)
    }
    // A level chosen with a model supersedes one still held.
    if (params.action === 'mutate' && params.operation === 'model' && params.payload?.reasoning !== undefined) this.deferredReasoning.delete(target.key)
    if (params.action === 'react') this.changed(target)
    this.deps.events.publish('owner_changed', { profile: target.profile, sessionId: sid })
    return result
  }

  private async connectionTarget(sid: string): Promise<Target> {
    const target = await this.target(sid)
    if (!target) throw new HttpFailure(403, 'This session has no canonical owner')
    return target
  }

  private async connectionRead(target: Target, epoch: number, opId: string): Promise<ConnectorOperationView> {
    const result = await this.call(target, { action: 'connection_status', op_id: opId, authority_epoch: epoch })
    if (result.state === 'attached' && result.connection) return this.connectionView(target, epoch, result.connection)
    if (result.state === 'stopped') throw connectionRefused('not_found')
    if (result.state === 'unavailable') throw new HttpFailure(503, 'Could not read this connection from its owner.', { code: 'connectors_failed', outcome_unknown: true })
    throw connectionRefused(result.reason)
  }

  /** The operation as its exact owner holds it now. Opens no Agent, account or operation. */
  /**
   * TAL-1336: the processes and subagents the session's owner runs, read through that owner alone. Null: not an owner
   * chat. A managed worker the owner cannot project is `unsupported`; nothing else is guessed for it.
   */
  async work(sid: string, profile?: string): Promise<OwnerWorkRead | null> {
    const target = await this.target(sid, profile)
    if (!target) return null
    const result = await this.call(target, { action: 'work_list' })
    if (result.state === 'attached' && result.work) {
      // Display text follows the redaction policy; process and subagent ids stay native, since controls address them.
      const redact = (text: string) => redactString(text, this.deps.redactEnabled())
      // TAL-2072: a child the roster dropped once it ended stays listed, and readable, while its owner serves stored transcripts.
      const listed = new Set(result.work.subagents.map((a) => a.subagent_id))
      const finished = result.work.transcripts ? [...this.finishedChildren.get(target.key) ?? []]
        .filter(([id, child]) => child.epoch === result.work!.authority_epoch && !listed.has(id))
        .map(([subagent_id, child]) => ({ subagent_id, goal: child.goal, status: child.status, started_at: child.started_at, completed_at: child.completed_at, accepting_steer: false, resident: false })) : []
      const work = { ...result.work, processes: result.work.processes.map((p) => ({ ...p, command: redact(p.command), output_tail: redact(p.output_tail) })),
        subagents: [...result.work.subagents, ...finished].map((a) => ({ ...a, goal: redact(a.goal) })) }
      return { home: target.home, state: 'available', work }
    }
    return { home: target.home, state: result.reason === 'unsupported_projection' ? 'unsupported' : 'unavailable', work: null }
  }

  /**
   * A subagent's transcript from its owner: its newest stored rows, running or finished, from an owner that serves them
   * (TAL-2072), else a resident child's live tail. Null when the owner cannot serve either.
   */
  async workTail(sid: string, profile: string | undefined, ref: OwnerWorkRef): Promise<string | null> {
    const target = await this.target(sid, profile)
    if (!target) return null
    const fields = { work_kind: ref.kind, work_id: ref.id, authority_epoch: ref.epoch }
    if (ref.transcript) {
      const result = await this.call(target, { action: 'work_transcript', ...fields })
      return result.state === 'attached' && result.work_transcript?.available ? redactString(transcriptText(result.work_transcript.rows), this.deps.redactEnabled()) : null
    }
    const result = await this.call(target, { action: 'work_tail', ...fields })
    return result.state === 'attached' && result.work_tail?.available ? redactString(result.work_tail.text, this.deps.redactEnabled()) : null
  }

  /**
   * TAL-1342: the path or reference before the caret, completed by the chat's owner from its frozen workspace. A word that
   * names another root is refused before the owner is asked; the owner answers nothing for a remote or sandboxed backend.
   */
  async completePath(sid: string, before: string, workspaceAllowed?: (cwd: string, profile: string) => Promise<boolean>): Promise<PathCompletions> {
    const none = (available: boolean, reason: PathCompletions['reason'] = null): PathCompletions => ({ available, reason, replace_from: null, items: [] })
    const target = await this.target(sid)
    if (!target) return none(false, 'not_owner_chat')
    const word = pathCompletionWord(before)
    if (!word) return none(true)
    if (outsideWorkspace(word.word)) return none(true, 'outside_workspace')
    if (workspaceAllowed) {
      // A caller without server authority lists only a workspace it could browse: the frozen cwd of the owner this server
      // observes for the chat. Without an observation there is no known cwd, and nothing is listed.
      const cwd = (this.observations.get(target.key) ?? this.watches.get(target.key))?.snapshot.info.cwd
      if (typeof cwd !== 'string' || !cwd || !(await workspaceAllowed(cwd, target.profile))) return none(false, 'workspace_not_allowed')
    }
    const result = await this.call(target, { action: 'complete_path', word: word.word })
    if (result.state !== 'attached' || !result.completion) return none(false, 'owner_unavailable')
    return { available: true, reason: null, replace_from: word.replace_from, items: pathCompletionItems(result.completion.items, word.word) }
  }

  /** TAL-2072: a child's completion as its owner announced it, kept for the roster read that no longer lists the child. */
  private rememberFinished(target: Target, epoch: number, data: Row): void {
    if (typeof data.subagent_id !== 'string' || !data.subagent_id || typeof data.status !== 'string' || !data.status) return
    const children = this.finishedChildren.get(target.key) ?? new Map()
    const completed = this.deps.now()
    const duration = typeof data.duration_seconds === 'number' && Number.isFinite(data.duration_seconds) && data.duration_seconds >= 0 ? data.duration_seconds : null
    keepRecent(children, data.subagent_id, { epoch, goal: str(data.goal), status: data.status, completed_at: completed, started_at: duration === null ? null : completed - duration }, FINISHED_CHILDREN)
    keepRecent(this.finishedChildren, target.key, children, STORED_CHATS)
  }

  /**
   * One row's Stop (`process.kill` or `subagent.interrupt`) or a subagent's steer, fenced to the owner that listed it.
   * An owner that moved on reads as not found; a lost answer is unknown and never sent again.
   */
  async workControl(sid: string, profile: string | undefined, ref: OwnerWorkRef, verb: 'stop' | 'steer', text?: string): Promise<OwnerWorkOutcome> {
    const target = await this.target(sid, profile)
    if (!target) return 'not_found'
    const result = await this.call(target, { action: verb === 'stop' ? 'work_stop' : 'work_steer', work_kind: ref.kind, work_id: ref.id, authority_epoch: ref.epoch, ...(text === undefined ? {} : { text }) })
    if (result.state === 'attached' && result.work_outcome) return result.work_outcome
    if (result.state === 'unavailable') throw new HttpFailure(503, 'Could not confirm what the owning Agent did. Background Work shows its current state.', { outcome_unknown: true })
    if (['owner_changed', 'stale_generation', 'not_found', 'process_not_found'].includes(str(result.reason))) return 'not_found'
    throw new HttpFailure(409, 'The owning Agent refused the action')
  }

  async connection(sid: string, epoch: number, opId: string): Promise<ConnectorOperationView> {
    return this.connectionRead(await this.connectionTarget(sid), epoch, opId)
  }

  /**
   * One move on the owner's operation, rechecked against what it offers at dispatch. A lost acknowledgment is reconciled
   * by reading the same operation, never by resending: the move may have landed, and it may have carried credentials.
   */
  async connectionMove(sid: string, epoch: number, opId: string, requested: ConnectorMove, serverOwner = false): Promise<ConnectorOperationView> {
    const target = await this.connectionTarget(sid)
    const view = await this.connectionRead(target, epoch, opId)
    const move = offeredMove(view, requested)
    if (!move) throw connectionRefused(null)
    if (moveRequiresOwner(view, move) && !serverOwner) throw new HttpFailure(403, 'Only the server owner can approve or retry local connection changes.', { code: 'not_owner' })
    const fence = { op_id: opId, authority_epoch: epoch }
    const row = view.targets.find((candidate) => candidate.name === move.target)
    const result = await this.call(target, move.action === 'wake' ? { action: 'connection_wake', ...fence }
      : move.action === 'retry' && row?.kind === 'connector' ? { action: 'connection_retry', ...fence, connector: row.name }
      : { action: 'connection_respond', ...fence, connection_answer: move.action === 'continue' ? { settled_by: 'continue' }
        : { targets: [{ name: move.target!, status: move.action === 'skip' ? 'skipped' : 'approved', ...(move.env ? { env: move.env } : {}) }] } })
    if (result.state === 'refused' || result.state === 'incompatible') throw connectionRefused(result.reason)
    this.changed(target)
    if (result.connection?.op_id === opId) return this.connectionView(target, epoch, result.connection)
    if (result.connection_settled) return settledConnection(view)
    try {
      return await this.connectionRead(target, epoch, opId)
    } catch (error) {
      // The owner closes an operation when it settles, so a move that lands last finds nothing left to read.
      if (error instanceof HttpFailure && error.status === 404) return settledConnection(view)
      throw error
    }
  }

  /** The draft only fills the composer for review, so it is masked like the display preview (TAL-1884). */
  async retry(sid: string, admissionId: string, generation: number): Promise<string> {
    const target = await this.target(sid)
    if (!target) throw new HttpFailure(403, 'This session has no canonical owner')
    const current = await this.fences(target)
    const admission = current.snapshot?.pending.find((p) => p.admission_id === admissionId && p.status === 'unknown' && p.execution_generation === generation)
    if (!admission) throw new HttpFailure(409, 'The unknown admission is stale')
    const text = retryText(admission)
    if (text === null) throw new HttpFailure(409, 'The original input text is unavailable; inspect the owner before discarding this work')
    await this.action(sid, { action: 'discard', admission_id: admissionId, execution_generation: generation }, true)
    return redactString(text, this.deps.redactEnabled())
  }

  private prompts(snapshot: GatewaySnapshot | null, sid: string, batch: Batch | null, restarting = false): PendingPrompts {
    const pending = new PendingPrompts(new SessionEventBus(), this.deps.now)
    for (const prompt of snapshot?.prompts ?? []) {
      const data = { ...prompt, session_id: sid, request_id: prompt.prompt_id, timeout_seconds: 0, allowed_choices: prompt.choices, can_enable_yolo: false, can_deny_with_instruction: !restarting }
      if (prompt.kind === 'approval') pending.submitApproval(sid, { ...data, approval_id: prompt.prompt_id })
      else if (prompt.kind === 'clarify') pending.submitClarify(sid, { ...data, clarify_id: prompt.prompt_id })
    }
    // A fully locked batch waits only for the owner's withdrawal; nothing is left to ask.
    if (batch?.remaining.length) {
      const entry = pending.submitClarify(sid, { session_id: sid, clarify_id: batch.request_id, request_id: batch.request_id, timeout_seconds: 0, questions: batch.questions })
      for (const step of entry.steps as ClarifyStep[]) step.answered = !batch.remaining.includes(step.qid)
    }
    return pending
  }

  /** The batch the target's live watch received; the owner asks it once, of the viewers attached when it parks. */
  private batch(target: Target): Batch | null { return this.watches.get(target.key)?.batch ?? null }

  /** Locks each answer; the owner settles the batch on the lock that leaves nothing open. */
  private async lockBatch(target: Target, batch: Batch, answers: ClarifyAnswers): Promise<void> {
    for (const [qid, answer] of Object.entries(answers)) {
      const result = await this.call(target, { action: 'clarify_lock', request_id: batch.request_id, question_id: qid, answer: Array.isArray(answer) ? JSON.stringify(answer) : answer })
      if (result.state === 'attached' && result.lock?.status === 'ok') { batch.remaining = result.lock.remaining ?? []; continue }
      if (result.lock?.status === 'expired') batch.remaining = []
      // An unconfirmed lock keeps the card and its answers for a retry; an ended batch or a refusal is stale.
      throw new HttpFailure(result.state === 'unavailable' ? 503 : 409, 'The owning Agent did not accept this answer', { owner_attachment: this.attachment(result) })
    }
  }

  async pending(sid: string, kind: 'approval' | 'clarify'): Promise<{ pending: Row | null; pending_count: number }> {
    const target = await this.target(sid)
    if (!target) throw new HttpFailure(404, 'Session not found')
    const result = await this.fences(target)
    const pending = this.prompts(result.snapshot, sid, this.batch(target), result.restarting === true)
    const envelope = kind === 'approval' ? pending.approvalPending(sid) : pending.clarifyPending(sid)
    return { pending: envelope.pending ? redactNestedMessageContainers(envelope.pending, this.deps.redactEnabled()) as Row : null, pending_count: envelope.pending_count }
  }

  async respond(sid: string, kind: 'approval' | 'clarify', id: string, value: unknown, include?: number[]): Promise<boolean> {
    const target = await this.target(sid)
    if (!target) return false
    const current = await this.fences(target)
    const batch = this.batch(target)
    const pending = this.prompts(current.snapshot, sid, batch)
    if (current.state !== 'attached') throw new HttpFailure(403, 'This canonical session is read-only while its owner is unavailable')
    if (kind === 'clarify' && batch?.remaining.length && batch.request_id === id) {
      const entry = pending.peekClarify(sid, id)
      const reply = entry && value !== null ? clarifyReply(entry, value as never) : null
      if (reply === null) throw new HttpFailure(400, 'Answer every question in the pending clarification')
      await this.lockBatch(target, batch, (JSON.parse(reply) as { answers: ClarifyAnswers }).answers)
      return true
    }
    const prompt = current.snapshot?.prompts.find((p) => p.kind === kind && p.prompt_id === id)
    if (!prompt) throw new HttpFailure(409, 'The owner prompt is stale')
    const offered = kind === 'approval' ? pending.peekApproval(sid, id).entry : null
    if (offered && !approvalAllows(offered, str(value))) throw new HttpFailure(409, 'The owner did not offer this choice')
    const kept = offered ? approvalInclude(offered, str(value), include) : undefined
    let text = ''
    if (kind === 'clarify') {
      const entry = pending.peekClarify(sid, id)
      const answer = entry && value !== null ? clarifyReply(entry, value as never) : null
      if (answer === null) throw new HttpFailure(400, 'Answer every question in the pending clarification')
      text = answer
    }
    await this.action(sid, { action: kind, prompt_id: id, execution_generation: Number(prompt.execution_generation), ...(kind === 'approval' ? { choice: str(value) as 'once' | 'session' | 'always' | 'deny', ...(kept ? { include: kept } : {}) } : { text }) }, true)
    if (kind === 'approval') pending.resolveApproval(sid, id)
    else pending.resolveClarify(sid, id)
    return true
  }

  /**
   * TAL-1912: the instruction of a deny, to this prompt's running turn. A refused steer queues in this session under an
   * id stable for the prompt; a lost acknowledgment may have landed, so it is never sent anywhere else. Throws when
   * nothing took the text, which leaves the prompt held for another answer.
   */
  async tell(sid: string, promptId: string, text: string): Promise<ApprovalInstructionOutcome> {
    const target = await this.target(sid)
    if (!target) throw new HttpFailure(404, 'Session not found')
    const current = await this.fences(target)
    const entry = this.prompts(current.snapshot, sid, this.batch(target), current.restarting === true).peekApproval(sid, promptId).entry
    if (entry?.can_deny_with_instruction !== true) throw new HttpFailure(409, 'This approval does not take an instruction')
    const steer = await this.call(target, { action: 'steer', execution_generation: Number(entry.execution_generation), text })
    if (steer.state === 'unavailable') return 'unconfirmed'
    // A voice-stop phrase reaches no agent, and the owner has already done what it asks.
    if (steer.state === 'attached' && (steer.receipt?.voice_stopped === true || steer.receipt?.status === 'queued' || steer.receipt?.status === 'redirected')) return 'steered'
    let receipt: GatewaySessionResult['receipt'] | undefined
    try {
      receipt = (await this.admit(sid, { message: text, submission_id: `approval-instruction-${createHash('sha256').update(promptId).digest('hex').slice(0, 64)}` }))?.receipt
    } catch (error) {
      if (error instanceof HttpFailure && error.extra.outcome_unknown === true) return 'unconfirmed'
      throw error
    }
    // The owner can settle an admission refused at once; a queued input cannot have run while its turn waits on this prompt.
    if (receipt && 'admission_id' in receipt && receipt.status === 'terminal' && receipt.outcome === 'failed') throw new HttpFailure(409, 'The owning Agent refused this instruction')
    return 'queued'
  }

  async cancel(stream: string): Promise<boolean | null> {
    const found = [...this.watches.entries()].find(([, w]) => w.stream === stream)
    if (!found) return null
    const [key, watch] = found
    const [home, sid] = JSON.parse(key) as [string, string]
    // A request bound to another profile must never control this watch.
    if (this.deps.profileHome(this.deps.activeProfile()) !== home) throw new HttpFailure(404, 'Session not found')
    if (!watch.snapshot.running) return false
    await this.action(sid, { action: 'interrupt', execution_generation: watch.snapshot.execution_generation }, true)
    return true
  }

  private watch(target: Target, base: Row, snapshot: GatewaySnapshot, admissionId?: string): Watch {
    const watch: Watch = { stream: `${ownerStreamPrefix(target.home)}${randomUUID()}`, controller: new AbortController(), snapshot, batch: null, restarting: false }
    this.watches.set(target.key, watch)
    const observation = this.transport(target, base, snapshot)
    const release = this.lease(observation)
    let activeAdmission = admissionId ?? runningAdmission(snapshot)?.admission_id ?? snapshot.pending.find((p) => !p.steering)?.admission_id
    let receive: ((frame: StreamFrame, parsed?: GatewaySessionResult) => void) | null = null
    const buffered: [StreamFrame, (GatewaySessionResult | undefined)?][] = [[{ event: 'snapshot', seq: 0, data: { state: 'attached', reason: null, snapshot, receipt: null, replaying: true } }]]
    const completed = observation.completion?.data as Row | undefined
    if (completed?.authority_epoch === snapshot.authority_epoch && completed.replay_epoch === snapshot.replay_epoch
        && completed.execution_generation === snapshot.execution_generation && ((completed.payload ?? {}) as Row).admission_id === activeAdmission) buffered.push([observation.completion!])
    if (!observation.replaying) buffered.push([{ event: 'replay_complete', seq: 0, data: {} }])
    const listener = (frame: StreamFrame, parsed?: GatewaySessionResult) => {
      if (receive) receive(frame, parsed)
      else if (buffered.length < 4096) buffered.push([frame, parsed])
      else watch.controller.abort()
    }
    observation.listeners.add(listener)
    watch.controller.signal.addEventListener('abort', () => { observation.listeners.delete(listener); release() }, { once: true })
    const registry = this.deps.registry
    const channel = registry.create(watch.stream, target.sid)
    // TAL-1422: a run attached mid-plan shows its plan before the owner writes it again.
    registry.registerActiveRun({ stream_id: watch.stream, session_id: target.sid, phase: 'running', started_at: this.deps.now(), workspace: str(base.workspace), model: str(base.model) || null, provider: null, ephemeral: false, origin: 'user', plan: this.ownerPlan(target, watch.snapshot) })
    // TAL-1564: the sidebar row turns streaming now, including for an idle observation whose owner just started a run.
    this.deps.events.publish('owner_changed', { profile: target.profile, sessionId: target.sid })
    let chain = Promise.resolve()
    let terminal = false
    let streamError: unknown = null
    let closeWriter: RunJournalWriter | null = null
    const enqueue = (work: () => Promise<void>) => {
      chain = chain.then(async () => { if (!terminal && !streamError) await work() })
        .catch((error: unknown) => { streamError = error; watch.controller.abort() })
    }
    const worker = async () => {
      // Same persisted IDs can exist in separate homes. Native observation journals must not
      // join the sid-only direct-chat journal; the owner retains the canonical transcript.
      const journalSession = ownerStateId(target.key)
      const writer = await this.deps.journal.writer(journalSession, watch.stream)
      closeWriter = writer
      let completion: { admission: string; message: string; type: 'cron_session_read_only'; code: 'cron_session_read_only'; retryable: false } | null = null
      let replaying = true
      let liveRunning = false
      let usage: Row = {}
      let reasoning = ''
      // TAL-1723: a stable title snapshot is due only after reasoning grew, as on direct turns.
      let reasoningChanged = false
      let titles = new ReasoningTitleTracker()
      // TAL-2481: the run's activity groups, numbered as its settled scene numbers them, as on direct turns (TAL-2332).
      let groups = new LiveActivityGroups()
      // The subagent rows already in a group, by row id, and whether each still waits for a slot (TAL-3370).
      let subagents = new Map<string, boolean>()
      // TAL-1723: the Show reasoning preference, read once, again after `session.info`, and when the config file's
      // fingerprint changed (checked at most once per second), never once per streamed frame.
      // A failed read hides reasoning but keeps no fingerprint, so the next check reads again.
      let show: { value: boolean; fingerprint: string | null; checkedAt: number } | null = null
      const showReasoning = async (): Promise<boolean> => {
        const at = this.deps.now()
        if (show && at - show.checkedAt < 1) return show.value
        const fingerprint = this.deps.configFingerprint?.(target.home) ?? ''
        if (show?.fingerprint !== fingerprint) {
          show = await this.deps.showReasoning(target.home).then((value) => ({ value, fingerprint, checkedAt: at }), () => ({ value: false, fingerprint: null, checkedAt: at }))
        } else show.checkedAt = at
        return show.value
      }
      const calls = registry.liveToolCalls.get(watch.stream)!
      // TAL-2903: streamed prose leaves without audio tags, as a direct turn's does.
      let audioTags = new AudioTagStream()
      const put = async (event: string, data: Row): Promise<Row> => {
        let shown = data
        for (const [name, frame] of audioTags.frames(event, data)) shown = await publish(name, frame)
        return shown
      }
      const publish = async (event: string, data: Row): Promise<Row> => {
        let safe = event === 'tool' || event === 'tool_complete' ? publicToolFrame(data, this.deps.redactEnabled()) : event === 'connect_card' ? data : redactNestedMessageContainers(data, this.deps.redactEnabled()) as Row
        if (data.session) safe = { ...safe, session: keepConnection(safe.session as Row, data.session as Row) }
        // Progress is ephemeral, just like direct turns; a reload gets the channel's latest value after journal replay.
        if (event === 'tool_progress') { channel.put([event, safe, null, this.deps.redactEnabled()]); return safe }
        // As a direct turn's: a frame the journal could not store still goes live, without an id.
        const id = await writer.appendSseEvent(event, safe).then((record) => record.event_id, (error: unknown) => {
          registry.degradedJournals.add(watch.stream)
          this.deps.log(`[webui] WARNING: run journal append failed for ${watch.stream}/${event}: ${error instanceof Error ? error.message : String(error)}`)
          return null
        })
        channel.put([event, safe, id])
        return safe
      }
      const clearTools = async () => {
        for (const call of calls) if (call.progress) await put('tool_progress', { id: call.tid, progress: null })
        calls.length = 0
      }
      const resetProjection = async () => { await clearTools(); audioTags = new AudioTagStream(); liveRunning = false; reasoning = ''; reasoningChanged = false; usage = {}; completion = null; titles = new ReasoningTitleTracker(); groups = new LiveActivityGroups(); subagents = new Map() }
      const meter = async (data: Row, complete = false) => {
        usage = { ...usage, ...ownerUsage(data, complete) }
        if (['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'].every((key) => typeof usage[key] === 'number')) await put('metering', { session_id: target.sid, usage: { ...usage, estimated_cost: usage.estimated_cost ?? null }, tps: usage.tps ?? null, tps_available: usage.tps !== undefined, estimated: false })
      }
      const finish = async () => {
        // A model pick resolves at the owner's next claim boundary, after the turn becomes idle.
        if (terminal || replaying || this.modelMutations.has(target.key) || this.currentModelChange(target, watch.snapshot)?.state === 'deferred') return
        terminal = true
        // A new claim may arrive while this turn's receipt is being read. Give it its own projection immediately.
        if (this.watches.get(target.key) === watch) this.watches.delete(target.key)
        registry.activeRuns.delete(watch.stream)
        await clearTools()
        const current = await this.call(target, { action: 'snapshot' })
        const rawReceipt = activeAdmission ? (await this.call(target, { action: 'receipt', admission_id: activeAdmission })).receipt : null
        const receipt = rawReceipt && 'admission_id' in rawReceipt ? rawReceipt : null
        const cancelled = receipt?.outcome === 'interrupted' || receipt?.outcome === 'cancelled'
        const failed = current.state !== 'attached' || receipt?.status !== 'terminal' || receipt.outcome !== 'completed' && !cancelled
        const refusal = current.state === 'attached' && current.snapshot && sameExecution(current.snapshot, watch.snapshot)
          && receipt?.status === 'terminal' && receipt.outcome === 'failed' && completion && completion.admission === activeAdmission
          && receipt.authority_epoch === watch.snapshot.authority_epoch && receipt.execution_generation === watch.snapshot.execution_generation
          ? { message: completion.message, type: completion.type, code: completion.code, retryable: completion.retryable } : null
        const pendingSteer = receipt?.status === 'terminal' && receipt.admission_id === activeAdmission
          && receipt.authority_epoch === watch.snapshot.authority_epoch && receipt.execution_generation === watch.snapshot.execution_generation
          && typeof receipt.pending_steer === 'string' && receipt.pending_steer.trim()
          ? receipt.pending_steer : null
        const noticeSteer = pendingSteer
          ? redactString(pendingSteer, this.deps.redactEnabled()).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()
          : ''
        // TAL-3123: persist the unapplied steer in session.notices (surviving replay-epoch resets until TTL) so both
        // Web and App render it for recovery without auto-replaying into an exhausted or rewound turn.
        if (noticeSteer && activeAdmission) {
          this.addNativeNotice(target, `pending-steer:${ownerStateId(activeAdmission)}`, {
            text: `Unapplied steer: ${noticeSteer}`, level: 'warn', kind: 'ttl', ttl_ms: REVIEW_SUMMARY_TTL_MS, lapses_with_agent: false,
          })
        }
        // A terminal frame for the previous generation must not overwrite the newer turn's state.
        const session = current.snapshot && !sameExecution(current.snapshot, observation.snapshot)
          ? undefined : { ...await this.view(base, current, null, target), ...usage }
        if (session) session.activity_phase = await this.deps.service.deps.sessionActivity?.(target.sid, target.profile, { terminalPhase: cancelled ? 'cancelled' : failed ? 'failed' : 'completed' })
        if (noticeSteer) {
          await put('notices', { session_id: target.sid, notices: this.nativeNotices(target, current.snapshot ?? watch.snapshot) })
          await put('steer_withdrawn', { steer_id: null, reason: 'stopped', text: pendingSteer! })
        }
        await put(cancelled ? 'cancel' : failed ? 'apperror' : 'done', { session_id: target.sid,
          terminal_state: cancelled ? 'cancelled' : failed ? 'error' : 'completed',
          ...(failed ? refusal ?? { message: 'The owning Agent could not complete this turn', type: current.reason ?? 'owner_turn_failed' } : {}),
          ...(Object.keys(usage).length ? { usage } : {}),
          ...(session ? { session } : {}) })
        if (liveRunning && !cancelled && !failed && activeAdmission && receipt?.admission_id === activeAdmission && receipt.authority_epoch === watch.snapshot.authority_epoch
            && receipt.execution_generation === watch.snapshot.execution_generation) {
          const { authority_epoch, replay_epoch, execution_generation } = watch.snapshot
          const run = { identity: JSON.stringify(['owner', target.sid, authority_epoch, replay_epoch, execution_generation, activeAdmission]), promptId: activeAdmission }
          // The display window may omit the admission prompt. Use the owner snapshot even if it contains a newer turn.
          const snapshot = current.snapshot
          const transcript = snapshot?.authority_epoch === authority_epoch && snapshot.replay_epoch === replay_epoch
            ? { title: str(snapshot.info.title) || base.title, messages: [...attachRows(snapshot)] } : null
          // The run's views named its prompt's row by its admission id (TAL-3604).
          if (transcript) await this.nameRows(target, transcript.messages, null, true)
          this.deps.onWebCompletion?.(target.profile, target.sid, run, transcript)
        }
        await put('stream_end', { session_id: target.sid })
        watch.controller.abort()
      }
      // Reconcile after the last in-flight mutation releases its fence, in the same order as owner frames.
      watch.reconcile = () => {
        enqueue(async () => {
          if (!watch.snapshot.running && !watch.snapshot.pending.some((p) => p.status === 'queued' || p.status === 'started')) await finish()
        })
      }
      let pending = this.prompts(snapshot, target.sid, watch.batch)
      let ran = snapshot.running
      let watchInfoSequence = snapshot.last_sequence
      let shownConnection: ConnectorOperationView | null = null
      /** One view per operation: each change replaces it, and an operation a snapshot no longer holds settles it. */
      const showConnection = async (current: ConnectorOperationView | null) => {
        const next = current ?? (shownConnection && !shownConnection.settled ? settledConnection(shownConnection) : null)
        if (!next || isDeepStrictEqual(next, shownConnection)) return
        shownConnection = next
        await put('connect_card', next)
      }
      const prompts = async (snap: GatewaySnapshot) => {
        watch.snapshot = snap
        pending = this.prompts(snap, target.sid, watch.batch, watch.restarting)
        const approval = pending.approvalPending(target.sid)
        if (approval.pending) await put('approval', { ...approval.pending, pending_count: approval.pending_count })
        const clarify = pending.clarifyHeadFrame(target.sid)
        if (clarify) await put('clarify', clarify)
        await showConnection(this.snapshotConnection(target, snap))
      }
      await prompts(snapshot)
      if (watch.controller.signal.aborted) return
      receive = (frame, parsed) => {
          enqueue(async () => {
            if (frame.event === 'replay_complete') {
              replaying = false
              liveRunning ||= watch.snapshot.running
              if (!watch.snapshot.running && !watch.snapshot.pending.some((p) => p.status === 'queued' || p.status === 'started')) await finish()
              return
            }
            if (frame.event === 'restarting') {
              // The owner entered a restart's after-turn wait after this watch attached: clients stop sending.
              watch.restarting = true
              await put('session_snapshot', { session: await this.view(base, { state: 'attached', reason: null, snapshot: watch.snapshot, receipt: null, restarting: true }, watch.stream, target) })
              return
            }
            if (frame.event === 'clarify_batch') {
              const batch = GatewayClarifyBatchSchema.parse(frame.data)
              watch.batch = { ...batch, remaining: batch.questions.map((q) => q.qid) }
              await prompts(watch.snapshot)
              return
            }
            if (frame.event === 'snapshot') {
              const result = parsed ?? GatewaySessionResultSchema.parse(frame.data)
              replaying = (frame.data as Row).replaying === true
              if (replaying) liveRunning = false
              if (!result.snapshot) return
              watchInfoSequence = result.snapshot.last_sequence
              if (result.replay_gap || !sameExecution(result.snapshot, watch.snapshot)) await resetProjection()
              // TAL-1422: an owner snapshot, a replay gap's included, replaces the plan the run's Live Activity shows.
              registry.notePlan(watch.stream, this.ownerPlan(target, result.snapshot))
              await put('session_snapshot', { session: await this.view(base, result, watch.stream, target), replay_gap: result.replay_gap === true })
              await prompts(result.snapshot)
              liveRunning ||= !replaying && result.snapshot.running
              if (!result.snapshot.running && !result.snapshot.pending.some((p) => p.status === 'queued' || p.status === 'started')) await finish()
              return
            }
            const event = frame.data as Row
            const data = (event.payload ?? {}) as Row
            const kind = str(event.type)
            if (isNoticeEvent(event, data)) {
              await put('notices', { session_id: target.sid, notices: this.nativeNotices(target, observation.snapshot) })
              return
            }
            if (kind === 'connection.request' || kind === 'connection.update') {
              const operation = keepToolCall(ConnectorOperationSnapshotSchema.parse(data), watch.snapshot.pending_connection)
              watch.snapshot = { ...watch.snapshot, pending_connection: operation.settled ? null : operation }
              await showConnection(this.connectionView(target, watch.snapshot.authority_epoch, operation))
              return
            }
            if (kind === 'todo.updated') {
              const todos = normalizeTodoSnapshot(data)
              if (todos) registry.notePlan(watch.stream, todos.plan_progress as PlanProgress)
              await put('todo_state', { ...todos, session_id: target.sid, stream_id: watch.stream, source: 'live' })
              return
            }
            if (kind === 'request.cancel') {
              // The owner withdraws a settled, timed-out or interrupted batch from every viewer.
              if (!watch.batch || watch.batch.request_id !== data.id) return
              watch.batch = null
              await prompts(watch.snapshot)
              if (!pending.clarifyHeadFrame(target.sid)) await put('clarify', { status: 'resolved', clarify_id: data.id })
              return
            }
            if (kind === 'session.updated') {
              // Idle owner mutations carry no execution stamp. The sidecar scopes their subscription and replay.
              if (event.session_id !== target.sid
                  || event.authority_epoch !== undefined && event.authority_epoch !== watch.snapshot.authority_epoch
                  || event.execution_generation !== undefined && event.execution_generation !== watch.snapshot.execution_generation) return
              if (data.operation !== 'model') return
              this.rememberModelChange(target, watch.snapshot, modelChange(data))
              const current = await this.call(target, { action: 'snapshot' })
              if (current.snapshot) watch.snapshot = current.snapshot
              await put('session_snapshot', { session: await this.view(base, current, watch.stream, target) })
              if (!watch.snapshot.running && !watch.snapshot.pending.some((p) => p.status === 'queued' || p.status === 'started')) await finish()
              return
            }
            if (kind === 'session.info') {
              show = null
              if (data.authority_epoch === undefined) {
                const next = mergeLocalSessionInfo(watch.snapshot, target.sid, event, data, watchInfoSequence)
                if (next) {
                  if (Number.isSafeInteger(event.seq)) watchInfoSequence = Number(event.seq)
                  watch.snapshot = next
                }
                return
              }
              if (data.authority_epoch !== watch.snapshot.authority_epoch) return
              if (Number(data.execution_generation) < watch.snapshot.execution_generation) return
              const firstClaim = !ran && data.running === true
              if (Number(data.execution_generation) > watch.snapshot.execution_generation) await resetProjection()
              watch.snapshot = { ...watch.snapshot, ...data }
              const claimed = runningAdmission(watch.snapshot)
              if (firstClaim && claimed) activeAdmission = claimed.admission_id
              ran ||= data.running === true
              liveRunning ||= !replaying && data.running === true
              if (firstClaim) await put('session_snapshot', { session: await this.view(base, { state: 'attached', reason: null, snapshot: watch.snapshot, receipt: null, restarting: watch.restarting }, watch.stream, target) })
              if (data.running === false && (ran || !watch.snapshot.pending.some((p) => p.status === 'queued' || p.status === 'started'))) await finish()
              return
            }
            if (event.authority_epoch !== watch.snapshot.authority_epoch || event.execution_generation !== watch.snapshot.execution_generation) return
            if (kind === 'message.delta') {
              const stable = reasoningChanged ? titles.stableSnapshot(reasoning) : null
              reasoningChanged = false
              if (stable !== null && await showReasoning()) await put('reasoning', { text: '', titles: stable })
              const text = str(data.text || data.delta || data.content)
              // Visible prose ends the open group.
              if (text.trim()) groups.close()
              await put('token', { text })
            }
            else if (kind === 'message.interim') {
              // TAL-3265: unstreamed commentary or a held first reply, projected as an owned turn's interim answer.
              const text = str(data.text)
              if (!text.trim()) return
              groups.close()
              if (data.already_streamed !== true) await put('interim_assistant', { text })
            }
            else if (kind === 'reasoning.delta') {
              reasoning += str(data.text)
              reasoningChanged = true
              if (await showReasoning()) await put('reasoning', { ...titles.prepare(reasoningEventPayload(data.text, reasoning)), ...groups.reasoning() })
            }
            else if (kind.startsWith('subagent.') && str(data.subagent_id)) {
              // Reuse the delegate activity row; each child keeps one identity through progress and completion.
              const complete = kind === 'subagent.complete'
              const visible = kind !== 'subagent.thinking' || await showReasoning()
              const preview = visible ? str(data.summary || data.tool_preview || data.text) : ''
              const id = `owner-subagent-${str(data.subagent_id)}`
              // The child's first frame takes its group; later progress keeps it, and its completion settles it there.
              const first = !complete && !subagents.has(id)
              const waiting = complete ? subagents.get(id) === true : data.status === CHILD_QUEUED
              subagents.set(id, waiting)
              // A child stopped while it waited never ran, so nothing failed.
              const stopped = complete && waiting && CHILD_CANCELLED.has(str(data.status))
              const failed = data.status !== 'completed' && !stopped
              const grouped = complete ? groups.complete(id, 'subagent_progress', failed) : first ? groups.start(id, 'subagent_progress') : {}
              await put(complete ? 'tool_complete' : 'tool', { id, name: 'subagent_progress',
                args: { task: str(data.goal) }, preview: preview || null,
                ...(stopped ? { is_error: false, stopped } : complete ? { is_error: failed, duration: data.duration_seconds } : waiting ? { waiting } : {}), ...grouped })
            }
            else if (kind === 'session.usage') await meter(data)
            else if (kind === 'message.complete') {
              if (event.session_id !== target.sid || event.replay_epoch !== undefined && event.replay_epoch !== watch.snapshot.replay_epoch) return
              // Only this owner-defined refusal is public; never forward provider diagnostics or private descriptor fields.
              const surface = data.error_surface as Row | undefined
              if (activeAdmission && data.admission_id === activeAdmission && data.outcome === 'failed' && data.status === 'error'
                  && surface?.layer === 'gateway' && surface.code === 'cron_session_read_only' && surface.retryable === false
                  && typeof data.text === 'string' && data.text.trim()) {
                completion = { admission: activeAdmission, message: data.text, type: 'cron_session_read_only', code: 'cron_session_read_only', retryable: false }
              }
              if (data.usage && typeof data.usage === 'object') await meter(data.usage as Row, true)
            }
            else if (kind === 'tool.start' || kind === 'tool.progress' || kind === 'tool.complete') {
              if (event.session_id !== target.sid || event.replay_epoch !== undefined && event.replay_epoch !== watch.snapshot.replay_epoch) return
              const id = str(data.tool_id) || str(data.tool_call_id)
              const call = calls.findLast((call) => call.tid === id)
              if (kind === 'tool.start') {
                if (id && call) return
                const started = { tid: id, name: data.name || data.tool_name, args: data.args ?? {}, done: false }
                calls.push(started)
                registry.noteToolEvent(watch.stream, this.deps.now(), true, started)
                // TAL-2340: a live start is when it arrived; a replayed one has no time of its own, so its row shows no timer.
                await put('tool', { ...data, id, name: data.name || data.tool_name, ...(replaying ? {} : { started_at: this.deps.now() }), ...groups.start(id, data.name || data.tool_name) })
              } else if (kind === 'tool.progress') {
                if (!id || !call || call.done || !watch.snapshot.running) return
                call.progress = toolProgress({ ...data, message: typeof data.message === 'string' ? redactString(data.message, this.deps.redactEnabled()) : null })
                await put('tool_progress', { id, progress: call.progress })
              } else {
                if (call?.done) return
                if (call) Object.assign(call, { done: true, progress: null })
                const frame = await put('tool_complete', { ...data, id, name: data.name || data.tool_name, progress: null, ...groups.complete(id, data.name || data.tool_name, data.is_error === true) })
                // TAL-2336: the run's activity names the call as its transcript row shows it: failed, with its outcome.
                if (call) Object.assign(call, { is_error: frame.is_error === true, ...(frame.result_view ? { result_view: frame.result_view } : {}), ...(typeof frame.process_id === 'string' ? { process_id: frame.process_id } : {}) })
                registry.noteToolEvent(watch.stream, this.deps.now(), false, call)
              }
            }
            else if (kind === 'approval.request' || kind === 'clarify.request') await prompts({ ...watch.snapshot, prompts: [...watch.snapshot.prompts.filter((p) => p.prompt_id !== data.prompt_id), { ...data, kind: kind.split('.')[0] }] })
            else if (kind === 'approval.settled' || kind === 'clarify.settled') {
              await prompts({ ...watch.snapshot, prompts: watch.snapshot.prompts.filter((p) => p.prompt_id !== data.prompt_id) })
              if (kind === 'approval.settled' && !pending.approvalPending(target.sid).pending) await put('approval_cleared', { pending_count: 0 })
              if (kind === 'clarify.settled' && !pending.clarifyHeadFrame(target.sid)) await put('clarify', { status: 'resolved', clarify_id: data.prompt_id })
            }

          })
      }
      for (const [frame, parsed] of buffered.splice(0)) receive(frame, parsed)
      const result = await Promise.race([
        observation.ended,
        new Promise<GatewaySessionResult>((resolve) => {
          const stopped = () => { resolve({ state: 'attached', reason: null, snapshot: watch.snapshot, receipt: null }) }
          if (watch.controller.signal.aborted) stopped()
          else watch.controller.signal.addEventListener('abort', stopped, { once: true })
        }),
      ])
      await chain
      if (streamError) throw streamError instanceof Error ? streamError : new Error('Owner stream projection failed')
      if (!terminal) {
        await put('apperror', { message: 'The owning Agent disconnected. Reopen the session before resending work.', type: result.reason ?? 'owner_unavailable', terminal_state: 'error' })
        await put('stream_end', { session_id: target.sid })
        watch.controller.abort()
      }
    }
    const running = worker().catch((error: unknown) => {
      // Closing the sidecar after a terminal snapshot is expected; every other exit is observable.
      if (!terminal) channel.put(['apperror', { message: 'The owning Agent connection ended', type: 'owner_unavailable', terminal_state: 'error' }, null])
      this.deps.log(`[webui] owner observation ended: ${error instanceof Error ? error.name : 'error'}`)
    }).finally(async () => { // oxlint-disable-line typescript/no-misused-promises -- finally() waits for the cleanup promise it returns.
      watch.controller.abort()
      observation.listeners.delete(listener)
      release()
      try { await closeWriter?.close() } catch { this.deps.log('[webui] owner observation journal could not close') }
      if (this.watches.get(target.key) === watch) this.watches.delete(target.key)
      registry.retire(watch.stream)
      this.changed(target)
      this.deps.events.publish('owner_changed', { profile: target.profile, sessionId: target.sid })
      this.runWorkers.delete(running)
    })
    this.runWorkers.add(running)
    return watch
  }

  async close(): Promise<void> {
    const observations = [...this.observations.values()]
    for (const observation of observations) observation.controller.abort()
    const watches = [...this.watches.values()]
    for (const watch of watches) watch.controller.abort()
    await Promise.allSettled([...this.runWorkers])
    await Promise.allSettled(observations.map((observation) => observation.ended))
    this.modelChanges.clear()
  }
}

const HANDOFF_REFUSALS = new Set<string>(HandoffRefusalSchema.options)

/**
 * TAL-2641: the server's handoff decision from one owner answer. `result` null: the chat has no canonical owner here. A
 * write the owner never answered is `unknown`, never a refusal; a request needs an available owner with no handoff in
 * flight, and a cancel only a handoff no watcher claimed.
 */
export function sessionHandoffView(sid: string, profile: string, result: GatewaySessionResult | null, action: SessionHandoffRequest['action']): SessionHandoff {
  const handoff = result?.state === 'attached' ? result.handoff : undefined
  const unavailable = result === null ? 'not_owned' as const
    : result.state === 'incompatible' && result.reason === 'owner_handoff_unsupported' ? 'unsupported' as const
    : !handoff ? 'owner_unavailable' as const : handoff.destinations.length === 0 ? 'no_destination' as const : null
  const state = handoff ? handoff.state === null ? 'unknown' as const : handoff.state || 'none' as const
    : unavailable === 'owner_unavailable' ? 'unknown' as const : 'none' as const
  const write = action !== 'read' && result !== null
  const outcome = handoff?.outcome ?? (!write ? null : result.state === 'unavailable' ? 'unknown' as const : 'refused' as const)
  const refusal = handoff ? handoff.refusal : outcome === 'refused' ? (HANDOFF_REFUSALS.has(str(result?.reason)) ? result!.reason as SessionHandoff['refusal'] : 'refused') : null
  return {
    session_id: sid, profile, available: unavailable === null, unavailable_reason: unavailable,
    destinations: (handoff?.destinations ?? []).map((d) => ({ platform: d.platform, label: d.home_name })),
    state, platform: handoff?.platform ?? null, error: handoff?.error ?? null, outcome, refusal,
    can_request: unavailable === null && !['pending', 'running', 'unknown'].includes(state),
    can_cancel: handoff !== undefined && state === 'pending',
  }
}
