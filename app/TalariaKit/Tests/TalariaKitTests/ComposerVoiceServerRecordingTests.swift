import AVFoundation
import Speech
import XCTest
@testable import TalariaKit

/// Covers the Server First dictation recording format, the client upload
/// ceiling that keeps a long recording out of `Data(contentsOf:)` and off the wire,
/// and how a finished server transcription lands in the draft.
final class ComposerVoiceServerRecordingTests: APIClientTestCase {
    func testServerRecordingSettingsAreMonoAACAtFixedBitrate() {
        let settings = ComposerVoiceInputController.serverRecordingSettings

        XCTAssertEqual(settings[AVFormatIDKey] as? Int, Int(kAudioFormatMPEG4AAC))
        XCTAssertEqual(settings[AVNumberOfChannelsKey] as? Int, 1)
        XCTAssertEqual(settings[AVSampleRateKey] as? Double, 16_000)
        XCTAssertEqual(settings[AVEncoderBitRateKey] as? Int, ComposerVoiceInputController.serverRecordingBitRate)
    }

    func testServerRecordingURLKeepsM4AExtension() {
        let url = ComposerVoiceInputController.makeServerRecordingURL(
            uuid: UUID(uuidString: "ABCDEF01-2345-6789-ABCD-EF0123456789")!
        )

        XCTAssertEqual(url.pathExtension, "m4a")
        XCTAssertTrue(url.lastPathComponent.hasSuffix(".m4a"))
        XCTAssertTrue(url.lastPathComponent.hasPrefix("talaria-composer-stt-"))
    }

    func testUploadCeilingStaysUnderServerLimitAndFitsLongDictation() {
        let ceiling = ComposerVoiceInputController.maximumServerUploadBytes
        XCTAssertLessThan(ceiling, PendingAttachment.maximumUploadBytes)

        // Mono AAC at a fixed bitrate makes the size deterministic: bytes = rate/8 * s.
        // An hour of dictation is ~14 MB, so normal long recordings stay under the
        // ceiling and only an absurd (~87 minute) one trips the fallback.
        let bytesPerSecond = ComposerVoiceInputController.serverRecordingBitRate / 8
        XCTAssertLessThan(bytesPerSecond * 60 * 60, ceiling)
        XCTAssertGreaterThan(bytesPerSecond * 90 * 60, ceiling)
    }

    func testRecordedByteCountReadsFileMetadata() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("talaria-stt-size-\(UUID().uuidString).m4a")
        try Data(repeating: 7, count: 2_048).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        XCTAssertEqual(try ComposerVoiceInputController.recordedByteCount(at: url), 2_048)
    }

    func testRecordedByteCountThrowsForMissingFile() {
        let missing = FileManager.default.temporaryDirectory
            .appendingPathComponent("talaria-stt-missing-\(UUID().uuidString).m4a")

        XCTAssertThrowsError(try ComposerVoiceInputController.recordedByteCount(at: missing))
    }

    // MARK: - Transcription outcome (TAL-1609)

    /// The server heard no speech: the controller ends with the voice error, never asks the on-device engine to
    /// retry the clip, and leaves the draft dictation began with untouched.
    @MainActor
    func testServerNoSpeechEndsWithoutOnDeviceRetryOrDraftChange() async throws {
        let outcome = try await transcribe(responseBody: transcribeFixture("no_speech"))

        XCTAssertEqual(outcome.onDeviceRecognizerRequests, 0)
        XCTAssertNil(outcome.controller.dictatedDraft)
        XCTAssertEqual(outcome.controller.errorMessage, String(localized: "Transcription returned no text."))
        XCTAssertEqual(outcome.controller.state, .idle)
        XCTAssertFalse(FileManager.default.fileExists(atPath: outcome.recordingURL.path))
    }

    /// An older server sends an empty transcript without `no_speech`: the controller keeps falling back to the
    /// on-device engine.
    @MainActor
    func testEmptyTranscriptFromOlderServerStillFallsBackOnDevice() async throws {
        let outcome = try await transcribe(responseBody: #"{"ok": true, "transcript": ""}"#)

        XCTAssertEqual(outcome.onDeviceRecognizerRequests, 1)
        XCTAssertNil(outcome.controller.dictatedDraft)
        XCTAssertEqual(outcome.controller.state, .idle)
        XCTAssertFalse(FileManager.default.fileExists(atPath: outcome.recordingURL.path))
    }

    /// Heard speech lands in the draft once, after the text dictation began with.
    @MainActor
    func testHeardTranscriptAppliesOnceAfterTheStartingDraft() async throws {
        let outcome = try await transcribe(responseBody: transcribeFixture("heard"))

        XCTAssertEqual(outcome.controller.dictatedDraft?.text, "Draft so far Ship the release notes.")
        XCTAssertEqual(outcome.controller.dictatedDraft?.revision, 1)
        XCTAssertNil(outcome.controller.errorMessage)
        XCTAssertEqual(outcome.onDeviceRecognizerRequests, 0)
        XCTAssertEqual(outcome.controller.state, .idle)
    }

    private struct TranscriptionOutcome {
        let controller: ComposerVoiceInputController
        let recordingURL: URL
        let onDeviceRecognizerRequests: Int
    }

    /// Runs one server transcription of a synthetic recording against `responseBody`. The on-device engine is
    /// counted, never built, so a fallback shows up as a request without touching speech recognition.
    @MainActor
    private func transcribe(responseBody: String) async throws -> TranscriptionOutcome {
        let recordingURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("talaria-stt-outcome-\(UUID().uuidString).m4a")
        try Data("synthetic-clip".utf8).write(to: recordingURL)
        addTeardownBlock { try? FileManager.default.removeItem(at: recordingURL) }

        var onDeviceRecognizerRequests = 0
        let controller = ComposerVoiceInputController(speechRecognizerFactory: {
            onDeviceRecognizerRequests += 1
            return nil
        })
        // A locale the recognizer supports, so a fallback reaches the engine factory.
        controller.locale = try XCTUnwrap(SFSpeechRecognizer.supportedLocales().first)
        controller.apiClient = makeClient { request in
            apiTestJSONResponse(responseBody, for: request)
        }

        let task = try XCTUnwrap(
            controller.transcribeServerRecordingForTesting(currentDraft: "Draft so far", recordingURL: recordingURL)
        )
        await task.value

        return TranscriptionOutcome(
            controller: controller,
            recordingURL: recordingURL,
            onDeviceRecognizerRequests: onDeviceRecognizerRequests
        )
    }

    private func transcribeFixture(_ key: String) throws -> String {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("transcribe")) as? [String: Any])
        return String(decoding: try JSONSerialization.data(withJSONObject: try XCTUnwrap(fixture[key])), as: UTF8.self)
    }
}
