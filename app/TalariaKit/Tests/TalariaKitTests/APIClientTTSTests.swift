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

    func testSpeechStreamYieldsTheReplysAudioFromTheSessionsSpeechPath() async throws {
        let audio = Data([0xFF, 0xF3, 0x18, 0xC4])
        let client = makeClient { request in
            XCTAssertEqual(request.url?.path, "/api/sessions/session-1/speech")
            XCTAssertEqual(request.url?.query, "turn=spoken-turn")
            XCTAssertEqual(request.httpMethod, "GET")
            let response = HTTPURLResponse(
                url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "audio/mpeg"]
            )!
            return (response, audio)
        }

        guard case .audio(let parts) = try await client.openSpeechStream(sessionID: "session-1", turnID: "spoken-turn") else {
            return XCTFail("Expected audio")
        }
        var received = Data()
        for try await part in parts { received.append(part) }
        XCTAssertEqual(received, audio)
    }

    /// Nothing to speak is `.empty`; every refusal falls back to speaking the finished reply.
    func testSpeechStreamRefusalsFallBackAndNothingToSpeakIsEmpty() async throws {
        for (status, expectsEmpty) in [(204, true), (409, false), (503, false), (429, false), (404, false)] {
            let client = makeClient { request in
                let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
                return (response, Data(#"{"error": "no", "code": "speech_stream_unsupported"}"#.utf8))
            }
            switch try await client.openSpeechStream(sessionID: "session-1", turnID: "spoken-turn") {
            case .empty: XCTAssertTrue(expectsEmpty, "\(status)")
            case .unsupported: XCTAssertFalse(expectsEmpty, "\(status)")
            case .audio: XCTFail("\(status) is not audio")
            }
        }
    }

    func testTalkTimingDecodesFromSettingsWithAgentDefaultsForMissingKeys() async throws {
        let client = makeClient { request in
            apiTestJSONResponse(#"{"talk": {"end_of_speech_ms": 1800, "barge_in": true}}"#, for: request)
        }
        let talk = try await client.settings().talk
        XCTAssertEqual(talk, TalkTiming(endOfSpeechMilliseconds: 1_800, thinkingSound: true, bargeIn: .agentDefaults))

        let tuned = makeClient { request in
            apiTestJSONResponse(
                #"{"talk": {"barge_in": true, "barge_in_grace_ms": 200, "barge_in_threshold_multiplier": 4.5}}"#,
                for: request
            )
        }
        let tunedTalk = try await tuned.settings().talk
        XCTAssertEqual(tunedTalk?.bargeIn, TalkBargeInTiming(graceMilliseconds: 200, thresholdMultiplier: 4.5))

        // Barge-in is off unless the server turns it on, as on Web.
        let off = makeClient { request in apiTestJSONResponse(#"{"talk": {"barge_in_grace_ms": 200}}"#, for: request) }
        let offTalk = try await off.settings().talk
        XCTAssertNil(offTalk?.bargeIn)

        let legacy = makeClient { request in apiTestJSONResponse(#"{"bot_name": "Hermes"}"#, for: request) }
        let legacyTalk = try await legacy.settings().talk
        XCTAssertNil(legacyTalk)
    }
}
