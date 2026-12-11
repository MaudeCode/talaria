import AVFoundation
import XCTest
@testable import TalariaKit

final class ComposerVoiceNoteRecorderTests: XCTestCase {
    // MARK: - Filename

    func testGenerateFilenameIsM4AVoiceNote() {
        let uuid = UUID(uuidString: "ABCDEF01-2345-6789-ABCD-EF0123456789")!

        XCTAssertEqual(VoiceNoteFilename.generate(uuid: uuid), "voice-note-abcdef01.m4a")
    }

    // MARK: - Gesture

    func testCancelArmsOnlyWhenSlidUpPastThreshold() {
        let threshold = ComposerVoiceNoteGesture.cancelTranslationThreshold

        XCTAssertFalse(ComposerVoiceNoteGesture.isCancelArmed(dragTranslationHeight: 0))
        XCTAssertFalse(ComposerVoiceNoteGesture.isCancelArmed(dragTranslationHeight: -10))
        // Sliding down (positive height) never cancels.
        XCTAssertFalse(ComposerVoiceNoteGesture.isCancelArmed(dragTranslationHeight: 200))
        XCTAssertTrue(ComposerVoiceNoteGesture.isCancelArmed(dragTranslationHeight: -threshold))
        XCTAssertTrue(ComposerVoiceNoteGesture.isCancelArmed(dragTranslationHeight: -200))
    }

    func testSlowTapIsATapWhenAVoiceNoteCannotBeRecorded() {
        var press = ComposerVoiceNoteGesture.Press()

        XCTAssertFalse(press.begin(canRecordVoiceNote: false))
        // Held past `holdActivationDelay`: the hold must not start recording.
        XCTAssertFalse(press.holdElapsed())
        XCTAssertEqual(press.end(isDictationDisabled: false), .tap)
    }

    func testHoldRecordsWhenAVoiceNoteCanBeRecorded() {
        var press = ComposerVoiceNoteGesture.Press()

        XCTAssertTrue(press.begin(canRecordVoiceNote: true))
        XCTAssertFalse(press.begin(canRecordVoiceNote: true))
        XCTAssertTrue(press.holdElapsed())
        // Voice notes become unavailable mid-recording; release still ends it.
        XCTAssertFalse(press.begin(canRecordVoiceNote: false))
        XCTAssertEqual(press.end(isDictationDisabled: true), .recordingEnd)
    }

    // MARK: - Policy

    func testMaximumDurationStaysWellUnderUploadCap() {
        XCTAssertEqual(ComposerVoiceNoteRecorder.maximumDuration, 300)
        XCTAssertLessThan(ComposerVoiceNoteRecorder.minimumDuration, 1)

        // AAC mono at ~32 kbps over 5 minutes is roughly 1.2 MB — far below the
        // 20 MB attachment ceiling, so the duration cap (not size) bounds the UX.
        let approxBytesAt32kbps = 32_000 / 8 * Int(ComposerVoiceNoteRecorder.maximumDuration)
        XCTAssertLessThan(approxBytesAt32kbps, PendingAttachment.maximumUploadBytes)
    }

    func testRecordingSettingsAreMonoAAC() {
        let settings = ComposerVoiceNoteRecorder.recordingSettings
        XCTAssertEqual(settings[AVFormatIDKey] as? Int, Int(kAudioFormatMPEG4AAC))
        XCTAssertEqual(settings[AVNumberOfChannelsKey] as? Int, 1)
    }
}
