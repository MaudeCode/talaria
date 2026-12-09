import XCTest
@testable import TalariaKit

/// TAL-831: the chat shows the Agent's notices the server keeps for the session, until the server clears them.
@MainActor
extension ChatViewModelSendTests {
    func testTheServersNoticesShowUntilTheServerClearsThem() async throws {
        let streamClient = SpySSEStreamingClient()
        let warning = SessionNotice(key: "startup-warning.1", level: .warn, text: "Memory provider 'honcho' could not be loaded; memory is off.")
        let routes = TestRoutes([
            "/api/chat/start": .json(#"{"session_id":"session-abc","stream_id":"stream-123"}"#),
            "/api/session": .json(#"{"session":{"session_id":"session-abc","messages":[],"notices":[{"key":"startup-warning.1","level":"warn","text":"Memory provider 'honcho' could not be loaded; memory is off.","expires_at":null}]}}"#),
        ], fallback: .json("{}"))
        let viewModel = try makeViewModel(streamClient: streamClient, handler: routes.handle)
        await viewModel.loadMessages(modelContext: try makeContext())
        XCTAssertEqual(viewModel.sessionNotices, [warning])

        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        let band = SessionNotice(key: "credits.usage_band", level: .info, text: "You've used 90% of your credits.")
        streamClient.emit(.notices(SessionNoticesEvent(sessionId: "session-abc", notices: [warning, band])))
        XCTAssertEqual(viewModel.sessionNotices, [warning, band])
        // Another chat's list never shows here.
        streamClient.emit(.notices(SessionNoticesEvent(sessionId: "session-other", notices: [])))
        XCTAssertEqual(viewModel.sessionNotices, [warning, band])

        streamClient.emit(.notices(SessionNoticesEvent(sessionId: "session-abc", notices: [band])))
        XCTAssertEqual(viewModel.sessionNotices, [band])
        streamClient.emit(.notices(SessionNoticesEvent(sessionId: "session-abc", notices: [])))
        XCTAssertTrue(viewModel.sessionNotices.isEmpty)
    }

    func testALoadFetchedBeforeANoticesFrameNeverBringsBackTheOlderList() async throws {
        let streamClient = SpySSEStreamingClient()
        let routes = TestRoutes([
            "/api/chat/start": .json(#"{"session_id":"session-abc","stream_id":"stream-123"}"#),
            "/api/chat/stream/status": .json(#"{"active":true,"stream_id":"stream-123","replay_available":true}"#),
        ], fallback: .json("{}"))
        let held = LockedTestValue<DeferredMockURLProtocol?>(nil)
        let server = deferredClient { request in
            if request.path == "/api/session", held.value == nil {
                held.value = request
            } else if !routes.answer(request) {
                request.complete(withJSON: "{}")
            }
        }.baseURL
        let viewModel = try makeViewModel(streamClient: streamClient, server: server, protocolClasses: [DeferredMockURLProtocol.self]) { _ in throw URLError(.badURL) }
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)

        // The load's answer predates the Agent's clear, which the stream delivered meanwhile.
        let load = Task { await viewModel.loadMessages() }
        try await waitUntil { held.value != nil }
        streamClient.emit(.notices(SessionNoticesEvent(sessionId: "session-abc", notices: [])))
        held.value?.complete(withJSON: #"{"session":{"session_id":"session-abc","active_stream_id":"stream-123","is_streaming":true,"messages":[{"role":"user","content":"Initial request","message_id":"user-1"}],"notices":[{"key":"startup-warning.1","level":"warn","text":"Memory is off.","expires_at":null}]}}"#)
        await load.value
        XCTAssertTrue(viewModel.sessionNotices.isEmpty, "The older load brought back a notice the stream cleared")
    }
}
