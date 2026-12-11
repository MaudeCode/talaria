import Foundation

/// Tolerant response for `POST /api/transcribe` (server speech-to-text).
///
/// The server returns `{ok, transcript, no_speech}` on success and `{error}` on failure —
/// and it sends a JSON `{error: ...}` body even with a non-2xx status (e.g. 503
/// when STT isn't configured). Every field is optional and unknown keys are
/// ignored, so a future server addition never crashes decoding.
public struct TranscribeResponse: Codable, Sendable {
    let ok: Bool?
    public let transcript: String?
    public let error: String?
    /// The provider ran cleanly and heard no speech (TAL-1608). Older servers omit it; an empty transcript without
    /// it is still a failure the client may retry on device.
    public let noSpeech: Bool?
}

/// Tolerant `GET /api/transcribe/capability`. A server without `warm_supported` never asks the client to warm, and one
/// without `streaming` never transcribes live.
struct TranscribeCapability: Decodable {
    let warmSupported: Bool?
    let streaming: Bool?
}
