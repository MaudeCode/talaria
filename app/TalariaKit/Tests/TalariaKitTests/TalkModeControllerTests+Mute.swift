import XCTest
@testable import TalariaKit

/// Mute closes the microphone only: a reply being prepared or spoken plays to its end, and Talk mode shows Muted once it
/// has (TAL-3135).
extension TalkModeControllerTests {
    func testMuteWhileSpeakingKeepsTheReplyPlayingAndUnmuteListensOnceItEnded() async throws {
        let player = try await speakStreamedReply()
        let cancels = recognizer.cancelCount
        controller.toggleMute()
        XCTAssertEqual(controller.state, .speaking)
        XCTAssertEqual(recognizer.cancelCount, cancels + 1)
        speech.yield("part-2")
        speech.finishStream()
        try await waitUntil { player.inputFinished }
        XCTAssertEqual(player.parts, ["part-1", "part-2"])
        XCTAssertEqual(conversation.stopCount, 0)

        conversation.talkTurnIsRunning = false
        conversation.finishPlayback()
        try await waitUntil { self.controller.state == .muted }
        XCTAssertEqual(recognizer.startCount, 1, "a muted Talk mode starts no capture")

        controller.toggleMute()
        try await waitForListening(after: 1)
        XCTAssertEqual(session.activateCount, 2, "unmute activates the audio session before listening")
    }

    func testMuteWhileThinkingKeepsTheTurnAndItsToneAndSpeaksTheReply() async throws {
        speech.useLiveStream()
        conversation.talkReplyText = "Hello"
        try await startListening()
        try await say("hi")
        try await waitUntil { self.streamPlayers.count == 1 }
        controller.toggleMute()
        XCTAssertEqual(controller.state, .thinking)
        XCTAssertTrue(tone.isPlaying)

        speech.yield("part-1")
        try await waitUntil { self.controller.state == .speaking }
        XCTAssertEqual(streamPlayers[0].parts, ["part-1"])
        XCTAssertEqual(conversation.stopTurnCount, 0)
    }

    func testASpokenWakeupPlaysWhileMuted() async throws {
        try await startListening()
        controller.toggleMute()
        speech.useLiveStream()
        receiveWakeup()
        XCTAssertEqual(controller.state, .thinking)
        try await waitUntil { self.streamPlayers.count == 1 }
        speech.yield("result")
        speech.finishStream()
        try await waitUntil { self.controller.state == .speaking && self.streamPlayers[0].inputFinished }
        conversation.finishPlayback()
        try await waitUntil { self.controller.state == .muted }
        XCTAssertEqual(recognizer.startCount, 1, "nothing captured while muted")
    }

    func testACheckinPlaysWhileMuted() async throws {
        speech.serverAudio = Data("check-in".utf8)
        try await startListening()
        controller.toggleMute()
        controller.receiveCheckin(sessionID: "session-1", text: "Still checking.")
        try await waitUntil { self.controller.state == .speaking }
        XCTAssertEqual(dataPlayers.map(\.audio), ["check-in"])
        conversation.finishPlayback()
        XCTAssertEqual(controller.state, .muted)
        XCTAssertEqual(recognizer.startCount, 1, "nothing captured while muted")
    }

    /// An interruption still silences a reply the user let play while muted, and their mute outlasts it.
    func testAnInterruptionStopsAMutedReplyAndTheMuteHolds() async throws {
        let player = try await speakStreamedReply()
        controller.toggleMute()
        session.send(.interruptionBegan)
        XCTAssertEqual(controller.state, .muted)
        XCTAssertEqual(conversation.stopCount, 1)
        speech.yield("cut off")
        await drainMainActor()
        XCTAssertEqual(player.parts, ["part-1"])

        session.send(.interruptionEnded(shouldResume: true))
        await drainMainActor()
        XCTAssertEqual(controller.state, .muted)
        XCTAssertEqual(recognizer.startCount, 1)
    }

    /// An interruption took the audio session: a wakeup waits for it to end and a check-in is dropped, so nothing plays
    /// into the inactive session and Talk mode stays Muted until it resumes.
    func testAnInterruptionHoldsWakeupsAndCheckinsUntilItEnds() async throws {
        speech.serverAudio = Data("check-in".utf8)
        try await startListening()
        session.send(.interruptionBegan)
        speech.useLiveStream()
        receiveWakeup()
        controller.receiveCheckin(sessionID: "session-1", text: "Still checking.")
        await drainMainActor()
        XCTAssertEqual(controller.state, .muted)
        XCTAssertTrue(speech.openedTurnIDs.isEmpty)
        XCTAssertTrue(speech.readAloudTexts.isEmpty)

        session.send(.interruptionEnded(shouldResume: true))
        try await waitUntil { self.speech.openedTurnIDs == ["wake-1"] }
        XCTAssertEqual(session.activateCount, 2, "the session is back before the wakeup plays")
    }
}
