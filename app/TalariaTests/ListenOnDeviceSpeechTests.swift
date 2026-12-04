import AVFoundation
import XCTest
@testable import TalariaKit

/// iOS Listen can decode the CAF written by the device-voice renderer, which removes its temporary file (TAL-1619).
final class ListenOnDeviceSpeechTests: XCTestCase {
    func testTheDeviceVoiceRendersAudioTheListenPlayerCanPlay() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 22_050, channels: 1))
        let frames = AVAudioFrameCount(format.sampleRate)
        let speech = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
        speech.frameLength = frames
        let samples = try XCTUnwrap(speech.floatChannelData)[0]
        samples.update(repeating: 0.25, count: Int(frames))
        let end = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1))
        end.frameLength = 0

        let audio = try await OnDeviceSpeech.render("Read this reply aloud.", in: directory) { _, receive in
            receive(speech)
            receive(end)
        }

        let duration = try await MainActor.run { try ListenAudioPlayer(data: audio).duration }
        XCTAssertEqual(duration, 1, accuracy: 0.01)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [])
    }
}
