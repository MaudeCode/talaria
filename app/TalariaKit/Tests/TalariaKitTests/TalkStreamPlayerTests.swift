import XCTest
@testable import TalariaKit

/// Playback progress is read before the first packet attaches the node to its engine (TAL-2919).
@MainActor
final class TalkStreamPlayerTests: XCTestCase {
    func testAPlayerWithNoAudioYetIsAtTheStart() {
        XCTAssertEqual(TalkStreamPlayer().currentTime, 0)
    }
}
