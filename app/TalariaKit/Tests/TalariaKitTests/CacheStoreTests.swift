import CoreSpotlight
import SwiftData
import XCTest
@testable import TalariaKit

@MainActor
final class CacheStoreTests: XCTestCase {
    func testSpotlightIndexesOnlyChangedVisibleChatMetadata() async throws {
        let context = try makeContext()
        let index = RecordingSessionSpotlightIndex()
        let defaults = UserDefaults.ephemeral("SpotlightDiff")
        let indexer = SessionSpotlightIndexer(index: index, defaults: defaults)
        CacheStore.useSpotlight(indexer, in: context.container)
        let server = URL(string: "https://spotlight.test")!
        let name = "Release planning"
        let initial = try XCTUnwrap(decodeSessions("""
        {"sessions":[
          {"session_id":"rename","title":"Day one","project_name":"\(name)","updated_at":1770000000,"match_preview":"private excerpt"},
          {"session_id":"remove","title":"Remove me"},
          {"session_id":"keep","title":"Keep me"},
          {"session_id":"archived","title":"Already archived","archived":true}
        ]}
        """).sessions)

        try CacheStore.cacheSessions(initial, serverURL: server, in: context)
        await indexer.waitForPendingWrites()
        XCTAssertEqual(index.upserts.count, 3)
        let renameLink = try XCTUnwrap(TalariaDeepLink.sessionURL(sessionID: "rename", publisherID: server.absoluteString))
        let item = try XCTUnwrap(index.upserts.first { $0.uniqueIdentifier == renameLink.absoluteString })
        XCTAssertEqual(item.domainIdentifier, server.absoluteString)
        XCTAssertEqual(item.attributeSet.title, "Day one")
        XCTAssertEqual(item.attributeSet.contentDescription, name)
        XCTAssertEqual(item.attributeSet.contentModificationDate, Date(timeIntervalSince1970: 1_770_000_000))
        XCTAssertNil(item.attributeSet.textContent)

        index.upserts.removeAll()
        let relaunchedIndexer = SessionSpotlightIndexer(index: index, defaults: defaults)
        CacheStore.useSpotlight(relaunchedIndexer, in: context.container)
        let refreshed = [initial[0].replacingTitle(with: "Day two"), initial[2]]
        try CacheStore.cacheSessions(refreshed, serverURL: server, in: context)
        try CacheStore.cacheSessions(refreshed, serverURL: server, in: context)
        await relaunchedIndexer.waitForPendingWrites()
        XCTAssertEqual(index.upserts.map(\.uniqueIdentifier), [renameLink.absoluteString])
        XCTAssertEqual(index.upserts.map(\.attributeSet.title), ["Day two"])
        XCTAssertEqual(index.deletedItems.compactMap { URL(string: $0).flatMap(TalariaDeepLink.sessionID(from:)) }, ["remove"])
    }

    func testSpotlightRemovesAnArchivedChatAndClearsOnlyTheSignedOutServerDomain() async throws {
        let context = try makeContext()
        let index = RecordingSessionSpotlightIndex()
        let indexer = SessionSpotlightIndexer(index: index, defaults: .ephemeral("SpotlightRemoval"))
        CacheStore.useSpotlight(indexer, in: context.container)
        let server = URL(string: "https://spotlight.test")!
        let other = URL(string: "https://other-spotlight.test")!
        let chat = SessionSummary(sessionId: "chat", title: "Same session ID on each server")
        for url in [server, other] {
            try CacheStore.cacheSessions([chat], serverURL: url, in: context)
        }
        try CacheStore.cacheSession(SessionSummary(sessionId: "chat", archived: true), serverURL: server, in: context)
        try CacheStore.clearCache(for: other, in: context)
        await indexer.waitForPendingWrites()

        XCTAssertEqual(index.deletedItems, [TalariaDeepLink.sessionURL(sessionID: "chat", publisherID: server.absoluteString)?.absoluteString])
        XCTAssertEqual(index.deletedDomains, [other.absoluteString])
    }

    func testSpotlightExcludesServersWithCredentialsInTheirURLs() async throws {
        let context = try makeContext()
        let index = RecordingSessionSpotlightIndex()
        let indexer = SessionSpotlightIndexer(index: index, defaults: .ephemeral("SpotlightCredentials"))
        CacheStore.useSpotlight(indexer, in: context.container)
        let allowed = URL(string: "https://spotlight.test")!
        let excluded = URL(string: "https://fixture-user:fixture-password@spotlight.test")!
        let chat = SessionSummary(sessionId: "chat", title: "Fixture chat")
        for url in [allowed, excluded] {
            try CacheStore.cacheSessions([chat], serverURL: url, in: context)
        }
        await indexer.waitForPendingWrites()

        XCTAssertEqual(index.upserts.map(\.domainIdentifier), [allowed.absoluteString])
    }

    func testServerActivityProvenanceSurvivesWireDecodingAndOfflineCache() throws {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        let data = try Data(contentsOf: root.appendingPathComponent("contracts/fixtures/talaria-activities.json"))
        let decoder = APIClient.responseDecoder()
        let messages = try XCTUnwrap(decoder.decode([String: [ChatMessage]].self, from: data)["messages"])
        XCTAssertEqual(messages.map { $0.talariaActivity?.origin }, ["talaria", "talaria", "peer_agent"])
        XCTAssertEqual(messages[1].talariaActivity?.kind, "future_event")
        XCTAssertEqual(messages[2].talariaActivity?.sender?.sessionId, "synthetic-reviewer")
        let context = try makeContext()
        let server = URL(string: "https://activity.test")!
        try CacheStore.cacheMessages(messages, serverURL: server, sessionID: "activity", in: context)
        let restored = try CacheStore.cachedTranscriptWindow(serverURL: server, sessionID: "activity", in: context).messages
        XCTAssertEqual(restored, messages)
        let malformed = try decoder.decode(ChatMessage.self, from: Data(#"{"role":"user","content":"Quoted ordinary text","_talaria_activity":{"version":2,"origin":"talaria","id":"bad","kind":"future","summary":"Wrong version"}}"#.utf8))
        XCTAssertNil(malformed.talariaActivity)
        XCTAssertEqual(malformed.content, "Quoted ordinary text")
    }

    func testRunStatusCachePreservesServerFieldsAndClearsWithoutCrossingServers() throws {
        let context = try makeContext()
        let server = URL(string: "https://local.test")!
        let other = URL(string: "https://other.test")!
        let session = SessionSummary(sessionId: "local")
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let status = try decoder.decode(RunStatus.self, from: Data(#"{"phase":"prompt_reading","progress_percent":42}"#.utf8))
        for url in [server, other] {
            try CacheStore.cacheSessions([session], serverURL: url, in: context)
            try CacheStore.cacheRunStatus(status, serverURL: url, sessionID: "local", in: context)
        }
        XCTAssertEqual(try CacheStore.cachedRunStatus(serverURL: server, sessionID: "local", in: context), status)
        try CacheStore.cacheSessions([session], serverURL: server, in: context)
        XCTAssertEqual(try CacheStore.cachedRunStatus(serverURL: server, sessionID: "local", in: context), status)
        try CacheStore.cacheRunStatus(nil, serverURL: server, sessionID: "local", in: context)
        XCTAssertNil(try CacheStore.cachedRunStatus(serverURL: server, sessionID: "local", in: context))
        XCTAssertEqual(try CacheStore.cachedRunStatus(serverURL: other, sessionID: "local", in: context), status)
        XCTAssertNil(try CacheStore.cachedRunStatus(serverURL: other, sessionID: "local", in: context, now: Date().addingTimeInterval(CachePolicy.ttl + 1)))
    }

    func testRecentTranscriptMetadataSurvivesListRefreshWithoutInventingAListRow() throws {
        let context = try makeContext()
        let server = URL(string: "https://recent.test")!
        let time = Date()
        let messages = (0..<100).map { ChatMessage(role: "user", content: "Message \($0)", timestamp: nil, messageId: "m-\($0)") }
        try CacheStore.cacheMessages(messages, serverURL: server, sessionID: "recent", in: context,
                                     messagesOffset: 200, hasOlderMessages: true, cachedAt: time)
        XCTAssertTrue(try CacheStore.cachedSessions(serverURL: server, in: context, now: time).isEmpty)
        try CacheStore.cacheSessions([SessionSummary(sessionId: "recent", title: "Listed by server")], serverURL: server, in: context, cachedAt: time)
        let window = try CacheStore.cachedTranscriptWindow(serverURL: server, sessionID: "recent", in: context, now: time)
        XCTAssertEqual(window.messages, messages)
        XCTAssertEqual(window.messagesOffset, 200)
        XCTAssertTrue(window.hasOlderMessages)
        XCTAssertEqual(try CacheStore.cachedSessions(serverURL: server, in: context, now: time).first?.title, "Listed by server")
        try CacheStore.cacheSessions([], serverURL: server, in: context, cachedAt: time)
        XCTAssertTrue(try CacheStore.cachedSessions(serverURL: server, in: context, now: time).isEmpty)
        XCTAssertEqual(try CacheStore.cachedTranscriptWindow(serverURL: server, sessionID: "recent", in: context, now: time).messagesOffset, 200)
    }

    func testRecentTranscriptExpiryDeletionAndServerIsolation() throws {
        let context = try makeContext()
        let server = URL(string: "https://recent.test")!
        let other = URL(string: "https://other.test")!
        let time = Date()
        let messages = [ChatMessage(role: "assistant", content: "Saved", timestamp: nil, messageId: "saved")]
        for url in [server, other] {
            try CacheStore.cacheMessages(messages, serverURL: url, sessionID: "recent", in: context,
                                         messagesOffset: 200, hasOlderMessages: true, cachedAt: time)
        }
        let expired = try CacheStore.cachedTranscriptWindow(serverURL: server, sessionID: "recent", in: context, now: time.addingTimeInterval(CachePolicy.ttl + 1))
        XCTAssertTrue(expired.messages.isEmpty)
        XCTAssertNil(expired.recentMessagesOffset)
        try CacheStore.clearCache(for: server, sessionIDs: ["recent"], in: context)
        let deleted = try CacheStore.cachedTranscriptWindow(serverURL: server, sessionID: "recent", in: context, now: time)
        XCTAssertTrue(deleted.messages.isEmpty)
        XCTAssertNil(deleted.recentMessagesOffset)
        let kept = try CacheStore.cachedTranscriptWindow(serverURL: other, sessionID: "recent", in: context, now: time)
        XCTAssertEqual(kept.messagesOffset, 200)
        try CacheStore.clearCache(for: other, in: context)
        XCTAssertTrue(try CacheStore.cachedTranscriptWindow(serverURL: other, sessionID: "recent", in: context, now: time).messages.isEmpty)
    }

    func testEvictingPartOfARecentTranscriptInvalidatesItsMetadataAndUsesBoundedFallback() throws {
        let context = try makeContext()
        let server = URL(string: "https://recent.test")!
        let time = Date()
        let messages = (0...CachePolicy.maxMessages).map { ChatMessage(role: "user", content: "Message \($0)", timestamp: nil, messageId: "m-\($0)") }
        try CacheStore.cacheMessages(messages, serverURL: server, sessionID: "recent", in: context,
                                     messagesOffset: 200, hasOlderMessages: true, cachedAt: time)
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<CachedMessage>()), CachePolicy.maxMessages)
        let row = try XCTUnwrap(context.fetch(FetchDescriptor<CachedSession>()).first)
        XCTAssertNil(row.recentMessagesOffset)
        XCTAssertNil(row.recentMessagesCount)
        let fallback = try CacheStore.cachedTranscriptWindow(serverURL: server, sessionID: "recent", in: context, now: time)
        XCTAssertEqual(fallback.messages.count, 50)
        XCTAssertNil(fallback.recentMessagesOffset)
        XCTAssertEqual(fallback.messagesOffset, 0)
    }

    func testIncompleteOrLegacyTranscriptCannotReuseCompleteWindowMetadata() throws {
        let context = try makeContext()
        let server = URL(string: "https://recent.test")!
        let messages = (0..<100).map { ChatMessage(role: "user", content: "Message \($0)", timestamp: nil, messageId: "m-\($0)") }
        try CacheStore.cacheMessages(messages, serverURL: server, sessionID: "recent", in: context,
                                     messagesOffset: 200, hasOlderMessages: true)
        let first = try XCTUnwrap(context.fetch(FetchDescriptor<CachedMessage>()).first)
        context.delete(first)
        try context.save()
        let incomplete = try CacheStore.cachedTranscriptWindow(serverURL: server, sessionID: "recent", in: context)
        XCTAssertEqual(incomplete.messages.count, 50)
        XCTAssertNil(incomplete.recentMessagesOffset)
        try CacheStore.cacheMessages(messages, serverURL: server, sessionID: "recent", in: context)
        let legacy = try CacheStore.cachedTranscriptWindow(serverURL: server, sessionID: "recent", in: context)
        XCTAssertEqual(legacy.messages.count, 50)
        XCTAssertNil(legacy.recentMessagesOffset)
    }

    func testSearchHitIndexRoundTripsThroughTheSessionCache() throws {
        let context = try makeContext()
        let server = URL(string: "https://example.test")!
        let hit = SessionSummary(sessionId: "cached-hit", matchMessageIdx: 184)
        try CacheStore.cacheSessions([hit], serverURL: server, in: context)
        let rows = try CacheStore.cachedSessions(serverURL: server, in: ModelContext(context.container))
        XCTAssertEqual(try XCTUnwrap(rows.first).matchMessageIdx, 184)
    }

    func testCacheSessionsWritesVisibleSessionsAndRemovesStaleEntries() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let firstCachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let secondCachedAt = Date(timeIntervalSince1970: 1_770_000_100)

        let firstResponse = try decodeSessions("""
        {
          "sessions": [
            {"session_id": "keep", "title": "Planning", "last_message_at": 1770000000, "archived": false},
            {"session_id": "stale", "title": "Old thread", "last_message_at": 1760000000, "archived": false},
            {"session_id": "archived", "title": "Archived thread", "archived": true},
            {"title": "Missing ID", "archived": false}
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(firstResponse.sessions),
            serverURL: serverURL,
            in: context,
            cachedAt: firstCachedAt
        )

        var cachedSessions = try fetchCachedSessions(in: context)
        XCTAssertEqual(cachedSessions.map(\.sessionID).sorted(), ["keep", "stale"])
        XCTAssertEqual(cachedSessions.first(where: { $0.sessionID == "keep" })?.expiresAt, firstCachedAt.addingTimeInterval(CachePolicy.ttl))

        let secondResponse = try decodeSessions("""
        {
          "sessions": [
            {"session_id": "keep", "title": "Updated planning", "last_message_at": 1770000100, "archived": false},
            {"session_id": "new", "title": "New thread", "last_message_at": 1770000200, "archived": false}
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(secondResponse.sessions),
            serverURL: serverURL,
            in: context,
            cachedAt: secondCachedAt
        )

        cachedSessions = try fetchCachedSessions(in: context)
        XCTAssertEqual(cachedSessions.map(\.sessionID).sorted(), ["keep", "new"])

        let updatedSession = try XCTUnwrap(cachedSessions.first { $0.sessionID == "keep" })
        XCTAssertEqual(updatedSession.summary?.title, "Updated planning")
        XCTAssertEqual(updatedSession.summary?.lastMessageAt, 1_770_000_100)
        XCTAssertEqual(updatedSession.cachedAt, secondCachedAt)
        XCTAssertEqual(updatedSession.expiresAt, secondCachedAt.addingTimeInterval(CachePolicy.ttl))
    }

    func testCachedSessionsPreserveSubagentClassificationAndReadOnlySafety() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let now = cachedAt.addingTimeInterval(60)
        let response = try decodeSessions("""
        {
          "sessions": [
            {
              "session_id": "subagent-child",
              "title": "Delegated research",
              "source_tag": "subagent",
              "raw_source": "subagent",
              "session_source": "other",
              "source_label": "Subagent",
              "source_kind": "subagent",
              "parent_session_id": "parent-1",
              "relationship_type": "child_session",
              "read_only": true,
              "archived": false
            }
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(response.sessions),
            serverURL: serverURL,
            in: context,
            cachedAt: cachedAt
        )

        let cached = try XCTUnwrap(
            CacheStore.cachedSessions(serverURL: serverURL, in: context, now: now).first
        )
        XCTAssertEqual(cached.rawSource, "subagent")
        XCTAssertEqual(cached.parentSessionId, "parent-1")
        XCTAssertEqual(cached.relationshipType, "child_session")
        XCTAssertTrue(cached.isDelegatedSubagentSession)
        XCTAssertTrue(cached.isSessionReadOnly)
        XCTAssertFalse(AutomatedSessionVisibility(showsCron: true, showsCli: true).shows(cached))
        XCTAssertTrue(AutomatedSessionVisibility.showAll.shows(cached))
    }

    func testCachedSessionsPreserveExternalSourceAndReadOnlyMetadata() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let now = cachedAt.addingTimeInterval(60)
        let response = try decodeSessions("""
        {
          "sessions": [
            {
              "session_id": "telegram-1",
              "title": "Telegram thread",
              "is_cli_session": true,
              "session_source": "messaging",
              "raw_source": "telegram",
              "source_label": "Telegram",
              "source_kind": "messaging",
              "read_only": true,
              "access_provisional": true,
              "archived": false
            },
            {
              "session_id": "webui-1",
              "title": "Browser chat",
              "is_cli_session": true,
              "session_source": "webui",
              "source_kind": "webui",
              "access_provisional": false,
              "archived": false
            }
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(response.sessions),
            serverURL: serverURL,
            in: context,
            cachedAt: cachedAt
        )

        let cached = try CacheStore.cachedSessions(serverURL: serverURL, in: context, now: now)
        let messaging = try XCTUnwrap(cached.first(where: { $0.sessionId == "telegram-1" }))
        let webUI = try XCTUnwrap(cached.first(where: { $0.sessionId == "webui-1" }))

        XCTAssertEqual(messaging.sessionSource, "messaging")
        XCTAssertEqual(messaging.sourceLabel, "Telegram")
        // TAL-2508: a cached row keeps the server's provisional-access flag, so an offline open stays locked.
        XCTAssertEqual(messaging.accessProvisional, true)
        XCTAssertTrue(messaging.isSessionReadOnly)
        XCTAssertEqual(webUI.accessProvisional, false)
    }

    /// TAL-3028: a row an older build cached in a shape the strict decoders no longer read drops that row's value until
    /// the next fetch; the load neither throws nor loses the rows around it.
    func testCacheRowsAnOlderBuildWroteThatNoLongerDecodeLeaveTheRestOfTheLoad() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let now = cachedAt.addingTimeInterval(60)
        try CacheStore.cacheSessions(
            [SessionSummary(sessionId: "old", title: "Old"), SessionSummary(sessionId: "new", title: "New")],
            serverURL: serverURL,
            in: context,
            cachedAt: cachedAt
        )
        try CacheStore.cacheMessages(
            [ChatMessage(role: "assistant", content: "Done.", timestamp: 1_770_000_001, messageId: "m1")],
            serverURL: serverURL,
            sessionID: "new",
            in: context,
            cachedAt: cachedAt
        )
        let oldSession = try XCTUnwrap(fetchCachedSessions(in: context).first { $0.sessionID == "old" })
        oldSession.summaryData = Data(#"{"sessionId": 42, "title": "Old"}"#.utf8)
        let message = try XCTUnwrap(fetchCachedMessages(in: context).first)
        message.activitySceneData = Data(#"{"version": "activity_scene_v1", "turnDuration": "12.5"}"#.utf8)
        message.backgroundUpdateData = Data(#"{"lines": [{"kind": "agent"}]}"#.utf8)

        let sessions = try CacheStore.cachedSessions(serverURL: serverURL, in: context, now: now)
        let messages = try CacheStore.cachedMessages(serverURL: serverURL, sessionID: "new", in: context, now: now)

        XCTAssertEqual(sessions.map(\.sessionId), ["new"])
        XCTAssertEqual(messages.map(\.content), ["Done."])
        XCTAssertNil(messages.first?.activityScene)
        XCTAssertNil(messages.first?.backgroundUpdate)
    }

    func testCachedSessionsPreserveClaudeCodeClassificationAndVisibility() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let response = try decodeSessions("""
        {
          "sessions": [
            {
              "session_id": "claude-code",
              "title": "Imported transcript",
              "source_tag": "claude_code",
              "raw_source": "claude_code",
              "source_kind": "claude_code",
              "is_cli_session": true,
              "read_only": true,
              "archived": false
            },
            {
              "session_id": "ordinary-cli",
              "title": "Terminal chat",
              "source_tag": "cli",
              "source_kind": "cli",
              "is_cli_session": true,
              "archived": false
            }
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(response.sessions),
            serverURL: serverURL,
            in: context,
            cachedAt: cachedAt
        )

        let cached = try CacheStore.cachedSessions(
            serverURL: serverURL,
            in: context,
            now: cachedAt.addingTimeInterval(60)
        )
        let hidden = AutomatedSessionVisibility(
            showsCron: true,
            showsCli: true,
            showsClaudeCode: false
        )

        XCTAssertTrue(try XCTUnwrap(cached.first { $0.sessionId == "claude-code" }).isClaudeCodeSession)
        XCTAssertEqual(cached.filter(hidden.shows).compactMap(\.sessionId), ["ordinary-cli"])
    }

    func testCacheMessagesWritesLoadedWindowAndRemovesStaleMessages() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let firstCachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let secondCachedAt = Date(timeIntervalSince1970: 1_770_000_100)
        let firstMessages = [
            ChatMessage(
                role: "user",
                content: "Hello",
                timestamp: 1_770_000_000,
                messageId: "m1"
            ),
            ChatMessage(
                role: "assistant",
                content: "Hi",
                timestamp: 1_770_000_001,
                messageId: "m2",
                reasoning: "Greet the user.",
                turnDuration: 532
            )
        ]

        try CacheStore.cacheMessages(
            firstMessages,
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            cachedAt: firstCachedAt
        )

        var cachedMessages = try fetchCachedMessages(in: context)
        XCTAssertEqual(cachedMessages.compactMap(\.messageId).sorted(), ["m1", "m2"])
        XCTAssertEqual(cachedMessages.first(where: { $0.messageId == "m2" })?.reasoning, "Greet the user.")
        XCTAssertEqual(cachedMessages.first(where: { $0.messageId == "m2" })?.turnDuration, 532)
        XCTAssertEqual(cachedMessages.first(where: { $0.messageId == "m1" })?.expiresAt, firstCachedAt.addingTimeInterval(CachePolicy.ttl))

        let secondMessages = [
            ChatMessage(
                role: "assistant",
                content: "Updated hi",
                timestamp: 1_770_000_002,
                messageId: "m2",
                reasoning: "Updated reasoning."
            ),
            ChatMessage(
                role: "user",
                content: "Next",
                timestamp: 1_770_000_003,
                messageId: "m3"
            )
        ]

        try CacheStore.cacheMessages(
            secondMessages,
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            cachedAt: secondCachedAt
        )

        cachedMessages = try fetchCachedMessages(in: context)
        XCTAssertEqual(cachedMessages.compactMap(\.messageId).sorted(), ["m2", "m3"])

        let updatedMessage = try XCTUnwrap(cachedMessages.first { $0.messageId == "m2" })
        XCTAssertEqual(updatedMessage.content, "Updated hi")
        XCTAssertEqual(updatedMessage.sortIndex, 0)
        XCTAssertEqual(updatedMessage.cachedAt, secondCachedAt)
        XCTAssertEqual(updatedMessage.expiresAt, secondCachedAt.addingTimeInterval(CachePolicy.ttl))
    }

    /// A cached paint offers the server's row actions, not a client guess from `read_only` (TAL-723).
    func testCachedSessionsKeepTheServerRowActionGates() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let rows = try XCTUnwrap(decodeSessions("""
        {
          "sessions": [
            {"session_id": "cli-import", "is_cli_session": true, "read_only": true,
             "can_pin": true, "can_archive": true, "can_delete": false, "can_duplicate": false, "can_branch": false},
            {"session_id": "writable", "read_only": false,
             "can_pin": true, "can_archive": true, "can_delete": true, "can_duplicate": true, "can_branch": true},
            {"session_id": "subagent", "source_kind": "subagent", "parent_session_id": "parent-1", "read_only": false,
             "can_pin": false, "can_archive": false, "can_delete": false, "can_duplicate": false, "can_branch": false}
          ]
        }
        """).sessions)

        try CacheStore.cacheSessions(rows, serverURL: serverURL, in: context, cachedAt: cachedAt)
        let cached = try CacheStore.cachedSessions(serverURL: serverURL, in: context, now: cachedAt.addingTimeInterval(60))

        func gates(_ session: SessionSummary) -> [Bool?] {
            [session.canPin, session.canArchive, session.canDelete, session.canDuplicate, session.canBranch]
        }
        XCTAssertEqual(cached.map(gates), rows.map(gates))

        let cliImport = try XCTUnwrap(cached.first { $0.sessionId == "cli-import" })
        XCTAssertTrue(SessionRowActionPolicy.canPin(cliImport))
        XCTAssertTrue(SessionRowActionPolicy.canArchive(cliImport))
        let subagent = try XCTUnwrap(cached.first { $0.sessionId == "subagent" })
        XCTAssertFalse(try makeChatViewModel(session: subagent, server: serverURL).canBranch)
    }

    /// TAL-2959: the cache keeps the server's row as one JSON column, so every field round-trips except the
    /// live-only ones `cachedRow` clears.
    func testACachedRowRoundTripsEveryFieldTheCacheKeeps() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("web-session")) as? [String: Any])
        var row = try XCTUnwrap((fixture["session_list"] as? [String: Any])?["sessions"] as? [[String: Any]]).first ?? [:]
        row.merge([
            "workspace": "/srv/fixture", "workspace_name": "Fixture", "place_label": "Fixture place", "model": "fixture-model",
            "archived": false, "model_provider": "fixture-provider", "model_option_id": "fixture-option", "message_count": 7, "project_id": "project-1",
            "project_name": "Fixture project", "profile": "fixture", "input_tokens": 11, "output_tokens": 12, "estimated_cost": 0.5,
            "active_stream_id": "stream-1", "user_message_count": 3, "pending_started_at": 1_789_100_001, "worktree_path": "/srv/tree",
            "source_tag": "tag", "raw_source": "raw", "session_source": "source", "source_label": "Label", "parent_session_id": "parent",
            "relationship_type": "branch", "match_type": "content", "match_preview": "preview", "match_message_idx": 4,
            "attention": ["kind": "approval", "count": 1], "source_display_id": "cli", "visibility_setting": "show_cli_sessions",
        ]) { _, new in new }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let decoded = try decoder.decode(SessionSummary.self, from: JSONSerialization.data(withJSONObject: row))
        let stored = decoded.replacingTitle(with: try XCTUnwrap(decoded.title), searchTitle: "Fixture search")
        func nilFields(_ session: SessionSummary) -> [String] {
            Mirror(reflecting: session).children.compactMap { child in
                let value = Mirror(reflecting: child.value)
                return value.displayStyle == .optional && value.children.isEmpty ? child.label : nil
            }
        }
        XCTAssertEqual(nilFields(stored), [], "The fixture row sets every optional field")

        // An explicit null place hides the subtitle; the cached row must not fall back to the workspace label.
        let hiddenPlace = SessionSummary(sessionId: "hidden-place", workspaceName: "Fixture")
        try CacheStore.cacheSessions([stored, hiddenPlace], serverURL: serverURL, in: context)

        let cached = try CacheStore.cachedSessions(serverURL: serverURL, in: context)
        XCTAssertEqual(cached, [stored.cachedRow, hiddenPlace])
        XCTAssertEqual(
            Set(nilFields(cached[0])),
            ["searchTitle", "modelOptionID", "projectName", "matchType", "matchPreview", "attention"]
        )
    }

    /// A prompt waiting on the user is live state: a cached row shows no Approval or Input (TAL-760).
    func testACachedRowShowsNoAttention() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let waiting = SessionSummary(sessionId: "waiting", isStreaming: true, attention: SessionAttention(kind: .approval, count: 1))
        XCTAssertEqual(SessionRowPresentation.attention(for: waiting), .approval)
        try CacheStore.cacheSessions([waiting], serverURL: serverURL, in: context, cachedAt: cachedAt)

        let cached = try XCTUnwrap(
            CacheStore.cachedSessions(serverURL: serverURL, in: context, now: cachedAt.addingTimeInterval(60)).first
        )
        XCTAssertNil(SessionRowPresentation.attention(for: cached))
        XCTAssertFalse(SessionRowPresentation.accessibilityStateLabels(for: cached, isViewingCachedData: true).contains("Approval"))
    }

    /// A row cached before the gates were stored offers nothing until the next list load rewrites it (TAL-723).
    func testACachedRowWithoutGatesOffersNoRowActions() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        try CacheStore.cacheSessions(
            [SessionSummary(sessionId: "legacy", title: "Cached before the gates")],
            serverURL: serverURL,
            in: context,
            cachedAt: cachedAt
        )

        let cached = try XCTUnwrap(
            CacheStore.cachedSessions(serverURL: serverURL, in: context, now: cachedAt.addingTimeInterval(60)).first
        )
        XCTAssertFalse(SessionRowActionPolicy.canPin(cached))
        XCTAssertFalse(SessionRowActionPolicy.canArchive(cached))
        XCTAssertFalse(SessionRowActionPolicy.canDelete(cached))
        XCTAssertFalse(SessionRowActionPolicy.canDuplicate(cached))
        XCTAssertFalse(try makeChatViewModel(session: cached, server: serverURL).canBranch)
    }

    func testCacheSessionUpsertsOneSessionWithoutRemovingExistingSessions() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let firstCachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let secondCachedAt = Date(timeIntervalSince1970: 1_770_000_100)

        let existingResponse = try decodeSessions("""
        {
          "sessions": [
            {"session_id": "existing", "title": "Existing", "last_message_at": 1770000000, "archived": false}
          ]
        }
        """)
        try CacheStore.cacheSessions(
            try XCTUnwrap(existingResponse.sessions),
            serverURL: serverURL,
            in: context,
            cachedAt: firstCachedAt
        )

        let forkResponse = try decodeSessions("""
        {
          "sessions": [
            {"session_id": "fork", "title": "Existing (fork)", "last_message_at": 1770000100, "archived": false}
          ]
        }
        """)
        let fork = try XCTUnwrap(forkResponse.sessions?.first)

        try CacheStore.cacheSession(
            fork,
            serverURL: serverURL,
            in: context,
            cachedAt: secondCachedAt
        )

        let cachedSessions = try fetchCachedSessions(in: context)
        XCTAssertEqual(cachedSessions.map(\.sessionID).sorted(), ["existing", "fork"])

        let forkedSession = try XCTUnwrap(cachedSessions.first { $0.sessionID == "fork" })
        XCTAssertEqual(forkedSession.summary?.title, "Existing (fork)")
        XCTAssertEqual(forkedSession.cachedAt, secondCachedAt)
    }

    /// TAL-454: the detail's link survives list refreshes, which never carry it, and a later detail clears it.
    func testBranchedFromRoundTripsThroughTheCacheAcrossListRefreshes() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let rows = try XCTUnwrap(try decodeSessions(#"{"sessions": [{"session_id": "branch", "title": "Plan (fork)"}]}"#).sessions)
        try CacheStore.cacheSessions(rows, serverURL: serverURL, in: context)
        let link = SessionBranchLink(sessionId: "parent", title: "Plan")

        try CacheStore.cacheBranchedFrom(link, session: rows[0], serverURL: serverURL, in: context)
        try CacheStore.cacheSessions(rows, serverURL: serverURL, in: context)
        XCTAssertEqual(try CacheStore.cachedBranchedFrom(serverURL: serverURL, sessionID: "branch", in: context), link)

        try CacheStore.cacheBranchedFrom(nil, session: rows[0], serverURL: serverURL, in: context)
        XCTAssertNil(try CacheStore.cachedBranchedFrom(serverURL: serverURL, sessionID: "branch", in: context))
    }

    /// TAL-454: a chat opened straight from `/fork` before the list cached it still keeps its link.
    func testBranchedFromCachesAChatTheListHasNotCachedYet() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let link = SessionBranchLink(sessionId: "parent", title: "Plan")

        try CacheStore.cacheBranchedFrom(link, session: SessionSummary(sessionId: "fresh-fork", title: "Plan (fork)"), serverURL: serverURL, in: context)

        XCTAssertEqual(try CacheStore.cachedBranchedFrom(serverURL: serverURL, sessionID: "fresh-fork", in: context), link)
        XCTAssertEqual(try fetchCachedSessions(in: context).map(\.summary?.title), ["Plan (fork)"])
    }

    func testCachedSessionsReturnsOnlyUnexpiredVisibleSessionsForServer() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let otherServerURL = URL(string: "https://other.example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let now = cachedAt.addingTimeInterval(60)

        let response = try decodeSessions("""
        {
          "sessions": [
            {"session_id": "fresh", "title": "Fresh thread", "last_message_at": 1770000000, "archived": false},
            {"session_id": "archived", "title": "Archived thread", "archived": true}
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(response.sessions),
            serverURL: serverURL,
            in: context,
            cachedAt: cachedAt
        )

        let otherResponse = try decodeSessions("""
        {
          "sessions": [
            {"session_id": "other", "title": "Other server", "last_message_at": 1770000100, "archived": false}
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(otherResponse.sessions),
            serverURL: otherServerURL,
            in: context,
            cachedAt: cachedAt
        )

        let cachedSessions = try CacheStore.cachedSessions(serverURL: serverURL, in: context, now: now)

        XCTAssertEqual(cachedSessions.map(\.sessionId), ["fresh"])
        XCTAssertEqual(cachedSessions.first?.title, "Fresh thread")
    }

    func testCachedSessionsIgnoresExpiredSessions() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let expiredNow = cachedAt.addingTimeInterval(CachePolicy.ttl + 1)
        let response = try decodeSessions("""
        {
          "sessions": [
            {"session_id": "expired", "title": "Expired thread", "last_message_at": 1770000000, "archived": false}
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(response.sessions),
            serverURL: serverURL,
            in: context,
            cachedAt: cachedAt
        )

        let cachedSessions = try CacheStore.cachedSessions(serverURL: serverURL, in: context, now: expiredNow)

        XCTAssertTrue(cachedSessions.isEmpty)
    }

    func testCachedMessagesReturnsUnexpiredMessagesInStoredOrderForSession() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let now = cachedAt.addingTimeInterval(60)
        let messages = [
            ChatMessage(
                role: "assistant",
                content: "Second",
                timestamp: 1_770_000_002,
                messageId: "m2",
                reasoning: "Cached reasoning."
            ),
            ChatMessage(
                role: "user",
                content: "First",
                timestamp: 1_770_000_001,
                messageId: "m1"
            )
        ]

        try CacheStore.cacheMessages(
            messages,
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            cachedAt: cachedAt
        )

        try CacheStore.cacheMessages(
            [
                ChatMessage(
                    role: "user",
                    content: "Other session",
                    timestamp: 1_770_000_003,
                    messageId: "other"
                )
            ],
            serverURL: serverURL,
            sessionID: "other-session",
            in: context,
            cachedAt: cachedAt
        )

        let cachedMessages = try CacheStore.cachedMessages(
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            now: now
        )

        XCTAssertEqual(cachedMessages.map(\.messageId), ["m2", "m1"])
        XCTAssertEqual(cachedMessages.first?.reasoning, "Cached reasoning.")
    }

    func testAssistantTurnTpsDecodesAndRoundTripsThroughCache() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let message = try JSONDecoder().decode(
            ChatMessage.self,
            from: Data(#"{"role":"assistant","content":"Done","messageId":"m1","_turnTps":48.75}"#.utf8)
        )

        XCTAssertEqual(message.turnTps, 48.75)

        try CacheStore.cacheMessages(
            [message],
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            cachedAt: cachedAt
        )

        XCTAssertEqual(try fetchCachedMessages(in: context).first?.turnTps, 48.75)
        XCTAssertEqual(
            try CacheStore.cachedMessages(
                serverURL: serverURL,
                sessionID: "abc123",
                in: context,
                now: cachedAt.addingTimeInterval(60)
            ).first?.turnTps,
            48.75
        )
    }

    /// TAL-1077: a reply's own usage decodes as the server sent it and survives an offline open; a record missing a
    /// count is dropped whole, and a cost or cache-hit figure the server could not give stays nil.
    func testTurnUsageDecodesTolerantlyAndRoundTripsThroughCache() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let messages = try decoder.decode([ChatMessage].self, from: Data(#"""
        [{"role":"assistant","content":"Priced","message_id":"m1","_turnUsage":{"input_tokens":1200,"output_tokens":134,"cache_read_tokens":900,"cache_write_tokens":12,"estimated_cost":0.0042,"cache_hit_percent":75}},
         {"role":"assistant","content":"Legacy","message_id":"m2"},
         {"role":"assistant","content":"Unpriced","message_id":"m3","_turnUsage":{"input_tokens":10,"output_tokens":2,"cache_read_tokens":0,"cache_write_tokens":0,"estimated_cost":null,"cache_hit_percent":null}},
         {"role":"assistant","content":"Bad figures","message_id":"m4","_turnUsage":{"input_tokens":10,"output_tokens":2,"cache_read_tokens":0,"cache_write_tokens":0,"estimated_cost":"soon","cache_hit_percent":140}},
         {"role":"assistant","content":"No count","message_id":"m5","_turnUsage":{"input_tokens":10,"cache_read_tokens":0,"cache_write_tokens":0,"estimated_cost":1,"cache_hit_percent":5}},
         {"role":"assistant","content":"Not a record","message_id":"m6","_turnUsage":"1200 in"}]
        """#.utf8))
        let priced = TurnUsage(inputTokens: 1200, outputTokens: 134, cacheReadTokens: 900, cacheWriteTokens: 12, estimatedCost: 0.0042, cacheHitPercent: 75)
        let unpriced = TurnUsage(inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCost: nil, cacheHitPercent: nil)
        let expected: [TurnUsage?] = [priced, nil, unpriced, unpriced, nil, nil]
        XCTAssertEqual(messages.map(\.turnUsage), expected)
        XCTAssertEqual(messages.map(\.content), ["Priced", "Legacy", "Unpriced", "Bad figures", "No count", "Not a record"])

        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        try CacheStore.cacheMessages(messages, serverURL: serverURL, sessionID: "abc123", in: context, cachedAt: cachedAt)
        let restored = try CacheStore.cachedMessages(serverURL: serverURL, sessionID: "abc123", in: context, now: cachedAt.addingTimeInterval(60))
        XCTAssertEqual(restored.map(\.turnUsage), expected)
    }

    func testCachedMessagesKeepTheServerCollapsedExcerpt() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let message = ChatMessage(role: "user", content: "Long pasted log", timestamp: 1, messageId: "long-1", displayExcerpt: "Long", collapsible: true)
        try CacheStore.cacheMessages([message], serverURL: serverURL, sessionID: "abc123", in: context, cachedAt: cachedAt)
        let restored = try XCTUnwrap(CacheStore.cachedMessages(
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            now: cachedAt.addingTimeInterval(60)
        ).first)
        // A cache-first open must not lay out the whole body before the server answers (TAL-456).
        XCTAssertEqual(restored.displayExcerpt, "Long")
        // Offline, a long prompt stays folded as the server last decided (TAL-452).
        XCTAssertTrue(restored.collapsible)
    }

    func testCachedNewestReplyKeepsTheSharedServerExcerptPolicy() throws {
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("web-session")) as? [String: Any])
        let fixture = try XCTUnwrap(object["long_body_session"] as? [String: Any])
        let decoder = JSONDecoder(); decoder.keyDecodingStrategy = .convertFromSnakeCase
        let messages = try decoder.decode([ChatMessage].self, from: JSONSerialization.data(withJSONObject: fixture["messages"]!))
        let context = try makeContext(), server = URL(string: "https://excerpt-cache.test")!, now = Date()
        try CacheStore.cacheMessages(messages, serverURL: server, sessionID: "excerpt", in: context, cachedAt: now)
        let restored = try CacheStore.cachedMessages(serverURL: server, sessionID: "excerpt", in: context, now: now)
        XCTAssertEqual(restored.first { $0.messageId == "long-body-reply" }?.displayExcerpt, messages[1].displayExcerpt)
        let newest = try XCTUnwrap(restored.first { $0.messageId == "newest-body-reply" })
        XCTAssertNil(newest.displayExcerpt)
        XCTAssertEqual(newest.copyButton, true)
        // TAL-2504: offline, the reply keeps the server's link preview.
        XCTAssertEqual(newest.linkPreviewURL?.absoluteString, "https://example.test/report")
        XCTAssertNil(newest.activityScene?.finalAnswerExcerpt)
        XCTAssertEqual(newest.content, messages.last?.content)
    }

    /// TAL-2394: the shared lookup scenario's reply, restored from the offline cache, keeps what the server decided:
    /// the lookup that worked stays hidden, and each visible row keeps its group's id, counts and failures.
    func testCachedReplyKeepsTheSharedLookupScenarioVisibilityAndGroups() throws {
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("web-session")) as? [String: Any])
        let scenario = try XCTUnwrap(object["tool_lookup_views"] as? [String: Any])
        let decoder = JSONDecoder(); decoder.keyDecodingStrategy = .convertFromSnakeCase
        let messages = try XCTUnwrap(decoder.decode(SessionDetail.self, from: JSONSerialization.data(withJSONObject: scenario["session"]!)).messages)
        let context = try makeContext(), server = URL(string: "https://lookup-cache.test")!, now = Date()
        try CacheStore.cacheMessages(messages, serverURL: server, sessionID: "lookups", in: context, cachedAt: now)
        let restored = try CacheStore.cachedMessages(serverURL: server, sessionID: "lookups", in: context, now: now)
        let group = AssistantActivityGroup(groupID: "group:0", parts: [.init(kind: .search, count: 1, failed: 1), .init(kind: .talaria, count: 1)], failed: 1)
        let answer = try XCTUnwrap(restored.first { $0.messageId == "lookup-answer" })
        XCTAssertEqual(answer.activityScene?.activityRows?.map(\.group), [nil, group, group])
        // The lookup that worked stays hidden; the failed one and the call it led to show.
        XCTAssertEqual(AssistantTurnLayout(message: answer, liveRows: [], archivedRows: []).rows.flatMap(\.toolCalls).map(\.id), ["call-search", "call-list"])
        // The cache holds the server's scene as sent; nothing in it is decided again on restore.
        XCTAssertEqual(answer.activityScene, messages.first { $0.messageId == "lookup-answer" }?.activityScene)
    }

    /// TAL-1176: offline, a settled reasoning row keeps the server's `disclosure_key`, and a row from an older server
    /// stays without one.
    func testCachedSceneKeepsTheReasoningDisclosureKey() throws {
        let scenario = try RunningReasoningScenario()
        let context = try makeContext(), server = URL(string: "https://disclosure-cache.test")!, now = Date()
        let keys = { (messages: [ChatMessage]) in
            messages.flatMap { $0.activityScene?.activityRows ?? [] }.filter { $0.role == "reasoning" }.map(\.disclosureKey)
        }
        for (sessionID, keepingKeys, expected) in [("current", true, [scenario.disclosureKey]), ("older", false, [nil])] {
            try CacheStore.cacheMessages(try scenario.decodedMessages(keepingKeys: keepingKeys), serverURL: server, sessionID: sessionID, in: context, cachedAt: now)
            let restored = try CacheStore.cachedMessages(serverURL: server, sessionID: sessionID, in: context, now: now)
            XCTAssertEqual(keys(restored), expected, sessionID)
        }
    }

    func testCachedMessagesKeepReasoningTitles() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let message = ChatMessage(role: "assistant", content: "Done.", timestamp: 1, messageId: "a-1", reasoning: "Checked both.", reasoningTitles: ["Checking A", "Checking B"])
        try CacheStore.cacheMessages([message], serverURL: serverURL, sessionID: "abc123", in: context, cachedAt: cachedAt)
        let restored = try XCTUnwrap(CacheStore.cachedMessages(serverURL: serverURL, sessionID: "abc123", in: context, now: cachedAt.addingTimeInterval(60)).first)
        // TAL-470: a cache-first open keeps every field the server sent, including the reasoning titles.
        XCTAssertEqual(restored, message)
    }

    func testCachedMessagesKeepTheBackgroundUpdateAndDelivery() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let update = BackgroundUpdate(lines: [BackgroundLine(kind: .agent, status: .failed, label: "Audit", reviewState: .failed), BackgroundLine(kind: .command, status: .completed, label: "make", exitCode: 0, reviewState: .reviewed)], reviewState: .reviewed)
        let message = ChatMessage(role: "user", content: "[ASYNC DELEGATION BATCH COMPLETE]", timestamp: 1, messageId: "wake-1", backgroundUpdate: update)
        let silent = ChatMessage(role: "assistant", content: "[SILENT]", timestamp: 2, messageId: "wake-1-reply", backgroundSilent: true, display: .hidden)
        let delivery = MessageDelivery(kind: .cron, name: "Morning Brief", body: "**Rain** until noon.")
        let mirrored = ChatMessage(role: "user", content: "[Cron delivery: Morning Brief]\n**Rain** until noon.", timestamp: 3, messageId: "delivery-1", delivery: delivery)
        try CacheStore.cacheMessages([message, silent, mirrored], serverURL: serverURL, sessionID: "abc123", in: context, cachedAt: cachedAt)
        let restored = try CacheStore.cachedMessages(serverURL: serverURL, sessionID: "abc123", in: context, now: cachedAt.addingTimeInterval(60))
        // A cache-first open shows the lines and hides a silent reply, as the server would (TAL-371, TAL-460).
        XCTAssertEqual(restored.first?.backgroundUpdate, update)
        XCTAssertEqual(restored.map(\.backgroundSilent), [false, true, false])
        XCTAssertEqual(restored.map(\.display), [nil, .hidden, nil])
        // An offline open still shows a mirrored delivery as its notice (TAL-1003).
        XCTAssertEqual(restored.map(\.delivery), [nil, nil, delivery])
    }

    /// TAL-186: a cache-first open renders the server's display text and media, as the live detail does.
    func testCachedMessagesRoundTripTheServerDisplayBodies() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let media = #"[{"url":"./api/media?path=%2Ftmp%2Fa.png&session_id=abc123","name":"a.png","mime":"image/png","kind":"image"}]"#
        let message = try decoder.decode(ChatMessage.self, from: Data("""
        {
          "role": "assistant", "content": "MEDIA:/tmp/a.png", "message_id": "assistant-1",
          "_display_content": "![a.png](./api/media?path=%2Ftmp%2Fa.png&session_id=abc123)", "_media": \(media),
          "_anchor_activity_scene": {
            "version": "activity_scene_v1", "final_answer": "MEDIA:/tmp/a.png",
            "final_answer_display": "![a.png](./api/media?path=%2Ftmp%2Fa.png&session_id=abc123)", "final_answer_media": \(media),
            "activity_rows": [{"row_id":"p","order_index":0,"role":"prose","text":"MEDIA:/tmp/a.png","display_text":"![a.png](x)","media":\(media)}]
          }
        }
        """.utf8))

        try CacheStore.cacheMessages([message], serverURL: serverURL, sessionID: "abc123", in: context, cachedAt: cachedAt)
        let restored = try XCTUnwrap(CacheStore.cachedMessages(serverURL: serverURL, sessionID: "abc123", in: context, now: cachedAt.addingTimeInterval(60)).first)

        XCTAssertNotNil(message.displayBody)
        XCTAssertEqual(restored.displayBody, message.displayBody)
        XCTAssertEqual(restored.activityScene?.finalAnswerDisplay, message.activityScene?.finalAnswerDisplay)
        XCTAssertNotNil(restored.activityScene?.finalAnswerDisplay)
        XCTAssertEqual(restored.activityScene?.activityRows?.first?.display?.text, "![a.png](x)")
    }

    func testCachedMessagesRoundTripOrderedAssistantActivityScene() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let message = try decoder.decode(ChatMessage.self, from: Data(#"""
        {
          "role": "assistant",
          "content": "Final answer.",
          "message_id": "assistant-1",
          "_anchor_activity_scene": {
            "version": "activity_scene_v1",
            "final_answer": "Final answer.",
            "activity_rows": [
              {"row_id":"prose-1","order_index":0,"role":"prose","text":"Before tool."},
              {"row_id":"tool:call-1","order_index":1,"role":"tool","tool":{"id":"call-1","name":"read_file","args":null,"preview":null,"result":null,"done":true,"is_error":false,"duration":null,"cost_usd":null}},
              {"row_id":"prose-2","order_index":2,"role":"prose","text":"Between tool and thinking."},
              {"row_id":"thinking-1","order_index":3,"role":"reasoning","text":"Checking the result.","titles":["Reviewing results"]}
            ]
          }
        }
        """#.utf8))

        try CacheStore.cacheMessages(
            [message],
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            cachedAt: cachedAt
        )

        let restored = try XCTUnwrap(CacheStore.cachedMessages(
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            now: cachedAt.addingTimeInterval(60)
        ).first)
        let rows = try XCTUnwrap(AssistantActivityTimeline.authoritativeScene(message: restored)).rows

        XCTAssertEqual(rows.map(\.kind), ["prose", "tools", "prose", "reasoning", "prose"])
        XCTAssertEqual(rows.compactMap(\.text), [
            "Before tool.",
            "Between tool and thinking.",
            "Checking the result.",
            "Final answer."
        ])
        guard case .reasoning(let reasoning) = rows[3].content else {
            return XCTFail("Expected cached reasoning row")
        }
        XCTAssertEqual(reasoning.titles, ["Reviewing results"])
    }

    func testCachedMessagesIgnoresExpiredMessages() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let expiredNow = cachedAt.addingTimeInterval(CachePolicy.ttl + 1)

        try CacheStore.cacheMessages(
            [
                ChatMessage(
                    role: "user",
                    content: "Expired",
                    timestamp: 1_770_000_001,
                    messageId: "expired"
                )
            ],
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            cachedAt: cachedAt
        )

        let cachedMessages = try CacheStore.cachedMessages(
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            now: expiredNow
        )

        XCTAssertTrue(cachedMessages.isEmpty)
    }

    func testCacheMaintenanceDeletesExpiredSessionsAndMessagesOnWrite() throws {
        let context = try makeContext()
        let oldServerURL = URL(string: "https://old.example.test")!
        let triggerServerURL = URL(string: "https://trigger.example.test")!
        let oldCachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let currentCachedAt = oldCachedAt.addingTimeInterval(CachePolicy.ttl + 1)

        let oldSessions = try decodeSessions("""
        {
          "sessions": [
            {"session_id": "expired-session", "title": "Expired", "last_message_at": 1770000000, "archived": false}
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(oldSessions.sessions),
            serverURL: oldServerURL,
            in: context,
            cachedAt: oldCachedAt
        )

        try CacheStore.cacheMessages(
            [
                ChatMessage(
                    role: "user",
                    content: "Expired message",
                    timestamp: 1_770_000_000,
                    messageId: "expired-message"
                )
            ],
            serverURL: oldServerURL,
            sessionID: "expired-session",
            in: context,
            cachedAt: oldCachedAt
        )

        let triggerSessions = try decodeSessions("""
        {
          "sessions": [
            {"session_id": "fresh-session", "title": "Fresh", "last_message_at": 1770604801, "archived": false}
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(triggerSessions.sessions),
            serverURL: triggerServerURL,
            in: context,
            cachedAt: currentCachedAt
        )

        XCTAssertEqual(try fetchCachedSessions(in: context).map(\.sessionID), ["fresh-session"])
        XCTAssertTrue(try fetchCachedMessages(in: context).isEmpty)
    }

    func testCacheMaintenanceEvictsOldestMessagesAboveLimit() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)

        for index in 0...CachePolicy.maxMessages {
            context.insert(
                CachedMessage(
                    serverURLString: serverURL.absoluteString,
                    sessionID: "abc123",
                    message: ChatMessage(
                        role: "user",
                        content: "Message \(index)",
                        timestamp: Double(index),
                        messageId: "message-\(index)"
                    ),
                    sortIndex: index,
                    cachedAt: cachedAt
                )
            )
        }

        let triggerSessions = try decodeSessions("""
        {
          "sessions": [
            {"session_id": "abc123", "title": "Trigger", "last_message_at": 1770000000, "archived": false}
          ]
        }
        """)

        try CacheStore.cacheSessions(
            try XCTUnwrap(triggerSessions.sessions),
            serverURL: serverURL,
            in: context,
            cachedAt: cachedAt
        )

        let cachedMessages = try fetchCachedMessages(in: context)

        XCTAssertEqual(cachedMessages.count, CachePolicy.maxMessages)
        XCTAssertNil(cachedMessages.first { $0.messageId == "message-0" })
        XCTAssertNotNil(cachedMessages.first { $0.messageId == "message-1" })
        XCTAssertNotNil(cachedMessages.first { $0.messageId == "message-\(CachePolicy.maxMessages)" })
    }

    func testCacheMessagesRoundTripsAttachments() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let now = cachedAt.addingTimeInterval(60)

        let messages = [
            ChatMessage(
                role: "user",
                content: "Here is a photo",
                timestamp: 1_770_000_000,
                messageId: "m1",
                attachments: [
                    MessageAttachment(
                        name: "photo.png",
                        path: "/uploads/photo.png",
                        mime: "image/png",
                        size: 12345,
                        isImage: true
                    )
                ]
            )
        ]

        try CacheStore.cacheMessages(
            messages,
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            cachedAt: cachedAt
        )

        let cachedMessages = try CacheStore.cachedMessages(
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            now: now
        )

        XCTAssertEqual(cachedMessages.count, 1)
        let attachment = try XCTUnwrap(cachedMessages.first?.attachments?.first)
        XCTAssertEqual(attachment.name, "photo.png")
        XCTAssertEqual(attachment.path, "/uploads/photo.png")
        XCTAssertEqual(attachment.mime, "image/png")
        XCTAssertEqual(attachment.size, 12345)
        XCTAssertEqual(attachment.isImage, true)
    }

    func testCacheMessagesRoundTripsToolCallAndStructuredContentFields() throws {
        let context = try makeContext()
        let serverURL = URL(string: "https://example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let now = cachedAt.addingTimeInterval(60)

        let toolCalls: [JSONValue] = [
            .object([
                "id": .string("call-1"),
                "function": .object([
                    "name": .string("read_file"),
                    "arguments": .string("{\"path\": \"notes.txt\"}")
                ])
            ])
        ]
        let contentParts: [JSONValue] = [
            .object(["type": .string("text"), "text": .string("Reading the file")]),
            .object(["type": .string("tool_use"), "id": .string("call-1")])
        ]

        let messages = [
            ChatMessage(
                role: "assistant",
                content: "Reading the file",
                timestamp: 1_770_000_000,
                messageId: "m1",
                toolUseId: "call-1",
                toolCalls: toolCalls,
                contentParts: contentParts
            )
        ]

        try CacheStore.cacheMessages(
            messages,
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            cachedAt: cachedAt
        )

        let cachedMessages = try CacheStore.cachedMessages(
            serverURL: serverURL,
            sessionID: "abc123",
            in: context,
            now: now
        )

        XCTAssertEqual(cachedMessages.count, 1)
        let restored = try XCTUnwrap(cachedMessages.first)
        XCTAssertEqual(restored.toolUseId, "call-1")
        XCTAssertEqual(restored.toolCalls, toolCalls)
        XCTAssertEqual(restored.contentParts, contentParts)
    }

    // MARK: - Per-server isolation (#18)

    func testCacheSessionsForOneServerDoesNotDeleteAnotherServersStaleSessions() throws {
        let context = try makeContext()
        let serverA = URL(string: "https://a.example.test")!
        let serverB = URL(string: "https://b.example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let now = cachedAt.addingTimeInterval(60)

        try CacheStore.cacheSessions(
            try XCTUnwrap(decodeSessions("""
            {"sessions": [{"session_id": "a1", "title": "A one", "last_message_at": 1770000000, "archived": false}]}
            """).sessions),
            serverURL: serverA,
            in: context,
            cachedAt: cachedAt
        )
        try CacheStore.cacheSessions(
            try XCTUnwrap(decodeSessions("""
            {"sessions": [{"session_id": "b1", "title": "B one", "last_message_at": 1770000000, "archived": false}]}
            """).sessions),
            serverURL: serverB,
            in: context,
            cachedAt: cachedAt
        )

        // Re-cache server A with a different set so its stale-removal pass runs.
        // It must drop A's "a1" without touching server B's "b1".
        try CacheStore.cacheSessions(
            try XCTUnwrap(decodeSessions("""
            {"sessions": [{"session_id": "a2", "title": "A two", "last_message_at": 1770000100, "archived": false}]}
            """).sessions),
            serverURL: serverA,
            in: context,
            cachedAt: cachedAt
        )

        let aSessions = try CacheStore.cachedSessions(serverURL: serverA, in: context, now: now)
        let bSessions = try CacheStore.cachedSessions(serverURL: serverB, in: context, now: now)

        XCTAssertEqual(aSessions.map(\.sessionId), ["a2"])
        XCTAssertEqual(bSessions.map(\.sessionId), ["b1"])
    }

    func testCacheMessagesForOneServerDoesNotDeleteAnotherServersMessages() throws {
        let context = try makeContext()
        let serverA = URL(string: "https://a.example.test")!
        let serverB = URL(string: "https://b.example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let now = cachedAt.addingTimeInterval(60)

        try CacheStore.cacheMessages(
            [ChatMessage(role: "user", content: "From A", timestamp: 1_770_000_000, messageId: "m1")],
            serverURL: serverA,
            sessionID: "shared",
            in: context,
            cachedAt: cachedAt
        )
        try CacheStore.cacheMessages(
            [ChatMessage(role: "user", content: "From B", timestamp: 1_770_000_000, messageId: "m1")],
            serverURL: serverB,
            sessionID: "shared",
            in: context,
            cachedAt: cachedAt
        )

        XCTAssertEqual(try CacheStore.cachedMessages(serverURL: serverA, sessionID: "shared", in: context, now: now).map(\.content), ["From A"])

        // Re-cache server A's session with no messages so its stale-removal pass
        // wipes A's window; server B's identically-keyed session must survive.
        try CacheStore.cacheMessages(
            [],
            serverURL: serverA,
            sessionID: "shared",
            in: context,
            cachedAt: cachedAt
        )

        let aMessages = try CacheStore.cachedMessages(serverURL: serverA, sessionID: "shared", in: context, now: now)
        let bMessages = try CacheStore.cachedMessages(serverURL: serverB, sessionID: "shared", in: context, now: now)

        XCTAssertTrue(aMessages.isEmpty)
        XCTAssertEqual(bMessages.map(\.content), ["From B"])
    }

    func testClearCacheRemovesOnlyTheGivenServersData() throws {
        let context = try makeContext()
        let serverA = URL(string: "https://a.example.test")!
        let serverB = URL(string: "https://b.example.test")!
        let cachedAt = Date(timeIntervalSince1970: 1_770_000_000)
        let now = cachedAt.addingTimeInterval(60)

        for (server, title) in [(serverA, "A one"), (serverB, "B one")] {
            try CacheStore.cacheSessions(
                try XCTUnwrap(decodeSessions("""
                {"sessions": [{"session_id": "s1", "title": "\(title)", "last_message_at": 1770000000, "archived": false}]}
                """).sessions),
                serverURL: server,
                in: context,
                cachedAt: cachedAt
            )
            try CacheStore.cacheMessages(
                [ChatMessage(role: "user", content: title, timestamp: 1_770_000_000, messageId: "m1")],
                serverURL: server,
                sessionID: "s1",
                in: context,
                cachedAt: cachedAt
            )
        }

        try CacheStore.clearCache(for: serverA, in: context)

        XCTAssertTrue(try CacheStore.cachedSessions(serverURL: serverA, in: context, now: now).isEmpty)
        XCTAssertTrue(try CacheStore.cachedMessages(serverURL: serverA, sessionID: "s1", in: context, now: now).isEmpty)
        XCTAssertEqual(
            try CacheStore.cachedSessions(serverURL: serverB, in: context, now: now).map(\.sessionId),
            ["s1"]
        )
        XCTAssertEqual(
            try CacheStore.cachedMessages(serverURL: serverB, sessionID: "s1", in: context, now: now).map(\.content),
            ["B one"]
        )
    }

    private func makeContext() throws -> ModelContext {
        let configuration = ModelConfiguration(isStoredInMemoryOnly: true, cloudKitDatabase: .none)
        let container = try ModelContainer(
            for: CachedSession.self,
            CachedMessage.self,
            configurations: configuration
        )
        return ModelContext(container)
    }

    private func makeChatViewModel(session: SessionSummary, server: URL) throws -> ChatViewModel {
        let userDefaults = UserDefaults.ephemeral("CacheStoreTests")
        return ChatViewModel(
            session: session,
            server: server,
            draftAttachmentStore: RecordingSendDraftAttachmentStore(),
            userDefaults: userDefaults
        )
    }

    private func decodeSessions(_ json: String) throws -> SessionsResponse {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(SessionsResponse.self, from: Data(json.utf8))
    }

    private func fetchCachedSessions(in context: ModelContext) throws -> [CachedSession] {
        try context.fetch(FetchDescriptor<CachedSession>())
    }

    private func fetchCachedMessages(in context: ModelContext) throws -> [CachedMessage] {
        try context.fetch(FetchDescriptor<CachedMessage>())
    }
}

@MainActor
final class RecordingSessionSpotlightIndex: SessionSpotlightIndex {
    var upserts: [CSSearchableItem] = []
    var deletedItems: [String] = []
    var deletedDomains: [String] = []
    var deleteAllCalls = 0
    var failsDeleteAll = false

    func upsert(_ items: [CSSearchableItem]) async throws { upserts += items }
    func deleteItems(_ identifiers: [String]) async throws { deletedItems += identifiers }
    func deleteDomain(_ identifier: String) async throws { deletedDomains.append(identifier) }
    func deleteAll() async throws {
        deleteAllCalls += 1
        if failsDeleteAll { throw CocoaError(.fileWriteUnknown) }
    }
}
