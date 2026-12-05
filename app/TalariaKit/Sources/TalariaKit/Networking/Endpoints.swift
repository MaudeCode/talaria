import Foundation

public enum Endpoint: Sendable {
    case health
    case authStatus
    case login
    case logout
    case nativeOIDCStart
    case nativeOIDCExchange
    case nativeOIDCCancel
    case sessions(
        includeArchived: Bool = false,
        archivedLimit: Int? = nil,
        visibility: AutomatedSessionVisibility? = nil
    )
    case sessionsSearch(query: String, content: Bool, depth: Int, projectID: String? = nil, visibility: AutomatedSessionVisibility? = nil)
    case sessionFind(id: String, query: String)
    case session(id: String, includeMessages: Bool, messageLimit: Int?, messageBefore: Int?, expandRenderable: Bool = false)
    case sessionStatus(id: String)
    case anchorScene(sessionID: String, messageRef: String?, messageIndex: Int, before: Int, limit: Int)
    case toolResult(sessionID: String, toolCallID: String)
    case newSession
    /// TAL-1045: the modes a new chat in the active profile can start in now.
    case executionModes
    /// TAL-2232: the running and waiting chats of the active profile, or of `profile`.
    case activitySummary(profile: String?)
    case renameSession
    case deleteSession
    case pinSession
    case archiveSession
    /// TAL-627: archive, unarchive or delete many sessions, one ordered result per id.
    case bulkSessions
    case branchSession
    /// A real copy: independent messages, tool calls and usage counters, and no
    /// fork lineage. `branchSession` means "fork a child from here".
    case duplicateSession
    case compressSessionStart
    case compressSessionStatus(id: String)
    /// TAL-848: `/clear` empties the session on the server for every device.
    case clearSession
    case undoSession
    case retrySession
    case truncateSession
    case updateSession
    case moveSession
    case sessionYolo(sessionID: String?)
    case sessionToolsets
    case toolsetsCatalog
    case toolsetDefaults
    case exportSession(sessionID: String, format: SessionExportFormat)
    case projects
    case createProject
    case renameProject
    case deleteProject
    case chatStart
    case renderDiagram
    case chatStream(streamID: String)
    case chatCancel(streamID: String)
    case chatStreamStatus(streamID: String)
    case chatSteer
    case chatSteerWithdraw
    case chatSteerSendNow
    case chatOwnerAction
    case submitGoal
    case approvalPending(sessionID: String)
    case approvalStream(sessionID: String)
    case approvalRespond
    case clarifyPending(sessionID: String)
    case clarifyStream(sessionID: String)
    case clarifyRespond
    /// TAL-1321: one connection operation; a read names its canonical owner in the query, an answer in its body.
    case connectorOperation(opID: String, owner: ConnectorOperationView.Owner?)
    case btw
    case background
    /// TAL-372: the session's background work, one shared record each.
    case backgroundTasks(sessionID: String)
    case backgroundResult(sessionID: String, taskID: String)
    case backgroundDismiss
    case backgroundStop
    case backgroundSteer
    case workspaces
    case workspaceSuggestions(prefix: String)
    case workspaceAdd
    case workspaceRemove
    case workspaceRename
    case workspaceReorder
    case directoryList(sessionID: String, path: String?)
    case file(sessionID: String, path: String)
    case rawFile(sessionID: String, path: String)
    case gitInfo(sessionID: String)
    case gitStatus(sessionID: String)
    case gitBranches(sessionID: String)
    case gitDiff(sessionID: String, path: String, kind: String)
    case gitFetch
    case gitPull
    case gitPush
    case gitCheckout
    case gitStashCheckout
    case gitStage
    case gitUnstage
    case gitDiscard
    case gitCommit
    case gitCommitSelected
    case gitCommitMessage
    case gitCommitMessageSelected
    case models
    case settingsModelPicker(search: String, provider: String, favorites: Bool, showHidden: Bool, live: Bool)
    case modelFavorite
    case modelHidden
    case importModelFavorites
    case modelsLive
    case commands
    case commandsExec
    case defaultModel
    case auxiliaryModels
    case fallbackCheck
    case setModel
    case reasoning(model: String? = nil, provider: String? = nil, sessionID: String? = nil, auxiliaryTask: String? = nil)
    case personalities
    case setPersonality
    case profiles
    case switchProfile
    case createProfile
    case updateProfile
    case deleteProfile
    case providers
    case providerQuotas(sourceID: String? = nil, refresh: Bool = false)
    case settings
    case settingsOverview
    case talariaRelayPair
    case talariaViewed
    case updatesCheck
    case updatesApply
    case updatesSummary
    case agentBackup
    case discardAgentBackup(id: String)
    case agentRestore
    case stageAgentRestore(filename: String)
    case agentRestoreRecovery
    case updateNotifications(tabID: String? = nil, cronCompletions: Bool = false)
    case updateNotificationsClear
    case updateNotificationRead(id: String)
    case updateNotificationDismiss(id: String)
    case updateNotificationCancel(id: String)
    case updateNotificationAction(id: String, actionID: String)
    case logs(file: String, tail: Int)
    case insights(days: Int, start: String? = nil, end: String? = nil)
    case crons
    case cronCreate
    case cronUpdate
    case cronDelete
    case cronRun
    case cronPause
    case cronResume
    case cronStatus(jobID: String?)
    case cronOutput(jobID: String, limit: Int?)
    case cronHistory(jobID: String, offset: Int, limit: Int, jobStore: String? = nil)
    case cronRunDetail(jobID: String, filename: String, jobStore: String? = nil)
    case cronRecent
    case cronDeliveryOptions
    case cronBlueprints
    case cronBlueprintFill
    case kanbanConfig
    case kanbanBoards
    case kanbanCreateBoard
    case kanbanEditBoard(KanbanEditBoardRequest)
    case kanbanArchiveBoard(KanbanBoardMutationRequest)
    case kanbanMakeBoardActive(KanbanBoardMutationRequest)
    case kanbanDispatch(KanbanDispatchRequest)
    case kanbanBoard(KanbanBoardRequest)
    case kanbanStats(board: String)
    case kanbanAssignees(board: String)
    case kanbanEvents(KanbanEventsRequest)
    case kanbanEventsStream(KanbanEventsStreamRequest)
    case sessionEvents
    case sessionStream(sessionID: String, talk: Bool = false)
    case kanbanCardDetail(KanbanCardDetailRequest)
    case kanbanWorkerLog(KanbanWorkerLogRequest)
    case kanbanAddComment(KanbanAddCommentRequest)
    case kanbanCreateCard(KanbanCreateCardRequest)
    case kanbanBulkAction(KanbanBulkActionRequest)
    case kanbanEditCard(KanbanEditCardRequest)
    case kanbanCardStatus(KanbanCardStatusRequest)
    case kanbanBlockCard(KanbanCardActionRequest)
    case kanbanUnblockCard(KanbanCardActionRequest)
    case kanbanAddDependency(KanbanDependencyMutationRequest)
    case kanbanRemoveDependency(KanbanDependencyMutationRequest)
    case memory
    case memoryWrite
    /// TAL-1965: one decision review, one answer's save, and the review's submit.
    case decisionReview(id: String)
    /// TAL-1966: the profile's open and submitted reviews, newest first.
    case decisionReviews
    case decisionAnswer(reviewID: String, itemID: String)
    case decisionSubmit(reviewID: String)
    /// TAL-1967: one proposal, and the owner's approval or rejection of it.
    case proposal(id: String)
    case proposalApprove(id: String)
    case proposalReject(id: String)
    /// TAL-1968: one `show` block.
    case showBlock(id: String)
    /// TAL-1997: a session terminal's output after a cursor, and the stream that signals new output.
    case terminalRead(sessionID: String, terminalID: String, afterEventID: Int)
    case terminalOutput(sessionID: String)
    case screenStream(viewID: String)
    case screenView(viewID: String)
    case screenLease
    case feedbackDiagnostics
    case feedbackSubmit
    case feedbackOptions
    case feedbackAttachments
    /// TAL-2528: `query` asks the server for the skills matching the search text.
    case skills(query: String?)
    case skillContent(name: String, file: String?)
    case toggleSkill
    case upload
    case transcribe
    case transcribeCapability
    case transcribeWarm
    case tts
    case speechPrepare
    case speechVoice
    case speechVoiceKey
    case speechVoices(SpeechVoicesQuery)
    /// TAL-2853: the live turn's reply spoken sentence by sentence while it is written.
    case sessionSpeech(sessionID: String, turnID: String)

    var path: String {
        switch self {
        case .health:
            return "/health"
        case .authStatus:
            return "/api/auth/status"
        case .login:
            return "/api/auth/login"
        case .logout:
            return "/api/auth/logout"
        case .nativeOIDCStart:
            return "/api/auth/oidc/native/start"
        case .nativeOIDCExchange:
            return "/api/auth/oidc/native/exchange"
        case .nativeOIDCCancel:
            return "/api/auth/oidc/native/cancel"
        case .sessions:
            return "/api/sessions"
        case .sessionsSearch:
            return "/api/sessions/search"
        case .sessionFind:
            return "/api/session/find"
        case .session:
            return "/api/session"
        case .sessionStatus:
            return "/api/session/status"
        case .anchorScene:
            return "/api/session/anchor-scene"
        case .toolResult:
            return "/api/session/tool-result"
        case .newSession:
            return "/api/session/new"
        case .executionModes:
            return "/api/session/execution-modes"
        case .activitySummary:
            return "/api/activity/summary"
        case .renameSession:
            return "/api/session/rename"
        case .deleteSession:
            return "/api/session/delete"
        case .pinSession:
            return "/api/session/pin"
        case .archiveSession:
            return "/api/session/archive"
        case .bulkSessions:
            return "/api/sessions/bulk"
        case .branchSession:
            return "/api/session/branch"
        case .duplicateSession:
            return "/api/session/duplicate"
        case .compressSessionStart:
            return "/api/session/compress/start"
        case .compressSessionStatus:
            return "/api/session/compress/status"
        case .clearSession:
            return "/api/session/clear"
        case .undoSession:
            return "/api/session/undo"
        case .retrySession:
            return "/api/session/retry"
        case .truncateSession:
            return "/api/session/truncate"
        case .updateSession:
            return "/api/session/update"
        case .moveSession:
            return "/api/session/move"
        case .sessionYolo:
            return "/api/session/yolo"
        case .toolsetsCatalog:
            return "/api/toolsets"
        case .toolsetDefaults:
            return "/api/toolsets/defaults"
        case .sessionToolsets:
            return "/api/session/toolsets"
        case .exportSession:
            return "/api/session/export"
        case .projects:
            return "/api/projects"
        case .createProject:
            return "/api/projects/create"
        case .renameProject:
            return "/api/projects/rename"
        case .deleteProject:
            return "/api/projects/delete"
        case .chatStart:
            return "/api/chat/start"
        case .renderDiagram:
            return "/api/render/diagram"
        case .chatStream:
            return "/api/chat/stream"
        case .chatCancel:
            return "/api/chat/cancel"
        case .chatStreamStatus:
            return "/api/chat/stream/status"
        case .chatSteer:
            return "/api/chat/steer"
        case .chatSteerWithdraw:
            return "/api/chat/steer/withdraw"
        case .chatSteerSendNow:
            return "/api/chat/steer/send-now"
        case .chatOwnerAction:
            return "/api/chat/owner-action"
        case .submitGoal:
            return "/api/goal"
        case .approvalPending:
            return "/api/approval/pending"
        case .approvalStream:
            return "/api/approval/stream"
        case .approvalRespond:
            return "/api/approval/respond"
        case let .connectorOperation(opID, _):
            return "/api/connectors/operations/\(opID)"
        case .clarifyPending:
            return "/api/clarify/pending"
        case .clarifyStream:
            return "/api/clarify/stream"
        case .clarifyRespond:
            return "/api/clarify/respond"
        case .btw:
            return "/api/btw"
        case .background:
            return "/api/background"
        case .backgroundTasks:
            return "/api/background/tasks"
        case .backgroundResult:
            return "/api/background/result"
        case .backgroundDismiss:
            return "/api/background/dismiss"
        case .backgroundStop:
            return "/api/background/stop"
        case .backgroundSteer:
            return "/api/background/steer"
        case .workspaces:
            return "/api/workspaces"
        case .workspaceSuggestions:
            return "/api/workspaces/suggest"
        case .workspaceAdd:
            return "/api/workspaces/add"
        case .workspaceRemove:
            return "/api/workspaces/remove"
        case .workspaceRename:
            return "/api/workspaces/rename"
        case .workspaceReorder:
            return "/api/workspaces/reorder"
        case .directoryList:
            return "/api/list"
        case .file:
            return "/api/file"
        case .rawFile:
            return "/api/file/raw"
        case .gitInfo:
            return "/api/git-info"
        case .gitStatus:
            return "/api/git/status"
        case .gitBranches:
            return "/api/git/branches"
        case .gitDiff:
            return "/api/git/diff"
        case .gitFetch:
            return "/api/git/fetch"
        case .gitPull:
            return "/api/git/pull"
        case .gitPush:
            return "/api/git/push"
        case .gitCheckout:
            return "/api/git/checkout"
        case .gitStashCheckout:
            return "/api/git/stash-checkout"
        case .gitStage:
            return "/api/git/stage"
        case .gitUnstage:
            return "/api/git/unstage"
        case .gitDiscard:
            return "/api/git/discard"
        case .gitCommit:
            return "/api/git/commit"
        case .gitCommitSelected:
            return "/api/git/commit-selected"
        case .gitCommitMessage:
            return "/api/git/commit-message"
        case .gitCommitMessageSelected:
            return "/api/git/commit-message-selected"
        case .models:
            return "/api/models"
        case .settingsModelPicker:
            return "/api/models/picker"
        case .modelFavorite:
            return "/api/models/favorite"
        case .modelHidden:
            return "/api/models/hidden"
        case .importModelFavorites:
            return "/api/models/favorites/import"
        case .modelsLive:
            return "/api/models/live"
        case .commands:
            return "/api/commands"
        case .commandsExec:
            return "/api/commands/exec"
        case .defaultModel:
            return "/api/default-model"
        case .auxiliaryModels:
            return "/api/model/auxiliary"
        case .fallbackCheck:
            return "/api/model/fallback"
        case .setModel:
            return "/api/model/set"
        case .reasoning:
            return "/api/reasoning"
        case .personalities:
            return "/api/personalities"
        case .setPersonality:
            return "/api/personality/set"
        case .profiles:
            return "/api/profiles"
        case .switchProfile:
            return "/api/profile/switch"
        case .createProfile:
            return "/api/profile/create"
        case .updateProfile:
            return "/api/profile/update"
        case .deleteProfile:
            return "/api/profile/delete"
        case .providers:
            return "/api/providers"
        case .providerQuotas:
            return "/api/provider/quotas"
        case .logs:
            return "/api/logs"
        case .settings:
            return "/api/settings"
        case .settingsOverview:
            return "/api/settings/overview"
        case .talariaRelayPair:
            return "/api/talaria/relay/pair"
        case .talariaViewed:
            return "/api/talaria/viewed"
        case .updatesCheck:
            return "/api/updates/check"
        case .updatesApply:
            return "/api/updates/apply"
        case .updatesSummary:
            return "/api/updates/summary"
        case .agentBackup, .discardAgentBackup:
            return "/api/agent-backup"
        case .agentRestore:
            return "/api/agent-backup/restore"
        case .stageAgentRestore:
            return "/api/agent-backup/restore/upload"
        case .agentRestoreRecovery:
            return "/api/agent-backup/recovery"
        case .updateNotifications:
            return "/api/update-notifications"
        case .updateNotificationsClear:
            return "/api/update-notifications/clear"
        case let .updateNotificationRead(id):
            return "/api/update-notifications/\(id)/read"
        case let .updateNotificationDismiss(id):
            return "/api/update-notifications/\(id)/dismiss"
        case let .updateNotificationCancel(id):
            return "/api/update-notifications/\(id)/cancel"
        case let .updateNotificationAction(id, actionID):
            return "/api/update-notifications/\(id)/actions/\(actionID)"
        case .insights:
            return "/api/insights"
        case .crons:
            return "/api/crons"
        case .cronCreate:
            return "/api/crons/create"
        case .cronUpdate:
            return "/api/crons/update"
        case .cronDelete:
            return "/api/crons/delete"
        case .cronRun:
            return "/api/crons/run"
        case .cronPause:
            return "/api/crons/pause"
        case .cronResume:
            return "/api/crons/resume"
        case .cronStatus:
            return "/api/crons/status"
        case .cronOutput:
            return "/api/crons/output"
        case .cronHistory:
            return "/api/crons/history"
        case .cronRunDetail:
            // Same path as the POST `cronRun` action; only the GET method reads a run.
            return "/api/crons/run"
        case .cronRecent:
            return "/api/crons/recent"
        case .cronBlueprints:
            return "/api/cron/blueprints"
        case .cronBlueprintFill:
            return "/api/cron/blueprints/fill"
        case .cronDeliveryOptions:
            return "/api/crons/delivery-options"
        case .kanbanConfig:
            return "/api/kanban/config"
        case .kanbanBoards, .kanbanCreateBoard:
            return "/api/kanban/boards"
        case let .kanbanEditBoard(request):
            return "/api/kanban/boards/\(request.slug)"
        case let .kanbanArchiveBoard(request):
            return "/api/kanban/boards/\(request.slug)"
        case let .kanbanMakeBoardActive(request):
            return "/api/kanban/boards/\(request.slug)/switch"
        case .kanbanDispatch:
            return "/api/kanban/dispatch"
        case .kanbanBoard:
            return "/api/kanban/board"
        case .kanbanStats:
            return "/api/kanban/stats"
        case .kanbanAssignees:
            return "/api/kanban/assignees"
        case .kanbanEvents:
            return "/api/kanban/events"
        case .kanbanEventsStream:
            return "/api/kanban/events/stream"
        case .sessionEvents:
            return "/api/sessions/events"
        case .sessionStream:
            return "/api/session/stream"
        case let .kanbanCardDetail(request):
            return "/api/kanban/tasks/\(request.cardID)"
        case let .kanbanWorkerLog(request):
            return "/api/kanban/tasks/\(request.cardID)/log"
        case let .kanbanAddComment(request):
            return "/api/kanban/tasks/\(request.cardID)/comments"
        case .kanbanCreateCard:
            return "/api/kanban/tasks"
        case .kanbanBulkAction:
            return "/api/kanban/tasks/bulk"
        case let .kanbanEditCard(request):
            return "/api/kanban/tasks/\(request.cardID)"
        case let .kanbanCardStatus(request):
            return "/api/kanban/tasks/\(request.cardID)"
        case let .kanbanBlockCard(request):
            return "/api/kanban/tasks/\(request.cardID)/block"
        case let .kanbanUnblockCard(request):
            return "/api/kanban/tasks/\(request.cardID)/unblock"
        case .kanbanAddDependency:
            return "/api/kanban/links"
        case .kanbanRemoveDependency:
            return "/api/kanban/links/delete"
        case .memory:
            return "/api/memory"
        case .memoryWrite:
            return "/api/memory/write"
        case .decisionReviews:
            return "/api/decisions"
        case let .decisionReview(id):
            return "/api/decisions/\(id)"
        case let .decisionAnswer(reviewID, itemID):
            return "/api/decisions/\(reviewID)/answers/\(itemID)"
        case let .decisionSubmit(reviewID):
            return "/api/decisions/\(reviewID)/submit"
        case let .proposal(id):
            return "/api/proposals/\(id)"
        case let .proposalApprove(id):
            return "/api/proposals/\(id)/approve"
        case let .proposalReject(id):
            return "/api/proposals/\(id)/reject"
        case let .showBlock(id):
            return "/api/show/\(id)"
        case .terminalRead:
            return "/api/terminal/read"
        case .terminalOutput:
            return "/api/terminal/output"
        case .screenStream:
            return "/api/screen/ws"
        case .screenView:
            return "/api/screen/view"
        case .screenLease:
            return "/api/screen/lease"
        case .feedbackDiagnostics:
            return "/api/feedback/diagnostics"
        case .feedbackSubmit:
            return "/api/feedback/submit"
        case .feedbackOptions:
            return "/api/feedback/options"
        case .feedbackAttachments:
            return "/api/feedback/attachments"
        case .skills:
            return "/api/skills"
        case .skillContent:
            return "/api/skills/content"
        case .toggleSkill:
            return "/api/skills/toggle"
        case .upload:
            return "/api/upload"
        case .transcribe:
            return "/api/transcribe"
        case .transcribeCapability:
            return "/api/transcribe/capability"
        case .transcribeWarm:
            return "/api/transcribe/warm"
        case .tts:
            return "/api/tts"
        case .speechPrepare:
            return "/api/speech/prepare"
        case .speechVoice:
            return "/api/speech/voice"
        case .speechVoiceKey:
            return "/api/speech/voice/key"
        case .speechVoices:
            return "/api/speech/voices"
        case .sessionSpeech:
            return "/api/sessions"
        }
    }

    var queryItems: [URLQueryItem] {
        switch self {
        case let .sessionSpeech(_, turnID):
            return [URLQueryItem(name: "turn", value: turnID)]
        case let .updateNotifications(tabID, cronCompletions):
            var query = tabID.map { [URLQueryItem(name: "tab_id", value: $0)] } ?? []
            if cronCompletions { query.append(URLQueryItem(name: "cron_completions", value: "1")) }
            return query
        case let .settingsModelPicker(search, provider, favorites, showHidden, live):
            return [URLQueryItem(name: "q", value: search), URLQueryItem(name: "provider", value: provider),
                    URLQueryItem(name: "favorites", value: String(favorites)), URLQueryItem(name: "show_hidden", value: String(showHidden)),
                    URLQueryItem(name: "live", value: String(live))]
        case let .activitySummary(profile):
            return profile.map { [URLQueryItem(name: "profile", value: $0)] } ?? []
        case let .logs(file, tail):
            return [URLQueryItem(name: "file", value: file), URLQueryItem(name: "tail", value: String(tail))]
        case let .speechVoices(query):
            return query.queryItems
        case let .sessionStream(sessionID, talk):
            var query = [URLQueryItem(name: "session_id", value: sessionID)]
            if talk { query.append(URLQueryItem(name: "talk", value: "1")) }
            return query
        case let .sessions(includeArchived, archivedLimit, visibility):
            // Opt-in (issue #17): the server's default response excludes archived
            // rows, so the main list request stays byte-identical when off.
            // `archived_limit` only means something alongside `include_archived=1`
            // (`_query_positive_int` in upstream routes.py), so it is only sent then.
            var items: [URLQueryItem] = []
            if includeArchived {
                items.append(URLQueryItem(name: "include_archived", value: "1"))
                if let archivedLimit {
                    items.append(URLQueryItem(name: "archived_limit", value: "\(archivedLimit)"))
                }
            }

            if let visibility {
                items.append(URLQueryItem(name: "show_cli_sessions", value: visibility.showsCli ? "1" : "0"))
                items.append(URLQueryItem(name: "show_claude_code_sessions", value: visibility.showsClaudeCode ? "1" : "0"))
                items.append(URLQueryItem(name: "show_cron_sessions", value: visibility.showsCron ? "1" : "0"))
                items.append(URLQueryItem(name: "show_webhook_sessions", value: visibility.showsWebhook ? "1" : "0"))
            }

            return items
        case let .sessionsSearch(query, content, depth, projectID, visibility):
            var items = [
                URLQueryItem(name: "q", value: query),
                URLQueryItem(name: "content", value: content ? "1" : "0"),
                URLQueryItem(name: "depth", value: "\(depth)")
            ]
            // TAL-308: the sidebar's filters make the server answer from the list's own rows.
            if let projectID {
                items.append(URLQueryItem(name: "project_id", value: projectID))
            }
            if let visibility {
                items.append(URLQueryItem(name: "include_archived", value: "0"))
                items.append(URLQueryItem(name: "show_cli_sessions", value: visibility.showsCli ? "1" : "0"))
                items.append(URLQueryItem(name: "show_claude_code_sessions", value: visibility.showsClaudeCode ? "1" : "0"))
                items.append(URLQueryItem(name: "show_cron_sessions", value: visibility.showsCron ? "1" : "0"))
                items.append(URLQueryItem(name: "show_webhook_sessions", value: visibility.showsWebhook ? "1" : "0"))
            }
            return items
        case let .sessionFind(id, query):
            return [URLQueryItem(name: "session_id", value: id), URLQueryItem(name: "q", value: query)]
        case let .session(id, includeMessages, messageLimit, messageBefore, expandRenderable):
            var items = [
                URLQueryItem(name: "session_id", value: id),
                URLQueryItem(name: "messages", value: includeMessages ? "1" : "0")
            ]

            if let messageLimit {
                items.append(URLQueryItem(name: "msg_limit", value: "\(messageLimit)"))
            }

            if let messageBefore {
                items.append(URLQueryItem(name: "msg_before", value: "\(messageBefore)"))
            }

            // Opt-in (upstream #3790): on cold load only, ask the server to widen the
            // window until it holds ~msg_limit *renderable* rows so tool-heavy sessions
            // don't open showing 1–2 bubbles. Omitted when false; older servers ignore it.
            if expandRenderable {
                items.append(URLQueryItem(name: "expand_renderable", value: "1"))
            }

            return items
        case let .sessionStatus(id), let .compressSessionStatus(id):
            return [URLQueryItem(name: "session_id", value: id)]
        case let .toolResult(sessionID, toolCallID):
            return [URLQueryItem(name: "session_id", value: sessionID), URLQueryItem(name: "tool_call_id", value: toolCallID)]
        case let .anchorScene(sessionID, messageRef, messageIndex, before, limit):
            var items = [URLQueryItem(name: "session_id", value: sessionID)]
            if let messageRef, !messageRef.isEmpty {
                items.append(URLQueryItem(name: "message_ref", value: messageRef))
            }
            items += [
                URLQueryItem(name: "message_index", value: "\(messageIndex)"),
                URLQueryItem(name: "before", value: "\(before)"),
                URLQueryItem(name: "limit", value: "\(limit)")
            ]
            return items
        case let .chatStream(streamID),
            let .chatCancel(streamID),
            let .chatStreamStatus(streamID):
            return [URLQueryItem(name: "stream_id", value: streamID)]
        case let .sessionYolo(sessionID):
            guard let sessionID else { return [] }
            return [URLQueryItem(name: "session_id", value: sessionID)]
        case let .exportSession(sessionID, format):
            return [
                URLQueryItem(name: "session_id", value: sessionID),
                URLQueryItem(name: "format", value: format.rawValue)
            ]
        case let .approvalPending(sessionID),
            let .approvalStream(sessionID),
            let .clarifyPending(sessionID),
            let .clarifyStream(sessionID),
            let .terminalOutput(sessionID):
            return [URLQueryItem(name: "session_id", value: sessionID)]
        case let .terminalRead(sessionID, terminalID, afterEventID):
            return [
                URLQueryItem(name: "session_id", value: sessionID),
                URLQueryItem(name: "terminal_id", value: terminalID),
                URLQueryItem(name: "after_event_id", value: "\(afterEventID)")
            ]
        case let .screenStream(viewID), let .screenView(viewID):
            return [URLQueryItem(name: "view_id", value: viewID)]
        case let .connectorOperation(_, owner):
            return owner.map { [URLQueryItem(name: "session_id", value: $0.sessionId), URLQueryItem(name: "authority_epoch", value: String($0.authorityEpoch))] } ?? []
        case let .backgroundTasks(sessionID):
            return [URLQueryItem(name: "session_id", value: sessionID)]
        case let .backgroundResult(sessionID, taskID):
            return [URLQueryItem(name: "session_id", value: sessionID), URLQueryItem(name: "task_id", value: taskID)]
        case let .directoryList(sessionID, path):
            // The App's file browser has no visibility toggle and has always shown dotfiles.
            var items = [URLQueryItem(name: "session_id", value: sessionID), URLQueryItem(name: "show_hidden", value: "1")]
            if let path {
                items.append(URLQueryItem(name: "path", value: path))
            }
            return items
        case let .workspaceSuggestions(prefix):
            return [URLQueryItem(name: "prefix", value: prefix)]
        case let .stageAgentRestore(filename):
            return [URLQueryItem(name: "name", value: filename)]
        case let .file(sessionID, path),
            let .rawFile(sessionID, path):
            return [
                URLQueryItem(name: "session_id", value: sessionID),
                URLQueryItem(name: "path", value: path)
            ]
        case let .gitInfo(sessionID),
            let .gitStatus(sessionID),
            let .gitBranches(sessionID):
            return [URLQueryItem(name: "session_id", value: sessionID)]
        case let .gitDiff(sessionID, path, kind):
            return [
                URLQueryItem(name: "session_id", value: sessionID),
                URLQueryItem(name: "path", value: path),
                URLQueryItem(name: "kind", value: kind)
            ]
        case let .cronStatus(jobID):
            guard let jobID else { return [] }
            return [URLQueryItem(name: "job_id", value: jobID)]
        case let .cronOutput(jobID, limit):
            var items = [URLQueryItem(name: "job_id", value: jobID)]
            if let limit {
                items.append(URLQueryItem(name: "limit", value: "\(limit)"))
            }
            return items
        case let .cronHistory(jobID, offset, limit, jobStore):
            var items = [
                URLQueryItem(name: "job_id", value: jobID),
                URLQueryItem(name: "offset", value: "\(offset)"),
                URLQueryItem(name: "limit", value: "\(limit)")
            ]
            if let jobStore { items.append(URLQueryItem(name: "job_store", value: jobStore)) }
            return items
        case let .cronRunDetail(jobID, filename, jobStore):
            var items = [
                URLQueryItem(name: "job_id", value: jobID),
                URLQueryItem(name: "filename", value: filename)
            ]
            if let jobStore { items.append(URLQueryItem(name: "job_store", value: jobStore)) }
            return items
        case let .kanbanBoard(request):
            return request.queryItems
        case let .kanbanDispatch(request):
            return request.queryItems
        case let .kanbanStats(board), let .kanbanAssignees(board):
            return [URLQueryItem(name: "board", value: board)]
        case let .kanbanEvents(request):
            return request.queryItems
        case let .kanbanEventsStream(request):
            return request.queryItems
        case let .kanbanCardDetail(request):
            return request.queryItems
        case let .kanbanWorkerLog(request):
            return request.queryItems
        case let .kanbanAddComment(request):
            return request.queryItems
        case let .kanbanCreateCard(request):
            return request.queryItems
        case let .kanbanBulkAction(request):
            return request.queryItems
        case let .kanbanEditCard(request):
            return request.queryItems
        case let .kanbanCardStatus(request):
            return request.queryItems
        case let .kanbanBlockCard(request), let .kanbanUnblockCard(request):
            return request.queryItems
        case let .kanbanAddDependency(request), let .kanbanRemoveDependency(request):
            return request.queryItems
        case let .reasoning(model, provider, sessionID, auxiliaryTask):
            var items: [URLQueryItem] = []
            if let auxiliaryTask { items.append(URLQueryItem(name: "auxiliary_task", value: auxiliaryTask)) }
            if let sessionID, !sessionID.isEmpty { items.append(URLQueryItem(name: "session_id", value: sessionID)) }
            if let model, !model.isEmpty || auxiliaryTask != nil {
                items.append(URLQueryItem(name: "model", value: model))
            }
            if let provider, !provider.isEmpty {
                items.append(URLQueryItem(name: "provider", value: provider))
            }
            return items
        case let .providerQuotas(sourceID, refresh):
            var items: [URLQueryItem] = []
            if let sourceID, !sourceID.isEmpty {
                items.append(URLQueryItem(name: "source", value: sourceID))
            }
            if refresh {
                items.append(URLQueryItem(name: "refresh", value: "1"))
            }
            return items
        case let .insights(days, start, end):
            // TAL-1117: a custom range's days go as picked; the server resolves and validates them.
            return [URLQueryItem(name: "days", value: "\(days)")]
                + [("start", start), ("end", end)].compactMap { name, value in value.map { URLQueryItem(name: name, value: $0) } }
        case let .skills(query):
            return query.map { [URLQueryItem(name: "q", value: $0)] } ?? []
        case let .skillContent(name, file):
            var items = [URLQueryItem(name: "name", value: name)]
            if let file {
                items.append(URLQueryItem(name: "file", value: file))
            }
            return items
        default:
            return []
        }
    }

    public func url(relativeTo baseURL: URL) -> URL {
        let url: URL
        switch self {
        case let .discardAgentBackup(id):
            url = segmentsURL(relativeTo: baseURL, root: path, segments: [id])
        case let .kanbanCardDetail(request):
            url = kanbanTaskURL(relativeTo: baseURL, cardID: request.cardID)
        case let .kanbanEditBoard(request):
            url = kanbanBoardURL(relativeTo: baseURL, slug: request.slug)
        case let .kanbanArchiveBoard(request):
            url = kanbanBoardURL(relativeTo: baseURL, slug: request.slug)
        case let .kanbanMakeBoardActive(request):
            url = kanbanBoardURL(relativeTo: baseURL, slug: request.slug, suffix: "/switch")
        case let .kanbanWorkerLog(request):
            url = kanbanTaskURL(relativeTo: baseURL, cardID: request.cardID, suffix: "/log")
        case let .kanbanAddComment(request):
            url = kanbanTaskURL(relativeTo: baseURL, cardID: request.cardID, suffix: "/comments")
        case let .kanbanEditCard(request):
            url = kanbanTaskURL(relativeTo: baseURL, cardID: request.cardID)
        case let .kanbanCardStatus(request):
            url = kanbanTaskURL(relativeTo: baseURL, cardID: request.cardID)
        case let .kanbanBlockCard(request):
            url = kanbanTaskURL(relativeTo: baseURL, cardID: request.cardID, suffix: "/block")
        case let .kanbanUnblockCard(request):
            url = kanbanTaskURL(relativeTo: baseURL, cardID: request.cardID, suffix: "/unblock")
        case let .updateNotificationRead(id):
            url = updateNotificationURL(relativeTo: baseURL, id: id, suffix: "/read")
        case let .updateNotificationDismiss(id):
            url = updateNotificationURL(relativeTo: baseURL, id: id, suffix: "/dismiss")
        case let .updateNotificationCancel(id):
            url = updateNotificationURL(relativeTo: baseURL, id: id, suffix: "/cancel")
        case let .updateNotificationAction(id, actionID):
            url = updateNotificationURL(relativeTo: baseURL, id: id, actionID: actionID)
        case let .connectorOperation(opID, _):
            url = connectorOperationURL(relativeTo: baseURL, opID: opID)
        case let .decisionReview(id):
            url = segmentsURL(relativeTo: baseURL, root: "/api/decisions", segments: [id])
        case let .decisionAnswer(reviewID, itemID):
            url = segmentsURL(relativeTo: baseURL, root: "/api/decisions", segments: [reviewID, "answers", itemID])
        case let .decisionSubmit(reviewID):
            url = segmentsURL(relativeTo: baseURL, root: "/api/decisions", segments: [reviewID, "submit"])
        case let .proposal(id):
            url = segmentsURL(relativeTo: baseURL, root: "/api/proposals", segments: [id])
        case let .proposalApprove(id):
            url = segmentsURL(relativeTo: baseURL, root: "/api/proposals", segments: [id, "approve"])
        case let .proposalReject(id):
            url = segmentsURL(relativeTo: baseURL, root: "/api/proposals", segments: [id, "reject"])
        case let .showBlock(id):
            url = segmentsURL(relativeTo: baseURL, root: "/api/show", segments: [id])
        case let .sessionSpeech(sessionID, _):
            url = segmentsURL(relativeTo: baseURL, root: "/api/sessions", segments: [sessionID], suffix: "/speech")
        default:
            url = baseURL.appending(path: path)
        }
        guard !queryItems.isEmpty,
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else {
            return url
        }

        components.queryItems = queryItems
        // The server's `URLSearchParams` decodes a bare `+` as a space, which `queryItems` leaves unescaped.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return components.url ?? url
    }

    private func kanbanTaskURL(relativeTo baseURL: URL, cardID: String, suffix: String = "") -> URL {
        segmentsURL(relativeTo: baseURL, root: "/api/kanban/tasks", segments: [cardID], suffix: suffix)
    }

    private func kanbanBoardURL(relativeTo baseURL: URL, slug: String, suffix: String = "") -> URL {
        segmentsURL(relativeTo: baseURL, root: "/api/kanban/boards", segments: [slug], suffix: suffix)
    }

    /// `root` followed by each of `segments` percent-encoded as one path segment, then the literal `suffix`; `root` alone
    /// when a segment cannot be encoded.
    private func segmentsURL(relativeTo baseURL: URL, root path: String, segments: [String], suffix: String = "") -> URL {
        let root = baseURL.appending(path: path)
        let encoded = segments.compactMap { $0.addingPercentEncoding(withAllowedCharacters: Self.pathSegmentAllowed) }
        guard encoded.count == segments.count,
              var components = URLComponents(url: root, resolvingAgainstBaseURL: false)
        else { return root }
        components.percentEncodedPath += encoded.map { "/\($0)" }.joined() + suffix
        return components.url ?? root
    }

    /// `opID` is the server's opaque identity, sent back as one path segment.
    private func connectorOperationURL(relativeTo baseURL: URL, opID: String) -> URL {
        segmentsURL(relativeTo: baseURL, root: "/api/connectors/operations", segments: [opID])
    }

    private func updateNotificationURL(relativeTo baseURL: URL, id: String, actionID: String? = nil, suffix: String = "") -> URL {
        guard let actionID else {
            return segmentsURL(relativeTo: baseURL, root: "/api/update-notifications", segments: [id], suffix: suffix)
        }
        return segmentsURL(relativeTo: baseURL, root: "/api/update-notifications", segments: [id, "actions", actionID])
    }

    /// RFC 3986 unreserved characters minus `.`. Encoding dots as well keeps
    /// the special `.` and `..` path segments inert while preserving the exact
    /// Card identity after the server decodes the segment.
    private static let pathSegmentAllowed = CharacterSet.alphanumerics
        .union(CharacterSet(charactersIn: "-_~"))
}
