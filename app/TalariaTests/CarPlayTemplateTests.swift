import CarPlay
import XCTest
@testable import Talaria
@testable import TalariaKit

/// The coordinator's templates as CarPlay shows them (TAL-2269).
@MainActor
final class CarPlayTemplateTests: XCTestCase {
    private static let still = CarPlayRingStyle(scale: 2, isDark: true, accentHex: HeaderLogoColor.defaultHex, holdsStill: true)
    private static let blue = "#5B7CFF"

    /// TAL-3084: CarPlay calls every button, row and alert handler, and the interface controller's completions, on its
    /// XPC queue. Each one reaches the coordinator on the main actor instead of trapping in Swift's isolation check.
    func testHandlersReachTheMainActorFromCarPlaysQueue() async throws {
        guard #available(iOS 26.4, *) else { throw XCTSkip("The voice control states' buttons start in iOS 26.4.") }
        let log = CallLog()
        let expected: [String] = [
            "mute", "end", "mute", "end", "mute", "end", "resume", "end", "talk",
            "openChats", "resume", "selectChat(c-1)", "list completion", "dismissAlert", "template change completion",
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
        let voice = try XCTUnwrap(CarPlayTemplates.make(.voiceControl, ring: Self.still, resumes: true, onAction: onAction) as? CPVoiceControlTemplate)
        let chats = try XCTUnwrap(
            CarPlayTemplates.make(.chats([CarPlayChatRow(id: "c-1", title: "Plans")]), ring: Self.still, onAction: onAction) as? CPListTemplate
        )
        let alert = try XCTUnwrap(CarPlayTemplates.make(.alert("Notice"), ring: Self.still, onAction: onAction) as? CPAlertTemplate)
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

    // MARK: Talk mode rings (TAL-3084)

    /// Listening, Thinking and Speaking loop the ring within CarPlay's limits: at most 150 × 150 pt at the car's
    /// scale, a 0.3 to 5 s cycle and a compact frame count.
    func testAnimatedStatesLoopTheRingWithinCarPlaysLimits() throws {
        let style = CarPlayRingStyle(scale: 3, isDark: true, accentHex: HeaderLogoColor.defaultHex, holdsStill: false)
        let states = try Self.states(style)
        for state in [CarPlayVoiceState.listening, .thinking, .speaking] {
            let shown = try XCTUnwrap(states[state])
            let image = try XCTUnwrap(shown.image)
            let frames = try XCTUnwrap(image.images, "\(state)")
            XCTAssertTrue(shown.repeats, "\(state)")
            XCTAssertTrue((2...30).contains(frames.count), "\(state): \(frames.count) frames")
            XCTAssertTrue((0.3...5).contains(image.duration), "\(state): \(image.duration) s")
            for frame in frames {
                XCTAssertLessThanOrEqual(frame.size.width, 150)
                XCTAssertLessThanOrEqual(frame.size.height, 150)
                XCTAssertEqual(frame.scale, 3)
            }
            XCTAssertNotEqual(Self.pixels(frames[0]), Self.pixels(frames[frames.count / 2]), "\(state) moves")
            XCTAssertEqual(Self.pixels(frames[0]), Self.pixels(CarPlayRing.loopFrame(state, at: CarPlayRing.cycle, style: style)),
                           "\(state) loops without a jump")
        }
    }

    /// Paused and Ended hold the muted ring's still frame, and Reduce Motion holds every state still.
    func testPausedEndedAndReduceMotionHoldOneFrame() throws {
        let moving = try Self.states(CarPlayRingStyle(scale: 2, isDark: true, accentHex: HeaderLogoColor.defaultHex,
                                                      holdsStill: false))
        for state in [CarPlayVoiceState.paused, .ended] {
            XCTAssertFalse(try XCTUnwrap(moving[state]).repeats, "\(state)")
            XCTAssertNil(try XCTUnwrap(moving[state]?.image).images, "\(state)")
        }
        for (state, shown) in try Self.states(Self.still) {
            XCTAssertFalse(shown.repeats, "\(state)")
            XCTAssertNil(try XCTUnwrap(shown.image).images, "\(state)")
        }
    }

    /// Each of the five states draws its own ring; Paused and Ended carry `mic.slash` over the muted ring.
    func testEachStateDrawsItsOwnRing() throws {
        let images = try Self.states(Self.still).mapValues { try Self.pixels(XCTUnwrap($0.image)) }
        XCTAssertEqual(Set(images.values).count, CarPlayVoiceState.allCases.count)
    }

    /// The ring's ink follows the car's appearance, white on dark and black on light, and Speaking takes the accent.
    func testRingFollowsTheCarsAppearanceAndTheAccent() throws {
        func colour(_ state: CarPlayVoiceState, isDark: Bool, accent: String = HeaderLogoColor.defaultHex) throws -> Colour {
            let style = CarPlayRingStyle(scale: 2, isDark: isDark, accentHex: accent, holdsStill: true)
            return Self.meanColour(Self.pixels(try XCTUnwrap(Self.states(style)[state]?.image)))
        }
        // The glow's colour darkens as it fades, so the mean sits below the bars' own.
        let white = try colour(.listening, isDark: true)
        XCTAssertGreaterThan(white.brightness, 0.75)
        XCTAssertEqual(white.red, white.blue, accuracy: 0.01)
        XCTAssertLessThan(try colour(.listening, isDark: false).brightness, 0.05)

        let yellow = try colour(.speaking, isDark: true)
        XCTAssertGreaterThan(min(yellow.red, yellow.green), 0.4)
        XCTAssertLessThan(yellow.blue, 0.05)
        let blue = try colour(.speaking, isDark: true, accent: Self.blue)
        XCTAssertGreaterThan(blue.blue, 2 * blue.red)
        XCTAssertGreaterThan(blue.blue, blue.green + 0.2)
    }

    private static func states(_ style: CarPlayRingStyle) throws -> [CarPlayVoiceState: CPVoiceControlState] {
        let voice = try XCTUnwrap(CarPlayTemplates.make(.voiceControl, ring: style) { _ in } as? CPVoiceControlTemplate)
        return Dictionary(uniqueKeysWithValues: voice.voiceControlStates.map {
            (CarPlayVoiceState(rawValue: $0.identifier)!, $0)
        })
    }

    /// The image's pixels as 8-bit sRGB RGBA, premultiplied.
    private static func pixels(_ image: UIImage) -> [UInt8] {
        guard let cgImage = image.cgImage else { return [] }
        var bytes = [UInt8](repeating: 0, count: cgImage.width * cgImage.height * 4)
        bytes.withUnsafeMutableBytes { buffer in
            let context = CGContext(
                data: buffer.baseAddress, width: cgImage.width, height: cgImage.height, bitsPerComponent: 8,
                bytesPerRow: cgImage.width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            )
            context?.draw(cgImage, in: CGRect(x: 0, y: 0, width: cgImage.width, height: cgImage.height))
        }
        return bytes
    }

    private struct Colour {
        let red: Double, green: Double, blue: Double
        var brightness: Double { (red + green + blue) / 3 }
    }

    /// The coverage-weighted colour of everything drawn.
    private static func meanColour(_ pixels: [UInt8]) -> Colour {
        var red = 0.0, green = 0.0, blue = 0.0, alpha = 0.0
        for index in stride(from: 0, to: pixels.count, by: 4) {
            red += Double(pixels[index])
            green += Double(pixels[index + 1])
            blue += Double(pixels[index + 2])
            alpha += Double(pixels[index + 3])
        }
        return Colour(red: red / max(alpha, 1), green: green / max(alpha, 1), blue: blue / max(alpha, 1))
    }
}

@MainActor
private final class CallLog {
    var entries: [String] = []
}
