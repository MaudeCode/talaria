import Foundation

extension APIClient {
    public func renderDiagram(_ preview: TranscriptDiagramPreview) async throws -> DiagramRenderResponse {
        try await send(endpoint: .renderDiagram, method: "POST", body: preview)
    }

    public func startChat(
        sessionID: String,
        message: String,
        workspace: String?,
        model: String?,
        modelProvider: String? = nil,
        profile: String? = nil,
        explicitModelPick: Bool = false,
        attachments: [JSONValue]? = nil,
        voiceTurn: Bool = false,
        submissionID: String? = nil,
        retryToken: String? = nil
    ) async throws -> ChatStartResponse {
        try await send(
            endpoint: .chatStart,
            method: "POST",
            body: ChatStartRequest(
                sessionId: sessionID,
                message: message,
                workspace: workspace,
                model: model,
                modelProvider: modelProvider,
                profile: profile,
                explicitModelPick: explicitModelPick ? true : nil,
                attachments: attachments,
                voiceTurn: voiceTurn ? true : nil,
                submissionId: submissionID,
                retryToken: retryToken
            )
        )
    }

    /// TAL-1043: one action the server offers on an owner chat's admission. Retry and Discard carry the admission's
    /// execution generation, so a stale control is refused rather than applied to newer work.
    public func ownerAction(sessionID: String, action: OwnerAdmission.Action, admission: OwnerAdmission) async throws -> OwnerActionResponse {
        try await send(
            endpoint: .chatOwnerAction,
            method: "POST",
            body: OwnerActionRequest(
                sessionId: sessionID,
                action: action.rawValue,
                admissionId: admission.admissionId,
                executionGeneration: action == .cancel ? nil : admission.executionGeneration
            )
        )
    }

    public func ownerAction(sessionID: String, operation: String, payload: [String: JSONValue], expectedRevision: Int, executionGeneration: Int) async throws -> OwnerActionResponse {
        try await send(endpoint: .chatOwnerAction, method: "POST", body: OwnerActionRequest(
            sessionId: sessionID, action: "mutate", executionGeneration: executionGeneration,
            requestId: UUID().uuidString, expectedRevision: expectedRevision, operation: operation, payload: payload
        ))
    }

    func react(sessionID: String, rowID: Int, emoji: String?) async throws {
        // An explicit null clears the caller's reaction. Web resolves the owner from the authenticated session.
        let _: OwnerActionResponse = try await send(endpoint: .chatOwnerAction, method: "POST", body:
            OwnerActionRequest(sessionId: sessionID, action: "react", rowId: rowID,
                               emoji: emoji.map(JSONValue.string) ?? JSONValue.null)
        )
    }

    /// `liveTail` attaches at the run's live tail (TAL-361): the server skips the output it buffered while no client
    /// listened, which the loaded transcript already holds. A replay cursor outranks it; the two are never sent together.
    public nonisolated func chatStreamURL(streamID: String, replayAfterSeq: Int? = nil, liveTail: Bool = false) -> URL {
        let url = Endpoint.chatStream(streamID: streamID).url(relativeTo: baseURL)
        guard replayAfterSeq != nil || liveTail,
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else {
            return url
        }

        // Percent-encoded items keep the endpoint's `%2B` escapes intact.
        var queryItems = components.percentEncodedQueryItems ?? []
        if let replayAfterSeq {
            queryItems.append(URLQueryItem(name: "replay", value: "1"))
            queryItems.append(URLQueryItem(name: "after_seq", value: "\(max(0, replayAfterSeq))"))
        } else {
            queryItems.append(URLQueryItem(name: "tail", value: "1"))
        }
        components.percentEncodedQueryItems = queryItems
        return components.url ?? url
    }

    func cancelChat(streamID: String) async throws -> ChatCancelResponse {
        try await send(endpoint: .chatCancel(streamID: streamID), method: "GET")
    }

    public func chatStreamStatus(streamID: String) async throws -> ChatStreamStatusResponse {
        try await send(endpoint: .chatStreamStatus(streamID: streamID), method: "GET")
    }

    /// TAL-1321: a read of the operation, never a move: it starts nothing on the Agent or an account.
    public func connectorOperation(opID: String, owner: ConnectorOperationView.Owner?) async throws -> ConnectorOperationView {
        try await send(endpoint: .connectorOperation(opID: opID, owner: owner), method: "GET")
    }

    /// TAL-1321: one answer to the exact operation the view named, or `wake` (no move) to have its owner look again.
    public func respondConnectorOperation(
        opID: String,
        owner: ConnectorOperationView.Owner?,
        move: ConnectorOperationMove?,
        env: [String: String]? = nil
    ) async throws -> ConnectorOperationView {
        try await send(
            endpoint: .connectorOperation(opID: opID, owner: nil),
            method: "POST",
            body: ConnectorOperationRequest(action: move?.action ?? "wake", target: move?.target, env: env, sessionId: owner?.sessionId, authorityEpoch: owner?.authorityEpoch)
        )
    }

    public func approvalPending(sessionID: String) async throws -> ApprovalPendingResponse {
        try await send(endpoint: .approvalPending(sessionID: sessionID), method: "GET")
    }

    public nonisolated func approvalStreamURL(sessionID: String) -> URL {
        Endpoint.approvalStream(sessionID: sessionID).url(relativeTo: baseURL)
    }

    public func respondApproval(
        sessionID: String,
        choice: ApprovalChoice,
        approvalID: String?
    ) async throws -> ApprovalRespondResponse {
        try await send(
            endpoint: .approvalRespond,
            method: "POST",
            body: ApprovalRespondRequest(
                sessionId: sessionID,
                choice: choice,
                approvalId: approvalID
            )
        )
    }

    public func clarifyPending(sessionID: String) async throws -> ClarificationPendingResponse {
        try await send(endpoint: .clarifyPending(sessionID: sessionID), method: "GET")
    }

    public nonisolated func clarifyStreamURL(sessionID: String) -> URL {
        Endpoint.clarifyStream(sessionID: sessionID).url(relativeTo: baseURL)
    }

    /// `decline` answers a vault prompt with nothing (TAL-887); a clarification always sends `answers`.
    public func respondClarification(
        sessionID: String,
        clarifyID: String?,
        answers: [String: JSONValue],
        decline: Bool = false
    ) async throws -> ClarificationRespondResponse {
        try await send(
            endpoint: .clarifyRespond,
            method: "POST",
            body: ClarificationRespondRequest(
                sessionId: sessionID,
                clarifyId: clarifyID,
                answers: decline ? nil : answers,
                decline: decline ? true : nil
            )
        )
    }

    public func steerChat(sessionID: String, text: String, steerID: String) async throws -> ChatSteerResponse {
        try await send(
            endpoint: .chatSteer,
            method: "POST",
            body: ChatSteerRequest(sessionId: sessionID, text: text, steerId: steerID)
        )
    }

    /// TAL-426: take a pending steer back (`edit`, `cancel`); `withdrawn: false` when the Agent already took it.
    public func withdrawSteer(sessionID: String, steerID: String, reason: PendingSteerWithdrawReason) async throws -> SteerWithdrawResponse {
        try await send(endpoint: .chatSteerWithdraw, method: "POST", body: SteerWithdrawRequest(sessionId: sessionID, steerId: steerID, reason: reason))
    }

    /// Deliver a pending steer now; the server outcome explains whether it was delivered or remains pending.
    public func sendSteerNow(sessionID: String, steerID: String) async throws -> SteerSendNowResponse {
        try await send(endpoint: .chatSteerSendNow, method: "POST", body: SteerSendNowRequest(sessionId: sessionID, steerId: steerID))
    }

    public func submitGoal(
        sessionID: String,
        args: String,
        workspace: String?,
        model: String?,
        modelProvider: String?,
        profile: String?
    ) async throws -> GoalSubmissionResponse {
        try await send(
            endpoint: .submitGoal,
            method: "POST",
            body: GoalSubmissionRequest(
                sessionId: sessionID,
                args: args,
                workspace: workspace,
                model: model,
                modelProvider: modelProvider,
                profile: profile
            )
        )
    }

    public func startBtw(sessionID: String, question: String) async throws -> BtwStartResponse {
        try await send(
            endpoint: .btw,
            method: "POST",
            body: BtwRequest(sessionId: sessionID, question: question)
        )
    }

    public func startBackground(sessionID: String, prompt: String) async throws -> BackgroundStartResponse {
        try await send(
            endpoint: .background,
            method: "POST",
            body: BackgroundRequest(sessionId: sessionID, prompt: prompt)
        )
    }

    /// TAL-372: every piece of the session's background work; reading never consumes a result.
    public func backgroundTasks(sessionID: String) async throws -> BackgroundTasksResponse {
        try await send(endpoint: .backgroundTasks(sessionID: sessionID), method: "GET")
    }

    public func backgroundResult(sessionID: String, taskID: String) async throws -> BackgroundTaskResult {
        try await send(endpoint: .backgroundResult(sessionID: sessionID, taskID: taskID), method: "GET")
    }

    public func dismissBackgroundTask(sessionID: String, taskID: String) async throws -> BackgroundDismissResponse {
        try await send(endpoint: .backgroundDismiss, method: "POST", body: BackgroundTaskRequest(sessionId: sessionID, taskId: taskID))
    }

    /// TAL-1172/TAL-1336: stops one row the server marked `can_stop`; an owner chat's row stops through its owner.
    public func stopBackgroundTask(sessionID: String, taskID: String) async throws -> BackgroundControlResponse {
        try await send(endpoint: .backgroundStop, method: "POST", body: BackgroundTaskRequest(sessionId: sessionID, taskId: taskID))
    }

    /// TAL-1336: a steering message for one owner subagent the server marked `can_steer`.
    public func steerBackgroundTask(sessionID: String, taskID: String, text: String) async throws -> BackgroundControlResponse {
        try await send(endpoint: .backgroundSteer, method: "POST", body: BackgroundTaskRequest(sessionId: sessionID, taskId: taskID, text: text))
    }
}

/// The diagram renderer may return a parse error in a successful HTTP response.
public enum DiagramRenderResponse: Decodable, Sendable {
    case svg(String)
    case error(String)

    private enum CodingKeys: String, CodingKey {
        case svg, error
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if let svg = try container.decodeIfPresent(String.self, forKey: .svg) {
            self = .svg(svg)
        } else {
            self = .error(try container.decode(String.self, forKey: .error))
        }
    }
}

/// The shared body of Dismiss, Stop and Steer: the row, and Steer's message.
private struct BackgroundTaskRequest: Encodable {
    let sessionId: String
    let taskId: String
    var text: String?
}

private struct ChatStartRequest: Encodable {
    let sessionId: String
    let message: String
    let workspace: String?
    let model: String?
    let modelProvider: String?
    let profile: String?
    let explicitModelPick: Bool?
    let attachments: [JSONValue]?
    /// A spoken turn, which the Agent runs on the profile's voice-chat model (TAL-801).
    let voiceTurn: Bool?
    /// An owner chat's admission identity (TAL-1043); nil for a chat Talaria runs itself.
    let submissionId: String?
    /// From `/api/session/retry`: the turn runs the prompt the server held, in place of `message` (TAL-1881).
    let retryToken: String?
    /// The App renders the masked `skill_secret` prompt, so a skill's missing secret is asked for there (TAL-1046).
    let skillSecret = true
    /// The App renders and answers `connect_card` (TAL-1321), so a `manage_connections` call waits on the card here;
    /// a server that does not know this field keeps answering with the Agent's plain links.
    let connectCard = true
}

private struct ConnectorOperationRequest: Encodable {
    let action: String
    var target: String?
    /// Credentials the row asked for, keyed by the server's field names, sent as typed and kept nowhere.
    var env: [String: String]?
    var sessionId: String?
    var authorityEpoch: Int?
}

private struct OwnerActionRequest: Encodable {
    let sessionId: String
    let action: String
    var admissionId: String? = nil
    var executionGeneration: Int? = nil
    var requestId: String? = nil
    var expectedRevision: Int? = nil
    var operation: String? = nil
    var payload: [String: JSONValue]? = nil
    var rowId: Int? = nil
    var emoji: JSONValue? = nil
}

private struct SteerWithdrawRequest: Encodable {
    let sessionId: String
    let steerId: String
    let reason: PendingSteerWithdrawReason
}

private struct SteerSendNowRequest: Encodable {
    let sessionId: String
    let steerId: String
}

private struct ChatSteerRequest: Encodable {
    let sessionId: String
    let text: String
    let steerId: String
}

private struct GoalSubmissionRequest: Encodable {
    let sessionId: String
    let args: String
    let workspace: String?
    let model: String?
    let modelProvider: String?
    let profile: String?
}

private struct ApprovalRespondRequest: Encodable {
    let sessionId: String
    let choice: ApprovalChoice
    let approvalId: String?
}

private struct ClarificationRespondRequest: Encodable {
    let sessionId: String
    let clarifyId: String?
    let answers: [String: JSONValue]?
    let decline: Bool?
}

private struct BtwRequest: Encodable {
    let sessionId: String
    let question: String
}

private struct BackgroundRequest: Encodable {
    let sessionId: String
    let prompt: String
}
