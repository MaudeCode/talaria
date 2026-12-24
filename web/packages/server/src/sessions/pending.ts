/**
 * Pending approval and clarify prompts per session (Python
 * `api/route_approvals.py`, `api/clarify.py`). The sidecar owns the parked
 * Agent thread; these queues are what `/api/approval/pending`,
 * `/api/clarify/pending`, and their SSE streams read.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { SessionEventBus } from './events.js'
import { oneLine, str } from '../util.js'
import { displaySetting } from './display-settings.js'
import { HttpFailure } from './service.js'
import { ApprovalChoiceSchema, ApprovalPendingSchema, type ApprovalExplanation, type ApprovalJob, type ApprovalScope, type ClarifyAnswers, type ClarifyStep, type PromptWithdrawal, type VaultPrompt, type VaultPromptField } from '@maudecode/talaria-web-contracts'

/**
 * TAL-2022: writes an approval's "in plain words" summary. `explain` returns the text to ship (null or a throw: unavailable);
 * `explained` runs once a summary settles while its approval still heads the queue, so the live chat stream re-sends the head.
 */
export interface ApprovalExplainer {
  explain(sid: string, entry: Record<string, unknown>): Promise<string | null>
  explained(sid: string): void
}

export interface PendingSubscriber { queue: Record<string, unknown>[]; wake: (() => void) | null; closed: boolean }

/** The Agent resolver's clarify default since v0.23.1 (TAL-2053). */
export const CLARIFY_DEFAULT_TIMEOUT_SECONDS = 90
/** TAL-2053: proposals and secret requests are not clarify questions; they keep the hour earlier Agent releases gave them. */
export const AGENT_PROMPT_DEFAULT_TIMEOUT_SECONDS = 3600
export const CLARIFY_MAX_CHOICES = 4

function choiceText(choice: unknown): string {
  if (typeof choice === 'string') return choice.trim()
  if (choice && typeof choice === 'object' && !Array.isArray(choice)) {
    for (const key of ['label', 'description', 'text', 'title']) {
      const value = (choice as Record<string, unknown>)[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return ''
  }
  return str(choice).trim()
}

function normalizedChoices(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null
  const choices = raw.map(choiceText).filter(Boolean).slice(0, CLARIFY_MAX_CHOICES)
  return choices.length ? choices : null
}

/**
 * TAL-1414: the approval choices an owner offers, failing closed. A list of strings keeps the choices Talaria can send;
 * anything else (null, an object, a scalar, a mixed list) offers none. TAL-2481: an approval that never names its choices
 * (no `allowed_choices`) accepts all four, and the queue writes them out so clients never assume them.
 */
function approvalChoices(entry: Record<string, unknown>) {
  if (!('allowed_choices' in entry)) return [...ApprovalChoiceSchema.options]
  const raw = entry.allowed_choices
  if (!Array.isArray(raw) || raw.some((choice) => typeof choice !== 'string')) return []
  return ApprovalChoiceSchema.options.filter((choice) => raw.includes(choice))
}

/** Whether a queued approval accepts this answer: its owner offered it (the queue always writes `allowed_choices`). */
export function approvalAllows(entry: Record<string, unknown>, choice: string): boolean {
  return Array.isArray(entry.allowed_choices) && entry.allowed_choices.includes(choice)
}

/**
 * TAL-3324: a job approval as clients read it. The Agent names the card in `kind`, an owner's prompt in `approval_kind`.
 * Its `command` is a placeholder naming one job, so the description, which lists them all, is what the user confirms.
 */
function scheduleFields(entry: Record<string, unknown>): void {
  const kind = ApprovalPendingSchema.shape.approval_kind.safeParse(entry.approval_kind ?? entry.kind)
  const jobs = ApprovalPendingSchema.shape.jobs.safeParse(entry.jobs)
  delete entry.approval_kind
  delete entry.jobs
  if (!kind.data) return
  entry.approval_kind = kind.data
  if (jobs.data) entry.jobs = jobs.data
  delete entry.command
  // The Agent asks before saving a job even while approvals are skipped.
  entry.can_enable_yolo = false
}

/** TAL-3355: whether skipping approvals answers this one. The Agent asks about a job even while approvals are skipped. */
export function skipAnswers(entry: Record<string, unknown>): boolean {
  return !entry.approval_kind
}

/**
 * TAL-3324: the jobs an answer keeps. Agent v1.1.0 refuses an allow that names none of a card's `jobs`, so an answer that
 * leaves them out keeps every one, as a client without the selection means. Undefined for a deny or a card without jobs.
 */
export function approvalInclude(entry: Record<string, unknown>, choice: string, include?: number[]): number[] | undefined {
  if (choice === 'deny') return undefined
  const listed = (entry.jobs as ApprovalJob[] | undefined ?? []).map((job) => job.index)
  if (!include) return listed.length ? listed : undefined
  if (!include.length || include.some((index) => !listed.includes(index))) throw new HttpFailure(400, 'include must name jobs this approval lists', { ok: false })
  return [...new Set(include)]
}

/**
 * Python `clarify.normalize_questions`, without its question cap: the Agent enforces its own batch limit before it
 * parks, so any non-empty list it sends stays a batch (dropping the shape would leave it waiting on an envelope).
 */
export function normalizeQuestions(questions: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(questions) || !questions.length) return null
  return questions.map((raw, index) => {
    let item: Record<string, unknown>
    if (typeof raw === 'string') item = { question: raw }
    else if (raw && typeof raw === 'object' && !Array.isArray(raw)) item = raw as Record<string, unknown>
    else item = { question: JSON.stringify(raw) }
    let text = str(item.question).trim()
    if (!text) text = JSON.stringify(item)
    const offered = normalizedChoices(item.choices_offered)
    const choices = normalizedChoices(item.choices) ?? offered
    return { qid: str(item.qid).trim() || `q${String(index)}`, id: str(item.id).trim() || null, question: text, choices, choices_offered: offered ?? choices, multi_select: Boolean(item.multi_select) && Boolean(choices) }
  })
}


/** The ordered questions a client asks, one per step; a single-question prompt is one `q0` step. */
function clarifySteps(data: Record<string, unknown>): ClarifyStep[] {
  const batch = data.questions as Record<string, unknown>[] | undefined
  if (batch) return batch.map((q) => ({ qid: str(q.qid), question: str(q.question), choices: (q.choices as string[] | null) ?? [], multi_select: Boolean(q.multi_select) }))
  const choices = normalizedChoices(data.choices_offered) ?? normalizedChoices(data.choices) ?? []
  return [{ qid: 'q0', question: str(data.question).trim(), choices, multi_select: Boolean(data.multi_select) && choices.length > 0 }]
}

/**
 * The reply string the parked Agent callback expects: the batch envelope or the legacy single
 * answer (a JSON array for multi-select). Raw client replies to batch frames use the same validator.
 * Null when an answer is missing, empty, keyed to an unknown step, or a list for a single-select step.
 */
export function clarifyReply(entry: Record<string, unknown>, reply: string | ClarifyAnswers): string | null {
  const steps = entry.steps as ClarifyStep[]
  let answers: Record<string, unknown>
  if (typeof reply === 'string') {
    // Older Agent single-question callbacks still expect the original raw reply.
    if (!entry.questions) return reply
    let parsed: unknown
    try { parsed = JSON.parse(reply) } catch { parsed = undefined }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'answers' in parsed) {
      if (!parsed.answers || typeof parsed.answers !== 'object' || Array.isArray(parsed.answers)) return null
      answers = parsed.answers as Record<string, unknown>
    } else {
      const only = steps[0]
      if (steps.length !== 1 || !only) return null
      answers = { [only.qid]: Array.isArray(parsed) ? parsed : reply }
    }
  } else answers = reply
  if (Object.keys(answers).some((qid) => !steps.some((step) => step.qid === qid))) return null
  const cleaned: ClarifyAnswers = {}
  for (const step of steps) {
    const raw = answers[step.qid]
    if (Array.isArray(raw)) {
      if (!step.multi_select || !raw.every((v: unknown): v is string => typeof v === 'string')) return null
      const list = raw.map((v) => v.trim()).filter(Boolean)
      if (!list.length) return null
      cleaned[step.qid] = list
    } else {
      if (typeof raw !== 'string') return null
      const text = raw.trim()
      if (!text) return null
      cleaned[step.qid] = step.multi_select ? [text] : text
    }
  }
  if (entry.questions) return JSON.stringify({ answers: cleaned })
  const only = cleaned.q0
  return Array.isArray(only) ? JSON.stringify(only) : str(only)
}

/** TAL-887: the inputs each password-manager prompt asks for, in order; the reply the Agent takes is built from them. */
const VAULT_FIELDS: Record<VaultPrompt['kind'], VaultPromptField[]> = {
  vault_unlock: [{ key: 'master_password', secure: true }],
  vault_save_login: [{ key: 'identifier', secure: false }, { key: 'password', secure: true }],
  vault_code: [{ key: 'code', secure: false }],
  skill_secret: [{ key: 'secret', secure: true }],
  agent_secret: [{ key: 'secret', secure: true }],
}

const vaultKind = (kind: unknown): VaultPrompt['kind'] | null => typeof kind === 'string' && Object.hasOwn(VAULT_FIELDS, kind) ? kind as VaultPrompt['kind'] : null

/** The password-manager prompt a sidecar frame carries, built once the frame has its timeout metadata. */
function vaultPrompt(item: Record<string, unknown>, kind: VaultPrompt['kind']): VaultPrompt {
  const text = (key: string): string | null => typeof item[key] === 'string' ? item[key] : null
  return { kind, backend: text('backend'), display_name: text('display_name'), origin: text('origin'), site: text('site'), hint: text(kind === 'skill_secret' ? 'prompt' : 'hint') || null,
    ...(kind === 'skill_secret' ? { skill: { env_var: text('env_var') ?? '', skill_name: text('skill_name') ?? '', help: text('help'), required_for: text('required_for') } } : {}),
    ...(kind === 'agent_secret' ? { secret: { env_name: text('env_name') ?? '', purpose: text('purpose') ?? '', optional: item.optional === true, existed_before: item.existed_before === true } } : {}),
    fields: VAULT_FIELDS[kind], can_answer: true, timeout_at: Number(item.expires_at) }
}

/**
 * TAL-1969: a clarify frame as one viewer sees it. Only the server owner answers an `agent_secret`; anyone else sees the
 * prompt without its input and cannot answer it.
 */
export function pendingForViewer<T>(payload: T, owner: boolean): T {
  if (owner || !payload || typeof payload !== 'object') return payload
  const vault = (payload as { vault?: VaultPrompt }).vault
  return vault?.kind === 'agent_secret' ? { ...payload, vault: { ...vault, fields: [], can_answer: false } } : payload
}

/**
 * The reply a parked vault prompt takes: the master password or code as typed, or the login as the Agent's
 * `{identifier, password}` JSON. A decline, or any input left empty, is the Agent's decline (`""`).
 */
export function vaultReply(entry: Record<string, unknown>, answers: ClarifyAnswers | null): string {
  const kind = (entry.vault as VaultPrompt).kind
  const value = (key: string): string => { const raw = answers?.[key]; return typeof raw === 'string' ? raw : '' }
  if (VAULT_FIELDS[kind].some((field) => !value(field.key).trim())) return ''
  if (kind === 'vault_save_login') return JSON.stringify({ identifier: value('identifier').trim(), password: value('password') })
  return value(VAULT_FIELDS[kind][0]!.key)
}

export const isVaultPrompt = (entry: Record<string, unknown>): boolean => entry.vault !== undefined

function withTimeoutMetadata(data: Record<string, unknown>, now: number): Record<string, unknown> {
  const item = { ...data }
  const requestedAt = Number(item.requested_at) || now
  const timeoutRaw = item.timeout_seconds
  // The sidecar stamps the resolved Agent timeout; only a frame without one falls back to the Agent's default.
  const timeout = timeoutRaw === null || timeoutRaw === undefined ? CLARIFY_DEFAULT_TIMEOUT_SECONDS : Math.trunc(Number(timeoutRaw)) || 0
  item.requested_at = requestedAt
  item.timeout_seconds = timeout
  item.expires_at = timeout <= 0 ? 0 : Number(item.expires_at) || requestedAt + timeout
  return item
}

function dedupeIdentity(data: Record<string, unknown>): string {
  // Secure prompts without an explicit id never deduplicate by content.
  if (data.vault) return JSON.stringify(['vault', str(data.clarify_id)])
  const questions = data.questions
  if (Array.isArray(questions) && questions.length) return JSON.stringify(questions.map((q) => { const item = q as Record<string, unknown>; return [str(item.qid), str(item.question), (item.choices as unknown[] | undefined ?? []).map(String), Boolean(item.multi_select)] }))
  return JSON.stringify([str(data.question), ((data.choices_offered as unknown[] | undefined) ?? []).map(String)])
}

interface PromptEnvelope extends Record<string, unknown> {
  pending: Record<string, unknown> | null
  pending_count: number
  withdrawn: PromptWithdrawal | null
}

class Queue {
  readonly entries: Record<string, unknown>[] = []
  readonly commandIds = new Set<string>()
  readonly subscribers = new Set<PendingSubscriber>()
  /** The head as every reader sees it: the pending route, the prompt streams and the chat stream (TAL-1469). */
  constructor(private readonly present: (head: Record<string, unknown>) => Record<string, unknown>, private readonly withdrawn: () => PromptWithdrawal | null) {}

  envelope(): PromptEnvelope {
    return { pending: this.entries[0] ? this.present(this.entries[0]) : null, pending_count: this.entries.length, withdrawn: this.withdrawn() }
  }
}

export class PendingPrompts {
  private readonly withdrawals = new Map<string, PromptWithdrawal>()
  private readonly approvals = new Map<string, Queue>()
  private readonly clarifies = new Map<string, Queue>()
  /** Callbacks for clarifies the server answers itself, called once the entry leaves the queue for any reason. */
  private readonly removals = new Map<string, () => void>()
  /** TAL-2022: each queued approval's summary by `sid\0approval_id`, generated once and dropped when it leaves the queue. */
  private readonly explanations = new Map<string, ApprovalExplanation>()
  private explainer: ApprovalExplainer | null = null

  constructor(private readonly events: SessionEventBus, private readonly now: () => number = () => Date.now() / 1000) {}

  setApprovalExplainer(explainer: ApprovalExplainer | null): void { this.explainer = explainer }

  /**
   * TAL-2022: the head's `explanation` while `explain_approvals` is on. The first read asks the explainer; every later read
   * of the same approval ships the cached state.
   */
  private explanation(sid: string, head: Record<string, unknown>): { explanation?: ApprovalExplanation } {
    const approvalId = str(head.approval_id)
    if (!this.explainer || !approvalId || !displaySetting('explain_approvals') || !(str(head.command).trim() || str(head.description).trim())) return {}
    const key = `${sid}\0${approvalId}`
    const cached = this.explanations.get(key)
    if (cached) return { explanation: cached }
    const pending: ApprovalExplanation = { state: 'pending' }
    this.explanations.set(key, pending)
    const explainer = this.explainer
    void explainer.explain(sid, head).catch(() => null).then((text) => {
      // A resolved approval dropped its entry; its late answer goes nowhere.
      if (this.explanations.get(key) !== pending) return
      this.explanations.set(key, text ? { state: 'ready', text } : { state: 'unavailable' })
      const q = this.approvals.get(sid)
      if (q?.entries[0]?.approval_id !== approvalId) return
      this.notify(q)
      explainer.explained(sid)
    })
    return { explanation: pending }
  }

  private forgetExplanations(sid: string, entries: Record<string, unknown>[]): void {
    for (const entry of entries) this.explanations.delete(`${sid}\0${str(entry.approval_id)}`)
  }

  private queue(map: Map<string, Queue>, sid: string): Queue {
    let q = map.get(sid)
    if (!q) {
      // TAL-1463/TAL-1469: a head carries `head_id`, the identity Relay shows for it, and an approval its `action_text`.
      q = new Queue(map === this.approvals ? (head) => ({ ...approvalHead(sid, head), ...this.explanation(sid, head) }) : (head) => clarifyHead(sid, head), () => this.withdrawals.get(sid) ?? null)
      map.set(sid, q)
    }
    return q
  }

  /** Forget an emptied queue only once no stream watches it: a later prompt must reach the same subscribers. */
  private prune(map: Map<string, Queue>, sid: string, q: Queue): void {
    if (!q.entries.length && !q.subscribers.size && map.get(sid) === q) map.delete(sid)
  }

  private notify(q: Queue): void {
    const payload = q.envelope()
    for (const sub of q.subscribers) {
      if (sub.queue.length >= 16) sub.queue.shift()
      sub.queue.push(payload)
      sub.wake?.()
    }
  }

  clearWithdrawal(sid: string, changing?: Queue): void {
    if (!this.withdrawals.delete(sid)) return
    const approval = this.approvals.get(sid)
    const clarify = this.clarifies.get(sid)
    if (approval && approval !== changing) this.notify(approval)
    if (clarify && clarify !== changing) this.notify(clarify)
  }

  withdrawTurnPrompts(sid: string, shutdown: boolean): void {
    const approval = this.approvals.get(sid)
    const clarify = this.clarifies.get(sid)
    const kind = approval?.entries.length ? 'approval' : clarify?.entries[0] &&
      !clarify.commandIds.has(str(clarify.entries[0].clarify_id)) ? 'clarify' : null
    if (shutdown && kind && !clarify?.commandIds.size) this.withdrawals.set(sid, { kind, reason: 'shutdown' })
    else if (!shutdown) this.clearWithdrawal(sid)
    this.clearApprovals(sid)
    this.clearClarifies(sid)
  }

  private rememberWithdrawal(sid: string, kind: PromptWithdrawal['kind'], reason: unknown): void {
    if (this.hasPendingApproval(sid) || this.hasPendingClarify(sid)) return
    const normalized = reason === 'timeout' ? 'timeout'
      : reason === 'interrupted' || reason === 'cancelled' ? 'stopped'
      : reason === 'session_closed' ? 'shutdown' : null
    if (!normalized) return
    this.withdrawals.set(sid, { kind, reason: normalized })
    const other = (kind === 'approval' ? this.clarifies : this.approvals).get(sid)
    if (other) this.notify(other)
  }

  // ── approvals ──
  submitApproval(sid: string, approval: Record<string, unknown>): Record<string, unknown> {
    const entry = { ...approval }
    entry.approval_id ??= str(entry.request_id) || randomUUID().replace(/-/g, '')
    scheduleFields(entry)
    const allowed = approvalChoices(entry)
    entry.allowed_choices = allowed
    // Skipping approvals answers "once"; an approval whose owner did not offer it cannot be skipped.
    if (!allowed.includes('once')) entry.can_enable_yolo = false
    // TAL-1912: the instruction goes out with a deny, so an approval without one cannot carry it.
    if (!approvalAllows(entry, 'deny')) entry.can_deny_with_instruction = false
    const q = this.queue(this.approvals, sid)
    if (q.entries.some((e) => e.approval_id === entry.approval_id)) return entry
    q.entries.push(entry)
    this.clearWithdrawal(sid, q)
    this.notify(q)
    this.events.publish('attention_pending')
    return entry
  }

  approvalPending(sid: string): PromptEnvelope {
    return this.approvals.get(sid)?.envelope() ?? { pending: null, pending_count: 0, withdrawn: this.withdrawals.get(sid) ?? null }
  }

  /** The targeted (or oldest, when `skipping` the oldest a skip answers) approval without removing it; `found` is false only for a stale id. */
  peekApproval(sid: string, approvalId: string, skipping = false): { entry: Record<string, unknown> | null; found: boolean } {
    const entries = this.approvals.get(sid)?.entries ?? []
    const entry = entries.find((e) => approvalId ? e.approval_id === approvalId : !skipping || skipAnswers(e))
    return { entry: entry ?? null, found: Boolean(entry) || !approvalId }
  }

  peekClarify(sid: string, clarifyId: string): Record<string, unknown> | null {
    const entries = this.clarifies.get(sid)?.entries ?? []
    return (clarifyId ? entries.find((e) => e.clarify_id === clarifyId) : entries[0]) ?? null
  }

  /** Pop the targeted (or oldest) approval; returns it or null when a stale id was given. */
  resolveApproval(sid: string, approvalId: string, reason?: unknown): { entry: Record<string, unknown> | null; found: boolean } {
    const q = this.approvals.get(sid)
    if (!q?.entries.length) return { entry: null, found: !approvalId }
    let index = 0
    if (approvalId) {
      index = q.entries.findIndex((e) => e.approval_id === approvalId)
      if (index < 0) return { entry: null, found: false }
    }
    const [entry] = q.entries.splice(index, 1)
    if (entry) this.forgetExplanations(sid, [entry])
    if (index === 0) this.rememberWithdrawal(sid, 'approval', reason)
    this.prune(this.approvals, sid, q)
    this.notify(q)
    this.events.publish('attention_resolved')
    return { entry: entry ?? null, found: true }
  }

  clearApprovals(sid: string): Record<string, unknown>[] {
    const q = this.approvals.get(sid)
    if (!q) return []
    const entries = q.entries.splice(0)
    this.forgetExplanations(sid, entries)
    this.prune(this.approvals, sid, q)
    this.notify(q)
    if (entries.length) this.events.publish('attention_resolved')
    return entries
  }

  approvalRequestIds(sid: string): string[] {
    return (this.approvals.get(sid)?.entries ?? []).map((e) => str(e.request_id)).filter(Boolean)
  }

  /** TAL-514: drop the approvals that are `gone` (the Agent no longer holds them); returns the dropped entries. */
  dropApprovals(sid: string, gone: (entry: Record<string, unknown>) => boolean): Record<string, unknown>[] {
    const q = this.approvals.get(sid)
    if (!q) return []
    const dropped = q.entries.filter(gone)
    if (!dropped.length) return []
    q.entries.splice(0, q.entries.length, ...q.entries.filter((e) => !dropped.includes(e)))
    this.forgetExplanations(sid, dropped)
    this.prune(this.approvals, sid, q)
    this.notify(q)
    this.events.publish('attention_resolved')
    return dropped
  }

  hasApprovalId(sid: string, approvalId: string): boolean {
    return (this.approvals.get(sid)?.entries ?? []).some((e) => e.approval_id === approvalId)
  }

  hasPendingApproval(sid: string): boolean {
    return (this.approvals.get(sid)?.entries.length ?? 0) > 0
  }

  subscribeApprovals(sid: string): [PendingSubscriber, PromptEnvelope] {
    const q = this.queue(this.approvals, sid)
    const sub: PendingSubscriber = { queue: [], wake: null, closed: false }
    q.subscribers.add(sub)
    return [sub, this.approvalPending(sid)]
  }

  unsubscribeApprovals(sid: string, sub: PendingSubscriber): void {
    sub.closed = true
    const q = this.approvals.get(sid)
    q?.subscribers.delete(sub)
    if (q) this.prune(this.approvals, sid, q)
  }

  // ── clarify ──
  submitClarify(sid: string, data: Record<string, unknown>, lifetime: 'turn' | 'command' = 'turn'): Record<string, unknown> {
    const item = withTimeoutMetadata(data, this.now())
    const vault = vaultKind(item.kind)
    if (vault) {
      item.vault = vaultPrompt(item, vault)
      delete item.backend; delete item.display_name; delete item.origin; delete item.site; delete item.hint
      delete item.env_var; delete item.skill_name; delete item.prompt; delete item.help; delete item.required_for
      delete item.env_name; delete item.purpose; delete item.optional; delete item.existed_before
    } else item.kind = 'clarify'
    // The server owns the batch shape: the normalized list (iOS reads it) and the steps every client renders.
    const batch = normalizeQuestions(item.questions)
    if (batch) item.questions = batch
    else delete item.questions
    item.steps = vault ? [] : clarifySteps(item)
    const q = this.queue(this.clarifies, sid)
    const last = item.clarify_id ? q.entries.find((e) => e.clarify_id === item.clarify_id) : q.entries[q.entries.length - 1]
    let entry: Record<string, unknown>
    if (last && (item.clarify_id || dedupeIdentity(last) === dedupeIdentity(item))) entry = last
    else {
      entry = item
      entry.clarify_id = str(item.clarify_id) || randomUUID().replace(/-/g, '')
      q.entries.push(entry)
    }
    this.clearWithdrawal(sid, q)
    if (lifetime === 'command') q.commandIds.add(str(entry.clarify_id))
    this.notify(q)
    this.events.publish('attention_pending')
    return entry
  }

  clarifyPending(sid: string): PromptEnvelope {
    return this.clarifies.get(sid)?.envelope() ?? { pending: null, pending_count: 0, withdrawn: this.withdrawals.get(sid) ?? null }
  }

  /** Queue head plus depth: what the live chat stream carries on every head change (Python `_callback_head_payload_locked`). */
  clarifyHeadFrame(sid: string): Record<string, unknown> | null {
    const { pending, pending_count } = this.clarifyPending(sid)
    return pending ? { ...pending, pending_count } : null
  }

  /**
   * Pop a clarify by id (or the oldest). `head` is the new queue head frame when the
   * resolved entry was the head and others remain — Python re-emits it on the chat stream.
   */
  resolveClarify(sid: string, clarifyId: string, reason?: unknown): { entry: Record<string, unknown> | null; head: Record<string, unknown> | null } {
    const q = this.clarifies.get(sid)
    if (!q?.entries.length) return { entry: null, head: null }
    const index = clarifyId ? q.entries.findIndex((e) => e.clarify_id === clarifyId) : 0
    if (index < 0) return { entry: null, head: null }
    const [entry] = q.entries.splice(index, 1)
    if (index === 0) this.rememberWithdrawal(sid, 'clarify', reason)
    q.commandIds.delete(str(entry?.clarify_id))
    this.removed(entry)
    this.prune(this.clarifies, sid, q)
    this.notify(q)
    this.events.publish('attention_resolved')
    return { entry: entry ?? null, head: index === 0 ? this.clarifyHeadFrame(sid) : null }
  }

  clearClarifies(sid: string): number {
    const q = this.clarifies.get(sid)
    if (!q) return 0
    let n = 0
    for (let index = q.entries.length - 1; index >= 0; index -= 1) {
      if (q.commandIds.has(str(q.entries[index]?.clarify_id))) continue
      this.removed(q.entries.splice(index, 1)[0])
      n += 1
    }
    this.prune(this.clarifies, sid, q)
    this.notify(q)
    if (n) this.events.publish('attention_resolved')
    return n
  }

  /** Call `fn` once when the clarify `clarifyId` leaves its queue: answered, expired, cleared with its turn, or dropped. */
  onClarifyRemoved(clarifyId: string, fn: () => void): void {
    this.removals.set(clarifyId, fn)
  }

  private removed(entry: Record<string, unknown> | undefined): void {
    const id = str(entry?.clarify_id)
    const fn = this.removals.get(id)
    if (!fn) return
    this.removals.delete(id)
    fn()
  }

  hasPendingClarify(sid: string): boolean {
    return (this.clarifies.get(sid)?.entries.length ?? 0) > 0
  }

  subscribeClarifies(sid: string): [PendingSubscriber, PromptEnvelope] {
    const q = this.queue(this.clarifies, sid)
    const sub: PendingSubscriber = { queue: [], wake: null, closed: false }
    q.subscribers.add(sub)
    return [sub, this.clarifyPending(sid)]
  }

  unsubscribeClarifies(sid: string, sub: PendingSubscriber): void {
    sub.closed = true
    const q = this.clarifies.get(sid)
    q?.subscribers.delete(sub)
    if (q) this.prune(this.clarifies, sid, q)
  }

  /** Session ids with any outstanding prompt (sidebar attention). */
  pendingSessionKeys(): Set<string> {
    const keys = new Set<string>()
    for (const [sid, q] of this.approvals) if (q.entries.length) keys.add(sid)
    for (const [sid, q] of this.clarifies) if (q.entries.length) keys.add(sid)
    return keys
  }
}

/** Stable for one approval or question across snapshots and restarts; the digest carries nothing the prompt says. */
export function promptHeadId(sid: string, promptId: string): string {
  return createHash('sha256').update(`${sid}\0${promptId}`, 'utf8').digest('base64url').slice(0, 22)
}

/**
 * An approval head with `head_id`, so a Live Activity or notification answers only it, `action_text` (TAL-1469), and
 * (TAL-2333) the one `description` clients show: the Agent's description, else its question, else its reason. A question
 * or reason only asks, so `allow_text`, what an Allow outside the card confirms, is the command or the Agent's own
 * description alone, else null.
 */
function approvalHead(sid: string, head: Record<string, unknown>): Record<string, unknown> {
  const approvalId = str(head.approval_id)
  const actionText = approvalActionText(head)
  const shown = (keys: string[]) => keys.map((key) => head[key]).find((text): text is string => typeof text === 'string' && Boolean(text.trim()))
  const description = shown(['description', 'question', 'reason'])
  return { ...head, ...(approvalId ? { head_id: promptHeadId(sid, approvalId) } : {}), ...(actionText ? { action_text: actionText } : {}), ...(description ? { description } : {}), allow_text: shown(['command', 'description'])?.trim() ?? null, scope: approvalScope(head) }
}

/**
 * TAL-974: what Allow session and Always allow cover, from the keys the Agent persists on those answers (`pattern_keys`,
 * else `pattern_key`). Null when Allow session is not offered (a one-time prompt) or no key is named. A shell key is one
 * `; `-joined part of the Agent's danger description; a `tirith:` security finding stays session-only under Always, which the
 * scope says only when every key is one: beside another key, Always saves that key permanently.
 */
function approvalScope(entry: Record<string, unknown>): ApprovalScope | null {
  if (!approvalAllows(entry, 'session')) return null
  const named = (Array.isArray(entry.pattern_keys) ? entry.pattern_keys : []).map((key) => typeof key === 'string' ? key.trim() : '').filter(Boolean)
  const keys = named.length ? named : [str(entry.pattern_key).trim()].filter(Boolean)
  // Always saves every other key permanently, so only an approval of findings alone keeps Always to the session.
  const scope = (kind: ApprovalScope['kind'], subject: string | null = null): ApprovalScope => ({ kind, subject, always_is_session_only: kind === 'security_finding' })
  // An owner's prompt carries no keys; the Agent offers these choices only for jobs that message the user alone.
  if (!keys.length) return entry.approval_kind === 'schedule' ? scope('scheduled_jobs') : null
  const others = keys.filter((key) => !key.startsWith('tirith:'))
  const [key] = others
  if (key === undefined) return scope('security_finding')
  if (others.length === 1) {
    if (key === 'browser_exec') return scope('browser_code')
    if (key === 'cron_create') return scope('scheduled_jobs')
    if (key === 'execute_code') return scope('python')
    if (key === 'ssh_config_write') return scope('ssh_config')
    const cua = /^cua:([^:]+):([^:]+)$/.exec(key)
    if (cua) return scope('computer_use', `${cua[1]} (${cua[2]})`)
    if (key.startsWith('plugin_rule:')) {
      // The default rule key is `<tool>:<sha12>`; a custom one names no tool, so the Agent's tool name or the `<tool>` its command shows.
      const tool = /^(.+):[0-9a-f]{12}$/.exec(key.slice('plugin_rule:'.length))?.[1] ?? (str(entry.tool_name).trim() || /^<([^<>\s]+)>/.exec(str(entry.command))?.[1])
      return tool ? scope('tool_rule', tool) : scope('unknown')
    }
  }
  const parts = str(entry.description).split(';').map((part) => part.trim())
  return others.every((other) => parts.includes(other)) ? scope('command_pattern', others.join('; ')) : scope('unknown')
}

/** A question head with `head_id`, the identity Relay publishes as `inputHeadId`, so a notification's Reply answers only it. */
function clarifyHead(sid: string, head: Record<string, unknown>): Record<string, unknown> {
  const clarifyId = str(head.clarify_id)
  return { ...head, ...(clarifyId ? { head_id: promptHeadId(sid, clarifyId) } : {}) }
}

/** About two lines of a Live Activity caption; a longer text is never shortened beside Allow. */
export const APPROVAL_ACTION_TEXT_LIMIT = 80

/**
 * TAL-1469: what an approval runs, on one line, for a one-tap Allow to sit beside: its command, else its description.
 * Absent when the approval names neither, when that text is longer than `APPROVAL_ACTION_TEXT_LIMIT` (a description never
 * stands in for a command too long to show), or when the approval does not accept `once`.
 */
export function approvalActionText(entry: Record<string, unknown>): string | undefined {
  if (!approvalAllows(entry, 'once')) return undefined
  const text = [entry.command, entry.description].map((value) => typeof value === 'string' ? oneLine(value) : '').find(Boolean)
  return text && Array.from(text).length <= APPROVAL_ACTION_TEXT_LIMIT ? text : undefined
}
