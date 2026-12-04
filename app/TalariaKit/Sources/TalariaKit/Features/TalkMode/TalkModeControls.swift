import SwiftUI

/// Talk mode's controls, one icon and accessibility name each, wherever they show: the full screen, the strip and the
/// Live Activity (TAL-2858).
public enum TalkModeControl {
    case showChat, fullScreen, mute, end

    /// The Talk button's name, which the ring and the strip's meter also carry, with the state word as their value.
    public static var name: String { String(localized: "Talk mode") }

    public func symbol(isMuted: Bool) -> String {
        switch self {
        case .showChat: "text.bubble"
        case .fullScreen: "arrow.down.left.and.arrow.up.right"
        case .mute: isMuted ? "mic.slash" : "mic"
        case .end: "xmark"
        }
    }

    public func label(isMuted: Bool) -> LocalizedStringKey {
        switch self {
        case .showChat: "Show chat"
        case .fullScreen: "Full screen"
        case .mute: isMuted ? "Unmute" : "Mute"
        case .end: "End Talk mode"
        }
    }

    /// The mock's glyph sizes: 27, 28 and 26 pt in the 64 pt row; 20 and 18 pt in the 38 pt circles. They size the
    /// mock's SVG boxes, whose strokes fill about 0.8 of the box; an SF Symbol fills its point size, so 0.8 draws the
    /// same glyph.
    public func glyphSize(in circle: CGFloat) -> CGFloat {
        let mock: CGFloat = switch self {
        case .showChat: 27
        case .mute: circle >= 64 ? 28 : 20
        case .end: circle >= 64 ? 26 : 18
        case .fullScreen: 19
        }
        return mock * 0.8
    }

    public var glyphWeight: Font.Weight { self == .end ? .semibold : .medium }
}

/// The meter's five bars in their 30 × 24 pt box; `scale` sizes each bar's height.
public struct TalkModeMeterBars: View {
    let color: Color
    let scale: (Int) -> Double

    public init(color: Color, scale: @escaping (Int) -> Double) {
        self.color = color
        self.scale = scale
    }

    public var body: some View {
        HStack(spacing: (TalkModeMeter.width - TalkModeMeter.barWidth * Double(TalkModeMeter.barCount))
            / Double(TalkModeMeter.barCount - 1)) {
            ForEach(0..<TalkModeMeter.barCount, id: \.self) { bar in
                Capsule()
                    .fill(color)
                    .frame(width: TalkModeMeter.barWidth, height: TalkModeMeter.height)
                    .scaleEffect(y: scale(bar))
            }
        }
        .frame(width: TalkModeMeter.width, height: TalkModeMeter.height)
    }
}

/// Thinking's three dots in the meter's place; `rise` lifts and brightens each one, 0 at rest.
public struct TalkModeMeterDots: View {
    let color: Color
    let rise: (Int) -> Double

    public init(color: Color, rise: @escaping (Int) -> Double) {
        self.color = color
        self.rise = rise
    }

    public var body: some View {
        HStack(spacing: 5) {
            ForEach(0..<3, id: \.self) { dot in
                Circle()
                    .fill(color)
                    .frame(width: 5.5, height: 5.5)
                    .opacity(0.3 + 0.7 * rise(dot))
                    .offset(y: -3 * rise(dot))
            }
        }
        .frame(width: TalkModeMeter.width, height: TalkModeMeter.height)
    }
}
