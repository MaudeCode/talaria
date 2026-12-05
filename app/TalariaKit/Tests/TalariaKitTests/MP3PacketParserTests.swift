import AudioToolbox
import XCTest
@testable import TalariaKit

/// Talk mode's speech stream concatenates MP3 streams, so a tag can sit between packets (TAL-2911). The parser hands
/// back only packet bytes, back to back, or `TalkStreamPlayer.decode` overflows its compressed buffer and aborts.
final class MP3PacketParserTests: XCTestCase {
    func testATagBetweenFramesLeavesOnlyPacketBytes() {
        // MPEG-1 Layer III, 128 kbit/s, 44.1 kHz, no padding: 417-byte frames.
        let frame = Data([0xFF, 0xFB, 0x90, 0x64]) + Data(count: 413)
        let tag = Data("ID3".utf8) + Data([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x23]) + Data(count: 0x23)
        let stream = Data([Data](repeating: frame, count: 10).joined()) + tag
            + Data([Data](repeating: frame, count: 10).joined())

        let groups = MP3PacketParser().parse(stream)

        XCTAssertEqual(groups.reduce(0) { $0 + $1.descriptions.count }, 20)
        for group in groups {
            var offset: Int64 = 0
            for packet in group.descriptions {
                XCTAssertEqual(packet.mStartOffset, offset)
                offset += Int64(packet.mDataByteSize)
            }
            XCTAssertEqual(group.bytes, Data([Data](repeating: frame, count: group.descriptions.count).joined()))
        }
    }
}
