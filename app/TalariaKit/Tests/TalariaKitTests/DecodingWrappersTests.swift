import XCTest
@testable import TalariaKit

/// TAL-2997: what generated decoding of a server model reads for a missing key, a null, a present value, a bad list
/// element and an unknown enum case.
final class DecodingWrappersTests: XCTestCase {
    enum Phase: String, Codable, Equatable, DecodingFallback {
        case running, done, unknown
        static var fallback: Phase { .unknown }
    }

    struct Model: Codable, Equatable {
        @Default<DefaultTrue> var enabled: Bool
        @Default<DefaultEmpty<[String]>> var tags: [String]
        @LossyArray var counts: [Int]
        var phase: Phase
    }

    private func decode(_ json: String) throws -> Model {
        try APIClient.responseDecoder().decode(Model.self, from: Data(json.utf8))
    }

    func testMissingKeysReadTheirDefaults() throws {
        let model = try decode(#"{"phase":"done"}"#)
        XCTAssertEqual(model, Model(enabled: true, tags: [], counts: [], phase: .done))
    }

    func testNullReadsTheDefault() throws {
        let model = try decode(#"{"enabled":null,"tags":null,"counts":null,"phase":"done"}"#)
        XCTAssertEqual(model, Model(enabled: true, tags: [], counts: [], phase: .done))
    }

    func testPresentValuesDecode() throws {
        let model = try decode(#"{"enabled":false,"tags":["a"],"counts":[1,2],"phase":"running"}"#)
        XCTAssertEqual(model, Model(enabled: false, tags: ["a"], counts: [1, 2], phase: .running))
    }

    func testABadListElementIsSkipped() throws {
        let model = try decode(#"{"counts":[1,"two",{"n":3},4],"phase":"done"}"#)
        XCTAssertEqual(model.counts, [1, 4])
    }

    func testAnUnknownEnumCaseReadsTheFallback() throws {
        XCTAssertEqual(try decode(#"{"phase":"paused"}"#).phase, .unknown)
    }

    func testAWrongTypeForAWrappedFieldStillFails() {
        XCTAssertThrowsError(try decode(#"{"enabled":"yes","phase":"done"}"#))
        XCTAssertThrowsError(try decode(#"{"counts":"not an array","phase":"done"}"#))
        XCTAssertThrowsError(try decode(#"{"counts":{"n":1},"phase":"done"}"#))
    }

    /// The offline cache encodes a decoded model and reads it back with a plain decoder.
    func testAWrappedModelRoundTripsThroughThePlainCoder() throws {
        let model = Model(enabled: false, tags: ["a"], counts: [3], phase: .running)
        XCTAssertEqual(try JSONDecoder().decode(Model.self, from: JSONEncoder().encode(model)), model)
    }
}
