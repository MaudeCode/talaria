import SwiftUI
import UIKit
import XCTest
@testable import Talaria
@testable import TalariaKit

@MainActor
private final class ScriptedAuthenticator: AppLockAuthenticating {
    let method = AppLockMethod.faceID
    var results: [AppLockAuthentication]

    init(_ results: [AppLockAuthentication]) {
        self.results = results
    }

    func authenticate(reason: String) async -> AppLockAuthentication {
        results.isEmpty ? .succeeded : results.removeFirst()
    }
}

/// The cover window the real scene notifications drive; `AppLockTests` owns when the lock itself holds.
@MainActor
final class AppLockHostedTests: XCTestCase {
    private var scene: UIWindowScene!
    private var defaults: UserDefaults!

    override func setUp() async throws {
        _ = HostedAccessibility.enableAutomation
        scene = try HostedScene.current()
        let (name, suiteDefaults) = EphemeralDefaults.make("AppLockHostedTests")
        defaults = suiteDefaults
        addTeardownBlock { [scene] in
            UserDefaults().removePersistentDomain(forName: name)
            // Every observer of the host's scene, the App's own presenter included, returns to the truth.
            await MainActor.run {
                NotificationCenter.default.post(name: UIScene.didActivateNotification, object: scene)
            }
        }
    }

    private func model(enabled: Bool = true, results: [AppLockAuthentication] = []) -> AppLockModel {
        defaults.set(enabled, forKey: AppLockModel.isEnabledKey)
        return AppLockModel(defaults: defaults, authenticator: ScriptedAuthenticator(results))
    }

    private func post(_ name: Notification.Name) {
        NotificationCenter.default.post(name: name, object: scene)
    }

    private var visibleCover: UIWindow? {
        scene.windows.first { $0.accessibilityIdentifier == AppLockCoverPresenter.windowIdentifier && !$0.isHidden }
    }

    private func unlockButton(in cover: UIWindow) -> NSObject? {
        HostedAccessibility.elements(in: cover).first { $0.accessibilityLabel == String(localized: "Unlock") }
    }

    func testCoverIsUpInTheSameCallWheneverTheSceneIsNotActive() async throws {
        let model = model()
        let presenter = AppLockCoverPresenter(model: model)

        post(UIScene.willConnectNotification)
        let launchCover = try XCTUnwrap(visibleCover, "A cold launch is covered before its first frame")
        XCTAssertGreaterThan(launchCover.windowLevel, .alert, "Sheets and alerts stay beneath the cover")

        post(UIScene.didActivateNotification)
        await model.authentication?.value
        let uncovered = await awaitCondition { self.visibleCover == nil }
        XCTAssertTrue(uncovered, "Unlocking and activating uncovers the app")

        for name in [UIScene.willDeactivateNotification, UIScene.didEnterBackgroundNotification,
                     UIScene.willEnterForegroundNotification] {
            post(name)
            XCTAssertNotNil(visibleCover, "\(name.rawValue) must put the cover up before the system's snapshot")
        }

        post(UIScene.didActivateNotification)
        XCTAssertNil(visibleCover)
        withExtendedLifetime(presenter) {}
    }

    func testAnOffLockNeverCovers() {
        let presenter = AppLockCoverPresenter(model: model(enabled: false))
        post(UIScene.willConnectNotification)
        post(UIScene.willDeactivateNotification)
        XCTAssertNil(visibleCover)
        post(UIScene.didActivateNotification)
        withExtendedLifetime(presenter) {}
    }

    func testLockedCoverTakesTheKeyWindowAndOffersUnlockOnlyWhileActive() async throws {
        let model = model(results: [.cancelled])
        let presenter = AppLockCoverPresenter(model: model)
        post(UIScene.willConnectNotification)
        let cover = try XCTUnwrap(visibleCover)
        XCTAssertNil(unlockButton(in: cover), "The app switcher shows the icon alone")

        post(UIScene.didActivateNotification)
        await model.authentication?.value
        let offered = await awaitCondition { self.unlockButton(in: cover) != nil }
        XCTAssertTrue(offered, "A cancel leaves Unlock")
        XCTAssertTrue(cover.isKeyWindow, "Keys must not reach the app behind the lock")

        post(UIScene.willDeactivateNotification)
        let withdrawn = await awaitCondition { self.unlockButton(in: cover) == nil }
        XCTAssertTrue(withdrawn, "The switcher never shows Unlock")

        post(UIScene.didActivateNotification)
        model.unlock()
        await model.authentication?.value
        let uncovered = await awaitCondition { self.visibleCover == nil }
        XCTAssertTrue(uncovered)
        XCTAssertFalse(cover.isKeyWindow, "The app's own window gets the keyboard back")
        withExtendedLifetime(presenter) {}
    }

    func testContentViewQueuesAnIntentDeepLinkUntilUnlock() async throws {
        // Its own router: the test host's ContentView drains the shared one.
        let router = AppIntentRouter()
        let model = model(results: [.cancelled])
        model.sceneDidChange(.active, scene: "hosted")
        await model.authentication?.value

        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(
            fixture.root(intentRouter: router, appLock: model)
        )
        let link = try XCTUnwrap(TalariaDeepLink.openAppURL)
        router.requestDeepLink(link)
        let queued = await awaitCondition { model.queuedDeepLinks == [link] }
        XCTAssertTrue(queued, "The router drains into the lock's queue, not into navigation")
        XCTAssertNil(router.pendingRoute)

        model.unlock()
        await model.authentication?.value
        let routed = await awaitCondition { model.queuedDeepLinks.isEmpty }
        XCTAssertTrue(routed, "Unlocking routes what the lock held")
        withExtendedLifetime(window) {}
    }

    private static let addServerLink = URL(string:
        "\(TalariaDeepLink.scheme)://add-server?url=http%3A%2F%2F100.64.9.9%3A8790&password=p%2Bw&name=Phone%20test")!

    /// TAL-2623: the add-server link waits behind the lock like any link, then opens Add Server prefilled, adding nothing.
    func testAnAddServerLinkWaitsForUnlockThenOpensAddServerPrefilledInDevBuilds() async throws {
        let router = AppIntentRouter()
        let model = model(results: [.cancelled])
        model.sceneDidChange(.active, scene: "hosted")
        await model.authentication?.value
        let fixture = try FixtureApp(for: self)
        let servers = fixture.environment.authManager.servers
        let window = try hostWindow(
            fixture.root(intentRouter: router, appLock: model, acceptsAddServerLinks: true)
        )

        router.requestDeepLink(Self.addServerLink)
        let queued = await awaitCondition { model.queuedDeepLinks == [Self.addServerLink] }
        XCTAssertTrue(queued, "A locked app holds the link")

        model.unlock()
        await model.authentication?.value
        let url = await awaitElement(in: window) { $0.accessibilityValue == "http://100.64.9.9:8790" }
        XCTAssertNotNil(url, "Unlocking opens Add Server with the link's URL")
        let password = await awaitElement(in: window) { $0.accessibilityValue == String(repeating: "•", count: "p+w".count) }
        XCTAssertNotNil(password, "and its password, masked")
        attachHostedScreenshot(window, name: "add-server-link-prefilled")
        try await openConnectionOptions(in: window)
        let name = await awaitElement(in: window) { $0.accessibilityValue == "Phone test" }
        XCTAssertNotNil(name, "and its name")
        XCTAssertEqual(fixture.environment.authManager.servers, servers, "Nothing is added until Continue is tapped")
        withExtendedLifetime(window) {}
    }

    /// TAL-2623: Add Server for a server already in the list shows that server's own identity, so Add keeps it.
    func testAddServerForAListedServerShowsItsOwnIdentity() async throws {
        let fixture = try FixtureApp(for: self)
        let auth = fixture.environment.authManager
        let account = try XCTUnwrap(auth.servers.first)
        auth.updateServerIdentity(account, displayName: "Home Lab", initials: "HL", headerLogoColorHex: account.headerLogoColorHex)
        auth.flushServerIdentityEdits()
        let window = try hostWindow(AddServerView(
            authManager: auth,
            prefill: TalariaDeepLink.AddServer(url: account.urlString, password: "p", name: "Phone test")
        ))

        try await openConnectionOptions(in: window)
        let name = await awaitElement(in: window) { $0.accessibilityValue == "Home Lab" }
        XCTAssertNotNil(name, "The listed server's name replaces the link's")
    }

    /// Pushes Add Server's Connection options page, where the server's identity is edited (TAL-2050).
    private func openConnectionOptions(in window: UIWindow) async throws {
        let row = try await requireElement(in: window, "Add Server has no Connection options") {
            $0.accessibilityLabel == "Connection options" && $0.accessibilityTraits.contains(.button)
        }
        XCTAssertTrue(HostedAccessibility.activate(row))
    }

    /// TAL-2623: App Store and TestFlight builds never open a link that carries a password.
    func testOtherBuildsIgnoreAnAddServerLink() async throws {
        let router = AppIntentRouter()
        let fixture = try FixtureApp(for: self)
        let window = try hostWindow(
            fixture.root(intentRouter: router, appLock: model(enabled: false), acceptsAddServerLinks: false)
        )

        router.requestDeepLink(Self.addServerLink)
        let routed = await awaitCondition { router.pendingRoute == nil }
        XCTAssertTrue(routed)
        attachHostedScreenshot(window, name: "add-server-link-ignored")
        XCTAssertNil(window.rootViewController?.presentedViewController, "No sheet opens")
    }

    /// TAL-2867: a Talaria Dev build's baked add-server link for `server`, applied once for build "1".
    private func preloaded(_ server: URL, password: String = "", name: String = "TAL-1") -> PreloadedServer {
        var link = URLComponents(string: "\(TalariaDeepLink.scheme)://add-server")!
        link.queryItems = [URLQueryItem(name: "url", value: server.absoluteString),
                           URLQueryItem(name: "password", value: password), URLQueryItem(name: "name", value: name)]
        return PreloadedServer(accepts: true, link: link.url!.absoluteString, build: "1", defaults: defaults)
    }

    /// TAL-2867: after unlock, the build signs in to its baked server and names it, presenting nothing.
    func testABakedServerSignsInAfterUnlockWithNoSheet() async throws {
        let model = model(results: [.cancelled])
        model.sceneDidChange(.active, scene: "hosted")
        await model.authentication?.value
        let fixture = try FixtureApp(for: self)
        let auth = fixture.environment.authManager
        let second = UITestFixtureEnvironment.secondServerURL
        let window = try hostWindow(fixture.root(appLock: model, preloadedServer: preloaded(second)))

        model.unlock()
        await model.authentication?.value
        let switched = await awaitCondition {
            auth.state == .loggedIn(server: second) && auth.servers.first { $0.id == second.absoluteString }?.displayName == "TAL-1"
        }
        XCTAssertTrue(switched, "Unlocking signs in to the baked server under the link's name: \(auth.servers)")
        XCTAssertNil(window.rootViewController?.presentedViewController, "No sheet opens")
        // The rebuilt root has loaded the baked server's chats, so teardown never lands inside the rebuild.
        try await expectSidebar(in: window, lists: UITestFixtureURLProtocol.secondServerSessionTitle,
                                notListing: UITestFixtureURLProtocol.sessionTitle)
    }

    /// TAL-2867: on a fresh install the baked server's chats replace onboarding.
    func testABakedServerReplacesOnboardingOnAFreshInstall() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.authRequiredArgument], configured: false, for: self)
        let window = try hostWindow(fixture.root(
            appLock: model(enabled: false),
            preloadedServer: preloaded(UITestFixtureEnvironment.serverURL, password: UITestFixtureEnvironment.fixturePassword)
        ))

        _ = try await requireElement(in: window, "The baked server did not land on New Chat") {
            $0.accessibilityLabel?.hasPrefix("New Chat,") == true
        }
        XCTAssertEqual(fixture.environment.authManager.state, .loggedIn(server: UITestFixtureEnvironment.serverURL))
        try await expectSidebar(in: window, lists: UITestFixtureURLProtocol.sessionTitle,
                                notListing: UITestFixtureURLProtocol.secondServerSessionTitle)
    }

    /// TAL-2867: a baked server that refuses the password adds nothing and opens Add Server prefilled with the reason.
    func testARefusedBakedServerOpensAddServerWithTheReason() async throws {
        let fixture = try FixtureApp([UITestFixtureEnvironment.authRequiredArgument], configured: false, for: self)
        let window = try hostWindow(fixture.root(
            appLock: model(enabled: false),
            preloadedServer: preloaded(UITestFixtureEnvironment.serverURL, password: "not-the-password")
        ))

        _ = try await requireElement(in: window, "Add Server did not open with the baked URL") {
            $0.accessibilityValue == UITestFixtureEnvironment.serverURL.absoluteString
        }
        attachHostedScreenshot(window, name: "baked-server-refused")
        // The reason sits below the form's fold, where a lazy row exists only once scrolled to.
        let message = APIError.unauthorized.localizedDescription
        _ = try await requireElementScrolling(in: window, "Add Server showed no reason") {
            $0.accessibilityLabel?.contains(message) == true
        }
        XCTAssertEqual(fixture.environment.authManager.servers, [], "A refused password added a server")
    }
}
