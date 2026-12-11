import Foundation
import XCTest
@testable import TalariaKit

/// A Talk mode controller with no audio behind it, and a capture the test speaks into (TAL-1474).
@MainActor
enum TalkModeHostedDoubles {
    /// Its size choice lives in throwaway defaults.
    static func controller(
        makeStreamPlayer: @escaping @MainActor (TalkAudioFormat) -> any TalkStreamingAudioPlaying = { _ in SilentStreamPlayer() },
        makeDataPlayer: @escaping @MainActor (Data) throws -> any ListenAudioPlaying = { _ in SilentStreamPlayer() }
    ) -> TalkModeController {
        TalkModeController(
            audioSession: SilentAudioSession(),
            thinkingTone: SilentTone(),
            holdScreen: { _ in },
            makeStreamPlayer: makeStreamPlayer,
            makeDataPlayer: makeDataPlayer,
            defaults: .ephemeral("talk-mode")
        )
    }
}

@MainActor
final class ScriptedTalkCapture: TalkRecognizing {
    var talkTranscript = ""
    var talkInputLevel = 0.0
    let talkCaptureHasStopped = false
    let talkCaptureFailure: String? = nil
    private(set) var startCount = 0

    func startTalkCapture(replaying: Duration?) async throws { startCount += 1 }
    func startTalkMonitor() throws { throw TalkCaptureError.unavailable("") }
    func finishTalkCapture() async -> String { talkTranscript }
    func cancelTalkCapture() {}
}

/// A reply that plays until the test finishes it.
@MainActor
final class ScriptedReplyPlayer: TalkStreamingAudioPlaying {
    var onFinish: (@MainActor () -> Void)?
    var currentTime: TimeInterval = 0
    let duration: TimeInterval = 1
    var rate: Float = 1
    let level: Float = 0
    private(set) var stopCount = 0
    func prepareToPlay() {}
    func play() -> Bool { true }
    func pause() {}
    func stop() { stopCount += 1 }
    func append(_ data: Data) {}
    func finishInput() {}
    func finish() { onFinish?() }
}

@MainActor
private final class SilentAudioSession: TalkAudioSessionControlling {
    var onEvent: (@MainActor (TalkAudioEvent) -> Void)?
    func activate() throws {}
    func restore() {}
}

@MainActor
private final class SilentTone: TalkThinkingTonePlaying {
    func start() {}
    func stop() {}
}

@MainActor
private final class SilentStreamPlayer: TalkStreamingAudioPlaying {
    var onFinish: (@MainActor () -> Void)?
    var currentTime: TimeInterval = 0
    var duration: TimeInterval = 0
    var rate: Float = 1
    var level: Float = 0
    func append(_ data: Data) {}
    func finishInput() {}
    func prepareToPlay() {}
    func play() -> Bool { true }
    func pause() {}
    func stop() {}
}
