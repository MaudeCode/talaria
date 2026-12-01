import XCTest
import SwiftData
@testable import TalariaKit

final class ChatMessageReactionTests: XCTestCase {
    func testAnotherViewersReactionChangesTheNativeTranscriptRow() throws {
        var row = try ReactionFixture().message
        let decoder = APIClient.responseDecoder()
        let reacted = try decoder.decode(ChatMessage.self, from: JSONSerialization.data(withJSONObject: row))
        var view = try XCTUnwrap(row["reaction_view"] as? [String: Any])
        var state = try XCTUnwrap(view["state"] as? [String: Any])
        var items = try XCTUnwrap(state["items"] as? [[String: Any]])
        let otherViewer = try XCTUnwrap(items.firstIndex { $0["mine"] as? Bool == false })
        items[otherViewer]["count"] = 2
        state["items"] = items
        view["state"] = state
        row["reaction_view"] = view
        let updated = try decoder.decode(ChatMessage.self, from: JSONSerialization.data(withJSONObject: row))

        XCTAssertNotEqual(reacted, updated, "A reaction-only change must invalidate this transcript row")
    }

    @MainActor
    func testCacheRestoresOnlyConfirmedReactionsForItsProfile() throws {
        let container = try ModelContainer(for: CachedSession.self, CachedMessage.self,
                                           configurations: ModelConfiguration(isStoredInMemoryOnly: true))
        let context = container.mainContext
        let server = try XCTUnwrap(URL(string: "https://fixture.example"))
        let data = try JSONSerialization.data(withJSONObject: ReactionFixture().message)
        let message = try APIClient.responseDecoder().decode(ChatMessage.self, from: data)
        let view = try XCTUnwrap(message.reactionView)

        try CacheStore.cacheMessages([message], serverURL: server, sessionID: "fixture-session", in: context, reactionProfile: "work")
        let work = try CacheStore.cachedMessages(serverURL: server, sessionID: "fixture-session", in: context, reactionProfile: "work")
        XCTAssertEqual(work.first?.reactionView?.state, view.state)
        XCTAssertEqual(work.first?.reactionView?.actions, [])
        let personal = try CacheStore.cachedMessages(serverURL: server, sessionID: "fixture-session", in: context, reactionProfile: "personal")
        XCTAssertEqual(personal.first?.content, message.content)
        XCTAssertNil(personal.first?.reactionView)
    }
}

struct ReactionFixture {
    let message: [String: Any]

    init() throws {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("web-reactions")) as? [String: Any])
        message = try XCTUnwrap(fixture["message"] as? [String: Any])
    }

    func session(attachment: String, selected: Bool = true, profile: String = "default", supported: Bool = true,
                 activeStreamID: String? = nil, rowID: Int = 42, offset: Int = 0) throws -> String {
        var row = message
        row["message_id"] = "owner-answer-\(rowID)"
        row["row_id"] = rowID
        var view = try XCTUnwrap(row["reaction_view"] as? [String: Any])
        view["row_id"] = rowID
        var actions = try XCTUnwrap(view["actions"] as? [[String: Any]])
        if !selected {
            let original = try XCTUnwrap(view["state"])
            let toggle = try XCTUnwrap(actions.firstIndex { ($0["emoji"] as? String) == "👍" })
            view["state"] = actions[toggle]["result"]
            actions[toggle]["result"] = original
            actions.removeAll { $0["emoji"] is NSNull }
        }
        view["actions"] = supported ? actions : []
        row["reaction_view"] = view
        let rows = String(decoding: try JSONSerialization.data(withJSONObject: [row]), as: UTF8.self)
        let stream = activeStreamID.map { #", "active_stream_id":"\#($0)", "is_streaming":true"# } ?? ""
        return #"{"session_id":"session-abc","profile":"\#(profile)","read_only":true,"owner_attachment":\#(attachment),"messages":\#(rows),"_messages_offset":\#(offset)\#(stream)}"#
    }
}
