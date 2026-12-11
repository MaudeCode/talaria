import XCTest
@testable import TalariaKit

/// Talking over a reply (TAL-2857). The room reads 0.1 (−45 dB) before playback, so with the 3× multiplier a 0.6
/// (−20 dB) voice interrupts once the 500 ms grace window has passed and it has held for 200 ms.
extension TalkModeControllerTests {
    private static let bargeIn = TalkTiming(
        endOfSpeechMilliseconds: 1_000, thinkingSound: true,
        bargeIn: TalkBargeInTiming(graceMilliseconds: 500, thresholdMultiplier: 3)
    )

    /// Lets `milliseconds` pass in the barge-in watch's 20 ms readings.
    private func read(_ milliseconds: Int) async throws {
        for _ in 0..<(milliseconds / 20) {
            try await waitUntil { self.clock.sleeperCount > 0 }
            await clock.advance(by: .milliseconds(20))
        }
    }

    /// A streamed reply plays after 300 ms of a quiet room; returns its player.
    private func playReplyWithBargeIn() async throws -> FakeTalkStreamPlayer {
        speech.timingValue = Self.bargeIn
        speech.useLiveStream()
        conversation.talkReplyText = "Hello"
        try await startListening()
        try await say("hi")
        try await waitUntil { self.streamPlayers.count == 1 }
        XCTAssertEqual(recognizer.monitorStarts, 1, "the microphone stays open from the send")
        recognizer.talkInputLevel = 0.1
        try await read(300)
        speech.yield("part-1")
        try await waitUntil { self.controller.state == .speaking }
        try await read(500)
        return streamPlayers[0]
    }

    /// Talks over the reply until the reading 200 ms after the first loud one, and waits for the next turn's capture.
    private func talkOverReply() async throws {
        recognizer.talkInputLevel = 0.6
        try await read(220)
        try await waitForListening(after: 1)
    }

    func testTalkingOverAStreamingReplyStopsTheTurnOnceAndHearsTheWordsSinceTheTrigger() async throws {
        let player = try await playReplyWithBargeIn()
        try await talkOverReply()

        XCTAssertEqual(controller.state, .listening)
        XCTAssertEqual(conversation.stopTurnCount, 1)
        XCTAssertEqual(conversation.stopCount, 1, "the reply's audio stops")
        try await waitUntil { self.speech.streamClosed }
        // The first loud reading began the interruption a tick before it; the capture replays from there.
        XCTAssertEqual(recognizer.replays, [nil, .milliseconds(220)])

        speech.yield("late-part")
        conversation.finishes[0]()
        try await pass(300)
        XCTAssertEqual(player.parts, ["part-1"], "a closed stream feeds nothing")
        XCTAssertEqual(recognizer.startCount, 2, "a stale finish restarts nothing")
        XCTAssertEqual(conversation.stopTurnCount, 1)
    }

    /// Server speech-to-text has no transcript until the clip is sent: the interruption alone counts as heard, so a short
    /// one ends its turn after the end-of-speech pause.
    func testAShortInterruptionEndsItsTurnAfterTheEndOfSpeechPause() async throws {
        _ = try await playReplyWithBargeIn()
        try await talkOverReply()
        recognizer.finishedText = "wait"
        try await pass(1_000)

        try await waitUntil { self.conversation.sentTurns == ["hi", "wait"] }
    }

    func testTalkingOverABackgroundCheckinStartsTheNextTurnWithThoseWords() async throws {
        speech.timingValue = Self.bargeIn
        speech.serverAudio = Data("check-in".utf8)
        try await startListening()
        controller.receiveCheckin(sessionID: "session-1", text: "Still looking through those logs.")
        try await waitUntil { self.controller.state == .speaking }
        try await read(500)
        try await talkOverReply()
        XCTAssertEqual(conversation.stopCount, 1)
        XCTAssertEqual(conversation.stopTurnCount, 0)
        XCTAssertEqual(recognizer.replays, [nil, .milliseconds(220)])
        recognizer.finishedText = "Check this file too"
        try await pass(1_000)
        try await waitUntil { self.conversation.sentTurns == ["Check this file too"] }
    }

    func testTalkingOverAFinishedTurnsReplyOnlyStopsItsAudio() async throws {
        _ = try await playReplyWithBargeIn()
        conversation.talkTurnIsRunning = false
        try await talkOverReply()

        XCTAssertEqual(conversation.stopTurnCount, 0)
        XCTAssertEqual(conversation.stopCount, 1)
        XCTAssertEqual(controller.state, .listening)
    }

    func testSpokenWakeupPlaybackUsesTheSameBargeIn() async throws {
        speech.timingValue = Self.bargeIn
        speech.useLiveStream()
        try await startListening()
        receiveWakeup()
        try await waitUntil { self.streamPlayers.count == 1 }
        recognizer.talkInputLevel = 0.1
        try await read(300)
        speech.yield("result")
        try await waitUntil { self.controller.state == .speaking }
        try await read(500)
        try await talkOverReply()
        XCTAssertEqual(conversation.stopCount, 1)
        XCTAssertEqual(speech.openedTurnIDs, ["wake-1"])
        try await waitUntil { self.speech.streamClosed }
    }

    /// A wakeup's or a cached reply's audio can start before the microphone's first 20 ms reading (TAL-3088).
    func testAReplyThatPlaysBeforeTheFirstReadingCanStillBeTalkedOver() async throws {
        speech.timingValue = Self.bargeIn
        speech.useLiveStream()
        try await startListening()
        receiveWakeup()
        try await waitUntil { self.streamPlayers.count == 1 }
        speech.yield("result")
        try await waitUntil { self.controller.state == .speaking }
        recognizer.talkInputLevel = 0.1
        try await read(500)
        try await talkOverReply()

        XCTAssertEqual(conversation.stopCount, 1)
        XCTAssertEqual(recognizer.replays.last, .milliseconds(220))
    }

    /// The open microphone obeys App Lock's background deadline like listening does: Talk mode ends, and nothing the
    /// locked phone hears stops the turn.
    func testAppLockEndsTalkModeWhileTheBargeInMicrophoneIsOpen() async throws {
        _ = try await playReplyWithBargeIn()
        appLocked = true
        recognizer.talkInputLevel = 0.6
        try await read(20)

        try await assertEnded(.failed(String(localized: "Unlock Talaria in the app first.")), "App Lock")
        XCTAssertEqual(conversation.stopTurnCount, 0)
    }

    /// Mute closes the barge-in microphone and leaves the reply playing; unmute opens it again for the same reply
    /// (TAL-3135).
    func testUnmuteDuringAReplyReopensTheBargeInMicrophone() async throws {
        let player = try await playReplyWithBargeIn()
        controller.toggleMute()
        XCTAssertEqual(conversation.stopCount, 0)
        controller.toggleMute()
        XCTAssertEqual(recognizer.monitorStarts, 2, "only a closed barge-in microphone opens again")
        XCTAssertEqual(controller.state, .speaking)

        try await read(500)
        try await talkOverReply()
        XCTAssertEqual(conversation.stopCount, 1)
        XCTAssertEqual(player.parts, ["part-1"])
    }

    func testWithBargeInOffNothingCapturesWhileTheReplyPlays() async throws {
        _ = try await speakStreamedReply()

        XCTAssertEqual(recognizer.monitorStarts, 0)
        XCTAssertEqual(recognizer.startCount, 1)
        XCTAssertEqual(controller.state, .speaking)
    }
}
