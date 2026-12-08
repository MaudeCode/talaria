import Foundation

public protocol KanbanDataClient: Sendable {
    func kanbanConfiguration() async throws -> KanbanConfiguration
    func kanbanBoards() async throws -> KanbanBoardsResponse
    /// Saves the Board view (`lane_by_profile`) for every Board.
    func updateKanbanConfiguration(laneByProfile: Bool) async throws -> KanbanConfiguration
    func createKanbanBoard(_ request: KanbanCreateBoardRequest) async throws -> KanbanBoardMutationEnvelope
    func editKanbanBoard(_ request: KanbanEditBoardRequest) async throws -> KanbanBoardMutationEnvelope
    func archiveKanbanBoard(_ request: KanbanBoardMutationRequest) async throws -> KanbanBoardMutationEnvelope
    func makeKanbanBoardActive(_ request: KanbanBoardMutationRequest) async throws -> KanbanBoardMutationEnvelope
    func dispatchKanban(_ request: KanbanDispatchRequest) async throws -> KanbanDispatchResult
    func kanbanBoard(_ request: KanbanBoardRequest) async throws -> KanbanBoardSnapshot
    func kanbanStats(board: String) async throws -> KanbanStats
    func kanbanAssignees(board: String) async throws -> KanbanAssigneeHistory
    func kanbanEvents(_ request: KanbanEventsRequest) async throws -> KanbanEventsEnvelope
    func kanbanCardDetail(_ request: KanbanCardDetailRequest) async throws -> KanbanCardDetailEnvelope
    func kanbanWorkerLog(_ request: KanbanWorkerLogRequest) async throws -> KanbanWorkerLog
    func addKanbanComment(_ request: KanbanAddCommentRequest) async throws -> KanbanAddCommentResponse
    func createKanbanCard(_ request: KanbanCreateCardRequest) async throws -> KanbanCardMutationEnvelope
    func performKanbanBulkAction(_ request: KanbanBulkActionRequest) async throws -> KanbanBulkActionEnvelope
    func editKanbanCard(_ request: KanbanEditCardRequest) async throws -> KanbanCardMutationEnvelope
    func setKanbanCardStatus(_ request: KanbanCardStatusRequest) async throws -> KanbanCardMutationEnvelope
    func blockKanbanCard(_ request: KanbanCardActionRequest) async throws -> KanbanCardMutationEnvelope
    func unblockKanbanCard(_ request: KanbanCardActionRequest) async throws -> KanbanCardMutationEnvelope
    func addKanbanDependency(_ request: KanbanDependencyMutationRequest) async throws -> KanbanDependencyMutationEnvelope
    func removeKanbanDependency(_ request: KanbanDependencyMutationRequest) async throws -> KanbanDependencyMutationEnvelope
    /// The cold-load reads, also saving the response so the next visit shows it first (TAL-437).
    func kanbanConfiguration(caching cache: ResponseCache.Entry?) async throws -> KanbanConfiguration
    func kanbanBoards(caching cache: ResponseCache.Entry?) async throws -> KanbanBoardsResponse
    func kanbanBoard(_ request: KanbanBoardRequest, caching cache: ResponseCache.Entry?) async throws -> KanbanBoardSnapshot
}

extension KanbanDataClient {
    public func kanbanConfiguration(caching cache: ResponseCache.Entry?) async throws -> KanbanConfiguration {
        try await kanbanConfiguration()
    }

    public func kanbanBoards(caching cache: ResponseCache.Entry?) async throws -> KanbanBoardsResponse {
        try await kanbanBoards()
    }

    public func kanbanBoard(_ request: KanbanBoardRequest, caching cache: ResponseCache.Entry?) async throws -> KanbanBoardSnapshot {
        try await kanbanBoard(request)
    }

    func updateKanbanConfiguration(laneByProfile: Bool) async throws -> KanbanConfiguration {
        throw KanbanUnsupportedClientMethod.updateConfiguration
    }

    func createKanbanBoard(_ request: KanbanCreateBoardRequest) async throws -> KanbanBoardMutationEnvelope {
        throw KanbanUnsupportedClientMethod.createBoard
    }

    func editKanbanBoard(_ request: KanbanEditBoardRequest) async throws -> KanbanBoardMutationEnvelope {
        throw KanbanUnsupportedClientMethod.editBoard
    }

    func archiveKanbanBoard(_ request: KanbanBoardMutationRequest) async throws -> KanbanBoardMutationEnvelope {
        throw KanbanUnsupportedClientMethod.archiveBoard
    }

    func makeKanbanBoardActive(_ request: KanbanBoardMutationRequest) async throws -> KanbanBoardMutationEnvelope {
        throw KanbanUnsupportedClientMethod.makeBoardActive
    }

    func dispatchKanban(_ request: KanbanDispatchRequest) async throws -> KanbanDispatchResult {
        throw KanbanUnsupportedClientMethod.dispatch
    }

    func kanbanCardDetail(_ request: KanbanCardDetailRequest) async throws -> KanbanCardDetailEnvelope {
        throw KanbanUnsupportedClientMethod.cardDetail
    }

    func kanbanWorkerLog(_ request: KanbanWorkerLogRequest) async throws -> KanbanWorkerLog {
        throw KanbanUnsupportedClientMethod.workerLog
    }

    func addKanbanComment(_ request: KanbanAddCommentRequest) async throws -> KanbanAddCommentResponse {
        throw KanbanUnsupportedClientMethod.addComment
    }

    func createKanbanCard(_ request: KanbanCreateCardRequest) async throws -> KanbanCardMutationEnvelope {
        throw KanbanUnsupportedClientMethod.createCard
    }

    func performKanbanBulkAction(_ request: KanbanBulkActionRequest) async throws -> KanbanBulkActionEnvelope {
        throw KanbanUnsupportedClientMethod.bulkAction
    }

    func editKanbanCard(_ request: KanbanEditCardRequest) async throws -> KanbanCardMutationEnvelope {
        throw KanbanUnsupportedClientMethod.editCard
    }

    public func setKanbanCardStatus(_ request: KanbanCardStatusRequest) async throws -> KanbanCardMutationEnvelope {
        throw KanbanUnsupportedClientMethod.cardStatus
    }

    public func blockKanbanCard(_ request: KanbanCardActionRequest) async throws -> KanbanCardMutationEnvelope {
        throw KanbanUnsupportedClientMethod.blockCard
    }

    public func unblockKanbanCard(_ request: KanbanCardActionRequest) async throws -> KanbanCardMutationEnvelope {
        throw KanbanUnsupportedClientMethod.unblockCard
    }

    public func addKanbanDependency(_ request: KanbanDependencyMutationRequest) async throws -> KanbanDependencyMutationEnvelope {
        throw KanbanUnsupportedClientMethod.addDependency
    }

    public func removeKanbanDependency(_ request: KanbanDependencyMutationRequest) async throws -> KanbanDependencyMutationEnvelope {
        throw KanbanUnsupportedClientMethod.removeDependency
    }
}

private enum KanbanUnsupportedClientMethod: Error {
    case updateConfiguration
    case createBoard
    case editBoard
    case archiveBoard
    case makeBoardActive
    case dispatch
    case cardDetail
    case workerLog
    case addComment
    case createCard
    case bulkAction
    case editCard
    case cardStatus
    case blockCard
    case unblockCard
    case addDependency
    case removeDependency
}

extension APIClient: KanbanDataClient {
    public func kanbanConfiguration() async throws -> KanbanConfiguration {
        try await kanbanJSON(endpoint: .kanbanConfig)
    }

    public func kanbanBoards() async throws -> KanbanBoardsResponse {
        try await kanbanJSON(endpoint: .kanbanBoards)
    }

    public func kanbanConfiguration(caching cache: ResponseCache.Entry?) async throws -> KanbanConfiguration {
        try await kanbanJSON(endpoint: .kanbanConfig, method: "GET", caching: cache)
    }

    public func kanbanBoards(caching cache: ResponseCache.Entry?) async throws -> KanbanBoardsResponse {
        try await kanbanJSON(endpoint: .kanbanBoards, method: "GET", caching: cache)
    }

    public func kanbanBoard(_ request: KanbanBoardRequest, caching cache: ResponseCache.Entry?) async throws -> KanbanBoardSnapshot {
        try await kanbanJSON(endpoint: .kanbanBoard(request), method: "GET", caching: cache)
    }

    public func updateKanbanConfiguration(laneByProfile: Bool) async throws -> KanbanConfiguration {
        try await kanbanJSON(endpoint: .kanbanConfig, method: "PATCH", body: KanbanConfigurationBody(laneByProfile: laneByProfile))
    }

    public func createKanbanBoard(_ request: KanbanCreateBoardRequest) async throws -> KanbanBoardMutationEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanCreateBoard,
            method: "POST",
            body: KanbanCreateBoardBody(request: request)
        )
    }

    public func editKanbanBoard(_ request: KanbanEditBoardRequest) async throws -> KanbanBoardMutationEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanEditBoard(request),
            method: "PATCH",
            body: KanbanEditBoardBody(request: request)
        )
    }

    public func archiveKanbanBoard(_ request: KanbanBoardMutationRequest) async throws -> KanbanBoardMutationEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanArchiveBoard(request),
            method: "DELETE"
        )
    }

    public func makeKanbanBoardActive(_ request: KanbanBoardMutationRequest) async throws -> KanbanBoardMutationEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanMakeBoardActive(request),
            method: "POST"
        )
    }

    public func dispatchKanban(_ request: KanbanDispatchRequest) async throws -> KanbanDispatchResult {
        let result: KanbanDispatchResult = try await kanbanJSON(
            endpoint: .kanbanDispatch(request),
            method: "POST"
        )
        guard result.hasKnownCategory else {
            throw KanbanDispatchResponseError.missingResultCategories
        }
        return result
    }

    public func kanbanBoard(_ request: KanbanBoardRequest) async throws -> KanbanBoardSnapshot {
        try await kanbanJSON(endpoint: .kanbanBoard(request))
    }

    public func kanbanStats(board: String) async throws -> KanbanStats {
        try await kanbanJSON(endpoint: .kanbanStats(board: board))
    }

    public func kanbanAssignees(board: String) async throws -> KanbanAssigneeHistory {
        try await kanbanJSON(endpoint: .kanbanAssignees(board: board))
    }

    public func kanbanEvents(_ request: KanbanEventsRequest) async throws -> KanbanEventsEnvelope {
        try await kanbanJSON(endpoint: .kanbanEvents(request))
    }

    public func kanbanCardDetail(_ request: KanbanCardDetailRequest) async throws -> KanbanCardDetailEnvelope {
        try await kanbanJSON(endpoint: .kanbanCardDetail(request))
    }

    public func kanbanWorkerLog(_ request: KanbanWorkerLogRequest) async throws -> KanbanWorkerLog {
        try await kanbanJSON(endpoint: .kanbanWorkerLog(request))
    }

    public func addKanbanComment(_ request: KanbanAddCommentRequest) async throws -> KanbanAddCommentResponse {
        try await kanbanJSON(
            endpoint: .kanbanAddComment(request),
            method: "POST",
            body: KanbanCommentBody(body: request.body)
        )
    }

    public func createKanbanCard(_ request: KanbanCreateCardRequest) async throws -> KanbanCardMutationEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanCreateCard(request),
            method: "POST",
            body: KanbanCreateCardBody(request: request)
        )
    }

    public func performKanbanBulkAction(_ request: KanbanBulkActionRequest) async throws -> KanbanBulkActionEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanBulkAction(request),
            method: "POST",
            body: KanbanBulkActionBody(request: request)
        )
    }

    public func editKanbanCard(_ request: KanbanEditCardRequest) async throws -> KanbanCardMutationEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanEditCard(request),
            method: "PATCH",
            body: KanbanEditCardBody(request: request)
        )
    }

    public func setKanbanCardStatus(_ request: KanbanCardStatusRequest) async throws -> KanbanCardMutationEnvelope {
        guard request.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() != "running" else {
            throw KanbanRequestError.runningStatusRequiresDispatcher
        }
        return try await kanbanJSON(
            endpoint: .kanbanCardStatus(request),
            method: "PATCH",
            body: KanbanStatusBody(status: request.status, confirmRunningExit: request.confirmRunningExit ? true : nil)
        )
    }

    public func blockKanbanCard(_ request: KanbanCardActionRequest) async throws -> KanbanCardMutationEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanBlockCard(request),
            method: "POST",
            body: KanbanActionBody(reason: request.reason, confirmRunningExit: request.confirmRunningExit ? true : nil)
        )
    }

    public func unblockKanbanCard(_ request: KanbanCardActionRequest) async throws -> KanbanCardMutationEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanUnblockCard(request),
            method: "POST",
            body: KanbanActionBody(reason: nil, confirmRunningExit: nil)
        )
    }

    public func addKanbanDependency(_ request: KanbanDependencyMutationRequest) async throws -> KanbanDependencyMutationEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanAddDependency(request),
            method: "POST",
            body: KanbanDependencyBody(request: request)
        )
    }

    public func removeKanbanDependency(_ request: KanbanDependencyMutationRequest) async throws -> KanbanDependencyMutationEnvelope {
        try await kanbanJSON(
            endpoint: .kanbanRemoveDependency(request),
            method: "POST",
            body: KanbanDependencyBody(request: request)
        )
    }

    private func kanbanJSON<Response: Decodable>(endpoint: Endpoint) async throws -> Response {
        try await kanbanJSON(endpoint: endpoint, method: "GET")
    }

    private func kanbanJSON<Response: Decodable>(
        endpoint: Endpoint,
        method: String,
        caching cache: ResponseCache.Entry? = nil
    ) async throws -> Response {
        let (data, response) = try await sendDataReturningResponse(
            endpoint: endpoint,
            method: method,
            encodedBody: nil
        )
        let contentType = response.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
        guard contentType.hasPrefix("application/json") else {
            throw KanbanResponseError.nonJSONContentType
        }
        let decoded = try decode(Response.self, from: data)
        cache?.save(data)
        return decoded
    }

    private func kanbanJSON<Response: Decodable, Body: Encodable>(
        endpoint: Endpoint,
        method: String,
        body: Body
    ) async throws -> Response {
        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase
        let encodedBody = try encoder.encode(body)
        let (data, response) = try await sendDataReturningResponse(
            endpoint: endpoint,
            method: method,
            encodedBody: encodedBody
        )
        let contentType = response.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
        guard contentType.hasPrefix("application/json") else {
            throw KanbanResponseError.nonJSONContentType
        }
        return try decode(Response.self, from: data)
    }
}

private struct KanbanConfigurationBody: Encodable {
    let laneByProfile: Bool
}

private struct KanbanCreateBoardBody: Encodable {
    let slug: String
    let name: String
    let description: String
    let icon: String
    let color: String

    init(request: KanbanCreateBoardRequest) {
        slug = request.slug
        name = request.name
        description = request.description
        icon = request.icon
        color = request.color
    }
}

private struct KanbanEditBoardBody: Encodable {
    let request: KanbanEditBoardRequest

    enum CodingKeys: CodingKey {
        case name, description, icon, color
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(request.name, forKey: .name)
        try container.encode(request.description, forKey: .description)
        try container.encode(request.icon, forKey: .icon)
        try container.encode(request.color, forKey: .color)
    }
}

private struct KanbanCommentBody: Encodable {
    let body: String
}

private struct KanbanBulkActionBody: Encodable {
    let request: KanbanBulkActionRequest

    enum CodingKeys: String, CodingKey {
        case ids, archive, status, assignee, priority
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(request.cardIDs, forKey: .ids)
        switch request.action {
        case let .changeStatus(status):
            try container.encode(status, forKey: .status)
        case let .assignProfile(profile):
            try container.encode(profile ?? "", forKey: .assignee)
        case let .setPriority(priority):
            try container.encode(priority, forKey: .priority)
        case .archiveCards:
            try container.encode(true, forKey: .archive)
        }
    }
}

public enum KanbanRequestError: Error, Equatable, Sendable {
    case runningStatusRequiresDispatcher
}

/// `confirmRunningExit` is sent only when the user confirmed leaving Running.
private struct KanbanStatusBody: Encodable {
    let status: String
    let confirmRunningExit: Bool?
}

private struct KanbanActionBody: Encodable {
    let reason: String?
    let confirmRunningExit: Bool?

    enum CodingKeys: CodingKey { case reason, confirmRunningExit }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(reason, forKey: .reason)
        try container.encodeIfPresent(confirmRunningExit, forKey: .confirmRunningExit)
    }
}

private struct KanbanDependencyBody: Encodable {
    let parentID: String
    let childID: String

    init(request: KanbanDependencyMutationRequest) {
        parentID = request.prerequisiteID
        childID = request.dependentID
    }
}

private struct KanbanCreateCardBody: Encodable {
    let title: String
    let body: String?
    let status: String
    let priority: Int?
    let assignee: String?
    let tenant: String?
    let workspaceKind: String
    let workspacePath: String?
    let skills: [String]?
    let maxRuntimeSeconds: Int?
    let parents: [String]?
    let idempotencyKey: String

    init(request: KanbanCreateCardRequest) {
        title = request.title
        body = request.body
        status = request.status
        priority = request.priority
        assignee = request.assignee
        tenant = request.tenant
        workspaceKind = request.workspaceKind
        workspacePath = request.workspacePath
        skills = request.skills
        maxRuntimeSeconds = request.maxRuntimeSeconds
        parents = request.prerequisiteID.map { [$0] }
        idempotencyKey = request.idempotencyKey
    }
}

private struct KanbanEditCardBody: Encodable {
    let request: KanbanEditCardRequest

    enum CodingKeys: String, CodingKey {
        case title, body, tenant, priority, assignee, status
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(request.title, forKey: .title)
        try container.encode(request.body, forKey: .body)
        try container.encode(request.priority, forKey: .priority)
        if let tenant = request.tenant {
            try container.encode(tenant, forKey: .tenant)
        } else {
            try container.encodeNil(forKey: .tenant)
        }
        if let assignee = request.assignee {
            try container.encode(assignee, forKey: .assignee)
        } else {
            try container.encodeNil(forKey: .assignee)
        }
        try container.encodeIfPresent(request.status, forKey: .status)
    }
}
