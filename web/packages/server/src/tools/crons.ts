/** Cron jobs across profiles through the sidecar `cron.*` namespace (Python `api/routes.py` cron section). */
import { join } from 'node:path'
import { CRON_REASONING_EFFORT_OPTIONS, CronRunNowRefusalSchema, stripToolCallXml } from '@maudecode/talaria-web-contracts'
import type { CronRecentCompletion, CronContextSources, CronDerivedState, CronJob, CronStoreHealth, GroupCatalog, SidecarMethodName, SidecarParams, SidecarResult } from '@maudecode/talaria-web-contracts'
import type { SidecarLike } from '../sidecar/client.js'
import { parseProviderQualifiedModel, pickerEfforts, type Dict } from '../config/agent-config.js'
import { HttpFailure } from '../sessions/service.js'
import { SidecarError } from '../sidecar/client.js'
import { stateDbSessionReadAsync } from '../sessions/state-db.js'
import type { ProfileReach } from '../sessions/list.js'
import { str } from '../util.js'
import { cronNotificationJobKey, cronOutcomeNotifies, type CronCompletionCandidate, type CronNotificationPreferences, type UpdateNotificationScope, type UpdateNotificationStore } from './update-notifications.js'

export interface CronDeps {
  sidecar: () => SidecarLike | null
  profileHome: (name: string) => string
  profileNames: () => Promise<{ name: string; visible: boolean }[]>
  profilesMatch: (row: string, active: string) => boolean
  isolatedProfileMode: () => boolean
  log: (line: string) => void
  /** Epoch seconds: the runtime's clock, so listing freshness and run starts follow an injected clock. */
  now?: () => number
  /** Python `_publish_session_list_changed("cron_complete", profile=...)` once a manual run finishes. */
  publishSessionsChanged?: (reason: string, profile: string | null) => void
  /**
   * TAL-301: prepares the lookup of the catalog entry id a job's stored `(model, provider)` selects in a profile home's
   * picker catalog. TAL-1381: prepared once per projected batch, so a list revalidates the catalog once, not per row.
   */
  modelOptions?: (home: string) => Promise<(model: string | null, provider: string | null) => string | null>
  /** The existing room catalog, scoped to the requesting person's native grant. */
  groupCatalog?: (profile: string, offset: number) => Promise<GroupCatalog>
  /** Whether the calling session has owner authority (`sessionCanManageServer`); absent means no. */
  callerIsOwner?: () => Promise<boolean>
  /** Python `_RUNNING_CRON_JOBS`: job id → start time, read by the session list's `cron_running` stamp. */
  runningJobs?: Map<string, number>
  updateInProgress?: () => boolean
  notifications?: UpdateNotificationStore
}

const JOB_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/
const ROOM_DELIVERY_RE = /^room:\s*([A-Za-z0-9][A-Za-z0-9._:-]*)(?:@([A-Za-z0-9_-]+))?$/i
/**
 * TAL-2201: a job's `script` and `monitor_script` run on the host and `no_agent` runs a script without the agent, so only
 * the owner sets `script` or `no_agent`, or gives a job a monitor script it does not already have.
 */
const OWNER_FIELDS = ['script', 'no_agent']
const PASSTHROUGH_FIELDS = ['script', 'no_agent', 'context_from', 'reasoning_effort', 'timezone', 'catch_up', 'grace_minutes', 'wrap_response']
type CompletionRows = NonNullable<SidecarResult<'cron.list'>['completions']>
interface StoredJob { home: string; profile: string; job: Dict; managed: boolean; completions?: CompletionRows }
/** What a probing list collects from each store: failing writes (TAL-810). */
interface StoreProbe { unwritable: CronStoreHealth[] }
const isContextSource = (job: Dict): boolean => job.recovery_only !== true
/** TAL-1716: how long a store's listing answers repeat reads. A write through this service ends it sooner; one from outside shows after this. */
const LISTING_TTL_MS = 2_000
/** TAL-1716: the store probe takes the store's lock and writes across processes, so a repaired store can read unwritable for this long. */
const STORE_PROBE_TTL_MS = 5 * 60_000
interface StoreListing { at: number; listed: Promise<SidecarResult<'cron.list'>> }

/** TAL-301: a picked catalog id (`@provider:model`) names its own provider, exactly as a chat request does; a bare id keeps the explicit one. */
function modelSelection(model: unknown, provider: unknown): [string | null, string | null] {
  const raw = str(model).trim()
  const explicit = str(provider).trim() || null
  if (!raw) return [null, explicit]
  return parseProviderQualifiedModel(raw) ?? [raw, explicit]
}

/** Python `_cron_job_for_api`, plus the derived status every client renders (TAL-296). */
export function jobForApi(job: Dict, running = false): Dict {
  const payload: Dict = { ...job }
  payload.deliver_label = str(job.deliver) || 'local'
  // TAL-301: a job stored with a provider-qualified id (older clients) still reads back as a bare model and its provider.
  const qualified = parseProviderQualifiedModel(job.model)
  if (qualified) [payload.model, payload.provider] = qualified
  if (!('profile' in payload)) payload.profile = null
  // TAL-2981: clients read only `next_run_at` / `last_run_at`; an older agent's `next_run` / `last_run` fills them.
  payload.next_run_at = runValue(job, 'next_run')
  payload.last_run_at = runValue(job, 'last_run')
  payload.toast_notifications = payload.toast_notifications !== false
  payload.notify_on_success = payload.notify_on_success !== false
  payload.notify_on_failure = payload.notify_on_failure !== false
  payload.monitor = str(payload.monitor_url) || str(payload.monitor_script) || ''
  payload.continuity = (Array.isArray(payload.context_from) ? payload.context_from : []).some((r) => str(r).trim().toLowerCase() === 'self')
  const state = cronDerivedState(job)
  payload.derived_state = state
  payload.needs_attention = state === 'needs_attention' || state === 'schedule_error'
  payload.resumable = payload.needs_attention || state === 'paused' || state === 'off'
  // TAL-599: a stuck job whose error names croniter gets the "restart the Gateway with cron support" hint.
  payload.attention_hint = payload.needs_attention && /croniter/i.test(str(job.last_error)) ? 'croniter_missing' : null
  // TAL-810: a run the gateway scheduler (or any other live process) owns reads as running too.
  payload.running = running || job.running === true || job.running_elsewhere === true
  delete payload.running_elsewhere
  delete payload.recovery_only
  // TAL-1819: the attempt's identity stays on the server; clients get the decision.
  const live = job.live_execution as { stopping?: unknown } | null | undefined
  payload.stopping = live?.stopping === true
  payload.can_stop = Boolean(live) && !payload.stopping
  delete payload.live_execution
  // TAL-2642: the sidecar classifies, by the Agent's own run-now rule, a task Run now refuses; it never resumes one to run it.
  payload.run_now_refusal = CronRunNowRefusalSchema.safeParse(job.run_now_refusal).data ?? null
  payload.can_run_now = payload.run_now_refusal === null
  payload.last_outcome = completionOutcome(job.last_status)
  payload.last_failure = lastFailure(job.last_failure)
  payload.delivery_unconfirmed_platforms = unconfirmedPlatforms(job.last_delivery_unverified)
  delete payload.last_delivery_unverified
  // TAL-1820: the Agent stores an unset knob as an absent key; `grace_minutes: 0` is a real value.
  payload.timezone = str(job.timezone).trim() || null
  payload.catch_up = typeof job.catch_up === 'boolean' ? job.catch_up : null
  payload.grace_minutes = typeof job.grace_minutes === 'number' ? job.grace_minutes : null
  // TAL-2634: the sidecar reports whether the Agent reads a task's own wrapping; a stored null or an unread key is no override.
  payload.wrap_response_supported = job.wrap_response_supported === true
  payload.wrap_response = payload.wrap_response_supported && typeof job.wrap_response === 'boolean' ? job.wrap_response : null
  // TAL-3247: server-owned effort choices for this job, including any unlisted saved effort.
  payload.reasoning_effort_options = pickerEfforts([...CRON_REASONING_EFFORT_OPTIONS], str(job.reasoning_effort).trim() || null)
  Object.assign(payload, scheduleText(job))
  // TAL-2479: the status a row shows, with a live run or a stop on its way over the stored state.
  payload.shown_state = payload.stopping ? 'stopping' : payload.running ? 'running' : state
  payload.diagnostics = diagnostics(payload)
  return payload
}

/** TAL-2479: Copy diagnostics' text: schedule, status and error fields only, never the prompt, origin or delivery chat ids. */
function diagnostics(job: Dict): string {
  return JSON.stringify({
    id: job.id ?? null, name: job.name || null, schedule: job.schedule ?? null, schedule_display: job.schedule_display || null, enabled: job.enabled ?? null, state: job.state ?? null,
    next_run_at: job.next_run_at || null, last_run_at: job.last_run_at || null, last_status: job.last_status || null, last_error: job.last_error || null,
    last_delivery_error: job.last_delivery_error || null, repeat: job.repeat ?? null, deliver: job.deliver || null,
  }, null, 2)
}

/** docs/scheduled-jobs.md: a script-only job has no agent for a monitor to wake, so the save is refused rather than one of the two dropped. */
function refuseScriptOnlyMonitor(job: Dict): void {
  if (job.no_agent === true && (str(job.monitor_script).trim() || str(job.monitor_url).trim())) throw new HttpFailure(400, 'A monitor cannot be combined with a script-only job.', { code: 'cron_monitor_no_agent' })
}

/** TAL-1850: the distinct platforms of the Agent's `platform:chat_id[:thread_id]` targets; the chat and thread ids stay on the server. */
function unconfirmedPlatforms(targets: unknown): string[] {
  if (!Array.isArray(targets)) return []
  return [...new Set(targets.map((target) => str(target).split(':', 1)[0]!.trim()).filter(Boolean))]
}

/** TAL-810: the Agent's sticky `{at, detail}` stamp of the latest failed run, which survives later successes. */
function lastFailure(value: unknown): CronJob['last_failure'] {
  if (!value || typeof value !== 'object') return null
  const failure = value as Dict
  return { at: completedAtSeconds(failure.at), detail: str(failure.detail).trim() || 'run failed' }
}

/** TAL-601: the canonical list order every client renders: running first, then soonest next run (none last), then name. */
function compareListedJobs(a: Dict, b: Dict): number {
  if (a.running !== b.running) return a.running ? -1 : 1
  const [an, bn] = [completedAtSeconds(runValue(a, 'next_run')), completedAtSeconds(runValue(b, 'next_run'))]
  if (an !== bn) return an === null ? 1 : bn === null ? -1 : an - bn
  return (str(a.name) || str(a.schedule_display)).localeCompare(str(b.name) || str(b.schedule_display), 'en', { sensitivity: 'accent' })
}

const PROMPT_HEADING = '## Prompt\n\n'
const PROMPT_FRAME = /^\*\*Prompt Characters:\*\* (\d+)\n## Prompt\n\n/m
const RESPONSE_FRAME = /^\*\*Response Characters:\*\* (\d+)\n## Response\n\n/

/**
 * TAL-599, TAL-912: the agent's reply from a run file, read like the Agent's v0.21.6 `_archive_answer`. A framed run skips its
 * prompt by the writer's length stamp and takes exactly the stamped answer (none when that frame is broken), so a prompt
 * quoting `## Response` never leaks.
 * Otherwise the last Response heading is the writer's own; a run without one (script mode) is the whole text.
 */
function runResponse(raw: string): string {
  const content = raw.replace(/\r\n?/g, '\n')
  const prompt = PROMPT_FRAME.exec(content)
  const promptStart = prompt ? prompt.index + prompt[0].length : -1
  if (prompt && content.indexOf(PROMPT_HEADING) === promptStart - PROMPT_HEADING.length) {
    const frameAt = advanceCodePoints(content, promptStart, Number(prompt[1])) + 2
    const frame = RESPONSE_FRAME.exec(content.slice(frameAt))
    const answerStart = frame ? frameAt + frame[0].length : -1
    const answerEnd = frame ? advanceCodePoints(content, answerStart, Number(frame[1])) : -1
    // A truncated or missing answer frame is unusable: any later heading belongs to the prompt.
    return frame && content.slice(answerEnd) === '\n' ? content.slice(answerStart, answerEnd).trim() : ''
  }
  const idx = [...content.matchAll(/^#{1,2} Response\s*$/gm)].at(-1)?.index ?? -1
  if (idx < 0) return content.trim()
  const afterHeading = content.indexOf('\n', idx)
  return afterHeading < 0 ? '' : content.slice(afterHeading + 1).trim()
}

/** The writer's frames count Python code points; JavaScript indexes UTF-16 units. */
function advanceCodePoints(text: string, from: number, count: number): number {
  let at = from
  for (let i = 0; i < count && at < text.length; i++) at += text.codePointAt(at)! > 0xffff ? 2 : 1
  return at
}

/** TAL-298: the schedule's display text and the editor's prefill, in the scheduler's own vocabulary (not localized copy). TAL-1820: the display names a pinned zone; the prefill stays what the scheduler parses. */
function scheduleText(job: Dict): { schedule_display: string; schedule_input: string } {
  const schedule = job.schedule
  const legacy = typeof schedule === 'string' ? schedule : ''
  const s: Dict = typeof schedule === 'object' && schedule ? schedule as Dict : {}
  const minutes = typeof s.minutes === 'number' && s.minutes > 0 ? s.minutes : 0
  const runAt = str(s.run_at)
  let input = ''
  let built = ''
  if (s.kind === 'cron') input = built = str(s.expr)
  else if (s.kind === 'interval' && minutes) [input, built] = [`every ${minutes}m`, minutes % 60 ? `every ${minutes}m` : `every ${minutes / 60}h`]
  else if (s.kind === 'once' && runAt) [input, built] = [runAt, `once at ${runAt}`]
  const display = str(job.schedule_display) || str(s.display) || legacy || built
  const zone = str(job.timezone).trim()
  return { schedule_display: zone ? `${display} (${zone})` : display, schedule_input: input || legacy || display }
}

/** `repeat.times == null` means "forever" in the store; a missing record is not unlimited. */
function hasUnlimitedRepeat(job: Dict): boolean {
  return !!job.repeat && typeof job.repeat === 'object' && (job.repeat as Dict).times == null
}

function isRecurring(job: Dict): boolean {
  const schedule = job.schedule
  if (typeof schedule === 'object' && schedule) return (schedule as Dict).kind === 'cron' || (schedule as Dict).kind === 'interval'
  // Legacy string schedules carry no kind; an unlimited repeat record marks the job recurring (a one-shot has times: 1).
  return typeof schedule === 'string' && hasUnlimitedRepeat(job)
}

/** Older agents store run times without the `_at` suffix. */
function runValue(job: Dict, field: 'next_run' | 'last_run'): unknown {
  const legacy = job[field]
  return job[`${field}_at`] ?? (typeof legacy === 'number' || typeof legacy === 'string' ? legacy : null)
}

/** Older agents report `paused` / `status` / `next_run` instead of `state` / `last_status` / `next_run_at`; all stay supported. */
function cronDerivedState(job: Dict): CronDerivedState {
  const errored = job.state === 'error' || completionOutcome(job.last_status) === 'failed' || job.status === 'error'
  const nextRun = runValue(job, 'next_run')
  if (isRecurring(job) && hasUnlimitedRepeat(job) && job.enabled === false && job.state === 'completed' && !nextRun) return 'needs_attention'
  // A paused job keeps the last run's error and has no next run; that is not a schedule failure.
  if (job.state === 'paused' || job.paused) return 'paused'
  if (isRecurring(job) && !nextRun && errored) return 'schedule_error'
  if (job.enabled === false) return 'off'
  if (errored) return 'error'
  return 'active'
}

function monitorStorage(monitor: unknown): Dict {
  const value = str(monitor).trim()
  if (!value) return { monitor_script: '', monitor_url: '' }
  if (/^https?:\/\//i.test(value)) return { monitor_script: '', monitor_url: value }
  return { monitor_script: value, monitor_url: '' }
}

function continuityRefs(contextFrom: unknown, continuity: boolean): string[] {
  let refs: string[]
  if (contextFrom === null || contextFrom === undefined) refs = []
  else if (typeof contextFrom === 'string') refs = contextFrom.trim() ? [contextFrom.trim()] : []
  else if (Array.isArray(contextFrom)) refs = contextFrom.map((r) => str(r).trim()).filter(Boolean)
  else throw new HttpFailure(400, 'context_from must be a job ID string or a list of job ID strings')
  const hasSelf = refs.some((r) => r.toLowerCase() === 'self')
  if (continuity && !hasSelf) refs.push('self')
  else if (!continuity && hasSelf) refs = refs.filter((r) => r.toLowerCase() !== 'self')
  return refs
}

/** Python `_cron_job_field_updates`. */
export function jobFieldUpdates(body: Dict, currentContextFrom: unknown = null): Dict {
  const updates: Dict = {}
  for (const key of PASSTHROUGH_FIELDS) if (key in body) updates[key] = body[key]
  if ('monitor' in body) Object.assign(updates, monitorStorage(body.monitor))
  if ('continuity' in body) updates.context_from = continuityRefs('context_from' in updates ? updates.context_from : currentContextFrom, Boolean(body.continuity))
  return updates
}

export function validJobId(id: string): boolean {
  return JOB_ID_RE.test(id) && id !== '.' && id !== '..'
}

const PY_FLOAT_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/

/** Python `float(since)` with its ValueError mapped to 0: a malformed `since` means "from the epoch", never a 500. */
export function parseSince(raw: string | undefined): number {
  const t = (raw ?? '').trim()
  const n = PY_FLOAT_RE.test(t) ? Number(t) : 0
  return Number.isFinite(n) ? n : 0
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/

/**
 * Python `_handle_cron_recent`'s `last_run_at` read (`datetime.fromisoformat` after `Z` → `+00:00`, or a number).
 * Only ISO-shaped strings count, so `Date.parse` leniency ("Jan 2 2026") never invents a completion; a time without
 * an offset is server-local, as in Python. Anything else is skipped.
 */
export function completedAtSeconds(value: unknown): number | null {
  if (typeof value === 'number') return value && Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const m = ISO_RE.exec(value)
  if (!m) return null
  const [y, mo, d, h, mi, sec] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0)) as [number, number, number, number, number, number]
  const ms = Number((m[7] ?? '').padEnd(3, '0').slice(0, 3))
  if (mo < 1 || mo > 12 || d < 1 || new Date(Date.UTC(y, mo - 1, d)).getUTCDate() !== d || h > 23 || mi > 59 || sec > 59) return null
  const offset = m[8]
  if (offset === undefined) return new Date(y, mo - 1, d, h, mi, sec, ms).getTime() / 1000
  let offsetMinutes = 0
  if (offset !== 'Z') {
    const digits = offset.slice(1).replace(':', '')
    offsetMinutes = (offset.startsWith('-') ? -1 : 1) * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || 0))
  }
  return (Date.UTC(y, mo - 1, d, h, mi, sec, ms) - offsetMinutes * 60_000) / 1000
}

/** The one place a job's `last_status` becomes the success/failure the clients render. */
export function completionOutcome(status: unknown): CronRecentCompletion['outcome'] {
  const s = str(status).trim().toLowerCase()
  if (s === 'error' || s === 'failed') return 'failed'
  if (s === 'ok' || s === 'success' || s === 'completed') return 'succeeded'
  if (s === 'cancelled') return 'cancelled'
  return 'unknown'
}

export class CronService {
  /** Store home → its newest listing, in flight or settled. */
  private readonly listings = new Map<string, StoreListing>()
  /** Store home → the newest listing that carried the store probe. */
  private readonly probes = new Map<string, StoreListing>()

  constructor(private readonly deps: CronDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now() / 1000 }

  private sidecar(): SidecarLike {
    const s = this.deps.sidecar()
    if (!s) throw new HttpFailure(503, 'Hermes Agent sidecar is not running; cron jobs are unavailable')
    return s
  }

  /** One store's `cron.list`, shared while it is fresh. `probe` also makes sure `probes` holds a current probe of the store. */
  private listStore(home: string, probe = false): StoreListing['listed'] {
    const now = this.now() * 1000
    const probed = this.probes.get(home)
    const needsProbe = probe && (!probed || now - probed.at >= STORE_PROBE_TTL_MS)
    const fresh = this.listings.get(home)
    if (fresh && now - fresh.at < LISTING_TTL_MS && !needsProbe) return fresh.listed
    const listing = { at: now, listed: this.sidecar().call('cron.list', needsProbe ? { profile_home: home, probe_store: true } : { profile_home: home }) }
    this.listings.set(home, listing)
    if (needsProbe) this.probes.set(home, listing)
    listing.listed.catch(() => {
      if (this.listings.get(home) === listing) this.listings.delete(home)
      if (this.probes.get(home) === listing) this.probes.delete(home)
    })
    return listing.listed
  }

  /** Every call that changes a store goes through here, so the next read sees it. A refused or lost call may still have landed. */
  private async write<M extends SidecarMethodName>(method: M, params: SidecarParams<M>): Promise<SidecarResult<M>> {
    try { return await this.sidecar().call(method, params) } finally { this.listings.clear() }
  }

  async blueprints(home: string) {
    return this.sidecar().call('cron.blueprints', { profile_home: home })
  }

  async blueprintFill(home: string, input: { key: string; values: Record<string, string> }) {
    try {
      return await this.sidecar().call('cron.blueprint_fill', { ...input, profile_home: home })
    } catch (error) {
      if (error instanceof SidecarError && error.code === -32602) throw new HttpFailure(400, error.message)
      throw error
    }
  }

  async accessibleProfileNames(active: string): Promise<string[]> {
    const names: string[] = []
    const seen = new Set<string>()
    const add = (raw: string): void => { const n = raw.trim(); if (n && !seen.has(n.toLowerCase())) { seen.add(n.toLowerCase()); names.push(n) } }
    add(active)
    if (this.deps.isolatedProfileMode()) return names
    for (const row of await this.deps.profileNames()) if (row.visible || this.deps.profilesMatch(row.name, active)) add(row.name)
    return names
  }

  /** TAL-2585: `scope` is the router's `executionProfileScope`; `null` (the owner) keeps the active profile's reach. */
  private async requireExecutionProfile(active: string, profile: string, scope: string[] | null): Promise<void> {
    const allowed = scope ?? await this.accessibleProfileNames(active)
    if (!allowed.some((name) => this.deps.profilesMatch(name, profile))) throw new HttpFailure(403, 'Execution profile is not accessible')
  }

  async availableProfileNames(): Promise<Set<string>> {
    const names = new Set(['default'])
    try { for (const row of await this.deps.profileNames()) if (row.name.trim()) names.add(row.name.trim()) } catch { /* sidecar down: default only */ }
    return names
  }

  async normalizeProfile(value: unknown): Promise<string | null> {
    if (value === null || value === undefined) return null
    const profile = str(value).trim()
    if (!profile) return null
    if (!(await this.availableProfileNames()).has(profile)) throw new HttpFailure(400, `Unknown profile: ${profile}`)
    return profile
  }

  private async profileForHome(home: string): Promise<string> {
    const names = this.deps.isolatedProfileMode() ? (await this.deps.profileNames()).map((row) => row.name) : await this.availableProfileNames()
    // A profile whose home escapes the profiles root (`profileHome` throws) owns no store.
    for (const profile of names) { try { if (this.deps.profileHome(profile) === home) return profile } catch { /* skip */ } }
    throw new HttpFailure(403, 'Unknown cron profile home')
  }

  /**
   * The physical store owns execution. Additive owner_profile metadata lets the creator manage a new job there.
   * Passing `probe` also probes each listed store (TAL-810, TAL-1820) and collects the results.
   */
  private async storedJobs(active: string, probe?: StoreProbe): Promise<StoredJob[]> {
    const stores: { profile: string; home: string; local: boolean }[] = []
    const seen = new Set<string>()
    for (const profile of await this.accessibleProfileNames(active)) {
      const local = this.deps.profilesMatch(profile, active)
      let home: string
      try { home = this.deps.profileHome(profile) } catch (error) { if (local) throw error; continue }
      if (seen.has(home)) continue
      seen.add(home)
      stores.push({ profile, home, local })
    }
    const listed = await Promise.all(stores.map(async (store) => {
      try {
        const { jobs, completions } = await this.listStore(store.home, probe !== undefined)
        return { ...store, jobs, completions, probed: probe ? await this.probes.get(store.home)?.listed : undefined }
      } catch (error) { if (store.local) throw error; return null }
    }))
    const rows: StoredJob[] = []
    for (const store of listed) {
      if (!store) continue
      const health = store.probed?.store_health
      if (probe && health) probe.unwritable.push({ profile: store.profile, store: health.store, error: health.error, fix: health.fix, since: completedAtSeconds(health.since) })
      const completions = new Map<string, CompletionRows>()
      for (const completion of store.completions ?? []) {
        const matches = completions.get(completion.job_id) ?? []
        matches.push(completion)
        completions.set(completion.job_id, matches)
      }
      for (const job of store.jobs) {
        const creator = str(job.owner_profile).trim()
        const runs = completions.get(str(job.id))
        rows.push({ home: store.home, profile: store.profile, job, managed: store.local || Boolean(creator && this.deps.profilesMatch(creator, active)), ...(runs ? { completions: runs } : {}) })
      }
    }
    return rows
  }

  /** `pickerHome` is the profile whose `/api/models` catalog the requesting client shows; an empty batch prepares nothing. */
  private async views(rows: StoredJob[], pickerHome: string): Promise<Dict[]> {
    if (!rows.length) return []
    const optionFor = await this.deps.modelOptions?.(pickerHome)
    const targets = rows.map((row) => ROOM_DELIVERY_RE.exec(str(row.job.deliver).trim()))
    const profiles = [...new Set(targets.flatMap((target, i) => target ? [target[2] ?? rows[i]!.profile] : []))]
    const allowed = profiles.length ? await this.accessibleProfileNames(await this.profileForHome(pickerHome)) : []
    const roomNames = new Map(await Promise.all(profiles.filter((profile) => allowed.includes(profile)).map(async (profile) => [profile, await this.roomNames(profile)] as const)))
    return rows.map((row, i) => {
      const payload: Dict = { ...jobForApi(row.job, this.deps.runningJobs?.has(str(row.job.id)) ?? false), profile: str(row.job.profile).trim() || row.profile, owner_profile: row.profile, read_only: !row.managed }
      const target = targets[i]
      if (target) payload.deliver_label = roomNames.get(target[2] ?? row.profile)?.get(target[1]!) ?? payload.deliver_label
      payload.can_stop = payload.can_stop === true && row.managed
      payload.model_option_id = optionFor?.(str(payload.model) || null, str(payload.provider) || null) ?? null
      return payload
    })
  }

  private async view(row: StoredJob, pickerHome: string): Promise<Dict> {
    return (await this.views([row], pickerHome))[0]!
  }

  private requireExecutionStore(row: StoredJob): void {
    const profile = str(row.job.profile).trim()
    if (profile && !this.deps.profilesMatch(profile, row.profile)) throw new HttpFailure(409, 'This legacy task must be recreated in its execution profile before it can run or resume')
  }

  private async requireRoomDeliveryAuthority(...jobs: Dict[]): Promise<void> {
    // Include Python str.strip's extra whitespace, since the Agent normalizes these delivery tokens.
    const targetsRoom = jobs.some((job) => [job.deliver, job.failure_deliver].some((lane) =>
      (Array.isArray(lane) ? lane : [lane]).some((value) => /(?:^|,)[\s\u001c-\u001f\u0085]*room:/i.test(str(value))))
      || str((job.origin as Dict | null)?.platform).trim().toLowerCase() === 'room')
    if (targetsRoom && !(await this.deps.callerIsOwner?.())) throw new HttpFailure(403, 'Owner session required for Group Chat delivery')
  }

  /**
   * `fields` are the job fields the write stores (a `monitor` already split into `monitor_script` / `monitor_url`), and
   * `stored` the job before it, so resending a job's own monitor script unchanged stays an ordinary edit.
   */
  private async requireOwnerFields(body: Dict, fields: Dict, stored: Dict = {}): Promise<void> {
    const monitor = str(fields.monitor_script).trim()
    const newMonitorScript = monitor !== '' && monitor !== str(stored.monitor_script).trim()
    if ((OWNER_FIELDS.some((key) => key in body) || newMonitorScript) && !(await this.deps.callerIsOwner?.())) throw new HttpFailure(403, 'Owner session required')
  }

  private async validateContext(home: string, fields: Dict): Promise<void> {
    const refs = continuityRefs(fields.context_from, false)
    if (!refs.length) return
    const ids = new Set((await this.listStore(home)).jobs.filter(isContextSource).map((job) => job.id))
    if (refs.some((ref) => !ids.has(str(ref)))) throw new HttpFailure(400, 'Context jobs must belong to the execution profile')
  }

  private async resolveStore(home: string, ref: string, profile?: string): Promise<StoredJob> {
    const active = await this.profileForHome(home)
    const allRows = await this.storedJobs(active)
    const rows = allRows.filter((row) => row.managed && (!profile || this.deps.profilesMatch(row.profile, profile)))
    const exact = rows.filter((row) => row.job.id === ref)
    const matches = exact.length || profile ? exact : rows.filter((row) => row.job.name === ref)
    if (!matches.length) throw new HttpFailure(404, 'Job not found')
    if (matches.length !== 1) throw new HttpFailure(409, 'Ambiguous cron job reference')
    const match = matches[0]!
    if (allRows.filter((row) => row.home === match.home && row.job.id === match.job.id).length !== 1) throw new HttpFailure(409, 'Ambiguous cron job reference')
    return match
  }

  /**
   * TAL-1716: for reads and for the reversible pause and resume, an id the active store holds once settles it without
   * listing the others. An id a cloned profile also holds then means the active store's copy here; `resolveStore` keeps
   * refusing it for the writes that cannot be undone.
   */
  private async resolveActiveFirst(home: string, ref: string, profile?: string): Promise<StoredJob> {
    if (profile) return this.resolveStore(home, ref, profile)
    const active = await this.profileForHome(home)
    const exact = (await this.listStore(home)).jobs.filter((job) => job.id === ref)
    return exact.length === 1 ? { home, profile: active, job: exact[0]!, managed: true } : this.resolveStore(home, ref)
  }

  async contextSources(home: string, input: { profile?: string | undefined; editing_job_id?: string | undefined; exclude_job_id?: string | undefined; selected_refs?: string[] | undefined }, scope: string[] | null = null): Promise<CronContextSources> {
    const active = await this.profileForHome(home)
    const editing = input.editing_job_id ? await this.resolveStore(home, input.editing_job_id) : null
    const profile = await this.normalizeProfile(input.profile)
    if (profile) await this.requireExecutionProfile(active, profile, scope)
    const executionHome = profile ? this.deps.profileHome(profile) : editing?.home ?? home
    const rows = await this.storedJobs(active)
    const inStore = rows.filter((row) => row.home === executionHome)
    const excludeId = editing ? str(editing.job.id) : input.exclude_job_id
    const counts = new Map<string, number>()
    for (const row of inStore) counts.set(str(row.job.id), (counts.get(str(row.job.id)) ?? 0) + 1)
    const sources: CronContextSources['sources'] = []
    const included = new Set<string>()
    for (const row of inStore) {
      const id = str(row.job.id).trim()
      if (!row.managed || !isContextSource(row.job) || !id || id === excludeId || counts.get(id) !== 1) continue
      sources.push({ job_id: id, label: str(row.job.name).trim() || id, selectable: true })
      included.add(id)
    }
    for (const raw of input.selected_refs ?? []) {
      const id = raw.trim()
      if (!id || id.toLowerCase() === 'self' || included.has(id)) continue
      const owned = rows.find((row) => row.managed && row.job.id === id)
      sources.push({ job_id: id, label: str(owned?.job.name).trim() || id, selectable: false })
      included.add(id)
    }
    return { profile: profile ?? editing?.profile ?? active, sources }
  }

  /** Python `/api/crons`: the active profile's rows plus foreign rows (hidden unless `all_profiles`). */
  async list(active: string, reach: ProfileReach, scope?: UpdateNotificationScope): Promise<Dict> {
    const pickerHome = this.deps.profileHome(active)
    const probe: StoreProbe = { unwritable: [] }
    const all = reach === 'all'
    let rows: StoredJob[]
    try { rows = await this.storedJobs(active, probe) } catch (error) { if (error instanceof SidecarError && error.condition === 'cron_unavailable') return { jobs: [], cron_unavailable: true, unwritable_stores: [], wrap_response_supported: false, notification_controls_supported: true, reasoning_effort_options: [...CRON_REASONING_EFFORT_OPTIONS] }; throw error }
    // TAL-1381: hidden foreign rows are only counted, so they cost no projection.
    const managed = rows.filter((row) => row.managed)
    const others = rows.filter((row) => !row.managed)
    const shown = all ? [...managed, ...others] : managed
    const notificationScope = scope && await this.reconcileCompletions(scope, rows)
    const completions = notificationScope && this.deps.notifications?.cronCompletions(notificationScope)
    const jobs = await this.views(shown, pickerHome)
    if (completions) for (const job of jobs) {
      const notices = completions.get(cronNotificationJobKey(str(job.owner_profile), str(job.id))) ?? []
      job.completion_notifications = notices
      job.latest_completion = notices[0] ?? null
      job.has_unread_completion = notices.some((notice) => notice.unread)
    }
    // TAL-810: a failing store is reported for the active profile and for every store whose jobs this list shows.
    const shownStores = new Set([active, ...shown.map((row) => row.profile)])
    return { jobs: jobs.sort(compareListedJobs), ordered: true, all_profiles: all, active_profile: active, other_profile_count: reach === 'counted' ? others.length : 0, unwritable_stores: probe.unwritable.filter((store) => shownStores.has(store.profile)), wrap_response_supported: (await this.listStore(pickerHome)).wrap_response_supported === true, notification_controls_supported: true, reasoning_effort_options: [...CRON_REASONING_EFFORT_OPTIONS] }
  }

  /** Both Tasks and the inbox reconcile the same store listing. No session, output-file or display timestamp is an execution ID. */
  async reconcileCompletions(scope: UpdateNotificationScope, rows?: StoredJob[]): Promise<UpdateNotificationScope> {
    const cronJobs = new Map<string, CronNotificationPreferences>()
    const result = { ...scope, cronJobs }
    if (!this.deps.notifications) return result
    if (!rows) {
      try { rows = await this.storedJobs(scope.profile) } catch (error) {
        // A missing/failed Agent listing cannot authorize its notices, and cannot break the rest of the inbox.
        this.deps.log(`[cron] could not reconcile completion notices: ${str((error as Error).message)}`)
        return result
      }
    }
    const candidates: CronCompletionCandidate[] = []
    for (const { profile, job, managed, completions } of rows) {
      const jobId = str(job.id)
      const key = cronNotificationJobKey(profile, jobId)
      if (!managed || job.recovery_only === true || !validJobId(jobId)) continue
      const prefs: CronNotificationPreferences = {
        toast: job.toast_notifications !== false,
        onSuccess: job.notify_on_success !== false,
        onFailure: job.notify_on_failure !== false,
      }
      cronJobs.set(key, prefs)
      for (const completion of completions ?? []) {
        const completedAt = completedAtSeconds(completion.finished_at)
        const outcome = completionOutcome(completion.status)
        if (completedAt === null || !Number.isFinite(new Date(completedAt * 1000).valueOf()) || outcome === 'unknown') continue
        if (!cronOutcomeNotifies(prefs, outcome)) continue
        candidates.push({
          destination: { key: 'tasks.history', label: 'Open task history', job_id: jobId, profile, execution_id: completion.execution_id },
          title: str(job.name).trim() || jobId, completed_at: completedAt, outcome,
        })
      }
    }
    await this.deps.notifications.reconcileCronCompletions(result, candidates)
    return result
  }

  /**
   * Python `/api/crons/recent`: each active-profile job's latest completion after `since`, newest first (ties by
   * `job_id`), with the server's `outcome` and the newest cron session for that job. One row per job, not a run archive.
   */
  async recent(home: string, rawSince: string | undefined): Promise<{ completions: CronRecentCompletion[]; since: number }> {
    const since = parseSince(rawSince)
    let rows: StoredJob[]
    try {
      rows = (await this.storedJobs(await this.profileForHome(home))).filter((row) => row.managed)
    } catch (error) {
      if (error instanceof SidecarError && error.condition === 'cron_unavailable') return { completions: [], since }
      throw error
    }
    const completions: CronRecentCompletion[] = []
    for (const { job } of rows) {
      const jobId = str(job.id).trim()
      const completedAt = completedAtSeconds(runValue(job, 'last_run'))
      if (!jobId || completedAt === null || completedAt <= since) continue
      const status = 'last_status' in job ? (job.last_status === null ? null : str(job.last_status)) : 'unknown'
      completions.push({
        job_id: jobId,
        name: 'name' in job ? (job.name === null ? null : str(job.name)) : 'Unknown',
        status,
        outcome: completionOutcome(status),
        completed_at: completedAt,
        toast_notifications: job.toast_notifications !== false,
        session_id: '',
      })
    }
    completions.sort((a, b) => b.completed_at - a.completed_at || (a.job_id < b.job_id ? -1 : a.job_id > b.job_id ? 1 : 0))
    for (const storeHome of new Set(rows.map((row) => row.home))) {
      const ids = rows.filter((row) => row.home === storeHome).map((row) => str(row.job.id))
      const sessions = await stateDbSessionReadAsync(new Map(), 'latestCronSessionInfo', join(storeHome, 'state.db'), ids, completions.filter((c) => ids.includes(c.job_id)).map((c) => c.job_id))
      for (const completion of completions) {
        if (!ids.includes(completion.job_id)) continue
        const info = sessions.get(completion.job_id)
        if (!info) continue
        completion.session_id = info.session_id
        if (info.message_count !== null) completion.message_count = info.message_count
      }
    }
    return { completions, since }
  }

  async create(home: string, body: Dict, scope: string[] | null = null): Promise<Dict> {
    if (!('schedule' in body) || body.schedule === null || body.schedule === undefined) throw new HttpFailure(400, 'Missing required field(s): schedule')
    if (!body.prompt && !body.script && !body.skills) throw new HttpFailure(400, 'Missing required field(s): prompt')
    const profile = await this.normalizeProfile(body.profile)
    const active = await this.profileForHome(home)
    if (profile) await this.requireExecutionProfile(active, profile, scope)
    const executionHome = profile ? this.deps.profileHome(profile) : home
    const [model, provider] = modelSelection(body.model, body.provider)
    const job: Dict = { prompt: body.prompt ?? '', schedule: body.schedule, name: body.name ?? null, deliver: body.deliver ?? 'local', skills: body.skills ?? [], model, provider, ...jobFieldUpdates(body) }
    if (body.repeat !== null && body.repeat !== undefined) job.repeat = body.repeat
    if (profile !== null) job.profile = profile
    if (body.toast_notifications === false) job.toast_notifications = false
    if (body.notify_on_success === false) job.notify_on_success = false
    if (body.notify_on_failure === false) job.notify_on_failure = false
    if (body.paused === true) job.paused = true
    job.owner_profile = active
    refuseScriptOnlyMonitor(job)
    await this.requireOwnerFields(body, job)
    await this.requireRoomDeliveryAuthority(job)
    await this.validateContext(executionHome, job)
    try {
      const result = await this.write('cron.create', { profile_home: executionHome, job, execution_home: profile ? executionHome : null })
      return { ok: true, job: await this.view({ home: executionHome, profile: profile ?? active, job: result.job, managed: true }, home) }
    } catch (error) {
      throw new HttpFailure(400, str((error as Error).message))
    }
  }

  async update(home: string, body: Dict, scope: string[] | null = null): Promise<Dict> {
    const jobId = str(body.job_id)
    if (!jobId) throw new HttpFailure(400, 'Missing required field(s): job_id')
    const store = await this.resolveStore(home, jobId)
    const storedId = str(store.job.id)
    const pickerHome = home
    home = store.home
    const updates: Dict = {}
    for (const [k, v] of Object.entries(body)) {
      if (k === 'job_id' || k === 'id' || k === 'owner_profile') continue
      if (k === 'profile') {
        const profile = await this.normalizeProfile(v)
        if (profile) await this.requireExecutionProfile(await this.profileForHome(pickerHome), profile, scope)
        if (profile && !this.deps.profilesMatch(profile, store.profile)) throw new HttpFailure(400, 'To change the execution profile, duplicate the task in that profile and delete the old task')
        updates.profile = profile
      }
      else if (k === 'model' || k === 'provider' || k === 'monitor' || k === 'continuity' || k === 'repeat') continue
      else if (v !== null && v !== undefined) updates[k] = v
    }
    if ('model' in body) {
      const [model, provider] = modelSelection(body.model, body.provider)
      updates.model = model
      if (provider !== null || 'provider' in body) updates.provider = provider
    } else if ('provider' in body) updates.provider = str(body.provider).trim() || null
    let currentContextFrom: unknown = null
    if ('continuity' in body && !('context_from' in body)) {
      try { currentContextFrom = (await this.sidecar().call('cron.get', { profile_home: home, job_id: storedId })).job?.context_from ?? null } catch { currentContextFrom = null }
    }
    Object.assign(updates, jobFieldUpdates(body, currentContextFrom))
    refuseScriptOnlyMonitor({ ...store.job, ...updates })
    await this.requireOwnerFields(body, updates, store.job)
    await this.requireRoomDeliveryAuthority(store.job, { ...store.job, ...updates })
    await this.validateContext(home, updates)
    try {
      const result = await this.write('cron.update', { profile_home: home, job_id: storedId, updates })
      return { ok: true, job: await this.view({ ...store, job: result.job }, pickerHome) }
    } catch (error) {
      if (error instanceof SidecarError && error.condition === 'not_found') throw new HttpFailure(404, 'Job not found')
      throw new HttpFailure(400, str((error as Error).message))
    }
  }

  private async simple(method: 'cron.pause' | 'cron.resume' | 'cron.delete' | 'cron.cancel', home: string, jobId: string, extra: Dict = {}, profile?: string): Promise<Dict> {
    if (!jobId) throw new HttpFailure(400, method === 'cron.delete' ? 'Missing required field(s): job_id' : 'job_id required')
    const store = method === 'cron.pause' || method === 'cron.resume' ? await this.resolveActiveFirst(home, jobId, profile) : await this.resolveStore(home, jobId)
    if (method === 'cron.resume') {
      this.requireExecutionStore(store)
      await this.requireRoomDeliveryAuthority(store.job)
    }
    try {
      const result = await this.write(method, { profile_home: store.home, job_id: str(store.job.id), ...extra })
      // Python returned the raw `pause_job`/`resume_job` record and `{ok, job_id}` for delete.
      // Pause and resume answer the raw store record; the Agent's capability (TAL-2634) is on the listed record.
      return 'job' in result ? { ok: true, job: await this.view({ ...store, job: { ...result.job, wrap_response_supported: store.job.wrap_response_supported } }, home) } : { ok: true, job_id: jobId, ...('status' in result ? { status: result.status } : {}) }
    } catch (error) {
      if (error instanceof SidecarError && error.condition === 'not_found') throw new HttpFailure(404, 'Job not found')
      // Python had no handler for `resume_job`'s ValueError (expired one-shot): it surfaced as a 500.
      if (error instanceof SidecarError && error.condition === 'cron_resume_failed') throw new HttpFailure(500, str(error.message))
      throw new HttpFailure(400, str((error as Error).message))
    }
  }

  pause(home: string, jobId: string, reason: string | null, profile?: string): Promise<Dict> { return this.simple('cron.pause', home, jobId, { reason }, profile) }
  resume(home: string, jobId: string, profile?: string): Promise<Dict> { return this.simple('cron.resume', home, jobId, {}, profile) }
  delete(home: string, jobId: string): Promise<Dict> { return this.simple('cron.delete', home, jobId) }
  /** TAL-1819: reaches any live run of a managed job, whoever started it: the Agent's marker is per attempt, in the job's store. */
  cancel(home: string, jobId: string): Promise<Dict> { return this.simple('cron.cancel', home, jobId, { reason: 'Stopped from Talaria' }) }

  /** Python `_handle_cron_run`: answer once the sidecar emits `started`; the run itself continues in the background. */
  async runNow(home: string, jobId: string): Promise<Dict> {
    if (!jobId) throw new HttpFailure(400, 'job_id required')
    if (this.deps.updateInProgress?.()) throw new HttpFailure(503, 'Web is updating. Retry after it restarts.')
    const running = this.deps.runningJobs
    const existing = running?.get(jobId)
    if (existing !== undefined) return { ok: false, job_id: jobId, status: 'already_running', elapsed: Math.max(0, this.now() - existing) }
    // Own admission before any await so update/restart cannot race validation or dispatch.
    running?.set(jobId, this.now())
    try {
      const sidecar = this.sidecar()
      const store = await this.resolveStore(home, jobId)
      if (store.job.id !== jobId) throw new HttpFailure(404, 'Job not found')
      this.requireExecutionStore(store)
      home = store.home
      let job: Dict | null
      try { job = (await sidecar.call('cron.get', { profile_home: home, job_id: jobId })).job } catch { job = null }
      if (!job) throw new HttpFailure(404, 'Job not found')
      await this.requireRoomDeliveryAuthority(job)
      const status = await sidecar.call('cron.status', { job_id: jobId })
      if ('job_id' in status && status.running) {
        running?.delete(jobId)
        return { ok: false, job_id: jobId, status: 'already_running', elapsed: Math.round(status.elapsed * 10) / 10 }
      }
      const profile = str(job.profile).trim()
      const known = (await this.availableProfileNames()).has(profile)
      const executionHome = profile && known ? this.deps.profileHome(profile) : null
      // Python `_event_profile_for_cron_job`: browsers refresh the job's profile when it is a known one.
      const eventProfile = profile && known ? profile : null
      let started = false
      const done = (): void => { this.listings.clear(); running?.delete(jobId); if (started) this.deps.publishSessionsChanged?.('cron_complete', eventProfile) }
      return await new Promise((resolve, reject) => {
        let answered = false
        const answer = (payload: Dict): void => { if (!answered) { answered = true; resolve(payload) } }
        sidecar.call('cron.run', { profile_home: home, job_id: jobId, execution_home: executionHome }, { timeoutMs: 0, onStream: (frame) => { if (frame.event === 'started') { this.listings.clear(); started = true; running?.set(jobId, this.now()); answer({ ok: true, job_id: jobId, status: 'running' }) } } })
          .then((result) => { answer(result.status === 'already_running' ? { ok: false, job_id: jobId, status: 'already_running', elapsed: result.elapsed } : { ok: true, job_id: jobId, status: 'running' }); done() })
          .catch((error: unknown) => {
            this.deps.log(`[cron] manual run ${jobId} failed: ${str((error as Error).message)}`)
            done()
            if (started) return
            // Python only ever answered 200 for `running`/`already_running`; a run that never started is the error it was.
            if (!answered && error instanceof SidecarError && error.condition === 'cron_not_runnable') { answered = true; reject(new HttpFailure(409, str(error.message), { code: 'cron_not_runnable', reason: CronRunNowRefusalSchema.safeParse(error.data.reason).data ?? null })); return }
            if (!answered) { answered = true; reject(error instanceof HttpFailure ? error : new HttpFailure(error instanceof SidecarError && error.condition === 'sidecar_unavailable' ? 503 : 500, str((error as Error).message))) }
          })
      })
    } catch (error) {
      running?.delete(jobId)
      throw error
    }
  }

  async status(jobId: string): Promise<Dict> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return jobId ? { job_id: jobId, running: false, elapsed: 0 } : { running: {} }
    return sidecar.call('cron.status', jobId ? { job_id: jobId } : {})
  }

  async history(home: string, jobId: string, offset: string | undefined, limit: string | undefined, profile?: string): Promise<Dict> {
    if (!jobId) throw new HttpFailure(400, 'job_id required')
    if (!validJobId(jobId)) throw new HttpFailure(400, 'invalid job_id')
    // Python `int()`: a blank query value is absent (parse_qs drops it); "5abc" / "1.5" are rejected.
    const pyInt = (raw: string | undefined, fallback: number): number => { const t = (raw ?? '').trim(); if (!t) return fallback; if (!/^[+-]?\d+$/.test(t)) return Number.NaN; return Number.parseInt(t, 10) }
    const o = pyInt(offset, 0)
    const l = pyInt(limit, 50)
    if (!Number.isFinite(o) || !Number.isFinite(l)) throw new HttpFailure(400, 'offset and limit must be integers')
    home = (await this.resolveActiveFirst(home, jobId, profile)).home
    return this.sidecar().call('cron.history', { profile_home: home, job_id: jobId, offset: Math.max(0, o), limit: Math.max(1, Math.min(500, l)) })
  }

  async runDetail(home: string, jobId: string, filename: string, profile?: string): Promise<Dict> {
    if (!jobId || !filename) throw new HttpFailure(400, 'job_id and filename required')
    if (!validJobId(jobId)) throw new HttpFailure(400, 'invalid job_id')
    if (filename.includes('/') || filename.includes('\\') || filename === '..') throw new HttpFailure(400, 'invalid filename')
    home = (await this.resolveActiveFirst(home, jobId, profile)).home
    try {
      const detail = await this.sidecar().call('cron.run_detail', { profile_home: home, job_id: jobId, filename })
      // Leaked tool-call XML is removed from the run's text, as from a transcript reply (TAL-302); the response is
      // framed on the Agent's raw text (TAL-912), then stripped.
      const content = stripToolCallXml(detail.content)
      return { ...detail, content, snippet: stripToolCallXml(detail.snippet), response: stripToolCallXml(runResponse(detail.content)) }
    } catch (error) {
      if (error instanceof SidecarError && error.condition === 'not_found') throw new HttpFailure(404, 'run not found')
      throw error
    }
  }

  async output(home: string, jobId: string, limit: string | undefined): Promise<Dict> {
    if (!jobId) throw new HttpFailure(400, 'job_id required')
    if (!JOB_ID_RE.test(jobId)) throw new HttpFailure(400, 'invalid job_id')
    const l = Number.parseInt(limit ?? '5', 10)
    home = (await this.resolveActiveFirst(home, jobId)).home
    return this.sidecar().call('cron.output', { profile_home: home, job_id: jobId, limit: Number.isFinite(l) ? Math.max(1, Math.min(500, l)) : 5 })
  }

  /** Both picker choices and job labels use the catalog's redaction and manageable-room policy. */
  private async roomNames(profile: string): Promise<Map<string, string>> {
    const names = new Map<string, string>()
    if (!this.deps.groupCatalog || !(await this.deps.callerIsOwner?.())) return names
    let offset = 0
    try {
      for (;;) {
        const page = await this.deps.groupCatalog(profile, offset)
        if (!page.available) return new Map()
        for (const room of page.rooms) if (!room.disbanded) names.set(room.id, room.name)
        if (page.next_offset === null) return names
        if (page.next_offset <= offset) return new Map()
        offset = page.next_offset
      }
    } catch { return new Map() }
  }

  async deliveryOptions(home: string): Promise<{ platforms: { value: string; label: string }[] }> {
    const sidecar = this.deps.sidecar()
    const fallback = { platforms: [{ value: 'local', label: 'Local (save output only)' }, { value: 'origin', label: 'Origin (reply to creator)' }] }
    if (!sidecar) return fallback
    try {
      const result = await sidecar.call('cron.delivery_options', { profile_home: home })
      if (!result.room_delivery_supported) return { platforms: result.platforms }
      const profile = await this.profileForHome(home)
      const rooms = await this.roomNames(profile)
      const suffix = this.deps.profilesMatch(profile, 'default') ? '' : `@${profile}`
      return { platforms: [...result.platforms, ...[...rooms].map(([id, label]) => ({ value: `room:${id}${suffix}`, label }))] }
    } catch { return fallback }
  }
}
