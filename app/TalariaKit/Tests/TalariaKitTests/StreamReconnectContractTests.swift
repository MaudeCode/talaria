import XCTest
@testable import TalariaKit

/// Contract tests for the riskiest streaming paths: disconnect → reconnect
/// with replayed tokens, server restart mid-stream, and replay of content the
/// client already rendered. Each test drives a real `ChatViewModel` and a real
/// `ChatStreamCoordinator` (whose resume cursor keeps replay idempotent)
/// through a full scripted wire sequence via `ScriptedSSEStreamingClient`.
final class StreamReconnectContractTests: APIClientTestCase {
    // MARK: - Scenario 1: reconnect with overlapping replayed tokens (#201 regression guard)

    @MainActor
    func testReconnectWithOverlappingReplayRendersEachTokenExactlyOnce() async throws {
        let streamClient = ScriptedSSEStreamingClient(connectionScripts: [
            [
                .init(.token("Alpha "), lastEventID: "stream-123:1"),
                .init(.token("bravo "), lastEventID: "stream-123:2"),
                .init(.transportError("The network connection was lost."))
            ],
            [
                .init(.token("Alpha "), lastEventID: "stream-123:1"),
                .init(.token("bravo "), lastEventID: "stream-123:2"),
                .init(.token("charlie "), lastEventID: "stream-123:3"),
                .init(.token("delta."), lastEventID: "stream-123:4"),
                .init(.done(DoneStreamEvent())),
                .init(.streamEnd)
            ]
        ])
        let routes: TestRoutes = [
            "/api/chat/start": .reply { request in
                return apiTestJSONResponse(
                    #"{"session_id": "session-abc", "stream_id": "stream-123"}"#,
                    for: request
                )
            },
            "/api/chat/stream/status": .reply { request in
                return apiTestJSONResponse(
                    #"{"active": false, "stream_id": "stream-123", "replay_available": true}"#,
                    for: request
                )
            },
            "/api/session": .reply { request in
                return apiTestJSONResponse(
                    #"{"session": {"session_id": "session-abc", "title": "Planning"}}"#,
                    for: request
                )
            },
        ]
        let viewModel = try makeScriptedChatViewModel(streamClient: streamClient, handler: routes.handle)

        let didStart = await viewModel.sendMessage("Keep working")
        XCTAssertTrue(didStart)
        streamClient.playArmedConnectionScript()

        XCTAssertEqual(assistantContents(of: viewModel), ["Alpha bravo "])
        XCTAssertTrue(viewModel.isActiveStreamConnectionSuspended)

        // The transport error schedules an async reconnect; the status probe
        // reports the stream inactive with a replay journal available.
        try await waitUntil { streamClient.startedURLs.count == 2 }

        let replayURL = try XCTUnwrap(streamClient.startedURLs.last)
        let query = queryDictionary(of: replayURL)
        XCTAssertEqual(replayURL.path, "/api/chat/stream")
        XCTAssertEqual(query["stream_id"], "stream-123")
        XCTAssertEqual(query["replay"], "1")
        XCTAssertEqual(query["after_seq"], "2")

        streamClient.playArmedConnectionScript()

        XCTAssertEqual(assistantContents(of: viewModel), ["Alpha bravo charlie delta."])
        XCTAssertNil(viewModel.activeStreamID)
        XCTAssertEqual(viewModel.activeStreamRecoveryState, .idle)
        XCTAssertFalse(viewModel.isActiveStreamConnectionSuspended)
        XCTAssertNil(viewModel.sendErrorMessage)
        XCTAssertEqual(streamClient.droppedEventCount, 0)
    }

    // MARK: - Scenario 2: server restart mid-stream (no replay journal)

    @MainActor
    func testServerRestartMidStreamRecoversToConsistentCompletedState() async throws {
        let streamClient = ScriptedSSEStreamingClient(connectionScripts: [
            [
                .init(.token("Alpha "), lastEventID: "stream-123:1"),
                .init(.token("bravo "), lastEventID: "stream-123:2"),
                .init(.transportError("The network connection was lost."))
            ]
        ])
        let routes: TestRoutes = [
            "/api/chat/start": .reply { request in
                return apiTestJSONResponse(
                    #"{"session_id": "session-abc", "stream_id": "stream-123"}"#,
                    for: request
                )
            },
            "/api/chat/stream/status": .reply { request in
                // A restarted server has neither the live stream nor its replay journal.
                return apiTestJSONResponse(
                    #"{"active": false, "stream_id": "stream-123", "replay_available": false}"#,
                    for: request
                )
            },
            "/api/session": .json("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "title": "Planning",
                    "messages": [
                      {
                        "role": "user",
                        "content": "Keep working",
                        "timestamp": 1770000100,
                        "message_id": "user-1"
                      },
                      {
                        "role": "assistant",
                        "content": "Alpha bravo charlie delta.",
                        "timestamp": 1770000101,
                        "message_id": "assistant-1"
                      }
                    ]
                  }
                }
                """),
        ]
        let viewModel = try makeScriptedChatViewModel(streamClient: streamClient, handler: routes.handle)

        let didStart = await viewModel.sendMessage("Keep working")
        XCTAssertTrue(didStart)
        streamClient.playArmedConnectionScript()

        XCTAssertEqual(assistantContents(of: viewModel), ["Alpha bravo "])
        XCTAssertTrue(viewModel.isActiveStreamConnectionSuspended)

        // The async reconnect probe finds the stream gone, refreshes the
        // transcript, and completes the response from the server copy.
        try await waitUntil { viewModel.activeStreamID == nil }

        XCTAssertEqual(streamClient.startedURLs.count, 1)
        XCTAssertEqual(
            viewModel.messages.compactMap(\.content),
            ["Keep working", "Alpha bravo charlie delta."]
        )
        XCTAssertEqual(assistantContents(of: viewModel), ["Alpha bravo charlie delta."])
        XCTAssertEqual(viewModel.activeStreamRecoveryState, .idle)
        XCTAssertFalse(viewModel.isActiveStreamConnectionSuspended)
        XCTAssertNil(viewModel.streamingAssistantMessageID)
        XCTAssertNil(viewModel.sendErrorMessage)
        XCTAssertEqual(streamClient.droppedEventCount, 0)
    }

    // MARK: - Scenario 3: replay arriving after the response already rendered locally

    @MainActor
    func testReplayAfterStreamAlreadyCompletedLocallyIsIgnoredCleanly() async throws {
        let streamClient = ScriptedSSEStreamingClient(connectionScripts: [
            [
                .init(.token("Alpha "), lastEventID: "stream-123:1"),
                .init(.token("bravo."), lastEventID: "stream-123:2")
            ],
            [
                .init(.token("Alpha "), lastEventID: "stream-123:1"),
                .init(.token("bravo."), lastEventID: "stream-123:2"),
                .init(.done(DoneStreamEvent())),
                .init(.streamEnd)
            ]
        ])
        let routes: TestRoutes = [
            "/api/chat/start": .reply { request in
                return apiTestJSONResponse(
                    #"{"session_id": "session-abc", "stream_id": "stream-123"}"#,
                    for: request
                )
            },
            "/api/chat/stream/status": .reply { request in
                return apiTestJSONResponse(
                    #"{"active": false, "stream_id": "stream-123", "replay_available": true}"#,
                    for: request
                )
            },
            "/api/session": .reply { request in
                return apiTestJSONResponse(
                    #"{"session": {"session_id": "session-abc", "title": "Planning"}}"#,
                    for: request
                )
            },
        ]
        let viewModel = try makeScriptedChatViewModel(streamClient: streamClient, handler: routes.handle)

        let didStart = await viewModel.sendMessage("Keep working")
        XCTAssertTrue(didStart)
        streamClient.playArmedConnectionScript()

        XCTAssertEqual(assistantContents(of: viewModel), ["Alpha bravo."])

        // The app backgrounds after the full text rendered but before the
        // completion events arrive; on foreground the replay re-sends the
        // entire already-rendered response plus the completion.
        viewModel.suspendStreamForBackground()
        await viewModel.reconnectStreamIfNeeded()

        XCTAssertEqual(streamClient.startedURLs.count, 2)
        let replayURL = try XCTUnwrap(streamClient.startedURLs.last)
        let query = queryDictionary(of: replayURL)
        XCTAssertEqual(query["replay"], "1")
        XCTAssertEqual(query["after_seq"], "2")

        streamClient.playArmedConnectionScript()

        XCTAssertEqual(assistantContents(of: viewModel), ["Alpha bravo."])
        XCTAssertNil(viewModel.activeStreamID)
        XCTAssertEqual(viewModel.activeStreamRecoveryState, .idle)
        XCTAssertFalse(viewModel.isActiveStreamConnectionSuspended)
        XCTAssertNil(viewModel.sendErrorMessage)
        XCTAssertEqual(streamClient.droppedEventCount, 0)
    }

    @MainActor
    func testDuplicateStartReconnectsExistingStreamWithoutKeepingOptimisticMessage() async throws {
        let streamClient = ScriptedSSEStreamingClient(connectionScripts: [[
            .init(.token(" continuation"), lastEventID: "stream-existing:1")
        ]])
        let routes: TestRoutes = [
            "/api/chat/start": .reply { request in
                return self.jsonResponse(
                    #"{"error":"session already has an active stream","active_stream_id":"stream-existing"}"#,
                    statusCode: 409,
                    for: request
                )
            },
            "/api/session": .json("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "title": "Planning",
                    "active_stream_id": "stream-existing",
                    "messages": [
                      {
                        "role": "user",
                        "content": "Already accepted",
                        "timestamp": 1770000100,
                        "message_id": "user-existing"
                      },
                      {
                        "role": "assistant",
                        "content": "Partial answer",
                        "timestamp": 1770000101,
                        "message_id": "assistant-existing"
                      }
                    ]
                  }
                }
                """),
        ]
        let viewModel = try makeScriptedChatViewModel(streamClient: streamClient, handler: routes.handle)

        let didStart = await viewModel.sendMessage("Duplicate request")

        XCTAssertFalse(didStart)
        XCTAssertEqual(viewModel.activeStreamID, "stream-existing")
        XCTAssertEqual(
            viewModel.messages.compactMap(\.content),
            ["Already accepted", "Partial answer"]
        )
        XCTAssertEqual(viewModel.streamingAssistantMessageID, "assistant-existing")
        XCTAssertNil(viewModel.sendErrorMessage)
        XCTAssertEqual(queryDictionary(of: try XCTUnwrap(streamClient.startedURLs.first))["stream_id"], "stream-existing")

        streamClient.playArmedConnectionScript()
        viewModel.flushPendingStreamingContent()
        XCTAssertEqual(
            assistantContents(of: viewModel),
            ["Partial answer continuation"]
        )
    }

    @MainActor
    func testDuplicateStartReconnectDoesNotReusePreviousTurnAssistantAnchor() async throws {
        let streamClient = ScriptedSSEStreamingClient(connectionScripts: [[
            .init(.token("new response"), lastEventID: "stream-existing:1")
        ]])
        let routes: TestRoutes = [
            "/api/chat/start": .reply { request in
                return self.jsonResponse(
                    #"{"error":"session already has an active stream","active_stream_id":"stream-existing"}"#,
                    statusCode: 409,
                    for: request
                )
            },
            "/api/session": .json("""
                {
                  "session": {
                    "session_id": "session-abc",
                    "title": "Planning",
                    "active_stream_id": "stream-existing",
                    "messages": [
                      {
                        "role": "assistant",
                        "content": "Previous response",
                        "timestamp": 1770000099,
                        "message_id": "assistant-previous"
                      },
                      {
                        "role": "user",
                        "content": "Already accepted",
                        "timestamp": 1770000100,
                        "message_id": "user-existing"
                      }
                    ]
                  }
                }
                """),
        ]
        let viewModel = try makeScriptedChatViewModel(streamClient: streamClient, handler: routes.handle)

        let didStart = await viewModel.sendMessage("Duplicate request")

        XCTAssertFalse(didStart)
        XCTAssertEqual(
            viewModel.messages.compactMap(\.content),
            ["Previous response", "Already accepted"]
        )
        XCTAssertNil(viewModel.streamingAssistantMessageID)

        streamClient.playArmedConnectionScript()
        viewModel.flushPendingStreamingContent()
        XCTAssertEqual(
            assistantContents(of: viewModel),
            ["Previous response", "new response"]
        )
    }

    func testOnlySpecificMissingStream404IsTerminal() {
        XCTAssertTrue(
            APIError.http(statusCode: 404, body: #"{"error":"stream not found"}"#).indicatesMissingStream
        )
        XCTAssertFalse(
            APIError.http(statusCode: 404, body: #"{"error":"endpoint not found"}"#).indicatesMissingStream
        )
        XCTAssertFalse(APIError.http(statusCode: 404, body: nil).indicatesMissingStream)
    }

    @MainActor
    func testMissingStatusAfterDisconnectFinalizesInsteadOfRetryingStaleStream() async throws {
        let streamClient = ScriptedSSEStreamingClient(connectionScripts: [[
            .init(.token("Partial"), lastEventID: "stream-123:1"),
            .init(.transportError("Connection lost"))
        ]])
        let routes = TestRoutes([
            "/api/chat/start": .json(#"{"session_id":"session-abc","stream_id":"stream-123"}"#),
            "/api/chat/stream/status": .reply { request in
                return self.jsonResponse(#"{"error":"stream not found"}"#, statusCode: 404, for: request)
            },
            "/api/session": .json(#"{"session":{"session_id":"session-abc","title":"Planning","messages":[]}}"#),
        ], fallback: .failure(URLError(.badURL)))
        let viewModel = try makeScriptedChatViewModel(streamClient: streamClient, handler: routes.handle)

        let didStart = await viewModel.sendMessage("Keep working")
        XCTAssertTrue(didStart)
        streamClient.playArmedConnectionScript()
        try await waitUntil { viewModel.activeStreamID == nil }

        XCTAssertEqual(streamClient.startedURLs.count, 1)
        XCTAssertFalse(viewModel.isActiveStreamConnectionSuspended)
        XCTAssertNil(viewModel.sendErrorMessage)
    }

    private func jsonResponse(
        _ json: String,
        statusCode: Int,
        for request: URLRequest
    ) -> (HTTPURLResponse, Data) {
        (
            HTTPURLResponse(
                url: request.url!,
                statusCode: statusCode,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!,
            Data(json.utf8)
        )
    }

    // MARK: - Helpers

    @MainActor
    private func assistantContents(of viewModel: ChatViewModel) -> [String] {
        viewModel.messages.filter { $0.role == "assistant" }.compactMap(\.content)
    }

    private func queryDictionary(of url: URL) -> [String: String] {
        let queryItems = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return Dictionary(uniqueKeysWithValues: queryItems.map { ($0.name, $0.value ?? "") })
    }
}
