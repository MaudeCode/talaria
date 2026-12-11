import XCTest
@testable import TalariaKit

/// Talk mode's conversation loop with controlled recognition, speech, playback, audio session and screen hold
/// (TAL-1474). The Agent's end-of-speech time is 1 s here.
@MainActor
final class TalkModeControllerTests: XCTestCase {
    var clock: ManualTestClock!
    var conversation: FakeTalkConversation!
    var recognizer: FakeTalkRecognizer!
    var session: FakeTalkAudioSession!
    var tone: FakeThinkingTone!
    private var defaults: UserDefaults!
    private var screenHolds: [Bool] = []
    var appLocked = false
    var streamPlayers: [FakeTalkStreamPlayer] = []
    var dataPlayers: [(audio: String, player: SpyListenAudioPlayer)] = []
    /// The chat's Talk event feed; each connection replays its next scripted attempt.
    var eventStream = ScriptedSessionEventClient(attempts: [])
    var controller: TalkModeController!

    override func setUp() async throws {
        clock = ManualTestClock()
        conversation = FakeTalkConversation()
        recognizer = FakeTalkRecognizer()
        session = FakeTalkAudioSession()
        tone = FakeThinkingTone()
        defaults = .ephemeral("talk-mode")
        screenHolds = []
        appLocked = false
        streamPlayers = []
        dataPlayers = []
        eventStream = ScriptedSessionEventClient(attempts: [])
        controller = TalkModeController(
            audioSession: session,
            thinkingTone: tone,
            holdScreen: { [unowned self] in screenHolds.append($0) },
            makeStreamPlayer: { [unowned self] format in
                let player = FakeTalkStreamPlayer()
                player.format = format
                streamPlayers.append(player)
                return player
            },
            makeDataPlayer: { [unowned self] data in
                let player = SpyListenAudioPlayer()
                dataPlayers.append((String(decoding: data, as: UTF8.self), player))
                return player
            },
            clock: clock,
            defaults: defaults,
            locksBackgroundWork: { [unowned self] in appLocked },
            makeEventStream: { [unowned self] in eventStream }
        )
    }

    override func tearDown() async throws {
        controller.end()
    }

    // MARK: - Helpers

    var speech: FakeTalkSpeech { conversation.speech }

    func startListening() async throws {
        let starts = recognizer.startCount
        controller.start(in: conversation, recognizer: recognizer)
        try await waitForListening(after: starts)
    }

    /// Waits for a new recording to start and its silence watch to wait on the clock.
    func waitForListening(after starts: Int) async throws {
        try await waitUntil { self.recognizer.startCount > starts && self.clock.sleeperCount > 0 }
    }

    /// Lets `milliseconds` pass while the silence watch keeps waiting, in its 25 ms readings (TAL-3138).
    func pass(_ milliseconds: Int) async throws {
        for _ in 0..<(milliseconds / 25) {
            try await waitUntil { self.clock.sleeperCount > 0 }
            await clock.advance(by: .milliseconds(25))
        }
    }

    /// Says `text`, then stays quiet for the whole end-of-speech time.
    func say(_ text: String) async throws {
        recognizer.talkTranscript = text
        recognizer.talkInputLevel = 0.6
        try await pass(100)
        recognizer.talkInputLevel = 0
        try await pass(1_000)
    }

    /// A turn whose reply streams: the first part has arrived and plays.
    func speakStreamedReply(format: TalkAudioFormat = .mp3) async throws -> FakeTalkStreamPlayer {
        speech.useLiveStream(format: format)
        conversation.talkReplyText = "Hello"
        try await startListening()
        try await say("hi")
        try await waitUntil { self.streamPlayers.count == 1 }
        speech.yield("part-1")
        try await waitUntil { self.controller.state == .speaking }
        return streamPlayers[0]
    }

    /// TAL-3141: the reply plays in the format the server answered with.
    func testAStreamedReplyPlaysInTheFormatTheServerAnswered() async throws {
        let player = try await speakStreamedReply(format: .pcm(sampleRate: 24_000, channels: 1))
        XCTAssertEqual(player.format, .pcm(sampleRate: 24_000, channels: 1))
        XCTAssertEqual(player.parts, ["part-1"])
    }

    // MARK: - Listening and sending

    func testCheckinSpeaksWhileWaitingAndTheFirstReplyAudioTakesOver() async throws {
        speech.useLiveStream()
        speech.serverAudio = Data("check-in".utf8)
        try await startListening()
        try await say("Check the timetable")
        try await waitUntil { self.speech.openedStreamCount == 1 }

        controller.receiveCheckin(sessionID: "session-1", text: "I’m still checking the timetable.")
        try await waitUntil { self.controller.state == .speaking }
        XCTAssertEqual(controller.caption, "I’m still checking the timetable.")
        XCTAssertEqual(dataPlayers.map(\.audio), ["check-in"])

        conversation.talkReplyText = "The station opens at nine."
        speech.yield("reply")
        try await waitUntil { self.controller.caption == "The station opens at nine." && self.conversation.played.count == 2 }
        XCTAssertEqual(conversation.stopCount, 1)
        controller.receiveCheckin(sessionID: "session-1", text: "Drop this while playing the reply.")
        speech.finishStream()
        try await waitUntil { self.streamPlayers[0].inputFinished }
        conversation.talkTurnIsRunning = false
        conversation.finishPlayback()
        try await waitForListening(after: 1)
        XCTAssertEqual(speech.readAloudTexts, ["I’m still checking the timetable."])
    }

    func testDropsCheckinsWhileTheUserSpeaks() async throws {
        try await startListening()
        recognizer.talkTranscript = "A new question"
        recognizer.talkInputLevel = 0.6
        controller.receiveCheckin(sessionID: "session-1", text: "Drop this while listening.")
        try await say("A new question")
        try await waitUntil { self.conversation.sentTurns == ["A new question"] }
        XCTAssertTrue(speech.readAloudTexts.isEmpty)
    }

    /// A short heads-up before tools run fills the reply text; the turn still thinks, so a check-in plays.
    func testACheckinSpeaksAfterAnInterimHeadsUpWhileTheTurnThinks() async throws {
        speech.useLiveStream()
        speech.serverAudio = Data("check-in".utf8)
        try await startListening()
        try await say("Check the timetable")
        try await waitUntil { self.speech.openedStreamCount == 1 }
        conversation.talkReplyText = "Let me look that up."

        controller.receiveCheckin(sessionID: "session-1", text: "Still checking.")
        try await waitUntil { self.controller.state == .speaking }
        XCTAssertEqual(controller.caption, "Still checking.")
        XCTAssertEqual(dataPlayers.map(\.audio), ["check-in"])
    }

    /// Once the turn has finished, its reply is being prepared to speak, so a late check-in stays silent.
    func testACheckinAfterTheTurnFinishedStaysSilent() async throws {
        conversation.talkReplyText = "Answer"
        try await startListening()
        try await say("hi")
        try await waitUntil { self.conversation.sentTurns.count == 1 }
        conversation.talkTurnIsRunning = false

        controller.receiveCheckin(sessionID: "session-1", text: "Still checking.")
        try await pass(25)
        try await waitUntil { self.controller.state == .speaking }
        XCTAssertEqual(speech.readAloudTexts, ["Answer"])
    }

    func testCheckinSpeaksInALiveReplyGapAndYieldsToMoreAudio() async throws {
        speech.serverAudio = Data("check-in".utf8)
        let reply = try await speakStreamedReply()
        reply.hasBufferedAudio = false

        controller.receiveCheckin(sessionID: "session-1", text: "I’m still checking the timetable.")
        try await waitUntil { self.controller.caption == "I’m still checking the timetable." }
        let checkin = try XCTUnwrap(dataPlayers.first?.player)
        XCTAssertEqual(checkin.playCount, 1)
        XCTAssertEqual(conversation.played.count, 1, "The live reply remains the conversation's player")

        speech.yield("reply continued")
        try await waitUntil { reply.parts.count == 2 }
        XCTAssertEqual(checkin.stopCount, 1)
        XCTAssertEqual(reply.stopCount, 0)
        XCTAssertEqual(controller.caption, "Hello")
    }

    func testAPauseAsLongAsTheEndOfSpeechTimeSendsTheTurnAndAShorterOneDoesNot() async throws {
        try await startListening()
        XCTAssertEqual(speech.warmCount, 1)
        XCTAssertEqual(screenHolds, [true])
        XCTAssertEqual(session.activateCount, 1)

        recognizer.talkTranscript = "What is the weather"
        recognizer.talkInputLevel = 0.6
        try await pass(100)
        XCTAssertTrue(controller.isVoiced)
        XCTAssertEqual(controller.caption, "What is the weather")
        recognizer.talkTranscript = "What is the weather today"
        try await pass(100)
        XCTAssertEqual(conversation.prepareCount, 1, "The first words heard start a new chat's session, once per turn")
        recognizer.talkInputLevel = 0
        try await pass(900)
        XCTAssertEqual(conversation.sentTurns, [])
        XCTAssertEqual(controller.state, .listening)

        try await pass(100)
        try await waitUntil { self.conversation.sentTurns == ["What is the weather today"] }
        XCTAssertEqual(controller.state, .thinking)
        XCTAssertEqual(controller.caption, "What is the weather today")
        XCTAssertTrue(controller.captionIsDimmed)
        XCTAssertTrue(tone.isPlaying)
    }

    /// The server's end of speech for the latest partial sets the pause that ends the turn, read every 25 ms (TAL-3138).
    func testTheServersEndOfSpeechForTheLatestPartialEndsTheTurnWithinOneReading() async throws {
        try await startListening()
        recognizer.talkTranscript = "Book a table for the"
        recognizer.talkEndOfSpeechMilliseconds = 1_200
        recognizer.talkInputLevel = 0.6
        try await pass(25)
        recognizer.talkInputLevel = 0
        try await pass(500)
        XCTAssertEqual(conversation.sentTurns, [], "An open last word keeps the longer pause")

        // The reading that sees the new words starts the pause over.
        recognizer.talkTranscript = "Book a table for two"
        recognizer.talkEndOfSpeechMilliseconds = 500
        try await pass(500)
        XCTAssertEqual(conversation.sentTurns, [])
        try await pass(25)
        try await waitUntil { self.conversation.sentTurns == ["Book a table for two"] }
    }

    /// No words listens again; a turn whose transcription failed ends Talk mode with the error instead of vanishing.
    func testEmptyRecognitionListensAgainAndAFailedTranscriptionEnds() async throws {
        try await startListening()
        recognizer.finishedText = "  "
        try await say("")
        try await waitForListening(after: 1)
        XCTAssertEqual(recognizer.finishCount, 1)
        XCTAssertEqual(conversation.sentTurns, [])

        recognizer.talkCaptureFailure = "Transcription failed"
        try await say("Weather")
        try await assertEnded(.failed("Transcription failed"), "failed transcription")
        XCTAssertEqual(conversation.sentTurns, [])
    }

    /// A recognition error stops the microphone on its own: what was heard is sent at once, a silent stop listens again,
    /// and silent stops in a row end Talk mode with the error instead of showing Listening with the microphone off.
    func testCaptureThatStopsOnItsOwnSendsWhatItHeardOrListensAgainThenEnds() async throws {
        try await startListening()
        recognizer.talkTranscript = "Weather"
        try await pass(100)
        recognizer.talkCaptureHasStopped = true
        try await pass(25)
        try await waitUntil { self.conversation.sentTurns == ["Weather"] }

        try await setUp()
        try await startListening()
        for stop in 1...TalkModeController.silentCaptureStopLimit {
            recognizer.talkCaptureFailure = "No speech detected"
            recognizer.talkCaptureHasStopped = true
            try await pass(25)
            if stop < TalkModeController.silentCaptureStopLimit {
                try await waitForListening(after: stop)
                XCTAssertEqual(controller.state, .listening)
            }
        }
        try await assertEnded(.failed("No speech detected"), "silent stops")
        XCTAssertEqual(recognizer.startCount, TalkModeController.silentCaptureStopLimit)
        XCTAssertEqual(conversation.sentTurns, [])
    }

    /// Once App Lock's background deadline passes, the locked phone stops listening and sends nothing (TAL-1470).
    func testAppLockEndsListeningAndRefusesTheTurn() async throws {
        try await startListening()
        recognizer.talkTranscript = "Weather"
        try await pass(100)
        appLocked = true
        try await pass(25)
        try await assertEnded(.failed("Unlock Talaria in the app first."), "App Lock")
        XCTAssertEqual(conversation.sentTurns, [])
    }

    /// TAL-2915: the server ships Settings › Speech › Thinking sound as `talk.thinking_sound`.
    func testThinkingToneStaysOffWhenTheThinkingSoundSwitchIsOff() async throws {
        speech.timingValue.thinkingSound = false
        try await startListening()
        try await say("hi")
        try await waitUntil { self.controller.state == .thinking }
        XCTAssertEqual(tone.startCount, 0)
    }

    // MARK: - Speaking

    func testSpokenWakeupPlaysItsOwnTurnOnceAndReturnsToListening() async throws {
        speech.useLiveStream()
        try await startListening()
        receiveWakeup()
        receiveWakeup()
        try await waitUntil { self.streamPlayers.count == 1 }
        XCTAssertEqual(speech.openedTurnIDs, ["wake-1"])
        speech.yield("result")
        speech.finishStream()
        try await waitUntil { self.controller.state == .speaking && self.streamPlayers.first?.inputFinished == true }
        conversation.finishPlayback()
        try await waitForListening(after: 1)
        XCTAssertTrue(conversation.sentTurns.isEmpty)
    }

    func testSpokenWakeupWaitsForTheActiveReplyToFinishPlaying() async throws {
        let first = try await speakStreamedReply()
        receiveWakeup()
        XCTAssertEqual(speech.openedTurnIDs, ["turn-1"])
        speech.finishStream()
        try await waitUntil { first.inputFinished }
        speech.useLiveStream()
        conversation.talkTurnIsRunning = false
        conversation.finishPlayback()
        try await waitUntil { self.speech.openedTurnIDs.count == 2 }
        XCTAssertEqual(speech.openedTurnIDs, ["turn-1", "wake-1"])
    }

    /// CarPlay and a locked phone have no chat screen: the wakeup arrives on Talk mode's own event feed, and the chat
    /// screen's copy of the same announcement is not spoken again.
    func testAWakeupOnTalkModesOwnFeedSpeaksOnceWhenTheChatScreenAnnouncesItToo() async throws {
        speech.useLiveStream()
        conversation.talkEventsURL = URL(string: "https://example.test/api/session/stream?session_id=session-1&talk=1")
        eventStream = ScriptedSessionEventClient(attempts: [[
            .frame(.spokenTurnStarted(sessionID: "session-1", streamID: "wake-stream-1", turnID: "wake-1", source: nil)),
            .fail
        ]])
        controller.start(in: conversation, recognizer: recognizer)
        try await waitUntil { self.eventStream.stopCount == 1 }
        XCTAssertEqual(controller.state, .thinking, "the feed's wakeup starts its reply")
        XCTAssertEqual(conversation.runEvents, ["sync server_turn_started", "adopt wake-1"],
                       "the chat attaches to the run first, so its turn reads as running until the reply has finished")

        receiveWakeup()
        try await waitUntil { self.streamPlayers.count == 1 }
        speech.yield("result")
        speech.finishStream()
        try await waitUntil { self.controller.state == .speaking && self.streamPlayers.first?.inputFinished == true }
        conversation.finishPlayback()
        try await waitForListening(after: 0)
        XCTAssertEqual(speech.openedTurnIDs, ["wake-1"])
    }

    /// With no chat screen syncing the transcript, a wakeup's finished reply is read afresh before it is spoken.
    func testAWakeupsFinishedReplyIsReadAfreshWhenTheTranscriptLacksIt() async throws {
        conversation.refreshedReplyText = "The build finished."
        try await startListening()
        receiveWakeup()
        try await waitUntil { self.controller.state == .speaking }
        XCTAssertEqual(conversation.refreshCount, 1)
        XCTAssertEqual(speech.readAloudTexts, ["The build finished."])
    }

    func receiveWakeup() {
        controller.receiveSpokenWakeup(sessionID: "session-1", streamID: "wake-stream-1", turnID: "wake-1", in: conversation)
    }

    func testWithoutATurnIDTalkListensAgainWithoutOpeningSpeech() async throws {
        conversation.talkTurnID = nil
        speech.stream = .empty
        try await startListening()
        try await say("hi")
        try await waitUntil { self.conversation.sentTurns.count == 1 }
        conversation.talkTurnIsRunning = false
        try await pass(100)
        try await waitForListening(after: 1)

        XCTAssertEqual(speech.openedStreamCount, 0)
        XCTAssertEqual(speech.readAloudTexts, [])
    }

    func testTheReplySpeaksFromTheFirstStreamedPartAndListeningResumesOnceItPlayedAndTheTurnEnded() async throws {
        let player = try await speakStreamedReply()
        XCTAssertEqual(player.parts, ["part-1"])
        XCTAssertTrue(conversation.played.first === player)
        XCTAssertFalse(tone.isPlaying)
        XCTAssertFalse(controller.captionIsDimmed)
        XCTAssertEqual(controller.caption, "Hello")

        conversation.talkReplyText = "Hello there"
        try await waitUntil { self.controller.caption == "Hello there" }
        speech.yield("part-2")
        speech.finishStream()
        try await waitUntil { player.inputFinished }
        XCTAssertEqual(player.parts, ["part-1", "part-2"])

        conversation.finishPlayback()
        try await waitUntil { self.clock.sleeperCount > 0 }
        XCTAssertEqual(recognizer.startCount, 1, "The turn still runs, so the next recording waits.")
        conversation.talkTurnIsRunning = false
        await clock.advance(by: .milliseconds(100))
        try await waitForListening(after: 1)
        XCTAssertEqual(controller.state, .listening)
    }

    /// `409 speech_stream_unsupported`: the finished reply plays through `POST /api/tts`, else the on-device voice.
    func testWithoutAStreamTheFinishedReplyPlaysFromTheServerThenTheDevice() async throws {
        for (serverAudio, expected) in [("server", "server"), (nil, "device")] as [(String?, String)] {
            try await setUp()
            speech.serverAudio = serverAudio.map { Data($0.utf8) }
            conversation.talkReplyText = "Answer"
            try await startListening()
            try await say("hi")
            try await waitUntil { self.conversation.sentTurns.count == 1 }
            // The finished reply waits for the turn to end.
            conversation.talkTurnIsRunning = false
            try await pass(25)
            try await waitUntil { self.controller.state == .speaking }
            XCTAssertEqual(speech.readAloudTexts, ["Answer"])
            XCTAssertEqual(dataPlayers.map(\.audio), [expected])
            XCTAssertEqual(speech.deviceTexts, serverAudio == nil ? ["script: Answer"] : [])
            XCTAssertTrue(conversation.played.first === dataPlayers.first?.player)
            controller.end()
        }
    }

    // MARK: - Ending

    func testEveryEndingReleasesRecordingPlaybackTheSessionAndTheScreen() async throws {
        let cases: [(String, (FakeTalkConversation, FakeTalkRecognizer) -> Void, TalkModeEndReason)] = [
            ("stop phrase", { conversation, _ in conversation.sendResult = .voiceStopped }, .stopPhrase),
            ("send failure", { conversation, _ in conversation.sendResult = .failed("Offline") }, .failed("Offline")),
            ("permission", { _, recognizer in recognizer.startError = .permissionDenied("No mic") }, .permissionDenied("No mic")),
        ]
        for (name, arrange, reason) in cases {
            try await setUp()
            arrange(conversation, recognizer)
            controller.start(in: conversation, recognizer: recognizer)
            if recognizer.startError == nil {
                try await waitForListening(after: 0)
                try await say("stop")
            }
            try await assertEnded(reason, name)
        }
    }

    /// End, and playback or a run that fails mid-reply, each end Talk mode; End stops the reply still playing. A speech
    /// stream that fails mid-reply falls back to the device voice instead (TAL-3086).
    func testEndAndEveryFailureMidReplyReleaseTheReply() async throws {
        let playback = TalkModeController.playbackFailure
        let cases: [(String, (TalkModeControllerTests, FakeTalkStreamPlayer) -> Void, TalkModeEndReason)] = [
            ("End", { test, _ in test.controller.end() }, .ended),
            ("playback failure", { test, player in
                player.didFail = true
                test.conversation.finishPlayback()
            }, .failed(playback)),
            ("run failure", { test, _ in
                test.conversation.talkTurnFailure = "The Agent stopped"
                test.conversation.talkTurnIsRunning = false
                test.speech.finishStream()
                test.conversation.finishPlayback()
            }, .failed("The Agent stopped")),
        ]
        for (name, fail, reason) in cases {
            try await setUp()
            let player = try await speakStreamedReply()
            fail(self, player)
            try await assertEnded(reason, name)
            if reason == .ended {
                XCTAssertGreaterThan(conversation.stopCount, 0, "\(name): the reply stops")
            }
        }
    }

    func assertEnded(_ reason: TalkModeEndReason, _ name: String) async throws {
        try await waitUntil { !self.controller.isActive }
        XCTAssertEqual(controller.endReason, reason, name)
        XCTAssertEqual(session.restoreCount, 1, name)
        XCTAssertNil(session.onEvent, name)
        XCTAssertEqual(screenHolds, [true, false], name)
        XCTAssertFalse(tone.isPlaying, name)
        XCTAssertGreaterThan(recognizer.cancelCount, 0, name)
        XCTAssertEqual(conversation.activityStates.last, .some(nil), "\(name) removes the Live Activity")
    }

    /// TAL-2858: the Live Activity shows each state as it comes, once; a mute mid-reply keeps Speaking with Mute filled
    /// (TAL-3135).
    func testTheLiveActivityShowsEachStateOnce() async throws {
        _ = try await speakStreamedReply()
        controller.toggleMute()
        XCTAssertTrue(controller.isMuted)
        XCTAssertEqual(conversation.activityStates, [.listening, .thinking, .speaking, .speaking])
        XCTAssertEqual(conversation.activityMuted, [false, false, false, true])
    }

    func testEndStopsTheReplyAndALatePartChangesNothing() async throws {
        let player = try await speakStreamedReply()
        controller.end()
        XCTAssertEqual(conversation.stopCount, 1)
        XCTAssertEqual(controller.endReason, .ended)
        speech.yield("late")
        await drainMainActor()
        XCTAssertEqual(player.parts, ["part-1"])
        XCTAssertFalse(controller.isActive)
    }

    // MARK: - Mute, interruptions and the route

    func testAnInterruptionMutesAndItsEndListensAgainWithoutReplayingTheReply() async throws {
        let player = try await speakStreamedReply()
        session.send(.interruptionBegan)
        XCTAssertEqual(controller.state, .muted)
        XCTAssertEqual(conversation.stopCount, 1)
        speech.yield("cut off")
        await drainMainActor()
        XCTAssertEqual(player.parts, ["part-1"])

        session.send(.interruptionEnded(shouldResume: true))
        try await waitForListening(after: 1)
        XCTAssertEqual(controller.state, .listening)
        XCTAssertEqual(conversation.played.count, 1)
    }

    /// The phone call, Siri or navigation prompt deactivated Talk mode's audio session; listening activates it again
    /// first, after the interruption and after an unmute (TAL-3088).
    func testListeningAgainActivatesTheAudioSessionFirst() async throws {
        try await startListening()
        session.send(.interruptionBegan)
        session.send(.interruptionEnded(shouldResume: true))
        try await waitForListening(after: 1)
        XCTAssertEqual(session.activateCount, 2)

        controller.toggleMute()
        controller.toggleMute()
        try await waitForListening(after: 2)
        XCTAssertEqual(session.activateCount, 3)
    }

    /// A session that cannot come back ends Talk mode with its error instead of recording silence.
    func testAnAudioSessionThatCannotComeBackEndsTalkModeWithItsError() async throws {
        try await startListening()
        session.send(.routeLost)
        session.activateError = NSError(domain: "Talk", code: 1, userInfo: [NSLocalizedDescriptionKey: "The audio session is busy."])
        controller.toggleMute()

        try await assertEnded(.failed("The audio session is busy."), "reactivation")
        XCTAssertEqual(recognizer.startCount, 1)
    }

    func testLosingTheRouteMutesUntilTheUserUnmutes() async throws {
        _ = try await speakStreamedReply()
        session.send(.routeLost)
        XCTAssertEqual(controller.state, .muted)
        XCTAssertEqual(conversation.stopCount, 1)
        session.send(.interruptionEnded(shouldResume: true))
        await drainMainActor()
        XCTAssertEqual(recognizer.startCount, 1)

        controller.toggleMute()
        try await waitForListening(after: 1)
        XCTAssertEqual(controller.state, .listening)
    }

    func testMuteStopsListeningAndUnmuteListensAgain() async throws {
        try await startListening()
        controller.toggleMute()
        XCTAssertEqual(controller.state, .muted)
        XCTAssertTrue(controller.isMuted)
        XCTAssertEqual(recognizer.cancelCount, 1)
        controller.toggleMute()
        XCTAssertFalse(controller.isMuted)
        try await waitForListening(after: 1)
    }

    // MARK: - Approvals and clarifications

    func testAnApprovalPausesSpeaksANoticeAndListeningResumesAfterTheAnswer() async throws {
        for size in [TalkModeSize.strip, .full] {
            try await setUp()
            controller.setSize(size)
            try await startListening()
            conversation.talkNeedsAttention = true
            try await waitUntil { self.controller.isPausedForAttention }
            XCTAssertEqual(recognizer.cancelCount, 1)
            try await waitUntil { self.conversation.played.count == 1 }
            XCTAssertEqual(speech.deviceTexts, [String(localized: "Talaria needs your answer in the chat.")])

            conversation.talkNeedsAttention = false
            try await waitForListening(after: 1)
            XCTAssertFalse(controller.isPausedForAttention)
            XCTAssertEqual(controller.state, .listening)
            XCTAssertEqual(controller.size, size)
        }
    }

    /// An approval mid-reply stops the reply. The speech stream would start again from the first sentence, so after the
    /// answer nothing more is spoken: listening resumes once the turn has finished.
    func testAnApprovalMidReplyResumesListeningAfterTheTurnWithoutReplayingIt() async throws {
        let player = try await speakStreamedReply()
        conversation.talkNeedsAttention = true
        try await waitUntil { self.controller.isPausedForAttention }
        XCTAssertGreaterThan(conversation.stopCount, 0)

        conversation.talkNeedsAttention = false
        try await waitUntil { self.controller.state == .thinking }
        conversation.talkTurnIsRunning = false
        try await pass(100)
        try await waitForListening(after: 1)
        XCTAssertEqual(streamPlayers.count, 1, "The stream is not opened again")
        XCTAssertEqual(player.parts, ["part-1"])
    }

    // MARK: - Size and level

    func testTheSizeUsedLastOpensTheNextSessionAndSwitchingKeepsTheReplyPlaying() async throws {
        XCTAssertEqual(controller.size, .full)
        _ = try await speakStreamedReply()
        controller.setSize(.strip)
        XCTAssertEqual(controller.state, .speaking)
        XCTAssertEqual(conversation.stopCount, 0)
        controller.end()

        controller.start(in: conversation, recognizer: recognizer)
        XCTAssertEqual(controller.size, .strip)
    }

    func testTheLevelFollowsTheMicrophoneWhileListeningAndPlaybackWhileSpeaking() async throws {
        try await startListening()
        recognizer.talkInputLevel = 0.4
        XCTAssertEqual(controller.level, 0.4)

        controller.end()
        let player = try await speakStreamedReply()
        player.level = 0.7
        recognizer.talkInputLevel = 0.1
        XCTAssertEqual(controller.level, 0.7, accuracy: 1e-6)
    }
}
