import XCTest
@testable import TalariaKit

/// The chat as Talk mode's conversation (TAL-1474): spoken turns and their playback through the Listen owner.
@MainActor
extension ChatViewModelSendTests {
    func testASpokenTurnSendsAsAVoiceTurnAndShowsAtOnce() async throws {
        var voiceTurn: Bool?
        let viewModel = try makeViewModel { request in
            XCTAssertEqual(request.url?.path, "/api/chat/start")
            voiceTurn = try apiTestJSONBody(from: request)["voice_turn"] as? Bool
            return apiTestJSONResponse(#"{"session_id": "session-abc", "stream_id": "stream-1"}"#, for: request)
        }

        let result = await viewModel.sendSpokenTurn(" What's next? ")

        XCTAssertEqual(result, .started)
        XCTAssertEqual(voiceTurn, true)
        XCTAssertEqual(viewModel.messages.map(\.content), ["What's next?"])
        XCTAssertTrue(viewModel.talkTurnIsRunning)
    }

    /// Words heard start a new chat's session while the user still speaks; the turn's send joins that start.
    func testWordsHeardStartTheNewChatsSessionAndTheSendJoinsIt() async throws {
        let viewModel = try makeViewModel(sessionSummary: SessionSummary(title: "New Chat")) { request in
            XCTAssertEqual(request.url?.path, "/api/chat/start")
            return apiTestJSONResponse(#"{"session_id":"created","stream_id":"stream-1"}"#, for: request)
        }
        var starts = 0
        var finishStart: CheckedContinuation<Void, Never>?
        viewModel.talkWaitForSession = {
            starts += 1
            await withCheckedContinuation { finishStart = $0 }
            viewModel.adoptCreatedSession(SessionSummary(sessionId: "created", title: "Created"))
            return true
        }

        viewModel.prepareSpokenTurn()
        try await waitUntil { finishStart != nil }
        let send = Task { await viewModel.sendSpokenTurn("What's next?") }
        try await waitUntil { viewModel.messages.map(\.content) == ["What's next?"] }
        finishStart?.resume()

        let result = await send.value
        XCTAssertEqual(result, .started)
        XCTAssertEqual(starts, 1)
        XCTAssertNil(viewModel.talkWaitForSession, "Later turns have no session start to wait for")
    }

    func testAFailedSessionStartIsTriedAgainByTheNextTurn() async throws {
        let viewModel = try makeViewModel(sessionSummary: SessionSummary(title: "New Chat")) { request in
            XCTAssertEqual(request.url?.path, "/api/chat/start")
            return apiTestJSONResponse(#"{"session_id":"created","stream_id":"stream-1"}"#, for: request)
        }
        var starts = 0
        viewModel.talkWaitForSession = {
            starts += 1
            guard starts > 1 else { return false }
            viewModel.adoptCreatedSession(SessionSummary(sessionId: "created", title: "Created"))
            return true
        }

        let failed = await viewModel.sendSpokenTurn("What's next?")
        guard case .failed = failed else { return XCTFail("A turn whose session never started cannot send: \(failed)") }
        let retried = await viewModel.sendSpokenTurn("What's next?")

        XCTAssertEqual(retried, .started)
        XCTAssertEqual(starts, 2)
    }

    func testTalkReplyFollowsTheSpokenTurnThroughStreamingAndSettlement() async throws {
        let stream = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: stream) { request in
            XCTAssertEqual(request.url?.path, "/api/chat/start")
            return apiTestJSONResponse(
                #"{"session_id":"session-abc","stream_id":"stream-1","turn_id":"spoken-turn"}"#, for: request
            )
        }

        let result = await viewModel.sendSpokenTurn("What changed?")
        XCTAssertEqual(result, .started)
        stream.emit(.token("The live reply."))
        XCTAssertEqual(viewModel.talkReplyText, "The live reply.")

        let completed = try makeSessionDetail(String(decoding: sharedContractFixture("spoken-reply"), as: UTF8.self))
        stream.emit(.done(DoneStreamEvent(session: completed)))

        XCTAssertFalse(viewModel.talkTurnIsRunning)
        XCTAssertEqual(viewModel.talkReplyText, "The first part.\n\nThe second part.")
    }

    func testTalkReplyIsAbsentWhenTranscriptRowsHaveNoTurnID() async throws {
        let stream = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: stream) { request in
            XCTAssertEqual(request.url?.path, "/api/chat/start")
            return apiTestJSONResponse(
                #"{"session_id":"session-abc","stream_id":"stream-1","turn_id":"spoken-turn"}"#, for: request
            )
        }

        let result = await viewModel.sendSpokenTurn("What changed?")
        XCTAssertEqual(result, .started)
        let completed = try makeSessionDetail("""
        {"session_id":"session-abc","messages":[
          {"role":"user","content":"What changed?","message_id":"user-1"},
          {"role":"assistant","content":"An unstamped reply.","message_id":"reply-1","_spoken_reply":"An unstamped reply."}
        ]}
        """)
        stream.emit(.done(DoneStreamEvent(session: completed)))

        XCTAssertNil(viewModel.talkReplyText)
    }

    func testTalkReplyIsAbsentWhenTheServerOmitsTheSettledReplyField() async throws {
        let stream = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: stream) { request in
            XCTAssertEqual(request.url?.path, "/api/chat/start")
            return apiTestJSONResponse(
                #"{"session_id":"session-abc","stream_id":"stream-1","turn_id":"spoken-turn"}"#, for: request
            )
        }

        let result = await viewModel.sendSpokenTurn("What changed?")
        XCTAssertEqual(result, .started)
        let completed = try makeSessionDetail("""
        {"session_id":"session-abc","messages":[
          {"role":"user","content":"What changed?","message_id":"user-1","_turn_id":"spoken-turn"},
          {"role":"assistant","content":"An older transcript reply.","message_id":"reply-1","_turn_id":"spoken-turn"}
        ]}
        """)
        stream.emit(.done(DoneStreamEvent(session: completed)))

        XCTAssertNil(viewModel.talkReplyText)
    }

    func testTalkReplyIsAbsentWhenTheStartResponseHasNoTurnID() async throws {
        let stream = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: stream) { request in
            XCTAssertEqual(request.url?.path, "/api/chat/start")
            return apiTestJSONResponse(#"{"session_id":"session-abc","stream_id":"stream-1"}"#, for: request)
        }

        let result = await viewModel.sendSpokenTurn("What changed?")
        XCTAssertEqual(result, .started)
        stream.emit(.token("A reply without a turn ID."))

        XCTAssertNil(viewModel.talkReplyText)
    }

    /// TAL-2858: Talk mode's state reaches the chat's Live Activity with the chat's session and title.
    func testTalkModesStateReachesTheChatsLiveActivity() throws {
        let activities = SpyChatLiveActivityManager()
        let viewModel = try makeViewModel(liveActivityManager: activities) { request in
            XCTFail("Unexpected request \(request.url?.path ?? "")")
            throw URLError(.badURL)
        }

        viewModel.showTalkActivity(.speaking)
        viewModel.showTalkActivity(nil)

        let chat = (sessionID: viewModel.talkSessionID, title: viewModel.displayTitle)
        XCTAssertNotNil(chat.sessionID)
        XCTAssertEqual(activities.talks, [
            .init(state: .speaking, sessionID: chat.sessionID, sessionTitle: chat.title),
            .init(state: nil, sessionID: chat.sessionID, sessionTitle: chat.title),
        ])
    }

    /// The whole turn was a stop phrase (TAL-2852): nothing started, so the spoken message rolls back.
    func testAStopPhraseEndsWithoutLeavingTheSpokenMessage() async throws {
        let viewModel = try makeViewModel { request in
            apiTestJSONResponse(#"{"ok": true, "status": "suppressed", "reason": "voice_stopped"}"#, for: request)
        }

        let result = await viewModel.sendSpokenTurn("goodbye")

        XCTAssertEqual(result, .voiceStopped)
        XCTAssertEqual(viewModel.messages.count, 0)
        XCTAssertFalse(viewModel.talkTurnIsRunning)
    }

    /// Talk playback goes through the Listen owner, but Talk mode's own surface replaces the playback bar and its
    /// audio session stays Talk mode's, through a pause and resume from the Lock Screen too.
    func testTalkAudioPlaysThroughListenWithoutItsBarOrSession() async throws {
        let audioSession = SpyListenAudioSession()
        let viewModel = try makeViewModel(listenAudioSession: audioSession) { request in
            XCTFail("Unexpected request \(request.url?.path ?? "")")
            throw URLError(.badURL)
        }
        let player = SpyListenAudioPlayer()
        var finished = 0

        XCTAssertTrue(viewModel.playTalkAudio(player) { finished += 1 })
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
        XCTAssertFalse(viewModel.showsListenPlaybackBar)
        viewModel.toggleListenPlaybackPlayPause()
        viewModel.toggleListenPlaybackPlayPause()
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
        XCTAssertEqual(audioSession.activateCount, 0)

        player.finishPlayback()
        XCTAssertEqual(finished, 1)
        XCTAssertEqual(audioSession.deactivateCount, 0)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .idle)

        XCTAssertTrue(viewModel.playTalkAudio(player) { finished += 1 })
        viewModel.stopTalkAudio()
        XCTAssertEqual(finished, 1, "Stopping never reports a natural finish.")
        XCTAssertEqual(viewModel.listenPlaybackPhase, .idle)
    }
}
