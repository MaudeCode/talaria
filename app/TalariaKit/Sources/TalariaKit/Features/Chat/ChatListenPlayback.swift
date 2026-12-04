import AVFoundation
import Foundation
@preconcurrency import MediaPlayer
import Synchronization

public enum ListenPlaybackPhase: Equatable, Sendable {
    case idle
    case loading
    case playing
    case paused
}

public enum ListenPlaybackSpeed: Double, CaseIterable, Identifiable, Sendable {
    case half = 0.5
    case normal = 1
    case oneAndHalf = 1.5
    case double = 2

    static let storageKey = "Chat.listenPlaybackSpeed"
    static let defaultValue: ListenPlaybackSpeed = .normal

    public var id: Double { rawValue }

    public var title: String {
        switch self {
        case .half: return "0.5x"
        case .normal: return "1x"
        case .oneAndHalf: return "1.5x"
        case .double: return "2x"
        }
    }

    static func stored(in userDefaults: UserDefaults) -> ListenPlaybackSpeed {
        let storedValue = userDefaults.double(forKey: storageKey)
        return allCases.first { abs($0.rawValue - storedValue) < 0.001 } ?? defaultValue
    }
}

public struct ListenNowPlayingSnapshot: Equatable, Sendable {
    let title: String
    let duration: TimeInterval
    let elapsedTime: TimeInterval
    let speed: ListenPlaybackSpeed
    let isPlaying: Bool
}

@MainActor
public protocol ListenRemoteControlControlling {
    func configure(
        play: @escaping @MainActor () -> Void,
        pause: @escaping @MainActor () -> Void,
        togglePlayPause: @escaping @MainActor () -> Void,
        changePlaybackPosition: @escaping @MainActor (TimeInterval) -> Void
    )
    func update(_ snapshot: ListenNowPlayingSnapshot)
    func clear()
}

@MainActor
final class ListenRemoteControlController: ListenRemoteControlControlling {
    /// A `Mutex` because `deinit` is nonisolated and still has to remove the targets.
    private let commandTargets = Mutex<[(MPRemoteCommand, Any)]>([])

    deinit {
        clearCommandTargets()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
    }

    func configure(
        play: @escaping @MainActor () -> Void,
        pause: @escaping @MainActor () -> Void,
        togglePlayPause: @escaping @MainActor () -> Void,
        changePlaybackPosition: @escaping @MainActor (TimeInterval) -> Void
    ) {
        clearCommandTargets()

        let commandCenter = MPRemoteCommandCenter.shared()
        addTarget(to: commandCenter.playCommand) { _ in
            Task { @MainActor in play() }
            return .success
        }
        addTarget(to: commandCenter.pauseCommand) { _ in
            Task { @MainActor in pause() }
            return .success
        }
        addTarget(to: commandCenter.togglePlayPauseCommand) { _ in
            Task { @MainActor in togglePlayPause() }
            return .success
        }
        addTarget(to: commandCenter.changePlaybackPositionCommand) { event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            let position = event.positionTime
            Task { @MainActor in changePlaybackPosition(position) }
            return .success
        }
    }

    private func addTarget(
        to command: MPRemoteCommand,
        handler: @escaping @Sendable (MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus
    ) {
        command.isEnabled = true
        let target = command.addTarget(handler: handler)
        commandTargets.withLock { $0.append((command, target)) }
    }

    func update(_ snapshot: ListenNowPlayingSnapshot) {
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
            MPMediaItemPropertyTitle: snapshot.title,
            MPMediaItemPropertyArtist: "Talaria",
            MPMediaItemPropertyPlaybackDuration: max(0, snapshot.duration),
            MPNowPlayingInfoPropertyElapsedPlaybackTime: max(0, snapshot.elapsedTime),
            MPNowPlayingInfoPropertyPlaybackRate: snapshot.isPlaying ? snapshot.speed.rawValue : 0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: snapshot.speed.rawValue
        ]
        MPNowPlayingInfoCenter.default().playbackState = snapshot.isPlaying ? .playing : .paused
    }

    func clear() {
        clearCommandTargets()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        MPNowPlayingInfoCenter.default().playbackState = .stopped
    }

    private nonisolated func clearCommandTargets() {
        commandTargets.withLock { targets in
            targets.forEach { command, target in
                command.removeTarget(target)
                command.isEnabled = false
            }
            targets.removeAll()
        }
    }
}

/// Routing policy for the "Listen" action (#15): prefer the server's configured
/// TTS engine (`POST /api/tts`) and fall back to the on-device voice when
/// the server can't serve the request.
enum ServerTTSPolicy {
    /// Server-enforced request cap (`400 text too long` above it); longer text
    /// routes straight to the on-device voice (chunking is a non-goal).
    static let maximumTextLength = 5000
    /// Sent with every request; the server's configured engine uses its own
    /// configured voice. A voice picker remains outside this module's current scope.
    static let defaultVoice = "en-US-AriaNeural"

    static func shouldUseServerTTS(for text: String) -> Bool {
        text.count <= maximumTextLength
    }
}

/// Playback seam for Listen audio, the server's or the on-device voice's. Tests use a
/// local adapter instead of constructing an `AVAudioPlayer` with real audio bytes.
@MainActor
public protocol ListenAudioPlaying: AnyObject {
    /// Fired when playback finishes naturally or fails. `stop()` must not fire it.
    var onFinish: (@MainActor () -> Void)? { get set }
    /// Whether playback ended on an error rather than at the end of the audio.
    var didFail: Bool { get }
    var currentTime: TimeInterval { get set }
    var duration: TimeInterval { get }
    var rate: Float { get set }

    /// The output level, 0 to 1, which Talk mode's ring follows while it speaks (TAL-1474).
    var level: Float { get }

    func prepareToPlay()
    @discardableResult func play() -> Bool
    func pause()
    func stop()
}

public extension ListenAudioPlaying {
    var level: Float { 0 }
    var didFail: Bool { false }
}

/// Maps a meter's average power in decibels to 0...1: silence below -50 dB, full scale at 0 dB.
enum AudioLevel {
    static func normalized(decibels: Float) -> Float {
        guard decibels.isFinite else { return 0 }
        return min(1, max(0, (decibels + 50) / 50))
    }

    /// The linear amplitude behind a `normalized(decibels:)` level, for comparisons in "times louder" (TAL-2857).
    static func amplitude(normalized level: Double) -> Double {
        pow(10, (min(1, max(0, level)) * 50 - 50) / 20)
    }

    /// The level of a buffer's first channel, from its RMS, for audio taps.
    static func normalized(buffer: AVAudioPCMBuffer) -> Float {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var sum: Float = 0
        for index in 0..<Int(buffer.frameLength) { sum += samples[index] * samples[index] }
        let rms = (sum / Float(buffer.frameLength)).squareRoot()
        return normalized(decibels: 20 * log10(max(rms, 1e-7)))
    }
}

/// Production adapter around `AVAudioPlayer`. `init` throws when the bytes aren't
/// decodable audio, which the caller treats as "fall back to the on-device voice".
@MainActor
final class ListenAudioPlayer: NSObject, ListenAudioPlaying {
    private let player: AVAudioPlayer
    var onFinish: (@MainActor () -> Void)?
    private(set) var didFail = false
    var currentTime: TimeInterval {
        get { player.currentTime }
        set { player.currentTime = newValue }
    }
    var duration: TimeInterval { player.duration }
    var rate: Float {
        get { player.rate }
        set { player.rate = newValue }
    }

    init(data: Data) throws {
        player = try AVAudioPlayer(data: data)
        super.init()
        player.delegate = self
        player.enableRate = true
        player.isMeteringEnabled = true
    }

    var level: Float {
        guard player.isPlaying else { return 0 }
        player.updateMeters()
        return AudioLevel.normalized(decibels: player.averagePower(forChannel: 0))
    }

    func prepareToPlay() { player.prepareToPlay() }
    @discardableResult func play() -> Bool { player.play() }
    func pause() { player.pause() }
    func stop() { player.stop() }
}

extension ListenAudioPlayer: AVAudioPlayerDelegate {
    // AVAudioPlayer may call its delegate off the main thread.
    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            if !flag { self.didFail = true }
            self.onFinish?()
        }
    }

    // Decode failures also end playback; a double callback is harmless because
    // the view model drops callbacks from an inactive player.
    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        Task { @MainActor in
            self.didFail = true
            self.onFinish?()
        }
    }
}

/// Speaks a reply with the on-device voice into playable audio, 16-bit PCM in a CAF
/// file, so on-device Listen plays through the same `ListenAudioPlayer`, playback bar
/// and Lock Screen controls as server speech (TAL-1619). Cancelling the caller's task
/// stops the render and throws `CancellationError`; the file is removed either way.
enum OnDeviceSpeech {
    /// Hands an utterance's audio buffers to the callback; `AVSpeechSynthesizer.write` in production.
    typealias Speak = (AVSpeechUtterance, @escaping (AVAudioBuffer) -> Void) -> Void

    /// Not every iPhone voice marks its last buffer (a Float32 voice can end on a one-frame
    /// buffer, others on nothing), so a render also ends once its buffers stop: `quietLimit`
    /// after the last one, or failing when none arrived within `startLimit`.
    static let quietLimit: Duration = .seconds(2)
    static let startLimit: Duration = .seconds(10)

    static func render(
        _ text: String,
        in directory: URL = FileManager.default.temporaryDirectory,
        clock: any Clock<Duration> = ContinuousClock(),
        speak: Speak? = nil
    ) async throws -> Data {
        let render = OnDeviceSpeechRender(
            text: text,
            url: directory.appendingPathComponent("listen-\(UUID().uuidString).caf"),
            clock: clock,
            speak: speak
        )
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { render.start(resuming: $0) }
        } onCancel: {
            render.cancel()
        }
    }

    /// Whether `buffer` ends the render: an empty buffer, or the one-frame buffer a Float32 voice ends on.
    static func isLastBuffer(_ buffer: AVAudioPCMBuffer) -> Bool {
        buffer.frameLength == 0 || (buffer.format.commonFormat == .pcmFormatFloat32 && buffer.frameLength <= 1)
    }
}

/// One `AVSpeechSynthesizer.write` run. The synthesizer delivers buffers on its own queue;
/// the lock makes the last buffer, the quiet watchdog and cancellation resume the
/// continuation exactly once.
private final class OnDeviceSpeechRender: @unchecked Sendable {
    private let text: String
    private let url: URL
    private let clock: any Clock<Duration>
    private let synthesizer: AVSpeechSynthesizer?
    private let speak: OnDeviceSpeech.Speak
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Data, Error>?
    private var isCancelled = false
    private var file: AVAudioFile?
    private var watchdog: Task<Void, Never>?
    private var watchdogGeneration = 0

    init(text: String, url: URL, clock: any Clock<Duration>, speak: OnDeviceSpeech.Speak?) {
        self.text = text
        self.url = url
        self.clock = clock
        if let speak {
            synthesizer = nil
            self.speak = speak
        } else {
            let synthesizer = AVSpeechSynthesizer()
            self.synthesizer = synthesizer
            self.speak = { synthesizer.write($0, toBufferCallback: $1) }
        }
    }

    func start(resuming continuation: CheckedContinuation<Data, Error>) {
        let cancelled = lock.withLock {
            if !isCancelled {
                self.continuation = continuation
                armWatchdog(OnDeviceSpeech.startLimit)
            }
            return isCancelled
        }
        guard !cancelled else { return continuation.resume(throwing: CancellationError()) }
        speak(AVSpeechUtterance(string: text)) { [weak self] buffer in
            self?.receive(buffer)
        }
    }

    func cancel() {
        let continuation = lock.withLock {
            isCancelled = true
            return takeContinuation()
        }
        guard let continuation else { return }
        synthesizer?.stopSpeaking(at: .immediate)
        finish(continuation, with: .failure(CancellationError()))
    }

    private func receive(_ buffer: AVAudioBuffer) {
        guard let buffer = buffer as? AVAudioPCMBuffer else { return }
        let ending: (CheckedContinuation<Data, Error>, Result<Void, Error>)? = lock.withLock {
            guard continuation != nil else { return nil }
            let outcome: Result<Void, Error>
            if OnDeviceSpeech.isLastBuffer(buffer) {
                outcome = writtenOutcome()
            } else {
                do {
                    try write(buffer)
                    armWatchdog(OnDeviceSpeech.quietLimit)
                    return nil
                } catch {
                    outcome = .failure(error)
                }
            }
            return takeContinuation().map { ($0, outcome) }
        }
        if let (continuation, outcome) = ending { finish(continuation, with: outcome) }
    }

    /// Call holding `lock`. Ends the render with what it wrote once `limit` passes with no newer buffer.
    private func armWatchdog(_ limit: Duration) {
        watchdog?.cancel()
        watchdogGeneration += 1
        let generation = watchdogGeneration
        let clock = clock
        watchdog = Task { [weak self] in
            guard (try? await clock.sleep(for: limit)) != nil else { return }
            self?.endQuietly(generation)
        }
    }

    private func endQuietly(_ generation: Int) {
        let ending: (CheckedContinuation<Data, Error>, Result<Void, Error>)? = lock.withLock {
            guard generation == watchdogGeneration else { return nil }
            return takeContinuation().map { ($0, writtenOutcome()) }
        }
        guard let (continuation, outcome) = ending else { return }
        synthesizer?.stopSpeaking(at: .immediate)
        finish(continuation, with: outcome)
    }

    /// Call holding `lock`. No file means the voice spoke nothing.
    private func writtenOutcome() -> Result<Void, Error> {
        file == nil ? .failure(CocoaError(.fileNoSuchFile)) : .success(())
    }

    /// Call holding `lock`.
    private func write(_ buffer: AVAudioPCMBuffer) throws {
        if file == nil {
            file = try AVAudioFile(forWriting: url, settings: [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: buffer.format.sampleRate,
                AVNumberOfChannelsKey: buffer.format.channelCount,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false
            ], commonFormat: buffer.format.commonFormat, interleaved: buffer.format.isInterleaved)
        }
        try file?.write(from: buffer)
    }

    /// Call holding `lock`.
    private func takeContinuation() -> CheckedContinuation<Data, Error>? {
        defer { continuation = nil }
        return continuation
    }

    /// Closes the file, reads its bytes memory-mapped (a long reply renders to many
    /// megabytes; the mapping outlives the removed path), and removes it either way before
    /// the caller resumes, so a finished render has always cleaned up.
    private func finish(_ continuation: CheckedContinuation<Data, Error>, with outcome: Result<Void, Error>) {
        lock.withLock {
            file = nil
            watchdog?.cancel()
            watchdog = nil
        }
        let result = outcome.flatMap { Result { try Data(contentsOf: url, options: .alwaysMapped) } }
        try? FileManager.default.removeItem(at: url)
        continuation.resume(with: result)
    }
}

/// Audio-session policy for synthesized speech. Playback routes to the speaker;
/// spokenAudio coordinates with other spoken-word apps.
#if os(iOS)
enum ListenAudioSessionConfiguration {
    static let category = AVAudioSession.Category.playback
    static let mode = AVAudioSession.Mode.spokenAudio
    static let deactivationOptions = AVAudioSession.SetActiveOptions.notifyOthersOnDeactivation
}
#endif

/// Injectable audio-session seam for tests.
@MainActor
public protocol ListenAudioSessionControlling {
    func activate()
    func deactivate()
}

/// Production adapter for the shared `AVAudioSession`.
@MainActor
final class ListenAudioSessionController: ListenAudioSessionControlling {
    func activate() {
        // Switching categories during voice capture would tear down recording.
        guard !ComposerAudioCaptureState.shared.isCapturing else { return }

        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(
            ListenAudioSessionConfiguration.category,
            mode: ListenAudioSessionConfiguration.mode
        )
        try? session.setActive(true)
        #endif
    }

    func deactivate() {
        guard !ComposerAudioCaptureState.shared.isCapturing else { return }
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(
            false,
            options: ListenAudioSessionConfiguration.deactivationOptions
        )
        #endif
    }
}
