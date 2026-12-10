import CarPlay
import XCTest
@testable import Talaria
@testable import TalariaKit

/// The coordinator's templates as CarPlay shows them (TAL-2269).
@MainActor
final class CarPlayTemplateTests: XCTestCase {
    /// TAL-3084: CarPlay calls every button, row and alert handler, and the interface controller's completions, on its
    /// XPC queue. Each one reaches the coordinator on the main actor instead of trapping in Swift's isolation check.
    func testHandlersReachTheMainActorFromCarPlaysQueue() async throws {
        guard #available(iOS 26.4, *) else { throw XCTSkip("The voice control states' buttons start in iOS 26.4.") }
        let log = CallLog()
        let expected: [String] = [
            "mute", "end", "mute", "end", "mute", "end", "resume", "end", "talk",
            "openChats", "selectChat(c-1)", "list completion", "dismissAlert", "template change completion",
        ]
        let reached = expectation(description: "every handler reaches the main actor")
        reached.expectedFulfillmentCount = expected.count
        let record: @MainActor (String) -> Void = { entry in
            MainActor.assertIsolated()
            log.entries.append(entry)
            reached.fulfill()
        }
        let onAction: @MainActor (CarPlayAction) -> Void = { action in
            switch action {
            case .selectChat(let id): record("selectChat(\(id))")
            default: record("\(action)")
            }
        }
        let voice = try XCTUnwrap(CarPlayTemplates.make(.voiceControl, onAction: onAction) as? CPVoiceControlTemplate)
        let chats = try XCTUnwrap(
            CarPlayTemplates.make(.chats([CarPlayChatRow(id: "c-1", title: "Plans")]), onAction: onAction) as? CPListTemplate
        )
        let alert = try XCTUnwrap(CarPlayTemplates.make(.alert("Notice"), onAction: onAction) as? CPAlertTemplate)
        let completion = CarPlayTemplates.completion { record("template change completion") }

        let bar = voice as AnyObject as? CPBarButtonProviding
        let buttons: [NSObject] = voice.voiceControlStates.flatMap(\.actionButtons) + (bar?.leadingNavigationBarButtons ?? [])
        let rows = chats.sections.flatMap(\.items).compactMap { $0 as? CPListItem }.map { ($0, $0.handler) }
        let alertActions = alert.actions.map { ($0, $0.handler) }

        Self.callFromCarPlaysQueue(buttons: buttons, rows: rows, alertActions: alertActions, completion: completion) {
            MainActor.assumeIsolated { record("list completion") }
        }

        await fulfillment(of: [reached], timeout: 10)
        XCTAssertEqual(log.entries, expected)
    }

    /// Calls each handler the way CarPlay does: on a serial queue of its own, never on main.
    private nonisolated static func callFromCarPlaysQueue(
        buttons: [NSObject], rows: [(CPListItem, ((any CPSelectableListItem, @escaping () -> Void) -> Void)?)],
        alertActions: [(CPAlertAction, CPAlertActionHandler)], completion: @escaping (Bool, (any Error)?) -> Void,
        listCompletion: @escaping () -> Void
    ) {
        nonisolated(unsafe) let handlers = (buttons, rows, alertActions, completion, listCompletion)
        DispatchQueue(label: "test.carplay.xpc").async {
            let (buttons, rows, alertActions, completion, listCompletion) = handlers
            for button in buttons { press(button) }
            for (item, handler) in rows { handler?(item, listCompletion) }
            for (action, handler) in alertActions { handler(action) }
            completion(true, nil)
        }
    }

    /// `CPButton` and `CPBarButton` keep their handlers private; CarPlay runs a button's through
    /// `handlePrimaryAction`, the crash report's frame, and otherwise the handler block itself.
    private nonisolated static func press(_ button: NSObject) {
        let primaryAction = NSSelectorFromString("handlePrimaryAction")
        if button.responds(to: primaryAction) { return _ = button.perform(primaryAction) }
        typealias Handler = @convention(block) (NSObject) -> Void
        guard let handler = button.value(forKey: "handler") as AnyObject? else { return XCTFail("\(button) has no handler") }
        unsafeBitCast(handler, to: Handler.self)(button)
    }
}

@MainActor
private final class CallLog {
    var entries: [String] = []
}
