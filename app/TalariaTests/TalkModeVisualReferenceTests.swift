import SwiftUI
import XCTest
@testable import Talaria
@testable import TalariaKit

/// Talk mode's full screen and strip in each state (TAL-1474), as the approved mocks draw them: the iPhone in dark,
/// light and the Blue accent, and the full screen's Speaking and Muted in the six iPhone Duo arrangements. Pixels only;
/// the ring holds its Reduce Motion still frame so every render is the same.
@MainActor
final class TalkModeVisualReferenceTests: XCTestCase {
    private static let question = "What's on my calendar tomorrow?"
    private static let answer = "You have three things tomorrow. Standup at nine, lunch with Sam at noon, and the dentist at four thirty."
    private static let blue = "#5B7CFF"
    /// The reply a user saw lose its first line on the Duo's outer display (TAL-3133).
    private static let longAnswer = "Good catch, you're right. For anything that takes more than a quick lookup, I should "
        + "hand it off to a background task so I don't block the voice. Want me to test a background run now?"

    private var talk: TalkModeController!

    override func setUp() async throws {
        talk = TalkModeHostedDoubles.controller()
    }

    private func stage(_ state: TalkModeState) {
        switch state {
        case .listening: talk.stage(.listening, isVoiced: true, caption: "What's on my calendar")
        case .thinking: talk.stage(.thinking, caption: Self.question, captionIsDimmed: true)
        case .speaking: talk.stage(.speaking, caption: Self.answer)
        case .muted: talk.stage(.muted)
        }
    }

    private func fullScreen(accent: String = HeaderLogoColor.defaultHex, hinge: SessionRunMonitor.HingeStatus? = nil,
                            bar: HorizontalEdge? = nil, notice: ChatNotice? = nil) -> some View {
        TalkModeFullScreen(talk: talk, title: "Tomorrow's schedule", subtitle: "Home", accentHex: accent, hinge: hinge,
                           barEdge: bar, notice: notice)
            .environment(\.talkModeHoldsStill, true)
    }

    private func strip(accent: String = HeaderLogoColor.defaultHex) -> some View {
        TalkModeStrip(talk: talk, accentHex: accent)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 29, style: .continuous))
            .padding(.horizontal, 16)
            .environment(\.talkModeHoldsStill, true)
    }

    /// One state per test: each renders six references, under the per-test budget.
    func testPhoneListeningReferences() throws { try assertPhoneReferences(.listening) }
    func testPhoneThinkingReferences() throws { try assertPhoneReferences(.thinking) }
    func testPhoneSpeakingReferences() throws { try assertPhoneReferences(.speaking) }
    func testPhoneMutedReferences() throws { try assertPhoneReferences(.muted) }

    private func assertPhoneReferences(_ state: TalkModeState) throws {
        let variants: [(String, ColorScheme, String)] = [
            ("dark", .dark, HeaderLogoColor.defaultHex), ("light", .light, HeaderLogoColor.defaultHex), ("blue", .dark, Self.blue),
        ]
        stage(state)
        for (variant, scheme, accent) in variants {
            try VisualReference.assertMatchesReference(
                fullScreen(accent: accent), named: "talk-full-\(state)-\(variant)",
                size: TalkModeLayout.phoneScreen, colorScheme: scheme
            )
            try VisualReference.assertMatchesReference(
                strip(accent: accent), named: "talk-strip-\(state)-\(variant)",
                size: CGSize(width: 402, height: 76), colorScheme: scheme
            )
        }
    }

    /// TAL-3135: a reply plays on through Mute, so Speaking shows with Mute filled.
    func testMutedReplyReferences() throws {
        talk.stage(.speaking, isMuted: true, caption: Self.answer)
        try VisualReference.assertMatchesReference(
            fullScreen(), named: "talk-full-speaking-muted", size: TalkModeLayout.phoneScreen, colorScheme: .dark
        )
        try VisualReference.assertMatchesReference(
            strip(), named: "talk-strip-speaking-muted", size: CGSize(width: 402, height: 76), colorScheme: .dark
        )
    }

    /// TAL-3086: why the device voice now speaks, above the controls on the iPhone and beside the Duo's bar.
    func testDeviceVoiceNoticeReferences() throws {
        stage(.speaking)
        let notice = ChatNotice(id: UUID(), text: TalkVoiceFailure.quotaExceeded.notice, level: .warn)
        try VisualReference.assertMatchesReference(
            fullScreen(notice: notice), named: "talk-full-notice", size: TalkModeLayout.phoneScreen, colorScheme: .dark
        )
        try VisualReference.assertMatchesReference(
            fullScreen(hinge: .closed, bar: .trailing, notice: notice), named: "talk-duo-outer-portrait-notice",
            size: HostedSize.duoOuter, colorScheme: .dark
        )
    }

    /// TAL-3133: a reply past the old five lines reads from its first word, on the iPhone and the Duo's outer display.
    func testLongReplyReferences() throws {
        talk.stage(.speaking, caption: Self.longAnswer)
        try VisualReference.assertMatchesReference(
            fullScreen(), named: "talk-full-long-reply", size: TalkModeLayout.phoneScreen, colorScheme: .dark
        )
        try VisualReference.assertMatchesReference(
            fullScreen(hinge: .closed, bar: .trailing), named: "talk-duo-outer-portrait-long-reply",
            size: HostedSize.duoOuter, colorScheme: .dark
        )
    }

    /// The Duo mock's `MODES`, one arrangement per test, each from window size, bar side and hinge alone.
    func testDuoOuterPortraitReferences() throws {
        try assertDuoReferences("outer-portrait", HostedSize.duoOuter, .trailing, .closed)
    }

    func testDuoOuterLandscapeReferences() throws {
        try assertDuoReferences("outer-landscape", HostedSize.duoOuterLandscape, .leading, .closed)
    }

    func testDuoInnerPortraitReferences() throws {
        try assertDuoReferences("inner-portrait", HostedSize.duoInner, nil, .fullyOpen)
    }

    func testDuoInnerLandscapeReferences() throws {
        try assertDuoReferences("inner-landscape", HostedSize.duoInnerLandscape, .trailing, .fullyOpen)
    }

    func testDuoBookReferences() throws {
        try assertDuoReferences("book", HostedSize.duoInnerLandscape, .trailing, .partiallyOpen)
    }

    func testDuoLaptopReferences() throws {
        try assertDuoReferences("laptop", HostedSize.duoInner, nil, .partiallyOpen)
    }

    private func assertDuoReferences(_ mode: String, _ size: CGSize, _ bar: HorizontalEdge?,
                                     _ hinge: SessionRunMonitor.HingeStatus) throws {
        for state in [TalkModeState.speaking, .muted] {
            stage(state)
            try VisualReference.assertMatchesReference(
                fullScreen(hinge: hinge, bar: bar), named: "talk-duo-\(mode)-\(state)", size: size, colorScheme: .dark
            )
        }
    }
}
