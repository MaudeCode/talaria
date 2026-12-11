import AVFoundation
import Foundation

/// Talk mode's speech from the chat's server (TAL-1474): the live stream, the finished reply through Listen's
/// read-aloud chokepoint, the on-device voice, STT warm-up and the Agent's timing.
@MainActor
struct ServerTalkSpeech: TalkSpeechProviding {
    let client: APIClient
    let deviceVoice: @MainActor (String) async throws -> Data

    func openSpeechStream(sessionID: String, turnID: String) async throws -> TalkSpeechStream {
        try await client.openSpeechStream(sessionID: sessionID, turnID: turnID)
    }

    func readAloud(_ text: String, serverVoice: Bool) async -> (script: String, audio: Data?, failure: TalkVoiceFailure?) {
        await client.readAloudAudio(text, serverVoice: serverVoice)
    }
    func renderOnDevice(_ text: String) async throws -> Data { try await deviceVoice(text) }
    func warmTranscription() async { await client.warmTranscriptionIfSupported() }
    func timing() async -> TalkTiming { (try? await client.settings())?.talk ?? .agentDefaults }
}

/// `.playAndRecord` with `.voiceChat` for the whole conversation, the category before it restored on exit. Reports
/// interruptions and the loss of the route in use.
@MainActor
public final class TalkAudioSession: TalkAudioSessionControlling {
    public var onEvent: (@MainActor (TalkAudioEvent) -> Void)?
    #if os(iOS)
    private var previous: (category: AVAudioSession.Category, mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions)?
    private var observers: [NSObjectProtocol] = []
    #endif

    public init() {}

    public func activate() throws {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        if previous == nil { previous = (session.category, session.mode, session.categoryOptions) }
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP, .defaultToSpeaker])
        try session.setActive(true)
        guard observers.isEmpty else { return }
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) { note in
                let event = Self.interruptionEvent(note.userInfo)
                MainActor.assumeIsolated { [weak self] in if let event { self?.onEvent?(event) } }
            },
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: .main) { note in
                let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt)
                    .flatMap(AVAudioSession.RouteChangeReason.init)
                guard reason == .oldDeviceUnavailable else { return }
                MainActor.assumeIsolated { [weak self] in self?.onEvent?(.routeLost) }
            }
        ]
        #endif
    }

    public func restore() {
        #if os(iOS)
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        if let previous { try? session.setCategory(previous.category, mode: previous.mode, options: previous.options) }
        previous = nil
        #endif
    }

    #if os(iOS)
    nonisolated static func interruptionEvent(_ info: [AnyHashable: Any]?) -> TalkAudioEvent? {
        guard let raw = info?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return nil }
        switch type {
        case .began:
            return .interruptionBegan
        case .ended:
            let options = AVAudioSession.InterruptionOptions(rawValue: info?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
            return .interruptionEnded(shouldResume: options.contains(.shouldResume))
        @unknown default:
            return nil
        }
    }
    #endif
}

/// A soft two-note pulse, repeated while a turn is thinking.
@MainActor
public final class TalkThinkingTone: TalkThinkingTonePlaying {
    private var player: AVAudioPlayer?

    public init() {}

    public func start() {
        guard player?.isPlaying != true else { return }
        if player == nil {
            player = try? AVAudioPlayer(data: Self.pulse)
            player?.numberOfLoops = -1
            player?.volume = 0.25
        }
        player?.currentTime = 0
        player?.play()
    }

    public func stop() {
        player?.stop()
    }

    /// 1.4 s of 16-bit mono WAV: two short sine notes, then quiet.
    static let pulse: Data = {
        let rate = 22_050, length = Int(1.4 * Double(rate))
        var samples = [Int16](repeating: 0, count: length)
        for (start, frequency) in [(0.0, 660.0), (0.16, 880.0)] {
            let first = Int(start * Double(rate)), count = Int(0.14 * Double(rate))
            for index in 0..<count {
                let t = Double(index) / Double(rate)
                let envelope = sin(Double.pi * Double(index) / Double(count))
                samples[first + index] = Int16(sin(2 * .pi * frequency * t) * envelope * 0.35 * Double(Int16.max))
            }
        }
        var data = Data()
        func append<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
        data.append(contentsOf: Array("RIFF".utf8)); append(UInt32(36 + length * 2))
        data.append(contentsOf: Array("WAVEfmt ".utf8)); append(UInt32(16)); append(UInt16(1)); append(UInt16(1))
        append(UInt32(rate)); append(UInt32(rate * 2)); append(UInt16(2)); append(UInt16(16))
        data.append(contentsOf: Array("data".utf8)); append(UInt32(length * 2))
        samples.forEach { append($0) }
        return data
    }()
}

public extension TalkModeController {
    /// The one session every entry drives: the composer's Talk button, the App Shortcut and the Action Button (TAL-193).
    static let shared = TalkModeController(
        audioSession: TalkAudioSession(),
        thinkingTone: TalkThinkingTone(),
        holdScreen: { PlatformHooks.holdScreenForTalkMode($0) },
        makeStreamPlayer: { TalkStreamPlayer(format: $0) },
        makeDataPlayer: { try ListenAudioPlayer(data: $0) },
        locksBackgroundWork: { AppLockModel.shared.locksBackgroundWork() }
    )
}
