import Foundation

/// JSON body for `POST /api/tts`. Only `text` and `voice` are sent: the server
/// defaults `engine` to the profile's configured `tts.provider` (503
/// `tts_unconfigured` when none is set) and `rate`/`pitch` to neutral, and a
/// voice/engine picker is a non-goal of #15. The configured engine picks its
/// own voice from the server config.
struct TTSSynthesisRequest: Encodable {
    let text: String
    let voice: String
}

/// TAL-906: `POST /api/speech/prepare`, the server's read-aloud script for a message.
struct SpeechPrepareRequest: Encodable {
    let text: String
}

struct SpeechPrepareResponse: Decodable {
    let spokenText: String
}

extension APIClient {
    /// The server's read-aloud script for `text` (Markdown, filenames, paths, UUIDs, and
    /// URLs dropped). Listen speaks it as is, on the server engine or the on-device one.
    public func prepareSpeech(text: String) async throws -> String {
        let response: SpeechPrepareResponse = try await send(
            endpoint: .speechPrepare,
            method: "POST",
            body: SpeechPrepareRequest(text: text)
        )
        return response.spokenText
    }

    /// Synthesizes `text` into speech via the server's configured TTS engine
    /// (`POST /api/tts`) and returns the raw `audio/mpeg` bytes.
    ///
    /// The server fully buffers the response (`Content-Length` is set, not
    /// chunked), so a single-shot `Data` download is correct — no streaming
    /// logic. Reuses `sendData`, which maps 401 → `.unauthorized` and every
    /// other non-2xx to `.http` carrying the server's `{"error": ...}` body
    /// text (400 invalid input, 429 rate limit, 503 no configured engine or key).
    /// Callers treat any thrown error as "fall back to the on-device
    /// synthesizer" (#15).
    public func synthesizeSpeech(text: String, voice: String) async throws -> Data {
        try await sendData(
            endpoint: .tts,
            method: "POST",
            body: TTSSynthesisRequest(text: text, voice: voice)
        )
    }

    /// Listen's and Talk mode's speech for `text`: the server's read-aloud script, and its audio from the server's
    /// engine when the script fits the request cap and synthesis works. Nil audio means speak `script` on the device.
    func readAloudAudio(_ text: String) async -> (script: String, audio: Data?) {
        // A server without `speech.prepare` speaks the text as written.
        let script = (try? await prepareSpeech(text: text)) ?? text
        // Over the server's 5000-char request cap: the on-device voice (chunking is a non-goal of #15).
        guard !script.isEmpty, ServerTTSPolicy.shouldUseServerTTS(for: script), !Task.isCancelled else {
            return (script, nil)
        }
        return (script, try? await synthesizeSpeech(text: script, voice: ServerTTSPolicy.defaultVoice))
    }
}

/// TAL-2854: `GET /api/speech/voice`, the profile's speaking voice (Settings › Speech › Assistant voice). The server
/// decides every field: the engines this profile can speak with, whether the engine takes a key and has one (never the
/// key), and for ElevenLabs the voice, the model and whether voice search answers.
public struct SpeechVoice: Decodable, Equatable, Sendable {
    public struct Engine: Decodable, Equatable, Sendable, Identifiable {
        public let id: String
        public let label: String
    }

    /// `fastest` marks Talk mode's pick.
    public struct Model: Decodable, Equatable, Sendable, Identifiable {
        public let id: String
        public let label: String
        public let fastest: Bool
    }

    public struct Filters: Decodable, Equatable, Sendable {
        public let gender: [String]
        public let age: [String]
        public let language: [String]

        static let empty = Self(gender: [], age: [], language: [])
    }

    /// Nil when the profile names no engine, which `/api/tts` refuses.
    public var provider: String?
    public var providers: [Engine]
    public var keySupported: Bool
    public var keySet: Bool
    public var voiceSupported: Bool
    public var voiceId: String?
    /// The name voice search showed when the voice was picked there; nil for a typed ID.
    public var voiceName: String?
    public var modelId: String?
    public var modelOptions: [Model]
    /// `GET /api/speech/voices` answers; otherwise the voice is typed as an ID.
    public var voiceSearchAvailable: Bool
    public let voiceFilters: Filters

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        provider = try container.decodeIfPresent(String.self, forKey: .provider)
        providers = try container.decodeIfPresent([Engine].self, forKey: .providers) ?? []
        keySupported = try container.decodeIfPresent(Bool.self, forKey: .keySupported) ?? false
        keySet = try container.decodeIfPresent(Bool.self, forKey: .keySet) ?? false
        voiceSupported = try container.decodeIfPresent(Bool.self, forKey: .voiceSupported) ?? false
        voiceId = try container.decodeIfPresent(String.self, forKey: .voiceId)
        voiceName = try container.decodeIfPresent(String.self, forKey: .voiceName)
        modelId = try container.decodeIfPresent(String.self, forKey: .modelId)
        modelOptions = try container.decodeIfPresent([Model].self, forKey: .modelOptions) ?? []
        voiceSearchAvailable = try container.decodeIfPresent(Bool.self, forKey: .voiceSearchAvailable) ?? false
        voiceFilters = try container.decodeIfPresent(Filters.self, forKey: .voiceFilters) ?? .empty
    }

    private enum CodingKeys: String, CodingKey {
        case provider, providers, keySupported, keySet, voiceSupported, voiceId, voiceName, modelId, modelOptions
        case voiceSearchAvailable, voiceFilters
    }
}

/// TAL-2854: `POST /api/speech/voice`; only the fields set are sent.
public struct SpeechVoiceChange: Encodable, Equatable, Sendable {
    public var provider: String?
    public var voiceId: String?
    public var voiceName: String?
    public var modelId: String?

    public init(provider: String? = nil, voiceId: String? = nil, voiceName: String? = nil, modelId: String? = nil) {
        self.provider = provider
        self.voiceId = voiceId
        self.voiceName = voiceName
        self.modelId = modelId
    }
}

/// `POST /api/speech/voice/key`: `null` removes the key, so it is always sent.
private struct SpeechKeyRequest: Encodable {
    let apiKey: String?

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(apiKey, forKey: .apiKey)
    }

    private enum CodingKeys: String, CodingKey { case apiKey }
}

/// TAL-2854: one `GET /api/speech/voices` request; `page` is the previous page's `nextPage`.
public struct SpeechVoicesQuery: Hashable, Sendable {
    public enum Source: String, CaseIterable, Sendable { case account, library }

    public var source: Source
    public var query: String?
    public var gender: String?
    public var age: String?
    public var language: String?
    public var page: String?

    public init(source: Source = .account, query: String? = nil, gender: String? = nil, age: String? = nil,
                language: String? = nil, page: String? = nil) {
        self.source = source
        self.query = query
        self.gender = gender
        self.age = age
        self.language = language
        self.page = page
    }

    var queryItems: [URLQueryItem] {
        [URLQueryItem(name: "source", value: source.rawValue)] + [("query", query), ("gender", gender), ("age", age),
                                                                  ("language", language), ("page", page)]
            .compactMap { name, value in value.map { URLQueryItem(name: name, value: $0) } }
    }
}

/// TAL-2854: one page of ElevenLabs voices.
public struct SpeechVoicesPage: Decodable, Equatable, Sendable {
    public struct Voice: Decodable, Equatable, Sendable, Identifiable {
        public let voiceId: String
        public let name: String
        public let detail: String?
        public let previewUrl: URL?
        public var id: String { voiceId }
    }

    public let voices: [Voice]
    public let nextPage: String?
}

extension APIClient {
    public func speechVoice() async throws -> SpeechVoice {
        try await send(endpoint: .speechVoice, method: "GET")
    }

    public func setSpeechVoice(_ change: SpeechVoiceChange) async throws -> SpeechVoice {
        try await send(endpoint: .speechVoice, method: "POST", body: change)
    }

    /// Saves (`key`) or removes (`nil`) the current engine's key; the answer says only whether one is set.
    public func setSpeechKey(_ key: String?) async throws -> SpeechVoice {
        try await send(endpoint: .speechVoiceKey, method: "POST", body: SpeechKeyRequest(apiKey: key))
    }

    public func speechVoices(_ query: SpeechVoicesQuery) async throws -> SpeechVoicesPage {
        try await send(endpoint: .speechVoices(query), method: "GET")
    }
}
