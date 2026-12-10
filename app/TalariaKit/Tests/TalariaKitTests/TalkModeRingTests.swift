import XCTest
@testable import TalariaKit

/// The ring and the strip's meter follow one 0 to 1 audio level (TAL-1474).
final class TalkModeRingTests: XCTestCase {
    func testBarsAndMeterGrowWithTheLevel() {
        let ring = TalkModeRing.goal(for: .speaking, isVoiced: false)
        let quiet = ring.bars(at: 0.4, level: 0).map(\.length)
        let loud = ring.bars(at: 0.4, level: 1).map(\.length)
        XCTAssertEqual(quiet, Array(repeating: 6, count: TalkModeRing.barCount))
        XCTAssertTrue(zip(quiet, loud).allSatisfy { $0 <= $1 })
        XCTAssertGreaterThan(loud.max() ?? 0, 60)
        XCTAssertGreaterThan(ring.glowOpacity(level: 1), ring.glowOpacity(level: 0))

        let silent = TalkModeMeter.scale(bar: 1, at: 0.4, state: .speaking, isVoiced: false, level: 0)
        let full = TalkModeMeter.scale(bar: 1, at: 0.4, state: .speaking, isVoiced: false, level: 1)
        XCTAssertEqual(silent, TalkModeMeter.restingScale)
        XCTAssertGreaterThan(full, silent)
    }

    func testMutedAndThinkingMeterRestsWhateverTheLevel() {
        for state in [TalkModeState.muted, .thinking] {
            XCTAssertEqual(TalkModeMeter.scale(bar: 0, at: 0.3, state: state, isVoiced: true, level: 1), TalkModeMeter.restingScale)
        }
    }

    /// The colour mix is the mock's `tone()`: the ink while listening, the accent's shade once mixed in.
    func testColourMovesFromTheInkToTheAccent() {
        XCTAssertEqual(TalkModeRing.channel(ink: 255, accent: 91, shade: 1, mix: 0), 255)
        XCTAssertEqual(TalkModeRing.channel(ink: 255, accent: 91, shade: 1, mix: 1), 91)
        XCTAssertEqual(TalkModeRing.channel(ink: 0, accent: 255, shade: 0.72, mix: 1), 184)
    }

    func testEasingCoversTheMockShareEachFrame() {
        let from = TalkModeRing.goal(for: .listening, isVoiced: false)
        let goal = TalkModeRing.goal(for: .speaking, isVoiced: false)
        let frame = from.eased(toward: goal, over: 1.0 / 60)
        XCTAssertEqual(frame.amp, 0.1 + (1 - 0.1) * 0.12, accuracy: 1e-9)
        XCTAssertEqual(from.eased(toward: goal, over: 30).amp, 1, accuracy: 1e-6)
    }

    /// TAL-3084: CarPlay replays a pre-rendered cycle, so the bars and the envelope at the cycle's end are those at its
    /// start, while the bars still move within it.
    func testLoopingMotionRepeatsEachCycle() {
        let cycle = 2.5
        let motion = TalkModeRing.Motion.looping(over: cycle)
        for state in [TalkModeState.listening, .thinking, .speaking] {
            let ring = TalkModeRing.goal(for: state, isVoiced: false)
            for start in [0.0, 0.7] {
                let first = ring.bars(at: start, level: 1, motion: motion)
                let looped = ring.bars(at: start + cycle, level: 1, motion: motion)
                for (bar, again) in zip(first, looped) {
                    XCTAssertEqual(bar.length, again.length, accuracy: 1e-9, "\(state)")
                    XCTAssertEqual(bar.opacity, again.opacity, accuracy: 1e-9, "\(state)")
                }
                let halfway = ring.bars(at: start + cycle / 2, level: 1, motion: motion)
                XCTAssertGreaterThan(zip(first, halfway).map { abs($0.length - $1.length) }.max() ?? 0, 1, "\(state) moves")
            }
        }
        XCTAssertEqual(TalkModeRing.envelope(at: 0.4, motion: motion), TalkModeRing.envelope(at: 0.4 + cycle, motion: motion),
                       accuracy: 1e-9)
    }
}
