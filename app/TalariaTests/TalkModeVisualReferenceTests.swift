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
                            bar: HorizontalEdge? = nil) -> some View {
        TalkModeFullScreen(talk: talk, title: "Tomorrow's schedule", subtitle: "Home", accentHex: accent, hinge: hinge,
                           barEdge: bar)
            .environment(\.talkModeHoldsStill, true)
    }

    private func strip(accent: String = HeaderLogoColor.defaultHex) -> some View {
        TalkModeStrip(talk: talk, accentHex: accent)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 29, style: .continuous))
            .padding(.horizontal, 16)
            .environment(\.talkModeHoldsStill, true)
    }

    func testPhoneReferences() throws {
        let variants: [(String, ColorScheme, String)] = [
            ("dark", .dark, HeaderLogoColor.defaultHex), ("light", .light, HeaderLogoColor.defaultHex), ("blue", .dark, Self.blue),
        ]
        for state in [TalkModeState.listening, .thinking, .speaking, .muted] {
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
    }

    /// The Duo mock's `MODES`: each arrangement from window size, bar side and hinge alone.
    func testDuoReferences() throws {
        let modes: [(String, CGSize, HorizontalEdge?, SessionRunMonitor.HingeStatus)] = [
            ("outer-portrait", HostedSize.duoOuter, .trailing, .closed),
            ("outer-landscape", HostedSize.duoOuterLandscape, .leading, .closed),
            ("inner-portrait", HostedSize.duoInner, nil, .fullyOpen),
            ("inner-landscape", HostedSize.duoInnerLandscape, .trailing, .fullyOpen),
            ("book", HostedSize.duoInnerLandscape, .trailing, .partiallyOpen),
            ("laptop", HostedSize.duoInner, nil, .partiallyOpen),
        ]
        for state in [TalkModeState.speaking, .muted] {
            stage(state)
            for (mode, size, bar, hinge) in modes {
                try VisualReference.assertMatchesReference(
                    fullScreen(hinge: hinge, bar: bar), named: "talk-duo-\(mode)-\(state)", size: size, colorScheme: .dark
                )
            }
        }
    }
}
