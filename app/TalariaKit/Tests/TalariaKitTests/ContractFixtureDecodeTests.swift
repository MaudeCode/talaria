import XCTest
@testable import TalariaKit

/// TAL-2997: every shared contract fixture the App reads, decoded the way production decodes it and compared with the
/// committed dump in `app/TalariaKit/Tests/FixtureDecodeReferences/<fixture>.txt`. A decoder change that alters what a
/// model holds turns its row red. A fixture the App has no model for is named in `skipped`, so a new fixture is never
/// left out silently. `TALARIA_RECORD_FIXTURE_DECODES=1 swift test --filter ContractFixtureDecodeTests` rewrites the
/// references; a reviewed diff of them is the only way to change what a decoder produces.
final class ContractFixtureDecodeTests: XCTestCase {
    struct Row: Sendable {
        let fixture: String
        let path: String
        let decode: @Sendable (Data) throws -> Any?
    }

    /// One server value: the fixture's JSON at `path` (dot-separated keys, numeric segments index arrays), decoded
    /// with the decoder every server response goes through.
    static func row<Model: Decodable>(_ fixture: String, _ path: String = "", as type: Model.Type) -> Row {
        Row(fixture: fixture, path: path) { try APIClient.responseDecoder().decode(Model.self, from: $0) }
    }

    /// A value production reads through its own entry point (a stream frame, a JSON field).
    static func row(_ fixture: String, _ path: String = "", through decode: @escaping @Sendable (Data) throws -> Any?) -> Row {
        Row(fixture: fixture, path: path, decode: decode)
    }

    /// A failed speech request's body as Talk mode reads it: the condition it falls back to the device voice for.
    static func voiceFailure(_ fixture: String, _ path: String) -> Row {
        row(fixture, path) { APIError.http(statusCode: 503, body: String(decoding: $0, as: UTF8.self)).voiceFailure }
    }

    static func frame(_ fixture: String, _ path: String, event: String) -> Row {
        row(fixture, path) { SSEEventDecoder.decodeFrame(eventType: event, data: String(decoding: $0, as: UTF8.self)) }
    }

    /// An error body production reads through `APIError`: the code, message and reason it shows or branches on.
    static func errorBody(_ fixture: String, _ path: String) -> Row {
        row(fixture, path) {
            let error = APIError.http(statusCode: 409, body: String(decoding: $0, as: UTF8.self))
            return (code: error.serverCode, message: error.serverMessage, reason: error.serverReason)
        }
    }

    static func jsonValue(_ data: Data) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: data)
    }

    static let rows: [Row] = [
        row("activity-summary", as: ActivitySummary.self),
        row("agent-backup", "idle", as: AgentBackupStatus.self),
        row("agent-backup", "running", as: AgentBackupStatus.self),
        row("agent-backup", "ready", as: AgentBackupStatus.self),
        row("agent-backup", "failed", as: AgentBackupStatus.self),
        row("agent-backup", "named_profile", as: AgentBackupStatus.self),
        row("agent-restore", as: AgentRestoreStatus.self),
        row("agent-update-hold", as: UpdatesApplyResponse.self),
        row("agent-update-refresh", as: UpdatesApplyResponse.self),
        row("answered-question", "row", as: AssistantActivitySceneRow.self),
        row("auxiliary-reasoning", "explicit", as: AuxiliaryReasoning.self),
        row("auxiliary-reasoning", "inherited", as: AuxiliaryReasoning.self),
        row("auxiliary-reasoning", "disabled", as: AuxiliaryReasoning.self),
        row("auxiliary-reasoning", "delegation", as: AuxiliaryReasoning.self),
        row("auxiliary-reasoning", "slot_ignores_effort", as: AuxiliaryReasoning.self),
        row("auxiliary-reasoning", "model_without_reasoning", as: AuxiliaryReasoning.self),
        row("auxiliary-reasoning", "agent_unknown", as: AuxiliaryReasoning.self),
        row("background-review", as: SessionDetail.self),
        row("bootstrap-shell", "authenticated.shell.profiles", as: ProfilesResponse.self),
        row("bootstrap-shell", "authenticated.shell.settings", as: SettingsResponse.self),
        row("bootstrap-shell", "authenticated.shell.projects", as: ProjectsResponse.self),
        row("bootstrap-shell", "authenticated.shell.workspaces", as: WorkspacesResponse.self),
        row("catalog-recovery", "models", as: ModelsResponse.self),
        row("catalog-recovery", "quotas", as: ProviderQuotasResponse.self),
        row("chat-readiness", "recovery.0.event.data") { SSEEventDecoder.decodeFrame(eventType: "apperror", data: String(decoding: $0, as: UTF8.self)) },
        row("chat-readiness", "recovery.1.event.data") { SSEEventDecoder.decodeFrame(eventType: "apperror", data: String(decoding: $0, as: UTF8.self)) },
        row("chat-readiness", "recovery.2.event.data") { SSEEventDecoder.decodeFrame(eventType: "apperror", data: String(decoding: $0, as: UTF8.self)) },
        row("chat-readiness", "recovery.3.event.data") { SSEEventDecoder.decodeFrame(eventType: "apperror", data: String(decoding: $0, as: UTF8.self)) },
        row("compression", "compressing.data") { SSEEventDecoder.decodeFrame(eventType: "compressing", data: String(decoding: $0, as: UTF8.self)) },
        row("compression", "heartbeat.data") { SSEEventDecoder.decodeFrame(eventType: "compressing", data: String(decoding: $0, as: UTF8.self)) },
        row("compression", "compressed.data") { SSEEventDecoder.decodeFrame(eventType: "compressed", data: String(decoding: $0, as: UTF8.self)) },
        row("connectors", "connect_card", as: ConnectorOperationView.self),
        row("connectors", "native_connection.view", as: ConnectorOperationView.self),
        row("connectors", "mcp_operations.update", as: ConnectorOperationView.self),
        row("connectors", "mcp_operations.disable", as: ConnectorOperationView.self),
        row("connectors", "mcp_operations.remove", as: ConnectorOperationView.self),
        row("cron-blueprints", "catalog", as: CronBlueprintsResponse.self),
        row("cron-blueprints", "fill", as: CronBlueprintFillResponse.self),
        row("cron-completion-notifications", "destination", as: UpdateNotificationDestination.self),
        row("cron-jobs", "view", as: CronJobsResponse.self),
        row("decision-review", "review", as: DecisionReview.self),
        row("decision-review", "answer_conflict", as: DecisionStoredAnswer.self),
        row("decision-review", "event", as: DecisionReviewEvent.self),
        row("decision-review", "ref", as: DecisionReviewRef.self),
        row("decision-review", "list", as: DecisionReviewList.self),
        row("decision-review", "list_empty", as: DecisionReviewList.self),
        row("delegation-status", "available_zero", as: DelegationStatus.self),
        row("delegation-status", "running", as: DelegationStatus.self),
        row("delegation-status", "awaiting_delivery", as: DelegationStatus.self),
        row("delegation-status", "running_and_awaiting", as: DelegationStatus.self),
        row("delegation-status", "unknown", as: DelegationStatus.self),
        row("delegation-status", "unsupported", as: DelegationStatus.self),
        row("delegation-status", "hidden", as: DelegationStatus.self),
        row("delivered-html-media") { TranscriptMediaReference.decodeLossily([try APIClient.responseDecoder().decode(JSONValue.self, from: $0)]) },
        row("execution-modes", "available", as: ExecutionModesResponse.self),
        row("execution-modes", "unavailable", as: ExecutionModesResponse.self),
        row("execution-modes", "created", as: SessionResponse.self),
        row("execution-modes", "existing", as: SessionResponse.self),
        row("fallback-check", "mixed.view", as: FallbackCheckResponse.self),
        row("fallback-check", "none.view", as: FallbackCheckResponse.self),
        frame("focus-path", "tool_a.data", event: "tool"),
        frame("focus-path", "tool_b.data", event: "tool"),
        frame("focus-path", "shell.data", event: "tool"),
        row("focus-path", "session", as: SessionDetail.self),
        row("gateway-owner", "normal", as: OwnerAttachment.self),
        row("gateway-owner", "images", as: OwnerAttachment.self),
        row("gateway-owner", "unknown", as: OwnerAttachment.self),
        row("gateway-owner", "served", as: OwnerAttachment.self),
        row("gateway-owner", "restarting", as: OwnerAttachment.self),
        row("gateway-owner", "reasoning.pinned.attachment", as: OwnerAttachment.self),
        row("gateway-owner", "reasoning.clamped.attachment", as: OwnerAttachment.self),
        row("gateway-owner", "reasoning.unlisted.attachment", as: OwnerAttachment.self),
        row("gateway-owner", "reasoning.provider_default.attachment", as: OwnerAttachment.self),
        row("gateway-owner", "reasoning.deferred.attachment", as: OwnerAttachment.self),
        row("gateway-owner", "reasoning.restarting.attachment", as: OwnerAttachment.self),
        row("gateway-owner", "approval_instruction.pending") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("gateway-owner", "approval_instruction.responses.steered", as: ApprovalRespondResponse.self),
        row("gateway-owner", "approval_instruction.responses.queued", as: ApprovalRespondResponse.self),
        row("gateway-owner", "approval_instruction.responses.unconfirmed", as: ApprovalRespondResponse.self),
        row("gateway-owner", "voice_stop_response", as: ChatStartResponse.self),
        row("git-branch-status", as: GitStatusResponse.self),
        row("git-diff", as: GitDiffResponse.self),
        errorBody("history-target-refusals", "message_not_found"),
        errorBody("history-target-refusals", "message_position_mismatch"),
        row("insights-range", "custom.body", as: InsightsResponse.self),
        row("insights-range", "fallback.body", as: InsightsResponse.self),
        row("kanban-board-view", "boards.view", as: KanbanBoardsResponse.self),
        row("kanban-board-view", "laned_board.view", as: KanbanBoardSnapshot.self),
        row("kanban-task-age", "board_task", as: KanbanCard.self),
        row("kanban-card", "board.view", as: KanbanBoardSnapshot.self),
        row("kanban-card", "detail.view", as: KanbanCardDetailEnvelope.self),
        row("kanban-card", "comment.view", as: KanbanAddCommentResponse.self),
        errorBody("memory-write-refusals", "char_limit"),
        errorBody("memory-write-refusals", "mask_ambiguous"),
        errorBody("memory-write-refusals", "mask_edited"),
        errorBody("memory-write-refusals", "conflict"),
        row("model-confirmation", "refusal") { APIError.http(statusCode: 409, body: String(decoding: $0, as: UTF8.self)).modelConfirmationRequired },
        row("model-favorites", "models", as: ModelsResponse.self),
        row("model-favorites", "never_saved", as: ModelsResponse.self),
        row("model-favorites", "favorite", as: ModelPreferenceWriteResponse.self),
        row("model-favorites", "import", as: ModelPreferenceWriteResponse.self),
        row("models-limits", as: ModelsResponse.self),
        row("native-cron-refusal", "event.data") { SSEEventDecoder.decodeFrame(eventType: "apperror", data: String(decoding: $0, as: UTF8.self)) },
        row("profile-create", "response", as: ProfileMutationResponse.self),
        row("project-bindings", "list", as: ProjectsResponse.self),
        row("prompt-cache-status", "cold") { SSEEventDecoder.decode(eventType: "metering", data: #"{"usage":"# + String(decoding: $0, as: UTF8.self) + "}") },
        row("prompt-cache-status", "live") { SSEEventDecoder.decode(eventType: "metering", data: #"{"usage":"# + String(decoding: $0, as: UTF8.self) + "}") },
        row("prompt-cache-status", "unknown") { SSEEventDecoder.decode(eventType: "metering", data: #"{"usage":"# + String(decoding: $0, as: UTF8.self) + "}") },
        row("prompt-reading", "progress.data") { SSEEventDecoder.decodeFrame(eventType: "run_status", data: String(decoding: $0, as: UTF8.self)) },
        row("prompt-reading", "unknown.data") { SSEEventDecoder.decodeFrame(eventType: "run_status", data: String(decoding: $0, as: UTF8.self)) },
        row("prompt-reading", "cleared.data") { SSEEventDecoder.decodeFrame(eventType: "run_status", data: String(decoding: $0, as: UTF8.self)) },
        row("prompt-reading", "session", as: SessionDetail.self),
        row("prompt-withdrawal", "approval_timeout", as: ApprovalPendingResponse.self),
        row("prompt-withdrawal", "resolved", as: ApprovalPendingResponse.self),
        row("proposal", "proposal", as: Proposal.self),
        row("proposal", "applied", as: Proposal.self),
        row("proposal", "ref", as: ProposalRef.self),
        row("proposal", "event", as: ProposalEvent.self),
        row("provider-quotas", as: ProviderQuotasResponse.self),
        row("rate-limit-wait", "wait.data.wait", as: RunStatus.Wait.self),
        row("reasoning-display", "shown", as: SessionDetail.self),
        row("reasoning-display", "hidden", as: SessionDetail.self),
        row("reasoning-display", "legacy", as: SessionDetail.self),
        row("reasoning-scope", "status", as: ReasoningStatusResponse.self),
        row("reasoning-scope", "auxiliary_preview.status", as: ReasoningStatusResponse.self),
        row("reasoning-scope", "speed.status", as: ReasoningStatusResponse.self),
        row("reasoning-scope", "speed.unavailable", as: ReasoningStatusResponse.self),
        errorBody("reasoning-scope", "refusal"),
        errorBody("reasoning-scope", "speed.refusal"),
        row("relay-pairing", "ownerSubscription", as: TalariaRelayClient.PublisherSubscription.self),
        row("relay-pairing", "invalidInvitation") { TalariaRelayClient.ClientError.invalidResponse(400, String(decoding: $0, as: UTF8.self)).detail },
        row("relay-pairing", "publisherAlreadyRegistered") { TalariaRelayClient.ClientError.invalidResponse(409, String(decoding: $0, as: UTF8.self)).detail },
        row("relay-pairing", "publisherNotOwned") { TalariaRelayClient.ClientError.invalidResponse(403, String(decoding: $0, as: UTF8.self)).detail },
        row("relay-snapshot", as: TalariaRelayClient.SnapshotResponse.self),
        row("relay-waiting-badge-snapshot", as: TalariaRelayClient.SnapshotResponse.self),
        row("run-status-tool", "running.data.status", as: RunStatus.self),
        row("run-status-tool", "held.data.status", as: RunStatus.self),
        row("run-status-tool", "between.data.status", as: RunStatus.self),
        row("running-subagent", "running", as: SessionDetail.self),
        row("running-subagent", "settled", as: SessionDetail.self),
        row("screen", "views.running", as: AgentScreen.self),
        row("screen", "views.not_installed", as: AgentScreen.self),
        row("screen", "views.unavailable", as: AgentScreen.self),
        frame("screen", "live_tool.data", event: "tool"),
        row("session-find", "response", as: SessionFindResponse.self),
        row("session-truncate", as: SessionTruncateResponse.self),
        row("settings-model-picker", as: ModelsResponse.self),
        row("settings-overview", as: SettingsOverview.self),
        row("show", "ref", as: ShowBlockRef.self),
        row("show", "file_image", as: ShowBlock.self),
        row("show", "file_text", as: ShowBlock.self),
        row("show", "file_delivered", as: ShowBlock.self),
        row("show", "table", as: ShowBlock.self),
        row("show", "chart", as: ShowBlock.self),
        row("show", "chart_line", as: ShowBlock.self),
        row("show", "html", as: ShowBlock.self),
        row("skills", as: SkillsResponse.self),
        row("speech-prepare", "response", as: SpeechPrepareResponse.self),
        row("speech-stream", "speech_failed") { SessionEventFrameDecoder.decode(eventType: "speech_failed", data: String(decoding: $0, as: UTF8.self)) },
        voiceFailure("speech-stream", "tts_auth_failed"),
        voiceFailure("speech-stream", "tts_failed"),
        voiceFailure("speech-stream", "tts_quota_exceeded"),
        row("speech-voice", "voice", as: SpeechVoice.self),
        row("speech-voice", "voices", as: SpeechVoicesPage.self),
        row("spoken-reply", as: SessionDetail.self),
        row("spoken-server-turn") { SessionEventFrameDecoder.decode(eventType: "server_turn_started", data: String(decoding: $0, as: UTF8.self)) },
        row("steer-send-now", "delivered", as: SteerSendNowResponse.self),
        row("steer-send-now", "next_step", as: SteerSendNowResponse.self),
        row("steer-send-now", "not_running", as: SteerSendNowResponse.self),
        row("steer-send-now", "taken", as: SteerSendNowResponse.self),
        row("steer-send-now", "failed", as: SteerSendNowResponse.self),
        row("talaria-activities", "messages", as: [ChatMessage].self),
        row("talk-checkin") { SessionEventFrameDecoder.decode(eventType: "talk_checkin", data: String(decoding: $0, as: UTF8.self)) },
        row("terminal-view", "ref", as: TerminalRef.self),
        row("terminal-view", "reads.0.result", as: TerminalSlice.self),
        row("terminal-view", "reads.1.result", as: TerminalSlice.self),
        row("terminal-view", "reads.2.result", as: TerminalSlice.self),
        row("tool-approval-and-agents", "approval_write") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_shell") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_mcp") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_scopes.0.pending") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_scopes.1.pending") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_scopes.2.pending") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_scopes.3.pending") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_scopes.4.pending") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_scopes.5.pending") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_scopes.6.pending") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_scopes.7.pending") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_scopes.8.pending") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_explanations.0") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_explanations.1") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "approval_explanations.2") { ApprovalPendingResponse.streamPayload(from: $0) },
        row("tool-approval-and-agents", "delegate_background", as: BackgroundLink.self),
        frame("tool-progress", "running.data", event: "tool_progress"),
        frame("tool-progress", "completed.data", event: "tool_complete"),
        row("tool-progress", "tool.progress") { ToolProgress(try jsonValue($0)) },
        row("tool-row-links", "session_search.row", as: AssistantActivitySceneRow.self),
        row("tool-row-links", "session_search.row.tool.result_view") { ToolResultView(try jsonValue($0)) },
        row("tool-row-links", "cronjob_manage.row", as: AssistantActivitySceneRow.self),
        row("tool-row-links", "cronjob_manage.row.tool.result_view") { ToolResultView(try jsonValue($0)) },
        row("tool-row-links", "kanban_show.row", as: AssistantActivitySceneRow.self),
        row("tool-row-links", "kanban_show.row.tool.result_view") { ToolResultView(try jsonValue($0)) },
        row("toolsets", as: ToolsetsCatalog.self),
        row("transcribe-capability", "warmable", as: TranscribeCapability.self),
        row("transcribe-capability", "unwarmable", as: TranscribeCapability.self),
        row("transcribe", "heard", as: TranscribeResponse.self),
        row("transcribe", "filtered", as: TranscribeResponse.self),
        row("transcribe", "no_speech", as: TranscribeResponse.self),
        row("transcribe-stream", "events.0", as: TranscribeStreamEvent.self),
        row("transcribe-stream", "events.2") { TranscribeResponse(streamFinal: try APIClient.responseDecoder().decode(TranscribeStreamEvent.self, from: $0)) },
        row("transcribe-stream", "unavailable", as: TranscribeStreamEvent.self),
        row("transcript-diagrams", as: ChatMessage.self),
        row("unread-from-message", "session", as: SessionDetail.self),
        row("update-notifications", as: UpdateNotificationsResponse.self),
        row("update-progress", "installing", as: UpdateNotificationRecord.self),
        row("update-progress", "waiting", as: UpdateNotificationRecord.self),
        row("update-progress", "restarting", as: UpdateNotificationRecord.self),
        row("update-progress", "succeeded", as: UpdateNotificationRecord.self),
        row("update-progress", "failed", as: UpdateNotificationRecord.self),
        row("update-rollback", as: UpdatesCheckResponse.self),
        row("updates-check", as: UpdatesCheckResponse.self),
        row("vault-prompts", "unlock") { ClarificationPendingResponse.streamPayload(from: $0) },
        row("vault-prompts", "save_login") { ClarificationPendingResponse.streamPayload(from: $0) },
        row("vault-prompts", "code") { ClarificationPendingResponse.streamPayload(from: $0) },
        row("vault-prompts", "skill_secret") { ClarificationPendingResponse.streamPayload(from: $0) },
        row("vault-prompts", "agent_secret") { ClarificationPendingResponse.streamPayload(from: $0) },
        row("web-completion-audio", "data") { SessionEventFrameDecoder.decode(eventType: "sessions_changed", data: String(decoding: $0, as: UTF8.self)) },
        row("web-feedback", "options", as: FeedbackOptions.self),
        row("web-feedback", "staged", as: FeedbackAttachmentStaged.self),
        row("web-feedback", "diagnostics", as: FeedbackDiagnostics.self),
        row("web-feedback", "sent", as: FeedbackResult.self),
        errorBody("web-feedback", "errors.0"),
        errorBody("web-feedback", "errors.1"),
        errorBody("web-feedback", "errors.2"),
        errorBody("web-feedback", "errors.3"),
        row("web-native-commands", "quick_command", as: AgentCommand.self),
        row("web-native-commands", "exec_response", as: CommandExecResponse.self),
        errorBody("web-native-commands", "refused_response"),
        errorBody("web-native-commands", "unknown_response"),
        row("web-native-notices", "session", as: SessionDetail.self),
        row("web-native-notices", "invalidation.data") { SessionEventFrameDecoder.decode(eventType: "session-updated", data: String(decoding: $0, as: UTF8.self)) },
        row("web-native-todos", "session", as: SessionDetail.self),
        row("web-native-work", "background_tasks.available", as: BackgroundTasksResponse.self),
        row("web-native-work", "background_tasks.settled_after_unconfirmed_stop", as: BackgroundTasksResponse.self),
        row("web-native-work", "background_tasks.unsupported", as: BackgroundTasksResponse.self),
        row("web-native-work", "background_tasks.unavailable", as: BackgroundTasksResponse.self),
        errorBody("web-native-work", "background_tasks.stop_unconfirmed.body"),
        row("web-reactions", "message", as: ChatMessage.self),
        row("web-session", "session", as: SessionDetail.self),
        row("web-session", "stale_stream_session", as: SessionDetail.self),
        row("web-session", "subagent_session", as: SessionDetail.self),
        row("web-session", "journaled_session", as: SessionDetail.self),
        row("web-session", "tool_outcomes_session", as: SessionDetail.self),
        row("web-session", "long_body_session", as: SessionDetail.self),
        row("web-session", "background_update_session", as: SessionDetail.self),
        row("web-session", "pending_steers_session", as: SessionDetail.self),
        row("web-session", "messaging_session", as: SessionDetail.self),
        row("web-session", "context_usage_sessions.populated", as: SessionDetail.self),
        row("web-session", "context_usage_sessions.unknown_window", as: SessionDetail.self),
        row("web-session", "marker_session", as: SessionDetail.self),
        row("web-session", "media_session", as: SessionDetail.self),
        row("web-session", "running_scene_session", as: SessionDetail.self),
        row("web-session", "notices_session", as: SessionDetail.self),
        row("web-session", "notice_session", as: SessionDetail.self),
        row("web-session", "content_refused_session", as: SessionDetail.self),
        row("web-session", "goal_session", as: SessionDetail.self),
        row("web-session", "canonical_session", as: SessionDetail.self),
        row("web-session", "scheduled_task_session", as: SessionDetail.self),
        row("web-session", "tool_result_views.session", as: SessionDetail.self),
        row("web-session", "tool_edit_diffs.session", as: SessionDetail.self),
        row("web-session", "compaction_row_session.session", as: SessionDetail.self),
        row("web-session", "branched_session.session", as: SessionDetail.self),
        row("web-session", "tool_edit_metadata_diffs.session", as: SessionDetail.self),
        row("web-session", "tool_file_views.session", as: SessionDetail.self),
        row("web-session", "tool_web_views.session", as: SessionDetail.self),
        row("web-session", "tool_media_views.session", as: SessionDetail.self),
        row("web-session", "tool_rows_views.session", as: SessionDetail.self),
        row("web-session", "tool_kanban_views.session", as: SessionDetail.self),
        row("web-session", "tool_browser_views.session", as: SessionDetail.self),
        row("web-session", "tool_app_views.session", as: SessionDetail.self),
        row("web-session", "tool_lookup_views.session", as: SessionDetail.self),
        row("web-session", "tool_outcome_views.session", as: SessionDetail.self),
        row("web-session", "collapsible_user_session.messages", as: [ChatMessage].self),
        row("web-session", "inline_thinking_session.messages", as: [ChatMessage].self),
        row("web-session", "delivery_session.messages", as: [ChatMessage].self),
        row("sidebar-sources", as: SettingsResponse.self),
        row("sidebar-sources", as: SessionsResponse.self),
        row("web-session", "session_list", as: SessionsResponse.self),
        row("web-session", "nested_session_list", as: SessionsResponse.self),
        row("web-session", "pending_steers_session.events.0.data") { SSEEventDecoder.decode(eventType: "steer_pending", data: String(decoding: $0, as: UTF8.self)) },
        row("web-session", "pending_steers_session.events.1.data") { SSEEventDecoder.decode(eventType: "steer_withdrawn", data: String(decoding: $0, as: UTF8.self)) },
        row("web-session", "pending_steers_session.events.2.data") { SSEEventDecoder.decode(eventType: "steer_withdrawn", data: String(decoding: $0, as: UTF8.self)) },
        row("web-session", "notices_session.events.0.data") { SSEEventDecoder.decode(eventType: "notices", data: String(decoding: $0, as: UTF8.self)) },
        row("web-session", "notices_session.events.1.data") { SSEEventDecoder.decode(eventType: "notices", data: String(decoding: $0, as: UTF8.self)) },
        row("web-session", "tool_lookup_views.live_frames.0") { SSEEventDecoder.decode(eventType: "tool", data: String(decoding: $0, as: UTF8.self)) },
        row("web-session", "tool_lookup_views.live_frames.1") { SSEEventDecoder.decode(eventType: "tool", data: String(decoding: $0, as: UTF8.self)) },
        row("web-session", "tool_lookup_views.live_frames.2") { SSEEventDecoder.decode(eventType: "tool", data: String(decoding: $0, as: UTF8.self)) },
        row("web-session", "tool_lookup_views.live_frames.3") { SSEEventDecoder.decode(eventType: "tool_complete", data: String(decoding: $0, as: UTF8.self)) },
        row("web-session", "tool_lookup_views.live_frames.4") { SSEEventDecoder.decode(eventType: "tool_complete", data: String(decoding: $0, as: UTF8.self)) },
        row("web-session", "tool_lookup_views.live_frames.5") { SSEEventDecoder.decode(eventType: "tool_complete", data: String(decoding: $0, as: UTF8.self)) },
        row("web-update-agent-boundary", as: UpdatesCheckResponse.self),
        row("web-update-interrupt", "offered", as: UpdatesApplyResponse.self),
        row("web-update-interrupt", "not_offered", as: UpdatesApplyResponse.self),
        row("web-update-interrupt", "interrupt_failed", as: UpdatesApplyResponse.self),
        row("web-update-interrupt", "confirmed", as: UpdatesApplyResponse.self),
        row("whats-new", "app") { try JSONDecoder().decode(WhatsNewAnnouncement.self, from: $0) },
        row("workspace-file-save", "text", as: FileResponse.self),
        row("workspace-file-save", "office", as: FileResponse.self),
        errorBody("workspace-file-save", "previewTooLarge"),
        row("workspace-list", "view", as: DirectoryListResponse.self),
    ]

    /// Fixtures no App model reads, with the reason.
    static let skipped: [String: String] = [
        "agent-imports": "App never calls /api/profile/import*; Web-only importer",
        "app-registration": "request body the App PUTs to Relay, never decoded",
        "bot-deliveries": "App never calls the Bot Chat deliveries route; Web composer only",
        "codex-reset-credits": "App never fetches or redeems reset credits; Web-only",
        "command-decisions": "cases are POST /api/commands/classify decisions (Web composer only); registry is the sidecar's Agent registry input, not the /api/commands catalog the App reads",
        "context-detail": "App never calls /api/session/context-detail; its prompt_cache is PromptCacheWindowSchema, not the session PromptCacheStatus",
        "delegation-settings": "App has no delegation settings screen or route; Web Auxiliary Models only",
        "env-keys": "App has no /api/env-keys client or model yet (tracked by TAL-1621)",
        "file-access": "Web files.read byte actions and the files.access verdict (TAL-2652); App adoption is TAL-1133",
        "feedback-attachment-limits": "Relay/Web limits table; the App reads FeedbackOptions from the server, a different shape",
        "feedback-report": "request body the App sends (FeedbackRequest is Encodable only)",
        "feedback-report-agent": "report body the Agent sends; the App never decodes it",
        "group-disband-refusals": "App has no group disband route; Web/server only",
        "kanban-inspection": "Web-only Kanban inspection graph (nodes/edges/window); no App model or route consumer",
        "live-responses": "Web's recorded responses, decoded by APIClientSessionListTests.testLiveUpstreamContractResponsesDecodeWhenSupplied",
        "managed-buffers": "Web-only managed buffer listing/content route; App has no model or endpoint",
        "mcp-cost-policy": "Web-only MCP cost-policy settings view; App has no model or endpoint",
        "mcp-package-servers": "sidecar mcp.package_servers result the Web server turns into McpServer.tool_filter; App has no MCP server model",
        "mcp-events": "sidecar mcp.events data plus server-derived McpServer.events view for Web settings; App has no MCP server model",
        "mcp-parallel-calls": "config.yaml entry plus server-derived McpServer.parallel_calls view for Web settings; App has no MCP server model",
        "media-models": "Web-only Settings › Tools image and video generation model picker (TAL-3243); App has no media-models route or model",
        "memory-compaction": "Web-only memory compaction preview/apply route; App's MemoryResponse/MemoryWriteResponse never call it",
        "message-queue": "Web-only view of a chat's queued messages; the App keeps its own queue until TAL-3612",
        "meshy": "Web-only Meshy 3D tool cards/routes; App has no Meshy model",
        "native-captured-command": "Web terminal owner-command target/command/result; App's Terminal models (TerminalRef/TerminalSlice) have no target or command route",
        "native-checkpoint-diff": "Web-only checkpoint diff route; no App model",
        "native-groups": "Web-only group rooms catalog/view; no App model",
        "native-handoff": "Web-only gateway owner handoff dialog; App has no handoff model (ServerInfo.oidcNativeHandoffEnabled is unrelated)",
        "notification-alerts": "alert-decision vectors shared by Web server and Relay; App receives the resulting pushes, never this JSON",
        "nous-account": "providers nous_account field rendered by Web; App's provider models do not decode nous_account",
        "outbound-drafts": "Web-only outbound draft cards; no App model",
        "plan-allowance": "server-internal Nous plan allowance projection (plan-allowance.test.ts); no App model",
        "provider-off-peak": "App has no off-peak model yet; its display is TAL-1358",
        "prompt-queues": "Web-only prompt queue (automation) view; no App model",
        "publisher-server-notice": "Web-to-Relay publish body; the App never decodes it",
        "publisher-session-started": "Web-to-Relay publish body; the App never decodes it",
        "publisher-snapshot": "Web-to-Relay publish body; App's Relay SnapshotResponse is the aggregate shape, not this",
        "relay-approval-alert": "snapshot is the Web-to-Relay publish body; alert/badge/category are APNs payloads iOS renders; App reads push userInfo as a dictionary, no TalariaKit decode",
        "relay-server-notice-push": "APNs payload; App reads userInfo dictionary keys in the app target (TalariaAppDelegate.notificationURL), no TalariaKit Decodable",
        "relay-session-started-push": "APNs background payload; app target reads userInfo[\"event\"] (TalariaApp.swift:180), no TalariaKit Decodable",
        "relay-waiting-badge-push": "APNs badge payload applied by iOS; no TalariaKit decode",
        "session-references": "App never sends or decodes source_references/AcceptedSourceReference (no Swift type)",
        "session-search-landing": "Web frontend row-projection fixture (match_message_key/offset cases); not a server body the App decodes",
        "session-skills": "App has no session skills route or model",
        "settings-sections": "static taxonomy; App hardcodes SettingsCategory and only a test decodes the file (AppThemeTests local struct)",
        "skill-replay-job": "Web-only skill replay; App has no replay route or model",
        "skill-replay-plan": "Web-only skill replay; App has no replay route or model",
        "skill-revisions": "Web-only skill revisions; App has no revisions route or model",
        "system-health": "App has no system health route or model (Web-only System health row)",
        "talaria-tool-names": "Sidecar/contracts tool-registry name list; no App decode",
        "tool-presentations": "Web/sidecar tool presentation table exported from TOOL_PRESENTATIONS; the App gets kind and presentation as server row fields",
        "web-native-launches": "SideLaunch verdicts {state, task_id}; no Swift model reads launch",
        "web-path-completions": "Web composer @-path completion; the App has no completion client or model",
        "worklog-sessions": "Web browser-test transcripts keyed by case (stored rows and their served projection), pinned by redact.test.ts; the App decodes sessions from web-session.json",
        "workspace-report-export": "Web-only Files report export (TAL-3242); the App has no export route or FileRead export field",
        "workspace-list-visibility":"Server test spec (query to expected names); the App always lists with show_hidden=1 and the fixture holds no response body",
    ]

    func testEveryFixtureIsMappedOrSkipped() throws {
        let files = try FileManager.default.contentsOfDirectory(at: Self.fixturesDirectory, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "json" }
            .map { $0.deletingPathExtension().lastPathComponent }
        let mapped = Set(Self.rows.map(\.fixture))
        XCTAssertEqual(Set(files).subtracting(mapped).subtracting(Self.skipped.keys).sorted(), [],
                       "Map each new fixture to its App model in `rows`, or name it in `skipped` with the reason")
        XCTAssertEqual(mapped.intersection(Self.skipped.keys).sorted(), [], "A mapped fixture is not skipped")
        XCTAssertEqual(Set(Self.skipped.keys).subtracting(files).sorted(), [], "A skipped fixture still exists")
    }

    func testEachMappedFixtureDecodesToItsReference() throws {
        let record = ProcessInfo.processInfo.environment["TALARIA_RECORD_FIXTURE_DECODES"] == "1"
        for fixture in Set(Self.rows.map(\.fixture)).sorted() {
            let json = try JSONSerialization.jsonObject(
                with: Data(contentsOf: Self.fixturesDirectory.appendingPathComponent("\(fixture).json")),
                options: .fragmentsAllowed
            )
            var dump = ""
            for row in Self.rows where row.fixture == fixture {
                let value = try XCTUnwrap(Self.value(at: row.path, in: json), "\(fixture) has no `\(row.path)`")
                let data = try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys])
                let decoded = try XCTUnwrap(try row.decode(data), "\(fixture) `\(row.path)` did not decode")
                dump += "## \(row.path.isEmpty ? "(whole file)" : row.path)\n"
                FixtureDump.render(decoded, into: &dump)
            }
            let reference = Self.referencesDirectory.appendingPathComponent("\(fixture).txt")
            if record {
                try FileManager.default.createDirectory(at: Self.referencesDirectory, withIntermediateDirectories: true)
                try dump.write(to: reference, atomically: true, encoding: .utf8)
            } else {
                XCTAssertEqual(dump, try String(contentsOf: reference, encoding: .utf8), "\(fixture) decodes differently")
            }
        }
    }

    private static func value(at path: String, in json: Any) -> Any? {
        path.split(separator: ".").reduce(Optional(json)) { node, segment in
            if let object = node as? [String: Any] { return object[String(segment)] }
            if let array = node as? [Any], let index = Int(segment), array.indices.contains(index) { return array[index] }
            return nil
        }
    }

    // app/TalariaKit/Tests/TalariaKitTests/<file> -> repository root
    private static let repositoryRoot: URL = {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        return root
    }()
    private static let fixturesDirectory = repositoryRoot.appendingPathComponent("contracts/fixtures")
    private static let referencesDirectory = repositoryRoot.appendingPathComponent("app/TalariaKit/Tests/FixtureDecodeReferences")
}

/// `dump()` with a stable order: dictionary and set entries sort, and a decode's random identity token and the values it
/// reads from the clock are elided, so a reference does not change from one run to the next.
enum FixtureDump {
    /// Stored properties a decode fills from the current time when the server sends none.
    static let clockFields: Set<String> = ["ToolCall.startedAt"]

    static func render(_ value: Any, label: String? = nil, indent: String = "", into out: inout String) {
        let prefix = indent + (label.map { "\($0): " } ?? "")
        switch value {
        case let value as String: out += prefix + String(reflecting: value) + "\n"; return
        case let value as Date: out += prefix + "Date(\(value.timeIntervalSince1970))\n"; return
        case let value as URL: out += prefix + "URL(\(value.absoluteString))\n"; return
        case is DecodedIdentityToken: out += prefix + "<decoded identity>\n"; return
        case is ContinuousClock.Instant: out += prefix + "<clock>\n"; return
        default: break
        }
        let mirror = Mirror(reflecting: value)
        let children = Array(mirror.children)
        switch mirror.displayStyle {
        case .optional:
            if let some = children.first { render(some.value, label: label, indent: indent, into: &out) } else { out += prefix + "nil\n" }
        case .dictionary:
            out += prefix + "\(type(of: value)) (\(children.count))\n"
            let entries = children.map { entry -> (key: String, value: Any) in
                let pair = Array(Mirror(reflecting: entry.value).children)
                return (String(reflecting: pair[0].value), pair[1].value)
            }
            for entry in entries.sorted(by: { $0.key < $1.key }) {
                render(entry.value, label: entry.key, indent: indent + "  ", into: &out)
            }
        case .set:
            out += prefix + "\(type(of: value)) (\(children.count))\n"
            let rendered = children.map { child -> String in
                var line = ""
                render(child.value, indent: indent + "  ", into: &line)
                return line
            }
            out += rendered.sorted().joined()
        case .collection:
            out += prefix + "\(type(of: value)) (\(children.count))\n"
            for (index, child) in children.enumerated() { render(child.value, label: "[\(index)]", indent: indent + "  ", into: &out) }
        case .enum where !children.isEmpty:
            out += prefix + "\(type(of: value)).\(children[0].label ?? "?")\n"
            render(children[0].value, indent: indent + "  ", into: &out)
        case .struct, .class, .tuple:
            out += prefix + "\(type(of: value))\n"
            for child in children {
                // A property wrapper (`_name` holding one `wrappedValue`) renders as the property it wraps, so moving
                // a field onto `@Default` or `@LossyArray` leaves the reference unchanged.
                let wrapped = Array(Mirror(reflecting: child.value).children)
                if let label = child.label, clockFields.contains("\(type(of: value)).\(label)") {
                    out += indent + "  \(label): <clock>\n"
                } else if let label = child.label, label.hasPrefix("_"), wrapped.count == 1, wrapped[0].label == "wrappedValue" {
                    render(wrapped[0].value, label: String(label.dropFirst()), indent: indent + "  ", into: &out)
                } else {
                    render(child.value, label: child.label, indent: indent + "  ", into: &out)
                }
            }
        default:
            out += prefix + String(reflecting: value) + "\n"
        }
    }
}
