import Foundation

/// What Talk mode shows: the ring's and the strip's state word, and the Live Activity's (TAL-2858).
public enum TalkModeState: String, Codable, Hashable, Sendable {
    case listening, thinking, speaking, muted

    public var title: String {
        switch self {
        case .listening: String(localized: "Listening")
        case .thinking: String(localized: "Thinking")
        case .speaking: String(localized: "Speaking")
        case .muted: String(localized: "Muted")
        }
    }
}

/// The full screen or the composer strip. The last one used opens the next session; the choice stays on the device.
public enum TalkModeSize: String, Equatable, Sendable {
    case full, strip

    public static let storageKey = "Chat.talkModeSize"
}

/// Why a session ended, for the chat to report what needs reporting.
public enum TalkModeEndReason: Equatable, Sendable {
    case ended
    case stopPhrase
    case leftChat
    case permissionDenied(String)
    case failed(String)

    /// What the chat shows for an ending the user did not ask for.
    public var errorMessage: String? {
        switch self {
        case .permissionDenied(let message), .failed(let message): message
        case .ended, .stopPhrase, .leftChat: nil
        }
    }
}

/// How a spoken turn's send went.
public enum TalkSendResult: Equatable, Sendable {
    case started
    /// The whole turn was one of the profile's stop phrases; the server started nothing (TAL-2852).
    case voiceStopped
    case failed(String)
}

/// The chat Talk mode talks in: its send, its transcript and its Listen playback owner (`ChatViewModel`).
@MainActor
public protocol TalkConversation: AnyObject {
    /// Sends a finished spoken turn with `voice_turn`, shown at once like a typed send.
    /// Starts a new chat's session while the user is still speaking, so the turn's send need not wait for it.
    func prepareSpokenTurn()
    func sendSpokenTurn(_ text: String) async -> TalkSendResult
    /// The session the turn runs in, once it exists.
    var talkSessionID: String? { get }
    /// The authenticated session event feed with Talk presence enabled.
    var talkEventsURL: URL? { get }
    /// The spoken turn's server identity, when supplied.
    var talkTurnID: String? { get }
    /// Selects a server-started spoken reply when its playback reaches the front of the queue.
    func adoptSpokenWakeup(streamID: String, turnID: String)
    /// Syncs the chat with a run the server announced, attaching to its stream, so a wakeup's turn reads as running
    /// with no chat screen open too (TAL-3088).
    func syncTalkRun(_ change: SessionsChange) async
    /// Live or settled reply text for the spoken turn.
    var talkReplyText: String? { get }
    /// Reads the transcript afresh, for a reply no chat screen has synced, such as a wakeup's in CarPlay (TAL-3088).
    func refreshTalkReply() async
    /// Whether the newest turn still runs.
    var talkTurnIsRunning: Bool { get }
    /// Why the newest turn failed, once it has ended; nil when it succeeded.
    var talkTurnFailure: String? { get }
    /// An approval or a clarification waits on the user.
    var talkNeedsAttention: Bool { get }
    /// Plays a reply's audio through the Listen owner, so Now Playing and the remote controls apply. `onFinish` runs
    /// once, when it ends on its own; `stopTalkAudio()` does not run it.
    func playTalkAudio(_ player: any ListenAudioPlaying, onFinish: @escaping @MainActor () -> Void) -> Bool
    func stopTalkAudio()
    /// Stops the running turn through the composer's Stop, for a reply the user talked over (TAL-2857).
    func stopTalkTurn()
    /// The chat's server speech.
    var talkSpeech: any TalkSpeechProviding { get }
    /// Shows Talk mode's state on the chat's Live Activity, or removes it with nil (TAL-2858); `muted` fills its Mute
    /// control, also while a reply plays (TAL-3135).
    func showTalkActivity(_ state: TalkModeState?, muted: Bool)
}

public extension TalkConversation {
    var talkEventsURL: URL? { nil }
}

/// Speech recognition for a spoken turn: the composer's dictation owner (`ComposerVoiceInputController`).
@MainActor
public protocol TalkRecognizing: AnyObject {
    /// Starts capture without touching any draft. Throws `TalkCaptureError` when it cannot. With `replaying`, an open
    /// monitor's microphone becomes the capture and its last `replaying` of audio is heard first, so the words that
    /// interrupted a reply reach recognition (TAL-2857); otherwise any monitor closes first.
    func startTalkCapture(replaying: Duration?) async throws
    /// Opens the microphone while a reply is prepared and played, so speaking can interrupt it (TAL-2857). Its level is
    /// `talkInputLevel`; `startTalkCapture(replaying:)` takes it over and `cancelTalkCapture()` closes it.
    func startTalkMonitor() throws
    /// Recognized text so far; servers that transcribe after the turn report it from `finishTalkCapture()`.
    var talkTranscript: String { get }
    /// The silence that ends the turn after the latest live partial, as the server sent it (TAL-3138); nil without one.
    var talkEndOfSpeechMilliseconds: Int? { get }
    /// The microphone's level, 0 to 1, while capturing or monitoring.
    var talkInputLevel: Double { get }
    /// Capture stopped on its own before the turn finished: a recognition error or the engine's final result.
    var talkCaptureHasStopped: Bool { get }
    /// The error that stopped capture or failed its transcription, if one did.
    var talkCaptureFailure: String? { get }
    /// Stops capture and returns the turn's text, empty when nothing was recognized.
    func finishTalkCapture() async -> String
    /// Stops capture and closes any monitor.
    func cancelTalkCapture()
}

public extension TalkRecognizing {
    /// On-device recognition and recorded turns have no server timing.
    var talkEndOfSpeechMilliseconds: Int? { nil }
}

public enum TalkCaptureError: Error, Equatable {
    case permissionDenied(String)
    case unavailable(String)
}

/// The server's speech for a reply: the live stream, the finished-reply synthesis and the on-device voice.
@MainActor
public protocol TalkSpeechProviding {
    func openSpeechStream(sessionID: String, turnID: String) async throws -> TalkSpeechStream
    /// The read-aloud script of `text`, and its audio from `POST /api/tts` when `serverVoice` allows it and the server's
    /// engine speaks it; `failure` is the condition the server named when it refused (TAL-3086).
    func readAloud(_ text: String, serverVoice: Bool) async -> (script: String, audio: Data?, failure: TalkVoiceFailure?)
    func renderOnDevice(_ text: String) async throws -> Data
    func warmTranscription() async
    func timing() async -> TalkTiming
}

public enum TalkSpeechStream: Sendable {
    /// The reply's audio as it is written, in the format the server answered with (TAL-3141).
    case audio(AsyncThrowingStream<Data, Error>, TalkAudioFormat)
    /// The provider cannot stream (`409 speech_stream_unsupported`), or the stream is otherwise unavailable: speak the
    /// finished reply.
    case unsupported
    /// The server's voice failed before any audio and named why (TAL-3085): the finished reply speaks on the device.
    case failed(TalkVoiceFailure)
    /// Nothing to speak (`204`).
    case empty
}

/// TAL-3141: how the speech stream's bytes play. `pcm`: 16-bit signed little-endian samples, interleaved, which a part
/// may end inside; `mp3`: MP3 frames.
public enum TalkAudioFormat: Equatable, Sendable {
    case mp3
    case pcm(sampleRate: Double, channels: Int)
}

/// TAL-3085: why the server's voice failed, from a refused speech request or `speech_failed`. Quota and key refusals are
/// permanent: every retry fails the same way until the account is fixed. `failed` may pass on a retry.
public enum TalkVoiceFailure: String, Hashable, Sendable, DecodingFallback {
    case quotaExceeded = "tts_quota_exceeded"
    case authFailed = "tts_auth_failed"
    case failed = "tts_failed"
    /// A condition a newer server added reads as a failure that may pass on a retry.
    public static var fallback: Self { .failed }

    public var isPermanent: Bool { self != .failed }

    /// What Talk mode shows, once per condition, when it falls back to the device voice (TAL-3086).
    public var notice: String {
        switch self {
        case .quotaExceeded: String(localized: "Voice quota used up. Using the iPhone voice.")
        case .authFailed: String(localized: "Voice key refused. Using the iPhone voice.")
        case .failed: String(localized: "Server voice failed. Using the iPhone voice.")
        }
    }
}

/// A notice Talk mode shows; each one has its own `id`, so the same text shown again still counts as new.
public struct TalkModeNotice: Equatable, Sendable {
    public let id: Int
    public let text: String
}

/// A player fed audio while it plays: the speech stream's parts.
@MainActor
public protocol TalkStreamingAudioPlaying: ListenAudioPlaying {
    /// Whether the reply has audio queued, including any currently playing audio.
    var hasBufferedAudio: Bool { get }
    func append(_ data: Data)
    /// No more audio follows; `onFinish` runs once what arrived has played.
    func finishInput()
}

public extension TalkStreamingAudioPlaying {
    var hasBufferedAudio: Bool { true }
}

/// The Talk mode audio session: `.playAndRecord` with `.voiceChat` while active, restored on exit.
@MainActor
public protocol TalkAudioSessionControlling: AnyObject {
    func activate() throws
    func restore()
    var onEvent: (@MainActor (TalkAudioEvent) -> Void)? { get set }
}

public enum TalkAudioEvent: Equatable, Sendable {
    case interruptionBegan
    case interruptionEnded(shouldResume: Bool)
    /// The route the session used went away (`oldDeviceUnavailable`), such as AirPods taken out.
    case routeLost
}

/// The quiet tone while a turn is thinking.
@MainActor
public protocol TalkThinkingTonePlaying: AnyObject {
    func start()
    func stop()
}

/// The Agent's talk timing from the settings payload (TAL-2852).
public struct TalkTiming: Decodable, Equatable, Sendable {
    public var endOfSpeechMilliseconds: Int
    public var thinkingSound: Bool
    /// Speaking while a reply plays stops it (TAL-2857); nil when `talk.barge_in` is off or absent, as on Web.
    public var bargeIn: TalkBargeInTiming?

    /// Until the settings load, and from a server older than `talk` (web-v1.27.0, deleted by TAL-3041); barge-in stays off.
    public static let agentDefaults = TalkTiming(endOfSpeechMilliseconds: 3000, thinkingSound: true)

    public init(endOfSpeechMilliseconds: Int, thinkingSound: Bool, bargeIn: TalkBargeInTiming? = nil) {
        self.endOfSpeechMilliseconds = endOfSpeechMilliseconds
        self.thinkingSound = thinkingSound
        self.bargeIn = bargeIn
    }

    private enum CodingKeys: String, CodingKey {
        case endOfSpeechMs, thinkingSound, bargeIn, bargeInGraceMs, bargeInThresholdMultiplier
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        endOfSpeechMilliseconds = try container.decode(Int.self, forKey: .endOfSpeechMs)
        thinkingSound = try container.decode(Bool.self, forKey: .thinkingSound)
        bargeIn = try container.decode(Bool.self, forKey: .bargeIn) ? TalkBargeInTiming(
            graceMilliseconds: try container.decode(Int.self, forKey: .bargeInGraceMs),
            thresholdMultiplier: try container.decode(Double.self, forKey: .bargeInThresholdMultiplier)
        ) : nil
    }
}
