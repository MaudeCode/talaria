import XCTest
@testable import TalariaKit

final class APIClientSessionDetailTests: APIClientTestCase {
    func testServerReasoningVisibilityAndOlderServerFallback() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appendingPathComponent("contracts/fixtures/reasoning-display.json"))
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let fixtures = try decoder.decode([String: SessionDetail].self, from: data)
        XCTAssertEqual(fixtures["hidden"]?.showReasoning, false)
        XCTAssertEqual(fixtures["hidden"]?.messages?.first?.reasoning, "")
        let merged = ChatViewModel.mergingLoadedMessages(
            try XCTUnwrap(fixtures["hidden"]?.messages),
            withCachedLocalOptimisticMessages: try XCTUnwrap(fixtures["shown"]?.messages)
        )
        XCTAssertEqual(merged.first?.reasoning, "")
        XCTAssertEqual(merged.first?.reasoningTitles, [])
        XCTAssertEqual(fixtures["hidden"]?.messages?.first?.content, "Public answer")
        XCTAssertEqual(fixtures["shown"]?.showReasoning, true)
        XCTAssertEqual(fixtures["shown"]?.messages?.first?.reasoning, "Synthetic thought")
        XCTAssertNil(fixtures["legacy"]?.showReasoning)
        XCTAssertEqual(fixtures["legacy"]?.messages?.first?.reasoning, "Synthetic thought")
    }

    /// TAL-1484: the first unread row decodes from the server's field; a null and a field an older server never sends
    /// both decode as nothing new.
    func testUnreadFromMessageDecodesTheNamedRowAndTreatsNullOrAbsentAsNothingNew() throws {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("unread-from-message")) as? [String: Any])
        let session = try XCTUnwrap(fixture["session"] as? [String: Any])
        let named = try XCTUnwrap(session["unread_from_message_id"] as? String)
        var null = session
        null["unread_from_message_id"] = NSNull()
        var absent = session
        absent.removeValue(forKey: "unread_from_message_id")
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let rows: [(name: String, session: [String: Any], expected: String?)] = [
            ("named", session, named), ("null", null, nil), ("absent", absent, nil),
        ]
        for row in rows {
            let detail = try decoder.decode(SessionDetail.self, from: JSONSerialization.data(withJSONObject: row.session))
            XCTAssertEqual(detail.unreadFromMessageId, row.expected, row.name)
        }
    }
}
