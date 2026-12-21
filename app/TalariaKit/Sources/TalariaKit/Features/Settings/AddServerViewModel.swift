import Foundation
import Observation

/// Add Server, on first launch and from Settings (TAL-2050): Continue probes the typed address and shows the server's
/// version or the error; the sign-in rows the server's auth status asks for appear after that, and Continue then signs in.
@MainActor
@Observable
public final class AddServerViewModel {
    nonisolated static let emptyPasswordMessage = String(localized: "Enter the server password.")

    /// Another address can be another host, so a password typed for the old one is cleared with the probe.
    public var serverURLString = "" {
        didSet {
            guard serverURLString != oldValue else { return }
            password = ""
            offersLinkPassword = false
            resetProbe()
        }
    }
    public var customHeaders: [CustomHeader] = [] {
        didSet { if customHeaders != oldValue { resetProbe() } }
    }
    public var password = "" {
        didSet { if password != oldValue { errorMessage = nil } }
    }
    public private(set) var serverVersion: String?
    var authStatus: AuthStatusResponse?
    public private(set) var errorMessage: String?
    public private(set) var isWorking = false
    private var probeRevision = 0
    /// An add-server link's password shows before the probe, until the address changes.
    private var offersLinkPassword = false

    /// `failure` is why a build's preloaded server did not sign in (TAL-2867), shown until Continue retries.
    public init(serverURLString: String = "", password: String = "", failure: String? = nil) {
        self.serverURLString = serverURLString
        self.password = password
        offersLinkPassword = !password.isEmpty
        errorMessage = failure
    }

    public var canSubmit: Bool {
        !isWorking && !serverURLString.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// The password row: once the server asks for one, or an add-server link's before the probe.
    public var showsPassword: Bool {
        guard let authStatus else { return offersLinkPassword }
        return Self.passwordValidationMessage(authStatus: authStatus, password: "") != nil
    }

    public var canSignInWithOIDC: Bool { Self.canSignInWithOIDC(status: authStatus) }

    nonisolated static func canSignInWithOIDC(status: AuthStatusResponse?) -> Bool {
        status?.oidcEnabled == true
            && status?.oidcNativeHandoffEnabled == true
            && status?.isAlreadySignedIn != true
    }

    /// Continue opens SSO: the probe is done and SSO is the only sign-in offered. The view runs it as the SSO
    /// button does, outside the sheet's reads, since the browser sheet covers this one.
    public var continuesWithSSO: Bool { authStatus != nil && !showsPassword && canSignInWithOIDC }

    /// Continue: probes an unprobed address, stops there when the server needs a sign-in the user has not given, and
    /// otherwise adds the server. Returns the added server's URL.
    public func submit(authManager: AuthManager) async -> URL? {
        guard canSubmit else { return nil }
        if authStatus == nil {
            guard await probe(authManager: authManager) else { return nil }
            // Stop to show the sign-in rows, unless the password they ask for is already typed.
            let hasPassword = showsPassword && !password.isEmpty
            if showsPassword || canSignInWithOIDC, !hasPassword { return nil }
        }
        if showsPassword {
            if let message = Self.passwordValidationMessage(authStatus: authStatus, password: password) {
                errorMessage = message
                return nil
            }
        } else if canSignInWithOIDC {
            return await signInWithOIDC(authManager: authManager)
        }
        return await add(authManager) {
            await authManager.addServer(
                serverURLString: serverURLString, password: password, customHeaders: customHeaders
            )
        }
    }

    public func signInWithOIDC(authManager: AuthManager) async -> URL? {
        guard canSubmit else { return nil }
        return await add(authManager) {
            await authManager.addServerWithOIDC(serverURLString: serverURLString, customHeaders: customHeaders)
        }
    }

    /// Fills the version and auth status, or the error; false when there is nothing to sign in to.
    private func probe(authManager: AuthManager) async -> Bool {
        let revision = probeRevision
        errorMessage = nil
        isWorking = true
        defer { if revision == probeRevision { isWorking = false } }
        do {
            let probe = try await authManager.probeServer(serverURLString: serverURLString, customHeaders: customHeaders)
            // A closed sheet cancels Continue: its answer must not go on to add the server.
            guard revision == probeRevision, !Task.isCancelled else { return false }
            if let message = AuthManager.unsupportedSignInMessage(for: probe.status) {
                errorMessage = message
                return false
            }
            serverVersion = probe.version
            authStatus = probe.status
            return true
        } catch {
            guard revision == probeRevision, !Task.isCancelled, !APIError.isCancellation(error) else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// The view keeps the inputs disabled while an add runs, so its result always belongs to them.
    private func add(
        _ authManager: AuthManager, _ run: () async -> AuthManager.AddServerOutcome
    ) async -> URL? {
        errorMessage = nil
        isWorking = true
        let outcome = await run()
        isWorking = false
        switch outcome {
        case let .added(url):
            return url
        case .needsPassword, .needsOIDC, .needsPasswordOrOIDC:
            // The server began asking for a sign-in after the probe: probe again to show its rows.
            authStatus = nil
            _ = await probe(authManager: authManager)
            return nil
        case .failed:
            errorMessage = authManager.lastErrorMessage
            return nil
        }
    }

    private func resetProbe() {
        probeRevision &+= 1
        serverVersion = nil
        authStatus = nil
        errorMessage = nil
        isWorking = false
    }

    nonisolated static func passwordValidationMessage(authStatus: AuthStatusResponse?, password: String) -> String? {
        guard authStatus?.authEnabled == true else { return nil }
        // A server that already signed this client in (trusted-header proxy)
        // has no password to demand.
        guard authStatus?.isAlreadySignedIn != true else { return nil }
        // Passkey/OIDC-only servers don't take a password.
        guard authStatus?.passwordAuthEnabled != false else { return nil }

        let trimmedPassword = password.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmedPassword.isEmpty ? emptyPasswordMessage : nil
    }
}
