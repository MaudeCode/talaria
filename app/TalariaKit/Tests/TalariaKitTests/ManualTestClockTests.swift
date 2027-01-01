import XCTest

@MainActor
final class ManualTestClockTests: XCTestCase {
    func testAdvanceWaitsForAWokenTasksOffMainWorkBeforeTheNextDeadline() async {
        await assertEveryDeadlineFires { for _ in 0..<50 { await Task.detached {}.value } }
    }

    func testAdvanceWaitsForAWokenTasksNestedMainActorTasksBeforeTheNextDeadline() async {
        await assertEveryDeadlineFires { await Task { await Task { await Task {}.value }.value }.value }
    }

    /// A task that does `work` after every 5 s sleep still gets each deadline inside one 90 s advance (TAL-2348).
    private func assertEveryDeadlineFires(
        afterEach work: @escaping @MainActor () async -> Void, file: StaticString = #filePath, line: UInt = #line
    ) async {
        let clock = ManualTestClock()
        var ticks = 0
        let beat = Task {
            while (try? await clock.sleep(for: .seconds(5))) != nil {
                await work()
                ticks += 1
            }
        }

        await clock.advance(by: .seconds(90))

        XCTAssertEqual(ticks, 18, file: file, line: line)
        beat.cancel()
        await beat.value
    }
}
