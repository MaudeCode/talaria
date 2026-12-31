import type { AgentUpdateChannel, DelegationWrite, MediaModelSet, MediaModelsQuery, FeedbackSubmitSchema, LoginDestinationSchema } from '@maudecode/talaria-web-contracts'
/**
 * Endpoint functions, one per route the application uses, all typed by the
 * contract package through the oRPC client (`orpc.ts`). Byte streams
 * (uploads, downloads, exports) keep the raw transport in `client.ts`.
 * Dead endpoints were deleted in TAL-245; do not add untyped routes here.
 */
import { randomUuid } from '../lib/randomHex'
import { orpc, timeout } from './orpc'
import type { GroupOperation, ReportExportFormat } from '@maudecode/talaria-web-contracts'

import type { ConnectorOperationView, OwnerActionRequest, AgentImportSource, SessionHandoffRequest } from '@maudecode/talaria-web-contracts'
import type { DecisionAnswerInput, MessageQueueAddRequest, MessageQueueEditRequest, MessageQueueMoveRequest, MessageQueueRemoveRequest, OutboundDraftAction, OutboundDraftRef, SpeechVoiceSet, SpeechVoicesQuery, WebPushPreferences } from '@maudecode/talaria-web-contracts'
import { contractFetch, postForm, request, resolveApiUrl } from './client'
import { loadedBuild, tabId } from '../app/tabBuild'
import { UploadResponseSchema, SessionIdSchema, type ChatStartRequest, type SessionId, type SessionNewRequestSchema, type SteerRequestSchema, type ApprovalRespondRequestSchema, type ClarifyRespondRequestSchema } from '@maudecode/talaria-web-contracts'
import { z } from 'zod'
import { AgentRestoreStatusSchema, FeedbackAttachmentStagedSchema, TranscribeResponseSchema, type FeedbackAttachmentType, type SteerSendNowRequestSchema, type SteerWithdrawRequest } from '@maudecode/talaria-web-contracts'

export const fetchGroups = (offset = 0) => orpc().groups.list({ offset })
export const fetchGroup = (room_id: string, before_seq?: number, signal?: AbortSignal) => orpc().groups.view({ room_id, ...(before_seq === undefined ? {} : { before_seq }) }, signal ? { signal } : {})
export const fetchGroupReceipt = (room_id: string, request_id: string) => orpc().groups.receipt({ room_id, request_id })
export const fetchGroupSendIdentity = (request_id: string) => orpc().groups.sendIdentity({ request_id })
export const writeGroup = (identity: string | null, operation: GroupOperation) => orpc().groups.write({ identity, operation })
export async function uploadGroupFile(room_id: string, identity: string, file: File) {
  const data_base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result.split(',')[1] ?? '') : reject(new Error('File could not be read'))
    reader.onerror = () => reject(reader.error ?? new Error('File could not be read'))
    reader.readAsDataURL(file)
  })
  return orpc().groups.upload({ room_id, identity, upload_id: randomUuid(), name: file.name, mime: file.type || 'application/octet-stream', data_base64 })
}

const qs = (params: Record<string, string | number | boolean | undefined | null>) => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
  const s = p.toString()
  return s ? `?${s}` : ''
}
const flag = (v: boolean | undefined) => (v ? '1' : undefined)
const num = (v: number | undefined) => (v === undefined ? undefined : String(v))

export const ownerAction = (input: OwnerActionRequest) => orpc().chat.ownerAction(input)
export const completePaths = (session_id: string, before: string, signal?: AbortSignal) => orpc().chat.pathCompletions({ session_id, before }, signal ? { signal } : {})
/** TAL-2641: read, request or cancel the chat's native handoff. */
export const nativeHandoff = (input: SessionHandoffRequest) => orpc().session.nativeHandoff(input)

// Bootstrap and auth
export const fetchBootstrap = () => orpc().bootstrap()
export const login = (password: string, destination?: z.infer<typeof LoginDestinationSchema>) => orpc().auth.login({ password, ...destination })
export const logout = () => orpc().auth.logout()
export const passkeyOptions = () => orpc().auth.passkeyOptions()
export const passkeyLogin = (credential: unknown, destination?: z.infer<typeof LoginDestinationSchema>) => orpc().auth.passkeyLogin({ ...(credential as Record<string, unknown>), ...destination })
export const passkeyRegisterOptions = () => orpc().auth.passkeyRegisterOptions()
/** `label` is the server's field for the credential name. */
export const passkeyRegister = (credential: unknown, label?: string) => orpc().auth.passkeyRegister({ ...(credential as Record<string, unknown>), ...(label ? { name: label } : {}) })
export const passkeysList = () => orpc().auth.passkeys()
export const passkeyDelete = (id: string) => orpc().auth.passkeyDelete({ id })

// Settings, profiles, models
export const fetchSettings = () => orpc().settings.get()
export const saveSettings = (patch: Parameters<ReturnType<typeof orpc>['settings']['save']>[0]) => orpc().settings.save(patch)
export const checkExternalLink = (url: string) => orpc().settings.linkCheck({ url })
export const fetchProfiles = () => orpc().profiles.list()
export const fetchActiveProfile = () => orpc().profiles.active()
export const switchProfile = (name: string) => orpc().profiles.switch({ name })
export const createProfile = (body: Parameters<ReturnType<typeof orpc>['profiles']['create']>[0]) => orpc().profiles.create(body)
export const deleteProfile = (name: string) => orpc().profiles.delete({ name })
export const updateProfile = (body: { name: string; display_name?: string; description?: string }) => orpc().profiles.update(body)
export const fetchModels = (freshness?: 'session_visit', q = '') => orpc().models.list({ ...(freshness ? { freshness } : {}), ...(q ? { q } : {}) })
/** config.yaml model.default (and provider): `/api/settings` does not persist `default_model`. */
/** TAL-1857: star or unstar one catalog model for the active profile. */
export const setModelFavorite = (write: { provider_id: string; model: string; favorite: boolean }) => orpc().models.favorite(write)
export const setDefaultModel = (model: string, provider?: string | null, advanced?: { service_tier: string }) => orpc().models.setDefault({ model, ...(provider ? { provider } : {}), ...(advanced ? { advanced } : {}) })
export const fetchAuxiliaryModels = () => orpc().models.auxiliary()
/** TAL-2655: the profile's fallback models with the server's static readiness verdicts. */
export const fetchFallbackCheck = () => orpc().models.fallback()
/** One auxiliary task slot (`__reset__` returns every slot to Auto); answers the refreshed `auxiliary` state. Without `model`, only `reasoning_effort` changes (TAL-1285). */
export const setAuxiliaryModel = (task: string, write: { model?: string | undefined; provider?: string | null | undefined; reasoning_effort?: string | null | undefined }) =>
  orpc().models.set({ scope: 'auxiliary', task, ...(write.model !== undefined ? { model: write.model } : {}), ...(write.provider ? { provider: write.provider } : {}), ...(write.reasoning_effort !== undefined ? { reasoning_effort: write.reasoning_effort } : {}) })
export const fetchProviders = (q = '') => orpc().providers.list(q ? { q } : {})
/** TAL-2660, TAL-3127: profile-scoped environment keys and secret settings; never returns plaintext. */
export const fetchEnvKeys = (params: { profile?: string; q?: string } = {}, signal?: AbortSignal) =>
  orpc().envKeys.list({ ...(params.profile ? { profile: params.profile } : {}), ...(params.q ? { q: params.q } : {}) }, signal ? { signal } : {})
export const setEnvKey = (body: { key: string; value: string; profile?: string }) => orpc().envKeys.set(body)
export const deleteEnvKey = (body: { key: string; profile?: string }) => orpc().envKeys.delete(body)
/** Ollama / LM Studio: saves the base URL (and optional key) and makes `model` the default. */
export const saveSelfHostedProvider = (body: { provider: string; base_url: string; model: string; api_key?: string }) => orpc().providers.selfHosted(body)
/** Evicts one provider's live model cache; answers the rebuilt `/api/models` catalog. */
export const refreshModels = (provider: string) => orpc().models.refresh({ provider })
/** TAL-2151: `provider` adds the composer chip's `composer` quota for that provider. */
export const fetchProviderQuotas = (refresh = false, provider?: string) => orpc().providers.quotas({ ...(refresh ? { refresh: '1' } : {}), ...(provider ? { provider } : {}) }, { signal: timeout(45_000) })
/** TAL-2681: one quota source's banked usage-limit resets; a read that never redeems. */
export const fetchResetCredits = (source: string) => orpc().providers.resetCredits({ source }, { signal: timeout(45_000) })
/** TAL-2681: spend exactly `credit_id`; `request_id` is one attempt's id, reused only to retry that attempt. */
export const redeemResetCredit = (body: { source: string; credit_id: string; request_id: string }) => orpc().providers.redeemResetCredit(body, { signal: timeout(90_000) })
export const fetchOpenRouterCostHistory = () => orpc().providers.costHistory({ provider: 'openrouter' }, { signal: timeout(45_000) })
export const fetchPersonalities = () => orpc().personalities.list()
/** The server reads `none`, `default`, or `clear` (when no personality has that name) as clearing it. */
export const setPersonality = (session_id: SessionId, name: string) => orpc().personalities.set({ session_id, name })
/**
 * TAL-1647: one chat's reasoning effort, resolved by the server for the model its turns run on. The chat's model rides
 * along for a chat the server keeps no record of (a native chat), which reads the profile default for that model.
 * TAL-2078: without a chat, the profile default for the main model.
 */
export const fetchReasoning = (session_id?: SessionId, model?: string | null, provider?: string | null) => orpc().reasoning.get({ ...(session_id ? { session_id } : {}), ...(model ? { model } : {}), ...(provider ? { provider } : {}) })
/** `effort: ''` clears the override so the provider default applies. */
/** TAL-1423: one chat's own speed tier; the profile's main-model tier is never written here. */
export const setChatSpeed = (service_tier: 'default' | 'priority' | 'ultrafast', session_id: SessionId) => orpc().reasoning.set({ service_tier, session_id })
export const setReasoningEffort = (effort: string, model?: string | null, provider?: string | null, session_id?: SessionId) => orpc().reasoning.set({ effort, ...(session_id !== undefined ? { session_id } : {}), ...(model ? { model } : {}), ...(provider ? { provider } : {}) })
export const setReasoningDisplay = (display: 'show' | 'hide') => orpc().reasoning.set({ display })

// Sessions
/** The sidebar selection the server makes (TAL-2478): `project_id: 'none'` selects rows without a project. */
export interface SessionListParams { include_archived?: boolean; all_profiles?: boolean; sidebar_source?: 'webui' | 'cli'; project_id?: string }
export const fetchSessions = (params: SessionListParams = {}, signal?: AbortSignal) => orpc().sessions.list({ include_archived: flag(params.include_archived), all_profiles: flag(params.all_profiles), sidebar_source: params.sidebar_source, project_id: params.project_id }, { signal: timeout(45_000, signal) })
/** The sidebar filters a search answers within (TAL-308); `project_id: 'none'` selects rows without a project. */
export interface SessionSearchFilters { project_id: string | undefined; sidebar_source: 'webui' | 'cli' | undefined; include_archived: boolean }
/** The sidebar's complete, ordered search result; rows carry `match_type` and, for content hits, `match_preview`. */
export const searchSessions = (q: string, filters: SessionSearchFilters, depth = 5, signal?: AbortSignal) => orpc().sessions.search({ q, content: '1', depth: String(depth), project_id: filters.project_id, sidebar_source: filters.sidebar_source, include_archived: filters.include_archived ? '1' : '0' }, { signal: timeout(30_000, signal) })
/** `before_id`: the `message_id` of the oldest row the client holds; the page holds the rows before it (TAL-3605). */
export interface SessionGetParams { messages?: boolean; msg_limit?: number; before_id?: string; resolve_model?: boolean }
export const fetchSession = (id: SessionId, params: SessionGetParams = {}, signal?: AbortSignal) =>
  orpc().session.get({ session_id: id, messages: params.messages === false ? '0' : undefined, msg_limit: num(params.msg_limit), before_id: params.before_id, resolve_model: params.resolve_model === false ? '0' : undefined }, { signal: timeout(60_000, signal) })
export const fetchAnchorScene = (session_id: string, message_ref: string, message_index: number, before: number, signal: AbortSignal) => orpc().session.anchorSceneGet({ session_id, message_ref, message_index: String(message_index), before: String(before), limit: '80' }, { signal: AbortSignal.any([signal, timeout(30_000)]) })
/** TAL-331: the whole result of a scene tool row a limited response clipped (`result_truncated`). */
export const fetchToolResult = (session_id: string, tool_call_id: string, signal: AbortSignal) => orpc().session.toolResult({ session_id, tool_call_id }, { signal: AbortSignal.any([signal, timeout(30_000)]) })
export const fetchOutboundDraft = (input: OutboundDraftRef & { session_id: string; tool_call_id: string }, signal?: AbortSignal) => orpc().session.outboundDraft(input, signal ? { signal } : {})
export const actOnOutboundDraft = (input: OutboundDraftAction) => orpc().session.outboundDraftAct(input)
/** TAL-1964: a decision review and the user's answers to it; the server owns order, progress, filters and submit. */
/** TAL-1966: the profile's open and submitted reviews in the server's order, and why the list is empty. */
export const fetchDecisionReviews = (signal?: AbortSignal) => orpc().decisions.list(undefined, signal ? { signal } : {})
export const fetchDecisionReview = (review_id: string, signal?: AbortSignal) => orpc().decisions.get({ review_id }, signal ? { signal } : {})
export const answerDecision = (input: DecisionAnswerInput) => orpc().decisions.answer(input)
export const submitDecisionReview = (review_id: string) => orpc().decisions.submit({ review_id })
/** TAL-1967: an agent's proposal; the server owns its card, actions and outcome. */
export const fetchProposal = (proposal_id: string, signal?: AbortSignal) => orpc().proposals.get({ proposal_id }, signal ? { signal } : {})
export const approveProposal = (input: { proposal_id: string; payload_hash: string }) => orpc().proposals.approve(input)
export const rejectProposal = (input: { proposal_id: string }) => orpc().proposals.reject(input)
/** TAL-1968: a block an agent showed; the server owns its fields. */
export const fetchShowBlock = (block_id: string, signal?: AbortSignal) => orpc().show.get({ block_id }, signal ? { signal } : {})
export const fetchSessionStatus = (id: SessionId) => orpc().session.status({ session_id: id })
export const fetchSessionUsage = (id: SessionId) => orpc().session.usage({ session_id: id })
export const fetchSessionSkills = (id: SessionId) => orpc().session.skills({ session_id: id })
/** TAL-2684: the canonical Bot Chat's unsettled teammate requests; read-only. */
export const fetchBotDeliveries = (id: SessionId) => orpc().session.botDeliveries({ session_id: id })
/** TAL-2152: the chat's questions, one line each, with the position each one's transcript page loads from. */
export const fetchSessionOutline = (id: SessionId, signal?: AbortSignal) => orpc().session.outline({ session_id: id }, signal ? { signal } : {})
export const markSessionViewed = (session_id: SessionId) => orpc().talaria.viewed({ session_id })
export const fetchWebPushStatus = (endpoint?: string) => orpc().webPush.status(endpoint ? { endpoint } : {})
export const subscribeWebPush = (endpoint: string, keys: { p256dh: string; auth: string }) => orpc().webPush.subscribe({ endpoint, keys })
export const updateWebPush = (endpoint: string, preferences: WebPushPreferences) => orpc().webPush.update({ endpoint, preferences })
export const unsubscribeWebPush = (endpoint: string) => orpc().webPush.unsubscribe({ endpoint })
export const fetchSourceReferences = (q: string, signal?: AbortSignal) => orpc().sessions.references({ q }, { signal: timeout(30_000, signal) })
export const newSession = (body: z.infer<typeof SessionNewRequestSchema>) => orpc().session.new(body)
export const fetchExecutionModes = () => orpc().session.executionModes({})
export const renameSession = (session_id: SessionId, title: string) => orpc().session.rename({ session_id, title })
export const deleteSession = (session_id: SessionId) => orpc().session.delete({ session_id })
/** TAL-627: one server call for many sessions; the result carries each id's outcome in input order. */
export const bulkSessions = (action: 'archive' | 'unarchive' | 'delete', session_ids: SessionId[]) => orpc().sessions.bulk({ action, session_ids })
export const pinSession = (session_id: SessionId, pinned: boolean) => orpc().session.pin({ session_id, pinned })
export const archiveSession = (session_id: SessionId, archived: boolean) => orpc().session.archive({ session_id, archived })
export const moveSession = (session_id: SessionId, project_id: string | null) => orpc().session.move({ session_id, project_id })
export const duplicateSession = (session_id: SessionId) => orpc().session.duplicate({ session_id })
/** Creates a session from a JSON export's document; the server validates `messages` and the workspace. */
export const importSession = (doc: Parameters<ReturnType<typeof orpc>['session']['import']>[0]) => orpc().session.import(doc)
/** `message_id`: the last message to copy; omit to fork the whole conversation. */
export const branchSession = (session_id: SessionId, message_id?: string) => orpc().session.branch({ session_id, ...(message_id !== undefined ? { message_id } : {}) })
/** Removes the message `message_id` names and all after it. TAL-929: a cut of more than one user turn answers `confirm_required` and changes nothing until resent with its `confirm_token`. */
export const truncateSession = (session_id: SessionId, message_id: string, confirm_token?: string) => orpc().session.truncate({ session_id, message_id, confirm_deep_truncate: confirm_token !== undefined, ...(confirm_token !== undefined ? { confirm_token } : {}) })
export const undoSession = (session_id: SessionId) => orpc().session.undo({ session_id })
export const retrySession = (session_id: SessionId) => orpc().session.retry({ session_id })
export const clearSession = (session_id: SessionId) => orpc().session.clear({ session_id })
export const regenerateTitle = (session_id: SessionId) => orpc().session.regenerateTitle({ session_id }, { signal: timeout(60_000) })
export const exportSessionUrl = (session_id: SessionId, format: 'json' | 'markdown' | 'html' = 'json') => `api/session/export${qs({ session_id, format })}`
export const modelCommand = (body: { session_id?: SessionId; args: string; current_model?: string | null }) => orpc().session.modelCommand(body)
export const updateSession = (session_id: SessionId, body: { model?: string; model_provider?: string | null; workspace?: string; confirm_token?: string; accept_switched_to?: boolean }) => orpc().session.update({ session_id, ...body })
export const setSessionYolo = (session_id: SessionId, enabled: boolean) => orpc().session.yoloSet({ session_id, enabled })
export const fetchSessionYolo = (session_id: SessionId) => orpc().session.yoloGet({ session_id })
export const fetchToolsetsCatalog = (toolsets: string[] | null, session_id?: string, q = '') => orpc().toolsetsCatalog({ toolsets, ...(session_id ? { session_id } : {}), ...(q ? { q } : {}) })
export const fetchToolsetDefaults = () => orpc().toolsetDefaults()
export const saveToolsetDefault = (name: string, enabled: boolean) => orpc().toolsetDefaultsSet({ name, enabled })
export const setSessionToolsets = (session_id: SessionId, toolsets: string[] | null) => orpc().session.toolsets({ session_id, toolsets })
export const compressSession = (session_id: SessionId) => orpc().session.compressStart({ session_id })
export const compressStatus = (session_id: SessionId) => orpc().session.compressStatus({ session_id })
export const fetchDraft = (session_id: SessionId) => orpc().session.draftGet({ session_id })
/** Composer draft save body (the route takes the flattened fields). */
const DraftRequestSchema = z.object({ session_id: SessionIdSchema, draft: z.object({ text: z.string(), files: z.array(z.unknown()).optional() }), draft_version: z.string().nullable().optional() })
export const saveDraft = (body: z.infer<typeof DraftRequestSchema>) => orpc().session.draftSave({ session_id: body.session_id, text: body.draft.text, files: body.draft.files ?? [], draft_version: body.draft_version ?? null })

export const fetchProjects = () => orpc().projects.list({})
export const createProject = (name: string, color?: string) => orpc().projects.create({ name, color: color ?? null })
export const renameProject = (project_id: string, name: string, color?: string) => orpc().projects.rename({ project_id, name, ...(color !== undefined ? { color } : {}) })
/** TAL-1032: omitted fields stay as saved. */
export const bindProject = (body: { project_id: string; workspaces?: string[]; default_workspace?: string | null; model?: string | null; model_provider?: string | null }) => orpc().projects.setBindings(body)
export const deleteProject = (project_id: string) => orpc().projects.delete({ project_id })

// Chat
/** Web renders connect cards and masked skill setup; advertise both on every user-started turn. */
export const startChat = (body: ChatStartRequest) => orpc().chat.start({ ...body, connect_card: true, skill_secret: true }, { signal: timeout(60_000) })
/** TAL-3609: a chat's messages waiting for its running turn, which the server sends. */
export const fetchMessageQueue = (session_id: string) => orpc().chat.queue.read({ session_id })
export const queueMessage = (body: MessageQueueAddRequest) => orpc().chat.queue.add({ ...body, connect_card: true, skill_secret: true })
export const editQueuedMessage = (body: MessageQueueEditRequest) => orpc().chat.queue.edit(body)
export const moveQueuedMessage = (body: MessageQueueMoveRequest) => orpc().chat.queue.move(body)
export const removeQueuedMessage = (body: MessageQueueRemoveRequest) => orpc().chat.queue.remove(body)
export const retryMessageQueue = (session_id: string) => orpc().chat.queue.retry({ session_id })
export const cancelChat = (stream_id: string) => orpc().chat.cancel({ stream_id })
export const steerChat = (body: z.infer<typeof SteerRequestSchema>) => orpc().chat.steer(body)
export const withdrawSteer = (body: SteerWithdrawRequest) => orpc().chat.steerWithdraw(body)
export const sendSteerNow = (body: z.infer<typeof SteerSendNowRequestSchema>) => orpc().chat.steerSendNow(body)
export const fetchStreamStatus = (stream_id: string) => orpc().chat.streamStatus({ stream_id })
export const fetchApprovalPending = (session_id: string) => orpc().approval.pending({ session_id })
export const respondApproval = (body: z.infer<typeof ApprovalRespondRequestSchema>) => orpc().approval.respond(body)
export const fetchClarifyPending = (session_id: string) => orpc().clarify.pending({ session_id })
export const respondClarify = (body: z.infer<typeof ClarifyRespondRequestSchema>) => orpc().clarify.respond(body)
export const uploadFile = (session_id: SessionId, file: File) => {
  const form = new FormData()
  form.set('session_id', session_id)
  form.set('file', file, file.name)
  return postForm(`api/upload${qs({ session_id })}`, form, UploadResponseSchema, { timeoutMs: 120_000 })
}
// TAL-802: live dictation is offered when the server reports `streaming`; a recording is the fallback.
export const fetchTranscribeCapability = () => orpc().transcribeCapability()
/** TAL-916: load the speech-to-text engine while the user starts speaking, when the capability has `warm_supported`. */
export const warmTranscribe = () => orpc().transcribeWarm()
/** TAL-2380: take over or hand back the screen an open viewer watches. */
export const leaseScreen = (input: { view_id: string; action: 'acquire' | 'release' }) => orpc().screen.lease(input)
/** TAL-2380: the screen as an open viewer sees it now; settles a take-over or hand-back whose outcome is unknown. */
export const fetchScreenView = (input: { view_id: string }) => orpc().screen.view(input)
// TAL-906: what read-aloud speaks for a message, prepared by the server.
export const prepareSpeech = (text: string) => orpc().speech.prepare({ text })
/** TAL-3243: the active profile's image and video generation models. */
export const fetchMediaModels = (query: MediaModelsQuery = {}) => orpc().mediaModels.list(query)
export const setMediaModel = (input: MediaModelSet) => orpc().mediaModels.set(input)
// TAL-2854: the profile's speaking voice in Settings › Speech.
export const fetchSpeechVoice = () => orpc().speech.voice()
export const setSpeechVoice = (input: SpeechVoiceSet) => orpc().speech.setVoice(input)
export const setSpeechKey = (api_key: string | null) => orpc().speech.setKey({ api_key })
export const searchSpeechVoices = (input: SpeechVoicesQuery) => orpc().speech.voices(input)
/** TAL-2854: `text` in the profile's own voice: `/api/tts` names no engine, so the profile's `tts.provider` speaks. */
export async function synthesizeSpeech(text: string, rate: number | null, signal?: AbortSignal): Promise<Blob> {
  const body = { text, ...(rate !== null && rate !== 1 ? { rate: `${String(Math.round((rate - 1) * 100))}%` } : {}) }
  const res = await contractFetch(new Request(resolveApiUrl('api/tts'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...(signal ? { signal } : {}) }), false)
  return res.blob()
}
export const transcribeRecording = (audio: Blob, filename: string, signal?: AbortSignal) => {
  const form = new FormData()
  form.set('file', audio, filename)
  return postForm('api/transcribe', form, TranscribeResponseSchema, { timeoutMs: 120_000, ...(signal ? { signal } : {}) })
}
export const rollbackUpload = (session_id: SessionId, rollback_tokens: string[]) => orpc().upload.rollback({ session_id, rollback_tokens })
export const goalCommand = (session_id: SessionId, args: string) => orpc().goal({ session_id, args })
// TAL-372: the session's background work, one shared record each; reading never consumes a result.
export const startBackground = (session_id: SessionId, prompt: string) => orpc().background.start({ session_id, prompt })
export const fetchBackgroundTasks = (session_id: SessionId, kind?: 'delegation' | 'process' | 'background_command') => orpc().background.tasks({ session_id, ...(kind ? { kind } : {}) })
export const fetchBackgroundResult = (session_id: SessionId, task_id: string) => orpc().background.result({ session_id, task_id })
export const stopBackgroundTask = (session_id: SessionId, task_id: string) => orpc().background.stop({ session_id, task_id })
export const steerBackgroundTask = (session_id: SessionId, task_id: string, text: string) => orpc().background.steer({ session_id, task_id, text })
export const dismissBackgroundTask = (session_id: SessionId, task_id: string) => orpc().background.dismiss({ session_id, task_id })
// TAL-518: `/btw` answers in a hidden copy of the chat; the reply streams on the returned `stream_id`.
export const askBtw = (session_id: SessionId, question: string) => orpc().btw({ session_id, question })
export const createShare = (session_id: SessionId) => orpc().share.create({ session_id })
export const revokeShare = (session_id: SessionId) => orpc().share.revoke({ session_id })
export const fetchShare = (token: string) => orpc().share.read({ token })
/** TAL-2314: the palette's rows for a typed command prefix, filtered, ranked and bounded by the server. */
export const fetchCommands = (prefix: string, session_id: SessionId | null, signal?: AbortSignal) => orpc().commands.list({ prefix, client: 'web', ...(session_id ? { session_id } : {}) }, signal ? { signal } : {})
export const classifyCommand = (text: string, session_id: SessionId | null, signal?: AbortSignal) => orpc().commands.classify({ text, ...(session_id ? { session_id } : {}) }, signal ? { signal } : {})
export const execCommand = (command: string, session_id?: SessionId, signal?: AbortSignal) => orpc().commands.exec({ command, ...(session_id ? { session_id } : {}) }, { signal: timeout(150_000, signal) })

// Workspaces and files
export const fetchWorkspaces = () => orpc().workspaces.list()
export const addWorkspace = (path: string, name?: string) => orpc().workspaces.add({ path, ...(name ? { name } : {}) })
export const removeWorkspace = (path: string) => orpc().workspaces.remove({ path })
export const renameWorkspace = (path: string, name: string) => orpc().workspaces.rename({ path, name })
export const reorderWorkspaces = (paths: string[]) => orpc().workspaces.reorder({ paths })
export const suggestWorkspaces = (prefix: string) => orpc().workspaces.suggest({ prefix })
export const listDir = (session_id: string, path = '.', showHidden = false, source?: 'workspace' | 'managed', page?: { cursor: string; signal: AbortSignal }) => orpc().files.list({
  session_id,
  path,
  ...(source ? { source } : {}),
  ...(source === 'managed' ? {} : { show_hidden: showHidden ? '1' : '0' }),
  ...(page ? { cursor: page.cursor } : {}),
}, page ? { signal: page.signal } : {})
export const readFile = (session_id: string, path: string, source?: 'workspace' | 'managed' | 'local') => orpc().files.read({ session_id, path, ...(source ? { source } : {}) })
/** `inline` asks for the sandboxed, frameable preview response (HTML, PDF). */
export const rawFileUrl = (session_id: string, path: string, inline?: boolean) => `api/file/raw${qs({ session_id, path, inline: flag(inline) })}`
/** TAL-2652: the server's access verdict for a raw or media URL it shipped, asked after a media element fails to load. */
export const fileAccess = (url: string, signal?: AbortSignal) => orpc().files.access({ url }, signal ? { signal } : {})
/** TAL-3093: read-only local file previews stream binary/image/PDF bytes through `/api/media`. */
export const mediaFileUrl = (session_id: string, path: string, inline?: boolean) => `api/media${qs({ path, session_id, inline: flag(inline) })}`
export const saveFile = (session_id: string, path: string, content: string, options: { source?: 'workspace' | 'managed'; base_revision?: string | undefined } = {}) => orpc().files.save({ session_id, path, content, ...options })
/** TAL-3242: a Markdown report written as the chosen formats into a fresh folder beside it. The server gives each of the
 * helper's two runs (plan, export) 330 s, so the request waits for both. */
export const exportReport = (session_id: string, path: string, formats: ReportExportFormat[], base_revision?: string) =>
  orpc().files.exportReport({ session_id, path, formats, ...(base_revision ? { base_revision } : {}) }, { signal: AbortSignal.timeout(700_000) })
/** TAL-262: an editable `.docx` preview's text, saved back as its paragraphs. */
export const saveOfficeFile = (session_id: string, path: string, content: string, base_revision?: string) => orpc().files.officeSave({ session_id, path, content, base_revision })
export const createFile = (session_id: string, path: string) => orpc().files.create({ session_id, path, content: '' })
export const createDir = (session_id: string, path: string) => orpc().files.createDir({ session_id, path })
export const renameEntry = (session_id: string, path: string, new_name: string) => orpc().files.rename({ session_id, path, new_name })
export const moveEntry = (session_id: string, path: string, dest_dir: string) => orpc().files.move({ session_id, path, dest_dir })
export const deleteEntry = (session_id: string, path: string, recursive: boolean) => orpc().files.delete({ session_id, path, recursive })
export const revealEntry = (session_id: string, path: string) => orpc().files.reveal({ session_id, path })
export const openInVsCode = (session_id: string, path: string) => orpc().files.openVsCode({ session_id, path })
export const folderDownloadUrl = (session_id: string, path: string) => `api/folder/download${qs({ session_id, path })}`
export const fetchGitInfo = (sessionId: string) => orpc().gitInfo({ session_id: sessionId })
// TAL-571: the Agent's file checkpoints for the session's own workspace (a worktree chat's included).
export const fetchCheckpoints = (session_id: string) => orpc().rollback.list({ session_id })
export const fetchCheckpointDiff = (session_id: string, checkpoint: string) => orpc().rollback.diff({ session_id, checkpoint })
/** `all` also overwrites the user's hand-edits, which a restore otherwise keeps (TAL-1260). */
export const restoreCheckpoint = (session_id: string, checkpoint: string, all: boolean) => orpc().rollback.restore({ session_id, checkpoint, all })
// TAL-605: a worktree chat's removal check, and the removal itself (`force` overrides the server's `force_required`).
export const fetchWorktreeStatus = (session_id: string) => orpc().worktree.status({ session_id })
export const removeWorktree = (session_id: string, force: boolean) => orpc().worktree.remove({ session_id, force })

// Panels
export const fetchSkills = ({ q = '', category = '' }: { q?: string; category?: string } = {}) => orpc().skills.list({ ...(q ? { q } : {}), ...(category ? { category } : {}) })
/** With `file`, one of the skill's `linked_files` instead of its SKILL.md. */
export const fetchSkillContent = (name: string, file?: string) => orpc().skills.content(file ? { name, file } : { name })
export const fetchSkillRevisions = (name: string, selection?: { revision?: string; compare_to?: string }, signal?: AbortSignal) => orpc().skills.revisions({ name, ...(selection?.revision ? { revision: selection.revision } : {}), ...(selection?.compare_to ? { compare_to: selection.compare_to } : {}) }, signal ? { signal } : {})
export const fetchSkillReplayPlan = (name: string, baseline: string, candidate: string) => orpc().skills.replayPlan({ name, baseline, candidate })
export const fetchSkillReplays = (name: string) => orpc().skills.replays({ name })
export const startSkillReplay = (input: Parameters<ReturnType<typeof orpc>['skills']['replayStart']>[0]) => orpc().skills.replayStart(input)
export const cancelSkillReplay = (id: string) => orpc().skills.replayCancel({ id })
// TAL-2717: `profile` is the one the page's data came from; the server refuses the write once another tab switched away from it.
export const saveSkill = (name: string, content: string, profile?: string) => orpc().skills.save({ name, content, profile })
export const deleteSkill = (name: string, profile?: string) => orpc().skills.delete({ name, profile })
export const toggleSkill = (name: string, enabled: boolean, profile?: string) => orpc().skills.toggle({ name, enabled, profile })
export const lockSkill = (name: string, locked: boolean, profile?: string) => orpc().skills.lock({ name, locked, profile })
export const fetchSkillsUsage = () => orpc().skills.usage()
/** TAL-819: the Agent's staged skill or memory writes; approve applies them, reject discards them. */
export const fetchPendingWrites = (kind: 'skills' | 'memory') => orpc().pendingWrites.list({ kind })
/** `writes` carry the `revision` the user reviewed; the server refuses an approval whose diff changed since. */
export const reviewPendingWrites = (verb: 'approve' | 'reject', kind: 'skills' | 'memory', writes: { id: string; revision: string }[]) => orpc().pendingWrites[verb]({ kind, writes })
export const previewMemoryCompaction = (body: { section: 'memory' | 'user'; revision: string }) => orpc().memory.compactionPreview(body, { signal: timeout(65_000) })
export const applyMemoryCompaction = (receipt: string) => orpc().memory.compactionApply({ receipt })
export const fetchMemory = (workspace?: string) => orpc().memory.get(workspace ? { workspace } : {})
/** `section` names the file: `memory`, `user`, or `soul`; `revision` is its `*_revision` the edit started from (TAL-784). */
export const writeMemory = (body: { section: 'memory' | 'user' | 'soul'; content: string; revision: string; profile?: string | undefined }) => orpc().memory.write(body)
export const fetchCronContextSources = (input: { profile?: string; editing_job_id?: string; exclude_job_id?: string; selected_refs?: string[] }) => orpc().crons.contextSources(input)
export const fetchCrons = (allProfiles = false) => orpc().crons.list({ ...(allProfiles ? { all_profiles: '1' } : {}), tab_id: tabId })
/** Each task action's route; its body is that route's contract input. */
const CRON_ROUTES = { create: 'create', update: 'update', delete: 'delete', run: 'runNow', stop: 'cancel', pause: 'pause', resume: 'resume' } as const
type CronRoutes = ReturnType<typeof orpc>['crons']
type CronAction = keyof typeof CRON_ROUTES
type CronActionBody<A extends CronAction> = Parameters<CronRoutes[(typeof CRON_ROUTES)[A]]>[0]
export const cronAction = <A extends CronAction>(action: A, body: CronActionBody<A>) =>
  (orpc().crons[CRON_ROUTES[action]] as (input: CronActionBody<A>) => ReturnType<CronRoutes[(typeof CRON_ROUTES)[A]]>)(body)
export const fetchCronHistory = (job_id: string, limit = 50, job_store?: string) => orpc().crons.history({ job_id, limit: String(limit), job_store })
export const fetchCronRun = (job_id: string, filename: string, job_store?: string) => orpc().crons.run({ job_id, filename, job_store })
export const fetchCronBlueprints = () => orpc().crons.blueprints()
export const fillCronBlueprint = (input: { key: string; values: Record<string, string> }) => orpc().crons.blueprintFill(input)
export const fetchCronDeliveryOptions = () => orpc().crons.deliveryOptions()
export const fetchCronScripts = () => orpc().crons.scripts()
export const fetchCronStatus = () => orpc().crons.status({})
export const fetchKanbanBoards = () => orpc().kanban.boards({})
/** Every Kanban read and write names the board the page shows (`board`), so a switch elsewhere cannot redirect it; omitted, the server uses its active board. */
const onBoard = (board: string | undefined, params: Record<string, string | boolean | undefined> = {}) => ({ ...(board ? { board } : {}), ...Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, typeof v === 'boolean' ? (v ? '1' : '0') : v])) })
export const fetchKanbanBoard = (board: string | undefined, params: Record<string, string | boolean | undefined> = {}) => orpc().kanban.board(onBoard(board, params))
export const fetchKanbanInspection = (board: string | undefined, params: Record<string, string | boolean | undefined> = {}) => orpc().kanban.inspection(onBoard(board, params))
export const switchKanbanBoard = (slug: string) => orpc().kanban.switchBoard({ slug })
type KanbanRoutes = ReturnType<typeof orpc>['kanban']
/** The real task action set: `patch`, `comments`, `block`, `unblock`, `dispatch` (archive is `patch {status: 'archived'}`). */
const KANBAN_TASK_ROUTES = { patch: 'patch', comments: 'comment', block: 'block', unblock: 'unblock', dispatch: 'dispatch' } as const
type KanbanTaskAction = keyof typeof KANBAN_TASK_ROUTES
/** A task action's body: its route's contract input without the task and board this wrapper adds; `dispatch` takes none. */
type KanbanTaskBody<A extends KanbanTaskAction> = A extends 'dispatch' ? Record<string, never> : Omit<Parameters<KanbanRoutes[(typeof KANBAN_TASK_ROUTES)[A]]>[0], 'task_id' | 'board'>
export const kanbanTaskAction = <A extends KanbanTaskAction>(board: string | undefined, id: string | number, action: A, body: KanbanTaskBody<A>) => {
  const input = action === 'dispatch' ? onBoard(board) : { task_id: String(id), ...body, ...onBoard(board) }
  return (orpc().kanban[KANBAN_TASK_ROUTES[action]] as (input: object) => ReturnType<KanbanRoutes[(typeof KANBAN_TASK_ROUTES)[A]]>)(input)
}
export const createKanbanTask = (board: string | undefined, body: Parameters<KanbanRoutes['createTask']>[0]) => orpc().kanban.createTask({ ...body, ...onBoard(board) })
export const fetchKanbanTaskLog = (board: string | undefined, id: string | number) => orpc().kanban.taskLog({ task_id: String(id), ...onBoard(board) })
export const fetchKanbanTask = (board: string | undefined, id: string | number) => orpc().kanban.task({ task_id: String(id), ...onBoard(board) })
export const fetchKanbanStats = (board: string | undefined) => orpc().kanban.stats(onBoard(board))
export const updateKanbanConfig = (lane_by_profile: boolean) => orpc().kanban.updateConfig({ lane_by_profile })
export const bulkKanbanStatus = (board: string | undefined, ids: string[], status: string) => orpc().kanban.bulk({ ids, status, ...onBoard(board) })
export const linkKanbanTasks = (board: string | undefined, parent_id: string, child_id: string) => orpc().kanban.link({ parent_id, child_id, ...onBoard(board) })
export const unlinkKanbanTasks = (board: string | undefined, parent_id: string, child_id: string) => orpc().kanban.unlink({ parent_id, child_id, ...onBoard(board) })
export const createKanbanBoard = (name: string) => orpc().kanban.createBoard({ name, switch: true })
/** Archives the board (the server's default); `?delete=1` would remove it. */
export const archiveKanbanBoard = (slug: string) => orpc().kanban.deleteBoard({ slug })
/** TAL-1117: the Usage period: a `days` preset, or the custom `start`/`end` exactly as typed; the server resolves and validates both. */
export interface InsightsQuery { days: number; start?: string | undefined; end?: string | undefined }
export const fetchInsights = ({ days, start, end }: InsightsQuery) => orpc().insights({ days: String(days), ...(start === undefined ? {} : { start }), ...(end === undefined ? {} : { end }) })
export const fetchLogs = (file: string, tail: number, q?: string, level?: 'warning' | 'error') => orpc().logs({ file, tail: String(tail), fallback: 'agent', ...(q ? { q } : {}), ...(level ? { level } : {}) })
export const fetchOnboarding = () => orpc().onboarding.status(undefined, { signal: timeout(45_000) })
type OnboardingRoutes = ReturnType<typeof orpc>['onboarding']
export const onboardingSetup = (body: Parameters<OnboardingRoutes['setup']>[0]) => orpc().onboarding.setup(body, { signal: timeout(60_000) })
export const onboardingProbe = (body: Parameters<OnboardingRoutes['probe']>[0]) => orpc().onboarding.probe(body, { signal: timeout(60_000) })
export const onboardingComplete = (body: NonNullable<Parameters<OnboardingRoutes['complete']>[0]> = {}) => orpc().onboarding.complete(body)
export const onboardingOauthStart = (provider: string) => orpc().onboarding.oauthStart({ provider }, { signal: timeout(60_000) })
export const onboardingOauthPoll = (flowId: string) => orpc().onboarding.oauthPoll({ flow_id: flowId })
export const onboardingOauthCancel = (flowId: string) => orpc().onboarding.oauthCancel({ flow_id: flowId })
export const fetchExtensionRegistry = (q = '') => orpc().extensions.registry(q ? { q } : {}, { signal: timeout(45_000) })
/** Each extension action's route; its body is that route's contract input. */
const EXTENSION_ROUTES = { install: 'install', uninstall: 'uninstall', toggle: 'toggle', 'sidecar-proxy-consent': 'consent' } as const
type ExtensionRoutes = ReturnType<typeof orpc>['extensions']
type ExtensionAction = keyof typeof EXTENSION_ROUTES
export const extensionAction = <A extends ExtensionAction>(action: A, body: Parameters<ExtensionRoutes[(typeof EXTENSION_ROUTES)[A]]>[0]) =>
  (orpc().extensions[EXTENSION_ROUTES[action]] as (input: typeof body, options: { signal: AbortSignal }) => ReturnType<ExtensionRoutes[(typeof EXTENSION_ROUTES)[A]]>)(body, { signal: timeout(120_000) })
export const fetchDashboardStatus = () => orpc().ops.dashboard()
export const fetchAgentHealth = () => orpc().ops.agent()
export const restartAgent = () => orpc().ops.restart({}, { signal: timeout(120_000) })
export const fetchSystemHealth = () => orpc().ops.system()
/** Passive reader: the server answers from cache and never fetches. */
export const fetchUpdatesCheck = () => orpc().updates.check(undefined, { signal: timeout(45_000) })
/** "Summarize with AI" for one target: the server summarizes its own last check (release notes on Stable) and writes the sections. */
export const fetchUpdatesSummary = (target: 'webui' | 'agent') => orpc().updates.summary({ target }, { signal: timeout(60_000) })
/** Manual "Check now": only POST `{force:true}` runs a real update check; an explicit `channel` wins over the persisted setting. */
export const checkUpdatesNow = (channel?: string, agentChannel?: AgentUpdateChannel) => orpc().updates.checkNow({ force: true, ...(channel ? { channel } : {}), ...(agentChannel ? { agent_channel: agentChannel } : {}) }, { signal: timeout(120_000) })
export const applyUpdates = (action: 'apply' | 'force' | 'clear_lock', channel?: string, target: 'webui' | 'agent' = 'webui', options: { agent_channel?: AgentUpdateChannel; confirmed_agent_revision?: string; agent_refresh_token?: string; version?: string; interrupt_token?: string; confirmed_web_version?: string } = {}) => {
  const u = orpc().updates
  // The tab id lets this tab's Updating dialog follow the operation the server starts.
  const body = { target, ...(channel ? { channel } : {}), ...options, tab_id: tabId }
  const opts = { signal: timeout(300_000) }
  return action === 'apply' ? u.apply(body, opts) : action === 'force' ? u.force(body, opts) : u.clearLock(body, opts)
}
/** The installed Web release's What's New and the server's decision for this tab's loaded build and stored token (TAL-1616). */
export const fetchWhatsNew = (observed: string | null) => orpc().whatsNew({ ...(loadedBuild ? { loaded_build: loadedBuild } : {}), ...(observed ? { observed } : {}) })
/** Every call names this tab so the server can show and resolve its tab-scoped refresh notice. */
export const fetchUpdateNotifications = () => orpc().updateNotifications.list({ tab_id: tabId, loaded_build: loadedBuild, cron_completions: '1' })
export const readUpdateNotification = (id: string) => orpc().updateNotifications.read({ id, read: true, tab_id: tabId })
export const dismissUpdateNotification = (id: string) => orpc().updateNotifications.dismiss({ id, dismiss: true, tab_id: tabId })
export const clearUpdateNotifications = () => orpc().updateNotifications.clear({ clear: true, tab_id: tabId, loaded_build: loadedBuild, cron_completions: '1' })
export const cancelUpdateNotification = (id: string) => orpc().updateNotifications.cancel({ id, cancel: true })
export const performUpdateNotificationAction = (id: string, action_id: string) => orpc().updateNotifications.action({ id, action_id, perform: true, tab_id: tabId })
export const updatePlugin = (key: string, accept_caution = false, consent_token?: string) => orpc().pluginUpdate({ key, accept_caution, ...(consent_token ? { consent_token } : {}) }, { signal: new AbortController().signal })
export const updateAllPlugins = () => orpc().pluginUpdateAll(undefined, { signal: new AbortController().signal })
export const setPluginAutoUpdate = (enabled: boolean) => orpc().pluginAutoUpdate({ enabled })
export const setPluginEnabled = (key: string, enabled: boolean) => orpc().pluginEnabled({ key, enabled })
export const fetchPlugins = (q = '') => orpc().plugins(q ? { q } : {})
export const fetchPluginCatalog = (query = '', offset = 0) => orpc().pluginCatalog({ query, offset, limit: 20 })
export const installPlugin = (name: string, consent_token?: string, grant_capabilities?: boolean) => orpc().pluginInstall({ name, ...(consent_token ? { consent_token } : {}), ...(grant_capabilities !== undefined ? { grant_capabilities } : {}) }, { signal: new AbortController().signal })
export const savePluginSettings = (key: string, values: Parameters<ReturnType<typeof orpc>['pluginSettings']>[0]['values'], secrets: Record<string, string>) => orpc().pluginSettings({ key, values, secrets })
export const pluginOauthRedirect = (flowId: string, url: string) => orpc().pluginOAuthRedirect({ flow_id: flowId, url })
export const pluginOauthLogout = (key: string, id: string) => orpc().pluginOAuthLogout({ key, id })
export const setPluginIdleTaskPaused = (key: string, task: string, paused: boolean) => orpc().pluginIdleTask({ key, task, paused })
export const fetchMcpServers = () => orpc().mcp.servers()
export const saveMcpCostPolicy = (name: string, config_revision: string, cost_policy: NonNullable<Parameters<ReturnType<typeof orpc>['mcp']['update']>[0]['cost_policy']>) => orpc().mcp.update({ name, config_revision, cost_policy })
export const saveMcpEvents = (name: string, events: boolean) => orpc().mcp.update({ name, events })
export const saveMcpParallelCalls = (name: string, parallel_calls: boolean, endpoint_revision: string) => orpc().mcp.update({ name, parallel_calls, ...(parallel_calls ? { endpoint_revision } : {}) })
export const saveMcpToolFilter = (name: string, tools: { include?: string[]; exclude?: string[] } | null) => orpc().mcp.update({ name, tools })
export const fetchMcpTools = (q: string) => orpc().mcp.tools(q ? { q } : {})
export const toggleMcpServer = (name: string, enabled: boolean) => orpc().mcp.toggle({ name, enabled })
export const fetchConnectorsAvailable = () => orpc().connectors.available()
export const fetchConnectors = () => orpc().connectors.page()
export const dismissConnectorOffer = (offer_id: string) => orpc().connectors.dismissOffer({ offer_id })
export const fetchConnectorTools = (connector: string, q = '') => orpc().connectors.tools(q ? { connector, q } : { connector })
export const setConnectorRule = (connector: string, revision: string, change: { enabled: boolean } | { tool: string; tool_enabled: boolean }) => orpc().connectors.setPolicy({ connector, revision, ...change })
/** A connect waits for the app's authorization link (up to 31 s on the server). */
export const connectConnector = (connector: string, nous_account_id?: string) => orpc().connectors.connect({ connector, ...(nous_account_id ? { nous_account_id } : {}) }, { signal: timeout(60_000) })
export const removeConnectorAccount = (connection_id: string) => orpc().connectors.removeAccount({ connection_id })
/** TAL-1317: `owner` is the view's own field; with it, the server reads and answers that canonical owner's operation. */
export const fetchConnectorOperation = (op_id: string, owner?: ConnectorOperationView['owner']) => orpc().connectors.operation({ op_id, ...owner })
export const respondConnectorOperation = (move: { op_id: string; action: 'skip' | 'retry' | 'approve' | 'continue' | 'wake'; target?: string; env?: Record<string, string>; session_id?: string; authority_epoch?: number }) =>
  orpc().connectors.respond(move, { signal: timeout(60_000) })
export const shutdownServer = () => orpc().ops.shutdown({})
export const fetchAgentBackup = () => orpc().agentBackup.status()
export const createAgentBackup = () => orpc().agentBackup.create({ scope: 'agent_home' })
export const fetchAgentRestore = () => orpc().agentBackup.restoreStatus()
export const confirmAgentRestore = (id: string) => orpc().agentBackup.restoreConfirm({ id, confirmed: true })
export const uploadAgentRestore = (file: File) => request(`api/agent-backup/restore/upload${qs({ name: file.name })}`, {
  method: 'POST', body: file, schema: AgentRestoreStatusSchema, headers: { 'Content-Type': 'application/zip' },
  retries: 0, timeoutMs: 0,
})
export const discardAgentBackup = (id: string) => orpc().agentBackup.discard({ id })

export const fetchContextDetail = (session_id: string, context_detail_key: string, signal?: AbortSignal) => orpc().session.contextDetail({ session_id, context_detail_key }, { ...(signal ? { signal } : {}) })

// Explicit cross-chat prompt runs share automation ownership, never the browser drain.
export const fetchPromptQueues = () => orpc().promptQueues.list()
export const createPromptQueue = (input: Parameters<ReturnType<typeof orpc>['promptQueues']['create']>[0]) => orpc().promptQueues.create(input)
export const editPromptQueue = (input: Parameters<ReturnType<typeof orpc>['promptQueues']['edit']>[0]) => orpc().promptQueues.edit(input)
export const promptQueueAction = (input: Parameters<ReturnType<typeof orpc>['promptQueues']['action']>[0]) => orpc().promptQueues.action(input)

export const setDelegation = (write: DelegationWrite) => orpc().models.delegation(write)

// Profile import is a native operation. Unknown writes reconcile through a read-only result route.
export const discoverAgentImports = () => orpc().profileImport.discover()
export const previewAgentImport = (agent: AgentImportSource, export_text?: string) => orpc().profileImport.preview(export_text === undefined ? { agent } : { agent, export_text }, { signal: timeout(120_000) })
export const applyAgentImport = (receipt: string) => orpc().profileImport.apply({ receipt }, { signal: timeout(120_000) })
export const agentImportResult = (receipt: string) => orpc().profileImport.result({ receipt })

export const fetchFeedbackDiagnostics = () => orpc().feedback.diagnostics()
export const submitFeedback = (input: z.infer<typeof FeedbackSubmitSchema>) => orpc().feedback.submit(input)
export const fetchFeedbackOptions = () => orpc().feedback.options()
/** Stage one compressed feedback file; its `attachmentId` goes on `submitFeedback` within an hour. */
export const uploadFeedbackAttachment = (file: Blob, contentType: FeedbackAttachmentType) => {
  const form = new FormData()
  form.set('contentType', contentType)
  form.set('file', file)
  return postForm('api/feedback/attachments', form, FeedbackAttachmentStagedSchema, { timeoutMs: 120_000 })
}
