import Foundation

public struct SessionsResponse: Decodable, Sendable {
    public let sessions: [SessionSummary]?
    let cliCount: Int?
    /// Total archived sessions in the active profile (`archived_count`), present
    /// on every response regardless of `include_archived` (issue #17). Optional so
    /// older servers that omit it decode fine.
    public let archivedCount: Int?
    /// Server totals for the sidebar's automated-session groups (TAL-482); nil from
    /// older servers that omit them.
    public let automatedSessionCounts: AutomatedSessionCounts?
    /// The Agent's session storage health (`agent_storage`, TAL-785); nil from older servers.
    public let agentStorage: AgentStorage?
    /// The groups the rows fill, in display order (`sidebar_groups`, TAL-1534); nil from older servers.
    public let sidebarGroups: [SessionSidebarGroup]?
    let serverTime: Double?
    let serverTz: String?

    enum CodingKeys: String, CodingKey {
        case sessions, cliCount, archivedCount, agentStorage, sidebarGroups, serverTime, serverTz
        case scheduledSessionCount, scheduledSessionsTruncated, webhookSessionCount, webhookSessionsTruncated
    }

    init(
        sessions: [SessionSummary]? = nil,
        cliCount: Int? = nil,
        archivedCount: Int? = nil,
        automatedSessionCounts: AutomatedSessionCounts? = nil,
        agentStorage: AgentStorage? = nil,
        sidebarGroups: [SessionSidebarGroup]? = nil,
        serverTime: Double? = nil,
        serverTz: String? = nil
    ) {
        self.sessions = sessions
        self.cliCount = cliCount
        self.archivedCount = archivedCount
        self.automatedSessionCounts = automatedSessionCounts
        self.agentStorage = agentStorage
        self.sidebarGroups = sidebarGroups
        self.serverTime = serverTime
        self.serverTz = serverTz
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessions = SessionSummary.decodingRowsIndependently(from: container, forKey: .sessions)
        cliCount = container.decodeLossyIntIfPresent(forKey: .cliCount)
        archivedCount = container.decodeLossyIntIfPresent(forKey: .archivedCount)
        if let scheduled = container.decodeLossyIntIfPresent(forKey: .scheduledSessionCount),
           let webhook = container.decodeLossyIntIfPresent(forKey: .webhookSessionCount) {
            automatedSessionCounts = AutomatedSessionCounts(
                scheduled: scheduled,
                scheduledIsPartial: container.decodeLossyBoolIfPresent(forKey: .scheduledSessionsTruncated) ?? false,
                webhook: webhook,
                webhookIsPartial: container.decodeLossyBoolIfPresent(forKey: .webhookSessionsTruncated) ?? false
            )
        } else {
            automatedSessionCounts = nil
        }
        agentStorage = try? container.decodeIfPresent(AgentStorage.self, forKey: .agentStorage)
        sidebarGroups = try? container.decodeIfPresent([SessionSidebarGroup].self, forKey: .sidebarGroups)
        serverTime = container.decodeLossyDoubleIfPresent(forKey: .serverTime)
        serverTz = container.decodeLossyStringIfPresent(forKey: .serverTz)
    }
}

/// `scheduled_session_count` / `webhook_session_count` and their `_truncated` flags: a
/// partial count means more sessions of that kind exist than the server lists.
public struct AutomatedSessionCounts: Codable, Equatable, Sendable {
    public let scheduled: Int
    public let scheduledIsPartial: Bool
    public let webhook: Int
    public let webhookIsPartial: Bool

    public init(scheduled: Int, scheduledIsPartial: Bool, webhook: Int, webhookIsPartial: Bool) {
        self.scheduled = scheduled
        self.scheduledIsPartial = scheduledIsPartial
        self.webhook = webhook
        self.webhookIsPartial = webhookIsPartial
    }
}

/// `agent_storage`: whether the Agent's `state.db` could be read (TAL-785). A degraded state explains an empty or
/// missing Agent session list, and `reason` is the server's explanation. An unknown state decodes as nil.
public struct AgentStorage: Codable, Equatable, Sendable {
    public enum State: String, Codable, Sendable {
        case ok, corrupt, unavailable, outdated
    }

    public let state: State
    public let reason: String?

    public init(state: State, reason: String?) {
        self.state = state
        self.reason = reason
    }
}

public struct SessionSearchResponse: Decodable, Equatable, Sendable {
    public let sessions: [SessionSummary]?
    let query: String?
    let count: Int?

    enum CodingKeys: String, CodingKey {
        case sessions, query, count
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessions = SessionSummary.decodingRowsIndependently(from: container, forKey: .sessions)
        query = container.decodeLossyStringIfPresent(forKey: .query)
        count = container.decodeLossyIntIfPresent(forKey: .count)
    }
}

public struct SessionResponse: Decodable, Sendable {
    public let session: SessionDetail?
}

public struct SessionFindResponse: Decodable, Sendable {
    public let sessionId: String
    public let matches: [Match]
    public let count: Int
    public let truncated: Bool

    public struct Match: Decodable, Equatable, Sendable {
        public let messageId: String
        public let range: TextRange
        public let block: Block?

        public struct TextRange: Decodable, Equatable, Sendable {
            public let start: Int
            public let end: Int

            public func nsRange(in text: String) -> NSRange? {
                guard start >= 0, end > start, end <= text.utf16.count else { return nil }
                return NSRange(location: start, length: end - start)
            }
        }

        public struct Block: Decodable, Equatable, Sendable {
            public let digest: String
            public let occurrence: Int
        }
    }
}

/// `POST /api/session/truncate` (TAL-929): the cut session, or, for a cut that would discard more than one user turn,
/// `confirmRequired` with the server's counts and nothing changed until the cut is resent with `confirmToken`.
public struct SessionTruncateResponse: Decodable, Sendable {
    public let session: SessionDetail?
    public let confirmRequired: Bool?
    public let discardUserTurns: Int?
    public let discardMessages: Int?
    public let confirmToken: String?
    /// The prompt of the turn the cut lands in, which Regenerate resends (TAL-2952); an older server sends none.
    public let lastUserText: String?
    /// The cut message's files the server kept for a resend (TAL-2065), and how many it could not keep.
    public let lastUserAttachments: [MessageAttachment]?
    public let droppedAttachmentCount: Int?
}

public struct SessionMutationResponse: Decodable, Sendable {
    public let ok: Bool?
    public let session: SessionSummary?
    public let error: String?
    /// The rename result's title with the session list's redaction, for device search.
    public let searchTitle: String?

    private enum CodingKeys: String, CodingKey { case ok, session, error, searchTitle }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ok = try container.decodeIfPresent(Bool.self, forKey: .ok)
        session = try container.decodeIfPresent(SessionSummary.self, forKey: .session)
        error = try container.decodeIfPresent(String.self, forKey: .error)
        searchTitle = try? container.decodeIfPresent(String.self, forKey: .searchTitle)
    }
}

public enum SessionBulkAction: String, Encodable, Sendable {
    case archive, unarchive, delete
}

/// `POST /api/sessions/bulk` (TAL-627): one result per requested id, in request order.
public struct SessionBulkResponse: Decodable, Equatable, Sendable {
    public let results: [SessionBulkResult]?

    enum CodingKeys: String, CodingKey { case results }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        results = try? container.decodeIfPresent([SessionBulkResult].self, forKey: .results)
    }
}

public struct SessionBulkResult: Decodable, Equatable, Sendable {
    public let sessionId: String?
    public let ok: Bool?
    public let error: String?
    /// The Agent delete committed. The next delete retries pending transcript file cleanup.
    public let stateDbCleanupFailed: Bool?

    enum CodingKeys: String, CodingKey { case sessionId, ok, error, stateDbCleanupFailed }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = container.decodeLossyStringIfPresent(forKey: .sessionId)
        ok = container.decodeLossyBoolIfPresent(forKey: .ok)
        error = container.decodeLossyStringIfPresent(forKey: .error)
        stateDbCleanupFailed = container.decodeLossyBoolIfPresent(forKey: .stateDbCleanupFailed)
    }
}

public struct ProjectsResponse: Decodable, Equatable, Sendable {
    public let projects: [ProjectSummary]?

    enum CodingKeys: String, CodingKey {
        case projects
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        projects = try? container.decodeIfPresent([ProjectSummary].self, forKey: .projects)
    }
}

public struct ProjectMutationResponse: Decodable, Equatable, Sendable {
    let ok: Bool?
    public let project: ProjectSummary?
    public let error: String?

    enum CodingKeys: String, CodingKey {
        case ok
        case project
        case error
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ok = container.decodeLossyBoolIfPresent(forKey: .ok)
        project = try? container.decodeIfPresent(ProjectSummary.self, forKey: .project)
        error = container.decodeLossyStringIfPresent(forKey: .error)
    }
}

public struct ProjectSummary: Decodable, Equatable, Hashable, Identifiable, Sendable {
    private let fallbackIdentity = DecodedIdentityToken()
    public var id: String { projectId ?? fallbackIdentity.value }

    public let projectId: String?
    public let name: String?
    public let color: String?
    let createdAt: Double?

    enum CodingKeys: String, CodingKey {
        case projectId
        case name
        case color
        case createdAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        projectId = container.decodeLossyStringIfPresent(forKey: .projectId)
        name = container.decodeLossyStringIfPresent(forKey: .name)
        color = container.decodeLossyStringIfPresent(forKey: .color)
        createdAt = container.decodeLossyDoubleIfPresent(forKey: .createdAt)
    }
}

public struct SessionBranchResponse: Decodable, Equatable, Sendable {
    public let sessionId: String?
    let title: String?
    let parentSessionId: String?
    public let error: String?
}

/// The manual compression job (`compress/start` and `compress/status`): `running`, then `done` with the compressed
/// session and summary, or `error`; `idle` when no job exists.
public struct SessionCompressResponse: Decodable, Equatable, Sendable {
    let ok: Bool?
    public let status: String?
    /// TAL-1006: when the job started, in epoch seconds.
    public let startedAt: Double?
    public let session: SessionDetail?
    public let summary: SessionCompressionSummary?
    public let focusTopic: String?
    public let error: String?
}

public struct SessionCompressionSummary: Decodable, Equatable, Sendable {
    public let headline: String?
    public let tokenLine: String?
    let note: String?
    let referenceMessage: String?
}

public struct SessionUndoResponse: Decodable, Equatable, Sendable {
    let ok: Bool?
    let removedCount: Int?
    let removedPreview: String?
    /// TAL-2069: the files the undone turns changed that are still on disk; absent before that server.
    let changedFiles: [String]?
    public let error: String?
}

public struct SessionRetryResponse: Decodable, Equatable, Sendable {
    let ok: Bool?
    public let lastUserText: String?
    /// The files that reached the model, resent with the turn because the server's held prompt omits their line.
    let lastUserAttachments: [JSONValue]?
    /// Names the unmasked prompt the server holds for the resend (TAL-1881); `lastUserText` is masked.
    let retryToken: String?
    let removedCount: Int?
    public let error: String?
}

struct SessionStatusResponse: Decodable, Equatable {
    let sessionId: String?
    let activeStreamId: String?
    let isStreaming: Bool?
    let pendingUserMessage: String?
    let error: String?

    private enum CodingKeys: String, CodingKey {
        case sessionId
        case activeStreamId
        case isStreaming
        case agentRunning
        case pendingUserMessage
        case error
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try container.decodeIfPresent(String.self, forKey: .sessionId)
        activeStreamId = try container.decodeIfPresent(String.self, forKey: .activeStreamId)
        isStreaming = try container.decodeIfPresent(Bool.self, forKey: .isStreaming)
            ?? container.decodeIfPresent(Bool.self, forKey: .agentRunning)
        pendingUserMessage = try container.decodeIfPresent(String.self, forKey: .pendingUserMessage)
        error = try container.decodeIfPresent(String.self, forKey: .error)
    }
}

/// The server's classification of where a session came from (`source_kind`, TAL-310).
/// An older server omits it, so the row has no kind and reads as an ordinary session;
/// a kind this build does not know decodes as `.other`.
/// One group the server's session list fills (`sidebar_groups`, TAL-1534), in display order. `kind` names the
/// group its rows carry in `sidebar_group`; `title` is the server's English caption for a kind this build does not know.
public struct SessionSidebarGroup: Decodable, Equatable, Sendable {
    public let kind: String
    public let title: String

    public init(kind: String, title: String) {
        self.kind = kind
        self.title = title
    }
}

public enum SessionSourceKind: String, Sendable, Hashable {
    case webui, cli, messaging, cron, webhook, subagent, claudeCode = "claude_code", kanban, api, other

    init?(serverValue: String?) {
        guard let serverValue else { return nil }
        self = SessionSourceKind(rawValue: serverValue) ?? .other
    }
}

/// The server's summary of the prompts waiting on the user in a session (`attention`): approvals outrank clarify
/// questions, and both outrank open decision reviews (TAL-1965). A kind this build does not know decodes as `.other`.
public struct SessionAttention: Decodable, Equatable, Hashable, Sendable {
    public enum Kind: String, Sendable, Hashable {
        case approval, clarify, decision, other
    }

    public let kind: Kind
    public let count: Int?

    public init(kind: Kind, count: Int? = nil) {
        self.kind = kind
        self.count = count
    }

    enum CodingKeys: String, CodingKey { case kind, count }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = container.decodeLossyStringIfPresent(forKey: .kind).map { Kind(rawValue: $0) ?? .other } ?? .other
        count = container.decodeLossyIntIfPresent(forKey: .count)
    }
}

public struct SessionSummary: Decodable, Equatable, Hashable, Identifiable, Sendable {
    public var id: String {
        if let sessionId, !sessionId.isEmpty {
            return sessionId
        }

        let titlePart = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "untitled"
        let timestamp = createdAt ?? updatedAt ?? lastMessageAt ?? 0
        return "session-\(titlePart)-\(timestamp)"
    }

    public let sessionId: String?
    public let title: String?
    /// A confirmed rename's search title, retained until the next authoritative list response.
    let searchTitle: String?
    public let workspace: String?
    /// The server's label for `workspace` (TAL-303); nil from an older server, which shows none.
    public let workspaceName: String?
    public let placeLabel: String?
    public let model: String?
    public let modelProvider: String?
    /// TAL-301: the catalog entry the server says `model`/`modelProvider` selects.
    public let modelOptionID: String?
    public let messageCount: Int?
    public let createdAt: Double?
    public let updatedAt: Double?
    public let lastMessageAt: Double?
    /// The server's sort and date-bucket time (`sort_ts`, TAL-306); absent on older servers.
    public let sortTs: Double?
    public let pinned: Bool?
    public let archived: Bool?
    /// The server's sidebar group (`sidebar_group`, TAL-1534); nil from older servers and detail payloads.
    public let sidebarGroup: String?
    public let projectId: String?
    /// The visible project's name from the server's session list.
    public let projectName: String?
    public let profile: String?
    public let inputTokens: Int?
    public let outputTokens: Int?
    public let estimatedCost: Double?
    public let activeStreamId: String?
    /// Settable so the list can show a run the user stopped as stopped before the server agrees (TAL-1460).
    public internal(set) var isStreaming: Bool?
    public let isCliSession: Bool?
    let userMessageCount: Int?
    let hasPendingUserMessage: Bool?
    let pendingStartedAt: Double?
    let worktreePath: String?
    let sourceTag: String?
    let rawSource: String?
    let sessionSource: String?
    public let sourceLabel: String?
    public let sourceKind: SessionSourceKind?
    let parentSessionId: String?
    let relationshipType: String?
    let readOnly: Bool?
    /// The server's branch gate (TAL-312): absent on older servers, which offered branching everywhere.
    public let canBranch: Bool?
    /// TAL-2508: the server's `access_provisional`: `readOnly` and `canBranch` can change once the detail load claims
    /// or imports the session, so the app reloads that detail before trusting them. Detail payloads leave it nil.
    public let accessProvisional: Bool?
    /// The server's pin, archive and duplicate gates (TAL-312); absent on older servers.
    public let canPin: Bool?
    public let canArchive: Bool?
    /// The server's delete gate (TAL-627); absent on older servers, which follow `readOnly`.
    public let canDelete: Bool?
    public let canDuplicate: Bool?
    public let matchType: String?
    /// Server-redacted excerpt around the content hit; only `/api/sessions/search`
    /// rows with `match_type == "content"` carry it, and older servers omit it.
    public let matchPreview: String?
    /// The content hit's absolute index in the server's message pagination space.
    public let matchMessageIdx: Int?
    /// The approval or clarify prompt waiting on the user (TAL-1460); nil when none waits or the server is older.
    public let attention: SessionAttention?

    public init(
        sessionId: String? = nil,
        title: String? = nil,
        searchTitle: String? = nil,
        workspace: String? = nil,
        workspaceName: String? = nil,
        placeLabel: String? = nil,
        model: String? = nil,
        modelProvider: String? = nil,
        modelOptionID: String? = nil,
        messageCount: Int? = nil,
        createdAt: Double? = nil,
        updatedAt: Double? = nil,
        lastMessageAt: Double? = nil,
        sortTs: Double? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        sidebarGroup: String? = nil,
        projectId: String? = nil,
        projectName: String? = nil,
        profile: String? = nil,
        inputTokens: Int? = nil,
        outputTokens: Int? = nil,
        estimatedCost: Double? = nil,
        activeStreamId: String? = nil,
        isStreaming: Bool? = nil,
        isCliSession: Bool? = nil,
        userMessageCount: Int? = nil,
        hasPendingUserMessage: Bool? = nil,
        pendingStartedAt: Double? = nil,
        worktreePath: String? = nil,
        sourceTag: String? = nil,
        rawSource: String? = nil,
        sessionSource: String? = nil,
        sourceLabel: String? = nil,
        sourceKind: SessionSourceKind? = nil,
        parentSessionId: String? = nil,
        relationshipType: String? = nil,
        readOnly: Bool? = nil,
        canBranch: Bool? = nil,
        accessProvisional: Bool? = nil,
        canPin: Bool? = nil,
        canArchive: Bool? = nil,
        canDelete: Bool? = nil,
        canDuplicate: Bool? = nil,
        matchType: String? = nil,
        matchPreview: String? = nil,
        matchMessageIdx: Int? = nil,
        attention: SessionAttention? = nil
    ) {
        self.sessionId = sessionId
        self.title = title
        self.searchTitle = searchTitle
        self.workspace = workspace
        self.workspaceName = workspaceName
        self.placeLabel = placeLabel
        self.model = model
        self.modelProvider = modelProvider
        self.modelOptionID = modelOptionID
        self.messageCount = messageCount
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.lastMessageAt = lastMessageAt
        self.sortTs = sortTs
        self.pinned = pinned
        self.archived = archived
        self.sidebarGroup = sidebarGroup
        self.projectId = projectId
        self.projectName = projectName
        self.profile = profile
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.estimatedCost = estimatedCost
        self.activeStreamId = activeStreamId
        self.isStreaming = isStreaming
        self.isCliSession = isCliSession
        self.userMessageCount = userMessageCount
        self.hasPendingUserMessage = hasPendingUserMessage
        self.pendingStartedAt = pendingStartedAt
        self.worktreePath = worktreePath
        self.sourceTag = sourceTag
        self.rawSource = rawSource
        self.sessionSource = sessionSource
        self.sourceLabel = sourceLabel
        self.sourceKind = sourceKind
        self.parentSessionId = parentSessionId
        self.relationshipType = relationshipType
        self.readOnly = readOnly
        self.canBranch = canBranch
        self.accessProvisional = accessProvisional
        self.canPin = canPin
        self.canArchive = canArchive
        self.canDelete = canDelete
        self.canDuplicate = canDuplicate
        self.matchType = matchType
        self.matchPreview = matchPreview
        self.matchMessageIdx = matchMessageIdx
        self.attention = attention
    }

    enum CodingKeys: String, CodingKey {
        case sessionId, title, workspace, workspaceName, placeLabel, model, modelProvider
        case modelOptionID = "modelOptionId"
        case messageCount, createdAt, updatedAt, lastMessageAt, sortTs
        case pinned, archived, sidebarGroup, projectId, projectName, profile
        case inputTokens, outputTokens, estimatedCost
        case activeStreamId, isStreaming, isCliSession
        case userMessageCount, hasPendingUserMessage, pendingStartedAt, worktreePath
        case sourceTag, rawSource, sessionSource, sourceLabel, sourceKind
        case parentSessionId, relationshipType, readOnly, canBranch, accessProvisional, canPin, canArchive, canDelete, canDuplicate, matchType, matchPreview, matchMessageIdx, attention
    }

    /// Lossy field by field, like `SessionDetail` and `ProjectSummary` already
    /// are (`AGENTS.md` hard rule 3).
    ///
    /// The synthesized `Decodable` this replaces failed the whole value on one
    /// mistyped field, and `SessionsResponse` decoded the array as a unit — so a
    /// single malformed row emptied the entire session list, with pull-to-refresh
    /// unable to recover it. The rows come from three different sources (sidecar
    /// JSON, the state.db overlay, `get_cli_sessions()`), and upstream coerces
    /// these same fields with `_numeric_count` / `_safe_first` on its way out,
    /// which is the server conceding the inputs are not uniform.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = container.decodeLossyStringIfPresent(forKey: .sessionId)
        title = container.decodeLossyStringIfPresent(forKey: .title)
        searchTitle = nil
        workspace = container.decodeLossyStringIfPresent(forKey: .workspace)
        workspaceName = container.decodeLossyStringIfPresent(forKey: .workspaceName)
        // Older servers send only the workspace label. An explicit null hides the subtitle.
        placeLabel = container.contains(.placeLabel)
            ? container.decodeLossyStringIfPresent(forKey: .placeLabel)
            : workspaceName
        model = container.decodeLossyStringIfPresent(forKey: .model)
        modelProvider = container.decodeLossyStringIfPresent(forKey: .modelProvider)
        modelOptionID = container.decodeLossyStringIfPresent(forKey: .modelOptionID)
        messageCount = container.decodeLossyIntIfPresent(forKey: .messageCount)
        createdAt = container.decodeLossyDoubleIfPresent(forKey: .createdAt)
        updatedAt = container.decodeLossyDoubleIfPresent(forKey: .updatedAt)
        lastMessageAt = container.decodeLossyDoubleIfPresent(forKey: .lastMessageAt)
        sortTs = container.decodeLossyDoubleIfPresent(forKey: .sortTs)
        pinned = container.decodeLossyBoolIfPresent(forKey: .pinned)
        archived = container.decodeLossyBoolIfPresent(forKey: .archived)
        sidebarGroup = container.decodeLossyStringIfPresent(forKey: .sidebarGroup)
        projectId = container.decodeLossyStringIfPresent(forKey: .projectId)
        projectName = container.decodeLossyStringIfPresent(forKey: .projectName)
        profile = container.decodeLossyStringIfPresent(forKey: .profile)
        inputTokens = container.decodeLossyIntIfPresent(forKey: .inputTokens)
        outputTokens = container.decodeLossyIntIfPresent(forKey: .outputTokens)
        estimatedCost = container.decodeLossyDoubleIfPresent(forKey: .estimatedCost)
        activeStreamId = container.decodeLossyStringIfPresent(forKey: .activeStreamId)
        isStreaming = container.decodeLossyBoolIfPresent(forKey: .isStreaming)
        isCliSession = container.decodeLossyBoolIfPresent(forKey: .isCliSession)
        userMessageCount = container.decodeLossyIntIfPresent(forKey: .userMessageCount)
        hasPendingUserMessage = container.decodeLossyBoolIfPresent(forKey: .hasPendingUserMessage)
        pendingStartedAt = container.decodeLossyDoubleIfPresent(forKey: .pendingStartedAt)
        worktreePath = container.decodeLossyStringIfPresent(forKey: .worktreePath)
        sourceTag = container.decodeLossyStringIfPresent(forKey: .sourceTag)
        rawSource = container.decodeLossyStringIfPresent(forKey: .rawSource)
        sessionSource = container.decodeLossyStringIfPresent(forKey: .sessionSource)
        sourceLabel = container.decodeLossyStringIfPresent(forKey: .sourceLabel)
        sourceKind = SessionSourceKind(serverValue: container.decodeLossyStringIfPresent(forKey: .sourceKind))
        parentSessionId = container.decodeLossyStringIfPresent(forKey: .parentSessionId)
        relationshipType = container.decodeLossyStringIfPresent(forKey: .relationshipType)
        readOnly = container.decodeLossyBoolIfPresent(forKey: .readOnly)
        canBranch = container.decodeLossyBoolIfPresent(forKey: .canBranch)
        accessProvisional = container.decodeLossyBoolIfPresent(forKey: .accessProvisional)
        canPin = container.decodeLossyBoolIfPresent(forKey: .canPin)
        canArchive = container.decodeLossyBoolIfPresent(forKey: .canArchive)
        canDelete = container.decodeLossyBoolIfPresent(forKey: .canDelete)
        canDuplicate = container.decodeLossyBoolIfPresent(forKey: .canDuplicate)
        matchType = container.decodeLossyStringIfPresent(forKey: .matchType)
        matchPreview = container.decodeLossyStringIfPresent(forKey: .matchPreview)
        matchMessageIdx = try? container.decodeIfPresent(Int.self, forKey: .matchMessageIdx)
        attention = try? container.decodeIfPresent(SessionAttention.self, forKey: .attention)
    }

    /// Decodes a session array a row at a time, so one unreadable row costs that
    /// row instead of the whole list. Returns nil only when the key is absent
    /// or is not an array at all.
    static func decodingRowsIndependently<Key: CodingKey>(
        from container: KeyedDecodingContainer<Key>,
        forKey key: Key
    ) -> [SessionSummary]? {
        if let rows = try? container.decodeIfPresent([SessionSummary].self, forKey: key) {
            return rows
        }

        guard let values = try? container.decodeIfPresent([JSONValue].self, forKey: key) else {
            return nil
        }

        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return values.compactMap { value in
            guard let data = try? JSONEncoder().encode(value) else { return nil }
            return try? decoder.decode(SessionSummary.self, from: data)
        }
    }

    public init(from detail: SessionDetail) {
        sessionId = detail.sessionId
        title = detail.title
        searchTitle = nil
        workspace = detail.workspace
        workspaceName = detail.workspaceName
        placeLabel = detail.placeLabel
        model = detail.model
        modelProvider = detail.modelProvider
        modelOptionID = detail.modelOptionID
        messageCount = detail.messageCount ?? detail.messages?.count
        createdAt = detail.createdAt
        updatedAt = detail.updatedAt
        lastMessageAt = detail.lastMessageAt
        sortTs = detail.sortTs
        pinned = detail.pinned
        archived = detail.archived
        sidebarGroup = detail.sidebarGroup
        projectId = detail.projectId
        projectName = nil
        profile = detail.profile
        inputTokens = detail.inputTokens
        outputTokens = detail.outputTokens
        estimatedCost = detail.estimatedCost
        activeStreamId = detail.activeStreamId
        isStreaming = detail.isStreaming
        isCliSession = detail.isCliSession
        userMessageCount = nil
        if Self.nonEmpty(detail.pendingUserMessage) != nil || detail.pendingAttachments?.isEmpty == false {
            hasPendingUserMessage = true
        } else {
            hasPendingUserMessage = nil
        }
        pendingStartedAt = detail.pendingStartedAt
        worktreePath = detail.worktreePath
        sourceTag = detail.sourceTag
        rawSource = detail.rawSource
        sessionSource = detail.sessionSource
        sourceLabel = detail.sourceLabel
        sourceKind = detail.sourceKind
        parentSessionId = detail.parentSessionId
        relationshipType = detail.relationshipType
        readOnly = detail.readOnly
        canBranch = detail.canBranch
        accessProvisional = nil
        canPin = detail.canPin
        canArchive = detail.canArchive
        canDelete = detail.canDelete
        canDuplicate = detail.canDuplicate
        matchType = nil
        matchPreview = nil
        matchMessageIdx = nil
        // The full session carries no `attention`; the next list load brings it back.
        attention = nil
    }

    /// Mirrors all stored fields so local title patches preserve session-list metadata.
    /// Update this when `SessionSummary` gains a new stored property.
    public func replacingTitle(with title: String, searchTitle: String? = nil, updatedAt: Double? = nil) -> SessionSummary {
        SessionSummary(
            sessionId: sessionId,
            title: title,
            searchTitle: searchTitle,
            workspace: workspace,
            workspaceName: workspaceName,
            placeLabel: placeLabel,
            model: model,
            modelProvider: modelProvider,
            modelOptionID: modelOptionID,
            messageCount: messageCount,
            createdAt: createdAt,
            updatedAt: updatedAt ?? self.updatedAt,
            lastMessageAt: lastMessageAt,
            sortTs: sortTs,
            pinned: pinned,
            archived: archived,
            sidebarGroup: sidebarGroup,
            projectId: projectId,
            projectName: projectName,
            profile: profile,
            inputTokens: inputTokens,
            outputTokens: outputTokens,
            estimatedCost: estimatedCost,
            activeStreamId: activeStreamId,
            isStreaming: isStreaming,
            isCliSession: isCliSession,
            userMessageCount: userMessageCount,
            hasPendingUserMessage: hasPendingUserMessage,
            pendingStartedAt: pendingStartedAt,
            worktreePath: worktreePath,
            sourceTag: sourceTag,
            rawSource: rawSource,
            sessionSource: sessionSource,
            sourceLabel: sourceLabel,
            sourceKind: sourceKind,
            parentSessionId: parentSessionId,
            relationshipType: relationshipType,
            readOnly: readOnly,
            canBranch: canBranch,
            accessProvisional: accessProvisional,
            canPin: canPin,
            canArchive: canArchive,
            canDelete: canDelete,
            canDuplicate: canDuplicate,
            matchType: matchType,
            matchPreview: matchPreview,
            matchMessageIdx: matchMessageIdx,
            attention: attention
        )
    }
}

extension SessionSummary {
    /// Classified by the server (`source_kind`, TAL-310); the app never reads source markers.
    var isDelegatedSubagentSession: Bool { sourceKind == .subagent }

    var isClaudeCodeSession: Bool { sourceKind == .claudeCode }

    /// Overlays this server-authoritative row onto the list row it was opened
    /// from: every field the authoritative payload omits keeps the list value, so
    /// list-only metadata (streaming state, `user_message_count`, search
    /// `match_type`) survives an import round trip. Update this when
    /// `SessionSummary` gains a new stored property.
    public func merging(onto row: SessionSummary) -> SessionSummary {
        return SessionSummary(
            sessionId: sessionId ?? row.sessionId,
            title: title ?? row.title,
            searchTitle: searchTitle ?? row.searchTitle,
            workspace: workspace ?? row.workspace,
            // The name labels its own path, so it moves with the workspace it came with.
            workspaceName: workspace != nil ? workspaceName : row.workspaceName,
            placeLabel: placeLabel,
            model: model ?? row.model,
            modelProvider: modelProvider ?? row.modelProvider,
            modelOptionID: model != nil ? modelOptionID : row.modelOptionID,
            messageCount: messageCount ?? row.messageCount,
            createdAt: createdAt ?? row.createdAt,
            updatedAt: updatedAt ?? row.updatedAt,
            lastMessageAt: lastMessageAt ?? row.lastMessageAt,
            sortTs: sortTs ?? row.sortTs,
            pinned: pinned ?? row.pinned,
            archived: archived ?? row.archived,
            // A detail carries only an automated group; once its pin or archive state replaces the row's, the row's
            // pinned or recent group is stale.
            sidebarGroup: sidebarGroup ?? (pinned == nil && archived == nil ? row.sidebarGroup : nil),
            projectId: projectId ?? row.projectId,
            projectName: projectName ?? (projectId == nil || projectId == row.projectId ? row.projectName : nil),
            profile: profile ?? row.profile,
            inputTokens: inputTokens ?? row.inputTokens,
            outputTokens: outputTokens ?? row.outputTokens,
            estimatedCost: estimatedCost ?? row.estimatedCost,
            activeStreamId: activeStreamId ?? row.activeStreamId,
            isStreaming: isStreaming ?? row.isStreaming,
            isCliSession: isCliSession ?? row.isCliSession,
            userMessageCount: userMessageCount ?? row.userMessageCount,
            hasPendingUserMessage: hasPendingUserMessage ?? row.hasPendingUserMessage,
            pendingStartedAt: pendingStartedAt ?? row.pendingStartedAt,
            worktreePath: worktreePath ?? row.worktreePath,
            sourceTag: sourceTag ?? row.sourceTag,
            rawSource: rawSource ?? row.rawSource,
            sessionSource: sessionSource ?? row.sessionSource,
            sourceLabel: sourceLabel ?? row.sourceLabel,
            sourceKind: sourceKind ?? row.sourceKind,
            parentSessionId: parentSessionId ?? row.parentSessionId,
            relationshipType: relationshipType ?? row.relationshipType,
            readOnly: readOnly ?? row.readOnly,
            canBranch: canBranch ?? row.canBranch,
            accessProvisional: accessProvisional ?? row.accessProvisional,
            canPin: canPin ?? row.canPin,
            canArchive: canArchive ?? row.canArchive,
            canDelete: canDelete ?? row.canDelete,
            canDuplicate: canDuplicate ?? row.canDuplicate,
            matchType: matchType ?? row.matchType,
            matchPreview: matchPreview ?? row.matchPreview,
            matchMessageIdx: matchMessageIdx ?? row.matchMessageIdx,
            attention: attention ?? row.attention
        )
    }

    /// The server folds read-only imports, view-only subagent children and
    /// not-claimable foreign sessions into `read_only` (TAL-312); an absent flag
    /// is writable, and the server still refuses a mutation it does not allow.
    public var isSessionReadOnly: Bool {
        readOnly == true
    }

    /// The sidebar group the row is captioned under: the server's `sidebar_group` (TAL-1534). A row from an older
    /// server, or one the list adds before the server lists it, falls back to its pin until the server floor ships the field.
    public var sidebarGroupKind: String? {
        sidebarGroup ?? (archived == true ? nil : pinned == true ? "pinned" : "recent")
    }

    /// The automated group (`scheduled` or `webhook`) the row files under: the server's `sidebar_group`
    /// (TAL-1534), which session detail also carries for a row the list adds before serving it (TAL-2518).
    public var automatedSidebarGroup: String? {
        sidebarGroup == "scheduled" || sidebarGroup == "webhook" ? sidebarGroup : nil
    }

    public var isCronSession: Bool { sourceKind == .cron }

    public var isWebhookSession: Bool { sourceKind == .webhook }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

/// Which non-standard session kinds the session list should show. Webhooks,
/// cron jobs, CLI imports, Claude Code imports, and delegated subagents are
/// controlled independently. A row with unknown/missing source data remains visible.
public struct AutomatedSessionVisibility: Hashable, Sendable {
    public var showsCron: Bool
    var showsCli: Bool
    public var showsWebhook: Bool
    var showsClaudeCode: Bool
    var showsSubagents: Bool

    /// Show every kind, primarily for explicit opt-in and tests.
    public static let showAll = AutomatedSessionVisibility(
        showsCron: true,
        showsCli: true,
        showsWebhook: true,
        showsClaudeCode: true,
        showsSubagents: true
    )

    public init(
        showsCron: Bool,
        showsCli: Bool,
        showsWebhook: Bool = true,
        showsClaudeCode: Bool = true,
        showsSubagents: Bool = false
    ) {
        self.showsCron = showsCron
        self.showsCli = showsCli
        self.showsWebhook = showsWebhook
        self.showsClaudeCode = showsClaudeCode
        self.showsSubagents = showsSubagents
    }

    /// Whether `session` should remain visible under these toggles.
    ///
    /// Every kind is the server's (`source_kind` and `is_cli_session`, TAL-310).
    public func shows(_ session: SessionSummary) -> Bool {
        if session.isWebhookSession, !showsWebhook { return false }
        if session.isDelegatedSubagentSession, !showsSubagents { return false }
        if session.isCronSession, !showsCron { return false }
        if session.isCliSession == true, !showsCli { return false }
        if session.isClaudeCodeSession, !showsClaudeCode { return false }
        return true
    }
}

/// A session's toolset override as the server reports it (TAL-631).
public struct SessionToolsets: Equatable, Sendable {
    /// Nil means the profile's defaults.
    public let names: [String]?

    public init(names: [String]?) {
        self.names = names
    }

    /// Localized compact wording; VoiceOver retains every selected name.
    public var title: String {
        guard let names, !names.isEmpty else { return String(localized: "Profile defaults") }
        if names.count == 1 { return names[0] }
        return String(localized: "\(names.count) toolsets")
    }

    public var accessibilityValue: String {
        guard let names, !names.isEmpty else { return String(localized: "Profile defaults") }
        return names.joined(separator: ", ")
    }

    /// The sheet's comma-separated input, split as typed; the server trims the names, drops blanks
    /// and treats an empty list as the profile's defaults.
    public static func names(fromInput input: String) -> [String] {
        input.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
    }
}

public struct SessionDetail: Decodable, Equatable, Identifiable, Sendable {
    public var id: String {
        if let sessionId, !sessionId.isEmpty {
            return sessionId
        }

        let titlePart = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "untitled"
        let timestamp = createdAt ?? updatedAt ?? lastMessageAt ?? 0
        return "session-\(titlePart)-\(timestamp)"
    }

    public let sessionId: String?
    public let title: String?
    public let workspace: String?
    /// The server's label for `workspace` (TAL-303); nil from an older server, which shows none.
    public let workspaceName: String?
    public let placeLabel: String?
    public let model: String?
    public let modelProvider: String?
    /// TAL-301: the catalog entry the server says `model`/`modelProvider` selects.
    public let modelOptionID: String?
    public let messageCount: Int?
    let createdAt: Double?
    let updatedAt: Double?
    let lastMessageAt: Double?
    let sortTs: Double?
    let pinned: Bool?
    let archived: Bool?
    /// The automated group (`scheduled` or `webhook`) the server files this session under (`sidebar_group`, TAL-2518).
    let sidebarGroup: String?
    let projectId: String?
    public let profile: String?
    public let inputTokens: Int?
    public let outputTokens: Int?
    public let estimatedCost: Double?
    public let activityPhase: String?
    /// TAL-1761: seconds until the server wants this detail read again, set only while a read-only delegated child runs;
    /// nil once it ends or from an older server.
    public let refreshAfter: Int?
    public let activeStreamId: String?
    let isStreaming: Bool?
    /// Who started the running turn (TAL-460): `background` when a background result did; nil while idle or on older servers.
    public let activeTurnOrigin: String?
    /// The running turn's pending steers, oldest first (TAL-424); nil from a Web older than that.
    public let pendingSteers: [PendingSteer]?
    /// The Agent's active notices for the session, oldest first (TAL-831); nil from a Web older than TAL-803.
    public let notices: [SessionNotice]?
    let pendingUserMessage: String?
    let pendingAttachments: [JSONValue]?
    public let pendingStartedAt: Double?
    /// TAL-1006: when the compression the chip shows started (epoch seconds): the running manual job's, else the
    /// live run's open span; nil when none runs or from an older server.
    public let compressionStartedAt: Double?
    public let runStatus: RunStatus?
    /// Distinguishes an explicit server clear from a server that predates run status.
    public let hasRunStatus: Bool
    let worktreePath: String?
    public let thresholdTokens: Int?
    /// The context ring's server figures (TAL-299); nil when unknown or from an older server.
    public let contextUsedTokens: Int?
    public let contextWindowTokens: Int?
    public let contextUsagePercent: Int?
    public let contextThresholdPercent: Int?
    public let promptCache: PromptCacheStatus?
    let isCliSession: Bool?
    let sourceTag: String?
    let rawSource: String?
    let sessionSource: String?
    let sourceLabel: String?
    let sourceKind: SessionSourceKind?
    let parentSessionId: String?
    let relationshipType: String?
    public let readOnly: Bool?
    /// TAL-1043: the Agent runtime that owns this chat and what it allows; nil for a chat Talaria runs itself or from
    /// a server that predates owner chats.
    public let ownerAttachment: OwnerAttachment?
    /// TAL-1045: the mode the server froze when it created this chat; nil from a server that predates execution modes.
    public let executionMode: ExecutionMode?
    public let canBranch: Bool?
    public let canPin: Bool?
    public let canArchive: Bool?
    public let canDelete: Bool?
    public let canDuplicate: Bool?
    /// The agent's display name (TAL-458); nil from a server that predates it.
    public let assistantName: String?
    /// TAL-929: the server holds an edit or regenerate cut of more than one user turn for confirmation; nil from a
    /// server that predates it, which cuts at once.
    public let confirmsDeepTruncate: Bool?
    /// TAL-848: changes each time `/clear` empties the session; nil before any clear or from an older server.
    public let clearGeneration: String?
    /// TAL-833: the standing `/goal`; nil when none runs or from a server that predates it.
    public let goal: SessionGoal?
    /// TAL-1964: the session's newest open decision review; nil when none is open.
    public let decisionReview: DecisionReviewRef?
    /// The profile's Bot Screen. Only full session details carry it.
    public let screen: AgentScreen?
    /// Server-resolved visibility. Reasoning arrives only when shown; nil preserves older-server presentation.
    public let showReasoning: Bool?
    public let messages: [ChatMessage]?
    public let toolCalls: [PersistedToolCall]?
    public let messagesTruncated: Bool?
    public let messagesOffset: Int?
    /// TAL-2676: the first row added since this profile last reported the chat viewed; only the chat-open read carries
    /// it, and nil means nothing is new or the server predates it.
    public let unreadFromMessageId: String?
    /// The chat this one was branched from, while it still loads (TAL-454); nil shows no link.
    public let branchedFrom: SessionBranchLink?
    /// TAL-1458: the file the session's last persisted file call named; nil when none, or from an older server.
    public let focusPath: String?
    /// Where `messages` end in the active run's journal (TAL-316); nil means attach live without replay.
    public let transcriptSeq: TranscriptSeq?
    /// The session's toolset override (TAL-631); nil means the profile's defaults.
    public let enabledToolsets: [String]?
    /// False for a server that does not report `enabled_toolsets` (the key is absent, not null).
    public let statesEnabledToolsets: Bool

    enum CodingKeys: String, CodingKey {
        case sessionId
        case title
        case workspace
        case workspaceName, placeLabel
        case model
        case modelProvider
        case modelOptionID = "modelOptionId"
        case messageCount
        case createdAt
        case updatedAt
        case lastMessageAt
        case sortTs
        case pinned
        case archived
        case sidebarGroup
        case projectId
        case profile
        case inputTokens
        case outputTokens
        case estimatedCost
        case activityPhase, refreshAfter, activeStreamId
        case isStreaming
        case activeTurnOrigin
        case pendingSteers
        case notices
        case pendingUserMessage
        case pendingAttachments
        case pendingStartedAt
        case compressionStartedAt, runStatus
        case worktreePath
        case thresholdTokens
        case contextUsedTokens
        case contextWindowTokens
        case contextUsagePercent
        case contextThresholdPercent
        case promptCache
        case isCliSession
        case sourceTag
        case rawSource
        case sessionSource
        case sourceLabel
        case sourceKind
        case parentSessionId
        case relationshipType
        case readOnly
        case ownerAttachment
        case executionMode
        case canBranch
        case canPin
        case canArchive
        case canDelete
        case canDuplicate
        case assistantName
        case confirmsDeepTruncate
        case clearGeneration
        case goal
        case decisionReview
        case screen
        case showReasoning
        case messages
        case toolCalls
        case messagesTruncated
        case messagesOffset
        case underscoredMessagesTruncated = "_messages_truncated"
        case underscoredMessagesOffset = "_messages_offset"
        case transformedMessagesTruncated = "_messagesTruncated"
        case transformedMessagesOffset = "_messagesOffset"
        case unreadFromMessageId
        case branchedFrom
        case focusPath
        case enabledToolsets
        case transcriptSeq
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        showReasoning = container.decodeLossyBoolIfPresent(forKey: .showReasoning)
        screen = try? container.decodeIfPresent(AgentScreen.self, forKey: .screen)
        sessionId = container.decodeLossyStringIfPresent(forKey: .sessionId)
        title = container.decodeLossyStringIfPresent(forKey: .title)
        workspace = container.decodeLossyStringIfPresent(forKey: .workspace)
        workspaceName = container.decodeLossyStringIfPresent(forKey: .workspaceName)
        // Older servers send only the workspace label. An explicit null hides the subtitle.
        placeLabel = container.contains(.placeLabel)
            ? container.decodeLossyStringIfPresent(forKey: .placeLabel)
            : workspaceName
        model = container.decodeLossyStringIfPresent(forKey: .model)
        modelProvider = container.decodeLossyStringIfPresent(forKey: .modelProvider)
        modelOptionID = container.decodeLossyStringIfPresent(forKey: .modelOptionID)
        messageCount = container.decodeLossyIntIfPresent(forKey: .messageCount)
        createdAt = container.decodeLossyDoubleIfPresent(forKey: .createdAt)
        updatedAt = container.decodeLossyDoubleIfPresent(forKey: .updatedAt)
        lastMessageAt = container.decodeLossyDoubleIfPresent(forKey: .lastMessageAt)
        sortTs = container.decodeLossyDoubleIfPresent(forKey: .sortTs)
        pinned = container.decodeLossyBoolIfPresent(forKey: .pinned)
        archived = container.decodeLossyBoolIfPresent(forKey: .archived)
        sidebarGroup = container.decodeLossyStringIfPresent(forKey: .sidebarGroup)
        projectId = container.decodeLossyStringIfPresent(forKey: .projectId)
        profile = container.decodeLossyStringIfPresent(forKey: .profile)
        inputTokens = container.decodeLossyIntIfPresent(forKey: .inputTokens)
        outputTokens = container.decodeLossyIntIfPresent(forKey: .outputTokens)
        estimatedCost = container.decodeLossyDoubleIfPresent(forKey: .estimatedCost)
        activityPhase = container.decodeLossyStringIfPresent(forKey: .activityPhase)
        refreshAfter = container.decodeLossyIntIfPresent(forKey: .refreshAfter)
        activeStreamId = container.decodeLossyStringIfPresent(forKey: .activeStreamId)
        isStreaming = container.decodeLossyBoolIfPresent(forKey: .isStreaming)
        activeTurnOrigin = container.decodeLossyStringIfPresent(forKey: .activeTurnOrigin)
        // One malformed entry never hides the others.
        pendingSteers = container.decodeLossyArrayIfPresent(PendingSteer.self, forKey: .pendingSteers)
        notices = container.decodeLossyArrayIfPresent(SessionNotice.self, forKey: .notices)
        pendingUserMessage = container.decodeLossyStringIfPresent(forKey: .pendingUserMessage)
        pendingAttachments = try? container.decodeIfPresent([JSONValue].self, forKey: .pendingAttachments)
        pendingStartedAt = container.decodeLossyDoubleIfPresent(forKey: .pendingStartedAt)
        compressionStartedAt = container.decodeLossyDoubleIfPresent(forKey: .compressionStartedAt)
        runStatus = try? container.decodeIfPresent(RunStatus.self, forKey: .runStatus)
        hasRunStatus = runStatus != nil || (container.contains(.runStatus) && (try? container.decodeNil(forKey: .runStatus)) == true)
        worktreePath = container.decodeLossyStringIfPresent(forKey: .worktreePath)
        thresholdTokens = container.decodeLossyIntIfPresent(forKey: .thresholdTokens)
        contextUsedTokens = container.decodeLossyIntIfPresent(forKey: .contextUsedTokens)
        contextWindowTokens = container.decodeLossyIntIfPresent(forKey: .contextWindowTokens)
        contextUsagePercent = container.decodeLossyIntIfPresent(forKey: .contextUsagePercent)
        contextThresholdPercent = container.decodeLossyIntIfPresent(forKey: .contextThresholdPercent)
        promptCache = try? container.decodeIfPresent(PromptCacheStatus.self, forKey: .promptCache)
        isCliSession = container.decodeLossyBoolIfPresent(forKey: .isCliSession)
        sourceTag = container.decodeLossyStringIfPresent(forKey: .sourceTag)
        rawSource = container.decodeLossyStringIfPresent(forKey: .rawSource)
        sessionSource = container.decodeLossyStringIfPresent(forKey: .sessionSource)
        sourceLabel = container.decodeLossyStringIfPresent(forKey: .sourceLabel)
        sourceKind = SessionSourceKind(serverValue: container.decodeLossyStringIfPresent(forKey: .sourceKind))
        parentSessionId = container.decodeLossyStringIfPresent(forKey: .parentSessionId)
        relationshipType = container.decodeLossyStringIfPresent(forKey: .relationshipType)
        readOnly = container.decodeLossyBoolIfPresent(forKey: .readOnly)
        ownerAttachment = try? container.decodeIfPresent(OwnerAttachment.self, forKey: .ownerAttachment)
        executionMode = ExecutionMode(serverValue: container.decodeLossyStringIfPresent(forKey: .executionMode))
        canBranch = container.decodeLossyBoolIfPresent(forKey: .canBranch)
        canPin = container.decodeLossyBoolIfPresent(forKey: .canPin)
        canArchive = container.decodeLossyBoolIfPresent(forKey: .canArchive)
        canDelete = container.decodeLossyBoolIfPresent(forKey: .canDelete)
        canDuplicate = container.decodeLossyBoolIfPresent(forKey: .canDuplicate)
        assistantName = container.decodeLossyStringIfPresent(forKey: .assistantName)
        confirmsDeepTruncate = container.decodeLossyBoolIfPresent(forKey: .confirmsDeepTruncate)
        clearGeneration = container.decodeLossyStringIfPresent(forKey: .clearGeneration)
        goal = try? container.decodeIfPresent(SessionGoal.self, forKey: .goal)
        decisionReview = DecisionReview.decode(DecisionReviewRef.self, from: try? container.decodeIfPresent(JSONValue.self, forKey: .decisionReview))
        messages = Self.decodeMessagesTolerantly(from: container)
        toolCalls = Self.decodeToolCallsTolerantly(from: container)
        messagesTruncated = container.decodeLossyBoolIfPresent(forKey: .underscoredMessagesTruncated)
            ?? container.decodeLossyBoolIfPresent(forKey: .transformedMessagesTruncated)
            ?? container.decodeLossyBoolIfPresent(forKey: .messagesTruncated)
        messagesOffset = container.decodeLossyIntIfPresent(forKey: .underscoredMessagesOffset)
            ?? container.decodeLossyIntIfPresent(forKey: .transformedMessagesOffset)
            ?? container.decodeLossyIntIfPresent(forKey: .messagesOffset)
        unreadFromMessageId = container.decodeLossyStringIfPresent(forKey: .unreadFromMessageId)
        branchedFrom = try? container.decodeIfPresent(SessionBranchLink.self, forKey: .branchedFrom)
        focusPath = container.decodeLossyStringIfPresent(forKey: .focusPath)
        transcriptSeq = try? container.decodeIfPresent(TranscriptSeq.self, forKey: .transcriptSeq)
        enabledToolsets = try? container.decodeIfPresent([String].self, forKey: .enabledToolsets)
        statesEnabledToolsets = container.contains(.enabledToolsets)
    }

    private static func decodeMessagesTolerantly(
        from container: KeyedDecodingContainer<CodingKeys>
    ) -> [ChatMessage]? {
        if let direct = try? container.decodeIfPresent([ChatMessage].self, forKey: .messages) {
            return direct
        }

        guard let values = try? container.decodeIfPresent([JSONValue].self, forKey: .messages) else {
            return nil
        }

        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase

        return values.compactMap { value in
            guard let data = try? JSONEncoder().encode(value) else { return nil }
            return try? decoder.decode(ChatMessage.self, from: data)
        }
    }

    private static func decodeToolCallsTolerantly(
        from container: KeyedDecodingContainer<CodingKeys>
    ) -> [PersistedToolCall]? {
        if let direct = try? container.decodeIfPresent([PersistedToolCall].self, forKey: .toolCalls) {
            return direct
        }

        guard let values = try? container.decodeIfPresent([JSONValue].self, forKey: .toolCalls) else {
            return nil
        }

        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase

        return values.compactMap { value in
            guard let data = try? JSONEncoder().encode(value) else { return nil }
            return try? decoder.decode(PersistedToolCall.self, from: data)
        }
    }
}

/// The server's statement that a session detail's `messages` hold nothing the journal of `streamId` delivers after `seq`,
/// so resuming that stream with `after_seq = seq` renders the replay as-is.
public struct TranscriptSeq: Decodable, Equatable, Sendable {
    let streamId: String
    let seq: Int
}

/// The chat a `/branch` copied (TAL-454), with the server-redacted title the link shows.
public struct SessionBranchLink: Decodable, Equatable, Sendable {
    public let sessionId: String
    public let title: String
}
