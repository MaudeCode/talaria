import XCTest
@testable import TalariaKit

final class ChatToolbarHeaderTests: XCTestCase {
    func testADiagnosticChatLeadsWithItsServerMode() {
        XCTAssertEqual(ChatToolbarSubtitleResolver.subtitle(placeLabel: "Talaria", executionMode: .safe), "Safe Mode · Talaria")
        XCTAssertEqual(ChatToolbarSubtitleResolver.subtitle(placeLabel: nil, executionMode: .ignoreConfig), "Ignore Profile Config")
        XCTAssertEqual(ChatToolbarSubtitleResolver.subtitle(placeLabel: "Talaria", executionMode: .normal), "Talaria")
    }
}
