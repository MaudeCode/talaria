import XCTest
@testable import TalariaKit

final class APIClientTTSTests: APIClientTestCase {
    func testSynthesizeSpeechPostsJSONAndReturnsRawAudioBytes() async throws {
        // Not valid MPEG audio — the client must return the bytes untouched,
        // never attempt to JSON-decode a 2xx TTS response.
        let audioBytes = Data([0xFF, 0xF3, 0x18, 0xC4, 0x00, 0x01])
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/tts")
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")

            guard let body = apiTestBodyData(from: request) else {
                XCTFail("Missing request body")
                throw URLError(.badServerResponse)
            }
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(json["text"] as? String, "Hello from Talaria.")
            // The server defaults to `zh-CN-XiaoxiaoNeural`, so the voice must
            // always be sent explicitly.
            XCTAssertEqual(json["voice"] as? String, "en-US-AriaNeural")
            // No engine/rate/pitch: the server defaults to the keyless edge engine
            // with neutral prosody, and a picker is a non-goal (#15).
            XCTAssertEqual(json.count, 2)

            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "audio/mpeg"]
            )!
            return (response, audioBytes)
        }

        let data = try await client.synthesizeSpeech(text: "Hello from Talaria.", voice: "en-US-AriaNeural")

        XCTAssertEqual(data, audioBytes)
    }

    // MARK: - Speech stream (TAL-1474)

    /// TAL-3141: the stream asks for raw PCM and plays whichever format the server answers with.
    func testSpeechStreamYieldsTheReplysAudioInTheFormatTheServerAnswered() async throws {
        let audio = Data([0xFF, 0xF3, 0x18, 0xC4])
        let cases: [([String: String], TalkAudioFormat)] = [
            (["Content-Type": "audio/mpeg"], .mp3),
            (["Content-Type": "audio/pcm", "X-Audio-Sample-Rate": "24000", "X-Audio-Channels": "1"], .pcm(sampleRate: 24_000, channels: 1)),
        ]
        for (headers, expected) in cases {
            let client = makeClient { request in
                XCTAssertEqual(request.url?.path, "/api/sessions/session-1/speech")
                XCTAssertEqual(request.url?.query, "turn=spoken-turn&format=pcm")
                XCTAssertEqual(request.httpMethod, "GET")
                let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: headers)!
                return (response, audio)
            }

            guard case .audio(let parts, let format) = try await client.openSpeechStream(sessionID: "session-1", turnID: "spoken-turn") else {
                return XCTFail("Expected audio")
            }
            var received = Data()
            for try await part in parts { received.append(part) }
            XCTAssertEqual(received, audio)
            XCTAssertEqual(format, expected)
        }
    }

    /// Nothing to speak is `.empty`; a failure that names its condition is `.failed` (TAL-3085); every other refusal
    /// falls back to speaking the finished reply.
    func testSpeechStreamRefusalsFallBackAndNothingToSpeakIsEmpty() async throws {
        let unsupported = #"{"error": "no", "code": "speech_stream_unsupported"}"#
        let refused = #"{"error": "The speech provider's quota is used up", "condition": "tts_quota_exceeded"}"#
        let failed = #"{"error": "Text-to-speech generation failed", "condition": "tts_failed"}"#
        let newer = #"{"error": "A condition this app predates", "condition": "tts_rate_limited"}"#
        let cases = [(204, unsupported, "empty"), (409, unsupported, "unsupported"), (503, unsupported, "unsupported"),
                     (429, unsupported, "unsupported"), (404, unsupported, "unsupported"),
                     (503, refused, "failed tts_quota_exceeded"), (502, failed, "failed tts_failed"),
                     (503, newer, "failed tts_failed")]
        for (status, body, expected) in cases {
            let client = makeClient { request in apiTestJSONResponse(body, statusCode: status, for: request) }
            let outcome = switch try await client.openSpeechStream(sessionID: "session-1", turnID: "spoken-turn") {
            case .empty: "empty"
            case .unsupported: "unsupported"
            case .failed(let failure): "failed \(failure.rawValue)"
            case .audio: "audio"
            }
            XCTAssertEqual(outcome, expected, "\(status) \(body)")
        }
    }

    func testTalkTimingDecodesFromSettings() async throws {
        let talk = #""end_of_speech_ms": 1200, "thinking_sound": false, "barge_in_grace_ms": 200, "barge_in_threshold_multiplier": 4.5"#
        let tuned = makeClient { request in apiTestJSONResponse(#"{"talk": {\#(talk), "barge_in": true}}"#, for: request) }
        let tunedTalk = try await tuned.settings().talk
        XCTAssertEqual(tunedTalk, TalkTiming(
            endOfSpeechMilliseconds: 1_200,
            thinkingSound: false,
            bargeIn: TalkBargeInTiming(graceMilliseconds: 200, thresholdMultiplier: 4.5)
        ))

        let off = makeClient { request in apiTestJSONResponse(#"{"talk": {\#(talk), "barge_in": false}}"#, for: request) }
        let offTalk = try await off.settings().talk
        XCTAssertNil(offTalk?.bargeIn)

        let legacy = makeClient { request in apiTestJSONResponse(#"{"bot_name": "Hermes"}"#, for: request) }
        let legacyTalk = try await legacy.settings().talk
        XCTAssertNil(legacyTalk)
    }
}
