import Foundation
import Observation
@testable import TalariaKit

/// Controlled stand-ins for every owner Talk mode drives (TAL-1474).
@MainActor
@Observable
final class FakeTalkConversation: TalkConversation {
    var sendResult = TalkSendResult.started
    var talkSessionID: String? = "session-1"
    var talkTurnID: String? = "turn-1"
    var talkReplyText: String?
    var talkTurnIsRunning = false
    var talkTurnFailure: String?
    var talkNeedsAttention = false
    var talkEventsURL: URL?
    /// What the transcript shows once `refreshTalkReply()` has read it afresh; nil keeps the reply as it is.
    @ObservationIgnored var refreshedReplyText: String?
    @ObservationIgnored private(set) var refreshCount = 0
    @ObservationIgnored let speech = FakeTalkSpeech()
    @ObservationIgnored private(set) var sentTurns: [String] = []
    @ObservationIgnored private(set) var played: [any ListenAudioPlaying] = []
    @ObservationIgnored private(set) var stopCount = 0
    @ObservationIgnored private(set) var stopTurnCount = 0
    /// Every state Talk mode showed on the Live Activity; nil removed it.
    @ObservationIgnored private(set) var activityStates: [TalkModeState?] = []
    /// Whether each of those showed the microphone muted.
    @ObservationIgnored private(set) var activityMuted: [Bool] = []
    @ObservationIgnored private var finish: (@MainActor () -> Void)?
    /// Every reply's finish callback, kept after a stop so a test can fire a stale one.
    @ObservationIgnored private(set) var finishes: [@MainActor () -> Void] = []

    var talkSpeech: any TalkSpeechProviding { speech }

    /// The chat's syncs with server-started runs and its wakeup adoptions, in order.
    @ObservationIgnored private(set) var runEvents: [String] = []

    func adoptSpokenWakeup(streamID: String, turnID: String) {
        runEvents.append("adopt \(turnID)")
        talkTurnID = turnID
    }

    func syncTalkRun(_ change: SessionsChange) async {
        guard case .changed(let reason, _, _) = change else { return runEvents.append("sync resync") }
        runEvents.append("sync \(reason ?? "")")
    }

    @ObservationIgnored private(set) var prepareCount = 0
    func prepareSpokenTurn() { prepareCount += 1 }

    func refreshTalkReply() async {
        refreshCount += 1
        if let refreshedReplyText { talkReplyText = refreshedReplyText }
    }

    func sendSpokenTurn(_ text: String) async -> TalkSendResult {
        sentTurns.append(text)
        if sendResult == .started { talkTurnIsRunning = true }
        return sendResult
    }

    func playTalkAudio(_ player: any ListenAudioPlaying, onFinish: @escaping @MainActor () -> Void) -> Bool {
        played.append(player)
        finish = onFinish
        finishes.append(onFinish)
        return player.play()
    }

    func stopTalkAudio() {
        stopCount += 1
        finish = nil
    }

    func stopTalkTurn() { stopTurnCount += 1 }

    func showTalkActivity(_ state: TalkModeState?, muted: Bool) {
        activityStates.append(state)
        activityMuted.append(muted)
    }

    /// The playing reply ends on its own.
    func finishPlayback() {
        let finish = finish
        self.finish = nil
        finish?()
    }
}

@MainActor
final class FakeTalkRecognizer: TalkRecognizing {
    var talkTranscript = ""
    var talkEndOfSpeechMilliseconds: Int?
    var talkInputLevel = 0.0
    var talkCaptureHasStopped = false
    var talkCaptureFailure: String?
    var startError: TalkCaptureError?
    /// What `finishTalkCapture()` returns; nil returns the transcript.
    var finishedText: String?
    private(set) var startCount = 0
    private(set) var finishCount = 0
    private(set) var cancelCount = 0
    /// What each capture was asked to replay from the barge-in microphone.
    private(set) var replays: [Duration?] = []
    private(set) var monitorStarts = 0

    func startTalkMonitor() throws { monitorStarts += 1 }

    func startTalkCapture(replaying: Duration?) async throws {
        startCount += 1
        replays.append(replaying)
        talkTranscript = ""
        talkEndOfSpeechMilliseconds = nil
        talkInputLevel = 0
        talkCaptureHasStopped = false
        talkCaptureFailure = nil
        if let startError { throw startError }
    }

    func finishTalkCapture() async -> String {
        finishCount += 1
        return finishedText ?? talkTranscript
    }

    func cancelTalkCapture() { cancelCount += 1 }
}

@MainActor
final class FakeTalkSpeech: TalkSpeechProviding {
    var timingValue = TalkTiming(endOfSpeechMilliseconds: 1_000, thinkingSound: true)
    var stream = TalkSpeechStream.unsupported
    var serverAudio: Data?
    var deviceAudio: Data? = Data("device".utf8)
    private(set) var warmCount = 0
    private(set) var openedTurnIDs: [String] = []
    var openedStreamCount: Int { openedTurnIDs.count }
    private(set) var readAloudTexts: [String] = []
    /// Whether each read-aloud request allowed `POST /api/tts`.
    private(set) var readAloudServerVoice: [Bool] = []
    /// The condition `POST /api/tts` refuses with, when the server voice is allowed.
    var serverFailure: TalkVoiceFailure?
    private(set) var deviceTexts: [String] = []
    private var parts: AsyncThrowingStream<Data, Error>.Continuation?
    private(set) var streamClosed = false

    /// Makes the next opened stream one the test feeds with `yield(_:)` and `finishStream()`.
    func useLiveStream(format: TalkAudioFormat = .mp3) {
        let (parts, continuation) = AsyncThrowingStream<Data, Error>.makeStream()
        continuation.onTermination = { [weak self] _ in Task { @MainActor in self?.streamClosed = true } }
        self.parts = continuation
        stream = .audio(parts, format)
    }

    func yield(_ part: String) { parts?.yield(Data(part.utf8)) }
    func finishStream() { parts?.finish() }
    func failStream() { parts?.finish(throwing: URLError(.networkConnectionLost)) }

    func openSpeechStream(sessionID: String, turnID: String) async throws -> TalkSpeechStream {
        openedTurnIDs.append(turnID)
        return stream
    }

    func readAloud(_ text: String, serverVoice: Bool) async -> (script: String, audio: Data?, failure: TalkVoiceFailure?) {
        readAloudTexts.append(text)
        readAloudServerVoice.append(serverVoice)
        guard serverVoice else { return ("script: \(text)", nil, nil) }
        return ("script: \(text)", serverFailure == nil ? serverAudio : nil, serverFailure)
    }

    func renderOnDevice(_ text: String) async throws -> Data {
        deviceTexts.append(text)
        guard let deviceAudio else { throw CancellationError() }
        return deviceAudio
    }

    func warmTranscription() async { warmCount += 1 }
    func timing() async -> TalkTiming { timingValue }
}

@MainActor
final class FakeTalkAudioSession: TalkAudioSessionControlling {
    var onEvent: (@MainActor (TalkAudioEvent) -> Void)?
    var activateError: Error?
    private(set) var activateCount = 0
    private(set) var restoreCount = 0

    func activate() throws {
        if let activateError { throw activateError }
        activateCount += 1
    }

    func restore() { restoreCount += 1 }
    func send(_ event: TalkAudioEvent) { onEvent?(event) }
}

@MainActor
final class FakeThinkingTone: TalkThinkingTonePlaying {
    private(set) var isPlaying = false
    private(set) var startCount = 0
    func start() { isPlaying = true; startCount += 1 }
    func stop() { isPlaying = false }
}

@MainActor
final class FakeTalkStreamPlayer: TalkStreamingAudioPlaying {
    var onFinish: (@MainActor () -> Void)?
    /// The format the controller made it for (TAL-3141).
    var format = TalkAudioFormat.mp3
    var didFail = false
    var currentTime: TimeInterval = 0
    var duration: TimeInterval = 0
    var rate: Float = 1
    var level: Float = 0
    var hasBufferedAudio = true
    private(set) var parts: [String] = []
    private(set) var inputFinished = false
    private(set) var stopCount = 0

    func append(_ data: Data) { hasBufferedAudio = true; parts.append(String(decoding: data, as: UTF8.self)) }
    func finishInput() { inputFinished = true }
    func prepareToPlay() {}
    func play() -> Bool { true }
    func pause() {}
    func stop() { stopCount += 1 }
}
