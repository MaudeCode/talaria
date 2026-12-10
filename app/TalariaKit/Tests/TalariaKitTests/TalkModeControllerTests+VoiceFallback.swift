import XCTest
@testable import TalariaKit

/// The device voice taking over from a server voice that failed (TAL-3086): no doomed `POST /api/tts` after a
/// permanent refusal, one notice per condition, and a reply cut off mid-stream finished on the device.
extension TalkModeControllerTests {
    /// Speaks one turn whose finished reply plays through a data player, and listens again.
    private func speakFinishedTurn(_ turn: Int) async throws {
        let starts = recognizer.startCount
        try await say("hi")
        try await waitUntil { self.conversation.sentTurns.count == turn }
        conversation.talkTurnIsRunning = false
        try await pass(100)
        try await waitUntil { self.controller.state == .speaking }
        conversation.finishPlayback()
        try await waitForListening(after: starts)
    }

    func testAStreamRefusedForGoodSpeaksOnTheDeviceWithoutPostingTTSAndNoticesOnce() async throws {
        speech.stream = .failed(.quotaExceeded)
        speech.serverAudio = Data("server".utf8)
        conversation.talkReplyText = "Answer"
        try await startListening()

        try await speakFinishedTurn(1)
        let notice = controller.notice
        XCTAssertEqual(notice?.text, TalkVoiceFailure.quotaExceeded.notice)
        try await speakFinishedTurn(2)

        XCTAssertEqual(speech.readAloudServerVoice, [false, false], "no POST /api/tts after the stream's refusal")
        XCTAssertEqual(dataPlayers.map(\.audio), ["device", "device"])
        XCTAssertEqual(controller.notice, notice, "the same condition is noticed once")
        XCTAssertTrue(controller.isActive)
    }

    /// A refusal learned from `POST /api/tts` behind a `409` stream stops later turns posting it; a new condition is
    /// noticed again.
    func testATTSRefusalForGoodSkipsTTSOnLaterTurnsAndEachConditionIsNoticed() async throws {
        speech.stream = .unsupported
        speech.serverFailure = .authFailed
        conversation.talkReplyText = "Answer"
        try await startListening()

        try await speakFinishedTurn(1)
        let first = controller.notice
        XCTAssertEqual(first?.text, TalkVoiceFailure.authFailed.notice)
        speech.stream = .failed(.failed)
        try await speakFinishedTurn(2)

        XCTAssertEqual(speech.readAloudServerVoice, [true, false])
        XCTAssertEqual(dataPlayers.map(\.audio), ["device", "device"])
        XCTAssertEqual(controller.notice?.text, TalkVoiceFailure.failed.notice)
        XCTAssertNotEqual(controller.notice?.id, first?.id)
    }

    /// The server cut the stream off after its first sentence (`speech_failed`): the audio that arrived plays out, the
    /// reply is spoken again on the device, and Talk mode listens again.
    func testAStreamCutOffMidReplyFinishesOnTheDeviceVoiceAndListensAgain() async throws {
        speech.serverAudio = Data("server".utf8)
        let player = try await speakStreamedReply()
        controller.receiveSpeechFailure(sessionID: "session-1", turnID: "turn-1", failure: .quotaExceeded)
        speech.failStream()
        try await waitUntil { player.inputFinished || !self.controller.isActive }
        XCTAssertTrue(controller.isActive, "a cut-off stream keeps Talk mode running")

        conversation.talkReplyText = "Hello there"
        conversation.talkTurnIsRunning = false
        conversation.finishPlayback()
        try await waitUntil { self.dataPlayers.count == 1 }
        XCTAssertEqual(speech.readAloudServerVoice, [false])
        XCTAssertEqual(speech.deviceTexts, ["script: Hello there"])
        XCTAssertEqual(controller.state, .speaking)
        XCTAssertEqual(controller.notice?.text, TalkVoiceFailure.quotaExceeded.notice)

        conversation.finishPlayback()
        try await waitForListening(after: 1)
    }

    /// A transport failure with no `speech_failed` falls back too, noticed as the server voice failing.
    func testAStreamThatDropsMidReplyWithoutAConditionIsNoticedAsAFailedVoice() async throws {
        let player = try await speakStreamedReply()
        speech.failStream()
        try await waitUntil { player.inputFinished || !self.controller.isActive }
        conversation.talkTurnIsRunning = false
        conversation.finishPlayback()
        try await waitUntil { self.dataPlayers.count == 1 }

        XCTAssertTrue(controller.isActive)
        XCTAssertEqual(speech.deviceTexts, ["script: Hello"])
        XCTAssertEqual(controller.notice?.text, TalkVoiceFailure.failed.notice)
    }
}
