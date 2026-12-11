import CoreGraphics
import Foundation
import SwiftUI

/// Where Talk mode's full screen puts the ring's group, the words' group and its three controls (TAL-1474). It follows
/// the window's size, the vertical bar's presence and side, and the hinge; it never checks the device model. The
/// numbers are the approved iPhone Duo mock's `MODES` table, measured in points on the Duo simulator.
public struct TalkModeLayout: Equatable, Sendable {
    public enum Arrangement: Equatable, Sendable {
        /// The iPhone mock: every element at its own offset from the top or bottom of a 402 × 874 pt screen.
        case phone
        /// The ring's group above the words' group.
        case stacked
        /// The ring's group beside the words' group, leading unless `ringIsTrailing`.
        case sideBySide
    }

    public enum Controls: Equatable, Sendable {
        /// Show chat, Mute and End in a row under the words.
        case bottomRow
        /// Show chat, Mute and End as items of the Duo's vertical bar, in place of the chat's items.
        case bar(HorizontalEdge)
    }

    public let arrangement: Arrangement
    public let controls: Controls
    /// The ring's side.
    public let ringSize: CGFloat
    /// The caption's least height in lines of the caption's text style; a longer caption grows into the space under it.
    public let captionLines: Int
    /// The first group's length along the arrangement's axis, measured from the start of the area the bar leaves.
    /// Nil sizes the group to the ring.
    public let firstGroupLength: CGFloat?
    /// The hinge zone between the groups, which neither enters. Zero off the inner display.
    public let hingeGap: CGFloat
    /// Space above the ring in its group.
    public let ringTopPadding: CGFloat
    /// Space above the words in their group.
    public let wordsTopPadding: CGFloat
    /// Space at the words' group's sides.
    public let wordsSidePadding: CGFloat
    /// Space under the bottom row.
    public let bottomRowBottomMargin: CGFloat
    /// Side by side, the words come first and the ring's group, sized to the ring, sits at the top of the second.
    public let ringIsTrailing: Bool

    /// The hinge zone the Duo's inner display keeps clear, and the width of its vertical bar.
    public static let hingeZone: CGFloat = 41
    public static let barWidth: CGFloat = 84
    /// The iPhone mock's screen.
    public static let phoneScreen = CGSize(width: 402, height: 874)

    /// Full screen is offered in every window; this picks its arrangement. `barEdge` is the side of the Duo's vertical
    /// bar, nil without one. `hinge` is the hinge's status, nil where the window has none; a closed hinge is the outer
    /// display.
    public static func resolve(window: CGSize, barEdge: HorizontalEdge?, hinge: SessionRunMonitor.HingeStatus?) -> TalkModeLayout {
        let isLandscape = window.width > window.height
        let onInnerDisplay = hinge == .partiallyOpen || hinge == .fullyOpen
        let controls: Controls = barEdge.map(Controls.bar) ?? .bottomRow
        let leadingBar: CGFloat = barEdge == .leading ? barWidth : 0

        if onInnerDisplay {
            // The hinge runs across the middle of the window; the first group ends where its zone begins.
            let toHinge = (isLandscape ? window.width / 2 - leadingBar : window.height / 2) - hingeZone / 2
            // Landscape keeps the ring where the outer display has it, in the half past the hinge, and puts the words
            // in the half before it, so folding moves only the words (TAL-2920).
            return isLandscape
                ? TalkModeLayout(.sideBySide, controls, ring: 290, lines: 5, first: toHinge, gap: hingeZone, ringTop: 84,
                                 side: 24, ringIsTrailing: true)
                : TalkModeLayout(.stacked, controls, ring: 320, lines: 4, first: toHinge, gap: hingeZone, wordsTop: 34, side: 28)
        }
        if barEdge != nil {
            return isLandscape
                ? TalkModeLayout(.sideBySide, controls, ring: 250, lines: 5, first: 297, side: 18)
                : TalkModeLayout(.stacked, controls, ring: 290, lines: 5, ringTop: 84, wordsTop: 6, side: 20)
        }
        if isLandscape {
            // An iPhone in landscape, or a short window: the outside landscape arrangement with the bottom row.
            return window.height < 500
                ? TalkModeLayout(.sideBySide, controls, ring: 210, lines: 4, first: 260, side: 18, bottom: 20)
                : TalkModeLayout(.sideBySide, controls, ring: 340, lines: 4, first: window.width / 2, side: 24, bottom: 32)
        }
        if window.width >= 600 {
            // An iPad or a wide window: the inside portrait arrangement, with no hinge to keep clear.
            return TalkModeLayout(.stacked, controls, ring: 320, lines: 4, first: 430, wordsTop: 34, side: 28, bottom: 40)
        }
        return window.height >= 760
            ? TalkModeLayout(.phone, controls, ring: 300, lines: 5, side: 28)
            : TalkModeLayout(.stacked, controls, ring: 240, lines: 4, ringTop: 72, wordsTop: 6, side: 20, bottom: 24)
    }

    private init(
        _ arrangement: Arrangement, _ controls: Controls, ring: CGFloat, lines: Int, first: CGFloat? = nil,
        gap: CGFloat = 0, ringTop: CGFloat = 0, wordsTop: CGFloat = 0, side: CGFloat, bottom: CGFloat = 62,
        ringIsTrailing: Bool = false
    ) {
        self.arrangement = arrangement
        self.controls = controls
        ringSize = ring
        captionLines = lines
        firstGroupLength = first
        hingeGap = gap
        ringTopPadding = ringTop
        wordsTopPadding = wordsTop
        wordsSidePadding = side
        bottomRowBottomMargin = bottom
        self.ringIsTrailing = ringIsTrailing
    }
}

/// The iPhone mock's fixed offsets on its 402 × 874 pt screen (TAL-1474).
public enum TalkModePhoneMetrics {
    public static let titleTop: CGFloat = 66
    public static let ringTop: CGFloat = 132
    public static let stateTop: CGFloat = 458
    public static let captionTop: CGFloat = 490
    /// The caption's least height; a longer caption grows towards the controls.
    public static let captionHeight: CGFloat = 150
    public static let captionSideInset: CGFloat = 28
    public static let controlsBottom: CGFloat = 62
}

extension TalkModeLayout {
    /// The space the full screen keeps between the caption and whatever sits under it.
    public static let captionClearance: CGFloat = 16

    /// The edge the full screen's caption scrolls to when its state or words change, nil to stay where it is
    /// (TAL-3133). Live dictation keeps its newest words in view. A question or reply shows from its first word, and
    /// while it grows the caption stays where the reader left it.
    public static func captionScrollEdge(
        from old: (state: TalkModeState, caption: String), to new: (state: TalkModeState, caption: String)
    ) -> Edge? {
        if new.state == .listening { return .bottom }
        return new.state != old.state || !new.caption.hasPrefix(old.caption) ? .top : nil
    }
}
