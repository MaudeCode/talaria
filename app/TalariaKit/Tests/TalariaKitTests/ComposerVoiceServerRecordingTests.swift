import AVFoundation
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

    /// The server empties a transcript it filtered as an invented phrase, without `no_speech`: the controller falls
    /// back to the on-device engine.
    @MainActor
    func testFilteredEmptyTranscriptFallsBackOnDevice() async throws {
        let outcome = try await transcribe(responseBody: transcribeFixture("filtered"))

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

    /// Server First's one result goes in at the caret, like the on-device engine's (TAL-2018).
    @MainActor
    func testHeardTranscriptGoesInAtTheCaret() async throws {
        let outcome = try await transcribe(responseBody: transcribeFixture("heard"), selection: NSRange(location: 5, length: 0))

        XCTAssertEqual(outcome.controller.dictatedText(over: "Draft so far"), "Draft Ship the release notes. so far")
    }

    /// An edit while the clip uploads stops dictation: the result never lands and the clip is gone (TAL-2018).
    @MainActor
    func testEditWhileTranscribingKeepsTheEditAndDropsTheResult() async throws {
        let recordingURL = try syntheticRecording()
        let heard = try transcribeFixture("heard")
        let controller = ComposerVoiceInputController(speechRecognizerFactory: { _ in nil }, speechLocale: { nil })
        controller.apiClient = makeClient { request in apiTestJSONResponse(heard, for: request) }
        let transcription = try XCTUnwrap(
            controller.transcribeServerRecordingForTesting(currentDraft: "Draft so far", recordingURL: recordingURL)
        )

        controller.draftDidChange(to: "Draft so far, edited")
        await transcription.value

        XCTAssertNil(controller.dictatedDraft)
        XCTAssertEqual(controller.state, .idle)
        XCTAssertFalse(FileManager.default.fileExists(atPath: recordingURL.path))
    }

    // MARK: - Live transcription (TAL-3137)

    /// A Talk turn streaming to the server shows the provider's words while the user speaks.
    @MainActor
    func testATalkTurnShowsTheStreamsPartialsWhileItRecords() async throws {
        let frames = try TranscribeStreamFrames()
        let socket = ScriptedTranscriptionSocket()
        let controller = ComposerVoiceInputController(speechRecognizerFactory: { _ in nil }, speechLocale: { nil })
        controller.beginTalkServerStreamingForTesting(recordingURL: try syntheticRecording(), socket: socket)
        defer { controller.cancelTalkCapture() }

        frames.partials.forEach(socket.reply)

        try await waitUntil { controller.talkTranscript == "Ship the release notes" }
    }

    /// The stream's final is the turn's text: the clip is never uploaded, and it is gone once the turn ends.
    @MainActor
    func testATalkTurnTakesTheStreamsFinalWithoutUploadingTheClip() async throws {
        let recordingURL = try syntheticRecording()
        let socket = ScriptedTranscriptionSocket(answerToEnd: try TranscribeStreamFrames().final)
        let uploads = LockedTestValue(0)
        let controller = ComposerVoiceInputController(speechRecognizerFactory: { _ in nil }, speechLocale: { nil })
        controller.apiClient = makeClient { request in
            uploads.value += 1
            return apiTestJSONResponse(#"{"error":"not expected"}"#, statusCode: 500, for: request)
        }
        controller.beginTalkServerStreamingForTesting(recordingURL: recordingURL, socket: socket)

        let text = await controller.finishTalkCapture()

        XCTAssertEqual(text, "Ship the release notes.")
        XCTAssertEqual(socket.sent.last, .text(#"{"eos":true}"#))
        XCTAssertEqual(uploads.value, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: recordingURL.path))
    }

    /// A stream that closes without its final leaves the turn to the clip, which uploads as before.
    @MainActor
    func testATalkTurnUploadsTheClipWhenTheStreamClosesWithoutAFinal() async throws {
        let heard = try transcribeFixture("heard")
        let socket = ScriptedTranscriptionSocket()
        let uploads = LockedTestValue<[String]>([])
        let controller = ComposerVoiceInputController(speechRecognizerFactory: { _ in nil }, speechLocale: { nil })
        controller.apiClient = makeClient { request in
            uploads.value.append("\(request.httpMethod ?? "") \(request.url?.path ?? "")")
            return apiTestJSONResponse(heard, for: request)
        }
        controller.beginTalkServerStreamingForTesting(recordingURL: try syntheticRecording(), socket: socket)
        socket.hangUp()

        let text = await controller.finishTalkCapture()

        XCTAssertEqual(text, "Ship the release notes.")
        XCTAssertEqual(uploads.value, ["POST /api/transcribe"])
    }

    /// Cancelling a Talk turn closes its stream, which cancels the server's session, and drops the clip.
    @MainActor
    func testCancellingATalkTurnClosesTheStreamAndDropsTheClip() throws {
        let recordingURL = try syntheticRecording()
        let socket = ScriptedTranscriptionSocket()
        let controller = ComposerVoiceInputController(speechRecognizerFactory: { _ in nil }, speechLocale: { nil })
        controller.beginTalkServerStreamingForTesting(recordingURL: recordingURL, socket: socket)

        controller.cancelTalkCapture()

        XCTAssertTrue(socket.closed)
        XCTAssertFalse(FileManager.default.fileExists(atPath: recordingURL.path))
        XCTAssertEqual(controller.state, .idle)
    }

    // MARK: - Leaving the foreground (TAL-970)

    /// Auto-Lock, Control Center or a call takes the app out of the active state mid-recording: the clip stays, nothing
    /// uploads while the app is away, and the clip lands in the draft once the app is active again.
    @MainActor
    func testInactiveSceneKeepsTheServerRecordingAndTranscribesItOnResume() async throws {
        let recordingURL = try syntheticRecording()
        let heard = try transcribeFixture("heard")
        let controller = ComposerVoiceInputController(speechRecognizerFactory: { _ in nil }, speechLocale: { nil })
        controller.apiClient = makeClient { request in apiTestJSONResponse(heard, for: request) }
        controller.beginServerListeningForTesting(currentDraft: "Draft so far", recordingURL: recordingURL)

        controller.suspendForInactiveScene()

        XCTAssertTrue(FileManager.default.fileExists(atPath: recordingURL.path), "Leaving the foreground discarded the clip")
        XCTAssertEqual(controller.state, .transcribing)
        XCTAssertNil(controller.transcriptionTaskForTesting, "The clip uploaded while the app was away")

        controller.resumeAfterInactiveScene()
        let transcription = try XCTUnwrap(controller.transcriptionTaskForTesting, "Resuming did not transcribe the clip")
        await transcription.value

        XCTAssertEqual(controller.dictatedDraft?.text, "Draft so far Ship the release notes.")
        XCTAssertEqual(controller.state, .idle)
        XCTAssertFalse(FileManager.default.fileExists(atPath: recordingURL.path))
    }

    /// Talk mode's capture is exempt (TAL-1474): leaving the foreground keeps it listening, and with the app inactive it
    /// may still start the next turn, where dictation may not.
    @MainActor
    func testTalkCaptureKeepsListeningAndMayStartWithTheAppInactive() {
        let installed = PlatformHooks.isApplicationActive
        PlatformHooks.isApplicationActive = { false }
        addTeardownBlock { MainActor.assumeIsolated { PlatformHooks.isApplicationActive = installed } }
        let dictation = ComposerVoiceInputController(speechRecognizerFactory: { _ in nil }, speechLocale: { nil })
        XCTAssertFalse(dictation.mayStartCaptureForTesting)

        let talk = ComposerVoiceInputController(speechRecognizerFactory: { _ in nil }, speechLocale: { nil })
        talk.beginTalkListeningForTesting()
        talk.suspendForInactiveScene()
        XCTAssertEqual(talk.state, .listening)
        XCTAssertTrue(talk.mayStartCaptureForTesting)
        talk.cancelTalkCapture()
    }

    /// The screen stays awake only while dictation captures audio, and each way capture ends gives it back.
    @MainActor
    func testScreenHoldLastsOnlyWhileCapturing() throws {
        let holds = recordScreenHolds()
        let controller = ComposerVoiceInputController(speechRecognizerFactory: { _ in nil }, speechLocale: { nil })
        let onDevice = { controller.beginListeningForTesting(currentDraft: "") }
        let server = { controller.beginServerListeningForTesting(currentDraft: "", recordingURL: try self.syntheticRecording()) }
        let exits: [(String, () throws -> Void, () -> Void)] = [
            ("stop", onDevice, controller.stopKeepingTranscript),
            ("cancel", onDevice, controller.stopBeforeSubmittingDraft),
            ("inactive scene", onDevice, controller.suspendForInactiveScene),
            ("server stop", server, controller.stopKeepingTranscript),
            ("server inactive scene", server, controller.suspendForInactiveScene)
        ]
        for (exit, begin, end) in exits {
            holds.value = []
            try begin()
            XCTAssertEqual(holds.value, [true], "Capture did not hold the screen before \(exit)")
            end()
            XCTAssertEqual(holds.value, [true, false], "\(exit) did not give the screen back")
            controller.stopBeforeSubmittingDraft()
        }
    }

    /// A controller released mid-dictation gives the screen back.
    @MainActor
    func testScreenHoldEndsWhenTheDictatingControllerGoesAway() async throws {
        let holds = recordScreenHolds()
        var controller: ComposerVoiceInputController? = ComposerVoiceInputController(
            speechRecognizerFactory: { _ in nil },
            speechLocale: { nil }
        )
        controller?.beginListeningForTesting(currentDraft: "")
        XCTAssertEqual(holds.value, [true])

        controller = nil

        try await waitUntil { holds.value == [true, false] }
    }

    @MainActor
    private func recordScreenHolds() -> ScreenHolds {
        let holds = ScreenHolds()
        let installed = PlatformHooks.holdScreenForDictation
        PlatformHooks.holdScreenForDictation = { holds.value.append($0) }
        addTeardownBlock { MainActor.assumeIsolated { PlatformHooks.holdScreenForDictation = installed } }
        return holds
    }

    @MainActor
    private final class ScreenHolds {
        var value: [Bool] = []
    }

    private func syntheticRecording() throws -> URL {
        let recordingURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("talaria-stt-outcome-\(UUID().uuidString).m4a")
        try Data("synthetic-clip".utf8).write(to: recordingURL)
        addTeardownBlock { try? FileManager.default.removeItem(at: recordingURL) }
        return recordingURL
    }

    private struct TranscriptionOutcome {
        let controller: ComposerVoiceInputController
        let recordingURL: URL
        let onDeviceRecognizerRequests: Int
    }

    /// Runs one server transcription of a synthetic recording against `responseBody`. The on-device engine is
    /// counted, never built, so a fallback shows up as a request without touching speech recognition.
    @MainActor
    private func transcribe(responseBody: String, selection: NSRange? = nil) async throws -> TranscriptionOutcome {
        let recordingURL = try syntheticRecording()

        var onDeviceRecognizerRequests = 0
        // A resolved speech locale, so a fallback reaches the engine factory.
        let controller = ComposerVoiceInputController(
            speechRecognizerFactory: { _ in
                onDeviceRecognizerRequests += 1
                return nil
            },
            speechLocale: { Locale(identifier: "en-US") }
        )
        controller.apiClient = makeClient { request in
            apiTestJSONResponse(responseBody, for: request)
        }

        let task = try XCTUnwrap(
            controller.transcribeServerRecordingForTesting(
                currentDraft: "Draft so far",
                selection: selection,
                recordingURL: recordingURL
            )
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
