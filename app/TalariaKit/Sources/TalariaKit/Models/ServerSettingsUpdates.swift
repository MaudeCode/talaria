public import Foundation

/// TAL-2331, TAL-2341, TAL-2022: the Settings › Chats › Tool Calls switches, keyed by their server setting. The server applies each to
/// the transcripts it sends, so a client only offers them.
public enum ToolCallSetting: String, CaseIterable, Sendable {
    case formattedToolResults = "formatted_tool_results"
    case inlineToolMedia = "inline_tool_media"
    case toolRowOutcomes = "tool_row_outcomes"
    case mergeRepeatedToolCalls = "merge_repeated_tool_calls"
    case liveToolProgress = "live_tool_progress"
    case showToolLookups = "show_tool_lookups"
    case statusChipCurrentAction = "status_chip_current_action"
    case turnSummary = "turn_summary"
    /// TAL-2022: the server writes an AI summary under each approval's command.
    case explainApprovals = "explain_approvals"

    /// The key as `convertFromSnakeCase` decodes it: the case's own name.
    fileprivate var decodedKey: String { String(describing: self) }
}

public struct SettingsResponse: Decodable, Equatable, Sendable {
    public internal(set) var botName: String?
    public let webuiVersion: String?
    public let agentVersion: String?
    let theme: String?
    public internal(set) var checkForUpdates: Bool?
    public internal(set) var maxTokens: Int?
    let maxTokensEffective: Int?
    let authEnabled: Bool?
    let passwordAuthEnabled: Bool?
    /// The request profile's quota thresholds; nil from a server that predates TAL-411.
    public internal(set) var providerQuotaThresholds: ProviderQuotaThresholds?

    public internal(set) var agentApprovals: Bool?
    public internal(set) var compressionPrepareAhead: Bool?
    /// TAL-3129: the active profile's `x_search.provider` credential source; nil from an older server, older Agent, or non-owner session.
    public internal(set) var xSearchProvider: XSearchProvider?
    /// TAL-3130: when a new chat gets its generated title; nil from an older server.
    public internal(set) var autoTitleTiming: AutoTitleTiming?
    public internal(set) var autoTitleRefreshEvery: String?
    public internal(set) var autoApplyUpdates: Bool?
    public internal(set) var summarizeUpdatesAutomatically: Bool?
    public internal(set) var updateChannel: String?
    public internal(set) var agentUpdateChannel: String?
    public internal(set) var ignoreAgentUpdates: Bool?
    /// TAL-2270: continue chats a Web shutdown interrupted on the next start; nil from an older server.
    public internal(set) var continueInterruptedChats: Bool?
    /// TAL-2331, TAL-2341: the Tool Calls switches the server sent; a switch an older server predates is absent.
    public internal(set) var toolCallSettings: [ToolCallSetting: Bool] = [:]
    /// TAL-2341: Live Activities and push alerts name the run's current call; nil from an older server.
    public internal(set) var liveActivityCurrentTool: Bool?
    /// TAL-2336: Live Activities and push alerts name a call's target, app and outcome text; nil from an older server.
    public internal(set) var activityCallDetails: Bool?
    public let updateChannels: [String]?
    /// TAL-3126: the Hermes Agent update channels the server offers, in display order; nil from an older server.
    public let agentUpdateChannels: [String]?
    /// TAL-3126: whether this installation can change the Hermes Agent update channel; nil from an older server.
    public let agentChannelSelectable: Bool?
    public let hasMaxTokens: Bool
    /// TAL-2852: the Agent's Talk mode timing; nil from an older server, which Talk mode reads as the Agent defaults.
    public internal(set) var talk: TalkTiming?
    /// TAL-2915: Talk mode plays its thinking tone; the server ships it as `talk.thinking_sound`. Nil from an older server.
    public internal(set) var talkThinkingSound: Bool?
    /// TAL-3120: every outside chat source with its sidebar display mode, built-ins first; nil from an older server,
    /// whose sidebar the App's own switches still filter.
    public internal(set) var sidebarSources: [SidebarSourceSetting]?

    /// TAL-3120: `sidebar_source_display`, read from `sidebar_sources`: the decoder's snake-case conversion would rewrite
    /// the raw map's source-id keys (`claude_code`, `source:my_plugin`).
    public var sidebarSourceDisplay: [String: SidebarSourceDisplayMode]? {
        sidebarSources.map { Dictionary($0.map { ($0.id, $0.mode) }, uniquingKeysWith: { first, _ in first }) }
    }

    private enum CodingKeys: String, CodingKey {
        case agentApprovals, compressionPrepareAhead, xSearchProvider, autoTitleTiming, autoTitleRefreshEvery, autoApplyUpdates
        case summarizeUpdatesAutomatically, updateChannel, agentUpdateChannel, agentUpdateChannels, agentChannelSelectable, ignoreAgentUpdates, updateChannels, continueInterruptedChats
        case activityCallDetails, liveActivityCurrentTool
        case botName
        case webuiVersion
        case agentVersion
        case theme
        case checkForUpdates
        case maxTokens
        case maxTokensEffective
        case authEnabled
        case passwordAuthEnabled
        case providerQuotaThresholds
        case talk, talkThinkingSound
        case sidebarSources
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        agentApprovals = try? container.decodeIfPresent(Bool.self, forKey: .agentApprovals)
        compressionPrepareAhead = try? container.decodeIfPresent(Bool.self, forKey: .compressionPrepareAhead)
        xSearchProvider = try container.decodeIfPresent(XSearchProvider.self, forKey: .xSearchProvider)
        autoTitleTiming = try container.decodeIfPresent(AutoTitleTiming.self, forKey: .autoTitleTiming)
        autoTitleRefreshEvery = container.decodeLossyStringIfPresent(forKey: .autoTitleRefreshEvery)
        autoApplyUpdates = container.decodeLossyBoolIfPresent(forKey: .autoApplyUpdates)
        summarizeUpdatesAutomatically = container.decodeLossyBoolIfPresent(forKey: .summarizeUpdatesAutomatically)
        updateChannel = container.decodeLossyStringIfPresent(forKey: .updateChannel)
        agentUpdateChannel = container.decodeLossyStringIfPresent(forKey: .agentUpdateChannel)
        ignoreAgentUpdates = container.decodeLossyBoolIfPresent(forKey: .ignoreAgentUpdates)
        continueInterruptedChats = container.decodeLossyBoolIfPresent(forKey: .continueInterruptedChats)
        activityCallDetails = container.decodeLossyBoolIfPresent(forKey: .activityCallDetails)
        liveActivityCurrentTool = container.decodeLossyBoolIfPresent(forKey: .liveActivityCurrentTool)
        let switches = try decoder.container(keyedBy: SettingKey.self)
        for setting in ToolCallSetting.allCases {
            toolCallSettings[setting] = switches.decodeLossyBoolIfPresent(forKey: SettingKey(stringValue: setting.decodedKey))
        }
        updateChannels = try? container.decodeIfPresent([String].self, forKey: .updateChannels)
        agentUpdateChannels = try container.decodeIfPresent([String].self, forKey: .agentUpdateChannels)
        agentChannelSelectable = try container.decodeIfPresent(Bool.self, forKey: .agentChannelSelectable)
        hasMaxTokens = container.contains(.maxTokens)
        botName = container.decodeLossyStringIfPresent(forKey: .botName)
        webuiVersion = container.decodeLossyStringIfPresent(forKey: .webuiVersion)
        agentVersion = container.decodeLossyStringIfPresent(forKey: .agentVersion)
        theme = container.decodeLossyStringIfPresent(forKey: .theme)
        checkForUpdates = container.decodeLossyBoolIfPresent(forKey: .checkForUpdates)
        maxTokens = container.decodeLossyIntIfPresent(forKey: .maxTokens)
        maxTokensEffective = container.decodeLossyIntIfPresent(forKey: .maxTokensEffective)
        authEnabled = container.decodeLossyBoolIfPresent(forKey: .authEnabled)
        passwordAuthEnabled = container.decodeLossyBoolIfPresent(forKey: .passwordAuthEnabled)
        providerQuotaThresholds = try? container.decodeIfPresent(ProviderQuotaThresholds.self, forKey: .providerQuotaThresholds)
        talk = try? container.decodeIfPresent(TalkTiming.self, forKey: .talk)
        talkThinkingSound = container.decodeLossyBoolIfPresent(forKey: .talkThinkingSound)
        sidebarSources = container.decodeLossyArrayIfPresent(SidebarSourceSetting.self, forKey: .sidebarSources)
    }
}

/// TAL-3120: how the sidebar shows one outside source's chats. A mode a newer server adds reads as `other`, which no
/// picker offers.
public enum SidebarSourceDisplayMode: String, Codable, Hashable, Sendable, DecodingFallback {
    case hidden, grouped, inline, other
    public static var fallback: Self { .other }
}

/// TAL-3120: one `sidebar_sources` row: a built-in or discovered outside source and its display mode.
public struct SidebarSourceSetting: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let builtin: Bool
    public internal(set) var mode: SidebarSourceDisplayMode
    public let sessionCount: Int
    public let legacySetting: String?

    public init(id: String, label: String, builtin: Bool, mode: SidebarSourceDisplayMode, sessionCount: Int = 0, legacySetting: String? = nil) {
        self.id = id
        self.label = label
        self.builtin = builtin
        self.mode = mode
        self.sessionCount = sessionCount
        self.legacySetting = legacySetting
    }
}

/// TAL-3130: `SettingsSchema.auto_title_timing`. A value a newer server adds reads as `other`, which no picker offers.
public enum AutoTitleTiming: String, Encodable, Hashable, Sendable, DecodingFallback {
    case off, onSend = "on_send", afterReply = "after_reply", both, other
    public static var fallback: Self { .other }
}

/// TAL-3129: `SettingsSchema.x_search_provider`. A value a newer server adds reads as `other`, which no picker offers.
public enum XSearchProvider: String, Encodable, Hashable, Sendable, DecodingFallback {
    case auto
    case xai
    case xaiOAuth = "xai-oauth"
    case other
    public static var fallback: Self { .other }
}

private struct SettingKey: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { nil }
}

public struct DefaultModelResponse: Decodable, Equatable, Sendable {
    public let ok: Bool?
    let model: String?
}

/// `GET /api/updates/check`. Every field is optional: older servers, the
/// `{ "disabled": true }` opt-out payload, and failed/`stale_check` responses
/// all omit different keys, and we never crash on a shape we don't expect.
public struct UpdatesCheckResponse: Decodable, Equatable, Sendable {
    public let webui: UpdateTargetInfo?
    public let agent: UpdateTargetInfo?
    /// Seconds since 1970 when the server last checked; the System Versions header shows how long ago (TAL-2847).
    public let checkedAt: Double?
    let disabled: Bool?
}

public struct UpdateTargetInfo: Decodable, Equatable, Sendable {
    public enum Availability: String, Sendable {
        case available
        case onServer = "on_server"
        case upToDate = "up_to_date"
        case checkFailed = "check_failed"
        case off
        case unknown
    }

    let name: String?
    public let behind: Int?
    let currentSha: String?
    let latestSha: String?
    let branch: String?
    let repoUrl: String?
    let compareUrl: String?
    public let currentVersion: String?
    /// TAL-559: the server-decided status and apply availability.
    public let state: String?
    public let canApply: Bool?
    private let availability: String?
    /// The version the update leads to, when the server shows one.
    public let targetVersion: String?
    let latestReleaseTag: String?
    let latestReleaseTagDistinct: Bool?
    /// TAL-759: the server offers "Summarize with AI" for this target; nil from older servers.
    let summaryAvailable: Bool?
    /// TAL-2836: whether this Web update keeps the installed Agent supported, its label, and the newest Web
    /// version that does when the newest does not; nil from older servers and for the Agent target.
    public let agentSupport: String?
    public let agentSupportLabel: String?
    public let agentCompatibleRef: String?

    public var offersSummary: Bool { summaryAvailable == true }
    public var distinctLatestReleaseTag: String? { latestReleaseTagDistinct == true ? latestReleaseTag : nil }

    public var updateAvailability: Availability {
        if let availability { return Availability(rawValue: availability) ?? .unknown }
        // Older servers send only state and can_apply. Remove this fallback once availability ships.
        if canApply == true { return .available }
        return switch state {
        case "release_ready", "commits_behind", "finish", "manual", "local_changes": .onServer
        case "up_to_date": .upToDate
        case "check_failed": .checkFailed
        case "off": .off
        default: .unknown
        }
    }
}

/// The two update targets a Web server reports and summarizes.
public enum UpdateTarget: String, Encodable, Sendable {
    case webui
    case agent
}

/// `POST /api/updates/summary` (TAL-759): the server's summary of one target's pending update,
/// already split into display-ready headed bullet lists. Missing sections decode as empty.
public struct UpdatesSummaryResponse: Decodable, Equatable, Sendable {
    public struct Section: Decodable, Equatable, Hashable, Sendable {
        public let title: String
        public let items: [String]
    }

    @Default<DefaultEmpty<[Section]>> public private(set) var summarySections: [Section]
    /// The range this summary covers: installed version, and the target when the update names one.
    public let currentVersion: String?
    public let targetVersion: String?
    let target: String?
    let generatedBy: String?
    /// `release_notes`, `commits`, or `none`.
    let source: String?
}

extension UpdatesCheckResponse {
    /// What the Settings screen should show for the webui repo. `.unavailable`
    /// means "show the version only, no indicator" — the server turned the check
    /// off, errored, returned a stale result, or omitted the webui block.
    public enum WebUIUpdateState: Equatable, Sendable {
        case upToDate
        case updateAvailable(behind: Int)
        case unavailable
    }

    /// The fully-distinguished result of a *manual* (forced) update check (#308).
    /// Unlike `webuiUpdateState`, this keeps `disabled` and `error` apart so the
    /// "Check for updates" popup can word each case for the user — the passive
    /// inline note treats both as "no indicator" and collapses them together.
    public enum ForcedCheckOutcome: Equatable, Sendable {
        case updateAvailable(behind: Int)
        case upToDate
        /// The server reports a newer state it cannot apply itself (a manual install or local changes).
        case manual
        /// Update checks are turned off on this server (`{ "disabled": true }`).
        case disabled
        /// The check failed, or its result is unknown.
        case error
    }

    public var forcedCheckOutcome: ForcedCheckOutcome {
        if disabled == true {
            return .disabled
        }

        guard let webui else { return .error }
        switch webui.updateAvailability {
        case .available: return .updateAvailable(behind: webui.behind ?? 0)
        case .upToDate: return .upToDate
        case .off: return .disabled
        case .onServer: return .manual
        case .checkFailed, .unknown: return .error
        }
    }

    /// The passive inline indicator's coarser view of the same check. Derived from
    /// `forcedCheckOutcome` so the two never drift: both "off" and "errored"
    /// collapse to `.unavailable` (show the version only, with no indicator).
    public var webuiUpdateState: WebUIUpdateState {
        switch forcedCheckOutcome {
        case let .updateAvailable(behind):
            return .updateAvailable(behind: behind)
        case .upToDate:
            return .upToDate
        case .manual, .disabled, .error:
            return .unavailable
        }
    }
}

/// `POST /api/updates/apply`. Tolerant: every field is optional because the
/// server returns a different mix of keys per outcome (success, restart-blocked,
/// recovery handoff, or a failure such as a merge conflict) and may add more over
/// time. Only the keys `outcome` and `displayMessage` read are decoded.
public struct UpdatesApplyResponse: Decodable, Equatable, Sendable {
    public struct InterruptConfirmation: Decodable, Equatable, Sendable {
        let token: String
        public let runs: Int
        let expiresAt: String
    }

    public enum AgentConfirmation: Equatable, Sendable {
        case revision(String)
        case refresh(token: String, services: [String], revision: String?)
        /// TAL-2836: the Web version that needs a newer Agent than the server runs; resent as `confirmed_web_version`.
        case webVersion(String)

        public var target: UpdateTarget {
            if case .webVersion = self { return .webui }
            return .agent
        }
    }

    private struct WebVersionConfirmation: Decodable {
        let version: String
    }

    private struct RefreshConfirmation: Decodable {
        let token: String
        let services: [String]
    }

    let ok: Bool?
    let status: String?
    let message: String?
    let restartBlocked: Bool?
    let recoveryPending: Bool?
    public let notificationId: String?
    public let interruptConfirmation: InterruptConfirmation?
    public let agentConfirmation: AgentConfirmation?

    private enum CodingKeys: String, CodingKey {
        case ok, status, message, restartBlocked, recoveryPending, notificationId, interruptConfirmation
        case confirmationRequired, candidateRevision, refreshConfirmation, agentSupportConfirmation
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        ok = try values.decodeIfPresent(Bool.self, forKey: .ok)
        status = try values.decodeIfPresent(String.self, forKey: .status)
        message = try values.decodeIfPresent(String.self, forKey: .message)
        restartBlocked = try values.decodeIfPresent(Bool.self, forKey: .restartBlocked)
        recoveryPending = try values.decodeIfPresent(Bool.self, forKey: .recoveryPending)
        notificationId = try values.decodeIfPresent(String.self, forKey: .notificationId)
        let offer = try? values.decode(InterruptConfirmation.self, forKey: .interruptConfirmation)
        interruptConfirmation = offer.flatMap {
            $0.runs > 0 && $0.token.range(of: "^[a-f0-9]{32}$", options: .regularExpression) != nil ? $0 : nil
        }
        let revision = try values.decodeIfPresent(String.self, forKey: .candidateRevision)
        if let web = try? values.decode(WebVersionConfirmation.self, forKey: .agentSupportConfirmation) {
            agentConfirmation = .webVersion(web.version)
        } else if let refresh = try? values.decode(RefreshConfirmation.self, forKey: .refreshConfirmation) {
            agentConfirmation = .refresh(token: refresh.token, services: refresh.services, revision: revision)
        } else if try values.decodeIfPresent(Bool.self, forKey: .confirmationRequired) == true, let revision {
            agentConfirmation = .revision(revision)
        } else {
            agentConfirmation = nil
        }
    }
}

public struct UpdateNotificationsResponse: Decodable, Equatable, Sendable {
    let scopeId: String
    public let notifications: [UpdateNotificationRecord]
    let tabUpdate: UpdateNotificationRecord?
    public let unreadCount: Int
    public let clearableCount: Int
    public let canClear: Bool
}

public struct UpdateNotificationDismissResponse: Decodable, Equatable, Sendable {
    let ok: Bool
}

public struct UpdateNotificationRecord: Decodable, Equatable, Identifiable, Sendable {
    public struct Step: Decodable, Equatable, Identifiable, Sendable {
        /// TAL-2841: how far the active step has come; `unit` is `bytes` or `objects`.
        public struct Progress: Decodable, Equatable, Sendable {
            public let done: Int
            public let total: Int
            public let unit: String
        }

        public let id: String
        public let label: String
        public let state: String
        /// TAL-2841: the step's timings, its current one-line status and measured progress. Absent from older servers.
        public let startedAt: String?
        public let finishedAt: String?
        /// TAL-3013: the server's milliseconds from `startedAt` to `finishedAt`; nil until the step finished.
        let durationMs: Int?
        public let detail: String?
        public let progress: Progress?

        /// How long the finished step took, in seconds; nil until it finished.
        public var durationSeconds: TimeInterval? { updateDuration(durationMs, from: startedAt, to: finishedAt) }
    }

    /// TAL-2841: running work a waiting restart waits for.
    public struct RestartWait: Decodable, Equatable, Sendable {
        public let kind: String
        public let label: String
    }

    /// TAL-2840: one service automatic Agent recovery could not finish.
    public struct FailureReason: Decodable, Equatable, Sendable {
        public let subject: String
        public let reason: String
    }

    public enum DialogClose: String, Sendable {
        case none, close, auto
        case restartLater = "restart_later"
    }

    public let id: String
    let kind: String
    public var isCronCompletion: Bool { kind == "cron_completion" }
    public let target: String?
    public let phase: String
    public let severity: String
    let persistent: Bool
    let requiresAcknowledgement: Bool
    public let actions: [UpdateNotificationAction]
    public let destination: UpdateNotificationDestination?
    public let title: String
    public let message: String
    let createdAt: String
    public let updatedAt: String
    let readAt: String?
    let acknowledgedAt: String?
    let acknowledgedActionId: String?
    let verifiedRevision: String?
    let verifiedVersion: String?
    public let detail: String?
    public let unread: Bool
    public let active: Bool
    public let requiresInteraction: Bool
    public let canDismiss: Bool
    public let steps: [Step]?
    public let outputTail: [String]?
    public let restartWaitingFor: [RestartWait]?
    private let waitingForRestart: Bool?
    public let fromVersion: String?
    public let toVersion: String?
    public let startedAt: String?
    /// TAL-2842: when the update reached its outcome; nil while it can still move on, such as while a restart waits.
    public let finishedAt: String?
    /// TAL-3013: the server's milliseconds from `startedAt` to `finishedAt`; nil while the update can still move on.
    let durationMs: Int?
    public let failureSummary: String?
    public let failureReasons: [FailureReason]?
    public let presentsDialog: Bool?
    private let dialogClose: String?

    /// How long the finished update took, in seconds; nil while it can still move on.
    public var durationSeconds: TimeInterval? { updateDuration(durationMs, from: startedAt, to: finishedAt) }

    public var isWaitingForRestart: Bool {
        // Older servers send only the phase and blockers. Remove this fallback once the flag ships.
        waitingForRestart ?? (phase == "waiting_for_idle" || restartWaitingFor?.isEmpty == false)
    }

    public var closeBehavior: DialogClose {
        if let dialogClose, let behavior = DialogClose(rawValue: dialogClose) { return behavior }
        // Retained servers can send the record without its dialog fields.
        if active { return .none }
        if phase == "succeeded" { return .auto }
        if phase == "waiting_for_idle" { return .restartLater }
        return .close
    }
}

public struct UpdateNotificationAction: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let style: String
    let acknowledges: Bool
}

public struct UpdateNotificationDestination: Decodable, Equatable, Sendable {
    public struct TaskHistory: Hashable, Sendable {
        public let jobID: String
        public let profile: String
        public let executionID: String
    }

    public let key: String
    public let label: String
    private let jobId: String?
    private let profile: String?
    private let executionId: String?

    public var taskHistory: TaskHistory? {
        guard key == "tasks.history", let jobId, !jobId.isEmpty, let profile, !profile.isEmpty,
              let executionId, !executionId.isEmpty else { return nil }
        return TaskHistory(jobID: jobId, profile: profile, executionID: executionId)
    }
}

/// The server's `duration_ms` in seconds. Older servers send only the two timestamps; TAL-3052 deletes that fallback once
/// every supported server sends the field.
private func updateDuration(_ milliseconds: Int?, from start: String?, to end: String?) -> TimeInterval? {
    if let milliseconds { return TimeInterval(milliseconds) / 1000 }
    guard let start = start.flatMap(UpdateNotificationTimestamp.date(from:)),
          let end = end.flatMap(UpdateNotificationTimestamp.date(from:)) else { return nil }
    return end.timeIntervalSince(start)
}

public enum UpdateNotificationTimestamp {
    /// `ISO8601DateFormatter` is not `Sendable`, so each parse builds its own rather than sharing a static one.
    public static func date(from value: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: value) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: value)
    }
}

extension UpdatesApplyResponse {
    /// How the Settings screen should react to an apply attempt.
    public enum Outcome: Equatable, Sendable {
        /// The server is updating or recovering; follow its notification until it finishes.
        case applying
        case needsAgentConfirmation
        /// Active chat/agent work blocked the restart. Not a failure — surface
        /// the server's message and let the user retry once work finishes.
        case restartBlocked
        /// The update could not be applied (merge conflict, diverged history,
        /// unreachable remote, or a generic `ok: false`).
        case failed
    }

    public var outcome: Outcome {
        if recoveryPending == true || status == "already_in_progress" { return .applying }
        if agentConfirmation != nil { return .needsAgentConfirmation }

        // A restart-blocked response always carries `ok: false`, so check the
        // blocked flag first to avoid mislabelling it as a hard failure.
        if restartBlocked == true {
            return .restartBlocked
        }

        if ok == true {
            return .applying
        }

        return .failed
    }

    /// The server's human-readable message, or `fallback` when it omitted one.
    public func displayMessage(default fallback: String) -> String {
        guard let trimmed = message?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty
        else {
            return fallback
        }

        return trimmed
    }
}
