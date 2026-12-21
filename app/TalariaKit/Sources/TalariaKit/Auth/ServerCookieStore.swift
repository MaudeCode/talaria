import Foundation
import os

public final class ServerCookieStore: @unchecked Sendable {
    public static let shared = ServerCookieStore()

    private let keychain: any KeychainStoring
    private let storages = OSAllocatedUnfairLock(initialState: [String: HTTPCookieStorage]())

    public init(keychain: any KeychainStoring = KeychainStore()) {
        self.keychain = keychain
    }

    public func storage(for server: URL) -> HTTPCookieStorage {
        let server = Self.scopeURL(for: server)
        let scope = server.absoluteString
        return storages.withLock { storages in
            if let existing = storages[scope] { return existing }

            let storage = Self.makeIsolatedStorage()
            if let encoded = try? keychain.load(.sessionCookies, scope: scope),
               let data = encoded.data(using: .utf8),
               let cookies = try? JSONDecoder().decode([StoredCookie].self, from: data) {
                cookies.compactMap(\.cookie).forEach(storage.setCookie)
            }
            storages[scope] = storage
            return storage
        }
    }

    public func persist(for server: URL) throws {
        let server = Self.scopeURL(for: server)
        try persist(storage(for: server).cookies(for: server) ?? [], for: server)
    }

    private func persist(_ cookies: [HTTPCookie], for server: URL) throws {
        let cookies = cookies.map(StoredCookie.init)
        guard !cookies.isEmpty,
              let data = try? JSONEncoder().encode(cookies),
              let encoded = String(data: data, encoding: .utf8)
        else {
            try keychain.delete(.sessionCookies, scope: server.absoluteString)
            return
        }
        try keychain.save(encoded, forKey: .sessionCookies, scope: server.absoluteString)
    }

    public func clear(for server: URL) {
        let server = Self.scopeURL(for: server)
        let storage = storage(for: server)
        storage.cookies?.forEach(storage.deleteCookie)
        try? keychain.delete(.sessionCookies, scope: server.absoluteString)
    }

    public static func makeIsolatedStorage() -> HTTPCookieStorage {
        URLSessionConfiguration.ephemeral.httpCookieStorage ?? HTTPCookieStorage()
    }

    static func scopeURL(for url: URL) -> URL {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return url
        }
        components.path = ""
        components.query = nil
        components.fragment = nil
        return components.url ?? url
    }
}

private struct StoredCookie: Codable {
    let name: String
    let value: String
    let domain: String
    let path: String
    let expiresDate: Date?
    let isSecure: Bool
    let isHTTPOnly: Bool

    init(_ cookie: HTTPCookie) {
        name = cookie.name
        value = cookie.value
        domain = cookie.domain
        path = cookie.path
        expiresDate = cookie.expiresDate
        isSecure = cookie.isSecure
        isHTTPOnly = cookie.isHTTPOnly
    }

    /// HTTPCookie reads any `.secure` value, "FALSE" included, as Secure: a plain-http server's restored session
    /// cookie was never sent, so every relaunch lost the session (TAL-2227).
    var cookie: HTTPCookie? {
        var properties: [HTTPCookiePropertyKey: Any] = [
            .name: name,
            .value: value,
            .domain: domain,
            .path: path
        ]
        if isSecure { properties[.secure] = "TRUE" }
        if let expiresDate { properties[.expires] = expiresDate }
        if isHTTPOnly { properties[HTTPCookiePropertyKey("HttpOnly")] = "TRUE" }
        return HTTPCookie(properties: properties)
    }
}
