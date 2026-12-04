import XCTest
@testable import TalariaKit

/// TAL-2867: a Talaria Dev build signs in to the server it was archived with once per build, and keeps one such slot.
@MainActor
final class PreloadedServerTests: XCTestCase {
    private let defaults = UserDefaults.ephemeral("PreloadedServerTests")

    /// Signed in to a.test; every `*.test` server but `refuses.test` accepts any sign-in.
    private func manager() async -> AuthManager {
        let open = MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false))
        let refusing = MockAuthAPIClient(
            authStatus: AuthStatusResponse(authEnabled: true, loggedIn: false),
            loginResponse: LoginResponse(ok: false, message: nil, error: "nope")
        )
        let client = { (url: URL) -> MockAuthAPIClient in url.host == "refuses.test" ? refusing : open }
        let manager = AuthManager(
            keychain: InMemoryKeychainStore(),
            clientFactory: client,
            probeClientFactory: { url, _, _ in client(url) },
            headerStore: CustomHeaderStore(),
            cookieStorage: URLSessionConfiguration.ephemeral.httpCookieStorage!,
            profileEntityCache: ProfileEntityCache(defaults: nil),
            serverRegistry: ServerRegistry.inMemory()
        )
        await manager.configure(serverURLString: "https://a.test", password: "")
        return manager
    }

    private func build(_ build: String, links host: String, name: String = "TAL-1", accepts: Bool = true) -> PreloadedServer {
        PreloadedServer(
            accepts: accepts,
            link: "\(TalariaDeepLink.scheme)://add-server?url=https%3A%2F%2F\(host)&password=pw&name=\(name)",
            build: build, defaults: defaults
        )
    }

    private func active(_ manager: AuthManager) -> String? { manager.state.server?.absoluteString }

    func testEachBuildSignsInToItsServerOnceAndNamesIt() async throws {
        let manager = await manager()
        let failure = await build("1", links: "b.test").apply(to: manager)
        XCTAssertNil(failure)
        XCTAssertEqual(active(manager), "https://b.test")
        XCTAssertEqual(manager.servers.first { $0.id == "https://b.test" }?.displayName, "TAL-1")

        manager.switchActiveServer(to: try XCTUnwrap(manager.servers.first { $0.id == "https://a.test" }))
        _ = await build("1", links: "b.test").apply(to: manager)
        XCTAssertEqual(active(manager), "https://a.test", "A relaunch of the same build stays on the server the user chose")

        _ = await build("2", links: "b.test").apply(to: manager)
        XCTAssertEqual(active(manager), "https://b.test", "The next build applies its own link")
    }

    func testABuildThatTakesNoAddServerLinksIgnoresItsBakedLink() async {
        let manager = await manager()
        let failure = await build("1", links: "b.test", accepts: false).apply(to: manager)
        XCTAssertNil(failure)
        XCTAssertEqual(manager.servers.map(\.id), ["https://a.test"])
        XCTAssertEqual(active(manager), "https://a.test")
        XCTAssertNil(defaults.string(forKey: PreloadedServer.appliedBuildKey), "An ignored link does not use up the build")
    }

    func testAnotherURLReplacesOnlyTheServerAnEarlierBuildPreloaded() async {
        let manager = await manager()
        _ = await manager.addServer(serverURLString: "https://c.test", password: "")
        _ = await build("1", links: "b.test").apply(to: manager)

        _ = await build("2", links: "d.test", name: "TAL-2").apply(to: manager)

        XCTAssertEqual(Set(manager.servers.map(\.id)), ["https://a.test", "https://c.test", "https://d.test"])
        XCTAssertEqual(active(manager), "https://d.test")
    }

    func testABakedURLAlreadyAddedByHandIsNeverRemovedByALaterBuild() async {
        let manager = await manager()
        _ = await manager.addServer(serverURLString: "https://c.test", password: "")
        _ = await build("1", links: "c.test").apply(to: manager)

        _ = await build("2", links: "d.test", name: "TAL-2").apply(to: manager)

        XCTAssertEqual(Set(manager.servers.map(\.id)), ["https://a.test", "https://c.test", "https://d.test"])
    }

    func testARefusedSignInAddsNothingAndReturnsTheLinkWithTheReasonOnce() async {
        let manager = await manager()
        let preloaded = build("1", links: "refuses.test")

        let failure = await preloaded.apply(to: manager)

        XCTAssertEqual(failure, TalariaDeepLink.AddServer(url: "https://refuses.test", password: "pw", name: "TAL-1",
                                                          failure: APIError.unauthorized.localizedDescription))
        XCTAssertEqual(manager.servers.map(\.id), ["https://a.test"])
        let relaunched = await preloaded.apply(to: manager)
        XCTAssertNil(relaunched, "A build tries its link once, whatever the outcome")
    }
}
