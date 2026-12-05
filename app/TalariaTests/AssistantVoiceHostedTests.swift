import SwiftUI
import XCTest
@testable import Talaria
@testable import TalariaKit

/// TAL-2859: Settings › Speech › Assistant voice and its voice picker over the fixture server's ElevenLabs voice.
@MainActor
final class AssistantVoiceHostedTests: XCTestCase {
    /// The owner's Speech page: the fixture server says this login manages it.
    private func speechPage(_ fixture: FixtureApp, client: APIClient? = nil) async throws -> UIWindow {
        await fixture.environment.authManager.refreshActivePerson()
        XCTAssertTrue(fixture.environment.authManager.canManageServer(on: UITestFixtureEnvironment.serverURL))
        let store = ServerSettingsStore(client: client ?? fixture.client)
        return try hostWindow(NavigationStack {
            SettingsPaneView(authManager: fixture.environment.authManager, server: UITestFixtureEnvironment.serverURL,
                             pane: .category(.speech))
                .environment(store)
        }, size: CGSize(width: 390, height: 1200))
    }

    private func element(_ identifier: String, in window: UIWindow) async throws -> NSObject {
        try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == identifier }
    }

    func testRowsShowTheServersVoiceAndASavedKeyIsNeverShown() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try await speechPage(fixture)
        defer { window.isHidden = true; window.rootViewController = nil }
        let key = SettingsIndex.speechAssistantKey.id
        let engine = try await element(SettingsIndex.speechAssistantEngine.id, in: window)
        XCTAssertEqual(engine.accessibilityLabel?.hasPrefix("Engine"), true)
        _ = try await requireElement(in: window, label: "ElevenLabs")
        let keyState = try await element("\(key)-state", in: window)
        XCTAssertEqual(keyState.accessibilityLabel, "Set")
        let voice = try await element(SettingsIndex.speechAssistantVoice.id, in: window)
        XCTAssertTrue(voice.accessibilityLabel?.contains("Fixture Narrator") == true, voice.accessibilityLabel ?? "")
        _ = try await element(SettingsIndex.speechAssistantModel.id, in: window)
        _ = try await requireElement(in: window, label: "Play a sample of the assistant voice")
        attachHostedScreenshot(window, name: "assistant-voice-rows")

        let edit = try await element("\(key)-edit", in: window)
        XCTAssertTrue(HostedAccessibility.activate(edit))
        let field = try XCTUnwrap(window.firstView(ofType: UITextField.self) { $0.isSecureTextEntry })
        field.text = "synthetic-voice-key"
        field.sendActions(for: .editingChanged)
        let save = try await element("\(key)-save", in: window)
        XCTAssertTrue(HostedAccessibility.activate(save))
        let saved = await awaitCondition {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.contains("/api/speech/voice/key") }
        }
        XCTAssertTrue(saved, "Save key writes the key to the server")
        let closed = await awaitNoElement(in: window) { HostedAccessibility.identifier(of: $0) == "\(key)-field" }
        XCTAssertTrue(closed, "Saving closes the key field")
        let shown = HostedAccessibility.elements(in: window).flatMap { [$0.accessibilityLabel, $0.accessibilityValue].compactMap { $0 } }
        XCTAssertFalse(shown.contains { $0.contains("synthetic-voice-key") }, "The key is never shown once saved")
    }

    /// TAL-2915: the Talk mode group's Thinking sound switch writes `talk_thinking_sound` through the shared settings writer.
    func testThinkingSoundSwitchWritesTheServerSetting() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try await speechPage(fixture)
        defer { window.isHidden = true; window.rootViewController = nil }
        let row = try await element(SettingsIndex.speechTalkThinkingSound.id, in: window)
        XCTAssertEqual(row.accessibilityLabel?.hasPrefix("Thinking sound"), true)
        let toggle = try XCTUnwrap(window.firstView(ofType: UISwitch.self))
        XCTAssertTrue(toggle.isOn)
        let reads = UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/settings" }.count }
        toggle.setOn(false, animated: false)
        toggle.sendActions(for: .valueChanged)
        XCTAssertFalse(toggle.isOn)
        let saved = await awaitCondition {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/settings" }.count > reads }
        }
        XCTAssertTrue(saved)
        let response = try await fixture.client.settings()
        XCTAssertEqual(response.talkThinkingSound, false, "The Speech switch must reach the shared settings writer")
        attachHostedScreenshot(window, name: "speech-talk-thinking-sound-off")
    }

    func testPickerListsVoicesWithPreviewsAndChoosingOneReturnsIt() async throws {
        let fixture = try FixtureApp(for: self)
        let voice = try await fixture.client.speechVoice()
        var chosen: SpeechVoicesPage.Voice?
        let window = try hostWindow(NavigationStack {
            SpeechVoicePickerPage(server: UITestFixtureEnvironment.serverURL, current: "fixture-voice-1",
                                  voiceFilters: voice.voiceFilters, picker: SpeechVoicePicker(client: fixture.client)) { chosen = $0 }
        })
        defer { window.isHidden = true; window.rootViewController = nil }
        let current = try await element("speech-voice-row-fixture-voice-1", in: window)
        XCTAssertEqual(current.accessibilityLabel, "Fixture Narrator")
        XCTAssertTrue(current.accessibilityTraits.contains(.selected))
        _ = try await requireElement(in: window, label: "Play the Fixture Narrator preview")
        _ = try await requireElement(in: window, label: "Filter voices")
        _ = try await requireElement(in: window, label: "Search voices")
        XCTAssertNil(HostedAccessibility.element(in: window, label: "Play the Fixture Host preview"), "A voice without a preview has no play button")
        attachHostedScreenshot(window, name: "assistant-voice-picker")

        let host = try await element("speech-voice-row-fixture-voice-2", in: window)
        XCTAssertTrue(HostedAccessibility.activate(host))
        XCTAssertEqual(chosen?.voiceId, "fixture-voice-2")
        XCTAssertEqual(chosen?.name, "Fixture Host")
    }

    func testPickerOffersTheLanguageOptionsFromTheServer() async throws {
        let fixture = try FixtureApp(for: self)
        let window = try await speechPage(fixture)
        defer { window.isHidden = true; window.rootViewController = nil }
        let voice = try await element(SettingsIndex.speechAssistantVoice.id, in: window)
        XCTAssertTrue(HostedAccessibility.activate(voice))
        _ = try await element("speech-voice-row-fixture-voice-1", in: window)
        let actions = try await hostedMenuActions("Filter voices", readyAction: "English", in: window)
        XCTAssertTrue(actions.contains { $0.title == "xx" }, "The unknown language is labeled with its server code")
        XCTAssertFalse(actions.contains { $0.title == "Spanish" }, "An option the server did not send is absent")
    }

    func testWithoutVoiceSearchTheVoiceIsTypedAsAnID() async throws {
        let fixture = try FixtureApp(for: self)
        let host = "assistant-voice-\(UUID().uuidString).test"
        DeferredMockURLProtocol.setOnRequest({ request in
            if request.request.url?.path == "/api/settings" {
                request.complete(withJSON: "{}")
            } else if request.request.url?.path == "/api/speech/voice" {
                request.complete(withJSON: #"{"provider":"elevenlabs","providers":[{"id":"elevenlabs","label":"ElevenLabs"}],"key_supported":true,"key_set":false,"voice_supported":true,"voice_id":"typed-voice","voice_name":null,"model_id":null,"model_options":[],"voice_search_available":false}"#)
            } else {
                request.complete(withJSON: "{}", statusCode: 404)
            }
        }, forHost: host)
        addTeardownBlock { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [DeferredMockURLProtocol.self]
        let window = try await speechPage(fixture, client: APIClient(baseURL: try XCTUnwrap(URL(string: "https://\(host)")),
                                                               session: URLSession(configuration: config)))
        defer { window.isHidden = true; window.rootViewController = nil }
        let found = await awaitElement(in: window) { HostedAccessibility.identifier(of: $0) == "\(SettingsIndex.speechAssistantVoice.id)-field" }
        let field = try XCTUnwrap(found)
        XCTAssertEqual(field.accessibilityLabel, SettingsIndex.speechAssistantVoice.title)
        XCTAssertEqual(field.accessibilityValue, "typed-voice")
        let keyState = try await element("\(SettingsIndex.speechAssistantKey.id)-state", in: window)
        XCTAssertEqual(keyState.accessibilityLabel, "Not set")
        XCTAssertNil(HostedAccessibility.element(in: window, identifier: SettingsIndex.speechAssistantModel.id), "No model without options")
    }
}
