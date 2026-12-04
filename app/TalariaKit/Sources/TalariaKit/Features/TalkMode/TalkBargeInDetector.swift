import Foundation

/// The Agent's barge-in settings from the settings payload: `talk.barge_in_grace_ms` and
/// `talk.barge_in_threshold_multiplier` (TAL-2852). Talk mode has none when `talk.barge_in` is off.
public struct TalkBargeInTiming: Equatable, Sendable {
    public var graceMilliseconds: Int
    public var thresholdMultiplier: Double

    public static let agentDefaults = TalkBargeInTiming(graceMilliseconds: 500, thresholdMultiplier: 3)

    public init(graceMilliseconds: Int, thresholdMultiplier: Double) {
        self.graceMilliseconds = graceMilliseconds
        self.thresholdMultiplier = thresholdMultiplier
    }
}

/// The Agent's barge-in rule over microphone level readings (TAL-2857), the same rule Web's `BargeInDetector` applies
/// (TAL-2856). Readings calibrate the room's floor; once playback starts, the floor is the mean of the last 300 ms.
/// After the grace window, input above floor × multiplier (and at least a voice's level) for 200 ms in a row triggers
/// once. Levels are the 0 to 1 meter readings of `AudioLevel.normalized`; "times louder" compares their linear
/// amplitudes, as Web's linear level does. Times are offsets on the caller's clock.
public struct TalkBargeInDetector {
    static let calibration: Duration = .milliseconds(300)
    static let hold: Duration = .milliseconds(200)

    private let grace: Duration
    private let multiplier: Double
    private let voiceAmplitude: Double
    private var recent: [(at: Duration, level: Double)] = []
    private var threshold: Double?
    private var playbackStart = Duration.zero
    private var aboveSince: Duration?
    private var fired = false

    /// `voiceLevel` is the least input that counts as a voice, so a silent room's floor never makes noise a trigger.
    public init(_ timing: TalkBargeInTiming, voiceLevel: Double) {
        grace = .milliseconds(max(0, timing.graceMilliseconds))
        multiplier = timing.thresholdMultiplier
        voiceAmplitude = AudioLevel.amplitude(normalized: voiceLevel)
    }

    /// Playback starts: the floor is the readings of the last 300 ms, so each playback measures its own room. With no
    /// readings nothing can trigger.
    public mutating func playbackStarted(at time: Duration) {
        let floor = recent.filter { $0.at >= time - Self.calibration }.map { AudioLevel.amplitude(normalized: $0.level) }
        threshold = floor.isEmpty ? nil : max(voiceAmplitude, floor.reduce(0, +) / Double(floor.count) * multiplier)
        playbackStart = time
        aboveSince = nil
    }

    /// One reading. Returns when the interrupting input began, once it has held long enough; nil otherwise and after
    /// the one trigger.
    public mutating func sample(at time: Duration, level: Double) -> Duration? {
        guard !fired else { return nil }
        recent.append((time, level))
        recent.removeAll { $0.at < time - Self.calibration }
        guard let threshold, time >= playbackStart + grace, AudioLevel.amplitude(normalized: level) > threshold else {
            aboveSince = nil
            return nil
        }
        let since = aboveSince ?? time
        aboveSince = since
        guard time - since >= Self.hold else { return nil }
        fired = true
        return since
    }
}
