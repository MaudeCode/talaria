import Foundation

/// TAL-2867: the phone test server a Talaria Dev build was archived with (`APP_PRELOADED_SERVER_LINK`, an add-server
/// link), which the build signs in to once, so it opens on that server with no sign-in.
public struct PreloadedServer {
    static let appliedBuildKey = "preloadedServer.appliedBuild"
    static let urlKey = "preloadedServer.url"

    let accepts: Bool
    let link: String?
    let build: String?
    let defaults: UserDefaults

    /// `accepts`: only Talaria Dev reads a baked link, so App Store and TestFlight builds ignore one.
    public init(
        accepts: Bool = TalariaDeepLink.acceptsAddServerLinks,
        link: String? = Bundle.main.object(forInfoDictionaryKey: "TalariaPreloadedServerLink") as? String,
        build: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
        defaults: UserDefaults = .standard
    ) {
        self.accepts = accepts
        self.link = link
        self.build = build
        self.defaults = defaults
    }

    /// Signs in to this build's server and names it after the link, once per `CFBundleVersion` whatever the outcome, and
    /// removes the server an earlier build preloaded at another URL. Servers added any other way stay, even when a build
    /// bakes their URL in. When the server is
    /// not added, returns its link with the reason, for Add Server to open prefilled; nil when it was, or when there is
    /// nothing to do.
    @MainActor
    public func apply(to authManager: AuthManager) async -> TalariaDeepLink.AddServer? {
        guard accepts, let build, defaults.string(forKey: Self.appliedBuildKey) != build,
              let link, let url = URL(string: link), var server = TalariaDeepLink.addServer(from: url)
        else { return nil }
        // Recorded before the first suspension, so another window or a relaunch never applies it twice.
        defaults.set(build, forKey: Self.appliedBuildKey)
        let registered = authManager.servers.first {
            $0.id == (try? AuthManager.normalizedServerURL(from: server.url))?.absoluteString
        }
        guard case let .added(added) = await authManager.addServer(serverURLString: server.url, password: server.password)
        else {
            server.failure = authManager.lastErrorMessage
            return server
        }

        if let name = server.name {
            authManager.applyAddedServerIdentity(
                added, displayName: name, initials: "",
                headerLogoColorHex: registered?.headerLogoColorHex ?? HeaderLogoColor.defaultHex
            )
        }
        let earlier = defaults.string(forKey: Self.urlKey)
        // The test-server slot holds only an entry a preload created; signing in to one added by hand leaves it empty.
        let created = registered == nil || registered?.id == earlier
        defaults.set(created ? added.absoluteString : nil, forKey: Self.urlKey)
        if let earlier, earlier != added.absoluteString, let stale = authManager.servers.first(where: { $0.id == earlier }) {
            await authManager.removeServer(stale)
        }
        return nil
    }
}
