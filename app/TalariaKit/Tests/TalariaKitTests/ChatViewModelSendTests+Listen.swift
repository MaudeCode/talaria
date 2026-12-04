import XCTest
import AVFoundation
import ImageIO
import SwiftData
import UniformTypeIdentifiers
@testable import TalariaKit

@MainActor
extension ChatViewModelSendTests {
    @MainActor
    func testListenActivatesAudioSessionOnlyOnceOnDeviceSpeechIsReady() async throws {
        let recorder = ListenCallRecorder()
        let speech = SpyOnDeviceSpeech(recorder: recorder)
        let audioSession = SpyListenAudioSession(recorder: recorder)
        let viewModel = try makeViewModel(
            renderOnDeviceSpeech: speech.render,
            listenAudioSession: audioSession,
            listenAudioPlayerFactory: { _ in SpyListenAudioPlayer() }
        ) { request in
            Self.ttsUnavailableResponse(for: request)
        }

        viewModel.toggleListening(to: try listenContext("Out loud, please.", id: "assistant-2"))
        // Regression (review on #35): the tap itself must NOT activate the session —
        // a slow `/api/tts` fetch would otherwise silence other audio while Talaria
        // has nothing to play. Activation belongs to the moment playback starts.
        XCTAssertEqual(audioSession.activateCount, 0)
        await viewModel.listenPreparationTask?.value

        XCTAssertEqual(audioSession.activateCount, 1)
        XCTAssertEqual(speech.spokenStrings, ["Out loud, please."])
        // One interleaved timeline shared by both spies (review on #332): the session is
        // activated only after the on-device render, never held while it runs.
        let renderIndex = try XCTUnwrap(recorder.events.firstIndex(of: "render"))
        let activateIndex = try XCTUnwrap(recorder.events.firstIndex(of: "activate"))
        XCTAssertLessThan(renderIndex, activateIndex)
    }

    @MainActor
    func testStaleCompletionAfterSwitchingMessagesKeepsNewListenActive() async throws {
        let firstPlayer = SpyListenAudioPlayer()
        let secondPlayer = SpyListenAudioPlayer()
        var players = [firstPlayer, secondPlayer]
        let audioSession = SpyListenAudioSession()
        let viewModel = try makeViewModel(
            listenAudioSession: audioSession,
            listenAudioPlayerFactory: { _ in players.removeFirst() }
        ) { request in
            Self.ttsUnavailableResponse(for: request)
        }

        viewModel.toggleListening(to: try listenContext("First message.", id: "assistant-A"))
        await viewModel.listenPreparationTask?.value
        viewModel.toggleListening(to: try listenContext("Second message.", id: "assistant-B"))
        await viewModel.listenPreparationTask?.value
        XCTAssertEqual(viewModel.listeningMessageID, "assistant-B")
        let deactivationsBeforeStaleCallback = audioSession.deactivateCount

        // A's finish arrives late, after B started. It must not clear B or release the session.
        firstPlayer.finishPlayback()
        XCTAssertEqual(viewModel.listeningMessageID, "assistant-B")
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
        XCTAssertEqual(audioSession.deactivateCount, deactivationsBeforeStaleCallback)

        // B's own natural finish tears down cleanly.
        secondPlayer.finishPlayback()
        XCTAssertNil(viewModel.listeningMessageID)
        XCTAssertFalse(viewModel.showsListenPlaybackBar)
        XCTAssertEqual(audioSession.deactivateCount, deactivationsBeforeStaleCallback + 1)
    }

    @MainActor
    func testStoppingListeningReleasesAudioSession() async throws {
        let audioSession = SpyListenAudioSession()
        let player = SpyListenAudioPlayer()
        let viewModel = try makeViewModel(
            listenAudioSession: audioSession,
            listenAudioPlayerFactory: { _ in player }
        ) { request in
            Self.ttsUnavailableResponse(for: request)
        }

        viewModel.toggleListening(to: try listenContext("Stop me cleanly.", id: "assistant-3"))
        await viewModel.listenPreparationTask?.value
        let deactivationsAfterStart = audioSession.deactivateCount

        viewModel.stopListening()

        XCTAssertEqual(player.stopCount, 1)
        XCTAssertEqual(audioSession.deactivateCount, deactivationsAfterStart + 1)
        XCTAssertNil(viewModel.listeningMessageID)
    }

    /// Closing a chat stops Listen; one that never played must leave the shared session alone, since
    /// deactivating it is a blocking main-thread call to the audio server that held a switched-to chat's
    /// transcript load past a hosted test's wait on a slow runner (TAL-1549).
    @MainActor
    func testStoppingListenThatNeverPlayedLeavesAudioSessionAlone() throws {
        let audioSession = SpyListenAudioSession()
        let viewModel = try makeViewModel(listenAudioSession: audioSession) { request in
            XCTFail("Stopping Listen should not request \(request.url?.path ?? "")")
            return apiTestJSONResponse("{}", for: request)
        }

        viewModel.stopListening()

        XCTAssertEqual(audioSession.deactivateCount, 0)
    }

    @MainActor
    func testListenPrefersServerTTSAndPlaysReturnedAudio() async throws {
        let audioSession = SpyListenAudioSession()
        let remoteControlCenter = SpyListenRemoteControlCenter()
        let userDefaults = UserDefaults.ephemeral("ChatViewModelSendTests")
        let player = SpyListenAudioPlayer()
        player.duration = 83
        var receivedAudioData: [Data] = []
        let speech = SpyOnDeviceSpeech()
        let serverAudio = Data([0xFF, 0xF3, 0x18, 0xC4])
        let viewModel = try makeViewModel(
            renderOnDeviceSpeech: speech.render,
            listenAudioSession: audioSession,
            listenRemoteControlCenter: remoteControlCenter,
            listenAudioPlayerFactory: { data in
                receivedAudioData.append(data)
                return player
            },
            userDefaults: userDefaults
        ) { request in
            XCTAssertEqual(request.url?.path, "/api/tts")
            guard let body = apiTestBodyData(from: request),
                  let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
                XCTFail("Missing TTS request body")
                throw URLError(.badServerResponse)
            }
            XCTAssertEqual(json["text"] as? String, "Neural, please.")
            XCTAssertEqual(json["voice"] as? String, ServerTTSPolicy.defaultVoice)
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "audio/mpeg"]
            )!
            return (response, serverAudio)
        }
        let context = try XCTUnwrap(MessageActionContext(
            message: ChatMessage(
                role: "assistant",
                content: "Neural, please.",
                timestamp: 1_770_000_020,
                messageId: "assistant-20"
            ),
            visibleIndex: 0,
            messagesOffset: 0
        ))

        viewModel.toggleListening(to: context)
        XCTAssertTrue(viewModel.showsListenPlaybackBar)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .loading)
        // Regression (review on #35): no session activation while the fetch is in
        // flight — only once decoded server audio is about to play.
        XCTAssertEqual(audioSession.activateCount, 0)
        await viewModel.listenPreparationTask?.value

        // Server audio plays; the on-device voice is never touched.
        XCTAssertEqual(receivedAudioData, [serverAudio])
        XCTAssertEqual(player.prepareToPlayCount, 1)
        XCTAssertEqual(player.playCount, 1)
        XCTAssertEqual(player.rate, Float(1))
        XCTAssertEqual(speech.spokenStrings, [])
        XCTAssertEqual(viewModel.listeningMessageID, "assistant-20")
        XCTAssertTrue(viewModel.showsListenPlaybackBar)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
        XCTAssertEqual(viewModel.listenPlaybackDuration, 83)
        XCTAssertEqual(audioSession.activateCount, 1)
        XCTAssertEqual(remoteControlCenter.configureCount, 1)
        XCTAssertEqual(remoteControlCenter.snapshots.last, ListenNowPlayingSnapshot(
            title: "Talaria response 1",
            duration: 83,
            elapsedTime: 0,
            speed: .normal,
            isPlaying: true
        ))

        // Natural finish tears listen state down and releases the session. The
        // defensive stopListening() at the start of toggleListening also
        // deactivates once, so assert the finish-driven delta, not a total.
        let deactivationsBeforeFinish = audioSession.deactivateCount
        player.finishPlayback()
        XCTAssertNil(viewModel.listeningMessageID)
        XCTAssertFalse(viewModel.showsListenPlaybackBar)
        XCTAssertGreaterThan(audioSession.deactivateCount, deactivationsBeforeFinish)
    }

    @MainActor
    func testListenPlaybackCanPauseResumeSeekAndUseRemoteCommands() async throws {
        let player = SpyListenAudioPlayer()
        player.duration = 120
        let remoteControlCenter = SpyListenRemoteControlCenter()
        let viewModel = try makeViewModel(
            listenRemoteControlCenter: remoteControlCenter,
            listenAudioPlayerFactory: { _ in player }
        ) { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "audio/mpeg"]
            )!
            return (response, Data([0xFF, 0xF3]))
        }
        let context = try XCTUnwrap(MessageActionContext(
            message: ChatMessage(
                role: "assistant",
                content: "Give me controls.",
                timestamp: 1_770_000_025,
                messageId: "assistant-25"
            ),
            visibleIndex: 0,
            messagesOffset: 0
        ))

        viewModel.toggleListening(to: context)
        await viewModel.listenPreparationTask?.value

        remoteControlCenter.firePause()
        XCTAssertEqual(player.pauseCount, 1)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .paused)
        XCTAssertFalse(try XCTUnwrap(remoteControlCenter.snapshots.last).isPlaying)

        remoteControlCenter.firePlay()
        XCTAssertEqual(player.playCount, 2)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
        XCTAssertTrue(try XCTUnwrap(remoteControlCenter.snapshots.last).isPlaying)

        remoteControlCenter.fireChangePlaybackPosition(37)
        XCTAssertEqual(player.currentTime, 37)
        XCTAssertEqual(viewModel.listenPlaybackElapsedTime, 37)

        viewModel.toggleListenPlaybackPlayPause()
        XCTAssertEqual(player.pauseCount, 2)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .paused)

        remoteControlCenter.fireTogglePlayPause()
        XCTAssertEqual(player.playCount, 3)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
    }

    @MainActor
    func testListenPlaybackResyncsProgressWhenSceneBecomesActive() async throws {
        let player = SpyListenAudioPlayer()
        player.duration = 90
        let remoteControlCenter = SpyListenRemoteControlCenter()
        let viewModel = try makeViewModel(
            listenRemoteControlCenter: remoteControlCenter,
            listenAudioPlayerFactory: { _ in player }
        ) { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "audio/mpeg"]
            )!
            return (response, Data([0xFF, 0xF3]))
        }
        let context = try XCTUnwrap(MessageActionContext(
            message: ChatMessage(
                role: "assistant",
                content: "Keep progress honest.",
                timestamp: 1_770_000_026,
                messageId: "assistant-26"
            ),
            visibleIndex: 0,
            messagesOffset: 0
        ))

        viewModel.toggleListening(to: context)
        await viewModel.listenPreparationTask?.value
        XCTAssertEqual(viewModel.listenPlaybackElapsedTime, 0)
        let nowPlayingUpdatesAfterStart = remoteControlCenter.snapshots.count

        // Simulates background audio advancing while the foreground UI timer is not
        // firing. Returning to the scene must pull the latest player time into the bar.
        player.currentTime = 42
        viewModel.refreshListenPlaybackProgressAfterSceneActivation()

        XCTAssertEqual(viewModel.listenPlaybackElapsedTime, 42)
        XCTAssertEqual(viewModel.listenPlaybackDisplayTime, 42)
        XCTAssertEqual(remoteControlCenter.snapshots.count, nowPlayingUpdatesAfterStart)
    }

    @MainActor
    func testListenPlaybackSeekAndSpeedPersist() async throws {
        let userDefaults = UserDefaults.ephemeral("ChatViewModelSendTests")
        let player = SpyListenAudioPlayer()
        player.duration = 120
        let viewModel = try makeViewModel(
            listenAudioPlayerFactory: { _ in player },
            userDefaults: userDefaults
        ) { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "audio/mpeg"]
            )!
            return (response, Data([0xFF, 0xF3]))
        }
        let context = try XCTUnwrap(MessageActionContext(
            message: ChatMessage(
                role: "assistant",
                content: "Remember my speed.",
                timestamp: 1_770_000_026,
                messageId: "assistant-26"
            ),
            visibleIndex: 0,
            messagesOffset: 0
        ))

        viewModel.toggleListening(to: context)
        await viewModel.listenPreparationTask?.value

        viewModel.scrubListenPlayback(to: 64)
        XCTAssertEqual(viewModel.listenPlaybackDisplayTime, 64)
        XCTAssertEqual(player.currentTime, 0)

        viewModel.setListenPlaybackScrubbing(false)
        XCTAssertEqual(player.currentTime, 64)
        XCTAssertEqual(viewModel.listenPlaybackElapsedTime, 64)
        XCTAssertNil(viewModel.listenPlaybackScrubTime)

        viewModel.setListenPlaybackSpeed(.oneAndHalf)
        XCTAssertEqual(player.rate, Float(1.5))
        XCTAssertEqual(userDefaults.double(forKey: ListenPlaybackSpeed.storageKey), 1.5)
        // Ends the speed change's pending Now Playing refresh with the test.
        viewModel.stopListening()

        let reloadedViewModel = try makeViewModel(userDefaults: userDefaults) { request in
            XCTFail("Reading stored playback speed should not hit \(request.url?.path ?? "unknown path")")
            throw URLError(.badServerResponse)
        }
        XCTAssertEqual(reloadedViewModel.listenPlaybackSpeed, .oneAndHalf)
    }

    @MainActor
    func testStartingListenOnDifferentMessageStopsCurrentServerAudio() async throws {
        let firstPlayer = SpyListenAudioPlayer()
        let secondPlayer = SpyListenAudioPlayer()
        var players = [firstPlayer, secondPlayer]
        let viewModel = try makeViewModel(
            listenAudioPlayerFactory: { _ in
                players.removeFirst()
            }
        ) { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "audio/mpeg"]
            )!
            return (response, Data([0xFF, 0xF3]))
        }
        func makeContext(_ id: String, text: String, visibleIndex: Int) throws -> MessageActionContext {
            try XCTUnwrap(MessageActionContext(
                message: ChatMessage(role: "assistant", content: text, timestamp: 1_770_000_030, messageId: id),
                visibleIndex: visibleIndex,
                messagesOffset: 0
            ))
        }

        viewModel.toggleListening(to: try makeContext("assistant-30", text: "First audio.", visibleIndex: 0))
        await viewModel.listenPreparationTask?.value
        viewModel.toggleListening(to: try makeContext("assistant-31", text: "Second audio.", visibleIndex: 1))
        await viewModel.listenPreparationTask?.value

        XCTAssertEqual(firstPlayer.stopCount, 1)
        XCTAssertEqual(secondPlayer.playCount, 1)
        XCTAssertEqual(viewModel.listeningMessageID, "assistant-31")
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
    }

    @MainActor
    func testListenFallsBackToTheDeviceVoiceSilentlyWhenServerTTSFails() async throws {
        let speech = SpyOnDeviceSpeech()
        var playedAudio: [Data] = []
        let viewModel = try makeViewModel(
            renderOnDeviceSpeech: speech.render,
            listenAudioPlayerFactory: { data in
                playedAudio.append(data)
                return SpyListenAudioPlayer()
            }
        ) { request in
            // A raw 429 from the ~2 s rate limit must never surface to the user.
            let response = HTTPURLResponse(url: request.url!, statusCode: 429, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (response, Data(#"{"error": "rate limit exceeded — please wait"}"#.utf8))
        }

        viewModel.toggleListening(to: try listenContext("Fall back quietly.", id: "assistant-21"))
        await viewModel.listenPreparationTask?.value

        XCTAssertEqual(speech.spokenStrings, ["Fall back quietly."])
        XCTAssertEqual(playedAudio, [SpyOnDeviceSpeech.audio])
        XCTAssertEqual(viewModel.listeningMessageID, "assistant-21")
        // Silent fallback: no error alert for the user (#15).
        XCTAssertNil(viewModel.messageActionErrorMessage)
    }

    @MainActor
    func testListenFallsBackToTheDeviceVoiceWhenServerAudioIsUndecodable() async throws {
        let speech = SpyOnDeviceSpeech()
        let player = SpyListenAudioPlayer()
        let viewModel = try makeViewModel(
            renderOnDeviceSpeech: speech.render,
            listenAudioPlayerFactory: { data in
                guard data == SpyOnDeviceSpeech.audio else { throw URLError(.cannotDecodeContentData) }
                return player
            }
        ) { request in
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "audio/mpeg"])!
            return (response, Data("not really audio".utf8))
        }

        viewModel.toggleListening(to: try listenContext("Bad bytes, good fallback.", id: "assistant-22"))
        await viewModel.listenPreparationTask?.value

        XCTAssertEqual(speech.spokenStrings, ["Bad bytes, good fallback."])
        XCTAssertEqual(player.playCount, 1)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
        XCTAssertNil(viewModel.messageActionErrorMessage)
    }

    /// Server audio whose player won't start hands the session back before the device voice renders, and the
    /// loading bar never shows the failed audio's length.
    @MainActor
    func testServerAudioThatWontPlayReleasesTheSessionBeforeTheDeviceVoice() async throws {
        let recorder = ListenCallRecorder()
        let speech = SpyOnDeviceSpeech(recorder: recorder)
        let audioSession = SpyListenAudioSession(recorder: recorder)
        let serverPlayer = SpyListenAudioPlayer()
        serverPlayer.playResult = false
        serverPlayer.duration = 999
        let devicePlayer = SpyListenAudioPlayer()
        devicePlayer.duration = 42
        weak var model: ChatViewModel?
        var durationWhileRendering: TimeInterval?
        let viewModel = try makeViewModel(
            renderOnDeviceSpeech: { text in
                durationWhileRendering = model?.listenPlaybackDuration
                return try await speech.render(text)
            },
            listenAudioSession: audioSession,
            listenAudioPlayerFactory: { $0 == SpyOnDeviceSpeech.audio ? devicePlayer : serverPlayer }
        ) { request in
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "audio/mpeg"])!
            return (response, Data([0xFF, 0xF3]))
        }
        model = viewModel

        viewModel.toggleListening(to: try listenContext("Won't play.", id: "assistant-wont-play"))
        await viewModel.listenPreparationTask?.value

        XCTAssertEqual(recorder.events, ["activate", "deactivate", "render", "activate"])
        XCTAssertEqual(durationWhileRendering, 0)
        XCTAssertEqual(devicePlayer.playCount, 1)
        XCTAssertEqual(viewModel.listenPlaybackDuration, 42)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
    }

    /// A device voice that fails to render ends Listen quietly without ever taking the audio session.
    @MainActor
    func testADeviceVoiceThatFailsToRenderEndsListenWithoutTheSession() async throws {
        let speech = SpyOnDeviceSpeech()
        speech.failure = CocoaError(.fileNoSuchFile)
        let audioSession = SpyListenAudioSession()
        let viewModel = try makeViewModel(
            renderOnDeviceSpeech: speech.render,
            listenAudioSession: audioSession,
            listenAudioPlayerFactory: { _ in
                XCTFail("A failed render must not create a player")
                return SpyListenAudioPlayer()
            }
        ) { request in
            Self.ttsUnavailableResponse(for: request)
        }

        viewModel.toggleListening(to: try listenContext("Nothing to say.", id: "assistant-render-fails"))
        await viewModel.listenPreparationTask?.value

        XCTAssertNil(viewModel.listeningMessageID)
        XCTAssertFalse(viewModel.showsListenPlaybackBar)
        XCTAssertEqual(audioSession.activateCount, 0)
        XCTAssertEqual(audioSession.deactivateCount, 0)
    }

    @MainActor
    func testStoppingWhileTheDeviceVoiceRendersPlaysNothing() async throws {
        let speech = SpyOnDeviceSpeech()
        let rendering = expectation(description: "on-device render started")
        var release: CheckedContinuation<Void, Never>?
        speech.hold = { await withCheckedContinuation { release = $0; rendering.fulfill() } }
        let audioSession = SpyListenAudioSession()
        let viewModel = try makeViewModel(
            renderOnDeviceSpeech: speech.render,
            listenAudioSession: audioSession,
            listenAudioPlayerFactory: { _ in
                XCTFail("A stopped Listen must not create a player")
                return SpyListenAudioPlayer()
            }
        ) { request in
            Self.ttsUnavailableResponse(for: request)
        }

        viewModel.toggleListening(to: try listenContext("Stop mid-render.", id: "assistant-render"))
        let pending = viewModel.listenPreparationTask
        await fulfillment(of: [rendering], timeout: 10)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .loading)
        viewModel.stopListening()
        release?.resume()
        await pending?.value

        XCTAssertEqual(audioSession.activateCount, 0)
        XCTAssertNil(viewModel.listeningMessageID)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .idle)
    }

    /// Switching messages while the first reply still renders plays only the second.
    @MainActor
    func testSwitchingMessagesWhileTheDeviceVoiceRendersPlaysOnlyTheNewMessage() async throws {
        let firstSpeech = SpyOnDeviceSpeech()
        let rendering = expectation(description: "first render started")
        var release: CheckedContinuation<Void, Never>?
        firstSpeech.hold = { await withCheckedContinuation { release = $0; rendering.fulfill() } }
        let secondSpeech = SpyOnDeviceSpeech()
        var renders = 0
        var playedAudio = 0
        let viewModel = try makeViewModel(
            renderOnDeviceSpeech: { text in
                renders += 1
                return try await (renders == 1 ? firstSpeech : secondSpeech).render(text)
            },
            listenAudioPlayerFactory: { _ in
                playedAudio += 1
                return SpyListenAudioPlayer()
            }
        ) { request in
            Self.ttsUnavailableResponse(for: request)
        }

        viewModel.toggleListening(to: try listenContext("First.", id: "assistant-first"))
        let first = viewModel.listenPreparationTask
        await fulfillment(of: [rendering], timeout: 10)
        viewModel.toggleListening(to: try listenContext("Second.", id: "assistant-second"))
        await viewModel.listenPreparationTask?.value
        release?.resume()
        await first?.value

        XCTAssertEqual(secondSpeech.spokenStrings, ["Second."])
        XCTAssertEqual(playedAudio, 1)
        XCTAssertEqual(viewModel.listeningMessageID, "assistant-second")
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
    }

    @MainActor
    func testListenOverServerLimitSkipsServerTTSEntirely() async throws {
        let speech = SpyOnDeviceSpeech()
        let viewModel = try makeViewModel(
            renderOnDeviceSpeech: speech.render,
            listenAudioPlayerFactory: { _ in SpyListenAudioPlayer() }
        ) { request in
            XCTFail("A script over the 5000-char cap must not hit /api/tts.")
            return apiTestJSONResponse("{}", for: request)
        }
        let longText = String(repeating: "a", count: ServerTTSPolicy.maximumTextLength + 1)

        viewModel.toggleListening(to: try listenContext(longText, id: "assistant-23"))
        await viewModel.listenPreparationTask?.value

        // A script over the cap goes straight to the device voice, still with its controls.
        XCTAssertEqual(speech.spokenStrings, [longText])
        XCTAssertEqual(viewModel.listeningMessageID, "assistant-23")
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
    }

    @MainActor
    func testSecondTapWhileFetchingServerAudioStopsInsteadOfRestarting() async throws {
        let speech = SpyOnDeviceSpeech()
        var playerFactoryCalls = 0
        var ttsRequests = 0
        let viewModel = try makeViewModel(
            renderOnDeviceSpeech: speech.render,
            listenAudioPlayerFactory: { _ in
                playerFactoryCalls += 1
                return SpyListenAudioPlayer()
            }
        ) { request in
            ttsRequests += 1
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "audio/mpeg"])!
            return (response, Data([0xFF, 0xF3]))
        }
        let context = try listenContext("Tap tap.", id: "assistant-24")

        viewModel.toggleListening(to: context)
        let firstFetch = viewModel.listenPreparationTask
        // Second tap lands while the server fetch is still in flight: it must act
        // as "Stop Listening", not queue a second /api/tts call (#15 double-tap).
        viewModel.toggleListening(to: context)

        XCTAssertNil(viewModel.listeningMessageID)
        XCTAssertNil(viewModel.listenPreparationTask)

        // Even if the first response completes after the stop, its stale request
        // ID must not start playback or speech.
        await firstFetch?.value
        XCTAssertEqual(playerFactoryCalls, 0)
        XCTAssertTrue(speech.spokenStrings.isEmpty)
        XCTAssertNil(viewModel.listeningMessageID)
        XCTAssertLessThanOrEqual(ttsRequests, 1)
    }

    func testServerTTSPolicyRoutesByServerTextCap() {
        XCTAssertTrue(ServerTTSPolicy.shouldUseServerTTS(for: String(repeating: "a", count: 5000)))
        XCTAssertFalse(ServerTTSPolicy.shouldUseServerTTS(for: String(repeating: "a", count: 5001)))
        XCTAssertEqual(ServerTTSPolicy.defaultVoice, "en-US-AriaNeural")
    }
}

@MainActor
extension ChatViewModelSendTests {
    /// TAL-906: a message whose server script says nothing (only code or paths) is not spoken.
    func testListenWithAnEmptyServerScriptSpeaksNothing() async throws {
        let speech = SpyOnDeviceSpeech()
        let viewModel = try makeViewModel(renderOnDeviceSpeech: speech.render, spokenText: { _ in "" }) { request in
            XCTFail("An empty script must not reach \(request.url?.path ?? "")")
            return Self.ttsUnavailableResponse(for: request)
        }
        let context = try XCTUnwrap(MessageActionContext(
            message: ChatMessage(role: "assistant", content: "```\nls /tmp\n```", timestamp: 1_770_000_091, messageId: "assistant-91"),
            visibleIndex: 0,
            messagesOffset: 0
        ))

        viewModel.toggleListening(to: context)
        await viewModel.listenPreparationTask?.value

        XCTAssertEqual(speech.spokenStrings, [])
        XCTAssertNil(viewModel.listeningMessageID)
        XCTAssertFalse(viewModel.showsListenPlaybackBar)
        XCTAssertNotNil(viewModel.messageActionErrorMessage)
    }

    /// TAL-906: Listen speaks the server's read-aloud script on both engines; the App strips nothing itself.
    func testListenSpeaksTheServerSpokenTextOnServerAndOnDeviceEngines() async throws {
        let exchange = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("speech-prepare")) as? [String: [String: String]])
        let message = try XCTUnwrap(exchange["request"]?["text"])
        let spoken = try XCTUnwrap(exchange["response"]?["spoken_text"])
        let speech = SpyOnDeviceSpeech()
        var paths: [String] = []
        let viewModel = try makeViewModel(renderOnDeviceSpeech: speech.render, spokenText: nil) { request in
            paths.append(request.url?.path ?? "")
            let text = try apiTestJSONBody(from: request)["text"] as? String
            switch request.url?.path {
            case "/api/speech/prepare":
                XCTAssertEqual(text, message)
                return apiTestJSONResponse(String(decoding: try JSONSerialization.data(withJSONObject: exchange["response"] ?? [:]), as: UTF8.self), for: request)
            default:
                XCTAssertEqual(text, spoken)
                return Self.ttsUnavailableResponse(for: request)
            }
        }
        let context = try XCTUnwrap(MessageActionContext(
            message: ChatMessage(role: "assistant", content: message, timestamp: 1_770_000_090, messageId: "assistant-90"),
            visibleIndex: 0,
            messagesOffset: 0
        ))

        viewModel.toggleListening(to: context)
        await viewModel.listenPreparationTask?.value

        XCTAssertEqual(paths, ["/api/speech/prepare", "/api/tts"])
        XCTAssertEqual(speech.spokenStrings, [spoken])
    }
}

@MainActor
extension ChatViewModelSendTests {
    /// TAL-1619: when server speech fails, the device voice keeps the playback bar and the Lock Screen controls.
    func testListenFallbackToTheDeviceVoiceKeepsPlaybackControls() async throws {
        let remoteControlCenter = SpyListenRemoteControlCenter()
        let viewModel = try makeViewModel(
            listenRemoteControlCenter: remoteControlCenter,
            listenAudioPlayerFactory: { _ in SpyListenAudioPlayer() }
        ) { request in
            Self.ttsUnavailableResponse(for: request)
        }

        viewModel.toggleListening(to: try listenContext("Keep my controls.", id: "assistant-fallback"))
        await viewModel.listenPreparationTask?.value

        XCTAssertTrue(viewModel.showsListenPlaybackBar, "The device voice played without the playback bar")
        XCTAssertEqual(viewModel.listenPlaybackPhase, .playing)
        XCTAssertEqual(remoteControlCenter.configureCount, 1, "The device voice played without Lock Screen controls")
        XCTAssertEqual(remoteControlCenter.snapshots.last?.isPlaying, true)
    }

    /// TAL-1619: iOS reports Now Playing as stopped just after a mid-play rate change, so Listen sends it again
    /// once that settles.
    func testChangingSpeedWhilePlayingSendsNowPlayingAgainOnceItSettles() async throws {
        let remoteControlCenter = SpyListenRemoteControlCenter()
        let viewModel = try playingServerListen(remoteControlCenter: remoteControlCenter)
        let clock = ManualTestClock()
        viewModel.listenClock = clock
        viewModel.toggleListening(to: try listenContext("Faster, please.", id: "assistant-speed"))
        await viewModel.listenPreparationTask?.value

        viewModel.setListenPlaybackSpeed(.oneAndHalf)
        let refresh = try XCTUnwrap(viewModel.listenNowPlayingRefreshTask, "A speed change sent Now Playing only once")
        let sentAtChange = remoteControlCenter.snapshots.count
        try await waitUntil { clock.sleeperCount == 1 }
        await clock.advance(by: .seconds(1))
        await refresh.value

        XCTAssertEqual(remoteControlCenter.snapshots.count, sentAtChange + 1)
        XCTAssertEqual(remoteControlCenter.snapshots.last?.isPlaying, true)
        XCTAssertEqual(remoteControlCenter.snapshots.last?.speed, .oneAndHalf)
    }

    /// The refresh sends the player's current state: a reply paused before it settles stays paused.
    func testTheSpeedChangeRefreshKeepsAPausedReplyPaused() async throws {
        let remoteControlCenter = SpyListenRemoteControlCenter()
        let viewModel = try playingServerListen(remoteControlCenter: remoteControlCenter)
        let clock = ManualTestClock()
        viewModel.listenClock = clock
        viewModel.toggleListening(to: try listenContext("Then pause.", id: "assistant-speed-pause"))
        await viewModel.listenPreparationTask?.value

        viewModel.setListenPlaybackSpeed(.double)
        let refresh = try XCTUnwrap(viewModel.listenNowPlayingRefreshTask)
        viewModel.toggleListenPlaybackPlayPause()
        try await waitUntil { clock.sleeperCount == 1 }
        await clock.advance(by: .seconds(1))
        await refresh.value

        XCTAssertEqual(remoteControlCenter.snapshots.last?.isPlaying, false)
        XCTAssertEqual(viewModel.listenPlaybackPhase, .paused)
    }

    /// Stopping drops the pending refresh, so Now Playing never comes back for a reply that ended.
    func testStoppingCancelsThePendingNowPlayingRefresh() async throws {
        let remoteControlCenter = SpyListenRemoteControlCenter()
        let viewModel = try playingServerListen(remoteControlCenter: remoteControlCenter)
        let clock = ManualTestClock()
        viewModel.listenClock = clock
        viewModel.toggleListening(to: try listenContext("Then stop.", id: "assistant-speed-stop"))
        await viewModel.listenPreparationTask?.value

        viewModel.setListenPlaybackSpeed(.double)
        let refresh = try XCTUnwrap(viewModel.listenNowPlayingRefreshTask)
        viewModel.stopListening()
        await refresh.value

        XCTAssertNil(viewModel.listenNowPlayingRefreshTask)
        XCTAssertEqual(clock.sleeperCount, 0)
        XCTAssertEqual(remoteControlCenter.snapshots, [])
    }

    func listenContext(_ text: String, id: String, visibleIndex: Int = 0) throws -> MessageActionContext {
        try XCTUnwrap(MessageActionContext(
            message: ChatMessage(role: "assistant", content: text, timestamp: 1_770_000_100, messageId: id),
            visibleIndex: visibleIndex,
            messagesOffset: 0
        ))
    }

    /// A chat whose server speech plays through `player`.
    func playingServerListen(
        player: SpyListenAudioPlayer = SpyListenAudioPlayer(),
        audioSession: SpyListenAudioSession = SpyListenAudioSession(),
        remoteControlCenter: SpyListenRemoteControlCenter = SpyListenRemoteControlCenter()
    ) throws -> ChatViewModel {
        try makeViewModel(
            listenAudioSession: audioSession,
            listenRemoteControlCenter: remoteControlCenter,
            listenAudioPlayerFactory: { _ in player }
        ) { request in
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "audio/mpeg"])!
            return (response, Data([0xFF, 0xF3]))
        }
    }
}

@MainActor
final class OnDeviceSpeechTests: XCTestCase {
    /// An iPhone voice that writes Float32 ends on a one-frame buffer, not an empty one; waiting for an empty one left
    /// Listen loading forever on the phone (TAL-1619).
    func testAOneFrameFloatBufferEndsTheRender() throws {
        let float = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 22_050, channels: 1, interleaved: false))
        let int16 = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 22_050, channels: 1, interleaved: false))
        func buffer(_ format: AVAudioFormat, frames: AVAudioFrameCount) throws -> AVAudioPCMBuffer {
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: max(frames, 1)))
            buffer.frameLength = frames
            return buffer
        }

        XCTAssertTrue(OnDeviceSpeech.isLastBuffer(try buffer(float, frames: 1)), "A one-frame Float32 buffer did not end the render")
        XCTAssertTrue(OnDeviceSpeech.isLastBuffer(try buffer(int16, frames: 0)))
        XCTAssertFalse(OnDeviceSpeech.isLastBuffer(try buffer(int16, frames: 1)))
        XCTAssertFalse(OnDeviceSpeech.isLastBuffer(try buffer(float, frames: 512)))
    }

    /// A voice that stops sending buffers without marking the last one still ends, with what it spoke, once it has
    /// been quiet for `quietLimit`, and leaves no render file behind.
    func testAVoiceThatGoesQuietEndsWithWhatItSpoke() async throws {
        let directory = try renderDirectory()
        let clock = ManualTestClock()
        let feed = SpeechBufferFeed()
        let outcome = RenderOutcome()
        Task { await outcome.record { try await OnDeviceSpeech.render("Quiet ending.", in: directory, clock: clock, speak: feed.speak) } }
        try await waitUntil { feed.isSpeaking }

        feed.send(try floatBuffer(frames: 11_025))
        feed.send(try floatBuffer(frames: 11_025))
        try await waitUntil { clock.sleeperCount == 1 }
        await clock.advance(by: OnDeviceSpeech.quietLimit)
        try await waitUntil { outcome.result != nil }
        let audio = try XCTUnwrap(outcome.result).get()

        XCTAssertEqual(try ListenAudioPlayer(data: audio).duration, 1, accuracy: 0.05)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [])
    }

    /// A voice that never sends a buffer fails the render after `startLimit`, so Listen does not load forever.
    func testAVoiceThatNeverSpeaksFailsTheRender() async throws {
        let clock = ManualTestClock()
        let feed = SpeechBufferFeed()
        let directory = try renderDirectory()
        let outcome = RenderOutcome()
        Task { await outcome.record { try await OnDeviceSpeech.render("Silence.", in: directory, clock: clock, speak: feed.speak) } }
        try await waitUntil { feed.isSpeaking && clock.sleeperCount == 1 }

        await clock.advance(by: OnDeviceSpeech.startLimit)

        try await waitUntil { outcome.result != nil }
        XCTAssertThrowsError(try XCTUnwrap(outcome.result).get(), "A voice that never spoke rendered audio")
    }

    private func renderDirectory() throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return directory
    }

    private func floatBuffer(frames: AVAudioFrameCount) throws -> AVAudioPCMBuffer {
        let format = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 22_050, channels: 1, interleaved: false))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
        buffer.frameLength = frames
        return buffer
    }
}

/// What a render returned, recorded so a test waits for it under the shared ceiling instead of awaiting it unbounded.
@MainActor
final class RenderOutcome {
    private(set) var result: Result<Data, Error>?

    func record(_ render: () async throws -> Data) async {
        do { result = .success(try await render()) } catch { result = .failure(error) }
    }
}

/// Stands in for `AVSpeechSynthesizer.write`: keeps the render's buffer callback so a test sends the buffers.
final class SpeechBufferFeed: @unchecked Sendable {
    private let lock = NSLock()
    private var callback: ((AVAudioBuffer) -> Void)?

    var isSpeaking: Bool { lock.withLock { callback != nil } }

    func speak(_ utterance: AVSpeechUtterance, _ callback: @escaping (AVAudioBuffer) -> Void) {
        lock.withLock { self.callback = callback }
    }

    func send(_ buffer: AVAudioBuffer) {
        lock.withLock { callback }?(buffer)
    }
}
