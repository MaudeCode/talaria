import AVFoundation
import XCTest
@testable import TalariaKit

/// The device voice Listen falls back to renders, on iOS, into audio the Listen player plays and scrubs, and leaves
/// no render file behind (TAL-1619). Runs hosted because the render is the iOS synthesizer's, not the Mac's.
@MainActor
final class ListenOnDeviceSpeechTests: XCTestCase {
    func testTheDeviceVoiceRendersAudioTheListenPlayerCanPlay() async throws {
        try XCTSkipIf(AVSpeechSynthesisVoice.speechVoices().isEmpty, "This simulator has no speech voices")
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let rendered = expectation(description: "The device voice finished rendering")
        var outcome: Result<Data, Error>?
        let render = Task {
            do { outcome = .success(try await OnDeviceSpeech.render("Talaria reads this reply aloud.", in: directory)) } catch { outcome = .failure(error) }
            rendered.fulfill()
        }
        await fulfillment(of: [rendered], timeout: 10)
        render.cancel()

        let player = try ListenAudioPlayer(data: try XCTUnwrap(outcome, "The render never finished").get())
        XCTAssertGreaterThan(player.duration, 0.5)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [])
    }
}
