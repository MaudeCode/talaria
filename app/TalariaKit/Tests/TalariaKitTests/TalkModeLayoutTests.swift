import CoreGraphics
import SwiftUI
import XCTest
@testable import TalariaKit

/// Talk mode's full-screen arrangement from the window's size, the vertical bar and the hinge alone (TAL-1474). The
/// expected numbers are the approved Duo mock's `MODES` table.
final class TalkModeLayoutTests: XCTestCase {
    private struct Mode {
        let name: String
        let window: CGSize
        let bar: HorizontalEdge?
        let hinge: SessionRunMonitor.HingeStatus?
        let arrangement: TalkModeLayout.Arrangement
        let ring: CGFloat
        let lines: Int
    }

    private let duoModes = [
        Mode(name: "outer-portrait", window: CGSize(width: 466, height: 678), bar: .trailing, hinge: .closed,
             arrangement: .stacked, ring: 290, lines: 5),
        Mode(name: "outer-landscape", window: CGSize(width: 678, height: 466), bar: .leading, hinge: .closed,
             arrangement: .sideBySide, ring: 250, lines: 5),
        Mode(name: "inner-portrait", window: CGSize(width: 669, height: 951), bar: nil, hinge: .fullyOpen,
             arrangement: .stacked, ring: 320, lines: 4),
        // Landscape on the inner display keeps the outer display's ring past the hinge, the words before it (TAL-2920).
        Mode(name: "inner-landscape", window: CGSize(width: 951, height: 669), bar: .trailing, hinge: .fullyOpen,
             arrangement: .sideBySide, ring: 290, lines: 5),
        Mode(name: "book", window: CGSize(width: 951, height: 669), bar: .trailing, hinge: .partiallyOpen,
             arrangement: .sideBySide, ring: 290, lines: 5),
        Mode(name: "laptop", window: CGSize(width: 669, height: 951), bar: nil, hinge: .partiallyOpen,
             arrangement: .stacked, ring: 320, lines: 4),
    ]

    func testEachDuoModeMatchesTheMockAndPutsControlsInTheBarExactlyWhereOneExists() {
        for mode in duoModes {
            let layout = TalkModeLayout.resolve(window: mode.window, barEdge: mode.bar, hinge: mode.hinge)
            XCTAssertEqual(layout.arrangement, mode.arrangement, mode.name)
            XCTAssertEqual(layout.ringSize, mode.ring, mode.name)
            XCTAssertEqual(layout.captionLines, mode.lines, mode.name)
            XCTAssertEqual(layout.controls, mode.bar.map(TalkModeLayout.Controls.bar) ?? .bottomRow, mode.name)
        }
    }

    /// The ring's group ends where the hinge zone begins and the words' group starts where it ends, flat or half open.
    func testNeitherGroupEntersTheHingeZoneOnTheInnerDisplay() {
        for mode in duoModes where mode.hinge != .closed {
            let layout = TalkModeLayout.resolve(window: mode.window, barEdge: mode.bar, hinge: mode.hinge)
            let isLandscape = mode.window.width > mode.window.height
            let middle = (isLandscape ? mode.window.width : mode.window.height) / 2
            let leadingBar: CGFloat = mode.bar == .leading ? TalkModeLayout.barWidth : 0
            let first = try! XCTUnwrap(layout.firstGroupLength, mode.name)
            XCTAssertEqual(leadingBar + first, middle - TalkModeLayout.hingeZone / 2, mode.name)
            XCTAssertEqual(leadingBar + first + layout.hingeGap, middle + TalkModeLayout.hingeZone / 2, mode.name)
            XCTAssertEqual(layout.ringIsTrailing, isLandscape, "\(mode.name): the ring sits past the hinge as folded")
        }
        // The mock measured 455 pt to the zone on both inner arrangements.
        XCTAssertEqual(TalkModeLayout.resolve(window: CGSize(width: 951, height: 669), barEdge: .trailing, hinge: .fullyOpen)
            .firstGroupLength, 455)
    }

    func testWindowsTheMockDoesNotDrawUseTheNearestArrangementWithTheBottomRow() {
        let iPhoneLandscape = TalkModeLayout.resolve(window: CGSize(width: 874, height: 402), barEdge: nil, hinge: nil)
        XCTAssertEqual(iPhoneLandscape.arrangement, .sideBySide)
        XCTAssertEqual(iPhoneLandscape.ringSize, 210)
        XCTAssertEqual(iPhoneLandscape.firstGroupLength, 260)

        let iPadPortrait = TalkModeLayout.resolve(window: CGSize(width: 820, height: 1180), barEdge: nil, hinge: nil)
        XCTAssertEqual(iPadPortrait.arrangement, .stacked)
        XCTAssertEqual(iPadPortrait.ringSize, 320)
        XCTAssertEqual(iPadPortrait.hingeGap, 0)

        let iPadLandscape = TalkModeLayout.resolve(window: CGSize(width: 1180, height: 820), barEdge: nil, hinge: nil)
        XCTAssertEqual(iPadLandscape.arrangement, .sideBySide)
        XCTAssertEqual(iPadLandscape.firstGroupLength, 590)

        let compact = TalkModeLayout.resolve(window: TalkModeLayout.phoneScreen, barEdge: nil, hinge: nil)
        XCTAssertEqual(compact.arrangement, .phone)
        XCTAssertEqual(compact.ringSize, 300)

        for layout in [iPhoneLandscape, iPadPortrait, iPadLandscape, compact] {
            XCTAssertEqual(layout.controls, .bottomRow)
        }
    }

    /// TAL-3133: live dictation follows its newest words; a question or a reply opens at its first word and, while it
    /// grows, stays where the reader scrolled it.
    func testTheCaptionFollowsDictationAndShowsAQuestionOrReplyFromItsFirstWord() {
        let edge = TalkModeLayout.captionScrollEdge
        XCTAssertEqual(edge((.listening, "What's on"), (.listening, "What's on my calendar")), .bottom)
        XCTAssertEqual(edge((.listening, "What's on my calendar"), (.thinking, "What's on my calendar")), .top)
        XCTAssertEqual(edge((.thinking, "What's on my calendar"), (.speaking, "You have")), .top)
        XCTAssertNil(edge((.speaking, "You have"), (.speaking, "You have three things")))
        XCTAssertEqual(edge((.speaking, "You have three things"), (.speaking, "I'm still checking")), .top)
    }
}
