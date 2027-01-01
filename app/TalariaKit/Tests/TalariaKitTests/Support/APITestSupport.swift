// Shared by the package tests and the App-hosted TalariaTests, which compiles this file too (TAL-399).
import os
import XCTest
@testable import TalariaKit

extension XCTestCase {
    /// A client whose requests `onRequest` answers, in any order, for this test only; its `baseURL` is the server.
    /// `path` prefixes the server URL, as a server mounted under a path is.
    func deferredClient(path: String = "", _ onRequest: @escaping (DeferredMockURLProtocol) -> Void) -> APIClient {
        let host = "deferred-\(UUID().uuidString.lowercased()).test"
        DeferredMockURLProtocol.setOnRequest(onRequest, forHost: host)
        addTeardownBlock { DeferredMockURLProtocol.setOnRequest(nil, forHost: host) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DeferredMockURLProtocol.self]
        return APIClient(baseURL: URL(string: "https://\(host)\(path)")!, session: URLSession(configuration: configuration))
    }

    /// Answers `server`'s requests with `handler` in every session the code under test builds for itself, until this
    /// test ends. In the App host the app's own sessions take the same process-wide hook, so a request to any other
    /// host gets a 404 that `handler` never sees (TAL-2628). One such request completes before this returns: it also
    /// leaves the process's first `URLProtocol` load, slow while the host app launches, behind the caller's first wait.
    @MainActor
    func mockDefaultSessions(for server: URL, handler: @escaping MockURLProtocol.Handler) async throws {
        let scope = MockURLProtocol.register { request in
            guard request.url?.host == server.host else { return apiTestJSONResponse("{}", statusCode: 404, for: request) }
            return try handler(request)
        }
        let previousHook = UITestURLSessionHook.configure
        addTeardownBlock { UITestURLSessionHook.configure = previousHook }
        UITestURLSessionHook.configure = { configuration in
            configuration.protocolClasses = [MockURLProtocol.self]
            configuration.httpAdditionalHeaders = [MockURLProtocol.scopeHeader: scope]
        }
        let session = APIClient.makeDefaultPublicMediaSession()
        defer { session.finishTasksAndInvalidate() }
        let (_, response) = try await session.data(from: URL(string: "https://another-host.test")!)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 404, "Another host's request reached this test's handler")
    }

    /// Lets every main-actor task queued before this call run.
    @MainActor
    func drainMainActor() async {
        for _ in 0..<3 { await Task.yield() }
        await Task { @MainActor in }.value
    }
}

/// The test suites' one poll (TAL-2406): checks `condition` on the main actor every 10 ms until it holds, under the
/// shared 10 s ceiling, because a loaded CI runner can starve the main actor for seconds. A condition that already
/// holds returns at once. Wait on an event the subject reports instead whenever one exists.
@MainActor
func pollUntil(
    timeout: Duration = .seconds(10),
    file: StaticString = #filePath,
    line: UInt = #line,
    _ condition: @MainActor () async -> Bool
) async throws {
    let deadline = ContinuousClock.now + timeout
    while await !condition() {
        guard ContinuousClock.now < deadline else {
            return XCTFail("Condition was not met within \(timeout)", file: file, line: line)
        }
        try await Task.sleep(for: .milliseconds(10))
    }
}

/// `pollUntil` under the package suites' name; the hosted suites' own `XCTestCase.waitUntil` shadows it there.
@MainActor
func waitUntil(
    timeout: Duration = .seconds(10),
    file: StaticString = #filePath,
    line: UInt = #line,
    _ condition: @MainActor () async -> Bool
) async throws {
    try await pollUntil(timeout: timeout, file: file, line: line, condition)
}

/// Suspends until the calling task is cancelled: a fake's stand-in for a reply, load or interval that never comes.
func parkUntilCancelled() async throws {
    try await Task.sleep(for: .seconds(3600))
}

class APIClientTestCase: XCTestCase {
    static let defaultServerURL = URL(string: "https://example.test")!

    override func tearDown() {
        // A profile switch records the shared server's active profile process-wide; later tests expect none.
        ActiveServerProfile.record(nil, for: Self.defaultServerURL)
        super.tearDown()
    }

    func makeClient(
        baseURL: URL = APIClientTestCase.defaultServerURL,
        cookiePersistence: (@Sendable () throws -> Void)? = nil,
        forgetProfileOwner: (@Sendable () throws -> Void)? = nil,
        quotaSnapshotDefaults: UserDefaults? = nil,
        handler: @escaping (URLRequest) throws -> (HTTPURLResponse, Data)
    ) -> APIClient {
        let session = URLSession(configuration: .mocked(handler))

        return APIClient(
            baseURL: baseURL,
            session: session,
            cookiePersistence: cookiePersistence,
            forgetProfileOwner: forgetProfileOwner,
            // A test's profile switch never touches the shared App Group snapshot.
            quotaSnapshotStore: ProviderQuotaWidgetSnapshotStore(defaults: quotaSnapshotDefaults)
        )
    }

    func makeFilePreviewSession() throws -> SessionSummary {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(
            SessionSummary.self,
            from: Data("""
            {
              "session_id": "session-abc",
              "title": "Planning",
              "workspace": "/tmp/workspace"
            }
            """.utf8)
        )
    }
}

/// A stub's test-owned value, written by the test and read on `URLSession`'s thread.
/// `@unchecked Sendable`: `lock` guards `stored`.
final class LockedTestValue<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Value

    init(_ value: Value) { stored = value }

    var value: Value {
        get { lock.withLock { stored } }
        set { lock.withLock { stored = newValue } }
        _modify {
            lock.lock()
            defer { lock.unlock() }
            yield &stored
        }
    }
}

final class MockURLProtocol: URLProtocol {
    typealias Handler = (URLRequest) throws -> (HTTPURLResponse, Data)
    /// A session whose configuration sends this header (see `register`) is served
    /// by its own handler, so a request that outlives its test — the completed-
    /// response title refresh, for example — can never reach another test's
    /// handler (TAL-156, TAL-3057).
    static let scopeHeader = "X-Talaria-Test-Handler"
    /// Newest last. Only the most recent sessions are kept: a request that outlives
    /// its test lands within the next few tests, and a scope dropped after that
    /// fails with `badServerResponse` instead of retaining test state for the rest
    /// of the runner process.
    private static let scopedHandlers = LockedTestValue<[(scope: String, handler: Handler)]>([])
    private static let scopedHandlerLimit = 16

    /// Registers `handler` and returns the `scopeHeader` value that routes to it.
    static func register(_ handler: @escaping Handler) -> String {
        let scope = UUID().uuidString
        scopedHandlers.value = (scopedHandlers.value + [(scope, handler)]).suffix(scopedHandlerLimit)
        return scope
    }

    private static func handler(for request: URLRequest) -> Handler? {
        guard let scope = request.value(forHTTPHeaderField: scopeHeader) else { return nil }
        return scopedHandlers.value.last { $0.scope == scope }?.handler
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let requestHandler = Self.handler(for: request) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }

        do {
            let (response, data) = try requestHandler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

extension URLSessionConfiguration {
    /// An ephemeral configuration whose requests only `handler` answers. The handler
    /// is registered for this session, so it never reaches another test (TAL-3015).
    static func mocked(_ handler: @escaping MockURLProtocol.Handler) -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MockURLProtocol.self]
        configuration.httpAdditionalHeaders = [MockURLProtocol.scopeHeader: MockURLProtocol.register(handler)]
        return configuration
    }

    /// As `mocked(_:)`, answered by whatever handler `replies` holds when each request arrives, so a test can change
    /// its replies mid-test without a static. An empty `replies` fails the request.
    static func mocked(_ replies: LockedTestValue<MockURLProtocol.Handler?>) -> URLSessionConfiguration {
        mocked { request in
            guard let reply = replies.value else { throw URLError(.badServerResponse) }
            return try reply(request)
        }
    }
}

/// URLProtocol whose responses are completed manually so concurrent requests
/// can be answered out of order.
final class DeferredMockURLProtocol: URLProtocol {
    private static let handlersByHost = LockedTestValue<[String: (DeferredMockURLProtocol) -> Void]>([:])

    static func setOnRequest(_ handler: ((DeferredMockURLProtocol) -> Void)?, forHost host: String) {
        handlersByHost.value[host] = handler
    }

    private static func handler(for request: URLRequest) -> ((DeferredMockURLProtocol) -> Void)? {
        request.url?.host.flatMap { handlersByHost.value[$0] }
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let onRequest = Self.handler(for: request) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        onRequest(self)
    }

    private let stopped = LockedTestValue(false)
    private let stopSignal: XCTestExpectation = {
        let signal = XCTestExpectation(description: "The client cancelled the request")
        signal.assertForOverFulfill = false
        return signal
    }()
    /// True once the client cancelled the request.
    var isStopped: Bool { stopped.value }

    override func stopLoading() {
        stopped.value = true
        stopSignal.fulfill()
    }

    /// Waits for the client to cancel the request, under the shared 10 s ceiling. URLSession calls `stopLoading` on
    /// its own queue after the cancelled task's caller resumes, so one read straight after the cancel races it
    /// (TAL-2186).
    nonisolated(nonsending) func waitUntilStopped(_ message: String, file: StaticString = #filePath, line: UInt = #line) async {
        if await XCTWaiter().fulfillment(of: [stopSignal], timeout: 10) != .completed {
            XCTFail(message, file: file, line: line)
        }
    }

    func complete(withJSON json: String, statusCode: Int = 200) {
        complete(with: apiTestJSONResponse(json, statusCode: statusCode, for: request))
    }

    func complete(with reply: (HTTPURLResponse, Data)) {
        client?.urlProtocol(self, didReceive: reply.0, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.1)
        client?.urlProtocolDidFinishLoading(self)
    }

    func fail(with error: Error) {
        client?.urlProtocol(self, didFailWithError: error)
    }
}

final class DeferredRequests: @unchecked Sendable {
    private let lock = NSLock()
    private var pending: [DeferredMockURLProtocol] = []

    func append(_ request: DeferredMockURLProtocol) -> Int {
        lock.lock()
        defer { lock.unlock() }
        pending.append(request)
        return pending.count
    }

    func request(at index: Int) -> DeferredMockURLProtocol {
        lock.lock()
        defer { lock.unlock() }
        return pending[index]
    }

    var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return pending.count
    }
}

/// Holds every request and answers them one round trip at a time (TAL-839): a round trip is the requests that
/// start together, so requests sent one after another take one round trip each.
final class HeldRoundTrips: Sendable {
    private let requests = DeferredRequests()
    private let answered = LockedTestValue(0)

    func hold(_ request: DeferredMockURLProtocol) {
        _ = requests.append(request)
    }

    /// The requests that started since the last round trip: it waits for one, then until none starts for `quiet`.
    /// Empty when none starts before `timeout`, or as soon as `isDone` while none is pending.
    func nextRoundTrip(
        quiet: Duration = .milliseconds(200),
        timeout: Duration = .seconds(3),
        isDone: @MainActor () -> Bool = { false }
    ) async -> [DeferredMockURLProtocol] {
        let clock = ContinuousClock()
        let deadline = clock.now + timeout
        let start = answered.value
        var seen = requests.count
        var lastStart = clock.now
        while clock.now < deadline {
            try? await Task.sleep(for: .milliseconds(10))
            let count = requests.count
            if count != seen {
                seen = count
                lastStart = clock.now
            } else if count > start, clock.now - lastStart >= quiet {
                break
            } else if count == start, await isDone() {
                break
            }
        }
        answered.value = seen
        return (start..<seen).map(requests.request(at:))
    }
}

extension DeferredMockURLProtocol {
    var path: String { request.url?.path ?? "" }
}

final class InMemoryKeychainStore: KeychainStoring {
    private(set) var savedValues: [KeychainStore.Key: String] = [:]
    var saveError: Error?
    var saveErrors: [KeychainStore.Key: Error] = [:]
    /// Scoped reads of these keys throw, so tests can prove a failed read is
    /// never treated as an absent value (TAL-91).
    var scopedLoadErrors: [KeychainStore.Key: Error] = [:]
    /// Per-key write count, so tests can assert no redundant writes occur.
    private(set) var saveCounts: [KeychainStore.Key: Int] = [:]
    /// Per-server-scoped storage, keyed by the same "raw::scope" string the real
    /// `KeychainStore` uses, so tests can assert on per-server credential keys (#16).
    private(set) var scopedValues: [String: String] = [:]

    func save(_ value: String, forKey key: KeychainStore.Key) throws {
        if let error = saveErrors[key] ?? saveError { throw error }
        savedValues[key] = value
        saveCounts[key, default: 0] += 1
    }

    func load(_ key: KeychainStore.Key) throws -> String? {
        savedValues[key]
    }

    func delete(_ key: KeychainStore.Key) throws {
        savedValues.removeValue(forKey: key)
    }

    func save(_ value: String, forKey key: KeychainStore.Key, scope: String) throws {
        if let error = saveErrors[key] ?? saveError { throw error }
        scopedValues[KeychainStore.scopedKey(key, scope: scope)] = value
    }

    func load(_ key: KeychainStore.Key, scope: String) throws -> String? {
        if let error = scopedLoadErrors[key] { throw error }
        return scopedValues[KeychainStore.scopedKey(key, scope: scope)]
    }

    func delete(_ key: KeychainStore.Key, scope: String) throws {
        scopedValues.removeValue(forKey: KeychainStore.scopedKey(key, scope: scope))
    }

    /// Convenience for assertions: the scoped value stored for `key` under `scope`.
    func scopedValue(_ key: KeychainStore.Key, scope: String) -> String? {
        scopedValues[KeychainStore.scopedKey(key, scope: scope)]
    }
}

// Test double: mutable counters are only ever touched serially (each call is
// awaited before the next), so unchecked Sendable conformance is safe here.
final class MockAuthAPIClient: AuthAPIClient, @unchecked Sendable {
    /// How `logout()` should behave, so tests can exercise sign-out against an
    /// unreachable (`fail`) or hung (`hang`) server, not just a happy path.
    enum LogoutBehavior {
        case succeed
        case fail(Error)
        case hang
    }

    var authStatusResponse: AuthStatusResponse
    var loginResponse: LoginResponse
    var authStatusError: Error?
    var authStatusDelay: Duration?
    private(set) var authStatusCallCount = 0
    private let logoutBehavior: LogoutBehavior
    private(set) var loginPasswords: [String] = []
    private(set) var logoutCallCount = 0

    init(
        authStatus: AuthStatusResponse,
        loginResponse: LoginResponse = LoginResponse(ok: true, message: nil, error: nil),
        logoutBehavior: LogoutBehavior = .succeed
    ) {
        self.authStatusResponse = authStatus
        self.loginResponse = loginResponse
        self.logoutBehavior = logoutBehavior
    }

    func health() async throws -> HealthResponse {
        HealthResponse(status: "ok", sessions: nil, activeStreams: nil, uptimeSeconds: nil)
    }

    func authStatus() async throws -> AuthStatusResponse {
        authStatusCallCount += 1
        if let authStatusDelay { try await Task.sleep(for: authStatusDelay) }
        if let authStatusError { throw authStatusError }
        return authStatusResponse
    }

    func login(password: String) async throws -> LoginResponse {
        loginPasswords.append(password)
        return loginResponse
    }

    func logout() async throws -> LoginResponse {
        logoutCallCount += 1
        switch logoutBehavior {
        case .succeed:
            return LoginResponse(ok: true, message: nil, error: nil)
        case .fail(let error):
            throw error
        case .hang:
            // Block until the caller's timeout cancels this task, mimicking a
            // server that accepts the connection but never responds.
            try await parkUntilCancelled()
            return LoginResponse(ok: true, message: nil, error: nil)
        }
    }
}

func apiTestJSONResponse(
    _ json: String,
    statusCode: Int = 200,
    for request: URLRequest
) -> (HTTPURLResponse, Data) {
    let response = HTTPURLResponse(
        url: request.url!,
        statusCode: statusCode,
        httpVersion: nil,
        headerFields: ["Content-Type": "application/json"]
    )!

    return (response, Data(json.utf8))
}

/// As `apiTestJSONResponse(_:statusCode:for:)`, for a JSON body the test already holds as data.
func apiTestJSONResponse(_ json: Data, statusCode: Int = 200, for request: URLRequest) -> (HTTPURLResponse, Data) {
    (apiTestJSONResponse("", statusCode: statusCode, for: request).0, json)
}

/// A test's fake server as a table of replies by path (TAL-3015), passed to any client builder as `handler: routes.handle`.
/// A key `"/api/x"` answers that path for any method, and `"POST /api/x"` only that method, ahead of the bare path. A
/// request no route answers gets `fallback`, which by default fails the test. Each test builds its own table, which
/// records every request it receives in `requests`. A reply that depends on the request or on earlier calls stays logic:
/// `.reply { request in … }` for that route. A held reply the test releases is a `DeferredMockURLProtocol` request the
/// table did not `answer(_:)`.
final class TestRoutes: ExpressibleByDictionaryLiteral, @unchecked Sendable {
    /// One route's reply, built when the request arrives, as the `switch` it replaces did.
    struct Reply {
        let response: MockURLProtocol.Handler

        /// A JSON body with `status`, as `apiTestJSONResponse` builds it.
        static func json(_ body: @autoclosure @escaping () throws -> String, status: @autoclosure @escaping () -> Int = 200) -> Reply {
            Reply { request in apiTestJSONResponse(try body(), statusCode: status(), for: request) }
        }

        static func reply(_ handler: @escaping MockURLProtocol.Handler) -> Reply { Reply(response: handler) }

        /// The request fails in transport with `error`.
        static func failure(_ error: @autoclosure @escaping () -> Error) -> Reply { Reply { _ in throw error() } }

        /// Fails the test, then the request: a path the test does not expect.
        static var unexpected: Reply {
            Reply { request in
                XCTFail("Unexpected request: \(request.httpMethod ?? "GET") \(request.url?.path ?? "nil")")
                throw URLError(.badURL)
            }
        }
    }

    private let routes: [String: Reply]
    private let fallback: Reply
    private let received = LockedTestValue<[URLRequest]>([])

    /// `defaults` answer the paths `routes` leaves out.
    init(_ routes: [String: Reply], defaults: [String: Reply] = [:], fallback: Reply = .unexpected) {
        self.routes = defaults.merging(routes) { $1 }
        self.fallback = fallback
    }

    convenience init(dictionaryLiteral elements: (String, Reply)...) {
        self.init(Dictionary(uniqueKeysWithValues: elements))
    }

    /// Every request received, oldest first.
    var requests: [URLRequest] { received.value }
    var paths: [String] { requests.map { $0.url?.path ?? "" } }

    private func route(for request: URLRequest) -> Reply? {
        let path = request.url?.path ?? ""
        return routes["\(request.httpMethod ?? "GET") \(path)"] ?? routes[path]
    }

    func handle(_ request: URLRequest) throws -> (HTTPURLResponse, Data) {
        received.value.append(request)
        return try (route(for: request) ?? fallback).response(request)
    }

    /// Answers a held request from the table; false leaves it held for the test to release.
    func answer(_ held: DeferredMockURLProtocol) -> Bool {
        guard let reply = route(for: held.request) else { return false }
        received.value.append(held.request)
        do { held.complete(with: try reply.response(held.request)) } catch { held.fail(with: error) }
        return true
    }
}

/// A handler for a client that sends one kind of request (TAL-3015): it asserts the request's method when given and its
/// path, hands its JSON body to `body` for the test's own checks, then answers `reply` as JSON with `status`.
func expectRequest(
    method: String? = nil,
    path: String,
    body: ((_ body: [String: Any]) throws -> Void)? = nil,
    status: Int = 200,
    reply: @autoclosure @escaping () -> String = "{}",
    file: StaticString = #filePath,
    line: UInt = #line
) -> MockURLProtocol.Handler {
    { request in
        XCTAssertEqual(request.url?.path, path, file: file, line: line)
        if let method { XCTAssertEqual(request.httpMethod, method, file: file, line: line) }
        try body?(try apiTestJSONBody(from: request))
        return apiTestJSONResponse(reply(), statusCode: status, for: request)
    }
}

extension [String: TestRoutes.Reply] {
    /// The composer's start-up reads that most chat tests do not look at, for `TestRoutes(_:defaults:)`.
    static var composer: Self {
        [
            "/api/workspaces": .json(#"{"workspaces":[]}"#),
            "/api/profiles": .json(#"{"profiles":[]}"#),
            "/api/models": .json(#"{"groups":[]}"#),
            "/api/reasoning": .json(#"{"reasoning_effort":"medium"}"#),
            "/api/commands": .json(#"{"commands":[]}"#),
        ]
    }
}

func apiTestBodyData(from request: URLRequest) -> Data? {
    if let httpBody = request.httpBody {
        return httpBody
    }

    guard let stream = request.httpBodyStream else {
        return nil
    }

    stream.open()
    defer { stream.close() }

    var data = Data()
    let bufferSize = 1024
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bufferSize)
    defer { buffer.deallocate() }

    while stream.hasBytesAvailable {
        let count = stream.read(buffer, maxLength: bufferSize)
        if count < 0 {
            return nil
        }
        if count == 0 {
            break
        }
        data.append(buffer, count: count)
    }

    return data
}

func apiTestMultipartFilename(from request: URLRequest) throws -> String {
    let data = try XCTUnwrap(apiTestBodyData(from: request))
    let body = try XCTUnwrap(String(data: data, encoding: .utf8))
    let marker = try XCTUnwrap(body.range(of: "filename=\""))
    let afterMarker = body[marker.upperBound...]
    let end = try XCTUnwrap(afterMarker.firstIndex(of: "\""))
    return String(afterMarker[..<end])
}

func apiTestJSONBody(from request: URLRequest) throws -> [String: Any] {
    let data = try XCTUnwrap(apiTestBodyData(from: request))
    return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
}

/// A `URLProtocol` that issues exactly one 3xx redirect for a configured source
/// path, then serves a 200 for every other request — capturing the request of
/// the hop *after* the redirect ("second hop") so a test can assert which headers
/// survived. It carries the first request's headers onto the follow-up to mimic a
/// server redirect; `URLSession` then consults the session's redirect delegate
/// (the system under test), which is what must strip them.
final class RedirectingMockURLProtocol: URLProtocol {
    struct Redirect {
        let fromPath: String
        let to: URL
    }

    final class Session: @unchecked Sendable {
        let redirect: Redirect
        let responseData: Data
        private let hops = LockedTestValue<(first: URLRequest?, second: URLRequest?)>((nil, nil))

        init(redirect: Redirect, responseData: Data = Data("{}".utf8)) {
            self.redirect = redirect
            self.responseData = responseData
        }

        /// The request seen by the mocked origin before it emits the redirect.
        var firstHopRequest: URLRequest? { hops.value.first }
        /// The request `URLSession` issued for the hop after the redirect.
        var secondHopRequest: URLRequest? { hops.value.second }

        fileprivate func recordFirstHop(_ request: URLRequest) { hops.value.first = request }
        fileprivate func recordSecondHop(_ request: URLRequest) { hops.value.second = request }
    }

    static let scopeHeader = "X-Talaria-Test-Redirect"
    private static let sessions = LockedTestValue<[(scope: String, session: Session)]>([])
    private static let sessionLimit = 16

    static func makeConfiguration(
        redirect: Redirect,
        responseData: Data = Data("{}".utf8)
    ) -> (configuration: URLSessionConfiguration, session: Session) {
        let session = Session(redirect: redirect, responseData: responseData)
        let scope = UUID().uuidString
        sessions.value = (sessions.value + [(scope, session)]).suffix(sessionLimit)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [RedirectingMockURLProtocol.self]
        configuration.httpAdditionalHeaders = [scopeHeader: scope]
        return (configuration, session)
    }

    private static func session(for request: URLRequest) -> Session? {
        guard let scope = request.value(forHTTPHeaderField: scopeHeader) else { return nil }
        return sessions.value.last { $0.scope == scope }?.session
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let session = Self.session(for: request) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }

        if request.url?.path == session.redirect.fromPath {
            session.recordFirstHop(request)
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 302,
                httpVersion: "HTTP/1.1",
                headerFields: ["Location": session.redirect.to.absoluteString]
            )!
            var followUp = URLRequest(url: session.redirect.to)
            followUp.httpMethod = request.httpMethod
            followUp.allHTTPHeaderFields = request.allHTTPHeaderFields
            client?.urlProtocol(self, wasRedirectedTo: followUp, redirectResponse: response)
            return
        }

        session.recordSecondHop(request)
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: session.responseData)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

/// A shared App/Web contract fixture from the repository's `contracts/fixtures/<name>.json`.
func sharedContractFixture(_ name: String) throws -> Data {
    // app/TalariaKit/Tests/TalariaKitTests/Support/<file> -> repository root
    var root = URL(fileURLWithPath: #filePath)
    for _ in 0..<6 { root.deleteLastPathComponent() }
    return try Data(contentsOf: root.appendingPathComponent("contracts/fixtures/\(name).json"))
}

/// One recorded server body from `contracts/fixtures/execution-modes.json` (TAL-1045), as JSON.
func executionModesFixture(_ key: String) throws -> String {
    let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: sharedContractFixture("execution-modes")) as? [String: Any])
    return String(decoding: try JSONSerialization.data(withJSONObject: try XCTUnwrap(fixture[key])), as: UTF8.self)
}

/// TAL-1470: the ask flow's fixture server. It answers `profile/switch`, `session/new`, `chat/start` and `speech/prepare`,
/// records each request's path and JSON body, and its chat stream plays the given wire frames through the real frame
/// decoder. Like the server's admission check, `chat/start` in a profile other than the active one is not found.
@MainActor
final class AskFixture {
    @MainActor
    final class Stream: SSEStreamingClient {
        let frames: [(event: String, data: String)]
        private(set) var startedURLs: [URL] = []
        private(set) var stopCount = 0
        private var onEvent: (@MainActor (SSEEvent) -> Void)?
        let lastEventID: String? = nil

        init(frames: [(event: String, data: String)]) { self.frames = frames }

        func start(url: URL, onEvent: @escaping @MainActor (SSEEvent) -> Void) {
            startedURLs.append(url)
            self.onEvent = onEvent
            send(frames)
        }

        /// Frames that arrive after the start, as a long run's later events do.
        func send(_ frames: [(event: String, data: String)]) {
            for frame in frames {
                SSEEventDecoder.decodeFrame(eventType: frame.event, data: frame.data).forEach { onEvent?($0) }
            }
        }

        func stop() { stopCount += 1 }
    }

    static let sessionID = "ask-session-1"
    let stream: Stream
    let client: APIClient
    private let recorded = LockedTestValue<[(path: String, body: [String: String])]>([])

    /// A `done` frame whose settled session carries `finalAnswer` as the turn's scene.
    static func doneFrame(finalAnswer: String) -> (event: String, data: String) {
        let answer = String(decoding: try! JSONEncoder().encode(finalAnswer), as: UTF8.self)
        return ("done", #"{"terminal_state":"completed","session":{"session_id":"\#(sessionID)","messages":[{"role":"user","content":"q"},{"role":"assistant","content":"a","_anchor_activity_scene":{"version":"activity_scene_v1","activity_rows":[],"final_answer":\#(answer)}}]}}"#)
    }

    init(frames: [(event: String, data: String)]) {
        stream = Stream(frames: frames)
        let recorded = recorded
        let activeProfile = LockedTestValue("default")
        let configuration = URLSessionConfiguration.mocked { request in
            let path = request.url?.path ?? ""
            let json = apiTestBodyData(from: request).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            recorded.value.append((path, json.compactMapValues { $0 as? String }))
            switch path {
            case "/api/profile/switch":
                activeProfile.value = json["name"] as? String ?? ""
                return apiTestJSONResponse(#"{"active":"\#(activeProfile.value)"}"#, for: request)
            case "/api/chat/start" where (json["profile"] as? String).map { $0 != activeProfile.value } == true:
                return apiTestJSONResponse(#"{"error":"Session not found"}"#, statusCode: 404, for: request)
            case "/api/session/new":
                // The server creates the chat in the request's active profile and names it on the session.
                return apiTestJSONResponse(#"{"session":{"session_id":"\#(Self.sessionID)","title":"Untitled","profile":"\#(activeProfile.value)"}}"#, for: request)
            case "/api/chat/start":
                return apiTestJSONResponse(#"{"stream_id":"ask-stream-1","session_id":"\#(Self.sessionID)"}"#, for: request)
            case "/api/speech/prepare":
                let text = json["text"] as? String ?? ""
                let spoken = String(decoding: try JSONEncoder().encode("Spoken: \(text)"), as: UTF8.self)
                return apiTestJSONResponse(#"{"spoken_text":\#(spoken)}"#, for: request)
            default:
                return apiTestJSONResponse(#"{"error":"not found"}"#, statusCode: 404, for: request)
            }
        }
        client = APIClient(baseURL: URL(string: "https://ask.example.test")!, session: URLSession(configuration: configuration))
    }

    /// A tool call whose server preview is `preview`, the activity text a long run reports.
    static func toolFrame(preview: String) -> (event: String, data: String) {
        let text = String(decoding: try! JSONEncoder().encode(preview), as: UTF8.self)
        return ("tool", #"{"id":"call-1","name":"terminal","preview":\#(text)}"#)
    }

    func session(
        timeout: Duration? = .seconds(60),
        memory: AskSession.Memory? = nil,
        clock: any Clock<Duration> = ContinuousClock()
    ) -> AskSession {
        AskSession(client: client, timeout: timeout, memory: memory, clock: clock) { [stream] in stream }
    }

    /// Memory in a defaults suite the test owns.
    static func memory(serverID: String = "https://ask.example.test") -> AskSession.Memory {
        AskSession.Memory(serverID: serverID, defaults: .ephemeral("AskFixture"))
    }

    /// The JSON body the server received at `path`, string fields only.
    func body(at path: String) -> [String: String]? {
        bodies(at: path).first
    }

    /// Every JSON body the server received at `path`, in order.
    func bodies(at path: String) -> [[String: String]] {
        recorded.value.filter { $0.path == path }.map(\.body)
    }

    var paths: [String] { recorded.value.map(\.path) }
}

/// A clock that moves only when the test advances it, waking each sleeper at its deadline in order.
final class ManualTestClock: Clock, @unchecked Sendable {
    struct Instant: InstantProtocol {
        let offset: Duration
        func advanced(by duration: Duration) -> Instant { Instant(offset: offset + duration) }
        func duration(to other: Instant) -> Duration { other.offset - offset }
        static func < (lhs: Instant, rhs: Instant) -> Bool { lhs.offset < rhs.offset }
    }

    private struct Sleeper {
        let deadline: Instant
        let continuation: CheckedContinuation<Void, Error>
    }

    private let lock = NSLock()
    private var current = Instant(offset: .zero)
    private var sleepers: [UUID: Sleeper] = [:]

    var now: Instant { lock.withLock { current } }
    var minimumResolution: Duration { .zero }
    /// The tasks waiting on this clock.
    var sleeperCount: Int { lock.withLock { sleepers.count } }

    func sleep(until deadline: Instant, tolerance: Duration?) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                let outcome: Result<Void, Error>? = lock.withLock {
                    if Task.isCancelled { return .failure(CancellationError()) }
                    if deadline <= current { return .success(()) }
                    sleepers[id] = Sleeper(deadline: deadline, continuation: continuation)
                    return nil
                }
                if let outcome { continuation.resume(with: outcome) }
            }
        } onCancel: {
            lock.withLock { sleepers.removeValue(forKey: id) }?.continuation.resume(throwing: CancellationError())
        }
    }

    /// Moves time forward by `duration`. Time passes a deadline only once the task it woke sleeps again, has finished,
    /// or waits for something outside Swift concurrency, such as a reply the test still holds (TAL-2348). The one limit
    /// is a task that waits on main-actor tasks nested more than `ConcurrencyJobs.quietMainTurns` deep.
    @MainActor
    func advance(by duration: Duration) async {
        let target = now.advanced(by: duration)
        ConcurrencyJobs.startTracking()
        defer { ConcurrencyJobs.stopTracking() }
        await ConcurrencyJobs.settle()
        while true {
            let woken: Sleeper? = lock.withLock {
                guard let (id, sleeper) = sleepers.filter({ $0.value.deadline <= target })
                    .min(by: { $0.value.deadline < $1.value.deadline }) else { return nil }
                sleepers.removeValue(forKey: id)
                current = sleeper.deadline
                return sleeper
            }
            guard let woken else { break }
            woken.continuation.resume()
            await ConcurrencyJobs.settle()
        }
        lock.withLock { current = target }
    }
}

/// Tells `ManualTestClock` when Swift concurrency has nothing left to run, however slow the host is. While tracking, the
/// runtime's `swift_task_enqueueGlobal_hook` hands over every job bound for the concurrent pool; each runs on a Dispatch
/// queue instead, still off the main thread, and is counted until it suspends or ends. Main-actor jobs have no such hook
/// but run in the main queue's order, whatever the load, so a block queued behind them tells when they have run.
private enum ConcurrencyJobs {
    private typealias Original = @convention(thin) (UnownedJob) -> Void
    private typealias Hook = @convention(thin) (UnownedJob, Original) -> Void

    private struct State {
        var trackers = 0
        var unfinished = 0
        var started = 0
        var waiters: [CheckedContinuation<Void, Never>] = []
    }

    private static let state = OSAllocatedUnfairLock(initialState: State())
    /// ponytail: how deep main-actor tasks may nest, each starting the next, before the innermost leaves the main actor
    /// or ends; either one queues a tracked job. Raise it if a test ever nests them deeper.
    private static let quietMainTurns = 10
    private nonisolated(unsafe) static let hook: UnsafeMutablePointer<Hook?> = {
        guard let symbol = dlsym(dlopen(nil, RTLD_LAZY), "swift_task_enqueueGlobal_hook") else {
            fatalError("This Swift runtime has no swift_task_enqueueGlobal_hook, which ManualTestClock needs")
        }
        return symbol.assumingMemoryBound(to: Hook?.self)
    }()

    static func startTracking() {
        state.withLock {
            $0.trackers += 1
            hook.pointee = { job, _ in ConcurrencyJobs.run(job) }
        }
    }

    static func stopTracking() {
        state.withLock {
            $0.trackers -= 1
            if $0.trackers == 0 { hook.pointee = nil }
        }
    }

    /// Returns once no tracked job is left and the main-actor jobs they queued have run without starting another.
    static func settle() async {
        await withCheckedContinuation { wait($0) }
    }

    private static func run(_ job: UnownedJob) {
        state.withLock {
            $0.unfinished += 1
            $0.started += 1
        }
        DispatchQueue.global().async {
            job.runSynchronously(on: globalConcurrentExecutor.asUnownedTaskExecutor())
            let waiters = state.withLock { state in
                state.unfinished -= 1
                guard state.unfinished == 0 else { return [CheckedContinuation<Void, Never>]() }
                defer { state.waiters = [] }
                return state.waiters
            }
            waiters.forEach(wait)
        }
    }

    /// Resumes `waiter` after `quietMainTurns` main-queue turns that began with no tracked job left and saw none start.
    /// It loops here, not in `settle`, because resuming a task is a tracked job itself.
    private static func wait(_ waiter: CheckedContinuation<Void, Never>) {
        let started: Int? = state.withLock {
            if $0.unfinished == 0 { return $0.started }
            $0.waiters.append(waiter)
            return nil
        }
        if let started { takeMainTurn(quietMainTurns, since: started, for: waiter) }
    }

    private static func takeMainTurn(_ left: Int, since started: Int, for waiter: CheckedContinuation<Void, Never>) {
        DispatchQueue.main.async {
            guard state.withLock({ $0.started }) == started else { return wait(waiter) }
            if left == 1 { waiter.resume() } else { takeMainTurn(left - 1, since: started, for: waiter) }
        }
    }
}

/// Provider quota widget fixtures shared by TalariaKit and the hosted widget tests.
extension XCTestCase {
    func makeQuotaWidgetSource(
        id: String,
        account: String,
        scopeID: String = "qscope_default",
        cachedAt: Date = Date()
    ) -> ProviderQuotaWidgetSource {
        ProviderQuotaWidgetSource(
            ProviderQuotaSource(
                id: id,
                providerID: "openai-codex",
                providerLabel: "Codex",
                accountLabel: account,
                isActiveProvider: true,
                supported: true,
                status: "available",
                plan: "Pro",
                windows: [
                ProviderQuotaWindow(label: "Session", usedPercent: 20, remainingPercent: 80),
                ProviderQuotaWindow(label: "Weekly", usedPercent: 40, remainingPercent: 60),
            ],
                fetchedAt: "2030-03-17T12:30:00Z"
            ),
            scopeID: scopeID,
            scopeLabel: "Test server · default",
            cachedAt: cachedAt
        )
    }

    func makeQuotaRefreshCredentials(
        now: Date = Date(),
        refreshIntervalSeconds: Int = 300
    ) -> ProviderQuotaWidgetRefreshCredentials {
        ProviderQuotaWidgetRefreshCredentials(
            serverURLString: "https://example.test",
            serverLabel: "Test server",
            refreshIntervalSeconds: refreshIntervalSeconds,
            headers: [
                ProviderQuotaWidgetRefreshHeader(name: "X-Test", value: "widget"),
                ProviderQuotaWidgetRefreshHeader(name: "x-talaria-client", value: "forged identity"),
            ],
            cookies: [
                ProviderQuotaWidgetRefreshCookie(
                    HTTPCookie(properties: [
                        .name: "live", .value: "value", .domain: "example.test", .path: "/",
                        .secure: "TRUE", .expires: now.addingTimeInterval(60),
                    ])!
                ),
                ProviderQuotaWidgetRefreshCookie(
                    HTTPCookie(properties: [
                        .name: "expired", .value: "value", .domain: "example.test", .path: "/",
                        .secure: "TRUE", .expires: now.addingTimeInterval(-60),
                    ])!
                ),
            ]
        )
    }
}
