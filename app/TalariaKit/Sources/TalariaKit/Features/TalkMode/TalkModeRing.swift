import Foundation

/// The ring's motion, ported from the approved mock's `goal()` and `draw()` (TAL-1474): one bar meter bent into a
/// circle. Distances are in the mock's canvas units, 600 to the ring's side; the view scales them.
public struct TalkModeRing: Equatable, Sendable {
    public var amp: Double
    public var glow: Double
    public var mix: Double
    public var comet: Double
    public var dim: Double

    public static let barCount = 60
    public static let canvasSide = 600.0
    public static let lineWidth = 7.0
    public static let glowInnerRadius = 20.0
    public static let glowOuterRadius = 290.0
    /// The share of the remaining distance to the goal the mock covers each 60 Hz frame.
    public static let easingPerFrame = 0.12
    /// The moment Reduce Motion holds the ring at, the mock's still frame.
    public static let stillTime = 1.3

    /// Each state's shape. Listening voiced is the mock's speaking-into-the-mic ring, unvoiced its quiet ring.
    public static func goal(for state: TalkModeState, isVoiced: Bool) -> TalkModeRing {
        switch state {
        case .listening:
            TalkModeRing(amp: isVoiced ? 1 : 0.1, glow: isVoiced ? 0.1 : 0.03, mix: 0, comet: 0, dim: 0)
        case .thinking:
            TalkModeRing(amp: 0.05, glow: 0.12, mix: 1, comet: 1, dim: 0.55)
        case .speaking:
            TalkModeRing(amp: 1, glow: 0.5, mix: 1, comet: 0, dim: 0)
        case .muted:
            TalkModeRing(amp: 0.02, glow: 0, mix: 0, comet: 0, dim: 0.72)
        }
    }

    /// Moves toward `goal` as the mock does at 60 Hz, for a frame of `seconds`.
    public func eased(toward goal: TalkModeRing, over seconds: Double) -> TalkModeRing {
        let share = 1 - pow(1 - Self.easingPerFrame, max(0, seconds) * 60)
        func step(_ from: Double, _ to: Double) -> Double { from + (to - from) * share }
        return TalkModeRing(
            amp: step(amp, goal.amp), glow: step(glow, goal.glow), mix: step(mix, goal.mix),
            comet: step(comet, goal.comet), dim: step(dim, goal.dim)
        )
    }

    /// The mock's stand-in for an audio level, which shapes the quiet states.
    public static func envelope(at time: Double) -> Double {
        0.3 + 0.7 * abs(sin(time * 3.3) * sin(time * 1.7 + 1))
    }

    public struct Bar: Equatable, Sendable {
        /// Radians, zero at three o'clock, the first bar at twelve.
        public let angle: Double
        public let innerRadius: Double
        public let length: Double
        /// How far the bar's colour leans from the ink toward the accent's shade, before `mix`.
        public let shade: Double
        public let opacity: Double
    }

    /// The bars at `time` for an audio `level` from 0 to 1.
    public func bars(at time: Double, level: Double) -> [Bar] {
        (0..<Self.barCount).map { index in
            let i = Double(index)
            let angle = i / Double(Self.barCount) * .pi * 2 - .pi / 2
            let n = 0.5 + 0.5 * sin(i * 0.9 + time * 4.2) * sin(i * 0.37 - time * 2.3)
            let cometShare = pow(max(0, cos(angle - time * 3.2)), 6) * comet
            let length = 6 + amp * level * n * 78 + cometShare * 26
            return Bar(
                angle: angle,
                innerRadius: 176 - length * 0.28,
                length: length,
                shade: 0.72 + 0.28 * n,
                opacity: min(1, (1 - dim) * (0.5 + 0.5 * n) + cometShare * 0.85)
            )
        }
    }

    /// The glow's centre opacity for an audio `level`.
    public func glowOpacity(level: Double) -> Double {
        glow * (0.55 + 0.45 * level)
    }

    /// One colour channel, 0 to 255: the ink (white on dark, black on light) mixed toward the accent at `shade`.
    public static func channel(ink: Double, accent: Double, shade: Double, mix: Double) -> Double {
        (ink + (accent * shade - ink) * mix).rounded()
    }
}

/// The strip's meter, ported from the mock's `quiet` and `loud` keyframes: five bars, each scaled on the vertical axis.
public enum TalkModeMeter {
    public static let barCount = 5
    /// The meter's box and each bar's width, in points.
    public static let width = 30.0
    public static let height = 24.0
    public static let barWidth = 3.5
    /// The mock's per-bar animation delays, in seconds.
    public static let delays: [Double] = [-0.5, -0.15, -0.72, -0.33, -0.6]
    public static let restingScale = 0.14
    /// TAL-2858: a Live Activity cannot animate, so it draws the meter still at this moment of the cycle, the frame the
    /// Lock Screen mock shows.
    public static let stillTime = 0.615

    /// The bar's scale at `time`. Unvoiced listening breathes; voiced listening and speaking follow `level`, reaching
    /// the mock's loud keyframes at full level. Thinking hides the meter, and muted rests.
    public static func scale(bar: Int, at time: Double, state: TalkModeState, isVoiced: Bool, level: Double) -> Double {
        let delay = delays[bar % barCount]
        switch state {
        case .listening where !isVoiced:
            return keyframes(quiet, at: phase(time - delay, duration: 1.6))
        case .listening, .speaking:
            let loudness = keyframes(loud, at: phase(time - delay, duration: state == .speaking ? 1.25 : 0.9))
            return restingScale + (loudness - restingScale) * min(1, max(0, level))
        case .thinking, .muted:
            return restingScale
        }
    }

    /// The mock's `dot` keyframes for Thinking's dots: each rises and brightens in turn, 1.1 s a cycle. 0 at 0 %, 70 %
    /// and 100 % of the cycle, 1 at 35 %, eased in and out.
    public static func dotRise(dot: Int, at time: Double) -> Double {
        var phase = (time - Double(dot) * 0.16).truncatingRemainder(dividingBy: 1.1) / 1.1
        if phase < 0 { phase += 1 }
        guard phase < 0.7 else { return 0 }
        return easeInOut(phase < 0.35 ? phase / 0.35 : 1 - (phase - 0.35) / 0.35)
    }

    private static let quiet: [(Double, Double)] = [(0, 0.14), (0.5, 0.26), (1, 0.14)]
    private static let loud: [(Double, Double)] = [(0, 0.22), (0.3, 1), (0.6, 0.45), (0.8, 0.8), (1, 0.22)]

    private static func phase(_ time: Double, duration: Double) -> Double {
        let value = time.truncatingRemainder(dividingBy: duration) / duration
        return value < 0 ? value + 1 : value
    }

    /// CSS `ease-in-out` between the keyframes around `phase`.
    private static func keyframes(_ frames: [(Double, Double)], at phase: Double) -> Double {
        guard let end = frames.firstIndex(where: { $0.0 >= phase }), end > 0 else { return frames[0].1 }
        let (t0, v0) = frames[end - 1], (t1, v1) = frames[end]
        let progress = (phase - t0) / (t1 - t0)
        return v0 + (v1 - v0) * easeInOut(progress)
    }

    /// `cubic-bezier(.42, 0, .58, 1)`, solved for x by bisection.
    public static func easeInOut(_ x: Double) -> Double {
        func bezier(_ t: Double, _ p1: Double, _ p2: Double) -> Double {
            3 * (1 - t) * (1 - t) * t * p1 + 3 * (1 - t) * t * t * p2 + t * t * t
        }
        var low = 0.0, high = 1.0, t = x
        for _ in 0..<24 {
            t = (low + high) / 2
            if bezier(t, 0.42, 0.58) < x { low = t } else { high = t }
        }
        return bezier(t, 0, 1)
    }
}
