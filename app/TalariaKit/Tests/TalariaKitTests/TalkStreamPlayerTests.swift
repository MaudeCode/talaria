import AVFoundation
import XCTest
@testable import TalariaKit

/// Talk mode's streaming reply player (TAL-1474) against the engine's output route.
@MainActor
final class TalkStreamPlayerTests: XCTestCase {
    /// 20 MPEG-1 Layer III frames of silence: 128 kbit/s, 44.1 kHz, about half a second.
    private static let reply = Data([Data](repeating: Data([0xFF, 0xFB, 0x90, 0x64]) + Data(count: 413), count: 20).joined())
    /// What the mixer reports while a CarPlay or Bluetooth route is changing over.
    private static let noRoute = AVAudioFormat(standardFormatWithSampleRate: 0, channels: 1)!

    /// TAL-3141: PCM is queued as it arrives, a sample split between two parts included.
    func testAPCMReplyQueuesEverySampleASplitOneIncluded() {
        let player = TalkStreamPlayer(format: .pcm(sampleRate: 24_000, channels: 1), outputFormat: { _ in Self.noRoute })
        player.append(Data([0x00, 0x40, 0xFF]))
        XCTAssertEqual(player.duration, 1 / 24_000)
        player.append(Data([0x7F, 0x00, 0x80]))
        XCTAssertEqual(player.duration, 3 / 24_000)
        XCTAssertTrue(player.hasBufferedAudio)
        player.stop()
    }

    /// TAL-3141: a half sample left at the end of a PCM reply does not hold its completion.
    func testAPCMReplyEndingInsideASampleFinishes() {
        let player = TalkStreamPlayer(format: .pcm(sampleRate: 24_000, channels: 1))
        var finished = 0
        player.onFinish = { finished += 1 }
        player.append(Data([0x01]))
        player.finishInput()
        XCTAssertEqual(finished, 1)
        XCTAssertEqual(player.duration, 0)
    }

    /// Playback progress is read before the first packet attaches the node to its engine (TAL-2919).
    func testAPlayerWithNoAudioYetIsAtTheStart() {
        XCTAssertEqual(TalkStreamPlayer().currentTime, 0)
    }

    /// A tap on a 0 Hz output raises an uncaught Objective-C exception, so the reply plays without the level meter.
    func testARouteWithNoOutputFormatSchedulesTheReplyWithoutTheLevelMeter() {
        let player = TalkStreamPlayer(outputFormat: { _ in Self.noRoute })
        player.play()
        player.append(Self.reply)

        XCTAssertGreaterThan(player.duration, 0)
        XCTAssertEqual(player.level, 0)
        player.stop()
    }

    /// The engine reports a route change; the meter is measured against the new route before it is tapped again.
    func testARouteChangeMeasuresTheNewRouteBeforeTappingIt() async throws {
        var reads = 0
        let player = TalkStreamPlayer(outputFormat: { engine in
            reads += 1
            return reads == 1 ? engine.mainMixerNode.outputFormat(forBus: 0) : Self.noRoute
        })
        player.append(Self.reply)
        XCTAssertEqual(reads, 1, "the first audio attaches the node and taps the route it plays on")

        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: player.engine)

        try await waitUntil { reads == 2 }
        player.stop()
    }
}
