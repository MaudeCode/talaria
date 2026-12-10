import Foundation
@preconcurrency import LDSwiftEventSource

public enum SessionEventFrame: Equatable, Sendable {
    /// The HTTP response arrived. Opening alone does not prove a working stream: a proxy or a
    /// non-SSE reply opens and closes at once.
    case opened
    /// The server's keepalive comment, sent every 5 s; it proves the stream is live.
    case keepalive
    case changed(SessionsChange)
    case spokenTurnStarted(sessionID: String, streamID: String, turnID: String, source: String?)
    case talkCheckin(sessionID: String, text: String, workID: String)
    /// TAL-3085: the turn's speech stream failed after its audio began and was cut off mid-reply.
    case speechFailed(sessionID: String, turnID: String, failure: TalkVoiceFailure)
    /// TAL-1965: a decision review of the session changed; the chat rereads it and the session detail.
    case decisionReview(DecisionReviewEvent)
    /// TAL-1967: a proposal of the session changed; its card rereads it.
    case proposal(ProposalEvent)
    case ignored
}

enum SessionEventFrameDecoder {
    static func decode(eventType: String, data: String) -> SessionEventFrame {
        let bytes = Data(data.utf8)
        let decoder = APIClient.responseDecoder()
        if eventType == "talk_checkin" {
            guard let event = try? decoder.decode(Checkin.self, from: bytes),
                  !event.sessionId.isEmpty, !event.text.isEmpty, !event.workId.isEmpty else { return .ignored }
            return .talkCheckin(sessionID: event.sessionId, text: event.text, workID: event.workId)
        }
        if eventType == "speech_failed" {
            guard let event = try? decoder.decode(SpeechFailed.self, from: bytes),
                  !event.sessionId.isEmpty, !event.turnId.isEmpty else { return .ignored }
            return .speechFailed(sessionID: event.sessionId, turnID: event.turnId, failure: event.condition)
        }
        guard let payload = try? decoder.decode(Payload.self, from: bytes) else {
            return .ignored
        }
        if eventType == "initial", let sessionID = payload.sessionId, !sessionID.isEmpty { return .keepalive }
        if eventType == "decision_review" {
            guard let event = try? decoder.decode(DecisionReviewEvent.self, from: bytes),
                  !event.sessionId.isEmpty, !event.reviewId.isEmpty else { return .ignored }
            return .decisionReview(event)
        }
        if eventType == "proposal" {
            guard let event = try? decoder.decode(ProposalEvent.self, from: bytes),
                  !event.sessionId.isEmpty, !event.proposalId.isEmpty else { return .ignored }
            return .proposal(event)
        }
        if ["session-updated", "server_turn_started", "bg_task_complete", "process_complete"].contains(eventType) {
            guard let sessionID = payload.sessionId, !sessionID.isEmpty else { return .ignored }
            let source: String? = if case .string(let hint)? = payload.source { hint } else { nil }
            if eventType == "server_turn_started", payload.voiceTurn == .bool(true),
               case .string(let turnID)? = payload.turnId, !turnID.isEmpty {
                let streamID: String = if case .string(let id)? = payload.streamId, !id.isEmpty { id } else { turnID }
                return .spokenTurnStarted(sessionID: sessionID, streamID: streamID, turnID: turnID, source: source)
            }
            return .changed(.changed(reason: eventType, sessionID: sessionID, source: source))
        }
        guard eventType == "sessions_changed" else { return .ignored }
        return .changed(.changed(reason: payload.reason, sessionID: payload.sessionId))
    }

    private struct Payload: Decodable {
        let reason: String?
        let sessionId: String?
        let source: JSONValue?
        let voiceTurn: JSONValue?
        let turnId: JSONValue?
        let streamId: JSONValue?
    }

    private struct Checkin: Decodable {
        let sessionId: String
        let text: String
        let workId: String
    }

    private struct SpeechFailed: Decodable {
        let sessionId: String
        let turnId: String
        let condition: TalkVoiceFailure
    }
}

extension SessionEventFrame {
    var isChange: Bool {
        switch self {
        case .changed, .spokenTurnStarted, .decisionReview, .proposal: true
        default: false
        }
    }
}

@MainActor
public protocol SessionEventStreaming: AnyObject {
    func start(
        url: URL,
        onFrame: @escaping @MainActor (SessionEventFrame) -> Void,
        onFailure: @escaping @MainActor () -> Void
    )
    func stop()
}

/// Shared transport for the sidebar feed and the viewed session's invalidation feed.
@MainActor
public final class SessionEventStreamClient: SessionEventStreaming {
    private let baseConfiguration: URLSessionConfiguration
    private let customHeaderProvider: @MainActor () -> [CustomHeader]
    private var eventSource: EventSource?
    private var redirectPolicyHeader: String?

    public init(
        urlSessionConfiguration: URLSessionConfiguration = .default,
        customHeaderProvider: @escaping @MainActor () -> [CustomHeader] = { CustomHeaderStore.shared.snapshot() }
    ) {
        baseConfiguration = urlSessionConfiguration
        self.customHeaderProvider = customHeaderProvider
    }

    public func start(
        url: URL,
        onFrame: @escaping @MainActor (SessionEventFrame) -> Void,
        onFailure: @escaping @MainActor () -> Void
    ) {
        stop()
        let made = ServerEventSource.make(
            url: url,
            handler: Handler(onFrame: onFrame, onFailure: onFailure),
            baseConfiguration: baseConfiguration,
            customHeaders: customHeaderProvider()
        )
        redirectPolicyHeader = made.redirectPolicyHeader
        eventSource = made.source
        made.source.start()
    }

    public func stop() {
        eventSource?.stop()
        eventSource = nil
        CrossOriginRedirectGuardURLProtocol.unregister(redirectPolicyHeader)
        redirectPolicyHeader = nil
    }

    deinit {
        eventSource?.stop()
        CrossOriginRedirectGuardURLProtocol.unregister(redirectPolicyHeader)
    }

    private final class Handler: EventHandler, Sendable {
        private let onFrame: @MainActor (SessionEventFrame) -> Void
        private let onFailure: @MainActor () -> Void

        init(
            onFrame: @escaping @MainActor (SessionEventFrame) -> Void,
            onFailure: @escaping @MainActor () -> Void
        ) {
            self.onFrame = onFrame
            self.onFailure = onFailure
        }

        func onOpened() {
            Task { @MainActor in onFrame(.opened) }
        }

        // The server ends the response on purpose (e.g. a profile switch), so a close is a reconnect.
        func onClosed() {
            Task { @MainActor in onFailure() }
        }

        func onComment(comment: String) {
            Task { @MainActor in onFrame(.keepalive) }
        }

        func onMessage(eventType: String, messageEvent: MessageEvent) {
            let frame = SessionEventFrameDecoder.decode(eventType: eventType, data: messageEvent.data)
            Task { @MainActor in onFrame(frame) }
        }

        func onError(error: Error) {
            // Never include the transport error or event payload in logs.
            Task { @MainActor in onFailure() }
        }
    }
}

/// Keeps the app's session-change subscription open while the scene is active (TAL-434): run it in
/// a `.task` keyed on scene activity, and cancelling the task closes the stream. A connection
/// counts as live once it delivers a keepalive or an event. A dropped stream reconnects after 1, 2
/// and 4 s, then every 30 s; only a live connection resets that backoff, and only a live
/// connection that follows an earlier live one asks every screen to resync, because events may
/// have been missed in between. `onLiveChange` reports when a connection turns live and when it ends.
public enum SessionEventsMonitor {
    static let retryDelays: [Duration] = [.seconds(1), .seconds(2), .seconds(4)]
    static let steadyRetryDelay = Duration.seconds(30)

    @MainActor
    public static func run(
        url: URL,
        client: SessionEventStreaming,
        onChange: @escaping @MainActor (SessionsChange) async -> Void,
        onSpokenTurn: @MainActor (String, String, String) -> Void = { _, _, _ in },
        onTalkCheckin: @MainActor (String, String) -> Void = { _, _ in },
        onSpeechFailed: @MainActor (String, String, TalkVoiceFailure) -> Void = { _, _, _ in },
        onDecisionReview: @MainActor (DecisionReviewEvent) async -> Void = { _ in },
        onProposal: @MainActor (ProposalEvent) async -> Void = { _ in },
        onLiveChange: @MainActor (Bool) -> Void = { _ in },
        sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) async {
        var failures = 0
        var hasConnected = false
        while !Task.isCancelled {
            // `nil` marks the connection's end; iteration also ends when the task is cancelled.
            let (frames, continuation) = AsyncStream<SessionEventFrame?>.makeStream(bufferingPolicy: .bufferingNewest(64))
            client.start(
                url: url,
                onFrame: { continuation.yield($0) },
                onFailure: { continuation.yield(nil) }
            )
            var isLive = false
            for await frame in frames {
                guard let frame else { break }
                if !isLive, frame == .keepalive || frame.isChange {
                    isLive = true
                    onLiveChange(true)
                    failures = 0
                    if hasConnected { await onChange(.resync) }
                    hasConnected = true
                }
                switch frame {
                case .changed(let change):
                    await onChange(change)
                case .spokenTurnStarted(let sessionID, let streamID, let turnID, let source):
                    await onChange(.changed(reason: "server_turn_started", sessionID: sessionID, source: source))
                    if !Task.isCancelled { onSpokenTurn(sessionID, streamID, turnID) }
                case .talkCheckin(let sessionID, let text, _):
                    if !Task.isCancelled { onTalkCheckin(sessionID, text) }
                case .speechFailed(let sessionID, let turnID, let failure):
                    if !Task.isCancelled { onSpeechFailed(sessionID, turnID, failure) }
                case .decisionReview(let event):
                    await onDecisionReview(event)
                case .proposal(let event):
                    await onProposal(event)
                default:
                    break
                }
            }
            continuation.finish()
            client.stop()
            if isLive { onLiveChange(false) }
            guard !Task.isCancelled else { return }

            let delay = failures < retryDelays.count ? retryDelays[failures] : steadyRetryDelay
            failures += 1
            do {
                try await sleep(delay)
            } catch {
                return
            }
        }
    }
}
