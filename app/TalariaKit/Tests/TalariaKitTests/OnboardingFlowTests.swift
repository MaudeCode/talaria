import XCTest
@testable import TalariaKit

final class OnboardingFlowTests: XCTestCase {
    @MainActor
    func testStaleSuccessfulProbeCannotReplaceCurrentFailure() async {
        let staleClient = DeferredOnboardingAuthClient()
        let currentClient = DeferredOnboardingAuthClient()
        let authManager = makeAuthManager(staleClient: staleClient, currentClient: currentClient)
        let viewModel = AddServerViewModel()

        viewModel.serverURLString = "https://stale.example.test"
        let staleProbe = Task { await viewModel.submit(authManager: authManager) }
        await staleClient.waitUntilStarted()

        viewModel.serverURLString = "https://current.example.test"
        let currentProbe = Task { await viewModel.submit(authManager: authManager) }
        await currentClient.waitUntilStarted()
        await currentClient.complete(with: .failure(URLError(.cannotConnectToHost)))
        _ = await currentProbe.value
        let currentError = viewModel.errorMessage

        await staleClient.complete(
            with: .success(AuthStatusResponse(authEnabled: false, loggedIn: false))
        )
        _ = await staleProbe.value

        XCTAssertNil(viewModel.authStatus)
        XCTAssertNotNil(currentError)
        XCTAssertEqual(viewModel.errorMessage, currentError)
        XCTAssertFalse(viewModel.isWorking)
        XCTAssertEqual(authManager.state, .unconfigured, "The stale answer added a server")
    }

    /// Closing the sheet cancels Continue: a probe answered afterwards neither adds the server nor shows an error.
    @MainActor
    func testACancelledSubmitStopsAfterItsProbe() async {
        let client = DeferredOnboardingAuthClient()
        let authManager = makeAuthManager(staleClient: client, currentClient: client)
        let viewModel = AddServerViewModel(serverURLString: "https://current.example.test")

        let submit = Task { await viewModel.submit(authManager: authManager) }
        await client.waitUntilStarted()
        submit.cancel()
        await client.complete(with: .success(AuthStatusResponse(authEnabled: false, loggedIn: false)))

        let added = await submit.value
        XCTAssertNil(added)
        XCTAssertEqual(authManager.state, .unconfigured, "The cancelled submit added the server")
        XCTAssertFalse(viewModel.isWorking)
    }

    /// Add Server's own probe answers after the sheet closed: the server is still not added.
    @MainActor
    func testACancelledAddCommitsNothing() async {
        let client = DeferredOnboardingAuthClient()
        let authManager = makeAuthManager(staleClient: client, currentClient: client)

        let add = Task { await authManager.addServer(serverURLString: "https://current.example.test", password: "") }
        await client.waitUntilStarted()
        add.cancel()
        await client.complete(with: .success(AuthStatusResponse(authEnabled: false, loggedIn: false)))

        guard case .failed = await add.value else { return XCTFail("The cancelled add went through") }
        XCTAssertEqual(authManager.state, .unconfigured)
        XCTAssertTrue(authManager.servers.isEmpty)
    }

    /// A cancelled add leaves the server's drafts and caches alone: the profile reset never runs.
    @MainActor
    func testACancelledAddKeepsTheServersScopedState() async throws {
        let client = DeferredOnboardingAuthClient()
        let keychain = InMemoryKeychainStore()
        try keychain.save("old", forKey: .authenticatedProfile, scope: "https://current.example.test")
        var resets: [URL] = []
        let authManager = makeAuthManager(staleClient: client, currentClient: client, keychain: keychain) { resets.append($0) }

        let add = Task { await authManager.addServer(serverURLString: "https://current.example.test", password: "") }
        await client.waitUntilStarted()
        add.cancel()
        await client.complete(with: .success(AuthStatusResponse(authEnabled: false, loggedIn: false)))

        _ = await add.value
        XCTAssertEqual(resets, [], "The cancelled add reset the server's state")
    }

    /// Cancelled while the profile reset runs, the add still commits nothing.
    @MainActor
    func testAnAddCancelledDuringTheResetCommitsNothing() async throws {
        let client = DeferredOnboardingAuthClient()
        await client.complete(with: .success(AuthStatusResponse(authEnabled: false, loggedIn: false)))
        let keychain = InMemoryKeychainStore()
        try keychain.save("old", forKey: .authenticatedProfile, scope: "https://current.example.test")
        var add: Task<AuthManager.AddServerOutcome, Never>?
        let authManager = makeAuthManager(staleClient: client, currentClient: client, keychain: keychain) { _ in add?.cancel() }

        add = Task { await authManager.addServer(serverURLString: "https://current.example.test", password: "") }

        guard case .failed = await add?.value else { return XCTFail("The add cancelled during the reset went through") }
        XCTAssertEqual(authManager.state, .unconfigured)
    }

    /// A probe cancelled in flight shows no error: the sheet that asked is gone.
    @MainActor
    func testACancelledProbeShowsNoError() async {
        let client = DeferredOnboardingAuthClient()
        let authManager = makeAuthManager(staleClient: client, currentClient: client)
        let viewModel = AddServerViewModel(serverURLString: "https://current.example.test")

        let submit = Task { await viewModel.submit(authManager: authManager) }
        await client.waitUntilStarted()
        submit.cancel()
        await client.complete(with: .failure(URLError(.cancelled)))

        _ = await submit.value
        XCTAssertNil(viewModel.errorMessage)
    }

    /// Continue opens SSO only once the probe found SSO the sole sign-in; the view then runs it outside the sheet's reads.
    @MainActor
    func testContinueOpensSSOOnlyWhenSSOIsTheSoleSignIn() {
        let viewModel = AddServerViewModel(serverURLString: "https://server.example.test")
        XCTAssertFalse(viewModel.continuesWithSSO, "Before the probe Continue probes")

        viewModel.authStatus = AuthStatusResponse(
            authEnabled: true, loggedIn: false, passwordAuthEnabled: false, oidcEnabled: true, oidcNativeHandoffEnabled: true
        )
        XCTAssertTrue(viewModel.continuesWithSSO)

        viewModel.authStatus = AuthStatusResponse(
            authEnabled: true, loggedIn: false, passwordAuthEnabled: true, oidcEnabled: true, oidcNativeHandoffEnabled: true
        )
        XCTAssertFalse(viewModel.continuesWithSSO, "With a password offered, Continue signs in with it")
    }

    @MainActor
    func testEditingTheAddressOrHeadersClearsTheProbe() {
        let viewModel = AddServerViewModel(serverURLString: "https://server.example.test")
        viewModel.customHeaders = [CustomHeader(name: "X-Test", value: "one")]

        viewModel.authStatus = AuthStatusResponse(authEnabled: true, loggedIn: false)
        viewModel.password = "typed"
        XCTAssertNotNil(viewModel.authStatus, "Typing the password asked for keeps its row")

        viewModel.serverURLString = "https://other.example.test"
        XCTAssertNil(viewModel.authStatus)

        viewModel.authStatus = AuthStatusResponse(authEnabled: true, loggedIn: false)
        viewModel.customHeaders[0].value = "two"
        XCTAssertNil(viewModel.authStatus)
    }

    func testPrimaryButtonTitlesFollowPagerFlow() {
        XCTAssertEqual(OnboardingFlowPolicy.primaryButtonTitle(for: 0), "Get Started")
        XCTAssertEqual(OnboardingFlowPolicy.primaryButtonTitle(for: 1), "Set Up")
        XCTAssertEqual(OnboardingFlowPolicy.primaryButtonTitle(for: 2), "Continue")
        XCTAssertEqual(OnboardingFlowPolicy.primaryButtonTitle(for: 3), "Add server")
    }

    func testCopyReminderOnlyAppliesToAgentPromptPageWithoutCopy() {
        XCTAssertTrue(
            OnboardingFlowPolicy.shouldShowCopyReminder(
                page: OnboardingFlowPolicy.agentPromptPageIndex,
                hasCopiedAgentPrompt: false
            )
        )
        XCTAssertFalse(
            OnboardingFlowPolicy.shouldShowCopyReminder(
                page: OnboardingFlowPolicy.agentPromptPageIndex,
                hasCopiedAgentPrompt: true
            )
        )
        XCTAssertFalse(
            OnboardingFlowPolicy.shouldShowCopyReminder(
                page: OnboardingFlowPolicy.agentPromptPageIndex,
                hasCopiedAgentPrompt: false,
                hasBypassedCopyReminder: true
            )
        )
        XCTAssertFalse(
            OnboardingFlowPolicy.shouldShowCopyReminder(
                page: OnboardingFlowPolicy.lastPageIndex,
                hasCopiedAgentPrompt: false
            )
        )
    }

    func testForwardSwipeFromAgentPromptRequiresCopyOrBypass() {
        XCTAssertTrue(
            OnboardingFlowPolicy.shouldInterceptForwardNavigationFromAgentPrompt(
                from: OnboardingFlowPolicy.agentPromptPageIndex,
                to: 3,
                hasCopiedAgentPrompt: false
            )
        )
        XCTAssertFalse(
            OnboardingFlowPolicy.shouldInterceptForwardNavigationFromAgentPrompt(
                from: OnboardingFlowPolicy.agentPromptPageIndex,
                to: 3,
                hasCopiedAgentPrompt: true
            )
        )
        XCTAssertFalse(
            OnboardingFlowPolicy.shouldInterceptForwardNavigationFromAgentPrompt(
                from: OnboardingFlowPolicy.agentPromptPageIndex,
                to: 3,
                hasCopiedAgentPrompt: false,
                hasBypassedCopyReminder: true
            )
        )
        XCTAssertFalse(
            OnboardingFlowPolicy.shouldInterceptForwardNavigationFromAgentPrompt(
                from: OnboardingFlowPolicy.agentPromptPageIndex,
                to: 1,
                hasCopiedAgentPrompt: false
            )
        )
    }

    func testServerShortcutShowsBeforeTheLastPageOnly() {
        XCTAssertTrue(OnboardingFlowPolicy.showsServerShortcut(for: 0))
        XCTAssertTrue(OnboardingFlowPolicy.showsServerShortcut(for: 2))
        XCTAssertFalse(OnboardingFlowPolicy.showsServerShortcut(for: OnboardingFlowPolicy.lastPageIndex))
    }

    func testAgentSetupPromptDefaultsToSafeStateAwareTailscaleServe() {
        let prompt = OnboardingFlowPolicy.agentSetupPrompt

        let requiredInstructions = [
            "@maudecode/talaria-web",
            "npm install -g @maudecode/talaria-web",
            "Node 24 or newer",
            "command -v talaria-web",
            "talaria-web ctl start",
            "talaria-web ctl status",
            "talaria-web ctl restart",
            "If a service or another launcher runs Talaria Web, do not restart it yourself",
            "Inventory before changing anything",
            "command -v tailscale",
            "tailscale version",
            "tailscale status",
            "Only if `command -v tailscale` reports that Tailscale is absent",
            "correct method for this OS",
            "rerun `tailscale version`, `tailscale status`, and the authentication check",
            "tailscale serve status",
            "tailscale funnel status",
            "lsof -nP -iTCP:8787 -sTCP:LISTEN",
            "Do not kill an unknown process",
            "Do not run tailscale serve reset",
            "127.0.0.1:8787",
            "only if HTTPS port 443 at the root path is free",
            "tailscale serve --bg 8787",
            "Never enable Funnel",
            "HTTPS consent",
            "certificate-transparency disclosure",
            "umask 077",
            "chmod 600",
            "Preserve every existing line in `.env`",
            "only add or update the `TALARIA_WEB_PASSWORD` entry",
            "If the running service or shell already sets `TALARIA_WEB_PASSWORD`, that value wins over `.env`",
            "If Talaria Web runs from a source checkout, a `.env` in that checkout wins over both",
            "never truncate or replace the file",
            "Whether `.env` already existed or is new",
            "Do not print the full .env",
            "Do not configure auto-start yourself",
            "Propose the exact OS-appropriate commands and steps",
            "wait for me to run them",
            "Do not touch `~/Library/LaunchAgents/` or restart Mac services",
            "curl --fail http://127.0.0.1:8787/health",
            "confirm its JSON `agent.status` is `ready`",
            "do not report setup as complete",
            "actual ts.net HTTPS URL",
            "exact HTTPS URL, password, launcher, and both health-check results",
            "manual fallback",
            "Do not automate it"
        ]

        for instruction in requiredInstructions {
            XCTAssertTrue(prompt.contains(instruction), "Missing safe setup instruction: \(instruction)")
        }

        for staleInstruction in ["hermes-webui", "bootstrap.py", "ctl.sh", "Python standard library"] {
            XCTAssertFalse(prompt.contains(staleInstruction), "Stale setup instruction: \(staleInstruction)")
        }
        XCTAssertFalse(prompt.contains("curl http://$(tailscale ip -4):8787/health"))
        XCTAssertFalse(prompt.contains("fall back: bind the server to 0.0.0.0"))
        XCTAssertFalse(prompt.contains("Otherwise configure auto-start appropriate for this OS"))
    }

    func testTailscaleAppStoreURLUsesITMSDeepLink() {
        XCTAssertEqual(
            OnboardingFlowPolicy.tailscaleAppStoreURL.absoluteString,
            "itms-apps://apps.apple.com/us/app/tailscale/id1470499037"
        )
        XCTAssertEqual(
            OnboardingFlowPolicy.tailscaleAppStoreFallbackURL.absoluteString,
            "https://apps.apple.com/us/app/tailscale/id1470499037"
        )
    }

    func testLastPageIndexIsFinalPagerPage() {
        XCTAssertEqual(OnboardingFlowPolicy.lastPageIndex, OnboardingFlowPolicy.pageCount - 1)
    }

    @MainActor
    private func makeAuthManager(
        staleClient: DeferredOnboardingAuthClient,
        currentClient: DeferredOnboardingAuthClient,
        keychain: InMemoryKeychainStore = InMemoryKeychainStore(),
        resetServerScopedState: @escaping @MainActor (URL) async throws -> Void = { _ in }
    ) -> AuthManager {
        AuthManager(
            keychain: keychain,
            clientFactory: { _ in currentClient },
            probeClientFactory: { url, _, _ in
                url.host == "stale.example.test" ? staleClient : currentClient
            },
            headerStore: CustomHeaderStore(),
            cookieStorage: HTTPCookieStorage(),
            profileEntityCache: ProfileEntityCache(defaults: nil),
            resetServerScopedState: resetServerScopedState,
            serverRegistry: ServerRegistry.inMemory(keychain: keychain)
        )
    }
}

private actor DeferredOnboardingAuthClient: AuthAPIClient {
    private var responseContinuation: CheckedContinuation<AuthStatusResponse, Error>?
    private var startContinuation: CheckedContinuation<Void, Never>?
    private var didStart = false
    private var answer: Result<AuthStatusResponse, Error>?

    func health() async throws -> HealthResponse {
        HealthResponse(status: "ok", sessions: nil, activeStreams: nil, uptimeSeconds: nil)
    }

    /// Held until `complete(with:)`; later calls get the same answer at once.
    func authStatus() async throws -> AuthStatusResponse {
        if let answer { return try answer.get() }
        return try await withCheckedThrowingContinuation { continuation in
            responseContinuation = continuation
            didStart = true
            startContinuation?.resume()
            startContinuation = nil
        }
    }

    func login(password: String) async throws -> LoginResponse {
        LoginResponse(ok: true, message: nil, error: nil)
    }

    func logout() async throws -> LoginResponse {
        LoginResponse(ok: true, message: nil, error: nil)
    }

    func waitUntilStarted() async {
        guard !didStart else { return }
        await withCheckedContinuation { startContinuation = $0 }
    }

    func complete(with result: Result<AuthStatusResponse, Error>) {
        answer = result
        responseContinuation?.resume(with: result)
        responseContinuation = nil
    }
}
