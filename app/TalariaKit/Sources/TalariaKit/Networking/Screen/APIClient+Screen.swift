import Foundation

enum ScreenLeaseAction: String, Encodable, Sendable {
    case acquire, release
}

protocol ScreenServing: Sendable {
    func screen(sessionID: String) async throws -> AgentScreen?
    func openScreen(viewID: String) async throws -> any RFBSocket
    func screenView(viewID: String) async throws -> AgentScreen
    func screenLease(viewID: String, action: ScreenLeaseAction) async throws -> AgentScreen
}

extension APIClient: ScreenServing {
    func screen(sessionID: String) async throws -> AgentScreen? {
        try await session(id: sessionID, includeMessages: false).session?.screen
    }

    func openScreen(viewID: String) throws -> any RFBSocket {
        let task = try openWebSocket(.screenStream(viewID: viewID))
        task.maximumMessageSize = 64 * 1024 * 1024
        task.resume()
        return NativeRFBSocket(task: task)
    }

    func screenView(viewID: String) async throws -> AgentScreen {
        try await send(endpoint: .screenView(viewID: viewID), method: "GET", body: Optional<EmptyBody>.none, timeout: 10)
    }

    func screenLease(viewID: String, action: ScreenLeaseAction) async throws -> AgentScreen {
        struct Lease: Encodable {
            let viewId: String
            let action: ScreenLeaseAction
        }
        return try await send(endpoint: .screenLease, method: "POST", body: Lease(viewId: viewID, action: action), timeout: 10)
    }
}
