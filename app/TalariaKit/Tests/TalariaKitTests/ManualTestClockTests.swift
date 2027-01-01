import XCTest

@MainActor
final class ManualTestClockTests: XCTestCase {
    /// A woken task that leaves the main actor many times before it sleeps again still gets every deadline (TAL-2348).
    func testAdvanceWaitsForEachWokenTaskToSleepAgainBeforeTheNextDeadline() async {
        let clock = ManualTestClock()
        var ticks = 0
        let beat = Task {
            while (try? await clock.sleep(for: .seconds(5))) != nil {
                for _ in 0..<50 { await Task.detached {}.value }
                ticks += 1
            }
        }

        await clock.advance(by: .seconds(90))

        XCTAssertEqual(ticks, 18)
        beat.cancel()
        await beat.value
    }
}
