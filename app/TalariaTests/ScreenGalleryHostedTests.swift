import SwiftUI
import UIKit
import UserNotifications
import XCTest
@testable import Talaria
@testable import TalariaKit

@MainActor @Observable
private final class NotificationSettingsScenario {
    var phase: ScenePhase = .active
    var status: UNAuthorizationStatus
    var relayRefreshes = 0
    var refreshFails = false

    init(status: UNAuthorizationStatus) { self.status = status }
}

@MainActor
final class NotificationSettingsPermissionTests: XCTestCase {
    func testRevocationChangesRelayRegistrationOnceAndRestoringPermissionLeavesAlertsOff() {
        var completionEnabled = true
        var relayEnabled = true
        let completion = Binding(get: { completionEnabled }, set: { completionEnabled = $0 })
        let relay = Binding(get: { relayEnabled }, set: { relayEnabled = $0 })

        XCTAssertTrue(UNAuthorizationStatus.denied.disableUnavailableAlerts(completion: completion, relay: relay, local: []))
        XCTAssertFalse(completionEnabled)
        XCTAssertFalse(relayEnabled)
        XCTAssertFalse(UNAuthorizationStatus.denied.disableUnavailableAlerts(completion: completion, relay: relay, local: []))
        XCTAssertFalse(UNAuthorizationStatus.authorized.disableUnavailableAlerts(completion: completion, relay: relay, local: []))
        XCTAssertFalse(relayEnabled)
    }
}

/// Page layout, rather than pixel identity. The existing fixture intercepts every server request.
@MainActor
final class ScreenGalleryHostedTests: XCTestCase {
    private var fixture: FixtureApp!
    private var defaults: UserDefaults!
    private let server = UITestFixtureEnvironment.serverURL

    override func setUp() async throws {
        fixture = try FixtureApp(for: self)
        let (name, suiteDefaults) = EphemeralDefaults.make("ScreenGalleryHostedTests")
        defaults = suiteDefaults
        addTeardownBlock { UserDefaults().removePersistentDomain(forName: name) }
    }

    // One test per Settings category page (TAL-2535); the three Profile pages stay together.
    func testAppearanceSettingsPage() async throws { try await category(.appearance) }
    func testChatsSettingsPage() async throws { try await category(.chats) }
    func testNavigationSettingsPage() async throws { try await category(.navigation) }
    func testNotificationsAndHapticsSettingsPage() async throws {
        let category = SettingsCategory.notificationsAndHaptics
        try await page("settings-\(category.id)", title: category.title, prepare: { window in
            _ = try await self.requireElement(in: window, label: "Open iOS Settings")
        }) {
            NotificationsHapticsSettingsView(
                authManager: fixture.environment.authManager,
                services: NotificationSettingsServices(readAuthorization: { .denied }, refreshRelay: { _ in })
            )
        }
    }

    /// TAL-2846: one Push notifications row names the state and its one next step, and the alert switches wait for Ready.
    func testPushNotificationsRowShowsEachStateAndItsNextStep() async throws {
        let cases: [(name: String, status: UNAuthorizationStatus, refreshFails: Bool, word: String, action: String?)] = [
            ("ready", .authorized, false, "Ready", nil),
            ("off", .notDetermined, false, "Off", "Allow notifications"),
            ("denied", .denied, false, "Off", "Open iOS Settings"),
            ("error", .authorized, true, "Error", "Retry"),
        ]
        _ = try pairRelayForSettings()
        let actions = Set(cases.compactMap(\.action))
        for state in cases {
            let scenario = NotificationSettingsScenario(status: state.status)
            scenario.refreshFails = state.refreshFails
            let window = try notificationSettingsWindow(scenario)
            _ = try await requireElement(in: window, "Push notifications must read \(state.word)") {
                $0.accessibilityLabel == "Push notifications" && $0.accessibilityValue == state.word
            }
            let labels = HostedAccessibility.labels(in: window)
            XCTAssertEqual(labels.filter { $0 == "Push notifications" }.count, 1, state.name)
            XCTAssertEqual(labels.filter(actions.contains), state.action.map { [$0] } ?? [], state.name)
            for removed in ["iOS notifications", "Open iOS notification settings", "Notifications are off in iOS Settings"] {
                XCTAssertFalse(labels.contains { $0.contains(removed) }, "\(state.name) still shows \(removed)")
            }
            for title in ["A reply finishes", "Approval or question"] {
                let control = try settingsSwitch(title, in: window)
                XCTAssertEqual(control.isEnabled, state.word == "Ready", "\(state.name): \(title)")
            }
            attachHostedScreenshot(window, name: "push-notifications-\(state.name)")
            window.isHidden = true
        }
    }

    func testRetryClearsAFailedRelayRegistration() async throws {
        _ = try pairRelayForSettings()
        let scenario = NotificationSettingsScenario(status: .authorized)
        scenario.refreshFails = true
        let window = try notificationSettingsWindow(scenario)
        let retry = try await requireElement(in: window, label: "Retry")
        scenario.refreshFails = false
        XCTAssertTrue(HostedAccessibility.activate(retry))
        _ = try await requireElement(in: window, "Retry must clear the Error") {
            $0.accessibilityLabel == "Push notifications" && $0.accessibilityValue == "Ready"
        }
        XCTAssertEqual(scenario.relayRefreshes, 2)
    }

    func testAlertSwitchesSitUnderAlertMeWhenAndFeelHoldsHapticsAndSounds() async throws {
        let window = try notificationSettingsWindow(NotificationSettingsScenario(status: .authorized))
        _ = try await requireElement(in: window, label: "Feel")
        func top(_ label: String) throws -> CGFloat {
            let element = try XCTUnwrap(HostedAccessibility.element(in: window, label: label), "Missing \(label)")
            return element.accessibilityFrame.minY
        }
        let alertMeWhen = try top("Alert me when")
        let feel = try top("Feel")
        for title in ["A reply finishes", "Approval or question", "Sub-agent or background work", "An update is available"] {
            XCTAssertTrue((alertMeWhen..<feel).contains(try top(title)), "\(title) is outside Alert me when")
        }
        for title in ["Haptics", "Alert sounds"] {
            XCTAssertGreaterThan(try top(title), feel, "\(title) is outside Feel")
        }
    }

    /// TAL-2846: one switch covers local approval banners and Relay approval and input pushes.
    func testApprovalOrQuestionSwitchWritesTheLocalAndRelayKeys() async throws {
        let scenario = NotificationSettingsScenario(status: .authorized)
        let window = try notificationSettingsWindow(scenario)
        _ = try await requireElement(in: window) {
            $0.accessibilityLabel == "Push notifications" && $0.accessibilityValue == "Ready"
        }
        let control = try settingsSwitch("Approval or question", in: window)
        let keys = [ApprovalNotifications.isEnabledKey, TalariaRelayNotifications.isEnabledKey]
        for enabled in [true, false] {
            control.setOn(enabled, animated: false)
            control.sendActions(for: .valueChanged)
            let written = await awaitCondition { keys.allSatisfy { self.defaults.bool(forKey: $0) == enabled } }
            XCTAssertTrue(written, "Turning the switch \(enabled ? "on" : "off") must write \(keys)")
        }
    }

    func testRelayTestNotificationQueuesAnAlert() async throws {
        try await checkRelayTestNotification(message: "Test notification queued.") { load in
            load.complete(withJSON: #"{"status":"queued"}"#, statusCode: 202)
        }
    }

    func testRelayTestNotificationReportsMissingRelayToken() async throws {
        try await checkRelayTestNotification(message: "Device has no Relay push token.") { load in
            load.complete(withJSON: #"{"error":"no_push_token"}"#, statusCode: 409)
        }
    }

    func testRelayTestNotificationReportsRateLimit() async throws {
        try await checkRelayTestNotification(message: "Wait before sending another test.") { load in
            load.complete(withJSON: #"{"error":"rate_limited"}"#, statusCode: 429)
        }
    }

    func testRelayTestNotificationReportsMissingDevice() async throws {
        try await checkRelayTestNotification(message: "Test notifications are unavailable.") { load in
            load.complete(withJSON: #"{"error":"not_found"}"#, statusCode: 404)
        }
    }

    func testRelayTestNotificationReportsNetworkErrorWithoutRetrying() async throws {
        try await checkRelayTestNotification(message: "Couldn't reach Talaria Relay.") { load in
            load.fail(with: URLError(.notConnectedToInternet))
        }
    }

    func testRelayTestNotificationRequiresAConnectedRelay() async throws {
        try await checkDisabledRelayTestNotification(connected: false)
    }

    func testRelayTestNotificationRequiresIOSPermission() async throws {
        defaults.set(true, forKey: TalariaRelayNotifications.updateAvailableAlertsEnabledKey)
        try await checkDisabledRelayTestNotification(status: .denied)
    }

    func testRelayTestNotificationRequiresAnAPNsToken() async throws {
        try await checkDisabledRelayTestNotification(hasToken: false)
    }

    func testRelayTestNotificationRequiresAnEnabledRelayAlert() async throws {
        try await checkDisabledRelayTestNotification(alertsEnabled: false)
    }

    private func checkDisabledRelayTestNotification(
        connected: Bool = true, status: UNAuthorizationStatus = .authorized, hasToken: Bool = true,
        alertsEnabled: Bool = true
    ) async throws {
        if connected { _ = try pairRelayForSettings() }
        if hasToken { defaults.set("fixture-push-token", forKey: TalariaRelayNotifications.pushTokenKey) }
        let window = try notificationSettingsWindow(NotificationSettingsScenario(status: status), relayAlertsEnabled: alertsEnabled)
        _ = try await requireElement(in: window) {
            $0.accessibilityLabel == "Push notifications" && $0.accessibilityValue == (status == .denied ? "Off" : "Ready")
        }
        let button = try await relayTestNotificationButton(in: window)
        XCTAssertTrue(button.accessibilityTraits.contains(.notEnabled))
    }

    private func checkRelayTestNotification(
        message: String, respond: @escaping (DeferredMockURLProtocol) -> Void
    ) async throws {
        let relay = try XCTUnwrap(URL(string: "https://relay-test-notification.invalid"))
        _ = try pairRelayForSettings(relay: relay)
        let tokenKey = TalariaRelayNotifications.pushTokenKey
        let alertsKey = TalariaRelayNotifications.isEnabledKey
        let previousToken = UserDefaults.standard.object(forKey: tokenKey)
        let previousAlerts = UserDefaults.standard.object(forKey: alertsKey)
        defer {
            UserDefaults.standard.set(previousToken, forKey: tokenKey)
            UserDefaults.standard.set(previousAlerts, forKey: alertsKey)
        }
        defaults.set("fixture-push-token", forKey: tokenKey)
        UserDefaults.standard.set("fixture-push-token", forKey: tokenKey)
        UserDefaults.standard.set(true, forKey: alertsKey)

        let requests = LockedTestValue<[URLRequest]>([])
        let alertsRegistered = LockedTestValue(false)
        let registeredBeforePost = LockedTestValue<[Bool]>([])
        let host = try XCTUnwrap(relay.host)
        DeferredMockURLProtocol.setOnRequest({ load in
            switch (load.request.httpMethod, load.request.url?.path) {
            case ("PUT", "/v1/devices/fixture-device"):
                let body = UITestFixtureURLProtocol.requestJSON(load.request)
                let preferences = body["preferences"] as? [String: Bool]
                alertsRegistered.value = body["pushToken"] as? String == "fixture-push-token"
                    && preferences?["notificationsEnabled"] == true
                load.complete(withJSON: #"{"ok":true}"#)
            case ("POST", "/v1/devices/fixture-device/test-notification"):
                registeredBeforePost.value.append(alertsRegistered.value)
                requests.value.append(load.request)
                respond(load)
            default:
                load.complete(withJSON: #"{"error":"not_found"}"#, statusCode: 404)
            }
        }, forHost: host)
        let previousHook = UITestURLSessionHook.configure
        UITestURLSessionHook.configure = { $0.protocolClasses = [DeferredMockURLProtocol.self] }
        addTeardownBlock {
            UITestURLSessionHook.configure = previousHook
            DeferredMockURLProtocol.setOnRequest(nil, forHost: host)
        }

        let window = try notificationSettingsWindow(NotificationSettingsScenario(status: .authorized), relayAlertsEnabled: true)
        _ = try await requireElement(in: window) {
            $0.accessibilityLabel == "Push notifications" && $0.accessibilityValue == "Ready"
        }
        attachHostedScreenshot(window, name: "relay-test-notification-before-send")
        let button = try await relayTestNotificationButton(in: window)
        XCTAssertFalse(button.accessibilityTraits.contains(.notEnabled))
        XCTAssertTrue(HostedAccessibility.activate(button))
        _ = try await requireElementScrolling(in: window, "Expected Relay to show \(message)") {
            $0.accessibilityLabel?.contains(message) == true
        }
        XCTAssertEqual(registeredBeforePost.value, [true], "Relay must have the current token and alerts enabled before the test POST")
        XCTAssertEqual(requests.value.count, 1)
        XCTAssertEqual(requests.value.first?.httpMethod, "POST")
        XCTAssertEqual(requests.value.first?.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-relay-session")
        XCTAssertNil(requests.value.first?.httpBody)
        XCTAssertNil(requests.value.first?.httpBodyStream)
        attachHostedScreenshot(window, name: "relay-test-notification-after-send")
    }

    private func relayTestNotificationButton(in window: UIWindow) async throws -> NSObject {
        try await requireElementScrolling(in: window, "Settings must offer Send Test Notification") {
            HostedAccessibility.identifier(of: $0) == "send-relay-test-notification"
        }
    }

    func testReturningWithDeniedPermissionTurnsOffRelayAlertsAndRefreshesOnce() async throws {
        let scenario = NotificationSettingsScenario(status: .authorized)
        let key = TalariaRelayNotifications.isEnabledKey
        _ = try pairRelayForSettings()
        let window = try notificationSettingsWindow(scenario, relayAlertsEnabled: true)
        _ = try await requireElement(in: window) {
            $0.accessibilityLabel == "Push notifications" && $0.accessibilityValue == "Ready"
        }
        XCTAssertTrue(defaults.bool(forKey: key))
        let refreshesBefore = scenario.relayRefreshes
        attachHostedScreenshot(window, name: "notification-settings-before-revocation")

        scenario.phase = .background
        commitDisplay(of: window)
        scenario.status = .denied
        scenario.phase = .active

        let switchedOff = await awaitCondition { !self.defaults.bool(forKey: key) }
        XCTAssertTrue(switchedOff, "Returning with denied permission must turn off Approval or question")
        guard switchedOff else { return }
        _ = try await requireElement(in: window, label: "Open iOS Settings")
        XCTAssertEqual(scenario.relayRefreshes, refreshesBefore + 1)
        attachHostedScreenshot(window, name: "notification-settings-after-revocation")
    }

    private func notificationSettingsWindow(
        _ scenario: NotificationSettingsScenario, relayAlertsEnabled: Bool = false
    ) throws -> UIWindow {
        defaults.set(relayAlertsEnabled, forKey: TalariaRelayNotifications.isEnabledKey)
        let manager = fixture.environment.authManager
        let services = NotificationSettingsServices(readAuthorization: { scenario.status }, refreshRelay: { _ in
            scenario.relayRefreshes += 1
            if scenario.refreshFails { throw URLError(.cannotConnectToHost) }
        })
        let window = try hostWindow(GeometryReader { _ in
            NavigationStack { NotificationsHapticsSettingsView(authManager: manager, services: services) }
                .environment(\.scenePhase, scenario.phase)
        }.defaultAppStorage(defaults), size: HostedSize.phone)
        addTeardownBlock { @MainActor in
            window.isHidden = true
            window.rootViewController = nil
        }
        return window
    }

    func testSessionAlertSoundsSwitchSavesTheChoiceToRelay() async throws {
        let credentials = try pairRelayForSettings()
        let preference = TalariaRelayNotifications.RegistrationPreference.sessionAlertSounds
        let key = preference.confirmedKey(registrationID: credentials.deviceRegistrationID)
        let unconfirmedKey = preference.unconfirmedKey(registrationID: credentials.deviceRegistrationID)
        let previous = UserDefaults.standard.object(forKey: key)
        let previousUnconfirmed = UserDefaults.standard.object(forKey: unconfirmedKey)
        defer {
            UserDefaults.standard.set(previous, forKey: key)
            UserDefaults.standard.set(previousUnconfirmed, forKey: unconfirmedKey)
        }
        UserDefaults.standard.removeObject(forKey: key)
        UserDefaults.standard.removeObject(forKey: unconfirmedKey)
        let (window, control) = try await relaySettingsSwitch("Alert sounds")
        XCTAssertTrue(control.isOn)
        attachHostedScreenshot(window, name: "session-alert-sounds-on")

        control.setOn(false, animated: false)
        control.sendActions(for: .valueChanged)

        let saved = await awaitCondition {
            UserDefaults.standard.object(forKey: key) as? Bool == false
                && UITestFixtureURLProtocol.answeredPaths.withLock { $0.contains("/v1/devices/fixture-device") }
        }
        XCTAssertTrue(saved, "Changing sound must refresh the paired device registration")
        XCTAssertFalse(control.isOn)
        attachHostedScreenshot(window, name: "session-alert-sounds-off")
    }

    func testUpdateAvailableSwitchSavesTheChoiceToRelay() async throws {
        let key = "talariaRelay.updateAvailableAlertsEnabled"
        let previous = UserDefaults.standard.object(forKey: key)
        defer { UserDefaults.standard.set(previous, forKey: key) }
        UserDefaults.standard.set(true, forKey: key)
        _ = try pairRelayForSettings()
        let (window, control) = try await relaySettingsSwitch("An update is available")
        XCTAssertTrue(control.isOn)
        attachHostedScreenshot(window, name: "update-available-alerts-on")
        control.setOn(false, animated: false)
        control.sendActions(for: .valueChanged)

        let saved = await awaitCondition {
            !UserDefaults.standard.bool(forKey: key)
                && UITestFixtureURLProtocol.answeredPaths.withLock { $0.contains("/v1/devices/fixture-device") }
        }
        XCTAssertTrue(saved, "The visible switch must register the disabled preference with Relay")
        attachHostedScreenshot(window, name: "update-available-alerts-off")
    }

    private func pairRelayForSettings(relay: URL? = nil) throws -> TalariaRelayCredentials {
        let previous = TalariaRelayConfigurationStore.load()
        let credentials = TalariaRelayCredentials(
            baseURL: relay ?? server, deviceID: "fixture-device", userID: "fixture-owner", appleUserID: "fixture-apple",
            sessionToken: "fixture-relay-session", expiresAt: .distantFuture, pairedPublisherIDs: [server.absoluteString]
        )
        try TalariaRelayConfigurationStore.save(credentials)
        addTeardownBlock {
            if let previous { try TalariaRelayConfigurationStore.save(previous) }
            else { try TalariaRelayConfigurationStore.clear() }
        }
        return credentials
    }

    private func relaySettingsSwitch(_ title: String) async throws -> (UIWindow, UISwitch) {
        let services = NotificationSettingsServices(readAuthorization: { .authorized }, refreshRelay: { _ in })
        let window = try hostWindow(NavigationStack {
            NotificationsHapticsSettingsView(authManager: fixture.environment.authManager, services: services)
        })
        _ = try await requireElement(in: window, label: title)
        let control = try settingsSwitch(title, in: window)
        let available = await awaitCondition { control.isEnabled }
        XCTAssertTrue(available, "The fixture's paired Relay must enable the switch")
        return (window, control)
    }

    /// The switch drawn in the row labelled `title`.
    private func settingsSwitch(_ title: String, in window: UIWindow) throws -> UISwitch {
        let row = try XCTUnwrap(HostedAccessibility.element(in: window, label: title), "Missing \(title)")
        let rowBounds = window.convert(row.accessibilityFrame, from: window.screen.coordinateSpace)
        return try XCTUnwrap(window.firstView(ofType: UISwitch.self) { toggle in
            let bounds = window.convert(toggle.bounds, from: toggle)
            return (rowBounds.minY...rowBounds.maxY).contains(bounds.midY)
        }, "\(title) has no switch")
    }

    func testSpeechSettingsPage() async throws { try await category(.speech) }
    func testProfileSettings() async throws { try await categories(in: .profile) }
    func testProfilesSettingsPage() async throws { try await category(.profiles) }
    func testWorkspacesSettingsPage() async throws { try await category(.workspaces) }
    func testSystemSettingsPage() async throws { try await category(.system) }
    func testLogsSettingsPage() async throws { try await category(.logs) }

    func testLogsShowsServerTailAndControls() async throws {
        _ = try XCTUnwrap(SettingsCategory(rawValue: "logs"), "Settings must offer the server log tail")
        let window = try hostWindow(fixture.sessionList())
        try await openSidebar(in: window)
        HostedAccessibility.activate(try await requireElement(in: window) {
            $0.accessibilityLabel == "Settings" && $0.accessibilityHint == "Long press to switch servers."
        })
        _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "settings-user-profile" }
        for _ in 0..<4 {
            if HostedAccessibility.element(in: window, identifier: "settings-category-logs") != nil { break }
            if let scroll = window.rootViewController?.presentedViewController?.view.firstView(ofType: UIScrollView.self) {
                let bottom = max(0, scroll.contentSize.height - scroll.bounds.height)
                scroll.setContentOffset(CGPoint(x: 0, y: min(bottom, scroll.contentOffset.y + 400)), animated: false)
                settle(window: window)
            }
        }
        HostedAccessibility.activate(try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "settings-category-logs" })
        for id in ["settings-logs-file", "settings-logs-lines", "settings-logs-text"] {
            _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == id }
        }
        func reads() -> Int {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/logs" }.count }
        }
        var before = reads()
        HostedAccessibility.activate(try XCTUnwrap(HostedAccessibility.toolbarAction("Refresh", in: window)))
        let toolbarRefreshed = await awaitCondition { reads() > before }
        XCTAssertTrue(toolbarRefreshed, "The toolbar must reload the selected tail")
        before = reads()
        let pull = try XCTUnwrap(window.rootViewController?.presentedViewController?.view.firstView(ofType: UIRefreshControl.self),
                                "Logs must support pull to refresh")
        pull.sendActions(for: .valueChanged)
        let pullRefreshed = await awaitCondition { reads() > before }
        XCTAssertTrue(pullRefreshed, "Pull to refresh must reach the same log reader")
        attachHostedScreenshot(window, name: "settings-logs-opened-from-settings")
    }

    func testLogsEmptyHintAndRefusalRetry() async throws {
        fixture = try FixtureApp(["--ui-test-empty-logs", "--ui-test-refuse-first-logs"], for: self)
        let window = try hostWindow(NavigationStack {
            LogsSettingsView(server: server).environment(\.scenePhase, .active)
        })
        _ = try await requireElement(in: window) { $0.accessibilityLabel?.contains("Fixture log access refused") == true }
        attachHostedScreenshot(window, name: "settings-logs-refused")
        HostedAccessibility.activate(try await requireElement(in: window, label: "Try again"))
        _ = try await requireElement(in: window, label: "Bootstrap has not written a log yet.")
        attachHostedScreenshot(window, name: "settings-logs-empty")
    }

    func testServersSettingsPage() async throws { try await category(.servers) }
    func testLiveActivitiesAndWidgetsSettingsPage() async throws { try await category(.liveActivitiesAndWidgets) }
    func testSiriAndShortcutsSettingsPage() async throws { try await category(.siriAndShortcuts) }
    func testDataAndStorageSettingsPage() async throws { try await category(.dataAndStorage) }
    func testAboutSettingsPage() async throws { try await category(.about) }
    func testDeveloperSettingsPage() async throws { try await category(.developer) }

    func testModelsThinkingChoicePersistsFromTheVisibleControl() async throws {
        let window = try hostWindow(NavigationStack { ModelsSettingsView(server: server) })
        _ = try await requireElement(in: window) {
            HostedAccessibility.identifier(of: $0) == "settings-models-show-thinking"
        }
        let toggle = try XCTUnwrap(window.firstView(ofType: UISwitch.self))
        XCTAssertTrue(toggle.isOn)
        toggle.setOn(false, animated: false)
        toggle.sendActions(for: .valueChanged)
        let saved = await awaitCondition {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == "/api/reasoning" }.count >= 2 }
        }
        XCTAssertTrue(saved)
        let status = try await fixture.client.reasoning()
        XCTAssertEqual(status.showReasoning, false)
        XCTAssertFalse(toggle.isOn)
        attachHostedScreenshot(window, name: "settings-models-thinking-hidden")
    }

    func testFallbackModelsRenderTheServersVerdicts() async throws {
        let view = try fallbackView("mixed")
        let entries = try XCTUnwrap(view["entries"] as? [[String: Any]])
        let states = ["ready": "Ready", "config": "Check configuration", "auth": "Needs credentials"]
        try await renderHostedPage("settings-fallback-models", variants: HostedVariant.rendered(otherwise: ["phone-light"])) {
            NavigationStack { ModelsSettingsView(server: server) }
        } prepare: { window in
            _ = try await self.requireElement(in: window) { $0.accessibilityLabel?.contains("fixture-model") == true }
        } inspect: { window, variant in
            for entry in entries {
                let model = try XCTUnwrap(entry["model"] as? String)
                let provider = try XCTUnwrap(entry["provider_label"] as? String)
                let status = try XCTUnwrap(states[try XCTUnwrap(entry["status"] as? String)])
                let position = try XCTUnwrap(entry["position"] as? Int)
                let row = try await requireElementScrolling(in: window, "Missing fallback model \(model)") {
                    HostedAccessibility.identifier(of: $0) == "settings-fallback-model-\(position)"
                }
                XCTAssertEqual(row.accessibilityLabel, model)
                XCTAssertEqual(row.accessibilityValue, [status, provider, entry["error"] as? String].compactMap { $0 }.joined(separator: "\n"))
                if keepsHostedScreenshots, position == 1 {
                    attachHostedScreenshot(window, name: "settings-fallback-models-top-\(variant.name)")
                }
            }
            if keepsHostedScreenshots {
                let scroll = try XCTUnwrap(window.firstView(ofType: UICollectionView.self))
                let bottom = max(-scroll.adjustedContentInset.top, scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height)
                scroll.setContentOffset(CGPoint(x: 0, y: bottom), animated: false)
            }
        }
    }

    func testMissingFallbackChainShowsTheConfirmedEmptyState() async throws {
        try await assertFallbackState("none", label: "No fallback models configured.")
    }

    private func assertFallbackState(_ state: String, label: String) async throws {
        _ = try fallbackView(state)
        let window = try hostWindow(NavigationStack { ModelsSettingsView(server: server) })
        _ = try await requireElementScrolling(in: window, "Missing fallback state \(state)") { $0.accessibilityLabel == label }
        attachHostedScreenshot(window, name: "settings-fallback-models-\(state)")
    }

    private func fallbackView(_ key: String) throws -> [String: Any] {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("fallback-check")) as? [String: [String: Any]])
        let view = try XCTUnwrap(fixture[key]?["view"] as? [String: Any])
        let body = try JSONSerialization.data(withJSONObject: view)
        UITestFixtureURLProtocol.fallbackCheck.withLock { $0 = body }
        return view
    }

    func testProfilesOpenDetailAndEditFromTheList() async throws {
        try await renderHostedPage("profiles-edit", variants: HostedVariant.rendered(otherwise: ["phone-light", "phone-ax5"])) {
            NavigationStack {
                DefaultProfilePickerView(server: server, currentDefaultProfileName: nil, onSave: { _ in })
            }
        } inspect: { window, variant in
            _ = try await requireElement(in: window) { $0.accessibilityLabel?.contains("Fixture Profile") == true }
            attachHostedScreenshot(window, name: "profiles-list-\(variant.name)")
            let row = try await requireElement(in: window, "Profiles must offer a detail destination") {
                HostedAccessibility.identifier(of: $0) == "settings-profile-row-fixture-profile"
            }
            XCTAssertTrue(row.accessibilityLabel?.contains("Fixture Model") == true, "Profile subtitle: \(row.accessibilityLabel ?? "")")
            HostedAccessibility.activate(row)
            _ = try await requireElement(in: window) {
                HostedAccessibility.identifier(of: $0) == "settings-profile-detail-name"
            }
            _ = try await requireElement(in: window) {
                HostedAccessibility.identifier(of: $0) == "settings-profile-detail-assistant-name"
            }
            let actions = try await hostedMenuActions("Actions", readyAction: "Use this profile", in: window)
            XCTAssertFalse(actions.contains { $0.title == "Delete" }, "The default profile cannot be deleted")
            attachHostedScreenshot(window, name: "profiles-detail-\(variant.name)")
            if variant.textSize.isAccessibilityCategory {
                _ = try await requireElementScrolling(in: window, "Scroll to the provider value") {
                    $0.accessibilityLabel == "Fixture Provider"
                        && window.bounds.contains(window.convert($0.accessibilityFrame, from: window.screen.coordinateSpace))
                }
                attachHostedScreenshot(window, name: "profiles-detail-model-phone-ax5")
            }
            let edit = try XCTUnwrap(HostedAccessibility.toolbarAction("Edit", in: window))
            HostedAccessibility.activate(edit)
            _ = try await requireElement(in: window, label: "Display name")
        }
    }

    func testProfilesSearchMatchesTheDisplayedModelName() async throws {
        let window = try hostWindow(NavigationStack {
            DefaultProfilePickerView(server: server, currentDefaultProfileName: nil, onSave: { _ in })
        })
        let profileID = "settings-profile-row-fixture-work"
        _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == profileID }
        let field = try XCTUnwrap(window.firstView(ofType: UITextField.self) { $0.placeholder == "Search profiles" })

        field.text = "nonmatching query"
        field.sendActions(for: .editingChanged)
        _ = try await requireElement(in: window, label: "No matching profiles")

        field.text = "Fixture Model"
        field.sendActions(for: .editingChanged)
        let result = await awaitElement(in: window) { HostedAccessibility.identifier(of: $0) == profileID }
        attachHostedScreenshot(window, name: "profiles-search-model-label")
        XCTAssertNotNil(result, "Searching the readable label must restore the profile row")
    }

    func testProfileDetailDisplaysServerModelAndProviderLabels() async throws {
        let model = ProfilesSettingsModel(client: fixture.client)
        await model.load()
        let window = try hostWindow(NavigationStack {
            ProfileDetailView(server: server, name: "fixture-work", model: model, use: { _, _ in }, missing: { XCTFail("Unexpected missing profile") })
        })
        _ = try await requireElementScrolling(in: window, "Missing model row") {
            HostedAccessibility.identifier(of: $0) == "settings-profile-detail-model"
        }
        attachHostedScreenshot(window, name: "profile-model-and-provider")
        let labels = HostedAccessibility.labels(in: window)
        XCTAssertTrue(labels.contains { $0.contains("Fixture Model") }, "Model labels: \(labels)")
        XCTAssertTrue(labels.contains { $0.contains("Fixture Provider") }, "Provider labels: \(labels)")
    }

    func testProfileEditSheetSavesAndNonDefaultHasNoAssistantName() async throws {
        let model = ProfilesSettingsModel(client: fixture.client)
        await model.load()
        let window = try hostWindow(NavigationStack {
            ProfileDetailView(server: server, name: "fixture-work", model: model, use: { _, _ in }, missing: { XCTFail("Unexpected missing profile") })
        })
        _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "settings-profile-detail-name" }
        XCTAssertNil(HostedAccessibility.elements(in: window).first { HostedAccessibility.identifier(of: $0) == "settings-profile-detail-assistant-name" })
        HostedAccessibility.activate(try XCTUnwrap(HostedAccessibility.toolbarAction("Edit", in: window)))
        _ = try await requireElement(in: window, label: "Display name")
        let name = try XCTUnwrap(window.firstView(ofType: UITextField.self) { $0.text == "Research Bot" })
        XCTAssertFalse(name.isEnabled, "Bot Mode's title disables the display-name field")
        attachHostedScreenshot(window, name: "profiles-edit-overridden")
        let description = try XCTUnwrap(window.firstView(ofType: UITextField.self) { $0.text == "Finds primary sources." })
        description.text = String(repeating: "e\u{301}", count: 141)
        description.sendActions(for: .editingChanged)
        let bounded = await awaitCondition { description.text?.unicodeScalars.count == ProfileNameRules.descriptionLimit }
        XCTAssertTrue(bounded, "The editor clamps the server's code-point limit before saving")
        description.text = "Updated research identity"
        description.sendActions(for: .editingChanged)
        HostedAccessibility.activate(try XCTUnwrap(HostedAccessibility.toolbarAction("Save", in: window)))
        let saved = await awaitCondition { model.profiles.first { $0.name == "fixture-work" }?.description == "Updated research identity" }
        XCTAssertTrue(saved)
        await model.load()
        XCTAssertEqual(model.profiles.first { $0.name == "fixture-work" }?.description, "Updated research identity")
        attachHostedScreenshot(window, name: "profiles-after-edit")
    }

    func testProfileDeletionConfirmsBeforeRemovingAndReturnsToList() async throws {
        var settingsPresented = true
        let window = try hostWindow(Text("Fixture Settings Host").sheet(isPresented: Binding(
            get: { settingsPresented }, set: { settingsPresented = $0 }
        )) {
            NavigationStack {
                DefaultProfilePickerView(server: self.server, currentDefaultProfileName: nil, onSave: { _ in })
            }
        })
        HostedAccessibility.activate(try await requireElement(in: window) {
            HostedAccessibility.identifier(of: $0) == "settings-profile-row-fixture-work"
        })
        _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "settings-profile-detail-name" }
        let actions = try await hostedMenuActions("Actions", readyAction: "Use this profile", in: window)
        HostedAccessibility.activate(try XCTUnwrap(actions.first { $0.title == "Delete" }))
        let presented = await presentedAlert(in: window)
        let alert = try XCTUnwrap(presented)
        XCTAssertTrue(alert.title?.contains("Research Bot") == true)
        let before = try await fixture.client.profiles()
        XCTAssertTrue(before.profiles?.contains { $0.name == "fixture-work" } == true, "Opening confirmation must not delete")
        attachHostedScreenshot(window, name: "profiles-delete-confirmation")
        XCTAssertTrue(HostedAccessibility.tap("Delete", in: alert))
        _ = try await requireElement(in: window, label: "Profiles")
        XCTAssertTrue(settingsPresented, "Deleting must return to the list without dismissing Settings")
        let gone = await awaitNoElement(in: window) { HostedAccessibility.identifier(of: $0) == "settings-profile-row-fixture-work" }
        XCTAssertTrue(gone)
        let after = try await fixture.client.profiles()
        XCTAssertFalse(after.profiles?.contains { $0.name == "fixture-work" } == true)
        attachHostedScreenshot(window, name: "profiles-after-delete")
    }

    func testProfileDetailDismissesWhenARefreshFindsItMissing() async throws {
        let model = ProfilesSettingsModel(client: fixture.client)
        await model.load()
        var missing = false
        let window = try hostWindow(NavigationStack {
            NavigationLink("Open profile") {
                ProfileDetailView(server: server, name: "fixture-work", model: model, use: { _, _ in }, missing: { missing = true })
            }
        })
        HostedAccessibility.activate(try await requireElement(in: window, label: "Open profile"))
        _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "settings-profile-detail-name" }
        _ = try await fixture.client.deleteProfile(name: "fixture-work")
        await model.load()
        let reported = await awaitCondition { missing }
        XCTAssertTrue(reported)
        _ = try await requireElement(in: window, label: "Open profile")
    }

    // MARK: - Updating sheet (TAL-2842)

    func testUpdatingSheetInstalling() async throws { try await updatingSheet("installing") }
    func testUpdatingSheetWaitingToRestart() async throws { try await updatingSheet("waiting") }
    func testUpdatingSheetFailed() async throws { try await updatingSheet("failed") }
    func testUpdatingSheetDone() async throws { try await updatingSheet("succeeded") }

    /// One `update-progress` state at phone dark, accessibility 5 and the Duo outer screen, where nothing may sit under
    /// the status column.
    private func updatingSheet(_ state: String) async throws {
        var record = try UpdatingFixture().progress(state)
        if record["finished_at"] is NSNull {
            // An unfinished update's elapsed time counts from its start to now.
            record["started_at"] = Date(timeIntervalSinceNow: -95).formatted(.iso8601)
        }
        let updates = try await updatingCenter(showing: record)
        let variants = HostedVariant.gallery.compactMap { variant -> HostedVariant? in
            switch variant.name {
            case "phone-dark", "phone-ax5": variant
            case "duo-outer": HostedVariant(name: variant.name, size: variant.size, style: variant.style, textSize: variant.textSize,
                                            safeAreaInsets: HostedSize.duoOuterSheetInsets)
            default: nil
            }
        }
        try await renderHostedPage("updating-\(state)", variants: variants) {
            UpdatingSheet(updates: updates, onAPIError: { XCTFail("\($0)") })
        } inspect: { window, variant in
            _ = try await requireElement(in: window, label: XCTUnwrap(record["title"] as? String))
            guard let insets = variant.safeAreaInsets else { return }
            let column = window.bounds.width - insets.right
            // Every control and line, so a Close or action button that moved under the column fails too.
            for control in HostedAccessibility.elements(in: window) {
                let frame = window.convert(control.accessibilityFrame, from: window.screen.coordinateSpace)
                XCTAssertLessThanOrEqual(frame.maxX, column + 0.5,
                                         "\(state): \(control.accessibilityLabel ?? "") sits under the status column")
            }
        }
    }

    private func categories(in group: SettingsCategory.Group) async throws {
        for category in SettingsCategory.rootCategories where category.group == group {
            try await self.category(category)
        }
    }

    private func category(_ category: SettingsCategory) async throws {
        let feedback = category == .system || category == .about ? FeedbackComposer.forApp(server: server) : nil
        try await page("settings-\(category.id)", title: category.title) {
            SettingsPaneView(authManager: fixture.environment.authManager, server: server, pane: .category(category), feedback: feedback)
        }
    }

    func testSettingsRoot() async throws {
        // The modal's own navigation: the list alone at compact width, beside its first page on the unfolded Duo.
        try await page("settings", title: "Settings", wrapsNavigation: false) {
            SettingsNavigation(path: .constant([]), close: {}) { selection, search in
                SettingsView(server: self.server, selection: selection, navigationSearch: search)
            } page: { pane in
                SettingsPaneView(authManager: self.fixture.environment.authManager, server: self.server, pane: pane)
            }
        }
    }

    func testSettingsUserProfile() async throws {
        try await page("settings-user-profile", title: "User profile") {
            SettingsPaneView(authManager: fixture.environment.authManager, server: server, pane: .userProfile)
        }
    }

    func testSettingsAppleAccount() async throws {
        try await page("settings-apple-account", title: "Apple account") {
            SettingsPaneView(authManager: fixture.environment.authManager, server: server, pane: .appleAccount)
        }
    }

    func testSettingsSearchResultsAndEmptyState() async throws {
        for query in ["thinking", "not-a-real-setting-87321"] {
            try await page(query == "thinking" ? "settings-search-results" : "settings-search-empty", title: "Settings", prepare: { window in
                let field = try await self.openSettingsSearch(in: window)
                field.text = query
                field.sendActions(for: .editingChanged)
                if query == "thinking" {
                    _ = try await requireElement(in: window) {
                        HostedAccessibility.identifier(of: $0) == "settings-search-settings-chat-expand-thinking-by-default"
                    }
                } else {
                    _ = try await requireElement(in: window) { $0.accessibilityLabel?.contains("No Results") == true }
                }
            }) {
                SettingsView(server: server, selection: .constant(nil))
            }
        }
    }

    func testComposerModelPicker() async throws {
        let preferences = SettingsModelPickerViewModel(client: fixture.client, favorites: .shared)
        await preferences.load()
        try await page("composer-model-picker", title: "Choose Model", wrapsNavigation: false, prepare: { window in
            _ = try await self.requireElement(in: window, label: "Remove Fixture Model from favorites")
        }) {
            ComposerModelPickerSheet(
                client: fixture.client, catalog: preferences, selectedModelID: "fixture-model",
                selectedModelProviderID: "fixture-provider", selectedModelOptionID: "fixture-model",
                onSelect: { _ in }, keepsSelectionOpen: true, showsReasoningControl: true,
                selectedReasoningEffort: "medium", supportedReasoningEfforts: ["low", "medium", "high"]
            )
        }
    }

    func testComposerEffortChoices() async throws {
        try await page("composer-effort", title: "Effort", wrapsNavigation: false, prepare: { window in
            let row = try await self.requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "composer-model-effort" }
            XCTAssertTrue(HostedAccessibility.activate(row))
            _ = try await self.requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "composer-effort-high" }
        }) {
            ComposerModelPickerSheet(client: fixture.client, selectedModelID: "fixture-model",
                selectedModelProviderID: "fixture-provider", selectedModelOptionID: "fixture-model",
                onSelect: { _ in }, keepsSelectionOpen: true, showsReasoningControl: true,
                selectedReasoningEffort: "medium", supportedReasoningEfforts: ["low", "medium", "high"])
        }
    }

    // One test per Settings page over `page(...)` (TAL-2545), as above.
    func testDefaultModelPicker() async throws {
        try await page("settings-default-model", title: "Default model", prepare: { window in
            let row = try await self.requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("Default model") == true }
            XCTAssertTrue(HostedAccessibility.activate(row))
            _ = try await self.requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "settings-model-option-fixture-model" }
        }) {
            ModelsSettingsView(server: server)
        }
    }

    func testAuxiliaryModels() async throws {
        try await page("settings-auxiliary-models", title: "Auxiliary models") {
            AuxiliaryModelsSettingsView(server: server)
        }
    }

    func testAuxiliaryTaskEditor() async throws {
        try await page("settings-auxiliary-task-editor", title: "Vision", prepare: { window in
            let row = try await self.requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("Vision") == true }
            XCTAssertTrue(HostedAccessibility.activate(row))
            _ = try await self.requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "auxiliary-edit-reasoning" }
        }) { AuxiliaryModelsSettingsView(server: server) }
    }

    func testAuxiliaryModelPickerOnPhoneLight() async throws {
        try await assertAuxiliaryModelPicker(variantNamed: "phone-light")
    }

    func testAuxiliaryModelPickerOnPhoneDark() async throws {
        try await assertAuxiliaryModelPicker(variantNamed: "phone-dark")
    }

    func testAuxiliaryModelPickerOnPhoneAX5() async throws {
        try await assertAuxiliaryModelPicker(variantNamed: "phone-ax5")
    }

    func testAuxiliaryModelPickerOnDuoOuter() async throws {
        try await assertAuxiliaryModelPicker(variantNamed: "duo-outer")
    }

    func testAuxiliaryModelPickerOnDuoInner() async throws {
        try await assertAuxiliaryModelPicker(variantNamed: "duo-inner")
    }

    private func assertAuxiliaryModelPicker(variantNamed name: String) async throws {
        let variant = try XCTUnwrap(HostedVariant.gallery.first { $0.name == name })
        try await page("settings-auxiliary-model-picker", title: "Model", variants: [variant], prepare: { window in
            let row = try await self.requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("Vision") == true }
            XCTAssertTrue(HostedAccessibility.activate(row))
            let model = try await self.requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "auxiliary-edit-model" }
            XCTAssertTrue(HostedAccessibility.activate(model))
            _ = try await self.requireElement(in: window) { $0.accessibilityLabel?.hasPrefix("legacy/vision-model") == true }
        }) {
            AuxiliaryModelsSettingsView(server: server)
        }
    }

    func testQuotaWidgetCustomization() async throws {
        try await page("settings-quota-widget", title: "Customization") {
            SettingsPaneView(authManager: fixture.environment.authManager, server: server, pane: .providerQuotaWidget)
        }
    }

    func testSidebarQuotas() async throws {
        try await page("settings-sidebar-quotas", title: "Sidebar quotas") {
            ProviderQuotaSidebarDisplayView()
        }
    }

    func testWidgetProfiles() async throws {
        let profile = try XCTUnwrap(ProviderQuotaWidgetProfileStore.saveCurrent(name: "Fixture Widget Profile"))
        defer { ProviderQuotaWidgetProfileStore.delete(id: profile.id) }
        try await page("settings-widget-profiles", title: "Widget profiles") {
            ProviderQuotaWidgetProfilesView()
        }
    }

    func testTasks() async throws {
        let model = TasksViewModel(server: server, client: fixture.client)
        await model.load()
        try await page("tasks", title: "Tasks") {
            TasksView(viewModel: model, selection: .constant(nil), onAPIError: { XCTFail("\($0)") })
        }
    }

    func testKanban() async throws {
        let model = KanbanFeatureState(server: server, defaults: defaults, onAPIError: { XCTFail("\($0)") })
        await model.loadIfNeeded()
        // The board picker replaces the navigation title; Triage is the first status section.
        try await page("kanban", title: "Triage") { KanbanStatusFocusView(model: model) }
    }

    /// TAL-2327: a transcript row's Kanban card link selects the card's board first, then shows that card's detail.
    func testKanbanCardLinkSelectsItsBoardAndShowsTheCard() async throws {
        let model = KanbanFeatureState(server: server, defaults: defaults, onAPIError: { XCTFail("\($0)") })
        let window = try hostWindow(NavigationStack { KanbanCardLinkView(model: model, cardID: "FIXTURE-2", board: "fixture") })
        _ = try await requireElement(in: window) { $0.accessibilityLabel?.contains("Fixture Card FIXTURE-2") == true }
        XCTAssertEqual(model.selectedBoardSlug, "fixture", "The link's board, not the server's current one, must be selected")
        attachHostedScreenshot(window, name: "kanban-card-link")
    }

    func testSkills() async throws {
        let model = SkillsViewModel(client: fixture.client)
        await model.load()
        try await page("skills", title: "Skills") {
            SkillsView(viewModel: model, selection: .constant(nil), onAPIError: { XCTFail("\($0)") })
        }
    }

    func testMemory() async throws {
        let model = MemoryViewModel(server: server, client: fixture.client)
        await model.load()
        try await page("memory", title: "Memory") {
            MemoryView(viewModel: model, selection: .constant(nil), onAPIError: { XCTFail("\($0)") })
        }
    }

    func testInsights() async throws {
        for tab in ["Quotas", "Usage"] {
            try await page("insights-\(tab.lowercased())", title: "Insights", prepare: { window in
                if tab == "Usage" {
                    HostedAccessibility.activate(try await self.requireElement(in: window, label: "Usage"))
                }
                _ = try await self.requireElement(in: window) {
                    tab == "Usage" ? $0.accessibilityLabel?.hasPrefix("Sessions, ") == true
                        : HostedAccessibility.identifier(of: $0) == "provider-quota-row-ui-fixture-source"
                }
            }) {
                InsightsView(server: server, onAPIError: { XCTFail("\($0)") })
            }
        }
    }

    /// TAL-1118: Custom adds the two date rows and names the served range above the stats.
    func testInsightsCustomRange() async throws {
        try await page("insights-usage-custom", title: "Insights", prepare: { window in
            HostedAccessibility.activate(try await self.requireElement(in: window, label: "Usage"))
            HostedAccessibility.activate(try await self.requireElement(in: window, label: "Custom"))
            for label in ["Start date", "End date", "UTC"] {
                _ = try await self.requireElement(in: window) { $0.accessibilityLabel == label }
            }
        }) {
            InsightsView(server: server, onAPIError: { XCTFail("\($0)") })
        }
    }

    // One test per editor over `page(...)` (TAL-2545): together they ran near the one-minute hung-test allowance.
    func testWorkspaceManagerAndAddSheet() async throws {
        let registry = WorkspaceRegistryViewModel(client: fixture.client)
        await registry.load()
        try await page("workspace-manager", title: "Manage Workspaces") {
            WorkspaceManagerView(viewModel: registry, onRegistryChanged: {})
        }
        try await page("workspace-add", title: "Add Workspace") { WorkspaceAddSheet(viewModel: registry) }
    }

    func testWorkspacePicker() async throws {
        try await page("workspace-picker", title: "Choose Workspace") {
            ComposerWorkspacePickerSheet(workspaceRoots: [], selectedWorkspacePath: nil, suggestions: [],
                                         onLoadSuggestions: { _ in }, onSelect: { _ in })
        }
    }

    func testKanbanCardEditor() async throws {
        let card = try JSONDecoder().decode(KanbanCard.self, from: Data(#"{"card_id":"gallery-card","status":"running","title":"Fixture card"}"#.utf8))
        let editor = KanbanCardEditorState(mode: .edit(cardID: "gallery-card"), board: "fixture", client: fixture.client, card: card)
        try await page("kanban-card-editor", title: "Edit Card") {
            KanbanCardEditorView(state: editor, allowsMutation: true, onSaved: {})
        }
    }

    func testKanbanBoardEditorAndManager() async throws {
        let model = KanbanFeatureState(server: server, defaults: defaults, onAPIError: { XCTFail("\($0)") })
        await model.loadIfNeeded()
        try await page("kanban-board-editor", title: "Create") { KanbanBoardEditorView(model: model, mode: .create) }
        try await page("kanban-board-manager", title: "Manage") { KanbanBoardManagementView(model: model) }
    }

    func testTaskEditor() async throws {
        try await page("task-editor", title: "New Task") {
            CronJobEditorSheet(title: "New Task", client: fixture.client, draft: CronJobEditorDraft(),
                               saveTitle: "Create", isSaving: false, errorMessage: nil, onSave: { _ in false })
        }
    }

    func testTaskResponseWrappingEditor() async throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let job = try decoder.decode(CronJob.self, from: Data(#"{"id":"gallery-digest","name":"Release digest","prompt":"Summarize releases.","schedule_input":"0 7 * * *","wrap_response_supported":true,"wrap_response":null}"#.utf8))
        try await page("task-edit-wrap-output", title: "Edit Task", wrapsNavigation: false, prepare: { window in
            _ = try await self.requireElementScrolling(in: window, "Wrap Output is missing in the form") {
                HostedAccessibility.identifier(of: $0) == "task-wrap-output"
            }
        }) {
            CronJobEditorSheet(title: "Edit Task", client: fixture.client, draft: CronJobEditorDraft(job: job),
                               saveTitle: "Save", isSaving: false, errorMessage: nil, onSave: { _ in false })
        }
    }

    func testContextCost() async throws {
        let snapshot = try APIClient.responseDecoder().decode(ContextWindowSnapshot.self, from: Data(#"{"estimated_cost":0.455}"#.utf8))
        try await renderHostedPage("context-cost") {
            ContextWindowPopover(snapshot: snapshot)
        } inspect: { window, _ in
            _ = try await requireElement(in: window) { $0.accessibilityLabel?.contains("$0.4550") == true }
        }
    }

    func testDecisions() async throws {
        let model = DecisionsListModel(client: fixture.client)
        await model.load()
        try await page("decisions", title: "Decisions") {
            DecisionsListView(model: model, selection: .constant(nil), openChat: { _ in }, onAPIError: { XCTFail("\($0)") })
        }
    }

    /// TAL-2050: Add Server, the one sheet first launch and Settings share.
    func testAddServerSheet() async throws {
        try await page("add-server", title: "Add server", wrapsNavigation: false) {
            AddServerView(authManager: fixture.environment.authManager)
        }
    }

    /// TAL-2050: Add Server's Connection options page, which holds the headers and identity.
    func testAddServerConnectionOptionsPage() async throws {
        try await page("add-server-connection-options", title: "Identity", wrapsNavigation: false, prepare: { window in
            let row = try await requireElement(in: window, "Add Server has no Connection options") {
                $0.accessibilityLabel == "Connection options" && $0.accessibilityTraits.contains(.button)
            }
            XCTAssertTrue(HostedAccessibility.activate(row))
        }) {
            AddServerView(authManager: fixture.environment.authManager)
        }
    }

    private func page<Content: View>(
        _ name: String, title: String, wrapsNavigation: Bool = true,
        variants: [HostedVariant] = HostedVariant.gallery,
        prepare: (UIWindow) async throws -> Void = { _ in },
        @ViewBuilder content: () -> Content
    ) async throws {
        func reads(_ path: String) -> Int {
            UITestFixtureURLProtocol.answeredPaths.withLock { $0.filter { $0 == path }.count }
        }
        var overviewReads = reads("/api/settings/overview")
        var settingsReads = reads("/api/settings")
        var updateReads = reads("/api/updates/check")
        try await renderHostedPage(name, variants: variants) {
            Group {
                if wrapsNavigation { NavigationStack { content() } }
                else { content() }
            }
                .defaultAppStorage(defaults)
                .environment(\.scenePhase, .active)
                .modelContainer(fixture.cache)
        } prepare: { window in
            try await prepare(window)
            let loadedText: String?
            switch name {
            case "settings":
                let answered = await awaitCondition { reads("/api/settings/overview") > overviewReads }
                XCTAssertTrue(answered, "The directory must load its server overview")
                overviewReads = reads("/api/settings/overview")
                loadedText = nil
            case "settings-logs":
                for id in ["settings-logs-file", "settings-logs-lines", "settings-logs-text"] {
                    _ = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == id }
                }
                loadedText = "Log text"
            case "settings-providers": loadedText = SettingsIndex.providersOverPaceAt.title
            case "settings-tools": loadedText = "Agents can approve other chats' commands"
            case "settings-chat": loadedText = "Send while responding"
            case "settings-models": loadedText = "fixture-model"
            case "settings-profiles": loadedText = "Fixture Profile"
            case "settings-workspaces": loadedText = "Fixture Workspace"
            case "settings-auxiliary-models": loadedText = "legacy/vision-model"
            case "settings-system":
                // Wait for both the shared preferences and this variant's update status.
                let answered = await awaitCondition {
                    reads("/api/settings") > settingsReads && reads("/api/updates/check") > updateReads
                }
                XCTAssertTrue(answered, "\(name): this variant's settings and update requests did not finish")
                settingsReads = reads("/api/settings")
                updateReads = reads("/api/updates/check")
                loadedText = "Check for updates"
            default: loadedText = nil
            }
            if let loadedText {
                _ = try await requireElement(in: window, "\(name): loaded content is missing") {
                    $0.accessibilityLabel?.contains(loadedText) == true
                }
            }
        } inspect: { window, variant in
            let controlIDs: [String]
            switch name {
            case "settings-models": controlIDs = ["settings-models-default-reasoning", "settings-models-show-thinking"]
            case "settings-default-model", "settings-auxiliary-model-picker": controlIDs = ["settings-model-visibility-fixture-model"]
            case "settings-notifications":
                controlIDs = [
                    SettingsIndex.notificationsPushNotifications.id,
                    "send-relay-test-notification",
                    SettingsIndex.notificationsSessionAlertSounds.id,
                ]
            case "settings-system":
                controlIDs = [SettingsIndex.systemScreen.id, SettingsIndex.systemFeedbackOnScreenshot.id]
            default: controlIDs = []
            }
            if !controlIDs.isEmpty {
                let scroll = try XCTUnwrap(window.firstView(ofType: UICollectionView.self))
                let initialOffset = scroll.contentOffset
                for identifier in controlIDs {
                    _ = try await requireElementScrolling(in: window, "\(name) is missing \(identifier)") {
                        let frame = window.convert($0.accessibilityFrame, from: window.screen.coordinateSpace)
                        let visible = window.convert(scroll.bounds.inset(by: scroll.adjustedContentInset), from: scroll)
                        // At accessibility sizes tall rows can straddle a viewport boundary while scrolling.
                        let tallRow = name == "settings-system"
                        let isVisible = tallRow && variant.textSize.isAccessibilityCategory
                            ? visible.contains(CGPoint(x: frame.midX, y: frame.midY))
                            : visible.contains(frame)
                        return HostedAccessibility.identifier(of: $0) == identifier
                            && frame.width > 0 && frame.height > 0 && isVisible
                    }
                    attachHostedScreenshot(window, name: "\(name)-\(identifier)-\(variant.name)")
                }
                scroll.setContentOffset(initialOffset, animated: false)
                settle(window: window)
            }
            if name == "settings-logs", variant.name == "phone-ax5" {
                attachHostedScreenshot(window, name: "settings-logs-phone-ax5-controls")
                let scroll = try XCTUnwrap(window.firstView(ofType: UICollectionView.self))
                scroll.setContentOffset(CGPoint(x: 0, y: max(0, scroll.contentSize.height - scroll.bounds.height)), animated: false)
                settle(window: window)
                let tail = try await requireElement(in: window) { HostedAccessibility.identifier(of: $0) == "settings-logs-text" }
                let frame = window.convert(tail.accessibilityFrame, from: window.screen.coordinateSpace)
                XCTAssertTrue(window.bounds.intersects(frame), "The log tail must remain reachable at the largest text size")
                let text = try XCTUnwrap(window.firstView(ofType: UITextView.self) { $0.text.contains("Fixture log line 500") },
                                         "The full log must be readable and selectable at the largest text size")
                XCTAssertTrue(text.isSelectable)
                XCTAssertFalse(text.isEditable)
                let end = text.caretRect(for: text.endOfDocument)
                XCTAssertTrue(end.maxY > text.bounds.minY && end.minY < text.bounds.maxY,
                              "The newest line must be laid out inside the visible text viewport")
                XCTAssertTrue(text.contentSize.width.isFinite)
            }
            let banned: [String]
            switch name {
            case "insights-usage": banned = ["Source: server insights"]
            case "workspace-manager", "settings-workspaces": banned = ["Removing a workspace only unregisters"]
            case "workspace-add", "workspace-picker": banned = ["Suggestions are limited to trusted workspace roots"]
            case "kanban-card-editor": banned = ["Choose a permitted Status", "Workspace, Skills, Maximum Runtime, and Prerequisite are set"]
            case "kanban-board-editor": banned = ["Creating a Board does not make it active."]
            case "kanban-board-manager": banned = ["Browsing a Board stays local"]
            default: banned = []
            }
            if !banned.isEmpty {
                let scroll = window.rootViewController?.view.firstView(ofType: UIScrollView.self) { $0.bounds.height > 200 }
                var inspectedHelp = false
                repeat {
                    settle(window: window)
                    let labels = HostedAccessibility.labels(in: window).joined(separator: "\n")
                    for text in banned { XCTAssertFalse(labels.contains(text), "\(name)-\(variant.name): obsolete explanation \(text)") }
                    if name == "kanban-card-editor", !inspectedHelp,
                       let help = HostedAccessibility.element(in: window, label: "About Execution") {
                        XCTAssertFalse(help.accessibilityTraits.contains(.notEnabled), "Execution help must remain enabled for read-only fields")
                        HostedAccessibility.activate(help)
                        _ = try await requireElement(in: window) {
                            $0.accessibilityLabel?.hasPrefix("Workspace, Skills, Maximum Runtime, and Prerequisite are set") == true
                        }
                        attachHostedScreenshot(window, name: "kanban-execution-help-\(variant.name)")
                        let presented = await presentedAlert(in: window)
                        let alert = try XCTUnwrap(presented)
                        XCTAssertTrue(HostedAccessibility.tap("OK", in: alert))
                        let dismissed = await awaitCondition {
                            !HostedAccessibility.labels(in: window).contains {
                                $0.hasPrefix("Workspace, Skills, Maximum Runtime, and Prerequisite are set")
                            }
                        }
                        XCTAssertTrue(dismissed, "Execution help did not dismiss")
                        inspectedHelp = true
                    }
                    guard let scroll else { break }
                    let bottom = max(0, scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height)
                    if scroll.contentOffset.y >= bottom - 1 { break }
                    scroll.setContentOffset(CGPoint(x: 0, y: min(bottom, scroll.contentOffset.y + scroll.bounds.height * 0.8)), animated: false)
                } while true
                if name == "kanban-card-editor" { XCTAssertTrue(inspectedHelp, "Missing Execution section help") }
                if let scroll {
                    scroll.setContentOffset(CGPoint(x: 0, y: -scroll.adjustedContentInset.top), animated: false)
                }
                settle(window: window)
            }
            let heading = try await requireElement(in: window, label: title)
            settle(window: window)
            let bounds = window.bounds
            let headingFrame = window.convert(heading.accessibilityFrame, from: window.screen.coordinateSpace)
            XCTAssertTrue(bounds.intersects(headingFrame), "\(name)-\(variant.name): title \(title) is off screen: \(headingFrame)")
            for element in HostedAccessibility.elements(in: window) {
                let frame = window.convert(element.accessibilityFrame, from: window.screen.coordinateSpace)
                // A scroll view can keep rows above or below the viewport mounted.
                guard frame.maxY > bounds.minY, frame.minY < bounds.maxY else { continue }
                let context = "\(name)-\(variant.name): \(element.accessibilityLabel ?? "unlabelled") at \(frame), host \(bounds)"
                // Horizontal tab strips intentionally keep partially visible neighbours mounted.
                XCTAssertLessThanOrEqual(frame.width, bounds.width + 1, context)
                if element.accessibilityLabel?.isEmpty == false {
                    XCTAssertGreaterThan(frame.width, 0, context)
                }
            }
        }
    }
}
@MainActor
final class ProfileCreationHostedTests: XCTestCase {
    func testCreateProfileLayoutOnPhoneLight() async throws { try await captureCreationLayout("phone-light") }
    func testCreateProfileLayoutOnPhoneDark() async throws { try await captureCreationLayout("phone-dark") }
    func testCreateProfileLayoutWithLargeText() async throws { try await captureCreationLayout("phone-ax5") }
    func testCreateProfileLayoutOnDuoOuter() async throws { try await captureCreationLayout("duo-outer") }
    func testCreateProfileLayoutOnDuoInner() async throws { try await captureCreationLayout("duo-inner") }

    func testSupportedServerKeepsInheritanceOffUntilSelected() async throws {
        let requests = LockedTestValue<[[String: Bool]]>([])
        let window = try await openCreation(requests: requests)
        defer { attachFailureScreenshot(window, name: "new-profile-before-inheritance") }
        let choice = try await inheritanceSwitch(in: window)
        XCTAssertFalse(choice.isOn)
        try await submit(in: window)
        try await requireProfile("heir", in: window)
        XCTAssertEqual(requests.value, [["clone_config": false]])
    }

    func testCloneChoiceIsSentWithInheritanceOff() async throws {
        let requests = LockedTestValue<[[String: Bool]]>([])
        let window = try await openCreation(requests: requests)
        let clone = try XCTUnwrap(window.firstView(ofType: UISwitch.self))
        clone.setOn(true, animated: false)
        clone.sendActions(for: .valueChanged)
        try await submit(in: window)
        try await requireProfile("heir", in: window)
        XCTAssertEqual(requests.value, [["clone_config": true]])
    }

    func testSelectedInheritanceSendsOptInAndShowsTheSharedReceipt() async throws {
        let fixture = try profileCreateFixture()
        let receipt = try XCTUnwrap(fixture["response"] as? [String: Any])
        let warnings = try XCTUnwrap(receipt["warnings"] as? [String])
        let requests = LockedTestValue<[[String: Bool]]>([])
        let window = try await openCreation(requests: requests, receipt: receipt)
        let choice = try await inheritanceSwitch(in: window)
        choice.setOn(true, animated: false)
        choice.sendActions(for: .valueChanged)
        try await submit(in: window)
        _ = try await requireElement(in: window, label: "Profile created")
        _ = try await requireElement(in: window, label: "API keys")
        _ = try await requireElement(in: window, label: "Account logins")
        for warning in warnings { _ = try await requireElement(in: window, label: warning) }
        let optIn = try XCTUnwrap((fixture["request"] as? [String: Any])?["inherit_credentials"] as? Bool)
        XCTAssertEqual(requests.value, [["clone_config": false, "inherit_credentials": optIn]])
    }

    func testWarningsSurviveAProfileListRefreshFailure() async throws {
        let receipt = try XCTUnwrap(profileCreateFixture()["response"] as? [String: Any])
        let warnings = try XCTUnwrap(receipt["warnings"] as? [String])
        let warning = try XCTUnwrap(warnings.first)
        let requests = LockedTestValue<[[String: Bool]]>([])
        let failedRefresh = LockedTestValue(false)
        let window = try await openCreation(requests: requests, receipt: ["warnings": warnings],
                                            failedRefresh: failedRefresh)
        try await submit(in: window)
        let refreshFailed = await awaitCondition { failedRefresh.value }
        XCTAssertTrue(refreshFailed)
        _ = try await requireElement(in: window, label: "Profile created")
        _ = try await requireElement(in: window, label: warning)
        let done = try XCTUnwrap(HostedAccessibility.toolbarAction("Done", in: window))
        XCTAssertTrue(HostedAccessibility.activate(done))
        try await requireProfile("heir", in: window)
        XCTAssertEqual(requests.value.count, 1)
    }

    func testLostCreateReplyFindsTheProfileWithoutPostingAgain() async throws {
        let requests = LockedTestValue<[[String: Bool]]>([])
        let window = try await openCreation(requests: requests, loseReply: true)
        try await submit(in: window)
        _ = try await requireElement(in: window, label: "Profile exists")
        XCTAssertNil(HostedAccessibility.toolbarAction("Create", in: window))
        let done = try XCTUnwrap(HostedAccessibility.toolbarAction("Done", in: window))
        XCTAssertTrue(HostedAccessibility.activate(done))
        try await requireProfile("heir", in: window)
        XCTAssertEqual(requests.value.count, 1)
    }

    private func openCreation(
        requests: LockedTestValue<[[String: Bool]]>,
        receipt: [String: Any] = [:],
        loseReply: Bool = false,
        failedRefresh: LockedTestValue<Bool>? = nil,
        variant: HostedVariant? = nil
    ) async throws -> UIWindow {
        let server = try XCTUnwrap(URL(string: "https://profile-create-\(UUID().uuidString.lowercased()).example.test"))
        let host = try XCTUnwrap(server.host)
        let created = ["name": "heir"]
        let response = try JSONSerialization.data(withJSONObject: receipt.merging(["ok": true, "profile": created]) { _, value in value })
        DeferredMockURLProtocol.setOnRequest({ load in
            switch (load.request.httpMethod, load.request.url?.path) {
            case ("GET", "/api/profiles"):
                if let failedRefresh, !requests.value.isEmpty {
                    failedRefresh.value = true
                    load.complete(withJSON: #"{"error":"profile list unavailable"}"#, statusCode: 503)
                    return
                }
                var rows = [["name": "default"]]
                if !requests.value.isEmpty { rows.append(created) }
                let body: [String: Any] = ["active": "default", "profiles": rows]
                if let data = try? JSONSerialization.data(withJSONObject: body) {
                    load.complete(withJSON: String(decoding: data, as: UTF8.self))
                } else {
                    load.fail(with: URLError(.cannotDecodeContentData))
                }
            case ("GET", "/api/models"):
                load.complete(withJSON: #"{"models":[]}"#)
            case ("POST", "/api/profile/create"):
                do {
                    let body = try apiTestJSONBody(from: load.request)
                    XCTAssertEqual(body["name"] as? String, "heir")
                    requests.value.append(body.compactMapValues { $0 as? Bool })
                    if loseReply {
                        load.fail(with: URLError(.networkConnectionLost))
                    } else {
                        load.complete(withJSON: String(decoding: response, as: UTF8.self))
                    }
                } catch {
                    load.fail(with: error)
                }
            default:
                load.complete(withJSON: #"{"error":"not_found"}"#, statusCode: 404)
            }
        }, forHost: host)
        let previousHook = UITestURLSessionHook.configure
        UITestURLSessionHook.configure = { $0.protocolClasses = [DeferredMockURLProtocol.self] }
        addTeardownBlock { @MainActor in
            HostedScene.dismantleWindows()
            UITestURLSessionHook.configure = previousHook
            DeferredMockURLProtocol.setOnRequest(nil, forHost: host)
            ActiveServerProfile.record(nil, for: server)
        }
        let window = try hostWindow(NavigationStack {
            DefaultProfilePickerView(server: server, currentDefaultProfileName: nil, onSave: { _ in })
        }, size: variant?.size ?? HostedSize.phone) { traits in
            if let variant {
                traits.userInterfaceStyle = variant.style
                traits.preferredContentSizeCategory = variant.textSize
            }
        }
        try await requireProfile("default", in: window)
        let newProfile = try await requireElement(in: window, label: "New profile")
        XCTAssertTrue(HostedAccessibility.activate(newProfile))
        _ = try await requireElement(in: window, label: "Clone config from active profile")
        return window
    }

    private func inheritanceSwitch(in window: UIWindow) async throws -> UISwitch {
        let row = try await requireElement(in: window, "The supported server's inheritance switch is missing") {
            $0.accessibilityLabel?.contains("Share main profile credentials") == true
        }
        return try XCTUnwrap(window.firstView(ofType: UISwitch.self) { $0.accessibilityFrame.intersects(row.accessibilityFrame) })
    }

    private func profileCreateFixture() throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("profile-create")) as? [String: Any])
    }

    private func captureCreationLayout(_ name: String) async throws {
        let variant = try XCTUnwrap(HostedVariant.gallery.first { $0.name == name })
        let receipt = try XCTUnwrap(profileCreateFixture()["response"] as? [String: Any])
        let window = try await openCreation(requests: LockedTestValue([]), receipt: receipt, variant: variant)
        try enterProfileName(in: window)
        let label: (NSObject) -> Bool = {
            $0.accessibilityLabel?.contains("Share main profile credentials") == true
        }
        let option = try await (name == "phone-ax5"
            ? requireElementScrolling(in: window, "Inheritance must be reachable in the creation form", where: label)
            : requireElement(in: window, "Inheritance must be visible in the creation form", where: label))
        XCTAssertGreaterThan(option.accessibilityFrame.width, 0)
        XCTAssertLessThanOrEqual(option.accessibilityFrame.width, window.bounds.width)
        if keepsHostedScreenshots && name == "phone-ax5" {
            let form = try XCTUnwrap(window.rootViewController?.presentedViewController?.view.firstView(ofType: UIScrollView.self) {
                $0.bounds.height > 300
            })
            let optionFrame = form.convert(option.accessibilityFrame, from: window.screen.coordinateSpace)
            form.scrollRectToVisible(optionFrame.insetBy(dx: 0, dy: -16), animated: false)
        }
        attachHostedScreenshot(window, name: "new-profile-\(name)")
        let choice = try await inheritanceSwitch(in: window)
        choice.setOn(true, animated: false)
        choice.sendActions(for: .valueChanged)
        try await pressCreate(in: window)
        _ = try await requireElement(in: window, label: "Profile created")
        let firstItem = try await requireElement(in: window, label: "API keys", "The receipt must open at its first item")
        let firstFrame = window.convert(firstItem.accessibilityFrame, from: window.screen.coordinateSpace)
        XCTAssertTrue(window.bounds.contains(firstFrame), "The first receipt item must be visible")
        attachHostedScreenshot(window, name: "profile-create-receipt-\(name)")
    }

    private func requireProfile(_ name: String, in window: UIWindow) async throws {
        _ = try await requireElement(in: window) {
            HostedAccessibility.identifier(of: $0) == "settings-profile-row-\(name)"
        }
    }

    private func submit(in window: UIWindow) async throws {
        try enterProfileName(in: window)
        try await pressCreate(in: window)
    }

    private func enterProfileName(in window: UIWindow) throws {
        let field = try XCTUnwrap(window.firstView(ofType: UITextField.self) { $0.placeholder == "Profile name" })
        field.text = "heir"
        field.sendActions(for: .editingChanged)
    }

    private func pressCreate(in window: UIWindow) async throws {
        let button = try await requireElement(in: window) {
            $0.accessibilityLabel == "Create" && !$0.accessibilityTraits.contains(.notEnabled)
        }
        XCTAssertTrue(HostedAccessibility.activate(button))
    }
}
