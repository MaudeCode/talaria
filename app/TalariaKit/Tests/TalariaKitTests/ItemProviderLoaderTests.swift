import XCTest
@testable import TalariaKit

final class ItemProviderLoaderTests: XCTestCase {
    /// The chat's paste and drop refuse a file over its upload cap by the file's name, before reading it (TAL-2955).
    func testAFileOverTheCallersCapIsRefusedWithItsURL() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("notes.txt")
        try Data("12345".utf8).write(to: url)

        XCTAssertThrowsError(try ItemProviderLoader.readFile(at: url, maximumBytes: 4, mode: .copied)) { error in
            XCTAssertEqual(error as? ItemProviderLoader.LoadError, .tooLarge(url))
        }
        XCTAssertEqual(try ItemProviderLoader.readFile(at: url, maximumBytes: 5, mode: .copied), Data("12345".utf8))
    }
}
