import XCTest
@testable import TalariaKit

/// The server's chats as CarPlay lists and continues them (TAL-2269).
@MainActor
final class CarPlayServerChatsTests: APIClientTestCase {
    /// A CLI row the server marks `access_provisional` opens locked until its detail answers; Chats reads that detail
    /// before Talk mode starts, so the first spoken turn is not refused as read-only.
    func testChatsListsServerOrderAndContinuesAProvisionalChatOnceItsAccessIsVerified() async throws {
        let client = makeClient { request in
            if request.url?.path == "/api/session" {
                return apiTestJSONResponse(#"""
                {"session": {"session_id": "cli-1", "title": "CLI chat", "is_cli_session": true, "read_only": false,
                 "messages": []}}
                """#, for: request)
            }
            return apiTestJSONResponse(#"""
            {"sessions": [
              {"session_id": "cli-1", "title": "CLI chat", "is_cli_session": true, "access_provisional": true},
              {"session_id": "web-2", "title": "Trip plan"}
            ]}
            """#, for: request)
        }
        let server = Self.defaultServerURL
        let list = SessionListViewModel(server: server, client: client)
        let source = CarPlayServerChats(
            signedInServer: { server },
            makeList: { _ in list },
            makeChat: { ChatViewModel(session: $0, server: $1, client: client, sessionListOwner: $2) },
            defaults: .ephemeral("carplay-server-chats")
        )

        let rows = try await source.chats()
        XCTAssertEqual(rows, [CarPlayChatRow(id: "cli-1", title: "CLI chat"), CarPlayChatRow(id: "web-2", title: "Trip plan")])

        let opened = await source.chat(id: "cli-1")
        let chat = try XCTUnwrap(opened?.conversation as? ChatViewModel)
        XCTAssertFalse(chat.isVerifyingSessionAccess)
        XCTAssertFalse(chat.isComposerReadOnly)
        XCTAssertEqual(chat.talkSessionID, "cli-1")
    }
}
