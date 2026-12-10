import Foundation

/// The Agent's barge-in settings from the settings payload: `talk.barge_in_grace_ms` and
/// `talk.barge_in_threshold_multiplier` (TAL-2852). Talk mode has none when `talk.barge_in` is off.
public struct TalkBargeInTiming: Equatable, Sendable {
    public var graceMilliseconds: Int
    public var thresholdMultiplier: Double

    public init(graceMilliseconds: Int, thresholdMultiplier: Double) {
        self.graceMilliseconds = graceMilliseconds
        self.thresholdMultiplier = thresholdMultiplier
    }
}

/// The Agent's barge-in rule over microphone level readings (TAL-2857), the same rule Web's `BargeInDetector` applies
/// (TAL-2856). Readings calibrate the room's floor; once playback starts, the floor is the mean of the last 300 ms, or of
/// playback's first 300 ms when it started before any reading (TAL-3088).
/// After the grace window, input above floor × multiplier (and at least a voice's level) for 200 ms in a row triggers
/// once. Levels are the 0 to 1 meter readings of `AudioLevel.normalized`; "times louder" compares their linear
/// amplitudes, as Web's linear level does. Times are offsets on the caller's clock.
public struct TalkBargeInDetector {
    static let calibration: Duration = .milliseconds(300)
    static let hold: Duration = .milliseconds(200)

    private let grace: Duration
    private let multiplier: Double
    private let voiceAmplitude: Double
    private var room = TalkRoomLevel(span: calibration)
    private var threshold: Double?
    /// Playback started with no readings: its opening measures the room.
    private var calibratesOpening = false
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
    /// readings, a fast or cached reply's, the first 300 ms of playback measure it instead.
    public mutating func playbackStarted(at time: Duration) {
        threshold = floor(since: time - Self.calibration)
        calibratesOpening = threshold == nil
        playbackStart = time
        aboveSince = nil
    }

    private func floor(since time: Duration) -> Double? {
        let floor = room.amplitudes(since: time)
        return floor.isEmpty ? nil : max(voiceAmplitude, floor.reduce(0, +) / Double(floor.count) * multiplier)
    }

    /// One reading. Returns when the interrupting input began, once it has held long enough; nil otherwise and after
    /// the one trigger.
    public mutating func sample(at time: Duration, level: Double) -> Duration? {
        guard !fired else { return nil }
        room.record(level, at: time)
        if calibratesOpening, time >= playbackStart + Self.calibration {
            calibratesOpening = false
            threshold = floor(since: playbackStart)
        }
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

/// Listening's voice threshold over the room it hears (TAL-3088). A quiet room keeps `voiceLevel`, so a soft voice still
/// counts. Noise that has filled the last 2 s, such as a car's on the road, is the room: a voice must be twice as loud as
/// its quietest moment, so sustained noise is neither heard as speech nor in the way of the pause that ends a turn.
/// Only a steady level raises the threshold: speech swings more than noise even when it never pauses, so a long
/// utterance never raises the threshold into itself and reads as silence.
struct TalkListeningFloor {
    static let span: Duration = .seconds(2)
    static let multiplier = 2.0
    /// The widest swing (about 3.5 dB) a window may have and still be the room.
    // ponytail: a fixed spread; speech steadier than this for 2 s still raises the floor, measure real cabins if it does.
    static let steadySpread = 1.5

    private let voiceAmplitude: Double
    private var room = TalkRoomLevel(span: span)
    private var threshold: Double

    init(voiceLevel: Double) {
        voiceAmplitude = AudioLevel.amplitude(normalized: voiceLevel)
        threshold = voiceAmplitude
    }

    /// Whether `level` is a voice in the room heard so far.
    func isVoice(_ level: Double) -> Bool { AudioLevel.amplitude(normalized: level) >= threshold }

    /// One reading, which also measures the room; returns whether it is a voice.
    mutating func hear(_ level: Double, at time: Duration) -> Bool {
        room.record(level, at: time)
        let window = room.covers(Self.span, at: time) ? room.amplitudes(since: time - Self.span) : []
        if let quietest = window.min(), let loudest = window.max() {
            let floor = quietest * Self.multiplier
            // A window that swings, such as speech, may only lower the threshold.
            threshold = max(voiceAmplitude, loudest <= quietest * Self.steadySpread ? floor : min(threshold, floor))
        }
        return isVoice(level)
    }
}

/// Microphone readings over the last `span` on the caller's clock: the room barge-in calibrates against and listening
/// adapts to. Levels are `AudioLevel.normalized` readings.
struct TalkRoomLevel {
    let span: Duration
    private var readings: [(at: Duration, level: Double)] = []
    private var firstReading: Duration?

    init(span: Duration) { self.span = span }

    mutating func record(_ level: Double, at time: Duration) {
        firstReading = firstReading ?? time
        readings.append((time, level))
        readings.removeAll { $0.at < time - span }
    }

    /// The linear amplitudes of the readings since `time`.
    func amplitudes(since time: Duration) -> [Double] {
        readings.filter { $0.at >= time }.map { AudioLevel.amplitude(normalized: $0.level) }
    }

    /// Whether readings reach back over the whole of `duration` before `time`.
    func covers(_ duration: Duration, at time: Duration) -> Bool { firstReading.map { $0 <= time - duration } ?? false }
}
