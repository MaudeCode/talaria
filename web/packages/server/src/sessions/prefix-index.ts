/** Revision-owned transcript summaries and coordinates. No derived transcript is retained. */
import { createHash } from 'node:crypto'
import { str } from '../util.js'
import { assistantAnchorSceneMessageRef, nextTurn, terminalStateOf, TURN_START, type TurnCursor } from './anchor.js'
import { isConversationalAssistant, agentRowKind, markerKind, finalAnswerOf, agentSteerText, ApiMessageSummary, normalizeAssistantDisplay, normalizeUserDisplay, withAttachmentObjects } from './merge.js'
import { isEmptyPartialActivityMessage, messageTimestamp, type Message } from './session.js'
import { messageTodoSnapshot, tsFloat } from './todo.js'
import { stateDbIdentityKeys, stateDbMessageKey } from './state-db-identity.js'
import { EMPTY_REVISION, nextRevision } from './transcript-row.js'

interface Snapshot { maxTimestamp: number; maxTodoTimestamp: number; todo: Record<string, unknown> | null; userCount: number; lastTimestamp: number | null; revision: string }
const upperBound = (rows: number[], value: number): number => {
  let lo = 0, hi = rows.length
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (rows[mid]! <= value) lo = mid + 1; else hi = mid }
  return lo
}

// ponytail: one in-memory pass per file revision; persist this index only if cold JSON loads become a bottleneck.
export class SessionPrefixIndex {
  readonly turnStarts: number[] = []
  private readonly replyRows: number[] = []
  readonly dependencies = new Map<string, { first: number; last: number }>()
  private readonly declarations = new Map<string, number[]>()
  readonly turns = new Map<string, { first: number; last: number; terminalState?: string; activityTimestamp?: number }>()
  private latestActivityTurnId: string | null = null
  readonly prompts = new Map<string, number>()
  readonly refCounts = new Map<string, number>()
  /** Each row's position by its `message_id`. */
  readonly messageIds = new Map<string, number>()
  readonly identities = [new Set<string>(), new Set<string>()] as const
  readonly unidentified = [new Map<string, number>(), new Map<string, number>()] as const
  private readonly snapshots: Snapshot[] = [{ maxTimestamp: 0, maxTodoTimestamp: 0, todo: null, userCount: 0, lastTimestamp: null, revision: EMPTY_REVISION }]
  private readonly rowHashes: string[] = []
  private toolCallsHash = ''
  private readonly ids: string[] = []
  private readonly stops: boolean[] = []
  private readonly refs = new Map<string, number[]>()
  private callIndices: number[] = []
  private readonly calls = new Map<number, Record<string, unknown>[]>()
  private current: TurnCursor
  readonly model = new ApiMessageSummary()
  length = 0

  readonly baseIndex: number
  private readonly parent: { index: SessionPrefixIndex; end: number } | undefined
  constructor(public rows: Message[], public revision: string | null, readonly generation: string | null, opts: { baseIndex?: number; initialTurn?: TurnCursor; toolCalls?: unknown[]; timestampFloor?: number; todoFloor?: number; revisionFloor?: string; parent?: { index: SessionPrefixIndex; end: number } } = {}) {
    this.baseIndex = opts.baseIndex ?? 0
    this.parent = opts.parent
    this.setToolCalls(opts.toolCalls ?? [])
    this.snapshots[0]!.maxTimestamp = opts.timestampFloor ?? 0
    this.snapshots[0]!.maxTodoTimestamp = opts.todoFloor ?? 0
    this.snapshots[0]!.revision = opts.revisionFloor ?? EMPTY_REVISION
    this.current = opts.initialTurn ?? TURN_START
    this.extend()
  }

  private setToolCalls(toolCalls: unknown[]): void {
    this.toolCallsHash = this.hash(toolCalls)
    this.calls.clear()
    for (const call of toolCalls) {
      if (!call || typeof call !== 'object') continue
      const row = call as Record<string, unknown>, at = row.assistant_msg_idx
      if (typeof at !== 'number' || !Number.isInteger(at)) continue
      const entries = this.calls.get(at) ?? []; entries.push(row); this.calls.set(at, entries)
    }
    this.callIndices = [...this.calls.keys()].sort((a, b) => a - b)
  }

  extend(): void {
    if (this.length === this.rows.length) return
    for (let local = this.length; local < this.rows.length; local += 1) {
      const index = this.baseIndex + local
      const raw = this.rows[local]!
      this.rowHashes.push(this.hash(raw))
      this.messageIds.set(str(raw.message_id), index)
      this.model.add(raw)
      const cursor = nextTurn(raw, index, this.current), id = cursor.id
      if (!local || id !== this.current.id) this.turnStarts.push(index)
      this.current = cursor
      this.ids.push(id)
      this.stops.push(cursor.stopped)
      const callId = (call: unknown): string => call && typeof call === 'object' ? str((call as Message).id || (call as Message).call_id || (call as Message).tool_call_id) : ''
      const declare = (call: string) => { if (call) { const entries = this.declarations.get(call) ?? []; entries.push(index); this.declarations.set(call, entries) } }
      const answer = (call: string) => {
        const own = this.declarations.get(call)?.at(-1)
        const earlier = own ?? this.parent?.index.declarationBefore(call, this.parent.end)
        if (earlier === undefined) return
        const priorTurn = own === undefined ? this.parent!.index.turnId(earlier) : this.turnId(earlier)
        for (const turn of [id, priorTurn]) {
          const span = this.dependencies.get(turn)
          this.dependencies.set(turn, { first: Math.min(span?.first ?? earlier, earlier), last: Math.max(span?.last ?? index, index) })
        }
      }
      if (raw.role === 'assistant') {
        for (const call of Array.isArray(raw.tool_calls) ? raw.tool_calls : []) declare(callId(call))
        for (const part of Array.isArray(raw.content) ? raw.content : []) if (part && typeof part === 'object' && (part as Message).type === 'tool_use') declare(str((part as Message).id))
      } else if (raw.role === 'tool') answer(str(raw.tool_call_id || raw.tool_use_id))
      else if (raw.role === 'user' && Array.isArray(raw.content)) for (const part of raw.content) if (part && typeof part === 'object' && (part as Message).type === 'tool_result') answer(str((part as Message).tool_use_id))
      const span = this.turns.get(id)
      const terminalState = raw._turn_id && raw.role === 'assistant' && !markerKind(raw) && !agentRowKind(raw) ? terminalStateOf(raw, finalAnswerOf(raw)) : span?.terminalState
      const activityTimestamp = raw._turn_id ? Number(raw.timestamp) || 0 : span?.activityTimestamp
      this.turns.set(id, { first: span?.first ?? index, last: index, ...(terminalState ? { terminalState } : {}), ...(activityTimestamp !== undefined ? { activityTimestamp } : {}) })
      if (raw._turn_id) this.latestActivityTurnId = str(raw._turn_id)
      if (raw.role === 'user' && typeof raw._active_turn_token === 'string' && !this.prompts.has(raw._active_turn_token)) this.prompts.set(raw._active_turn_token, index)
      const ref = raw.role === 'assistant' ? assistantAnchorSceneMessageRef(raw) : ''
      if (ref) { this.refCounts.set(ref, (this.refCounts.get(ref) ?? 0) + 1); const positions = this.refs.get(ref) ?? []; positions.push(index); this.refs.set(ref, positions) }
      for (const [mode, includeUids] of [false, true].entries()) {
        const keys = stateDbIdentityKeys(raw, includeUids, this.generation)
        for (const key of keys) this.identities[mode]!.add(key)
        if (!keys.length) { const key = stateDbMessageKey(raw); this.unidentified[mode]!.set(key, (this.unidentified[mode]!.get(key) ?? 0) + 1) }
      }
      const previous = this.snapshots.at(-1)!
      const timestamp = Number(raw.timestamp ?? 0) || 0
      const maxTimestamp = Math.max(previous.maxTimestamp, timestamp)
      const maxTodoTimestamp = Math.max(previous.maxTodoTimestamp, tsFloat(raw.timestamp))
      const todo = messageTodoSnapshot(raw, maxTodoTimestamp) ?? previous.todo
      const lastTimestamp = raw.role !== 'tool' && !isEmptyPartialActivityMessage(raw) ? messageTimestamp(raw) || previous.lastTimestamp : previous.lastTimestamp
      this.snapshots.push({ maxTimestamp, maxTodoTimestamp, todo, userCount: previous.userCount + (raw.role === 'user' ? 1 : 0), lastTimestamp, revision: nextRevision(previous.revision, raw) })
      const steer = agentSteerText(raw)
      const projected = steer === null ? raw : { ...raw, content: steer }
      const display = normalizeUserDisplay(normalizeAssistantDisplay(withAttachmentObjects([projected])[0]!))
      if (isConversationalAssistant(display)) this.replyRows.push(index)
      this.length += 1
    }
    this.model.finish()
  }

  private hash(value: unknown): string { return this.hashText(JSON.stringify(value)) }
  private hashText(text: string): string { return createHash('sha256').update(text).digest('base64') }
  /** `text` is the row's JSON serialization. */
  matchesRow(index: number, text: string): boolean { return this.rowHashes[index] === this.hashText(text) }
  matchesToolCalls(calls: unknown[]): boolean {
    // New calls on appended rows cannot change projections of the verified prefix.
    return this.toolCallsHash === this.hash(calls.filter((call) => {
      const at = call && typeof call === 'object' ? (call as Record<string, unknown>).assistant_msg_idx : undefined
      return typeof at !== 'number' || !Number.isInteger(at) || at < this.baseIndex + this.length
    }))
  }
  /** Called only after save verified every indexed row during its existing serialization pass. */
  savedAppend(rows: Message[], revision: string | null, calls: unknown[]): void { this.setToolCalls(calls); this.rows = rows; this.revision = revision; this.extend() }

  private declarationBefore(call: string, end: number): number | undefined {
    const entries = this.declarations.get(call) ?? []
    return entries[upperBound(entries, end - 1) - 1]
  }
  refCountBefore(ref: string, end: number): number { return upperBound(this.refs.get(ref) ?? [], end - 1) }
  toolCalls(start: number, count: number, rebase = false): Record<string, unknown>[] {
    const calls: Record<string, unknown>[] = []
    for (let i = upperBound(this.callIndices, start - 1); i < this.callIndices.length && this.callIndices[i]! < start + count; i += 1) {
      for (const call of this.calls.get(this.callIndices[i]!)!) calls.push(rebase ? { ...call, assistant_msg_idx: Number(call.assistant_msg_idx) - start } : call)
    }
    return calls
  }

  turnId(index: number): string { return this.ids[index - this.baseIndex] ?? 'legacy:start' }
  /** The turn walk's state after `index`, to seed a walk that starts at the next row. */
  turnCursor(index: number): TurnCursor { return { id: this.turnId(index), stopped: this.stops[index - this.baseIndex] ?? false } }
  turnStart(index: number): number { return this.turns.get(this.turnId(index))?.first ?? this.baseIndex }
  turnEnd(index: number): number { return (this.turns.get(this.turnId(index))?.last ?? index) + 1 }
  previousTurn(index: number): number { return this.turnStarts[Math.max(0, upperBound(this.turnStarts, index - 1) - 1)] ?? this.baseIndex }
  summary(end = this.baseIndex + this.length): Snapshot { return this.snapshots[Math.max(0, Math.min(this.length, end - this.baseIndex))]! }

  activitySummary(turnId = this.latestActivityTurnId): { turnId: string; timestamp: number; terminalState: string } | null {
    if (turnId === null) return null
    const turn = this.turns.get(turnId)
    return { turnId, timestamp: turn?.activityTimestamp ?? 0, terminalState: turn?.terminalState ?? 'no_response' }
  }

  /** One candidate per turn, newest first, without reading or deriving the cached prefix. */
  *replyTurns(end: number, excluded: Set<string>): Generator<number> {
    for (let i = upperBound(this.replyRows, end - 1) - 1; i >= 0; i -= 1) {
      const at = this.replyRows[i]!, turn = this.turnId(at)
      if (excluded.has(turn)) continue
      excluded.add(turn)
      yield at
    }
  }
}
