import SwiftUI
import TalariaKit

extension EnvironmentValues {
    /// Talk mode's ring, meter and dots hold their still frames: Reduce Motion, or a visual reference.
    @Entry var talkModeHoldsStill = false
}

/// Passes Reduce Motion to Talk mode's motion, keeping a still frame an ancestor already asked for.
struct TalkModeMotion: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.talkModeHoldsStill) private var holdsStill

    func body(content: Content) -> some View {
        content.environment(\.talkModeHoldsStill, reduceMotion || holdsStill)
    }
}

/// What Talk mode's ring, meter and dots draw from: the controller's state and its live level (TAL-1474).
struct TalkModeVisualState: Equatable {
    var state: TalkModeState
    var isVoiced: Bool
}

/// The ring from the approved mock's `draw()`: one bar meter bent into a circle, with its glow. It eases toward each
/// state's shape at the mock's per-frame rate; under Reduce Motion it holds the state's still frame.
struct TalkModeRingView: View {
    let visual: TalkModeVisualState
    let level: () -> Double
    let accentHex: String

    @Environment(\.talkModeHoldsStill) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @State private var easing = TalkModeRingEasing()

    var body: some View {
        TimelineView(.animation(paused: reduceMotion)) { timeline in
            Canvas { context, size in
                let time = reduceMotion ? TalkModeRing.stillTime : timeline.date.timeIntervalSinceReferenceDate
                let goal = TalkModeRing.goal(for: visual.state, isVoiced: visual.isVoiced)
                let ring = reduceMotion ? goal : easing.step(toward: goal, at: timeline.date)
                draw(ring, at: time, level: shapeLevel(at: time), in: &context, size: size)
            }
        }
        .accessibilityHidden(true)
    }

    /// The live level where the mock follows a voice, and the mock's own envelope where it breathes.
    private func shapeLevel(at time: Double) -> Double {
        let followsAudio = !reduceMotion && (visual.state == .speaking || (visual.state == .listening && visual.isVoiced))
        return followsAudio ? min(1, max(0, level())) : TalkModeRing.envelope(at: time)
    }

    private func draw(_ ring: TalkModeRing, at time: Double, level: Double, in context: inout GraphicsContext, size: CGSize) {
        let scale = min(size.width, size.height) / TalkModeRing.canvasSide
        let center = CGPoint(x: size.width / 2, y: size.height / 2)
        let ink: Double = colorScheme == .dark ? 255 : 0
        let accent = HeaderLogoColor.rgbComponents(for: accentHex) ?? (1, 0.843, 0)
        func tone(_ shade: Double, opacity: Double, keep: Double = 1) -> Color {
            Color(
                red: TalkModeRing.channel(ink: ink, accent: accent.red * 255, shade: shade, mix: ring.mix) / 255 * keep,
                green: TalkModeRing.channel(ink: ink, accent: accent.green * 255, shade: shade, mix: ring.mix) / 255 * keep,
                blue: TalkModeRing.channel(ink: ink, accent: accent.blue * 255, shade: shade, mix: ring.mix) / 255 * keep,
                opacity: opacity * keep
            )
        }

        // The mock's canvas gradient runs to transparent black without premultiplying, so its colour darkens as it
        // fades; the stops follow that curve.
        let glowOpacity = ring.glowOpacity(level: level)
        let glow = Gradient(stops: stride(from: 0.0, through: 1.0, by: 0.1).map { position in
            Gradient.Stop(color: tone(0.85, opacity: glowOpacity, keep: 1 - position), location: position)
        })
        context.fill(
            Path(CGRect(origin: .zero, size: size)),
            with: .radialGradient(glow, center: center, startRadius: TalkModeRing.glowInnerRadius * scale,
                                  endRadius: TalkModeRing.glowOuterRadius * scale)
        )
        let style = StrokeStyle(lineWidth: TalkModeRing.lineWidth * scale, lineCap: .round)
        for bar in ring.bars(at: time, level: level) {
            let direction = CGPoint(x: cos(bar.angle), y: sin(bar.angle))
            var path = Path()
            path.move(to: CGPoint(x: center.x + direction.x * bar.innerRadius * scale,
                                  y: center.y + direction.y * bar.innerRadius * scale))
            path.addLine(to: CGPoint(x: center.x + direction.x * (bar.innerRadius + bar.length) * scale,
                                     y: center.y + direction.y * (bar.innerRadius + bar.length) * scale))
            context.stroke(path, with: .color(tone(bar.shade, opacity: bar.opacity)), style: style)
        }
    }
}

/// The ring's eased shape between frames. A frame reads and writes it while drawing, so it is a reference.
@MainActor
private final class TalkModeRingEasing {
    private var ring: TalkModeRing?
    private var lastFrame: Date?

    func step(toward goal: TalkModeRing, at date: Date) -> TalkModeRing {
        let seconds = lastFrame.map { min(0.25, max(0, date.timeIntervalSince($0))) } ?? 0
        lastFrame = date
        let next = ring.map { $0.eased(toward: goal, over: seconds) } ?? goal
        ring = next
        return next
    }
}

/// The strip's five-bar meter, 30 × 24 pt, or the three Thinking dots in its place.
struct TalkModeMeterView: View {
    let visual: TalkModeVisualState
    let level: () -> Double
    let accentHex: String

    @Environment(\.talkModeHoldsStill) private var reduceMotion

    var body: some View {
        Group {
            if visual.state == .thinking {
                TalkModeThinkingDots()
            } else {
                TimelineView(.animation(paused: reduceMotion)) { timeline in
                    let time = timeline.date.timeIntervalSinceReferenceDate
                    let audio = min(1, max(0, level()))
                    HStack(spacing: (30 - 3.5 * 5) / 4) {
                        ForEach(0..<TalkModeMeter.barCount, id: \.self) { bar in
                            Capsule()
                                .fill(barColor)
                                .frame(width: 3.5, height: 24)
                                .scaleEffect(y: reduceMotion ? TalkModeMeter.restingScale
                                    : TalkModeMeter.scale(bar: bar, at: time, state: visual.state, isVoiced: visual.isVoiced, level: audio))
                        }
                    }
                }
            }
        }
        .frame(width: 30, height: 24)
    }

    private var barColor: Color {
        switch visual.state {
        case .speaking: HeaderLogoColor.color(for: accentHex)
        case .muted: Color(.systemGray2)
        case .listening, .thinking: Color(.label)
        }
    }
}

/// The mock's `dot` keyframes: each dot rises and brightens in turn, 1.1 s a cycle.
private struct TalkModeThinkingDots: View {
    @Environment(\.talkModeHoldsStill) private var reduceMotion

    var body: some View {
        TimelineView(.animation(paused: reduceMotion)) { timeline in
            let time = timeline.date.timeIntervalSinceReferenceDate
            HStack(spacing: 5) {
                ForEach(0..<3, id: \.self) { dot in
                    let rise = reduceMotion ? 0 : Self.rise(at: time - Double(dot) * 0.16)
                    Circle()
                        .fill(Color(.secondaryLabel))
                        .frame(width: 5.5, height: 5.5)
                        .opacity(0.3 + 0.7 * rise)
                        .offset(y: -3 * rise)
                }
            }
        }
    }

    /// 0 at 0 %, 70 % and 100 % of the cycle, 1 at 35 %, eased in and out.
    private static func rise(at time: Double) -> Double {
        var phase = time.truncatingRemainder(dividingBy: 1.1) / 1.1
        if phase < 0 { phase += 1 }
        guard phase < 0.7 else { return 0 }
        return TalkModeMeter.easeInOut(phase < 0.35 ? phase / 0.35 : 1 - (phase - 0.35) / 0.35)
    }
}
