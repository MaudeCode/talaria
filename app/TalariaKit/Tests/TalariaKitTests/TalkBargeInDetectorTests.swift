import XCTest
@testable import TalariaKit

/// The Agent's barge-in rule (TAL-2857), read every 20 ms in meter levels (−50 dB to 0 dB as 0 to 1). The room reads
/// 0.1 (−45 dB), so with the 3× multiplier the threshold is about 0.29 (−35.5 dB); the grace window is 500 ms.
final class TalkBargeInDetectorTests: XCTestCase {
    private var detector = TalkBargeInDetector(
        TalkBargeInTiming(graceMilliseconds: 500, thresholdMultiplier: 3), voiceLevel: 0.18
    )
    private var time = Duration.zero

    /// Reads `level` every 20 ms for `milliseconds`; returns the first trigger's onset.
    private func read(_ level: Double, for milliseconds: Int) -> Duration? {
        var trigger: Duration?
        for _ in 0..<(milliseconds / 20) {
            time += .milliseconds(20)
            if let onset = detector.sample(at: time, level: level), trigger == nil { trigger = onset }
        }
        return trigger
    }

    /// 300 ms of the room, then playback starts.
    private func startPlayback(room: Double = 0.1) {
        _ = read(room, for: 300)
        detector.playbackStarted(at: time)
    }

    func testSpeechInsideTheGraceWindowNeverTriggers() {
        startPlayback()
        XCTAssertNil(read(0.6, for: 480))
        XCTAssertNotNil(read(0.6, for: 240), "the same voice triggers once the window has passed")
    }

    func testASpikeShorterThan200MillisecondsDoesNotTrigger() {
        startPlayback()
        _ = read(0.1, for: 500)
        XCTAssertNil(read(0.6, for: 180))
        XCTAssertNil(read(0.1, for: 100))
        XCTAssertNil(read(0.6, for: 180))
    }

    func testSustainedSpeechTriggersOnceFromItsFirstLoudReading() {
        startPlayback()
        _ = read(0.1, for: 500)
        let onset = time + .milliseconds(20)
        XCTAssertEqual(read(0.6, for: 220), onset)
        XCTAssertNil(read(0.6, for: 1_000))
    }

    func testEachPlaybackMeasuresItsOwnRoom() {
        startPlayback(room: 0.5)
        _ = read(0.5, for: 500)
        XCTAssertNil(read(0.6, for: 400), "−20 dB is under three times a −25 dB room")

        startPlayback(room: 0.1)
        _ = read(0.1, for: 500)
        XCTAssertNotNil(read(0.6, for: 220), "a quieter room before the next playback lowers the threshold")
    }

    /// A cached reply can start before the first reading (TAL-3088): the room is measured over the reply's opening.
    func testAPlaybackWithNoReadingYetMeasuresTheRoomOverItsOpening() {
        detector.playbackStarted(at: time)
        _ = read(0.1, for: 500)

        XCTAssertNotNil(read(0.6, for: 220))
    }

    /// Three times a −27.5 dB room is −18 dB of amplitude, not 1.35 on the meter: louder speech still interrupts.
    func testALoudRoomStillLetsLouderSpeechThrough() {
        startPlayback(room: 0.45)
        _ = read(0.45, for: 500)
        XCTAssertNotNil(read(0.9, for: 220))
    }
}
