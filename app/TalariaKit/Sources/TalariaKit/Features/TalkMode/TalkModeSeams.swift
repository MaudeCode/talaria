import Foundation

/// What Talk mode shows: the ring's and the strip's state word.
public enum TalkModeState: Equatable, Sendable {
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
    func sendSpokenTurn(_ text: String) async -> TalkSendResult
    /// The session the turn runs in, once it exists.
    var talkSessionID: String? { get }
    /// The reply the transcript holds for the newest turn; nil before any text arrives.
    var talkReplyText: String? { get }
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
    /// The chat's server speech.
    var talkSpeech: any TalkSpeechProviding { get }
}

/// Speech recognition for a spoken turn: the composer's dictation owner (`ComposerVoiceInputController`).
@MainActor
public protocol TalkRecognizing: AnyObject {
    /// Starts capture without touching any draft. Throws `TalkCaptureError` when it cannot.
    func startTalkCapture() async throws
    /// Recognized text so far; servers that transcribe after the turn report it from `finishTalkCapture()`.
    var talkTranscript: String { get }
    /// The microphone's level, 0 to 1.
    var talkInputLevel: Double { get }
    /// Capture stopped on its own before the turn finished: a recognition error or the engine's final result.
    var talkCaptureHasStopped: Bool { get }
    /// The error that stopped capture or failed its transcription, if one did.
    var talkCaptureFailure: String? { get }
    /// Stops capture and returns the turn's text, empty when nothing was recognized.
    func finishTalkCapture() async -> String
    func cancelTalkCapture()
}

public enum TalkCaptureError: Error, Equatable {
    case permissionDenied(String)
    case unavailable(String)
}

/// The server's speech for a reply: the live stream, the finished-reply synthesis and the on-device voice.
@MainActor
public protocol TalkSpeechProviding {
    func openSpeechStream(sessionID: String) async throws -> TalkSpeechStream
    /// The read-aloud script of `text`, and its audio from `POST /api/tts` when the server's engine speaks it.
    func readAloud(_ text: String) async -> (script: String, audio: Data?)
    func renderOnDevice(_ text: String) async throws -> Data
    func warmTranscription() async
    func timing() async -> TalkTiming
}

public enum TalkSpeechStream: Sendable {
    /// MP3 parts, sentence by sentence, while the reply is written.
    case audio(AsyncThrowingStream<Data, Error>)
    /// The provider cannot stream (`409 speech_stream_unsupported`), or the stream is otherwise unavailable: speak the
    /// finished reply.
    case unsupported
    /// Nothing to speak (`204`).
    case empty
}

/// A player fed audio while it plays: the speech stream's MP3 parts.
@MainActor
public protocol TalkStreamingAudioPlaying: ListenAudioPlaying {
    func append(_ data: Data)
    /// No more audio follows; `onFinish` runs once what arrived has played.
    func finishInput()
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

    public static let agentDefaults = TalkTiming(endOfSpeechMilliseconds: 3000, thinkingSound: true)

    public init(endOfSpeechMilliseconds: Int, thinkingSound: Bool) {
        self.endOfSpeechMilliseconds = endOfSpeechMilliseconds
        self.thinkingSound = thinkingSound
    }

    private enum CodingKeys: String, CodingKey { case endOfSpeechMs, thinkingSound }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let defaults = Self.agentDefaults
        endOfSpeechMilliseconds = container.decodeLossyIntIfPresent(forKey: .endOfSpeechMs)
            .map { max(0, $0) } ?? defaults.endOfSpeechMilliseconds
        thinkingSound = container.decodeLossyBoolIfPresent(forKey: .thinkingSound) ?? defaults.thinkingSound
    }
}
