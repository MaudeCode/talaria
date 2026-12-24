/**
 * TAL-372: one durable lifecycle for a session's background work: delegated agents (the Agent's ledger), notified or
 * watched processes (the Agent's process registry and completion queue) and `/background` tasks (this server). Each piece
 * of work is one record with a stable id; the server keeps a small receipt per record under
 * `sessions/_background/<sid>.json`, so reloads, restarts and every client read the same history, and reading never
 * consumes anything. The Agent stays authoritative for its own work: a receipt only fills in what it no longer reports.
 */
import { createHash, randomUUID } from 'node:crypto'
import { stripToolCallXml } from '@maudecode/talaria-web-contracts'
import type { BackgroundLink, BackgroundTask, BackgroundTaskResult, DelegationStatus, OwnerWork, SessionActivityPhase, SidecarResult, SideLaunch } from '@maudecode/talaria-web-contracts'
import type { DocumentBackend } from './storage/backend.js'
import { updateDocument } from './storage/document.js'
import { SidecarError, type SidecarLike } from '../sidecar/client.js'
import { isDict, str } from '../util.js'
import { redactString } from '../redact.js'
import { resultProcessId, toolKind } from './tool-display.js'
import { isSafeSessionId, type Session } from './session.js'
import { backgroundEventKind } from './background-events.js'
import { MAX_WORK_COUNT } from './todo.js'
import type { OwnerWorkOutcome, OwnerWorkRead, OwnerWorkRef } from './gateway-sessions.js'
import type { AppDeps } from '../http/context.js'
import { HttpFailure } from './service.js'

type Dict = Record<string, unknown>
type Status = BackgroundTask['status']
type Kind = BackgroundTask['kind']
type Agents = NonNullable<BackgroundTask['agents']>

/** The route and the harness tool share the same hidden session and its parent receipt. */
export async function startBackgroundCommand(deps: AppDeps, parent: Session, prompt: string, options: { spokenOrigin?: boolean; enabledToolsets?: string[] | null } = {}) {
  prompt = prompt.trim()
  if (!prompt) throw new HttpFailure(400, 'prompt is required')
  if (await deps.sessions.isSubagentViewOnly(parent.session_id)) throw new HttpFailure(400, 'Subagent sessions are view-only and cannot run background tasks from WebUI')
  const native = options.enabledToolsets === undefined && await deps.sessions.owner?.launch(parent.session_id, 'background', prompt)
  if (native) return { ok: true as const, ...native }
  if (await deps.sessions.isReadOnly(parent) || parent.branchSourceReadonly) throw new HttpFailure(403, 'Read-only imported sessions cannot be continued from WebUI')
  const [model, modelProvider] = deps.sessions.turnModel(parent, {})
  const bg = await deps.sessionStore.newSession({ workspace: parent.workspace, model, modelProvider, profile: parent.profile, reasoningEffort: parent.reasoning_effort, serviceTier: parent.service_tier, ...(options.enabledToolsets !== undefined ? { enabledToolsets: options.enabledToolsets } : {}) })
  bg.title = `bg: ${prompt.slice(0, 60)}`
  const taskId = randomUUID().replace(/-/g, '').slice(0, 8)
  const profile = parent.profile ?? 'default'
  const stopCheckins = () => { if (options.spokenOrigin) deps.talkCheckins.stop(parent.session_id, profile, taskId, true) }
  const cleanup = async (): Promise<void> => { try { await deps.sessionStore.delete(bg.session_id, { tombstone: false }) } catch { /* best effort */ } }
  const settle = async (outcome: 'completed' | 'failed', text: string): Promise<void> => {
    stopCheckins()
    await deps.background.settleCommand(parent.session_id, taskId, outcome, text)
    if (options.spokenOrigin) await deps.completions.enqueueSpokenCommand(parent.session_id, taskId, taskTitle(prompt), outcome, bounded(text))
  }
  let started
  try {
    await deps.sessionStore.save(bg)
    await deps.background.trackCommand(parent.session_id, taskId, prompt, options.spokenOrigin)
    if (options.spokenOrigin) deps.talkCheckins.start(parent.session_id, profile, taskId, taskTitle(prompt))
    started = await deps.turns.start(bg, {
      msg: prompt, attachments: [], workspace: parent.workspace, model, modelProvider, activityParentSessionId: parent.session_id, source: 'webui',
      onDone: async (answer) => { try { await settle('completed', answer || '(no answer produced)') } finally { await cleanup() } },
      onFailing: () => settle('failed', '(background task failed)'),
      onFailed: cleanup,
      // TAL-3132: most tools send no tool_progress, so a tool's start is progress too.
      ...(options.spokenOrigin ? { onToolActivity: (text: string) => { deps.talkCheckins.progress(parent.session_id, profile, taskId, text) } } : {}),
    })
    if (!started.stream_id) throw new HttpFailure(started._status ?? 500, started.error ?? 'background start failed')
  } catch (error) {
    stopCheckins()
    try { await deps.background.forgetCommand(parent.session_id, taskId) } finally { await cleanup() }
    throw error
  }
  await deps.background.setCommandStream(parent.session_id, taskId, started.stream_id)
  return { ok: true as const, task_id: taskId, stream_id: started.stream_id, session_id: bg.session_id }
}

/** What the server keeps per record; `result` is the full result text when the Agent will not keep it. */
export interface Receipt {
  /** Finishing this command calls back into the spoken conversation. */
  spoken_origin?: true
  launch_state?: SideLaunch['state']
  /** Native routing stays private; the public task id is profile/session scoped. */
  native?: { scope: string; kind: 'background' | 'btw'; task_id: string | null; authority_epoch: number; replay_epoch: string; sequence: number }
  task_id: string
  kind: Kind
  status: Status
  title: string
  started_at: number | null
  updated_at: number
  completed_at: number | null
  exit_code: number | null
  agents: Agents | null
  /** TAL-494: the subagent sessions a delegation ran, kept once seen (the Agent forgets a child's id when it ends). */
  children?: ChildSession[]
  /** TAL-2333: each subagent a delegation unit ran, in its goals' order (absent from a receipt kept before TAL-2333). */
  subagents?: SubagentReceipt[]
  result: string | null
  /** The Agent has the full result (a delegation's ledger row). */
  agent_result: boolean
  /** The `/background` turn running it, while it runs. */
  stream_id: string | null
  dismissed_at: number | null
}

export interface ChildSession { goal: string; session_id: string }
/** TAL-2333: one subagent of a unit: its goal's first line, its status, its seconds and its summary's first line once it finished. */
export interface SubagentReceipt { goal: string; status: Status; duration?: number; summary?: string }
/** TAL-2333: a finished subagent as the Agent reported it, in `child_statuses` order. */
export interface ChildResult { status: string; summary: string; duration: number | null }
export interface DelegationRow { delegation_id: string; state: string; dispatched_at: number | null; completed_at: number | null; updated_at: number | null; goals: string[]; child_statuses: string[]; has_result: boolean; live_status: string | null; children?: ChildSession[] | undefined; child_results?: ChildResult[] | undefined }
export interface ProcessRow { process_id: string; command: string; started_at: number | null; exited: boolean; exited_at: number | null; exit_code: number | null; completion_reason: string; watched: boolean; output_tail?: string | undefined }

const RECORD_LIMIT = 200
/** TAL-1722: sessions whose receipts stay in memory; the least recently read goes first. */
const CACHED_SESSIONS = 64
const RESULT_LIMIT = 64_000
const TITLE_LIMIT = 160
const OUTPUT_TAIL_LIMIT = 200
const TERMINAL: ReadonlySet<Status> = new Set(['completed', 'failed', 'cancelled'])
const LIVE: ReadonlySet<Status> = new Set(['running', 'attention', 'unknown'])
const CHILD_DONE = new Set(['completed', 'success'])
/** TAL-3370: Hermes Agent v1.1.1's status of a subagent it built that waits for a free slot. */
export const CHILD_QUEUED = 'queued'
const RUNNING_STATES: ReadonlySet<string> = new Set(['running', 'stalling', 'finalizing', CHILD_QUEUED])
const RUNNING_LIKE: ReadonlySet<Status> = new Set(['running', 'attention'])
export const CHILD_CANCELLED: ReadonlySet<string> = new Set(['interrupted', 'cancelled'])

export function isTerminal(status: Status): boolean { return TERMINAL.has(status) }

/** The activity phase a settled turn's terminal state reads as. */
export function settledActivityPhase(terminal: string | null | undefined): SessionActivityPhase {
  return terminal === 'completed' || terminal === 'tool_limit_reached' ? 'completed' : terminal === 'cancelled' ? 'cancelled' : 'failed'
}

/** One line, never output: the goal, command or prompt a record is about. */
export function taskTitle(text: unknown): string {
  const first = str(text).split('\n').map((l) => l.trim()).find(Boolean) ?? ''
  return first.length <= TITLE_LIMIT ? first : `${first.slice(0, TITLE_LIMIT)}…`
}

/** TAL-2340: a process's latest output line as its tool row shows it: the last non-empty line, redacted, then capped. */
export function outputTailLine(text: string | null | undefined): string | undefined {
  const line = redactString(str(text).split(/\r\n|\r|\n/).map((l) => l.trim()).findLast(Boolean) ?? '')
  return !line ? undefined : line.length <= OUTPUT_TAIL_LIMIT ? line : `${line.slice(0, OUTPUT_TAIL_LIMIT - 1)}…`
}

/** TAL-2340: a `process` record's Agent process id and, while it runs, its latest output line. */
function processFields(task: BackgroundTask, processId: string, tail: string | null | undefined): Pick<BackgroundTask, 'process_id' | 'output_tail'> {
  const line = RUNNING_LIKE.has(task.status) ? outputTailLine(tail) : undefined
  return { process_id: processId, ...(line ? { output_tail: line } : {}) }
}

function bounded(text: string): string { return text.length <= RESULT_LIMIT ? text : `${text.slice(0, RESULT_LIMIT)}\n…(truncated)` }

/** Subagent counts of a delegation unit: finished children by outcome, the rest still running. */
export function agentCounts(total: number, childStatuses: string[], running: boolean): Agents {
  const completed = childStatuses.filter((s) => CHILD_DONE.has(s)).length
  const failed = childStatuses.filter((s) => s && !CHILD_DONE.has(s)).length
  const n = Math.max(total, childStatuses.length, 1)
  return { total: n, completed, failed, running: running ? Math.max(0, n - completed - failed) : 0 }
}

/** A finished unit's status from its children: all cancelled is cancelled, none done is failed, else completed. */
function unitStatus(state: string, childStatuses: string[]): Status {
  if (CHILD_CANCELLED.has(state) || (childStatuses.length && childStatuses.every((s) => CHILD_CANCELLED.has(s)))) return 'cancelled'
  if (childStatuses.length) return childStatuses.some((s) => CHILD_DONE.has(s)) ? 'completed' : 'failed'
  return CHILD_DONE.has(state) ? 'completed' : 'failed'
}

/** TAL-2333: a finished subagent's status from the Agent's: done is completed, interrupted is cancelled, the rest failed. */
function childStatus(status: string, unit: Status): Status {
  if (CHILD_DONE.has(status)) return 'completed'
  if (CHILD_CANCELLED.has(status)) return 'cancelled'
  if (status === 'unknown') return 'unknown'
  return status ? 'failed' : unit
}

/** TAL-2333: a unit's subagents: while it runs each shares its status; once finished each has its own outcome and time. */
function subagentReceipts(goals: string[], status: Status, running: boolean, childStatuses: string[], results: ChildResult[]): SubagentReceipt[] {
  return goals.map((goal, i) => {
    const result = results[i]
    if (running) return { goal: taskTitle(goal), status }
    const summary = taskTitle(result?.summary)
    return { goal: taskTitle(goal), status: childStatus(result?.status ?? childStatuses[i] ?? '', status), ...(typeof result?.duration === 'number' ? { duration: result.duration } : {}), ...(summary ? { summary } : {}) }
  })
}

/** The record a ledger row describes; a live `stalling`/`stalled` unit needs attention. */
export function delegationReceipt(row: DelegationRow, now: number): Partial<Receipt> & Pick<Receipt, 'task_id' | 'kind'> {
  const running = RUNNING_STATES.has(row.state)
  const status: Status = running ? (row.live_status === 'stalling' || row.live_status === 'stalled' || row.state === 'stalling' ? 'attention' : 'running') : unitStatus(row.state, row.child_statuses)
  const goals = row.goals.filter(Boolean)
  return {
    task_id: row.delegation_id, kind: 'delegation', status, title: taskTitle(goals.length > 1 ? `${goals.length} subagents: ${goals.join('; ')}` : goals[0]),
    started_at: row.dispatched_at, completed_at: running ? null : row.completed_at ?? row.updated_at ?? now,
    agents: agentCounts(goals.length, running ? [] : row.child_statuses, running), agent_result: row.has_result,
    subagents: subagentReceipts(goals, status, running, row.child_statuses, row.child_results ?? []),
    ...(row.children?.length ? { children: row.children } : {}),
  }
}

/** A notified or watched process as the registry reports it: killed is cancelled, a non-zero exit failed. */
export function processReceipt(row: ProcessRow): Partial<Receipt> & Pick<Receipt, 'task_id' | 'kind'> {
  const exit = row.exit_code ?? null
  const status: Status = !row.exited ? 'running' : row.completion_reason === 'killed' ? 'cancelled' : exit !== null && exit !== 0 ? 'failed' : 'completed'
  return { task_id: row.process_id, kind: 'process', status, title: taskTitle(row.command), started_at: row.started_at, completed_at: row.exited ? row.exited_at : null, exit_code: exit }
}

/** The record one drained completion event settles, with the full result text when the Agent does not keep it. */
export function eventReceipt(evt: Dict, prompt: string, now: number): (Partial<Receipt> & Pick<Receipt, 'task_id' | 'kind'>) | null {
  const kind = backgroundEventKind(evt)
  const id = str(evt.process_id).trim()
  if (!id) return null
  if (kind === 'delegation') {
    const goals = Array.isArray(evt.goals) ? evt.goals.map(str) : []
    const results = Array.isArray(evt.results) ? evt.results.filter(isDict) : []
    // A split unit's results index the call's goals; a whole call or a single task is all of them.
    const unitGoals = results.length && results.every((r) => typeof r.task_index === 'number') ? results.map((r) => goals[Number(r.task_index)] ?? str(r.goal)) : goals.length ? goals : [str(evt.goal)]
    const children = results.length ? results : [evt]
    const childResults = children.map((r) => ({ status: str(r.status), summary: str(r.summary), duration: typeof r.duration_seconds === 'number' ? r.duration_seconds : null }))
    return { ...delegationReceipt({ delegation_id: id, state: str(evt.status) || 'completed', dispatched_at: Number(evt.dispatched_at) || null, completed_at: Number(evt.completed_at) || now, updated_at: now, goals: unitGoals, child_statuses: childResults.map((r) => r.status), child_results: childResults, has_result: true, live_status: null }, now), result: prompt ? bounded(prompt) : null }
  }
  if (kind === 'completion') {
    return { ...processReceipt({ process_id: id, command: str(evt.command), started_at: null, exited: true, exited_at: now, exit_code: evt.exit_code === undefined || evt.exit_code === null ? null : Number(evt.exit_code), completion_reason: str(evt.completion_reason) || 'exited', watched: false }), result: prompt ? bounded(prompt) : null }
  }
  if (kind === 'progress') return { task_id: id, kind: 'process', status: 'running', title: taskTitle(evt.command), started_at: typeof evt.started_at === 'number' ? evt.started_at : null, result: bounded(str(evt.output)) || null }
  // A watch match (or watch notice) on a process that keeps running.
  return { task_id: id, kind: 'process', status: 'attention', title: taskTitle(evt.command), result: prompt ? bounded(prompt) : null }
}

/** Children seen so far plus newly reported ones, by session id, first-seen order. */
function mergeChildren(known: ChildSession[] | undefined, reported: ChildSession[] | undefined): ChildSession[] {
  const out = [...(known ?? [])]
  for (const c of reported ?? []) if (!out.some((k) => k.session_id === c.session_id)) out.push(c)
  return out
}

const detailed = (subagents: SubagentReceipt[] | undefined): boolean => Boolean(subagents?.some((a) => a.duration !== undefined || a.summary))

/** Fold an update into a receipt: a terminal record never reopens, and fields an update leaves out are kept. */
export function mergeReceipt(prev: Receipt | undefined, next: Partial<Receipt> & Pick<Receipt, 'task_id' | 'kind'>, now: number): Receipt {
  const base: Receipt = prev ?? { task_id: next.task_id, kind: next.kind, status: 'running', title: '', started_at: null, updated_at: now, completed_at: null, exit_code: null, agents: null, result: null, agent_result: false, stream_id: null, dismissed_at: null }
  const defined = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined && v !== null && v !== '')) as Partial<Receipt>
  const children = mergeChildren(base.children, defined.children)
  if (isTerminal(base.status)) {
    // Settled once: later reports may add detail (the full result, counts, child sessions) but never change the outcome.
    // TAL-2333: a settled report's subagents carry their outcomes and times; a running one never reopens them, and one
    // without times or summaries never replaces subagents that have them.
    const settled = defined.status && isTerminal(defined.status) ? defined.subagents : undefined
    const subagents = settled && (detailed(settled) || !detailed(base.subagents)) ? settled : base.subagents
    return { ...base, result: base.result ?? defined.result ?? null, agent_result: base.agent_result || Boolean(defined.agent_result), agents: base.agents ?? defined.agents ?? null, ...(children.length ? { children } : {}), ...(subagents ? { subagents } : {}), updated_at: base.updated_at }
  }
  // A running report must preserve both a watch alert and the matched output explaining it until the process ends.
  if (base.kind === 'process' && base.status === 'attention' && defined.status === 'running') {
    delete defined.status
    delete defined.result
  }
  const merged: Receipt = { ...base, ...defined, task_id: base.task_id, kind: base.kind, ...(children.length ? { children } : {}), updated_at: now }
  if (isTerminal(merged.status)) { merged.completed_at = merged.completed_at ?? now; merged.stream_id = null }
  return merged
}

function sameReceipt(a: Receipt | undefined, b: Receipt): boolean {
  if (!a) return false
  return JSON.stringify({ ...a, updated_at: 0 }) === JSON.stringify({ ...b, updated_at: 0 })
}

function dismissible(r: Receipt, status: Status): boolean {
  return status === 'unknown' || (r.kind === 'background_command' && isTerminal(r.status))
}

/** The record every client sees; `unconfirmed` shows running work the Agent did not confirm as `unknown`. */
export function taskView(r: Receipt, opts: { unconfirmed?: boolean; canStop?: boolean; redact?: boolean } = {}): BackgroundTask {
  const status: Status = opts.unconfirmed && LIVE.has(r.status) ? 'unknown' : r.status
  return {
    ...(r.launch_state ? { launch_state: r.launch_state } : {}),
    task_id: r.task_id, kind: r.kind, status, title: redactString(r.title, opts.redact === true), started_at: r.started_at, updated_at: r.updated_at, completed_at: r.completed_at,
    result_available: isTerminal(r.status) || r.status === 'attention' ? Boolean(r.result) || r.agent_result : false,
    child_sessions: (r.children ?? []).filter((c) => isSafeSessionId(c.session_id)).map((c) => ({ goal: c.goal, session_id: c.session_id })), exit_code: r.exit_code, agents: r.agents,
    // Work nobody can confirm (lost in an Agent or server restart) can be dismissed like a finished `/background` result.
    pinned: status === 'running' || status === 'attention' || (dismissible(r, status) && r.dismissed_at === null),
    // Dismissed work nobody can confirm will not settle on its own; clients stop refreshing for it.
    active: LIVE.has(status) && !(status === 'unknown' && r.dismissed_at !== null),
    can_stop: Boolean(opts.canStop) && (status === 'running' || status === 'attention') && r.kind !== 'background_command',
    dismissible: dismissible(r, status) && r.dismissed_at === null,
  }
}

/**
 * TAL-1422: the workers running for a session, as every client and Live Activity counts them: each running subagent of a
 * delegation, and each running process or `/background` task. Work nobody can confirm (`unknown`) and a subagent still
 * waiting for a slot (TAL-3370) are not counted.
 */
export function runningWorkers(tasks: readonly BackgroundTask[]): number {
  const count = tasks.filter((task) => RUNNING_LIKE.has(task.status) && !task.waiting).reduce((sum, task) => sum + (task.kind === 'delegation' ? Math.max(1, task.agents?.running ?? 1) : 1), 0)
  return Math.min(count, MAX_WORK_COUNT)
}

/** When a session last had background work: Infinity while any of it is live, else its newest completion; null with none. */
function lastActive(receipts: Receipt[]): number | null {
  if (receipts.some((receipt) => LIVE.has(receipt.status))) return Infinity
  return receipts.length ? Math.max(...receipts.map((receipt) => receipt.completed_at ?? 0)) : null
}

/** The receipts of every session, one small file each; the recently read ones stay cached. */
export class BackgroundTaskStore {
  private readonly cache = new Map<string, Receipt[]>()
  /** TAL-1722: when each session last had background work, kept by every write once storage was read through. */
  private readonly active = new Map<string, number>()
  private loaded: Promise<void> | null = null
  /** Sessions whose stored receipts are being read or failed to read, until a read or a write settles them. */
  private readonly unread = new Set<string>()
  private readonly generations = new Map<string, number>()
  /** TAL-1299: bumped by every cache write or eviction, so a read that started earlier never caches over it. */
  private readonly epochs = new Map<string, number>()
  generation(sid: string): number { return this.generations.get(sid) ?? 0 }
  private invalidate(sid: string): void { this.epochs.set(sid, (this.epochs.get(sid) ?? 0) + 1) }

  constructor(private readonly documents: DocumentBackend, private readonly now: () => number, private readonly onChange?: (sid: string) => void | Promise<void>, private readonly namespace = 'background') {}

  private parse(raw: unknown): Receipt[] { return isDict(raw) && Array.isArray(raw.tasks) ? raw.tasks.filter(isDict) as unknown as Receipt[] : [] }
  private bounded(receipts: Receipt[]): Receipt[] {
    return receipts.length <= RECORD_LIMIT ? receipts : [...receipts.filter((receipt) => !isTerminal(receipt.status)), ...receipts.filter((receipt) => isTerminal(receipt.status)).sort((a, b) => (b.completed_at ?? 0) - (a.completed_at ?? 0)).slice(0, RECORD_LIMIT)]
  }

  async list(sid: string): Promise<Receipt[]> {
    if (!isSafeSessionId(sid)) return []
    for (;;) {
      const cached = this.cache.get(sid)
      if (cached) return cached
      const generation = this.generation(sid)
      const epoch = this.epochs.get(sid)
      let receipts: Receipt[] | null
      try { receipts = this.parse((await this.documents.get(this.namespace, sid))?.value) } catch { receipts = null }
      if (generation !== this.generation(sid)) return []
      // A mutation or eviction landed while this read was in flight: use its cache or read the newer document.
      if (epoch !== this.epochs.get(sid)) continue
      // A failed read shows as empty but is not cached, so the next read tries storage again.
      if (!receipts) return []
      this.remember(sid, receipts)
      return receipts
    }
  }

  private remember(sid: string, receipts: Receipt[]): void {
    this.cache.delete(sid)
    this.cache.set(sid, receipts)
    if (this.cache.size > CACHED_SESSIONS) this.cache.delete(this.cache.keys().next().value!)
  }

  private track(sid: string, receipts: Receipt[] | null): void {
    this.unread.delete(sid)
    const at = receipts && lastActive(receipts)
    if (at === null) this.active.delete(sid)
    else this.active.set(sid, at)
  }

  /** Read one session's stored receipts unless a write settles it first; a failed read stays unread and is retried. */
  private async readStored(sid: string): Promise<void> {
    this.unread.add(sid)
    let receipts: Receipt[]
    try { receipts = this.parse((await this.documents.get(this.namespace, sid))?.value) } catch { return }
    if (this.unread.has(sid)) this.track(sid, receipts)
  }

  /** Read every session's receipts once, so later listings come from the writes this store makes. */
  private async load(): Promise<void> {
    for (const { key: sid } of await this.documents.list(this.namespace)) if (isSafeSessionId(sid)) await this.readStored(sid)
  }

  async get(sid: string, taskId: string): Promise<Receipt | undefined> { return (await this.list(sid)).find((receipt) => receipt.task_id === taskId) }

  private async mutate<T>(sid: string, edit: (receipts: Receipt[]) => T, opts: { skipUnchanged?: boolean; generation?: number } = {}): Promise<T> {
    const generation = opts.generation ?? this.generation(sid)
    const committed = await updateDocument(this.documents, this.namespace, sid, (raw) => {
      if (generation !== this.generation(sid)) throw new Error('Background session changed during reconciliation')
      const receipts = this.parse(raw)
      const before = JSON.stringify(receipts)
      const result = edit(receipts)
      const tasks = this.bounded(receipts)
      return { value: { version: 1, tasks }, result: { tasks, result }, skip: opts.skipUnchanged === true && before === JSON.stringify(tasks) }
    }, { replaceInvalid: true })
    if (generation === this.generation(sid)) { this.invalidate(sid); this.remember(sid, committed.tasks); this.track(sid, committed.tasks) }
    return committed.result
  }

  async update(sid: string, updates: (Partial<Receipt> & Pick<Receipt, 'task_id' | 'kind'>)[], opts: { notify?: boolean; generation?: number } = {}): Promise<boolean> {
    if (!isSafeSessionId(sid) || !updates.length) return false
    const now = this.now()
    const changed = await this.mutate(sid, (receipts) => {
      let changed = false
      for (const update of updates) {
        const index = receipts.findIndex((receipt) => receipt.task_id === update.task_id)
        const merged = mergeReceipt(index >= 0 ? receipts[index] : undefined, update, now)
        if (sameReceipt(receipts[index], merged)) continue
        if (index >= 0) receipts[index] = merged
        else receipts.push(merged)
        changed = true
      }
      return changed
    }, opts.generation === undefined ? {} : { generation: opts.generation })
    if (changed && opts.notify !== false) void this.onChange?.(sid)
    return changed
  }

  async mark(sid: string, taskId: string, fields: Partial<Pick<Receipt, 'dismissed_at' | 'stream_id'>>, opts: { notify?: boolean } = {}): Promise<Receipt | null> {
    const receipt = await this.mutate(sid, (receipts) => {
      const index = receipts.findIndex((receipt) => receipt.task_id === taskId)
      if (index < 0) return null
      receipts[index] = { ...receipts[index]!, ...fields }
      return receipts[index]
    }, { skipUnchanged: true })
    if (receipt && fields.dismissed_at !== undefined && opts.notify !== false) void this.onChange?.(sid)
    return receipt
  }

  /** Sessions with live background work or work that finished at or after `since`; storage is listed only the first time. */
  async sessionIds(since: number): Promise<string[]> {
    try { await (this.loaded ??= this.load()) } catch (error) { this.loaded = null; throw error }
    for (const sid of [...this.unread]) await this.readStored(sid)
    const ids: string[] = []
    // Work cannot become recent again without a write, which tracks it anew.
    for (const [sid, at] of this.active) if (at >= since) ids.push(sid); else this.active.delete(sid)
    return ids
  }

  evict(sid: string): void { this.invalidate(sid); this.cache.delete(sid) }

  async delete(sid: string): Promise<void> {
    this.generations.set(sid, this.generation(sid) + 1)
    this.evict(sid)
    this.track(sid, null)
    try { await this.documents.delete(this.namespace, sid) } catch { /* best effort */ }
    // A read that started before the removal may have tracked the old receipts again.
    this.track(sid, null)
  }

  async forget(sid: string, taskId: string): Promise<void> {
    await this.mutate(sid, (receipts) => { const index = receipts.findIndex((receipt) => receipt.task_id === taskId); if (index >= 0) receipts.splice(index, 1) })
  }

  /** TAL-3132: marks the Agent work a spoken turn started (a split delegation's units by its call id); returns the marked records. */
  async markSpoken(sid: string, ids: string[]): Promise<Receipt[]> {
    if (!isSafeSessionId(sid) || !ids.length) return []
    return this.mutate(sid, (receipts) => {
      const marked: Receipt[] = []
      for (const [index, receipt] of receipts.entries()) {
        if (receipt.kind === 'background_command' || !ids.some((id) => receipt.task_id === id || (receipt.kind === 'delegation' && receipt.task_id.startsWith(`${id}-`)))) continue
        receipts[index] = { ...receipt, spoken_origin: true }
        marked.push(receipts[index])
      }
      return marked
    }, { skipUnchanged: true })
  }
}

/** Delegation ids a `delegate_task` result names: the call's id (split units extend it as `<id>-<n>`) and any unit ids. */
export function dispatchedDelegationIds(result: unknown): string[] {
  const text = typeof result === 'string' ? result : JSON.stringify(result ?? '')
  if (!/"status"\s*:\s*"dispatched"/.test(text)) return []
  return [...new Set([...text.matchAll(/"delegation_id"\s*:\s*"([^"]+)"/g)].map((m) => m[1]!))]
}

/**
 * TAL-1305: whether a finished tool call started work the Agent's background list may report: a dispatched delegation,
 * or a shell call whose result names a registry process (`proc_…`), however it was started (notify, heartbeat, a
 * handed-off foreground run). The list itself keeps only the processes someone is notified about.
 */
export function startsBackgroundWork(name: unknown, result: unknown): boolean { return backgroundWorkIds(name, result).length > 0 }

/** The work ids a finished tool call started: its dispatched delegations, or the registry process a shell call names. */
export function backgroundWorkIds(name: unknown, result: unknown): string[] {
  const kind = toolKind(name)
  if (kind === 'delegate') return dispatchedDelegationIds(result)
  const id = kind === 'shell' ? resultProcessId(result) : null
  return id ? [id] : []
}

/** The link a delegation tool row shows: its units' records, one combined status, and summed subagent counts. */
export function backgroundLink(ids: string[], receipts: Receipt[]): BackgroundLink | null {
  const linked = receipts.filter((r) => r.kind === 'delegation' && ids.some((id) => r.task_id === id || r.task_id.startsWith(`${id}-`)))
  if (!linked.length) return null
  const agents = linked.reduce<Agents>((sum, r) => {
    const a = r.agents ?? { total: 1, completed: 0, failed: 0, running: isTerminal(r.status) ? 0 : 1 }
    return { total: sum.total + a.total, completed: sum.completed + a.completed, failed: sum.failed + a.failed, running: sum.running + a.running }
  }, { total: 0, completed: 0, failed: 0, running: 0 })
  const statuses = new Set(linked.map((r) => r.status))
  const status: Status = statuses.has('attention') ? 'attention' : statuses.has('running') ? 'running' : statuses.has('unknown') ? 'unknown'
    : statuses.size === 1 ? linked[0]!.status : statuses.has('completed') ? 'completed' : 'failed'
  // TAL-2333: each subagent in dispatch order (a split call's units by their `-<n>`); a receipt kept before its subagents
  // were recorded lists its one subagent by its title. An unsettled unit's subagents read as the unit does now (running,
  // needing attention, or unknown when the Agent cannot confirm it).
  const ordered = [...linked].sort((a, b) => (a.started_at ?? 0) - (b.started_at ?? 0) || a.task_id.localeCompare(b.task_id, 'en', { numeric: true }))
  const agents_detail = ordered.flatMap((r) => (r.subagents ?? ((r.agents?.total ?? 1) <= 1 ? [{ goal: r.title, status: r.status }] : []))
    .map((a) => ({ task_id: r.task_id, ...a, ...(isTerminal(r.status) ? {} : { status: r.status }) })))
  return { task_ids: linked.map((r) => r.task_id), status, agents, agents_detail }
}

/** Stamps `tool.background` on delegation rows of every turn's scene. Returns copies; stored rows are untouched. */
export function withBackgroundLinks<T>(messages: T[], receipts: Receipt[]): T[] {
  if (!receipts.some((r) => r.kind === 'delegation')) return messages
  return messages.map((m) => {
    if (!isDict(m) || !isDict(m._anchor_activity_scene) || !Array.isArray(m._anchor_activity_scene.activity_rows)) return m
    let touched = false
    const rows = m._anchor_activity_scene.activity_rows.map((row: unknown) => {
      if (!isDict(row) || !isDict(row.tool) || str(row.tool.name) !== 'delegate_task') return row
      const link = backgroundLink(dispatchedDelegationIds(row.tool.result ?? row.tool.preview), receipts)
      if (!link) return row
      touched = true
      return { ...row, tool: { ...row.tool, background: link } }
    })
    return touched ? { ...m, _anchor_activity_scene: { ...m._anchor_activity_scene, activity_rows: rows } } : m
  })
}

/**
 * TAL-1579: the session's delegation summary from the sidecar's counts (null: not asked, or the read failed). Shown while
 * work runs, a completion waits for delivery, or existing delegations have unknown delivery status.
 */
export function delegationStatus(read: SidecarResult<'process.delegation_status'> | null, opts: { owned: boolean; hasDelegations: boolean }): DelegationStatus {
  const availability = opts.owned ? 'unsupported' : read?.ledger === 'available' ? 'available' : 'unknown'
  const counted = availability === 'available' && read !== null
  const running_count = counted ? read.running_count : null
  const awaiting_delivery_count = counted ? read.awaiting_delivery_count : null
  const memory_live = opts.owned ? null : read?.memory_live ?? null
  const refresh = (running_count ?? 0) > 0 || (awaiting_delivery_count ?? 0) > 0 || memory_live === true
  return { availability, running_count, awaiting_delivery_count, memory_live, visible: refresh || (!counted && opts.hasDelegations), refresh }
}

/** TAL-1336: one native-owner row: the task every client sees and the owner reference only this server holds. */
export interface OwnerWorkRow { task: BackgroundTask; ref: OwnerWorkRef; tail: string | null; resident: boolean }

/**
 * TAL-1336: the session's owner work as Background Work rows. Ids are opaque and bound to the profile home, session and
 * owner authority, so an id never reaches another profile's, chat's or restarted owner's work. Nothing is stored: the
 * owner stays the only task owner and the next read settles what a control did.
 */
export function ownerWorkRows(home: string, sid: string, work: OwnerWork, now: number): OwnerWorkRow[] {
  const id = (kind: OwnerWorkRef['kind'], native: string): string => `owner-work-${createHash('sha256').update(JSON.stringify([home, sid, work.authority_epoch, kind, native])).digest('hex').slice(0, 32)}`
  const ref = (kind: OwnerWorkRef['kind'], native: string): OwnerWorkRef => ({ kind, id: native, epoch: work.authority_epoch, ...(kind === 'subagent' && work.transcripts ? { transcript: true } : {}) })
  const processes = work.processes.map((p): OwnerWorkRow => {
    const receipt = mergeReceipt(undefined, { ...processReceipt({ process_id: p.process_id, command: p.command, started_at: p.started_at, exited: !p.running, exited_at: p.exited_at, exit_code: p.exit_code, completion_reason: p.completion_reason ?? '', watched: false }), task_id: id('process', p.process_id) }, now)
    const task = taskView(receipt, { canStop: p.running })
    return { task: { ...task, result_available: p.output_tail.length > 0, ...processFields(task, p.process_id, p.output_tail) }, ref: ref('process', p.process_id), tail: p.output_tail || null, resident: true }
  })
  const subagents = work.subagents.map((a): OwnerWorkRow => {
    const running = RUNNING_STATES.has(a.status)
    const receipt = mergeReceipt(undefined, delegationReceipt({ delegation_id: id('subagent', a.subagent_id), state: a.status, dispatched_at: a.started_at, completed_at: a.completed_at ?? null, updated_at: null, goals: [a.goal], child_statuses: running ? [] : [a.status], has_result: false, live_status: null }, now), now)
    // A child of a rebuilt parent stays readable; only its resident owner can tail, stop or steer it. An owner that serves
    // stored transcripts reads any child, finished ones included (TAL-2072).
    const task = taskView(receipt, { canStop: a.resident })
    return { task: { ...task, ...(a.status === CHILD_QUEUED ? { waiting: true as const } : {}), can_steer: Boolean(task.can_stop) && a.accepting_steer, result_available: a.resident || work.transcripts === true }, ref: ref('subagent', a.subagent_id), tail: null, resident: a.resident }
  })
  return [...processes, ...subagents]
}

/** TAL-1336: the owner side Background Work reads and controls a native-owner chat's work through. */
export interface OwnerWorkPort {
  launchTasks?(sid: string, profile?: string): Promise<BackgroundTask[]>
  launchResult?(sid: string, profile: string | undefined, taskId: string): Promise<BackgroundTaskResult | null>
  dismissLaunch?(sid: string, profile: string | undefined, taskId: string): Promise<BackgroundTask | null>
  work(sid: string, profile?: string): Promise<OwnerWorkRead | null>
  workTail(sid: string, profile: string | undefined, ref: OwnerWorkRef): Promise<string | null>
  workControl(sid: string, profile: string | undefined, ref: OwnerWorkRef, verb: 'stop' | 'steer', text?: string): Promise<OwnerWorkOutcome>
}

/** TAL-1305: waits before re-reading after a refresh that could not reach the Agent (a sidecar restart, a busy call). */
const REFRESH_RETRY_MS = [1_000, 4_000, 15_000]

export interface BackgroundActivityDeps {
  store: BackgroundTaskStore
  validateSession?: (sid: string, profile: string | null) => Promise<void>
  sessionState?: (sid: string, excludeStreamId?: string, profile?: string | null) => Promise<{ foreground: SessionActivityPhase | null; settled: SessionActivityPhase; since: number }>
  sidecar: () => SidecarLike | null
  /** TAL-1336: the native owner, when this server attaches to one. */
  owner?: () => OwnerWorkPort | null
  profileHome: (profile: string | null) => string
  /** The stream is still running in this server. */
  liveStream: (streamId: string) => boolean
  now: () => number
  log: (line: string) => void
}

/** The session-facing side: `/background` bookkeeping, drained completions, and the snapshot every client reads. */
export class BackgroundActivity {
  constructor(private readonly deps: BackgroundActivityDeps) {}

  async sessionIds(since: number): Promise<string[]> { return this.deps.store.sessionIds(since) }

  async activityPhase(sid: string, profile: string | null, opts: { excludeStreamId?: string; terminalPhase?: SessionActivityPhase } = {}): Promise<SessionActivityPhase> {
    if (opts.terminalPhase || opts.excludeStreamId || (await this.receipts(sid)).length) return (await this.snapshot(sid, profile, { ...opts, owner: false })).activity_phase
    const state = await this.deps.sessionState?.(sid, undefined, profile)
    return state?.foreground ?? state?.settled ?? 'completed'
  }

  async receipts(sid: string): Promise<Receipt[]> { return (await this.deps.store.list(sid)) }

  async trackCommand(sid: string, taskId: string, prompt: string, spokenOrigin = false): Promise<void> {
    await this.deps.store.update(sid, [{ task_id: taskId, kind: 'background_command', status: 'running', title: taskTitle(prompt), started_at: this.deps.now(), ...(spokenOrigin ? { spoken_origin: true } : {}) }])
  }

  async setCommandStream(sid: string, taskId: string, streamId: string): Promise<void> { await this.deps.store.update(sid, [{ task_id: taskId, kind: 'background_command', stream_id: streamId || null }]) }

  /** The `/background` turn finished: its answer, or the failure text old clients showed, is the result. */
  async settleCommand(sid: string, taskId: string, outcome: 'completed' | 'failed', text: string): Promise<void> {
    await this.deps.store.update(sid, [{ task_id: taskId, kind: 'background_command', status: outcome, result: bounded(text) }])
  }

  async forgetCommand(sid: string, taskId: string): Promise<void> { (await this.deps.store.forget(sid, taskId)) }

  /**
   * TAL-3132: Agent work a spoken turn started. Reads the Agent's records first, so a split delegation is marked by its
   * units; returns the running ones with their titles. Work the Agent cannot list right now is not marked.
   */
  async trackSpoken(sid: string, profile: string | null, ids: string[]): Promise<{ task_id: string; title: string }[]> {
    try { await this.snapshot(sid, profile, { agentOnly: true }) } catch (error) { this.deps.log(`[webui] WARNING: spoken background work for ${sid} unavailable from the Agent: ${(error as Error).message}`) }
    return (await this.deps.store.markSpoken(sid, ids)).filter((receipt) => !isTerminal(receipt.status)).map(({ task_id, title }) => ({ task_id, title }))
  }

  /** TAL-3132: whether a spoken turn started this work. */
  async spokenOrigin(sid: string, taskId: string): Promise<boolean> { return (await this.deps.store.get(sid, taskId))?.spoken_origin === true }

  /** A drained completion settles (or flags) its record. */
  async recordEvent(sid: string, evt: Dict, prompt: string): Promise<void> {
    const receipt = eventReceipt(evt, prompt, this.deps.now())
    if (receipt) (await this.deps.store.update(sid, [receipt]))
  }

  private readonly refreshing = new Set<string>()
  private readonly refreshAgain = new Set<string>()
  /**
   * TAL-1305: work the Agent started mid-turn. Re-reads the session's records so a change reaches every client now
   * (the store announces it). One read per session at a time; asking during one reads once more after it. A read that
   * cannot reach the Agent tries again after each of `REFRESH_RETRY_MS`: it may be the work's only announcement.
   */
  refresh(sid: string, profile: string | null, attempt = 0): void {
    if (this.refreshing.has(sid)) { this.refreshAgain.add(sid); return }
    this.refreshing.add(sid)
    void (async () => {
      let reached = false
      try {
        do {
          this.refreshAgain.delete(sid)
          try { reached = (await this.snapshot(sid, profile, { agentOnly: true })).agent_available } catch (error) { reached = false; this.deps.log(`[webui] WARNING: background refresh for ${sid} failed: ${(error as Error).message}`) }
        } while (this.refreshAgain.has(sid))
      } finally { this.refreshing.delete(sid) }
      const delay = REFRESH_RETRY_MS[attempt]
      if (!reached && delay !== undefined) setTimeout(() => { this.refresh(sid, profile, attempt + 1) }, delay).unref()
    })()
  }

  /** The session's records, refreshed from the Agent; work it cannot confirm right now shows `unknown`. */
  /** TAL-1336: the native owner's rows for `sid`, read fresh; null when `sid` is not an owner chat. */
  private async ownerWork(sid: string, profile: string | null): Promise<{ port: OwnerWorkPort; state: OwnerWorkRead['state']; rows: OwnerWorkRow[] } | null> {
    const port = this.deps.owner?.() ?? null
    const read = port ? await port.work(sid, profile ?? undefined) : null
    if (!port || !read) return null
    return { port, state: read.state, rows: read.work ? ownerWorkRows(read.home, sid, read.work, this.deps.now()) : [] }
  }

  private async ownerRow(sid: string, profile: string | null, taskId: string) {
    const owner = await this.ownerWork(sid, profile)
    const row = owner?.rows.find((r) => r.task.task_id === taskId)
    return owner && row ? { port: owner.port, row } : null
  }

  /** `owner: false` leaves out a native owner's rows (TAL-1336), which only Background Work reads. */
  async snapshot(sid: string, profile: string | null, opts: { agentOnly?: boolean; canStop?: boolean; owner?: boolean; excludeStreamId?: string; terminalPhase?: SessionActivityPhase } = {}): Promise<{ tasks: BackgroundTask[]; agent_available: boolean; agents_working: boolean; worker_count: number; activity_phase: SessionActivityPhase; owner_work?: OwnerWorkRead['state'] }> {
    const generation = this.deps.store.generation(sid)
    const sidecar = this.deps.sidecar()
    let agent: SidecarResult<'process.background_list'> | null = null
    if (sidecar) {
      try { agent = await sidecar.call('process.background_list', { profile_home: this.deps.profileHome(profile), session_ids: [sid] }) } catch (error) { this.deps.log(`[webui] WARNING: background tasks for ${sid} unavailable from the Agent: ${(error as Error).message}`) }
    }
    await this.deps.validateSession?.(sid, profile)
    if (generation !== this.deps.store.generation(sid)) throw new Error('Background session changed during reconciliation')
    if (agent) agent = { delegations: agent.delegations.filter((r) => r.origin_ui_session_id === sid), processes: agent.processes.filter((p) => p.session_key === sid) }
    const now = this.deps.now()
    // A ledger row alone confirms only a settled unit: a running one must still be in the Agent's live registry, else it
    // was lost in an Agent restart.
    const liveDelegations = new Set((agent?.delegations ?? []).filter((r) => r.live_status !== null || !RUNNING_STATES.has(r.state)).map((r) => r.delegation_id))
    const liveProcesses = new Set((agent?.processes ?? []).filter((p) => !p.exited).map((p) => p.process_id))
    const confirmed = (r: Receipt): boolean => r.kind === 'background_command' ? Boolean(r.stream_id) && this.deps.liveStream(r.stream_id!)
      : r.kind === 'delegation' ? liveDelegations.has(r.task_id) : liveProcesses.has(r.task_id)
    if (agent) {
      const reported = [...agent.delegations.map((r) => delegationReceipt(r, now)), ...agent.processes.map(processReceipt)]
      // The Agent answered: running work it no longer has is lost, and its record (the card and the delegation row alike)
      // says unknown until the Agent reports it again.
      const lost = (await this.deps.store.list(sid)).filter((r) => LIVE.has(r.status) && r.status !== 'unknown' && !confirmed(r)).map((r) => ({ task_id: r.task_id, kind: r.kind, status: 'unknown' as const }))
      const reportedIds = new Set(reported.map((r) => r.task_id))
      await this.deps.store.update(sid, [...reported.map((r) => (confirmed(r as Receipt) || !RUNNING_LIKE.has(r.status ?? 'running') ? r : { ...r, status: 'unknown' as const })), ...lost.filter((r) => !reportedIds.has(r.task_id))], { generation })
    } else if (!opts.agentOnly) {
      // The Agent cannot be asked: a running delegation's record says unknown too, so its transcript row matches the
      // card; it returns to running once the Agent reports it again. A refresh (`agentOnly`) leaves the records as they are.
      await this.deps.store.update(sid, (await this.deps.store.list(sid)).filter((r) => r.kind === 'delegation' && RUNNING_LIKE.has(r.status)).map((r) => ({ task_id: r.task_id, kind: r.kind, status: 'unknown' as const })), { generation })
    }
    await this.deps.store.update(sid, (await this.deps.store.list(sid)).filter((receipt) => receipt.kind === 'background_command' && receipt.status === 'unknown' && confirmed(receipt)).map((receipt) => ({ task_id: receipt.task_id, kind: receipt.kind, status: 'running' as const })), { generation })
    const tails = new Map((agent?.processes ?? []).map((p) => [p.process_id, p.output_tail]))
    const tasks = (await this.deps.store.list(sid)).map((r) => {
      const task = taskView(r, { unconfirmed: !agent && !confirmed(r), canStop: opts.canStop !== false && agent !== null && confirmed(r) })
      return r.kind === 'process' ? { ...task, ...processFields(task, r.task_id, tails.get(r.task_id)) } : task
    })
    const owner = opts.agentOnly || opts.owner === false ? null : await this.ownerWork(sid, profile)
    // Owner rows carry the owner's permissions: Web's direct-write gate never applies to work the owner controls.
    for (const { task } of owner?.rows ?? []) tasks.push(task)
    if (owner?.port.launchTasks) tasks.push(...await owner.port.launchTasks(sid, profile ?? undefined))
    tasks.sort((a, b) => (b.started_at ?? b.updated_at) - (a.started_at ?? a.updated_at))
    const state = await this.deps.sessionState?.(sid, opts.excludeStreamId, profile)
    const settled = opts.terminalPhase ?? state?.settled ?? 'completed'
    const recent = tasks.filter((task) => (task.completed_at ?? Infinity) >= (state?.since ?? 0))
    const activity_phase = state?.foreground ?? (tasks.some((task) => task.status === 'running' || task.status === 'attention') ? 'running'
      : tasks.some((task) => task.status === 'unknown') ? 'stale'
      : settled === 'failed' || recent.some((task) => task.status === 'failed') ? 'failed'
      : settled === 'cancelled' || recent.some((task) => task.status === 'cancelled') ? 'cancelled' : settled)
    return { tasks, activity_phase, agent_available: agent !== null, agents_working: tasks.some((t) => t.kind === 'delegation' && (t.status === 'running' || t.status === 'attention')), worker_count: runningWorkers(tasks), ...(owner ? { owner_work: owner.state } : {}) }
  }

  /**
   * TAL-1760: whether a delegation of `sid` that lists one of `childIds` is still running, from the same refreshed records
   * the Agents page polls. Work nobody can confirm (`unknown`) may never settle, so it is not running.
   */
  async delegationRunning(sid: string, profile: string | null, childIds: ReadonlySet<string>): Promise<boolean> {
    const { tasks } = await this.snapshot(sid, profile, { canStop: false, owner: false })
    return tasks.some((task) => task.kind === 'delegation' && RUNNING_LIKE.has(task.status) && task.child_sessions.some((child) => childIds.has(child.session_id)))
  }

  /**
   * TAL-1579: an advisory, read-only summary of the session's delegations. A native-owner session's work runs in its
   * owner, not in this sidecar, so it reports `unsupported` without reading this process's ledger or registry; an owner
   * lookup that failed (`owned: null`) reads nothing and is unknown.
   */
  async delegationStatus(sid: string, profile: string | null, opts: { owned: boolean | null; tasks: BackgroundTask[] }): Promise<DelegationStatus> {
    let read: SidecarResult<'process.delegation_status'> | null = null
    const sidecar = opts.owned === false ? this.deps.sidecar() : null
    if (sidecar) {
      try { read = await sidecar.call('process.delegation_status', { profile_home: this.deps.profileHome(profile), session_id: sid }) } catch (error) { this.deps.log(`[webui] WARNING: delegation status for ${sid} unavailable from the Agent: ${(error as Error).message}`) }
    }
    return delegationStatus(read, { owned: opts.owned === true, hasDelegations: opts.tasks.some((t) => t.kind === 'delegation') })
  }

  /**
   * The full result: kept here for `/background` and drained completions, else the Agent's ledger for a delegation.
   * Leaked tool-call XML is removed, as from a transcript reply (TAL-302).
   */
  async result(sid: string, profile: string | null, taskId: string): Promise<BackgroundTaskResult | null> {
    const launch = await this.deps.owner?.()?.launchResult?.(sid, profile ?? undefined, taskId)
    if (launch !== null && launch !== undefined) return launch
    const native = await this.ownerRow(sid, profile, taskId)
    if (native) {
      const text = native.row.ref.kind === 'process' ? native.row.tail : native.row.resident || native.row.ref.transcript ? await native.port.workTail(sid, profile ?? undefined, native.row.ref) : null
      return text === null ? null : { task_id: taskId, text }
    }
    const receipt = (await this.deps.store.get(sid, taskId))
    if (!receipt || receipt.native) return null
    if (receipt.result) return { task_id: taskId, text: stripToolCallXml(receipt.result) }
    const sidecar = this.deps.sidecar()
    if (receipt.kind !== 'delegation' || !receipt.agent_result || !sidecar) return null
    try {
      const text = stripToolCallXml((await sidecar.call('process.delegation_result', { profile_home: this.deps.profileHome(profile), session_id: sid, delegation_id: taskId })).text)
      return text ? { task_id: taskId, text } : null
    } catch { return null }
  }

  /** Recheck the session's authoritative snapshot before routing a stop; the sidecar checks ownership again. */
  /** `assertWritable` gates only this sidecar's own work: an owner authorizes controls of the work it runs. */
  async stop(sid: string, profile: string | null, taskId: string, assertWritable: () => Promise<void>): Promise<SidecarResult<'process.stop'>> {
    // TAL-1336: an owner row stops through its owner, one row at a time; never this sidecar's registry.
    const owner = await this.ownerWork(sid, profile)
    if (owner) {
      const row = owner.rows.find((r) => r.task.task_id === taskId)
      if (!row) return { outcome: 'not_found' }
      if (!row.task.can_stop) return { outcome: 'not_running' }
      const outcome = await owner.port.workControl(sid, profile ?? undefined, row.ref, 'stop')
      return { outcome: outcome === 'stopped' || outcome === 'not_running' ? outcome : 'not_found' }
    }
    await assertWritable()
    const snapshot = await this.snapshot(sid, profile, { owner: false })
    if (!snapshot.agent_available) throw new SidecarError('Background work is unavailable from the Agent', { condition: 'sidecar_unavailable' })
    const task = snapshot.tasks.find((t) => t.task_id === taskId)
    if (!task) return { outcome: 'not_found' }
    if (!task.can_stop) return { outcome: 'not_running' }
    const sidecar = this.deps.sidecar()
    if (!sidecar) throw new SidecarError('Agent unavailable', { condition: 'sidecar_unavailable' })
    const result = await sidecar.call('process.stop', { profile_home: this.deps.profileHome(profile), session_id: sid, process_id: taskId })
    this.refresh(sid, profile)
    return result
  }

  /** TAL-1336: a steering message for one resident owner subagent; anything that cannot take one is refused unsent. */
  async steer(sid: string, profile: string | null, taskId: string, text: string): Promise<{ outcome: 'queued' | 'rejected' | 'not_found' }> {
    const native = await this.ownerRow(sid, profile, taskId)
    if (!native) return { outcome: 'not_found' }
    if (!native.row.task.can_steer) return { outcome: 'rejected' }
    const outcome = await native.port.workControl(sid, profile ?? undefined, native.row.ref, 'steer', text)
    return { outcome: outcome === 'queued' || outcome === 'not_found' ? outcome : 'rejected' }
  }

  /** Dismissal is read state, separate from the task: the record stays in the history and leaves the tray. */
  async dismiss(sid: string, taskId: string, profile?: string | null): Promise<BackgroundTask | null> {
    const native = await this.deps.owner?.()?.dismissLaunch?.(sid, profile ?? undefined, taskId)
    if (native) return native
    const receipt = (await this.deps.store.mark(sid, taskId, { dismissed_at: this.deps.now() }))
    return receipt ? taskView(receipt) : null
  }
}
