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
        let viewModel = try makeViewModel(sessionSummary: SessionSummary(title: "New Chat"), handler: expectRequest(path: "/api/chat/start", reply: #"{"session_id":"created","stream_id":"stream-1"}"#))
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
        let viewModel = try makeViewModel(sessionSummary: SessionSummary(title: "New Chat"), handler: expectRequest(path: "/api/chat/start", reply: #"{"session_id":"created","stream_id":"stream-1"}"#))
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

    /// CarPlay has no chat screen syncing the transcript, so a wakeup's settled reply is read afresh (TAL-3088).
    func testAWakeupsSettledReplyIsReadAfreshFromTheSession() async throws {
        let session = String(decoding: try sharedContractFixture("spoken-reply"), as: UTF8.self)
        let viewModel = try makeViewModel(handler: expectRequest(path: "/api/session", reply: #"{"session":\#(session)}"#))
        viewModel.adoptSpokenWakeup(streamID: "wake-stream", turnID: "spoken-turn")
        XCTAssertNil(viewModel.talkReplyText)

        await viewModel.refreshTalkReply()

        XCTAssertEqual(viewModel.talkReplyText, "The first part.\n\nThe second part.")
    }

    func testTalkReplyIsAbsentWhenTheSettledTranscriptCannotPairIt() async throws {
        let rows: [(name: String, messages: String)] = [
            ("transcript rows have no turn ID", """
            {"role":"user","content":"What changed?","message_id":"user-1"},
            {"role":"assistant","content":"An unstamped reply.","message_id":"reply-1","_spoken_reply":"An unstamped reply."}
            """),
            ("the server omits the settled reply field", """
            {"role":"user","content":"What changed?","message_id":"user-1","_turn_id":"spoken-turn"},
            {"role":"assistant","content":"An older transcript reply.","message_id":"reply-1","_turn_id":"spoken-turn"}
            """),
        ]
        for row in rows {
            let stream = SpySSEStreamingClient()
            let viewModel = try makeViewModel(streamClient: stream) { request in
                XCTAssertEqual(request.url?.path, "/api/chat/start")
                return apiTestJSONResponse(
                    #"{"session_id":"session-abc","stream_id":"stream-1","turn_id":"spoken-turn"}"#, for: request
                )
            }

            let result = await viewModel.sendSpokenTurn("What changed?")
            XCTAssertEqual(result, .started, row.name)
            let completed = try makeSessionDetail(#"{"session_id":"session-abc","messages":[\#(row.messages)]}"#)
            stream.emit(.done(DoneStreamEvent(session: completed)))

            XCTAssertNil(viewModel.talkReplyText, row.name)
        }
    }

    func testTalkReplyIsAbsentWhenTheStartResponseHasNoTurnID() async throws {
        let stream = SpySSEStreamingClient()
        let viewModel = try makeViewModel(streamClient: stream, handler: expectRequest(path: "/api/chat/start", reply: #"{"session_id":"session-abc","stream_id":"stream-1"}"#))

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

        viewModel.showTalkActivity(.speaking, muted: true)
        viewModel.showTalkActivity(nil, muted: false)

        let chat = (sessionID: viewModel.talkSessionID, title: viewModel.displayTitle)
        XCTAssertNotNil(chat.sessionID)
        XCTAssertEqual(activities.talks, [
            .init(state: .speaking, muted: true, sessionID: chat.sessionID, sessionTitle: chat.title),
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

    /// A reply whose engine would not start is stopped, so its engine and level tap are released (TAL-3088).
    func testATalkReplyThatCannotStartIsStopped() throws {
        let viewModel = try makeViewModel { request in
            XCTFail("Unexpected request \(request.url?.path ?? "")")
            throw URLError(.badURL)
        }
        let player = SpyListenAudioPlayer()
        player.playResult = false

        XCTAssertFalse(viewModel.playTalkAudio(player) {})
        XCTAssertEqual(player.stopCount, 1)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .idle)
    }
}
