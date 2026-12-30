import { AcceptedSourceReferenceSchema, ApprovalPendingSchema, CommandDecisionSchema, CommandRowSchema, SessionNoticeSchema, BackgroundLinkSchema, ApprovalRespondRequestSchema, ApprovalRespondResponseSchema, AuxiliaryReasoningSchema, CRON_REASONING_EFFORT_OPTIONS, ReasoningEffortSchema, SessionNewRequestSchema } from './views.js'
import { settingsContract, ReasoningUnsupportedSchema } from './routes/settings.js'
import { toolsContract } from './routes/tools.js'
import { SessionStreamEventSchema } from './sse.js'
import { ScreenLeaseInputSchema, ScreenViewSchema } from './screen.js'
import { AgentBackupStatusSchema } from './agent-backup.js'
import { RpcRequestSchema } from './sidecar/rpc.js'
import { SIDECAR_METHODS } from './sidecar/index.js'
import { ModelConfirmationRequiredSchema, sessionsContract } from './routes/sessions.js'
import { BackgroundTasksResponseSchema, ConnectorsPageSchema, ChatStartResponseSchema, DelegationStatusSchema, MessageSchema, SessionSchema, ToolCallSchema } from './views.js'
import { ConnectorOperationSnapshotSchema, ConnectorOperationViewSchema } from './connector-operation.js'
import { ExecutionModesSchema, GatewaySessionParamsSchema, ModelChangeSchema, OwnerAttachmentSchema, OwnerActionRequestSchema, GatewaySessionResultSchema, SideLaunchSchema } from './gateway-session.js'
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { CronBlueprintsSchema, CronBlueprintFillSchema, AgentHealthSchema, SystemHealthSchema, ErrorBodySchema, ChatEventSchema, InsightsSchema, ClarifyPendingEnvelopeSchema, MemoryWriteRefusalSchema, ModelsSchema, SettingsModelPickerSchema, OffPeakStatusSchema, ProviderQuotasSchema, SkillsSchema, SpeechPrepareSchema, TtsFailureSchema, TranscribeResponseSchema, TranscribeStreamEndSchema, TranscribeStreamEventSchema, TranscribeStreamStartSchema, UpdatesCheckSchema, UpdateNotificationsSchema, UpdateNotificationSchema, UpdateApplySchema, SteerSendNowResponseSchema, TALARIA_TOOL_NAMES, WhatsNewAnnouncementSchema, WhatsNewStateSchema } from './index.js'

const shared = (path: string): unknown => JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../contracts', path), 'utf8'))

describe('contracts package', () => {
  it('carries the exact turn and voice marker on the viewed chat feed', () => {
    const data = shared('fixtures/spoken-server-turn.json') as Record<string, unknown>
    const event = 'server_turn_started'
    expect(SessionStreamEventSchema.parse({ event, data }).data).toEqual(data)
    expect(SessionStreamEventSchema.safeParse({ event, data: { ...data, voice_turn: 'true' } }).success).toBe(false)
  })

  it('requires text and work identity on a Talk check-in', () => {
    const data = shared('fixtures/talk-checkin.json') as Record<string, unknown>
    const event = 'talk_checkin'
    expect(SessionStreamEventSchema.parse({ event, data }).data).toEqual(data)
    expect(SessionStreamEventSchema.safeParse({ event, data: { ...data, work_id: '' } }).success).toBe(false)
  })

  it('names a speech failure by its condition, on the failed response and on the Talk feed (TAL-3085)', () => {
    const fixture = shared('fixtures/speech-stream.json') as Record<string, Record<string, unknown>>
    for (const condition of ['tts_quota_exceeded', 'tts_auth_failed', 'tts_failed']) expect(TtsFailureSchema.parse(fixture[condition]).condition).toBe(condition)
    expect(TtsFailureSchema.safeParse({ error: 'Speech failed', condition: 'quota_exceeded' }).success).toBe(false)
    const data = fixture.speech_failed!
    expect(SessionStreamEventSchema.parse({ event: 'speech_failed', data }).data).toEqual(data)
    expect(SessionStreamEventSchema.safeParse({ event: 'speech_failed', data: { ...data, turn_id: '' } }).success).toBe(false)
  })

  it('accepts an optional settled spoken reply as text (TAL-2898)', () => {
    const fixture = shared('fixtures/spoken-reply.json') as { messages: Record<string, unknown>[] }
    const row = fixture.messages[2]!
    expect(MessageSchema.parse(row)._spoken_reply).toBe(row._spoken_reply)
    expect(MessageSchema.safeParse(fixture.messages[1]).success).toBe(true)
    expect(MessageSchema.safeParse({ ...row, _spoken_reply: false }).success).toBe(false)
  })

  it('keeps live, cold and unknown cache status distinct on snapshots and usage', () => {
    const examples = shared('fixtures/prompt-cache-status.json') as Record<string, { prompt_cache?: unknown }>
    const { session } = shared('fixtures/web-native-todos.json') as { session: Record<string, unknown> }
    for (const status of Object.values(examples)) {
      expect(SessionSchema.parse({ ...session, ...status }).prompt_cache).toEqual(status.prompt_cache)
      const frame = { event: 'metering', data: { usage: { input_tokens: 10, output_tokens: 3, estimated_cost: null, cache_read_tokens: 5, cache_write_tokens: 0, ...status } } }
      expect(ChatEventSchema.safeParse(frame).success).toBe(true)
    }
    expect(SessionSchema.safeParse({ ...session, prompt_cache: { state: 'live', warm_until: 1e20, remaining_seconds: 1 } }).success).toBe(false)
  })
  it('shares explicit native todo display values and counts while accepting older owner omission', () => {
    const fixture = shared('fixtures/web-native-todos.json') as { owner: Record<string, unknown>; public: Record<string, unknown>; session: Record<string, unknown> }
    const state = { ...fixture.owner, ...fixture.public }
    const session = SessionSchema.parse(fixture.session)
    expect(session.todo_state).toMatchObject(fixture.public)
    const event = ChatEventSchema.parse({ event: 'todo_state', data: { session_id: 'native-todo', ...state } })
    expect(event.data).toMatchObject(fixture.public)
    expect(SessionSchema.parse({ ...fixture.session, todo_state: undefined }).todo_state).toBeUndefined()
  })
  it('parses every shared command decision and refuses one without its fields (TAL-1927)', () => {
    const { cases } = shared('fixtures/command-decisions.json') as { cases: { decision: unknown }[] }
    for (const { decision } of cases) expect(CommandDecisionSchema.parse(decision)).toEqual(decision)
    expect(CommandDecisionSchema.safeParse({ kind: 'unsupported', name: 'agents' }).success).toBe(false)
  })
  it('pins server reasoning visibility and the older-server fallback', () => {
    const fixture = shared('fixtures/reasoning-display.json') as Record<string, unknown>
    const hidden = SessionSchema.parse(fixture.hidden)
    const shown = SessionSchema.parse(fixture.shown)
    const legacy = SessionSchema.parse(fixture.legacy)
    expect(hidden.show_reasoning).toBe(false)
    expect(hidden.messages?.[0]?.reasoning).toBe('')
    expect(shown.show_reasoning).toBe(true)
    expect(shown.messages?.[0]?.reasoning).toBe('Synthetic thought')
    expect(legacy.show_reasoning).toBeUndefined()
    expect(legacy.messages?.[0]?.reasoning).toBe('Synthetic thought')
  })
  it('shares bounded source pointers and accepted labels without requiring them from older clients', () => {
    const fixture = shared('fixtures/session-references.json') as { request: unknown; accepted: unknown }
    expect(SessionNewRequestSchema.parse(fixture.request)).toEqual(fixture.request)
    expect(AcceptedSourceReferenceSchema.array().parse(fixture.accepted)).toEqual(fixture.accepted)
    expect(SessionNewRequestSchema.parse({})).toEqual({})
    const pointer = { session_id: '../private', tip_session_id: 'tip', profile: 'default' }
    expect(SessionNewRequestSchema.safeParse({ source_references: [pointer] }).success).toBe(false)
  })
  it('preserves the Web connector sign-in state and accepts older page responses', () => {
    const fixture = shared('fixtures/connectors.json') as {
      page: unknown
      sign_in_page: unknown
      connect_card: unknown
      native_connection: { pending_connection: unknown; view: unknown }
      mcp_operations: Record<'update' | 'disable' | 'remove', unknown>
    }
    expect(ConnectorsPageSchema.parse(fixture.page)).toEqual(fixture.page)
    expect(ConnectorsPageSchema.parse(fixture.sign_in_page)).toEqual(fixture.sign_in_page)
    expect(ConnectorsPageSchema.parse({ available: false, connectors: [], policy_revision: null, rules_error: null }).sign_in_required).toBe(false)
    expect(ConnectorOperationViewSchema.parse(fixture.connect_card)).toEqual(fixture.connect_card)
    expect(ConnectorOperationSnapshotSchema.parse(fixture.native_connection.pending_connection)).toEqual(fixture.native_connection.pending_connection)
    expect(ConnectorOperationViewSchema.parse(fixture.native_connection.view)).toEqual(fixture.native_connection.view)
    for (const view of Object.values(fixture.mcp_operations)) {
      expect(ConnectorOperationViewSchema.parse(view)).toEqual(view)
    }
  })
  it('pins the server-computed reaction view and closed owner request', () => {
    const fixture = shared('fixtures/web-reactions.json') as { message: unknown }
    expect(MessageSchema.parse(fixture.message)).toEqual(fixture.message)
    const request = { session_id: 'canonical', action: 'react', row_id: 42, emoji: '👍' }
    expect(OwnerActionRequestSchema.parse(request)).toEqual(request)
    for (const extra of [{ author: 'agent' }, { emoji: 'text' }, { row_id: 0 }, { row_id: true }]) {
      expect(OwnerActionRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false)
    }
  })
  it('preserves the scheduled-chat refusal and nonretryable recovery instruction', () => {
    const fixture = shared('fixtures/native-cron-refusal.json') as { event: unknown }
    expect(ChatEventSchema.parse(fixture.event)).toEqual(fixture.event)
  })
  it('shares native idle notices and session invalidation with both clients', () => {
    const fixture = shared('fixtures/web-native-notices.json') as { session: unknown; invalidation: unknown }
    const session = SessionSchema.parse(fixture.session)
    expect(session.notices?.map((notice) => notice.text)).toEqual(['Project plugins were skipped', 'Plugin finished'])
    expect(session.active_stream_id).toBeNull()
    expect(session.is_streaming).toBe(false)
    expect(SessionStreamEventSchema.parse(fixture.invalidation).data.session_id).toBe(session.session_id)
    expect(SessionStreamEventSchema.safeParse({ event: 'session-updated', data: {} }).success).toBe(false)
  })

  it('accepts the shared closed voice-stop receipt and existing suppressed response', () => {
    const fixture = shared('fixtures/gateway-owner.json') as { voice_stop_receipt: unknown; voice_stop_response: unknown }
    const result = { state: 'attached', reason: null, snapshot: null, receipt: fixture.voice_stop_receipt }
    expect(GatewaySessionResultSchema.parse(result).receipt).toEqual({ voice_stopped: true })
    const response = ChatStartResponseSchema.parse(fixture.voice_stop_response)
    expect(response).toMatchObject({ ok: true, status: 'suppressed', reason: 'voice_stopped' })
    expect(response).not.toHaveProperty('stream_id')
    for (const receipt of [{ voice_stopped: false }, { voice_stopped: 'true' }, { voice_stopped: true, operation: 'model' }]) {
      expect(GatewaySessionResultSchema.safeParse({ ...result, receipt }).success).toBe(false)
    }
  })
  it('preserves chat identity and profile intent at the shared reasoning boundary', () => {
    const fixture = shared('fixtures/reasoning-scope.json') as { effort: unknown; reset: unknown; profile: unknown; refusal: unknown; status: unknown }
    const input = settingsContract.reasoning.set['~orpc'].inputSchema!
    for (const request of [fixture.effort, fixture.reset, fixture.profile]) expect(input.parse(request)).toEqual(request)
    expect(input.safeParse({ effort: 'high', session_id: '' }).success).toBe(false)
    expect(input.safeParse({ effort: '', session_id: '   ' }).success).toBe(false)
    expect(input.safeParse({ effort: 'high', session_id: null }).success).toBe(false)
    expect(ReasoningUnsupportedSchema.parse(fixture.refusal)).toEqual(fixture.refusal)
    expect(settingsContract.reasoning.get['~orpc'].outputSchema!.parse(fixture.status)).toEqual(fixture.status)
    // TAL-1647: a chat reads its own effort, and its session row carries the stored choice (null inherits the profile).
    const scoped = shared('fixtures/reasoning-scope.json') as { read: unknown; session: unknown; inherited: unknown }
    expect(settingsContract.reasoning.get['~orpc'].inputSchema!.parse(scoped.read)).toEqual(scoped.read)
    expect(settingsContract.reasoning.get['~orpc'].inputSchema!.safeParse({ session_id: '  ' }).success).toBe(false)
    for (const row of [scoped.session, scoped.inherited]) expect(SessionSchema.pick({ session_id: true, reasoning_effort: true }).parse(row)).toEqual(row)
  })
  it('pins a chat speed write, its status and refusal for every consumer (TAL-1423)', () => {
    const { speed } = shared('fixtures/reasoning-scope.json') as { speed: { write: unknown; status: unknown; unavailable: unknown; refusal: unknown } }
    expect(settingsContract.reasoning.set['~orpc'].inputSchema!.parse(speed.write)).toEqual(speed.write)
    expect(settingsContract.reasoning.set['~orpc'].inputSchema!.safeParse({ session_id: 'direct-chat', service_tier: 'fast' }).success).toBe(false)
    for (const status of [speed.status, speed.unavailable]) expect(settingsContract.reasoning.get['~orpc'].outputSchema!.parse(status)).toEqual(status)
    expect(ReasoningUnsupportedSchema.parse(speed.refusal)).toEqual(speed.refusal)
  })
  it('includes persistent in the shared reasoning effort enum and fixture (TAL-3247)', () => {
    expect(ReasoningEffortSchema.parse('persistent')).toBe('persistent')
    expect(CRON_REASONING_EFFORT_OPTIONS).toContain('persistent')
    const { persistent } = shared('fixtures/reasoning-scope.json') as { persistent: { write: unknown; status: unknown; refusal: unknown } }
    expect(settingsContract.reasoning.set['~orpc'].inputSchema!.parse(persistent.write)).toEqual(persistent.write)
    expect(settingsContract.reasoning.get['~orpc'].outputSchema!.parse(persistent.status)).toEqual(persistent.status)
    expect(ErrorBodySchema.parse(persistent.refusal)).toEqual(persistent.refusal)
  })
  it('pins every auxiliary reasoning state and the effort write for every consumer (TAL-1285)', () => {
    const fixture = shared('fixtures/auxiliary-reasoning.json') as Record<string, unknown>
    for (const state of Object.values(fixture)) expect(AuxiliaryReasoningSchema.parse(state)).toEqual(state)
    const input = settingsContract.models.set['~orpc'].inputSchema!
    for (const request of [{ scope: 'auxiliary', task: 'compression', reasoning_effort: 'high' }, { scope: 'auxiliary', task: 'compression', reasoning_effort: null }, { scope: 'auxiliary', task: 'compression', provider: 'openai', model: 'small-model', reasoning_effort: 'low' }]) expect(input.parse(request)).toEqual(request)
    expect(AuxiliaryReasoningSchema.safeParse({ ...(fixture.explicit as object), unavailable: 'later' }).success).toBe(false)
    const preview = (shared('fixtures/reasoning-scope.json') as { auxiliary_preview: { read: unknown; status: unknown } }).auxiliary_preview
    expect(settingsContract.reasoning.get['~orpc'].inputSchema!.parse(preview.read)).toEqual(preview.read)
    expect(settingsContract.reasoning.get['~orpc'].outputSchema!.parse(preview.status)).toEqual(preview.status)
  })
  it('shares live MCP progress between SSE and the running tool view', () => {
    const fixture = shared('fixtures/tool-progress.json') as { running: unknown; completed: unknown; tool: unknown }
    expect(ChatEventSchema.parse(fixture.running)).toEqual(fixture.running)
    expect(ChatEventSchema.parse(fixture.completed)).toEqual(fixture.completed)
    expect(ToolCallSchema.parse(fixture.tool)).toEqual(fixture.tool)
    expect(ToolCallSchema.parse({ id: 'old-agent', name: 'tool' }).progress).toBeUndefined()
  })
  it('names the same Talaria tools as the shared fixture the sidecar registry is checked against (TAL-2317)', () => {
    const fixture = shared('fixtures/talaria-tool-names.json') as { talaria: string[]; harness: string[] }
    expect([...fixture.talaria, ...fixture.harness]).toEqual([...TALARIA_TOOL_NAMES])
  })
  it('validates the companion page focus path frames and session field (TAL-1458)', () => {
    const fixture = shared('fixtures/focus-path.json') as { tool_a: unknown; tool_b: unknown; shell: unknown; session: { focus_path: string } }
    for (const frame of [fixture.tool_a, fixture.tool_b, fixture.shell]) expect(ChatEventSchema.parse(frame)).toEqual(frame)
    expect(SessionSchema.shape.focus_path.parse(fixture.session.focus_path)).toBe(fixture.session.focus_path)
  })
  it('carries the first unread row key on the chat-open session, and older servers omit it (TAL-2676)', () => {
    const { session } = shared('fixtures/unread-from-message.json') as { session: Record<string, unknown> }
    expect(SessionSchema.parse(session).unread_from_message_id).toBe('m3')
    expect(SessionSchema.parse({ ...session, unread_from_message_id: undefined }).unread_from_message_id).toBeUndefined()
  })
  it('carries a running delegated child\'s reread delay, and null once it settles (TAL-1760)', () => {
    const fixture = shared('fixtures/running-subagent.json') as { running: unknown; settled: unknown }
    expect(SessionSchema.parse(fixture.running)).toMatchObject({ activity_phase: 'running', refresh_after: 5 })
    expect(SessionSchema.parse(fixture.settled)).toMatchObject({ activity_phase: 'completed', refresh_after: null })
    expect(SessionSchema.shape.refresh_after.safeParse(0).success).toBe(false)
  })
  it('accepts optional opaque startup correlation without requiring it from older peers', () => {
    const request = { jsonrpc: '2.0', id: 1, method: 'chat.start', params: {} }
    expect(RpcRequestSchema.parse(request)).toEqual(request)
    const correlated = { ...request, trace_id: '11111111-1111-4111-8111-111111111111' }
    expect(RpcRequestSchema.parse(correlated)).toEqual(correlated)
    expect(RpcRequestSchema.safeParse({ ...request, trace_id: '/private/prompt-or-secret' }).success).toBe(false)
  })
  it('validates the native model confirmation refusal against the canonical server schema', () => {
    const fixture = shared('fixtures/model-confirmation.json') as { request: unknown; refusal: unknown }
    expect(sessionsContract.session.update['~orpc'].inputSchema!.parse(fixture.request)).toEqual(fixture.request)
    expect(ModelConfirmationRequiredSchema.parse(fixture.refusal).warnings.map((warning) => warning.kind)).toEqual(['data_policy', 'context_cache'])
  })
  it('carries an owner chat\'s own reasoning control and its fenced writes (TAL-1319)', () => {
    const { reasoning } = shared('fixtures/gateway-owner.json') as { reasoning: Record<'pinned' | 'clamped' | 'provider_default' | 'deferred' | 'restarting', { attachment: unknown }> & { requests: Record<string, unknown> } }
    for (const name of ['pinned', 'clamped', 'provider_default', 'deferred', 'restarting'] as const) expect(OwnerAttachmentSchema.parse(reasoning[name].attachment)).toEqual(reasoning[name].attachment)
    for (const write of Object.values(reasoning.requests)) expect(OwnerActionRequestSchema.parse(write)).toEqual(write)
    expect(GatewaySessionParamsSchema.shape.operation.unwrap().options).toContain('reasoning')
    // An older server omits the field, and the attachment stays valid.
    expect(OwnerAttachmentSchema.parse((shared('fixtures/gateway-owner.json') as { normal: unknown }).normal)).not.toHaveProperty('reasoning_control')
    expect(ModelChangeSchema.parse({ state: 'confirmation_required', confirm: 'token', model: 'picked', reasoning: 'high' }).reasoning).toBe('high')
  })
  it('carries an approval\'s held call, its explanation and a delegation row\'s subagents (TAL-2333, TAL-2022)', () => {
    const fixture = shared('fixtures/tool-approval-and-agents.json') as Record<'approval_write' | 'approval_shell' | 'approval_mcp' | 'delegate_background', unknown> & { approval_scopes: { pending: unknown }[]; approval_explanations: unknown[] }
    for (const pending of [fixture.approval_write, fixture.approval_shell, fixture.approval_mcp, ...fixture.approval_scopes.map((entry) => entry.pending), ...fixture.approval_explanations]) expect(ApprovalPendingSchema.parse(pending)).toEqual(pending)
    expect(BackgroundLinkSchema.parse(fixture.delegate_background)).toEqual(fixture.delegate_background)
    // An older server sends neither.
    expect(BackgroundLinkSchema.parse({ task_ids: [], status: 'running', agents: { total: 1, completed: 0, failed: 0, running: 1 } }).agents_detail).toBeUndefined()
  })
  it('carries a deny with an instruction and the owner verdict on its steer (TAL-1912)', () => {
    const { approval_instruction: fixture } = shared('fixtures/gateway-owner.json') as { approval_instruction: { pending: unknown; request: unknown; responses: Record<string, unknown>; steer_receipt: unknown } }
    expect(ApprovalPendingSchema.parse(fixture.pending)).toEqual(fixture.pending)
    expect(ApprovalRespondRequestSchema.parse(fixture.request)).toEqual(fixture.request)
    for (const response of Object.values(fixture.responses)) expect(ApprovalRespondResponseSchema.parse(response)).toEqual(response)
    expect(GatewaySessionResultSchema.parse({ state: 'attached', reason: null, snapshot: null, receipt: fixture.steer_receipt }).receipt).toEqual(fixture.steer_receipt)
    expect(GatewaySessionResultSchema.safeParse({ state: 'attached', reason: null, snapshot: null, receipt: { status: 'delivered', text: 'x' } }).success).toBe(false)
    expect(ApprovalRespondResponseSchema.safeParse({ ok: true, instruction_outcome: 'lost' }).success).toBe(false)
  })
  it('preserves optional bounded pending_steer on terminal gateway admission receipts (TAL-3123)', () => {
    const base = { admission_id: 'adm-1', sequence: 1, status: 'terminal' as const, outcome: 'failed', authority_epoch: 1, execution_generation: 1 }
    const withSteer = GatewaySessionResultSchema.parse({ state: 'attached', reason: null, snapshot: null, receipt: { ...base, pending_steer: 'check the logs' } })
    expect(withSteer.receipt).toEqual({ ...base, pending_steer: 'check the logs' })
    const older = GatewaySessionResultSchema.parse({ state: 'attached', reason: null, snapshot: null, receipt: base })
    expect(older.receipt).toEqual(base)
    expect(GatewaySessionResultSchema.safeParse({ state: 'attached', reason: null, snapshot: null, receipt: { ...base, pending_steer: 'x'.repeat(64_001) } }).success).toBe(false)
  })
  it('preserves recorded owner capabilities and explicit unknown recovery actions', () => {
    const fixture = shared('fixtures/gateway-owner.json') as Record<string, unknown>
    const normal = OwnerAttachmentSchema.parse(fixture.normal)
    const unknown = OwnerAttachmentSchema.parse(fixture.unknown)
    const served = OwnerAttachmentSchema.parse(fixture.served)
    const restarting = OwnerAttachmentSchema.parse(fixture.restarting)
    expect(normal).toMatchObject({ state: 'attached', can_submit: true, can_attach: false })
    expect(unknown).toMatchObject({ can_submit: false, admissions: [{ status: 'unknown', actions: ['retry', 'discard'] }] })
    expect(served.reason).toBe('served_profile_sessions_unavailable')
    expect(restarting).toMatchObject({ state: 'attached', restarting: true, can_submit: false })
    expect(normal.restarting).toBe(false)
    expect(OwnerActionRequestSchema.safeParse({ session_id: 'fixture', action: 'discard', admission_id: 'input' }).success).toBe(false)
    expect(OwnerActionRequestSchema.safeParse({ session_id: 'fixture', action: 'mutate', operation: 'delete', request_id: 'request', expected_revision: 1, execution_generation: 2, payload: {} }).success).toBe(false)
  })
  it('accepts optional owner terminal_backend and approval_mode on v1.0.1 attachments and omits them on older snapshots (TAL-3118)', () => {
    const base = (shared('fixtures/gateway-owner.json') as { normal: Record<string, unknown> }).normal
    const legacy = OwnerAttachmentSchema.parse(base)
    expect(legacy).not.toHaveProperty('terminal_backend')
    expect(legacy).not.toHaveProperty('approval_mode')
    const current = OwnerAttachmentSchema.parse({ ...base, terminal_backend: 'docker', approval_mode: 'smart' })
    expect(current.terminal_backend).toBe('docker')
    expect(current.approval_mode).toBe('smart')
    expect(OwnerAttachmentSchema.safeParse({ ...base, approval_mode: 'invalid' }).success).toBe(false)
    const snap = GatewaySessionResultSchema.parse({
      state: 'attached', reason: null, receipt: null,
      snapshot: {
        session_id: 's1', stored_session_id: 's1', messages: [], message_count: 0,
        running: false, authority_epoch: 1, replay_epoch: 'e1', last_sequence: 1,
        subscription_id: 'sub', revision: 1, execution_generation: 1, pending: [], prompts: [],
        info: { title: 'Chat', terminal_backend: 'local', approval_mode: 'off' },
      },
    })
    expect(snap.snapshot?.info).toMatchObject({ terminal_backend: 'local', approval_mode: 'off' })
  })
  it('preserves the shared readiness projection across health, refusal, and replay', () => {
    const fixture = shared('fixtures/chat-readiness.json') as { recovery: { health: unknown; http: unknown; event: unknown }[]; completed_update: unknown; legacy: unknown }
    for (const row of fixture.recovery) {
      const health = AgentHealthSchema.parse(row.health)
      const http = ErrorBodySchema.parse(row.http)
      const event = ChatEventSchema.parse(row.event)
      expect(health.chat?.available).toBe(false)
      if (!health.chat || health.chat.available || event.event !== 'apperror') throw new Error('invalid recovery fixture')
      for (const key of ['agent_runtime_reason', 'agent_update_state', 'retryable', 'restart_scheduled'] as const) {
        expect(http[key]).toEqual(health.chat[key])
        expect(event.data[key]).toEqual(health.chat[key])
      }
    }
    expect(AgentHealthSchema.parse(fixture.completed_update)).toMatchObject({ chat: { available: true, condition: null }, display_state: 'ok', display_reason: null })
    expect(AgentHealthSchema.parse(fixture.legacy).chat).toEqual({ available: false, condition: 'agent_runtime_stale' })
  })

  it('describes the System health row and disk level (TAL-2162)', () => {
    const fixture = shared('fixtures/system-health.json') as Record<string, unknown>
    expect(Object.fromEntries(Object.entries(fixture).map(([k, v]) => { const h = SystemHealthSchema.parse(v); return [k, [h.display_state, h.disk?.display_level ?? null]] }))).toEqual({
      ok: ['ok', 'warning'], partial: ['warning', null], unavailable: ['error', null], critical_disk: ['ok', 'critical'],
    })
    expect(SystemHealthSchema.safeParse({ display_state: 'down' }).success).toBe(false)
  })

  it('parses the shared custom and fallback Insights ranges the App decodes (TAL-1117)', () => {
    const fixture = shared('fixtures/insights-range.json') as Record<'custom' | 'fallback', { body: unknown }>
    expect(InsightsSchema.parse(fixture.custom.body).range).toMatchObject({ mode: 'custom', start_date: '2026-03-01', end_date: '2026-03-03', fallback_reason: null })
    expect(InsightsSchema.parse(fixture.fallback.body).range).toMatchObject({ mode: 'preset', fallback_reason: 'invalid_start' })
  })

  it('preserves shared catalog recovery authority without turning it into an empty deletion', () => {
    const fixture = shared('fixtures/catalog-recovery.json') as { models: unknown; quotas: unknown }
    const models = ModelsSchema.parse(fixture.models)
    const quotas = ProviderQuotasSchema.parse(fixture.quotas)
    expect(models.availability).toMatchObject({ status: 'stale', authoritative: false })
    expect(models.groups[0]?.availability).toEqual(models.availability)
    expect(models.default_model).toBe('gpt-6.1-sol')
    expect(quotas.availability).toEqual(models.availability)
    expect(quotas.missing_source).toBe(false)
    expect(quotas.sources.every((s) => s.status === 'stale')).toBe(true)
  })

  it('parses each off-peak status the server ships for a provider (TAL-1357)', () => {
    const fixture = shared('fixtures/provider-off-peak.json') as Record<'available' | 'stale' | 'unavailable', unknown>
    expect(Object.entries(fixture).map(([key, value]) => [key, OffPeakStatusSchema.parse(value).status])).toEqual([['available', 'available'], ['stale', 'stale'], ['unavailable', 'unavailable']])
    expect(ProviderQuotasSchema.parse({ ...(shared('fixtures/provider-quotas.json') as object), off_peak: fixture.available }).off_peak?.window).toBe('peak')
  })

  it('accepts all five explicit background review states and additive older rows (TAL-1022)', () => {
    const fixture = shared('fixtures/background-review.json') as { messages: unknown[] }
    const messages = fixture.messages.map((m) => MessageSchema.parse(m))
    expect(messages.map((m) => m._background_update?.lines[0]?.review_state)).toEqual(['waiting', 'reviewing', 'reviewed', 'failed', 'unknown'])
    expect(MessageSchema.parse({ role: 'user', message_id: 'older', _background_update: { kind: 'other', attention: false, count: 1, summary: '', lines: [] } })._background_update?.review_state).toBeUndefined()
  })

  it('carries every delegation summary state, and an older server sends none (TAL-1579)', () => {
    const fixture = shared('fixtures/delegation-status.json') as Record<string, unknown>
    const states = Object.fromEntries(Object.entries(fixture).map(([name, body]) => [name, DelegationStatusSchema.parse(body)]))
    expect(Object.values(states).map((s) => s.availability).sort()).toEqual(['available', 'available', 'available', 'available', 'available', 'unknown', 'unsupported'])
    for (const name of ['unknown', 'unsupported']) expect(states[name]).toMatchObject({ running_count: null, awaiting_delivery_count: null, memory_live: null })
    expect(DelegationStatusSchema.safeParse({ ...states.available_zero, running_count: -1 }).success).toBe(false)
    expect(BackgroundTasksResponseSchema.parse({ session_id: 's', tasks: [], pinned_count: 0, agent_available: true }).delegation_status).toBeUndefined()
  })

  it('carries the native command exchange and review notice the App adopts (TAL-1338)', () => {
    const fixture = shared('fixtures/web-native-commands.json') as Record<'quick_command' | 'exec_request' | 'exec_response' | 'review_notice', Record<string, unknown>> & { review_summary_event: { payload: { text: string } } }
    expect(CommandRowSchema.parse(fixture.quick_command)).toMatchObject({ exec: true, handler: 'agent' })
    expect(toolsContract.commands.exec['~orpc'].inputSchema!.parse(fixture.exec_request)).toEqual(fixture.exec_request)
    expect(toolsContract.commands.exec['~orpc'].outputSchema!.parse(fixture.exec_response)).toEqual(fixture.exec_response)
    expect(SessionNoticeSchema.parse({ key: 'review', expires_at: 1, ...fixture.review_notice }).text).toBe(fixture.review_summary_event.payload.text)
    expect(GatewaySessionResultSchema.parse({ state: 'attached', reason: null, snapshot: null, receipt: null, command_result: { kind: 'prompt' } }).command_result).toEqual({ kind: 'prompt' })
    expect(GatewaySessionParamsSchema.safeParse({ profile_home: '/h', session_id: 's', action: 'command_dispatch', name: '/deploy now', arg: '' }).success).toBe(false)
  })

  it('carries native launch verdicts without making an older background row depend on them (TAL-1340)', () => {
    const fixture = shared('fixtures/web-native-launches.json') as Record<string, unknown>
    for (const [state, value] of Object.entries(fixture)) expect(SideLaunchSchema.parse(value).state).toBe(state)
    expect(SideLaunchSchema.safeParse({ state: 'completed', task_id: 'unconfirmed' }).success).toBe(false)
    const work = (shared('fixtures/web-native-work.json') as { background_tasks: { available: { tasks: unknown[] } } }).background_tasks.available.tasks[0]
    expect(BackgroundTasksResponseSchema.parse({ session_id: 's', tasks: [work], pinned_count: 1, agent_available: true }).tasks[0]?.launch_state).toBeUndefined()
  })

  it('carries the server-counted pinned work and queued owner inputs in every shared fixture (TAL-1531)', () => {
    const work = (shared('fixtures/web-native-work.json') as { background_tasks: Record<string, unknown> }).background_tasks
    const counts = Object.fromEntries(['available', 'settled_after_unconfirmed_stop', 'unavailable'].map((name) => [name, BackgroundTasksResponseSchema.parse(work[name]).pinned_count]))
    expect(counts).toEqual({ available: 3, settled_after_unconfirmed_stop: 2, unavailable: 0 })
    const owner = shared('fixtures/gateway-owner.json') as Record<string, unknown>
    expect(OwnerAttachmentSchema.parse(owner.unknown).queued_input_count).toBe(1)
    expect(OwnerAttachmentSchema.parse(owner.normal).queued_input_count).toBe(0)
    expect(OwnerAttachmentSchema.safeParse({ ...(owner.normal as object), queued_input_count: -1 }).success).toBe(false)
  })

  it('preserves every shared Send now outcome and the legacy delivery boolean', () => {
    const responses = Object.values(shared('fixtures/steer-send-now.json') as Record<string, unknown>).map((body) => SteerSendNowResponseSchema.parse(body))
    expect(responses.map((r) => r.outcome)).toEqual(['delivered', 'next_step', 'not_running', 'taken', 'failed'])
    expect(responses.map((r) => r.redirected)).toEqual([true, false, false, false, false])
  })

  it('preserves scoped legacy refresh confirmation and rejects malformed consent', () => {
    const pending = UpdateApplySchema.parse(shared('fixtures/agent-update-refresh.json'))
    expect(pending.refresh_confirmation).toEqual({ token: 'c'.repeat(32), services: ['synthetic.dashboard'] })
    expect(UpdateApplySchema.safeParse({ ...pending, refresh_confirmation: { token: 'not-a-token', services: [] } }).success).toBe(false)
  })

  it('preserves the shared Web Update anyway offer, its absence and its outcomes (TAL-1629)', () => {
    const fixture = shared('fixtures/web-update-interrupt.json') as Record<string, unknown>
    const [offered, notOffered, failed, confirmed] = ['offered', 'not_offered', 'interrupt_failed', 'confirmed'].map((name) => UpdateApplySchema.parse(fixture[name]))
    expect(offered?.interrupt_confirmation).toEqual({ token: 'd'.repeat(32), runs: 2, expires_at: '2026-11-08T12:02:00.000Z' })
    expect(notOffered?.interrupt_confirmation).toBeUndefined()
    expect(failed).toMatchObject({ ok: false, interrupt_failed: true })
    expect(confirmed).toMatchObject({ ok: true, restart_scheduled: true })
    for (const bad of [{ token: 'not-a-token', runs: 2, expires_at: '2026-11-08T12:02:00.000Z' }, { token: 'd'.repeat(32), runs: 0, expires_at: '2026-11-08T12:02:00.000Z' }]) {
      expect(UpdateApplySchema.safeParse({ ...offered, interrupt_confirmation: bad }).success).toBe(false)
    }
  })

  it('preserves the shared Agent update hold and its separate recovery verdicts', () => {
    const hold = UpdateApplySchema.parse(shared('fixtures/agent-update-hold.json'))
    expect(hold.ok).toBe(false)
    expect(hold.recovery_compatibility).toEqual({ manual_execution: false, bot_chat_delivery: false })
    expect(hold.message).toContain('Reconcile')
    expect(UpdateApplySchema.safeParse({ ...hold, recovery_compatibility: { manual_execution: 'false', bot_chat_delivery: false } }).success).toBe(false)
  })
  it('shares every Agent-home backup status the server answers (TAL-2661)', () => {
    const fixture = shared('fixtures/agent-backup.json') as Record<string, unknown>
    const states = Object.fromEntries(Object.entries(fixture).map(([name, value]) => [name, AgentBackupStatusSchema.parse(value).job?.state ?? null]))
    expect(states).toEqual({ idle: null, running: 'running', ready: 'ready', failed: 'failed', named_profile: null })
  })
  it('preserves resolved duplicate skill identities in the shared fixture', () => {
    const parsed = SkillsSchema.parse(shared('fixtures/skills.json'))
    expect(parsed.skills.map((row) => row.name)).toEqual(['a/one', 'b/two'])
    expect(parsed.skills.every((row) => row.load_name === row.name && row.status === 'ambiguous' && row.tier === 1)).toBe(true)
    expect(parsed.skills.map((row) => row.locked)).toEqual([true, null])
    expect(parsed.skills.map((row) => [row.source, row.toggleable])).toEqual([['local', true], ['local', true]])
    expect(parsed.profile).toBe('default')
    expect(SkillsSchema.safeParse({ skills: [{ name: 'a/one', locked: 'yes' }] }).success).toBe(false)
  })
  it('parses the shared memory save refusals (TAL-886, TAL-784)', () => {
    const fixture = shared('fixtures/memory-write-refusals.json') as Record<string, unknown>
    expect(Object.values(fixture).map((body) => MemoryWriteRefusalSchema.parse(body).code)).toEqual(['memory_char_limit', 'memory_mask_ambiguous', 'memory_mask_edited', 'memory_conflict'])
  })
  it('parses the shared model picker limits (TAL-807, TAL-935)', () => {
    const groups = ModelsSchema.parse(shared('fixtures/models-limits.json')).groups
    expect(groups.map((g) => [g.limit?.scope ?? null, g.quota_level ?? null])).toEqual([['models', 'warning'], ['account', null], [null, 'critical']])
    expect(groups[0]?.models.map((e) => e.limit?.resets_at ?? null)).toEqual([null, '2026-10-14T16:30:00Z'])
  })
  it('parses the shared model favorites, keeping a starred model the catalog no longer lists (TAL-1857)', () => {
    const fixture = shared('fixtures/model-favorites.json') as Record<string, unknown>
    const models = ModelsSchema.parse(fixture.models)
    expect(models.groups.flatMap((g) => g.models.map((e) => e.favorite))).toEqual([true, false, true])
    // TAL-2258: the role follows the provider and bare id pair, so the same bare id under Anthropic carries none.
    expect(models.groups.flatMap((g) => g.models.map((e) => e.configured_role ?? null))).toEqual([{ kind: 'main' }, null, { kind: 'fallback', position: 1 }])
    expect(models.favorites?.map((f) => f.model)).toEqual(['shared-model', 'claude-sonnet-4.5', 'gpt-5.5'])
    // TAL-1858: the marked rows in starred order; the unlisted model's favorite marks none.
    expect(models.favorite_option_ids).toEqual(['@openrouter:shared-model', 'claude-sonnet-4.5'])
    expect(ModelsSchema.parse(fixture.never_saved).favorites).toBeNull()
    expect(settingsContract.models.favorite['~orpc'].outputSchema!.parse(fixture.favorite)).toEqual(fixture.favorite)
    expect(settingsContract.models.importFavorites['~orpc'].outputSchema!.parse(fixture.import)).toEqual(fixture.import)
  })
  it('shares every fallback check state between the sidecar, the server route and every client (TAL-2655)', () => {
    const fixture = shared('fixtures/fallback-check.json') as Record<string, { sidecar: unknown; view: unknown }>
    for (const { sidecar, view } of Object.values(fixture)) {
      expect(SIDECAR_METHODS['providers.fallback_check'].result.parse(sidecar)).toEqual(sidecar)
      expect(settingsContract.models.fallback['~orpc'].outputSchema!.parse(view)).toEqual(view)
    }
  })
  it('shares the image and video generation models between the sidecar, the server route and every client (TAL-3243)', () => {
    const fixture = shared('fixtures/media-models.json') as Record<string, { sidecar: unknown; view: unknown }>
    for (const { sidecar, view } of Object.values(fixture)) {
      expect(SIDECAR_METHODS['plugins.media_models'].result.parse(sidecar)).toEqual(sidecar)
      expect(toolsContract.mediaModels.list['~orpc'].outputSchema!.parse(view)).toEqual(view)
    }
  })
  it('shares the banked Codex reset list and redemption answers with every client (TAL-2681)', () => {
    const fixture = shared('fixtures/codex-reset-credits.json') as { list: unknown; unsupported: unknown; redemptions: Record<string, unknown> }
    for (const list of [fixture.list, fixture.unsupported]) expect(settingsContract.providers.resetCredits['~orpc'].outputSchema!.parse(list)).toEqual(list)
    for (const answer of Object.values(fixture.redemptions)) expect(settingsContract.providers.redeemResetCredit['~orpc'].outputSchema!.parse(answer)).toEqual(answer)
  })
  it('shares the filtered Settings picker identity, flags and unfiltered provider menu (TAL-2193)', () => {
    const value = SettingsModelPickerSchema.parse(shared('fixtures/settings-model-picker.json'))
    expect(value.providers.map((provider) => provider.id)).toEqual(['alpha', 'beta'])
    expect(value.groups[0]?.models[0]).toMatchObject({ id: 'shared', provider_id: 'alpha', bare_id: 'shared', favorite: true, hidden: false, preferences_editable: true })
    expect(value.hidden_models).toEqual([{ provider_id: 'beta', model: 'shared' }])
    expect(value.total_count).toBe(1)
  })
  it('parses the shared screen views, live computer row and lease request (TAL-2380)', () => {
    const fixture = shared('fixtures/screen.json') as { views: Record<string, unknown>; live_tool: unknown; lease: unknown }
    expect(Object.values(fixture.views).map((view) => ScreenViewSchema.parse(view).state)).toEqual(['running', 'not_installed', 'unsupported'])
    const frame = ChatEventSchema.parse(fixture.live_tool)
    expect(frame.event === 'tool' && frame.data.screen_action).toBe(true)
    expect(ScreenLeaseInputSchema.parse(fixture.lease).action).toBe('acquire')
  })
  it('parses the shared live dictation exchange (TAL-802)', () => {
    const fixture = shared('fixtures/transcribe-stream.json') as { start: unknown; end: unknown; events: unknown[]; unavailable: unknown }
    expect(TranscribeStreamStartSchema.parse(fixture.start).sample_rate).toBe(48000)
    expect(TranscribeStreamEndSchema.parse(fixture.end).eos).toBe(true)
    const events = fixture.events.map((event) => TranscribeStreamEventSchema.parse(event))
    expect(events.map((event) => event.type)).toEqual(['partial', 'partial', 'final'])
    // TAL-3138: each partial names the silence that ends a Talk turn after it; older servers omit it.
    expect(events.flatMap((event) => event.type === 'partial' ? [event.end_of_speech_ms] : [])).toEqual([1200, 500])
    expect(TranscribeStreamEventSchema.safeParse({ type: 'partial', text: 'hi' }).success).toBe(true)
    expect(TranscribeStreamEventSchema.safeParse({ type: 'partial', text: 'hi', end_of_speech_ms: 0 }).success).toBe(false)
    expect(events.at(-1)).toMatchObject({ has_usable_transcript: true })
    expect(TranscribeStreamEventSchema.safeParse({ type: 'final', transcript: 'hi', filtered: false, provider: 'openai' }).success).toBe(true)
    expect(TranscribeStreamEventSchema.parse(fixture.unavailable).type).toBe('error')
    expect(TranscribeStreamStartSchema.safeParse({ sample_rate: 96000 }).success).toBe(false)
  })
  it('parses the shared dictation transcripts, filtered, heard and no speech (TAL-917, TAL-1608)', () => {
    const fixture = shared('fixtures/transcribe.json') as Record<string, unknown>
    expect(Object.values(fixture).map((body) => TranscribeResponseSchema.parse(body))).toEqual([
      { ok: true, transcript: 'Ship the release notes.', filtered: false, no_speech: false, has_usable_transcript: true },
      { ok: true, transcript: '', filtered: true, no_speech: false, has_usable_transcript: false },
      { ok: true, transcript: '', filtered: false, no_speech: true, has_usable_transcript: false },
    ])
    // An older server omits no_speech: an ordinary transcript.
    expect(TranscribeResponseSchema.parse({ ok: true, transcript: 'hi', filtered: false }).no_speech).toBe(false)
  })
  it('parses prompt-reading progress, unknown progress, explicit clears, and current-session state (TAL-1058)', () => {
    const fixture = shared('fixtures/prompt-reading.json') as { progress: unknown; unknown: unknown; cleared: unknown; session: unknown }
    expect(ChatEventSchema.parse(fixture.progress)).toMatchObject({ event: 'run_status', data: { status: { phase: 'prompt_reading', progress_percent: 42 } } })
    expect(ChatEventSchema.parse(fixture.unknown)).toMatchObject({ data: { status: { phase: 'prompt_reading', progress_percent: null } } })
    expect(ChatEventSchema.parse(fixture.cleared)).toMatchObject({ data: { status: null } })
    expect(SessionSchema.parse(fixture.session).run_status).toEqual({ phase: 'prompt_reading', progress_percent: 42 })
    expect(SessionSchema.parse({ ...(fixture.session as object), run_status: undefined }).run_status).toBeUndefined()
    for (const progress_percent of [-1, 101, '42', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(ChatEventSchema.safeParse({ event: 'run_status', data: { session_id: 's', status: { phase: 'prompt_reading', progress_percent } } }).success).toBe(false)
    }
  })
  it('keeps the running call on the shared working run-status frames (TAL-2337)', () => {
    const fixture = shared('fixtures/run-status-tool.json') as Record<'running' | 'held' | 'between', { data: unknown }>
    for (const frame of Object.values(fixture)) expect(ChatEventSchema.parse(frame).data).toEqual(frame.data)
  })
  it('preserves the network wait endpoint and budget in the shared run status (TAL-3287)', () => {
    const { network } = shared('fixtures/rate-limit-wait.json') as { network: unknown }
    expect(ChatEventSchema.parse(network)).toEqual(network)
  })
  it('parses the shared rate-limit wait run-status frames (TAL-821)', () => {
    const fixture = shared('fixtures/rate-limit-wait.json') as { wait: unknown; cleared: unknown }
    const wait = ChatEventSchema.parse(fixture.wait)
    expect(wait.event === 'rate_limit_wait' && wait.data.wait).toEqual({ provider: 'openrouter', provider_label: 'OpenRouter', until: 1800000600, until_kind: 'reset' })
    const cleared = ChatEventSchema.parse(fixture.cleared)
    expect(cleared.event === 'rate_limit_wait' && cleared.data.wait).toBeNull()
  })
  it('parses the shared password-manager prompts (TAL-887)', () => {
    const fixture = shared('fixtures/vault-prompts.json') as Record<string, unknown>
    const prompts = Object.values(fixture).map((body) => ClarifyPendingEnvelopeSchema.parse(body).pending?.vault)
    expect(prompts.map((p) => [p?.kind, p?.fields.map((f) => `${f.key}${f.secure ? '*' : ''}`)])).toEqual([
      ['vault_unlock', ['master_password*']], ['vault_save_login', ['identifier', 'password*']], ['vault_code', ['code']], ['skill_secret', ['secret*']], ['agent_secret', ['secret*']],
    ])
  })
  it('parses the shared speech.prepare exchange, which is the Agent answer recorded for its text (TAL-906)', () => {
    const fixture = shared('fixtures/speech-prepare.json') as { request: { text: string }; response: unknown }
    const recorded = (JSON.parse(readFileSync(resolve(import.meta.dirname, '../fixtures/sidecar/text.json'), 'utf8')) as Record<string, { params: { text: string }; result: unknown }[]>)['text.spoken']
    expect(SpeechPrepareSchema.parse(fixture.response)).toEqual(recorded?.find((entry) => entry.params.text === fixture.request.text)?.result)
  })
  it('publishes contract versions that satisfy their schema', () => {
    const schema = z.fromJSONSchema(shared('versions.schema.json') as Parameters<typeof z.fromJSONSchema>[0])
    expect(schema.safeParse(shared('versions.json')).error).toBeUndefined()
  })

  it('parses the shared failed Web update status and rejects invalid versions', () => {
    const fixture = shared('fixtures/update-rollback.json')
    const parsed = UpdatesCheckSchema.parse(fixture)
    expect(parsed.webui?.failed_update).toEqual({ version: '2.0.0', restored_version: '1.0.0' })
    expect(UpdatesCheckSchema.safeParse({ webui: { ...parsed.webui, failed_update: { version: 2, restored_version: '1.0.0' } } }).success).toBe(false)
  })

  it('parses the shared update notification fixture', () => {
    const fixture = shared('fixtures/update-notifications.json')
    const parsed = UpdateNotificationsSchema.parse(fixture)
    expect(parsed.notifications.map((row) => row.kind)).toEqual(['update', 'system', 'update', 'update', 'agent_warning', 'update_available'])
    expect(parsed.notifications[5]).toMatchObject({ kind: 'update_available', target: 'webui', phase: 'available', severity: 'info', persistent: false, can_dismiss: true, actions: [], destination: { key: 'settings.system' }, steps: [] })
    expect(parsed.notifications[4]).toMatchObject({ kind: 'agent_warning', target: 'agent', phase: 'active', severity: 'warning', persistent: true, unread: true, can_dismiss: true, actions: [], destination: null })
    expect(parsed.frontend_build).toMatchObject({ refresh_required: true, notification_id: null })
    expect(parsed.notifications[0]).toMatchObject({ phase: 'recovering', active: true, can_dismiss: false, presents_dialog: true, dialog_close: 'none', steps: [{ state: 'done' }, { id: 'gateway_restart', state: 'failed' }, { id: 'recovery', label: 'Attempting recovery', state: 'active' }, { id: 'agent_ready', state: 'pending' }], recovery: { outcome: 'recovering', operation: { failed_stage: 'gateway_restart' } }, failure_summary: '2 gateway services: configuration changed', failure_reasons: [{ subject: 'ai.hermes.gateway', reason: 'configuration changed' }, { subject: 'ai.hermes.gateway-work', reason: 'configuration changed' }] })
    // TAL-2840: records from servers that predate the recovery reasons still parse.
    expect(parsed.notifications[2]).not.toHaveProperty('failure_reasons')
    expect(parsed.tab_update).toEqual(parsed.notifications[0])
    expect(parsed.notifications[1]).toMatchObject({ requires_interaction: true, can_dismiss: false, destination: { key: 'settings.system' }, steps: [], dialog_close: 'close' })
    expect(parsed.notifications[2]).toMatchObject({ verified_revision: 'a'.repeat(40), verified_version: 'web-v1.2.3', dialog_close: 'auto' })
    expect(parsed.notifications[3]).toMatchObject({ target: 'agent', phase: 'waiting_for_idle', can_dismiss: false, actions: [{ id: 'restart_gateway_now-5e1f0a7c3b92-2', style: 'primary', acknowledges: false }], dialog_close: 'restart_later' })
    expect(UpdateNotificationsSchema.safeParse({ ...parsed, tab_update: { ...parsed.tab_update, steps: [{ id: 'install', label: 'Installing', state: 'running' }] } }).success).toBe(false)
  })

  it('parses the shared update progress record of each phase (TAL-2841)', () => {
    const fixture = shared('fixtures/update-progress.json') as Record<string, unknown>
    const parsed = Object.fromEntries(Object.entries(fixture).map(([phase, row]) => [phase, UpdateNotificationSchema.parse(row)]))
    expect(Object.fromEntries(Object.entries(parsed).map(([name, row]) => [name, row.phase]))).toEqual({ installing: 'applying', waiting: 'waiting_for_idle', restarting: 'restarting', succeeded: 'succeeded', failed: 'failed' })
    expect(parsed.installing?.steps[0]).toMatchObject({ id: 'download', state: 'active', finished_at: null, progress: { unit: 'bytes' } })
    expect(parsed.restarting?.restart_waiting_for?.[0]).toMatchObject({ kind: 'chat', session_id: 'session-1' })
    expect(UpdateNotificationSchema.safeParse({ ...parsed.succeeded, output_tail: Array.from({ length: 7 }, () => 'line') }).success).toBe(false)
  })
})

it('parses the shared What\'s New payloads and state, rejects malformed ones, and publishes the generated schema (TAL-1616)', () => {
  const fixture = shared('fixtures/whats-new.json') as { app: unknown; web: unknown; state: unknown; invalid: unknown[] }
  expect(WhatsNewAnnouncementSchema.parse(fixture.app)).toEqual(fixture.app)
  expect(WhatsNewAnnouncementSchema.parse(fixture.web)).toEqual(fixture.web)
  expect(WhatsNewStateSchema.parse(fixture.state)).toEqual(fixture.state)
  for (const invalid of fixture.invalid) expect(WhatsNewAnnouncementSchema.safeParse(invalid).success).toBe(false)
  // A build packages up to 24 rows, six pages of four (TAL-2174); the fixture's 25-row payload is rejected above.
  const web = fixture.web as { rows: { id: string }[] }
  expect(WhatsNewAnnouncementSchema.safeParse({ ...web, rows: Array.from({ length: 24 }, (_, i) => ({ ...web.rows[0], id: `TAL-9-${String(i + 1)}` })) }).success).toBe(true)
  expect(shared('whats-new.schema.json')).toEqual(z.toJSONSchema(WhatsNewAnnouncementSchema, { target: 'draft-2020-12', io: 'output' }))
})

it('parses both shared automation blueprint route fixtures', () => {
  const fixture = shared('fixtures/cron-blueprints.json') as { catalog: unknown; fill: unknown }
  expect(CronBlueprintsSchema.parse(fixture.catalog).blueprints.some((b) => b.key === 'morning-brief')).toBe(true)
  expect(CronBlueprintFillSchema.parse(fixture.fill).draft.schedule).toBe('30 8 * * *')
})

it('parses the shared activity summary fixture as the route answers it (TAL-2232)', () => {
  const fixture = shared('fixtures/activity-summary.json')
  expect(sessionsContract.activity.summary['~orpc'].outputSchema!.parse(fixture)).toEqual(fixture)
})

it('parses the shared diagnostic execution mode fixtures the App renders (TAL-1045)', () => {
  const fixture = shared('fixtures/execution-modes.json') as Record<'available' | 'unavailable' | 'create_request' | 'created' | 'existing' | 'refusal', unknown>
  expect(ExecutionModesSchema.parse(fixture.available).modes.map((m) => [m.mode, m.available])).toEqual([['normal', true], ['ignore_config', true], ['safe', true]])
  expect(ExecutionModesSchema.parse(fixture.unavailable).modes.filter((m) => !m.available).map((m) => m.reason)).toEqual(['gateway_stopped', 'gateway_stopped'])
  expect(sessionsContract.session.new['~orpc'].inputSchema!.parse(fixture.create_request)).toMatchObject({ execution_mode: 'safe', request_id: 'fixture-creation-1' })
  // The fixture keeps the fields the App reads; the server test matches it against the full envelope.
  const owned = SessionSchema.pick({ session_id: true, execution_mode: true, read_only: true, owner_attachment: true })
  expect(owned.parse((fixture.created as { session: unknown }).session)).toMatchObject({ execution_mode: 'safe', read_only: true, owner_attachment: { state: 'attached' } })
  expect(owned.parse((fixture.existing as { session: unknown }).session).execution_mode).toBe('ignore_config')
  expect(ErrorBodySchema.parse(fixture.refusal)).toMatchObject({ code: 'execution_mode_unavailable', reason: 'gateway_stopped' })
})

it('retains server-owned Web audio instructions and accepts older session feeds', async () => {
  const { SessionListEventSchema } = await import('./sse.js')
  const fixture = shared('fixtures/web-completion-audio.json')
  expect(SessionListEventSchema.parse(fixture)).toEqual(fixture)
  expect(SessionListEventSchema.parse({ event: 'sessions_changed', data: { reason: 'legacy' } })).toEqual({ event: 'sessions_changed', data: { reason: 'legacy' } })
})

it('pins the explicit native captured-command route and bounded result', async () => {
  const { automationContract, TerminalStartSchema, CapturedCommandResultSchema } = await import('./index.js')
  const fixture = shared('fixtures/native-captured-command.json') as Record<'target' | 'web_target' | 'command' | 'result', unknown>
  expect(TerminalStartSchema.parse(fixture.target)).toEqual(fixture.target)
  expect(TerminalStartSchema.parse(fixture.web_target)).toEqual(fixture.web_target)
  expect(TerminalStartSchema.safeParse({ ok: true, running: true }).success).toBe(false)
  expect(automationContract.terminal.exec['~orpc'].inputSchema?.parse(fixture.command)).toEqual(fixture.command)
  expect(CapturedCommandResultSchema.parse(fixture.result)).toEqual(fixture.result)
  expect(CapturedCommandResultSchema.safeParse({ stdout: 'x'.repeat(8001), stderr: '', code: 0 }).success).toBe(false)
})

it('pins the native handoff views and closes its request (TAL-2641)', async () => {
  const { SessionHandoffSchema, SessionHandoffRequestSchema } = await import('./index.js')
  const views = shared('fixtures/native-handoff.json') as Record<string, unknown>
  for (const view of Object.values(views)) expect(SessionHandoffSchema.parse(view)).toEqual(view)
  expect(SessionHandoffRequestSchema.safeParse({ session_id: 's', action: 'request', platform: 'telegram' }).success).toBe(true)
  for (const invalid of [{ session_id: 's', action: 'request' }, { session_id: 's', action: 'request', platform: 'Tele gram' }, { session_id: 's', action: 'read', platform: 'telegram' }])
    expect(SessionHandoffRequestSchema.safeParse(invalid).success).toBe(false)
})

it('validates run status on session rows while accepting older servers (TAL-2685)', async () => {
  const { SessionRowSchema } = await import('./index.js')
  const { session_list } = shared('fixtures/web-session.json') as { session_list: { sessions: Record<string, unknown>[] } }
  const rows = SessionRowSchema.array().parse(session_list.sessions)
  const live = rows.find((row) => row.is_streaming)!
  expect(live.run_status).toEqual({ phase: 'compressing' })
  const { run_status: _status, ...legacy } = live
  expect(SessionRowSchema.parse(legacy)).toEqual(legacy)
  expect(SessionRowSchema.safeParse({ ...live, run_status: { phase: 'prompt_reading', progress_percent: 101 } }).success).toBe(false)
})

it('pins sidebar source settings and collapsible groups (TAL-3120)', async () => {
  const { SettingsSchema, SidebarGroupSchema, SidebarSourceDisplayModeSchema, SidebarSourceSettingSchema, SessionRowSchema } = await import('./index.js')
  const fixture = shared('fixtures/sidebar-sources.json') as { sidebar_sources: unknown[]; sidebar_groups: unknown[] }
  expect(fixture.sidebar_sources.map((entry) => SidebarSourceSettingSchema.parse(entry))).toEqual(fixture.sidebar_sources)
  expect(fixture.sidebar_groups.map((entry) => SidebarGroupSchema.parse(entry))).toEqual(fixture.sidebar_groups)
  expect(SettingsSchema.parse({ sidebar_sources: fixture.sidebar_sources, sidebar_source_display: { cli: 'inline', 'source:cowtail': 'grouped' } }).sidebar_sources).toEqual(fixture.sidebar_sources)
  expect(SidebarSourceDisplayModeSchema.safeParse('grouped').success).toBe(true)
  expect(SidebarSourceDisplayModeSchema.safeParse('invalid').success).toBe(false)
  expect(SidebarGroupSchema.safeParse({ kind: 'source:Bad Upper', title: 'Bad' }).success).toBe(false)
  expect(SessionRowSchema.safeParse({
    session_id: 'cowtail-1', title: 'Cowtail', is_streaming: false, source_kind: 'other', is_messaging_session: false, sort_ts: 1,
    read_only: false, can_branch: true, can_pin: true, can_archive: true, can_delete: true, can_rename: true, can_move: true, can_duplicate: false, can_share: true,
    sidebar_group: 'source:cowtail', source_display_id: 'source:cowtail', visibility_setting: null,
  }).success).toBe(true)
})

it('pins x_search_provider settings contract values and rejects invalid inputs (TAL-3128)', async () => {
  const { SettingsSchema, XSearchProviderSchema, settingsContract } = await import('./index.js')
  for (const valid of ['auto', 'xai', 'xai-oauth'] as const) {
    expect(XSearchProviderSchema.parse(valid)).toBe(valid)
    expect(SettingsSchema.parse({ x_search_provider: valid }).x_search_provider).toBe(valid)
    expect(settingsContract.settings.save['~orpc'].inputSchema!.safeParse({ x_search_provider: valid }).success).toBe(true)
  }
  expect(SettingsSchema.parse({ x_search_provider: null }).x_search_provider).toBeNull()
  expect(SettingsSchema.parse({}).x_search_provider).toBeUndefined()
  for (const invalid of ['openai', '', null, 123, true]) {
    expect(XSearchProviderSchema.safeParse(invalid).success).toBe(false)
    expect(settingsContract.settings.save['~orpc'].inputSchema!.safeParse({ x_search_provider: invalid }).success).toBe(false)
  }
  expect(SettingsSchema.safeParse({ x_search_provider: 'openai' }).success).toBe(false)
})
