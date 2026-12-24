import XCTest
@testable import TalariaKit

/// TAL-426: the App shows the server's pending steers, from any device, with the actions the server allows.
@MainActor
extension ChatViewModelSendTests {
    private final class RequestLog: @unchecked Sendable {
        var bodies: [String: [[String: Any]]] = [:]
        var withdraw: [String] = []
        var sendNow: [String] = []
        var cancel = #"{"ok":true,"cancelled":true}"#
        /// The session load's `pending_steers` JSON; nil omits the key.
        var pendingSteers: String? = "[]"
        var messagesJSON = #"[{"role":"user","content":"Initial request","message_id":"user-1"}]"#
        var streamingJSON = #""active_stream_id":"stream-123","is_streaming":true"#
    }

    private func runningHandler(_ log: RequestLog) -> MockURLProtocol.Handler {
        { request in
            let path = request.url?.path ?? ""
            if let data = apiTestBodyData(from: request), let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                log.bodies[path, default: []].append(body)
            }
            switch path {
            case "/api/chat/start":
                return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-123"}"#, for: request)
            case "/api/chat/steer":
                return apiTestJSONResponse(#"{"accepted":true,"stream_id":"stream-123"}"#, for: request)
            case "/api/chat/stream/status":
                return apiTestJSONResponse(#"{"active":true,"stream_id":"stream-123","replay_available":true}"#, for: request)
            case "/api/chat/cancel":
                return apiTestJSONResponse(log.cancel, for: request)
            case "/api/session":
                return apiTestJSONResponse(#"{"session":{"session_id":"session-abc",\#(log.streamingJSON),"messages":\#(log.messagesJSON)\#(log.pendingSteers.map { #","pending_steers":\#($0)"# } ?? "")}}"#, for: request)
            case "/api/chat/steer/withdraw":
                return apiTestJSONResponse(log.withdraw.isEmpty ? #"{"withdrawn":false}"# : log.withdraw.removeFirst(), for: request)
            case "/api/chat/steer/send-now":
                return apiTestJSONResponse(log.sendNow.isEmpty ? #"{"redirected":false,"outcome":"not_running"}"# : log.sendNow.removeFirst(), for: request)
            default:
                return apiTestJSONResponse(#"{}"#, for: request)
            }
        }
    }

    private func runningViewModel(
        _ log: RequestLog,
        streamClient: SpySSEStreamingClient,
        userDefaults: UserDefaults? = nil
    ) throws -> ChatViewModel {
        try makeViewModel(
            streamClient: streamClient,
            userDefaults: userDefaults ?? .ephemeral("ChatViewModelSendTests"),
            handler: runningHandler(log)
        )
    }

    private func runningViewModelHolding(
        _ heldPath: String,
        log: RequestLog,
        streamClient: SpySSEStreamingClient
    ) throws -> (viewModel: ChatViewModel, held: LockedTestValue<DeferredMockURLProtocol?>) {
        let held = LockedTestValue<DeferredMockURLProtocol?>(nil)
        let handler = runningHandler(log)
        let server = deferredClient { request in
            if request.path == heldPath, held.value == nil {
                held.value = request
                return
            }
            do { request.complete(with: try handler(request.request)) } catch { request.fail(with: error) }
        }.baseURL
        let viewModel = try makeViewModel(
            streamClient: streamClient,
            userDefaults: .ephemeral("ChatViewModelSendTests"),
            server: server,
            protocolClasses: [DeferredMockURLProtocol.self]
        ) { _ in throw URLError(.badURL) }
        return (viewModel, held)
    }

    private func steer(_ id: String, _ text: String, state: PendingSteer.State = .pending, sendNow: Bool = true) -> PendingSteer {
        PendingSteer(steerId: id, text: text, submittedAt: 5, state: state, actions: PendingSteer.Actions(edit: state == .pending, cancel: state == .pending, sendNow: state == .pending && sendNow))
    }

    func testActivitySteerReplayKeepsOneBrandedRowAndDoesNotSplitTheFollowingReply() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = RequestLog()
        let viewModel = try runningViewModel(log, streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        let event = try APIClient.responseDecoder().decode(SteeringStreamEvent.self, from: Data(#"{"steer_id":"activity-steer","text":"Message from Reviewer","talaria_activity":{"version":1,"origin":"peer_agent","id":"peer-event","kind":"peer_message","summary":"Message from Reviewer","details":"Check the result.","sender":{"session_id":"reviewer","name":"Reviewer"}}}"#.utf8))
        streamClient.emit(.token("Before the steer"))
        streamClient.emit(.steerConsumed(event))
        streamClient.emit(.token("After"))
        streamClient.emit(.steerConsumed(event))
        streamClient.emit(.token(" the steer"))
        streamClient.emit(.done(DoneStreamEvent()))
        let activity = viewModel.messages.filter { $0.messageId == "activity-steer" }
        XCTAssertEqual(activity.count, 1)
        XCTAssertEqual(activity.first?.talariaActivity?.sender?.sessionId, "reviewer")
        XCTAssertEqual(activity.first?.talariaActivity?.details, "Check the result.")
        XCTAssertTrue(viewModel.messages.contains { $0.role == "assistant" && $0.content == "After the steer" })
        XCTAssertNil(viewModel.pendingSteerActions["activity-steer"])
        // A terminal snapshot carries the persisted event id and _steer, without the device-local hint name.
        log.streamingJSON = #""active_stream_id":null,"is_streaming":false"#
        log.messagesJSON = #"[{"role":"user","content":"Message from Reviewer","message_id":"peer-event","_steer":{"steer_id":"activity-steer"},"_display":"in_scene","_talaria_activity":{"version":1,"origin":"peer_agent","id":"peer-event","kind":"peer_message","summary":"Message from Reviewer","details":"Check the result.","sender":{"session_id":"reviewer","name":"Reviewer"}}}]"#
        await viewModel.refreshSession()
        let count = viewModel.messages.count
        XCTAssertFalse(viewModel.streamCoordinatorConsumeSteeringHint(event))
        XCTAssertEqual(viewModel.messages.count, count)
        let reopened = try runningViewModel(log, streamClient: SpySSEStreamingClient())
        await reopened.refreshSession()
        let reopenedCount = reopened.messages.count
        XCTAssertFalse(reopened.streamCoordinatorConsumeSteeringHint(event))
        XCTAssertEqual(reopened.messages.count, reopenedCount)
    }

    /// The rows the chat shows, in order: the server's own `_steer` row stays hidden while its turn runs.
    private func shownTexts(_ viewModel: ChatViewModel) -> [String?] {
        viewModel.messages.filter { $0.steer == nil }.map(\.content)
    }

    /// A load of the running chat after the Agent took `steer-web`: its prompt and the hidden receipt, no output.
    private static let takenSteerMessages = #"[{"role":"user","content":"Initial request","message_id":"user-1","_turn_id":"stream-123"},{"role":"user","content":"Sent from Web","_turn_id":"stream-123","_display":"in_scene","_steer":{"steer_id":"steer-web","submitted_at":3,"consumed_at":4,"phase_duration":4}}]"#

    private static let callStarted = ToolStreamEvent(eventType: "tool", name: "terminal", preview: nil, args: nil, duration: nil, isError: nil, stableID: "call-1")
    private static let callCompleted = ToolStreamEvent(eventType: "tool_complete", name: "terminal", preview: nil, args: nil, duration: 1, isError: false, stableID: "call-1")

    /// The tool calls drawn under the turn's first reply once a steer ended it.
    private func callsInFirstReply(_ viewModel: ChatViewModel) throws -> [ToolCall] {
        let reply = try XCTUnwrap(viewModel.messages.first { $0.role == "assistant" }?.messageId)
        return viewModel.archivedAssistantActivity[reply, default: []].flatMap { row -> [ToolCall] in
            if case .tools(let calls) = row.content { calls } else { [] }
        }
    }

    private func openRunningChat(_ log: RequestLog) async throws -> (viewModel: ChatViewModel, stream: SpySSEStreamingClient) {
        log.streamingJSON += #","transcript_seq":{"stream_id":"stream-123","seq":0}"#
        let stream = SpySSEStreamingClient()
        let viewModel = try runningViewModel(log, streamClient: stream)
        await viewModel.loadMessages()
        await viewModel.reconnectStreamIfNeeded()
        return (viewModel, stream)
    }

    func testOpeningARunningChatShowsLaterOutputBelowASteerTheAgentTook() async throws {
        let log = RequestLog()
        log.messagesJSON = Self.takenSteerMessages
        let (viewModel, stream) = try await openRunningChat(log)

        stream.emit(.token("Before."))
        stream.emit(.steerPending(steer("steer-web", "Sent from Web")))
        stream.emit(.steerConsumed(SteeringStreamEvent(steerId: "steer-web", text: "Sent from Web", consumedAt: 4)))
        stream.emit(.token("After."))

        XCTAssertEqual(shownTexts(viewModel), ["Initial request", "Before.", "Sent from Web", "After."])
    }

    func testASteerWaitingWhenTheChatOpensStaysBelowTheReplayedOutput() async throws {
        let log = RequestLog()
        log.pendingSteers = #"[{"steer_id":"steer-web","text":"Sent from Web","submitted_at":4,"state":"pending","actions":{"edit":true,"cancel":true,"send_now":true}}]"#
        let (viewModel, stream) = try await openRunningChat(log)

        stream.emit(.token("Replayed."))

        XCTAssertEqual(shownTexts(viewModel), ["Initial request", "Replayed.", "Sent from Web"])
    }

    func testATakenSteerLeavesALaterOneWaitingBelowTheOutput() async throws {
        let (viewModel, stream) = try await openRunningChat(RequestLog())
        stream.emit(.steerPending(steer("steer-a", "First")))
        stream.emit(.steerPending(steer("steer-b", "Second")))
        stream.emit(.steerConsumed(SteeringStreamEvent(steerId: "steer-a", text: "First")))
        stream.emit(.token("Reply."))

        XCTAssertEqual(shownTexts(viewModel), ["Initial request", "First", "Reply.", "Second"])
    }

    func testASteerTakenWhileAwayShowsWhereTheRunTookIt() async throws {
        let log = RequestLog()
        let (viewModel, stream) = try await openRunningChat(log)
        stream.emit(.token("Before."))
        stream.emit(.steerPending(steer("steer-web", "Sent from Web")))
        viewModel.suspendStreamForBackground()

        // Taken meanwhile: the load no longer lists it, and the resumed stream reports it.
        log.messagesJSON = Self.takenSteerMessages
        await viewModel.reconnectStreamIfNeeded()
        stream.emit(.steerConsumed(SteeringStreamEvent(steerId: "steer-web", text: "Sent from Web", consumedAt: 4)))
        stream.emit(.token("After."))

        XCTAssertEqual(shownTexts(viewModel), ["Initial request", "Before.", "Sent from Web", "After."])
    }

    func testReopeningARunKeepsTheOutputShownBeforeATakenSteer() async throws {
        let log = RequestLog()
        let (viewModel, stream) = try await openRunningChat(log)
        stream.emit(.token("Before."))
        stream.emit(.toolStarted(Self.callStarted))
        stream.emit(.toolCompleted(Self.callCompleted))
        stream.emit(.steerPending(steer("steer-web", "Sent from Web")))
        stream.emit(.steerConsumed(SteeringStreamEvent(steerId: "steer-web", text: "Sent from Web", consumedAt: 4)))
        stream.emit(.token("After"))
        viewModel.suspendStreamForNavigation()

        log.messagesJSON = Self.takenSteerMessages
        let reopenedStream = SpySSEStreamingClient()
        let reopened = try runningViewModel(log, streamClient: reopenedStream)
        await reopened.loadMessages()
        await reopened.reconnectStreamIfNeeded()
        reopenedStream.emit(.token(" it."))

        XCTAssertEqual(shownTexts(reopened), ["Initial request", "Before.", "Sent from Web", "After it."])
        XCTAssertEqual(try callsInFirstReply(reopened).map(\.id), ["call-1"])
    }

    func testReopeningARunKeepsAReplyThatReadsLikeTheOneBeforeTheSteer() async throws {
        let log = RequestLog()
        let (viewModel, stream) = try await openRunningChat(log)
        stream.emit(.token("OK"))
        stream.emit(.steerConsumed(SteeringStreamEvent(steerId: "steer-web", text: "Sent from Web", consumedAt: 4)))
        stream.emit(.token("OK"))
        viewModel.suspendStreamForNavigation()

        log.messagesJSON = Self.takenSteerMessages
        let reopenedStream = SpySSEStreamingClient()
        let reopened = try runningViewModel(log, streamClient: reopenedStream)
        await reopened.loadMessages()
        await reopened.reconnectStreamIfNeeded()
        reopenedStream.emit(.token(", done."))

        XCTAssertEqual(shownTexts(reopened), ["Initial request", "OK", "Sent from Web", "OK, done."])
    }

    func testReturningRightAfterASteerIsTakenShowsEachRowOnce() async throws {
        let log = RequestLog()
        let (viewModel, stream) = try await openRunningChat(log)
        stream.emit(.token("Before."))
        stream.emit(.steerPending(steer("steer-web", "Sent from Web")))
        stream.emit(.steerConsumed(SteeringStreamEvent(steerId: "steer-web", text: "Sent from Web", consumedAt: 4)))
        viewModel.suspendStreamForBackground()

        log.messagesJSON = Self.takenSteerMessages
        await viewModel.reconnectStreamIfNeeded()
        stream.emit(.token("After."))

        XCTAssertEqual(shownTexts(viewModel), ["Initial request", "Before.", "Sent from Web", "After."])
    }

    /// A run without a journal: its load carries the output itself, with the steer's hidden row in place.
    func testALoadThatCarriesTheRunsOutputKeepsATakenSteerInItsPlace() async throws {
        let log = RequestLog()
        let stream = SpySSEStreamingClient()
        let viewModel = try runningViewModel(log, streamClient: stream)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        stream.emit(.token("Before."))
        stream.emit(.steerPending(steer("steer-web", "Sent from Web")))
        stream.emit(.steerConsumed(SteeringStreamEvent(steerId: "steer-web", text: "Sent from Web", consumedAt: 4)))
        stream.emit(.token("After"))

        log.messagesJSON = #"[{"role":"user","content":"Initial request","message_id":"user-1","_turn_id":"stream-123"},{"role":"assistant","content":"Before.","message_id":"reply-1","_turn_id":"stream-123"},{"role":"user","content":"Sent from Web","_turn_id":"stream-123","_display":"in_scene","_steer":{"steer_id":"steer-web","submitted_at":3,"consumed_at":4,"phase_duration":4}},{"role":"assistant","content":"After","message_id":"reply-2","_turn_id":"stream-123"}]"#
        await viewModel.loadMessages()
        stream.emit(.token(" it."))

        XCTAssertEqual(shownTexts(viewModel), ["Initial request", "Before.", "Sent from Web", "After it."])
    }

    /// The server reports a steer before it saves it, so a load can draw the first taken steer and lack the second.
    func testALoadWhoseSceneDrawsOneTakenSteerKeepsALaterOneItLacks() async throws {
        let log = RequestLog()
        let stream = SpySSEStreamingClient()
        let viewModel = try runningViewModel(log, streamClient: stream)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        stream.emit(.steerConsumed(SteeringStreamEvent(steerId: "steer-web", text: "Sent from Web", consumedAt: 4)))
        stream.emit(.token("Between."))
        stream.emit(.steerConsumed(SteeringStreamEvent(steerId: "steer-late", text: "Later", consumedAt: 5)))

        log.messagesJSON = #"[{"role":"user","content":"Initial request","message_id":"user-1","_turn_id":"stream-123"},{"role":"user","content":"Sent from Web","_turn_id":"stream-123","_display":"in_scene","_steer":{"steer_id":"steer-web","submitted_at":3,"consumed_at":4,"phase_duration":4}},{"role":"assistant","content":"Between.","message_id":"reply-1","_turn_id":"stream-123","_anchor_activity_scene":{"version":"activity_scene_v1","final_answer":"","has_consumed_steering":true,"activity_rows":[{"row_id":"steering:steer-web","role":"steering","text":"Sent from Web","steering":{"steer_id":"steer-web","consumed":true}}]}}]"#
        await viewModel.loadMessages()
        stream.emit(.token("After."))

        XCTAssertEqual(shownTexts(viewModel), ["Initial request", "Between.", "Later", "After."])
    }

    func testASteerSentDuringAToolCallKeepsThatCallInOneRow() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try runningViewModel(RequestLog(), streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        streamClient.emit(.toolStarted(Self.callStarted))
        _ = await viewModel.submitStreamingMessage("Mine", behavior: .steer)
        let mine = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        streamClient.emit(.toolCompleted(Self.callCompleted))
        streamClient.emit(.steerConsumed(SteeringStreamEvent(steerId: mine, text: "Mine")))
        streamClient.emit(.token("After."))

        XCTAssertEqual(viewModel.messages.map(\.role), ["user", "assistant", "user", "assistant"])
        let calls = try callsInFirstReply(viewModel)
        XCTAssertEqual(calls.map(\.id), ["call-1"])
        XCTAssertEqual(calls.first?.isCompleted, true)
        XCTAssertTrue(viewModel.liveToolCalls.isEmpty)
    }

    func testAPendingSteerFromAnotherDeviceShowsWithTheServersActionsUntilClosed() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try runningViewModel(RequestLog(), streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        streamClient.emit(.token("Working. "))

        streamClient.emit(.steerPending(steer("steer-web", "Sent from Web", sendNow: false)))
        XCTAssertEqual(viewModel.messages.last?.content, "Sent from Web")
        XCTAssertEqual(viewModel.messages.last?.steeringHintState, .waiting)
        XCTAssertEqual(viewModel.pendingSteerActions["steer-web"], PendingSteer.Actions(edit: true, cancel: true, sendNow: false))
        // A Send now from elsewhere: still pending, nothing to act on here.
        streamClient.emit(.steerPending(steer("steer-web", "Sent from Web", state: .sendingNow)))
        XCTAssertEqual(viewModel.messages.filter { $0.messageId == "steer-web" }.count, 1)
        XCTAssertEqual(viewModel.messages.last?.steeringHintState, .sending)
        XCTAssertEqual(viewModel.pendingSteerActions["steer-web"], PendingSteer.Actions.none)

        streamClient.emit(.steerWithdrawn(SteerWithdrawnEvent(steerId: "steer-web", reason: .cancel, text: "Sent from Web")))
        XCTAssertFalse(viewModel.messages.contains { $0.messageId == "steer-web" })
        XCTAssertNil(viewModel.pendingSteerActions["steer-web"])
        // A replayed frame never brings it back.
        streamClient.emit(.steerPending(steer("steer-web", "Sent from Web")))
        XCTAssertFalse(viewModel.messages.contains { $0.messageId == "steer-web" })
    }

    func testThisDevicesSteerKeepsItsIdAndShowsOnceWhenTheServerReportsIt() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try runningViewModel(RequestLog(), streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        _ = await viewModel.submitStreamingMessage("Check b too", behavior: .steer)
        let id = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        streamClient.emit(.steerPending(steer(id, "Check b too")))
        XCTAssertEqual(viewModel.messages.filter(\.isLocalSteeringHint).map(\.messageId), [id])
        XCTAssertEqual(viewModel.messages.last?.steeringHintState, .waiting)
        XCTAssertEqual(viewModel.pendingSteerActions[id]?.any, true)
    }

    func testEditPutsTheTextBackCancelAsksTheServerAndARefusalSaysWhy() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = RequestLog()
        let viewModel = try runningViewModel(log, streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        streamClient.emit(.steerPending(steer("steer-a", "Check a")))
        streamClient.emit(.steerPending(steer("steer-b", "Check b")))

        log.withdraw = [#"{"withdrawn":true,"text":"Check a"}"#]
        await viewModel.withdrawPendingSteer(id: "steer-a", reason: .edit)
        XCTAssertEqual(log.bodies["/api/chat/steer/withdraw"]?.last as? [String: String], ["session_id": "session-abc", "steer_id": "steer-a", "reason": "edit"])
        XCTAssertEqual(viewModel.takeReturnedComposerTexts(), ["Check a"])
        XCTAssertTrue(viewModel.returnedComposerTexts.isEmpty)
        XCTAssertFalse(viewModel.messages.contains { $0.messageId == "steer-a" })

        // The Agent already took it: it stays, and the notice says why.
        await viewModel.withdrawPendingSteer(id: "steer-b", reason: .cancel)
        XCTAssertEqual(log.bodies["/api/chat/steer/withdraw"]?.last?["reason"] as? String, "cancel")
        XCTAssertTrue(viewModel.messages.contains { $0.messageId == "steer-b" })
        XCTAssertEqual(viewModel.currentNotice?.text, "The Agent already took this message.")
        XCTAssertEqual(viewModel.currentNotice?.level, .warn)

        log.withdraw = [#"{"withdrawn":true}"#]
        await viewModel.withdrawPendingSteer(id: "steer-b", reason: .cancel)
        XCTAssertFalse(viewModel.messages.contains { $0.messageId == "steer-b" })
        XCTAssertTrue(viewModel.takeReturnedComposerTexts().isEmpty)
    }

    func testSendNowSharedContractOutcomesDecode() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appendingPathComponent("contracts/fixtures/steer-send-now.json"))
        let responses = try JSONDecoder().decode([String: SteerSendNowResponse].self, from: data)
        XCTAssertEqual(responses.count, 5)
        for (name, response) in responses {
            XCTAssertEqual(response.outcome.rawValue, name)
        }
    }

    func testSendNowRendersTheServerOutcome() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = RequestLog()
        let viewModel = try runningViewModel(log, streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        streamClient.emit(.steerPending(steer("steer-a", "Check a")))
        let cases: [(String, Bool, String?)] = [
            ("delivered", true, nil),
            ("next_step", false, "The agent takes it at its next step."),
            ("not_running", false, "Nothing is running to take it now; it stays pending."),
            ("taken", false, "This steering message can no longer be changed."),
            ("failed", false, "Couldn't send it now; it stays pending.")
        ]
        for (outcome, redirected, notice) in cases {
            viewModel.dismissNotice()
            log.sendNow = [#"{"redirected":\#(redirected),"outcome":"\#(outcome)"}"#]
            await viewModel.sendPendingSteerNow(id: "steer-a")
            XCTAssertEqual(log.bodies["/api/chat/steer/send-now"]?.last as? [String: String], ["session_id": "session-abc", "steer_id": "steer-a"])
            XCTAssertEqual(viewModel.currentNotice?.text, notice, outcome)
            XCTAssertTrue(viewModel.messages.contains { $0.messageId == "steer-a" })
        }
        // A future enum value stays decodable and makes no claim about a missing run.
        viewModel.dismissNotice()
        log.sendNow = [#"{"redirected":false,"outcome":"future"}"#]
        await viewModel.sendPendingSteerNow(id: "steer-a")
        XCTAssertEqual(viewModel.currentNotice?.text, "Couldn't send it now; it stays pending.")
    }

    func testAStopGivesThisDevicesSteerTextBackAndOnlyThat() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try runningViewModel(RequestLog(), streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        _ = await viewModel.submitStreamingMessage("Mine", behavior: .steer)
        let mine = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        streamClient.emit(.steerPending(steer("steer-web", "Theirs")))

        streamClient.emit(.steerWithdrawn(SteerWithdrawnEvent(steerId: "steer-web", reason: .stopped, text: "Theirs")))
        streamClient.emit(.steerWithdrawn(SteerWithdrawnEvent(steerId: mine, reason: .stopped, text: "Mine")))
        streamClient.emit(.steerWithdrawn(SteerWithdrawnEvent(steerId: mine, reason: .stopped, text: "Mine")))
        XCTAssertEqual(viewModel.takeReturnedComposerTexts(), ["Mine"])
        XCTAssertFalse(viewModel.messages.contains(where: \.isLocalSteeringHint))
    }

    func testTheAppsOwnStopGivesItsSteerBackFromTheStopsAnswer() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = RequestLog()
        let viewModel = try runningViewModel(log, streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        _ = await viewModel.submitStreamingMessage("Mine", behavior: .steer)
        let mine = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        streamClient.emit(.steerPending(steer("steer-web", "Theirs")))

        // The stream stops reading once the Stop answers, before its `steer_withdrawn` frames arrive.
        log.cancel = #"{"ok":true,"cancelled":true,"stream_id":"stream-123","withdrawn_steers":[{"steer_id":"\#(mine)","reason":"stopped","text":"Mine"},{"steer_id":"steer-web","reason":"stopped","text":"Theirs"}]}"#
        let stopped = await viewModel.cancelActiveStream()
        XCTAssertTrue(stopped)
        XCTAssertEqual(viewModel.takeReturnedComposerTexts(), ["Mine"])
        XCTAssertFalse(viewModel.messages.contains(where: \.isLocalSteeringHint))
    }

    func testASteerTheAgentTookOffersNoActions() async throws {
        let streamClient = SpySSEStreamingClient()
        let viewModel = try runningViewModel(RequestLog(), streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        streamClient.emit(.steerPending(steer("steer-a", "Check a")))
        streamClient.emit(.steerPending(steer("steer-b", "Check b")))

        // Taken by its text alone, then reported pending again by a late frame.
        streamClient.emit(.steerConsumed(SteeringStreamEvent(text: "Check b")))
        streamClient.emit(.steerPending(steer("steer-b", "Check b")))
        XCTAssertNil(viewModel.pendingSteerActions["steer-b"])
        // The turn ends: what is still waiting was taken.
        streamClient.emit(.done(DoneStreamEvent()))
        XCTAssertEqual(viewModel.messages.first { $0.messageId == "steer-a" }?.steeringHintState, .consumed)
        XCTAssertNil(viewModel.pendingSteerActions["steer-a"])
    }

    func testEditKeepsTheShownTextWhenTheAnswerHasNone() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = RequestLog()
        let viewModel = try runningViewModel(log, streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        streamClient.emit(.steerPending(steer("steer-a", "Check a")))

        log.withdraw = [#"{"withdrawn":true}"#]
        await viewModel.withdrawPendingSteer(id: "steer-a", reason: .edit)
        XCTAssertEqual(viewModel.takeReturnedComposerTexts(), ["Check a"])
    }

    func testAReloadWhileThisDevicesSteerIsSendingKeepsItsRow() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = RequestLog()
        let (viewModel, held) = try runningViewModelHolding("/api/chat/steer", log: log, streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)

        let send = Task { await viewModel.submitStreamingMessage("Mine", behavior: .steer) }
        try await waitUntil { viewModel.messages.contains(where: \.isLocalSteeringHint) }
        let mine = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        // The server cannot list a steer whose POST has not reached it.
        await viewModel.loadMessages()
        XCTAssertTrue(viewModel.messages.contains { $0.messageId == mine })
        try await waitUntil { held.value != nil }
        held.value?.complete(withJSON: #"{"accepted":true,"stream_id":"stream-123"}"#)
        _ = await send.value
        XCTAssertEqual(viewModel.messages.first { $0.messageId == mine }?.steeringHintState, .waiting)
    }

    func testALoadFetchedBeforeASteerArrivesNeverRemovesIt() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = RequestLog()
        let (viewModel, held) = try runningViewModelHolding("/api/session", log: log, streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)

        // The load's answer predates both steers: this device's (POST answered) and one from Web.
        let load = Task { await viewModel.loadMessages() }
        try await waitUntil { held.value != nil }
        _ = await viewModel.submitStreamingMessage("Mine", behavior: .steer)
        let mine = try XCTUnwrap(viewModel.messages.last(where: \.isLocalSteeringHint)?.messageId)
        streamClient.emit(.steerPending(steer("steer-web", "Theirs")))
        held.value?.complete(withJSON: #"{"session":{"session_id":"session-abc","active_stream_id":"stream-123","is_streaming":true,"messages":[{"role":"user","content":"Initial request","message_id":"user-1"}],"pending_steers":[]}}"#)
        await load.value

        XCTAssertEqual(viewModel.messages.filter(\.isLocalSteeringHint).compactMap(\.messageId), [mine, "steer-web"])
        XCTAssertEqual(viewModel.pendingSteerActions["steer-web"]?.any, true)
    }

    func testARelaunchShowsEachPendingSteerOnceAndStillKnowsThisDevicesOwn() async throws {
        let defaults = UserDefaults.ephemeral("ChatViewModelSendTests")
        let firstStream = SpySSEStreamingClient()
        let log = RequestLog()
        let first = try runningViewModel(log, streamClient: firstStream, userDefaults: defaults)
        let started = await first.sendMessage("Initial request")
        XCTAssertTrue(started)
        _ = await first.submitStreamingMessage("Mine", behavior: .steer)
        let mine = try XCTUnwrap(first.messages.last(where: \.isLocalSteeringHint)?.messageId)

        // A fresh process: only the server's list and the stored ids carry over.
        log.pendingSteers = #"[{"steer_id":"\#(mine)","text":"Mine","submitted_at":3,"state":"pending","actions":{"edit":true,"cancel":true,"send_now":true}},{"steer_id":"steer-web","text":"Theirs","submitted_at":4,"state":"pending","actions":{"edit":true,"cancel":true,"send_now":true}}]"#
        let stream = SpySSEStreamingClient()
        let relaunched = try runningViewModel(log, streamClient: stream, userDefaults: defaults)
        await relaunched.loadMessages()
        await relaunched.loadMessages()
        XCTAssertEqual(relaunched.messages.filter(\.isLocalSteeringHint).map(\.content), ["Mine", "Theirs"])

        await relaunched.reconnectStreamIfNeeded()
        stream.emit(.steerWithdrawn(SteerWithdrawnEvent(steerId: "steer-web", reason: .stopped, text: "Theirs")))
        stream.emit(.steerWithdrawn(SteerWithdrawnEvent(steerId: mine, reason: .stopped, text: "Mine")))
        XCTAssertEqual(relaunched.takeReturnedComposerTexts(), ["Mine"])
    }

    func testAResumeNeverBringsBackASteerWithdrawnWhileAway() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = RequestLog()
        let viewModel = try runningViewModel(log, streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        streamClient.emit(.steerPending(steer("steer-web", "Theirs")))
        viewModel.suspendStreamForBackground()

        // Cancelled on Web meanwhile: the server lists no pending steer, and the saved snapshot must not add it back.
        log.pendingSteers = "[]"
        await viewModel.reconnectStreamIfNeeded()
        XCTAssertFalse(viewModel.messages.contains { $0.messageId == "steer-web" })
    }

    func testALoadWithoutPendingSteersRemovesRowsTheServerNoLongerLists() async throws {
        let streamClient = SpySSEStreamingClient()
        let log = RequestLog()
        let viewModel = try runningViewModel(log, streamClient: streamClient)
        let started = await viewModel.sendMessage("Initial request")
        XCTAssertTrue(started)
        streamClient.emit(.steerPending(steer("steer-web", "Theirs")))

        // A detail without the list lists none, exactly as `[]`.
        log.pendingSteers = nil
        await viewModel.loadMessages()
        XCTAssertFalse(viewModel.messages.contains { $0.messageId == "steer-web" })
        XCTAssertNil(viewModel.pendingSteerActions["steer-web"])
    }
}
