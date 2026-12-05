import Foundation
import KeychainAccess

public protocol KeychainStoring {
    func save(_ value: String, forKey key: KeychainStore.Key) throws
    func load(_ key: KeychainStore.Key) throws -> String?
    func delete(_ key: KeychainStore.Key) throws

    // Per-server-scoped variants (#16): the same logical key namespaced by a
    // stable server identifier (the normalized server URL), so secrets like the
    // custom request headers are stored separately per configured server and one
    // server's credentials are never read or cleared for another.
    func save(_ value: String, forKey key: KeychainStore.Key, scope: String) throws
    func load(_ key: KeychainStore.Key, scope: String) throws -> String?
    func delete(_ key: KeychainStore.Key, scope: String) throws
}

public struct KeychainStore: KeychainStoring {
    public enum Key: String, Sendable {
        case serverURL = "server_url"
        // JSON-encoded [{name, value}] of user-supplied request headers (#255).
        // Values may be secrets, so the list lives in the Keychain, not defaults.
        case customHeaders = "custom_headers"
        // JSON-encoded WebUI cookies, scoped by normalized server URL. Keeping
        // these in Keychain lets same-host servers use independent cookie jars.
        case sessionCookies = "session_cookies"
        // JSON-encoded multi-server registry (server list + active id). A server
        // URL reveals where the user's agent is reachable, so the registry lives in
        // the Keychain (this device only, never backed up), not UserDefaults.
        case servers = "servers"
        // The server-authorized profile name adopted by the last native OIDC
        // sign-in, scoped by normalized server URL (TAL-131). Compared on the next
        // sign-in so a different identity never sees the previous one's cache.
        case authenticatedProfile = "authenticated_profile"
        // Relay URL plus the one-time device id and bearer credential returned
        // by Talaria Relay enrollment.
        case talariaRelay = "talaria_relay"
        // The password that last signed in to a server, scoped by normalized
        // server URL, retained so iCloud sync can restore the server on another
        // device (TAL-91). `AuthManager.noPasswordRequired` marks a server that
        // authenticated without one.
        case serverPassword = "server_password"
        // JSON `ConfigurationSyncState`: Apple user id, whether sync is on, the
        // CloudKit change token, and the server-id → record-name map (TAL-91).
        case configurationSync = "configuration_sync"
    }

    private let keychain: Keychain

    public init(service: String? = nil) {
        let service = service
            ?? Bundle.main.object(forInfoDictionaryKey: "TalariaKeychainService") as? String
            ?? Bundle.main.bundleIdentifier
            ?? "dev.kil.talaria"
        self.keychain = Keychain(service: service)
            .accessibility(.afterFirstUnlockThisDeviceOnly)
    }

    /// Every item's `kSecAttrAccessible` class. After first unlock, so CarPlay and background work read them while the
    /// iPhone stays locked (TAL-2269); every item has used it since the first release, so none needs migrating.
    var accessibilityClass: String { keychain.accessibility.rawValue }

    public func save(_ value: String, forKey key: Key) throws {
        try keychain.set(value, key: key.rawValue)
    }

    public func load(_ key: Key) throws -> String? {
        try keychain.get(key.rawValue)
    }

    public func delete(_ key: Key) throws {
        try keychain.remove(key.rawValue)
    }

    public func save(_ value: String, forKey key: Key, scope: String) throws {
        try keychain.set(value, key: Self.scopedKey(key, scope: scope))
    }

    public func load(_ key: Key, scope: String) throws -> String? {
        try keychain.get(Self.scopedKey(key, scope: scope))
    }

    public func delete(_ key: Key, scope: String) throws {
        try keychain.remove(Self.scopedKey(key, scope: scope))
    }

    /// Namespaces a logical key by a server scope. `::` can't appear in a key's
    /// raw value (they're lowercase identifiers), so it's an unambiguous separator
    /// and the legacy unscoped account (`custom_headers`) never collides with a
    /// scoped one (`custom_headers::https://host`).
    public static func scopedKey(_ key: Key, scope: String) -> String {
        "\(key.rawValue)::\(scope)"
    }
}
