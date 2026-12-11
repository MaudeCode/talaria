import Foundation
import XCTest
@testable import TalariaKit

/// TAL-2859: Settings › Speech › Assistant voice over the shared `speech-voice` exchange.
@MainActor
final class SpeechVoiceSettingsTests: APIClientTestCase {
    private struct Exchange { let voice: String; let voices: String }

    private func exchange() throws -> Exchange {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("speech-voice")) as? [String: Any])
        func text(_ key: String) throws -> String {
            String(decoding: try JSONSerialization.data(withJSONObject: try XCTUnwrap(fixture[key])), as: UTF8.self)
        }
        return Exchange(voice: try text("voice"), voices: try text("voices"))
    }

    func testSharedExchangeDecodesTheVoiceAndAPageOfVoices() throws {
        let shared = try exchange()
        let decoder = APIClient.responseDecoder()
        let voice = try decoder.decode(SpeechVoice.self, from: Data(shared.voice.utf8))
        XCTAssertEqual(voice.provider, "elevenlabs")
        XCTAssertEqual(voice.providers.map(\.label), ["Edge TTS", "ElevenLabs", "Piper (local)"])
        XCTAssertEqual([voice.keySupported, voice.keySet, voice.voiceSupported, voice.voiceSearchAvailable], [true, true, true, true])
        XCTAssertEqual(voice.voiceId, "synthetic-voice-1")
        XCTAssertEqual(voice.voiceName, "Rachel")
        XCTAssertEqual(voice.modelId, "eleven_v4_turbo")
        XCTAssertEqual(voice.modelOptions.map(\.id), ["eleven_v4_turbo", "eleven_v4", "eleven_multilingual_v2", "eleven_flash_v2_5"])
        XCTAssertEqual(voice.modelOptions.map(\.fastest), [false, false, false, true])
        let filters = try XCTUnwrap((JSONSerialization.jsonObject(with: Data(shared.voice.utf8)) as? [String: Any])?["voice_filters"] as? [String: [String]])
        XCTAssertEqual(["gender": voice.voiceFilters.gender, "age": voice.voiceFilters.age, "language": voice.voiceFilters.language], filters)

        let page = try decoder.decode(SpeechVoicesPage.self, from: Data(shared.voices.utf8))
        XCTAssertEqual(page.voices.map(\.name), ["Rachel", "Brian"])
        XCTAssertEqual(page.voices.first?.previewUrl, URL(string: "https://cdn.example/synthetic-voice-1.mp3"))
        XCTAssertNil(page.voices.last?.previewUrl)
        XCTAssertEqual(page.nextPage, "2")
    }

    func testSettingsSearchFindsTheAssistantVoiceRows() {
        XCTAssertEqual(Set(SettingsIndex.search("assistant voice", locale: Locale(identifier: "en_US"))),
                       [.speechAssistantEngine, .speechAssistantKey, .speechAssistantVoice, .speechAssistantModel])
        XCTAssertTrue(SettingsIndex.search("API key").contains(.speechAssistantKey))
    }

    func testAServerWithoutTheVoiceRouteHidesTheGroup() async {
        let store = ServerSettingsStore(client: deferredClient { $0.complete(withJSON: "{}", statusCode: 404) })
        await store.loadSpeechVoice()
        XCTAssertEqual(store.speechVoicePhase, .unsupported)
        XCTAssertNil(store.speechVoice)
    }

    /// Each control's write shows at once, sends only its own field, and a refusal restores the server's value with the
    /// existing error; the key is sent once and never comes back.
    func testEachWriteAppliesAtOnceAndRollsBackOnRefusal() async throws {
        let shared = try exchange()
        let writes = DeferredRequests()
        let store = ServerSettingsStore(client: deferredClient { request in
            if request.request.httpMethod == "GET" { request.complete(withJSON: shared.voice) } else { _ = writes.append(request) }
        })
        await store.loadSpeechVoice()
        let confirmed = try XCTUnwrap(store.speechVoice)
        let cases: [(write: () -> Task<Void, Never>, shown: (SpeechVoice) -> Bool, path: String, body: [String: JSONValue])] = [
            ({ store.setSpeechEngine("piper") }, { $0.provider == "piper" }, "/api/speech/voice", ["provider": .string("piper")]),
            ({ store.setSpeechVoice(id: "synthetic-voice-2", name: "Brian") }, { $0.voiceId == "synthetic-voice-2" && $0.voiceName == "Brian" },
             "/api/speech/voice", ["voice_id": .string("synthetic-voice-2"), "voice_name": .string("Brian")]),
            ({ store.setSpeechModel("eleven_multilingual_v2") }, { $0.modelId == "eleven_multilingual_v2" },
             "/api/speech/voice", ["model_id": .string("eleven_multilingual_v2")]),
            ({ store.setSpeechKey(nil) }, { !$0.keySet }, "/api/speech/voice/key", ["api_key": .null]),
        ]
        for (index, item) in cases.enumerated() {
            let before = try XCTUnwrap(store.speechVoice)
            let write = item.write()
            XCTAssertTrue(item.shown(try XCTUnwrap(store.speechVoice)), "Write \(index) shows before any answer")
            let request = try await answerLastWrite(writes, with: #"{"error":"Owner only"}"#, status: 403)
            await write.value
            XCTAssertEqual(request.request.url?.path, item.path)
            let body = try JSONDecoder().decode([String: JSONValue].self, from: XCTUnwrap(apiTestBodyData(from: request.request)))
            XCTAssertEqual(body, item.body)
            XCTAssertEqual(store.speechVoice, before, "Write \(index) rolls back to the confirmed view")
            XCTAssertNotNil(store.errorMessage)
        }
        XCTAssertEqual(store.speechVoice, confirmed)

        let save = store.setSpeechKey("synthetic-speech-key")
        let request = try await answerLastWrite(writes, with: shared.voice)
        await save.value
        let body = try JSONDecoder().decode([String: JSONValue].self, from: XCTUnwrap(apiTestBodyData(from: request.request)))
        XCTAssertEqual(body, ["api_key": .string("synthetic-speech-key")])
        XCTAssertFalse(String(describing: store.speechVoice as Any).contains("synthetic-speech-key"), "The key is never kept")
    }

    func testALostWriteReadsTheVoiceBackWithoutReplayingIt() async throws {
        let shared = try exchange()
        let stored = shared.voice.replacingOccurrences(of: #""model_id":"eleven_v4_turbo""#, with: #""model_id":"eleven_multilingual_v2""#)
        XCTAssertNotEqual(stored, shared.voice)
        let reads = LockedTestValue(0)
        let writes = DeferredRequests()
        let store = ServerSettingsStore(client: deferredClient { request in
            guard request.request.httpMethod == "GET" else { _ = writes.append(request); return }
            reads.value += 1
            request.complete(withJSON: reads.value == 1 ? shared.voice : stored)
        })
        await store.loadSpeechVoice()
        let write = store.setSpeechModel("eleven_multilingual_v2")
        try await answerLastWrite(writes, failing: URLError(.timedOut))
        await write.value
        XCTAssertEqual(store.speechVoice?.modelId, "eleven_multilingual_v2", "The reread shows the write was stored")
        XCTAssertEqual(writes.count, 1, "An unknown write is never replayed")
        XCTAssertEqual(reads.value, 2)
    }

    func testVoiceSearchPagesAndSendsItsFilters() async throws {
        let shared = try exchange()
        let requests = LockedTestValue([URLComponents]())
        let picker = SpeechVoicePicker(client: deferredClient { request in
            requests.value.append(URLComponents(url: request.request.url!, resolvingAgainstBaseURL: false)!)
            let last = shared.voices.replacingOccurrences(of: #""next_page":"2""#, with: #""next_page":null"#)
                .replacingOccurrences(of: "synthetic-voice-", with: "synthetic-library-voice-")
            request.complete(withJSON: request.request.url?.query?.contains("page=2") == true ? last : shared.voices)
        })
        picker.source = .library
        picker.gender = "female"
        picker.searchText = "  calm "
        await picker.load()
        XCTAssertEqual(picker.voices.map(\.voiceId), ["synthetic-voice-1", "synthetic-voice-2"])
        XCTAssertTrue(picker.isFiltered)
        await picker.loadMore()
        XCTAssertEqual(picker.voices.count, 4, "The next page joins the list")
        XCTAssertNil(picker.nextPage)
        await picker.loadMore()
        XCTAssertEqual(requests.value.count, 2, "The last page asks for no more")
        XCTAssertEqual(requests.value.map(\.path), ["/api/speech/voices", "/api/speech/voices"])
        XCTAssertEqual(requests.value.map { Dictionary(uniqueKeysWithValues: ($0.queryItems ?? []).map { ($0.name, $0.value ?? "") }) }, [
            ["source": "library", "gender": "female", "query": "calm"],
            ["source": "library", "gender": "female", "query": "calm", "page": "2"],
        ])
    }

    func testPreviewsPlayOneAtATimeAndTheSampleSpeaksThroughTheServer() async throws {
        let shared = try exchange()
        let page = try APIClient.responseDecoder().decode(SpeechVoicesPage.self, from: Data(shared.voices.utf8))
        let rachel = try XCTUnwrap(page.voices.first)
        let downloads = LockedTestValue([URL]())
        var players: [SpyListenAudioPlayer] = []
        var refusesToPlay = false
        let session = SpyListenAudioSession()
        let audition = SpeechAudition(makePlayer: { _ in
            let player = SpyListenAudioPlayer()
            player.playResult = !refusesToPlay
            players.append(player)
            return player
        }, session: session, download: { url in downloads.value.append(url); return Data("preview".utf8) })

        await audition.togglePreview(rachel).value
        XCTAssertEqual(audition.playing, .preview(voiceID: rachel.voiceId))
        XCTAssertEqual(downloads.value, [rachel.previewUrl])
        XCTAssertEqual(players.first?.playCount, 1)

        let ttsPaths = LockedTestValue([String]())
        let client = deferredClient { request in
            ttsPaths.value.append(request.request.url?.path ?? "")
            request.complete(withJSON: "audio")
        }
        await audition.toggleSample("Hello", client: client).value
        XCTAssertEqual(players.first?.stopCount, 1, "Starting the sample stops the preview")
        XCTAssertEqual(audition.playing, .sample)
        XCTAssertEqual(ttsPaths.value, ["/api/tts"])

        players.last?.finishPlayback()
        XCTAssertNil(audition.playing, "A clip that ends clears the playing mark")
        await audition.togglePreview(rachel).value
        await audition.togglePreview(rachel).value
        XCTAssertNil(audition.playing, "Pressing the playing preview again stops it")
        XCTAssertEqual(players.count, 3)
        XCTAssertEqual(session.activateCount, 3)

        refusesToPlay = true
        await audition.togglePreview(rachel).value
        XCTAssertNil(audition.playing, "A clip the player refuses is not marked playing")
        XCTAssertNotNil(audition.errorMessage, "A clip the player refuses says so")
    }

    /// `/api/tts` speaks the stored voice, so a sample started while a choice is saving waits for the save.
    func testTheSampleWaitsForAVoiceChoiceStillSaving() async throws {
        let shared = try exchange()
        let writes = DeferredRequests()
        let store = ServerSettingsStore(client: deferredClient { request in
            if request.request.httpMethod == "GET" { request.complete(withJSON: shared.voice) } else { _ = writes.append(request) }
        })
        await store.loadSpeechVoice()
        let save = store.setSpeechModel("eleven_multilingual_v2")
        let events = LockedTestValue([String]())
        let audition = SpeechAudition(makePlayer: { _ in SpyListenAudioPlayer() }, session: SpyListenAudioSession(),
                                      download: { _ in Data() })
        let sample = audition.toggleSample("Hello", client: deferredClient { request in
            events.value.append("tts")
            request.complete(withJSON: "audio")
        }, after: {
            await store.settleWrites()
            events.value.append("settled")
        })
        try await waitUntil { writes.count == 1 }
        events.value.append("answered")
        try await answerLastWrite(writes, with: shared.voice)
        await save.value
        await sample.value
        XCTAssertEqual(events.value, ["answered", "settled", "tts"], "The sample is asked for only once the choice is stored")
        XCTAssertEqual(audition.playing, .sample)
    }

    @discardableResult
    private func answerLastWrite(_ writes: DeferredRequests, with json: String = "", status: Int = 200,
                                 failing error: Error? = nil) async throws -> DeferredMockURLProtocol {
        let expected = answered + 1
        try await waitUntil { writes.count >= expected }
        let request = writes.request(at: expected - 1)
        answered = expected
        if let error { request.fail(with: error) } else { request.complete(withJSON: json, statusCode: status) }
        return request
    }

    private var answered = 0
}
