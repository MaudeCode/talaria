import SwiftUI
import UIKit
import XCTest
@testable import Talaria
@testable import TalariaKit

/// Talk mode in the fixture chat (TAL-1474), with its audio replaced: the Talk button, the App Shortcut's entry, the
/// two sizes and their controls, and the ordinary composer coming back.
@MainActor
final class TalkModeHostedTests: XCTestCase {
    private var talk: TalkModeController!
    private var capture: ScriptedTalkCapture!
    private var defaults: UserDefaults!
    private var chat: ChatViewModel!

    override func setUp() async throws {
        talk = TalkModeHostedDoubles.controller()
        capture = ScriptedTalkCapture()
        defaults = .ephemeral("talk-mode-hosted")
    }

    override func tearDown() async throws {
        talk.end()
    }

    private func hostChat(voiceStart: NewChatVoiceStart? = nil, size: CGSize = HostedSize.phone, scenario: [String] = []) async throws -> UIWindow {
        let fixture = try FixtureApp(scenario, for: self)
        let session = try await fixture.session()
        chat = fixture.chatViewModel(session)
        let view = fixture.chat(session, viewModel: chat, voiceStart: voiceStart)
            .environment(\.talkModeController, talk)
            .environment(\.talkModeRecognizer, capture)
            .defaultAppStorage(defaults)
        let window = try hostWindow(view, size: size)
        if voiceStart == .talkMode {
            // Talk's full screen opens first and hides the chat beneath it from VoiceOver.
            _ = try await requireElement(in: window, label: "Show chat")
        } else if scenario.contains(UITestTalkFixture.argument) {
            _ = try await requireElement(in: window, label: try XCTUnwrap(UITestTalkFixture.earlier.last?.1))
        } else {
            _ = try await requireElement(in: window, where: FixtureApp.isLoadedTranscriptRow)
        }
        return window
    }

    /// The Talk button, or the ring and the strip's meter, which carry the state word as their value.
    private func talkElement(in window: UIWindow, showing state: TalkModeState? = nil) -> NSObject? {
        HostedAccessibility.elements(in: window).first {
            $0.accessibilityLabel == "Talk mode" && $0.accessibilityValue == (state?.title ?? "")
                || $0.accessibilityLabel == "Talk mode" && state == nil && $0.accessibilityValue == nil
        }
    }

    /// Show chat is the full screen's alone; the strip offers Full screen instead.
    private func showsFullScreen(in window: UIWindow) -> Bool {
        HostedAccessibility.elements(in: window).contains { $0.accessibilityLabel == "Show chat" }
    }

    private func requireTalk(in window: UIWindow, showing state: TalkModeState, _ message: String) async throws -> NSObject {
        let shown = await awaitCondition { self.talkElement(in: window, showing: state) != nil }
        XCTAssertTrue(shown, message)
        return try XCTUnwrap(talkElement(in: window, showing: state))
    }

    private func tap(_ label: String, in window: UIWindow) async throws {
        let element = try await requireElement(in: window, label: label)
        XCTAssertTrue(HostedAccessibility.activate(element), label)
    }

    /// The fixture server has no voice provider, so the button needs none.
    func testTheTalkButtonTakesSendsPlaceWhileTheDraftIsEmptyAndTheSwitchIsOn() async throws {
        let window = try await hostChat()
        let offered = await awaitCondition { self.talkElement(in: window) != nil }
        XCTAssertTrue(offered, "An empty draft offers Talk mode in Send's place")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Send"))

        try await typeIntoComposer("Hello", in: window)
        let swapped = await awaitCondition { self.talkElement(in: window) == nil }
        XCTAssertTrue(swapped, "Typing brings Send back")
        _ = try await requireElement(in: window, label: "Send")
    }

    func testTheSwitchOffLeavesTheComposerAsItWas() async throws {
        defaults.set(false, forKey: ComposerVisibilitySettings.talkModeKey)
        let cleared = try await hostChat()
        // Send and the Talk button share one slot, so Send drawn means the Talk button is not.
        _ = try await requireElement(in: cleared, label: "Send")
        XCTAssertNil(talkElement(in: cleared), "The switch off leaves the composer as it was")
    }

    /// The App Shortcut opens a new chat with Talk mode running, whatever the switch says.
    func testTheShortcutsEntryStartsTalkModeWithTheSwitchOn() async throws {
        try await assertTheShortcutsEntryStartsTalkMode(switchOn: true)
    }

    func testTheShortcutsEntryStartsTalkModeWithTheSwitchOff() async throws {
        try await assertTheShortcutsEntryStartsTalkMode(switchOn: false)
    }

    private func assertTheShortcutsEntryStartsTalkMode(switchOn: Bool) async throws {
        defaults.set(switchOn, forKey: ComposerVisibilitySettings.talkModeKey)
        let window = try await hostChat(voiceStart: .talkMode)
        let started = await awaitCondition { self.talk.isActive && self.capture.startCount > 0 }
        XCTAssertTrue(started)
        _ = try await requireTalk(in: window, showing: .listening, "The full screen opens Listening")
    }

    /// Folding and rotating the Duo mid-reply moves the full screen to the new arrangement; the reply, the session and
    /// the size carry on.
    func testFoldingAndRotatingMidReplyKeepTheSessionAndItsSize() async throws {
        let window = try await hostChat(size: HostedSize.duoOuter)
        let button = try await awaitValue { self.talkElement(in: window) }
        XCTAssertTrue(HostedAccessibility.activate(button))
        _ = try await requireTalk(in: window, showing: .listening, "Talk opens full screen")
        talk.stage(.speaking, caption: "You have three things tomorrow.")
        let starts = capture.startCount
        for size in [HostedSize.duoOuterLandscape, HostedSize.duoInner, HostedSize.duoInnerLandscape] {
            window.frame = CGRect(origin: .zero, size: size)
            window.layoutIfNeeded()
            _ = try await requireTalk(in: window, showing: .speaking, "\(size): the reply carries on")
            let moved = await awaitCondition {
                guard let frame = self.talkElement(in: window, showing: .speaking)?.accessibilityFrame else { return false }
                return CGRect(origin: .zero, size: size).contains(frame)
            }
            XCTAssertTrue(moved, "\(size): the ring sits inside the new window")
            XCTAssertTrue(talk.isActive)
            XCTAssertEqual(talk.size, .full)
            XCTAssertTrue(showsFullScreen(in: window), "\(size): the full screen stays up")
        }
        XCTAssertEqual(capture.startCount, starts, "Moving never restarts listening")
    }

    /// Leaving the chat while Talk mode shows its strip ends Talk mode.
    func testLeavingTheChatEndsTalkMode() async throws {
        let window = try await hostChat()
        let button = try await awaitValue { self.talkElement(in: window) }
        XCTAssertTrue(HostedAccessibility.activate(button))
        try await tap("Show chat", in: window)
        _ = try await requireTalk(in: window, showing: .listening, "The strip")
        window.rootViewController = UIViewController()
        let ended = await awaitCondition { !self.talk.isActive }
        XCTAssertTrue(ended)
        XCTAssertEqual(talk.endReason, .leftChat)
    }

    func testTheChatPlaysASpokenWakeupAndReturnsToListening() async throws {
        let reply = ScriptedReplyPlayer()
        talk = TalkModeHostedDoubles.controller(makeStreamPlayer: { _ in reply })
        let window = try await hostChat()
        let button = try await awaitValue { self.talkElement(in: window) }
        XCTAssertTrue(HostedAccessibility.activate(button))
        _ = try await requireTalk(in: window, showing: .listening, "Talk listens while background work runs")
        let shown = await awaitCondition { self.showsFullScreen(in: window) }
        XCTAssertTrue(shown, "The full screen is up before the result arrives")
        let subscribed = await awaitCondition { !UITestFixtureURLProtocol.nativeNoticeStreams.withLock { $0.isEmpty } }
        XCTAssertTrue(subscribed, "The viewed chat is subscribed before the wakeup is sent")
        attachHostedScreenshot(window, name: "talk-before-wakeup")
        let sid = UITestFixtureURLProtocol.sessionID
        let id = "fixture-spoken-wakeup"
        let caption = "The market opens at nine."
        let detail: [String: Any] = ["session": ["session_id": sid, "title": "UI Fixture Session", "messages": [
            ["role": "assistant", "content": caption, "_turn_id": id, "_spoken_reply": caption],
        ]]]
        let data = try JSONSerialization.data(withJSONObject: detail)
        UITestFixtureURLProtocol.sessionDetail.withLock { $0 = data }
        UITestFixtureURLProtocol.emitSessionFixtureEvent("server_turn_started", payload: [
            "session_id": sid, "stream_id": id, "turn_id": id, "voice_turn": true, "source": "process_wakeup",
        ])

        _ = try await requireTalk(in: window, showing: .speaking, "The announced turn plays without sending a new message")
        _ = try await requireElement(in: window, label: caption)
        attachHostedScreenshot(window, name: "talk-speaking-wakeup")
        reply.finish()
        _ = try await requireTalk(in: window, showing: .listening, "Listening resumes after the spoken result")
        attachHostedScreenshot(window, name: "talk-after-wakeup")
    }

    func testTalkSubscribesAndSpeaksACheckinWithoutPuttingItInTheChat() async throws {
        let clip = ScriptedReplyPlayer()
        talk = TalkModeHostedDoubles.controller(makeDataPlayer: { _ in clip })
        let window = try await hostChat(scenario: [UITestTalkFixture.argument])
        let activeTalkStreams = {
            UITestFixtureURLProtocol.nativeNoticeStreams.withLock { streams in
                streams.values.filter { $0.request.url?.query()?.contains("talk=1") == true }.count
            }
        }
        XCTAssertEqual(activeTalkStreams(), 0)
        let button = try await awaitValue { self.talkElement(in: window) }
        attachHostedScreenshot(window, name: "talk-before-check-in")
        XCTAssertTrue(HostedAccessibility.activate(button))
        let subscribed = await awaitCondition { activeTalkStreams() == 1 && self.capture.startCount > 0 }
        XCTAssertTrue(subscribed)
        _ = try await requireTalk(in: window, showing: .listening, "Talk is ready for a background check-in")

        let caption = "I’m still checking the timetable."
        UITestFixtureURLProtocol.emitSessionFixtureEvent("talk_checkin", payload: [
            "session_id": UITestFixtureURLProtocol.sessionID, "work_id": "background-timetable", "text": caption,
        ])
        _ = try await requireTalk(in: window, showing: .speaking, "Talk reads the check-in aloud")
        _ = try await requireElement(in: window, label: caption)
        attachHostedScreenshot(window, name: "talk-speaking-check-in")
        clip.finish()
        _ = try await requireTalk(in: window, showing: .listening, "Talk returns to its microphone")
        attachHostedScreenshot(window, name: "talk-listening-after-check-in")
        try await tap("End Talk mode", in: window)
        let disconnected = await awaitCondition { activeTalkStreams() == 0 }
        XCTAssertTrue(disconnected)
        XCTAssertNil(HostedAccessibility.element(in: window, label: caption))
    }

    func testTheSizesSwitchWithoutInterruptingAndEndRestoresTheComposer() async throws {
        let window = try await hostChat()
        let button = try await awaitValue { self.talkElement(in: window) }
        XCTAssertTrue(HostedAccessibility.activate(button))

        // Full screen first: the live words, the bottom row, Mute.
        _ = try await requireTalk(in: window, showing: .listening, "Talk opens full screen, Listening")
        capture.talkTranscript = "What's on my calendar"
        capture.talkInputLevel = 0.6
        _ = try await requireElement(in: window, label: "What's on my calendar", "The caption shows the heard words")
        try await tap("Mute", in: window)
        _ = try await requireTalk(in: window, showing: .muted, "Mute shows Muted on the ring")
        try await tap("Unmute", in: window)
        _ = try await requireTalk(in: window, showing: .listening, "Unmute listens again")
        attachHostedScreenshot(window, name: "talk-full-listening")

        // Show chat: the strip in the composer, the same session.
        let starts = capture.startCount
        try await tap("Show chat", in: window)
        let dismissed = await awaitCondition { self.talk.size == .strip && !self.showsFullScreen(in: window) }
        XCTAssertTrue(dismissed, "Show chat closes the full screen")
        _ = try await requireTalk(in: window, showing: .listening, "The strip's meter carries the state word")
        XCTAssertEqual(capture.startCount, starts, "Switching sizes never restarts listening")
        try await tap("Mute", in: window)
        _ = try await requireTalk(in: window, showing: .muted, "Mute in the strip")
        attachHostedScreenshot(window, name: "talk-strip-muted")
        try await tap("Unmute", in: window)

        // Full screen again over a reply playing in the strip, then End.
        let reply = ScriptedReplyPlayer()
        var replyEnded = false
        XCTAssertTrue(chat.playTalkAudio(reply) { replyEnded = true })
        try await tap("Full screen", in: window)
        let covered = await awaitCondition { self.showsFullScreen(in: window) }
        XCTAssertTrue(covered, "Full screen covers the chat")
        XCTAssertEqual(talk.size, .full)
        _ = await awaitRenderedQuiet(in: window) { reply.stopCount }
        XCTAssertEqual(reply.stopCount, 0, "Covering the chat never stops the reply")
        reply.finish()
        XCTAssertTrue(replyEnded, "The reply's end still reaches Talk mode")
        try await tap("End Talk mode", in: window)
        let ended = await awaitCondition {
            !self.talk.isActive && !self.showsFullScreen(in: window) && self.talkElement(in: window) != nil
        }
        XCTAssertTrue(ended, "End closes Talk mode and the composer offers Talk again")
    }

    /// Where the Duo shows its vertical bar, Show chat, Mute and End are its items in place of the chat's.
    func testOnTheDuosVerticalBarTheControlsAreBarItems() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Requires the vertical-bar SDK") }
        let scene = try HostedScene.current()
        try XCTSkipUnless(scene.traitCollection.verticalBarEdge != .unspecified, "Requires the Duo's vertical bar")
        let window = try await hostChat(size: HostedSize.duoOuter)
        let button = try await awaitValue { self.talkElement(in: window) }
        XCTAssertTrue(HostedAccessibility.activate(button))
        let items = await awaitCondition {
            ["Show chat", "Mute", "End Talk mode"].allSatisfy { HostedAccessibility.toolbarItem($0, in: window) != nil }
        }
        XCTAssertTrue(items, "Items: \(HostedAccessibility.toolbarItems(in: window).map { $0.accessibilityLabel ?? $0.title ?? "?" })")
        attachHostedScreenshot(window, name: "talk-duo-bar")
        // TAL-3135: a reply plays on through Mute, and the bar's Mute stays filled while it does.
        talk.stage(.speaking, isMuted: true, caption: "You have three things tomorrow.")
        let unmute = await awaitCondition { HostedAccessibility.toolbarItem("Unmute", in: window) != nil }
        XCTAssertTrue(unmute, "Items: \(HostedAccessibility.toolbarItems(in: window).map { $0.accessibilityLabel ?? $0.title ?? "?" })")
        attachHostedScreenshot(window, name: "talk-duo-bar-muted-reply")
        XCTAssertTrue(HostedAccessibility.activate(try XCTUnwrap(HostedAccessibility.toolbarItem("End Talk mode", in: window))))
        let ended = await awaitCondition { !self.talk.isActive && HostedAccessibility.toolbarItem("End Talk mode", in: window) == nil }
        XCTAssertTrue(ended)
    }

    /// TAL-3133: a reply longer than the full screen has room for opens at its first word and scrolls, and live
    /// dictation that outgrows it keeps its newest words in view.
    func testALongCaptionOpensAtItsFirstWordAndDictationFollowsItsNewestWords() async throws {
        let reply = String(repeating: "Standup at nine, lunch with Sam at noon, and the dentist at four thirty. ", count: 8)
        talk.stage(.speaking, caption: reply)
        let view = TalkModeFullScreen(talk: talk, title: "Tomorrow's schedule", subtitle: nil,
                                      accentHex: HeaderLogoColor.defaultHex, hinge: .closed, barEdge: .leading)
            .environment(\.talkModeHoldsStill, true)
        let window = try hostWindow(view, size: HostedSize.duoOuterLandscape)
        func caption() -> UIScrollView? {
            var found: UIScrollView?
            func visit(_ view: UIView) {
                if found == nil, let scroll = view as? UIScrollView { found = scroll }
                view.subviews.forEach(visit)
            }
            visit(window)
            return found
        }
        let scrolls = await awaitCondition { caption().map { $0.contentSize.height > $0.bounds.height } ?? false }
        XCTAssertTrue(scrolls, "A reply past the available height scrolls")
        let scroll = try XCTUnwrap(caption())
        XCTAssertEqual(scroll.contentOffset.y, -scroll.adjustedContentInset.top, "The reply opens at its first word")

        talk.stage(.listening, isVoiced: true, caption: reply + "Move the dentist")
        let newest = { scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height }
        let follows = await awaitCondition { abs(scroll.contentOffset.y - newest()) < 1 }
        XCTAssertTrue(follows, "Dictation keeps its newest words in view: \(scroll.contentOffset.y) of \(newest())")
    }

    private func awaitValue<T>(_ read: @escaping () -> T?) async throws -> T {
        _ = await awaitCondition { read() != nil }
        return try XCTUnwrap(read())
    }
}
