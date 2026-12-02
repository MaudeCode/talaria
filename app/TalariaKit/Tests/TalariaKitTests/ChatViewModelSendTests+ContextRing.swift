import XCTest
@testable import TalariaKit

@MainActor
extension ChatViewModelSendTests {
    /// TAL-299: the ring shows the server's percent and nothing derived from raw token counters.
    func testLoadedSessionRingShowsOnlyTheServerPercent() async throws {
        let context = try makeContext()
        var body = #"{"session":{"session_id":"session-abc","title":"Planning","messages":[],"input_tokens":900000,"context_length":200000}}"#
        let viewModel = try makeViewModel { request in
            XCTAssertEqual(request.url?.path, "/api/session")
            return apiTestJSONResponse(body, for: request)
        }
        func label() -> String { ContextWindowIndicatorPresentation(snapshot: viewModel.contextWindowSnapshot).percentageLabel }

        // A cumulative input total over a known window is not the ring's value: no percentage, never 450%.
        await viewModel.loadMessages(modelContext: context)
        XCTAssertEqual(label(), "–")

        body = #"{"session":{"session_id":"session-abc","title":"Planning","messages":[],"input_tokens":900000,"context_length":128000,"last_prompt_tokens":64000,"context_used_tokens":64000,"context_window_tokens":128000,"context_usage_percent":50}}"#
        await viewModel.loadMessages(modelContext: context)
        XCTAssertEqual(label(), "50")
    }

    func testPromptCacheFollowsSessionInvalidationAndReconnect() async throws {
        let sessionReads = LockedCounter()
        let viewModel = try makeViewModel { request in
            switch request.url?.path {
            case "/api/session":
                let cache: String
                switch sessionReads.increment() {
                case 1: cache = #","prompt_cache":{"state":"live","warm_until":1800000001,"remaining_seconds":120}"#
                case 2: cache = #","prompt_cache":{"state":"live","warm_until":1800000301,"remaining_seconds":420}"#
                case 3: cache = #","prompt_cache":{"state":"cold"}"#
                default: cache = ""
                }
                return apiTestJSONResponse(#"{"session":{"session_id":"session-abc","context_usage_percent":50"# + cache + "}}", for: request)
            case "/api/background/tasks":
                return apiTestJSONResponse(#"{"session_id":"session-abc","agent_available":true,"tasks":[]}"#, for: request)
            default:
                XCTFail("Unexpected request: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }
        func presentation() -> ContextWindowIndicatorPresentation {
            ContextWindowIndicatorPresentation(snapshot: viewModel.contextWindowSnapshot)
        }

        await viewModel.loadMessages()
        let attached = presentation()
        func invalidate(_ sessionID: String) async {
            let frame = SessionEventFrameDecoder.decode(
                eventType: "session-updated",
                data: #"{"session_id":"\#(sessionID)","source":"prompt_cache"}"#
            )
            guard case .changed(let change) = frame else { return XCTFail("Missing session invalidation") }
            await viewModel.handleSessionsChange(change)
        }
        await invalidate("another-chat")
        XCTAssertEqual(presentation(), attached)
        XCTAssertEqual(sessionReads.count, 1)

        await invalidate("session-abc")
        let renewed = presentation()
        XCTAssertNotEqual(renewed, attached, "Idle renewal must advance the chip's expiry without a new turn")
        await viewModel.handleSessionsChange(.resync)
        let cold = presentation()
        XCTAssertNotEqual(cold, renewed, "A reconnect must pick up the server's known-cold state")
        await viewModel.handleSessionsChange(.changed(reason: "owner_changed", sessionID: "session-abc"))
        XCTAssertNotEqual(presentation(), cold, "An owner that omits the field must clear the previous owner's status")
        XCTAssertEqual(presentation().percentageLabel, "50")
    }

    func testPromptCacheMeteringUpdatesOnlyTheCurrentChat() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/session":
                return apiTestJSONResponse(#"{"session":{"session_id":"session-abc","context_usage_percent":50}}"#, for: request)
            case "/api/chat/start":
                return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-123"}"#, for: request)
            default:
                XCTFail("Unexpected request: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }
        await viewModel.loadMessages()
        let unknown = try XCTUnwrap(viewModel.contextWindowSnapshot)
        let started = await viewModel.sendMessage("Test cache status")
        XCTAssertTrue(started)

        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("prompt-cache-status")) as? [String: Any])
        func meter(_ status: String, sessionID: String) throws {
            var usage = try XCTUnwrap(fixture[status] as? [String: Any])
            usage["input_tokens"] = 256
            usage["output_tokens"] = 8
            usage["cache_read_tokens"] = 128
            usage["cache_write_tokens"] = 0
            usage["estimated_cost"] = NSNull()
            let payload = try JSONSerialization.data(withJSONObject: ["session_id": sessionID, "usage": usage])
            streamClient.emit(SSEEventDecoder.decode(eventType: "metering", data: String(decoding: payload, as: UTF8.self)))
        }
        try meter("live", sessionID: "session-abc")
        let live = try XCTUnwrap(viewModel.contextWindowSnapshot)
        XCTAssertNotEqual(live, unknown, "The server's live status must survive metering decoding")
        XCTAssertEqual(ContextWindowIndicatorPresentation(snapshot: live).percentageLabel, "50")
        try meter("cold", sessionID: "another-chat")
        XCTAssertEqual(viewModel.contextWindowSnapshot, live, "Another chat's late reading cannot change this chip")
        try meter("cold", sessionID: "session-abc")
        let cold = try XCTUnwrap(viewModel.contextWindowSnapshot)
        XCTAssertNotEqual(cold, live, "Known cold is an explicit metering state")
        try meter("unknown", sessionID: "session-abc")
        XCTAssertEqual(viewModel.contextWindowSnapshot, cold, "A partial metering frame cannot clear a session snapshot")

        streamClient.emit(SSEEventDecoder.decode(
            eventType: "done",
            data: #"{"session":{"session_id":"session-abc","context_usage_percent":50},"usage":{"context_usage_percent":50}}"#
        ))
        XCTAssertEqual(viewModel.contextWindowSnapshot, unknown, "An authoritative session snapshot can clear the status")
    }

    func testPromptCacheInvalidationRefreshesMetadataDuringAnActiveResponse() async throws {
        let streamClient = SpySSEStreamingClient()
        let metadataReads = LockedCounter()
        let viewModel = try makeViewModel(streamClient: streamClient) { request in
            switch request.url?.path {
            case "/api/session":
                let metadata = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)?
                    .queryItems?.contains { $0.name == "messages" && $0.value == "0" } == true
                if metadata {
                    _ = metadataReads.increment()
                    return apiTestJSONResponse(#"{"session":{"session_id":"session-abc","context_usage_percent":50,"prompt_cache":{"state":"cold"}}}"#, for: request)
                }
                return apiTestJSONResponse(#"{"session":{"session_id":"session-abc","context_usage_percent":50,"prompt_cache":{"state":"live","warm_until":1800000001,"remaining_seconds":120}}}"#, for: request)
            case "/api/chat/start":
                return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-123"}"#, for: request)
            case "/api/background/tasks":
                return apiTestJSONResponse(#"{"session_id":"session-abc","agent_available":true,"tasks":[]}"#, for: request)
            default:
                XCTFail("Unexpected request: \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }
        await viewModel.loadMessages()
        let started = await viewModel.sendMessage("Keep the response running")
        XCTAssertTrue(started)
        streamClient.emit(.token("Partial reply"))

        let invalidation = SessionEventFrameDecoder.decode(
            eventType: "session-updated",
            data: #"{"session_id":"session-abc","source":"prompt_cache_expired"}"#
        )
        guard case .changed(let change) = invalidation else { return XCTFail("Missing cache invalidation") }
        await viewModel.handleSessionsChange(change)

        XCTAssertEqual(metadataReads.count, 1, "A cache invalidation must refresh metadata during a live response")
        XCTAssertEqual(viewModel.contextWindowSnapshot?.promptCache, .cold)
        XCTAssertEqual(viewModel.activeStreamID, "stream-123")
        XCTAssertEqual(viewModel.messages.last?.content, "Partial reply")
    }
}
