import XCTest
@testable import TalariaKit

@MainActor
final class AuthManagerStateTests: XCTestCase {
    private struct PreconditionFailure: Error {}

    private let cookieStorage = URLSessionConfiguration.ephemeral.httpCookieStorage!
    private let profileEntityCache = ProfileEntityCache(defaults: nil)

    private func recoveryManager(
        status: AuthStatusResponse = AuthStatusResponse(authEnabled: true, loggedIn: false),
        password: String? = nil,
        oidcProfile: String? = nil
    ) throws -> (AuthManager, MockAuthAPIClient, URL) {
        let server = URL(string: "https://recovery.test")!
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory()
        try registry.activate(url: server)
        if let password { try keychain.save(password, forKey: .serverPassword, scope: server.absoluteString) }
        if let oidcProfile { try keychain.save(oidcProfile, forKey: .authenticatedProfile, scope: server.absoluteString) }
        let client = MockAuthAPIClient(authStatus: status)
        let manager = AuthManager(
            keychain: keychain, clientFactory: { _ in client },
            probeClientFactory: { _, _, _ in client }, headerStore: CustomHeaderStore(),
            cookieStorage: cookieStorage, profileEntityCache: profileEntityCache,
            serverRegistry: registry
        )
        return (manager, client, server)
    }

    func testConfirmedSessionLossPreservesStateAndCookies() async throws {
        let (manager, client, server) = try recoveryManager()
        cookieStorage.setCookie(try makeSessionCookie(for: server))
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value
        XCTAssertEqual(manager.state, .loggedIn(server: server))
        XCTAssertEqual(manager.pendingReauthentication, server)
        XCTAssertEqual(cookieStorage.cookies(for: server)?.map(\.value), ["stale-session-token"])
        XCTAssertEqual(client.authStatusCallCount, 1)
        XCTAssertTrue(manager.reauthenticationOffersPassword)
        XCTAssertFalse(manager.reauthenticationOffersSSO)
    }

    func testIntactSessionKeepsCookiesWithoutPromptOrRetry() async throws {
        let (manager, client, server) = try recoveryManager(status: AuthStatusResponse(loggedIn: true), password: "secret")
        cookieStorage.setCookie(try makeSessionCookie(for: server))
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value
        XCTAssertEqual(manager.state, .loggedIn(server: server))
        XCTAssertNil(manager.pendingReauthentication)
        XCTAssertEqual(cookieStorage.cookies(for: server)?.count, 1)
        XCTAssertTrue(client.loginPasswords.isEmpty)
    }

    func testTenConcurrentUnauthorizedErrorsCoalesceIntoOneProbe() async throws {
        let (manager, client, server) = try recoveryManager()
        client.authStatusDelay = .milliseconds(30)
        for _ in 0..<10 { manager.handleAPIError(APIError.unauthorized) }
        await manager.recoveryTask?.value
        manager.handleAPIError(APIError.unauthorized)
        XCTAssertEqual(client.authStatusCallCount, 1)
        XCTAssertEqual(manager.pendingReauthentication, server)
    }

    func testProbeUnauthorizedConfirmsLossButNetworkFailureDoesNot() async throws {
        let (manager, client, server) = try recoveryManager()
        client.authStatusError = URLError(.notConnectedToInternet)
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value
        XCTAssertNil(manager.pendingReauthentication)
        client.authStatusError = APIError.unauthorized
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value
        XCTAssertEqual(manager.pendingReauthentication, server)
    }

    func testUnauthorizedProbeOffersHeaderRepairBeforeRediscoveringSignInMethods() async throws {
        for usesSSO in [false, true] {
            let (manager, client, server) = try recoveryManager(oidcProfile: usesSSO ? "fixture-profile" : nil)
            client.authStatusError = APIError.unauthorized
            manager.handleAPIError(APIError.unauthorized)
            await manager.recoveryTask?.value
            XCTAssertEqual(manager.pendingReauthentication, server)
            XCTAssertFalse(manager.reauthenticationOffersSSO)
            XCTAssertFalse(manager.reauthenticationOffersPassword)

            client.authStatusError = nil
            client.authStatusResponse = AuthStatusResponse(
                authEnabled: true, loggedIn: false, passwordAuthEnabled: !usesSSO,
                oidcEnabled: usesSSO, oidcNativeHandoffEnabled: usesSSO
            )
            await manager.configure(
                serverURLString: server.absoluteString, password: "",
                customHeaders: [CustomHeader(name: "X-Fixture", value: "repaired")]
            )
            XCTAssertEqual(manager.pendingReauthentication, server)
            XCTAssertEqual(manager.reauthenticationOffersSSO, usesSSO)
            XCTAssertEqual(manager.reauthenticationOffersPassword, !usesSSO)
            if usesSSO { XCTAssertNil(manager.lastErrorMessage) }
        }
    }

    func testRecoverySignInMethodsFollowCapabilitiesAndOIDCMarker() async throws {
        for (status, marker, sso, password) in [
            (AuthStatusResponse(loggedIn: false), "fixture-profile", true, false),
            (AuthStatusResponse(loggedIn: false, passwordAuthEnabled: false, oidcEnabled: false), "fixture-profile", false, false),
            (AuthStatusResponse(loggedIn: false, passwordAuthEnabled: false, oidcEnabled: true, oidcNativeHandoffEnabled: false), "fixture-profile", false, false),
            (AuthStatusResponse(loggedIn: false, passwordAuthEnabled: false, oidcEnabled: true), "fixture-profile", false, false),
            (AuthStatusResponse(loggedIn: false, passwordAuthEnabled: true, oidcEnabled: false), "fixture-profile", false, true),
            (AuthStatusResponse(loggedIn: false, passwordAuthEnabled: false, oidcNativeHandoffEnabled: true), nil, true, false),
            (AuthStatusResponse(loggedIn: false, passwordAuthEnabled: true, oidcNativeHandoffEnabled: true), nil, true, true),
            (AuthStatusResponse(loggedIn: false, passwordAuthEnabled: true), nil, false, true)
        ] {
            let (manager, _, _) = try recoveryManager(status: status, oidcProfile: marker)
            manager.handleAPIError(APIError.unauthorized)
            await manager.recoveryTask?.value
            XCTAssertEqual(manager.reauthenticationOffersSSO, sso)
            XCTAssertEqual(manager.reauthenticationOffersPassword, password)
        }
    }

    func testRetainedPasswordRetriesBeforePromptAndOnlyOnce() async throws {
        let (manager, client, server) = try recoveryManager(password: "secret")
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value
        XCTAssertNil(manager.pendingReauthentication)
        XCTAssertEqual(client.loginPasswords, ["secret"])
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value
        XCTAssertEqual(manager.pendingReauthentication, server)
        XCTAssertEqual(client.loginPasswords, ["secret"])
    }

    func testFailedRetainedPasswordShowsPromptAndManualRetryDismissesIt() async throws {
        let (manager, client, server) = try recoveryManager(password: "stale")
        client.loginResponse = LoginResponse(ok: false, message: nil, error: nil)
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value
        XCTAssertEqual(manager.state, .loggedIn(server: server))
        XCTAssertEqual(manager.pendingReauthentication, server)
        XCTAssertEqual(client.loginPasswords, ["stale"])
        client.loginResponse = LoginResponse(ok: true, message: nil, error: nil)
        await manager.configure(serverURLString: server.absoluteString, password: "fresh")
        XCTAssertNil(manager.pendingReauthentication)
        XCTAssertEqual(manager.state, .loggedIn(server: server))
    }

    /// TAL-2227: the expired-session sheet's sign-in over real HTTP with two saved plain-http servers. After a
    /// relaunch restores the saved cookies, one server restarts with a new password: the retained password fails,
    /// and the password typed in the sheet must restore reads and writes in place, survive the next relaunch,
    /// and leave the other server signed in.
    func testRecoverySheetSignInRestoresReadsAndWritesForOneOfTwoServers() async throws {
        let first = try PasswordServer(password: "first-old")
        let second = try PasswordServer(password: "second")
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory()
        func launch() -> (AuthManager, (URL) -> APIClient) {
            let cookies = ServerCookieStore(keychain: keychain)
            let client = { (url: URL) in
                APIClient(baseURL: url, cookieStorage: cookies.storage(for: url), cookiePersistence: { try cookies.persist(for: url) })
            }
            let manager = AuthManager(
                keychain: keychain, clientFactory: client, headerStore: CustomHeaderStore(), cookieStore: cookies,
                profileEntityCache: profileEntityCache, serverRegistry: registry
            )
            return (manager, client)
        }
        let (added, _) = launch()
        let addedSecond = await added.addServer(serverURLString: second.url.absoluteString, password: "second")
        let addedFirst = await added.addServer(serverURLString: first.url.absoluteString, password: "first-old")
        XCTAssertEqual([addedSecond, addedFirst], [.added(second.url), .added(first.url)])

        let (manager, client) = launch()
        first.restart(password: "first-new")
        do {
            _ = try await client(first.url).sessions()
            XCTFail("A restarted server must reject the old session")
        } catch {
            manager.handleAPIError(error, server: first.url)
        }
        await manager.recoveryTask?.value
        XCTAssertEqual(manager.pendingReauthentication, first.url)

        let sheetHeaders = manager.currentCustomHeaders
        await manager.configure(serverURLString: first.url.absoluteString, password: "wrong", customHeaders: sheetHeaders) {
            manager.pendingReauthentication == first.url
        }
        XCTAssertEqual(manager.pendingReauthentication, first.url)
        XCTAssertNotNil(manager.lastErrorMessage)

        await manager.configure(serverURLString: first.url.absoluteString, password: "first-new", customHeaders: sheetHeaders) {
            manager.pendingReauthentication == first.url
        }
        XCTAssertNil(manager.lastErrorMessage)
        XCTAssertNil(manager.pendingReauthentication)
        XCTAssertEqual(manager.state, .loggedIn(server: first.url))
        XCTAssertEqual(manager.servers.map(\.id).sorted(), [first.url, second.url].map(\.absoluteString).sorted())
        _ = try await client(first.url).sessions()
        let renamed = try await client(first.url).renameSession(id: "fixture", title: "Renamed")
        XCTAssertEqual(renamed.ok, true)

        let (relaunched, relaunchedClient) = launch()
        XCTAssertEqual(relaunched.state, .loggedIn(server: first.url))
        _ = try await relaunchedClient(first.url).sessions()
        _ = try await relaunchedClient(second.url).sessions()
    }

    func testSwitchServerIgnoresPendingProbeAndOldServerErrors() async throws {
        let (manager, client, server) = try recoveryManager()
        client.authStatusDelay = .milliseconds(30)
        _ = await manager.addServer(serverURLString: "https://second.test", password: "secret")
        let original = try XCTUnwrap(manager.servers.first { $0.id == server.absoluteString })
        let second = try XCTUnwrap(manager.servers.first { $0.id != server.absoluteString })
        manager.switchActiveServer(to: original)
        let probeCount = client.authStatusCallCount
        manager.handleAPIError(APIError.unauthorized, server: server)
        let recovery = manager.recoveryTask
        manager.switchActiveServer(to: second)
        await recovery?.value
        manager.handleAPIError(APIError.unauthorized, server: server)
        XCTAssertNil(manager.pendingReauthentication)
        XCTAssertNil(manager.recoveryTask)
        XCTAssertEqual(manager.activeServerID, second.id)
        XCTAssertEqual(client.authStatusCallCount, probeCount)
    }

    func testSignOutAndAddingAnotherServerDismissRecovery() async throws {
        let (manager, _, server) = try recoveryManager()
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value
        XCTAssertEqual(manager.pendingReauthentication, server)
        _ = await manager.addServer(serverURLString: "https://second.test", password: "secret")
        XCTAssertNil(manager.pendingReauthentication)
        XCTAssertEqual(manager.activeServerID, "https://second.test")
        manager.switchActiveServer(to: try XCTUnwrap(manager.servers.first { $0.id == server.absoluteString }))
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value
        await manager.signOut()
        XCTAssertNil(manager.pendingReauthentication)
        XCTAssertEqual(manager.activeServerID, "https://second.test")
        await manager.signOut()
        XCTAssertEqual(manager.state, .unconfigured)
    }

    func testRecoveryProbeCapturesOriginalHeadersAndCookieJar() async throws {
        let server = URL(string: "https://probe.test")!
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory()
        try registry.activate(url: server)
        let headers = [CustomHeader(name: "X-Fixture", value: "original")]
        try keychain.save(try XCTUnwrap(headers.encodedForStorage()), forKey: .customHeaders, scope: server.absoluteString)
        let client = MockAuthAPIClient(authStatus: AuthStatusResponse(loggedIn: false))
        var capturedHeaders: [CustomHeader] = []
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in XCTFail("Recovery must use the explicit-header probe"); return client },
            probeClientFactory: { url, snapshot, cookies in
                XCTAssertEqual(url, server)
                XCTAssertTrue(cookies === self.cookieStorage)
                capturedHeaders = snapshot
                return client
            },
            headerStore: CustomHeaderStore(), cookieStorage: cookieStorage,
            profileEntityCache: profileEntityCache, serverRegistry: registry
        )
        manager.handleAPIError(APIError.unauthorized)
        manager.updateCustomHeaders([CustomHeader(name: "X-Fixture", value: "changed")], persist: false)
        await manager.recoveryTask?.value
        XCTAssertEqual(capturedHeaders, headers)
        XCTAssertEqual(client.authStatusCallCount, 1)
        XCTAssertEqual(manager.pendingReauthentication, server)
    }

    func testTrustedHeaderRecoveryKeepsGuidanceAndAcceptsCorrectedHeaders() async throws {
        let (manager, client, server) = try recoveryManager(status: AuthStatusResponse(
            authEnabled: true, loggedIn: false, passwordAuthEnabled: false, trustedAuthEnabled: true
        ))
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value
        XCTAssertEqual(manager.pendingReauthentication, server)
        XCTAssertFalse(manager.reauthenticationOffersSSO)
        XCTAssertFalse(manager.reauthenticationOffersPassword)
        XCTAssertEqual(manager.lastErrorMessage, AuthManager.trustedAuthNotSignedInMessage)
        client.authStatusResponse = AuthStatusResponse(
            authEnabled: true, loggedIn: true, passwordAuthEnabled: false, trustedAuthEnabled: true
        )
        let headers = [CustomHeader(name: "X-Fixture-Authorization", value: "fixture-token")]
        await manager.configure(serverURLString: server.absoluteString, password: "", customHeaders: headers)
        XCTAssertNil(manager.pendingReauthentication)
        XCTAssertEqual(manager.state, .loggedIn(server: server))
        XCTAssertEqual(manager.currentCustomHeaders, headers)
        XCTAssertTrue(client.loginPasswords.isEmpty)
    }

    func testNonUnauthorizedErrorDoesNotChangeState() async throws {
        let keychain = InMemoryKeychainStore()
        let manager = try await makeLoggedInManager(keychain: keychain, serverURLString: "https://example.test")
        let server = try XCTUnwrap(URL(string: "https://example.test"))

        manager.handleAPIError(APIError.http(statusCode: 502, body: ""))

        XCTAssertEqual(manager.state, .loggedIn(server: server))
    }

    func testSignOutFullyClearsServerAndReturnsToUnconfigured() async throws {
        let keychain = InMemoryKeychainStore()
        let client = MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: true, loggedIn: false))
        let manager = try await makeLoggedInManager(
            keychain: keychain,
            serverURLString: "https://example.test",
            client: client
        )

        await manager.signOut()

        XCTAssertEqual(manager.state, .unconfigured)
        // Server-side logout is still attempted best-effort when reachable.
        XCTAssertEqual(client.logoutCallCount, 1)
    }

    func testSignOutClearsLocalAuthWhenServerLogoutFails() async throws {
        let keychain = InMemoryKeychainStore()
        // Server unreachable: the best-effort logout throws, but local sign-out
        // must still succeed so the user can reach onboarding (issue #249).
        let client = MockAuthAPIClient(
            authStatus: AuthStatusResponse(authEnabled: true, loggedIn: false),
            logoutBehavior: .fail(APIError.network(underlying: URLError(.notConnectedToInternet)))
        )
        let manager = try await makeLoggedInManager(
            keychain: keychain,
            serverURLString: "https://example.test",
            client: client
        )

        await manager.signOut()

        XCTAssertEqual(manager.state, .unconfigured)
        XCTAssertEqual(client.logoutCallCount, 1)
    }

    func testSignOutCompletesWhenServerLogoutHangs() async throws {
        let keychain = InMemoryKeychainStore()
        // Server accepts the connection but never responds: sign-out must still
        // finish once the bounded logout times out, not hang indefinitely.
        let client = MockAuthAPIClient(
            authStatus: AuthStatusResponse(authEnabled: true, loggedIn: false),
            logoutBehavior: .hang
        )
        let manager = try await makeLoggedInManager(
            keychain: keychain,
            serverURLString: "https://example.test",
            client: client,
            logoutTimeout: .milliseconds(50)
        )

        await manager.signOut()

        XCTAssertEqual(manager.state, .unconfigured)
        XCTAssertEqual(client.logoutCallCount, 1)
    }

    // MARK: - Per-server isolation (#16)

    func testSignOutClearsOnlyActiveServerCookies() async throws {
        let keychain = InMemoryKeychainStore()
        let serverA = try XCTUnwrap(URL(string: "https://a.test"))
        let serverB = try XCTUnwrap(URL(string: "https://b.test"))
        let manager = try await makeLoggedInManager(keychain: keychain, serverURLString: "https://a.test")
        // Both servers hold a session cookie in the manager's jar.
        cookieStorage.setCookie(try makeSessionCookie(for: serverA, value: "a-cookie"))
        cookieStorage.setCookie(try makeSessionCookie(for: serverB, value: "b-cookie"))

        await manager.signOut()

        // A's cookie is cleared; B (a different host) is untouched.
        XCTAssertTrue(cookieStorage.cookies(for: serverA)?.isEmpty ?? true)
        XCTAssertEqual(cookieStorage.cookies(for: serverB)?.map(\.value), ["b-cookie"])
    }

    func testUnauthorizedPreservesBothServersCookies() async throws {
        let keychain = InMemoryKeychainStore()
        let serverA = try XCTUnwrap(URL(string: "https://a.test"))
        let serverB = try XCTUnwrap(URL(string: "https://b.test"))
        let manager = try await makeLoggedInManager(keychain: keychain, serverURLString: "https://a.test")
        cookieStorage.setCookie(try makeSessionCookie(for: serverA, value: "a-cookie"))
        cookieStorage.setCookie(try makeSessionCookie(for: serverB, value: "b-cookie"))

        try keychain.delete(.serverPassword, scope: serverA.absoluteString)
        manager.handleAPIError(APIError.unauthorized)
        await manager.recoveryTask?.value

        // Only the active server's auth is affected by its 401.
        XCTAssertEqual(manager.state, .loggedIn(server: serverA))
        XCTAssertEqual(manager.pendingReauthentication, serverA)
        XCTAssertEqual(cookieStorage.cookies(for: serverA)?.map(\.value), ["a-cookie"])
        XCTAssertEqual(cookieStorage.cookies(for: serverB)?.map(\.value), ["b-cookie"])
    }

    func testSignOutLeavesOtherServerHeadersAndRegistryIntact() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory()
        // Pre-seed server B: a registry entry plus its scoped custom headers.
        let serverB = try XCTUnwrap(URL(string: "https://b.test"))
        try registry.activate(url: serverB)
        let bHeaders = try XCTUnwrap([CustomHeader(name: "X-B", value: "b-token")].encodedForStorage())
        try keychain.save(bHeaders, forKey: .customHeaders, scope: "https://b.test")

        // Sign in to server A as the active server, with its own scoped headers.
        let client = MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false))
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in client },
            headerStore: CustomHeaderStore(),
            cookieStorage: cookieStorage,
            profileEntityCache: profileEntityCache,
            serverRegistry: registry
        )
        await manager.configure(
            serverURLString: "https://a.test",
            password: "",
            customHeaders: [CustomHeader(name: "X-A", value: "a-token")]
        )
        XCTAssertNotNil(keychain.scopedValue(.customHeaders, scope: "https://a.test"))

        await manager.signOut()

        // A's scoped headers + registry entry are gone; B's are untouched.
        XCTAssertNil(keychain.scopedValue(.customHeaders, scope: "https://a.test"))
        XCTAssertNotNil(keychain.scopedValue(.customHeaders, scope: "https://b.test"))
        XCTAssertEqual(registry.servers.map(\.id), ["https://b.test"])
    }

    // MARK: - Multi-server switch / remove / identity (#17)

    func testSwitchActiveServerMakesItActiveAndOptimisticallyLoggedIn() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let (manager, _, bAccount) = try await makeTwoServerManager(keychain: keychain, registry: registry)
        let serverB = try XCTUnwrap(URL(string: "https://b.test"))

        manager.switchActiveServer(to: bAccount)

        XCTAssertEqual(manager.state, .loggedIn(server: serverB))
        XCTAssertEqual(registry.activeServerID, "https://b.test")
        XCTAssertEqual(manager.activeServerID, "https://b.test")
    }

    func testSwitchToTheAlreadyActiveServerIsANoOp() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let (manager, aAccount, _) = try await makeTwoServerManager(keychain: keychain, registry: registry)
        let serverA = try XCTUnwrap(URL(string: "https://a.test"))

        manager.switchActiveServer(to: aAccount)

        XCTAssertEqual(manager.state, .loggedIn(server: serverA))
        XCTAssertEqual(registry.activeServerID, "https://a.test")
    }

    func testRemoveActiveServerAutoSwitchesToRemaining() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let (manager, aAccount, _) = try await makeTwoServerManager(keychain: keychain, registry: registry)
        let serverB = try XCTUnwrap(URL(string: "https://b.test"))

        await manager.removeServer(aAccount)

        XCTAssertEqual(manager.state, .loggedIn(server: serverB))
        XCTAssertEqual(registry.servers.map(\.id), ["https://b.test"])
    }

    func testRemoveLastServerReturnsToOnboarding() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            cookieStorage: cookieStorage,
            profileEntityCache: profileEntityCache,
            serverRegistry: registry
        )
        await manager.configure(serverURLString: "https://a.test", password: "")
        let aAccount = try XCTUnwrap(registry.servers.first { $0.id == "https://a.test" })

        await manager.removeServer(aAccount)

        XCTAssertEqual(manager.state, .unconfigured)
        XCTAssertTrue(registry.servers.isEmpty)
    }

    func testRemoveNonActiveServerLeavesActiveLoggedIn() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let (manager, _, bAccount) = try await makeTwoServerManager(keychain: keychain, registry: registry)
        let serverA = try XCTUnwrap(URL(string: "https://a.test"))

        await manager.removeServer(bAccount)

        XCTAssertEqual(manager.state, .loggedIn(server: serverA))
        XCTAssertEqual(registry.servers.map(\.id), ["https://a.test"])
    }

    func testRemoveNonActiveServerClearsOnlyItsCookies() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let (manager, _, bAccount) = try await makeTwoServerManager(keychain: keychain, registry: registry)
        let serverA = try XCTUnwrap(URL(string: "https://a.test"))
        let serverB = try XCTUnwrap(URL(string: "https://b.test"))
        cookieStorage.setCookie(try makeSessionCookie(for: serverA, value: "a-cookie"))
        cookieStorage.setCookie(try makeSessionCookie(for: serverB, value: "b-cookie"))

        await manager.removeServer(bAccount)

        XCTAssertEqual(cookieStorage.cookies(for: serverA)?.map(\.value), ["a-cookie"])
        XCTAssertTrue(cookieStorage.cookies(for: serverB)?.isEmpty ?? true)
    }

    func testRemoveFailureReturnsFalseAndKeepsServerState() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        var resets: [URL] = []
        let (manager, _, bAccount) = try await makeTwoServerManager(
            keychain: keychain,
            registry: registry,
            resetServerScopedState: { resets.append($0) }
        )
        keychain.saveErrors[.servers] = PreconditionFailure()

        let removed = await manager.removeServer(bAccount)

        XCTAssertFalse(removed)
        XCTAssertEqual(manager.state, .loggedIn(server: try XCTUnwrap(URL(string: "https://a.test"))))
        XCTAssertEqual(registry.servers.map(\.id), ["https://b.test", "https://a.test"])
        XCTAssertNotNil(manager.lastErrorMessage)
        // A server that is still configured keeps its local state (TAL-146).
        XCTAssertTrue(resets.isEmpty)
    }

    // MARK: - Server-scoped purge on sign-out / removal (TAL-146)

    func testSignOutPurgesTheRemovedServerOnceAfterRegistryRemoval() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        var resets: [(server: URL, registeredIDs: [String])] = []
        let (manager, _, _) = try await makeTwoServerManager(
            keychain: keychain,
            registry: registry,
            resetServerScopedState: { resets.append(($0, registry.servers.map(\.id))) }
        )
        let serverA = try XCTUnwrap(URL(string: "https://a.test"))
        let serverB = try XCTUnwrap(URL(string: "https://b.test"))

        await manager.signOut()

        XCTAssertEqual(resets.map(\.server), [serverA])
        // The purge runs only once the registry no longer contains the server.
        XCTAssertEqual(resets.first?.registeredIDs, ["https://b.test"])
        XCTAssertEqual(manager.state, .loggedIn(server: serverB))
    }

    func testRemoveNonActiveServerPurgesOnlyThatServer() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        var resets: [(server: URL, registeredIDs: [String])] = []
        let (manager, _, bAccount) = try await makeTwoServerManager(
            keychain: keychain,
            registry: registry,
            resetServerScopedState: { resets.append(($0, registry.servers.map(\.id))) }
        )
        let serverA = try XCTUnwrap(URL(string: "https://a.test"))
        let serverB = try XCTUnwrap(URL(string: "https://b.test"))

        await manager.removeServer(bAccount)

        XCTAssertEqual(resets.map(\.server), [serverB])
        XCTAssertEqual(resets.first?.registeredIDs, ["https://a.test"])
        XCTAssertEqual(manager.state, .loggedIn(server: serverA))
    }

    func testPurgeFailureOnSignOutDoesNotUndoTheRemoval() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let (manager, _, _) = try await makeTwoServerManager(
            keychain: keychain,
            registry: registry,
            resetServerScopedState: { _ in throw PreconditionFailure() }
        )

        await manager.signOut()

        XCTAssertEqual(manager.state, .loggedIn(server: try XCTUnwrap(URL(string: "https://b.test"))))
        XCTAssertEqual(registry.servers.map(\.id), ["https://b.test"])
        XCTAssertNil(manager.lastErrorMessage)
    }

    func testConfiguringASecondServerAddsItAndMakesItActive() async throws {
        let widgetDefaults = try XCTUnwrap(
            UserDefaults(suiteName: ProviderQuotaWidgetSnapshotStore.appGroupIdentifier)
        )
        defer { widgetDefaults.removeObject(forKey: ProviderQuotaWidgetSnapshotStore.storageKey) }
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            cookieStorage: cookieStorage,
            serverRegistry: registry
        )

        await manager.configure(serverURLString: "https://a.test", password: "")
        widgetDefaults.set(Data([1]), forKey: ProviderQuotaWidgetSnapshotStore.storageKey)
        await manager.configure(serverURLString: "https://b.test", password: "")

        XCTAssertEqual(Set(manager.servers.map(\.id)), ["https://a.test", "https://b.test"])
        XCTAssertEqual(manager.activeServerID, "https://b.test")
        XCTAssertEqual(manager.state, .loggedIn(server: try XCTUnwrap(URL(string: "https://b.test"))))
        XCTAssertNil(widgetDefaults.object(forKey: ProviderQuotaWidgetSnapshotStore.storageKey))
    }

    func testAddServerNeedsPasswordWhenAuthEnabledAndNoPassword() async {
        let manager = AuthManager(
            keychain: InMemoryKeychainStore(),
            probeClientFactory: { _, _, _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: true, loggedIn: false)) },
            cookieStorage: cookieStorage,
            serverRegistry: ServerRegistry.inMemory()
        )

        let outcome = await manager.addServer(serverURLString: "https://needs-pw.test", password: "")

        XCTAssertEqual(outcome, .needsPassword)
        XCTAssertEqual(manager.state, .unconfigured)
        XCTAssertTrue(manager.servers.isEmpty)
    }

    /// TAL-2623: adding a server that is already registered signs that entry in again rather than adding a second one,
    /// and keeps its headers when the form gives none.
    func testAddServerSignsAnAlreadyConfiguredURLInAgainWithTheNewPassword() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let client = MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: true, loggedIn: false))
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in client },
            probeClientFactory: { _, _, _ in client },
            headerStore: CustomHeaderStore(),
            cookieStorage: cookieStorage,
            serverRegistry: registry
        )
        await manager.configure(
            serverURLString: "https://a.test",
            password: "old",
            customHeaders: [CustomHeader(name: "X-A", value: "a-token")]
        )
        await manager.configure(serverURLString: "https://b.test", password: "b", customHeaders: [])

        let outcome = await manager.addServer(serverURLString: "https://a.test", password: "new")

        let a = try XCTUnwrap(URL(string: "https://a.test"))
        XCTAssertEqual(outcome, .added(a))
        XCTAssertEqual(manager.servers.map(\.id).sorted(), ["https://a.test", "https://b.test"])
        XCTAssertEqual(manager.serverPassword(for: "https://a.test"), "new")
        XCTAssertEqual(manager.state, .loggedIn(server: a))
        XCTAssertEqual(manager.currentCustomHeaders.map(\.value), ["a-token"])
    }

    func testAddServerSucceedsAndSwitchesActive() async throws {
        let widgetDefaults = try XCTUnwrap(
            UserDefaults(suiteName: ProviderQuotaWidgetSnapshotStore.appGroupIdentifier)
        )
        defer { widgetDefaults.removeObject(forKey: ProviderQuotaWidgetSnapshotStore.storageKey) }
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            probeClientFactory: { _, _, _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            cookieStorage: cookieStorage,
            serverRegistry: registry
        )
        await manager.configure(serverURLString: "https://a.test", password: "")
        widgetDefaults.set(Data([1]), forKey: ProviderQuotaWidgetSnapshotStore.storageKey)

        let outcome = await manager.addServer(serverURLString: "https://b.test", password: "")

        XCTAssertEqual(outcome, .added(try XCTUnwrap(URL(string: "https://b.test"))))
        XCTAssertEqual(manager.state, .loggedIn(server: try XCTUnwrap(URL(string: "https://b.test"))))
        XCTAssertEqual(Set(manager.servers.map(\.id)), ["https://a.test", "https://b.test"])
        XCTAssertNil(widgetDefaults.object(forKey: ProviderQuotaWidgetSnapshotStore.storageKey))
    }

    func testAddServerFailureKeepsActiveServerAndItsHeaders() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let clientA = MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: true, loggedIn: false))
        let clientB = MockAuthAPIClient(
            authStatus: AuthStatusResponse(authEnabled: true, loggedIn: false),
            loginResponse: LoginResponse(ok: false, message: nil, error: "nope")
        )
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { $0.absoluteString.contains("a.test") ? clientA : clientB },
            probeClientFactory: { url, _, _ in url.absoluteString.contains("a.test") ? clientA : clientB },
            headerStore: CustomHeaderStore(),
            cookieStorage: cookieStorage,
            serverRegistry: registry
        )
        await manager.configure(
            serverURLString: "https://a.test",
            password: "secret",
            customHeaders: [CustomHeader(name: "X-A", value: "a-token")]
        )
        XCTAssertEqual(manager.state, .loggedIn(server: try XCTUnwrap(URL(string: "https://a.test"))))

        let outcome = await manager.addServer(
            serverURLString: "https://b.test",
            password: "wrong",
            customHeaders: [CustomHeader(name: "X-B", value: "b-token")]
        )

        XCTAssertEqual(outcome, .failed)
        // The active server, its state, registry, and live headers are untouched.
        XCTAssertEqual(manager.state, .loggedIn(server: try XCTUnwrap(URL(string: "https://a.test"))))
        XCTAssertEqual(manager.servers.map(\.id), ["https://a.test"])
        XCTAssertEqual(manager.currentCustomHeaders.map(\.name), ["X-A"])
        XCTAssertEqual(manager.currentCustomHeaders.map(\.value), ["a-token"])
    }

    func testAddServerRegistryFailureKeepsSavedAndActiveServer() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            probeClientFactory: { _, _, _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            cookieStorage: cookieStorage,
            profileEntityCache: profileEntityCache,
            serverRegistry: registry
        )
        await manager.configure(serverURLString: "https://a.test", password: "")
        keychain.saveErrors[.servers] = PreconditionFailure()

        let outcome = await manager.addServer(serverURLString: "https://b.test", password: "")

        XCTAssertEqual(outcome, .failed)
        XCTAssertEqual(registry.activeServerID, "https://a.test")
        XCTAssertEqual(manager.state, .loggedIn(server: try XCTUnwrap(URL(string: "https://a.test"))))
    }

    func testCustomHeadersAreLoadedForRequestedServerOnly() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry.inMemory(keychain: keychain)
        let bHeaders = try XCTUnwrap([CustomHeader(name: "X-B", value: "b-token")].encodedForStorage())
        try keychain.save(bHeaders, forKey: .customHeaders, scope: "https://b.test")
        let (manager, aAccount, bAccount) = try await makeTwoServerManager(
            keychain: keychain,
            registry: registry
        )

        manager.updateCustomHeaders([CustomHeader(name: "X-A", value: "a-token")])

        XCTAssertEqual(manager.customHeaders(for: aAccount).map(\.value), ["a-token"])
        XCTAssertEqual(manager.customHeaders(for: bAccount).map(\.value), ["b-token"])
    }

    func testUpdateServerIdentityPersistsAndMirrorsTheActiveServer() async throws {
        let keychain = InMemoryKeychainStore()
        let defaults = UserDefaults.ephemeral()
        let registry = ServerRegistry(keychain: keychain, identityDefaults: defaults)
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            cookieStorage: cookieStorage,
            serverRegistry: registry
        )
        await manager.configure(serverURLString: "https://a.test", password: "")
        let aAccount = try XCTUnwrap(registry.servers.first { $0.id == "https://a.test" })

        manager.updateServerIdentity(
            aAccount,
            displayName: "Work",
            initials: "WK",
            headerLogoColorHex: "#5B7CFF"
        )
        XCTAssertTrue(manager.flushServerIdentityEdits())

        let updated = try XCTUnwrap(manager.servers.first { $0.id == "https://a.test" })
        XCTAssertEqual(updated.displayName, "Work")
        XCTAssertEqual(updated.initials, "WK")
        XCTAssertEqual(updated.headerLogoColorHex, "#5B7CFF")
        // The active server's identity is mirrored into the global defaults.
        XCTAssertEqual(defaults.string(forKey: SessionIdentitySettings.displayNameKey), "Work")
        XCTAssertEqual(defaults.string(forKey: HeaderLogoColor.storageKey), "#5B7CFF")
    }

    func testTypingAServerIdentityDoesNotWriteTheKeychainPerKeystroke() async throws {
        let keychain = InMemoryKeychainStore()
        let defaults = UserDefaults.ephemeral()
        let registry = ServerRegistry(keychain: keychain, identityDefaults: defaults)
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            cookieStorage: cookieStorage,
            serverRegistry: registry
        )
        await manager.configure(serverURLString: "https://a.test", password: "")
        let aAccount = try XCTUnwrap(registry.servers.first { $0.id == "https://a.test" })
        let savesBeforeTyping = keychain.saveCounts[.servers]

        for prefix in ["W", "Wo", "Wor", "Work"] {
            manager.updateServerIdentity(aAccount, displayName: prefix, initials: "WK", headerLogoColorHex: "#5B7CFF")
        }

        XCTAssertEqual(keychain.saveCounts[.servers], savesBeforeTyping)
        // The active server's avatar and tint still preview every keystroke.
        XCTAssertEqual(defaults.string(forKey: SessionIdentitySettings.displayNameKey), "Work")
    }

    func testFlushingTypedIdentitySavesOnceAndSurvivesRelaunch() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry(keychain: keychain, identityDefaults: UserDefaults.ephemeral())
        let (manager, aAccount, _) = try await makeTwoServerManager(keychain: keychain, registry: registry)
        let savesBeforeTyping = keychain.saveCounts[.servers, default: 0]

        for prefix in ["W", "Wo", "Wor", "Work"] {
            manager.updateServerIdentity(aAccount, displayName: prefix, initials: "WK", headerLogoColorHex: "#5B7CFF")
        }
        XCTAssertTrue(manager.flushServerIdentityEdits())
        XCTAssertTrue(manager.flushServerIdentityEdits())

        XCTAssertEqual(keychain.saveCounts[.servers], savesBeforeTyping + 1)
        let relaunched = ServerRegistry(keychain: keychain, identityDefaults: UserDefaults.ephemeral())
        let saved = try XCTUnwrap(relaunched.servers.first { $0.id == aAccount.id })
        XCTAssertEqual(saved.displayName, "Work")
        XCTAssertEqual(saved.initials, "WK")
        XCTAssertEqual(saved.headerLogoColorHex, "#5B7CFF")
    }

    func testLaunchRestoresTheSavedIdentityOverAnUnsavedPreview() async throws {
        let keychain = InMemoryKeychainStore()
        let defaults = UserDefaults.ephemeral()
        let registry = ServerRegistry(keychain: keychain, identityDefaults: defaults)
        let (manager, aAccount, _) = try await makeTwoServerManager(keychain: keychain, registry: registry)
        keychain.saveErrors[.servers] = PreconditionFailure()
        manager.updateServerIdentity(aAccount, displayName: "Unsaved", initials: "UN", headerLogoColorHex: "#5B7CFF")
        XCTAssertFalse(manager.flushServerIdentityEdits())

        // Relaunch: the edit never saved, so the saved identity replaces its preview.
        _ = AuthManager(
            keychain: keychain,
            clientFactory: { _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            cookieStorage: cookieStorage,
            serverRegistry: ServerRegistry(keychain: keychain, identityDefaults: defaults)
        )

        XCTAssertEqual(defaults.string(forKey: SessionIdentitySettings.displayNameKey), aAccount.displayName)
        XCTAssertEqual(defaults.string(forKey: HeaderLogoColor.storageKey), aAccount.headerLogoColorHex)
    }

    func testIdentitySavesOnceTypingPauses() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry(keychain: keychain, identityDefaults: UserDefaults.ephemeral())
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            cookieStorage: cookieStorage,
            identitySaveDelay: .milliseconds(10),
            serverRegistry: registry
        )
        await manager.configure(serverURLString: "https://a.test", password: "")
        let aAccount = try XCTUnwrap(registry.servers.first)

        manager.updateServerIdentity(aAccount, displayName: "Work", initials: "WK", headerLogoColorHex: "#5B7CFF")
        try await waitUntil { registry.servers.first?.displayName == "Work" }

        XCTAssertEqual(manager.servers.first?.displayName, "Work")
    }

    func testFailedIdentitySaveStaysVisibleAndRetryable() async throws {
        let keychain = InMemoryKeychainStore()
        let registry = ServerRegistry(keychain: keychain, identityDefaults: UserDefaults.ephemeral())
        let (manager, aAccount, _) = try await makeTwoServerManager(keychain: keychain, registry: registry)
        keychain.saveErrors[.servers] = PreconditionFailure()

        manager.updateServerIdentity(aAccount, displayName: "Work", initials: "WK", headerLogoColorHex: "#5B7CFF")

        XCTAssertFalse(manager.flushServerIdentityEdits())
        XCTAssertNotNil(manager.identitySaveErrorMessage)
        // No false success: the saved entry keeps its old name.
        XCTAssertEqual(manager.servers.first { $0.id == aAccount.id }?.displayName, aAccount.displayName)

        keychain.saveErrors[.servers] = nil
        XCTAssertTrue(manager.flushServerIdentityEdits())
        XCTAssertNil(manager.identitySaveErrorMessage)
        XCTAssertEqual(registry.servers.first { $0.id == aAccount.id }?.displayName, "Work")
    }

    func testIdentityEditsOnlyLandOnTheirOwnServer() async throws {
        let keychain = InMemoryKeychainStore()
        let defaults = UserDefaults.ephemeral()
        let registry = ServerRegistry(keychain: keychain, identityDefaults: defaults)
        let (manager, aAccount, bAccount) = try await makeTwoServerManager(keychain: keychain, registry: registry)
        let activeName = defaults.string(forKey: SessionIdentitySettings.displayNameKey)

        // An inactive server's edit neither previews nor saves onto the active one.
        manager.updateServerIdentity(bAccount, displayName: "Bee", initials: "BE", headerLogoColorHex: "#112233")
        XCTAssertEqual(defaults.string(forKey: SessionIdentitySettings.displayNameKey), activeName)
        manager.switchActiveServer(to: bAccount)
        manager.switchActiveServer(to: aAccount)
        XCTAssertTrue(manager.flushServerIdentityEdits())
        XCTAssertEqual(registry.servers.first { $0.id == bAccount.id }?.displayName, "Bee")
        XCTAssertEqual(registry.servers.first { $0.id == aAccount.id }?.displayName, aAccount.displayName)

        // A removed server's unsaved edit is dropped, even if the URL comes back.
        manager.updateServerIdentity(bAccount, displayName: "Gone", initials: "GO", headerLogoColorHex: "#445566")
        let removed = await manager.removeServer(bAccount)
        XCTAssertTrue(removed)
        try registry.activate(url: try XCTUnwrap(URL(string: bAccount.id)))
        XCTAssertTrue(manager.flushServerIdentityEdits())
        XCTAssertNotEqual(registry.servers.first { $0.id == bAccount.id }?.displayName, "Gone")
    }

    /// Builds a manager with two registered servers: `a.test` signed in + active,
    /// `b.test` present but inactive. Returns the manager and both accounts.
    private func makeTwoServerManager(
        keychain: InMemoryKeychainStore,
        registry: ServerRegistry,
        resetServerScopedState: @escaping @MainActor (URL) async throws -> Void = { _ in }
    ) async throws -> (AuthManager, ServerAccount, ServerAccount) {
        // Pre-seed B (becomes inactive once A signs in), then sign in to A.
        try registry.activate(url: try XCTUnwrap(URL(string: "https://b.test")))
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: false)) },
            cookieStorage: cookieStorage,
            profileEntityCache: profileEntityCache,
            resetServerScopedState: resetServerScopedState,
            serverRegistry: registry
        )
        await manager.configure(serverURLString: "https://a.test", password: "")

        guard case .loggedIn = manager.state else {
            XCTFail("Expected loggedIn after configure, got \(manager.state)")
            throw PreconditionFailure()
        }

        let aAccount = try XCTUnwrap(registry.servers.first { $0.id == "https://a.test" })
        let bAccount = try XCTUnwrap(registry.servers.first { $0.id == "https://b.test" })
        return (manager, aAccount, bAccount)
    }

    private func makeLoggedInManager(
        keychain: InMemoryKeychainStore,
        serverURLString: String,
        client providedClient: MockAuthAPIClient? = nil,
        logoutTimeout: Duration = .seconds(5)
    ) async throws -> AuthManager {
        let client = providedClient
            ?? MockAuthAPIClient(authStatus: AuthStatusResponse(authEnabled: true, loggedIn: false))
        let manager = AuthManager(
            keychain: keychain,
            clientFactory: { _ in client },
            probeClientFactory: { _, _, _ in client },
            cookieStorage: cookieStorage,
            profileEntityCache: profileEntityCache,
            logoutTimeout: logoutTimeout,
            serverRegistry: ServerRegistry.inMemory()
        )

        await manager.configure(serverURLString: serverURLString, password: "secret")

        guard case .loggedIn = manager.state else {
            XCTFail("Expected loggedIn state after configure, got \(manager.state)")
            throw PreconditionFailure()
        }

        return manager
    }

    private func makeSessionCookie(for server: URL, value: String = "stale-session-token") throws -> HTTPCookie {
        try XCTUnwrap(
            HTTPCookie(properties: [
                .domain: try XCTUnwrap(server.host),
                .path: "/",
                .name: "hermes_session",
                .value: value,
            ])
        )
    }
}

/// A password-protected Talaria Web stand-in on a loopback port: sessions are cookies it issued since its last
/// restart, and every route but health, auth status and login needs one.
private final class PasswordServer {
    private struct State { var password: String; var sessions: Set<String> = [] }
    private let state: LockedTestValue<State>
    private let server: LoopbackHTTPServer

    init(password: String) throws {
        let state = LockedTestValue(State(password: password))
        self.state = state
        server = try LoopbackHTTPServer { request in
            let cookie = request.header("Cookie")?.components(separatedBy: "; ")
                .first { $0.hasPrefix("hermes_session=") }?.dropFirst("hermes_session=".count)
            let signedIn = cookie.map { state.value.sessions.contains(String($0)) } ?? false
            switch (request.method, request.path) {
            case ("GET", "/health"): return .json(#"{"status":"ok"}"#)
            case ("GET", "/api/auth/status"):
                return .json(#"{"auth_enabled":true,"password_auth_enabled":true,"logged_in":\#(signedIn)}"#)
            case ("POST", "/api/auth/login"):
                let body = try? JSONSerialization.jsonObject(with: request.body) as? [String: Any]
                guard body?["password"] as? String == state.value.password else {
                    return LoopbackHTTPServer.Response(status: 401)
                }
                let token = UUID().uuidString
                state.value.sessions.insert(token)
                var response = LoopbackHTTPServer.Response.json(#"{"ok":true}"#)
                response.headers["Set-Cookie"] = "hermes_session=\(token); Path=/; HttpOnly; SameSite=Lax"
                return response
            default:
                guard signedIn else { return LoopbackHTTPServer.Response(status: 401) }
                return .json(request.path.hasPrefix("/api/sessions") ? #"{"sessions":[]}"# : #"{"ok":true}"#)
            }
        }
    }

    var url: URL { server.baseURL }

    /// A restart forgets every session; the disposable server may come back with a new password.
    func restart(password: String) {
        state.value = State(password: password)
    }
}
