import AVFoundation
import XCTest
@testable import TalariaKit

final class ComposerVoiceDraftComposerTests: XCTestCase {

    func testDictationJoinsWithOneSpaceExceptAtLineBreaksAndClosingPunctuation() {
        let cases: [(draft: String, location: Int?, transcript: String, expected: String?)] = [
            ("", nil, " Open the workspace\n", "Open the workspace"),
            ("Please  ", nil, "summarize", "Please summarize"),
            ("First line\n", nil, "second", "First line\nsecond"),
            ("Ship it.", 7, "today", "Ship it today."),
            ("Keep this", nil, "   \n", nil)
        ]
        for testCase in cases {
            var session = ComposerVoiceDraftUpdateSession()
            session.begin(
                baseDraft: testCase.draft,
                selection: testCase.location.map { NSRange(location: $0, length: 0) }
            )

            XCTAssertEqual(session.composedDraft(for: testCase.transcript), testCase.expected, "\(testCase)")
        }
    }

    func testDraftUpdateSessionComposesWhileAcceptingUpdates() {
        var session = ComposerVoiceDraftUpdateSession()

        session.begin(baseDraft: "Please")

        XCTAssertEqual(session.composedDraft(for: "summarize this file"), "Please summarize this file")
    }

    func testDraftUpdateSessionIgnoresLateTranscriptAfterStop() {
        var session = ComposerVoiceDraftUpdateSession()

        session.begin(baseDraft: "Send this")
        session.stopAcceptingUpdates()

        XCTAssertNil(session.composedDraft(for: "late final transcript"))
    }

    func testDraftUpdateSessionUsesNewBaseDraftAfterRestart() {
        var session = ComposerVoiceDraftUpdateSession()

        session.begin(baseDraft: "Old")
        session.stopAcceptingUpdates()
        session.begin(baseDraft: "New")

        XCTAssertEqual(session.composedDraft(for: "transcript"), "New transcript")
    }

    func testDictationGoesInAtTheCaretWithOneSpaceAtEachJoin() {
        var session = ComposerVoiceDraftUpdateSession()

        session.begin(baseDraft: "ab", selection: NSRange(location: 1, length: 0))

        XCTAssertEqual(session.composedDraft(for: "X"), "a X b")
    }

    func testDictationReplacesTheSelectedRange() {
        var session = ComposerVoiceDraftUpdateSession()

        session.begin(baseDraft: "Send the old words now", selection: NSRange(location: 9, length: 9))

        XCTAssertEqual(session.composedDraft(for: "new text"), "Send the new text now")
    }

    /// A partial can arrive after the composer wrote the previous one and before the draft change reports it: that
    /// report is still dictation's own write, so dictation keeps going and the newer partial still applies.
    func testAnEarlierPartialReportedAfterANewerOneIsStillDictationsOwn() throws {
        var session = ComposerVoiceDraftUpdateSession()
        session.begin(baseDraft: "Hi")
        let applied = try XCTUnwrap(session.composedDraft(for: "there"))
        _ = session.composedDraft(for: "there now")

        XCTAssertTrue(session.draftChanged(to: applied))
        XCTAssertTrue(session.appliesResult(over: applied))
        XCTAssertEqual(session.composedDraft(for: "there now again"), "Hi there now again")
    }

    /// Text typed while dictation runs stays, a later result is not written over it, and dictation stops.
    @MainActor
    func testTypingDuringDictationKeepsTheTypedTextAndStopsDictation() {
        let controller = ComposerVoiceInputController(speechRecognizerFactory: { _ in nil }, speechLocale: { nil })
        controller.beginListeningForTesting(currentDraft: "Hi")
        controller.applyRecognizedTranscript("there")
        let dictated = controller.dictatedText(over: "Hi")
        XCTAssertEqual(dictated, "Hi there")
        controller.draftDidChange(to: "Hi there")
        XCTAssertEqual(controller.state, .listening)

        controller.draftDidChange(to: "Hi there!")
        controller.applyRecognizedTranscript("there now")

        XCTAssertEqual(controller.state, .idle)
        XCTAssertNil(controller.dictatedText(over: "Hi there!"))
    }

    func testVoiceInputPreflightAcceptsValidInputFormatValues() {
        XCTAssertNoThrow(
            try ComposerVoiceInputPreflight.validate(sampleRate: 44_100, channelCount: 1)
        )
    }

    func testVoiceInputPreflightRejectsOutOfRangeFormats() {
        let rates = ComposerVoiceInputPreflight.validSampleRateRange
        let channels = ComposerVoiceInputPreflight.validChannelCountRange
        let invalid: [(sampleRate: Double, channelCount: AVAudioChannelCount)] = [
            (0, 1),
            (.infinity, 1),
            (rates.lowerBound - 1, 1),
            (rates.upperBound + 1, 1),
            (44_100, 0),
            (44_100, channels.upperBound + 1)
        ]
        for format in invalid {
            XCTAssertThrowsError(
                try ComposerVoiceInputPreflight.validate(sampleRate: format.sampleRate, channelCount: format.channelCount),
                "\(format)"
            ) { error in
                XCTAssertEqual(error as? ComposerVoiceInputError, .invalidInputFormat)
            }
        }
    }

    func testVoiceInputStartPolicyRejectsMissingAudioInput() {
        XCTAssertThrowsError(
            try ComposerVoiceInputStartPolicy.validateAudioSessionInput(
                isInputAvailable: false,
                sampleRate: 44_100,
                inputNumberOfChannels: 1
            )
        ) { error in
            XCTAssertEqual(error as? ComposerVoiceInputError, .noAudioInput)
        }
    }

    func testVoiceInputStartPolicyRejectsInvalidSessionFormat() {
        XCTAssertThrowsError(
            try ComposerVoiceInputStartPolicy.validateAudioSessionInput(
                isInputAvailable: true,
                sampleRate: 0,
                inputNumberOfChannels: 1
            )
        ) { error in
            XCTAssertEqual(error as? ComposerVoiceInputError, .invalidInputFormat)
        }
    }

    func testVoiceInputStartPolicyRejectsRunningEngineBeforeTapInstall() {
        XCTAssertThrowsError(
            try ComposerVoiceInputStartPolicy.validateAudioEngine(isRunning: true)
        ) { error in
            XCTAssertEqual(error as? ComposerVoiceInputError, .audioEngineAlreadyRunning)
        }
    }

    @MainActor
    func testVoiceInputControllerDoesNotCreateSpeechOrAudioObjectsBeforeRecording() {
        let counter = VoiceInputFactoryCounter()
        let controller = ComposerVoiceInputController(
            speechRecognizerFactory: { _ in
                counter.speechRecognizerCalls += 1
                return nil
            },
            audioEngineFactory: {
                counter.audioEngineCalls += 1
                return AVAudioEngine()
            }
        )

        XCTAssertEqual(counter.speechRecognizerCalls, 0)
        XCTAssertEqual(counter.audioEngineCalls, 0)

        controller.stopKeepingTranscript()

        XCTAssertEqual(counter.speechRecognizerCalls, 0)
        XCTAssertEqual(counter.audioEngineCalls, 0)
    }

    func testStreamingSendBehaviorAlternateQueuesASendNowAndSteersAQueue() {
        XCTAssertEqual(StreamingSendBehavior.steer.alternate, .queue)
        XCTAssertEqual(StreamingSendBehavior.interrupt.alternate, .queue)
        XCTAssertEqual(StreamingSendBehavior.queue.alternate, .steer)
    }

    func testComposerSendKeyDefaultsToReturn() {
        XCTAssertEqual(ComposerSendKey.defaultValue, .return)
        XCTAssertEqual(ComposerSendKey.storedValue("unknown"), .return)
        XCTAssertEqual(ComposerSendKey.storedValue("return"), .return)
        XCTAssertEqual(ComposerSendKey.storedValue("commandReturn"), .commandReturn)
    }

    func testSTTProviderPreferenceDefaultsToServerFirst() {
        XCTAssertEqual(ComposerSTTProviderPreference.defaultValue, .serverFirst)
        XCTAssertEqual(
            ComposerSTTProviderPreference.storedValue("unknown"),
            .serverFirst
        )
    }

    func testServerFirstPolicyPrefersServerThenOnDevice() {
        XCTAssertEqual(
            ComposerSTTProviderPolicy.orderedProviders(
                preference: .serverFirst,
                serverConfigured: true,
                onDeviceSupported: true
            ),
            [.server, .onDevice]
        )
    }

    func testServerFirstPolicyFallsBackToOnDeviceWhenServerIsNotConfigured() {
        XCTAssertEqual(
            ComposerSTTProviderPolicy.orderedProviders(
                preference: .serverFirst,
                serverConfigured: false,
                onDeviceSupported: true
            ),
            [.onDevice]
        )
    }

    func testOnDeviceFirstPolicyFallsBackToServerWhenOnDeviceIsUnsupported() {
        XCTAssertEqual(
            ComposerSTTProviderPolicy.orderedProviders(
                preference: .onDeviceFirst,
                serverConfigured: true,
                onDeviceSupported: false
            ),
            [.server]
        )
    }

    func testOnDeviceOnlyPolicyNeverRoutesToServer() {
        XCTAssertEqual(
            ComposerSTTProviderPolicy.orderedProviders(
                preference: .onDeviceOnly,
                serverConfigured: true,
                onDeviceSupported: true
            ),
            [.onDevice]
        )
        XCTAssertEqual(
            ComposerSTTProviderPolicy.orderedProviders(
                preference: .onDeviceOnly,
                serverConfigured: true,
                onDeviceSupported: false
            ),
            []
        )
    }

    func testProviderPolicyReturnsNextFallbackOnly() {
        XCTAssertEqual(
            ComposerSTTProviderPolicy.fallbackProvider(
                after: .server,
                preference: .serverFirst,
                serverConfigured: true,
                onDeviceSupported: true
            ),
            .onDevice
        )
        XCTAssertNil(
            ComposerSTTProviderPolicy.fallbackProvider(
                after: .server,
                preference: .onDeviceOnly,
                serverConfigured: true,
                onDeviceSupported: true
            )
        )
    }
}

private final class VoiceInputFactoryCounter {
    var speechRecognizerCalls = 0
    var audioEngineCalls = 0
}
