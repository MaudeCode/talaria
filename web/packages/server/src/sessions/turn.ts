import { ADMISSION_SUBMISSION_KEY, activeRequestId, admittedStart, admittedTurn, applyPlanGauge, clearPendingTurn, projectPromptCache, type QueuedInstruction, queuedInstructions, recordAdmissionSubmission, recordAdmittedIds, savedTerminalCwd, setQueuedInstructions, TERMINAL_CWD_KEY, withdrawTurn } from './session.js'
/**
 * One agent turn: admission, pending-state persistence, the sidecar
 * `chat.start` call, live frame relay into the journal and stream channel,
 * transcript settlement, cancel, steer, approvals, and clarify answers
 * (Python `api/routes.py::_start_chat_stream_for_session`,
 * `api/streaming.py::_run_agent_streaming`, `cancel_stream`).
 */
import { truthy } from '../config.js'
import { StartupTiming, timingOutcome } from '../startup-timing.js'
import { randomUUID } from 'node:crypto'
import { recordTalariaActivity, talariaActivity } from './talaria-activities.js'
import { closeSync, fstatSync, readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { openAnchoredFd } from '../workspace/fs.js'
import { MAX_VISION_IMAGE_BYTES, sniffImageMime } from '../raster-image.js'
export { sniffImageMime }
import { isWithin, resolvePathLikePython } from '../workspace/paths.js'
import type { SidecarLike } from '../sidecar/client.js'
import { runtimeFailureDetails, SidecarError } from '../sidecar/client.js'
import type { SessionStore } from './store.js'
import type { TalkCheckins } from './talk-checkins.js'
import type { SessionGateReads, SessionService, TitleProvenance } from './service.js'
import type { StateDbRead, StateDbSettlementRead } from './state-db.js'
import { HttpFailure, markSessionTitleGenerated, ownRunRows, refuseClosedClient, TENTATIVE_TITLE_KEY, UNSAVED_REPLY } from './service.js'
import type { SessionEventBus } from './events.js'
import { CONTENT_EVENTS, StreamRegistry, SessionChannels, type StreamChannel, type StreamItem } from './streams.js'
import { TRANSCRIPT_WINDOW, ChatUsageSchema, type TurnUsage, ConnectorOperationSnapshotSchema, ProviderPhaseSchema, type ProviderPhase, type RateLimitWait, type RunStatus, type ApprovalAnswerer, type ApprovalInstructionOutcome, type ClarifyAnswers, type VaultPrompt, type PendingSteer, type SessionGoal, type SessionNotice, type SidecarResult, type SteerResponse, type SteerWithdrawn, type SteerWithdrawRequest, type SteerSendNowResponse, type AutoTitleTiming } from '@maudecode/talaria-web-contracts'
import { connectorLogoUnread, startedProcessId, toolProgress } from './tool-display.js'
import { catalogNames, connectorOperation, rememberCatalogNames } from '../tools/connectors.js'
import { approvalExplanationMessages, approvalExplanationText } from './approval-explanation.js'
import { PendingPrompts, approvalAllows, approvalInclude, clarifyReply, isVaultPrompt, skipAnswers, vaultReply } from './pending.js'
import type { JournalEventMeta } from './storage/backend.js'
import { materializeTurnAttachments, type BlobStore } from './storage/blobs.js'
import type { JournalEvent, RunJournal, RunJournalWriter } from './journal.js'
import { COMPRESSION_RECOVERY_ACTION_START_FOCUSED, COMPRESSION_RECOVERY_TERMINAL_STATE, CONTEXT_USAGE_FIELDS, Session, contextUsage, forgetModelFigures, promptCacheHitPercent, titleFrom, type Message } from './session.js'
import { anchorMessageKey, markerSummary, insertCompactionRow, visibleMessagesForAnchor } from './compress.js'
import { LiveActivityGroups } from './activity-groups.js'
import { activityTool, approvalTool, buildActiveTurnToken, completedToolIndex, heldActivityTool, isApprovalTool, publicToolFrame, redactNestedMessageContainers, redactString, withToolId } from '../redact.js'
import { dict, effectiveReasoningEffort, findPersonality, PERSISTENT_REASONING_EFFORT, resolvedReasoningRoute, type Config, type PersonalityRow } from '../config/agent-config.js'
import { ReasoningTitleTracker, reasoningDisclosureKey, reasoningEventPayload } from './reasoning-titles.js'
import { UNSETTLED_TODO_KEY, parseTodoToolResult, type PlanProgress } from './todo.js'
import type { UpdateNotificationStore } from '../tools/update-notifications.js'
import type { ContinuationRun } from '../tools/update-continuation.js'
import { SessionNotices } from './notices.js'
import { SessionGoals } from './goals.js'
import { turnReplyRow, turnSpokenAnswer, turnTerminalState } from './anchor.js'
import { turnFileChanges, type TurnFilesRecord } from './file-changes.js'
import { persistentStateChanges, persistentStateSnapshot } from './state-saved.js'
import { agentBuildParams, webuiEphemeralSystemPrompt, workspaceSystemMessage } from './turn-context.js'
import { agentSteerText, isAgentRedirectRow, insertSteerRow, isLaterStateDbRow, journalOutput, type JournalOutputReader, type RunningTurn, TOOL_PLACE, asRefusedAsk, assistantReplyAdded, attachedFilesPrompt, buildPartialMessage, dedupeContext, promptedTurn, extractToolCallsFromMessages, finalAnswerOf, journalOutputRows, hasNativeImages, isContextCompressionMarker, isConversationalAssistant, withFinalAssistantAnswer, mergeDisplayMessagesAfterAgentResult, messageText, pendingUserRow, sanitizeMessagesForApi, withDataUseRequirements, sessionLacksFinalAssistantAnswer, splitDisplayText, splitInlineThinking, stateDbSeenId, joinReasoning, reasoningFieldsText, toolOutcome, turnRowsStart, withoutBinaryText, withoutMaxIterationSummaryRequest, withNativeImagesRestored, withNestedJson, withoutNativeImages, withoutToolImages } from './merge.js'
import { isAutomaticSource, isSilentReply, mayBecomeSilentReply, turnOrigin, recordBackgroundReview, recordBackgroundUpdate, type BackgroundUpdate } from './background-updates.js'
import { countExchanges, fallbackTitleFromExchange, firstExchangeSnippets, sentMessageSnippets, isGenericFallbackTitle, latestExchangeSnippets, looksInvalidGeneratedTitle, looksLikeDefaultCliTitle, sanitizeGeneratedTitle, titleExchange, titleLanguageMismatch, titlePrompts } from './titles.js'
import { type GitRunner, WORKSPACE_BUSY_MESSAGE } from '../workspace/git.js'
import { CHECKPOINT_STORE_BUSY_MESSAGE } from '../workspace/rollback.js'
import type { WorkspaceRegistry } from '../workspace/workspaces.js'
import { isDict, keepRecent, oneLine, str } from '../util.js'
import { ensureMessageIds, promptMessageId } from './transcript-row.js'
import { toolEditDiff } from './tool-display.js'
import { backgroundWorkIds, settledActivityPhase } from './background-tasks.js'
import { skillGeneration, successfulSkillViewName } from './skill-provenance.js'
import { recordWakeupPause } from './wakeup-pause.js'
import { displayName } from '../providers/catalog.js'
import { grantLiveMedia } from '../workspace/media.js'
import { AudioTagStream } from './audio-tags.js'

const IMAGE_MODE_TIMEOUT_MS = 15_000
/** TAL-397: streamed text reports the live meter at most this often (seconds); a counter change reports at once. */
const METERING_INTERVAL_S = 1
/** The frames that carry a turn's outcome; a stream publishes one (TAL-2313). `stream_end` only closes it. */
const OUTCOME_EVENTS = new Set(['done', 'cancel', 'apperror', 'error'])
/** How long a user's message waits for a stopped background turn to unwind before its own turn is admitted. */
const BACKGROUND_UNWIND_WAIT_MS = 30_000
/** TAL-1628: a shutdown's interrupt waits this long for the Agent's checkpoint, inside the drain's settlement margin. */
const SHUTDOWN_INTERRUPT_TIMEOUT_MS = 1_000
/** TAL-3286: how long a session sits after its last turn before the password managers it unlocked lock again. */
const VAULT_RELEASE_MS = 30 * 60_000
/** TAL-3286: a release the sidecar refused (busy, restarting) is tried again this much later while the session stays idle. */
const VAULT_RELEASE_RETRY_MS = 60_000
/** TAL-3596: how many steers' answers the server remembers for their repeats; the oldest goes first. */
const STEER_ANSWERS_KEPT = 1_000
export const SHUTTING_DOWN_MESSAGE = 'Web is shutting down. Retry after it restarts.'
const UPDATING_MESSAGE = 'Web is updating. Retry after it restarts.'
/**
 * TAL-1628: what a run the server stopped says happened, on its live `apperror` and its saved row. TAL-2270: the saved row
 * is a `web_interrupted` Talaria activity, and its hint says whether the chat continues on its own.
 */
export interface ShutdownNotice { summary: string; hint: string }
const STOPPED = 'Talaria Web stopped before this reply finished'
const SAVED = 'The partial reply was saved.'
const CONTINUES = `${SAVED} This chat continues when Talaria Web is back.`
export const SHUTDOWN_NOTICE: ShutdownNotice = { summary: STOPPED, hint: `${SAVED} Send a new message to continue.` }
export const SHUTDOWN_CONTINUES_NOTICE: ShutdownNotice = { summary: STOPPED, hint: CONTINUES }
/** TAL-1629's Update anyway: TAL-1990 continues every chat it interrupted. */
export const UPDATE_NOTICE: ShutdownNotice = { summary: 'Talaria Web restarted to install an update before this reply finished', hint: CONTINUES }

/** TAL-1628: how long a drain lets local runs finish on their own, then how long it may take to save the rest as interrupted. */
export interface DrainOptions { waitMs: number; settleMs: number }
/** Runs that ended on their own, runs saved as interrupted, and streams left without a saved outcome. */
export interface DrainResult { completed: number; interrupted: number; unresolved: string[] }

/** TAL-2270: one chat a shutdown saved as interrupted, for continuation on the next start. */
export type InterruptedChat = Pick<ContinuationRun, 'session_id' | 'stream_id'>

export interface TurnRunnerDeps {
  talkCheckins: TalkCheckins
  /** TAL-2270: whether a shutdown's drain records the chats it interrupts so they continue on the next start. */
  continueInterruptedChats?: () => boolean
  /** TAL-2270: records them; called once per drain, before storage closes. */
  recordInterruptedChats?: (chats: InterruptedChat[]) => Promise<void>
  notifications: UpdateNotificationStore
  /** Authenticated request owner; null for automatic turns, which retain the session owner. */
  notificationOwner: () => string | null
  store: SessionStore
  service: () => SessionService
  events: SessionEventBus
  registry: StreamRegistry
  channels: SessionChannels
  pending: PendingPrompts
  journal: RunJournal
  sidecar: () => SidecarLike | null
  profileHome: (profile: string | null) => string
  workspaces: WorkspaceRegistry
  now: () => number
  log: (line: string) => void
  redactEnabled: () => boolean
  /** `webui.session_save_mode`: `deferred` (default) or `eager`. */
  saveMode: () => 'deferred' | 'eager'
  /** Per-session toolsets override; null makes the sidecar resolve the profile's configured toolsets. */
  toolsetsFor: (session: Session) => string[] | null
  attachmentDir: (sid: string) => string
  /** Chat attachment bytes (TAL-1069): each attachment a turn names is materialized before the Agent opens it. */
  blobs: BlobStore
  /** Terminal relay phase per stream (`completed`/`cancelled`/`failed`); Python `note_talaria_terminal`. */
  onTerminal?: (streamId: string, phase: string) => void
  /** Insights title sync (Python `sync_session_title`), gated on `sync_to_insights` by the runtime. */
  syncTitle?: (session: Session, provenance?: TitleProvenance) => Promise<void>
  /** Insights usage sync (Python `sync_session_usage`) after a settled turn, gated on `sync_to_insights` by the runtime. */
  syncUsage?: (session: Session, model: string | null) => Promise<void>
  /** Whether the profile's deletion RPC is in flight (its home must not be entered by a new turn). */
  profileDeleting?: (profile: string | null) => boolean
  updateInProgress?: () => boolean
  restoreInProgress?: () => boolean
  /** Whether a Git mutation or worktree removal is changing this workspace; no run starts inside it meanwhile. */
  workspaceBusy?: (workspace: string) => boolean
  /** TAL-2637: reads the commit a turn starts at and, when it settles, its changed files' line counts since. */
  git?: Pick<GitRunner, 'headRevision' | 'turnFileStats'>
  /** TAL-913: a checkpoint diff or restore holds the profile's checkpoint store, which a turn's capture would collide with. */
  checkpointStoreBusy?: (profile: string | null) => boolean
  /** TAL-1305: a tool call started background work (`backgroundWorkIds`); the session's records refresh now. TAL-3132: `spokenIds` when a spoken turn started it. */
  onBackgroundWork?: (sessionId: string, profile: string | null, spokenIds?: string[]) => void
  /** TAL-1395: a turn was admitted; the completion drain polls at its base interval again. */
  onTurnStart?: (sessionId: string) => void
  /** Runs after the run is retired (Python teardown idle hook: deferred process wakeups). */
  onTurnEnd?: (sessionId: string) => void
  /** TAL-3609: sends the session's next queued message; it resolves once that turn is admitted or refused. `retry` false leaves a refused one waiting. */
  drainQueue?: (sessionId: string, retry: boolean) => Promise<void>
  /** TAL-3609: a queued message's turn was admitted, then refused before it ran, so the message is waiting again. */
  queueRefused?: (sessionId: string, requestId: string | undefined, reason: string) => Promise<void>
  /** TAL-576: the profile's authoritative config file (`AgentConfig.path`); `<home>/config.yaml` when absent. */
  configPath?: (profileHome: string) => string
  /** The profile's config.yaml (turn budgets, reasoning effort, personality, delivery context); null when unavailable. */
  profileConfig?: (profile: string | null) => Promise<Config | null>
  /** TAL-901: the personalities the profile's Agent offers (`AgentConfig.agentPersonalities`); throws when it cannot list them. */
  personalities?: (profile: string | null) => Promise<PersonalityRow[]>
  /** TAL-821: a provider's name as the profile's model catalog lists it (`ProviderCatalog.providerLabel`). */
  providerLabel?: (profile: string | null, provider: string) => string
  /** TAL-2022: the server's `language` setting, which approval summaries are written in; English when absent. */
  language?: () => string
  /** `auto_title_refresh_every`: a generated title follows the latest exchange every N exchanges; 0 turns it off. */
  titleRefreshEvery?: () => number
  /** TAL-3130: `auto_title_timing`, when a new chat gets its generated title; `both` when absent. */
  autoTitleTiming?: () => AutoTitleTiming
  env?: Record<string, string | undefined>
  hermesHome?: string
  homeDisplay?: () => string
  /** TAL-3045: applies root `.env` credential edits made outside Web to the sidecar before a turn starts. */
  syncRootDotenv?: () => Promise<void>
}

/**
 * A steer the Agent has not taken yet (TAL-424: owned by the server, shown to every client). `sending_now`: a Send now
 * put it back on the Agent's queue while tools yield. `untaken`: the run ended without taking it, and its follow-up turn
 * is not admitted yet (TAL-3603).
 */
interface SteerRecord { steer_id: string; session_id: string; stream_id: string; text: string; display_text: string; created_at: number; state: 'pending' | 'sending_now'; untaken?: true; talariaActivity?: import('@maudecode/talaria-web-contracts').TalariaActivity }
type SteerFrame = ['steer_consumed' | 'steer_withdrawn', Record<string, unknown>]
/** `workspaceServerOwner` false: a non-owner's instruction, which runs only in a workspace its sender may use. */
interface FollowUpMessage { text: string; steers: { steer_id: string | null; text: string }[]; workspaceServerOwner?: false; activity?: import('@maudecode/talaria-web-contracts').TalariaActivity | undefined }
/**
 * A steer the Agent took, with the row it follows (TAL-3603), decided once when it was consumed: the last call the Agent had
 * finished, else the last row shown. `after_tool_call_id` names that call alone.
 * `redirected`: delivered by Send now as the Agent's own correction row, which becomes this steer's row.
 */
interface ConsumedSteer { steer_id: string; text: string; submitted_at: number; consumed_at: number; after_message_id: string; after_tool_call_id: string | null; redirected?: boolean; joined?: boolean }
export type SteerWithdrawReason = SteerWithdrawRequest['reason']

export interface StartTurnOptions {
  timing?: StartupTiming | undefined
  /** The user's text: the transcript row, title, and `persist_user_message`. */
  msg: string
  /** What the model gets instead of `msg` (TAL-817: a prompt built-in's expansion); the Agent keeps it as the row's `api_content`. */
  prompt?: string
  attachments?: Record<string, unknown>[]
  workspace: string
  workspaceServerOwner?: boolean | undefined
  model: string | null
  modelProvider: string | null
  normalizedModel?: boolean
  source?: string
  talariaActivity?: import('@maudecode/talaria-web-contracts').TalariaActivity | undefined
  goalRelated?: boolean
  /** Durable delegation identities acknowledged by this automatic turn. */
  completionKeys?: string[]
  backgroundUpdate?: BackgroundUpdate
  ephemeral?: boolean
  activityParentSessionId?: string
  /** TAL-801: a spoken turn, which the Agent runs on the profile's `auxiliary.voice_chat` slot. */
  voiceTurn?: boolean
  /** TAL-818: the starting client renders `connect_card`; other turns keep the Agent's plain connect links. */
  connectCard?: boolean
  /** TAL-3095: the chat start's `submission_id`, reported back as `active_submission_id` while this turn runs. */
  submissionId?: string | undefined
  /** TAL-3596: the chat start's `request_id`, admitted once per session and kept on the prompt's row. */
  requestId?: string | undefined
  /** TAL-3596: the steers this turn delivers, so none of them is taken again. */
  steerIds?: string[] | undefined
  /** The starting client can answer the masked skill-secret variant. */
  skillSecret?: boolean
  /** Recheck a queued target immediately before mutating admission state. */
  admissionCheck?: ((session: Session) => void) | undefined
  /** The caller's admission reads, so the read-only check reuses its ownership read; dispatch still rechecks it fresh. */
  gateReads?: SessionGateReads | undefined
  /** TAL-3094: the starting request's disconnect; once admission persists, the turn runs whatever the client does. */
  signal?: AbortSignal | undefined
  /** The settled turn's answer: its last non-error assistant reply, or `` when it produced none. */
  onDone?: (answer: string) => void | Promise<void>
  /** TAL-3132: a tool started (its name) or reported progress (its message); most tools never report progress. */
  onToolActivity?: (text: string) => void
  /** TAL-1841: the outcome write of a turn that did not complete. It runs once, before the frame announcing that end: `apperror` or `cancel`. A rejection is logged and never holds the frame back. */
  onFailing?: () => void | Promise<void>
  /** Runs on every other end, after teardown: an error, a cancel, or a writeback another stream took over. */
  onFailed?: (failure: TurnFailure) => void | Promise<void>
}

/** How a turn that did not complete ended: the `apperror` frame it sent, if any, and whether it was cancelled. */
export interface TurnFailure { apperror: Record<string, unknown> | null; cancelled: boolean }

export type AdmissionResult = StartTurnResponse & { _status?: number; error?: string; active_stream_id?: string | null; held?: boolean }

export interface StartTurnResponse {
  ok?: boolean
  status?: 'settled'
  user_message_id?: string | null
  stream_id?: string
  session_id?: string
  pending_started_at?: number | null
  turn_id?: string
  title?: string
  effective_model?: string
  effective_model_provider?: string
}

/**
 * The Agent's own row of each steer it recorded, at the exact place it delivered it: that row becomes the steer, not a copy.
 * The Agent names no steer, so the rows and the steers of a kind pair in delivery order. The first of the steers it
 * `joined` takes their one row, and a compaction drops the oldest rows, so the newest pair first.
 */
function recordedSteers(turnRows: Message[], steers: ConsumedSteer[]): Map<ConsumedSteer, Message> {
  const pairs = new Map<ConsumedSteer, Message>()
  for (const [recorded, kind] of [[isAgentRedirectRow, steers.filter((c) => c.redirected)], [(m: Message) => agentSteerText(m) !== null, steers.filter((c) => !c.redirected)]] as const) {
    const rows = turnRows.filter(recorded)
    const own = kind.filter((c) => !c.joined)
    const lost = Math.max(0, own.length - rows.length)
    own.slice(lost).forEach((steer, i) => { pairs.set(steer, rows[i]!) })
  }
  return pairs
}

/** The Agent's transcript of a turn, and the index it proved for the turn's prompt. */
interface AgentRows { rows: Message[]; index?: number | undefined }

interface ErrorClassification { label: string; type: string; hint: string }

const COMPRESSION_EXHAUSTED: ErrorClassification = { label: 'Context compression exhausted', type: 'compression_exhausted', hint: 'The conversation context is too large to compress safely. Start a new conversation or retry with a narrower task.' }

type ChatUsage = SidecarResult<'chat.start'>['usage']
type UsageCounters = Pick<Session, 'input_tokens' | 'output_tokens' | 'estimated_cost' | 'cache_read_tokens' | 'cache_write_tokens'> & Partial<Pick<Session, 'plan_gauge' | 'plan_gauge_suppressed'>> & Pick<ChatUsage, 'prompt_cache_warm_until'>

/** The Agent's session counters onto a session's: a zero or missing reading keeps the figure it already has. */
function applyAgentUsage(target: UsageCounters, usage: ChatUsage): void {
  applyPlanGauge(target, usage, true)
  target.prompt_cache_warm_until = usage.prompt_cache_warm_until
  if (usage.prompt_tokens > 0) target.input_tokens = usage.prompt_tokens
  if (usage.completion_tokens > 0) target.output_tokens = usage.completion_tokens
  if (usage.estimated_cost_usd !== null) target.estimated_cost = usage.estimated_cost_usd
  if (usage.cache_read_tokens > 0) target.cache_read_tokens = usage.cache_read_tokens
  if (usage.cache_write_tokens > 0) target.cache_write_tokens = usage.cache_write_tokens
}

/**
 * TAL-1076: what one turn's agent added to its counters between binding and settling, or null when the sidecar reported no
 * baseline or the turn consumed nothing. An unpriced call (`cost_status: unknown`) that left the cost unchanged has no cost.
 */
function turnUsageOf(start: ChatUsage | null | undefined, end: ChatUsage): TurnUsage | null {
  if (!start) return null
  const delta = (key: 'prompt_tokens' | 'completion_tokens' | 'cache_read_tokens' | 'cache_write_tokens'): number => Math.max(0, end[key] - start[key])
  const [input, output, cacheRead, cacheWrite] = [delta('prompt_tokens'), delta('completion_tokens'), delta('cache_read_tokens'), delta('cache_write_tokens')]
  if (!input && !output && !cacheRead && !cacheWrite) return null
  const priced = end.estimated_cost_usd !== null && start.estimated_cost_usd !== null && !(end.cost_status === 'unknown' && end.estimated_cost_usd === start.estimated_cost_usd)
  return {
    input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead, cache_write_tokens: cacheWrite,
    estimated_cost: priced ? Math.max(0, Math.round((end.estimated_cost_usd! - start.estimated_cost_usd!) * 1e10) / 1e10) : null,
    cache_hit_percent: promptCacheHitPercent(cacheRead, input),
  }
}

/** TAL-397: the `metering` frame's counters, the same figures the session persists. */
const meteringUsage = (c: UsageCounters): Record<string, unknown> => ({
  plan_gauge: c.plan_gauge ?? null,
  input_tokens: c.input_tokens || 0, output_tokens: c.output_tokens || 0, estimated_cost: typeof c.estimated_cost === 'number' ? c.estimated_cost : null,
  cache_read_tokens: c.cache_read_tokens || 0, cache_write_tokens: c.cache_write_tokens || 0,
})

/** `compressionExhausted`: the Agent flagged the turn itself, so its wording does not matter. */
export function classifyProviderError(errStr: string, opts: { silentFailure?: boolean | undefined; condition?: string | undefined; compressionExhausted?: boolean | undefined } = {}): ErrorClassification {
  const lower = errStr.toLowerCase()
  if (opts.compressionExhausted) return COMPRESSION_EXHAUSTED
  if (opts.condition === 'provider_name_ambiguous') return { label: 'Request refused', type: 'provider_name_ambiguous', hint: '' }
  // TAL-798: the Agent's local llama.cpp provider has no key to add; its server is off or still starting.
  if (opts.condition === 'local_runtime_unavailable') return { label: 'Local model server unavailable', type: 'local_runtime_unavailable', hint: 'The local model server is off or still starting. Turn it on in Hermes Agent, or pick another model.' }
  // TAL-3211: a CLI provider's own sign-in or install refusal; the Agent's sentence names the step, so no API-key hint.
  if (opts.condition === 'cli_login_required') return { label: 'Sign-in required', type: 'cli_login_required', hint: '' }
  if (opts.condition === 'credential_missing') return { label: 'Authentication failed', type: 'auth_mismatch', hint: 'The selected model may not be supported by your configured provider or your API key is invalid. Run `hermes model` in your terminal to update credentials, then restart the WebUI.' }
  const cancelled = ['cancelled by user', 'canceled by user', 'user cancelled', 'user canceled', 'task cancelled', 'task canceled', 'cancellederror'].some((k) => lower.includes(k))
  if (cancelled) return { label: 'Task cancelled', type: 'cancelled', hint: '' }
  if (['interrupted by user', 'response interrupted', 'operation interrupted', 'operation was interrupted', 'operation aborted', 'request was aborted', 'aborterror'].some((k) => lower.includes(k))) {
    return { label: 'Response interrupted', type: 'interrupted', hint: 'The run stopped before a provider response completed. If you did not cancel it, try again.' }
  }
  const quota = ['insufficient_quota', 'insufficient credits', 'out of credits', 'credits exhausted', 'quota exceeded', 'usage limit', 'plan limit', 'billing', 'more credits', 'can only afford', 'fewer max_tokens', 'credit balance', 'exceeded your current quota', 'usage_limit_exceeded', 'reached the limit of messages', 'used up your usage'].some((k) => lower.includes(k))
  const poolEmpty = lower.includes('credential(s) exhausted') || lower.includes('credentials exhausted') || (lower.includes('credential') && lower.includes('exhausted'))
  const auth = !quota && !poolEmpty && (errStr.includes('401') || lower.includes('authentication') || lower.includes('unauthorized') || lower.includes('invalid api key') || lower.includes('invalid_api_key') || lower.includes('no cookie auth credentials'))
  const notFound = errStr.includes('404') || lower.includes('not found') || lower.includes('does not exist') || lower.includes('model_not_found') || lower.includes('invalid model') || lower.includes('does not match any known model') || lower.includes('unknown model')
  const rateLimit = !quota && (lower.includes('rate limit') || errStr.includes('429'))
  const compressionExhausted = lower.includes('compression_exhausted') || lower.includes('compression exhausted') || (lower.includes('context length exceeded') && lower.includes('cannot compress further'))
  if (poolEmpty) return { label: 'No usable credentials', type: 'credential_pool_empty', hint: 'The credential pool for this provider has no usable keys left (all entries exhausted or unconfigured). Add or refresh a key for this provider in your Hermes config / credential pool, or switch providers via `hermes model`.' }
  if (quota) return { label: 'Out of credits', type: 'quota_exhausted', hint: 'Your provider account is out of credits or usage. Top up, wait for the plan window to reset, or switch providers via `hermes model`.' }
  if (rateLimit) return { label: 'Rate limit reached', type: 'rate_limit', hint: 'Rate limit reached. The fallback model (if configured) was also exhausted. Try again in a moment.' }
  if (auth) return { label: 'Authentication failed', type: 'auth_mismatch', hint: 'The selected model may not be supported by your configured provider or your API key is invalid. Run `hermes model` in your terminal to update credentials, then restart the WebUI.' }
  if (notFound) return { label: 'Model not found', type: 'model_not_found', hint: 'The selected model was not found by the provider. Check the model ID in Settings or run `hermes model` to verify it exists for your provider.' }
  if (compressionExhausted) return COMPRESSION_EXHAUSTED
  if (opts.silentFailure) return { label: 'No response from provider', type: 'no_response', hint: 'The provider returned no content and no error. This often means a usage/rate limit was hit silently. Check provider status, switch providers via `hermes model`, or try again in a moment.' }
  return { label: 'Error', type: 'error', hint: '' }
}

/** Error classifications that are turn outcomes in their own right; every other one ends the turn as `error`. */
const CLASSIFIED_OUTCOMES = new Set(['no_response', 'compression_exhausted', 'interrupted', 'cancelled'])

export function providerErrorPayload(message: string, errType: string, hint = '', redact = true): Record<string, unknown> {
  const safe = redact ? redactString(message).trim() : message
  const payload: Record<string, unknown> = { message: safe || message, type: errType, terminal_state: CLASSIFIED_OUTCOMES.has(errType) ? errType : 'error' }
  if (hint) payload.hint = hint
  if (safe) payload.details = safe.length > 1200 ? `${safe.slice(0, 1197).trimEnd()}…` : safe
  return payload
}

/** Python `build_compression_recovery_payload` + `stamp_compression_exhausted_recovery`. */
export function stampCompressionExhaustedRecovery(s: Session, message: string, details: string): Record<string, unknown> {
  const positive = (v: unknown): number => { const n = Math.trunc(Number(v) || 0); return n > 0 ? n : 0 }
  const payload: Record<string, unknown> = {
    terminal_state: COMPRESSION_RECOVERY_TERMINAL_STATE,
    recommended_action: COMPRESSION_RECOVERY_ACTION_START_FOCUSED,
    source_session_id: s.session_id,
    created_at: Date.now() / 1000,
    title: 'Context compression exhausted',
    summary: 'This run could not safely shrink the conversation enough to continue in place. Start a focused continuation, then describe the next narrow task.',
    action_label: 'Start focused continuation',
    message: message.trim(),
    details: details.trim().slice(0, 1200),
    last_prompt_tokens: positive(s.last_prompt_tokens),
    threshold_tokens: positive(s.threshold_tokens),
    context_length: positive(s.context_length),
  }
  s.recommended_recovery_action = COMPRESSION_RECOVERY_ACTION_START_FOCUSED
  s.compression_recovery = payload
  return payload
}

/** Python `is_generic_continuation_intent`: short, content-free continuation requests (incl. CJK), punctuation-normalised. */
const GENERIC_CONTINUATION_INTENTS = new Set(['continue', 'continue please', 'go on', 'keep going', 'resume', 'proceed', 'carry on', '继续', '继续吧', '接着', '接着做', '继续做', '继续执行'])
export function isGenericContinuationIntent(text: string): boolean {
  // Python `[\W_]+` under re.UNICODE keeps CJK letters; JS `\w` is ASCII-only, so the Unicode classes are spelled out.
  const normalized = text.trim().toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, ' ').trim()
  if (!normalized) return false
  if (GENERIC_CONTINUATION_INTENTS.has(normalized)) return true
  const parts = normalized.split(' ')
  return parts.length > 0 && parts.length <= 2 && parts.every((p) => GENERIC_CONTINUATION_INTENTS.has(p))
}

/**
 * Python `_aux_title_generation_enabled`: `auxiliary.title_generation.enabled` with the Agent's
 * `is_truthy_value(default=True)` semantics. Missing/null enables; a string enables only as 1/true/yes/on.
 */
export function titleGenerationEnabled(cfg: Config): boolean {
  const value = dict(dict(cfg.auxiliary).title_generation).enabled
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return truthy(value)
  // Python `bool()`: empty containers are false; any other number than zero (NaN included) is true.
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  if (typeof value === 'number') return value !== 0
  return Boolean(value)
}

/** Python `_explicit_text_signal`: `agent.image_input_mode: text` or a configured `auxiliary.vision` backend. */
const approvalTellKey = (sessionId: string, approvalId: string): string => `${sessionId}\0${approvalId}`
const isImageAttachment = (att: Record<string, unknown>): boolean => Boolean(str(att.path).trim()) && str(att.mime).trim().startsWith('image/')

export function explicitTextSignal(cfg: Config): boolean {
  const agent = dict(cfg.agent)
  if (str(agent.image_input_mode ?? 'auto').trim().toLowerCase() === 'text') return true
  const vision = dict(dict(cfg.auxiliary).vision)
  const provider = str(vision.provider).trim().toLowerCase()
  return !['', 'auto'].includes(provider) || Boolean(str(vision.model).trim()) || Boolean(str(vision.base_url).trim())
}

export const GATEWAY_APPROVAL_RELAY_UNAVAILABLE = 'Gateway approval could not be relayed because the active run is unavailable. Reopen the session or retry after it reconnects.'

export class TurnRunner {
  readonly writers = new Map<string, RunJournalWriter>()
  private readonly sessionPuts = new Map<string, (event: string, data: Record<string, unknown>) => Promise<void>>()
  /** Per-session chain for sidecar YOLO mutation + local commit, so opposing toggles cannot interleave. */
  private readonly yoloChains = new Map<string, Promise<unknown>>()
  /**
   * TAL-3140: the YOLO flag each sidecar process last confirmed per session. Keyed by its handshake, which every
   * (re)start replaces: the client object outlives restarts, while the Agent's per-session set starts empty in each process.
   */
  private readonly yoloSynced = new WeakMap<object, Map<string, boolean>>()
  private readonly abortControllers = new Map<string, AbortController>()
  /** Runs registered but not yet given a worker, resolved once admission ends either way. */
  private readonly admissions = new Map<string, Promise<void>>()
  private readonly steers = new Map<string, SteerRecord[]>()
  /** TAL-1912: approvals committed to a deny with an instruction, by session and approval: mid-steer, or where its text went. */
  private readonly approvalTells = new Map<string, 'steering' | ApprovalInstructionOutcome>()
  /** TAL-2332: each running turn's live activity groups, so a consumed steer can end the open one. */
  private readonly liveGroups = new Map<string, LiveActivityGroups>()
  private readonly consumedSteers = new Map<string, ConsumedSteer[]>()
  /**
   * TAL-2637: each running turn's workspace and the commit `HEAD` named when it was dispatched (null without one), and
   * once its Agent stops, the count of the files it touched (`record`).
   */
  private readonly turnBases = new Map<string, { workspace: string; base: string | null; counting?: Promise<void>; record?: TurnFilesRecord }>()
  /** Per stream: steer, withdraw and Send now run one at a time, so each sees the queue the Agent holds. */
  private readonly steerChains = new Map<string, Promise<unknown>>()
  /** TAL-3596: each steer's answer by session and steer id, for its repeats; a refusal is not kept. */
  private readonly steerAnswers = new Map<string, Promise<SteerResponse>>()
  /** Streams whose Agent steer queue a withdraw or Send now is rewriting right now, and the pending text seen meanwhile. */
  private readonly steerRewrites = new Map<string, Promise<unknown>>()
  private readonly deferredPendingSteer = new Map<string, string>()
  private readonly lastCompletedTool = new Map<string, string>()
  /** Each running turn's output so far, as its saved rows would hold it: a consumed steer follows its last row (TAL-3603). */
  private readonly outputs = new Map<string, JournalOutputReader>()
  /** TAL-397: each running turn's live counters, once the Agent reported any; an error or cancel persists them too. */
  private readonly liveUsage = new Map<string, UsageCounters>()
  /** TAL-397: each running turn's latest todo list, which an error or cancel keeps on the session. */
  private readonly liveTodos = new Map<string, Record<string, unknown>>()
  /** The current presentation, scoped to its owning stream and released on every terminal path. */
  private readonly runStatuses = new Map<string, RunStatus>()
  /** TAL-1006: each live stream's open compression span, by its start (epoch seconds). */
  private readonly compressionSpans = new Map<string, number>()
  /** Streams whose run completed (`done` emitted) and only await title work; a late cancel is a no-op for these. */
  private readonly settledStreams = new Set<string>()
  /** The last adaptive title refresh per session; a successor turn's refresh runs after it (TAL-589). */
  private readonly titleRefreshes = new Map<string, Promise<void>>()
  /**
   * TAL-364: what a Stop needs to write the turn's model context: its starting context, the prompt the Agent got, and
   * whether a settlement already used a canonical checkpoint (which marks the stop boundary; later work never replaces it).
   * TAL-1162: `startReadPending` while the turn's starting state.db read is still in flight.
   */
  /** TAL-364: a Stop's in-flight `chat.interrupt` reply (null when it failed), so a worker that settles first can use its checkpoint. */
  private readonly interrupts = new Map<string, Promise<{ pending_steer?: string | undefined; checkpoint?: Record<string, unknown>[] | undefined; current_turn_index?: number | undefined; max_iterations_summary_request?: string | undefined } | null>>()
  private readonly stopContexts = new Map<string, { previousContext: Message[]; historyLength: number; prompt: string | Record<string, unknown>[]; checkpointed: boolean; stateDbStartId: number | null; stateDbStartGeneration: string | null; startReadPending: boolean }>()
  /** Each turn's worker, so a stopped background turn can be awaited before the user's turn takes the session. */
  private readonly workers = new Map<string, Promise<void>>()
  /** TAL-899: sessions whose user pressed Stop; no automatic turn starts in them until the user's next turn is admitted. */
  private readonly stopHeld = new Set<string>()
  /** TAL-3286: each idle session's pending password-manager release, armed when its turn settles. */
  private readonly vaultReleases = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly notices = new SessionNotices(() => this.deps.now())
  private readonly goals = new SessionGoals(() => this.deps.now())
  /** TAL-1628: the one drain of this server's local runs, shared by stop, a repeated signal and restart. */
  private drainRun: Promise<DrainResult> | null = null
  private drainEscalated = false
  /** The drain has returned: storage may be closing, so no admission still in flight may launch its worker. */
  private drainFinished = false
  private wakeDrain: (() => void) | null = null
  /** Streams a drain stopped: whether their stopped outcome is saved (`pending` until a save reports). */
  private readonly drainOutcomes = new Map<string, 'pending' | 'saved' | 'failed'>()
  /** Streams stopped by the server's shutdown rather than the user, with what they say: they end `interrupted`, not `cancelled`. */
  private readonly shutdownStops = new Map<string, ShutdownNotice>()
  /** Stopped streams whose terminal frame was sent (by the worker or the Stop), so the other sends none. */
  private readonly stopTerminals = new Set<string>()
  /** TAL-2189: a Stop's in-flight terminal rows; the worker's teardown waits for them before it closes the journal. */
  private readonly stopTerminalWrites = new Map<string, Promise<void>>()
  /** A running worker's one-shot `onFailing`, shared with a Stop that publishes `cancel` from outside the worker. */
  private readonly failureSettlers = new Map<string, () => Promise<void>>()

  constructor(readonly deps: TurnRunnerDeps) {
    // TAL-2022: a summary that settles re-sends the head on the live chat stream; the approval stream gets it from the queue.
    deps.pending.setApprovalExplainer({
      explain: (sid, entry) => this.explainApproval(sid, entry),
      explained: (sid) => { void this.emitToSession(sid, ...this.approvalHeadFrame(sid)).catch(() => undefined) },
    })
  }

  /** TAL-2022: one approval's summary from the Agent's `approval` auxiliary model, else the chat's own model; null without a sidecar. */
  private async explainApproval(sessionId: string, entry: Record<string, unknown>): Promise<string | null> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return null
    const service = this.deps.service()
    const s = await this.deps.store.get(sessionId)
    const [model, provider] = service.turnModel(s)
    // The command can carry connector data, so the prompt keeps the chat's data-use requirements as title generation does.
    const messages = withDataUseRequirements(approvalExplanationMessages(entry, this.deps.language?.() ?? 'en'), [...s.messages, ...s.context_messages, ...await service.stateDbRows(s)])
    try {
      const result = await sidecar.call('aux.complete', {
        profile_home: this.deps.profileHome(s.profile), task: 'approval', messages,
        max_tokens: 160, temperature: 0.2, main_runtime: { model: model ?? '', provider }, main_fallback: true,
      }, { timeoutMs: 60_000 })
      return approvalExplanationText(result.text)
    } catch (error) {
      // TAL-1024: the condition only; the error text can carry the provider's response.
      this.deps.log(`[webui] approval explanation failed for ${sessionId}: ${error instanceof SidecarError ? error.condition : (error as Error).name}`)
      return null
    }
  }

  /** TAL-1628: whether a drain fences new turns. */
  get draining(): boolean { return this.drainRun !== null }

  /**
   * TAL-1628: fence new local and server-initiated turns, let this server's own runs finish within `waitMs`, then save
   * each one still running as interrupted (prompt, partial output, one terminal row and journal frame) within `settleMs`.
   * Gateway-owned observations are not local runs and are left to detach. Every caller shares the first drain.
   */
  drain(opts: DrainOptions): Promise<DrainResult> {
    this.drainRun ??= this.runDrain(opts)
    return this.drainRun
  }

  /** A repeated stop: the drain stops waiting for runs to finish on their own. Before a drain starts, it applies to it. */
  escalateDrain(): void {
    this.drainEscalated = true
    this.wakeDrain?.()
  }

  private async runDrain({ waitMs, settleMs }: DrainOptions): Promise<DrainResult> {
    let timer: NodeJS.Timeout | undefined
    const escalation = new Promise<void>((resolve) => { this.wakeDrain = resolve; if (this.drainEscalated) resolve() })
    const started = new Set(this.workers.keys())
    const idle = async (): Promise<void> => { while (this.workers.size || this.admissions.size) await Promise.race([...this.workers.values(), ...this.admissions.values()]) }
    try {
      await Promise.race([idle(), new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs) }), escalation])
    } finally { clearTimeout(timer) }
    const continuing = this.deps.continueInterruptedChats?.() === true
    const { stops, interrupted, chats } = await this.stopAsInterrupted(() => [...this.workers.keys(), ...this.admissions.keys()], settleMs, continuing ? SHUTDOWN_CONTINUES_NOTICE : SHUTDOWN_NOTICE)
    if (continuing && chats.length) {
      try { await this.deps.recordInterruptedChats?.(chats) } catch (error) { this.deps.log(`[webui] shutdown: could not record interrupted chats for continuation: ${(error as Error).message}`) }
    }
    // An admission still persisting at the deadline never got a worker to stop; it stays unresolved and never launches.
    this.drainFinished = true
    const unresolved = [...[...stops.keys()].filter((streamId) => this.drainOutcomes.get(streamId) !== 'saved'), ...[...this.admissions.keys()].filter((streamId) => !stops.has(streamId))]
    for (const streamId of unresolved) this.deps.log(`[webui] shutdown: run ${streamId} has no saved outcome; its session recovers from the run journal on next open`)
    return { completed: [...started].filter((streamId) => !stops.has(streamId)).length, interrupted, unresolved }
  }

  /**
   * TAL-1629: every live stream and active run, sorted, when each is this server's own local turn; null when any is other
   * work (a Gateway-owned observation, a run of unknown ownership). Only these runs may be interrupted for a Web update.
   */
  interruptibleRuns(): string[] | null {
    const ids = new Set([...this.registry.liveIds, ...this.registry.activeRuns.keys()])
    for (const streamId of ids) if (!this.workers.has(streamId) && !this.admissions.has(streamId)) return null
    return [...ids].sort()
  }

  /**
   * TAL-1629: save `streamIds`, this server's own local runs, as interrupted through the drain's stop path within
   * `settleMs`. The caller keeps new turns fenced meanwhile. Lists each run left without a saved outcome.
   */
  async interrupt(streamIds: readonly string[], settleMs: number): Promise<{ interrupted: number; unresolved: string[] }> {
    const { stops, interrupted } = await this.stopAsInterrupted(() => streamIds, settleMs, UPDATE_NOTICE)
    const unresolved = streamIds.filter((streamId) => stops.has(streamId) ? this.drainOutcomes.get(streamId) !== 'saved' : this.admissions.has(streamId))
    for (const streamId of unresolved) this.deps.log(`[webui] update: run ${streamId} has no saved interrupted outcome`)
    return { interrupted, unresolved }
  }

  /**
   * The one interruption path (TAL-1628, TAL-1629): stop each of `candidates` that has a worker as interrupted, including a
   * launch whose admission settles meanwhile, and wait up to `settleMs` for their outcomes to be saved. `chats` lists each
   * run saved as interrupted with its session (TAL-2270).
   */
  private async stopAsInterrupted(candidates: () => readonly string[], settleMs: number, notice: ShutdownNotice): Promise<{ stops: Map<string, Promise<boolean>>; interrupted: number; chats: InterruptedChat[] }> {
    let timer: NodeJS.Timeout | undefined
    const stops = new Map<string, Promise<boolean>>()
    const sessions = new Map<string, string>()
    const stopRemaining = (): void => {
      for (const streamId of candidates()) {
        if (stops.has(streamId) || !this.workers.has(streamId)) continue
        this.drainOutcomes.set(streamId, 'pending')
        // A user's Stop already under way keeps its cancelled outcome; only the server's own stops are recorded.
        const sessionId = this.registry.cancelled.has(streamId) ? null : this.registry.sessionOf(streamId)
        if (sessionId) sessions.set(streamId, sessionId)
        stops.set(streamId, this.stop(streamId, notice).then((r) => r.cancelled, (error: unknown) => {
          this.deps.log(`[webui] shutdown: interrupting ${streamId} failed: ${(error as Error).message}`)
          return false
        }))
      }
    }
    const settle = async (): Promise<void> => {
      stopRemaining()
      // A launch past the fence (registered, no worker yet) gets its worker when its admission settles; it is stopped too.
      await Promise.all(candidates().map((streamId) => this.admissions.get(streamId) ?? Promise.resolve()))
      stopRemaining()
      await Promise.all(stops.values())
      await Promise.all([...stops.keys()].map((streamId) => this.finished(streamId)))
    }
    try {
      await Promise.race([settle(), new Promise<void>((resolve) => { timer = setTimeout(resolve, settleMs) })])
    } finally { clearTimeout(timer) }
    const outcomes = await Promise.all([...stops].map(async ([streamId, stop]) => [streamId, await Promise.race([stop, Promise.resolve(false)])] as const))
    const chats = outcomes.flatMap(([streamId, stopped]) => {
      const sessionId = sessions.get(streamId)
      return stopped && sessionId && this.drainOutcomes.get(streamId) === 'saved' ? [{ session_id: sessionId, stream_id: streamId }] : []
    })
    return { stops, interrupted: outcomes.filter(([, stopped]) => stopped).length, chats }
  }

  /** TAL-1628: a drained stream's stopped outcome; a skipped settlement only resolves one nothing reported yet. */
  private noteDrainOutcome(streamId: string, outcome: 'saved' | 'failed', definitive = true): void {
    const current = this.drainOutcomes.get(streamId)
    if (current === undefined || (!definitive && current !== 'pending')) return
    this.drainOutcomes.set(streamId, outcome)
  }

  private get registry(): StreamRegistry { return this.deps.registry }

  // ── admission ────────────────────────────────────────────────────────────

  /** TAL-899: whether a Stop holds the session's automatic turns (session `automatic_turns_held`). */
  async automaticTurnsHeld(sessionId: string): Promise<boolean> {
    if (this.stopHeld.has(sessionId)) return true
    try { return (await this.deps.store.get(sessionId, { metadataOnly: true })).automatic_turns_stop_held } catch { return false }
  }

  /** TAL-803: the Agent's active notices for the session (session `notices`). */
  sessionNotices(sessionId: string): SessionNotice[] {
    const redact = this.deps.redactEnabled()
    return this.notices.list(sessionId).map((n) => ({ ...n, text: redactString(n.text, redact) }))
  }

  /** TAL-808: the session's standing goal (session `goal`). */
  sessionGoal(sessionId: string): SessionGoal | null {
    const goal = this.goals.view(sessionId)
    if (!goal) return null
    const redact = this.deps.redactEnabled()
    return { ...goal, text: redactString(goal.text, redact), reason: goal.reason === null ? null : redactString(goal.reason, redact) }
  }

  /**
   * TAL-808: reads the session's goal from the Agent and, when its view changed, sends `session_goal` on `put` (else the
   * session's live stream) and `sessions_changed`, which reloads the session for a client between turns.
   */
  async refreshGoal(s: Pick<Session, 'session_id' | 'profile'>, put: (event: string, data: Record<string, unknown>) => Promise<void> = async (event, data) => { (await this.emitToSession(s.session_id, event, data)) }): Promise<void> {
    if (!(await this.readGoal(s))) return
    await put('session_goal', { session_id: s.session_id, goal: this.sessionGoal(s.session_id) })
    this.deps.events.publish('goal', { profile: s.profile, sessionId: s.session_id })
  }

  /** TAL-808: a session's first detail after a restart reads its goal before answering, so it tells no one else. */
  async loadGoal(sessionId: string): Promise<void> {
    if (this.goals.has(sessionId)) return
    // The detail is about to be refused: nothing of the session is loaded for it.
    if (!(await this.deps.service().sessionIdVisible(sessionId))) return
    let s: Session
    try { s = (await this.deps.store.get(sessionId, { metadataOnly: true })) } catch { return }
    await this.readGoal(s)
  }

  /** The Agent's `goals.get` into the cache, and a re-read when a timed park ends; whether the view changed. A failed read keeps the last one. */
  private async readGoal(s: Pick<Session, 'session_id' | 'profile'>): Promise<boolean> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return false
    let status: SidecarResult<'goals.get'>
    try {
      // Short: a session's first load waits on it.
      status = await sidecar.call('goals.get', { session_id: s.session_id, profile_home: this.deps.profileHome(s.profile) }, { timeoutMs: 3_000 })
    } catch (error) {
      this.deps.log(`[webui] WARNING: goal read failed for ${s.session_id}: ${(error as Error).message}`)
      return false
    }
    const changed = this.goals.set(s.session_id, status)
    this.goals.rereadAfterPark(s.session_id, () => { void this.refreshGoal({ session_id: s.session_id, profile: s.profile }) })
    return changed
  }

  /** Hygiene sweep: a deleted session's hold, notices and goal go with it (TAL-899, TAL-803, TAL-808). */
  async sweep(): Promise<void> {
    const exists = async (sid: string): Promise<boolean> => (await this.deps.store.backend.exists(sid))
    for (const sid of this.stopHeld) if (!(await exists(sid))) this.stopHeld.delete(sid)
    await this.notices.sweep(exists)
    await this.goals.sweep(exists)
  }

  /**
   * Admit automatic turns through the same workspace recovery and model resolution as user turns. After the user's Stop
   * none starts (TAL-899): the answer is a `held` 409, and the caller keeps its work for the user's next turn.
   */
  async startServerTurn(session: Session, opts: Pick<StartTurnOptions, 'msg' | 'source' | 'goalRelated' | 'completionKeys' | 'backgroundUpdate' | 'talariaActivity' | 'voiceTurn' | 'steerIds' | 'workspaceServerOwner'>): Promise<AdmissionResult> {
    if ((await this.automaticTurnsHeld(session.session_id))) return { _status: 409, error: 'automatic turns are held after Stop', held: true }
    try {
      const service = this.deps.service()
      const workspace = (await service.turnWorkspace(session, undefined, opts.workspaceServerOwner))
      const [model, modelProvider, normalizedModel] = service.turnModel(session)
      return (await this.admit(session, { ...opts, workspace, model, modelProvider, normalizedModel }))
    } catch (error) {
      if (error instanceof HttpFailure) return { _status: error.status, error: error.message }
      throw error
    }
  }

  /** A user's turn; admitting it releases the hold a Stop put on automatic turns (TAL-899). */
  async start(session: Session, opts: StartTurnOptions): Promise<AdmissionResult> {
    const response = (await this.admit(session, opts, true))
    if (response._status === undefined) this.stopHeld.delete(session.session_id)
    return response
  }

  /** Python `_start_chat_stream_for_session`: persist pending state, register the channel, launch the worker. */
  private async admit(session: Session, opts: StartTurnOptions, releaseStopHold = false): Promise<AdmissionResult> {
    const timing = opts.timing ?? new StartupTiming(this.deps.log)
    timing.identify(session.session_id)
    timing.begin('admission')
    try {
      const response = await this.admitTimed(session, { ...opts, ...(opts.talariaActivity ? { source: 'talaria' } : {}), timing }, releaseStopHold)
      if (response._status !== undefined) timing.finish('refused')
      else if (!response.stream_id || !this.workers.has(response.stream_id)) timing.finish('noop')
      return response
    } catch (error) { timing.finish(timingOutcome(error)); throw error }
  }

  private async admitTimed(session: Session, opts: StartTurnOptions & { timing: StartupTiming }, releaseStopHold: boolean): Promise<AdmissionResult> {
    const timing = opts.timing
    const closeChecks = timing.begin('admission_checks')
    let s = session
    if (this.draining) return { error: SHUTTING_DOWN_MESSAGE, _status: 503 }
    const readOnly = (await this.deps.service().readOnlyReason(s, undefined, opts.gateReads?.sid === s.session_id ? opts.gateReads : undefined))
    if (readOnly) return { error: readOnly, _status: 403 }
    if (this.deps.updateInProgress?.()) return { error: UPDATING_MESSAGE, _status: 503 }
    if (this.deps.restoreInProgress?.()) return { error: 'Agent-home restore is in progress.', _status: 503 }
    if (this.deps.profileDeleting?.(s.profile ?? null)) return { error: `Profile '${str(s.profile)}' is being deleted.`, _status: 409 }
    if (this.deps.workspaceBusy?.(opts.workspace)) return { error: WORKSPACE_BUSY_MESSAGE, _status: 409 }
    if (this.deps.checkpointStoreBusy?.(s.profile ?? null)) return { error: CHECKPOINT_STORE_BUSY_MESSAGE, _status: 409 }
    const locked = s.active_stream_id
    if (locked && !this.registry.liveIds.has(locked) && !this.registry.activeRuns.has(locked)) s = await this.deps.service().clearStaleStreamState(s)
    // TAL-3596: a start of the same request admitted since this one was checked. Without one, nothing awaits from here to
    // this admission's own record.
    while (opts.requestId && admittedStart(s, opts.requestId)) {
      const repeat = await this.repeatedStart(s, opts.requestId)
      if (repeat) { timing.finish('noop'); return repeat }
    }
    const blocking = s.active_stream_id ?? this.registry.activeRunStreamForSession(s.session_id)
    if (blocking) return { error: 'session already has an active stream', active_stream_id: blocking, _status: 409 }
    const accepted = isDict(s.extra.completion_acceptances) ? s.extra.completion_acceptances : {}
    if (opts.completionKeys?.length && opts.completionKeys.every((key) => typeof accepted[key] === 'string' && accepted[key])) {
      timing.identify(s.session_id, str(accepted[opts.completionKeys[0]!]))
      timing.finish('noop')
      return { stream_id: str(accepted[opts.completionKeys[0]!]), session_id: s.session_id }
    }
    opts.admissionCheck?.(s)
    // TAL-1628: the fence again, synchronously before this admission mutates state and registers in `admissions`: a drain
    // that started meanwhile refuses it, and one that starts later sees it there.
    if (this.draining) return { error: SHUTTING_DOWN_MESSAGE, _status: 503 }
    // TAL-1629: so does an update that started meanwhile, so the runs a confirmed update interrupts are exactly those it saw.
    if (this.deps.updateInProgress?.()) return { error: UPDATING_MESSAGE, _status: 503 }
    if (this.deps.restoreInProgress?.()) return { error: 'Agent-home restore is in progress.', _status: 503 }
    refuseClosedClient(opts.signal)
    closeChecks()
    const streamId = randomUUID().replace(/-/g, '')
    timing.identify(s.session_id, streamId)
    const wasHiddenEmpty = !s.messages.length && !s.context_messages.length && !s.hasPendingPrompt
    const attachments = opts.attachments ?? []
    // A background wakeup (TAL-460) or update continuation (TAL-1990) stays one in a forked session too.
    const source = !opts.talariaActivity && !isAutomaticSource(opts.source) && str(s.source_tag).toLowerCase() === 'fork' ? 'fork' : (opts.source ?? 'webui')
    // TAL-1005: the context figures the last turn reported hold for a turn on the same model only, and are judged before
    // admission clears the post-compression estimate. A `/btw` clone is thrown away after one answer, so it is never due.
    const sameRuntime = str(s.model) === str(opts.model) && str(s.model_provider) === str(opts.modelProvider)
    const compactionDue = !opts.ephemeral && sameRuntime && this.deps.service().compactionDue(s)
    if (!sameRuntime) forgetModelFigures(s)
    const notificationOwner = this.deps.notificationOwner()
    if (notificationOwner) s.extra.notification_owner = notificationOwner
    s.workspace = opts.workspace
    s.model = opts.model
    s.model_provider = opts.modelProvider
    s.active_stream_id = streamId
    s.post_compression_context_tokens_estimate = null
    s.pending_user_message = opts.msg
    s.pending_attachments = attachments
    s.pending_started_at = this.deps.now()
    s.pending_user_source = source
    // TAL-927: reasoning one provider issued can fail on another (hermes-agent#122831), so a provider switch moves the
    // boundary its carriers replay from.
    if (s.reasoning_replay_provider !== str(opts.modelProvider)) {
      s.reasoning_replay_provider = str(opts.modelProvider)
      s.reasoning_replay_from = s.pending_started_at
    }
    if (['', 'Untitled', 'New Chat'].includes(str(s.title).trim())) {
      const provisional = titleFrom([{ role: 'user', content: opts.msg }], s.title || 'Untitled')
      if (provisional && !['', 'Untitled', 'New Chat'].includes(provisional.trim())) s.title = provisional
    }
    if (this.deps.saveMode() === 'eager') this.checkpointUserMessage(s, opts.msg, attachments, s.pending_started_at, source, streamId, opts.requestId)
    const previousStopHold = s.automatic_turns_stop_held
    if (releaseStopHold) s.automatic_turns_stop_held = false
    const previousAcceptances = s.extra.completion_acceptances
    if (opts.completionKeys?.length) s.extra.completion_acceptances = { ...accepted, ...Object.fromEntries(opts.completionKeys.map((key) => [key, streamId])) }
    const previousUpdates = s.extra.background_updates
    const previousActivities = s.extra.talaria_activities
    if (opts.backgroundUpdate) recordBackgroundUpdate(s, streamId, opts.backgroundUpdate)
    if (opts.talariaActivity) recordTalariaActivity(s, `turn:${streamId}`, opts.talariaActivity)
    const previousSubmission = s.extra[ADMISSION_SUBMISSION_KEY]
    recordAdmissionSubmission(s, opts.submissionId ? { stream_id: streamId, submission_id: opts.submissionId, ...(opts.requestId ? { request_id: opts.requestId } : {}) } : undefined)
    recordAdmittedIds(s, [...(opts.requestId ? [opts.requestId] : []), ...(opts.steerIds ?? [])], streamId)
    const admission = { stream_id: streamId, session_id: s.session_id, started_at: this.deps.now(), phase: 'starting', workspace: opts.workspace, workspaceServerOwner: opts.workspaceServerOwner, model: opts.model, provider: opts.modelProvider, ephemeral: Boolean(opts.ephemeral), ...(opts.activityParentSessionId ? { activity_parent_session_id: opts.activityParentSessionId } : {}), origin: turnOrigin(source), voiceTurn: opts.voiceTurn === true, admitting: true }
    this.registry.registerActiveRun(admission)
    // A run is visible from here, before its worker exists: `finished()` waits for its admission first (TAL-1165).
    let admitted: () => void = () => undefined
    this.admissions.set(streamId, new Promise<void>((resolve) => { admitted = resolve }))
    try {
      try { await timing.measure('admission_persistence', () => this.deps.store.save(s)) } catch (error) {
        this.registry.activeRuns.delete(streamId)
        withdrawTurn(s, streamId)
        s.extra.background_updates = previousUpdates
        s.extra.talaria_activities = previousActivities
        s.extra.completion_acceptances = previousAcceptances
        recordAdmissionSubmission(s, previousSubmission)
        s.automatic_turns_stop_held = previousStopHold
        throw error
      }
      this.registry.writebackOwners.set(s.session_id, streamId)
      // A new chat appears in the list; every turn tells open clients a run started (TAL-434).
      this.deps.events.publish(wasHiddenEmpty ? 'session_new' : 'turn_started', { profile: s.profile, sessionId: s.session_id })
      try { this.deps.onTurnStart?.(s.session_id) } catch { /* best effort */ }
      this.cancelVaultRelease(s.session_id)
      // TAL-3140: best effort, so the reply that carries the turn id does not wait for it.
      void timing.measure('workspace_persistence', () => this.deps.workspaces.setLastWorkspace(opts.workspace, s.profile)).catch(() => undefined)
      // TAL-1628: a drain that already returned reported this run unresolved; its saved pending prompt recovers on next open.
      if (this.drainFinished) {
        this.registry.activeRuns.delete(streamId)
        this.registry.clearWritebackOwnerIfOwned(s.session_id, streamId)
        return { error: SHUTTING_DOWN_MESSAGE, _status: 503 }
      }
      this.deps.pending.clearWithdrawal(s.session_id)
      const channel = this.registry.create(streamId, s.session_id)
      admission.admitting = false
      const talkProfile = s.profile ?? 'default'
      const userMessage = admission.origin === 'user' ? opts.msg : undefined
      if (admission.voiceTurn) this.deps.talkCheckins.start(s.session_id, talkProfile, streamId, null, userMessage)
      else this.deps.talkCheckins.reset(s.session_id, talkProfile, userMessage)
      if (admission.voiceTurn && admission.origin === 'background') {
        this.deps.channels.emit(s.session_id, 'server_turn_started', { session_id: s.session_id, stream_id: streamId, turn_id: streamId, pending_started_at: s.pending_started_at, source, voice_turn: true }, s.profile ?? 'default')
      }
      if (opts.goalRelated) this.registry.goalRelated.add(streamId)
      timing.end('admission')
      // TAL-1649: the clear generation this run's skill loads count under; a clear during the run fences them out.
      const skillFence = skillGeneration(s)
      const worker = this.run(s, streamId, channel, opts, compactionDue, skillFence).catch((error: unknown) => {
        timing.finish(timingOutcome(error))
        this.deps.log(`[webui] ERROR turn ${streamId} crashed\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
      }).finally(() => {
        if (admission.voiceTurn) this.deps.talkCheckins.stop(s.session_id, talkProfile, streamId, true)
        timing.finish(this.registry.cancelled.has(streamId) ? 'cancelled' : undefined)
        this.workers.delete(streamId)
        this.armVaultRelease(s.session_id)
      })
      this.workers.set(streamId, worker)
    } finally {
      this.admissions.delete(streamId)
      admitted()
    }
    const response = this.startResponse(s, streamId)
    if (opts.normalizedModel && opts.model) response.effective_model = opts.model
    if (opts.modelProvider) response.effective_model_provider = opts.modelProvider
    return response
  }

  private startResponse(s: Session, streamId: string): StartTurnResponse {
    return { stream_id: streamId, session_id: s.session_id, pending_started_at: s.pending_started_at, turn_id: streamId, title: redactString(s.title, this.deps.redactEnabled()) }
  }

  /** TAL-3596: the answer for a start whose `requestId` this session already admitted; null when it has not, or that admission failed. */
  async repeatedStart(s: Session, requestId: string): Promise<StartTurnResponse | null> {
    const seen = admittedStart(s, requestId)
    if (seen && 'stream_id' in seen) await this.admitted(seen.stream_id)
    const start = admittedStart(s, requestId)
    if (!start) return null
    return 'stream_id' in start ? this.startResponse(s, start.stream_id) : { ok: true, status: 'settled', session_id: s.session_id, user_message_id: start.message_id }
  }

  private cancelVaultRelease(sessionId: string): void {
    clearTimeout(this.vaultReleases.get(sessionId))
    this.vaultReleases.delete(sessionId)
  }

  /**
   * TAL-3286: the password managers a session unlocked lock again once it sat `VAULT_RELEASE_MS` after its last turn,
   * the idle lock Agents before v1.0.8 kept themselves. A new turn restarts the wait; delete and clear release at once.
   * A refused release is retried until it lands or a turn starts, whose settlement arms its own.
   */
  private armVaultRelease(sessionId: string, delayMs = VAULT_RELEASE_MS): void {
    this.cancelVaultRelease(sessionId)
    const timer = setTimeout(() => {
      this.vaultReleases.delete(sessionId)
      this.deps.sidecar()?.call('chat.release_vault', { session_id: sessionId }).catch((error: unknown) => {
        this.deps.log(`[webui] password-manager release for ${sessionId} failed: ${String(error)}`)
        if (!this.vaultReleases.has(sessionId) && !this.registry.activeRunStreamForSession(sessionId)) this.armVaultRelease(sessionId, VAULT_RELEASE_RETRY_MS)
      })
    }, delayMs)
    timer.unref()
    this.vaultReleases.set(sessionId, timer)
  }

  /** Resolves once the stream's worker has ended (settled, failed, or torn down), or its admission failed; it never rejects. */
  async finished(streamId: string): Promise<void> {
    await this.admitted(streamId)
    await this.workers.get(streamId)
  }

  /** Resolves once the stream's admission has ended either way (at once when none is in flight); it never rejects. */
  async admitted(streamId: string): Promise<void> {
    await this.admissions.get(streamId)
  }

  /**
   * TAL-1165: how a wait on `streamId`'s run ended: the run's worker finished (`ended`), `timeoutMs` passed, or the
   * waiting turn `callerStreamId` was stopped or ended first (`cancelled`). It listens to the workers and the Stop
   * signal; nothing polls.
   */
  async waitForRun(streamId: string, timeoutMs: number, callerStreamId: string | null): Promise<'ended' | 'timeout' | 'cancelled'> {
    const done = new AbortController()
    const stop = callerStreamId ? this.abortControllers.get(callerStreamId)?.signal : undefined
    try {
      return await Promise.race([
        this.finished(streamId).then((): 'ended' => 'ended'),
        new Promise<'timeout'>((resolve) => { const timer = setTimeout(() => { resolve('timeout') }, timeoutMs); done.signal.addEventListener('abort', () => { clearTimeout(timer) }, { once: true }) }),
        ...(callerStreamId ? [this.finished(callerStreamId).then((): 'cancelled' => 'cancelled')] : []),
        ...(stop ? [new Promise<'cancelled'>((resolve) => { if (stop.aborted) resolve('cancelled'); else stop.addEventListener('abort', () => { resolve('cancelled') }, { once: true, signal: done.signal }) })] : []),
      ])
    } finally {
      done.abort()
    }
  }

  /** Python `_checkpoint_user_message_for_eager_session_save`. */
  private checkpointUserMessage(s: Session, msg: string, attachments: Record<string, unknown>[], startedAt: number | null, source: string, turnId: string, requestId?: string): void {
    s.messages.push(pendingUserRow(msg, attachments, startedAt, source, turnId, requestId))
  }

  // ── worker ───────────────────────────────────────────────────────────────

  private async run(session: Session, streamId: string, channel: StreamChannel, opts: StartTurnOptions, compactionDue: boolean, skillFence: number): Promise<void> {
    const { deps } = this
    const sessionId = session.session_id
    const talkProfile = session.profile ?? 'default'
    const timing = opts.timing
    const closePreparation = timing?.begin('worker_preparation')
    let writer: RunJournalWriter | null = null
    try {
      writer = (await deps.journal.writer(sessionId, streamId))
      this.writers.set(streamId, writer)
    } catch (error) {
      deps.log(`[webui] WARNING: run journal degraded for stream ${streamId}: ${(error as Error).message}`)
    }
    const failure: TurnFailure = { apperror: null, cancelled: false }
    /** TAL-424: the failed run's untaken steers go on as one follow-up turn, started just before its `apperror` (TAL-3603). */
    let failedFollowUp: string | null = null
    let succeeded = false
    let failing: Promise<void> | null = null
    const settleFailure = (): Promise<void> => succeeded ? Promise.resolve() : failing ??= (async () => { await opts.onFailing?.() })().catch((error: unknown) => {
      deps.log(`[webui] ERROR settling failed turn ${streamId}: ${error instanceof Error ? error.message : String(error)}`)
    })
    this.failureSettlers.set(streamId, settleFailure)
    let waitDetail: RateLimitWait | null = null
    let providerPhase: ProviderPhase | null = null
    // TAL-2337: the session's workspace, once loaded, so the status names a running call's path as its row does.
    let workspace: string | null = null
    let statusEnded = false
    // TAL-2313: the outcome frame this worker published, and whether its `stream_end` followed. Each is sent once.
    let outcome: string | null = null
    let streamEnded = false
    // TAL-1006: the open compression span closes on the Agent's end of it, else on the next content frame.
    const closeCompression = async (createdAt?: number): Promise<void> => {
      if (!this.compressionSpans.has(streamId)) return
      await put('compressed', { session_id: sessionId, message: 'Compression finished' }, createdAt === undefined ? {} : { createdAt })
    }
    // TAL-2903: streamed prose leaves without audio tags; the speech stream reads the spoken text beside it.
    const audioTags = new AudioTagStream()
    // TAL-3140: frames reach the channel in the order their rows were journaled. A token is ready once its row has its
    // id; any other frame once its row and every earlier token row are written, so a terminal frame never goes out
    // before the journal holds the turn.
    interface Outgoing { item: StreamItem; ready: boolean; sent: () => void }
    const outbox: Outgoing[] = []
    const output = journalOutput(streamId)
    this.outputs.set(streamId, output)
    let tokenWrites: Promise<void> = Promise.resolve()
    let journalError: unknown = null
    const send = (outgoing?: Outgoing): void => {
      if (outgoing) outbox.push(outgoing)
      for (let next = outbox[0]; next?.ready; next = outbox[0]) {
        outbox.shift()
        channel.put(next.item)
        next.sent()
      }
    }
    const put = async (event: string, data: Record<string, unknown>, meta: JournalEventMeta = {}): Promise<void> => {
      for (const [name, frame] of audioTags.frames(event, data)) await publishFrame(name, frame, meta)
    }
    const publishFrame = async (event: string, data: Record<string, unknown>, meta: JournalEventMeta = {}): Promise<void> => {
      if (data.talaria_activity) data = redactNestedMessageContainers(data, deps.redactEnabled()) as Record<string, unknown>
      if (this.registry.cancelled.has(streamId) && !['cancel', 'apperror', 'steer_consumed', 'steer_withdrawn', 'run_status'].includes(event)) return
      // TAL-2313: a published outcome is final. A later failure (housekeeping after `done`) is a diagnostic, never a second
      // terminal that would replace the journal's outcome, Relay's phase or the turn's settlement.
      if (OUTCOME_EVENTS.has(event) && outcome !== null) {
        deps.log(`[webui] WARNING: ${event} after ${outcome} not published for stream ${streamId}: ${str(data.message)}`)
        return
      }
      if (event === 'stream_end' && streamEnded) return
      const terminal = ['done', 'cancel', 'apperror', 'error', 'stream_end'].includes(event)
      if (opts.voiceTurn) {
        const reply = (event === 'token' || event === 'interim_assistant') && !data.already_streamed && !data.reasoning_echo && str(data.speech_text ?? data.text).trim()
        if (terminal || reply) deps.talkCheckins.stop(sessionId, talkProfile, streamId, terminal)
        if (terminal) deps.talkCheckins.reset(sessionId, talkProfile)
      }
      if (terminal) {
        statusEnded = true
        for (const call of this.registry.liveToolCalls.get(streamId) ?? []) delete call.progress
      }
      if (CONTENT_EVENTS.has(event) || terminal) providerPhase = null
      if (event === 'rate_limit_wait') waitDetail = data.wait as RateLimitWait | null
      // Both pre-turn compaction and Agent callbacks publish through this boundary.
      if (event === 'compressing' && !statusEnded) {
        const startedAt = this.compressionSpans.get(streamId) ?? meta.createdAt ?? deps.now()
        this.compressionSpans.set(streamId, startedAt)
        data = { ...data, started_at: startedAt }
      } else if (event === 'compressed') this.compressionSpans.delete(streamId)
      if (CONTENT_EVENTS.has(event)) {
        if (waitDetail) {
          await put('rate_limit_wait', { session_id: sessionId, wait: null }, meta.createdAt === undefined ? {} : { createdAt: meta.createdAt })
        }
        await closeCompression(meta.createdAt)
      }
      const status: RunStatus | null = event === 'run_status' ? data.status as RunStatus | null : statusEnded ? null : this.compressionSpans.has(streamId) ? { phase: 'compressing' }
        : waitDetail ? { phase: 'rate_limit_wait', wait: waitDetail } : providerPhase ?? this.workingStatus(sessionId, streamId, workspace)
      if (JSON.stringify(this.runStatuses.get(streamId) ?? null) !== JSON.stringify(status)) {
        if (status) this.runStatuses.set(streamId, status)
        else this.runStatuses.delete(streamId)
        await put('run_status', { session_id: sessionId, status }, meta)
      }
      // The sidecar phase is private; only the selected status crosses the client boundary.
      if (event === 'provider_phase') return
      if (event === 'apperror') failure.apperror = data
      else if (event === 'cancel') failure.cancelled = true
      if (failedFollowUp === null) for (const steerEvent of this.takeSteerEventsBefore(streamId, event)) (await put(steerEvent[0], steerEvent[1]))
      if (this.registry.cancelled.has(streamId) && !['cancel', 'apperror', 'steer_consumed', 'steer_withdrawn', 'run_status'].includes(event)) return
      if (event === 'apperror' || event === 'cancel') await settleFailure()
      if (OUTCOME_EVENTS.has(event)) outcome = event
      else if (event === 'stream_end') streamEnded = true
      // `cancel()` already wrote the terminal row and closed the stream: the worker's unwind adds no second one. A stopped
      // run's terminal frame is sent once, by whichever of the worker and the Stop gets there first.
      const stopTerminal = event === 'cancel' || (event === 'apperror' && this.registry.cancelled.has(streamId))
      if (stopTerminal && (!this.registry.streams.has(streamId) || this.stopTerminals.has(streamId))) {
        timing?.frame(event, data)
        try { deps.onTerminal?.(streamId, event === 'cancel' ? 'cancelled' : 'failed') } catch { /* best effort */ }
        return
      }
      if (stopTerminal) this.stopTerminals.add(streamId)
      if (event === 'done' || event === 'cancel' || event === 'apperror' || event === 'error') {
        // Relay's phase follows the turn outcome, so a background Live Activity ends as the app would end it. It reads
        // the run from admission, so it comes first.
        const state = str(data.terminal_state)
        const phase = state === 'completed' || state === 'tool_limit_reached' ? 'completed' : event === 'cancel' || state === 'cancelled' ? 'cancelled' : 'failed'
        try { deps.onTerminal?.(streamId, phase) } catch { /* best effort */ }
        // TAL-1840: the worker's outcome is persisted, so admission is released before its terminal frame is journaled:
        // a client that starts the next turn on this frame (live, or replayed while its fsync settles) is admitted, and a
        // Stop after it is no cancellation. The channel and journal stay open for the title and steer frames.
        this.registry.activeRuns.delete(streamId)
        this.settledStreams.add(streamId)
        // Its result is reported here, because clients stop reading at the frame.
        if (event === 'apperror' && !this.registry.cancelled.has(streamId)) for (const frame of await this.startSteerFollowUp(sessionId, streamId, failedFollowUp ?? '')) await put(...frame)
      }
      output.add({ event, payload: data, created_at: meta.createdAt ?? deps.now(), terminal })
      const item: StreamItem = [event, data, null, meta.redacted]
      const journalFailed = (error: unknown): null => {
        this.registry.degradedJournals.add(streamId)
        // One failed commit fails every frame it held: it is reported once.
        if (error !== journalError) deps.log(`[webui] WARNING: run journal append failed for ${streamId}/${event}: ${(error as Error).message}`)
        journalError = error
        return null
      }
      if (writer && event === 'token') {
        // TAL-3140: a token goes live with the id its row takes, without waiting for the write.
        try {
          const staged = writer.stageSseEvent(event, data, meta)
          item[2] = staged.event.event_id
          tokenWrites = Promise.all([tokenWrites, staged.written.then(() => undefined, journalFailed)]).then(() => undefined)
        } catch (error) { journalFailed(error) }
        send({ item, ready: true, sent: () => undefined })
      } else if (writer && event !== 'tool_progress') {
        // Any other frame, terminal ones included, waits for its row and every token row before it.
        let sent: () => void = () => undefined
        const published = new Promise<void>((resolve) => { sent = resolve })
        const outgoing: Outgoing = { item, ready: false, sent }
        send(outgoing)
        let row: Promise<string | null>
        try { row = writer.appendSseEvent(event, data, meta).then((r) => r.event_id, journalFailed) } catch (error) { row = Promise.resolve(journalFailed(error)) }
        item[2] = (await Promise.all([tokenWrites, row]))[1]
        outgoing.ready = true
        send()
        await published
      } else send({ item, ready: true, sent: () => undefined })
      timing?.frame(event, data)
    }
    this.sessionPuts.set(sessionId, put)
    const logAfterOutcome = (error: unknown): void => {
      deps.log(`[webui] ERROR after turn ${streamId} ended with ${String(outcome)}\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    }
    const activeRun = this.registry.activeRuns.get(streamId)
    let s: Session
    try {
      s = (await deps.store.get(sessionId))
      workspace = s.workspace ?? null
    } catch {
      await put('apperror', { type: 'error', terminal_state: 'error', message: 'Session not found', session_id: sessionId })
      await this.teardown(sessionId, streamId)
      return
    }
    const notificationScope = { owner: str(s.extra.notification_owner) || 'local-owner', profile: s.profile ?? 'default' }
    const msgText = opts.msg
    // TAL-3130: the on-send title runs beside the turn from here, never ahead of it; the post-reply title work and
    // `stream_end` wait for it. Its frames stop once the turn ends any other way than `done`.
    const titleTiming = deps.autoTitleTiming?.() ?? 'both'
    const onSendTitle = titleTiming === 'on_send' || titleTiming === 'both'
      ? this.onSendTitle(s, streamId, opts, titleTiming === 'on_send', put, () => !streamEnded && (outcome === null || outcome === 'done')).catch((error: unknown) => {
        deps.log(`[webui] on-send title failed for ${sessionId}: ${(error as Error).message}`)
        return null
      })
      : Promise.resolve(null)
    const history = async (): Promise<{ previousMessages: Message[]; previousContext: Message[]; apiHistory: Message[] }> => {
      // TAL-493: one state.db read builds the history and marks where this turn's own rows begin.
      const reading = deps.service().beginStateDbTurn(s)
      // TAL-1162: the read runs on the state.db worker. Until it lands, a Stop settles from the local history with no
      // starting id, as a turn whose starting read failed does.
      const local = this.turnHistory(s, streamId, [])
      this.stopContexts.set(streamId, { previousContext: local.previousContext, historyLength: local.apiHistory.length, prompt: msgText, checkpointed: false, stateDbStartId: null, stateDbStartGeneration: null, startReadPending: true })
      const startRead = await reading
      const previousMessages = structuredClone(s.messages)
      const { previousContext, apiHistory } = this.turnHistory(s, streamId, startRead.rows)
      // A Stop that landed during the read already took the local entry.
      if (!this.registry.cancelled.has(streamId)) this.stopContexts.set(streamId, { previousContext, historyLength: apiHistory.length, prompt: msgText, checkpointed: false, stateDbStartId: startRead.ok ? stateDbSeenId(startRead.rows) ?? 0 : null, stateDbStartGeneration: startRead.generation, startReadPending: false })
      return { previousMessages, previousContext, apiHistory }
    }
    // TAL-3140: setup reads that depend on neither the history nor compaction start beside them; each is awaited where
    // its value is needed, so a failure still fails the turn there. The persistent-state snapshot waits for compaction,
    // which can flush memory files.
    const handled = <T>(started: PromiseLike<T>): Promise<T> => { const promise = Promise.resolve(started); promise.catch(() => undefined); return promise }
    const configRead = handled(Promise.resolve().then(() => deps.profileConfig?.(s.profile ?? null)))
    const personalitiesRead = str(s.personality) && deps.personalities ? handled(deps.personalities(s.profile ?? null)) : null
    const sessionOpen = handled(deps.service().waitForSessionOpen(sessionId))
    // Before the first await: a Stop can land at any point after admission.
    const controller = new AbortController()
    if (opts.voiceTurn) controller.signal.addEventListener('abort', () => { deps.talkCheckins.stop(sessionId, talkProfile, streamId, true) }, { once: true })
    this.abortControllers.set(streamId, controller)
    let { previousMessages, previousContext, apiHistory } = await history()
    // TAL-1005: an over-threshold session compacts in its joinable compression job before the turn reads its history, so
    // a Stop ends only this wait and a resend joins the same job. The turn then reads the compacted session afresh.
    const compacted = await deps.service().ensureCompacted(sessionId, { turn: streamId, signal: controller.signal, due: compactionDue, onWait: async () => { (await put('compressing', { session_id: sessionId, message: 'Compressing context' })) } })
    if (compacted) {
      try { s = (await deps.store.get(sessionId)) } catch { /* the cancel or error path below reports a deleted session */ }
      ;({ previousMessages, previousContext, apiHistory } = await history())
      await put('compressed', this.compressedFrame(s))
    }
    const cutMark = historyCutMark(s)
    const startedWith = new Set(previousMessages.map((m) => str(m.message_id)).filter(Boolean))
    const persistentHome = deps.profileHome(s.profile)
    const persistentRead = handled(persistentStateSnapshot(persistentHome))
    // TAL-2637: the commit the turn's file changes count from, read before the Agent can commit anything. A workspace on
    // another host has none here: its files ship with no counts, like a workspace outside Git.
    const baseRead = opts.ephemeral || !this.deps.git ? null : this.agentWorkspace(s, opts.workspace).workspace_local ? handled(this.deps.git.headRevision(opts.workspace)) : Promise.resolve(null)
    const activeTurnToken = buildActiveTurnToken(streamId, s.pending_started_at)
    const sidecar = deps.sidecar()
    const live = this.registry.liveText.get(streamId) ?? { text: '', reasoning: '' }
    // Set by each reasoning delta: only then can a stable title snapshot differ from the last one.
    let reasoningChanged = false
    // TAL-1175: the open reasoning segment's ordinal; prose, interim text or a tool closes it, as a new assistant row
    // starts on the settled side, so the next delta opens the next segment.
    let reasoningSegment = -1
    let reasoningOpen = false
    const liveToolCalls = this.registry.liveToolCalls.get(streamId) ?? []
    // TAL-3598: the calls started before the last compaction the Agent finished; an aborted one sends no end.
    let compactedCalls = 0
    // TAL-2332: the turn's activity groups, numbered as its settled scene numbers them.
    const groups = new LiveActivityGroups()
    this.liveGroups.set(streamId, groups)
    // TAL-1649: completions already counted as skill loads; a redelivered completion never counts twice.
    const countedSkillLoads = new Set<string>()
    // Each call's public `id`: the Agent's call id, else one minted here that its completion inherits through the pairing.
    const toolIds = new WeakMap<Record<string, unknown>, string>()
    let mintedToolIds = 0
    const mintToolId = (): string => `tool-${streamId}-${String(++mintedToolIds)}`
    // TAL-3616: after a compaction the Agent can hand out the id of a call it dropped. Every call keeps an id of its own
    // here, so the later one gets a minted id, by the Agent's: from its start on, that id's frames mean this call.
    const reusedIds = new Map<string, string>()
    const withOwnCallId = (event: string, data: Record<string, unknown>): Record<string, unknown> => {
      const tid = str(data.tid)
      if (event === 'tool' && tid && liveToolCalls.some((call) => call.tid === tid)) reusedIds.set(tid, mintToolId())
      const own = reusedIds.get(tid || str(data.tool_call_id))
      return own ? { ...data, [tid ? 'tid' : 'tool_call_id']: own } : data
    }
    // The Agent's settled rows name only the latest call with an id, so there the two trade ids.
    const settledCallId = (id: unknown): string => reusedIds.get(str(id)) ?? [...reusedIds].find(([, own]) => own === id)?.[0] ?? str(id)
    // When the server received each call's start frame: its completion's `duration` is measured from it.
    const toolStartedAt = new WeakMap<Record<string, unknown>, number>()
    let finalStreamedText = ''
    let tokenSent = false
    let firstTokenAt: number | null = null
    // TAL-397: the live meter. Counters start from the session's and follow the Agent's; the rate counts text deltas.
    const liveUsage: UsageCounters = { plan_gauge: null, input_tokens: s.input_tokens, output_tokens: s.output_tokens, estimated_cost: s.estimated_cost, cache_read_tokens: s.cache_read_tokens, cache_write_tokens: s.cache_write_tokens }
    const meter = { deltas: 0, first: 0, last: 0, sentAt: null as number | null }
    const putMetering = async (force: boolean, now = deps.now()): Promise<void> => {
      if (!force && meter.sentAt !== null && now - meter.sentAt < METERING_INTERVAL_S) return
      meter.sentAt = now
      const tps = meter.deltas && meter.last > meter.first ? Math.round((meter.deltas / (meter.last - meter.first)) * 10) / 10 : null
      await put('metering', { session_id: sessionId, usage: { ...meteringUsage(liveUsage), prompt_cache: projectPromptCache(liveUsage.prompt_cache_warm_until, now) }, tps, tps_available: tps !== null, estimated: false })
    }
    const meterDelta = async (now = deps.now()): Promise<void> => {
      if (!meter.deltas) meter.first = now
      meter.last = now
      meter.deltas += 1
      await putMetering(false, now)
    }
    // TAL-460: a background turn's text is held back while it could still be a silence marker, so one never flashes by.
    // ponytail: checks the turn's whole text, so a marker after earlier prose streams until the settled row hides it;
    // check the last text segment instead if that shows up.
    const holdSilence = turnOrigin(opts.source) === 'background'
    let heldText = ''
    const titles = new ReasoningTitleTracker()
    let capturedTerminalError: string | null = null
    const attachments = opts.attachments ?? []
    // TAL-1069: a remote attachment store downloads every file this turn names to the path the prompt gives the Agent,
    // and restores what earlier turns attached; a failure on this turn's files fails the turn below.
    const earlier = s.messages.toReversed().flatMap((m) => (Array.isArray(m.attachments) ? m.attachments : []).map((att: unknown) => (isDict(att) ? str(att.path).trim() : '')))
    const materializeError = await materializeTurnAttachments(deps.blobs, attachments.map((att) => str(att.path).trim()), earlier).then(() => null, (error: unknown) => error as Error)
    // TAL-545: one image mode decides both this turn's upload and the replayed history, which a text-mode turn sends
    // without native images; only a turn with an image on either side asks for it.
    const imageMode = attachments.some(isImageAttachment) || hasNativeImages(apiHistory) ? await this.imageInputMode(sessionId, s, opts, controller.signal) : null
    const userMessage = this.buildUserMessage(opts.prompt ?? msgText, attachments, opts.workspace, sessionId, imageMode)
    const conversationHistory = imageMode === 'text' ? withoutNativeImages(apiHistory) : apiHistory
    // The prompt the Agent actually gets, native image parts included.
    const stop = this.stopContexts.get(streamId)
    if (stop) stop.prompt = userMessage
    if (activeRun) activeRun.phase = 'running'
    const settledAt = { value: false }
    let ownershipRefused = false
    let queueTried = false
    let agentDispatched = false
    let streamWrites: Promise<void> = Promise.resolve()
    let streamWriteError: Error | undefined
    try {
      if (!sidecar) throw new SidecarError('The Agent sidecar is not running; chat is unavailable until it starts.', { condition: 'sidecar_unavailable' })
      if (materializeError) throw new Error(`Could not load this message's attachments: ${materializeError.message}`)
      // Python: budgets, reasoning config, personality and delivery context come from the profile's config.yaml; the
      // system message carries the frozen session workspace, the WebUI guidance rides as the ephemeral prompt with this
      // turn's workspace (TAL-710: never a tag on the user's message, which the Agent can persist from memory).
      const cfg = (await configRead) ?? {}
      const personality = str(s.personality)
      // A selected personality never silently drops: an unknown catalog fails the turn (an absent name is the Agent's no-overlay).
      const personalities = personality && deps.personalities
        ? await (personalitiesRead ?? deps.personalities(s.profile ?? null)).catch((error: unknown) => { throw new SidecarError(`The session's personality "${personality}" could not be resolved: ${error instanceof Error ? error.message : String(error)}`, { condition: 'sidecar_error' }) })
        : []
      // The sidecar's per-session YOLO state does not survive its restarts: push the local flag (either way) before
      // the turn so a stale sidecar-side enable cannot auto-approve a session the UI reports as guarded.
      // The pre-dispatch `assertWritable` below fences this turn, so the push skips the lock's own owner read (TAL-3092).
      // TAL-3140: a sidecar process that already confirmed this flag for the session is not asked again.
      await this.withYoloLock(sessionId, async () => {
        const enabled = deps.service().yolo(sessionId).yolo_enabled === true
        if (this.yoloSyncedFor(sidecar)?.get(sessionId) !== enabled) await this.pushYolo(sidecar, sessionId, enabled).catch(() => undefined) /* the approval path re-asserts it */
      }, false)
      // Last yield before `chat.start`: a cancel that landed during the attachment, config or YOLO awaits must not
      // start an Agent turn (the client also refuses an already-aborted signal outright).
      if (this.registry.cancelled.has(streamId)) {
        await this.finalizeCancelled(s, streamId, opts.ephemeral)
        await put(...(await this.stopFrame(sessionId, streamId)))
        return
      }
      const supportedEfforts = await this.turnSupportedEfforts(sidecar, deps.profileHome(s.profile), cfg, opts.model ?? null, opts.modelProvider ?? s.model_provider ?? null, s.reasoning_effort)
      const turnContext = {
        system_message: workspaceSystemMessage(str(s.created_workspace) || str(s.workspace)),
        ephemeral_system_prompt: webuiEphemeralSystemPrompt({ config: cfg, personalityPrompt: findPersonality(personalities, personality)?.prompt ?? null, sessionId, profile: s.profile ?? null, workspace: opts.workspace, hermesHome: deps.profileHome(s.profile), homeDisplay: deps.homeDisplay?.() ?? '~/.hermes', background: turnOrigin(opts.source) === 'background', voiceTurn: opts.voiceTurn === true }),
        ...agentBuildParams(cfg, opts.source ?? 'webui', opts.model ?? null, opts.modelProvider ?? s.model_provider ?? null, deps.env ?? {}, s, supportedEfforts),
      }
      // Python `_public_prefill_context_status`: the session-recall prefill hook was dropped with TAL-245, so the
      // context frame always reports the not-configured shape.
      const persistentBefore = await persistentRead
      await put('context_status', { session_id: sessionId, prefill: { status: 'not_configured', source: 'none', label: '', message_count: 0 } })
      await sessionOpen
      await deps.syncRootDotenv?.()
      // Setup awaits can outlive a gateway adoption, so the owner is rechecked right before dispatch.
      await deps.service().assertWritable(s)
      closePreparation?.()
      timing?.emit('dispatch')
      if (baseRead) this.turnBases.set(streamId, { workspace: opts.workspace, base: await baseRead })
      agentDispatched = true
      const where = this.agentWorkspace(s, opts.workspace)
      const result = await sidecar.call('chat.start', {
        profile_home: deps.profileHome(s.profile), session_id: sessionId, stream_id: streamId, ...where, ...(where.workspace_local ? { terminal_cwd: savedTerminalCwd(s, opts.workspace) } : {}), model: opts.model ?? '', model_provider: opts.modelProvider,
        user_message: userMessage, ...turnContext, conversation_history: conversationHistory, enabled_toolsets: opts.voiceTurn && turnOrigin(opts.source) === 'background' ? [] : deps.toolsetsFor(s), ...(msgText ? { persist_user_message: msgText } : {}), ...(opts.ephemeral ? { ephemeral: true } : {}),
        ...(opts.voiceTurn ? { voice_turn: true } : {}),
        ...(opts.connectCard ? { connect_card: true } : {}),
        ...(opts.skillSecret ? { skill_secret: true } : {}),
      }, {
        timing,
        signal: controller.signal,
        timeoutMs: 0,
        onStream: (frame) => {
          timing?.observe('first_sidecar_output')
          const receivedAt = deps.now()
          // Known at once: a detail read must not wait for the frames queued before it.
          if (frame.event === 'turn_rows') this.noteTurnRows(streamId, (frame.data as { message_uids: string[] }).message_uids)
          streamWrites = streamWrites.then(async () => {
            const publish = put
            const emitFrame = (event: string, data: Record<string, unknown>, meta: JournalEventMeta = {}) => publish(event, data, { ...meta, createdAt: receivedAt })
            const data = withOwnCallId(frame.event, isDict(frame.data) ? frame.data : {})
            if ((frame.event === 'notice' || frame.event === 'notice_clear') && str(data.key).startsWith('startup-warning.')) {
              try {
                await deps.notifications.agentWarning(notificationScope, str(data.key), frame.event === 'notice' ? { text: str(data.text), level: data.level } : null)
              } catch (error) {
                // Notification storage must not turn a successful Agent result into a failed chat.
                deps.log(`[webui] startup warning persistence failed for ${sessionId}: ${String(error)}`)
              }
              return
            }
            switch (frame.event) {
              case 'token': {
                tokenSent = true
                firstTokenAt ??= receivedAt
                // Visible text closes the reasoning segment: a stable title snapshot (or a clear) goes out first.
                const stable = reasoningChanged ? titles.stableSnapshot(live.reasoning) : null
                reasoningChanged = false
                if (stable !== null) (await emitFrame('reasoning', { text: '', titles: stable, disclosure_key: reasoningDisclosureKey(streamId, reasoningSegment) }))
                reasoningOpen = false
                finalStreamedText += str(data.text)
                live.text += str(data.text)
                if (str(data.text).trim()) groups.close()
                if (holdSilence && mayBecomeSilentReply(live.text)) { heldText += str(data.text); (await meterDelta(receivedAt)); return }
                await emitFrame('token', { text: heldText + str(data.text) })
                heldText = ''
                await meterDelta(receivedAt)
                return
              }
              case 'reasoning': {
                finalStreamedText = ''
                if (live.text && !live.reasoning) titles.resetSegment()
                live.reasoning += str(data.text)
                reasoningChanged = true
                if (!reasoningOpen) { reasoningSegment += 1; reasoningOpen = true }
                // Python `reasoning_event_payload`: bold or first-line titles ride on the delta they complete.
                await emitFrame('reasoning', { ...titles.prepare(reasoningEventPayload(str(data.text), live.reasoning)), disclosure_key: reasoningDisclosureKey(streamId, reasoningSegment), ...groups.reasoning() })
                await meterDelta(receivedAt)
                return
              }
              case 'usage': {
                const usage = ChatUsageSchema.safeParse(data)
                if (usage.success) { applyAgentUsage(liveUsage, usage.data); this.liveUsage.set(streamId, liveUsage) }
                await putMetering(true, receivedAt)
                return
              }
              case 'steer_pending': {
                // TAL-424: while a withdraw or Send now rewrites the Agent's queue its pending text is ambiguous; it settles after.
                if (this.steerRewrites.has(streamId)) { this.deferredPendingSteer.set(streamId, str(data.text)); return }
                // Capture the causal position before the next frame; only persistence is asynchronous.
                const saving = this.settleConsumedSteers(sessionId, streamId, str(data.text))
                await saving
                return
              }
              case 'interim_assistant': {
                finalStreamedText = ''
                reasoningOpen = false
                if (str(data.text).trim() && !data.already_streamed && !data.reasoning_echo) groups.close()
                await emitFrame(frame.event, data)
                return
              }
              case 'tool': {
                finalStreamedText = ''
                reasoningOpen = false
                const call = { name: data.name, args: data.args ?? {}, tid: str(data.tid), done: false }
                liveToolCalls.push(call)
                toolIds.set(call, call.tid || mintToolId())
                toolStartedAt.set(call, receivedAt)
                this.registry.noteToolEvent(streamId, receivedAt, true, call)
                if (opts.voiceTurn && !controller.signal.aborted) deps.talkCheckins.start(sessionId, talkProfile, streamId, str(data.name) || 'Tool call', turnOrigin(opts.source) === 'user' ? msgText : undefined)
                opts.onToolActivity?.(str(data.name) || 'Tool call')
                // TAL-2330: a connector call no catalog read has covered reads it, so its completion and a reload show its app's logo.
                if (sidecar && connectorLogoUnread(data.name)) {
                  const home = deps.profileHome(s.profile)
                  void sidecar.call('connectors.catalog', { profile_home: home }).then((r) => rememberCatalogNames(home, r.connectors), () => undefined)
                }
                const redacted = deps.redactEnabled()
                // TAL-2340: the start the row's timer counts from, the same one its completion's `duration` measures from.
                await emitFrame('tool', { ...publicToolFrame(withToolId(data, toolIds.get(call)!), redacted, s.workspace, sessionId), started_at: receivedAt, ...groups.start(toolIds.get(call)!, data.name) }, { redacted })
                return
              }
              case 'tool_progress': {
                if (statusEnded || this.registry.cancelled.has(streamId)) return
                const tc = liveToolCalls.findLast((call) => !call.done && call.tid === data.tool_call_id && Boolean(data.tool_call_id))
                if (!tc) return
                const redacted = deps.redactEnabled()
                const displayProgress = toolProgress({ ...data, message: typeof data.message === 'string' ? redactString(data.message, redacted) : null })
                tc.progress = displayProgress
                const progress = displayProgress.message ?? ''
                if (opts.voiceTurn) deps.talkCheckins.progress(sessionId, talkProfile, streamId, progress)
                opts.onToolActivity?.(progress)
                await emitFrame('tool_progress', { id: toolIds.get(tc)!, progress: tc.progress }, { redacted })
                return
              }
              case 'tool_complete': {
                // TAL-313: the server decides failure from the sidecar's raw result, which never leaves the server; TAL-315: so
                // are its display sections, which keep the stderr and exit code the flat preview drops.
                const { raw_result: rawResult, raw_args: rawArgs, todo_result: todoResult, result_diff: resultDiff, display_metadata: displayMetadata, ...complete } = data
                const tc = liveToolCalls[completedToolIndex(liveToolCalls, str(data.tid), data.name)]
                // TAL-2323: a `read_file` excerpt names the file its start frame's arguments read.
                // TAL-2335: its outcome reads the whole arguments the sidecar forwards, not the display snapshot.
                const outcome = toolOutcome(rawResult, data.name, false, data.args ?? tc?.args, rawArgs ?? data.args ?? tc?.args)
                // TAL-2328: the sidecar's preview without the image or binary data a result carried.
                if (typeof complete.preview === 'string') complete.preview = withoutBinaryText(complete.preview)
                complete.progress = null
                complete.is_error = outcome.is_error
                if (rawResult !== undefined) complete.result_view = outcome.result_view
                // TAL-448: a file edit's change, counted over the whole diff the sidecar forwards; redacted with the frame. TAL-909:
                // else the diff in the metadata the Agent persisted on the result row, which a reload reads the same way.
                const editDiff = toolEditDiff(data.name, { diff: resultDiff }, displayMetadata)
                if (editDiff) complete.edit_diff = editDiff
                if (tc) {
                  const startedAt = toolStartedAt.get(tc)
                  if (startedAt !== undefined) complete.duration = Math.round(Math.max(0, receivedAt - startedAt) * 1000) / 1000
                  // TAL-315: the decided view too, so a failed or cancelled turn's snapshot keeps the sections shown live.
                  // TAL-2340: the process it started, which the running scene's row names before the result is stored.
                  const processId = startedProcessId(data.name, rawResult)
                  Object.assign(tc, { done: true, progress: null, snippet: complete.preview, is_error: complete.is_error, duration: complete.duration ?? null, ...(complete.result_view ? { result_view: complete.result_view } : {}), ...(editDiff ? { edit_diff: editDiff } : {}), ...(processId ? { process_id: processId } : {}) })
                }
                this.registry.noteToolEvent(streamId, receivedAt, false, tc)
                const workIds = backgroundWorkIds(data.name, rawResult)
                if (workIds.length) deps.onBackgroundWork?.(sessionId, s.profile ?? null, opts.voiceTurn ? workIds : undefined)
                const id = (tc && toolIds.get(tc)) || str(data.tid) || mintToolId()
                // The Agent takes a steer once a whole batch of calls is done, whichever of them finished last.
                const lastCall = liveToolCalls.at(-1)
                this.lastCompletedTool.set(streamId, (tc && lastCall && liveToolCalls.every((call) => call.done) && toolIds.get(lastCall)) || id)
                // TAL-2325: its media files load the moment this frame shows their URLs, before its rows reach the transcript.
                if (!outcome.is_error) grantLiveMedia(sessionId, data.name, rawResult)
                const redacted = deps.redactEnabled()
                // TAL-2338: the row's raw view from the sidecar's bounded arguments and result, nested JSON it forwarded as text read whole.
                const raw = { ...(isDict(rawArgs) ? { raw_args: withNestedJson(rawArgs) } : {}), ...(rawResult === undefined ? {} : { raw_result: isDict(rawResult) ? withNestedJson(rawResult) : rawResult }) }
                await emitFrame('tool_complete', { ...publicToolFrame(withToolId({ ...complete, ...raw }, id), redacted, s.workspace, sessionId), ...groups.complete(id, data.name, complete.is_error === true) }, { redacted })
                // TAL-1649: a successful skill_view is one load in this conversation (never an ephemeral clone's), counted while
                // this run still owns the session under the clear generation it started with.
                const skillName = opts.ephemeral ? null : successfulSkillViewName(data.name, rawResult)
                const skillLoad = str(data.tid) || id
                if (skillName && !countedSkillLoads.has(skillLoad) && !this.registry.cancelled.has(streamId)) {
                  countedSkillLoads.add(skillLoad)
                  await deps.service().recordSkillUse(sessionId, [skillName], { generation: skillFence, streamId })
                }
                // TAL-397: the todo tool's result is the session's new list; the settled session derives the same one.
                // TAL-889: the sidecar attaches `todo_result` only to the Agent's todo tool, so no name check here.
                const todos = parseTodoToolResult(todoResult)
                if (todos) {
                  todos.ts = receivedAt
                  this.liveTodos.set(streamId, todos)
                  this.registry.notePlan(streamId, todos.plan_progress as PlanProgress)
                  await emitFrame('todo_state', redactNestedMessageContainers({ ...todos, session_id: sessionId, stream_id: streamId, source: 'live' }, redacted) as Record<string, unknown>)
                }
                return
              }
              // Python: the live chat frame carries the queue head plus depth, not the entry that just arrived.
              case 'approval': {
                if (this.registry.cancelled.has(streamId)) return
                // TAL-2333: the card shows the call it holds as that call's row does.
                const held = str(data.tool_call_id) ? liveToolCalls.findLast((call) => call.tid === data.tool_call_id) : undefined
                deps.pending.submitApproval(sessionId, { ...data, session_id: sessionId, can_deny_with_instruction: true, ...(held ? { tool: approvalTool(held, deps.redactEnabled(), s.workspace) } : {}) })
                const { pending, pending_count } = deps.pending.approvalPending(sessionId)
                await emitFrame('approval', { ...(pending ?? data), pending_count })
                return
              }
              // TAL-514: the Agent stopped waiting on an approval (answer, timeout, or interrupt); withdraw its copy.
              case 'approval_resolved': {
                if (!str(data.approval_id)) return
                deps.pending.resolveApproval(sessionId, str(data.approval_id), this.registry.cancelled.has(streamId) ? undefined : data.reason)
                await emitFrame(...this.approvalHeadFrame(sessionId))
                return
              }
              case 'clarify': {
                if (this.registry.cancelled.has(streamId)) return
                deps.pending.submitClarify(sessionId, { ...data, session_id: sessionId })
                const head = deps.pending.clarifyHeadFrame(sessionId)
                if (head) (await emitFrame('clarify', head))
                return
              }
              case 'clarify_resolved': {
                const { entry, head } = deps.pending.resolveClarify(sessionId, str(data.clarify_id), this.registry.cancelled.has(streamId) ? undefined : data.reason)
                if (head) await emitFrame('clarify', head)
                else {
                  const { withdrawn } = deps.pending.clarifyPending(sessionId)
                  if (entry && withdrawn?.kind === 'clarify') await emitFrame('clarify', { clarify_id: data.clarify_id, status: 'resolved', withdrawn })
                }
                return
              }
              case 'provider_phase': {
                const phase = data.phase as Record<string, unknown> | null
                if (phase?.phase === 'prompt_reading') {
                  const percent = phase.progress_percent
                  providerPhase = { phase: 'prompt_reading', progress_percent: typeof percent === 'number' && Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null }
                } else {
                  const parsed = ProviderPhaseSchema.nullable().safeParse(phase)
                  if (!parsed.success) return
                  providerPhase = parsed.data
                }
                await put('provider_phase', {}, { createdAt: receivedAt })
                return
              }
              // TAL-821: the Agent sits out a provider's rate limit (`until`, epoch seconds: its reset, else the Agent's retry).
              case 'rate_limit_wait': {
                const until = typeof data.until === 'number' ? data.until : null
                if (until === null && !waitDetail) return
                const provider = str(data.provider) || null
                await emitFrame('rate_limit_wait', { session_id: sessionId, wait: until === null ? null : { provider, provider_label: provider && (deps.providerLabel?.(s.profile ?? null, provider) ?? displayName(provider)), until, until_kind: data.until_kind === 'reset' ? 'reset' : 'retry' } })
                return
              }
              // TAL-818: a `manage_connections` card opened; clients poll and answer the operation by its `op_id`.
              case 'connection': {
                const snapshot = ConnectorOperationSnapshotSchema.safeParse(data)
                if (snapshot.success) (await emitFrame('connect_card', connectorOperation(snapshot.data, catalogNames(deps.profileHome(s.profile)))))
                return
              }
              case 'compressing':
                await emitFrame('compressing', data)
                return
              case 'compression_finished':
                compactedCalls = liveToolCalls.length
                await closeCompression(receivedAt)
                return
              case 'status':
                if (data.kind === 'terminal_error' && !capturedTerminalError) capturedTerminalError = str(data.message)
                return
              // TAL-803: the session's notice list changed; every client replaces its copy.
              case 'notice': {
                const notice = this.notices.add(sessionId, data)
                if (!notice) return
                await emitFrame('notices', { session_id: sessionId, notices: this.sessionNotices(sessionId) })
                // ponytail: the expiry reaches a client only while a turn streams; an idle tab drops it on its next session load.
                if (notice.expires_at !== null) {
                  const expiresAt = notice.expires_at
                  const emitAfterExpiry = async (): Promise<void> => {
                    // Timers can run before the wall clock expires the notice. Let SessionNotices decide, then retry.
                    if (this.notices.list(sessionId).includes(notice)) setTimeout(() => { void emitAfterExpiry().catch((error: unknown) => { deps.log(`[webui] notice expiry failed: ${String(error)}`) }) }, Math.max(1, Math.ceil((expiresAt - deps.now()) * 1000))).unref()
                    else (await this.emitToSession(sessionId, 'notices', { session_id: sessionId, notices: this.sessionNotices(sessionId) }))
                  }
                  await emitAfterExpiry()
                }
                return
              }
              case 'notice_clear':
              case 'notices_reset':
                if (frame.event === 'notice_clear' ? this.notices.clear(sessionId, str(data.key)) : this.notices.reset(sessionId)) (await emitFrame('notices', { session_id: sessionId, notices: this.sessionNotices(sessionId) }))
                return
              default:
                await emitFrame(frame.event, data)
            }
          }).catch((error: unknown) => { streamWriteError = error instanceof Error ? error : new Error(String(error)) })
        },
      })
      await streamWrites
      if (streamWriteError !== undefined) throw streamWriteError
      settledAt.value = true
      if (!opts.ephemeral) await this.saveTerminalCwd(sessionId, streamId, opts.workspace, result.terminal_cwd)
      // TAL-1690: the sidecar does not repeat the leading rows the Agent handed back unchanged.
      if (result.history_prefix_len !== undefined) result.messages = [...conversationHistory.slice(0, result.history_prefix_len), ...result.messages]
      // TAL-545: every transcript the Agent hands back settles with the history's images, not the request's projection.
      const withImages = <T extends Record<string, unknown>>(rows: T[]): T[] => withNativeImagesRestored(rows, conversationHistory, apiHistory)
      result.messages = withImages(result.messages)
      if (result.context_messages) result.context_messages = withImages(result.context_messages)
      // Snapshot IO must finish before the cancellation/ownership gates and final transcript writeback.
      let persistentChanges: ReturnType<typeof persistentStateChanges> | null = null
      if (!opts.ephemeral && result.status === 'completed' && !this.registry.cancelled.has(streamId)) {
        try { persistentChanges = persistentStateChanges(persistentBefore, await persistentStateSnapshot(persistentHome)) }
        catch (error) { deps.log(`[webui] persistent state change detection failed for ${sessionId}: ${(error as Error).message}`) }
      }
      // TAL-1162: the settlement's one state.db read runs on the worker before the gates below decide, so a Stop that
      // lands during it takes the cancel path instead of racing this writeback. So does the read of the run's journal, which
      // holds the work a compacting Agent summarized (TAL-3598) and the order a failed turn streamed in (TAL-3599).
      const settlement = await deps.service().settlementRead(s)
      const recoverAnswer = result.status === 'completed' && !result.failed && !result.partial && !result.compression_exhausted && !result.error && !capturedTerminalError
      const run = !opts.ephemeral && result.status !== 'cancelled' && !this.registry.cancelled.has(streamId) && (result.compressed || !recoverAnswer || !result.final_response.trim()) ? await this.runEvents(sessionId, streamId) : []
      // TAL-3616: the Agent's rows name a reused id's latest call by it, so here the two trade ids.
      const compactedRun = result.compressed ? run.map((e) => (reusedIds.size && isDict(e.payload) && e.payload.id ? { ...e, payload: { ...e.payload, id: settledCallId(e.payload.id) } } : e)) : []
      await this.countTurnFiles(streamId)
      if (this.registry.cancelled.has(streamId) || result.status === 'cancelled') {
        // The Stop's pre-interrupt snapshot is the boundary, even when its reply lands after this result (the sidecar
        // answers each request on its own thread); without one, the Agent's interrupted result is its canonical transcript.
        const interrupted = await this.interrupts.get(streamId)
        applyAgentUsage(liveUsage, result.usage)
        this.liveUsage.set(streamId, liveUsage)
        await this.finalizeCancelled(s, streamId, opts.ephemeral, interrupted?.checkpoint ? { rows: withImages(interrupted.checkpoint), index: interrupted.current_turn_index } : { rows: result.messages, index: result.current_turn_index }, interrupted?.max_iterations_summary_request || result.max_iterations_summary_request)
        await put(...(await this.stopFrame(sessionId, streamId)))
        return
      }
      // TAL-2313: a worker whose settlement the session's record refused saves nothing, and its stream still ends on its
      // own terminal.
      const refused = async (): Promise<void> => {
        deps.log(`[webui] Skipping stale stream writeback for session ${sessionId} stream ${streamId}`)
        await put(...(await this.stopFrame(sessionId, streamId, UNSAVED_REPLY)))
      }
      try { s = (await deps.store.get(sessionId)) } catch { /* the settlement below reports a deleted session */ }
      // Recover before display, context, state.db reconciliation and terminal classification read the result.
      const recoveredPrompt = pendingUserRow(msgText, opts.attachments ?? [], s.pending_started_at, opts.source ?? 'webui', streamId)
      if (typeof userMessage === 'string') recoveredPrompt.api_content = userMessage
      else recoveredPrompt.content = userMessage
      const agentStart = turnRowsStart(result.messages, { index: result.current_turn_index, output: result.current_turn_output_index, sent: conversationHistory.length, compressed: result.compressed })
      const withFallback = (rows: Message[], finalResponse = result.final_response): { rows: Message[]; turnStart: number } => (recoverAnswer || result.tool_limit_reached
        ? withFinalAssistantAnswer(rows, finalResponse, { turnStart: agentStart, previousContext, prompt: recoveredPrompt, streamedText: recoverAnswer && !opts.ephemeral ? finalStreamedText : '', toolLimitReached: result.tool_limit_reached }) : { rows, turnStart: agentStart })
      const promptRow = result.current_turn_index === undefined && result.current_turn_output_index !== undefined ? recoveredPrompt : result.messages[agentStart]
      const withoutRequest = (rows: Message[]): Message[] => (result.tool_limit_reached ? withoutMaxIterationSummaryRequest(rows, result.max_iterations_summary_request, promptRow) : rows)
      const { rows: agentRows, turnStart: resultStart } = withFallback(result.messages)
      const resultMessages = withoutRequest(agentRows)
      const turnRows = resultMessages.slice(resultStart)
      // Python `_assistant_reply_added_after_current_turn`: replayed history never counts as this turn's answer (the
      // sidecar reports `completed` whenever a failed run still carries messages).
      // Python's second chance: a turn that emitted no new row still counts when the merged transcript it produced
      // ends on a final answer (the current user row or trailing tool activity makes it "lacking").
      const mergedRows = (before: Message[]): Message[] => mergeDisplayMessagesAfterAgentResult(before, turnRows, msgText, { source: opts.source ?? 'webui', activeTurnToken, now: deps.now(), turnId: streamId, attachments: opts.attachments ?? [],
        promptless: result.current_turn_index === undefined && result.current_turn_output_index !== undefined && turnRows[0] !== recoveredPrompt, ...(compactedRun.length ? { compacted: { events: compactedRun, calls: compactedCalls } } : {}) })
      let merged: Message[] | null = null
      // TAL-512: a btw answer must be a reply this turn added: everything before it is the parent's replayed history.
      const assistantAdded = assistantReplyAdded(turnRows) || (!opts.ephemeral && !sessionLacksFinalAssistantAnswer(merged = mergedRows(previousMessages)))
      const lastErr = result.error ?? capturedTerminalError ?? ''
      // Python `_agent_result_terminal_failure`: the Agent's failed, partial, or compression-exhausted result ends the turn
      // even after text streamed; only a partial with no error text and a final answer still completes.
      const agentFailed = result.failed || result.compression_exhausted || (result.partial && (Boolean(lastErr) || !assistantAdded))
      if (result.status === 'error' || agentFailed || (!assistantAdded && (!tokenSent || opts.ephemeral))) {
        const classification = classifyProviderError(lastErr, { silentFailure: !lastErr, compressionExhausted: result.compression_exhausted })
        const errStr = lastErr || `${classification.label}.`
        const payload = providerErrorPayload(errStr, classification.type, classification.hint, deps.redactEnabled())
        // Settle the steers first so the persisted turn carries every consumed one; the Agent's pending text is sent next.
        // A withdraw or Send now still in flight finishes first, so the settlement sees the queue it left.
        await this.steerRewrites.get(streamId)
        const { events: steerEvents, unmatched } = this.finalizeSteers(streamId, str(result.pending_steer), 'followup')
        // TAL-2057: the provider's safety filter refused the turn; the sidecar took it out of the Agent's context.
        const refusedNotice = result.failure_reason === 'content_policy_blocked' ? result.content_refused_notice ?? '' : null
        const errored = await this.persistError(s, settlement, run, streamId, classification.label, payload, { rows: resultMessages, index: resultStart }, result.provider, refusedNotice)
        if (!errored) { await refused(); return }
        s = errored
        // TAL-512: a btw error carries no session: its journaled frame must not keep a copy of the parent conversation.
        if (!opts.ephemeral) payload.session = (await this.publicTerminalSession(s, streamId))
        payload.session_id = s.session_id
        payload.old_session_id = sessionId
        for (const [event, data] of steerEvents) (await put(event, data))
        failedFollowUp = unmatched
        await put('apperror', payload)
        return
      }
      // TAL-512: a btw turn passes the failure check above first, so its last assistant row is this turn's reply.
      if (opts.ephemeral) {
        let answer = ''
        for (let i = resultMessages.length - 1; i >= 0; i -= 1) {
          const m = resultMessages[i]!
          if (m.role === 'assistant') { answer = str(m.content); break }
        }
        succeeded = true
        await opts.onDone?.(answer)
        const messages: Message[] = resultMessages.map((m) => ({ role: m.role, content: m.content }))
        ensureMessageIds(messages)
        // Python `_ephemeral_session_payload`: only role, content and a throwaway id leave the server for a btw turn.
        await put('done', { session: { session_id: sessionId, messages }, usage: { input_tokens: 0, output_tokens: 0 }, ephemeral: true, answer, terminal_state: answer.trim() ? 'completed' : 'no_response' })
        try { await deps.store.delete(sessionId, { tombstone: false }) } catch { /* ignore */ }
        deps.store.sessions.delete(sessionId)
        return
      }
      // ── settle the transcript ──
      // TAL-539: after a mid-turn compression the model context is the sidecar's pruned copy, settled like the transcript.
      const pruned = result.compressed ? result.context_messages ?? null : null
      const answer = assistantAdded ? resultMessages.at(-1) : undefined
      const finalResponse = answer && isConversationalAssistant(answer) && finalAnswerOf(answer).trim() ? messageText(answer.content) : ''
      const context = withoutToolImages(pruned ? withoutRequest(withFallback(pruned, finalResponse).rows) : resultMessages)
      let estimate = result.compressed ? result.post_compression_context_tokens_estimate ?? null : null
      // The sidecar estimated its own rows; a tool-limit settlement or stripped screenshots (TAL-544) that changed them move
      // the estimate by the difference.
      if (pruned && estimate !== null && context !== pruned) {
        try {
          const [before, after] = await Promise.all([pruned, context].map((messages) => sidecar.call('models.estimate_tokens', { messages })))
          estimate = Math.max(1, estimate + after!.tokens - before!.tokens)
        } catch { estimate = null }
      }
      // The Agent's last pending-steer text settles the remaining steers before the turn is written back.
      await this.steerRewrites.get(streamId)
      const { events: steerEvents, unmatched } = this.finalizeSteers(streamId, result.pending_steer, 'followup')
      for (const call of liveToolCalls) call.tid = settledCallId(call.tid)
      for (const steer of this.consumedSteers.get(streamId) ?? []) {
        steer.after_tool_call_id &&= settledCallId(steer.after_tool_call_id)
        if (steer.after_message_id.startsWith(TOOL_PLACE)) steer.after_message_id = `${TOOL_PLACE}${settledCallId(steer.after_message_id.slice(TOOL_PLACE.length))}`
      }
      const usage = result.usage
      const now = deps.now()
      const startedAt = activeRun?.started_at ?? now
      const duration = Math.max(0, now - startedAt)
      const turnUsage = turnUsageOf(result.usage_start, usage)
      // The turn's own output: the session counter is only a fallback for a sidecar that reports no baseline.
      const turnOutput = result.usage_start ? turnUsage?.output_tokens ?? 0 : usage.completion_tokens
      const turnTps = turnOutput && duration > 0 ? Math.round((turnOutput / duration) * 10) / 10 : undefined
      const prevInputTokens = s.input_tokens || 0
      const prevCacheReadTokens = s.cache_read_tokens || 0
      const settled = await deps.store.settle(s, (s) => {
        const owned = s.active_stream_id === streamId
        // TAL-3600: a chat another settlement or a later turn took over still gets the completed reply, unless a Clear or
        // Undo cut the history this turn ran on.
        if (!owned && historyCutSince(cutMark, s)) return false
        // The reply replaces whatever another settlement recorded for this turn; its prompt stays.
        const rows = s.messages.filter((m) => m._turn_id !== streamId || m.message_id === promptMessageId(streamId))
        const at = owned ? rows.length : rows.findLastIndex((m) => m.message_id === promptMessageId(streamId) || startedWith.has(str(m.message_id))) + 1
        const before = rows.slice(0, at)
        const after = rows.slice(at)
        // Only the chat's latest turn sets the state the next one starts from.
        const latest = owned || (!s.active_stream_id && !after.length)
        // The merge above holds for the first attempt while the chat still has the rows it was built on.
        s.messages = withoutToolImages(merged && isDeepStrictEqual(before, previousMessages) ? merged : mergedRows(before))
        merged = null
        if (latest) s.context_messages = dedupeContext(context)
        // The settled turn's own figures: a compaction it waited on (TAL-1005) installed an estimate its prompt now supersedes.
        if (latest) s.post_compression_context_tokens_estimate = result.compressed ? estimate : null
        if (latest && result.compressed) {
          // TAL-540: the anchor is the last visible row before this turn (never its eager checkpoint); the merged transcript
          // holds no compaction marker, so the summary is the model context's newest one.
          const earlier = visibleMessagesForAnchor(before.filter((m) => m._turn_id !== streamId))
          const after = visibleMessagesForAnchor(s.messages)
          const anchorIdx = earlier.length ? earlier.length - 1 : after.length ? 0 : null
          s.compression_anchor_visible_idx = anchorIdx
          s.compression_anchor_message_key = anchorMessageKey(anchorIdx !== null && anchorIdx < after.length ? after[anchorIdx] : after.at(-1))
          s.compression_anchor_summary = markerSummary(s.context_messages)
          // TAL-1566: the compaction's row sits where the compaction happened: after the turn's work before it (TAL-3598),
          // else before this turn's rows.
          const at = s.messages.findIndex((m) => m._turn_id === streamId)
          const worked = s.messages.findLastIndex((m) => m._turn_id === streamId && m._before_compaction)
          if (s.compression_anchor_summary) insertCompactionRow(s, worked >= 0 ? worked : (at < 0 ? s.messages.length : at) - 1, str(s.compression_anchor_summary), deps.now(), { stored: s.context_messages.filter(isContextCompressionMarker) })
        }
        for (const m of s.messages) m.timestamp ??= now
        if (['Untitled', 'New Chat', ''].includes(str(s.title))) s.title = titleFrom(s.messages, s.title)
        if (latest) {
          applyAgentUsage(s, usage)
          if (typeof result.context.context_length === 'number') {
            s.context_length = result.context.context_length
            s.context_window_source = result.context.context_window_source ?? null
          }
          if (typeof result.context.threshold_tokens === 'number') s.threshold_tokens = result.context.threshold_tokens
          if (typeof result.context.last_prompt_tokens === 'number') s.last_prompt_tokens = result.context.last_prompt_tokens
          s.next_turn_threshold_tokens = result.context.next_turn_threshold_tokens ?? null
        }
        // TAL-978: the route that answered when the Agent's fallback chain served a turn on the conversation's own route. A
        // route picked mid-turn, or a voice turn on its own model slot, says nothing about that route, so both stay as they are.
        if (latest && !opts.voiceTurn && str(s.model) === str(opts.model) && str(s.model_provider) === str(opts.modelProvider)) {
          const fellBack = Boolean(result.requested_model && result.model && result.model !== result.requested_model)
          s.served_model = fellBack ? result.model : null
          s.served_model_provider = fellBack ? str(result.provider) || null : null
        }
        if (latest) clearPendingTurn(s)
        // TAL-576: a turn that ran means the provider has usable credentials again.
        s.process_wakeup_pause = null
        const attachments = opts.attachments ?? []
        if (attachments.length) {
          // TAL-3599: by row id; an earlier prompt or a steer can read the same.
          const prompt = s.messages.find((m) => m.message_id === promptMessageId(streamId))
          if (prompt) prompt.attachments = [...attachments]
        }
        const prevAssistants = before.filter((m) => m.role === 'assistant').length
        const reasoning = live.reasoning
        let asstIdx = 0
        for (const m of s.messages) {
          if (m.role !== 'assistant') continue
          const turnIdx = asstIdx
          asstIdx += 1
          if (turnIdx < prevAssistants) continue
          // The settled row keeps its own fields: only its prose and its inline thinking (into `reasoning`) are rewritten.
          if (typeof m.content === 'string' && m.content) {
            const [content, inline] = splitInlineThinking(m.content)
            m.content = content
            const own = reasoningFieldsText({ reasoning: m.reasoning })
            const merged = inline ? joinReasoning([own, inline]) : own
            // TAL-1175: inline thinking streamed as text, not as a reasoning segment; the scene keeps it a `:thinking` row.
            if (merged !== own) { m.reasoning = merged; m._inline_thinking = joinReasoning([inline]) }
          }
          // A row rebuilt from the journal already has its own reasoning (TAL-3598).
          if (turnIdx === prevAssistants && reasoning.trim() && !m.reasoning && !m._partial) m.reasoning = reasoning.trim()
        }
        for (let i = s.messages.length - 1; i >= 0; i -= 1) {
          const m = s.messages[i]!
          if (m.role === 'assistant') {
            m._turnDuration = Math.round(duration * 1000) / 1000
            if (turnTps !== undefined) m._turnTps = turnTps
            if (result.model) m._usedModel = result.model
            // Only this turn's own reply carries its usage; an earlier turn's row keeps the record it settled with.
            if (turnUsage && m._turn_id === streamId) m._turnUsage = turnUsage
            // The live `done` frame says the tool budget ran out; the persisted row says so too, so a reload agrees.
            if (result.tool_limit_reached && m._turn_id === streamId) m._terminal_state = 'tool_limit_reached'
            break
          }
        }
        s.messages.push(...after)
        // TAL-1718: rows before this turn's keep their recorded outcomes; only this turn's results are classified.
        const turnStart = s.messages.findIndex((m) => m._turn_id === streamId)
        s.tool_calls = extractToolCallsFromMessages(s.messages, liveToolCalls, s.tool_calls, Math.max(0, turnStart))
        this.persistConsumedSteers(s, streamId, startedAt, now)
        this.stampTurnFiles(s, streamId)
        // TAL-493: the rows this turn's Agent wrote to state.db are now in the transcript, so the merge must not replay them
        // (all of them, the dropped summary request too).
        if (latest) this.settleStateDb(s, streamId, agentRows, { previousContext, read: settlement })
        if (opts.voiceTurn) {
          const replies = s.messages.filter((row) => row._turn_id === streamId && isConversationalAssistant(row) && !row._partial)
          const spokenReply = replies.map((row) => splitDisplayText(messageText(row.content))[0].trim()).filter(Boolean).join('\n\n')
          const anchor = replies.at(-1)
          if (anchor && spokenReply) anchor._spoken_reply = spokenReply
        }
        recordBackgroundReview(s, streamId)
        return true
      })
      if (!settled) { await refused(); return }
      s = settled
      if (result.compressed) (await put('compressed', this.compressedFrame(s)))
      if (!s.active_stream_id) {
        deps.pending.clearApprovals(sessionId)
        deps.pending.clearClarifies(sessionId)
      }
      deps.events.publish('session_done', { profile: s.profile, sessionId: s.session_id, streamId })
      // Python `_persistent_state_changes`: toast memory/skill files the agent wrote during the turn.
      try {
        if (persistentChanges?.memory_saved) (await put('state_saved', { session_id: sessionId, kind: 'memory', action: 'saved' }))
        for (const change of persistentChanges?.skills ?? []) (await put('state_saved', { session_id: sessionId, kind: 'skill', action: change.action, name: change.name }))
      } catch (error) {
        deps.log(`[webui] persistent state change detection failed for ${sessionId}: ${(error as Error).message}`)
      }
      // Python usage payload: session counters plus the per-turn timing and cache-hit figures the clients label with.
      const doneUsage: Record<string, unknown> = {
        plan_gauge: s.plan_gauge, input_tokens: s.input_tokens, output_tokens: s.output_tokens, estimated_cost: s.estimated_cost, cache_read_tokens: s.cache_read_tokens, cache_write_tokens: s.cache_write_tokens,
        cache_hit_percent: promptCacheHitPercent(s.cache_read_tokens, s.input_tokens),
        // The reply's own record when the sidecar reported a baseline; else the session counters' change.
        turn_cache_hit_percent: result.usage_start ? turnUsage?.cache_hit_percent ?? null : promptCacheHitPercent((s.cache_read_tokens || 0) - prevCacheReadTokens, (s.input_tokens || 0) - prevInputTokens), duration_seconds: Math.round(duration * 1000) / 1000,
        context_length: s.context_length ?? 0, threshold_tokens: s.threshold_tokens ?? 0, last_prompt_tokens: s.last_prompt_tokens ?? 0,
      }
      const doneSession = (await this.publicTerminalSession(s, streamId))
      // TAL-299: the ring's figures match the terminal session's (and a detail reload's).
      for (const key of CONTEXT_USAGE_FIELDS) doneUsage[key] = doneSession[key]
      if (turnTps !== undefined) doneUsage.tps = turnTps
      if (firstTokenAt !== null) doneUsage.ttft_ms = Math.max(0, Math.round((firstTokenAt - startedAt) * 1000))
      const usedModel = str(result.model) || str(opts.model) || str(s.model)
      if (usedModel) doneUsage.used_model = usedModel
      const terminalState = turnTerminalState(s.messages, streamId)
      // TAL-3085: the final answer as written, for the speech stream when the provider never streamed it. Display SSE
      // strips `speech_text`, as from a token. A background turn's silence marker, held back from the stream, stays unsaid.
      const finalAnswer = terminalState === 'completed' || terminalState === 'tool_limit_reached' ? turnSpokenAnswer(s.messages, streamId) : ''
      const spokenAnswer = holdSilence && isSilentReply(finalAnswer) ? '' : finalAnswer
      const donePayload: Record<string, unknown> = {
        session: doneSession,
        usage: doneUsage,
        terminal_state: terminalState,
        ...(spokenAnswer ? { speech_text: spokenAnswer } : {}),
      }
      if (result.tool_limit_reached) donePayload.terminal_reason = 'max_iterations'
      // TAL-397: the live meter ends on the persisted counters and turn rate.
      await put('metering', { session_id: sessionId, usage: { ...meteringUsage(s), prompt_cache: projectPromptCache(result.usage.prompt_cache_warm_until, deps.now()) }, tps: doneUsage.tps ?? null, tps_available: doneUsage.tps !== undefined, estimated: false })
      // `done` released admission, so a follow-up message is accepted while the (up to two) title prompts run; the
      // channel and journal stay open for the `title` events (Python retired the worker before its title generation).
      await put('done', donePayload)
      // TAL-2313: the published `done` is the turn's outcome (a Stop that won the race dropped it). The work below is
      // housekeeping: its failure is logged, and the outcome write and `stream_end` still follow.
      succeeded = outcome === 'done'
      try {
        for (const [event, payload] of steerEvents) (await put(event, payload))
        // TAL-1005: a turn that settled at or above the next turn's threshold starts the compaction now, so the next message
        // usually finds the session compacted; a follow-up turn admitted meanwhile joins it.
        void deps.service().ensureCompacted(sessionId)
        for (const frame of await this.startSteerFollowUp(sessionId, streamId, unmatched)) await put(...frame)
        // TAL-3609: a message the user queued goes before the goal's own continuation.
        queueTried = true
        if (!opts.ephemeral) await deps.drainQueue?.(sessionId, true)
        await deps.syncUsage?.(s, usedModel || null)
      } catch (error) { logAfterOutcome(error) }
      // TAL-3130: the on-send title settles first, so the post-reply pass refines what it wrote and never races it.
      const sentTitle = await onSendTitle
      const firstTitle = titleTiming === 'after_reply' || titleTiming === 'both' || (titleTiming === 'on_send' && sentTitle === null)
      // Title work and the goal judge run side by side; `stream_end` follows both, so their frames reach the stream.
      for (const work of await Promise.allSettled([this.backgroundTitle(s, put, firstTitle), this.continueGoal(s, streamId, put)])) if (work.status === 'rejected') logAfterOutcome(work.reason)
      // TAL-2626: the usage sync above carries only a manual name. The Agent lets an automatic title fill only an
      // untitled state.db row, so this lowest-rank sync after the title work lands an automatic title no turn synced
      // (Sync to Insights turned on later, title generation off) and is refused wherever a title already landed.
      try {
        const current = await deps.store.get(sessionId).catch(() => null)
        if (current && !current.manual_title && !['Untitled', 'New Chat', ''].includes(str(current.title).trim())) await deps.syncTitle?.(current, 'derived')
      } catch (error) { logAfterOutcome(error) }
      // TAL-1841: `stream_end` follows the turn's outcome write, and a write that rejects still ends the stream.
      try {
        if (succeeded) await opts.onDone?.(lastAnswer(s.messages))
      } catch (error) { logAfterOutcome(error) } finally {
        await put('stream_end', { session_id: sessionId })
      }
    } catch (error) {
      // TAL-2313: a failure after this worker published its outcome is a diagnostic; a published `done` still closes.
      if (outcome !== null) {
        logAfterOutcome(error)
        if (outcome === 'done') {
          await onSendTitle
          await put('stream_end', { session_id: sessionId })
        }
        return
      }
      timing?.fail(error)
      await streamWrites
      const readOnly = !agentDispatched ? (await deps.service().readOnlyReason(s)) : null
      if (readOnly) {
        timing?.fail({ status: 403 })
        ownershipRefused = true
        s = await deps.store.settle(s, (s) => {
          if (this.registry.writebackOwners.get(sessionId) !== streamId || s.active_stream_id !== streamId) return false
          // Cancellation persists the prompt and a Stop row; an unstarted, refused turn must add neither.
          withdrawTurn(s, streamId)
          if (isDict(s.extra.completion_acceptances)) s.extra.completion_acceptances = Object.fromEntries(Object.entries(s.extra.completion_acceptances).filter(([, value]) => value !== streamId))
          return true
        }, { touchUpdatedAt: false }) ?? s
        await put('apperror', { type: 'error', terminal_state: 'error', message: readOnly, session_id: sessionId, session: (await this.publicTerminalSession(s, streamId)) })
        return
      }
      if (settledAt.value && !(error instanceof SidecarError)) {
        deps.log(`[webui] ERROR settling turn ${streamId}\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
      }
      // TAL-1162: the error's settlement read runs on the worker before the gates below decide.
      const settlement = await deps.service().settlementRead(s)
      const run = opts.ephemeral || this.registry.cancelled.has(streamId) ? [] : await this.runEvents(sessionId, streamId)
      await this.countTurnFiles(streamId)
      if (this.registry.cancelled.has(streamId)) {
        await this.finalizeCancelled(s, streamId, opts.ephemeral)
        await put(...(await this.stopFrame(sessionId, streamId)))
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      const condition = error instanceof SidecarError ? error.condition : undefined
      const runtime = error instanceof SidecarError && ['sidecar_unavailable', 'agent_runtime_stale', 'agent_incompatible'].includes(error.condition)
        ? runtimeFailureDetails(error.condition, error.data) : null
      const classification = runtime ? { label: 'Error', type: runtime.type, hint: '' } : classifyProviderError(message, { condition })
      const payload = providerErrorPayload(runtime?.message ?? message, classification.type, classification.hint, deps.redactEnabled())
      if (runtime) Object.assign(payload, runtime)
      try {
        let current: Session = s
        try { current = (await deps.store.get(sessionId)) } catch { current = s }
        if (current.active_stream_id === streamId) {
          for (const [event, data] of this.takeSteerEventsBefore(streamId, 'apperror')) (await put(event, data))
          const errored = await this.persistError(current, settlement, run, streamId, classification.label, payload)
          if (errored && !opts.ephemeral) payload.session = (await this.publicTerminalSession(errored, streamId))
        }
      } catch (persistError) {
        deps.log(`[webui] WARNING: failed to persist turn error for ${sessionId}: ${(persistError as Error).message}`)
      }
      payload.session_id = sessionId
      payload.old_session_id = sessionId
      await put('apperror', payload)
    } finally {
      if (opts.voiceTurn) deps.talkCheckins.stop(sessionId, talkProfile, streamId, true)
      await this.teardown(sessionId, streamId)
      // After persistence and teardown: a background route's failure cleanup deletes the hidden session, which must
      // not race the error writeback above (a re-saved session would resurface in the sidebar).
      if (!succeeded) {
        await settleFailure()
        await opts.onFailed?.(failure)
      }
      if (!opts.ephemeral) await (ownershipRefused ? deps.queueRefused?.(sessionId, opts.requestId, str(failure.apperror?.message)) : deps.drainQueue?.(sessionId, !queueTried))
      // TAL-1005: a Stop or an error after the turn ran on a compaction's result left that job's estimate under a context
      // its prompt and work may have grown; the idle trigger judges the context measured again.
      if (!succeeded && !ownershipRefused && !opts.ephemeral) void deps.service().remeasureContext(sessionId).then((measured) => { if (measured) void deps.service().ensureCompacted(sessionId) })
    }
  }

  /**
   * Python `_resolve_image_input_mode`: the Agent's image mode for this turn's model under its profile config, or null
   * when it is unknown (no sidecar, a cancel, a failed lookup). A canonical "text" is honoured only with an explicit
   * text signal or a model KNOWN to be text-only; an unknown/custom model forwards natively and lets the Agent's retry
   * guard downgrade.
   */
  private async imageInputMode(sessionId: string, s: Session, opts: StartTurnOptions, signal: AbortSignal): Promise<'native' | 'text' | null> {
    const sidecar = this.deps.sidecar()
    // A cancel that landed before this point is final: never start the lookup or wait on it.
    if (!sidecar || signal.aborted) return null
    // The session's provider before the Agent canonicalizes it, so a `custom:<name>` override entry still matches.
    const provider = str(opts.modelProvider ?? s.model_provider)
    try {
      // A cancelled turn must not sit behind this lookup: the abort wins the race and `run()` then takes the cancelled path.
      const lookup = sidecar.call('text.image_mode', { profile_home: this.deps.profileHome(s.profile), provider, model: str(opts.model ?? s.model), requested_provider: provider }, { signal, timeoutMs: IMAGE_MODE_TIMEOUT_MS })
      const mode = await Promise.race([lookup, new Promise<never>((_, reject) => { if (signal.aborted) { reject(new Error('turn cancelled')); return } signal.addEventListener('abort', () => { reject(new Error('turn cancelled')) }, { once: true }) })])
      if (mode.mode === 'native') return 'native'
      const cfg = (await this.deps.profileConfig?.(s.profile ?? null)) ?? {}
      return explicitTextSignal(cfg) || mode.supports_vision === false ? 'text' : 'native'
    } catch (error) {
      if (!signal.aborted) this.deps.log(`[webui] image mode lookup failed for ${sessionId}: ${(error as Error).message}`)
      return null
    }
  }

  /**
   * Python `_build_user_message`: image attachments are embedded as native `image_url` parts only when the turn's
   * image mode is `native` (text mode routes them through the Agent's vision tool path), and only after the bytes are
   * read through an anchored descriptor and sniffed as a real image format. Every attached file is also named by path
   * after the text (TAL-276), so an attachment-only turn still gives the model a request and its transcript row a
   * distinct identity.
   */
  private buildUserMessage(msgText: string, attachments: Record<string, unknown>[], workspace: string, sessionId: string, imageMode: 'native' | 'text' | null): string | Record<string, unknown>[] {
    const withFiles = (): string => attachedFilesPrompt(msgText, attachments)
    const candidates = attachments.filter(isImageAttachment)
    if (!candidates.length || imageMode !== 'native') return withFiles()
    const parts: Record<string, unknown>[] = []
    let images = 0
    const roots = [workspace, this.deps.attachmentDir(sessionId)].map((r) => resolvePathLikePython(r))
    for (const att of candidates) {
      const target = resolvePathLikePython(str(att.path).trim())
      const root = roots.find((r) => isWithin(target, r))
      if (!root) continue
      let fd: number
      try { fd = openAnchoredFd(root, target, { wantDir: false }) } catch { continue }
      try {
        const st = fstatSync(fd)
        // A hard link to a file outside the roots passes the pathname walk; refuse it on the inode like the share and media paths.
        if (!st.isFile() || st.nlink > 1 || st.size <= 0 || st.size > MAX_VISION_IMAGE_BYTES) continue
        const bytes = readFileSync(fd)
        const sniffed = sniffImageMime(bytes, str(att.mime))
        if (!sniffed) continue
        parts.push({ type: 'image_url', image_url: { url: `data:${sniffed};base64,${bytes.toString('base64')}` } })
        images += 1
      } catch { /* skip unreadable */ } finally { closeSync(fd) }
    }
    return images ? [{ type: 'text', text: withFiles() }, ...parts] : withFiles()
  }

  /** The settled session as a terminal frame carries it: the display window, redacted. */
  async publicTerminalSession(s: Session, streamId?: string): Promise<Record<string, unknown>> {
    const terminal = streamId ? this.deps.service().activitySummary(s, streamId)?.terminalState : null
    const payload = await this.deps.service().windowedDetail(s, TRANSCRIPT_WINDOW)
    if (!streamId) return payload
    const terminalPhase = settledActivityPhase(terminal)
    payload.activity_phase = await this.deps.service().activityPhase(s, { excludeStreamId: streamId, terminalPhase })
    return payload
  }

  /** TAL-540, Python `_live_usage_snapshot`: a finished compression's frame, with the counters and the ring's post-compression figures, so clients update before `done`. */
  private compressedFrame(s: Session): Record<string, unknown> {
    const usage = {
      ...meteringUsage(s), context_length: s.context_length ?? 0, threshold_tokens: s.threshold_tokens ?? 0, last_prompt_tokens: s.last_prompt_tokens ?? 0,
      post_compression_context_tokens_estimate: s.post_compression_context_tokens_estimate, ...contextUsage(s, () => this.deps.service().deps.contextLengthFor(s.model, s.model_provider), () => this.deps.service().deps.contextWindowSourceFor(s.model, s.model_provider)),
    }
    const sid = s.session_id
    return { session_id: sid, old_session_id: sid, new_session_id: sid, continuation_session_id: sid, message: 'Compression finished', usage }
  }

  /** Python `_materialize_pending_user_turn_before_error` + error message append + save. Null when the turn no longer owns the chat. */
  /** `runtimeProvider`: the provider the Agent resolved for the turn, when it reported one. */
  /** `read` and `run`: the settlement's one state.db read and the run's journal, taken before the caller's gates decided (TAL-1162). */
  /**
   * `refusedNotice` (TAL-2057): the provider's safety filter refused the turn, which would refuse every later one while it
   * stays in the model context. Like the Agent's own retention, the prompt stays on screen as a `content_refused` ask
   * with this notice and leaves the context, and no error reply or partial follows it.
   */
  private async persistError(s: Session, read: StateDbSettlementRead, run: JournalEvent[], streamId: string, label: string, payload: Record<string, unknown>, agent: AgentRows = { rows: [] }, runtimeProvider = '', refusedNotice: string | null = null): Promise<Session | null> {
    const settled = await this.deps.store.settle(s, (current) => {
      if (current.active_stream_id !== streamId) return false
      this.settleError(current, read, run, streamId, label, payload, agent, runtimeProvider, refusedNotice)
      return true
    })
    if (!settled) return null
    // The kept live counters are the session's usage now, so the insights row follows them (the runtime logs failures).
    void this.deps.syncUsage?.(settled, str(settled.model) || null)
    this.deps.pending.clearApprovals(settled.session_id)
    this.deps.pending.clearClarifies(settled.session_id)
    this.deps.events.publish('session_error', { profile: settled.profile, sessionId: settled.session_id, streamId })
    return settled
  }

  private settleError(s: Session, read: StateDbSettlementRead, run: JournalEvent[], streamId: string, label: string, payload: Record<string, unknown>, agent: AgentRows, runtimeProvider: string, refusedNotice: string | null): void {
    const startedAt = s.pending_started_at
    // TAL-576: an automatic wakeup with no usable credentials pauses the next ones instead of failing each.
    if (s.pending_user_source === 'process_wakeup' && payload.type === 'credential_pool_empty') {
      // A profile whose home now escapes the profiles root (`profileHome` throws) records no pause; the error still persists.
      let home: string | null = null
      try { home = this.deps.profileHome(s.profile) } catch { home = null }
      if (home !== null) recordWakeupPause(s, home, this.deps.now(), runtimeProvider, this.deps.configPath?.(home))
    }
    this.materializePendingUserTurn(s, streamId)
    const duration = typeof startedAt === 'number' && startedAt > 0 ? Math.max(0, this.deps.now() - startedAt) : null
    clearPendingTurn(s)
    if (refusedNotice !== null) {
      const ask = s.messages.findLast((m) => m.role === 'user' && m._turn_id === streamId && !isDict(m._steer))
      if (ask) asRefusedAsk(ask, refusedNotice)
    } else this.appendErrorReply(s, run, streamId, label, payload, duration)
    this.keepLiveState(s, streamId)
    this.persistConsumedSteers(s, streamId, startedAt, this.deps.now())
    this.stampTurnFiles(s, streamId)
    if (refusedNotice !== null) {
      s.context_messages = s.context_messages.filter((m) => m._turn_id !== streamId)
      // The Agent's state.db rows past the turn's start are its own refused work: covered, never shown or sent.
      this.settleStateDb(s, streamId, null, { read })
    } else {
      // TAL-921: the next prompt remembers the turn's work; an exhausted compression's work would only overflow again. One
      // read builds the context and settles, so a row committed in between is never covered without reaching either.
      const context = payload.type === 'compression_exhausted' ? null : this.unsettledContext(streamId, agent, read)
      if (context) s.context_messages = context
      this.settleStateDb(s, streamId, agent.rows, { read })
    }
  }

  /** The turn's partial output and Web's error reply naming the failure, which `payload` (the live frame) also carries. */
  private appendErrorReply(s: Session, run: JournalEvent[], streamId: string, label: string, payload: Record<string, unknown>, duration: number | null): void {
    this.appendPartialRows(s, run, streamId)
    const hint = str(payload.hint)
    const errorMessage: Message = { role: 'assistant', content: `**${label}:** ${str(payload.message) || label}${hint ? `\n\n*${hint}*` : ''}`, timestamp: Math.trunc(this.deps.now()), _error: true, _turn_id: streamId }
    if (duration !== null) errorMessage._turnDuration = Math.round(duration * 1000) / 1000
    // The outcome the live frame reported stays on the row, so the settled scene says the same.
    errorMessage._terminal_state = str(payload.terminal_state) || 'error'
    if (payload.type === 'compression_exhausted') {
      // Python `stamp_compression_exhausted_recovery`: durable recovery metadata on the session, the marker, and the frame.
      const recovery = stampCompressionExhaustedRecovery(s, str(payload.message) || label, str(payload.details))
      errorMessage._compressionRecovery = recovery
      payload.compression_recovery = recovery
      payload.recommended_recovery_action = recovery.recommended_action
    }
    if (payload.details) errorMessage.provider_details = payload.details
    if (payload.type === 'cancelled') errorMessage.provider_details_label = 'Cancellation details'
    else if (payload.type === 'interrupted') errorMessage.provider_details_label = 'Interruption details'
    s.messages.push(errorMessage)
  }

  /** The model history a turn starts from: the session's context merged with `stateRows`, without the turn's own rows. */
  private turnHistory(s: Session, streamId: string, stateRows: Message[]): { previousContext: Message[]; apiHistory: Message[] } {
    // TAL-578: an eager save already put this turn's prompt in the transcript; `user_message` carries it, so the history
    // leaves it out.
    const previousContext = structuredClone(this.deps.service().modelContext(s, stateRows)).filter((m) => m._turn_id !== streamId)
    // Python `_sanitize_messages_for_agent`: the model never sees display-only rows or a replayed cancelled prompt, and
    // the Agent gets back the exact bytes it sent (TAL-541).
    return { previousContext, apiHistory: sanitizeMessagesForApi(previousContext, { preserveApiContent: true, issuedReasoningSince: s.reasoning_replay_from }) }
  }

  /** Every terminal path carries the same starting read's id and generation into settlement. */
  private settleStateDb(s: Session, streamId: string, agentRows: Message[] | null, opts: { previousContext?: Message[]; read: StateDbSettlementRead }): void {
    const stop = this.stopContexts.get(streamId)
    this.deps.service().settleStateDb(s, { turnId: streamId, ownUids: this.turnRows(streamId).ownUids, previousContext: stop?.previousContext ?? opts.previousContext ?? [], agentRows, startId: stop?.stateDbStartId ?? null, startGeneration: stop?.stateDbStartGeneration ?? null, read: opts.read })
  }

  /**
   * TAL-921: the model context a turn that ends without its settled result leaves: the work its Agent reported, else the
   * rows it committed past its starting read in `read`, the read its settlement uses.
   */
  private unsettledContext(streamId: string, agent: AgentRows | null, read: StateDbRead, summaryRequest = ''): Message[] | null {
    const stop = this.stopContexts.get(streamId)
    if (!stop) return null
    const after = stop.stateDbStartGeneration !== null && read.generation !== null && stop.stateDbStartGeneration !== read.generation ? -1 : stop.stateDbStartId
    const own = { ...this.turnRows(streamId), startId: after }
    const ownRows = ownRunRows(read.rows.filter((m) => isLaterStateDbRow(m, own)), own, messageText(stop.prompt))
    return this.deps.service().unsettledTurnContext({ ...stop, turnId: streamId, streamedText: this.registry.liveText.get(streamId)?.text ?? '', reported: agent && promptedTurn(agent.rows, stop.historyLength, agent.index), ownRows, summaryRequest })
  }

  private materializePendingUserTurn(s: Session, turnId: string): boolean {
    const pendingText = str(s.pending_user_message)
    if (!s.hasPendingPrompt) return false
    const recoveredTs = typeof s.pending_started_at === 'number' && s.pending_started_at > 0 ? s.pending_started_at : this.deps.now()
    const source = s.pending_user_source ?? 'webui'
    const attachments = [...s.pending_attachments]
    // An eager save's checkpoint, or a worker that already merged the prompt, holds this turn's row.
    if (s.messages.some((m) => m.message_id === promptMessageId(turnId))) return false
    const recovered: Message = { role: 'user', content: pendingText, timestamp: recoveredTs, message_id: promptMessageId(turnId), _recovered: true, _turn_id: turnId }
    if (source !== 'webui') recovered._source = source
    if (attachments.length) recovered.attachments = attachments
    s.messages.push(recovered)
    if (s.context_messages.length) s.context_messages.push({ ...recovered })
    return true
  }

  /** A run's journaled events for its settlement; none when they cannot be read or miss a frame, and with it maybe a call (TAL-3616). */
  private async runEvents(sessionId: string, streamId: string): Promise<JournalEvent[]> {
    try {
      const events = await this.deps.journal.readRunEvents(sessionId, streamId)
      return this.registry.degradedJournals.has(streamId) || events.some((e, i) => e.seq !== i + 1) ? [] : events
    } catch (error) {
      this.deps.log(`[webui] WARNING: run journal read failed for ${streamId}: ${(error as Error).message}`)
      return []
    }
  }

  /**
   * TAL-3599: a stopped or failed turn's output as rows in the order it streamed, from its journal (`run`). Without a
   * complete journal there is no such order, so what the live stream holds is kept as one row.
   */
  private appendPartialRows(s: Session, run: JournalEvent[], streamId: string): void {
    // TAL-3597: once per turn; an earlier turn's partial with the same text is another row.
    if (s.messages.some((m) => m._partial && m._turn_id === streamId)) return
    const { text, reasoning } = this.registry.liveText.get(streamId) ?? { text: '', reasoning: '' }
    const calls = this.registry.liveToolCalls.get(streamId) ?? []
    const { rows } = journalOutputRows(run, streamId, { text, reasoning, calls })
    if (rows.length) { s.messages.push(...rows); return }
    const partial = buildPartialMessage(text, reasoning, calls, this.deps.now())
    if (partial) s.messages.push({ ...partial, _turn_id: streamId })
  }

  /**
   * Python `_emit_cancel_event`: the terminal frame carries the settled session so tabs can render the partial without a
   * reload. TAL-364: no copy — clients show their one localized status for the `cancelled` outcome. TAL-1628: the server's
   * shutdown ends the turn with an interrupted `apperror` instead, so no client shows it as the user's Stop.
   */
  private async stopFrame(sessionId: string | null, streamId: string, unstopped?: ShutdownNotice): Promise<[string, Record<string, unknown>]> {
    let snapshot: Record<string, unknown> | null = null
    if (sessionId) try { snapshot = (await this.publicTerminalSession((await this.deps.store.get(sessionId)), streamId)) } catch { snapshot = null }
    const context = { ...(sessionId ? { session_id: sessionId } : {}), ...(snapshot ? { session: snapshot } : {}) }
    const shutdown = this.shutdownStops.get(streamId)
    // TAL-2313: a worker that lost the session without a Stop ends interrupted with `unstopped`'s notice.
    const notice = shutdown ?? (this.registry.cancelled.has(streamId) ? undefined : unstopped)
    if (notice) {
      const withdrawn = shutdown && sessionId ? this.deps.pending.approvalPending(sessionId).withdrawn : null
      return ['apperror', { type: 'interrupted', terminal_state: 'interrupted', message: `${notice.summary}.`, hint: notice.hint, ...(withdrawn ? { withdrawn } : {}), ...context }]
    }
    return ['cancel', { type: 'cancelled', status: 'cancelled', terminal_state: 'cancelled', ...context }]
  }

  /**
   * Python `_finalize_cancelled_turn`/`_persist_cancelled_turn`: only while this stream still owns writeback. TAL-364: the
   * turn's model context keeps what the Agent had captured (`checkpoint`, its canonical transcript) and the prose that
   * streamed, so the next request continues from it; the terminal row carries the outcome and no copy. TAL-739: never the
   * Agent's max-iterations `summaryRequest`.
   */
  private async finalizeCancelled(s: Session, streamId: string, ephemeral: boolean | undefined, checkpoint: AgentRows | null = null, summaryRequest = ''): Promise<boolean> {
    if (this.registry.writebackOwners.get(s.session_id) !== streamId) return false
    let current: Session = s
    try { current = (await this.deps.store.get(s.session_id)) } catch { return false }
    // TAL-921: one state.db read builds the context and settles the turn. TAL-1162: it runs on the state.db worker, before
    // any gate below decides.
    const read = await this.deps.service().settlementRead(current)
    // Only while the turn is unsettled: the worker's pass after a settled Stop must not hold the next prompt back.
    const run = !ephemeral && current.active_stream_id === streamId ? await this.runEvents(s.session_id, streamId) : []
    if (this.registry.writebackOwners.get(s.session_id) !== streamId) return false
    if (current.active_stream_id !== null && current.active_stream_id !== streamId) return false
    if (ephemeral) {
      try { await this.deps.store.delete(current.session_id, { tombstone: false }) } catch { /* ignore */ }
      this.deps.store.sessions.delete(current.session_id)
      this.noteDrainOutcome(streamId, 'saved')
      return true
    }
    const stop = this.stopContexts.get(streamId)
    const canonical = stop !== undefined && checkpoint !== null && promptedTurn(checkpoint.rows, stop.historyLength, checkpoint.index) !== null
    // TAL-460: a background turn stops quietly: its prompt and model context are kept, but no partial and no Stop row,
    // and its first settlement is final.
    const quiet = this.registry.activeRuns.get(streamId)?.origin === 'background'
    let checkpointed: boolean | undefined
    let ended = false
    const settled = await this.deps.store.settle(current, (s) => {
      if (s.active_stream_id !== null && s.active_stream_id !== streamId) return false
      checkpointed ??= stop?.checkpointed ?? false
      ended = s.active_stream_id === streamId
      if (ended) this.settleStop(s, streamId, run, read, checkpoint, summaryRequest, quiet)
      else {
        // Already settled: a turn that completed first keeps its outcome. The worker's canonical result can arrive after
        // cancel() settled without a checkpoint (the interrupt reply failed or timed out): it replaces this stream's
        // context and never adds a second Stop row. A settlement that already had one keeps it, so work the Agent
        // finished after the Stop stays out.
        if (!checkpoint || (!quiet && !s.messages.some((m) => isCancelMarker(m) && m._turn_id === streamId))) return false
        const late = !quiet && canonical && !checkpointed ? this.unsettledContext(streamId, checkpoint, read, summaryRequest) : null
        if (late) s.context_messages = dedupeContext(late)
        // TAL-493: the worker's rows committed after the first settlement are covered by what it reports; others are kept.
        this.settleStateDb(s, streamId, checkpoint.rows, { read })
      }
      if (canonical) stop.checkpointed = true
      this.noteDrainOutcome(streamId, 'failed')
      return true
    }, { onSaved: () => { this.noteDrainOutcome(streamId, 'saved') } })
    if (!settled) return !ended
    if (!ended) return true
    void this.deps.syncUsage?.(settled, str(settled.model) || null)
    this.deps.pending.clearApprovals(settled.session_id)
    this.deps.pending.clearClarifies(settled.session_id)
    this.deps.events.publish('session_cancel', { profile: settled.profile, sessionId: settled.session_id, streamId })
    return true
  }

  private settleStop(s: Session, streamId: string, run: JournalEvent[], read: StateDbSettlementRead, checkpoint: AgentRows | null, summaryRequest: string, quiet: boolean): void {
    const stop = this.stopContexts.get(streamId)
    if (stop?.startReadPending) {
      // TAL-1162: the Stop landed before the turn's starting read did, so the Agent never ran: every row this later read
      // holds predates the turn, and the context the turn would have started from keeps them. No row is its own work.
      const { previousContext, apiHistory } = this.turnHistory(s, streamId, read.rows)
      Object.assign(stop, { previousContext, historyLength: apiHistory.length, startReadPending: false })
    }
    const startedAt = s.pending_started_at
    this.materializePendingUserTurn(s, streamId)
    const context = this.unsettledContext(streamId, checkpoint, read, summaryRequest)
    if (context) s.context_messages = dedupeContext(context)
    clearPendingTurn(s)
    if (!quiet) {
      this.appendPartialRows(s, run, streamId)
      // TAL-1628: the server's shutdown ends the turn as interrupted. TAL-2270: its row shows as a Talaria activity.
      const notice = this.shutdownStops.get(streamId)
      if (notice) {
        const messageId = randomUUID()
        recordTalariaActivity(s, `message:${messageId}`, { ...talariaActivity('web_interrupted', notice.summary), details: notice.hint })
        s.messages.push({ role: 'assistant', message_id: messageId, content: `**Interrupted:** ${notice.summary}.`, _error: true, _terminal_state: 'interrupted', timestamp: Math.trunc(this.deps.now()), _turn_id: streamId })
      } else s.messages.push({ role: 'assistant', content: '', _error: true, _terminal_state: 'cancelled', timestamp: Math.trunc(this.deps.now()), _turn_id: streamId })
    }
    this.keepLiveState(s, streamId)
    this.persistConsumedSteers(s, streamId, startedAt, this.deps.now())
    this.stampTurnFiles(s, streamId)
    this.settleStateDb(s, streamId, checkpoint?.rows ?? null, { read })
  }

  /** Push a frame onto the session's live chat stream from outside the turn (Python gateway notify callbacks). */
  private async emitToSession(sessionId: string, event: string, data: Record<string, unknown>): Promise<void> {
    await this.sessionPuts.get(sessionId)?.(event, data)
  }

  /** TAL-397: a turn that ends without its result keeps what the live stream already showed: counters and todo list. */
  private keepLiveState(s: Session, streamId: string): void {
    const usage = this.liveUsage.get(streamId)
    if (usage) Object.assign(s, usage)
    const todos = this.liveTodos.get(streamId)
    // TAL-1121: the turn id lets a later history cut tell whether this turn's rows survived it.
    if (todos) s.extra[UNSETTLED_TODO_KEY] = { ...todos, turn_id: streamId }
  }

  private async teardown(sessionId: string, streamId: string): Promise<void> {
    this.runStatuses.delete(streamId)
    this.liveUsage.delete(streamId)
    this.compressionSpans.delete(streamId)
    this.liveTodos.delete(streamId)
    await this.stopTerminalWrites.get(streamId)
    const writer = this.writers.get(streamId)
    if (writer) { try { (await writer.close()) } catch { /* ignore */ } this.writers.delete(streamId) }
    this.abortControllers.delete(streamId)
    this.interrupts.delete(streamId)
    // ponytail: an unsaved settlement (TAL-3600) that has to be applied again after this keeps its reply and its rows from
    // the journal, without steer rows and file counts; hold these maps until it is saved if that double fault ever shows.
    this.stopContexts.delete(streamId)
    this.steers.delete(streamId)
    this.consumedSteers.delete(streamId)
    this.turnBases.delete(streamId)
    this.lastCompletedTool.delete(streamId)
    this.outputs.delete(streamId)
    this.liveGroups.delete(streamId)
    this.settledStreams.delete(streamId)
    this.stopTerminals.delete(streamId)
    this.stopTerminalWrites.delete(streamId)
    this.failureSettlers.delete(streamId)
    this.shutdownStops.delete(streamId)
    this.registry.retire(streamId, this.deps.now())
    this.registry.forgetOwner(streamId)
    this.registry.clearWritebackOwnerIfOwned(sessionId, streamId)
    // Admission was released before the title work, so a successor turn may already own the session and have parked
    // its own prompts: only the stream that still owns the session clears them.
    const successor = this.registry.activeRunStreamForSession(sessionId)
    if (!successor || successor === streamId) {
      this.sessionPuts.delete(sessionId)
      this.deps.pending.clearApprovals(sessionId)
      this.deps.pending.clearClarifies(sessionId)
      for (const key of this.approvalTells.keys()) if (key.startsWith(approvalTellKey(sessionId, ''))) this.approvalTells.delete(key)
    }
    try { this.deps.onTurnEnd?.(sessionId) } catch { /* best effort */ }
  }

  /** Journal files with a live writer (retention must leave them alone). */


  // ── title ────────────────────────────────────────────────────────────────

  /** Python `_generate_llm_session_title_via_aux`: aux-route statuses (`llm_aux`, `llm_aux_retry`, `llm_*_aux`). */
  private async llmTitle(s: Session, userText: string, assistantText: string, warm = true): Promise<{ title: string; status: string; rawPreview: string }> {
    const sidecar = this.deps.sidecar()
    if (!sidecar) return { title: '', status: 'llm_error_aux', rawPreview: '' }
    const service = this.deps.service()
    if (warm) await service.deps.warmSessionModelRepair?.(s.profile)
    const [model, provider] = service.turnModel(s)
    const [qa, prompts] = titlePrompts(userText, assistantText)
    const source = [...s.messages, ...s.context_messages, ...await service.stateDbRows(s)]
    let status = 'llm_error_aux'
    for (const [idx, prompt] of prompts.entries()) {
      if ((await this.deps.service().isReadOnly(s))) return { title: '', status: 'read_only', rawPreview: '' }
      let raw = ''
      try {
        const result = await sidecar.call('aux.complete', {
          profile_home: this.deps.profileHome(s.profile), task: 'title_generation',
          messages: withDataUseRequirements([{ role: 'system', content: prompt }, { role: 'user', content: qa }], source), max_tokens: 64,
          main_runtime: { model: model ?? '', provider }, main_fallback: true,
        })
        raw = str(result.text)
      } catch (error) {
        // TAL-1024: the condition only; the error text can carry the provider's response.
        this.deps.log(`[webui] title generation failed for ${s.session_id}: ${error instanceof SidecarError ? error.condition : (error as Error).name}`)
        status = 'llm_error_aux'
        continue
      }
      if (!raw) { status = 'llm_empty_aux'; continue }
      const title = sanitizeGeneratedTitle(raw, userText, assistantText)
      if (!title) return { title: '', status: 'llm_invalid_aux', rawPreview: raw.slice(0, 120) }
      if (titleLanguageMismatch(userText, title)) return { title: '', status: 'llm_language_mismatch_aux', rawPreview: raw.slice(0, 120) }
      return { title, status: idx === 0 ? 'llm_aux' : 'llm_aux_retry', rawPreview: '' }
    }
    return { title: '', status, rawPreview: '' }
  }

  /**
   * TAL-902: `/refine [focus]` starts the Agent's memory/skill review of the chat's model context on its agent
   * (`chat.refine`, the agent a turn would build); no turn starts. Without a chat, while a turn runs, or before anything
   * was said it answers with the Agent's wording instead.
   */
  async refine(s: Session | null, focus: string): Promise<string> {
    if (!s) return 'Nothing to refine yet — send a message first.'
    const context = await this.deps.service().readModelContext(s)
    if (s.active_stream_id) return 'Agent is running — wait for the turn to finish, then /refine.'
    const messages = sanitizeMessagesForApi(context, { preserveApiContent: true, issuedReasoningSince: s.reasoning_replay_from })
    if (!messages.length) return 'Nothing to refine yet — the conversation is empty.'
    // Like a turn: no agent is built in a profile whose home is going away.
    if (this.deps.profileDeleting?.(s.profile ?? null)) throw new HttpFailure(409, `Profile '${str(s.profile)}' is being deleted.`)
    const sidecar = this.deps.sidecar()
    if (!sidecar) throw new SidecarError('The Agent sidecar is not running; /refine is unavailable until it starts.', { condition: 'sidecar_unavailable' })
    const [model, provider] = this.deps.service().turnModel(s)
    const cfg = (await this.deps.profileConfig?.(s.profile ?? null)) ?? {}
    await this.deps.service().assertWritable(s)
    const supportedEfforts = await this.turnSupportedEfforts(sidecar, this.deps.profileHome(s.profile), cfg, model, provider, s.reasoning_effort)
    return (await sidecar.call('chat.refine', {
      profile_home: this.deps.profileHome(s.profile), session_id: s.session_id, messages, focus, model: model ?? '', model_provider: provider,
      enabled_toolsets: this.deps.toolsetsFor(s), ...agentBuildParams(cfg, 'webui', model, provider, this.deps.env ?? {}, s, supportedEfforts),
      ...this.agentWorkspace(s, (await this.deps.service().turnWorkspace(s))),
    }, { timeoutMs: 120_000 })).output
  }

  /** TAL-3247: `persistent` is route-gated; confirm the turn's route offers it before sending `reasoning_config`, failing closed otherwise. */
  private async turnSupportedEfforts(sidecar: SidecarLike, profileHome: string, cfg: Config, model: string | null, provider: string | null, chosen: string | null): Promise<string[]> {
    if (effectiveReasoningEffort(cfg, chosen).trim().toLowerCase() !== PERSISTENT_REASONING_EFFORT) return []
    const route = resolvedReasoningRoute(cfg, { model, provider })
    if (!route.model) return []
    try {
      return (await sidecar.call('models.reasoning_efforts', {
        profile_home: profileHome,
        model: route.model,
        provider: route.provider,
        ...(route.baseUrl ? { base_url: route.baseUrl } : {}),
      })).efforts
    } catch { return [] }
  }

  /**
   * TAL-903: the workspace a session's agent is built at, and whether it is a host path (the profile's terminal runs
   * locally). Only then does the Agent anchor AGENTS.md discovery and its memory provider there; `chat.start` and
   * `chat.refine` send the same pair, so the agent `/refine` builds is the one the next turn reuses.
   */
  private agentWorkspace(s: Session, workspace: string): { workspace: string; workspace_local: boolean } {
    return { workspace, workspace_local: this.deps.workspaces.profileSupportsLocalIo(s.profile) }
  }

  /**
   * TAL-2303: saves where the turn left the chat's local terminal, against the workspace it ran in, whatever the turn's
   * outcome, while the turn still owns the session; the next `chat.start` sends it back. Only a change writes, and a
   * failed write never fails the turn.
   */
  private async saveTerminalCwd(sessionId: string, streamId: string, workspace: string, cwd: string | null | undefined): Promise<void> {
    if (cwd === undefined || this.registry.writebackOwners.get(sessionId) !== streamId) return
    try {
      const s = await this.deps.store.get(sessionId)
      if (savedTerminalCwd(s, workspace) === cwd) return
      if (cwd === null) Reflect.deleteProperty(s.extra, TERMINAL_CWD_KEY)
      else s.extra[TERMINAL_CWD_KEY] = { cwd, workspace }
      await this.deps.store.save(s, { touchUpdatedAt: false })
    } catch (error) {
      this.deps.log(`[webui] terminal directory save failed for ${sessionId}: ${String(error)}`)
    }
  }

  /**
   * Python `generate_session_title_for_session`: on-demand title from the persisted transcript; never touches
   * `llm_title_generated`. An explicit regenerate runs even with `auxiliary.title_generation.enabled` off (TAL-531).
   */
  async generateTitle(s: Session, opts: { preferLatest?: boolean } = {}): Promise<{ title: string | null; status: string; rawPreview: string }> {
    const [userText, assistantText] = await titleExchange(this.deps.blobs, s.session_id, opts.preferLatest ? latestExchangeSnippets(s.messages) : firstExchangeSnippets(s.messages, { scanPastConsecutiveUsers: true }))
    if (!userText) return { title: null, status: 'empty_user_message', rawPreview: '' }
    let next = ''
    let llmStatus = 'empty_assistant_message'
    let rawPreview = ''
    if (assistantText) ({ title: next, status: llmStatus, rawPreview } = await this.llmTitle(s, userText, assistantText))
    await this.deps.service().assertWritable(s)
    if (next) return { title: next, status: llmStatus, rawPreview }
    const fallback = fallbackTitleFromExchange(userText, assistantText)
    if (fallback && !isGenericFallbackTitle(fallback)) return { title: fallback, status: `local_summary:${llmStatus}`, rawPreview }
    return { title: null, status: llmStatus || 'empty_title', rawPreview }
  }

  /**
   * TAL-591 (Python `_queue_generated_title_for_imported_session`): a CLI session a mutation claims while it still
   * carries its default title gets the background title job at once instead of after its first WebUI turn.
   */
  async titleClaimed(s: Session): Promise<void> {
    if (!looksLikeDefaultCliTitle({ title: s.title, source_tag: s.source_tag, raw_source: s.raw_source, session_source: s.session_source, source_label: s.source_label })) return
    await this.backgroundTitle(s, () => Promise.resolve(), (this.deps.autoTitleTiming?.() ?? 'both') !== 'off').catch((error: unknown) => { this.deps.log(`[webui] imported session title failed for ${s.session_id}: ${(error as Error).message}`) })
  }

  /**
   * A title job's frames. TAL-1881: a title can quote the prompt, so they mask it like session responses do; Python
   * `_put_title_status`: empty reason/title/raw_preview keys are omitted.
   */
  private titleFrames(sessionId: string, emit: (event: string, data: Record<string, unknown>) => Promise<void>): { put: (event: string, data: Record<string, unknown>) => Promise<void>; status: (status: string, reason?: string, title?: string, rawPreview?: string) => Promise<void> } {
    const put = (event: string, data: Record<string, unknown>): Promise<void> => {
      const masked = { ...data }
      for (const key of ['title', 'raw_preview']) if (typeof data[key] === 'string') masked[key] = redactString(data[key], this.deps.redactEnabled())
      return emit(event, masked)
    }
    const status = async (status: string, reason = '', title = '', rawPreview = ''): Promise<void> => {
      await put('title_status', { session_id: sessionId, status, ...(reason ? { reason } : {}), ...(title ? { title } : {}), ...(rawPreview ? { raw_preview: rawPreview } : {}) })
    }
    return { put, status }
  }

  /**
   * TAL-3130: names a new chat from the message just sent while the Agent replies (`auto_title_timing` `on_send` or
   * `both`). It reads only a first message no `pre_llm_call` hook can withhold (TAL-1885): with one loaded, or when the
   * sidecar cannot say, the post-reply pass titles the chat instead. A rename meanwhile wins. `final` (`on_send`) marks
   * the title generated, so no post-reply pass follows; otherwise the title is saved as tentative and the post-reply
   * pass refines it, on this turn or, when this one fails, the next. Resolves to the title it wrote, else null. Frames
   * go out only while `open()` holds; the saved title and sidebar event do regardless.
   */
  private async onSendTitle(s: Session, streamId: string, opts: StartTurnOptions, final: boolean, emit: (event: string, data: Record<string, unknown>) => Promise<void>, open: () => boolean): Promise<string | null> {
    const sessionId = s.session_id
    const placeholder = str(s.title).trim()
    const unnamed = (title: string, session: Session): boolean => ['Untitled', 'New Chat', ''].includes(title) || title === titleFrom([{ role: 'user', content: opts.msg }], '') || title === titleFrom(session.messages, '')
    // The turn's own checkpointed row aside, nothing was said before: this message opens the chat.
    const earlier = s.messages.filter((m) => m._turn_id !== streamId)
    if (opts.ephemeral || s.manual_title || s.llm_title_generated || countExchanges(earlier) > 0 || !unnamed(placeholder, s)) return null
    const [userText] = await titleExchange(this.deps.blobs, sessionId, sentMessageSnippets({ role: 'user', content: opts.msg, attachments: opts.attachments ?? [] }))
    const sidecar = this.deps.sidecar()
    if (!userText || !sidecar) return null
    const cfg = await this.deps.profileConfig?.(s.profile ?? null)
    if (!cfg || !titleGenerationEnabled(cfg)) return null
    const policy = await sidecar.call('chat.prompt_policy', { profile_home: this.deps.profileHome(s.profile) }).catch(() => null)
    if (policy?.pre_llm_call !== false) return null
    // Runs beside the Agent's first call, so it leaves provider discovery to admission's background warm.
    const { title: next, status: llmStatus, rawPreview } = await this.llmTitle(s, userText, '', false)
    if (!next) return null
    const current = await this.deps.store.withLock(sessionId, async () => {
      let current: Session
      try { current = await this.deps.store.get(sessionId) } catch { return null }
      const effective = str(current.title).trim()
      if (current.manual_title || current.llm_title_generated || !unnamed(effective, current) || (await this.deps.service().isReadOnly(current))) return null
      current.title = next
      if (final) markSessionTitleGenerated(current)
      else current.extra[TENTATIVE_TITLE_KEY] = next
      await this.deps.store.save(current, { touchUpdatedAt: false })
      return current
    })
    if (!current) return null
    // A tentative title is `derived` in state.db, so the refined one still replaces it there (TAL-2588, TAL-2631).
    await this.deps.syncTitle?.(current, final ? 'llm' : 'derived')
    this.deps.events.publish('title', { profile: current.profile, sessionId })
    if (open()) {
      const { put, status } = this.titleFrames(sessionId, emit)
      await status(llmStatus, llmStatus, next, rawPreview)
      if (open()) await put('title', { session_id: sessionId, title: next })
    }
    return next
  }

  /**
   * Python `_run_background_title_update` (spawned only when `_background_title_generation_inputs` is eligible).
   * TAL-3130: without `firstTitle` only the adaptive refresh runs; a tentative on-send title is refined like a placeholder.
   */
  private async backgroundTitle(s: Session, emit: (event: string, data: Record<string, unknown>) => Promise<void>, firstTitle: boolean): Promise<void> {
    const sessionId = s.session_id
    const { put, status } = this.titleFrames(sessionId, emit)
    const placeholder = str(s.title).trim()
    const invalidExisting = looksInvalidGeneratedTitle(s.title)
    // A claimed CLI session still carrying its default `<Source> Session` title is retitled like a new chat (TAL-256).
    const defaultTitle = (session: Session): boolean => looksLikeDefaultCliTitle({ title: session.title, source_tag: session.source_tag, raw_source: session.raw_source, session_source: session.session_source, source_label: session.source_label })
    const sentTitle = str(s.extra[TENTATIVE_TITLE_KEY])
    const tentative = (title: string): boolean => Boolean(sentTitle) && title === sentTitle
    const eligible = ['Untitled', 'New Chat', ''].includes(placeholder) || placeholder === titleFrom(s.messages, '') || tentative(placeholder) || invalidExisting || defaultTitle(s)
    const [userText, assistantText] = await titleExchange(this.deps.blobs, sessionId, firstExchangeSnippets(s.messages))
    // Python ran the adaptive refresh only when the first-title job was not eligible.
    if (!firstTitle || !eligible || (s.llm_title_generated && !invalidExisting) || !userText || !assistantText) { await this.refreshTitle(s, put, status); return }
    if (s.manual_title) { (await status('skipped', 'manual_title', placeholder)); return }
    // A missing config.yaml reads as `{}` (enabled); an unreadable one cannot confirm the user has not opted out.
    const cfg = await this.deps.profileConfig?.(s.profile ?? null)
    if (!cfg) { (await status('skipped', 'config_unavailable', placeholder)); return }
    if (!titleGenerationEnabled(cfg)) { (await status('skipped', 'title_generation_disabled', placeholder)); return }
    const generated = await this.llmTitle(s, userText, assistantText)
    const { status: llmStatus, rawPreview } = generated
    if (llmStatus === 'read_only') { (await status('skipped', 'read_only', placeholder)); return }
    let next = generated.title
    let source = llmStatus
    // TAL-3130: a failed refinement keeps the on-send model title, which becomes final, over a local summary.
    if (!next && tentative(placeholder)) { next = sentTitle; source = 'on_send' }
    if (!next) {
      const fallback = fallbackTitleFromExchange(userText, assistantText)
      if (fallback && !isGenericFallbackTitle(fallback)) { next = fallback; source = 'fallback' }
    }
    const fallbackReason = source === 'fallback' && llmStatus ? `local_summary:${llmStatus}` : 'local_summary'
    let current: Session = s
    try { current = (await this.deps.store.get(sessionId)) } catch {
      // A session deleted while the title prompt ran stays deleted.
      if ((await this.deps.store.backend.tombstones.has(sessionId))) return
      current = s
    }
    if ((await this.deps.service().isReadOnly(current))) { (await status('skipped', 'read_only', str(current.title).trim())); return }
    let effective = str(current.title).trim()
    let wrote = false
    if (next) {
      const stillAuto = effective === placeholder || ['Untitled', 'New Chat', ''].includes(effective) || effective === titleFrom(current.messages, '') || tentative(effective) || looksInvalidGeneratedTitle(current.title) || defaultTitle(current)
      if (current.manual_title || !stillAuto) { (await status('skipped', 'manual_title', effective)); return }
      // A refinement that matches the on-send title still makes it final.
      if (next !== effective || tentative(effective)) {
        current.title = next
        markSessionTitleGenerated(current)
        await this.deps.store.save(current, { touchUpdatedAt: false })
        // Python `sync_session_title` after generation: the state.db row follows when `sync_to_insights` is on. A local
        // summary is `derived`, so a later model title still replaces it there (TAL-2588).
        await this.deps.syncTitle?.(current, source === 'fallback' ? 'derived' : 'llm')
        this.deps.events.publish('title', { profile: current.profile, sessionId })
        effective = next
        wrote = true
      }
    }
    if (wrote) {
      await status(source, source === 'fallback' ? fallbackReason : llmStatus, effective, rawPreview)
      await put('title', { session_id: sessionId, title: effective })
    } else (await status('skipped', source || 'unchanged', effective, rawPreview))
  }

  /**
   * Python `_maybe_schedule_title_refresh` + `_run_background_title_refresh`: every N exchanges a generated title is
   * regenerated from the latest exchange; a manual title is never touched.
   */
  private async refreshTitle(s: Session, put: (event: string, data: Record<string, unknown>) => Promise<void>, status: (status: string, reason?: string, title?: string, rawPreview?: string) => Promise<void>): Promise<void> {
    const every = this.deps.titleRefreshEvery?.() ?? 0
    const exchanges = countExchanges(s.messages)
    if (every <= 0 || exchanges <= 0 || exchanges % every !== 0) return
    const [userText, assistantText] = await titleExchange(this.deps.blobs, s.session_id, latestExchangeSnippets(s.messages))
    if (!userText || !assistantText) return
    // Admission is released before title work, so an earlier turn's refresh may still be running: refreshes apply in
    // turn order and each reads the title its predecessor wrote.
    const sessionId = s.session_id
    const run = (this.titleRefreshes.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(async () => { await this.applyTitleRefresh(sessionId, s, userText, assistantText, put, status); })
    this.titleRefreshes.set(sessionId, run)
    try { await run } finally { if (this.titleRefreshes.get(sessionId) === run) this.titleRefreshes.delete(sessionId) }
  }

  private async applyTitleRefresh(sessionId: string, s: Session, userText: string, assistantText: string, put: (event: string, data: Record<string, unknown>) => Promise<void>, status: (status: string, reason?: string, title?: string, rawPreview?: string) => Promise<void>): Promise<void> {
    const read = async (): Promise<Session> => { try { return (await this.deps.store.get(sessionId)) } catch { return s } }
    const latest = (await read())
    const placeholder = str(latest.title).trim()
    if (['Untitled', 'New Chat', ''].includes(placeholder) || latest.manual_title || !latest.llm_title_generated) return
    const cfg = await this.deps.profileConfig?.(latest.profile ?? null)
    if (!cfg || !titleGenerationEnabled(cfg)) { (await status('refresh_skipped', cfg ? 'title_generation_disabled' : 'config_unavailable', placeholder)); return }
    const { title: next, status: llmStatus, rawPreview } = await this.llmTitle(latest, userText, assistantText)
    if (!next) { (await status('refresh_skipped', llmStatus || 'empty', placeholder, rawPreview)); return }
    const normalize = (value: string): string => oneLine(value).toLowerCase()
    if (normalize(next) === normalize(placeholder)) { (await status('refresh_skipped', 'same_title', placeholder, rawPreview)); return }
    const current = (await read())
    // The user may have renamed the session while the title prompt ran.
    if (current.manual_title || str(current.title).trim() !== placeholder) { (await status('skipped', 'manual_title', str(current.title).trim())); return }
    if ((await this.deps.service().isReadOnly(current))) { (await status('refresh_skipped', 'read_only', str(current.title).trim())); return }
    current.title = next
    markSessionTitleGenerated(current)
    await this.deps.store.save(current, { touchUpdatedAt: false })
    // TAL-2631: the Agent refuses an automatic title over one of equal rank, so a refresh asks to replace the earlier one.
    await this.deps.syncTitle?.(current, 'refresh')
    this.deps.events.publish('title', { profile: current.profile, sessionId })
    await status('refreshed', llmStatus, next, rawPreview)
    await put('title', { session_id: sessionId, title: next })
  }

  // ── cancel / steer ───────────────────────────────────────────────────────

  /**
   * Python `cancel_stream`: persist the partial, mark cancelled, interrupt the Agent, release admission. `withdrawn` is the
   * `steer_withdrawn` (stopped) this Stop emitted, for the cancel response (TAL-426).
   */
  async cancel(streamId: string): Promise<{ cancelled: boolean; withdrawn: SteerWithdrawn[] }> {
    const ownerCancelled = await this.deps.service().owner?.cancel(streamId)
    if (ownerCancelled !== null && ownerCancelled !== undefined) return { cancelled: ownerCancelled, withdrawn: [] }
    // TAL-899: the user's Stop holds automatic turns, even one that lands after `done`, unless a newer turn already
    // took the session: a late or retried Stop for a turn the user followed holds nothing.
    const owner = this.registry.sessionOf(streamId)
    if (owner && this.registry.writebackOwners.get(owner) === streamId) {
      this.stopHeld.add(owner)
      try {
        const session = (await this.deps.store.get(owner))
        session.automatic_turns_stop_held = true
        await this.deps.store.save(session, { touchUpdatedAt: false })
      } catch (error) {
        this.deps.log(`[webui] WARNING: failed to persist Stop hold for session ${owner}; interrupting with the in-memory hold: ${(error as Error).message}`)
      }
    }
    return (await this.stop(streamId))
  }

  /** `shutdown` (TAL-1628): the server's drain stops the run; it ends interrupted with that notice, and a user's Stop already under way wins. */
  private async stop(streamId: string, shutdown?: ShutdownNotice): Promise<{ cancelled: boolean; withdrawn: SteerWithdrawn[] }> {
    const channel = this.registry.peek(streamId)
    const run = this.registry.activeRuns.get(streamId)
    // A run that already settled on its own has its outcome saved by its worker.
    if (!channel && !run) { this.noteDrainOutcome(streamId, 'saved', false); return { cancelled: false, withdrawn: [] } }
    // Python popped the run before its title work: a cancel that lands after `done` (while the title prompts still run)
    // is not a cancellation, so it neither journals a `cancel` frame nor marks the completed run interrupted.
    if (!run && this.settledStreams.has(streamId)) { this.noteDrainOutcome(streamId, 'saved', false); return { cancelled: false, withdrawn: [] } }
    const sessionId = this.registry.sessionOf(streamId)
    if (shutdown && !this.registry.cancelled.has(streamId)) this.shutdownStops.set(streamId, shutdown)
    this.registry.cancelled.add(streamId)
    if (sessionId) this.deps.pending.withdrawTurnPrompts(sessionId, this.shutdownStops.has(streamId))
    if (run) { run.phase = 'cancelling'; run.cancelled_at = this.deps.now() }
    // Python `_finalize_webui_steers` drained the Agent's pending steer text at cancel time: the interrupt reply
    // carries it so queued steers settle as consumed / leftover before the terminal row.
    // A duplicate Stop (another tab, a retried request) shares the first interrupt: its snapshot is the boundary, and a
    // later interrupt finds the run already unwinding.
    let interrupt = this.interrupts.get(streamId)
    if (!interrupt) {
      const sidecar = this.deps.sidecar()
      interrupt = sidecar ? sidecar.call('chat.interrupt', { stream_id: streamId }, { timeoutMs: shutdown ? SHUTDOWN_INTERRUPT_TIMEOUT_MS : 5_000 }).catch(() => null) : Promise.resolve(null)
      this.interrupts.set(streamId, interrupt)
    }
    // Taken before the run can settle on its own, so whichever of it and this Stop ends the turn leaves none behind.
    const instructions = sessionId ? await this.withdrawInstructions(sessionId, streamId) : []
    const reply = await interrupt
    await this.countTurnFiles(streamId)
    const leftover = str(reply?.pending_steer)
    const checkpoint = reply?.checkpoint ? { rows: reply.checkpoint, index: reply.current_turn_index } : null
    // Settle the steers first so the persisted cancel carries every consumed one.
    // TAL-424: a Stop withdraws the steers the Agent never took, with their text, and starts nothing after.
    await this.steerRewrites.get(streamId)
    const steerEvents = (this.steers.get(streamId) ?? []).length ? this.finalizeSteers(streamId, leftover, 'stopped').events : []
    if (sessionId) {
      let current: Session | null = null
      try { current = (await this.deps.store.get(sessionId)) } catch { current = null }
      if (current?.active_stream_id === streamId) {
        if (await this.finalizeCancelled(current, streamId, run?.ephemeral, checkpoint, str(reply?.max_iterations_summary_request))) this.noteDrainOutcome(streamId, 'saved', false)
      } else if (current) this.noteDrainOutcome(streamId, 'saved', false)
    } else this.noteDrainOutcome(streamId, 'saved', false)
    // TAL-1841: the cancel frame below follows the turn's outcome write.
    await this.failureSettlers.get(streamId)?.()
    // The worker may already have written its terminal row while the interrupt was in flight; the stream is then
    // gone from the registry and this path must not add a second one.
    if (channel && this.registry.streams.has(streamId) && !this.stopTerminals.has(streamId)) {
      this.stopTerminals.add(streamId)
      const writer = this.writers.get(streamId) ?? null
      const emit = async (event: string, data: Record<string, unknown>): Promise<void> => {
        let eventId: string | null = null
        if (writer) { try { eventId = (await writer.appendSseEvent(event, data)).event_id } catch { eventId = null } }
        channel.put([event, data, eventId])
      }
      // A worker that sees the Stop before the Agent starts unwinds now; its teardown must not close the journal under
      // these rows, or the cancel this request answers never replays.
      const writes = (async () => {
        for (const [event, data] of steerEvents) (await emit(event, data))
        this.runStatuses.delete(streamId)
        await emit('run_status', { session_id: sessionId, status: null })
        await emit(...(await this.stopFrame(sessionId, streamId)))
        this.registry.streams.delete(streamId)
        this.registry.liveIds.delete(streamId)
      })()
      this.stopTerminalWrites.set(streamId, writes.catch(() => undefined))
      await writes
    }
    this.abortControllers.get(streamId)?.abort()
    const withdrawn = [...instructions, ...steerEvents].filter(([event]) => event === 'steer_withdrawn').map(([, data]) => data as SteerWithdrawn)
    return { cancelled: true, withdrawn }
  }

  /**
   * TAL-460: a user's message never joins a background turn. That turn stops quietly (`finalizeCancelled`) and its worker
   * unwinds before the user's turn is admitted, so two Agent runs never share the session. A user already speaking
   * when a spoken result arrives hears it after their own reply, so let that result finish unless Stop interrupted it.
   * True when the session must be reread after a background turn.
   */
  async yieldBackgroundTurn(sessionId: string, spoken = false): Promise<boolean> {
    const streamId = this.registry.activeRunStreamForSession(sessionId)
    const active = streamId ? this.registry.activeRuns.get(streamId) : undefined
    if (!streamId || active?.origin !== 'background') return false
    if (spoken && active.voiceTurn) {
      await this.finished(streamId)
      return true
    }
    await this.stop(streamId)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([this.workers.get(streamId), new Promise((resolve) => { timer = setTimeout(resolve, BACKGROUND_UNWIND_WAIT_MS) })])
    clearTimeout(timer)
    return true
  }

  /**
   * TAL-3596: runs `deliver` once for a steer id. A repeat gets the first answer, also while it is under way, and after a
   * restart the row the steer left answers. A steer that was refused delivered nothing, so its repeat is tried again.
   */
  steerOnce(sessionId: string, steerId: string, deliver: () => Promise<SteerResponse>): Promise<SteerResponse> {
    const key = `${sessionId}\n${steerId}`
    const first = this.steerAnswers.get(key)
    if (first) return first
    const answer = this.savedSteer(sessionId, steerId).then((saved) => saved ?? deliver())
    keepRecent(this.steerAnswers, key, answer, STEER_ANSWERS_KEPT)
    const forget = (): void => { if (this.steerAnswers.get(key) === answer) this.steerAnswers.delete(key) }
    answer.then((r) => { if (!r.accepted && r.outcome_unknown !== true) forget() }, forget)
    return answer
  }

  private async savedSteer(sessionId: string, steerId: string): Promise<SteerResponse | null> {
    let s: Session
    try { s = await this.deps.store.get(sessionId) } catch { return null }
    const turnId = admittedTurn(s, steerId) ?? s.messages.find((m) => isDict(m._steer) && m._steer.steer_id === steerId)?._turn_id
    if (!turnId) return null
    // The steer that took over a background turn is itself a start, and its answer carries that start's.
    const started = activeRequestId(s) === steerId || s.messages.some((m) => m.request_id === steerId)
      ? await this.repeatedStart(await this.deps.service().clearStaleStreamState(s), steerId) : null
    return { accepted: true, fallback: null, stream_id: str(turnId), steer_id: steerId, ...(started ? { started_turn: { ...started } } : {}) }
  }

  async steer(sessionId: string, text: string, displayText: string, steerId: string, activity?: import('@maudecode/talaria-web-contracts').TalariaActivity): Promise<Record<string, unknown>> {
    let s: Session | null = null
    try { s = (await this.deps.store.get(sessionId, { metadataOnly: true })) } catch { s = null }
    const activeStreamId = s?.active_stream_id ?? null
    // Python: an unknown session has no live worker and no cached agent, so the lookup order yields `no_cached_agent`
    // (200) before `session_not_found` is ever reachable. A known idle session keeps its cached agent → `not_running`.
    if (!s) return { accepted: false, fallback: 'no_cached_agent', stream_id: null }
    if (!activeStreamId) return { accepted: false, fallback: 'not_running', stream_id: null }
    if (!this.registry.liveIds.has(activeStreamId)) return { accepted: false, fallback: 'stream_dead', stream_id: null }
    const sidecar = this.deps.sidecar()
    if (!sidecar) return { accepted: false, fallback: 'no_cached_agent', stream_id: null }
    // Register provisionally before the RPC: the Agent may apply the steer and finish the turn before the steer
    // reply arrives, and the turn's finalisation must then already see the record. A rejection removes it again.
    return this.withSteerChain(activeStreamId, sessionId, () => this.steerInto(sidecar, sessionId, activeStreamId, text, displayText, steerId, activity))
  }

  private async steerInto(sidecar: SidecarLike, sessionId: string, activeStreamId: string, text: string, displayText: string, steerId: string, activity?: import('@maudecode/talaria-web-contracts').TalariaActivity): Promise<Record<string, unknown>> {
    if (activity) {
      const session = await this.deps.store.get(sessionId)
      recordTalariaActivity(session, `steer:${steerId}`, activity)
      await this.deps.store.save(session)
    }
    const record: SteerRecord = { steer_id: steerId, session_id: sessionId, stream_id: activeStreamId, text, display_text: activity?.summary || displayText || text, created_at: this.deps.now(), state: 'pending', ...(activity ? { talariaActivity: activity } : {}) }
    const records = this.steers.get(activeStreamId) ?? []
    records.push(record)
    this.steers.set(activeStreamId, records)
    const withdraw = (): void => {
      const current = this.steers.get(activeStreamId)
      if (!current) return
      const index = current.indexOf(record)
      if (index >= 0) current.splice(index, 1)
      if (!current.length) this.steers.delete(activeStreamId)
    }
    let result: { accepted: boolean; fallback?: string | null | undefined }
    try {
      result = await sidecar.call('chat.steer', { stream_id: activeStreamId, text })
    } catch {
      withdraw()
      return { accepted: false, fallback: 'steer_error', stream_id: activeStreamId, outcome_unknown: true }
    }
    // An accepted steer whose turn finalised while the reply was in flight was already reported by that finalisation.
    if (!result.accepted) withdraw()
    else {
      // TAL-424: every client shows it until the Agent takes it (unless it already did while the reply was in flight).
      if (this.steers.get(activeStreamId)?.includes(record)) (await this.emitToSession(sessionId, 'steer_pending', this.pendingSteerView(record)))
    }
    return { accepted: result.accepted, fallback: result.accepted ? null : (result.fallback ?? 'not_running'), stream_id: activeStreamId, steer_id: steerId }
  }

  /** Python `_webui_steer_events_before` for terminal frames: cancel/apperror flush consumed steers and leftovers first. */
  private takeSteerEventsBefore(streamId: string, event: string): SteerFrame[] {
    if (event !== 'cancel' && event !== 'apperror') return []
    if (!(this.steers.get(streamId) ?? []).length) return []
    return this.finalizeSteers(streamId, '', 'stopped').events
  }

  /** Python `_pending_webui_steer_suffix_start`: the pending text is the newline-joined tail of the records; earlier ones are consumed. */
  private static pendingSteerSuffixStart(records: SteerRecord[], pendingText: string): number | null {
    if (!pendingText) return records.length
    for (let start = 0; start <= records.length; start += 1) {
      const suffix = records.slice(start).map((r) => r.text).join('\n')
      if (suffix && (pendingText === suffix || pendingText.endsWith(`\n${suffix}`))) return start
    }
    return null
  }

  /** `joined`: the Agent took it with the steer before it, as one row. */
  private consumedSteerPayload(record: SteerRecord, opts: { redirected?: boolean; joined?: boolean | undefined } = {}): Record<string, unknown> {
    const consumedAt = this.deps.now()
    const afterToolCallId = this.lastCompletedTool.get(record.stream_id) ?? null
    const consumed = this.consumedSteers.get(record.stream_id) ?? []
    let after = afterToolCallId && !opts.redirected ? `${TOOL_PLACE}${afterToolCallId}` : this.outputs.get(record.stream_id)?.last() ?? promptMessageId(record.stream_id)
    // Steers taken at one point follow each other.
    for (const c of consumed) if (c.after_message_id === after) after = `steer:${c.steer_id}`
    if (!consumed.some((c) => c.steer_id === record.steer_id)) {
      consumed.push({ steer_id: record.steer_id, text: record.display_text || record.text, submitted_at: record.created_at, consumed_at: consumedAt, after_message_id: after, after_tool_call_id: afterToolCallId, ...(opts.redirected ? { redirected: true } : {}), ...(opts.joined ? { joined: true } : {}) })
      this.consumedSteers.set(record.stream_id, consumed)
    }
    return { steer_id: record.steer_id, session_id: record.session_id, stream_id: record.stream_id, display_text: record.display_text, created_at: record.created_at, ...(record.talariaActivity ? { talaria_activity: record.talariaActivity } : { agent_text: record.text }), text: record.display_text || record.text, consumed_at: consumedAt, after_message_id: after, after_tool_call_id: afterToolCallId }
  }

  /**
   * Consumed steers become display-only `_steer` user rows at the place they were given when the Agent took them
   * (`after_message_id`), in consumption order, each with the phase it ended. Returns where the last phase starts. Replaces the turn's earlier placement, so the
   * mid-turn save and the terminal one agree. Leftover steers are not persisted.
   */
  private placeConsumedSteers(s: Session, streamId: string, startedAt: number | null): number | null {
    const steers = this.consumedSteers.get(streamId) ?? []
    if (!steers.length) return null
    s.messages = s.messages.filter((m) => !(m._steer && m._turn_id === streamId))
    const recorded = recordedSteers(s.messages.filter((m) => m._turn_id === streamId), steers)
    let boundary = typeof startedAt === 'number' && startedAt > 0 ? startedAt : steers[0]!.submitted_at
    for (const steer of steers) {
      const row: Message = {
        role: 'user', content: steer.text, message_id: `steer:${steer.steer_id}`, timestamp: steer.consumed_at, _turn_id: streamId,
        _steer: { steer_id: steer.steer_id, submitted_at: steer.submitted_at, consumed_at: steer.consumed_at, after_message_id: steer.after_message_id, phase_duration: roundDuration(steer.consumed_at - boundary) },
      }
      const agentRow = s.messages.indexOf(recorded.get(steer)!)
      if (agentRow < 0) insertSteerRow(s.messages, row, steer.after_tool_call_id)
      else s.messages[agentRow] = row
      boundary = steer.consumed_at
    }
    return boundary
  }

  /** A steer is saved as it enters the stream, so a reload mid-turn already has it; the terminal save re-places it. */
  private saveConsumedSteers(sessionId: string, streamId: string): Promise<void> {
    return this.deps.store.withLock(sessionId, async () => {
      let s: Session
      try { s = (await this.deps.store.get(sessionId)) } catch { return }
      if (s.active_stream_id !== streamId || this.placeConsumedSteers(s, streamId, s.pending_started_at) === null) return
      try { (await this.deps.store.save(s, { touchUpdatedAt: false })) } catch (error) {
        this.deps.log(`[webui] WARNING: failed to save consumed steer for ${sessionId}: ${(error as Error).message}`)
      }
    })
  }

  /**
   * TAL-2637: once the turn's Agent has stopped, counts each file its calls touched (the live calls, which a failed or
   * stopped turn's partial snapshot keeps too) from the commit the turn started at to the working tree. It runs once, before
   * a settlement's gates, so no settlement waits on Git after clearing its turn. Without a base, or when the counts cannot
   * be read (the commit is gone), the record has no base, so the turn's files ship with no counts and are not diffable.
   */
  private countTurnFiles(streamId: string): Promise<void> {
    const started = this.turnBases.get(streamId)
    if (!started) return Promise.resolve()
    started.counting ??= (async () => {
      let { base } = started
      let counts: TurnFilesRecord['counts'] = []
      const paths = turnFileChanges((this.registry.liveToolCalls.get(streamId) ?? []).map((call) => ({ tool: { name: str(call.name), args: call.args } }))).map((change) => change.path)
      if (base && paths.length && this.deps.git) {
        try {
          counts = [...(await this.deps.git.turnFileStats(started.workspace, base, paths))].map(([path, count]) => [path, count.additions, count.deletions])
        } catch (error) {
          this.deps.log(`[webui] WARNING: turn file counts failed for ${streamId}: ${(error as Error).message}`)
          base = null
        }
      }
      started.record = { base_revision: base, counts }
    })()
    return started.counting
  }

  /** TAL-2637: the settling turn's reply row takes its file count, which its scene ships on `file_changes`. */
  private stampTurnFiles(s: Session, streamId: string): void {
    const record = this.turnBases.get(streamId)?.record
    const reply = record ? turnReplyRow(s.messages, streamId) : null
    if (reply) reply._turn_files = record
  }

  /** Terminal placement: the turn's rows are final now, and its last reply carries the final phase. */
  private persistConsumedSteers(s: Session, streamId: string, startedAt: number | null, endedAt: number): void {
    const boundary = this.placeConsumedSteers(s, streamId, startedAt)
    if (boundary === null) return
    const last = s.messages.findLast((m) => m.role === 'assistant' && m._turn_id === streamId)
    if (last) last._final_phase_duration = roundDuration(endedAt - boundary)
  }

  /**
   * Python `_take_consumed_webui_steers` (live, `keepLeftovers`) and `_finalize_webui_steers` (terminal): records the
   * Agent no longer holds pending are consumed; at the end the still-pending tail is reported as leftovers.
   */
  private takeConsumedSteers(streamId: string, pendingText: string, opts: { keepLeftovers?: boolean } = {}): Record<string, unknown>[] {
    const records = this.steers.get(streamId) ?? []
    const start = TurnRunner.pendingSteerSuffixStart(records, pendingText)
    if (opts.keepLeftovers) {
      if (start === null || start <= 0) return []
      const consumed = records.splice(0, start)
      return consumed.map((r, i) => this.consumedSteerPayload(r, { joined: i > 0 }))
    }
    this.steers.delete(streamId)
    if (start === null) return []
    return records.slice(0, start).map((r, i) => this.consumedSteerPayload(r, { joined: i > 0 }))
  }

  /**
   * Terminal steer bookkeeping: the records the Agent no longer holds are consumed. The rest it never took are withdrawn
   * with their text for the composer (`stopped`), or stay in the queue until `startSteerFollowUp` decides them (TAL-3603),
   * where a Stop that lands first still finds them. `unmatched` is pending text that is another surface's.
   */
  private finalizeSteers(streamId: string, leftoverText: string, mode: 'stopped' | 'followup'): { events: SteerFrame[]; unmatched: string } {
    const records = this.steers.get(streamId) ?? []
    this.steers.delete(streamId)
    const untaken = records.findIndex((r) => r.untaken)
    // Text that ends with none of these steers is another surface's: the Agent took every one of them.
    const start = untaken >= 0 ? untaken : TurnRunner.pendingSteerSuffixStart(records, leftoverText) ?? records.length
    const left = records.slice(start)
    const matched = left.map((r) => r.text).join('\n')
    const unmatched = matched ? leftoverText.slice(0, leftoverText.length - matched.length).replace(/\n+$/, '') : leftoverText
    const events: SteerFrame[] = records.slice(0, start).map((r, i) => ['steer_consumed', this.consumedSteerPayload(r, { joined: i > 0 })])
    if (mode === 'followup') {
      for (const r of left) r.untaken = true
      if (left.length) this.steers.set(streamId, left)
      return { events, unmatched }
    }
    for (const r of left) events.push(['steer_withdrawn', { steer_id: r.steer_id, reason: 'stopped', text: r.display_text }])
    if (unmatched) events.push(['steer_withdrawn', { steer_id: null, reason: 'stopped', text: unmatched }])
    return { events, unmatched: '' }
  }

  /**
   * TAL-424: the steers a finished turn never took go on as one follow-up turn, sent once by the server for every client.
   * Should another turn already hold the session, they steer into that one instead. Returns the frames that tell clients
   * what became of each (TAL-3603): sent on as `followup`, or `stopped` with its text for the composer when it was refused.
   */
  private startSteerFollowUp(sessionId: string, streamId: string | null, unmatched = ''): Promise<SteerFrame[]> {
    return this.inChain(`follow-up:${sessionId}`, () => this.sendFollowUps(sessionId, streamId, unmatched))
  }

  private async sendFollowUps(sessionId: string, streamId: string | null, unmatched: string): Promise<SteerFrame[]> {
    const left = streamId ? this.steers.get(streamId) ?? [] : []
    const queued = await this.deps.store.get(sessionId).then(queuedInstructions, () => [])
    const entries: FollowUpMessage[] = []
    const texts: FollowUpMessage[] = [
      ...queued.map((instruction) => ({ text: instruction.text, steers: [instruction], ...(instruction.server_owner ? {} : { workspaceServerOwner: false as const }) })),
      ...(unmatched ? [{ text: unmatched, steers: [{ steer_id: null, text: unmatched }] }] : []),
      ...left.map((r) => ({ text: r.text, steers: [{ steer_id: r.steer_id, text: r.display_text }], activity: r.talariaActivity })),
    ]
    for (const next of texts) {
      const last = entries.at(-1)
      if (last && !last.activity && !next.activity && last.workspaceServerOwner === next.workspaceServerOwner) entries[entries.length - 1] = { ...last, text: `${last.text}\n${next.text}`, steers: [...last.steers, ...next.steers] }
      else entries.push(next)
    }
    const frames: SteerFrame[] = []
    const returned = new Set<string | null>()
    for (const entry of entries) {
      const refusal = await this.sendFollowUp(sessionId, entry).catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
      if (refusal) this.deps.log(`[webui] WARNING: steer follow-up for ${sessionId} not started ${refusal}`)
      // Without a stream no client hears that the text comes back, so a refused instruction stays queued.
      if (refusal && !streamId) continue
      for (const steer of entry.steers) {
        if (refusal) returned.add(steer.steer_id)
        if (refusal || steer.steer_id) frames.push(['steer_withdrawn', { steer_id: steer.steer_id, reason: refusal ? 'stopped' : 'followup', text: steer.text }])
      }
    }
    if (streamId) this.steers.delete(streamId)
    // One a turn took is out of the queue with its admission.
    const back = queued.filter((instruction) => returned.has(instruction.steer_id))
    if (back.length) {
      try { await this.updateInstructions(sessionId, (kept) => kept.filter((q) => !back.some((b) => b.steer_id === q.steer_id))) } catch (error) {
        this.deps.log(`[webui] WARNING: failed to clear returned instructions for ${sessionId}: ${(error as Error).message}`)
        // Still queued, so a later turn sends them: giving the text back as well could run it twice.
        return frames.filter(([, frame]) => !back.some((b) => b.steer_id === frame.steer_id))
      }
    }
    return frames
  }

  /** Saves the session's queued instructions as `change` leaves them; rejects, with them unchanged, when the store refuses. */
  private updateInstructions(sessionId: string, change: (queued: QueuedInstruction[]) => QueuedInstruction[]): Promise<void> {
    return this.deps.store.withLock(sessionId, async () => {
      const s = await this.deps.store.get(sessionId)
      const before = queuedInstructions(s)
      const after = change(before)
      if (!before.length && !after.length) return
      setQueuedInstructions(s, after)
      try { await this.deps.store.save(s, { touchUpdatedAt: false }) } catch (error) { setQueuedInstructions(s, before); throw error }
    })
  }

  /**
   * TAL-3603: like its untaken steers, a stopped turn's queued instructions go back to the user. A server shutting down
   * keeps them: the next one sends them.
   */
  private async withdrawInstructions(sessionId: string, streamId: string): Promise<SteerFrame[]> {
    if (this.shutdownStops.has(streamId)) return []
    let taken: QueuedInstruction[] = []
    try { await this.updateInstructions(sessionId, (queued) => { taken = queued; return [] }) } catch (error) {
      this.deps.log(`[webui] WARNING: failed to withdraw instructions for ${sessionId}: ${(error as Error).message}`)
      return []
    }
    const frames = taken.map(({ steer_id, text }): SteerFrame => ['steer_withdrawn', { steer_id, reason: 'stopped', text }])
    for (const frame of frames) await this.emitToSession(sessionId, ...frame)
    return frames
  }

  /** TAL-3603: a chat read with instructions queued and no turn left to send them, as after a restart, sends them itself. */
  sendQueuedInstructions(sessionId: string): void {
    // A worker still settling its turn sends them.
    if (this.sessionPuts.has(sessionId) || this.registry.activeRunStreamForSession(sessionId)) return
    void this.startSteerFollowUp(sessionId, null)
  }

  /** Null once a turn has the text, else why none took it. */
  private async sendFollowUp(sessionId: string, entry: FollowUpMessage): Promise<string | null> {
    const s = await this.deps.store.get(sessionId)
    const steerIds = entry.steers.flatMap((steer) => steer.steer_id ?? [])
    const started = await this.startServerTurn(s, { msg: entry.text, talariaActivity: entry.activity, steerIds, workspaceServerOwner: entry.workspaceServerOwner })
    if (!started._status || started._status < 400) return null
    if (started._status !== 409 || !started.active_stream_id) return `(${String(started._status)}): ${str(started.error)}`
    const result = await this.steer(sessionId, entry.text, entry.activity?.summary ?? entry.text, `steer-${randomUUID()}`, entry.activity)
    // Its text may have landed: giving it back or sending it again could run it twice. A copy the Agent holds and never takes
    // comes back with that turn's result.
    if (result.outcome_unknown === true) this.deps.log(`[webui] WARNING: steer follow-up for ${sessionId} was not confirmed; it is not sent again`)
    else if (result.accepted !== true) return `(${str(result.fallback)})`
    try {
      const taken = await this.deps.store.get(sessionId)
      recordAdmittedIds(taken, steerIds, started.active_stream_id)
      if (steerIds.length) await this.deps.store.save(taken)
    } catch (error) { this.deps.log(`[webui] WARNING: failed to save delivered steers for ${sessionId}: ${(error as Error).message}`) }
    return null
  }

  /**
   * TAL-396 (Agent gateway `_post_turn_goal_continuation`): after every turn settles, the Agent's GoalManager judges it
   * while a goal is active and the server starts the continuation turn it asks for. Any turn counts, so a resumed or
   * persisted goal picks up from the next user message. A user turn that took the session meanwhile runs first and is
   * judged next. A stopped or failed turn never gets here, so the run ends there.
   */
  private async continueGoal(s: Session, streamId: string, put: (event: string, data: Record<string, unknown>) => Promise<void>): Promise<void> {
    const sidecar = this.deps.sidecar()
    const lastResponse = lastAnswer(s.messages)
    // The Agent never drives a goal from an empty reply.
    if (!sidecar || !lastResponse) return
    const sessionId = s.session_id
    // Only a known goal turn shows progress up front; any other turn shows nothing unless a goal turns out to be active.
    const goalTurn = this.registry.goalRelated.has(streamId)
    if (goalTurn) (await put('goal', { session_id: sessionId, state: 'evaluating', message: 'Evaluating goal progress…', message_key: 'goal_evaluating_progress' }))
    let decision: SidecarResult<'goals.evaluate'>
    try {
      // The workspace the turn ran in, unrecovered: the Agent pauses the goal rather than run its gates anywhere else.
      await this.deps.service().assertWritable(s)
      decision = await sidecar.call('goals.evaluate', { session_id: sessionId, profile_home: this.deps.profileHome(s.profile), last_response: lastResponse, user_initiated: true, workspace: str(s.workspace) || undefined })
    } catch (error) {
      this.deps.log(`[webui] WARNING: goal evaluation failed for ${sessionId}: ${(error as Error).message}`)
      if (goalTurn) (await put('goal', { session_id: sessionId, state: 'idle', decision: 'error', message: '' }))
      return
    }
    // The judgement moved the goal on (turns, park, pause, done); an inactive one only matters if a goal still shows.
    if (decision.verdict !== 'inactive' || this.goals.view(sessionId)) await this.refreshGoal(s, put)
    if (!goalTurn && decision.verdict === 'inactive') return
    const prompt = str(decision.continuation_prompt).trim()
    const proceed = decision.should_continue && Boolean(prompt)
    const status = { message: decision.message, message_key: decision.message_key, message_args: decision.message_args ?? [], decision: decision.verdict }
    if (!proceed) { (await put('goal', { session_id: sessionId, state: 'idle', ...status })); return }
    let current: Session
    try { current = (await this.deps.store.get(sessionId)) } catch { return }
    const started = (await this.startServerTurn(current, { msg: prompt, goalRelated: true }))
    // TAL-899: a Stop, even one after the answer, holds the continuation; the user's next turn is judged instead.
    if (started.held) { (await put('goal', { session_id: sessionId, state: 'idle', decision: 'held', message: '' })); return }
    await put('goal', { session_id: sessionId, state: 'continuing', ...status })
    if (started._status === 409 && started.active_stream_id) { this.registry.goalRelated.add(started.active_stream_id); return }
    if (started._status !== undefined && started._status >= 400) {
      this.deps.log(`[webui] WARNING: goal continuation for ${sessionId} not started (${String(started._status)}): ${str(started.error)}`)
      await put('goal', { session_id: sessionId, state: 'idle', decision: 'error', message: '' })
      return
    }
    await put('goal_continue', { session_id: sessionId, state: 'continuing', continuation_prompt: prompt, text: prompt, stream_id: str(started.stream_id), ...status })
  }

  /** The Agent's pending steer text settles which steers it has taken: those become `steer_consumed` and their rows. */
  private async settleConsumedSteers(sessionId: string, streamId: string, pendingText: string): Promise<void> {
    const consumed = this.takeConsumedSteers(streamId, pendingText, { keepLeftovers: true })
    // TAL-2332: a steer the Agent took ends the open activity group, as it does on the settled scene.
    if (consumed.length) this.liveGroups.get(streamId)?.close()
    for (const record of consumed) (await this.emitToSession(sessionId, 'steer_consumed', record))
    await this.saveConsumedSteers(sessionId, streamId)
  }

  /** What every client shows for a pending steer; the server decides which actions it offers. */
  private pendingSteerView(r: SteerRecord): PendingSteer {
    const open = r.state === 'pending'
    return { steer_id: r.steer_id, text: r.display_text, submitted_at: r.created_at, state: r.state, ...(r.talariaActivity ? { talaria_activity: r.talariaActivity } : {}), actions: { edit: open && !r.talariaActivity, cancel: open, send_now: open } }
  }

  /** TAL-3604: what tells the running turn's state.db rows from another writer's. */
  turnRows(streamId: string): Pick<RunningTurn, 'ownUids' | 'startId'> {
    return { ownUids: this.registry.turnRowUids.get(streamId) ?? new Set(), startId: this.stopContexts.get(streamId)?.stateDbStartId ?? null }
  }

  /** The Agent's answer covers every row committed before the call; without one, the frames still arrive. */
  async refreshTurnRows(streamId: string): Promise<void> {
    if (!this.registry.turnRowUids.has(streamId)) return
    try {
      const rows = await this.deps.sidecar()?.call('chat.turn_rows', { stream_id: streamId }, { timeoutMs: 5_000 })
      if (rows) this.noteTurnRows(streamId, rows.message_uids)
    } catch (error) { this.deps.log(`[webui] WARNING: the rows of turn ${streamId} could not be read: ${(error as Error).message}`) }
  }

  private noteTurnRows(streamId: string, uids: string[]): void {
    const known = this.registry.turnRowUids.get(streamId)
    for (const uid of uids) known?.add(uid)
  }

  /** TAL-397: the todo list the running turn last wrote, before its tool row settles; a cancelled turn keeps it too. */
  liveTodoState(streamId: string): Record<string, unknown> | null {
    return this.liveTodos.get(streamId) ?? null
  }

  liveToolProgress(streamId: string): Record<string, unknown>[] {
    if (this.registry.cancelled.has(streamId)) return []
    return (this.registry.liveToolCalls.get(streamId) ?? []).filter((call) => !call.done && call.progress).map((call) => ({ ...call, id: str(call.tid) }))
  }

  /**
   * TAL-2337: the working status, naming the call the run is in as its transcript row does: the call an approval holds, else
   * the latest running call the transcript shows. Between calls it names none.
   */
  private workingStatus(sessionId: string, streamId: string, workspace: string | null): RunStatus {
    const running = (this.registry.liveToolCalls.get(streamId) ?? []).filter((call) => !call.done)
    if (!running.length) return { phase: 'working' }
    const held = this.deps.pending.approvalPending(sessionId).pending?.tool
    const enabled = this.deps.redactEnabled()
    const current = isApprovalTool(held) ? heldActivityTool(held) : running.reverse().map((call) => activityTool(call, enabled, workspace)).find(Boolean)
    return current ? { phase: 'working', current_tool: current } : { phase: 'working' }
  }

  runStatus(streamId: string): RunStatus | null {
    return this.runStatuses.get(streamId) ?? null
  }

  /** TAL-1006: the start (epoch seconds) of the stream's open compression span, else null. */
  compressionStartedAt(streamId: string): number | null {
    return this.compressionSpans.get(streamId) ?? null
  }

  /** TAL-424: the active stream's pending steers, oldest first (session detail `pending_steers`). */
  pendingSteers(streamId: string): PendingSteer[] {
    return (this.steers.get(streamId) ?? []).map((r) => this.pendingSteerView(r))
  }

  private withSteerChain<T>(streamId: string, sessionId: string, fn: () => Promise<T>): Promise<T> {
    return this.inChain(streamId, async () => {
      await this.deps.service().getForMutation(sessionId)
      return fn()
    })
  }

  /** Runs `fn` after every earlier one under the same key: a stream's steers, or a session's follow-up turns. */
  private inChain<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.steerChains.get(key) ?? Promise.resolve()).then(fn)
    const settled = run.catch(() => undefined).then(() => { if (this.steerChains.get(key) === settled) this.steerChains.delete(key) })
    this.steerChains.set(key, settled)
    return run
  }

  /**
   * A withdraw or Send now on one pending steer of the session's active stream. `rewrite` asks the sidecar to change the
   * Agent's queue and says whether it did; pending text the Agent reported meanwhile is settled after, unless the queue
   * changed (the next report then reflects it).
   */
  private async rewriteSteer<T>(sessionId: string, steerId: string, fallback: (reason: 'not_running' | 'taken' | 'failed') => T, rewrite: (sidecar: SidecarLike, streamId: string, records: SteerRecord[], index: number) => Promise<{ result: T; changed: boolean }>): Promise<T> {
    let s: Session | null = null
    try { s = (await this.deps.store.get(sessionId, { metadataOnly: true })) } catch { s = null }
    const streamId = s?.active_stream_id
    const sidecar = this.deps.sidecar()
    if (!streamId || !sidecar) return fallback('not_running')
    return this.withSteerChain(streamId, sessionId, async () => {
      const records = this.steers.get(streamId) ?? []
      const index = records.findIndex((r) => r.steer_id === steerId)
      if (index < 0 || records[index]!.state !== 'pending') return fallback('taken')
      // In flight before the sidecar call, so a pending-text report racing its reply is deferred too.
      let finished: () => void = () => undefined
      this.steerRewrites.set(streamId, new Promise<void>((resolve) => { finished = resolve }))
      let outcome: { result: T; changed: boolean } = { result: fallback('failed'), changed: false }
      try { outcome = await rewrite(sidecar, streamId, records, index) } catch { outcome = { result: fallback('failed'), changed: false } } finally {
        this.steerRewrites.delete(streamId)
        finished()
        const deferred = this.deferredPendingSteer.get(streamId)
        this.deferredPendingSteer.delete(streamId)
        if (deferred !== undefined && !outcome.changed) (await this.settleConsumedSteers(sessionId, streamId, deferred))
      }
      return outcome.result
    })
  }

  private dropSteer(streamId: string, record: SteerRecord): void {
    const records = this.steers.get(streamId)
    const index = records?.indexOf(record) ?? -1
    if (records && index >= 0) records.splice(index, 1)
  }

  /**
   * TAL-424 Edit and Cancel: take a pending steer back before the Agent takes it. `withdrawn: false` (and nothing
   * emitted) when it is unknown, already taken or being sent; a taken one then settles as consumed.
   */
  async withdrawSteer(sessionId: string, steerId: string, reason: SteerWithdrawReason): Promise<{ withdrawn: boolean; text?: string }> {
    return (await this.rewriteSteer<{ withdrawn: boolean; text?: string }>(sessionId, steerId, () => ({ withdrawn: false }), async (sidecar, streamId, records, index) => {
      const record = records[index]!
      const reply = await sidecar.call('chat.steer_withdraw', { stream_id: streamId, pending: records.map((r) => r.text), index })
      if (!reply.withdrawn) return { result: { withdrawn: false }, changed: false }
      this.dropSteer(streamId, record)
      await this.emitToSession(sessionId, 'steer_withdrawn', { steer_id: record.steer_id, reason, text: record.display_text })
      return { result: { withdrawn: true, text: record.display_text }, changed: true }
    }))
  }

  /**
   * TAL-424 Send now: deliver a pending steer with the Agent's redirect. A model request restarts with it (consumed at
   * once); during tools it goes last on the Agent's queue and stays `sending_now` until taken; with nothing live it
   * stays pending.
   */
  async sendSteerNow(sessionId: string, steerId: string): Promise<SteerSendNowResponse> {
    return (await this.rewriteSteer<SteerSendNowResponse>(sessionId, steerId, (outcome) => ({ redirected: false, outcome }), async (sidecar, streamId, records, index) => {
      const record = records[index]!
      const reply = await sidecar.call('chat.steer_now', { stream_id: streamId, pending: records.map((r) => r.text), index })
      if (!reply.withdrawn) return { result: { redirected: false, outcome: reply.reason === 'not_running' ? 'not_running' : 'taken' }, changed: false }
      if (!reply.redirected) {
        // The Agent's queue changed meanwhile, so it went back last: clients follow the new order.
        if (reply.requeued === 'last') { this.dropSteer(streamId, record); records.push(record); (await this.emitToSession(sessionId, 'steer_pending', this.pendingSteerView(record))) }
        return { result: { redirected: false, outcome: 'next_step' }, changed: true }
      }
      this.dropSteer(streamId, record)
      if (reply.delivery === 'steer') {
        record.state = 'sending_now'
        records.push(record)
        await this.emitToSession(sessionId, 'steer_pending', this.pendingSteerView(record))
      } else {
        await this.emitToSession(sessionId, 'steer_consumed', this.consumedSteerPayload(record, { redirected: true, joined: reply.joined }))
        await this.saveConsumedSteers(sessionId, streamId)
      }
      return { result: { redirected: true, outcome: 'delivered' }, changed: true }
    }))
  }

  // ── approvals / clarify ──────────────────────────────────────────────────

  /**
   * The one way an approval is answered. A deny with an instruction steers first and denies second (TAL-1912). From the
   * steer on the approval is committed to that deny: every other answer is refused, and a retry after a failed deny
   * sends only the deny, so the instruction never goes out twice and an allow cannot release the command.
   * `answeredBy` is the session whose agent gave the answer (TAL-1169); the answered tool row records it.
   */
  async respondApproval(sessionId: string, choice: string, approvalId: string, enableYolo: boolean, instruction: QueuedInstruction | null = null, answeredBy?: ApprovalAnswerer, include?: number[]): Promise<Record<string, unknown>> {
    const owner = this.deps.service().owner
    const owned = await owner?.isOwned(sessionId) === true
    if (!owned) sessionId = (await this.deps.service().idForMutation(sessionId))
    const key = approvalTellKey(sessionId, approvalId || str(this.deps.pending.peekApproval(sessionId, '', enableYolo).entry?.approval_id))
    const told = this.approvalTells.get(key)
    // Skipping approvals releases every parked one it answers, so any of those committed to a deny refuses it, not only the one named here.
    const committed = approvalTellKey(sessionId, '')
    const skipsCommitted = enableYolo && [...this.approvalTells.keys()].some((tell) => tell.startsWith(committed) && skipAnswers(this.deps.pending.peekApproval(sessionId, tell.slice(committed.length)).entry ?? {}))
    if (skipsCommitted || told === 'steering' || (told && choice !== 'deny')) return { ok: false, choice, error: 'This approval is already being denied', _status: 409 }
    if (!told && !instruction) return this.answerApproval(sessionId, choice, approvalId, enableYolo, owned, answeredBy, include)
    if (!told && instruction) {
      if (!owned && this.deps.pending.peekApproval(sessionId, approvalId).entry?.can_deny_with_instruction !== true) return { ok: false, choice, error: 'This approval does not take an instruction', _status: 409 }
      this.approvalTells.set(key, 'steering')
      try {
        this.approvalTells.set(key, owned ? await owner!.tell(sessionId, approvalId, instruction.text) : await this.tellTurn(sessionId, instruction))
      } catch (error) {
        // Nothing took the text, so the approval is still free to answer.
        this.approvalTells.delete(key)
        throw error
      }
    }
    const instruction_outcome = this.approvalTells.get(key)
    const answer = await this.answerApproval(sessionId, 'deny', approvalId, false, owned, answeredBy)
    if (answer.ok === true) this.approvalTells.delete(key)
    return { ...answer, instruction_outcome }
  }

  /**
   * A direct chat's running turn takes the text as a steer, or the session holds it for its next turn. Rejects when it
   * could do neither, which leaves the approval free to answer.
   */
  private async tellTurn(sessionId: string, instruction: QueuedInstruction): Promise<ApprovalInstructionOutcome> {
    const steered = await this.steer(sessionId, instruction.text, instruction.text, instruction.steer_id)
    if (steered.accepted === true) return 'steered'
    if (steered.outcome_unknown === true) return 'unconfirmed'
    try { await this.updateInstructions(sessionId, (queued) => [...queued, instruction]) } catch (error) {
      this.deps.log(`[webui] WARNING: failed to queue an instruction for ${sessionId}: ${(error as Error).message}`)
      throw new HttpFailure(503, 'The instruction could not be saved; retry in a moment.')
    }
    // A turn still running sends it when it settles; one that already settled left nobody to.
    if (!this.registry.activeRunStreamForSession(sessionId)) await this.startSteerFollowUp(sessionId, null)
    return 'queued'
  }

  private async answerApproval(sessionId: string, choice: string, approvalId: string, enableYolo: boolean, owned: boolean, answeredBy?: ApprovalAnswerer, include?: number[]): Promise<Record<string, unknown>> {
    if (owned) {
      if (enableYolo) throw new HttpFailure(403, 'Change approval policy through the owning Agent')
      await this.deps.service().owner!.respond(sessionId, 'approval', approvalId, choice, include)
      return { ok: true, choice }
    }
    // Python `_enable_session_yolo_and_release_pending`: a stale card id while another approval is parked
    // must not commit YOLO for the whole session — fail closed with the relay envelope instead.
    if (enableYolo && approvalId && !this.deps.pending.hasApprovalId(sessionId, approvalId) && this.deps.pending.hasPendingApproval(sessionId)) {
      return { ok: false, choice, relayed: false, code: 'gateway_run_unavailable', error: GATEWAY_APPROVAL_RELAY_UNAVAILABLE, yolo_enabled: this.deps.service().yolo(sessionId).yolo_enabled === true, _status: 409 }
    }
    // The mirrored prompt stays queued until the sidecar acknowledges the answer: a relay failure leaves it
    // answerable (503) instead of hiding a prompt the Agent is still blocked on.
    const { entry, found } = this.deps.pending.peekApproval(sessionId, approvalId, enableYolo)
    if (entry && !approvalAllows(entry, choice)) return { ok: false, choice, error: 'The approval did not offer this choice', _status: 409 }
    const kept = entry ? approvalInclude(entry, choice, include) : undefined
    const sidecar = this.deps.sidecar()
    const relayFailure = (message: string): Record<string, unknown> => ({ ok: false, choice, error: `The Agent sidecar did not accept the approval (${message}); retry in a moment.`, _status: 503 })
    let s: Session | null = null
    try { s = (await this.deps.store.get(sessionId, { metadataOnly: true })) } catch { s = null }
    const profileHome = this.deps.profileHome(s?.profile ?? null)
    let resolved = false
    let withdrawn = false
    if (entry) {
      if (!sidecar) return relayFailure('not running')
      try {
        const result = await sidecar.call('approval.respond', { profile_home: profileHome, session_id: sessionId, choice: choice as 'once' | 'session' | 'always' | 'deny', request_id: entry ? str(entry.request_id) || null : null, ...(kept ? { include: kept } : {}) })
        resolved = result.ok
      } catch (error) {
        this.deps.log(`[webui] approval relay failed for ${sessionId}: ${(error as Error).message}`)
        return relayFailure(str((error as Error).message))
      }
      if (resolved) {
        this.deps.pending.resolveApproval(sessionId, str(entry.approval_id))
        const toolCallId = str(entry.tool_call_id)
        if (toolCallId) {
          const outcome = choice === 'deny' ? 'denied' as const : 'allowed' as const
          // TAL-1169: an agent's answer stays on the call's live record, which the settled transcript keeps.
          const stream = answeredBy ? this.registry.activeRunStreamForSession(sessionId) : null
          const call = stream ? (this.registry.liveToolCalls.get(stream) ?? []).findLast((c) => c.tid === toolCallId) : undefined
          if (call && answeredBy) call.approval_answered_by = { ...answeredBy, outcome }
          await this.emitToSession(sessionId, 'tool_approval', { id: toolCallId, outcome, ...(answeredBy ? { answered_by: answeredBy } : {}) })
        }
      } else {
        // TAL-514: a rejected answer can mean the Agent already stopped waiting on this card; drop what it no longer holds.
        await this.reconcileApprovals(sessionId, sidecar)
        withdrawn = !this.deps.pending.hasApprovalId(sessionId, str(entry.approval_id))
      }
    }
    let yoloEnabled: boolean | undefined
    if (enableYolo) {
      // The local flag is authoritative (a turn re-pushes it when the sidecar process has not confirmed it); a running sidecar must
      // still confirm now so parked Agent waiters are released before YOLO is reported as on.
      const failure = await this.withYoloLock(sessionId, async (): Promise<Record<string, unknown> | null> => {
        if (sidecar) { try { await this.pushYolo(sidecar, sessionId, true) } catch (error) { return relayFailure(str((error as Error).message)) } }
        await this.deps.service().setYolo(sessionId, true)
        return null
      })
      if (failure) return failure
      yoloEnabled = true
      this.deps.pending.dropApprovals(sessionId, skipAnswers)
    }
    if (withdrawn) return { ok: true, choice, stale_cleared: true, pending_count: this.deps.pending.approvalPending(sessionId).pending_count, ...(enableYolo ? { yolo_enabled: yoloEnabled } : {}) }
    if (!found && !this.deps.pending.hasPendingApproval(sessionId)) return { ok: true, choice, stale_cleared: true, ...(enableYolo ? { yolo_enabled: yoloEnabled } : {}) }
    return { ok: resolved || !approvalId, choice, ...(enableYolo && (resolved || !approvalId) ? { yolo_enabled: yoloEnabled } : {}) }
  }

  /** The live chat frame after approvals were withdrawn: the new queue head, or `approval_cleared` once none is left. */
  private approvalHeadFrame(sessionId: string): [string, Record<string, unknown>] {
    const { pending, pending_count, withdrawn } = this.deps.pending.approvalPending(sessionId)
    return pending ? ['approval', { ...pending, pending_count }] : ['approval_cleared', { session_id: sessionId, pending_count: 0, withdrawn }]
  }

  /**
   * Drop mirrored approvals the Agent no longer holds; a failed read keeps them (the card stays answerable). Only
   * entries queued before the read are candidates: one the Agent parks meanwhile can be missing from its snapshot.
   */
  private async reconcileApprovals(sessionId: string, sidecar: SidecarLike): Promise<void> {
    const before = this.deps.pending.approvalRequestIds(sessionId)
    let live: Set<string>
    try {
      live = new Set((await sidecar.call('approval.pending', { session_id: sessionId })).pending.map((p) => str(p.request_id)))
    } catch (error) {
      this.deps.log(`[webui] approval reconcile failed for ${sessionId}: ${(error as Error).message}`)
      return
    }
    const gone = new Set(before.filter((id) => !live.has(id)))
    if (this.deps.pending.dropApprovals(sessionId, (entry) => gone.has(str(entry.request_id))).length) (await this.emitToSession(sessionId, ...this.approvalHeadFrame(sessionId)))
  }

  /** The flags `sidecar`'s current process confirmed; null while it has no handshake, so nothing is assumed. */
  private yoloSyncedFor(sidecar: SidecarLike): Map<string, boolean> | null {
    const generation = sidecar.describe
    if (!generation) return null
    let synced = this.yoloSynced.get(generation)
    if (!synced) this.yoloSynced.set(generation, synced = new Map<string, boolean>())
    return synced
  }

  /** Every `approval.set_yolo` goes through here: a confirmed push is remembered, a failed one leaves the state unknown. */
  private async pushYolo(sidecar: SidecarLike, sessionId: string, enabled: boolean): Promise<void> {
    const synced = this.yoloSyncedFor(sidecar)
    try { await sidecar.call('approval.set_yolo', { session_id: sessionId, enabled }) } catch (error) { synced?.delete(sessionId); throw error }
    synced?.set(sessionId, enabled)
  }

  /** A sidecar that ends a session (`chat.evict_agent` with `clear_session`) drops its YOLO flag: the next turn pushes it again. */
  forgetSyncedYolo(sessionId: string): void {
    const sidecar = this.deps.sidecar()
    if (sidecar) this.yoloSyncedFor(sidecar)?.delete(sessionId)
  }

  private withYoloLock<T>(sessionId: string, fn: () => Promise<T>, fenced = true): Promise<T> {
    const run = (this.yoloChains.get(sessionId) ?? Promise.resolve()).then(async () => {
      if (fenced) sessionId = (await this.deps.service().idForMutation(sessionId))
      return fn()
    })
    const settled = run.catch(() => undefined).then(() => { if (this.yoloChains.get(sessionId) === settled) this.yoloChains.delete(sessionId) })
    this.yoloChains.set(sessionId, settled)
    return run
  }

  /** Python `set_session_yolo_enabled(False)`: the sidecar must drop its per-session YOLO state before the local flag clears. */
  async disableYolo(sessionId: string): Promise<Record<string, unknown>> {
    sessionId = (await this.deps.service().idForMutation(sessionId))
    return this.withYoloLock(sessionId, async () => {
      const sidecar = this.deps.sidecar()
      if (sidecar) {
        try { await this.pushYolo(sidecar, sessionId, false) } catch (error) {
          return { ok: false, error: `The Agent sidecar did not disable YOLO (${str((error as Error).message)}); retry in a moment.`, yolo_enabled: this.deps.service().yolo(sessionId).yolo_enabled === true, _status: 503 }
        }
      }
      return (await this.deps.service().setYolo(sessionId, false))
    })
  }

  /** A prompt queued outside the turn (a command's) re-reads every client on the session's live chat stream, if it has one. */
  async announceClarifyHead(sessionId: string): Promise<void> {
    const head = this.deps.pending.clarifyHeadFrame(sessionId)
    if (head) await this.emitToSession(sessionId, 'clarify', head)
  }

  /**
   * `reply` is the raw Agent reply or keyed step answers the server shapes for the prompt. `stale` when no such
   * prompt is queued; `invalid` when the answers do not fit its steps; `ok:false` without either when the sidecar
   * did not acknowledge (prompt retained).
   */
  async respondClarify(sessionId: string, clarifyId: string, reply: string | ClarifyAnswers | null): Promise<{ ok: boolean; response?: string; stale?: boolean; invalid?: boolean; error?: string }> {
    if (await this.deps.service().owner?.isOwned(sessionId)) {
      await this.deps.service().owner!.respond(sessionId, 'clarify', clarifyId, reply)
      return { ok: true }
    }
    sessionId = (await this.deps.service().idForMutation(sessionId))
    const entry = this.deps.pending.peekClarify(sessionId, clarifyId)
    if (!entry) return { ok: false, stale: true }
    // TAL-887: a password-manager answer goes to the Agent and nowhere else; `null` (a decline) is its empty reply.
    const vault = isVaultPrompt(entry)
    if (vault && typeof reply === 'string') return { ok: false, invalid: true }
    // TAL-1969: only the respond route answers an agent's secret request, through the server's own waiter.
    if ((entry.vault as VaultPrompt | undefined)?.kind === 'agent_secret') return { ok: false, invalid: true }
    const response = vault ? vaultReply(entry, reply as ClarifyAnswers | null) : reply === null ? null : clarifyReply(entry, reply)
    if (response === null) return { ok: false, invalid: true }
    const sidecar = this.deps.sidecar()
    if (!sidecar) return { ok: false, error: 'The Agent sidecar is not running; retry in a moment.' }
    let ok = false
    try {
      ok = (await sidecar.call('clarify.respond', { profile_home: this.deps.profileHome((await this.deps.store.get(sessionId, { metadataOnly: true })).profile), session_id: sessionId, clarify_id: str(entry.clarify_id), response })).ok
    } catch (error) {
      if (vault) return { ok: false, error: 'The Agent sidecar did not accept the secure answer; retry in a moment.' }
      return { ok: false, error: `The Agent sidecar did not accept the answer (${str((error as Error).message)}); retry in a moment.` }
    }
    if (!ok) return { ok: false, stale: true }
    const { head } = this.deps.pending.resolveClarify(sessionId, str(entry.clarify_id))
    if (head) (await this.emitToSession(sessionId, 'clarify', head))
    return vault ? { ok: true } : { ok: true, response }
  }
}

/** The turn's answer: the last non-error assistant reply with content. */
function lastAnswer(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!
    if (m.role !== 'assistant' || m._error) continue
    const text = messageText(m.content).trim()
    if (text) return text
  }
  return ''
}

type HistoryCutMark = Pick<Session, 'clear_generation' | 'intentional_shrink_generation' | 'truncation_cut_at'>
const historyCutMark = (s: HistoryCutMark): HistoryCutMark => ({ clear_generation: s.clear_generation, intentional_shrink_generation: s.intentional_shrink_generation, truncation_cut_at: s.truncation_cut_at })

/** Whether a Clear, Undo or Edit cut the history since `mark`. A compaction is no cut, and only ends the last cut's time. */
function historyCutSince(mark: HistoryCutMark, s: Session): boolean {
  return s.clear_generation !== mark.clear_generation || s.intentional_shrink_generation !== mark.intentional_shrink_generation
    || (s.truncation_cut_at !== null && s.truncation_cut_at !== mark.truncation_cut_at)
}

/** A persisted Stop row: TAL-364 marks its outcome; older rows carry only their English copy. */
function isCancelMarker(m: Message): boolean {
  return m._error === true && (m._terminal_state === 'cancelled' || m._terminal_state === 'interrupted' || str(m.content).startsWith('**Task cancelled:**'))
}


export { HttpFailure }

function roundDuration(seconds: number): number {
  return Math.round(Math.max(0, seconds) * 1000) / 1000
}
