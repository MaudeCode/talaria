import XCTest
@testable import TalariaKit

/// Talk mode on the car's screen (TAL-2269): a recording interface controller and chat source drive the coordinator,
/// and Talk mode itself runs on its controlled recognition, speech, playback and audio session.
@MainActor
final class CarPlayTalkTests: XCTestCase {
    private var clock: ManualTestClock!
    private var audioSession: FakeTalkAudioSession!
    private var talk: TalkModeController!
    private var source: FakeCarPlayChatSource!
    private var car: FakeCarPlayInterface!
    private var coordinator: CarPlayTalkCoordinator!

    override func setUp() async throws {
        clock = ManualTestClock()
        audioSession = FakeTalkAudioSession()
        talk = TalkModeController(
            audioSession: audioSession,
            thinkingTone: FakeThinkingTone(),
            holdScreen: { _ in },
            makeStreamPlayer: { _ in FakeTalkStreamPlayer() },
            makeDataPlayer: { _ in SpyListenAudioPlayer() },
            clock: clock,
            defaults: .ephemeral("carplay-talk")
        )
        source = FakeCarPlayChatSource()
        car = FakeCarPlayInterface()
        coordinator = CarPlayTalkCoordinator(talk: talk, source: source)
    }

    override func tearDown() async throws {
        coordinator.disconnect()
        // CarPlay throws on a template the voice-based conversational category does not allow, or past three deep.
        let allowed: Set<CarPlayTemplate.Kind> = [.voiceControl, .list, .alert]
        XCTAssertTrue(car.everyTemplate.allSatisfy { allowed.contains($0.kind) }, "\(car.everyTemplate)")
        XCTAssertLessThanOrEqual(car.deepest, CarPlayTalkCoordinator.maximumDepth)
    }

    // MARK: - Helpers

    private var chat: FakeTalkConversation { source.openedChats.last! }
    private var recognizer: FakeTalkRecognizer { source.recognizers.last! }

    private func connect() async throws {
        coordinator.connect(car)
        try await waitForListening(after: 0)
    }

    private func waitForListening(after starts: Int) async throws {
        try await waitUntil { self.recognizer.startCount > starts && self.clock.sleeperCount > 0 }
        try await waitUntil { self.car.states.last == .listening }
    }

    /// Says `text`, then stays quiet for the 1 s end-of-speech time: the 25 ms reading that hears it, then the pause.
    private func say(_ text: String) async throws {
        recognizer.talkTranscript = text
        for _ in 0..<(1 + 1_000 / 25) {
            try await waitUntil { self.clock.sleeperCount > 0 }
            await clock.advance(by: .milliseconds(25))
        }
    }

    /// One spoken turn whose reply streams and plays to its end.
    private func takeTurn(_ text: String, sent: Int) async throws {
        let starts = recognizer.startCount
        chat.speech.useLiveStream()
        try await say(text)
        try await waitUntil { self.chat.sentTurns.count == sent }
        try await waitUntil { self.car.states.last == .thinking }
        chat.speech.yield("part")
        try await waitUntil { self.car.states.last == .speaking }
        chat.speech.finishStream()
        chat.talkTurnIsRunning = false
        chat.finishPlayback()
        try await waitForListening(after: starts)
    }

    private func openChats() async throws {
        car.tap(.openChats)
        try await waitUntil { self.car.depth == 2 }
    }

    // MARK: - Launch and states

    func testLaunchShowsTheVoiceControlScreenAndStartsTalkModeInANewChat() async throws {
        try await connect()

        XCTAssertEqual(car.stack, [.voiceControl])
        XCTAssertEqual(source.openedChats.count, 1)
        XCTAssertEqual(talk.conversationID, ObjectIdentifier(chat))
        XCTAssertEqual(audioSession.activateCount, 1)
    }

    /// Two spoken turns walk the screen through Listening, Thinking and Speaking, and it listens again after each.
    func testTalkModeStatesMapToVoiceControlStates() async throws {
        try await connect()
        try await takeTurn("What's on today", sent: 1)
        try await takeTurn("And tomorrow", sent: 2)

        XCTAssertEqual(chat.sentTurns, ["What's on today", "And tomorrow"])
        XCTAssertEqual(car.states, [.listening, .thinking, .speaking, .listening, .thinking, .speaking, .listening])
    }

    func testMuteResumeAndEndAct() async throws {
        try await connect()
        let cancels = recognizer.cancelCount

        car.tap(.mute)
        XCTAssertEqual(talk.state, .muted)
        XCTAssertEqual(car.states.last, .paused)
        XCTAssertEqual(recognizer.cancelCount, cancels + 1)

        car.tap(.resume)
        try await waitForListening(after: 1)

        car.tap(.end)
        XCTAssertFalse(talk.isActive)
        XCTAssertEqual(car.states.last, .ended)
        XCTAssertEqual(audioSession.restoreCount, 1)
        XCTAssertNil(car.presented, "Ending by choice reports nothing")

        car.tap(.talk)
        XCTAssertEqual(source.openedChats.count, 2)
        XCTAssertEqual(talk.conversationID, ObjectIdentifier(chat))
    }

    /// A reply plays on through Mute: the screen keeps Speaking with Resume in the bar, and shows Paused once the reply
    /// has ended (TAL-3135).
    func testMuteDuringAReplyKeepsSpeakingAndOffersResume() async throws {
        try await connect()
        chat.speech.useLiveStream()
        try await say("What's on today")
        try await waitUntil { self.chat.sentTurns.count == 1 }
        chat.speech.yield("part")
        try await waitUntil { self.car.states.last == .speaking }

        car.tap(.mute)
        XCTAssertEqual(car.states.last, .speaking)
        XCTAssertTrue(car.offersResume)
        XCTAssertEqual(chat.stopCount, 0)

        chat.speech.finishStream()
        chat.talkTurnIsRunning = false
        chat.finishPlayback()
        try await waitUntil { self.car.states.last == .paused }
        XCTAssertFalse(car.offersResume)
        car.tap(.resume)
        try await waitForListening(after: 1)
    }

    // MARK: - Chats

    /// Chats lists the server's titles in its order one level down, stops recording while it shows, and Back resumes.
    func testChatsPushesServerTitlesInServerOrderAndPausesRecording() async throws {
        source.rows = [CarPlayChatRow(id: "b", title: "Groceries"), CarPlayChatRow(id: "a", title: "Trip plan")]
        try await connect()
        let starts = recognizer.startCount

        try await openChats()
        XCTAssertEqual(car.stack, [.voiceControl, .chats(source.rows)])
        XCTAssertEqual(talk.state, .muted)

        car.tap(.openChats)
        XCTAssertEqual(car.depth, 2)

        car.back()
        try await waitForListening(after: starts)
    }

    func testSelectingAChatReturnsToTheVoiceControlScreenAndContinuesIt() async throws {
        source.rows = [CarPlayChatRow(id: "a", title: "Trip plan")]
        try await connect()
        try await openChats()

        car.tap(.selectChat("a"))

        try await waitUntil { self.car.stack == [.voiceControl] }
        XCTAssertEqual(source.continued, ["a"])
        XCTAssertEqual(talk.conversationID, ObjectIdentifier(chat))
        try await waitForListening(after: 0)
    }

    // MARK: - Needs attention

    /// An approval pauses Talk mode, speaks the notice to finish on the iPhone, and shows an alert whose only action is
    /// Dismiss; answering on the iPhone resumes listening.
    func testAnApprovalPausesTalkModeSpeaksTheNoticeAndPresentsADismissOnlyAlert() async throws {
        try await connect()

        chat.talkNeedsAttention = true
        try await waitUntil { self.car.presented == .alert(CarPlayTalkCoordinator.attentionNotice) }
        XCTAssertTrue(talk.isPausedForAttention)
        XCTAssertEqual(car.states.last, .paused)
        try await waitUntil { self.chat.speech.deviceTexts == [CarPlayTalkCoordinator.attentionNotice] }

        car.tap(.dismissAlert)
        XCTAssertNil(car.presented)

        let starts = recognizer.startCount
        chat.talkNeedsAttention = false
        try await waitForListening(after: starts)
    }

    // MARK: - Device voice

    /// TAL-3086: a reply the server's voice refused plays on the device voice, and a Dismiss-only alert says why while
    /// it plays; a later turn refused the same way shows nothing more.
    func testARefusedServerVoiceShowsADismissOnlyAlertWhileTheReplyPlaysOnce() async throws {
        try await connect()
        chat.speech.stream = .failed(.quotaExceeded)
        chat.talkReplyText = "Answer"
        for turn in 1...2 {
            let starts = recognizer.startCount
            try await say("hi")
            try await waitUntil { self.chat.sentTurns.count == turn }
            chat.talkTurnIsRunning = false
            try await waitUntil { self.clock.sleeperCount > 0 }
            await clock.advance(by: .milliseconds(100))
            try await waitUntil { self.car.states.last == .speaking }
            if turn == 1 {
                XCTAssertEqual(car.presented, .alert(TalkVoiceFailure.quotaExceeded.notice))
                car.tap(.dismissAlert)
            }
            XCTAssertNil(car.presented, "turn \(turn)")
            chat.finishPlayback()
            try await waitForListening(after: starts)
        }
    }

    // MARK: - Disconnect

    func testDisconnectEndsTalkModeAndReleasesRecordingPlaybackAndTheStream() async throws {
        try await connect()
        chat.speech.useLiveStream()
        try await say("hi")
        chat.speech.yield("part")
        try await waitUntil { self.talk.state == .speaking }
        let cancels = recognizer.cancelCount

        coordinator.disconnect()

        XCTAssertFalse(talk.isActive)
        XCTAssertEqual(recognizer.cancelCount, cancels + 1)
        XCTAssertEqual(chat.stopCount, 1)
        XCTAssertEqual(audioSession.restoreCount, 1)
        try await waitUntil { self.chat.speech.streamClosed }
    }

    func testReconnectingStartsFreshInANewChat() async throws {
        try await connect()
        try await openChats()
        let first = chat
        coordinator.disconnect()

        car = FakeCarPlayInterface()
        try await connect()

        XCTAssertEqual(car.stack, [.voiceControl])
        XCTAssertEqual(source.openedChats.count, 2)
        XCTAssertFalse(chat === first)
        XCTAssertEqual(talk.conversationID, ObjectIdentifier(chat))
    }

    /// A button from the old connection and a chats load that lands after the car left start nothing.
    func testStaleCallbacksNeverRestartTheLoop() async throws {
        try await connect()
        let oldCar = car!
        let staleAction = oldCar.onAction
        source.holdsLoads = true
        oldCar.tap(.openChats)
        try await waitUntil { self.source.heldLoads == 1 }

        coordinator.disconnect()
        staleAction?(.talk)
        staleAction?(.selectChat("a"))
        source.releaseLoads()
        try await waitUntil { self.source.heldLoads == 0 }

        XCTAssertFalse(talk.isActive)
        XCTAssertEqual(source.openedChats.count, 1)
        XCTAssertEqual(source.continued, [])
        XCTAssertEqual(oldCar.stack, [.voiceControl])
    }

    // MARK: - Locked iPhone

    /// The server registry, cookies and passwords CarPlay reads stay readable once the iPhone was unlocked after boot.
    func testCarPlayReadsKeychainItemsWhileTheIPhoneIsLocked() {
        XCTAssertEqual(KeychainStore(service: "carplay-test").accessibilityClass,
                       kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
    }

    func testSignedOutLaunchExplainsInADismissOnlyAlert() async throws {
        source.signedIn = false

        coordinator.connect(car)

        XCTAssertEqual(car.presented, .alert("Sign in to Talaria on your iPhone first."))
        XCTAssertFalse(talk.isActive)
        XCTAssertEqual(car.states, [.ended])
    }
}

/// The car's screen: the navigation stack, the presented alert and the voice control states it was told to show.
@MainActor
private final class FakeCarPlayInterface: CarPlayInterfaceControlling {
    var onAction: (@MainActor (CarPlayAction) -> Void)?
    private(set) var stack: [CarPlayTemplate] = []
    private(set) var presented: CarPlayTemplate?
    private(set) var everyTemplate: [CarPlayTemplate] = []
    private(set) var states: [CarPlayVoiceState] = []
    private(set) var deepest = 0

    var depth: Int { stack.count }

    func setRoot(_ template: CarPlayTemplate) {
        stack = [template]
        record(template)
    }

    func push(_ template: CarPlayTemplate) {
        stack.append(template)
        record(template)
    }

    func popToRoot() { stack = Array(stack.prefix(1)) }

    func present(_ template: CarPlayTemplate) {
        presented = template
        everyTemplate.append(template)
    }

    func dismissPresented() { presented = nil }
    func show(_ state: CarPlayVoiceState) { states.append(state) }
    private(set) var offersResume = false
    func offerResume(_ offered: Bool) { offersResume = offered }
    func tap(_ action: CarPlayAction) { onAction?(action) }

    /// The car's Back button on Chats.
    func back() {
        stack.removeLast()
        onAction?(.voiceControlShown)
    }

    private func record(_ template: CarPlayTemplate) {
        everyTemplate.append(template)
        deepest = max(deepest, stack.count)
    }
}

@MainActor
private final class FakeCarPlayChatSource: CarPlayChatSource {
    var signedIn = true
    var rows: [CarPlayChatRow] = []
    var holdsLoads = false
    private(set) var openedChats: [FakeTalkConversation] = []
    private(set) var recognizers: [FakeTalkRecognizer] = []
    private(set) var continued: [String] = []
    private var held: [CheckedContinuation<Void, Never>] = []
    var heldLoads: Int { held.count }

    func newChat() -> CarPlayTalkChat? {
        guard signedIn else { return nil }
        return makeChat()
    }

    func chat(id: String) async -> CarPlayTalkChat? {
        continued.append(id)
        return makeChat()
    }

    func chats() async throws -> [CarPlayChatRow] {
        if holdsLoads { await withCheckedContinuation { held.append($0) } }
        return rows
    }

    func releaseLoads() {
        let loads = held
        held = []
        loads.forEach { $0.resume() }
    }

    private func makeChat() -> CarPlayTalkChat {
        let conversation = FakeTalkConversation()
        let recognizer = FakeTalkRecognizer()
        openedChats.append(conversation)
        recognizers.append(recognizer)
        return CarPlayTalkChat(conversation: conversation, recognizer: recognizer)
    }
}
