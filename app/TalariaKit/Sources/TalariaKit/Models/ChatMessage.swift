import Foundation

/// Extends marker/background presentation with server-issued provenance. Kinds remain open for future producers.
public struct TalariaActivity: Codable, Equatable, Sendable {
    public struct Target: Codable, Equatable, Sendable {
        public let kind: String
        public let id: String
        public let path: String
    }
    public struct Sender: Codable, Equatable, Sendable {
        public let sessionId: String
        public let name: String
    }
    public let version: Int
    public let origin: String
    public let id: String
    public let kind: String
    public let summary: String
    public let details: String?
    public let sender: Sender?
    public let target: Target?

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        version = try container.decode(Int.self, forKey: .version)
        origin = try container.decode(String.self, forKey: .origin)
        id = try container.decode(String.self, forKey: .id)
        kind = try container.decode(String.self, forKey: .kind)
        summary = try container.decode(String.self, forKey: .summary)
        guard version == 1, ["talaria", "peer_agent"].contains(origin), !id.isEmpty, !kind.isEmpty, !summary.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .version, in: container, debugDescription: "Unsupported activity envelope")
        }
        details = try? container.decodeIfPresent(String.self, forKey: .details)
        sender = try? container.decodeIfPresent(Sender.self, forKey: .sender)
        target = try? container.decodeIfPresent(Target.self, forKey: .target)
    }
    enum CodingKeys: String, CodingKey { case version, origin, id, kind, summary, details, sender, target }
}

public enum ReasoningTitleMetadata {
    public static func normalize(_ values: [String]) -> [String] {
        var result: [String] = []
        var seen = Set<String>()
        for value in values {
            let title = value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty, seen.insert(title.lowercased()).inserted else { continue }
            result.append(title)
            if result.count == 8 { break }
        }
        return result
    }
}

/// The owner-facing row, its confirmed state and the server's preview for each permitted write.
public struct MessageReactionView: Codable, Equatable, Sendable {
    public struct Item: Codable, Equatable, Identifiable, Sendable {
        public var id: String { emoji }
        public let emoji: String
        public let count: Int
        public let mine: Bool
    }

    public struct State: Codable, Equatable, Sendable {
        public let items: [Item]
        public let selected: String?
    }

    public struct Action: Codable, Equatable, Identifiable, Sendable {
        public var id: String? { emoji }
        public let emoji: String?
        public let result: State
    }

    public let rowId: Int
    public let state: State
    public let actions: [Action]
}

public struct ChatMessage: Decodable, Equatable, Identifiable, Sendable {
    public var id: String {
        messageId ?? "\(role ?? "unknown")-\(timestamp ?? 0)-\(content ?? "")"
    }

    public internal(set) var role: String?
    public internal(set) var content: String?
    public internal(set) var timestamp: Double?
    public internal(set) var messageId: String?
    /// The server row's own `id`, which names a row without `message_id` in its transcript row key (TAL-1484).
    public internal(set) var serverRowID: String? = nil
    public internal(set) var name: String?
    public internal(set) var toolCallId: String?
    public internal(set) var toolUseId: String?
    public internal(set) var toolCalls: [JSONValue]?
    public internal(set) var contentParts: [JSONValue]?
    public internal(set) var reasoning: String?
    public internal(set) var reasoningTitles: [String]?
    public internal(set) var activityScene: AssistantActivityScene?
    public internal(set) var attachments: [MessageAttachment]?
    public internal(set) var turnDuration: Double?
    public internal(set) var turnTps: Double?
    /// TAL-1076: the settled turn's own token, cache and cost figures, on its last assistant row; nil when the server sent none.
    public internal(set) var turnUsage: TurnUsage?
    /// TAL-2339: what the settled turn changed, which its reply's header words; nil without one.
    public internal(set) var turnSummary: [TurnSummaryPart]?
    /// The server turn this row belongs to; turns are grouped by equality of this id.
    public internal(set) var turnId: String?
    /// The settled voice turn's server-projected reply, carried on its last assistant row.
    let spokenReply: String?
    /// A consumed steer the server persisted in its turn: shown inside the turn's scene, never as its own row.
    public internal(set) var steer: [String: JSONValue]?
    /// The server's collapsed excerpt of a body too long to lay out whole (TAL-456); `content` stays whole for actions.
    public internal(set) var displayExcerpt: String?
    public internal(set) var copyButton: Bool?
    public internal(set) var reactionView: MessageReactionView?
    /// The URL the server chose for this row's link preview (TAL-2504); nil when it has none.
    public internal(set) var linkPreviewURL: URL?
    /// The server folds this long user message behind "Show more" (TAL-452); `content` stays whole for actions.
    public internal(set) var collapsible: Bool
    /// The server's display text with media references rewritten, and their media (TAL-186); `content` stays for actions.
    public internal(set) var displayBody: TranscriptDisplayBody?
    /// The server marked this row an automatic background wakeup (TAL-371): render its completion lines, not the user's bubble.
    public internal(set) var backgroundUpdate: BackgroundUpdate?
    public internal(set) var talariaActivity: TalariaActivity?
    /// TAL-1003: a webhook or cron delivery the Agent mirrored into a messaging chat (TAL-816): a notice, never the user's bubble.
    public internal(set) var delivery: MessageDelivery?
    /// The server marked this row part of a background reply that is only a silence marker (TAL-460): it is not shown.
    public internal(set) var backgroundSilent: Bool
    /// The server marked this row a compaction marker (TAL-305), refused ask (TAL-2058) or failed-turn notice (TAL-984):
    /// render its card, never a message bubble, and offer no message actions.
    public internal(set) var markerKind: ChatMarkerMessageKind?
    /// The server's card body for a marker whose text is not the body as written (a preserved task list).
    public internal(set) var markerBody: String?
    /// How the server says to show this row (TAL-600); nil from an older server or for a row this device made.
    public internal(set) var display: Display?

    /// Device-owned preparation only; never decoded from server content.
    public internal(set) var localVoicePhase: LocalVoicePhase? = nil
    public enum LocalVoicePhase: Equatable, Sendable {
        case preparing, sending, failed(String), uncertain(String)
    }

    /// TAL-600: `row` on its own, `inScene` only inside its turn's activity scene, `hidden` not at all.
    public enum Display: String, Equatable, Sendable {
        case row, hidden
        case inScene = "in_scene"
    }

    public init(
        role: String?,
        content: String?,
        timestamp: Double?,
        messageId: String?,
        name: String? = nil,
        toolCallId: String? = nil,
        toolUseId: String? = nil,
        toolCalls: [JSONValue]? = nil,
        contentParts: [JSONValue]? = nil,
        reasoning: String? = nil,
        reasoningTitles: [String]? = nil,
        activityScene: AssistantActivityScene? = nil,
        attachments: [MessageAttachment]? = nil,
        turnDuration: Double? = nil,
        turnTps: Double? = nil,
        turnUsage: TurnUsage? = nil,
        turnSummary: [TurnSummaryPart]? = nil,
        turnId: String? = nil,
        steer: [String: JSONValue]? = nil,
        displayExcerpt: String? = nil,
        copyButton: Bool? = nil,
        linkPreviewURL: URL? = nil,
        collapsible: Bool = false,
        displayBody: TranscriptDisplayBody? = nil,
        backgroundUpdate: BackgroundUpdate? = nil,
        backgroundSilent: Bool = false,
        markerKind: ChatMarkerMessageKind? = nil,
        markerBody: String? = nil,
        display: Display? = nil,
        talariaActivity: TalariaActivity? = nil,
        delivery: MessageDelivery? = nil
    ) {
        self.role = role
        self.content = content
        self.timestamp = timestamp
        self.messageId = messageId
        self.name = name
        self.toolCallId = toolCallId
        self.toolUseId = toolUseId
        self.toolCalls = toolCalls
        self.contentParts = contentParts
        self.reasoning = reasoning
        self.reasoningTitles = reasoningTitles
        self.activityScene = activityScene
        self.attachments = attachments
        self.turnDuration = turnDuration
        self.turnTps = turnTps
        self.turnUsage = turnUsage
        self.turnSummary = turnSummary
        self.turnId = turnId
        spokenReply = nil
        self.steer = steer
        self.displayExcerpt = displayExcerpt
        self.copyButton = copyButton
        self.linkPreviewURL = linkPreviewURL
        self.collapsible = collapsible
        self.displayBody = displayBody
        self.backgroundUpdate = backgroundUpdate
        self.backgroundSilent = backgroundSilent
        self.markerKind = markerKind
        self.markerBody = markerBody
        self.display = display
        self.talariaActivity = talariaActivity
        self.delivery = delivery
    }

    enum CodingKeys: String, CodingKey {
        case role
        case content
        case timestamp
        case messageId
        case serverRowID = "id"
        case name
        case toolCallId
        case toolUseId
        case toolCalls
        case reasoning
        case reasoningTitles
        case activityScene = "_anchorActivityScene"
        case attachments
        case turnDuration = "_turnDuration"
        case turnTps = "_turnTps"
        case turnUsage = "_turnUsage"
        case turnId = "_turnId"
        case spokenReply = "_spokenReply"
        case steer = "_steer"
        case underscoredTimestamp = "_ts"
        case displayTruncated = "_displayTruncated"
        case displayExcerpt = "_displayExcerpt"
        case copyButton = "_copyButton"
        case reactionView
        case linkPreviewURL = "_linkPreviewUrl"
        case collapsible = "_collapsible"
        case displayContent = "_displayContent"
        case media = "_media"
        case diagramPreviews = "_diagramPreviews"
        case backgroundUpdate = "_backgroundUpdate"
        case talariaActivity = "_talariaActivity"
        case delivery = "_delivery"
        case backgroundSilent = "_backgroundSilent"
        case markerKind = "_markerKind"
        case markerBody = "_markerBody"
        case markerSkills = "_markerSkills"
        case refusedNotice = "_refusedNotice"
        case noticeKind = "_noticeKind"
        case display = "_display"
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        role = container.decodeLossyStringIfPresent(forKey: .role)
        let decodedContent = Self.decodeContentTolerantly(from: container)
        content = decodedContent.text
        timestamp = container.decodeLossyDoubleIfPresent(forKey: .underscoredTimestamp)
            ?? container.decodeLossyDoubleIfPresent(forKey: .timestamp)
        messageId = container.decodeLossyStringIfPresent(forKey: .messageId)
        serverRowID = container.decodeLossyStringIfPresent(forKey: .serverRowID)
        name = container.decodeLossyStringIfPresent(forKey: .name)
        toolCallId = container.decodeLossyStringIfPresent(forKey: .toolCallId)
        toolUseId = container.decodeLossyStringIfPresent(forKey: .toolUseId)
        toolCalls = try? container.decodeIfPresent([JSONValue].self, forKey: .toolCalls)
        contentParts = decodedContent.parts
        reasoning = container.decodeLossyStringIfPresent(forKey: .reasoning)
        reasoningTitles = (try? container.decodeIfPresent([String].self, forKey: .reasoningTitles))
            .map(ReasoningTitleMetadata.normalize)
        activityScene = try? container.decodeIfPresent(AssistantActivityScene.self, forKey: .activityScene)
        let decodedAttachments = Self.decodeAttachmentsTolerantly(from: container)
        attachments = decodedAttachments?.isEmpty == false ? decodedAttachments : nil
        turnDuration = container.decodeLossyDoubleIfPresent(forKey: .turnDuration)
            ?? activityScene?.turnDuration
        turnTps = container.decodeLossyDoubleIfPresent(forKey: .turnTps)
        turnUsage = try? container.decodeIfPresent(TurnUsage.self, forKey: .turnUsage)
        turnSummary = activityScene?.turnSummary
        turnId = container.decodeLossyStringIfPresent(forKey: .turnId)
        spokenReply = turnId == nil ? nil : try? container.decodeIfPresent(String.self, forKey: .spokenReply)
        steer = try? container.decodeIfPresent([String: JSONValue].self, forKey: .steer)
        copyButton = try? container.decodeIfPresent(Bool.self, forKey: .copyButton)
        reactionView = try? container.decodeIfPresent(MessageReactionView.self, forKey: .reactionView)
        displayExcerpt = (try? container.decodeIfPresent(Bool.self, forKey: .displayTruncated)) == true
            ? container.decodeLossyStringIfPresent(forKey: .displayExcerpt)
            : nil
        linkPreviewURL = container.decodeLossyStringIfPresent(forKey: .linkPreviewURL).flatMap(URL.init(string:))
        collapsible = (try? container.decodeIfPresent(Bool.self, forKey: .collapsible)) == true
        displayBody = TranscriptDisplayBody.decoded(
            text: container.decodeLossyStringIfPresent(forKey: .displayContent),
            media: try? container.decodeIfPresent([JSONValue].self, forKey: .media),
            diagrams: try? container.decodeIfPresent([JSONValue].self, forKey: .diagramPreviews)
        )
        backgroundUpdate = try? container.decodeIfPresent(BackgroundUpdate.self, forKey: .backgroundUpdate)
        talariaActivity = try? container.decodeIfPresent(TalariaActivity.self, forKey: .talariaActivity)
        delivery = try? container.decodeIfPresent(MessageDelivery.self, forKey: .delivery)
        backgroundSilent = (try? container.decodeIfPresent(Bool.self, forKey: .backgroundSilent)) == true
        markerKind = ChatMarkerMessageKind(
            wireValue: container.decodeLossyStringIfPresent(forKey: .markerKind),
            refusedNotice: container.decodeLossyStringIfPresent(forKey: .refusedNotice),
            scheduledTaskSkills: try? container.decodeIfPresent([String].self, forKey: .markerSkills)
        ) ?? ChatMarkerMessageKind(noticeWireValue: container.decodeLossyStringIfPresent(forKey: .noticeKind))
        markerBody = markerKind == nil ? nil : container.decodeLossyStringIfPresent(forKey: .markerBody)
        display = container.decodeLossyStringIfPresent(forKey: .display).flatMap(Display.init(rawValue:))
    }

    private static func decodeContentTolerantly(
        from container: KeyedDecodingContainer<CodingKeys>
    ) -> (text: String?, parts: [JSONValue]?) {
        if let content = container.decodeLossyStringIfPresent(forKey: .content) {
            return (content, nil)
        }

        guard let value = try? container.decodeIfPresent(JSONValue.self, forKey: .content) else {
            return (nil, nil)
        }

        if case .array(let parts) = value {
            return (textContent(from: parts), parts)
        }

        return (value.compactJSONString, nil)
    }

    private static func textContent(from parts: [JSONValue]) -> String? {
        let text = parts.compactMap { part -> String? in
            if case .string(let value) = part {
                return value
            }

            guard case .object(let object) = part,
                  let type = object["type"]?.stringValue,
                  ["text", "input_text", "output_text"].contains(type)
            else {
                return nil
            }

            return object["text"]?.stringValue
                ?? object["content"]?.stringValue
                ?? object["input_text"]?.stringValue
                ?? object["output_text"]?.stringValue
        }
        .joined()
        .trimmingCharacters(in: .whitespacesAndNewlines)

        return text.isEmpty ? nil : text
    }

    private static func decodeAttachmentsTolerantly(
        from container: KeyedDecodingContainer<CodingKeys>
    ) -> [MessageAttachment]? {
        // Fast path: direct array decode when every attachment is well-shaped.
        if let direct = try? container.decodeIfPresent([MessageAttachment].self, forKey: .attachments) {
            return direct
        }

        // Fallback: decode as raw JSON values so one malformed attachment
        // does not throw away the entire message array.
        guard let jsonValues = try? container.decodeIfPresent([JSONValue].self, forKey: .attachments) else {
            return nil
        }

        let itemDecoder = JSONDecoder()
        itemDecoder.keyDecodingStrategy = .convertFromSnakeCase

        return jsonValues.compactMap { value in
            guard let data = try? JSONEncoder().encode(value) else { return nil }
            return try? itemDecoder.decode(MessageAttachment.self, from: data)
        }
    }
}

public enum SteeringHintState: String, Sendable {
    case sending = "_talaria_steer_sending"
    case waiting = "_talaria_steer_waiting"
    case consumed = "_talaria_steer_consumed"
}

extension ChatMessage {
    public var steeringHintState: SteeringHintState? {
        name.flatMap(SteeringHintState.init(rawValue:))
    }

    /// A steer row the App draws itself (its `_talaria_steer_*` state never comes from the server), whatever the id.
    public var isLocalSteeringHint: Bool {
        steeringHintState != nil && messageId != nil
    }

    /// The explicit persisted receipt's id, also used to reconcile a cold transcript with replay.
    public var persistedSteerID: String? {
        guard case .string(let id)? = steer?["steer_id"], !id.isEmpty else { return nil }
        return id
    }

    public func applyingTurnMetrics(duration: Double? = nil, tokensPerSecond: Double? = nil) -> ChatMessage {
        var message = self
        message.turnDuration = duration ?? turnDuration
        message.turnTps = tokensPerSecond ?? turnTps
        return message
    }

    /// The turn figures only `other`, an earlier copy of this same row, carries: a reload keeps them instead of dropping them.
    mutating func fillTurnMetrics(from other: ChatMessage) {
        turnDuration = turnDuration ?? other.turnDuration
        turnTps = turnTps ?? other.turnTps
        turnUsage = turnUsage ?? other.turnUsage
    }
}

/// TAL-1076: one turn's own usage (`_turnUsage`), as the server recorded it. The four counts are required, so a record
/// missing one is dropped whole; a cost or cache-hit figure the server could not give stays nil and is not shown.
public struct TurnUsage: Codable, Equatable, Sendable {
    public let inputTokens: Int
    public let outputTokens: Int
    public let cacheReadTokens: Int
    public let cacheWriteTokens: Int
    public let estimatedCost: Double?
    public let cacheHitPercent: Int?

    public init(
        inputTokens: Int,
        outputTokens: Int,
        cacheReadTokens: Int,
        cacheWriteTokens: Int,
        estimatedCost: Double?,
        cacheHitPercent: Int?
    ) {
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cacheReadTokens = cacheReadTokens
        self.cacheWriteTokens = cacheWriteTokens
        self.estimatedCost = estimatedCost
        self.cacheHitPercent = cacheHitPercent
    }

    enum CodingKeys: String, CodingKey {
        case inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, estimatedCost, cacheHitPercent
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        func count(_ key: CodingKeys) throws -> Int {
            guard let value = container.decodeLossyIntIfPresent(forKey: key), value >= 0 else {
                throw DecodingError.dataCorruptedError(forKey: key, in: container, debugDescription: "Missing or negative token count")
            }
            return value
        }
        inputTokens = try count(.inputTokens)
        outputTokens = try count(.outputTokens)
        cacheReadTokens = try count(.cacheReadTokens)
        cacheWriteTokens = try count(.cacheWriteTokens)
        estimatedCost = container.decodeLossyDoubleIfPresent(forKey: .estimatedCost).flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
        cacheHitPercent = container.decodeLossyIntIfPresent(forKey: .cacheHitPercent).flatMap { (0...100).contains($0) ? $0 : nil }
    }
}

/// TAL-1003: the server's `_delivery` stamp on a row the Agent's gateway mirrored from a webhook or cron job (TAL-816).
public struct MessageDelivery: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case webhook, cron
    }

    public let kind: Kind
    /// The webhook route or scheduled job's name.
    public let name: String
    /// The delivered text, as Markdown, without the label line.
    public let body: String

    public init(kind: Kind, name: String, body: String) {
        self.kind = kind
        self.name = name
        self.body = body
    }
}

/// An automatic background wakeup the server classified (TAL-371), as one completion line per finished item (TAL-460).
public struct BackgroundUpdate: Codable, Equatable, Sendable {
    public let lines: [BackgroundLine]
    public let reviewState: BackgroundReviewState?

    public init(lines: [BackgroundLine], reviewState: BackgroundReviewState? = nil) {
        self.lines = lines
        self.reviewState = reviewState
    }

    enum CodingKeys: String, CodingKey {
        case lines, reviewState
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        lines = (try? container.decodeIfPresent([BackgroundLine].self, forKey: .lines)) ?? []
        reviewState = container.decodeLossyStringIfPresent(forKey: .reviewState).flatMap(BackgroundReviewState.init(rawValue:))
    }
}

/// The explicit server-owned parent review or composed worker/review outcome.
public enum BackgroundReviewState: String, Codable, Equatable, CaseIterable, Sendable {
    case waiting, reviewing, reviewed, failed, unknown
}

/// One finished background item, rendered by its server-supplied label and review state.
public struct BackgroundLine: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Equatable, Sendable {
        case agent, command, other
    }

    public enum Status: String, Codable, Equatable, Sendable {
        case completed, failed, notice
    }

    public let kind: Kind
    public let status: Status
    /// An agent's goal, a command, or any other notice as written.
    public let label: String
    public let exitCode: Int?
    public let reviewState: BackgroundReviewState?

    /// Older-server/cache rendering only. A known worker failure proves no successful parent review.
    /// Remove this fallback once every retained Web contract requires review_state.
    public var reviewStateForDisplay: BackgroundReviewState {
        reviewState ?? (status == .failed ? .failed : .unknown)
    }

    public init(kind: Kind, status: Status, label: String, exitCode: Int? = nil, reviewState: BackgroundReviewState? = nil) {
        self.kind = kind
        self.status = status
        self.label = label
        self.exitCode = exitCode
        self.reviewState = reviewState
    }

    enum CodingKeys: String, CodingKey {
        case kind, status, label, exitCode, reviewState
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = container.decodeLossyStringIfPresent(forKey: .kind).flatMap(Kind.init(rawValue:)) ?? .other
        status = container.decodeLossyStringIfPresent(forKey: .status).flatMap(Status.init(rawValue:)) ?? .notice
        label = container.decodeLossyStringIfPresent(forKey: .label) ?? ""
        exitCode = container.decodeLossyIntIfPresent(forKey: .exitCode)
        reviewState = container.decodeLossyStringIfPresent(forKey: .reviewState).flatMap(BackgroundReviewState.init(rawValue:))
    }
}

/// TAL-2339: one part of a settled turn's summary (`_anchor_activity_scene.turn_summary`): what kind of thing it changed and how
/// many. The server counts it from the turn's successful calls; the App only words it.
public struct TurnSummaryPart: Codable, Equatable, Sendable {
    public enum Key: String, Codable, Sendable {
        case filesChanged = "files_changed", memoriesSaved = "memories_saved", skillsUpdated = "skills_updated"
        case schedulesChanged = "schedules_changed", tasksUpdated = "tasks_updated", messagesSent = "messages_sent"
    }

    public let key: Key
    public let count: Int

    public init(key: Key, count: Int) {
        self.key = key
        self.count = count
    }

    /// Parts decode one by one, so a part a newer server adds drops alone.
    static func decodeLossily(_ values: [JSONValue]) -> [TurnSummaryPart] {
        values.compactMap { value in
            guard case .object(let object) = value,
                  case .string(let rawKey)? = object["key"], let key = Key(rawValue: rawKey),
                  case .number(let number)? = object["count"], let count = Int(exactly: number), count > 0
            else { return nil }
            return TurnSummaryPart(key: key, count: count)
        }
    }

    /// The part in the reader's words.
    public var text: String {
        switch key {
        case .filesChanged: String(localized: "Changed \(count) files")
        case .memoriesSaved: String(localized: "Saved \(count) memories")
        case .skillsUpdated: String(localized: "Updated \(count) skills")
        case .schedulesChanged: String(localized: "Changed \(count) schedules")
        case .tasksUpdated: String(localized: "Updated \(count) tasks")
        case .messagesSent: String(localized: "Sent \(count) messages")
        }
    }
}

public struct AssistantActivityScene: Codable, Equatable, Sendable {
    public let version: String?
    public let finalAnswer: String?
    /// The server's collapsed excerpt of a final answer too long to lay out whole (TAL-456).
    public let finalAnswerExcerpt: String?
    /// `finalAnswer` as the server rewrote it for display, and its media (TAL-186); see `finalAnswerDisplay`.
    let finalAnswerDisplayText: String?
    let finalAnswerMedia: [JSONValue]?
    let finalAnswerDiagramPreviews: [JSONValue]?
    public let activityRows: [AssistantActivitySceneRow]?
    let turnDuration: Double?
    /// Server-decided initial state of the turn's "Worked" disclosure.
    public let expandedByDefault: Bool
    /// Seconds from the turn's last consumed steer to its end (steered turns only).
    public let finalPhaseDuration: Double?
    /// Server-decided outcome of the turn (`completed`, `no_response`, `error`, `tool_limit_reached`, ...).
    public let terminalState: String?
    /// How many earlier rows the tail preview omits; page them from `/api/session/anchor-scene`.
    public let activityRowsOffset: Int
    public let activitySceneRef: String?
    /// Server-decided: whether the whole scene, including rows outside this preview, has a consumed steer.
    let serverHasConsumedSteering: Bool?
    /// Server-attributed files the whole turn changed, in first-touch order; `nil` from a Web
    /// that predates the field (TAL-355), which then shows no recap.
    public let fileChanges: [AssistantTurnFileChange]?
    /// TAL-2339: what the whole turn changed, in the server's order; `nil` from a Web that predates the field.
    public let turnSummary: [TurnSummaryPart]?

    /// TAL-2332: read only to give each row its group's record.
    private enum GroupKeys: String, CodingKey { case activityGroups }

    enum CodingKeys: String, CodingKey {
        case version
        case finalAnswer
        case finalAnswerExcerpt
        case finalAnswerDisplayText = "finalAnswerDisplay"
        case finalAnswerMedia
        case finalAnswerDiagramPreviews
        case activityRows
        case turnDuration
        case expandedByDefault
        case terminalState
        case activityRowsOffset
        case activitySceneRef
        case finalPhaseDuration
        case serverHasConsumedSteering = "hasConsumedSteering"
        case fileChanges
        case turnSummary
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        version = container.decodeLossyStringIfPresent(forKey: .version)
        finalAnswer = container.decodeLossyStringIfPresent(forKey: .finalAnswer)
        finalAnswerExcerpt = container.decodeLossyStringIfPresent(forKey: .finalAnswerExcerpt)
        finalAnswerDisplayText = container.decodeLossyStringIfPresent(forKey: .finalAnswerDisplayText)
        finalAnswerMedia = try? container.decodeIfPresent([JSONValue].self, forKey: .finalAnswerMedia)
        finalAnswerDiagramPreviews = try? container.decodeIfPresent([JSONValue].self, forKey: .finalAnswerDiagramPreviews)
        turnDuration = container.decodeLossyDoubleIfPresent(forKey: .turnDuration)
        expandedByDefault = (try? container.decodeIfPresent(Bool.self, forKey: .expandedByDefault)) ?? false
        terminalState = container.decodeLossyStringIfPresent(forKey: .terminalState)
        activityRowsOffset = max(0, container.decodeLossyIntIfPresent(forKey: .activityRowsOffset) ?? 0)
        activitySceneRef = container.decodeLossyStringIfPresent(forKey: .activitySceneRef)
        finalPhaseDuration = container.decodeLossyDoubleIfPresent(forKey: .finalPhaseDuration)
        serverHasConsumedSteering = try? container.decodeIfPresent(Bool.self, forKey: .serverHasConsumedSteering)
        fileChanges = (try? container.decodeIfPresent([JSONValue].self, forKey: .fileChanges))
            .map(AssistantTurnFileChange.decodeLossily)
        turnSummary = (try? container.decodeIfPresent([JSONValue].self, forKey: .turnSummary))
            .map(TurnSummaryPart.decodeLossily)

        let groups = AssistantActivityGroup.byID(try? decoder.container(keyedBy: GroupKeys.self).decodeIfPresent([JSONValue].self, forKey: .activityGroups))
        activityRows = (try? container.decodeIfPresent([JSONValue].self, forKey: .activityRows))
            .map { AssistantActivitySceneRow.decodeLossily($0, groups: groups) }
    }
}

/// One page of a scene's earlier rows (`GET /api/session/anchor-scene`), in the same normalized row shape.
public struct AnchorScenePageResponse: Decodable, Equatable, Sendable {
    public let rows: [AssistantActivitySceneRow]
    public let start: Int

    enum CodingKeys: String, CodingKey {
        case rows
        case start
        case activityGroups
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let groups = AssistantActivityGroup.byID(try? container.decodeIfPresent([JSONValue].self, forKey: .activityGroups))
        rows = AssistantActivitySceneRow.decodeLossily((try? container.decodeIfPresent([JSONValue].self, forKey: .rows)) ?? [], groups: groups)
        start = max(0, container.decodeLossyIntIfPresent(forKey: .start) ?? 0)
    }
}

/// `GET /api/session/tool-result`: one tool call's whole result and its uncapped sections.
public struct ToolResultResponse: Decodable, Equatable, Sendable {
    public let result: String
    public let resultView: ToolResultView?
    /// TAL-2338: the whole result's raw view (`raw_result`), which an open row's raw view shows and copies.
    public let rawResult: String?

    /// The sections the card shows; an older server's bare result as text.
    public var view: ToolResultView { resultView ?? ToolResultView(text: result) }

    enum CodingKeys: String, CodingKey {
        case result
        case resultView
        case rawResult
    }

    public init(result: String, resultView: ToolResultView?, rawResult: String? = nil) {
        self.result = result
        self.resultView = resultView
        self.rawResult = rawResult
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        result = container.decodeLossyStringIfPresent(forKey: .result) ?? ""
        // Through `JSONValue`, as scene rows read it: a keyed decode would miss `exit_code` under snake-case conversion.
        resultView = ToolResultView(try? container.decodeIfPresent(JSONValue.self, forKey: .resultView))
        rawResult = container.decodeLossyStringIfPresent(forKey: .rawResult)
    }
}

extension AssistantActivityScene {
    /// `finalAnswer` as the server rewrote it for display, with its media (TAL-186).
    public var finalAnswerDisplay: TranscriptDisplayBody? {
        TranscriptDisplayBody.decoded(text: finalAnswerDisplayText, media: finalAnswerMedia, diagrams: finalAnswerDiagramPreviews)
    }

    public var hasConsumedSteering: Bool {
        // ponytail: preview scan is the pre-field server fallback; delete once those servers are unsupported.
        serverHasConsumedSteering ?? (activityRows?.contains(where: \.isConsumedSteering) == true)
    }
}

/// One server-normalized scene row. The server decides order, role, tool completion and error, and
/// steering consumption; the app reads those fields as sent.
public struct AssistantActivitySceneRow: Codable, Equatable, Sendable {
    public let talariaActivity: TalariaActivity?
    public let rowID: String?
    public let orderIndex: Int?
    public let role: String?
    public let text: String?
    public let titles: [String]?
    public let createdAt: Double?
    public let tool: [String: JSONValue]?
    public let steering: [String: JSONValue]?
    /// A prose row's text as the server rewrote it for display, and its media (TAL-186); see `display`.
    let displayText: String?
    let media: [JSONValue]?
    let diagramPreviews: [JSONValue]?
    /// TAL-2332: the server's activity group of a reasoning or tool row, and that group's record from its scene or page;
    /// the record is encoded with the row, so a scene restored from the offline cache keeps it.
    public let groupID: String?
    public internal(set) var group: AssistantActivityGroup?
    /// TAL-2332: a tool row that heads a merged run of this many calls, or the row id of the merged row it folds into.
    public let mergedCount: Int?
    public let mergedInto: String?
    /// TAL-1175: a reasoning row's segment name, the `disclosure_key` its live `reasoning` events carried; nil from an older server.
    public let disclosureKey: String?

    enum CodingKeys: String, CodingKey {
        case disclosureKey
        case groupID = "groupId"
        case group
        case mergedCount
        case mergedInto
        case rowID = "rowId"
        case talariaActivity
        case orderIndex
        case role
        case text
        case titles
        case createdAt
        case tool
        case steering
        case displayText
        case media
        case diagramPreviews
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        rowID = container.decodeLossyStringIfPresent(forKey: .rowID)
        talariaActivity = try? container.decodeIfPresent(TalariaActivity.self, forKey: .talariaActivity)
        orderIndex = container.decodeLossyIntIfPresent(forKey: .orderIndex)
        role = container.decodeLossyStringIfPresent(forKey: .role)
        text = container.decodeLossyStringIfPresent(forKey: .text)
        titles = try? container.decodeIfPresent([String].self, forKey: .titles)
        createdAt = container.decodeLossyDoubleIfPresent(forKey: .createdAt)
        tool = try? container.decodeIfPresent([String: JSONValue].self, forKey: .tool)
        steering = try? container.decodeIfPresent([String: JSONValue].self, forKey: .steering)
        displayText = container.decodeLossyStringIfPresent(forKey: .displayText)
        media = try? container.decodeIfPresent([JSONValue].self, forKey: .media)
        diagramPreviews = try? container.decodeIfPresent([JSONValue].self, forKey: .diagramPreviews)
        groupID = container.decodeLossyStringIfPresent(forKey: .groupID)
        group = AssistantActivityGroup(try? container.decodeIfPresent(JSONValue.self, forKey: .group))
        mergedCount = container.decodeLossyIntIfPresent(forKey: .mergedCount)
        mergedInto = container.decodeLossyStringIfPresent(forKey: .mergedInto)
        disclosureKey = container.decodeLossyStringIfPresent(forKey: .disclosureKey)
    }

    /// A prose row's text as the server rewrote it for display, with its media (TAL-186).
    public var display: TranscriptDisplayBody? {
        TranscriptDisplayBody.decoded(text: displayText, media: media, diagrams: diagramPreviews)
    }

    /// Rows decode one by one, so a malformed row never drops its neighbours.
    static func decodeLossily(_ values: [JSONValue], groups: [String: AssistantActivityGroup] = [:]) -> [AssistantActivitySceneRow] {
        let rowDecoder = JSONDecoder()
        rowDecoder.keyDecodingStrategy = .convertFromSnakeCase
        return values.compactMap { value in
            guard case .object = value,
                  let data = try? JSONEncoder().encode(value),
                  var row = try? rowDecoder.decode(AssistantActivitySceneRow.self, from: data)
            else { return nil }
            row.group = row.groupID.flatMap { groups[$0] } ?? row.group
            return row
        }
    }

    var isConsumedSteering: Bool {
        guard role == "steering", case .bool(true)? = steering?["consumed"] else { return false }
        return true
    }

    public var steerID: String? {
        guard case .string(let steerID)? = steering?["steer_id"], !steerID.isEmpty else { return nil }
        return steerID
    }
}

public enum TranscriptTurnClassifier {
    public static func anchorID(for message: ChatMessage, at index: Int, messageOffset: Int? = nil) -> String {
        if let messageID = nonEmpty(message.messageId) {
            return messageID
        }

        return "raw:\(max(0, messageOffset ?? 0) + index)"
    }

    public static func isUserTurnBoundary(_ message: ChatMessage) -> Bool {
        // A persisted steer belongs inside its turn, and a server-marked compaction is nobody's prompt; neither opens one.
        guard message.role == "user", message.steer == nil, message.markerKind == nil else { return false }
        return hasVisibleUserContent(message)
    }

    public static func isToolResultOnlyMessage(_ message: ChatMessage) -> Bool {
        message.role == "user" && !hasVisibleUserContent(message)
    }

    public static func assistantTurnKey(for message: ChatMessage) -> String? {
        message.turnId.map { "turn:\($0)" }
    }

    /// Turn keys come from the server's `_turn_id` stamp; a row without one has no shared turn key.
    public static func assistantTurnKeysByAnchorID(_ messages: [ChatMessage], messageOffset: Int? = nil) -> [String: String] {
        var keysByMessageID: [String: String] = [:]
        for (messageIndex, message) in messages.enumerated() where message.role == "assistant" {
            guard let turnKey = assistantTurnKey(for: message) else { continue }
            keysByMessageID[anchorID(for: message, at: messageIndex, messageOffset: messageOffset)] = turnKey
        }
        return keysByMessageID
    }

    static func assistantTurnKeysByMessageID(_ messages: [ChatMessage]) -> [String: String] {
        assistantTurnKeysByAnchorID(messages)
    }

    static func assistantAnchorID(
        forRawIndex rawIndex: Int,
        in messages: [ChatMessage],
        messageOffset: Int? = nil
    ) -> String? {
        guard messages.indices.contains(rawIndex) else { return nil }

        if messages[rawIndex].role == "assistant" {
            return anchorID(for: messages[rawIndex], at: rawIndex, messageOffset: messageOffset)
        }

        let lowerBound = previousUserBoundaryIndex(before: rawIndex, in: messages).map { $0 + 1 } ?? messages.startIndex
        if rawIndex > lowerBound {
            for index in stride(from: rawIndex - 1, through: lowerBound, by: -1) where messages[index].role == "assistant" {
                return anchorID(for: messages[index], at: index, messageOffset: messageOffset)
            }
        }

        let upperBound = nextUserBoundaryIndex(after: rawIndex, in: messages) ?? messages.endIndex
        if messages.index(after: rawIndex) < upperBound {
            for index in messages.index(after: rawIndex)..<upperBound where messages[index].role == "assistant" {
                return anchorID(for: messages[index], at: index, messageOffset: messageOffset)
            }
        }

        return nil
    }

    public static func currentTurnAssistantAnchorIDs(in messages: [ChatMessage], messageOffset: Int? = nil) -> [String] {
        let latestUserIndex = messages.lastIndex { isUserTurnBoundary($0) }
        let startIndex = latestUserIndex.map { messages.index(after: $0) } ?? messages.startIndex
        guard startIndex < messages.endIndex else { return [] }

        return messages[startIndex...].enumerated().compactMap { offset, message in
            guard message.role == "assistant" else { return nil }
            return anchorID(for: message, at: startIndex + offset, messageOffset: messageOffset)
        }
    }

    static func currentTurnAssistantMessageIDs(in messages: [ChatMessage]) -> [String] {
        currentTurnAssistantAnchorIDs(in: messages)
    }

    private static func previousUserBoundaryIndex(before rawIndex: Int, in messages: [ChatMessage]) -> Int? {
        guard rawIndex > messages.startIndex else { return nil }

        for index in stride(from: rawIndex - 1, through: messages.startIndex, by: -1) where isUserTurnBoundary(messages[index]) {
            return index
        }

        return nil
    }

    private static func nextUserBoundaryIndex(after rawIndex: Int, in messages: [ChatMessage]) -> Int? {
        let nextIndex = messages.index(after: rawIndex)
        guard nextIndex < messages.endIndex else { return nil }

        return messages[nextIndex...].firstIndex { isUserTurnBoundary($0) }
    }

    private static func hasVisibleUserContent(_ message: ChatMessage) -> Bool {
        guard message.role == "user" else { return false }

        if message.content?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
            return true
        }

        return message.attachments?.isEmpty == false
    }

    private static func nonEmpty(_ value: String?) -> String? {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed?.isEmpty == false ? trimmed : nil
    }
}

extension KeyedDecodingContainer {
    /// Skips elements that fail to decode instead of failing the whole array.
    func decodeLossyArrayIfPresent<Element: Decodable>(_ type: Element.Type, forKey key: Key) -> [Element]? {
        guard var rows = try? nestedUnkeyedContainer(forKey: key) else { return nil }
        var decoded: [Element] = []
        while !rows.isAtEnd {
            if let row = try? rows.decode(Element.self) {
                decoded.append(row)
            } else if (try? rows.decode(JSONValue.self)) == nil {
                break
            }
        }
        return decoded
    }

    func decodeLossyStringIfPresent(forKey key: Key) -> String? {
        if let value = try? decodeIfPresent(String.self, forKey: key) {
            return value
        }

        if let value = try? decodeIfPresent(Int.self, forKey: key) {
            return "\(value)"
        }

        if let value = try? decodeIfPresent(Double.self, forKey: key) {
            return "\(value)"
        }

        if let value = try? decodeIfPresent(Bool.self, forKey: key) {
            return value ? "true" : "false"
        }

        return nil
    }

    func decodeLossyDoubleIfPresent(forKey key: Key) -> Double? {
        if let value = try? decodeIfPresent(Double.self, forKey: key) {
            return value
        }

        guard let stringValue = try? decodeIfPresent(String.self, forKey: key) else {
            return nil
        }

        return Double(stringValue.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    func decodeLossyIntIfPresent(forKey key: Key) -> Int? {
        if let value = try? decodeIfPresent(Int.self, forKey: key) {
            return value
        }

        if let value = try? decodeIfPresent(Double.self, forKey: key),
           value.isFinite {
            // Int(exactly:) instead of Int(_:), which traps on doubles outside
            // Int range, so a huge server value decodes to nil instead of
            // crashing (#62). Truncation toward zero matches Int(_:) for
            // values that fit.
            return Int(exactly: value.rounded(.towardZero))
        }

        guard let stringValue = try? decodeIfPresent(String.self, forKey: key) else {
            return nil
        }

        let trimmed = stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if let value = Int(trimmed) {
            return value
        }

        guard let value = Double(trimmed),
              value.isFinite
        else {
            return nil
        }

        // Same out-of-range guard as the numeric branch above (#62).
        return Int(exactly: value.rounded(.towardZero))
    }

    func decodeLossyBoolIfPresent(forKey key: Key) -> Bool? {
        if let value = try? decodeIfPresent(Bool.self, forKey: key) {
            return value
        }

        if let value = try? decodeIfPresent(Int.self, forKey: key) {
            switch value {
            case 0:
                return false
            case 1:
                return true
            default:
                return nil
            }
        }

        guard let stringValue = try? decodeIfPresent(String.self, forKey: key) else {
            return nil
        }

        switch stringValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "true", "1", "yes":
            return true
        case "false", "0", "no":
            return false
        default:
            return nil
        }
    }
}

private extension JSONValue {
    var stringValue: String? {
        switch self {
        case .string(let value):
            return value
        case .number(let value):
            return value.formatted()
        case .bool(let value):
            return value ? "true" : "false"
        case .object, .array, .null:
            return nil
        }
    }

    var compactJSONString: String? {
        guard let data = try? JSONEncoder().encode(self) else {
            return nil
        }

        return String(data: data, encoding: .utf8)
    }
}
