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
